//! First import accepts only complete top-level records. The original bytes,
//! including any unparsed suffix, remain in both migration backups.
use super::*;
use serde_json::value::RawValue;
use std::borrow::Cow;

pub(super) const SCHEMA: &str = include_str!("../session_recovery.sql");

pub(super) fn split(input: &[u8]) -> Result<(Vec<&RawValue>, bool)> {
    let input = input.strip_prefix(b"\xef\xbb\xbf").unwrap_or(input);
    if let Ok(rows) = serde_json::from_slice::<Vec<&RawValue>>(input) {
        return Ok((rows, false));
    }
    // Never search arbitrary substrings for objects: nested metadata is
    // not a Session. Only resume at a confirmed array-element boundary.
    let body = input
        .trim_ascii_start()
        .strip_prefix(b"[")
        .ok_or("invalid session index")?;
    let mut rows = Vec::new();
    let mut start = 0;
    let mut closing = Vec::new();
    let mut quoted = false;
    let mut escaped = false;
    for (pos, &byte) in body.iter().enumerate() {
        if quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                quoted = false;
            }
            continue;
        }
        match byte {
            b'"' => quoted = true,
            b'{' => closing.push(b'}'),
            b'[' => closing.push(b']'),
            b',' | b']' if closing.is_empty() => {
                if let Ok(row) = serde_json::from_slice(&body[start..pos]) {
                    rows.push(row);
                }
                if byte == b']' {
                    return Ok((rows, true));
                }
                start = pos + 1;
            }
            b'}' | b']' if closing.pop() != Some(byte) => return Ok((rows, true)),
            _ => {}
        }
    }
    if let Ok(row) = serde_json::from_slice(&body[start..]) {
        rows.push(row);
    }
    Ok((rows, true))
}

// A row may have two different top-level id keys. A map projection would
// lose the first one. Never grant either one to a new writer.
pub(super) fn reserve_ids(
    db: &Connection,
    raw: &str,
    unresolved: &mut HashSet<String>,
) -> Result<()> {
    let mut stmt = db.prepare(
        "SELECT value FROM json_each(CASE WHEN json_valid(?1) THEN ?1 ELSE '{}' END)
         WHERE key='id' AND type='text'",
    )?;
    let mut rows = stmt.query([raw])?;
    while let Some(row) = rows.next()? {
        // SQLite can return non-UTF8 bytes for an unpaired surrogate.
        let Ok(id) = row.get_ref(0)?.as_str() else {
            continue;
        };
        if crate::session_transcript::is_valid_session_id(id) {
            unresolved.insert(id.to_ascii_lowercase());
        }
    }
    Ok(())
}

pub(super) fn reserve_body_names(
    root: &Path,
    seen: &HashSet<String>,
    unresolved: &mut HashSet<String>,
) {
    // A torn suffix may no longer contain a parseable ID. Body names
    // protect bindings against rotation, never establish ownership.
    for folder in ["sessions", "sessions-v2"] {
        let Ok(files) = fs::read_dir(root.join(folder)) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if !matches!(
                path.extension().and_then(|ext| ext.to_str()),
                Some("jsonl" | "json")
            ) {
                continue;
            }
            if let Some(id) = path
                .file_stem()
                .and_then(|name| name.to_str())
                .filter(|s| crate::session_transcript::is_valid_session_id(s))
            {
                if !seen.contains(&id.to_ascii_lowercase()) {
                    unresolved.insert(id.to_ascii_lowercase());
                }
            }
        }
    }
}

fn newer_tmp(root: &Path) -> Option<Vec<u8>> {
    let file = root.join("sessions.json.tmp");
    let info = file.symlink_metadata().ok()?;
    if !info.is_file()
        || info.modified().ok()? < root.join(LEGACY).metadata().ok()?.modified().ok()?
    {
        return None;
    }
    fs::read(file).ok()
}

fn key(row: &Value) -> Option<&str> {
    row["id"]
        .as_str()
        .filter(|id| crate::session_transcript::is_valid_session_id(id))
}

// Only a complete newer temp array retaining every verified source identity
// may supplement a damaged index. Never replace a valid committed row.
fn supplement<'a>(
    rows: &mut Vec<&'a RawValue>,
    tmp: &'a [u8],
    invalid: &mut rusqlite::Statement<'_>,
) -> Result<bool> {
    let Ok((extra, false)) = split(tmp) else {
        return Ok(false);
    };
    let mut ids = HashMap::new();
    for raw in &extra {
        let Some(row) = validate_row(raw.get(), invalid)? else {
            return Ok(false);
        };
        let id = key(&row).unwrap().to_ascii_lowercase();
        if ids.insert(id, row).is_some() {
            return Ok(false);
        }
    }
    let mut present = HashSet::new();
    for raw in rows.iter() {
        let Ok(row) = projection(raw.get()) else {
            return Ok(false);
        };
        let Some(id) = key(&row) else { continue };
        let id = id.to_ascii_lowercase();
        if ids.get(&id) != Some(&row) {
            return Ok(false);
        }
        present.insert(id);
    }
    let count = rows.len();
    for raw in extra {
        let row = projection(raw.get())?;
        if !present.contains(&key(&row).unwrap().to_ascii_lowercase()) {
            rows.push(raw)
        }
    }
    Ok(rows.len() > count)
}

