//! Proof of which source bytes a committed session projection represents.
//! Stored in Tantivy's commit payload so a crash cannot publish a cursor
//! independently of its documents. No metadata or transcript text is copied.
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{self, BufReader, Read, Seek};
use std::path::Path;

use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use ring::digest::{self, Context, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::session_transcript::{self, Transcript, TranscriptFormat};
use crate::ulog_warn;

pub(super) type Manifest = HashMap<String, Stamp>;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Stamp {
    pub metadata: String,
    pub bytes: u64,
    #[serde(default)]
    pub unreadable: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub json_snapshot: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy: Option<LegacyPosition>,
    digest: String,
}

// A verified V1 prefix may stop between a question and its answer. Persist
// only its position and open question ID in the same commit as the documents.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct LegacyPosition {
    pub next_line: usize,
    pub root: Option<String>,
}

fn hash(bytes: &[u8]) -> String {
    STANDARD_NO_PAD.encode(digest::digest(&SHA256, bytes))
}

pub(super) fn encode(manifest: &Manifest) -> Result<String, String> {
    let json = serde_json::to_string(manifest).map_err(|e| e.to_string())?;
    Ok(format!("sessions-v1:{}:{json}", hash(json.as_bytes())))
}

pub(super) fn decode(payload: &str) -> Option<Manifest> {
    let (expected, json) = payload.strip_prefix("sessions-v1:")?.split_once(':')?;
    if hash(json.as_bytes()) != expected {
        return None;
    }
    serde_json::from_str(json).ok()
}

// Visibility is evaluated before consulting the stamp. Tags, ordering and
// displayed metadata come from the current SQLite session index at query/page time.
pub(super) fn metadata_hash(meta: &Value) -> String {
    hash(
        serde_json::json!([
            meta.get("transcriptFormat").is_some(),
            meta["transcriptFormat"],
            meta["title"],
            meta["agentDir"],
            meta["source"]
        ])
        .to_string()
        .as_bytes(),
    )
}

pub(super) enum Change {
    Legacy {
        lines: String,
        append: bool,
    },
    V2 {
        transcript: Box<Transcript>,
        touched: Option<HashSet<String>>,
    },
}

// Hash the exact stream consumed by the fold. Reopening a path to compute a
// stamp afterwards could pair an old projection with a replacement file.
struct Source {
    file: File,
    digest: Context,
    bytes: u64,
    ends_with_newline: bool,
}

impl Read for Source {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        if n > 0 {
            self.ends_with_newline = buf[n - 1] == b'\n';
        }
        self.digest.update(&buf[..n]);
        self.bytes += n as u64;
        Ok(n)
    }
}

impl Source {
    fn matches(&mut self, previous: &Stamp) -> io::Result<bool> {
        io::copy(&mut self.take(previous.bytes), &mut io::sink())?;
        Ok(self.bytes == previous.bytes
            && STANDARD_NO_PAD.encode(self.digest.clone().finish()) == previous.digest)
    }

    fn stamp(self, metadata: String) -> Stamp {
        Stamp {
            metadata,
            bytes: self.bytes,
            unreadable: false,
            json_snapshot: false,
            legacy: None,
            digest: STANDARD_NO_PAD.encode(self.digest.finish()),
        }
    }

    fn reset(&mut self) -> io::Result<()> {
        self.file.rewind()?;
        self.digest = Context::new(&SHA256);
        self.bytes = 0;
        Ok(())
    }
}

