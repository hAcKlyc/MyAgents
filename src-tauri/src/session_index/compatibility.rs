//! The legacy file is a handoff between releases. Only the host reads or
//! publishes it, with the old writer lock held. A failed handoff must leave
//! either the previous file or a complete replacement, never a partial array.
use super::*;
use crate::logger::{persist_lifecycle, LogLevel};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::io::{BufRead, BufReader, BufWriter};
use tempfile::NamedTempFile;

const EXTENSION: &str = include_str!("../session_compatibility.sql");

struct State {
    stamp: String,
    digest: String,
    exported_seq: i64,
}

fn state(db: &Connection) -> Result<Option<State>> {
    Ok(db
        .query_row(
            "SELECT stamp,digest,exported_seq FROM session_compatibility WHERE id=1",
            [],
            |row| {
                Ok(State {
                    stamp: row.get(0)?,
                    digest: row.get(1)?,
                    exported_seq: row.get(2)?,
                })
            },
        )
        .optional()?)
}

fn record(db: &Connection, stamp: &str, digest: &str, seq: i64) -> Result<()> {
    db.execute("INSERT OR REPLACE INTO session_compatibility(id,stamp,digest,exported_seq) VALUES(1,?,?,?)",
        params![stamp,digest,seq])?;
    Ok(())
}

