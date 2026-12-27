//! Save a generated chat document without granting the renderer filesystem
//! access to Downloads. The returned path is the file we actually published.
use serde::Deserialize;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use tauri::{ipc::InvokeBody, Manager};

#[tauri::command]
pub async fn cmd_save_chat_export(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<PathBuf, String> {
    let dir = app.path().download_dir().map_err(|e| e.to_string())?;
    let name = request
        .headers()
        .get("x-export-name")
        .and_then(|name| name.to_str().ok())
        .ok_or("Missing export name")?;
    let name = percent_encoding::percent_decode_str(name)
        .decode_utf8()
        .map_err(|e| e.to_string())?
        .into_owned();
    // Tauri's postMessage fallback sends binary invoke bodies as JSON arrays.
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.clone(),
        InvokeBody::Json(value) => Vec::<u8>::deserialize(value).map_err(|e| e.to_string())?,
    };
    tauri::async_runtime::spawn_blocking(move || save_document(&dir, &name, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

fn save_document(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<PathBuf> {
    // All callers prefix the date. Reject path components, drive/stream
    // syntax, device names and unexpected extensions on every platform.
    if !name.starts_with(|c: char| c.is_ascii_digit())
        || crate::workspace_files::path_safety::sanitize_filename(name) != name
        || !(name.ends_with(".md") || name.ends_with(".xlsx"))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid export name",
        ));
    }
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    let (stem, ext) = name.rsplit_once('.').expect("checked extension");
    let mut path = dir.join(name);
    // No exists-then-overwrite race, even with two simultaneous exports.
    for suffix in 1..=10_000 {
        match file.persist_noclobber(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {
                file = e.file;
                path = dir.join(format!("{stem} ({suffix}).{ext}"));
            }
            Err(e) => return Err(e.error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "Too many exports with this name",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_downloads_and_preserves_existing_and_concurrent_exports() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("Downloads");
        let name = "2026-12-23_回复.1.md";
        let original = save_document(&dir, name, b"original").unwrap();
        assert_eq!(original, dir.join(name));
        std::thread::scope(|s| {
            for n in 0..4 {
                let dir = &dir;
                s.spawn(move || {
                    let saved = save_document(dir, name, &[n]).unwrap();
                    assert_eq!(std::fs::read(saved).unwrap(), [n]);
                });
            }
        });
        assert_eq!(std::fs::read(original).unwrap(), b"original");
        for n in 1..=4 {
            assert!(dir.join(format!("2026-12-23_回复.1 ({n}).md")).is_file());
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 5);
        assert_eq!(
            save_document(&dir, "1a..b.md", b"ok").unwrap(),
            dir.join("1a..b.md")
        );
        let table = save_document(&dir, "2026-12-23-table.xlsx", &[0, 255]).unwrap();
        assert_eq!(std::fs::read(table).unwrap(), [0, 255]);
    }

    #[test]
    fn rejects_unsafe_names_and_propagates_io_errors() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("Downloads");
        for name in [
            "../a.md",
            "/tmp/x.md",
            "1/../x.md",
            r"1\x.md",
            "1:x.md",
            "1?.md",
            "1\0.md",
            "CON.md",
            "1.md.exe",
        ] {
            assert_eq!(
                save_document(&dir, name, b"x").unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
        assert!(!dir.exists());
        std::fs::write(&dir, b"keep").unwrap();
        assert!(save_document(&dir, "2026-12-23_reply.md", b"x").is_err());
        assert_eq!(std::fs::read(&dir).unwrap(), b"keep");
    }
}
