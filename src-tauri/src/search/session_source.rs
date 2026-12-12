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

#[derive(Serialize, Deserialize)]
pub(super) struct Stamp {
    pub metadata: String,
    pub bytes: u64,
    digest: String,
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
// displayed metadata come from fresh sessions.json at query/page time.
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
            if previous.is_some_and(|s| s.bytes == 0) {
                return Ok(None);
            }
            return Ok(Some((
                Stamp {
                    metadata,
                    bytes: 0,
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
    if let Some(previous) = previous {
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
        // The legacy cold reader also accepts a complete final JSON object
        // without a newline. Never extend that row as an append boundary.
        if end != bytes.len() && (append || serde_json::from_slice::<Value>(&bytes[end..]).is_err())
        {
            ulog_warn!(
                "[search] Incomplete legacy tail for {} at byte {}",
                id,
                source.bytes + end as u64
            );
            bytes.truncate(end);
        }
        if append && bytes.is_empty() {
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
    Ok(Some((source.stamp(metadata), change)))
}
