//! macOS Rust host and real Worker trees. This does not exercise the desktop,
//! model or Session transports. Keep the production idle interval intact.
use super::*;
use std::sync::Barrier;

const LANES: usize = 10;
const ROUNDS: usize = 30;

fn footprint(pid: u32) -> u64 {
    let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v0>::uninit();
    // SAFETY: the selected flavor fills exactly one rusage_info_v0 on success.
    let result = unsafe {
        libc::proc_pid_rusage(pid as i32, libc::RUSAGE_INFO_V0, usage.as_mut_ptr().cast())
    };
    if result != 0 {
        // A renderer can exit between the process snapshot and the sample.
        assert_eq!(unsafe { libc::kill(pid as i32, 0) }, -1);
        return 0;
    }
    unsafe { usage.assume_init().ri_phys_footprint }
}

fn together<T: Send>(op: impl Fn(usize) -> T + Sync) -> (Duration, Vec<T>) {
    let ready = Barrier::new(LANES + 1);
    thread::scope(|scope| {
        let tasks = (0..LANES)
            .map(|n| {
                let (ready, op) = (&ready, &op);
                scope.spawn(move || {
                    ready.wait();
                    op(n)
                })
            })
            .collect::<Vec<_>>();
        let start = Instant::now();
        ready.wait();
        let results = tasks.into_iter().map(|h| h.join().unwrap()).collect();
        (start.elapsed(), results)
    })
}

fn median3(values: &[u64]) -> u64 {
    let mut values: [u64; 3] = values.try_into().unwrap();
    values.sort_unstable();
    values[1]
}

