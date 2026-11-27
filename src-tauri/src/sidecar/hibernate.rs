use super::*;
use crate::sse_proxy::SseProxyState;

#[tauri::command]
pub fn cmd_publish_tab_focus(
    state: tauri::State<'_, ManagedSidecarManager>,
    tab_id: String,
    focus_revision: u64,
) -> Result<(), String> {
    let mut manager = state.lock().map_err(|error| error.to_string())?;
    if manager
        .foreground_tab
        .as_ref()
        .is_none_or(|(_, revision)| focus_revision > *revision)
    {
        manager.foreground_tab = Some((tab_id, focus_revision));
    }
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
    focus_revision: u64,
}

impl ParkTarget<'_> {
    fn matches(&self, manager: &SidecarManager) -> bool {
        manager
            .foreground_tab
            .as_ref()
            .is_some_and(|(tab, revision)| tab != self.tab_id && *revision == self.focus_revision)
            && manager.current_generation(self.session_id) == self.generation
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

    fn begin(&self, manager: &SidecarManager) -> Option<u16> {
        if !self.matches(manager) {
            return None;
        }
        let sidecar = manager.sidecars.get(self.session_id)?;
        sidecar.dispatch_gate.try_park().then_some(sidecar.port)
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

    fn take_retired(&self, manager: &mut SidecarManager) -> Option<SessionSidecar> {
        if manager.generation_for(self.session_id) != Some(self.generation)
            || !manager
                .sidecars
                .get(self.session_id)?
                .dispatch_gate
                .is_parking()
        {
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
    let Some(_lifecycle) =
        super::session_lifecycle::try_acquire_session_lifecycle(&[&session_id]).await
    else {
        return Ok(ParkOutcome::Declined);
    };
    let target = ParkTarget {
        session_id: &session_id,
        tab_id: &tab_id,
        generation: expected_generation,
        focus_revision,
    };
    let port = {
        let state = manager.lock().map_err(|error| error.to_string())?;
        target.begin(&state)
    };
    let Some(port) = port else {
        return Ok(ParkOutcome::Declined);
    };
    let subscription = sse.tab_subscription(&tab_id).await;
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
    let authorized = {
        let mut state = manager.lock().map_err(|error| error.to_string())?;
        reservation.is_some_and(|reservation| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default();
            reservation.reservation_id == reservation_id
                && u128::from(reservation.expires_at) > now.as_millis() + 4_000
                && target.authorize_retirement(&mut state)
        })
    };
    // The system may suspend between the Rust decision and Node receiving this
    // message. Only Node can confirm its reservation still controlled admission.
    // Allow room for DSH shutdown and the adapter's bounded stop escalation.
    let confirmed = authorized
        && request("retire")
            .timeout(Duration::from_secs(25))
            .send()
            .await
            .is_ok_and(|response| response.status().is_success());
    let retired = {
        let mut state = manager.lock().map_err(|error| error.to_string())?;
        confirmed.then(|| target.take_retired(&mut state)).flatten()
    };
    let Some(mut retired) = retired else {
        let _ = request("cancel").send().await;
        let state = manager.lock().map_err(|error| error.to_string())?;
        target.cancel(&state);
        return Ok(rejected);
    };
    if let Some(subscription) = subscription {
        sse.stop_parked_tab(&tab_id, subscription).await;
    }
    let manager = manager.clone();
    tauri::async_runtime::spawn_blocking(move || {
        super::session_lifecycle::retire_session_browser(&manager, &session_id);
        // Keep the keyed lifecycle until the precise contained tree can no longer execute.
        retired.process.kill_and_wait()
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    Ok(ParkOutcome::Parked)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (SidecarManager, ParkTarget<'static>) {
        let mut manager = SidecarManager::new();
        manager.foreground_tab = Some(("foreground".to_string(), 2));
        manager.insert_test_ready_frontend_sidecar(
            "session",
            32001,
            SidecarOwner::Tab("tab".into()),
        );
        let target = ParkTarget {
            session_id: "session",
            tab_id: "tab",
            generation: manager.current_generation("session"),
            focus_revision: 2,
        };
        (manager, target)
    }

    #[tokio::test]
    async fn hibernate_refuses_admitted_requests_other_owners_and_stale_focus() {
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
        manager.foreground_tab = Some(("tab".into(), 3));
        assert!(!target.authorize_retirement(&mut manager));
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
        // A focus after arbitration waits for this retirement before waking.
        manager.foreground_tab = Some(("tab".into(), 3));
        let retired = target.take_retired(&mut manager).unwrap();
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
