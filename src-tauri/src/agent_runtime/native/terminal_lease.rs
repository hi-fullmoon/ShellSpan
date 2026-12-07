use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde::Serialize;

use crate::models::SessionManager;
use crate::terminal_broker::{TerminalBrokerInputSource, TerminalInputKind, TerminalSessionBroker};

pub(crate) const AGENT_TERMINAL_LEASE_EVENT: &str = "agent-terminal-lease";
pub(crate) const TERMINAL_MANUAL_HANDOFF_BUSY: &str =
    "TERMINAL_MANUAL_HANDOFF_BUSY: the terminal still has an active operation; settle it or choose another plan before handing off input";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentTerminalLease {
    pub(crate) session_id: String,
    pub(crate) agent_session_id: String,
    pub(crate) task_id: String,
    pub(crate) operation_id: String,
    pub(crate) acquired_at_unix_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalLeaseReleaseReason {
    Completed,
    Cancelled,
    TimedOut,
    Failed,
    TakenOver,
    HandedOff,
    TerminalClosed,
    Shutdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalLeaseEventState {
    Acquired,
    Activity,
    Released,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TerminalCommandPhase {
    Typing,
    Running,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentTerminalLeaseEvent {
    pub(crate) session_id: String,
    pub(crate) agent_session_id: String,
    pub(crate) task_id: String,
    pub(crate) operation_id: String,
    pub(crate) acquired_at_unix_ms: u64,
    pub(crate) state: TerminalLeaseEventState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) command_display: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) command_submission: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) command_execution: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) command_phase: Option<TerminalCommandPhase>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<TerminalLeaseReleaseReason>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TerminalLeaseError {
    Busy,
    NotFound,
    OwnerMismatch,
    OperationMismatch,
    UserInputBlocked,
    TakenOver,
    AlreadyTerminal,
    Unavailable,
}

impl TerminalLeaseError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Busy => "TERMINAL_LEASE_BUSY",
            Self::NotFound => "TERMINAL_LEASE_NOT_FOUND",
            Self::OwnerMismatch => "TERMINAL_LEASE_OWNER_MISMATCH",
            Self::OperationMismatch => "TERMINAL_LEASE_OPERATION_MISMATCH",
            Self::UserInputBlocked => "TERMINAL_INPUT_BLOCKED_BY_AGENT",
            Self::TakenOver => "TERMINAL_LEASE_TAKEN_OVER",
            Self::AlreadyTerminal => "TERMINAL_LEASE_ALREADY_TERMINAL",
            Self::Unavailable => "TERMINAL_LEASE_UNAVAILABLE",
        }
    }
}

impl fmt::Display for TerminalLeaseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::Busy => "terminal already has an Agent owner",
            Self::NotFound => "terminal has no active Agent lease",
            Self::OwnerMismatch => "Agent Session or task does not own the terminal lease",
            Self::OperationMismatch => "operation does not own the terminal lease",
            Self::UserInputBlocked => "user input is blocked while an Agent owns the terminal",
            Self::TakenOver => "the user took over this terminal for the current Agent turn",
            Self::AlreadyTerminal => "the terminal operation already reached a terminal state",
            Self::Unavailable => "terminal lease state is unavailable",
        };
        write!(formatter, "{}: {message}", self.code())
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum TerminalInputSource<'a> {
    User,
    Agent {
        agent_session_id: &'a str,
        task_id: &'a str,
        operation_id: &'a str,
    },
    System {
        operation_id: Option<&'a str>,
    },
}

enum TerminalInputPayload {
    Text(String),
    Binary(Vec<u8>),
}

#[derive(Debug, Clone)]
struct LeaseRecord {
    lease: AgentTerminalLease,
    frontend_ready: FrontendReadyState,
    reduced_motion: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum FrontendReadyState {
    Pending,
    Ready,
    Rejected(String),
}

type LeasePublisher = Arc<dyn Fn(&AgentTerminalLeaseEvent) + Send + Sync>;

struct TerminalTurnGuard {
    owner: String,
    delegates: HashSet<String>,
    manual_input: bool,
}

impl TerminalTurnGuard {
    fn new(owner: &str) -> Self {
        Self {
            owner: owner.into(),
            delegates: HashSet::new(),
            manual_input: false,
        }
    }

