//! Rust owns activation. All later opens (including Node) require an existing,
//! identified store. A missing or unreadable database never means "no sessions".
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

mod compatibility;
mod recovery;
pub(crate) use compatibility::needs_first_snapshot;
use compatibility::publish;
#[cfg(test)]
mod compatibility_tests;

pub(crate) const DIRECTORY: &str = "sessions.sqlite";
const ARCHIVE: &str = "sessions.json.pre-sqlite";
const LEGACY: &str = "sessions.json";
const SCHEMA: &str = include_str!("session_index.sql");
type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;

fn durable(path: &Path, data: &[u8]) -> Result<()> {
    let mut f = fs::File::create_new(path)?;
    f.write_all(data)?;
    f.sync_all()?;
    Ok(())
}

fn configure(db: &Connection) -> Result<()> {
    db.busy_timeout(Duration::from_secs(2))?;
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;")?;
    if !db.query_row(
        "SELECT (SELECT journal_mode FROM pragma_journal_mode)='wal'
            AND (SELECT synchronous FROM pragma_synchronous)=2
            AND (SELECT fullfsync FROM pragma_fullfsync)=1",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Err("session storage durability check failed".into());
    }
    Ok(())
}

// Keep WAL/SHM alive while observing them. Repeated last-close cleanup
// otherwise produces new filesystem events from the observer's own reads.
pub(crate) fn observer(root: &Path) -> std::result::Result<Connection, String> {
    open(root).map_err(unavailable)
}

fn open(root: &Path) -> Result<Connection> {
    if !root.join(ARCHIVE).try_exists()? {
        return Err("session activation incomplete".into());
    }
    verify_connection(root)
}

fn verify_connection(root: &Path) -> Result<Connection> {
    let dir = root.join(DIRECTORY);
    let identity = fs::read_to_string(dir.join("identity"))?;
    let db = Connection::open_with_flags(
        dir.join("index.db"),
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    configure(&db)?;
    let actual: String = db.query_row(
        "SELECT store_id FROM catalog WHERE id=1
         AND (SELECT application_id FROM pragma_application_id)=1296124233
         AND (SELECT user_version FROM pragma_user_version)=1",
        [],
        |r| r.get(0),
    )?;
    if identity.is_empty() || actual != identity {
        return Err("session storage identity mismatch".into());
    }
    Ok(db)
}

fn check(db: &Connection) -> Result<()> {
    if db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok" {
        return Err("session storage integrity check failed".into());
    }
    Ok(())
}

