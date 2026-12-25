//! Shared evidence from the host's single OS power subscription. Notification
//! delivery can lag the first timers after resume, especially during DarkWake.
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Default, PartialEq)]
struct Boundaries {
    sleep: i64,
    wake: i64,
    slept_at_suspend: Option<Duration>,
}

static BOUNDARIES: Mutex<Boundaries> = Mutex::new(Boundaries {
    sleep: 0,
    wake: 0,
    slept_at_suspend: None,
});

pub(crate) fn observe(suspended: bool) {
    let mut events = BOUNDARIES.lock().unwrap_or_else(|e| e.into_inner());
    let now = chrono::Utc::now().timestamp_millis();
    if suspended {
        events.sleep = now;
        events.slept_at_suspend = cumulative_sleep();
    } else {
        events.wake = now;
    }
}

// On macOS the difference between continuous time and uptime advances only
// during sleep. Neither clock follows manual/NTP changes to the wall clock.
#[cfg(target_os = "macos")]
fn cumulative_sleep() -> Option<Duration> {
    fn read(id: libc::clockid_t) -> Option<Duration> {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: clock_gettime writes to a valid, exclusively owned timespec.
        if unsafe { libc::clock_gettime(id, &mut ts) } != 0 {
            return None;
        }
        Some(Duration::new(ts.tv_sec as u64, ts.tv_nsec as u32))
    }
    let before = read(libc::CLOCK_UPTIME_RAW)?;
    let continuous = read(libc::CLOCK_MONOTONIC_RAW)?;
    let after = read(libc::CLOCK_UPTIME_RAW)?;
    // Discard a sample if this thread was descheduled between reads.
    if after.checked_sub(before)? > Duration::from_millis(10) {
        return None;
    }
    continuous.checked_sub(before)
}

#[cfg(not(target_os = "macos"))]
fn cumulative_sleep() -> Option<Duration> {
    None
}

pub(crate) struct PowerSnapshot {
    events: Boundaries,
    slept: Option<Duration>,
    instant: Instant,
    wall_ms: i64,
}

impl PowerSnapshot {
    #[cfg(test)]
    pub(crate) fn simulated_sleep() -> (Self, Self, i64) {
        let mut before = Self::capture();
        let mut after = Self::capture();
        before.wall_ms = 1;
        before.slept = Some(Duration::ZERO);
        after.slept = Some(Duration::from_secs(92));
        after.instant = before.instant + Duration::from_secs(9);
        after.wall_ms = before.wall_ms + 101_000;
        (before, after, 3_001)
    }

    pub(crate) fn capture() -> Self {
        Self {
            events: *BOUNDARIES.lock().unwrap_or_else(|e| e.into_inner()),
            slept: cumulative_sleep(),
            instant: Instant::now(),
            wall_ms: chrono::Utc::now().timestamp_millis(),
        }
    }

    fn slept_since(&self, previous: Option<Duration>) -> bool {
        self.slept
            .zip(previous)
            .is_some_and(|(end, start)| end.saturating_sub(start) >= Duration::from_millis(250))
    }

    pub(crate) fn interrupted(
        &self,
        before: &Self,
        started_at_ms: i64,
        elapsed_ms: u64,
        timeout_ms: u64,
    ) -> bool {
        if timeout_ms == 0
            || started_at_ms < before.wall_ms
            || elapsed_ms.saturating_add(1) < timeout_ms
            || started_at_ms.saturating_add_unsigned(elapsed_ms) > self.wall_ms.saturating_add(50)
        {
            return false;
        }
        // Require a sleep inside this RPC, not an old wake or sleep while queued.
        let sleep = self.events.sleep;
        // A local timer may already be overdue when suspension starts.
        // Do not let fallback evidence overrule a known late WillSleep.
        if sleep != before.events.sleep
            && sleep >= started_at_ms.saturating_add_unsigned(timeout_ms)
        {
            return false;
        }
        if sleep != before.events.sleep
            && sleep >= started_at_ms
            && self.events.wake > sleep
            && self.events.wake <= started_at_ms.saturating_add_unsigned(elapsed_ms)
        {
            return true;
        }
        // With no AppKit pair, compare the actual RPC span (including any
        // overdue timer) to an upper bound on its awake time. A long queue
        // before the RPC can exceed its deadline, yet still prove overlap.
        let awake = self.instant.duration_since(before.instant);
        let elapsed = Duration::from_millis(elapsed_ms);
        let Some((end, start)) = self.slept.zip(before.slept) else {
            return false;
        };
        let slept = end.saturating_sub(start);
        // Even attributing all measured sleep to this RPC, a fully spent
        // awake budget is an ordinary timeout.
        slept >= Duration::from_millis(250)
            && elapsed.saturating_sub(slept) < Duration::from_millis(timeout_ms)
            && elapsed.saturating_sub(awake) >= Duration::from_millis(250)
    }

