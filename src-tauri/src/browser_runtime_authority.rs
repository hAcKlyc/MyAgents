//! Browser execution authority. The Session owns its MCP transport. Only this
//! registry owns physical assignments, including reservations and closing ones.
//! Never wait on a process, HTTP, disk or the SidecarManager under its mutex.
#[cfg(test)]
mod tests;
mod worker;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use worker::{Endpoint, Launch};

const GROUP_SIZE: usize = 5;
const MAX_STARTING: usize = 2;
const IDLE: Duration = Duration::from_secs(30);
const DIAGNOSTIC_TTL: Duration = Duration::from_secs(60);
const CANCEL_TTL: Duration = Duration::from_secs(90);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(4);
// Close, execution-thread termination and BrowserServer release are separate
// confirmations in the worker (3300 + 800 + 1400 ms). Allow all three before
// treating an unconfirmed close as a group failure.
const RETIRE_TIMEOUT: Duration = Duration::from_secs(6);
const BUSY: &str = "BROWSER_CAPACITY_BUSY";
const GONE: &str = "BROWSER_WORKER_UNAVAILABLE";
const REVOKED: &str = "BROWSER_ASSIGNMENT_REVOKED";
type Result<T> = std::result::Result<T, &'static str>;

fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

#[derive(Clone, Eq, PartialEq, Hash)]
pub(crate) struct Source {
    pub sidecar_id: String,
    pub generation: u64,
}

#[derive(Clone, Eq, PartialEq, Hash)]
pub(crate) struct Usage {
    pub source: Source,
    pub runtime_id: String,
    pub product_session_id: String,
}

pub(crate) struct Owner {
    pub usage: Usage,
    pub workspace: std::path::PathBuf,
    pub headless: bool,
    // A diagnostic never borrows an active user's workspace or identity.
    pub diagnostic: Option<tempfile::TempDir>,
}

impl Owner {
    fn current(&self) -> bool {
        crate::management_api::browser_owner_current(self)
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Phase {
    Starting,
    Ready,
    Stopping,
}

struct Group {
    headless: bool,
    revision: String,
    phase: Phase,
    endpoint: Option<Endpoint>,
    idle_since: Instant,
    #[cfg(test)]
    pid: Option<u32>,
}

struct Assignment {
    owner: Owner,
    id: String,
    token: String,
    worker_id: String,
    created: Instant,
    // Serializes /assign with /retire for this assignment alone. Never
    // acquire this lock while holding the pool lock.
    lifecycle: Mutex<()>,
    identity: Arc<crate::browser_identity_store::PublicationGate>,
}

struct Slot {
    assignment: Arc<Assignment>,
    assigned: bool,
    retiring: bool,
}

#[derive(Default)]
struct State {
    groups: HashMap<String, Group>,
    slots: HashMap<String, Slot>,
    // Covers cancel-before-reserve when two management requests cross.
    cancelled: HashMap<Usage, Instant>,
    // Failure history follows the resource, not the new process id.
    failures: HashMap<(bool, String), Vec<Instant>>,
    projected: HashMap<Source, (String, Instant)>,
}

struct Pool {
    state: Mutex<State>,
    changed: Condvar,
    current: fn(&Owner) -> bool,
}

static POOL: OnceLock<Arc<Pool>> = OnceLock::new();

fn pool() -> &'static Arc<Pool> {
    POOL.get_or_init(|| Pool::new(Owner::current))
}

#[derive(Clone, Copy)]
struct Budget {
    total: u64,
    available: u64,
}

impl Budget {
    fn sample() -> Self {
        let mut system = sysinfo::System::new();
        system.refresh_memory();
        let total = system.total_memory();
        // sysinfo 0.33 subtracts the compressor from inactive+free on macOS.
        // Those pages have already been charged to used_memory, so its
        // available_memory can read zero with several GiB still reclaimable.
        #[cfg(target_os = "macos")]
        let available = total.saturating_sub(system.used_memory());
        #[cfg(not(target_os = "macos"))]
        let available = system.available_memory();
        Self { total, available }
    }

