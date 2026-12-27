use super::*;
use crate::main_renderer::MainRendererState;
use crate::sse_proxy::SseProxyState;

#[tauri::command]
pub async fn cmd_publish_tab_focus(
    renderer: tauri::State<'_, MainRendererState>,
    renderer_id: String,
    tab_id: String,
    focus_revision: u64,
) -> Result<(), String> {
    renderer
        .publish_tab_focus(&renderer_id, tab_id, focus_revision)
        .await;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reservation {
    reservation_id: String,
    expires_at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ParkOutcome {
    Parked,
    Busy,
    Declined,
    #[serde(untagged)]
    IdleSince {
        #[serde(rename = "idleSince")]
        idle_since: u64,
    },
}

struct ParkTarget<'a> {
    session_id: &'a str,
    tab_id: &'a str,
    generation: u64,
}

impl ParkTarget<'_> {
    fn matches(&self, manager: &SidecarManager) -> bool {
        manager.current_generation(self.session_id) == self.generation
            && !manager.recovering_sidecars.contains_key(self.session_id)
            && manager
                .sidecars
                .get(self.session_id)
                .is_some_and(|sidecar| {
                    sidecar.state == SidecarState::Healthy
                        && sidecar.owners.len() == 1
                        && sidecar
                            .owners
                            .contains(&SidecarOwner::Tab(self.tab_id.to_string()))
                })
    }

    fn begin(&self, manager: &SidecarManager) -> Option<(u16, DispatchLease)> {
        if !self.matches(manager) {
            return None;
        }
        let sidecar = manager.sidecars.get(self.session_id)?;
        Some((
            sidecar.port,
            DispatchGate::try_park(&sidecar.dispatch_gate)?,
        ))
    }

    fn cancel(&self, manager: &SidecarManager) {
        if manager.current_generation(self.session_id) == self.generation {
            if let Some(sidecar) = manager.sidecars.get(self.session_id) {
                sidecar.dispatch_gate.cancel_park();
            }
        }
    }

    fn authorize_retirement(&self, manager: &mut SidecarManager) -> bool {
        self.matches(manager)
            && manager
                .sidecars
                .get_mut(self.session_id)
                .is_some_and(|sidecar| !sidecar.is_dead() && sidecar.dispatch_gate.is_parking())
    }

    fn settle(
        &self,
        manager: &mut SidecarManager,
        authorized: bool,
        cancel_confirmed: bool,
    ) -> Option<SessionSidecar> {
        if !authorized || cancel_confirmed {
            self.cancel(manager);
            return None;
        }
        // Last-owner release may have closed the gate permanently since Rust
        // authorized retirement. The park's dispatch lease still pins that
        // exact writer so this lifecycle can confirm its tree has exited.
        if manager.generation_for(self.session_id) != Some(self.generation) {
            return None;
        }
        // The Tab still represents the durable Session. Retire the entry with
        // its Tab owner attached so remove_sidecar emits only the native stop
        // notification. The owner is removed atomically with its process.
        let retired = manager.remove_sidecar(self.session_id)?;
        manager.clear_generation(self.session_id);
        Some(retired)
    }
}