// The legacy writer atomically replaces the array. Size and mtime alone can
// match across replacements. An empty stamp means we must verify the digest.
fn stamp(file: &fs::File) -> Result<String> {
    let m = file.metadata()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.ino() == 0 {
            return Ok(String::new());
        }
        Ok(format!(
            "{}:{}:{}:{}:{}:{}:{}",
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec()
        ))
    }
    #[cfg(windows)]
    {
        use std::os::windows::{fs::MetadataExt, io::AsRawHandle};
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        // SAFETY: all fields are integers or integer-only FILETIME structures.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the borrowed file stays open and info is writable for this call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || (info.nFileIndexHigh == 0 && info.nFileIndexLow == 0)
        {
            return Ok(String::new());
        }
        Ok(format!(
            "{}:{}:{}:{}:{}:{}",
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
            m.len(),
            m.creation_time(),
            m.last_write_time()
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = m;
        Ok(String::new())
    }
}

fn current(root: &Path) -> Result<Option<String>> {
    let path = root.join(LEGACY);
    match path.symlink_metadata() {
        Ok(meta) if meta.is_file() => Ok(Some(stamp(&fs::File::open(path)?)?)),
        Ok(_) => Err("invalid legacy file".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn verify(root: &Path, expected: &str, hash: &str) -> Result<()> {
    if current(root)?.as_deref() != Some(expected)
        || (expected.is_empty() && digest(&fs::read(root.join(LEGACY))?) != hash)
    {
        return Err("legacy index changed during handoff".into());
    }
    Ok(())
}

pub(super) fn unchanged(root: &Path, db: &Connection) -> Result<bool> {
    if !db.table_exists(None, "session_compatibility")? {
        return Ok(false);
    }
    let Some(state) = state(db)? else {
        return Ok(false);
    };
    Ok(!state.stamp.is_empty() && current(root).is_ok_and(|s| s.as_ref() == Some(&state.stamp)))
}

fn create(root: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let mut file = NamedTempFile::new_in(root)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist_noclobber(root.join(name))
        .map_err(|e| e.error)?;
    Ok(crate::durable_fs::sync_directory(root)?)
}

pub(super) fn activate_original(root: &Path, db: &mut Connection, original: &[u8]) -> Result<bool> {
    // The independent archive is the final activation marker. In particular,
    // don't move, hard-link or rewrite the user's working legacy index.
    if db.table_exists(None, "session_compatibility")? || sequence(db)? > 1 {
        // A lost marker is not proof that the working file is up to date.
        create(root, ARCHIVE, original)?;
        return Ok(false);
    }
    if current(root)?.is_none() {
        if original != b"[]" {
            return Err("legacy index missing at activation".into());
        }
        create(root, LEGACY, original)?;
    }
    let stamp = current(root)?.ok_or("legacy index missing at activation")?;
    let matched = fs::read(root.join(LEGACY))? == original;
    let hash = digest(original);
    let tx = db.transaction()?;
    tx.execute_batch(EXTENSION)?;
    if matched {
        verify(root, &stamp, &hash)?;
        record(&tx, &stamp, &hash, sequence(&tx)?)?;
    }
    tx.commit()?;
    create(root, ARCHIVE, original)?;
    Ok(matched)
}

fn sequence(db: &Connection) -> Result<i64> {
    Ok(db.query_row("SELECT seq FROM catalog WHERE id=1", [], |r| r.get(0))?)
}

fn write_snapshot(root: &Path, db: &mut Connection, expected: Option<&State>) -> Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let seq = sequence(&tx)?;
    if let Some(old) = expected {
        if old.exported_seq == seq {
            return Ok(());
        }
        verify(root, &old.stamp, &old.digest)?;
    }
    // The snapshot only describes live rows. An already committed deletion
    // must also disappear for old readers even if physical cleanup is pending.
    let mut file = NamedTempFile::new_in(root)?;
    let mut hash = Sha256::new();
    let mut count = 0_u64;
    {
        let mut writer = BufWriter::new(file.as_file_mut());
        let mut emit = |bytes: &[u8]| -> std::io::Result<()> {
            hash.update(bytes);
            writer.write_all(bytes)
        };
        let mut select = tx.prepare("SELECT body FROM sessions ORDER BY rowid")?;
        let mut rows = select.query([])?;
        emit(b"[")?;
        while let Some(row) = rows.next()? {
            if count > 0 {
                emit(b",")?;
            }
            emit(row.get_ref(0)?.as_str()?.as_bytes())?;
            count += 1;
        }
        emit(b"]")?;
        writer.flush()?;
    }
    file.as_file().sync_all()?;
    let path = root.join(LEGACY);
    let published = if let Some(old) = expected {
        verify(root, &old.stamp, &old.digest)?;
        file.persist(path)
    } else {
        file.persist_noclobber(path)
    }
    .map_err(|e| e.error)?;
    crate::durable_fs::sync_directory(root)?;
    let hash = format!("{:x}", hash.finalize());
    let signature = stamp(&published)?;
    verify(root, &signature, &hash)?;
    record(&tx, &signature, &hash, seq)?;
    tx.commit()?;
    let result = if expected.is_some() {
        "published"
    } else {
        "seeded"
    };
    persist_lifecycle(
        LogLevel::Info,
        format!("[session-index] action=snapshot result={result} seq={seq} rows={count}"),
    );
    Ok(())
}

pub(crate) fn needs_first_snapshot(db: &Connection) -> bool {
    state(db).is_ok_and(|s| s.is_some_and(|s| s.exported_seq == 0))
}

pub(super) fn publish(root: &Path) -> Result<()> {
    let mut db = open(root)?;
    let Some(old) = state(&db)? else {
        return Err("no verified legacy snapshot".into());
    };
    if old.exported_seq == sequence(&db)? {
        persist_lifecycle(
            LogLevel::Info,
            format!(
                "[session-index] action=snapshot result=unchanged seq={}",
                old.exported_seq
            ),
        );
        return Ok(());
    }
    let options = crate::utils::file_lock::FileLockOptions {
        timeout: Duration::ZERO,
        ..Default::default()
    };
    crate::utils::file_lock::with_file_lock_blocking(&root.join("sessions.lock"), options, || {
        Ok(write_snapshot(root, &mut db, Some(&old)))
    })?
}

fn legacy_message(row: &Value) -> bool {
    matches!(row["role"].as_str(), Some("user" | "assistant"))
}

fn valid_body(root: &Path, id: &str, metadata: &Value, v2: bool) -> Result<bool> {
    if [
        "pendingConversationMutation",
        "pendingDshMutation",
        "pendingDshRootOperation",
        "pendingDshRootInputs",
        "pendingDshInputs",
        "pendingBrowserExecutions",
    ]
    .iter()
    .any(|key| !metadata[*key].is_null() && !metadata[*key].as_array().is_some_and(Vec::is_empty))
        || root
            .join("session-locks")
            .join(format!("{id}.jsonl.lock"))
            .try_exists()?
    {
        return Ok(false);
    }
    // Supplementing 0.6.3-only births needs positive evidence, unlike
    // migrating an existing authoritative metadata row.
    if v2 {
        return Ok(recovery::valid_v2(root, id));
    }
    let lines = root.join("sessions").join(format!("{id}.jsonl"));
    let json = lines.with_extension("json");
    if lines.try_exists()? {
        if json.try_exists()? || !lines.symlink_metadata()?.is_file() {
            return Ok(false);
        }
        let mut any = false;
        for line in BufReader::new(fs::File::open(lines)?).lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            if !legacy_message(&projection(&line)?) {
                return Ok(false);
            }
            any = true;
        }
        return Ok(any);
    }
    if !json.symlink_metadata()?.is_file() {
        return Ok(false);
    }
    let body = projection(&fs::read_to_string(json)?)?;
    // Match parseLegacySnapshot: stable Project ownership survives a move.
    use crate::workspace_path::normalize_workspace_path_identity as normalize;
    let same_workspace = match (body["projectId"].as_str(), metadata["projectId"].as_str()) {
        (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() => a == b,
        _ => {
            body["agentDir"].is_null()
                || body["agentDir"].as_str().is_some_and(|path| {
                    normalize(path) == normalize(metadata["agentDir"].as_str().unwrap_or_default())
                })
        }
    };
    Ok(body["messages"]
        .as_array()
        .is_some_and(|messages| messages.iter().all(legacy_message))
        && (body["id"].is_null() || body["id"] == id)
        && same_workspace)
}

// Compare only birth fields. Existing titles and runtime state belong to
// SQLite. A different workspace or birth for the same ID needs recovery.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    id: String,
    agent_dir: String,
    project_id: Option<String>,
    created_at: Option<String>,
    transcript_format: Option<f64>,
}

impl Identity {
    fn same_session(&self, other: &Self) -> bool {
        self.id==other.id && self.agent_dir==other.agent_dir &&
        self.created_at==other.created_at &&
        // A prior compatibility snapshot can predate the in-place upgrade.
        (self.transcript_format == other.transcript_format ||
         (self.transcript_format.is_none() && other.transcript_format == Some(2.0))) &&
        // A previously unbound workspace can acquire a stable project ID.
        (self.project_id.is_none() || other.project_id.is_none() || self.project_id==other.project_id)
    }
}

fn rows(bytes: &[u8]) -> Result<Vec<&serde_json::value::RawValue>> {
    Ok(serde_json::from_str(crate::utils::bom::strip_bom(
        std::str::from_utf8(bytes)?,
    ))?)
}

// Early development builds moved the original file away and kept only a
// deletion counter. Recover known removals from the verified original IDs.
// Never assume a legacy file already present in that situation is our output.
fn extend(root: &Path, db: &mut Connection) -> Result<()> {
    let tx = db.transaction()?;
    tx.execute_batch(EXTENSION)?;
    if tx.query_row("SELECT last_delete>0 FROM catalog", [], |r| {
        r.get::<_, bool>(0)
    })? {
        tx.execute(
            "INSERT OR IGNORE INTO deleted_sessions SELECT id FROM pending_removals",
            [],
        )?;
        let original = fs::read(root.join(DIRECTORY).join("original.json"))?;
        if fs::read(root.join(ARCHIVE))? != original {
            return Err("session backup mismatch".into());
        }
        for raw in rows(&original)? {
            let row = projection(raw.get())?;
            let id = row["id"].as_str().ok_or("invalid original session")?;
            tx.execute(
                "INSERT OR IGNORE INTO deleted_sessions SELECT ?1
                WHERE NOT EXISTS(SELECT 1 FROM sessions WHERE id=?1 COLLATE NOCASE)",
                [id],
            )?;
        }
    }
    Ok(tx.commit()?)
}

pub(super) fn reconcile(
    root: &Path,
    quiet: impl Fn() -> Result<bool>,
    report: &mut dyn FnMut(u64),
) -> Result<()> {
    let mut db = open(root)?;
    if !db.table_exists(None, "session_compatibility")? {
        extend(root, &mut db)?;
    }
    let previous = state(&db)?;
    if !quiet()? {
        return Err("session writer active".into());
    }
    let signature = match current(root) {
        Ok(Some(signature)) => signature,
        Ok(None) => {
            // Older SQLite builds never published a compatibility snapshot.
            if let Err(error) = write_snapshot(root, &mut db, None) {
                if !error.is::<std::io::Error>() {
                    return Err(error);
                }
                crate::ulog_warn!("[sessions] legacy snapshot unavailable, retaining active index");
            }
            return Ok(());
        }
        Err(_) => {
            crate::ulog_warn!("[sessions] unreadable legacy path, retaining active index");
            return Ok(());
        }
    };
    if !signature.is_empty() && previous.as_ref().is_some_and(|p| p.stamp == signature) {
        crate::ulog_info!(
            "[session-index] action=startup result=unchanged json_read=false imported=0"
        );
        return Ok(());
    }
    report(1);
    let Ok(input) = fs::read(root.join(LEGACY)) else {
        crate::ulog_warn!("[sessions] cannot read legacy file, retaining active index");
        return Ok(());
    };
    let hash = digest(&input);
    verify(root, &signature, &hash)?;
    if let Some(old) = &previous {
        if hash == old.digest {
            record(&db, &signature, &hash, old.exported_seq)?;
            crate::ulog_info!("[session-index] action=startup result=digest_match imported=0");
            return Ok(());
        }
    }
    // A bad secondary file must not disable a healthy primary store. Don't
    // advance the stamp or allow exit to replace unresolved input.
    let (raw_rows, damaged) = recovery::split(&input).unwrap_or_else(|_| (vec![], true));
    // A pre-extension database with deletions and an unknown legacy file has
    // no reliable baseline for IDs created and removed after first migration.
    let ambiguous = previous.is_none()
        && db.query_row("SELECT last_delete>0 FROM catalog", [], |r| {
            r.get::<_, bool>(0)
        })?;
    let before = sequence(&db)?;
    let (incoming, mut unresolved, complete) = candidates(&db, root, &raw_rows, ambiguous, report)?;
    if damaged || !complete {
        let incoming_ids = incoming
            .iter()
            .map(|(id, _)| id.to_ascii_lowercase())
            .collect();
        recovery::reserve_body_names(root, &incoming_ids, &mut unresolved);
    }
    let complete = complete && !damaged;
    report(95);
    if !quiet()? {
        return Err("session writer active".into());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if sequence(&tx)? != before {
        return Err("session writer active".into());
    }
    for id in unresolved {
        tx.execute(
            "INSERT OR IGNORE INTO unresolved_sessions SELECT ?1
             WHERE NOT EXISTS(SELECT 1 FROM sessions WHERE id=?1 COLLATE NOCASE)
               AND NOT EXISTS(SELECT 1 FROM deleted_sessions WHERE id=?1)",
            [id],
        )?;
    }
    let imported = incoming.len();
    if !incoming.is_empty() {
        tx.execute("UPDATE catalog SET seq=seq+1 WHERE id=1", [])?;
        let mut insert = tx.prepare(
            "INSERT INTO sessions(id,body,rev) SELECT ?1,?2,seq FROM catalog
            WHERE NOT EXISTS(SELECT 1 FROM deleted_sessions WHERE id=?1)
              AND NOT EXISTS(SELECT 1 FROM pending_removals WHERE id=?1)",
        )?;
        for (id, body) in incoming {
            tx.execute("DELETE FROM unresolved_sessions WHERE id=?", [&id])?;
            if insert.execute(params![id, body])? != 1 {
                return Err("session identity changed".into());
            }
        }
    }
    verify(root, &signature, &hash)?;
    if complete {
        // Even a legacy edit containing only previously known IDs must not
        // become authoritative. Refresh from SQLite on the next clean exit.
        record(&tx, &signature, &hash, -1)?;
    } else {
        crate::ulog_warn!("[sessions] unresolved legacy entries, retaining original input");
    }
    tx.commit()?;
    crate::ulog_info!(
        "[session-index] action=startup result=reconciled imported={imported} complete={complete}"
    );
    Ok(())
}

type Candidates<'a> = (Vec<(String, Cow<'a, str>)>, HashSet<String>, bool);

fn candidates<'a>(
    db: &Connection,
    root: &Path,
    raw_rows: &[&'a serde_json::value::RawValue],
    ambiguous: bool,
    report: &mut dyn FnMut(u64),
) -> Result<Candidates<'a>> {
    let mut incoming = Vec::new();
    let mut complete = true;
    let mut seen = HashSet::new();
    let mut conflicts = HashSet::new();
    let mut lookup = db.prepare(
        "SELECT (SELECT body FROM sessions WHERE id=?1 COLLATE NOCASE),
            EXISTS(SELECT 1 FROM deleted_sessions WHERE id=?1),
            EXISTS(SELECT 1 FROM pending_removals WHERE id=?1)",
    )?;
    let mut invalid = db.prepare(INVALID_ROW)?;
    for (offset, raw) in raw_rows.iter().enumerate() {
        if offset % 256 == 0 {
            report(2 + offset as u64 * 90 / raw_rows.len() as u64);
        }
        let Ok(identity) = serde_json::from_str::<Identity>(raw.get()) else {
            recovery::reserve_ids(db, raw.get(), &mut conflicts)?;
            complete = false;
            continue;
        };
        let id = &identity.id;
        if !seen.insert(id.to_ascii_lowercase()) {
            conflicts.insert(id.to_ascii_lowercase());
            complete = false;
            continue;
        }
        let (active, deleted, pending): (Option<String>, bool, bool) =
            lookup.query_row([id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        if let Some(current) = active {
            complete &= serde_json::from_str::<Identity>(&current)
                .is_ok_and(|known| identity.same_session(&known));
            continue;
        }
        if deleted {
            continue;
        }
        let v2 = identity.transcript_format.is_some()
            || (crate::session_transcript::is_valid_session_id(id)
                && root
                    .join("sessions-v2")
                    .join(format!("{id}.jsonl"))
                    .try_exists()
                    .unwrap_or(true));
        if pending
            || ambiguous
            || identity.agent_dir.trim().is_empty()
            || identity
                .project_id
                .as_ref()
                .is_some_and(|id| id.trim().is_empty())
            || !validate_row(raw.get(), &mut invalid)?
                .is_some_and(|row| valid_body(root, id, &row, v2).unwrap_or(false))
        {
            if !pending && crate::session_transcript::is_valid_session_id(id) {
                conflicts.insert(id.to_ascii_lowercase());
            }
            complete = false;
            continue;
        }
        let body = if v2 && identity.transcript_format.is_none() {
            recovery::with_v2_format(raw.get())
        } else {
            Cow::Borrowed(raw.get())
        };
        incoming.push((identity.id, body));
    }
    if !conflicts.is_empty() {
        incoming.retain(|(id, _)| !conflicts.contains(&id.to_ascii_lowercase()));
    }
    Ok((incoming, conflicts, complete))
}