/// None means an exact match. A larger file may resume only after checking
/// *all* prior bytes, including the header and every accepted batch.
pub(super) fn read(
    data: &Path,
    id: &str,
    meta: &Value,
    metadata: String,
    previous: Option<&Stamp>,
    cursors: &mut VecDeque<(String, Transcript)>,
) -> Result<Option<(Stamp, Change)>, String> {
    let legacy = match session_transcript::session_format(data, id, Some(meta))? {
        TranscriptFormat::Legacy => true,
        TranscriptFormat::V2 => false,
        other => return Err(format!("Product transcript format is {other:?}")),
    };
    let path = data
        .join(if legacy { "sessions" } else { "sessions-v2" })
        .join(format!("{id}.jsonl"));
    let file = match File::open(path) {
        Ok(file) => file,
        // Legacy metadata can predate the first message. Keep title search.
        Err(e) if legacy && e.kind() == io::ErrorKind::NotFound => {
            // SessionStore migrates these snapshots lazily. Search only reads
            // them, and must never use a byte offset from JSON for JSONL.
            match std::fs::read(data.join("sessions").join(format!("{id}.json"))) {
                Ok(bytes) => {
                    let digest = hash(&bytes);
                    if previous.is_some_and(|s| s.json_snapshot && s.digest == digest) {
                        return Ok(None);
                    }
                    let snapshot: Value =
                        serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                    let rows = snapshot["messages"]
                        .as_array()
                        .ok_or("Invalid legacy snapshot")?;
                    let mut lines = String::new();
                    for row in rows {
                        lines.push_str(&row.to_string());
                        lines.push('\n');
                    }
                    return Ok(Some((
                        Stamp {
                            metadata,
                            bytes: bytes.len() as u64,
                            unreadable: false,
                            json_snapshot: true,
                            legacy: None,
                            digest,
                        },
                        Change::Legacy {
                            lines,
                            append: false,
                        },
                    )));
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Read legacy snapshot: {e}")),
            }
            if previous.is_some_and(|s| s.bytes == 0 && !s.json_snapshot) {
                return Ok(None);
            }
            return Ok(Some((
                Stamp {
                    metadata,
                    bytes: 0,
                    unreadable: false,
                    json_snapshot: false,
                    legacy: None,
                    digest: hash(&[]),
                },
                Change::Legacy {
                    lines: String::new(),
                    append: false,
                },
            )));
        }
        Err(e) => return Err(format!("Open transcript: {e}")),
    };
    let mut source = Source {
        file,
        digest: Context::new(&SHA256),
        bytes: 0,
        ends_with_newline: false,
    };
    let mut append = false;
    let mut incomplete = false;
    if let Some(previous) =
        previous.filter(|s| !s.json_snapshot && (!legacy || (s.legacy.is_some() && !s.unreadable)))
    {
        let len = source.file.metadata().map_err(|e| e.to_string())?.len();
        if len >= previous.bytes && source.matches(previous).map_err(|e| e.to_string())? {
            if len == previous.bytes {
                return Ok(None);
            }
            append = source.ends_with_newline;
        }
    }

    let cached = cursors
        .iter()
        .position(|(key, _)| key == id)
        .and_then(|pos| cursors.remove(pos))
        .map(|(_, transcript)| transcript)
        .filter(|t| append && t.valid_bytes == source.bytes);
    let change = if legacy {
        if !append {
            source.reset().map_err(|e| e.to_string())?;
        }
        // Advance the cursor only across complete lines. An in-flight UTF-8
        // sequence or partial JSON line will be retried on the next event.
        let mut bytes = Vec::new();
        source
            .file
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        let end = bytes.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
        // SessionStore accepts a complete object without LF. The next
        // growth will be a full replay since the prefix does not end in LF.
        incomplete = end != bytes.len()
            && !bytes[end..].iter().all(u8::is_ascii_whitespace)
            && serde_json::from_slice::<Value>(&bytes[end..]).is_err();
        if incomplete {
            ulog_warn!(
                "[search] Incomplete legacy tail for {} at byte {}",
                id,
                source.bytes + end as u64
            );
            bytes.truncate(end);
        }
        if append && bytes.is_empty() && !incomplete {
            return Ok(None);
        }
        source.digest.update(&bytes);
        source.bytes += bytes.len() as u64;
        Change::Legacy {
            lines: String::from_utf8(bytes).map_err(|e| e.to_string())?,
            append,
        }
    } else {
        let (transcript, touched) = if let Some(mut transcript) = cached {
            let touched = transcript.read_tail(&mut BufReader::new(&mut source))?;
            (transcript, Some(touched))
        } else {
            source.reset().map_err(|e| e.to_string())?;
            (session_transcript::read_transcript(&mut source, id)?, None)
        };
        // A damaged tail may stop the decoder early. Include the rejected
        // bytes too, so a repair invalidates the stamp even at the same size.
        if transcript.tail != session_transcript::Tail::Clean {
            io::copy(&mut source, &mut io::sink()).map_err(|e| e.to_string())?;
        }
        Change::V2 {
            transcript: Box::new(transcript),
            touched,
        }
    };
    let mut stamp = source.stamp(metadata);
    stamp.unreadable = match &change {
        Change::Legacy { append, .. } => {
            if *append {
                stamp.legacy = previous.and_then(|s| s.legacy.clone());
            }
            incomplete
        }
        Change::V2 { transcript, .. } => transcript.tail != session_transcript::Tail::Clean,
    };
    Ok(Some((stamp, change)))
}

/// Check only the Sessions about to be exposed. An appended V2 operation
/// can edit an existing message, so equality of the old prefix is insufficient.
pub(super) fn still_current(
    data: &Path,
    id: &str,
    meta: &Value,
    stamp: &Stamp,
    prior: Option<&HashSet<String>>,
) -> bool {
    if !session_transcript::is_valid_session_id(id) {
        return false;
    }
    let v2 = meta["transcriptFormat"] == 2;
    let path = data
        .join(if v2 { "sessions-v2" } else { "sessions" })
        .join(format!("{id}.jsonl"));
    if stamp.json_snapshot {
        return !v2
            && !path.exists()
            && std::fs::read(path.with_extension("json"))
                .is_ok_and(|bytes| hash(&bytes) == stamp.digest);
    }
    let Ok(file) = File::open(path) else {
        return !v2 && stamp.bytes == 0;
    };
    let mut source = Source {
        file,
        digest: Context::new(&SHA256),
        bytes: 0,
        ends_with_newline: false,
    };
    if !source.matches(stamp).unwrap_or(false) {
        return false;
    }
    if source.file.metadata().is_ok_and(|m| m.len() == stamp.bytes) {
        return true;
    }
    if !v2 {
        // An append to an unterminated row can invalidate that row.
        return stamp.bytes == 0 || source.ends_with_newline;
    }
    // A running Session often appends while a page is being collected. Replay
    // just that candidate to reject changes to any prior message.
    if source.reset().is_err() {
        return false;
    }
    let Ok(mut transcript) =
        session_transcript::read_transcript((&mut source).take(stamp.bytes), id)
    else {
        return false;
    };
    let previous: HashSet<_> = transcript.projection.messages.keys().cloned().collect();
    let Ok(touched) = transcript.read_tail(&mut BufReader::new(source)) else {
        return false;
    };
    transcript.tail == session_transcript::Tail::Clean
        && touched
            .iter()
            .all(|id| !previous.contains(id) || prior.is_some_and(|set| !set.contains(id)))
}
