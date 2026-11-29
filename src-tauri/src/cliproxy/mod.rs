//! App-owned CLIProxy component and Antigravity account lifecycle.
//! Required reading before changes: specs/tech_docs/managed_cliproxy.md.
mod callback;
mod client;
mod component;
#[cfg(test)]
mod credentialed;
mod manager;
mod manifest;
mod models;
mod operations;
#[cfg(test)]
mod oauth_tests;
mod process;
mod store;
pub mod types;

use manager::CliProxyManager;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, OnceLock};
use std::time::Duration;
use types::{Error, Result};

// Construction failure is a completed result, not an indefinitely pending boot.
static MANAGER: OnceLock<Result<Arc<CliProxyManager>>> = OnceLock::new();
static AVAILABLE: LazyLock<bool> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../src/shared/managed-cliproxy-available.json"))
        .expect("bundled CLIProxy availability")
});

pub(crate) fn initialize(app: tauri::AppHandle, had_prior_instance: bool) {
    if manifest::platform().is_none() {
        return;
    }
    if !*AVAILABLE {
        if let Some(data) = crate::app_dirs::myagents_data_dir() {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = retire_stale_processes([
                    component::ComponentStore::installed_root(&data),
                    store::Store::for_data_dir(&data).account_root().join("run"),
                ]).await {
                    crate::ulog_warn!("[cliproxy] suspended component cleanup failed code={}", error.code);
                }
            });
        }
        return;
    }
    if MANAGER.set(CliProxyManager::new(app)).is_err() {
        return;
    }
    let manager = match manager() {
        Ok(manager) => Arc::clone(manager),
        Err(error) => {
            crate::ulog_warn!("[cliproxy] initialize failed code={} reason={}", error.code, error.message);
            return;
        }
    };
    tauri::async_runtime::spawn(async move {
        if let Err(error) = manager.initialize_serialized(had_prior_instance).await {
            manager.set_error(error).await;
        } else if let Err(error) = manager.prewarm().await {
            manager.set_error(error).await;
        }
        loop {
            let _ = manager.check_updates(false).await;
            if !manager
                .wait_for_next_update(Duration::from_secs(15 * 60))
                .await
            {
                break;
            }
        }
    });
}

/// Only the App holding the existing single-instance/data lock may retire these writers.
async fn retire_stale_processes(roots: [PathBuf; 2]) -> Result<()> {
    let report = tauri::async_runtime::spawn_blocking(move || {
        crate::process_cleanup::kill_stale_processes_with_roots(&[], &roots)
    })
    .await
    .map_err(|_| Error::new("stale_writer", "无法确认上次组件已退出"))?;
    if report.residual > 0 {
        return Err(Error::new("stale_writer", "上次组件尚未退出，暂时无法使用"));
    }
    Ok(())
}

fn manager() -> Result<&'static Arc<CliProxyManager>> {
    if !*AVAILABLE {
        return Err(Error::new("provider_disabled", "Antigravity 订阅暂不可用"));
    }
    initialized_manager(&MANAGER)
}

fn initialized_manager(slot: &OnceLock<Result<Arc<CliProxyManager>>>) -> Result<&Arc<CliProxyManager>> {
    slot
        .get()
        .ok_or_else(|| Error::new("initializing", "模型组件尚未初始化"))
        .and_then(|result| result.as_ref().map_err(Clone::clone))
}

pub(crate) async fn acquire_binding(
    request: types::BindingRequest,
    generation: u64,
) -> Result<types::Binding> {
    manager()?.acquire(request, generation).await
}
pub(crate) async fn check_binding(request: types::LeaseRequest, generation: u64) -> Result<()> {
    manager()?.check_lease(&request, generation).await
}
pub(crate) async fn release_binding(request: types::LeaseRequest, generation: u64) -> Result<()> {
    manager()?.release(&request, generation).await
}
pub(crate) async fn reconcile_sidecar_deaths() {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.reconcile_dead_leases().await;
    }
}
pub(crate) fn reconcile_proxy() {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.schedule_proxy_reconcile();
    }
}
pub(crate) async fn shutdown() -> Result<()> {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.shutdown().await?;
    }
    Ok(())
}

