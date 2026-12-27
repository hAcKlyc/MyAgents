use super::*;
use std::path::PathBuf;
use std::thread;

#[cfg(target_os = "macos")]
mod idle_cycles;

fn owner(n: usize) -> Owner {
    Owner {
        usage: Usage {
            source: Source {
                sidecar_id: format!("birth-{n}"),
                generation: 1,
            },
            runtime_id: format!("runtime-{n}"),
            product_session_id: format!("session-{n}"),
        },
        workspace: PathBuf::from("/scratch"),
        headless: true,
        diagnostic: None,
    }
}

fn slot(owner: Owner, group: &str) -> Slot {
    Slot {
        assigned: false,
        retiring: false,
        assignment: Arc::new(Assignment {
            owner,
            id: id(),
            token: id(),
            worker_id: group.into(),
            lifecycle: Mutex::new(()),
            identity: Arc::default(),
            created: Instant::now(),
        }),
    }
}

fn insert_group(state: &mut State, id: &str, headless: bool) {
    state.groups.insert(
        id.into(),
        Group {
            headless,
            revision: "current".into(),
            phase: Phase::Starting,
            endpoint: None,
            idle_since: Instant::now(),
            pid: None,
        },
    );
}

#[test]
fn reservations_include_starting_and_retiring_and_never_cross_modes() {
    let mut state = State::default();
    insert_group(&mut state, "a", true);
    insert_group(&mut state, "b", false);
    for n in 0..5 {
        assert_eq!(state.choose(true, "current").as_deref(), Some("a"));
        state
            .slots
            .insert(format!("session-{n}"), slot(owner(n), "a"));
    }
    state.slots.get_mut("session-0").unwrap().retiring = true;
    assert_eq!(state.choose(true, "current"), None);
    assert_eq!(state.choose(false, "current").as_deref(), Some("b"));
    assert_eq!(state.choose(false, "next"), None);
    let old = state.slots["session-0"].assignment.clone();
    state.remove_slot(&old);
    assert_eq!(state.choose(true, "current").as_deref(), Some("a"));
    state.slots.insert("session-0".into(), slot(owner(0), "a"));
    state.remove_slot(&old);
    assert_eq!(state.occupancy("a"), 5);
    assert!(!Budget {
        total: 16 << 30,
        available: 512 << 20
    }
    .allows(&state, true));
    assert!(Budget {
        total: 16 << 30,
        available: 8 << 30
    }
    .allows(&state, true));
}

#[test]
fn exact_source_and_assignment_required_for_late_release() {
    let pool = Pool::new(|_| true);
    let owner = owner(2);
    let usage = owner.usage.clone();
    let stale = Source {
        generation: 9,
        ..usage.source.clone()
    };
    let slot = slot(owner, "a");
    let handle = slot.assignment.clone();
    {
        let mut state = pool.lock();
        insert_group(&mut state, "a", true);
        state.slots.insert(usage.product_session_id.clone(), slot);
    }
    pool.release(&stale, Some(&handle.id), None).unwrap();
    pool.release(&usage.source, Some("another-assignment"), None)
        .unwrap();
    assert_eq!(pool.lock().slots.len(), 1);
    pool.release(&usage.source, None, Some(usage.clone()))
        .unwrap();
    assert!(pool.lock().slots.is_empty());
    assert!(pool.lock().cancelled.contains_key(&usage));
    assert!(!handle.identity.is_live());
}

#[test]
fn unresolved_retirement_holds_capacity_and_counts_as_one_failure() {
    let pool = Pool::new(|_| true);
    let old = slot(owner(1), "a");
    let handle = old.assignment.clone();
    {
        let mut state = pool.lock();
        insert_group(&mut state, "a", true);
        state.groups.get_mut("a").unwrap().phase = Phase::Stopping;
        state.slots.insert("session-1".into(), old);
    }
    assert_eq!(pool.wait_retired(&handle, Instant::now()), Err(GONE));
    assert_eq!(pool.lock().occupancy("a"), 1);
    pool.group_done("a", false);
    assert!(pool.wait_retired(&handle, Instant::now()).is_ok());
    assert_eq!(pool.lock().failures[&(true, "current".into())].len(), 1);
    assert!(!handle.identity.is_live());
    pool.group_done("a", true);
    assert_eq!(pool.lock().failures[&(true, "current".into())].len(), 1);
}