#[test]
#[ignore = "explicit 30-round macOS test, requires MYAGENTS_TEST_BROWSER_L2=1 and Chromium"]
fn thirty_cold_opens_and_natural_idle_reclaims() {
    assert_eq!(
        std::env::var("MYAGENTS_TEST_BROWSER_L2").as_deref(),
        Ok("1")
    );
    let temp = tempfile::tempdir().unwrap();
    let launch = fixture_launch(
        temp.path().into(),
        std::env::var("MYAGENTS_TEST_CHROMIUM").unwrap(),
    );
    let running = Running(Pool::new(|_| true));
    let pool = &running.0;
    let host = std::process::id();
    let mut opens = Vec::new();
    let mut idle_bytes = Vec::new();
    let mut failure_count = 0;
    for round in 1..=ROUNDS {
        let budget = Budget::sample();
        let before = footprint(host);
        let (open, results) = together(|n| {
            let mut who = fixture_owner(n);
            who.usage.runtime_id = id();
            let target = pool.acquire(
                who,
                launch.clone(),
                Instant::now() + Duration::from_secs(10),
            )?;
            let nav = execute(&target, "browser_navigate", json!({"url":"about:blank"}));
            Ok::<_, &'static str>((target, nav.is_ok()))
        });
        opens.push(open.as_millis());
        let opened = results
            .iter()
            .filter(|r| matches!(r, Ok((_, true))))
            .count();
        let roots = {
            let state = pool.lock();
            if opened == LANES {
                assert_eq!(state.groups.len(), 2);
                assert_eq!(state.slots.len(), LANES);
                assert!(state
                    .groups
                    .keys()
                    .all(|key| state.occupancy(key) == GROUP_SIZE));
            }
            state
                .groups
                .values()
                .filter_map(|g| Some((g.pid?, g.endpoint.as_ref()?.port)))
                .collect::<Vec<_>>()
        };
        let marker = |n: usize| format!("cycle-{round:02}-lane-{n:02}-ready");
        let (_, written) = together(|n| match &results[n] {
            Ok((target, true)) => execute(
                target,
                "browser_evaluate",
                json!({"function":format!("() => document.body.textContent = '{}'",marker(n))}),
            )
            .is_ok(),
            _ => false,
        });
        let (_, verified) = together(|n| match &results[n] {
            Ok((target, true)) if written[n] => execute(target, "browser_snapshot", json!({}))
                .is_ok_and(|r| r.to_string().contains(&marker(n))),
            _ => false,
        });
        let verified = verified.iter().filter(|ok| **ok).count();
        let mut children = vec![];
        for &(pid, _) in &roots {
            let observed = descendants(pid, &launch.resource.executable_path);
            assert!(observed.len() > 1, "missing the Chromium tree");
            children.extend(observed);
        }
        let node_bytes: u64 = roots.iter().map(|(pid, _)| footprint(*pid)).sum();
        let chromium_bytes: u64 = children.iter().map(|pid| footprint(*pid)).sum();
        let active = footprint(host);
        let (close, released) = together(|n| match &results[n] {
            Ok((target, _)) => pool
                .release(
                    &owner(n).usage.source,
                    target["assignmentId"].as_str(),
                    None,
                )
                .is_ok(),
            Err(_) => false,
        });
        let released = released.iter().filter(|ok| **ok).count();
        let idle = Instant::now();
        if released == LANES {
            let state = pool.lock();
            assert!(state.slots.is_empty());
            assert_eq!(state.groups.len(), 2);
        }
        let after_close = footprint(host);
        let idle_worker_bytes: u64 = roots.iter().map(|(pid, _)| footprint(*pid)).sum();
        while !pool.lock().groups.is_empty() {
            assert!(
                idle.elapsed() < IDLE + Duration::from_secs(20),
                "idle group did not settle"
            );
            thread::sleep(Duration::from_millis(100));
        }
        assert!(pool.lock().slots.is_empty());
        for &(pid, port) in &roots {
            assert_eq!(unsafe { libc::kill(-(pid as i32), 0) }, -1);
            assert_eq!(unsafe { libc::kill(pid as i32, 0) }, -1);
            assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
        }
        wait_for_descendants(&children);
        let mut system = sysinfo::System::new();
        system.refresh_processes_specifics(
            sysinfo::ProcessesToUpdate::All,
            true,
            sysinfo::ProcessRefreshKind::nothing(),
        );
        assert!(!system
            .processes()
            .values()
            .any(|p| p.parent().map(|pid| pid.as_u32()) == Some(host)));
        drop(system);
        let settled = footprint(host);
        idle_bytes.push(settled);
        let healthy = verified == LANES
            && released == LANES
            && idle.elapsed() + Duration::from_secs(1) >= IDLE;
        if !healthy {
            failure_count += 1;
        }
        eprintln!(
            "browser_idle {}",
            json!({
                "round":round,"healthy":healthy,"openMs":open.as_millis(),"opened":opened,
                "errors":results.iter().filter_map(|r|r.as_ref().err()).collect::<Vec<_>>(),
                "verified":verified,"released":released,"groups":roots.len(),"descendants":children.len(),
                "closeMs":close.as_millis(),"idleMs":idle.elapsed().as_millis(),"availableBytes":budget.available,
                "hostBefore":before,"hostActive":active,"nodeActive":node_bytes,"chromiumActive":chromium_bytes,
                "hostAfterClose":after_close,"nodeAfterClose":idle_worker_bytes,"hostSettled":settled,
                "childrenLeft":0,"portsLeft":0,
            })
        );
    }
    opens.sort_unstable();
    let baseline = median3(&idle_bytes[1..4]);
    let end = median3(&idle_bytes[ROUNDS - 3..]);
    eprintln!(
        "browser_idle_summary {}",
        json!({
            "rounds":ROUNDS,"failed":failure_count,"openP95Ms":opens[(ROUNDS*95).div_ceil(100)-1],
            "openMaxMs":opens[ROUNDS-1],"baselineBytes":baseline,"endBytes":end,
        })
    );
    assert_eq!(failure_count, 0);
    assert!(end.saturating_sub(baseline) <= (baseline / 10).max(128 << 20));
}