fn legacy_bytes(root: &Path) -> Result<Option<Vec<u8>>> {
    match fs::read(root.join(LEGACY)) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn has_history(root: &Path) -> Result<bool> {
    for name in ["sessions", "sessions-v2"] {
        let dir = root.join(name);
        if dir.try_exists()? {
            for entry in fs::read_dir(dir)? {
                if matches!(
                    entry?.path().extension().and_then(|s| s.to_str()),
                    Some("jsonl" | "json")
                ) {
                    return Ok(true);
                }
            }
        }
    }
    for entry in fs::read_dir(root)? {
        if entry?
            .file_name()
            .to_string_lossy()
            .starts_with("sessions.json.")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

// Compare decimal values without relying on binary rounding or the spelling
// of the exponent. A later JSON.stringify must not silently change extensions.
fn decimal_parts(token: &str) -> Result<(String, i64)> {
    let (mantissa, exponent) = match token.split_once(['e', 'E']) {
        Some((m, e)) => (m, i64::from(e.parse::<i32>()?)),
        None => (token, 0),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{whole}{fraction}");
    let significant = digits.trim_start_matches('0').trim_end_matches('0');
    if significant.is_empty() {
        return Ok((String::new(), 0));
    }
    let power = exponent - fraction.len() as i64
        + (digits.len() - digits.trim_end_matches('0').len()) as i64;
    Ok((significant.to_owned(), power))
}

// The input has already passed RawValue's JSON syntax check. Inspect only
// numeric tokens outside strings. SQLite json_tree rounds real atoms itself.
fn check_numbers(raw: &str) -> Result<()> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    i += if bytes[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'0'..=b'9' => {
                let start = i;
                while i < bytes.len()
                    && matches!(bytes[i], b'0'..=b'9' | b'e' | b'E' | b'.' | b'-' | b'+')
                {
                    i += 1;
                }
                let token = &raw[start..i];
                if token.contains(['e', 'E', '.']) {
                    let value = token.parse::<f64>()?;
                    if !value.is_finite()
                        || decimal_parts(token)? != decimal_parts(&serde_json::to_string(&value)?)?
                    {
                        return Err("unsupported session number".into());
                    }
                }
            }
            _ => i += 1,
        }
    }
    Ok(())
}

// Older previews could end halfway through a UTF-16 pair. Preserve the source
// verbatim in SQLite and the archive. Only Rust's Unicode view needs repair.
fn projection(raw: &str) -> Result<Value> {
    match serde_json::from_str(raw) {
        Ok(value) => return Ok(value),
        Err(e) if !raw.contains("\\u") => return Err(e.into()),
        Err(_) => {}
    }
    let escape = |offset: usize| {
        raw.get(offset..offset + 6)
            .and_then(|s| s.strip_prefix("\\u"))
            .and_then(|s| u16::from_str_radix(s, 16).ok())
    };
    let mut view = raw.as_bytes().to_vec();
    let mut i = 0;
    while i < view.len() {
        if view[i] != b'\\' {
            i += 1;
            continue;
        }
        match escape(i) {
            Some(0xd800..=0xdbff) if matches!(escape(i + 6), Some(0xdc00..=0xdfff)) => i += 12,
            Some(0xd800..=0xdfff) => {
                view[i + 2..i + 6].copy_from_slice(b"fffd");
                i += 6;
            }
            _ => i += 2,
        }
    }
    Ok(serde_json::from_slice(&view)?)
}

const INVALID_ROW: &str =
    "SELECT EXISTS (SELECT 1 FROM json_tree(?1) GROUP BY parent,key HAVING count(*)>1)
              OR EXISTS (SELECT 1 FROM json_tree(?1) WHERE type='integer'
                         AND atom NOT BETWEEN -9007199254740991 AND 9007199254740991),
            json_extract(?1,'$.agentDir'), json_extract(?1,'$.projectId')";

// SQLite can return invalid UTF-8 for a lone surrogate. Display text may
// use a replacement character, but never use a repaired execution identity.
// The import and binding queries both select agentDir and projectId at 1,2.
fn workspace_dir<'a>(row: &'a rusqlite::Row<'_>) -> rusqlite::Result<Option<&'a str>> {
    if row.get_ref(2)?.as_str_or_null().is_err() {
        return Ok(None);
    }
    Ok(row
        .get_ref(1)?
        .as_str()
        .ok()
        .filter(|path| !path.trim().is_empty() && !path.contains('\0')))
}

// Only metadata determines whether the row can be imported. An unreadable
// or conflicting transcript is a per-session concern at the point of use.
fn validate_row(raw: &str, invalid: &mut rusqlite::Statement<'_>) -> Result<Option<Value>> {
    let Ok(row) = projection(raw) else {
        return Ok(None);
    };
    if !row["id"]
        .as_str()
        .is_some_and(crate::session_transcript::is_valid_session_id)
        || !row["agentDir"].is_string()
        || row
            .get("transcriptFormat")
            .is_some_and(|v| v.as_f64() != Some(2.0))
        || check_numbers(raw).is_err()
        || invalid.query_row([raw], |r| {
            Ok(r.get::<_, bool>(0)? || workspace_dir(r)?.is_none())
        })?
    {
        return Ok(None);
    }
    Ok(Some(row))
}

fn build(root: &Path, dir: &Path, input: Option<&[u8]>, report: &mut dyn FnMut(u64)) -> Result<()> {
    let bytes = input.unwrap_or(b"[]");
    durable(&dir.join("original.json"), bytes)?;
    if fs::read(dir.join("original.json"))? != bytes {
        return Err("session backup mismatch".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    durable(&dir.join("identity"), id.as_bytes())?;
    let mut db = Connection::open(dir.join("index.db"))?;
    db.execute_batch("PRAGMA journal_mode=WAL;")?;
    configure(&db)?;
    let tx = db.transaction()?;
    tx.execute_batch(SCHEMA)?;
    tx.execute_batch(recovery::SCHEMA)?;
    tx.execute("INSERT INTO catalog VALUES(1,?1,0,0)", [id])?;
    recovery::import(root, dir, &tx, bytes, report)?;
    tx.commit()?;
    report(90);
    check(&db)?;
    if db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
        r.get::<_, i64>(0)
    })? != 0
    {
        return Err("checkpoint failed".into());
    }
    db.close().map_err(|(_, e)| e)?;
    Ok(crate::durable_fs::sync_directory(dir)?)
}

// The single directory rename is the commit point. The archive outside the
// directory is independent evidence even if the entire directory disappears.
fn migrate(
    root: &Path,
    quiet: impl Fn() -> Result<bool>,
    report: &mut dyn FnMut(u64),
) -> Result<()> {
    let active = root.join(DIRECTORY);
    if root.join(ARCHIVE).try_exists()? {
        return compatibility::reconcile(root, quiet, report);
    }
    if !active.try_exists()? {
        if !quiet()? {
            return Err("session writer active".into());
        }
        let input = legacy_bytes(root)?;
        if input.is_none() && has_history(root)? {
            return Err("legacy index missing".into());
        }
        let candidate = tempfile::Builder::new()
            .prefix(".sessions-import-")
            .tempdir_in(root)?;
        build(root, candidate.path(), input.as_deref(), report)?;
        report(96);
        if !quiet()? || input != legacy_bytes(root)? {
            return Err("session writer active".into());
        }
        crate::durable_fs::rename_directory_noreplace(candidate.path(), &active)?;
        crate::durable_fs::sync_directory(root)?;
    }
    let mut db = verify_connection(root)?;
    check(&db)?;
    ensure_recovery_schema(&db)?;
    if !quiet()? {
        return Err("session writer active".into());
    }
    let original = fs::read(active.join("original.json"))?;
    if !compatibility::activate_original(root, &mut db, &original)? {
        // A previous host committed the directory but never published the
        // marker. The user could have used the older release in between.
        return compatibility::reconcile(root, quiet, report);
    }
    crate::ulog_info!("[session-index] action=startup result=activated");
    Ok(())
}

fn quiet(
    root: &Path,
    first_probe: bool,
    writers_active: impl FnOnce(bool) -> bool,
) -> Result<bool> {
    let pid = match fs::read(root.join("app.lock")) {
        Ok(bytes) => std::str::from_utf8(&bytes)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .filter(|pid| *pid > 0),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if let Some(pid) = pid {
        if pid != std::process::id() && crate::process_cleanup::is_myagents_pid(pid) {
            return Ok(false);
        }
    }
    // A truncated lock is not proof that a process died. Still check the
    // actual writers, just as for a missing lock. Windows uses Job Objects.
    #[cfg(unix)]
    let recover = first_probe
        && pid.is_some_and(|pid| {
            pid == std::process::id()
                || i32::try_from(pid)
                    .is_ok_and(|pid| crate::utils::file_lock::is_pid_alive(pid) == Some(false))
        });
    #[cfg(not(unix))]
    let recover = {
        let _ = first_probe;
        false
    };
    Ok(!writers_active(recover))
}

// Every legacy Node writer of sessions.lock and *.jsonl.lock was started
// with SIDECAR_MARKER (see append_sidecar_entrypoint_args). An inaccessible
// command line is not evidence of PID reuse. Never log a peer's arguments.
fn known_non_sidecar(executable: Option<&str>, cmd: &str) -> bool {
    executable.is_some_and(|exe| !exe.is_empty())
        && !cmd.trim().is_empty()
        && !cmd.contains(crate::sidecar::SIDECAR_MARKER)
}

fn unrelated_to_sidecar(pid: u32) -> bool {
    crate::process_cleanup::find_live_processes_by_pid(&[pid])
        .iter()
        .any(|process| known_non_sidecar(process.exe.as_deref(), &process.cmd))
}

// Recovery of an individual transcript is optional. If a directory cannot be
// inspected, leave it to the per-session compatibility fence. Never turn a
// single inaccessible transcript into an application-wide activation failure.
fn legacy_transcript_locks(root: &Path) -> Vec<PathBuf> {
    let directory = root.join("session-locks");
    if !directory.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir())
            && entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_suffix(".jsonl.lock"))
                .is_some_and(crate::session_transcript::is_valid_session_id)
        {
            paths.push(entry.path());
        }
    }
    paths
}

