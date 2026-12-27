//! The desktop supplies references into the user attachment store, never OS paths.
//! Only task.md and the workspace copies survive successful creation.
use super::Task;
use crate::workspace_files::path_safety::{
    create_workspace_file_no_follow, file_snapshot, file_snapshot_matches,
    read_workspace_file_no_follow, validate_workspace_root, FileSnapshot,
};
use crate::workspace_files::user_attachments::{
    validate_session_segment, MAX_USER_IMAGE_ATTACHMENT_BYTES,
};
use image::ImageFormat;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Default)]
pub(super) struct PendingImages(Vec<(PathBuf, FileSnapshot)>);

impl Drop for PendingImages {
    fn drop(&mut self) {
        // Before the task row commits, undo just our exclusive writes. Never
        // recursively delete a workspace folder or follow a replaced parent.
        for (path, snapshot) in &self.0 {
            if fs::canonicalize(path).as_ref().ok() == Some(path)
                && file_snapshot_matches(Some(snapshot), path)
            {
                let _ = fs::remove_file(path);
            }
        }
    }
}

impl PendingImages {
    pub(super) fn commit(mut self) {
        self.0.clear();
    }

    pub(super) async fn prepare(
        data: &Path,
        task: &Task,
        refs: Vec<String>,
        prompt: &mut String,
    ) -> Result<Self, String> {
        if refs.is_empty() {
            return Ok(Self::default());
        }
        if refs.len() > 8 {
            return Err("Too many task images".into());
        }
        // The fallback to today's Project is useful at dispatch but cannot
        // establish which workspace the user approved for a preselected Session.
        let workspace = match task.preselected_session_id.as_deref() {
            Some(id) => crate::session_metadata::persisted_session_workspace(id)
                .ok_or("Cannot confirm the Session workspace for task images")?,
            None => crate::task_execution::task_execution_workspace(task, None)?,
        };
        let root = validate_workspace_root(&task.workspace_path)?;
        if validate_workspace_root(&workspace.agent_dir)? != root {
            return Err(
                "Task workspace changed. Check the destination before sending images.".into(),
            );
        }
        let data = data.to_owned();
        let dir = format!("myagents_files/tasks/{}/inputs", task.id);
        let (pending, links) =
            tokio::task::spawn_blocking(move || Self::copy(&data, &root, &dir, &refs))
                .await
                .map_err(|e| e.to_string())??;
        prompt
            .push_str("\n\n执行前请先查看以下图片，若无法查看，请说明原因并停止依赖该图的步骤。\n");
        prompt.push_str(&links);
        Ok(pending)
    }

    fn copy(
        data: &Path,
        root: &Path,
        dir: &str,
        refs: &[String],
    ) -> Result<(Self, String), String> {
        let mut pending = Self::default();
        let mut links = Vec::with_capacity(refs.len());
        for (index, reference) in refs.iter().enumerate() {
            let (session, name) = reference
                .split_once('/')
                .ok_or("Invalid task image reference")?;
            for segment in [session, name] {
                validate_session_segment(segment)?;
                if segment.contains(':') {
                    return Err("Invalid task image reference".into());
                }
            }
            let (_, bytes) = read_workspace_file_no_follow(
                data,
                &format!("attachments/{reference}"),
                MAX_USER_IMAGE_ATTACHMENT_BYTES,
            )?;
            // Check the header without expanding up to eight images into pixels.
            // GIF decoding isn't linked, so require the logical screen descriptor.
            let invalid = || format!("Cannot read task image {}", index + 1);
            let format = image::guess_format(&bytes).map_err(|_| invalid())?;
            let ext = match format {
                ImageFormat::Png => "png",
                ImageFormat::Jpeg => "jpg",
                ImageFormat::WebP => "webp",
                ImageFormat::Gif if bytes.len() > 13 => "gif",
                _ => return Err(invalid()),
            };
            if format != ImageFormat::Gif {
                image::ImageReader::with_format(std::io::Cursor::new(&bytes), format)
                    .into_dimensions()
                    .map_err(|_| invalid())?;
            }
            let relative = format!("{dir}/{:02}.{ext}", index + 1);
            let path = create_workspace_file_no_follow(root, &relative, &bytes)?;
            let snapshot = file_snapshot(&path)
                .filter(FileSnapshot::is_file)
                .ok_or("Cannot confirm the new task image")?;
            pending.0.push((path, snapshot));
            links.push(format!("@{relative}"));
        }
        Ok((pending, links.join(" ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_collision_rolls_back_only_new_inputs() {
        let scratch = crate::workspace_files::test_support::make_test_workspace("image_collision");
        let tmp = tempfile::tempdir_in(scratch).unwrap();
        let root = tmp.path();
        let dir = "myagents_files/tasks/abc/inputs";
        fs::create_dir_all(root.join(dir)).unwrap();
        fs::create_dir_all(root.join("attachments/pending")).unwrap();
        fs::write(
            root.join("attachments/pending/a"),
            b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;",
        )
        .unwrap();
        let old = root.join(dir).join("02.gif");
        fs::write(&old, "keep").unwrap();
        let refs = vec!["pending/a".into(); 2];
        let error = PendingImages::copy(root, root, dir, &refs).err().unwrap();
        assert_eq!(error, crate::workspace_files::path_safety::WORKSPACE_FILE_EXISTS);
        assert!(!root.join(dir).join("01.gif").exists());
        assert_eq!(fs::read_to_string(old).unwrap(), "keep");

        let (attempt, _) = PendingImages::copy(root, root, dir, &refs[..1]).unwrap();
        let first = root.join(dir).join("01.gif");
        fs::remove_file(&first).unwrap();
        fs::write(&first, "replacement").unwrap();
        drop(attempt);
        assert_eq!(fs::read_to_string(first).unwrap(), "replacement");
    }
}
