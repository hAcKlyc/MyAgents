//! Session owners request short-lived physical assignments. Identity routes
//! have their own authorization and cannot be used with a Session/CLI token.
use super::*;
use crate::browser_runtime_authority::{self as authority, Owner, Source, Usage};
use crate::sidecar::GLOBAL_SIDECAR_ID;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

type Reply = (HeaderMap, Json<Value>);
type Result<T> = std::result::Result<T, &'static str>;
const INVALID: &str = "BROWSER_REQUEST_INVALID";
const STALE: &str = "BROWSER_SOURCE_INVALID";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RequestOwner {
    sidecar_id: String,
    #[serde(default)]
    product_session_id: String,
    #[serde(default)]
    runtime_id: String,
    #[serde(default)]
    diagnostic: bool,
    #[serde(default)]
    headless: bool,
    timeout_ms: Option<u64>,
    assignment_id: Option<String>,
}

fn source(headers: &HeaderMap, id: &str) -> Result<Source> {
    if id.is_empty() {
        return Err(INVALID);
    }
    let generation = request_sidecar_generation(headers).map_err(|_| INVALID)?;
    validate_current_sidecar_request(headers, id).map_err(|_| STALE)?;
    Ok(Source {
        sidecar_id: id.into(),
        generation,
    })
}

fn valid_browser_product_session_id(value: &str) -> bool {
    (1..=99).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && !value.starts_with("pending-")
}

fn usage(req: &RequestOwner, source: Source) -> Result<Usage> {
    if !valid_browser_product_session_id(&req.runtime_id) {
        return Err(INVALID);
    }
    let product_session_id = if req.diagnostic {
        format!("diagnostic-{}", req.runtime_id)
    } else if source.sidecar_id != GLOBAL_SIDECAR_ID
        && valid_browser_product_session_id(&req.product_session_id)
    {
        req.product_session_id.clone()
    } else {
        return Err(INVALID);
    };
    Ok(Usage {
        source,
        runtime_id: req.runtime_id.clone(),
        product_session_id,
    })
}

fn workspace(usage: &Usage, existing: bool) -> Result<std::path::PathBuf> {
    let source = &usage.source;
    let target = &usage.product_session_id;
    let (current, workspace) = {
        let mut manager = get_sidecar_state()
            .ok_or(STALE)?
            .lock()
            .map_err(|_| STALE)?;
        let current = manager
            .validate_browser_product_session_projection(
                &source.sidecar_id,
                source.generation,
                target,
            )
            .ok_or(STALE)?;
        let path = manager
            .browser_source_workspace(&source.sidecar_id, source.generation, existing)
            .ok_or(STALE)?;
        (current, path)
    };
    if !authority::project_browser_product_session(
        &source.sidecar_id,
        source.generation,
        &current,
        target,
    ) {
        return Err(STALE);
    }
    Ok(workspace)
}

pub(crate) fn browser_owner_current(owner: &Owner) -> bool {
    if owner.diagnostic.is_some() {
        let source = &owner.usage.source;
        return get_sidecar_state().is_some_and(|s| {
            let Ok(mut manager) = s.lock() else {
                return false;
            };
            if source.sidecar_id == GLOBAL_SIDECAR_ID {
                manager
                    .global_process_binding()
                    .is_some_and(|(_, generation)| generation == source.generation)
            } else {
                manager
                    .browser_source_workspace(&source.sidecar_id, source.generation, false)
                    .is_some()
            }
        });
    }
    workspace(&owner.usage, true).is_ok_and(|path| path == owner.workspace)
}

async fn run(f: impl FnOnce() -> Result<Value> + Send + 'static) -> Reply {
    let result = tauri::async_runtime::spawn_blocking(f)
        .await
        .unwrap_or(Err("BROWSER_WORKER_UNAVAILABLE"));
    no_store_json(match result {
        Ok(value) => value,
        Err(code) => json!({"ok": false, "code": code, "error": code}),
    })
}