    fn allows(self, state: &State, new_group: bool) -> bool {
        // Initial conservative estimate from the ten-page sample. OS
        // available memory already accounts for live browser descendants.
        // Charge unmaterialized reservations before allowing another birth.
        const MIB: u64 = 1024 * 1024;
        const PAGE: u64 = 224 * MIB;
        const GROUP: u64 = 256 * MIB;
        let starting = state
            .groups
            .values()
            .filter(|g| g.phase == Phase::Starting)
            .count() as u64;
        let pending = state.slots.values().filter(|s| !s.assigned).count() as u64;
        let additional = PAGE + GROUP * new_group as u64;
        let committed = state.groups.len() as u64 * GROUP + state.slots.len() as u64 * PAGE;
        committed + additional <= self.total / 2
            && starting * GROUP + pending * PAGE + additional + 512 * MIB <= self.available
    }
}

impl State {
    fn occupancy(&self, id: &str) -> usize {
        self.slots
            .values()
            .filter(|s| s.assignment.worker_id == id)
            .count()
    }

    fn choose(&self, headless: bool, revision: &str) -> Option<String> {
        self.groups
            .iter()
            .filter(|(_, g)| {
                g.phase != Phase::Stopping && g.headless == headless && g.revision == revision
            })
            .map(|(id, _)| (id, self.occupancy(id)))
            .filter(|(_, count)| *count < GROUP_SIZE)
            .max_by_key(|(_, count)| *count)
            .map(|(id, _)| id.clone())
    }

    fn remove_slot(&mut self, assignment: &Assignment) {
        let key = &assignment.owner.usage.product_session_id;
        if self
            .slots
            .get(key)
            .is_some_and(|s| s.assignment.id == assignment.id)
        {
            self.slots.remove(key);
            if let Some(group) = self.groups.get_mut(&assignment.worker_id) {
                group.idle_since = Instant::now();
            }
        }
    }

    fn endpoint(&self, assignment: &Assignment) -> Result<Option<Endpoint>> {
        let slot = self
            .slots
            .get(&assignment.owner.usage.product_session_id)
            .ok_or(REVOKED)?;
        if slot.retiring || slot.assignment.id != assignment.id {
            return Err(REVOKED);
        }
        let group = self.groups.get(&assignment.worker_id).ok_or(GONE)?;
        if group.phase == Phase::Stopping {
            return Err(GONE);
        }
        Ok(group.endpoint.clone())
    }

    fn reclaim_idle(&mut self) {
        let empty = self
            .groups
            .iter()
            .find(|(id, g)| g.phase == Phase::Ready && self.occupancy(id) == 0)
            .map(|(id, _)| id.clone());
        if let Some(group) = empty.and_then(|id| self.groups.get_mut(&id)) {
            group.phase = Phase::Stopping;
        }
    }
}

impl Pool {
    fn new(current: fn(&Owner) -> bool) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::default(),
            changed: Condvar::new(),
            current,
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn wait(&self, guard: MutexGuard<'_, State>, deadline: Instant) -> Result<()> {
        let wait = deadline
            .checked_duration_since(Instant::now())
            .ok_or(BUSY)?;
        drop(
            self.changed
                .wait_timeout(guard, wait.min(Duration::from_millis(200))),
        );
        Ok(())
    }

