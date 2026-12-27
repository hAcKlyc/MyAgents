//! Save edited workspace file content (Phase D.5 / E1 migration).
//!
//! Mirrors sidecar `/agent/save-file` semantics:
//! - File MUST already exist (this command does NOT create — that's
//!   `cmd_workspace_new_file`'s job; `FilePreviewModal` only opens
//!   existing files for edit, so this distinction matches the UX path).
//! - 2MB content cap (matches `read_preview` cap so a roundtrip
//!   read → edit → save is symmetric).
//! - Atomic write via `path_safety::atomic_write_file` (tmp + rename in
//!   the same parent dir).
//! - Read-side path resolver (`resolve_existing_inside_workspace`) so
//!   a workspace-internal symlink to an outside file (`evil_link →
//!   /etc/passwd`) cannot be overwritten through this endpoint — the
//!   CRIT check from Phase D.5 cross-review applies symmetrically to
//!   write-while-existing.

use std::fs;
use std::path::Path;

use super::path_safety::{
    atomic_write_file, atomic_write_file_if_current, reject_managed_global_skill_mutation,
    resolve_existing_inside_workspace, validate_workspace_root,
};

const MAX_CONTENT_BYTES: usize = 2 * 1024 * 1024;

/// Returns `Ok(())` on success — no body needed (`Result` is the only
/// signal `FilePreviewModal` consumes).
#[tauri::command]
pub async fn cmd_workspace_save_file(
    workspace: String,
    path: String,
    content: String,
    expected_content: Option<String>,
) -> Result<(), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("path is required".to_string());
    }
    if content.len() > MAX_CONTENT_BYTES {
        return Err("Content too large".to_string());
    }
    let workspace_root = validate_workspace_root(&workspace)?;
    let _mutation = super::acquire_edit_mutation(&workspace_root).await;
    save_existing(
        &workspace_root,
        trimmed,
        &content,
        expected_content.as_deref(),
    )
}

async fn mutate_settings_file(
    workspace: String,
    mutate: impl FnOnce(&Path) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    let root = validate_workspace_root(&workspace)?;
    let guard = super::acquire_edit_mutation(&root).await;
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        mutate(&root)
    })
    .await
    .map_err(|error| format!("Settings document write status unknown: {error}"))?
}

/// Settings reads the entire document without the preview size cap. A missing
/// baseline means exclusive creation, never an unconditional overwrite.
#[tauri::command]
pub async fn cmd_workspace_save_settings_file(
    workspace: String,
    path: String,
    content: String,
    expected_content: Option<String>,
) -> Result<(), String> {
    if !matches!(
        path.as_str(),
        "HEARTBEAT.md" | "INTRODUCTION.md" | "UPDATE_MEMORY.md"
    ) {
        return Err("Invalid settings document".to_string());
    }
    mutate_settings_file(workspace, move |root| {
        if let Some(expected) = expected_content {
            return save_existing(root, &path, &content, Some(&expected));
        }
        reject_managed_global_skill_mutation(root, &root.join(&path))?;
        match super::path_safety::create_workspace_file_no_follow(root, &path, content.as_bytes()) {
            Ok(_) => Ok(()),
            Err(error) if error == super::path_safety::WORKSPACE_FILE_EXISTS => {
                Err("File changed externally".to_string())
            }
            Err(error) => Err(error),
        }
    })
    .await
}

/// Deleting the introduction is subject to the same baseline as editing it.
#[tauri::command]
pub async fn cmd_workspace_delete_introduction(
    workspace: String,
    expected_content: String,
) -> Result<(), String> {
    mutate_settings_file(workspace, move |root| {
        let path = root.join("INTRODUCTION.md");
        if !path.try_exists().map_err(|error| error.to_string())? {
            return Ok(());
        }
        let resolved = resolve_existing_inside_workspace(root, "INTRODUCTION.md")?;
        reject_managed_global_skill_mutation(root, &resolved)?;
        super::path_safety::verify_current_content(&resolved, expected_content.as_bytes())?;
        fs::remove_file(path).map_err(|error| error.to_string())
    })
    .await
}

