use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Notify};
use tokio_util::sync::CancellationToken;

use crate::ai::AiProviderConfig;

use super::{
    AgentCapabilityScope, AgentScopedPayload, AgentSessionEventPayload, AgentSessionSnapshot,
    AgentSessionStore, AgentSubagentSession, ModelAdapter,
};

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AgentLifecyclePhase {
    Idle,
    Running,
    Waiting,
    Stopping,
    Disposed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentActiveScope {
    pub(crate) turn_id: String,
    pub(crate) step_id: Option<String>,
}

#[derive(Clone)]
pub(crate) struct AgentModelSelection {
    pub(crate) provider: AiProviderConfig,
    pub(crate) adapter: Arc<dyn ModelAdapter>,
}

pub(crate) struct AgentEntry {
    pub(crate) session_id: String,
    // A new in-memory Agent starts a new series when a persisted session resumes.
    pub(crate) request_series_id: String,
    pub(crate) model: Mutex<Option<AgentModelSelection>>,
    pub(crate) model_registry: Mutex<Option<super::ModelRegistry>>,
    capability_scope: Mutex<Option<AgentCapabilityScope>>,
    pub(crate) subagent: Option<AgentSubagentSession>,
    owner: Mutex<Option<std::sync::Weak<AgentEntry>>>,
    cancellation: CancellationToken,
    tool_cancellation: Mutex<CancellationToken>,
    admitting: AtomicBool,
    admission_gate: Mutex<()>,
    driver_active: AtomicBool,
    title_started: AtomicBool,
    phase: Mutex<AgentLifecyclePhase>,
    scope: Mutex<Option<AgentActiveScope>>,
    idle: Notify,
    retry_wake: Arc<Notify>,
    waiting_for_retry: Arc<AtomicBool>,
    changes: watch::Sender<()>,
    #[cfg(test)]
    lifecycle: Mutex<Vec<&'static str>>,
}

pub(crate) struct RetryWaitGuard {
    waiting_for_retry: Arc<AtomicBool>,
}

impl Drop for RetryWaitGuard {
    fn drop(&mut self) {
        self.waiting_for_retry.store(false, Ordering::Release);
    }
}

impl AgentEntry {
    fn new(
        session_id: String,
        provider: AiProviderConfig,
        adapter: Arc<dyn ModelAdapter>,
        capability_scope: Option<AgentCapabilityScope>,
        subagent: Option<AgentSubagentSession>,
        initial_phase: AgentLifecyclePhase,
    ) -> Self {
        Self::new_with_model(
            session_id,
            Some(AgentModelSelection { provider, adapter }),
            capability_scope,
            subagent,
            initial_phase,
        )
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(
        session_id: String,
        capability_scope: Option<AgentCapabilityScope>,
        subagent: Option<AgentSubagentSession>,
    ) -> Self {
        Self::new_with_model(
            session_id,
            None,
            capability_scope,
            subagent,
            AgentLifecyclePhase::Idle,
        )
    }

    fn new_with_model(
        session_id: String,
        model: Option<AgentModelSelection>,
        capability_scope: Option<AgentCapabilityScope>,
        subagent: Option<AgentSubagentSession>,
        initial_phase: AgentLifecyclePhase,
    ) -> Self {
        Self {
            session_id,
            request_series_id: format!("series-{}", uuid::Uuid::new_v4().simple()),
            model: Mutex::new(model),
            model_registry: Mutex::new(None),
            capability_scope: Mutex::new(capability_scope),
            subagent,
            owner: Mutex::new(None),
            cancellation: CancellationToken::new(),
            tool_cancellation: Mutex::new(CancellationToken::new()),
            admitting: AtomicBool::new(true),
            admission_gate: Mutex::new(()),
            driver_active: AtomicBool::new(false),
            title_started: AtomicBool::new(false),
            phase: Mutex::new(initial_phase),
            scope: Mutex::new(None),
            idle: Notify::new(),
            retry_wake: Arc::new(Notify::new()),
            waiting_for_retry: Arc::new(AtomicBool::new(false)),
            changes: watch::channel(()).0,
            #[cfg(test)]
            lifecycle: Mutex::new(Vec::new()),
        }
    }

    pub(crate) fn cancellation(&self) -> CancellationToken {
        self.cancellation.clone()
    }

    pub(crate) fn capability_scope(&self) -> Option<AgentCapabilityScope> {
        self.capability_scope
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    pub(crate) fn set_capability_scope(&self, scope: Option<AgentCapabilityScope>) {
        if let Ok(mut guard) = self.capability_scope.lock() {
            *guard = scope;
        }
    }

    pub(crate) fn retry_wake(&self) -> Arc<Notify> {
        Arc::clone(&self.retry_wake)
    }

    pub(crate) fn begin_retry_wait(&self) -> RetryWaitGuard {
        self.waiting_for_retry.store(true, Ordering::Release);
        RetryWaitGuard {
            waiting_for_retry: Arc::clone(&self.waiting_for_retry),
        }
    }

    pub(crate) fn wake_retry(&self) -> bool {
        if !self.waiting_for_retry.load(Ordering::Acquire) {
            return false;
        }
        self.retry_wake.notify_waiters();
        true
    }

    pub(crate) fn claim_title_generation(&self) -> bool {
        !self.title_started.swap(true, Ordering::AcqRel)
    }

    pub(crate) fn usage_database(&self) -> Option<crate::db::Database> {
        self.model_registry.lock().ok().and_then(|guard| {
            guard
                .as_ref()
                .and_then(|registry| registry.usage_database())
        })
    }

    pub(crate) fn prepare_model(&self) -> Result<crate::llm::runtime::PreparedModel, String> {
        let model = self.model()?;
        if let Some(registry) = self
            .model_registry
            .lock()
            .map_err(|_| "MODEL_REGISTRY_UNAVAILABLE")?
            .as_ref()
        {
            return registry.prepare(&model);
        }
        #[cfg(test)]
        return Ok(crate::llm::runtime::PreparedModel {
            route: crate::llm::runtime::fixture_route(&model.provider),
            provider: model.provider,
            adapter: model.adapter,
            images: None,
        });
        #[cfg(not(test))]
        Err("MODEL_REGISTRY_UNAVAILABLE".into())
    }

    pub(crate) fn prepare_utility_model(
        &self,
    ) -> Result<crate::llm::runtime::PreparedModel, String> {
        let model = self.model()?;
        if let Some(registry) = self
            .model_registry
            .lock()
            .map_err(|_| "MODEL_REGISTRY_UNAVAILABLE")?
            .as_ref()
        {
            return registry.prepare_utility(&model);
        }
        self.prepare_model()
    }

    pub(crate) fn prepare_fallback_model(
        &self,
        route: &crate::llm::routes::ProviderRoute,
    ) -> Option<crate::llm::runtime::PreparedModel> {
        let registry = self.model_registry.lock().ok()?.clone()?;
        registry.prepare_fallback(route)
    }

    pub(crate) fn model(&self) -> Result<AgentModelSelection, String> {
        self.model
            .lock()
            .map_err(|_| "Agent model selection lock is unavailable".to_string())?
            .clone()
            .ok_or_else(|| "MODEL_SELECTION_REQUIRED".into())
    }

    pub(crate) fn phase(&self) -> Result<AgentLifecyclePhase, String> {
        self.phase
            .lock()
            .map(|phase| *phase)
            .map_err(|_| "Agent lifecycle lock is unavailable".to_string())
    }

    pub(crate) fn set_phase(&self, phase: AgentLifecyclePhase) -> Result<(), String> {
        *self
            .phase
            .lock()
            .map_err(|_| "Agent lifecycle lock is unavailable".to_string())? = phase;
        self.changes.send_replace(());
        Ok(())
    }

    pub(crate) fn subscribe_changes(&self) -> watch::Receiver<()> {
        self.changes.subscribe()
    }

    pub(crate) fn set_scope(&self, scope: Option<AgentActiveScope>) -> Result<(), String> {
        *self
            .scope
            .lock()
            .map_err(|_| "Agent scope lock is unavailable".to_string())? = scope;
        Ok(())
    }

    pub(crate) fn scope(&self) -> Result<Option<AgentActiveScope>, String> {
        self.scope
            .lock()
            .map(|scope| scope.clone())
            .map_err(|_| "Agent scope lock is unavailable".to_string())
    }

    pub(crate) fn try_acquire_driver(&self) -> Result<bool, String> {
        Ok(self
            .with_input_admission(|| {
                if matches!(
                    self.phase()?,
                    AgentLifecyclePhase::Waiting
                        | AgentLifecyclePhase::Stopping
                        | AgentLifecyclePhase::Disposed
                ) {
                    return Ok(false);
                }
                Ok(self
                    .driver_active
                    .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                    .is_ok())
            })?
            .unwrap_or(false))
    }

    pub(crate) fn release_driver(&self) {
        self.driver_active.store(false, Ordering::Release);
        self.idle.notify_waiters();
        self.changes.send_replace(());
    }

    /// Reserve the worker slot while archive validates and closes the durable
    /// Session. Ended Agents may be in Stopping, so this also covers them.
    pub(crate) fn try_acquire_archive(&self) -> bool {
        self.driver_active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    pub(crate) fn is_driver_active(&self) -> bool {
        self.driver_active.load(Ordering::Acquire)
    }

    pub(crate) fn stop_admission(&self) -> Result<(), String> {
        let _gate = self
            .admission_gate
            .lock()
            .map_err(|_| "Agent admission lock is unavailable")?;
        self.admitting.store(false, Ordering::Release);
        self.tool_cancellation()?.cancel();
        self.set_phase(AgentLifecyclePhase::Stopping)?;
        self.record_lifecycle("stop-admission");
        Ok(())
    }

    pub(crate) fn tool_cancellation(&self) -> Result<CancellationToken, String> {
        self.tool_cancellation
            .lock()
            .map(|token| token.clone())
            .map_err(|_| "Agent tool cancellation lock is unavailable".into())
    }

    pub(crate) fn with_input_admission<T>(
        &self,
        claim: impl FnOnce() -> Result<T, String>,
    ) -> Result<Option<T>, String> {
        let Some(owners) = self.admission_owners()? else {
            return Ok(None);
        };
        // A root stop also fences descendants before the teardown has reached
        // them. Acquire in ownership order so siblings share that boundary.
        let mut guards = Vec::with_capacity(owners.len() + 1);
        for entry in owners
            .iter()
            .rev()
            .map(Arc::as_ref)
            .chain(std::iter::once(self))
        {
            guards.push(
                entry
                    .admission_gate
                    .lock()
                    .map_err(|_| "Agent admission lock is unavailable")?,
            );
            if !entry.admitting.load(Ordering::Acquire) || entry.cancellation.is_cancelled() {
                return Ok(None);
            }
        }
        claim().map(Some)
    }

    pub(crate) fn is_admitting(&self) -> bool {
        self.admitting.load(Ordering::Acquire)
            && self.admission_owners().is_ok_and(|owners| {
                owners.is_some_and(|owners| {
                    owners.iter().all(|owner| {
                        owner.admitting.load(Ordering::Acquire)
                            && !owner.cancellation.is_cancelled()
                    })
                })
            })
    }

    fn admission_owners(&self) -> Result<Option<Vec<Arc<Self>>>, String> {
        let mut owners = Vec::new();
        loop {
            let entry = owners.last().map_or(self, Arc::as_ref);
            let owner = entry
                .owner
                .lock()
                .map_err(|_| "Agent ownership lock unavailable")?;
            let Some(link) = owner.as_ref() else {
                drop(owner);
                return Ok(Some(owners));
            };
            let Some(parent) = link.upgrade() else {
                return Ok(None);
            };
            drop(owner);
            owners.push(parent);
        }
    }

    pub(crate) fn cancel(&self) {
        self.cancellation.cancel();
        if let Ok(token) = self.tool_cancellation() {
            token.cancel();
        }
        self.changes.send_replace(());
        self.record_lifecycle("cancel");
    }

    pub(crate) async fn await_idle(&self) {
        loop {
            let notified = self.idle.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if !self.is_driver_active() {
                break;
            }
            notified.await;
        }
        self.record_lifecycle("await-idle");
    }

    fn record_lifecycle(&self, action: &'static str) {
        #[cfg(test)]
        if let Ok(mut lifecycle) = self.lifecycle.lock() {
            lifecycle.push(action);
        }
        #[cfg(not(test))]
        let _ = action;
    }
}

#[derive(Clone, Default)]
pub(crate) struct AgentRegistry {
    entries: Arc<Mutex<HashMap<String, Arc<AgentEntry>>>>,
}

impl AgentRegistry {
    pub(crate) fn set_owner(
        &self,
        child: &Arc<AgentEntry>,
        parent: &Arc<AgentEntry>,
    ) -> Result<(), String> {
        // Propagate stop to native workers immediately, without interrupting
        // the parent driver before its descendants have finished settling.
        let token = parent.tool_cancellation()?.child_token();
        let mut child_token = child
            .tool_cancellation
            .lock()
            .map_err(|_| "Agent tool cancellation lock is unavailable")?;
        if child_token.is_cancelled() {
            token.cancel();
        }
        *child_token = token;
        *child
            .owner
            .lock()
            .map_err(|_| "Agent ownership lock unavailable")? = Some(Arc::downgrade(parent));
        Ok(())
    }

    pub(crate) fn has_live_parent(&self, entry: &Arc<AgentEntry>) -> Result<bool, String> {
        let owner = entry
            .owner
            .lock()
            .map_err(|_| "Agent ownership lock unavailable")?
            .as_ref()
            .and_then(std::sync::Weak::upgrade);
        let Some(owner) = owner else {
            return Ok(false);
        };
        Ok(self
            .get(&owner.session_id)?
            .is_some_and(|live| Arc::ptr_eq(&live, &owner)))
    }

    pub(crate) fn require_live_root(&self, entry: &Arc<AgentEntry>) -> Result<(), String> {
        if !self
            .get(&entry.session_id)?
            .is_some_and(|live| Arc::ptr_eq(&live, entry))
        {
            return Err("CALLER_NOT_LIVE: human input requires the exact live agent".into());
        }
        if self.has_live_parent(entry)? {
            return Err("DELEGATED_CALLER: report unresolved questions in the child result".into());
        }
        Ok(())
    }
    pub(crate) fn attach(
        &self,
        sessions: AgentSessionStore,
        session_id: String,
        provider: AiProviderConfig,
        adapter: Arc<dyn ModelAdapter>,
    ) -> Result<AgentHandle, String> {
        let snapshot = sessions.snapshot(&session_id)?;
        if snapshot.ended {
            return Err("ended Agent session cannot attach an Agent".into());
        }
        let initial_phase = if snapshot.status == super::AgentSessionStatus::Waiting {
            AgentLifecyclePhase::Waiting
        } else {
            AgentLifecyclePhase::Idle
        };
        let entry = Arc::new(AgentEntry::new(
            session_id.clone(),
            provider,
            adapter,
            snapshot.header.capability_scope,
            snapshot.header.subagent,
            initial_phase,
        ));
        self.attach_entry(sessions, session_id, entry)
    }

    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        any(windows, all(target_os = "macos", target_arch = "aarch64"))
    ))]
    pub(crate) fn attach_without_model(
        &self,
        sessions: AgentSessionStore,
        session_id: String,
    ) -> Result<AgentHandle, String> {
        let snapshot = sessions.snapshot(&session_id)?;
        if snapshot.ended || snapshot.header.model_selection.is_some() {
            return Err("ACCEPTANCE_LIVE_NO_MODEL_SESSION_REQUIRED".into());
        }
        let phase = if snapshot.status == super::AgentSessionStatus::Waiting {
            AgentLifecyclePhase::Waiting
        } else {
            AgentLifecyclePhase::Idle
        };
        let entry = Arc::new(AgentEntry::new_with_model(
            session_id.clone(),
            None,
            snapshot.header.capability_scope,
            snapshot.header.subagent,
            phase,
        ));
        self.attach_entry(sessions, session_id, entry)
    }

    fn attach_entry(
        &self,
        sessions: AgentSessionStore,
        session_id: String,
        entry: Arc<AgentEntry>,
    ) -> Result<AgentHandle, String> {
        let mut entries = self
            .entries
            .lock()
            .map_err(|_| "Agent registry is unavailable".to_string())?;
        if entries.contains_key(&session_id) {
            return Err("Agent Session already has a registered Agent".into());
        }
        entries.insert(session_id, Arc::clone(&entry));
        Ok(AgentHandle {
            registry: self.clone(),
            sessions,
            entry,
        })
    }

    pub(crate) fn get(&self, session_id: &str) -> Result<Option<Arc<AgentEntry>>, String> {
        self.entries
            .lock()
            .map_err(|_| "Agent registry is unavailable".to_string())
            .map(|entries| entries.get(session_id).cloned())
    }

    pub(crate) fn detach(&self, session_id: &str) -> Result<(), String> {
        self.entries
            .lock()
            .map_err(|_| "Agent registry is unavailable".to_string())?
            .remove(session_id);
        Ok(())
    }

    #[cfg(test)]
    fn count(&self) -> usize {
        self.entries.lock().unwrap().len()
    }
}

pub(crate) struct AgentHandle {
    registry: AgentRegistry,
    sessions: AgentSessionStore,
    entry: Arc<AgentEntry>,
}

impl AgentHandle {
    pub(crate) fn entry(&self) -> Arc<AgentEntry> {
        Arc::clone(&self.entry)
    }

    pub(crate) async fn dispose(&self) -> Result<AgentSessionSnapshot, String> {
        self.finish(true).await
    }

    pub(crate) async fn interrupt(&self) -> Result<AgentSessionSnapshot, String> {
        self.finish(false).await
    }

    async fn finish(&self, terminate: bool) -> Result<AgentSessionSnapshot, String> {
        self.entry.stop_admission()?;
        self.entry.cancel();
        self.entry.await_idle().await;
        if let Some(scope) = self.entry.scope()? {
            let mut payloads = Vec::new();
            if let Some(step_id) = scope.step_id {
                payloads.push(AgentScopedPayload {
                    turn_id: Some(scope.turn_id.clone()),
                    step_id: Some(step_id),
                    payload: AgentSessionEventPayload::StepEnd {
                        reason: "cancelled".into(),
                    },
                });
            }
            payloads.push(AgentScopedPayload {
                turn_id: Some(scope.turn_id),
                step_id: None,
                payload: AgentSessionEventPayload::TurnEnd {
                    reason: "cancelled".into(),
                },
            });
            self.sessions
                .append_batch(&self.entry.session_id, payloads)?;
            self.entry.set_scope(None)?;
        }
        self.entry.record_lifecycle("flush-session");
        let current = self.sessions.snapshot(&self.entry.session_id)?;
        let snapshot = if current.ended {
            current
        } else if terminate {
            self.sessions.cancel(&self.entry.session_id)?
        } else {
            self.sessions.interrupt(&self.entry.session_id)?
        };
        self.entry.record_lifecycle("dispose-resources");
        self.entry.set_phase(AgentLifecyclePhase::Disposed)?;
        self.registry.detach(&self.entry.session_id)?;
        self.entry.record_lifecycle("detach-agent");
        self.entry.record_lifecycle("detach-session");
        Ok(snapshot)
    }

    /// Release a continuable child from memory without ending or cancelling
    /// its durable Session. A later input may attach a fresh Entry to the same
    /// log and Model Surface.
    pub(crate) fn try_suspend(&self) -> Result<bool, String> {
        let _gate = self
            .entry
            .admission_gate
            .lock()
            .map_err(|_| "Agent admission lock is unavailable")?;
        if !self.entry.is_admitting()
            || self.entry.is_driver_active()
            || self.entry.scope()?.is_some()
            || self.entry.phase()? != AgentLifecyclePhase::Idle
        {
            return Ok(false);
        }
        let snapshot = self.sessions.snapshot(&self.entry.session_id)?;
        if snapshot.ended
            || snapshot.status != super::AgentSessionStatus::Idle
            || !snapshot.inbox.next_turn.is_empty()
            || !snapshot.inbox.next_step.is_empty()
        {
            return Ok(false);
        }
        self.entry.admitting.store(false, Ordering::Release);
        self.entry.set_phase(AgentLifecyclePhase::Disposed)?;
        self.registry.detach(&self.entry.session_id)?;
        self.entry.record_lifecycle("detach-agent");
        self.entry.record_lifecycle("detach-session");
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use tempfile::TempDir;

    use crate::ai::AiProviderKind;

    use super::super::{
        CreateAgentSessionRequest, ModelRequest, ModelResponse, ModelStreamSink,
        NormalizedModelError,
    };

    struct IdleAdapter;

    #[async_trait]
    impl ModelAdapter for IdleAdapter {
        fn replay_codec(&self) -> &'static dyn crate::llm::adapter::ReplayCodec {
            crate::llm::registry::replay_codec("chat-completions").unwrap()
        }

        async fn stream(
            &self,
            _request: ModelRequest,
            _cancellation: CancellationToken,
            _sink: Arc<dyn ModelStreamSink>,
        ) -> Result<ModelResponse, NormalizedModelError> {
            unreachable!("lifecycle test does not start the driver")
        }
    }

    fn setup() -> (TempDir, AgentSessionStore, AgentRegistry) {
        let root = tempfile::tempdir().unwrap();
        let sessions = AgentSessionStore::default();
        sessions.configure(root.path().to_path_buf()).unwrap();
        sessions
            .create(CreateAgentSessionRequest {
                session_id: "session-1".into(),
                task_id: "task-1".into(),
                goal: "test lifecycle".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: None,
                permission_mode: None,
                execution_surface: crate::agent_runtime::AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        (root, sessions, AgentRegistry::default())
    }

    fn provider() -> AiProviderConfig {
        AiProviderConfig {
            model_definition: Some(crate::llm::catalog::fixture_definition(
                AiProviderKind::Ollama,
                32768,
            )),
            profile: "ollama".into(),
            retry_policy: None,
            id: "fake".into(),
            kind: AiProviderKind::Ollama,
            base_url: "http://127.0.0.1:11434".into(),
            model: "fake".into(),
            reasoning_effort: Some("off".to_string()),
            requires_api_key: false,
            api_key: None,
        }
    }

    #[tokio::test]
    async fn handle_disposes_in_the_declared_order_and_detaches_once() {
        let (_root, sessions, registry) = setup();
        let handle = registry
            .attach(
                sessions,
                "session-1".into(),
                provider(),
                Arc::new(IdleAdapter),
            )
            .unwrap();
        let entry = handle.entry();
        handle.dispose().await.unwrap();
        assert_eq!(registry.count(), 0);
        assert_eq!(entry.phase().unwrap(), AgentLifecyclePhase::Disposed);
        assert_eq!(
            *entry.lifecycle.lock().unwrap(),
            [
                "stop-admission",
                "cancel",
                "await-idle",
                "flush-session",
                "dispose-resources",
                "detach-agent",
                "detach-session",
            ]
        );
    }

    #[test]
    fn stopped_admission_blocks_input_before_cancellation() {
        let selection = provider();
        let adapter = crate::llm::adapter::ModelAdapterFactory::create(
            &crate::llm::registry::HttpModelAdapterFactory,
            selection.clone(),
            None,
        )
        .unwrap();
        let entry = AgentEntry::new(
            "session-admission".into(),
            selection,
            adapter,
            None,
            None,
            AgentLifecyclePhase::Idle,
        );
        assert_eq!(
            entry
                .with_input_admission(|| {
                    assert!(entry.admission_gate.try_lock().is_err());
                    Ok(1)
                })
                .unwrap(),
            Some(1)
        );
        entry.stop_admission().unwrap();
        assert!(!entry.cancellation().is_cancelled());
        let invoked = AtomicBool::new(false);
        assert_eq!(
            entry
                .with_input_admission(|| {
                    invoked.store(true, Ordering::Release);
                    Ok(2)
                })
                .unwrap(),
            None
        );
        assert!(!invoked.load(Ordering::Acquire));
        assert_eq!(entry.phase().unwrap(), AgentLifecyclePhase::Stopping);
    }

    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    #[test]
    fn explicit_acceptance_owner_has_no_model_and_keeps_registry_cancellation() {
        let (_root, sessions, registry) = setup();
        let handle = registry
            .attach_without_model(sessions.clone(), "session-1".into())
            .unwrap();
        let entry = handle.entry();
        assert_eq!(
            entry.model().err().as_deref(),
            Some("MODEL_SELECTION_REQUIRED")
        );
        assert!(registry
            .attach_without_model(sessions, "session-1".into())
            .is_err());
        let cancellation = entry.cancellation();
        assert!(!cancellation.is_cancelled());
        entry.cancel();
        assert!(cancellation.is_cancelled());
    }

    #[test]
    fn registry_rejects_a_second_agent_for_the_same_session() {
        let (_root, sessions, registry) = setup();
        let _handle = registry
            .attach(
                sessions.clone(),
                "session-1".into(),
                provider(),
                Arc::new(IdleAdapter),
            )
            .unwrap();
        assert!(registry
            .attach(
                sessions,
                "session-1".into(),
                provider(),
                Arc::new(IdleAdapter),
            )
            .is_err());
    }

    #[tokio::test]
    async fn await_idle_does_not_miss_concurrent_driver_release() {
        let (_root, sessions, registry) = setup();
        let handle = registry
            .attach(
                sessions,
                "session-1".into(),
                provider(),
                Arc::new(IdleAdapter),
            )
            .unwrap();
        let entry = handle.entry();
        for _ in 0..64 {
            assert!(entry.try_acquire_driver().unwrap());
            let waiter_entry = entry.clone();
            let waiter = tokio::spawn(async move {
                waiter_entry.await_idle().await;
            });
            tokio::task::yield_now().await;
            entry.release_driver();
            tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
                .await
                .expect("await_idle must not lose driver release wakeup")
                .unwrap();
        }
    }
}