fn ensure_recovery_schema(db: &Connection) -> Result<()> {
    if !db.table_exists(None, "removal_evidence")?
        || !db.table_exists(None, "unresolved_sessions")?
    {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch(recovery::SCHEMA)?;
        tx.commit()?;
    }
    Ok(())
}

fn activate(
    root: &Path,
    probe: impl Fn(bool) -> Result<bool>,
    report: &mut dyn FnMut(u64),
) -> Result<()> {
    fs::create_dir_all(root)?;
    let activated = root.join(ARCHIVE).try_exists()?;
    let locks = legacy_transcript_locks(root);
    let legacy = root.join("sessions.lock");
    if activated {
        let db = open(root)?;
        if db.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))? != "ok" {
            return Err("session database damaged".into());
        }
        ensure_recovery_schema(&db)?;
        if locks.is_empty()
            && !legacy.try_exists()?
            && !root.join("app.lock").try_exists()?
            && compatibility::unchanged(root, &db)?
        {
            crate::ulog_info!(
                "[session-index] action=startup result=unchanged json_read=false imported=0"
            );
            return Ok(());
        }
    }
    // Serialize recovery *before* inspecting the old PID locks. Two upgrading
    // hosts must not race a stale observation against the next lock owner.
    // As with transcript guards, the OS releases this reservation on death.
    let mut guard = Connection::open(root.join("sessions-upgrade.guard"))?;
    guard.busy_timeout(Duration::from_secs(5))?;
    let _reservation = guard.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let start = Instant::now();
    let quiet = || probe(false);
    let mut first = true;
    while !probe(first)? {
        first = false;
        report(0);
        if start.elapsed() >= Duration::from_secs(5) {
            return Err("session writer active".into());
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    for path in locks {
        crate::utils::file_lock::retire_legacy_node_lock(&path, unrelated_to_sidecar);
        crate::utils::file_lock::retire_ownerless_transcript_lock(&path);
    }
    crate::utils::file_lock::retire_legacy_node_lock(&legacy, unrelated_to_sidecar);
    // A stale compatibility lock cannot invalidate an unchanged, verified
    // primary. We still fence real writers and never write the legacy file here.
    if activated && compatibility::unchanged(root, &open(root)?)? {
        crate::ulog_info!(
            "[session-index] action=startup result=unchanged json_read=false imported=0"
        );
        return Ok(());
    }
    crate::utils::file_lock::with_file_lock_blocking(&legacy, Default::default(), || {
        Ok(migrate(root, quiet, report))
    })?
}

#[cfg(test)]
fn initialize(root: &Path, quiet: impl Fn() -> Result<bool>) -> Result<()> {
    activate(root, |_| quiet(), &mut |_| {})
}

fn reason(error: &Error) -> &'static str {
    use rusqlite::ErrorCode;
    use std::io::ErrorKind;
    if matches!(
        error.downcast_ref::<crate::utils::file_lock::FileLockError>(),
        Some(crate::utils::file_lock::FileLockError::Busy { .. })
    ) {
        return "sessions.busy";
    }
    if let Some(e) = error.downcast_ref::<std::io::Error>() {
        match e.kind() {
            ErrorKind::StorageFull => return "sessions.space",
            ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => {
                return "sessions.access"
            }
            ErrorKind::NotFound => return "sessions.missing",
            _ => {}
        }
    }
    if let Some(e) = error.downcast_ref::<rusqlite::Error>() {
        match e.sqlite_error_code() {
            Some(ErrorCode::DiskFull) => return "sessions.space",
            Some(ErrorCode::ReadOnly | ErrorCode::PermissionDenied) => return "sessions.access",
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => return "sessions.busy",
            _ => {}
        }
    }
    match error.to_string().as_str() {
        "session writer active" => "sessions.busy",
        "invalid session index" | "no recoverable session metadata" => "sessions.invalid",
        "active database missing"
        | "legacy index missing"
        | "legacy index missing at activation" => "sessions.missing",
        _ => "sessions.unavailable",
    }
}