    fn reserve(
        self: &Arc<Self>,
        owner: Owner,
        launch: &Launch,
        deadline: Instant,
    ) -> Result<Arc<Assignment>> {
        let queue_end = deadline.min(Instant::now() + Duration::from_secs(5));
        let key = &owner.usage.product_session_id;
        loop {
            if !(self.current)(&owner) {
                return Err(REVOKED);
            }
            let budget = Budget::sample();
            let mut state = self.lock();
            state
                .cancelled
                .retain(|_, when| when.elapsed() < CANCEL_TTL);
            if crate::sidecar::is_update_shutdown_in_progress()
                || state.cancelled.contains_key(&owner.usage)
            {
                return Err(REVOKED);
            }
            if let Some(slot) = state.slots.get(key) {
                let old = &slot.assignment.owner;
                if slot.retiring {
                    self.wait(state, queue_end)?;
                    continue;
                }
                if owner.usage != old.usage
                    || owner.diagnostic.is_some() != old.diagnostic.is_some()
                    || (owner.diagnostic.is_none() && owner.workspace != old.workspace)
                {
                    return Err("BROWSER_ASSIGNMENT_CONFLICT");
                }
                if owner.headless != old.headless {
                    return Err("BROWSER_MODE_CHANGE_REQUIRES_REOPEN");
                }
                return Ok(slot.assignment.clone());
            }
            // Even if a pending projection expires across sleep or a rekey
            // wins a race, a single live Sidecar cannot own two user pages
            // under different product identities. Diagnostics are isolated.
            if owner.diagnostic.is_none()
                && state.slots.values().any(|slot| {
                    let old = &slot.assignment.owner;
                    old.diagnostic.is_none() && old.usage.source == owner.usage.source
                })
            {
                return Err("BROWSER_ASSIGNMENT_CONFLICT");
            }
            let selected = state.choose(owner.headless, &launch.resource.revision);
            let start = selected.is_none();
            let starting = state
                .groups
                .values()
                .filter(|g| g.phase == Phase::Starting)
                .count();
            if !budget.allows(&state, start) {
                state.reclaim_idle();
                self.changed.notify_all();
                self.wait(state, queue_end)?;
                continue;
            }
            if start && starting >= MAX_STARTING {
                self.wait(state, queue_end)?;
                continue;
            }
            if Instant::now() >= deadline {
                return Err(BUSY);
            }
            let worker_id = selected.unwrap_or_else(id);
            if start {
                let failures = state
                    .failures
                    .entry((owner.headless, launch.resource.revision.clone()))
                    .or_default();
                failures.retain(|when| when.elapsed() < Duration::from_secs(60));
                if failures.len() >= 2 {
                    return Err("BROWSER_WORKER_COOLDOWN");
                }
                state.groups.insert(
                    worker_id.clone(),
                    Group {
                        headless: owner.headless,
                        revision: launch.resource.revision.clone(),
                        phase: Phase::Starting,
                        endpoint: None,
                        idle_since: Instant::now(),
                        #[cfg(test)]
                        pid: None,
                    },
                );
            }
            let assignment = Arc::new(Assignment {
                id: id(),
                token: id(),
                worker_id: worker_id.clone(),
                created: Instant::now(),
                lifecycle: Mutex::new(()),
                identity: Arc::default(),
                owner,
            });
            state.slots.insert(
                assignment.owner.usage.product_session_id.clone(),
                Slot {
                    assignment: assignment.clone(),
                    assigned: false,
                    retiring: false,
                },
            );
            drop(state);
            if start {
                worker::start(
                    self.clone(),
                    worker_id,
                    launch.clone(),
                    assignment.owner.headless,
                )?;
            }
            return Ok(assignment);
        }
    }

    fn attach(&self, assignment: &Assignment, deadline: Instant) -> Result<Value> {
        let _one = assignment
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let session = &assignment.owner.usage.product_session_id;
        let (endpoint, assigned) = loop {
            let state = self.lock();
            if let Some(endpoint) = state.endpoint(assignment)? {
                break (endpoint, state.slots[session].assigned);
            }
            self.wait(state, deadline)?;
        };
        if !(self.current)(&assignment.owner) {
            return Err(REVOKED);
        }
        if !assigned {
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or(BUSY)?;
            endpoint.post(
                "assign",
                json!({
                    "assignmentId": assignment.id, "token": assignment.token,
                    "productSessionId": session, "workspacePath": assignment.owner.workspace,
                    "diagnostic": assignment.owner.diagnostic.is_some(),
                }),
                remaining.min(CONTROL_TIMEOUT),
            )?;
        }
        if !(self.current)(&assignment.owner) {
            return Err(REVOKED);
        }
        let mut state = self.lock();
        state.endpoint(assignment)?;
        state.slots.get_mut(session).ok_or(REVOKED)?.assigned = true;
        Ok(json!({
            "ok": true, "port": endpoint.port, "assignmentId": assignment.id,
            "workerId": assignment.worker_id, "token": assignment.token,
            "workspacePath": assignment.owner.workspace, "productSessionId": session,
            "headless": assignment.owner.headless,
        }))
    }

    fn acquire(self: &Arc<Self>, owner: Owner, launch: Launch, deadline: Instant) -> Result<Value> {
        let assignment = self.reserve(owner, &launch, deadline)?;
        let result = self.attach(&assignment, deadline);
        if result.is_err() {
            // An /assign reply may be lost after the Worker accepted it.
            // A reservation stays charged until exact retirement is confirmed.
            let pool = self.clone();
            std::thread::spawn(move || {
                let _ = pool.retire(&assignment);
            });
        }
        result
    }