fn save_existing(
    workspace_root: &Path,
    path: &str,
    content: &str,
    expected_content: Option<&str>,
) -> Result<(), String> {
    let resolved = resolve_existing_inside_workspace(workspace_root, path)?;
    reject_managed_global_skill_mutation(workspace_root, &resolved)?;

    // `resolved` is canonicalized — the symlink-escape gate is closed by
    // `resolve_existing_inside_workspace`. Use `symlink_metadata` for the
    // final file-vs-dir check rather than `metadata`: if some future refactor
    // returns a non-canonical path here, `symlink_metadata` keeps the safety
    // guarantee instead of silently following a freshly inserted link.
    let metadata = fs::symlink_metadata(&resolved).map_err(|_| "File not found".to_string())?;
    if !metadata.is_file() {
        return Err("Not a regular file".to_string());
    }

    if let Some(expected) = expected_content {
        atomic_write_file_if_current(&resolved, content.as_bytes(), expected.as_bytes())
    } else {
        atomic_write_file(&resolved, content.as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace_files::test_support::make_test_workspace;

    #[tokio::test]
    async fn settings_distinguishes_missing_empty_modified_and_deleted_files() {
        let ws = make_test_workspace("settings_document");
        let name = "INTRODUCTION.md";
        let path = ws.join(name);
        let save = |content: &str, expected: Option<&str>| {
            cmd_workspace_save_settings_file(
                ws.to_string_lossy().into_owned(),
                name.into(),
                content.into(),
                expected.map(str::to_string),
            )
        };
        save("", None).await.unwrap();
        assert_eq!(
            save("stale", None).await.unwrap_err(),
            "File changed externally"
        );
        save("first", Some("")).await.unwrap();
        fs::write(&path, "external").unwrap();
        assert_eq!(
            save("draft", Some("first")).await.unwrap_err(),
            "File changed externally"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        let workspace = ws.to_string_lossy().into_owned();
        assert!(
            cmd_workspace_delete_introduction(workspace.clone(), "first".into())
                .await
                .is_err()
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "external");
        cmd_workspace_delete_introduction(workspace.clone(), "external".into())
            .await
            .unwrap();
        assert!(save("draft", Some("external")).await.is_err());
        assert!(!path.exists());
        cmd_workspace_delete_introduction(workspace.clone(), "external".into())
            .await
            .unwrap();
        fs::write(&path, [0xff; 64 * 1024]).unwrap();
        assert_eq!(
            cmd_workspace_delete_introduction(workspace, "small".into())
                .await
                .unwrap_err(),
            "File changed externally"
        );
        assert_eq!(fs::metadata(&path).unwrap().len(), 64 * 1024);
        fs::remove_dir_all(ws).unwrap();
    }

    #[tokio::test]
    async fn app_save_and_relocation_share_one_commit_order() {
        use crate::workspace_files::crud::{cmd_workspace_move, cmd_workspace_rename};
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        let ws = make_test_workspace("save_relocation_order");
        fs::write(ws.join("a.md"), "old").unwrap();
        fs::create_dir(ws.join("target")).unwrap();
        let workspace = ws.to_string_lossy().to_string();
        let root = validate_workspace_root(&workspace).unwrap();
        let guard = crate::workspace_files::acquire_edit_mutation(&root).await;
        let mut save = std::pin::pin!(cmd_workspace_save_file(
            workspace.clone(),
            "a.md".into(),
            "draft".into(),
            Some("old".into())
        ));
        let mut rename = std::pin::pin!(cmd_workspace_rename(
            workspace.clone(),
            "a.md".into(),
            "b.md".into()
        ));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(matches!(save.as_mut().poll(&mut cx), Poll::Pending));
        assert!(matches!(rename.as_mut().poll(&mut cx), Poll::Pending));
        drop(guard);
        save.await.unwrap();
        rename.await.unwrap();
        assert!(!ws.join("a.md").exists());
        assert_eq!(fs::read_to_string(ws.join("b.md")).unwrap(), "draft");

        // Conversely a move admitted first invalidates an old-path save;
        // the save must reject rather than recreating the vacated pathname.
        let guard = crate::workspace_files::acquire_edit_mutation(&root).await;
        let mut relocate = std::pin::pin!(cmd_workspace_move(
            workspace.clone(),
            vec!["b.md".into()],
            "target".into()
        ));
        let mut stale_save = std::pin::pin!(cmd_workspace_save_file(
            workspace.clone(),
            "b.md".into(),
            "newer draft".into(),
            Some("draft".into())
        ));
        assert!(matches!(relocate.as_mut().poll(&mut cx), Poll::Pending));
        assert!(matches!(stale_save.as_mut().poll(&mut cx), Poll::Pending));
        drop(guard);
        relocate.await.unwrap();
        assert!(stale_save.await.is_err());
        assert!(!ws.join("b.md").exists());
        assert_eq!(fs::read_to_string(ws.join("target/b.md")).unwrap(), "draft");
        fs::remove_dir_all(ws).unwrap();
    }

    #[tokio::test]
    async fn writes_existing_file() {
        let ws = make_test_workspace("save_writes");
        fs::write(ws.join("a.md"), "old").unwrap();
        cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "a.md".to_string(),
            "new content".to_string(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(ws.join("a.md")).unwrap(), "new content");
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn rejects_missing_file() {
        let ws = make_test_workspace("save_missing");
        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "nope.md".to_string(),
            "x".to_string(),
            None,
        )
        .await;
        assert!(res.is_err());
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn rejects_oversize() {
        let ws = make_test_workspace("save_oversize");
        fs::write(ws.join("f.md"), "old").unwrap();
        let big = "a".repeat(MAX_CONTENT_BYTES + 1);
        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "f.md".to_string(),
            big,
            None,
        )
        .await;
        assert!(res.is_err());
        // File unchanged.
        assert_eq!(fs::read_to_string(ws.join("f.md")).unwrap(), "old");
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn writes_at_max_content_bytes() {
        let ws = make_test_workspace("save_at_max_size");
        fs::write(ws.join("f.md"), "old").unwrap();
        let content = "a".repeat(MAX_CONTENT_BYTES);
        cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "f.md".to_string(),
            content,
            Some("old".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(
            fs::metadata(ws.join("f.md")).unwrap().len(),
            MAX_CONTENT_BYTES as u64
        );
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn rejects_traversal() {
        let ws = make_test_workspace("save_traversal");
        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "../etc/hosts".to_string(),
            "x".to_string(),
            None,
        )
        .await;
        assert!(res.is_err());
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn rejects_directory_target() {
        let ws = make_test_workspace("save_dir");
        fs::create_dir_all(ws.join("sub")).unwrap();
        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "sub".to_string(),
            "x".to_string(),
            None,
        )
        .await;
        assert!(res.is_err());
        let _ = fs::remove_dir_all(&ws);
    }

    // Phase D.5 read-side gate covers cmd_workspace_save_file too (same
    // resolver). A workspace-internal symlink to `/etc/...` MUST NOT be
    // writable via save.
    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_symlink_escape() {
        use std::os::unix::fs::symlink;
        let ws = make_test_workspace("save_symlink_escape");
        let outside = std::env::temp_dir().join(format!("save_outside_{}", std::process::id()));
        fs::create_dir_all(&outside).unwrap();
        let real = outside.join("real.md");
        fs::write(&real, "OUTSIDE").unwrap();
        symlink(&real, ws.join("evil.md")).unwrap();

        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "evil.md".to_string(),
            "OVERWRITE".to_string(),
            None,
        )
        .await;
        assert!(res.is_err());
        // The outside file is untouched.
        assert_eq!(fs::read_to_string(&real).unwrap(), "OUTSIDE");
        let _ = fs::remove_dir_all(&ws);
        let _ = fs::remove_dir_all(&outside);
    }

    #[tokio::test]
    async fn rejects_when_expected_content_mismatches() {
        let ws = make_test_workspace("save_expected_mismatch");
        fs::write(ws.join("a.md"), "external").unwrap();
        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "a.md".to_string(),
            "local dirty".to_string(),
            Some("old baseline".to_string()),
        )
        .await;
        assert!(res.is_err());
        assert_eq!(fs::read_to_string(ws.join("a.md")).unwrap(), "external");
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn rejects_when_expected_content_mismatches_large_current_file() {
        let ws = make_test_workspace("save_expected_large_mismatch");
        let huge_external = "x".repeat(MAX_CONTENT_BYTES + 128);
        fs::write(ws.join("a.md"), &huge_external).unwrap();
        let res = cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "a.md".to_string(),
            "local dirty".to_string(),
            Some("old baseline".to_string()),
        )
        .await;
        assert!(res.is_err());
        assert_eq!(
            fs::metadata(ws.join("a.md")).unwrap().len(),
            huge_external.len() as u64
        );
        let _ = fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn writes_when_expected_content_matches() {
        let ws = make_test_workspace("save_expected_match");
        fs::write(ws.join("a.md"), "old baseline").unwrap();
        cmd_workspace_save_file(
            ws.to_string_lossy().to_string(),
            "a.md".to_string(),
            "local dirty".to_string(),
            Some("old baseline".to_string()),
        )
        .await
        .unwrap();
        assert_eq!(fs::read_to_string(ws.join("a.md")).unwrap(), "local dirty");
        let _ = fs::remove_dir_all(&ws);
    }
}