pub(crate) fn publish_compatibility_snapshot() -> std::result::Result<(), String> {
    let root = crate::app_dirs::myagents_data_dir().ok_or("home unavailable")?;
    publish(&root).map_err(|error| reason(&error).to_owned())
}

/// Only the setup work independent of session identity may overlap activation.
/// The progress window and retry dialog must remain on the main thread.
pub(crate) struct Startup {
    progress: std::sync::mpsc::Receiver<u64>,
    worker: std::thread::JoinHandle<Result<()>>,
}

pub(crate) fn begin_startup() -> Startup {
    let (tx, progress) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let root = crate::app_dirs::myagents_data_dir().ok_or("home unavailable")?;
        activate(
            &root,
            |first| quiet(&root, first, crate::process_cleanup::legacy_writers_active),
            &mut |percent| {
                let _ = tx.send(percent);
            },
        )
    });
    Startup { progress, worker }
}

pub(crate) fn startup(app: &tauri::App, mut pending: Startup) -> Option<tauri::Window> {
    use tauri::window::{ProgressBarState, ProgressBarStatus, WindowBuilder};
    let mut progress: Option<tauri::Window> = None;
    loop {
        let started = Instant::now();
        let mut last = None;
        let mut report = |percent: u64| {
            if started.elapsed() < Duration::from_millis(750) || last == Some(percent) {
                return;
            }
            last = Some(percent);
            let locale = crate::i18n::current_locale();
            let title = if percent == 0 {
                crate::i18n::t("sessions.waiting", locale).to_owned()
            } else {
                format!(
                    "{} {percent}%",
                    crate::i18n::t("sessions.migrating", locale)
                )
            };
            // A native title and taskbar indicator suffice during setup. No
            // WebView, application commands or Sidecar may start yet.
            if progress.is_none() {
                progress = WindowBuilder::new(app, "session-upgrade")
                    .title(&title)
                    .inner_size(440., 4.)
                    .center()
                    .closable(false)
                    .minimizable(false)
                    .maximizable(false)
                    .resizable(false)
                    .build()
                    .ok();
            }
            if let Some(window) = &progress {
                let _ = window.set_title(&title);
                let _ = window.show();
                let _ = window.set_progress_bar(ProgressBarState {
                    status: Some(if percent == 0 {
                        ProgressBarStatus::Indeterminate
                    } else {
                        ProgressBarStatus::Normal
                    }),
                    progress: Some(percent),
                });
            }
        };
        let mut current = 0;
        loop {
            match pending.progress.recv_timeout(Duration::from_millis(750)) {
                Ok(percent) => current = percent,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
            report(current);
        }
        let result = pending
            .worker
            .join()
            .unwrap_or_else(|_| Err("session startup interrupted".into()));
        if let Some(window) = &progress {
            let _ = window.set_progress_bar(ProgressBarState {
                status: Some(ProgressBarStatus::None),
                progress: None,
            });
            let _ = window.hide();
        }
        let Err(error) = result else { return progress };
        let locale = crate::i18n::current_locale();
        let reason = reason(&error);
        let category = if let Some(sql) = error.downcast_ref::<rusqlite::Error>() {
            format!("sqlite_{:?}", sql.sqlite_error_code())
        } else if let Some(io) = error.downcast_ref::<std::io::Error>() {
            format!("io_{:?}", io.kind())
        } else {
            match error.to_string().as_str() {
                "session database damaged" | "session storage integrity check failed" => {
                    "integrity"
                }
                "session storage identity mismatch" => "identity",
                "session backup mismatch" => "backup",
                "legacy index changed during handoff" => "legacy_changed",
                "session storage durability check failed" => "durability",
                _ => "activation",
            }
            .to_owned()
        };
        crate::ulog_warn!("[session-index] action=startup result=failed reason={reason} category={category} progress={current}");
        let retry = crate::i18n::t("sessions.retry", locale);
        let response = rfd::MessageDialog::new()
            .set_title("MyAgents")
            .set_description(crate::i18n::t(reason, locale))
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                retry.into(),
                crate::i18n::t("tray.exit", locale).into(),
            ))
            .show();
        if response != rfd::MessageDialogResult::Ok
            && response != rfd::MessageDialogResult::Custom(retry.into())
        {
            std::process::exit(1);
        }
        pending = begin_startup();
    }
}

fn unavailable(_: impl std::fmt::Display) -> String {
    "Session metadata unavailable".to_owned()
}

fn read_rows(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(sql)?;
    let mut cursor = stmt.query(args)?;
    let mut rows = Vec::new();
    while let Some(row) = cursor.next()? {
        rows.push(projection(row.get_ref(0)?.as_str()?)?);
    }
    Ok(rows)
}

/// Only a confirmed absence can authorize rotating a binding, and only a
/// confirmed row can release authority for an unpublished Session birth.
pub(crate) fn exists(id: &str) -> std::result::Result<bool, String> {
    let root = crate::app_dirs::myagents_data_dir().ok_or("Home directory unavailable")?;
    indexed(&open(&root).map_err(unavailable)?, id)
}

fn indexed(db: &Connection, id: &str) -> std::result::Result<bool, String> {
    let resolved = db
        .query_row(
            "SELECT id,json_extract(body,'$.agentDir'),json_extract(body,'$.projectId')
             FROM sessions WHERE id=?1
             UNION ALL SELECT id,NULL,NULL FROM unresolved_sessions WHERE id=?1",
            [id],
            |row| Ok(workspace_dir(row)?.is_some()),
        )
        .optional()
        .map_err(unavailable)?;
    match resolved {
        Some(false) => Err("Session identity needs recovery".to_owned()),
        Some(true) => Ok(true),
        None => Ok(false),
    }
}