    fn retire(&self, assignment: &Assignment) -> Result<()> {
        let session = &assignment.owner.usage.product_session_id;
        let deadline = Instant::now() + RETIRE_TIMEOUT;
        {
            let mut state = self.lock();
            let Some(slot) = state.slots.get_mut(session) else {
                return Ok(());
            };
            if slot.assignment.id != assignment.id {
                return Ok(());
            }
            slot.retiring = true;
            self.changed.notify_all();
        }
        let _one = assignment
            .lifecycle
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let endpoint = {
            let state = self.lock();
            if state
                .slots
                .get(session)
                .is_none_or(|slot| slot.assignment.id != assignment.id)
            {
                return Ok(());
            }
            let Some(group) = state.groups.get(&assignment.worker_id) else {
                return Ok(());
            };
            if group.phase == Phase::Stopping {
                drop(state);
                return self.wait_retired(assignment, deadline);
            }
            group.endpoint.clone()
        };
        let result = match (endpoint, deadline.checked_duration_since(Instant::now())) {
            (Some(endpoint), Some(remaining)) => {
                endpoint.post("retire", json!({"assignmentId": assignment.id}), remaining)
            }
            (Some(_), None) => Err(GONE),
            (None, _) => Ok(()), // No handshake yet, therefore no /assign was possible.
        };
        assignment.identity.revoke();
        let mut state = self.lock();
        if result.is_ok() {
            state.remove_slot(assignment);
        } else if let Some(group) = state.groups.get_mut(&assignment.worker_id) {
            // The Worker failed to prove the old Context was closed.
            // Do not issue a second live copy on a different group.
            group.phase = Phase::Stopping;
        }
        self.changed.notify_all();
        drop(state);
        result.or_else(|_| self.wait_retired(assignment, deadline))
    }

    // A dead Worker cannot acknowledge /retire. The supervisor's confirmation
    // that the exact tree exited is equally conclusive. Use the remainder of
    // the same close budget, so the next safe request need not be resubmitted.
    fn wait_retired(&self, assignment: &Assignment, deadline: Instant) -> Result<()> {
        let session = &assignment.owner.usage.product_session_id;
        let mut state = self.lock();
        while state
            .slots
            .get(session)
            .is_some_and(|slot| slot.assignment.id == assignment.id)
        {
            self.wait(state, deadline).map_err(|_| GONE)?;
            state = self.lock();
        }
        Ok(())
    }

    fn release(
        &self,
        source: &Source,
        assignment_id: Option<&str>,
        usage: Option<Usage>,
    ) -> Result<()> {
        let target = {
            let mut state = self.lock();
            if let Some(ref usage) = usage {
                state
                    .cancelled
                    .retain(|_, when| when.elapsed() < CANCEL_TTL);
                state.cancelled.insert(usage.clone(), Instant::now());
            }
            state.slots.values().find_map(|slot| {
                let a = &slot.assignment;
                (&a.owner.usage.source == source
                    && match assignment_id {
                        Some(id) => a.id == id,
                        None => usage.as_ref() == Some(&a.owner.usage),
                    })
                .then(|| a.clone())
            })
        };
        self.changed.notify_all();
        if let Some(assignment) = target {
            self.retire(&assignment)?;
        }
        Ok(())
    }

    fn group_done(&self, id: &str, failed: bool) {
        let old = {
            let mut state = self.lock();
            if let Some(group) = state.groups.get_mut(id) {
                group.phase = Phase::Stopping;
            }
            state
                .slots
                .values()
                .filter(|s| s.assignment.worker_id == id)
                .map(|s| s.assignment.clone())
                .collect::<Vec<_>>()
        };
        for assignment in &old {
            assignment.identity.revoke();
        }
        let mut state = self.lock();
        for assignment in &old {
            state.remove_slot(assignment);
        }
        let removed = state.groups.remove(id);
        if let Some(group) = &removed {
            // A failed /retire can put the group into Stopping just before
            // the supervisor observes the exit. This still counts as a fault.
            if (failed || !old.is_empty()) && !crate::sidecar::is_update_shutdown_in_progress() {
                state
                    .failures
                    .entry((group.headless, group.revision.clone()))
                    .or_default()
                    .push(Instant::now());
            }
        }
        self.changed.notify_all();
        drop(state);
        drop(removed);
    }