pub(crate) async fn quiesce_for_update() -> Result<()> {
    if let Some(Ok(manager)) = MANAGER.get() {
        manager.quiesce_for_update().await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn cmd_cliproxy_status() -> Result<Value> {
    Ok(manager()?.status().await)
}
#[tauri::command]
pub async fn cmd_cliproxy_connect() -> Result<Value> {
    manager()?.connect().await
}
#[tauri::command]
pub async fn cmd_cliproxy_cancel(attempt_id: String) -> Result<Value> {
    manager()?.cancel(&attempt_id).await
}
#[tauri::command]
pub async fn cmd_cliproxy_disconnect() -> Result<Value> {
    manager()?.disconnect().await
}
#[tauri::command]
pub async fn cmd_cliproxy_retry_cleanup() -> Result<Value> {
    manager()?.retry_cleanup().await
}
#[tauri::command]
pub async fn cmd_cliproxy_models(account_generation: String) -> Result<Vec<Value>> {
    manager()?.refresh(&account_generation).await
}
#[tauri::command]
pub async fn cmd_cliproxy_check_update() -> Result<Value> {
    manager()?.check_updates(true).await?;
    Ok(manager()?.status().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suspended_provider_cannot_enter_component_commands() {
        assert_eq!(manager().err().unwrap().code, "provider_disabled");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn retires_only_previous_managed_writers_without_reading_account_files() {
        use std::os::unix::process::ExitStatusExt;

        let temp = tempfile::tempdir().unwrap();
        let data = temp.path().canonicalize().unwrap();
        let installed = component::ComponentStore::installed_root(&data);
        let account = store::Store::for_data_dir(&data).account_root();
        let run = account.join("run");
        std::fs::create_dir_all(&installed).unwrap();
        std::fs::create_dir_all(&run).unwrap();
        let account_state = account.join("account-state.json");
        std::fs::write(&account_state, "fixture account").unwrap();
        let managed = installed.join("fixture");
        let independent = data.join("independent-fixture");
        std::fs::copy("/bin/sleep", &managed).unwrap();
        std::fs::copy("/bin/sleep", &independent).unwrap();
        let mut managed_child = crate::process_cmd::new(&managed).arg("15").spawn().unwrap();
        let managed_pid = managed_child.id();
        // The test owns this child, so reap it concurrently as the OS would
        // for a writer left behind by an exited App.
        let reaper = std::thread::spawn(move || managed_child.wait().unwrap());
        let mut independent_child = crate::process_cmd::new(&independent).arg("30").spawn().unwrap();
        let roots = [installed, run];
        // Wait until the OS can report the fixture as a previous writer.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let visible = loop {
            if crate::process_cleanup::find_matching_processes_with_roots(&[], &roots)
                .iter()
                .any(|process| process.pid == managed_pid)
            {
                break true;
            }
            if std::time::Instant::now() >= deadline {
                break false;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        let result = retire_stale_processes(roots).await;
        let independent_running = independent_child.try_wait().unwrap().is_none();
        let _ = independent_child.kill();
        let _ = independent_child.wait();
        let managed_exit = reaper.join().unwrap();
        assert!(visible, "managed fixture was never visible to native discovery");
        result.unwrap();
        assert_eq!(managed_exit.signal(), Some(libc::SIGKILL));
        assert!(independent_running, "cleanup stopped the independent fixture");
        assert_eq!(std::fs::read_to_string(account_state).unwrap(), "fixture account");
    }

    #[test]
    fn construction_failure_is_not_reported_as_pending_initialization() {
        let slot = OnceLock::new();
        assert!(slot.set(Err(Error::new("state_format", "Invalid component state"))).is_ok());
        let error = initialized_manager(&slot).err().unwrap();
        assert_eq!(error.code, "state_format");
        assert_eq!(error.message, "Invalid component state");
    }
}