pub(crate) fn one(root: &Path, id: &str) -> std::result::Result<Option<Value>, String> {
    let db = open(root).map_err(unavailable)?;
    let body: Option<String> = db
        .query_row("SELECT body FROM sessions WHERE id=?", [id], |r| r.get(0))
        .optional()
        .map_err(unavailable)?;
    body.map(|s| projection(&s))
        .transpose()
        .map_err(unavailable)
}

pub(crate) fn restore_paths(
    root: &Path,
    ids: &BTreeSet<String>,
) -> std::result::Result<Vec<Value>, String> {
    let db = open(root).map_err(unavailable)?;
    let mut stmt = db
        .prepare(
            "SELECT id,json_extract(body,'$.agentDir'),json_extract(body,'$.projectId')
         FROM sessions WHERE id IN (SELECT value FROM json_each(?1))
         UNION ALL SELECT value,NULL,NULL
         FROM json_each(?1) WHERE value COLLATE NOCASE IN (SELECT id FROM unresolved_sessions)",
        )
        .map_err(unavailable)?;
    let rows = stmt
        .query_map([serde_json::to_string(ids).map_err(unavailable)?], |row| {
            let id: String = row.get(0)?;
            Ok(match workspace_dir(row)? {
                Some(dir) => serde_json::json!({"id":id,"agentDir":dir}),
                None => serde_json::json!({"id":id,"unresolved":1}),
            })
        })
        .map_err(unavailable)?;
    rows.collect::<rusqlite::Result<Vec<_>>>()
        .map_err(unavailable)
}

pub(crate) fn list(
    root: &Path,
    ids: Option<&BTreeSet<String>>,
    projects: Option<&[&str]>,
) -> std::result::Result<Vec<Value>, String> {
    if ids.is_some_and(BTreeSet::is_empty) {
        return Ok(Vec::new());
    }
    let db = open(root).map_err(unavailable)?;
    if let Some(ids) = ids {
        read_rows(&db,
            "SELECT body FROM sessions WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid",
            [serde_json::to_string(ids).map_err(unavailable)?])
    } else if let Some(projects) = projects {
        read_rows(&db,
            "SELECT body FROM sessions WHERE json_extract(body,'$.projectId') IN (SELECT value FROM json_each(?)) OR json_extract(body,'$.projectId') IS NULL ORDER BY rowid",
            [serde_json::to_string(projects).map_err(unavailable)?])
    } else {
        read_rows(&db,"SELECT body FROM sessions ORDER BY rowid",[])
    }.map_err(unavailable)
}

#[derive(Clone, Debug)]
pub(crate) struct Version {
    store: String,
    seq: i64,
}
pub(crate) struct Changes {
    pub version: Version,
    pub rows: Vec<Value>,
    // None means a complete baseline. A deletion only needs current IDs.
    pub selected: Option<Selection>,
}

pub(crate) struct Selection {
    pub touched: HashSet<String>,
    live: Option<HashSet<String>>,
}

impl Selection {
    pub fn affects(&self, id: &str) -> bool {
        self.touched.contains(id) || self.live.as_ref().is_some_and(|ids| !ids.contains(id))
    }
    pub fn is_empty(&self) -> bool {
        self.touched.is_empty() && self.live.is_none()
    }
    pub fn include_deleted(&mut self, previous: &HashMap<String, Value>) {
        if let Some(live) = &self.live {
            self.touched
                .extend(previous.keys().filter(|key| !live.contains(*key)).cloned());
        }
    }
}

pub(crate) fn changes(
    root: &Path,
    since: Option<&Version>,
    files: &std::collections::HashSet<String>,
) -> std::result::Result<Changes, String> {
    let mut db = open(root).map_err(unavailable)?;
    let tx = db.transaction().map_err(unavailable)?;
    let (version, deleted) = tx
        .query_row(
            "SELECT store_id,seq,last_delete FROM catalog WHERE id=1",
            [],
            |r| {
                Ok((
                    Version {
                        store: r.get(0)?,
                        seq: r.get(1)?,
                    },
                    r.get::<_, i64>(2)?,
                ))
            },
        )
        .map_err(unavailable)?;
    let (rows, selected) = if let Some(old) =
        since.filter(|old| old.store == version.store && old.seq <= version.seq)
    {
        let rows = if version.seq == old.seq && files.is_empty() {
            Vec::new()
        } else {
            read_rows(
                &tx,
                "SELECT body FROM sessions WHERE rev>?1 OR id IN (SELECT value FROM json_each(?2))",
                params![old.seq, serde_json::to_string(files).map_err(unavailable)?],
            )
            .map_err(unavailable)?
        };
        let mut selected = files.clone();
        selected.extend(
            rows.iter()
                .filter_map(|r| r["id"].as_str().map(str::to_string)),
        );
        let live = if old.seq < deleted {
            let mut ids = tx.prepare("SELECT id FROM sessions").map_err(unavailable)?;
            let cursor = ids
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(unavailable)?;
            Some(
                cursor
                    .collect::<rusqlite::Result<HashSet<_>>>()
                    .map_err(unavailable)?,
            )
        } else {
            None
        };
        (
            rows,
            Some(Selection {
                touched: selected,
                live,
            }),
        )
    } else {
        (
            read_rows(&tx, "SELECT body FROM sessions ORDER BY rowid", []).map_err(unavailable)?,
            None,
        )
    };
    Ok(Changes {
        version,
        rows,
        selected,
    })
}