#[test]
fn pending_owner_rejects_competing_products_but_not_a_new_birth() {
    let sidecar = id();
    assert!(project_browser_product_session(
        &sidecar,
        3,
        "pending-a",
        "real"
    ));
    assert!(project_browser_product_session(
        &sidecar,
        3,
        "pending-a",
        "real"
    ));
    assert!(!project_browser_product_session(
        &sidecar,
        3,
        "pending-a",
        "other"
    ));
    assert!(!project_browser_product_session(
        &sidecar, 3, "real", "other"
    ));
    assert!(project_browser_product_session(
        &sidecar,
        4,
        "pending-a",
        "other"
    ));
}

#[test]
fn shutdown_timeout_retires_old_groups_without_disabling_future_reservations() {
    let pool = Pool::new(|_| true);
    let mut launch = fixture_launch(PathBuf::new(), String::new());
    launch.resource.revision = "current".into();
    insert_group(&mut pool.lock(), "old", true);
    assert_eq!(
        pool.shutdown_until(Instant::now() - Duration::from_secs(1)),
        Err(BUSY)
    );
    assert!(pool.lock().choose(true, "current").is_none());
    pool.group_done("old", false);
    insert_group(&mut pool.lock(), "next", true);
    let a = pool
        .reserve(owner(2), &launch, Instant::now() + Duration::from_secs(2))
        .unwrap();
    assert_eq!(a.worker_id, "next");
}

#[test]
fn cancellation_before_reservation_cannot_launch_later() {
    let pool = Pool::new(|_| true);
    let owner = owner(1);
    pool.release(&owner.usage.source, None, Some(owner.usage.clone()))
        .unwrap();
    let launch = fixture_launch(PathBuf::new(), String::new());
    assert!(matches!(
        pool.reserve(owner, &launch, Instant::now() + Duration::from_secs(1)),
        Err(REVOKED)
    ));
    assert!(pool.lock().groups.is_empty());
}

#[test]
fn a_live_source_cannot_overlap_products_even_after_projection_expiry() {
    let pool = Pool::new(|_| true);
    let launch = fixture_launch(PathBuf::new(), String::new());
    let first = owner(1);
    let mut other = owner(2);
    other.usage.source = first.usage.source.clone();
    let key = first.usage.product_session_id.clone();
    pool.lock().slots.insert(key, slot(first, "a"));
    assert!(matches!(
        pool.reserve(other, &launch, Instant::now() + Duration::from_secs(1)),
        Err("BROWSER_ASSIGNMENT_CONFLICT")
    ));
    assert_eq!(pool.lock().slots.len(), 1);
}

fn fixture_launch(scratch: PathBuf, executable_path: String) -> Launch {
    let resources = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
    let node = resources.join(if cfg!(windows) {
        "nodejs/node.exe"
    } else {
        "nodejs/bin/node"
    });
    Launch {
        node,
        script: resources.join("browser-worker.mjs"),
        resource: crate::browser_resource::BrowserResourceResolution {
            executable_path,
            revision: crate::browser_resource::REQUIRED_CHROMIUM_REVISION.into(),
        },
        management_port: 1, // All real page probes must use diagnostic assignments.
        scratch: Some(scratch),
    }
}

struct Running(Arc<Pool>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.shutdown().expect("real browser trees must settle");
    }
}

fn fixture_owner(n: usize) -> Owner {
    let root = tempfile::tempdir().unwrap();
    Owner {
        workspace: root.path().to_owned(),
        diagnostic: Some(root),
        ..owner(n)
    }
}

fn execute(target: &Value, name: &str, args: Value) -> Result<Value> {
    let port = target["port"].as_u64().unwrap();
    let result = crate::local_http::blocking_builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
        .post(format!("http://127.0.0.1:{port}/execute"))
        .bearer_auth(target["token"].as_str().unwrap())
        .json(
            &json!({"assignmentId":target["assignmentId"], "operationId":id(),
            "name":name, "arguments":args, "timeoutMs":15000}),
        )
        .send()
        .map_err(|_| GONE)?
        .json::<Value>()
        .map_err(|_| GONE)?;
    if result["ok"] != true || result["result"]["isError"] == true {
        return Err(GONE);
    }
    Ok(result)
}