pub(super) async fn acquire(headers: HeaderMap, Json(req): Json<RequestOwner>) -> Reply {
    let deadline =
        Instant::now() + Duration::from_millis(req.timeout_ms.unwrap_or(10_000).clamp(1, 15_000));
    run(move || {
        let usage = usage(&req, source(&headers, &req.sidecar_id)?)?;
        let diagnostic = if req.diagnostic {
            Some(
                tempfile::Builder::new()
                    .prefix("myagents-browser-check-")
                    .tempdir()
                    .map_err(|_| INVALID)?,
            )
        } else {
            None
        };
        let root = match &diagnostic {
            Some(dir) => dir.path().to_owned(),
            None => workspace(&usage, false)?,
        };
        authority::acquire(
            Owner {
                usage,
                workspace: root,
                headless: req.headless,
                diagnostic,
            },
            deadline,
        )
    })
    .await
}

pub(super) async fn release(headers: HeaderMap, Json(req): Json<RequestOwner>) -> Reply {
    run(move || {
        let source = source(&headers, &req.sidecar_id)?;
        let expected = match req.assignment_id.as_deref() {
            Some("") => return Err(INVALID),
            Some(_) => None,
            None => Some(usage(&req, source.clone())?),
        };
        authority::release(&source, req.assignment_id.as_deref(), expected)?;
        Ok(json!({"ok": true}))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdentityRequest {
    worker_id: String,
    assignment_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Checkpoint {
    #[serde(flatten)]
    binding: IdentityRequest,
    product_session_id: String,
    base_revision: u64,
    base_state: Value,
    observed_base_state: Value,
    state: Value,
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

async fn worker_only(req: Request, next: Next) -> Response {
    if !bearer(req.headers()).is_some_and(authority::is_worker_token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(req).await
}

pub(super) fn identity_routes() -> Router {
    Router::new()
        .route("/api/browser/identity/read", post(read))
        .route("/api/browser/identity/checkpoint", post(checkpoint))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .layer(middleware::from_fn(worker_only))
}

// The store is a single writer. Queue callers on the async side instead of
// filling the shared blocking pool while waiting for the same disk lock.
async fn identity_io(f: impl FnOnce() -> Result<Value> + Send + 'static) -> Reply {
    static DISK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let Ok(Ok(permit)) = tokio::time::timeout(Duration::from_millis(1200), DISK.acquire()).await
    else {
        return no_store_json(json!({"ok": false, "code": "BROWSER_IDENTITY_BUSY"}));
    };
    run(move || {
        let _permit = permit;
        f()
    })
    .await
}

async fn read(headers: HeaderMap, Json(req): Json<IdentityRequest>) -> Reply {
    identity_io(move || {
        let gate = authority::identity(
            &req.worker_id,
            bearer(&headers).ok_or(STALE)?,
            &req.assignment_id,
            None,
        )?;
        let snapshot = crate::browser_identity_store::read_identity()
            .map_err(|_| "BROWSER_IDENTITY_UNAVAILABLE")?;
        if !gate.is_live() {
            return Err(STALE);
        }
        Ok(json!({
            "ok": true, "state": snapshot.state, "revision": snapshot.revision, "recovery": snapshot.recovery,
        }))
    }).await
}

async fn checkpoint(headers: HeaderMap, Json(req): Json<Checkpoint>) -> Reply {
    identity_io(move || {
        let gate = authority::identity(
            &req.binding.worker_id,
            bearer(&headers).ok_or(STALE)?,
            &req.binding.assignment_id,
            Some(&req.product_session_id),
        )?;
        let checkpoint = crate::browser_identity_store::checkpoint_identity(
            &gate,
            req.base_revision,
            &req.base_state,
            &req.observed_base_state,
            &req.state,
        )
        .map_err(|_| "BROWSER_IDENTITY_CHECKPOINT_FAILED")?;
        Ok(json!({
            "ok": true, "state": checkpoint.state, "revision": checkpoint.revision, "conflictCount": checkpoint.conflict_count,
        }))
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_diagnostics_ignore_user_supplied_products_for_both_sources() {
        for sidecar in [GLOBAL_SIDECAR_ID, "session-sidecar"] {
            let source = Source {
                sidecar_id: sidecar.into(),
                generation: 1,
            };
            let mut request: RequestOwner = serde_json::from_value(json!({
                "sidecarId": sidecar,
                "productSessionId":"real-user",
                "runtimeId":"test-1",
                "diagnostic":true,
            }))
            .unwrap();
            let diagnostic = usage(&request, source.clone()).unwrap();
            assert_eq!(diagnostic.product_session_id, "diagnostic-test-1");
            request.diagnostic = false;
            assert_eq!(
                usage(&request, source).is_err(),
                sidecar == GLOBAL_SIDECAR_ID
            );
        }
    }
}