    fn admits(&self, agent: &str) -> bool {
        self.owner == agent || self.delegates.contains(agent)
    }
}

#[derive(Clone)]
pub(crate) struct TerminalLeaseManager {
    leases: Arc<Mutex<HashMap<String, LeaseRecord>>>,
    turn_guards: Arc<Mutex<HashMap<String, TerminalTurnGuard>>>,
    taken_over: Arc<Mutex<HashSet<(String, String)>>>,
    changed: Arc<Condvar>,
    publisher: Arc<Mutex<Option<LeasePublisher>>>,
    broker: TerminalSessionBroker,
}

impl Default for TerminalLeaseManager {
    fn default() -> Self {
        Self {
            leases: Arc::new(Mutex::new(HashMap::new())),
            turn_guards: Arc::new(Mutex::new(HashMap::new())),
            taken_over: Arc::new(Mutex::new(HashSet::new())),
            changed: Arc::new(Condvar::new()),
            publisher: Arc::new(Mutex::new(None)),
            broker: TerminalSessionBroker::default(),
        }
    }
}

impl TerminalLeaseManager {
    pub(crate) fn new(broker: TerminalSessionBroker) -> Self {
        Self {
            broker,
            ..Self::default()
        }
    }

    pub(crate) fn turn_owner(&self, session_id: &str) -> Result<Option<String>, String> {
        Ok(self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .get(session_id)
            .map(|guard| guard.owner.clone()))
    }

    pub(crate) fn manual_input_owner(&self, session_id: &str) -> Result<Option<String>, String> {
        Ok(self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .get(session_id)
            .filter(|guard| guard.manual_input)
            .map(|guard| guard.owner.clone()))
    }

    pub(crate) fn manual_input_sessions(&self) -> Result<Vec<String>, String> {
        Ok(self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .iter()
            .filter(|(_, guard)| guard.manual_input)
            .map(|(session_id, _)| session_id.clone())
            .collect())
    }

    pub(crate) fn was_taken_over(
        &self,
        session_id: &str,
        agent_session_id: &str,
    ) -> Result<bool, String> {
        Ok(self
            .taken_over
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .contains(&(session_id.to_string(), agent_session_id.to_string())))
    }

    pub(crate) fn begin_turn(
        &self,
        session_id: &str,
        agent_session_id: &str,
    ) -> Result<(), String> {
        self.begin_delegated_turn(session_id, agent_session_id, &[])
    }

    /// Ancestors come only from the committed Rust Session lineage. Sharing
    /// turn admission does not share command leases: every operation still has
    /// exactly one Agent, task and operation owner, including frontend takeover.
    pub(crate) fn begin_delegated_turn(
        &self,
        session_id: &str,
        agent_session_id: &str,
        ancestors: &[String],
    ) -> Result<(), String> {
        let taken_over = self
            .taken_over
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        if std::iter::once(agent_session_id)
            .chain(ancestors.iter().map(String::as_str))
            .any(|agent| taken_over.contains(&(session_id.to_string(), agent.to_string())))
        {
            return Err(TerminalLeaseError::TakenOver.to_string());
        }
        let mut turn_guards = self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        if let Some(guard) = turn_guards.get_mut(session_id) {
            if guard.manual_input {
                return Err(TerminalLeaseError::Busy.to_string());
            }
            if guard.admits(agent_session_id) {
                return Ok(());
            }
            if ancestors.contains(&guard.owner) {
                guard.delegates.insert(agent_session_id.into());
                return Ok(());
            }
            return Err(TerminalLeaseError::Busy.to_string());
        }
        let leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        if leases
            .get(session_id)
            .is_some_and(|record| record.lease.agent_session_id != agent_session_id)
        {
            return Err(TerminalLeaseError::Busy.to_string());
        }
        turn_guards.insert(
            session_id.to_string(),
            TerminalTurnGuard::new(agent_session_id),
        );
        Ok(())
    }

    /// Preserve the root turn reservation while allowing ordinary terminal input.
    /// The committed question transition and transport admission share the guard.
    pub(crate) fn with_manual_input<T>(
        &self,
        session_id: &str,
        agent_session_id: &str,
        manual_input: bool,
        commit: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let taken_over = self
            .taken_over
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        if taken_over.contains(&(session_id.into(), agent_session_id.into())) {
            return Err(TerminalLeaseError::TakenOver.to_string());
        }
        let mut turn_guards = self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        if turn_guards
            .get(session_id)
            .is_some_and(|guard| guard.owner != agent_session_id)
            || self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
                .contains_key(session_id)
        {
            return Err(TerminalLeaseError::Busy.to_string());
        }
        let committed = commit()?;
        turn_guards
            .entry(session_id.into())
            .or_insert_with(|| TerminalTurnGuard::new(agent_session_id))
            .manual_input = manual_input;
        Ok(committed)
    }

