//! Offline legacy preservation. Complete snapshots are written by the Session engine.
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FileLockFreezeOutcome {
    Frozen,
    PreservedLegacy,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PeerFileLockFreezeDisposition {
    Frozen,
    PreservedLegacy,
    MissingBirthPending,
    MissingUnindexedPeerSession,
}

pub(crate) fn resolve_peer_file_lock_freeze_outcome(
    outcome: FileLockFreezeOutcome,
    metadata_birth_pending: bool,
    metadata_indexed: bool,
    session_id: &str,
) -> Result<PeerFileLockFreezeDisposition, String> {
    match outcome {
        FileLockFreezeOutcome::Frozen => Ok(PeerFileLockFreezeDisposition::Frozen),
        FileLockFreezeOutcome::PreservedLegacy => {
            Ok(PeerFileLockFreezeDisposition::PreservedLegacy)
        }
        FileLockFreezeOutcome::Missing if metadata_birth_pending => {
            Ok(PeerFileLockFreezeDisposition::MissingBirthPending)
        }
        FileLockFreezeOutcome::Missing if !metadata_indexed => {
            Ok(PeerFileLockFreezeDisposition::MissingUnindexedPeerSession)
        }
        FileLockFreezeOutcome::Missing => {
            Err(format!("session {} not found in session index", session_id))
        }
    }
}

/// Offline compatibility check only. Never reconstruct old execution settings
/// from today's Channel template. Unknown legacy history remains untouched;
/// resuming it requires the live Sidecar snapshot writer, or an explicit /new.
pub(crate) async fn freeze_via_file_lock_status(
    session_id: &str,
) -> Result<FileLockFreezeOutcome, String> {
    let myagents_dir = dirs::home_dir()
        .ok_or_else(|| "home_dir unavailable".to_string())?
        .join(".myagents");
    let id = session_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(row) = crate::session_index::one(&myagents_dir, &id)? else {
            return Ok(FileLockFreezeOutcome::Missing);
        };
        Ok(
            if row
                .get("configSnapshotAt")
                .and_then(Value::as_str)
                .is_some()
            {
                FileLockFreezeOutcome::Frozen
            } else {
                FileLockFreezeOutcome::PreservedLegacy
            },
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_file_lock_freeze_is_skipped_for_unindexed_peer_sessions() {
        assert_eq!(
            resolve_peer_file_lock_freeze_outcome(
                FileLockFreezeOutcome::Frozen,
                false,
                true,
                "persisted-session",
            )
            .unwrap(),
            PeerFileLockFreezeDisposition::Frozen
        );
        assert_eq!(
            resolve_peer_file_lock_freeze_outcome(
                FileLockFreezeOutcome::Missing,
                true,
                false,
                "birth-pending-session",
            )
            .unwrap(),
            PeerFileLockFreezeDisposition::MissingBirthPending
        );
        assert_eq!(
            resolve_peer_file_lock_freeze_outcome(
                FileLockFreezeOutcome::Missing,
                false,
                false,
                "legacy-unindexed-peer-session",
            )
            .unwrap(),
            PeerFileLockFreezeDisposition::MissingUnindexedPeerSession
        );

        let err = resolve_peer_file_lock_freeze_outcome(
            FileLockFreezeOutcome::Missing,
            false,
            true,
            "persisted-session",
        )
        .unwrap_err();
        assert_eq!(err, "session persisted-session not found in session index");
    }
}