/// SQLite opens WAL read-write even for a query. Linux CLOSE_WRITE on the
/// observer's own handle is not a commit. Data changes still issue Modify.
pub(crate) fn ignore_access(kind: notify_debouncer_full::notify::EventKind, path: &Path) -> bool {
    use notify_debouncer_full::notify::{
        event::{AccessKind, AccessMode},
        EventKind,
    };
    match kind {
        EventKind::Access(
            AccessKind::Open(_) | AccessKind::Read | AccessKind::Close(AccessMode::Read),
        ) => true,
        EventKind::Access(_) => is_index_file(path),
        _ => false,
    }
}

pub(crate) fn is_index_file(path: &Path) -> bool {
    path.parent()
        .and_then(Path::file_name)
        .is_some_and(|v| v == DIRECTORY)
        && matches!(
            path.file_name().and_then(|s| s.to_str()),
            Some("index.db" | "index.db-wal")
        )
}

pub(crate) fn mark_maintenance(
    root: &Path,
    tasks: HashMap<String, String>,
) -> std::result::Result<usize, String> {
    let mut db = open(root).map_err(unavailable)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(unavailable)?;
    let mut changed = 0;
    for (id, kind) in tasks {
        changed += tx
            .execute(
                "UPDATE sessions SET body=json_set(body,'$.systemMaintenanceKind',?1),
             rev=(SELECT seq+1 FROM catalog)
             WHERE json_extract(body,'$.cronTaskId')=?2
               AND json_extract(body,'$.systemMaintenanceKind') IS NOT ?1",
                params![kind, id],
            )
            .map_err(unavailable)?;
    }
    if changed > 0 {
        tx.execute("UPDATE catalog SET seq=seq+1 WHERE id=1", [])
            .map_err(unavailable)?;
    }
    tx.commit().map_err(unavailable)?;
    Ok(changed)
}

#[cfg(test)]
pub(crate) fn seed(root: &Path, rows: &Value) {
    fs::create_dir_all(root).unwrap();
    if !root.join(DIRECTORY).exists() {
        fs::write(root.join(LEGACY), "[]").unwrap();
        initialize(root, || Ok(true)).unwrap();
    }
    let mut db = open(root).unwrap();
    let tx = db.transaction().unwrap();
    tx.execute_batch("DELETE FROM sessions; UPDATE catalog SET seq=seq+1,last_delete=seq+1;")
        .unwrap();
    for row in rows.as_array().unwrap() {
        tx.execute(
            "INSERT INTO sessions VALUES(?1,?2,(SELECT seq FROM catalog))",
            params![row["id"].as_str().unwrap(), row.to_string()],
        )
        .unwrap();
    }
    tx.commit().unwrap();
}