    pub(crate) fn set_publisher(&self, publisher: LeasePublisher) -> Result<(), String> {
        *self
            .publisher
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())? = Some(publisher);
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn acquire(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        command_display: Option<String>,
    ) -> Result<AgentTerminalLease, String> {
        self.acquire_with_presentation(
            session_id,
            agent_session_id,
            task_id,
            operation_id,
            command_display,
            None,
            None,
            false,
        )
    }

    pub(crate) fn acquire_interactive(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
    ) -> Result<AgentTerminalLease, String> {
        self.acquire_with_presentation(
            session_id,
            agent_session_id,
            task_id,
            operation_id,
            None,
            None,
            None,
            true,
        )
    }

    pub(crate) fn acquire_command(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        source: Option<&str>,
        submission: Option<&str>,
    ) -> Result<AgentTerminalLease, String> {
        self.acquire_with_presentation(
            session_id,
            agent_session_id,
            task_id,
            operation_id,
            source.map(crate::redaction::redact_sensitive_text),
            source
                .and(submission)
                .map(crate::redaction::redact_sensitive_text),
            Some(source.is_some()),
            false,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn acquire_with_presentation(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        command_display: Option<String>,
        command_submission: Option<String>,
        command_execution: Option<bool>,
        interactive: bool,
    ) -> Result<AgentTerminalLease, String> {
        let lease = AgentTerminalLease {
            session_id: session_id.to_string(),
            agent_session_id: agent_session_id.to_string(),
            task_id: task_id.to_string(),
            operation_id: operation_id.to_string(),
            acquired_at_unix_ms: super::current_unix_ms(),
        };
        {
            let taken_over = self
                .taken_over
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            if taken_over.contains(&(session_id.to_string(), agent_session_id.to_string())) {
                return Err(TerminalLeaseError::TakenOver.to_string());
            }
            // The guard survives individual command leases until TurnEnd.
            // Acquire it before the lease mutex, matching the User write path.
            let mut turn_guards = self
                .turn_guards
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            if turn_guards
                .get(session_id)
                .is_some_and(|guard| guard.manual_input || !guard.admits(agent_session_id))
            {
                return Err(TerminalLeaseError::Busy.to_string());
            }
            let mut leases = self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            if leases.contains_key(session_id) {
                log::warn!(
                    "Agent terminal lease rejected as busy session_id={session_id} agent_session_id={agent_session_id} task_id={task_id} operation_id={operation_id}"
                );
                return Err(TerminalLeaseError::Busy.to_string());
            }
            if interactive {
                self.broker.acquire_agent_interactive_lease(
                    session_id,
                    agent_session_id,
                    task_id,
                    operation_id,
                )?;
            } else {
                self.broker.acquire_agent_lease(
                    session_id,
                    agent_session_id,
                    task_id,
                    operation_id,
                )?;
            }
            turn_guards
                .entry(session_id.to_string())
                .or_insert_with(|| TerminalTurnGuard::new(agent_session_id));
            leases.insert(
                session_id.to_string(),
                LeaseRecord {
                    lease: lease.clone(),
                    frontend_ready: FrontendReadyState::Pending,
                    reduced_motion: true,
                },
            );
        }
        log::info!(
            "Agent terminal lease acquired session_id={} agent_session_id={} task_id={} operation_id={}",
            lease.session_id,
            lease.agent_session_id,
            lease.task_id,
            lease.operation_id
        );
        self.publish(AgentTerminalLeaseEvent {
            session_id: lease.session_id.clone(),
            agent_session_id: lease.agent_session_id.clone(),
            task_id: lease.task_id.clone(),
            operation_id: lease.operation_id.clone(),
            acquired_at_unix_ms: lease.acquired_at_unix_ms,
            state: TerminalLeaseEventState::Acquired,
            command_display,
            command_submission,
            command_execution,
            command_phase: None,
            reason: None,
        });
        Ok(lease)
    }

    pub(crate) fn release(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        reason: TerminalLeaseReleaseReason,
    ) -> Result<bool, String> {
        self.release_checked(
            session_id,
            agent_session_id,
            task_id,
            operation_id,
            reason,
            false,
        )
    }

    pub(crate) fn release_checked(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        reason: TerminalLeaseReleaseReason,
        require_confirmed_prompt: bool,
    ) -> Result<bool, String> {
        let lease = {
            let mut leases = self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            let Some(record) = leases.get(session_id) else {
                return Ok(false);
            };
            validate_owner(&record.lease, agent_session_id, Some(task_id), operation_id)?;
            self.broker.release_agent_lease_checked(
                session_id,
                agent_session_id,
                task_id,
                operation_id,
                require_confirmed_prompt,
            )?;
            leases.remove(session_id).map(|record| record.lease)
        };
        if let Some(lease) = lease {
            self.changed.notify_all();
            log_release(&lease, reason);
            self.publish(released_event(lease, reason));
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub(crate) fn release_terminal(
        &self,
        session_id: &str,
        reason: TerminalLeaseReleaseReason,
    ) -> Result<bool, String> {
        self.turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .remove(session_id);
        let lease = {
            let mut leases = self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            let lease = leases.get(session_id).map(|record| record.lease.clone());
            if let Some(lease) = lease.as_ref() {
                if let Err(error) = self.broker.release_agent_lease(
                    session_id,
                    &lease.agent_session_id,
                    &lease.task_id,
                    &lease.operation_id,
                ) {
                    // A reconnect or trusted rollback may already have
                    // invalidated the old broker generation. The lease must
                    // still be releasable.
                    log::warn!(
                        "Terminal broker lease was already unavailable while releasing lease session_id={session_id}: {error}"
                    );
                }
            }
            leases.remove(session_id).map(|record| record.lease)
        };
        if let Some(lease) = lease {
            self.changed.notify_all();
            log_release(&lease, reason);
            self.publish(released_event(lease, reason));
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub(crate) fn release_after_takeover(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
    ) -> Result<bool, String> {
        let (lease, cleared_guard) = {
            let mut taken_over = self
                .taken_over
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            let mut turn_guards = self
                .turn_guards
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            let mut leases = self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            let (lease, cleared_guard) = if let Some(record) = leases.get(session_id) {
                validate_owner(&record.lease, agent_session_id, Some(task_id), operation_id)?;
                if let Err(error) = self.broker.release_agent_lease(
                    session_id,
                    agent_session_id,
                    task_id,
                    operation_id,
                ) {
                    log::warn!(
                        "Terminal broker lease was already unavailable while releasing lease after takeover session_id={session_id}: {error}"
                    );
                }
                (leases.remove(session_id).map(|record| record.lease), false)
            } else {
                (None, false)
            };
            let cleared_guard = if turn_guards
                .get(session_id)
                .is_some_and(|guard| guard.admits(agent_session_id))
            {
                if let Some(guard) = turn_guards.remove(session_id) {
                    taken_over.insert((session_id.to_string(), guard.owner));
                    for delegate in guard.delegates {
                        taken_over.insert((session_id.to_string(), delegate));
                    }
                    true
                } else {
                    cleared_guard
                }
            } else {
                cleared_guard
            };
            if lease.is_some() || cleared_guard {
                taken_over.insert((session_id.to_string(), agent_session_id.to_string()));
            }
            (lease, cleared_guard)
        };
        if let Some(lease) = lease {
            self.changed.notify_all();
            log_release(&lease, TerminalLeaseReleaseReason::TakenOver);
            self.publish(released_event(lease, TerminalLeaseReleaseReason::TakenOver));
            Ok(true)
        } else if cleared_guard {
            self.changed.notify_all();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub(crate) fn release_for_foreground_handoff(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        operation: &Arc<crate::terminal_broker::TerminalCommandOperation>,
    ) -> Result<Option<crate::terminal_broker::TerminalCommandSnapshot>, String> {
        let (lease, snapshot) = {
            let mut turn_guards = self
                .turn_guards
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            if turn_guards
                .get(session_id)
                .is_some_and(|guard| guard.owner != agent_session_id)
            {
                return Err(TerminalLeaseError::OwnerMismatch.to_string());
            }
            let mut leases = self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            let Some(record) = leases.get(session_id) else {
                return Ok(None);
            };
            validate_owner(&record.lease, agent_session_id, Some(task_id), operation_id)?;
            let Some(snapshot) = self.broker.handoff_running_command(session_id, operation)? else {
                return Ok(None);
            };
            let lease = record.lease.clone();
            leases.remove(session_id);
            if let Some(guard) = turn_guards.get_mut(session_id) {
                guard.manual_input = true;
            }
            (lease, snapshot)
        };
        let reason = TerminalLeaseReleaseReason::HandedOff;
        self.changed.notify_all();
        log_release(&lease, reason);
        self.publish(released_event(lease, reason));
        Ok(Some(snapshot))
    }

    pub(crate) fn release_for_uncertain_foreground_handoff(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
    ) -> Result<bool, String> {
        let lease = {
            let mut turn_guards = self
                .turn_guards
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            if turn_guards
                .get(session_id)
                .is_some_and(|guard| !guard.admits(agent_session_id))
            {
                return Err(TerminalLeaseError::OwnerMismatch.to_string());
            }
            let mut leases = self
                .leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
            if let Some(record) = leases.get(session_id) {
                validate_owner(&record.lease, agent_session_id, None, operation_id)?;
            }
            if !self.broker.handoff_uncertain_foreground_to_user(
                session_id,
                agent_session_id,
                operation_id,
            )? {
                return Ok(false);
            }
            if let Some(guard) = turn_guards.get_mut(session_id) {
                guard.manual_input = true;
            }
            leases.remove(session_id).map(|record| record.lease)
        };
        let reason = TerminalLeaseReleaseReason::HandedOff;
        self.changed.notify_all();
        if let Some(lease) = lease {
            log_release(&lease, reason);
            self.publish(released_event(lease, reason));
        }
        Ok(true)
    }

    pub(crate) fn set_reduced_motion(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
        reduced_motion: bool,
    ) -> Result<(), String> {
        let mut leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let record = leases
            .get_mut(session_id)
            .ok_or_else(|| TerminalLeaseError::NotFound.to_string())?;
        validate_owner(&record.lease, agent_session_id, None, operation_id)?;
        if record.frontend_ready == FrontendReadyState::Pending {
            record.reduced_motion = reduced_motion;
        }
        Ok(())
    }

    pub(crate) fn reduced_motion(
        &self,
        session_id: &str,
        operation_id: &str,
    ) -> Result<bool, String> {
        let leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let record = leases
            .get(session_id)
            .ok_or_else(|| TerminalLeaseError::NotFound.to_string())?;
        if record.lease.operation_id != operation_id {
            return Err(TerminalLeaseError::OperationMismatch.to_string());
        }
        Ok(record.reduced_motion)
    }

    pub(crate) fn publish_command_phase(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
        legacy_phase: TerminalCommandPhase,
    ) -> Result<(), String> {
        let lease = self.validate_control_owner(session_id, agent_session_id, operation_id)?;
        let snapshot = self.broker.snapshot(Some(session_id))?;
        let phase = if snapshot.rollout.enabled {
            let Some(command) = snapshot
                .session
                .and_then(|session| session.input_observation.active_command)
            else {
                return Ok(());
            };
            if command.operation_id != operation_id {
                return Ok(());
            }
            match command.phase {
                crate::terminal_command::state::CommandPhase::Preparing
                | crate::terminal_command::state::CommandPhase::Typing
                | crate::terminal_command::state::CommandPhase::InputConfirmed => {
                    TerminalCommandPhase::Typing
                }
                crate::terminal_command::state::CommandPhase::SubmissionAttempted
                | crate::terminal_command::state::CommandPhase::Running => {
                    TerminalCommandPhase::Running
                }
                _ => return Ok(()),
            }
        } else {
            legacy_phase
        };
        self.publish(AgentTerminalLeaseEvent {
            session_id: lease.session_id,
            agent_session_id: lease.agent_session_id,
            task_id: lease.task_id,
            operation_id: lease.operation_id,
            acquired_at_unix_ms: lease.acquired_at_unix_ms,
            state: TerminalLeaseEventState::Activity,
            command_display: None,
            command_submission: None,
            command_execution: None,
            command_phase: Some(phase),
            reason: None,
        });
        Ok(())
    }

    pub(crate) fn acknowledge_frontend_ready(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
        terminal_connected: bool,
        output_listener_ready: bool,
        has_pending_user_input: bool,
        has_unverified_user_submission: bool,
        has_credential_prompt: bool,
    ) -> Result<bool, String> {
        let mut leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let record = leases
            .get_mut(session_id)
            .ok_or_else(|| TerminalLeaseError::NotFound.to_string())?;
        validate_owner(&record.lease, agent_session_id, None, operation_id)?;
        let changed = record.frontend_ready == FrontendReadyState::Pending;
        if changed {
            record.frontend_ready = if !terminal_connected {
                FrontendReadyState::Rejected(
                    "TERMINAL_FRONTEND_NOT_CONNECTED: terminal is not connected".into(),
                )
            } else if !output_listener_ready {
                FrontendReadyState::Rejected(
                    "TERMINAL_FRONTEND_OUTPUT_NOT_READY: terminal output listener is not ready"
                        .into(),
                )
            } else if has_pending_user_input {
                FrontendReadyState::Rejected(
                    "TERMINAL_FRONTEND_PENDING_INPUT: terminal has unsubmitted user input".into(),
                )
            } else if has_unverified_user_submission {
                FrontendReadyState::Rejected(
                    "TERMINAL_FRONTEND_UNVERIFIED_INPUT: terminal has a user submission awaiting output"
                        .into(),
                )
            } else if has_credential_prompt {
                FrontendReadyState::Rejected(
                    "TERMINAL_FRONTEND_CREDENTIAL_PROMPT: terminal is awaiting credentials or host-key confirmation"
                        .into(),
                )
            } else {
                FrontendReadyState::Ready
            };
            match &record.frontend_ready {
                FrontendReadyState::Ready => log::info!(
                    "Agent terminal frontend ready session_id={session_id} agent_session_id={agent_session_id} operation_id={operation_id}"
                ),
                FrontendReadyState::Rejected(error) => log::warn!(
                    "Agent terminal frontend rejected lease session_id={session_id} agent_session_id={agent_session_id} operation_id={operation_id} reason={error}"
                ),
                FrontendReadyState::Pending => {}
            }
            self.changed.notify_all();
        }
        Ok(changed)
    }

    pub(crate) fn wait_frontend_ready(
        &self,
        session_id: &str,
        agent_session_id: &str,
        task_id: &str,
        operation_id: &str,
        timeout: Duration,
    ) -> Result<(), String> {
        let leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let (leases, timed) = self
            .changed
            .wait_timeout_while(leases, timeout, |leases| {
                leases.get(session_id).is_some_and(|record| {
                    record.lease.agent_session_id == agent_session_id
                        && record.lease.task_id == task_id
                        && record.lease.operation_id == operation_id
                        && record.frontend_ready == FrontendReadyState::Pending
                })
            })
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let record = leases
            .get(session_id)
            .ok_or_else(|| TerminalLeaseError::NotFound.to_string())?;
        validate_owner(&record.lease, agent_session_id, Some(task_id), operation_id)?;
        match &record.frontend_ready {
            FrontendReadyState::Ready => Ok(()),
            FrontendReadyState::Rejected(error) => Err(error.clone()),
            FrontendReadyState::Pending if timed.timed_out() => Err(
                "TERMINAL_FRONTEND_READY_TIMEOUT: terminal frontend did not acknowledge the lease"
                    .into(),
            ),
            FrontendReadyState::Pending => Err(
                "TERMINAL_FRONTEND_READY_UNAVAILABLE: terminal frontend readiness is unavailable"
                    .into(),
            ),
        }
    }

    pub(crate) fn validate_control_owner(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
    ) -> Result<AgentTerminalLease, String> {
        let leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let record = leases
            .get(session_id)
            .ok_or_else(|| TerminalLeaseError::NotFound.to_string())?;
        validate_owner(&record.lease, agent_session_id, None, operation_id)?;
        Ok(record.lease.clone())
    }

    pub(crate) fn write(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        data: String,
        source: TerminalInputSource<'_>,
    ) -> Result<(), String> {
        let input_kind = match source {
            TerminalInputSource::System { .. } if data.as_bytes() == [3] => {
                TerminalInputKind::Interrupt
            }
            TerminalInputSource::System { .. } => TerminalInputKind::SystemControl,
            TerminalInputSource::User | TerminalInputSource::Agent { .. } => {
                TerminalInputKind::Text
            }
        };
        self.write_with_kind(sessions, session_id, data, source, input_kind)
            .map(|_| ())
    }

    pub(crate) fn write_binary(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        bytes: Vec<u8>,
        source: TerminalInputSource<'_>,
    ) -> Result<(), String> {
        self.write_payload_with_kind(
            sessions,
            session_id,
            TerminalInputPayload::Binary(bytes),
            source,
            TerminalInputKind::Binary,
            || {},
        )
        .map(|_| ())
    }

    pub(crate) fn write_with_kind(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        data: String,
        source: TerminalInputSource<'_>,
        input_kind: TerminalInputKind,
    ) -> Result<Option<crate::terminal_broker::TerminalInputReceipt>, String> {
        self.write_payload_with_kind(
            sessions,
            session_id,
            TerminalInputPayload::Text(data),
            source,
            input_kind,
            || {},
        )
    }

    /// Record executable submission only after lease and broker admission.
    /// Rejection by either gate proves that no transport write was attempted.
    #[cfg(test)]
    pub(crate) fn write_executable(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        data: String,
        source: TerminalInputSource<'_>,
        submission_attempted: &mut bool,
        revalidate_after_persistence: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let TerminalInputSource::Agent {
            agent_session_id,
            task_id,
            operation_id,
        } = source
        else {
            return Err(TerminalLeaseError::OperationMismatch.to_string());
        };
        // Durable intent precedes admission. The executor holds its serial gate,
        // but no lease/Broker mutex spans file I/O. Admission rechecks all gates.
        if let Err(error) =
            self.broker
                .prepare_executable(session_id, agent_session_id, task_id, operation_id)
        {
            if error == "TERMINAL_SUBMISSION_ALREADY_RECORDED" {
                *submission_attempted = true;
            }
            return Err(error);
        }
        revalidate_after_persistence()?;
        self.write_payload_with_kind(
            sessions,
            session_id,
            TerminalInputPayload::Text(data),
            source,
            TerminalInputKind::Executable,
            || *submission_attempted = true,
        )
        .map(|_| ())
    }

    #[allow(clippy::too_many_arguments)]
    fn write_payload_with_kind(
        &self,
        sessions: &SessionManager,
        session_id: &str,
        payload: TerminalInputPayload,
        source: TerminalInputSource<'_>,
        input_kind: TerminalInputKind,
        on_transport_admitted: impl FnOnce(),
    ) -> Result<Option<crate::terminal_broker::TerminalInputReceipt>, String> {
        // Keep authorization and enqueue in one lease critical section. Without
        // this, a User write could pass while Idle and race an Agent acquire
        // before its bytes reach the terminal command queue.
        let turn_guards = self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        let require_foreground_handoff = matches!(source, TerminalInputSource::User)
            && turn_guards
                .get(session_id)
                .is_some_and(|guard| !guard.manual_input);
        let leases = self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?;
        // Enabled Broker ownership is authoritative. This map retains readiness
        // and event registrations; disabled legacy transports use the old gate.
        if !self.broker.snapshot(None)?.rollout.enabled {
            authorize_input(leases.get(session_id).map(|record| &record.lease), source)?;
        }
        let broker_source = match source {
            TerminalInputSource::User => TerminalBrokerInputSource::User,
            TerminalInputSource::Agent {
                agent_session_id,
                task_id,
                operation_id,
            } => TerminalBrokerInputSource::Agent {
                agent_session_id: agent_session_id.to_string(),
                task_id: task_id.to_string(),
                operation_id: operation_id.to_string(),
            },
            TerminalInputSource::System {
                operation_id: Some(operation_id),
            } => TerminalBrokerInputSource::System {
                operation_id: operation_id.to_string(),
            },
            TerminalInputSource::System { operation_id: None } => {
                return Err(TerminalLeaseError::OperationMismatch.to_string());
            }
        };
        if matches!(source, TerminalInputSource::System { .. })
            && !matches!(
                input_kind,
                TerminalInputKind::Interrupt | TerminalInputKind::SystemControl
            )
        {
            return Err(TerminalLeaseError::OperationMismatch.to_string());
        }
        match payload {
            TerminalInputPayload::Text(data) => {
                let observed_bytes = data.as_bytes().to_vec();
                self.broker.admit_terminal_input_with_turn_guard(
                    session_id,
                    broker_source,
                    input_kind,
                    &observed_bytes,
                    require_foreground_handoff,
                    || {
                        on_transport_admitted();
                        sessions.write_session_input(session_id, data)
                    },
                )
            }
            TerminalInputPayload::Binary(bytes) => {
                let observed_bytes = bytes.clone();
                self.broker.admit_terminal_input_with_turn_guard(
                    session_id,
                    broker_source,
                    input_kind,
                    &observed_bytes,
                    require_foreground_handoff,
                    || {
                        on_transport_admitted();
                        sessions.write_session_bytes(session_id, bytes)
                    },
                )
            }
        }
    }

    pub(crate) fn release_turn(&self, agent_session_id: &str) -> Result<(), String> {
        self.taken_over
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .retain(|(_, agent)| agent != agent_session_id);
        self.turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .retain(|_, guard| {
                guard.delegates.remove(agent_session_id);
                guard.owner != agent_session_id
            });
        Ok(())
    }

    pub(crate) fn has_lease(&self, session_id: &str) -> Result<bool, String> {
        if self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .contains_key(session_id)
        {
            return Ok(true);
        }
        Ok(self
            .leases
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .contains_key(session_id))
    }

    pub(crate) fn protected_session_ids(&self) -> Result<Vec<String>, String> {
        let mut session_ids = self
            .turn_guards
            .lock()
            .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
            .keys()
            .cloned()
            .collect::<HashSet<_>>();
        session_ids.extend(
            self.leases
                .lock()
                .map_err(|_| TerminalLeaseError::Unavailable.to_string())?
                .keys()
                .cloned(),
        );
        Ok(session_ids.into_iter().collect())
    }

    #[cfg(test)]
    pub(crate) fn lease(&self, session_id: &str) -> Option<AgentTerminalLease> {
        self.leases
            .lock()
            .ok()
            .and_then(|leases| leases.get(session_id).map(|record| record.lease.clone()))
    }

    fn publish(&self, event: AgentTerminalLeaseEvent) {
        let publisher = self
            .publisher
            .lock()
            .ok()
            .and_then(|publisher| publisher.clone());
        if let Some(publisher) = publisher {
            publisher(&event);
        }
    }
}

fn validate_owner(
    lease: &AgentTerminalLease,
    agent_session_id: &str,
    task_id: Option<&str>,
    operation_id: &str,
) -> Result<(), String> {
    if lease.operation_id != operation_id {
        return Err(TerminalLeaseError::OperationMismatch.to_string());
    }
    if lease.agent_session_id != agent_session_id
        || task_id.is_some_and(|task_id| lease.task_id != task_id)
    {
        return Err(TerminalLeaseError::OwnerMismatch.to_string());
    }
    Ok(())
}

fn authorize_input(
    lease: Option<&AgentTerminalLease>,
    source: TerminalInputSource<'_>,
) -> Result<(), String> {
    match (source, lease) {
        (TerminalInputSource::User, Some(_)) => {
            Err(TerminalLeaseError::UserInputBlocked.to_string())
        }
        (TerminalInputSource::User, None) => Ok(()),
        (
            TerminalInputSource::Agent {
                agent_session_id,
                task_id,
                operation_id,
            },
            Some(lease),
        ) => validate_owner(lease, agent_session_id, Some(task_id), operation_id),
        (TerminalInputSource::Agent { .. }, None) => Err(TerminalLeaseError::NotFound.to_string()),
        (TerminalInputSource::System { operation_id: None }, _) => {
            Err(TerminalLeaseError::OperationMismatch.to_string())
        }
        (
            TerminalInputSource::System {
                operation_id: Some(operation_id),
            },
            Some(lease),
        ) if lease.operation_id == operation_id => Ok(()),
        (TerminalInputSource::System { .. }, _) => {
            Err(TerminalLeaseError::OperationMismatch.to_string())
        }
    }
}

fn released_event(
    lease: AgentTerminalLease,
    reason: TerminalLeaseReleaseReason,
) -> AgentTerminalLeaseEvent {
    AgentTerminalLeaseEvent {
        session_id: lease.session_id,
        agent_session_id: lease.agent_session_id,
        task_id: lease.task_id,
        operation_id: lease.operation_id,
        acquired_at_unix_ms: lease.acquired_at_unix_ms,
        state: TerminalLeaseEventState::Released,
        command_display: None,
        command_submission: None,
        command_execution: None,
        command_phase: None,
        reason: Some(reason),
    }
}

fn log_release(lease: &AgentTerminalLease, reason: TerminalLeaseReleaseReason) {
    log::info!(
        "Agent terminal lease released session_id={} agent_session_id={} task_id={} operation_id={} reason={reason:?}",
        lease.session_id,
        lease.agent_session_id,
        lease.task_id,
        lease.operation_id
    );
}

#[cfg(test)]
mod tests {
    include!("../tests/native/terminal_lease.rs");
}