#[tauri::command]
pub async fn cmd_hibernate_tab_sidecar(
    state: tauri::State<'_, ManagedSidecarManager>,
    sse: tauri::State<'_, Arc<SseProxyState>>,
    renderer: tauri::State<'_, MainRendererState>,
    renderer_id: String,
    session_id: String,
    tab_id: String,
    expected_generation: u64,
    focus_revision: u64,
) -> Result<ParkOutcome, String> {
    if session_id.starts_with("pending-")
        || !super::session_lifecycle::is_canonical_session_id(&session_id)
    {
        return Ok(ParkOutcome::Declined);
    }
    let manager = state.inner();
    let Some(lifecycle) =
        super::session_lifecycle::try_acquire_session_lifecycle(&[&session_id]).await
    else {
        return Ok(ParkOutcome::Declined);
    };
    let target = ParkTarget {
        session_id: &session_id,
        tab_id: &tab_id,
        generation: expected_generation,
    };
    let reserved = renderer
        .with_background_tab(&renderer_id, &tab_id, focus_revision, || {
            let state = manager.lock().map_err(|error| error.to_string())?;
            Ok::<_, String>(target.begin(&state))
        })
        .await
        .transpose()?
        .flatten();
    let Some((port, lease)) = reserved else {
        return Ok(ParkOutcome::Declined);
    };
    let subscription = sse.tab_subscription(&tab_id, &session_id).await;
    let reservation_id = uuid::Uuid::new_v4().to_string();
    let client = crate::local_http::json_client(Duration::from_secs(4));
    let url = format!("http://127.0.0.1:{port}/api/process/hibernate");
    let request = |action: &str| {
        client.post(&url)
            .header(crate::external_cli::INTERNAL_TOKEN_HEADER, crate::external_cli::internal_token())
            .header("x-myagents-sidecar-generation", expected_generation.to_string())
            .json(&serde_json::json!({ "action": action, "sessionId": &session_id, "reservationId": &reservation_id }))
    };
    let mut rejected = ParkOutcome::Declined;
    let reservation = match request("reserve").send().await {
        Ok(response) if response.status().is_success() => response.json::<Reservation>().await.ok(),
        Ok(response) if response.status().as_u16() == 423 => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Cooldown {
                idle_since: u64,
            }
            rejected = response
                .json::<Cooldown>()
                .await
                .map_or(ParkOutcome::Busy, |cooldown| ParkOutcome::IdleSince {
                    idle_since: cooldown.idle_since,
                });
            None
        }
        _ => None,
    };
    // This is the foreground/park arbitration point. The keyed lifecycle and
    // closed dispatch gate keep this precise generation fenced after the decision.
    let authorized = renderer
        .with_background_tab(&renderer_id, &tab_id, focus_revision, || {
            let mut state = manager.lock().map_err(|error| error.to_string())?;
            Ok::<_, String>(reservation.is_some_and(|reservation| {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default();
                reservation.reservation_id == reservation_id
                    && u128::from(reservation.expires_at) > now.as_millis() + 4_000
                    && target.authorize_retirement(&mut state)
            }))
        })
        .await
        .transpose()?
        .unwrap_or(false);
    // The system may suspend between the Rust decision and Node receiving this
    // message. Only Node can confirm its reservation still controlled admission.
    // Allow room for DSH shutdown and the adapter's bounded stop escalation.
    let confirmed = authorized
        && request("retire")
            .timeout(Duration::from_secs(25))
            .send()
            .await
            .is_ok_and(|response| response.status().is_success());
    let reusable = !confirmed
        && request("cancel")
            .send()
            .await
            .is_ok_and(|response| response.status() == reqwest::StatusCode::NO_CONTENT);
    let retired = {
        let mut state = manager.lock().map_err(|error| error.to_string())?;
        let retired = target.settle(&mut state, authorized, reusable);
        drop(lease);
        retired
    };
    let Some(mut retired) = retired else {
        return Ok(rejected);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _lifecycle = lifecycle;
        crate::browser_runtime_authority::retire_source(
            &retired.management_id,
            expected_generation,
        );
        retired.process.kill_and_wait()
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    if let Some(subscription) = subscription {
        sse.stop_parked_tab(&tab_id, subscription).await;
    }
    Ok(ParkOutcome::Parked)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (SidecarManager, ParkTarget<'static>) {
        let mut manager = SidecarManager::new();
        manager.insert_test_ready_frontend_sidecar(
            "session",
            32001,
            SidecarOwner::Tab("tab".into()),
        );
        let target = ParkTarget {
            session_id: "session",
            tab_id: "tab",
            generation: manager.current_generation("session"),
        };
        (manager, target)
    }

    #[tokio::test]
    async fn hibernate_refuses_admitted_requests_and_other_owners() {
        let (mut manager, target) = fixture();
        let gate = manager.sidecars["session"].dispatch_gate.clone();
        let request = DispatchGate::try_acquire(&gate).unwrap();
        assert!(target.begin(&manager).is_none());
        drop(request);
        let task = SidecarOwner::Task("task".into());
        manager
            .sidecars
            .get_mut("session")
            .unwrap()
            .add_owner(task.clone());
        assert!(target.begin(&manager).is_none());
        manager
            .sidecars
            .get_mut("session")
            .unwrap()
            .remove_owner(&task);
        assert!(target.begin(&manager).is_some());
        assert!(DispatchGate::try_acquire(&gate).is_none());
        assert!(target.authorize_retirement(&mut manager));
        target.cancel(&manager);
        assert!(DispatchGate::try_acquire(&gate).is_some());
    }

    #[tokio::test]
    async fn hibernate_only_stops_exclusive_generation_and_suppresses_terminal_reset() {
        let (mut manager, target) = fixture();
        let mut stop = manager.stop_events.subscribe();
        let mut terminal = manager.terminal_events.subscribe();
        assert!(target.begin(&manager).is_some());
        assert!(target.authorize_retirement(&mut manager));
        let retired = target.settle(&mut manager, true, false).unwrap();
        assert_eq!(
            stop.try_recv().unwrap(),
            ("session".to_string(), target.generation)
        );
        assert!(terminal.try_recv().is_err());
        assert_eq!(manager.current_generation("session"), 0);
        manager.insert_test_ready_frontend_sidecar(
            "session",
            32002,
            SidecarOwner::Tab("tab".into()),
        );
        assert!(!target.authorize_retirement(&mut manager));
        target.cancel(&manager);
        assert!(manager.sidecars["session"].is_reusable());
        drop(retired);
    }

    #[tokio::test]
    async fn unacknowledged_retirement_reuses_only_after_confirmed_cancel() {
        let (mut manager, target) = fixture();
        let (_, lease) = target.begin(&manager).unwrap();
        assert!(target.authorize_retirement(&mut manager));
        assert!(target.settle(&mut manager, true, true).is_none());
        drop(lease);
        assert!(manager.sidecars["session"].is_reusable());

        let (_, lease) = target.begin(&manager).unwrap();
        assert!(target.authorize_retirement(&mut manager));
        let retired = target.settle(&mut manager, true, false).unwrap();
        drop(lease);
        assert_eq!(manager.current_generation("session"), 0);
        drop(retired);
    }

    #[tokio::test]
    async fn owner_release_waits_for_the_exact_park_dispatch() {
        let (mut manager, target) = fixture();
        let (_, lease) = target.begin(&manager).unwrap();
        let owner = SidecarOwner::Tab("tab".into());
        let release = manager.remove_session_owner("session", &owner);
        assert!(release.stopped);
        let mut retired = target.settle(&mut manager, true, false).unwrap();
        let drain = release.drain.unwrap();
        drop(lease);
        retired.process.kill_and_wait().unwrap();
        drain.wait();
        assert!(manager.finish_unowned_session_retirement(&drain).is_empty());
    }

    #[tokio::test]
    async fn hibernate_rollback_cannot_reopen_shutdown_or_displace_a_new_owner() {
        let (mut manager, target) = fixture();
        assert!(target.begin(&manager).is_some());
        let sidecar = manager.sidecars.get_mut("session").unwrap();
        sidecar.add_owner(SidecarOwner::Goal("goal".into()));
        assert!(!target.authorize_retirement(&mut manager));
        let gate = manager.sidecars["session"].dispatch_gate.clone();
        DispatchGate::close(&gate);
        target.cancel(&manager);
        assert!(!gate.is_accepting());
    }
}