    fn stable_since(&self, before: &Self) -> bool {
        // WillSleep can precede suspension by seconds. A quiet notification
        // stream is insufficient until DidWake or a kernel sleep increment.
        let resumed =
            self.events.sleep <= self.events.wake || self.slept_since(self.events.slept_at_suspend);
        resumed && self.events == before.events && !self.slept_since(before.slept)
    }
}

/// A late DidWake or a second sleep restarts the quiet period, never the task.
pub(crate) async fn wait_for_stable_wake() -> bool {
    let mut previous = PowerSnapshot::capture();
    for _ in 0..3 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let next = PowerSnapshot::capture();
        if next.stable_since(&previous) {
            return true;
        }
        previous = next;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn darwin_exposes_both_kernel_clocks() {
        assert!(cumulative_sleep().is_some());
    }

    #[test]
    fn dark_wake_requires_kernel_sleep_inside_the_startup_window() {
        let (before, mut after, start) = PowerSnapshot::simulated_sleep();
        after.slept = Some(Duration::ZERO);
        assert!(!after.interrupted(&before, start, 95_370, 60_000));
        after.slept = Some(Duration::from_secs(92));
        assert!(after.interrupted(&before, start, 95_370, 60_000));
        assert!(!after.stable_since(&before));
        after.instant = before.instant + Duration::from_secs(100);
        assert!(!after.interrupted(&before, start, 95_370, 60_000));
        // 70s queue, then 3s awake and a 235s Maintenance Sleep during the RPC.
        after.instant = before.instant + Duration::from_secs(75);
        after.slept = Some(Duration::from_secs(235));
        after.wall_ms = before.wall_ms + 310_000;
        assert!(after.interrupted(&before, before.wall_ms + 70_000, 238_000, 60_000));
    }

    #[test]
    fn another_will_sleep_requires_a_new_wake_then_a_quiet_window() {
        let (mut before, mut after, _) = PowerSnapshot::simulated_sleep();
        before.events = Boundaries {
            sleep: 2,
            wake: 1,
            slept_at_suspend: Some(Duration::ZERO),
        };
        after.events = before.events;
        after.slept = before.slept;
        assert!(!after.stable_since(&before));
        after.slept = Some(Duration::from_secs(4));
        assert!(!after.stable_since(&before));
        before.slept = after.slept;
        assert!(after.stable_since(&before)); // DarkWake, no notification
        after.events.wake = 3;
        assert!(!after.stable_since(&before));
        before.events = after.events;
        assert!(after.stable_since(&before));
    }

    #[test]
    fn paired_events_must_overlap_the_exact_rpc() {
        let before = PowerSnapshot::capture();
        let mut after = PowerSnapshot::capture();
        let start = before.wall_ms + 100_000;
        after.slept = None;
        after.wall_ms = start + 236_000;
        after.events = Boundaries {
            sleep: start + 500,
            wake: start + 235_000,
            slept_at_suspend: None,
        };
        assert!(after.interrupted(&before, start, 235_980, 60_000));
        after.events.sleep = start - 1;
        assert!(!after.interrupted(&before, start, 235_980, 60_000));
        after.events.sleep = start + 61_000;
        assert!(!after.interrupted(&before, start, 235_980, 60_000));
        // A stalled event loop delayed the timeout past its original deadline.
        let mut before = before;
        before.slept = Some(Duration::ZERO);
        after.instant = before.instant + Duration::from_secs(62);
        after.slept = Some(Duration::from_secs(175));
        assert!(!after.interrupted(&before, start, 236_000, 60_000));
        after.events = before.events;
        assert!(!after.interrupted(&before, start, 236_000, 60_000));
    }
}