pub(super) fn valid_v2(root: &Path, id: &str) -> bool {
    let path = root.join("sessions-v2").join(format!("{id}.jsonl"));
    path.symlink_metadata().is_ok_and(|m| m.is_file())
        && crate::session_transcript::read_file(&path, id)
            .is_ok_and(|t| t.tail != crate::session_transcript::Tail::Invalid)
}

// Called only for validated rows with a missing format and a verified V2.
// Preserve the original encoding of every other field, including previews
// that cannot round-trip through a serde_json::Value.
pub(super) fn with_v2_format(raw: &str) -> Cow<'_, str> {
    Cow::Owned(format!(r#"{{"transcriptFormat":2,{}"#, &raw[1..]))
}

pub(super) fn import(
    root: &Path,
    dir: &Path,
    db: &Connection,
    input: &[u8],
    report: &mut dyn FnMut(u64),
) -> Result<()> {
    let (mut rows, truncated) = split(input)?;
    let mut invalid = db.prepare(INVALID_ROW)?;
    let damaged = truncated
        || rows
            .iter()
            .any(|r| projection(r.get()).ok().as_ref().and_then(key).is_none());
    let tmp = damaged.then(|| newer_tmp(root)).flatten();
    if let Some(bytes) = &tmp {
        if supplement(&mut rows, bytes, &mut invalid)? {
            durable(&dir.join("recovered.tmp.json"), bytes)?;
            crate::ulog_info!("[session-index] stage=import source=newer_tmp");
        }
    }
    let mut seen = HashSet::new();
    let mut unresolved = HashSet::new();
    let mut verified = Vec::new();
    let mut skipped = 0;
    for (offset, raw) in rows.iter().enumerate() {
        if offset % 256 == 0 {
            report(1 + offset as u64 * 89 / rows.len() as u64)
        }
        let result = validate_row(raw.get(), &mut invalid)?;
        let Some(row) = result else {
            reserve_ids(db, raw.get(), &mut unresolved)?;
            if skipped < 5 {
                crate::ulog_warn!(
                    "[session-index] stage=import reason=invalid_row row={}",
                    offset + 1
                );
            }
            skipped += 1;
            continue;
        };
        let id = key(&row).unwrap().to_owned();
        if !seen.insert(id.to_ascii_lowercase()) {
            unresolved.insert(id.to_ascii_lowercase());
            if skipped < 5 {
                crate::ulog_warn!(
                    "[session-index] stage=import reason=duplicate_id row={}",
                    offset + 1
                );
            }
            skipped += 1;
            continue;
        }
        // An old catalog may lag a published V2. Only inspect a matching
        // V2 candidate. Never parse or convert legacy bodies at startup.
        let body = if row.get("transcriptFormat").is_none()
            && row["pendingConversationMutation"].is_null()
            && row["pendingDshMutation"].is_null()
            && row["materializationState"] != "prepared"
            && valid_v2(root, &id)
        {
            with_v2_format(raw.get())
        } else {
            Cow::Borrowed(raw.get())
        };
        verified.push((id, body));
    }
    if damaged {
        reserve_body_names(root, &seen, &mut unresolved);
    }
    verified.retain(|(id, _)| !unresolved.contains(&id.to_ascii_lowercase()));
    if verified.is_empty() && (truncated || !rows.is_empty()) {
        return Err("no recoverable session metadata".into());
    }
    let mut reserve = db.prepare("INSERT INTO unresolved_sessions VALUES(?)")?;
    for id in &unresolved {
        reserve.execute([id])?;
    }
    if damaged || !unresolved.is_empty() || skipped > 0 {
        crate::ulog_warn!("[session-index] stage=import recovered={} reserved={} skipped={} truncated={truncated}",verified.len(),unresolved.len(),rows.len()-verified.len());
    }
    let mut insert = db.prepare("INSERT INTO sessions VALUES(?1,?2,1)")?;
    for (id, raw) in &verified {
        insert.execute(params![id, raw])?;
    }
    if !verified.is_empty() {
        db.execute("UPDATE catalog SET seq=1", [])?;
    }
    let mut select = db.prepare("SELECT body FROM sessions ORDER BY rowid")?;
    let mut stored = select.query([])?;
    for (_, expected) in verified {
        if stored
            .next()?
            .ok_or("missing session")?
            .get_ref(0)?
            .as_str()?
            != expected
        {
            return Err("session verification failed".into());
        }
    }
    if stored.next()?.is_some() {
        return Err("extra session".into());
    }
    Ok(())
}