#[cfg(unix)]
fn wait_until(mut f: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !f() {
        assert!(
            Instant::now() < end,
            "browser process did not settle in time"
        );
        thread::sleep(Duration::from_millis(30));
    }
}

#[test]
#[ignore = "requires explicitly selected Chromium executable and built browser-worker.mjs"]
fn real_lifecycle_ten_pages_kill_one_group_and_release_the_other() {
    let temp = tempfile::tempdir().unwrap();
    let launch = fixture_launch(
        temp.path().into(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    let running = Running(Pool::new(|_| true));
    let pool = &running.0;
    let handles = (0..10)
        .map(|n| {
            let pool = pool.clone();
            let launch = launch.clone();
            thread::spawn(move || {
                let target = pool.acquire(
                    fixture_owner(n),
                    launch,
                    Instant::now() + Duration::from_secs(15),
                )?;
                execute(&target, "browser_navigate", json!({"url":"about:blank"}))?;
                execute(
                    &target,
                    "browser_evaluate",
                    json!({"function":format!("() => document.body.textContent = 'lane-{n}'")}),
                )?;
                Ok::<_, &'static str>((n, target))
            })
        })
        .collect::<Vec<_>>();
    let targets = handles
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect::<Result<Vec<_>>>()
        .unwrap();
    let workers = {
        let state = pool.lock();
        assert_eq!(state.groups.len(), 2);
        assert_eq!(state.slots.len(), 10);
        state
            .groups
            .iter()
            .map(|(id, g)| {
                assert_eq!(state.occupancy(id), 5);
                (
                    id.clone(),
                    g.pid.unwrap(),
                    g.endpoint.as_ref().unwrap().port,
                )
            })
            .collect::<Vec<_>>()
    };
    let (victim, pid, port) = &workers[0];
    #[cfg(unix)]
    {
        let processes = descendants(*pid, &launch.resource.executable_path);
        assert!(
            processes.len() > 1,
            "Chromium and renderer processes were not observed"
        );
        // Kill only the exact Node leader. Rust must settle any surviving
        // Chromium descendants before uncharging the five reservations.
        assert_eq!(unsafe { libc::kill(*pid as i32, libc::SIGKILL) }, 0);
        wait_until(|| !pool.lock().groups.contains_key(victim));
        assert_eq!(unsafe { libc::kill(-(*pid as i32), 0) }, -1);
        assert!(std::net::TcpStream::connect(("127.0.0.1", *port)).is_err());
        assert_eq!(pool.lock().slots.len(), 5);
        wait_for_descendants(&processes);
    }
    #[cfg(not(unix))]
    let _ = (victim, pid, port);
    for (n, target) in targets {
        if cfg!(unix) && target["workerId"] == victim.as_str() {
            continue;
        }
        let snap = execute(&target, "browser_snapshot", json!({})).unwrap();
        assert!(snap.to_string().contains(&format!("lane-{n}")));
        let source = owner(n).usage.source;
        pool.release(&source, target["assignmentId"].as_str(), None)
            .unwrap();
    }
    assert!(pool.lock().slots.is_empty());
    pool.shutdown().unwrap();
    for (_, _, port) in workers {
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    }
}

#[cfg(unix)]
fn descendants(root: u32, executable: &str) -> Vec<u32> {
    let mut system = sysinfo::System::new();
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::All,
        true,
        sysinfo::ProcessRefreshKind::nothing().with_exe(sysinfo::UpdateKind::Always),
    );
    // Playwright can spawn a short-lived system_profiler before launching
    // Chromium. Only interrupt a tree containing the selected executable.
    let expected = std::path::Path::new(executable).canonicalize().unwrap();
    if !system.processes().values().any(|p| {
        p.parent().map(|pid| pid.as_u32()) == Some(root)
            && p.exe().is_some_and(|path| path == expected)
    }) {
        return Vec::new();
    }
    let mut owned = vec![root];
    let mut position = 0;
    while let Some(parent) = owned.get(position).copied() {
        for process in system.processes().values() {
            if process.parent().map(|p| p.as_u32()) == Some(parent) {
                owned.push(process.pid().as_u32());
            }
        }
        position += 1;
    }
    owned.remove(0);
    owned
}

#[cfg(unix)]
fn wait_for_descendants(processes: &[u32]) {
    // The kernel may retain a zombie briefly after its group disappears.
    // Require the concrete child PIDs to disappear as well.
    wait_until(|| {
        processes
            .iter()
            .all(|pid| unsafe { libc::kill(*pid as i32, 0) } == -1)
    });
}

#[cfg(unix)]
#[test]
#[ignore = "requires explicitly selected Chromium executable and built browser-worker.mjs"]
fn real_lifecycle_unreported_chromium_is_contained_at_birth() {
    let temp = tempfile::tempdir().unwrap();
    let launch = fixture_launch(
        temp.path().into(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    let running = Running(Pool::new(|_| true));
    let pool = &running.0;
    let executable = launch.resource.executable_path.clone();
    let reserved = pool
        .reserve(
            fixture_owner(1),
            &launch,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
    let id = reserved.worker_id.clone();
    let mut observed = Vec::new();
    let mut parent = 0;
    wait_until(|| {
        let state = pool.lock();
        let Some(group) = state.groups.get(&id) else {
            panic!("unexpected worker exit")
        };
        let Some(pid) = group.pid else { return false };
        // Hold the test-only publication boundary through the snapshot so
        // no assignment has been given to the Session when we kill Node.
        assert!(
            group.endpoint.is_none(),
            "startup was not interrupted before publication"
        );
        wait_until(|| {
            observed = descendants(pid, &executable);
            !observed.is_empty()
        });
        assert!(observed
            .iter()
            .any(|p| unsafe { libc::getpgid(*p as i32) } == pid as i32));
        parent = pid;
        assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
        true
    });
    assert_ne!(parent, 0);
    wait_until(|| !pool.lock().groups.contains_key(&id));
    assert_eq!(unsafe { libc::kill(-(parent as i32), 0) }, -1);
    wait_for_descendants(&observed);
}

#[cfg(unix)]
#[test]
#[ignore = "requires explicitly selected Chromium executable and built browser-worker.mjs"]
fn real_lifecycle_identity_round_trip_and_diagnostic_isolation() {
    // Re-exec before Rust resolves HOME. Never edit process-global env or
    // point the identity store at the invoking user's profile.
    let Ok(scratch) = std::env::var("MYAGENTS_TEST_BROWSER_SCRATCH") else {
        let home = tempfile::tempdir().unwrap();
        let status = crate::process_cmd::new(std::env::current_exe().unwrap())
            .env("HOME", home.path())
            .env("MYAGENTS_TEST_BROWSER_SCRATCH", home.path())
            .args(["--exact", "browser_runtime_authority::tests::real_lifecycle_identity_round_trip_and_diagnostic_isolation", "--ignored"])
            .status().unwrap();
        assert!(status.success());
        return;
    };
    let home = PathBuf::from(scratch);
    assert_eq!(dirs::home_dir().as_ref(), Some(&home));
    assert!(home.starts_with(std::env::temp_dir()) && !home.join(".myagents").exists());
    let mut launch = fixture_launch(
        home.clone(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    let running = Running(Pool::new(|_| true));
    let pool = &running.0;
    assert!(POOL.set(pool.clone()).is_ok());
    launch.management_port =
        tauri::async_runtime::block_on(crate::management_api::start_management_api()).unwrap();
    let open = |n| {
        let who = Owner {
            workspace: home.clone(),
            ..owner(n)
        };
        let target = pool
            .acquire(
                who,
                launch.clone(),
                Instant::now() + Duration::from_secs(15),
            )
            .unwrap();
        execute(&target, "browser_navigate", json!({"url":"about:blank"})).unwrap();
        target
    };
    let a = open(1);
    let b = open(2);
    let cookie =
        json!({"name":"test", "value":"synthetic-cookie", "domain":"example.test","path":"/"});
    execute(&a, "browser_cookie_set", cookie).unwrap();
    pool.release(&owner(1).usage.source, a["assignmentId"].as_str(), None)
        .unwrap();
    let has_cookie = |target: &Value| {
        execute(target, "browser_cookie_list", json!({}))
            .unwrap()
            .to_string()
            .contains("synthetic-cookie")
    };
    assert!(!has_cookie(&b));
    assert!(has_cookie(&open(3)));
    let probe = pool
        .acquire(
            fixture_owner(4),
            launch.clone(),
            Instant::now() + Duration::from_secs(15),
        )
        .unwrap();
    execute(&probe, "browser_navigate", json!({"url":"about:blank"})).unwrap();
    assert!(!has_cookie(&probe));
    let state = pool.lock();
    let group = &state.groups[a["workerId"].as_str().unwrap()];
    let token = group.endpoint.as_ref().unwrap().token.clone();
    drop(state);
    assert!(pool
        .identity(
            a["workerId"].as_str().unwrap(),
            &token,
            a["assignmentId"].as_str().unwrap(),
            None
        )
        .is_err());
    assert!(pool
        .identity(
            probe["workerId"].as_str().unwrap(),
            &token,
            probe["assignmentId"].as_str().unwrap(),
            None
        )
        .is_err());
}

#[test]
#[ignore = "requires explicitly selected Chromium executable and built browser-worker.mjs"]
fn real_lifecycle_eleven_and_sixteen_first_opens() {
    let temp = tempfile::tempdir().unwrap();
    let launch = fixture_launch(
        temp.path().into(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    for demand in [11, 16] {
        let running = Running(Pool::new(|_| true));
        let pool = &running.0;
        let start = Instant::now();
        let before = Budget::sample();
        let requests = (0..demand)
            .map(|n| {
                let pool = pool.clone();
                let launch = launch.clone();
                thread::spawn(move || {
                    let target = match pool.acquire(
                        fixture_owner(n),
                        launch,
                        Instant::now() + Duration::from_secs(10),
                    ) {
                        Ok(target) => target,
                        Err(BUSY) => return None,
                        Err(error) => panic!("unexpected admission error: {error}"),
                    };
                    execute(&target, "browser_navigate", json!({"url":"about:blank"})).unwrap();
                    execute(
                        &target,
                        "browser_evaluate",
                        json!({"function":format!("() => document.body.textContent = 'lane-{n}'")}),
                    )
                    .unwrap();
                    Some((n, target))
                })
            })
            .collect::<Vec<_>>();
        let targets = requests
            .into_iter()
            .filter_map(|request| request.join().unwrap())
            .collect::<Vec<_>>();
        let first_open = start.elapsed();
        let ports = {
            let state = pool.lock();
            assert_eq!(state.slots.len(), targets.len());
            assert!(!targets.is_empty(), "need capacity for at least one page");
            assert!(state.groups.len() <= demand.div_ceil(GROUP_SIZE));
            assert!(state
                .groups
                .keys()
                .all(|id| state.occupancy(id) <= GROUP_SIZE));
            eprintln!("browser cold demand={demand} available_mib={} admitted={} busy={} groups={} opened_ms={}",
                before.available >> 20, targets.len(), demand-targets.len(), state.groups.len(), first_open.as_millis());
            state
                .groups
                .values()
                .map(|g| g.endpoint.as_ref().unwrap().port)
                .collect::<Vec<_>>()
        };
        for (n, target) in targets {
            let snap = execute(&target, "browser_snapshot", json!({})).unwrap();
            assert!(snap.to_string().contains(&format!("lane-{n}")));
        }
        pool.shutdown().unwrap();
        assert!(pool.lock().slots.is_empty());
        for port in ports {
            assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
        }
    }
}

#[cfg(unix)]
#[test]
#[ignore = "requires explicitly selected Chromium executable and built browser-worker.mjs"]
fn real_lifecycle_frozen_and_busy_worker_does_not_restart_in_a_loop() {
    use std::io::{Read, Write};
    let temp = tempfile::tempdir().unwrap();
    let launch = fixture_launch(
        temp.path().into(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    let running = Running(Pool::new(|_| true));
    let pool = &running.0;
    let open = || {
        pool.acquire(
            fixture_owner(1),
            launch.clone(),
            Instant::now() + Duration::from_secs(10),
        )
    };
    for signal in [libc::SIGSTOP, libc::SIGKILL] {
        let target = open().unwrap();
        execute(&target, "browser_navigate", json!({"url":"about:blank"})).unwrap();
        let worker = target["workerId"].as_str().unwrap().to_owned();
        let pid = pool.lock().groups[&worker].pid.unwrap();
        let port = target["port"].as_u64().unwrap() as u16;
        // Observe a loopback request from the actual script before injecting
        // failure. Never use a fixed startup delay as evidence of dispatch.
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let site = listener.local_addr().unwrap();
        let op = thread::spawn(move || {
            execute(
                &target,
                "browser_run_code",
                json!({"code":format!("async page => {{ await page.goto('http://{site}/'); while (true) {{}} }}")}),
            )
        });
        wait_until(|| {
            let Ok((mut socket, _)) = listener.accept() else {
                return false;
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let mut buffer = [0; 64];
            let size = socket.read(&mut buffer).unwrap();
            assert!(buffer[..size].starts_with(b"GET / HTTP"));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .unwrap();
            true
        });
        let processes = descendants(pid, &launch.resource.executable_path);
        assert!(processes.len() > 1 && !op.is_finished());
        let start = Instant::now();
        assert_eq!(unsafe { libc::kill(pid as i32, signal) }, 0);
        wait_until(|| !pool.lock().groups.contains_key(&worker));
        wait_for_descendants(&processes);
        assert!(op.join().unwrap().is_err());
        assert_eq!(unsafe { libc::kill(-(pid as i32), 0) }, -1);
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
        assert!(pool.lock().groups.is_empty());
        eprintln!(
            "browser fault signal={signal} cleared_ms={}",
            start.elapsed().as_millis()
        );
    }
    assert!(matches!(open(), Err("BROWSER_WORKER_COOLDOWN")));
    assert!(pool.lock().groups.is_empty());
}

/// Independent cold pools measure single-fault recovery. The separate
/// freeze/kill test covers consecutive failures and the circuit breaker.
#[cfg(unix)]
#[test]
#[ignore = "30 real Worker exits, requires MYAGENTS_TEST_CHROMIUM and a built Worker"]
fn thirty_immediate_demands_after_hard_exit() {
    let temp = tempfile::tempdir().unwrap();
    let launch = fixture_launch(
        temp.path().into(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    let mut samples = Vec::new();
    for round in 1..=30 {
        let running = Running(Pool::new(|_| true));
        let pool = &running.0;
        let open = |deadline| pool.acquire(fixture_owner(1), launch.clone(), deadline);
        let old = open(Instant::now() + Duration::from_secs(15)).unwrap();
        execute(&old, "browser_navigate", json!({"url":"about:blank#first"})).unwrap();
        let worker = old["workerId"].as_str().unwrap();
        let pid = pool.lock().groups[worker].pid.unwrap();
        let children = descendants(pid, &launch.resource.executable_path);
        assert!(children.len() > 1);
        let start = Instant::now();
        // SAFETY: the PID is a live child owned by this test's temporary pool.
        assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
        // No wait for a health probe or for removal from the registry. This
        // is the same retirement gate a Session hits on a broken connection.
        let source = owner(1).usage.source;
        let retired = pool.release(&source, old["assignmentId"].as_str(), None);
        let confirmed = start.elapsed().as_millis();
        eprintln!("fault round={round} retire_ms={confirmed} result={retired:?}");
        retired.unwrap();
        let next = open(start + Duration::from_secs(15)).unwrap();
        assert_ne!(next["workerId"], old["workerId"]);
        assert_ne!(next["assignmentId"], old["assignmentId"]);
        let page = execute(&next, "browser_navigate", json!({"url":"about:blank#next"})).unwrap();
        assert!(page.to_string().contains("about:blank#next"));
        let elapsed = start.elapsed().as_millis();
        samples.push(elapsed);
        wait_for_descendants(&children);
        assert!(!pool.lock().groups.contains_key(worker));
        assert!(
            std::net::TcpStream::connect(("127.0.0.1", old["port"].as_u64().unwrap() as u16))
                .is_err()
        );
        pool.release(&source, next["assignmentId"].as_str(), None)
            .unwrap();
        pool.shutdown().unwrap();
        eprintln!("recovery round={round} retire_ms={confirmed} recovered_ms={elapsed}");
    }
    samples.sort_unstable();
    eprintln!(
        "single-fault recovery p95_ms={} max_ms={}",
        samples[28], samples[29]
    );
    assert!(samples[28] <= 15_000);
}