    fn shutdown(&self) -> Result<()> {
        self.shutdown_until(Instant::now() + Duration::from_secs(16))
    }

    fn shutdown_until(&self, end: Instant) -> Result<()> {
        // All production callers hold the Sidecar creation gate. On timeout
        // only the old groups stay retired when that gate reopens.
        let mut state = self.lock();
        for group in state.groups.values_mut() {
            group.phase = Phase::Stopping;
        }
        self.changed.notify_all();
        while !state.groups.is_empty() {
            self.wait(state, end)?;
            state = self.lock();
        }
        Ok(())
    }

    fn identity(
        &self,
        worker_id: &str,
        token: &str,
        assignment_id: &str,
        checkpoint: Option<&str>,
    ) -> Result<Arc<crate::browser_identity_store::PublicationGate>> {
        let (assignment, retiring) = {
            let state = self.lock();
            let group = state.groups.get(worker_id).ok_or(REVOKED)?;
            group
                .endpoint
                .as_ref()
                .filter(|e| e.token == token)
                .ok_or(REVOKED)?;
            let slot = state
                .slots
                .values()
                .find(|slot| {
                    let a = &slot.assignment;
                    slot.assigned
                        && a.worker_id == worker_id
                        && a.id == assignment_id
                        && a.owner.diagnostic.is_none()
                })
                .ok_or(REVOKED)?;
            let retiring = slot.retiring || group.phase == Phase::Stopping;
            if retiring && checkpoint.is_none() {
                return Err(REVOKED);
            }
            (slot.assignment.clone(), retiring)
        };
        if checkpoint.is_some_and(|session| session != assignment.owner.usage.product_session_id)
            || (!retiring && !(self.current)(&assignment.owner))
        {
            return Err(REVOKED);
        }
        Ok(assignment.identity.clone())
    }
}

pub(crate) fn project_browser_product_session(
    sidecar: &str,
    generation: u64,
    current: &str,
    target: &str,
) -> bool {
    if current == target {
        return true;
    }
    if !current.starts_with("pending-") {
        return false;
    }
    let source = Source {
        sidecar_id: sidecar.into(),
        generation,
    };
    let mut state = pool().lock();
    state
        .projected
        .retain(|_, (_, when)| when.elapsed() < Duration::from_secs(300));
    let (projected, when) = state
        .projected
        .entry(source)
        .or_insert_with(|| (target.into(), Instant::now()));
    if projected != target {
        return false;
    }
    *when = Instant::now();
    true
}

pub(crate) fn acquire(owner: Owner, deadline: Instant) -> Result<Value> {
    let launch = Launch::resolve()?;
    pool().acquire(owner, launch, deadline)
}

pub(crate) fn release(
    source: &Source,
    assignment: Option<&str>,
    usage: Option<Usage>,
) -> Result<()> {
    pool().release(source, assignment, usage)
}

pub(crate) fn retire_source(sidecar_id: &str, generation: u64) {
    let Some(pool) = POOL.get() else { return };
    let source = Source {
        sidecar_id: sidecar_id.to_owned(),
        generation,
    };
    let targets = {
        let mut state = pool.lock();
        state.projected.remove(&source);
        state
            .slots
            .values()
            .filter(|s| s.assignment.owner.usage.source == source)
            .map(|s| s.assignment.clone())
            .collect::<Vec<_>>()
    };
    for assignment in targets {
        let _ = pool.retire(&assignment);
    }
}

pub(crate) fn shutdown() -> std::result::Result<(), String> {
    if let Some(pool) = POOL.get() {
        pool.shutdown()
            .map_err(|_| "Browser Worker shutdown not confirmed".to_owned())?;
    }
    Ok(())
}

pub(crate) fn identity(
    worker_id: &str,
    token: &str,
    assignment_id: &str,
    checkpoint: Option<&str>,
) -> Result<Arc<crate::browser_identity_store::PublicationGate>> {
    pool().identity(worker_id, token, assignment_id, checkpoint)
}

pub(crate) fn is_worker_token(token: &str) -> bool {
    !token.is_empty()
        && POOL.get().is_some_and(|pool| {
            pool.lock()
                .groups
                .values()
                .any(|g| g.endpoint.as_ref().is_some_and(|e| e.token == token))
        })
}