/// Run tests that require a *known empty* index in an isolated process.
/// An unreadable or absent production store is a different state.
#[cfg(test)]
pub(crate) fn run_in_empty_profile() -> bool {
    const FLAG: &str = "MYAGENTS_TEST_EMPTY_INDEX_HOME";
    if let Some(home) = std::env::var_os(FLAG) {
        assert_eq!(dirs::home_dir().unwrap(), std::path::PathBuf::from(home));
        return true;
    }
    let dir = tempfile::tempdir().unwrap();
    initialize(&dir.path().join(".myagents"), || Ok(true)).unwrap();
    let output = crate::process_cmd::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            std::thread::current().name().unwrap(),
            "--nocapture",
        ])
        .env(FLAG, dir.path())
        .env("HOME", dir.path())
        .env("USERPROFILE", dir.path())
        .output()
        .unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashSet;

    const ORIGINAL: &str = "\u{feff}[{\"id\":\"old\",\"agentDir\":\"C:\\\\项目\",\"unknown\":[null,{\"a\":1}]},{\"id\":\"new\",\"transcriptFormat\":2,\"agentDir\":\"/work\",\"projectId\":null,\"cronTaskId\":\"task\",\"pendingDshInputs\":[{\"x\":1}]}]";
    fn legacy() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(LEGACY), ORIGINAL).unwrap();
        dir
    }

    #[test]
    fn incomplete_host_lock_does_not_prevent_upgrade_or_authorize_cleanup() {
        for invalid in ["", "truncated", "0"] {
            let dir = legacy();
            let root = dir.path();
            fs::write(root.join("app.lock"), invalid).unwrap();
            assert!(!quiet(root, true, |recover| {
                assert!(!recover);
                true
            })
            .unwrap());
            initialize(root, || quiet(root, false, |_| false)).unwrap();
            assert!(root.join(ARCHIVE).exists());
        }
    }

    #[cfg(unix)]
    #[test]
    fn first_upgrade_waits_for_orphan_exit_and_rechecks_before_publication() {
        let dir = legacy();
        let root = dir.path();
        fs::write(root.join("app.lock"), std::process::id().to_string()).unwrap();
        let scans = std::cell::Cell::new(0);
        activate(
            root,
            |first| {
                quiet(root, first, |recover| {
                    let count = scans.get();
                    assert_eq!(recover, count == 0);
                    scans.set(count + 1);
                    count == 0
                })
            },
            &mut |_| {},
        )
        .unwrap();
        assert!(scans.get() >= 3);
        assert!(root.join(ARCHIVE).exists());
    }

    #[test]
    fn legacy_process_check_requires_positive_evidence() {
        assert!(!known_non_sidecar(None, "some command"));
        assert!(!known_non_sidecar(Some("node.exe"), ""));
        assert!(!known_non_sidecar(
            Some("node.exe"),
            "node.exe server-dist.js --port 42000 --myagents-sidecar --role session"
        ));
        assert!(known_non_sidecar(Some("other.exe"), "other.exe --run"));
    }

    #[test]
    fn upgrade_recovers_reused_node_pid_without_changing_session_data() {
        let dir = legacy();
        let root = dir.path();
        // The live test host is demonstrably not the Node Sidecar that
        // created these legacy locks. No clock or expiry assumption.
        let owner = format!("node:{}:1\n", std::process::id());
        let index = root.join("sessions.lock");
        let transcript = root.join("session-locks/old.jsonl.lock");
        let other = root.join("session-locks/unrelated.lock");
        for lock in [&index, &transcript, &other] {
            fs::create_dir_all(lock).unwrap();
            fs::write(lock.join("owner"), &owner).unwrap();
        }
        fs::create_dir_all(root.join("sessions")).unwrap();
        let history = root.join("sessions/old.jsonl");
        fs::write(&history, b"preserved").unwrap();
        initialize(root, || Ok(true)).unwrap();
        assert!(!index.exists());
        assert!(!transcript.exists());
        assert_eq!(fs::read_to_string(other.join("owner")).unwrap(), owner);
        assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), ORIGINAL.as_bytes());
        assert_eq!(fs::read(history).unwrap(), b"preserved");
        assert_eq!(list(root, None, None).unwrap().len(), 2);
    }

    #[test]
    fn already_activated_profile_respects_old_writers_and_recovers_once_quiet() {
        let dir = legacy();
        let root = dir.path();
        initialize(root, || Ok(true)).unwrap();
        let lock = root.join("session-locks/old.jsonl.lock");
        fs::create_dir_all(&lock).unwrap();
        fs::write(lock.join("owner"), format!("node:{}", std::process::id())).unwrap();
        activate(
            root,
            |first| {
                if first {
                    assert!(lock.exists());
                }
                Ok(!first)
            },
            &mut |_| {},
        )
        .unwrap();
        assert!(!lock.exists());
        assert_eq!(list(root, None, None).unwrap().len(), 2);
    }

    #[test]
    fn upgrade_is_lossless_and_does_not_replay_a_backup() {
        let dir = legacy();
        let root = dir.path();
        for file in ["sessions/old.jsonl", "sessions-v2/new.jsonl"] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "untouched").unwrap();
        }
        initialize(root, || Ok(true)).unwrap();
        assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), ORIGINAL.as_bytes());
        assert_eq!(
            fs::read(root.join(DIRECTORY).join("original.json")).unwrap(),
            ORIGINAL.as_bytes()
        );
        for file in ["sessions/old.jsonl", "sessions-v2/new.jsonl"] {
            assert_eq!(fs::read(root.join(file)).unwrap(), b"untouched");
        }
        let before = changes(root, None, &HashSet::new()).unwrap();
        assert_eq!(
            json!(before.rows),
            serde_json::from_str::<Value>(ORIGINAL.trim_start_matches('\u{feff}')).unwrap()
        );
        let edit =
            || mark_maintenance(root, HashMap::from([("task".into(), "memory".into())])).unwrap();
        assert_eq!(edit(), 1);
        assert_eq!(edit(), 0);
        let delta = changes(root, Some(&before.version), &HashSet::new()).unwrap();
        assert_eq!(delta.version.seq, before.version.seq + 1);
        assert_eq!(delta.rows.len(), 1);
        assert_eq!(delta.rows[0]["pendingDshInputs"], json!([{"x":1}]));
        open(root).unwrap().execute_batch("BEGIN IMMEDIATE; DELETE FROM sessions WHERE id='old'; UPDATE catalog SET last_delete=seq+1,seq=seq+1; COMMIT;").unwrap();
        initialize(root, || panic!("active users bypass legacy preflight")).unwrap();
        assert!(one(root, "old").unwrap().is_none());
        let delta = changes(root, Some(&delta.version), &HashSet::new()).unwrap();
        let selection = delta.selected.unwrap();
        assert!(selection.affects("old"));
        assert!(!selection.affects("new"));
        assert!(delta.rows.is_empty());
        assert_eq!(
            one(root, "new").unwrap().unwrap()["systemMaintenanceKind"],
            "memory"
        );
    }

    #[test]
    fn unpaired_legacy_surrogates_are_lossless_and_readable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let body = r#"{"id":"s","agentDir":"/w","title":"\ud83d\ude00|\ud83d|\udc00|\\ud800","extra":[0.1,-1.2e-7,1.234e+24,"1.0000000000000001"]}"#;
        let original = format!("[{body}]");
        fs::write(root.join(LEGACY), &original).unwrap();
        initialize(root, || Ok(true)).unwrap();
        let row = one(root, "s").unwrap().unwrap();
        assert_eq!(row["title"], "😀|�|�|\\ud800");
        assert_eq!(list(root, None, None).unwrap(), vec![row]);
        let stored: String = open(root)
            .unwrap()
            .query_row("SELECT body FROM sessions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(stored, body);
        assert_eq!(fs::read_to_string(root.join(ARCHIVE)).unwrap(), original);
        assert_eq!(
            restore_paths(root, &BTreeSet::from(["s".into()])).unwrap()[0]["agentDir"],
            "/w"
        );
    }

    #[test]
    fn no_verified_rows_never_creates_an_empty_store() {
        for input in [
            "[",
            "[null]",
            r#"[{"id":"a","agentDir":"/w","n":9007199254740993.0}]"#,
            r#"[{"id":"a","agentDir":"/w","extra":{"n":1.0000000000000001}}]"#,
            r#"[{"id":"a","agentDir":"/w"},{"id":"A","agentDir":"/w"}]"#,
            "[{\"id\":\"old\"}]",
            "[{\"id\":\"../x\",\"agentDir\":\"/w\"}]",
            r#"[{"id":"a","agentDir":"/w","id":"b"}]"#,
            r#"[{"id":"a","agentDir":"/w","n":9007199254740993}]"#,
            r#"[{"id":"a","agentDir":"/w"},{"id":"a","agentDir":"/w"}]"#,
            r#"[{"id":"a","agentDir":"/w","transcriptFormat":3}]"#,
        ] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            fs::write(root.join(LEGACY), input).unwrap();
            assert!(initialize(root, || Ok(true)).is_err());
            assert!(!root.join(DIRECTORY).exists());
            assert_eq!(fs::read(root.join(LEGACY)).unwrap(), input.as_bytes());
        }
    }

    #[test]
    fn conflicting_transcripts_do_not_prevent_metadata_import() {
        for file in [
            "sessions/new.json",
            "sessions/new.jsonl",
            "sessions-v2/old.jsonl",
        ] {
            let dir = legacy();
            let root = dir.path();
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "untouched").unwrap();
            fs::remove_file(root.join(LEGACY)).unwrap();
            assert!(initialize(root, || Ok(true)).is_err());
            assert!(!root.join(DIRECTORY).exists());
            fs::write(root.join(LEGACY), ORIGINAL).unwrap();
            let primary = root.join(if file.contains("new.") {
                "sessions-v2/new.jsonl"
            } else {
                "sessions/old.jsonl"
            });
            fs::create_dir_all(primary.parent().unwrap()).unwrap();
            fs::write(&primary, b"distinct").unwrap();
            initialize(root, || Ok(true)).unwrap();
            assert_eq!(list(root, None, None).unwrap().len(), 2);
            assert_eq!(fs::read(&primary).unwrap(), b"distinct");
            assert_eq!(fs::read(&path).unwrap(), b"untouched");
            assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), ORIGINAL.as_bytes());
        }
    }

    #[test]
    fn writer_races_and_interrupted_directory_publish_are_retryable() {
        let dir = legacy();
        let root = dir.path();
        assert!(migrate(root, || Ok(false), &mut |_| {}).is_err());
        assert!(!root.join(DIRECTORY).exists());
        let probes = std::cell::Cell::new(0);
        assert!(migrate(
            root,
            || {
                probes.set(probes.get() + 1);
                if probes.get() == 2 {
                    fs::write(root.join(LEGACY), "[]")?;
                }
                Ok(true)
            },
            &mut |_| {}
        )
        .is_err());
        assert!(!root.join(DIRECTORY).exists());
        fs::write(root.join(LEGACY), ORIGINAL).unwrap();
        let staging = tempfile::tempdir_in(root).unwrap();
        build(root, staging.path(), Some(ORIGINAL.as_bytes()), &mut |_| {}).unwrap();
        assert!(list(root, None, None).is_err());
        fs::rename(staging.path(), root.join(DIRECTORY)).unwrap();
        let identity = fs::read(root.join(DIRECTORY).join("identity")).unwrap();
        initialize(root, || Ok(true)).unwrap();
        assert_eq!(
            fs::read(root.join(DIRECTORY).join("identity")).unwrap(),
            identity
        );
        assert_eq!(fs::read(root.join(LEGACY)).unwrap(), ORIGINAL.as_bytes());
        assert_eq!(list(root, None, None).unwrap().len(), 2);
    }

    #[test]
    fn simultaneous_startup_activates_one_store() {
        let dir = legacy();
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| initialize(dir.path(), || Ok(true)).unwrap());
            }
        });
        assert_eq!(list(dir.path(), None, None).unwrap().len(), 2);
    }

    #[test]
    fn missing_corrupt_and_replaced_active_databases_are_not_recreated() {
        for mode in 0..5 {
            let dir = legacy();
            let root = dir.path();
            initialize(root, || Ok(true)).unwrap();
            let active = root.join(DIRECTORY);
            let file = active.join("index.db");
            match mode {
                0 => fs::remove_file(&file).unwrap(),
                1 => fs::write(&file, "corrupt").unwrap(),
                2 => fs::write(active.join("identity"), "other").unwrap(),
                3 => fs::remove_dir_all(&active).unwrap(),
                _ => open(root)
                    .unwrap()
                    .execute_batch("PRAGMA user_version=42")
                    .unwrap(),
            }
            let original = fs::read(&file).ok();
            assert!(initialize(root, || Ok(true)).is_err());
            assert!(one(root, "old").is_err());
            assert_eq!(fs::read(&file).ok(), original);
            assert_eq!(fs::read(root.join(ARCHIVE)).unwrap(), ORIGINAL.as_bytes());
        }
    }

    // Explicit opt-in runner for the synthetic, isolated Dev upgrade exercise.
    #[test]
    #[ignore = "requires an isolated synthetic fixture"]
    fn upgrade_fixture() {
        let base = std::path::PathBuf::from(std::env::var_os("MYAGENTS_UPGRADE_FIXTURE").unwrap())
            .canonicalize()
            .unwrap();
        assert!(base
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("myagents-index-check."));
        let root = base.join("ui/.myagents");
        assert_eq!(root.canonicalize().unwrap(), root);
        assert!(!root.join("app.lock").exists());
        if std::env::var("MYAGENTS_UPGRADE_ACTION").as_deref() == Ok("publish") {
            publish(&root).unwrap();
        } else {
            initialize(&root, || Ok(true)).unwrap();
        }
    }
}
