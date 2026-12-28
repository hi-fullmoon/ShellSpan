use std::collections::HashMap;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::ai::AiProviderConfig;
use base64::Engine;
use tauri::Emitter;

use super::{
    recover_open_scope, AgentArtifactStore, AgentCompactionManager, AgentDriverConfig,
    AgentHookBus, AgentInboxLane, AgentInboxMessage, AgentLifecyclePhase, AgentMessageSource,
    AgentRegistry, AgentSessionEvent, AgentSessionEventPage, AgentSessionEventsRequest,
    AgentSessionListPage, AgentSessionListRequest, AgentSessionSnapshot, AgentSessionStore,
    AgentToolDecision, AgentToolDecisionInput, AgentToolPipeline, CreateAgentSessionRequest,
    ModelRegistry, NativeToolAdapter, NativeToolEngine, NativeToolRuntime, NativeToolRuntimeSlot,
    OrchestrationToolRuntime, OrchestrationToolRuntimeSlot, SubAgentManager,
};

#[cfg(all(
    feature = "native-input-acceptance",
    debug_assertions,
    target_os = "macos",
    target_arch = "aarch64"
))]
#[path = "mac_submission_acceptance.rs"]
mod mac_submission_acceptance;

#[cfg(all(windows, debug_assertions, feature = "native-input-acceptance"))]
#[path = "windows_sandbox_acceptance.rs"]
mod windows_sandbox_acceptance;

#[cfg(test)]
use super::{
    assistant_content_text, AgentAfterToolHook, AgentBeforeToolHook, AgentPreStepHook,
    AgentRequestReason, AgentSessionEventPayload, AgentToolFailedHook, ModelAdapterFactory,
};

struct TerminalAdmissionGuard {
    engine: Arc<NativeToolEngine>,
    agent_session_id: String,
    committed: bool,
}

fn validate_image_queue_budget(
    provider: &AiProviderConfig,
    route: &crate::llm::catalog::VisionBudget,
    snapshot: &AgentSessionSnapshot,
    content: &str,
    images: &[super::images::ImageRef],
    terminal_context: Option<&super::AgentTerminalContextSnapshot>,
    replacing: Option<&str>,
) -> Result<(), String> {
    let mut request = super::ModelRequest::from_surface(
        "image-admission".into(),
        &snapshot.surface,
        String::new(),
        Vec::new(),
    );
    for pending in snapshot
        .inbox
        .next_turn
        .iter()
        .chain(&snapshot.inbox.next_step)
    {
        if !pending.images.is_empty() && Some(pending.message_id.as_str()) != replacing {
            request.messages.push(super::ModelMessage::UserImages {
                content: pending.content.clone(),
                images: pending.images.clone(),
                data_urls: Vec::new(),
            });
        }
    }
    if let Some(context) = terminal_context {
        request.messages.push(super::ModelMessage::User {
            content: context.model_content(),
        });
    }
    request.messages.push(super::ModelMessage::UserImages {
        content: content.into(),
        images: images.to_vec(),
        data_urls: Vec::new(),
    });
    super::images::validate_request_image_budget(
        route,
        super::images::request_image_refs(&request),
    )?;
    let budget = super::estimate_model_surface_budget(provider, &request)?;
    if budget.estimated_input_tokens > budget.usable_input_tokens {
        return Err("IMAGE_TOKEN_BUDGET".into());
    }
    Ok(())
}

struct AgentStopGuard {
    sessions: Arc<Mutex<HashSet<String>>>,
    session_id: String,
}

impl Drop for AgentStopGuard {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(&self.session_id);
        }
    }
}

struct ActiveCompaction {
    cancellation: tokio_util::sync::CancellationToken,
    completed: tokio::sync::watch::Sender<bool>,
}

struct AgentCompactGuard {
    sessions: Arc<Mutex<HashMap<String, ActiveCompaction>>>,
    session_id: String,
    completed: tokio::sync::watch::Sender<bool>,
    _driver_lease: Option<ActiveDriverLease>,
}

impl Drop for AgentCompactGuard {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(&self.session_id);
        }
        let _ = self.completed.send(true);
    }
}

pub(crate) struct TerminalCloseGuard {
    terminals: Arc<Mutex<HashSet<String>>>,
    terminal_id: String,
}

impl Drop for TerminalCloseGuard {
    fn drop(&mut self) {
        if let Ok(mut terminals) = self.terminals.lock() {
            terminals.remove(&self.terminal_id);
        }
    }
}

impl Drop for TerminalAdmissionGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.engine.release_terminal_turn(&self.agent_session_id);
        }
    }
}

pub(crate) struct AgentRuntimeBuilder {
    sessions: AgentSessionStore,
    models: ModelRegistry,
    hooks: AgentHookBus,
    driver_config: AgentDriverConfig,
    native_tools: Arc<dyn NativeToolRuntime>,
    native_slot: Option<NativeToolRuntimeSlot>,
    native_engine: Arc<NativeToolEngine>,
    artifacts: AgentArtifactStore,
    orchestration_slot: OrchestrationToolRuntimeSlot,
}

impl AgentRuntimeBuilder {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    pub(crate) fn model_factory(mut self, factory: Arc<dyn ModelAdapterFactory>) -> Self {
        self.models = ModelRegistry::with_factory(factory);
        self
    }

    #[cfg(test)]
    pub(crate) fn pre_step_hook(mut self, hook: Arc<dyn AgentPreStepHook>) -> Self {
        self.hooks = self.hooks.with_pre_step_hook(hook);
        self
    }

    #[cfg(test)]
    pub(crate) fn before_tool_hook(mut self, hook: Arc<dyn AgentBeforeToolHook>) -> Self {
        self.hooks = self.hooks.with_before_tool_hook(hook);
        self
    }

    #[cfg(test)]
    pub(crate) fn after_tool_hook(mut self, hook: Arc<dyn AgentAfterToolHook>) -> Self {
        self.hooks = self.hooks.with_after_tool_hook(hook);
        self
    }

    #[cfg(test)]
    pub(crate) fn tool_failed_hook(mut self, hook: Arc<dyn AgentToolFailedHook>) -> Self {
        self.hooks = self.hooks.with_tool_failed_hook(hook);
        self
    }

    #[cfg(test)]
    pub(crate) fn driver_config(mut self, driver_config: AgentDriverConfig) -> Self {
        self.driver_config = driver_config;
        self
    }

    #[cfg(test)]
    pub(crate) fn native_tool_runtime(mut self, native: Arc<dyn NativeToolRuntime>) -> Self {
        self.native_tools = native;
        self.native_slot = None;
        self
    }

    pub(crate) fn build(self) -> AgentRuntime {
        let agents = AgentRegistry::default();
        let tool_pipeline = AgentToolPipeline::new(
            agents.clone(),
            self.sessions.clone(),
            self.hooks.clone(),
            Arc::clone(&self.native_tools),
            self.artifacts.clone(),
            self.orchestration_slot.clone(),
            Arc::clone(&self.native_engine),
        );
        let compactions =
            AgentCompactionManager::new(self.sessions.clone(), self.artifacts.clone());
        let subagents = Arc::new(SubAgentManager::new(
            self.sessions.clone(),
            agents.clone(),
            self.models.clone(),
            self.hooks.clone(),
            tool_pipeline.clone(),
            compactions.clone(),
            self.driver_config,
        ));
        let orchestration: Arc<dyn OrchestrationToolRuntime> = subagents.clone();
        self.orchestration_slot
            .install(&orchestration)
            .expect("fresh orchestration slot is available");
        AgentRuntime {
            file_references: super::file_references::FileReferenceRuntime::new(
                self.sessions.clone(),
                self.native_tools.clone(),
            ),
            sessions: self.sessions,
            agents,
            handles: Arc::new(Mutex::new(HashMap::new())),
            configured_root: Arc::new(Mutex::new(None)),
            app_configured: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            terminal_submission_gate: Arc::new(Mutex::new(())),
            stopping_sessions: Arc::new(Mutex::new(HashSet::new())),
            compacting_sessions: Arc::new(Mutex::new(HashMap::new())),
            recovering_sessions: Arc::new(Mutex::new(HashSet::new())),
            restoring_checkpoints: Arc::new(Mutex::new(HashSet::new())),
            closing_terminals: Arc::new(Mutex::new(HashSet::new())),
            models: self.models,
            hooks: self.hooks,
            tools: tool_pipeline,
            artifacts: self.artifacts,
            compactions,
            native_slot: self.native_slot,
            native_engine: self.native_engine,
            scratch: Arc::new(Mutex::new(None)),
            driver_config: self.driver_config,
            subagents,
        }
    }
}

#[derive(Clone)]
pub(crate) struct AgentRuntime {
    pub(crate) file_references: super::file_references::FileReferenceRuntime,
    sessions: AgentSessionStore,
    agents: AgentRegistry,
    handles: Arc<Mutex<HashMap<String, super::AgentHandle>>>,
    configured_root: Arc<Mutex<Option<PathBuf>>>,
    app_configured: Arc<std::sync::atomic::AtomicBool>,
    terminal_submission_gate: Arc<Mutex<()>>,
    stopping_sessions: Arc<Mutex<HashSet<String>>>,
    compacting_sessions: Arc<Mutex<HashMap<String, ActiveCompaction>>>,
    recovering_sessions: Arc<Mutex<HashSet<String>>>,
    restoring_checkpoints: Arc<Mutex<HashSet<String>>>,
    closing_terminals: Arc<Mutex<HashSet<String>>>,
    models: ModelRegistry,
    hooks: AgentHookBus,
    tools: AgentToolPipeline,
    artifacts: AgentArtifactStore,
    compactions: AgentCompactionManager,
    native_slot: Option<NativeToolRuntimeSlot>,
    native_engine: Arc<NativeToolEngine>,
    scratch: Arc<Mutex<Option<super::scratch::ScratchStore>>>,
    driver_config: AgentDriverConfig,
    subagents: Arc<SubAgentManager>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WakeOutcome {
    Started,
    AlreadyRunning,
    NotStarted,
}

struct ActiveDriverLease(Arc<super::AgentEntry>);

struct SessionRecoveryGuard {
    sessions: Arc<Mutex<HashSet<String>>>,
    session_id: String,
}

impl Drop for SessionRecoveryGuard {
    fn drop(&mut self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.remove(&self.session_id);
        }
    }
}

pub(crate) struct CheckpointRestoreGuard {
    runtime: AgentRuntime,
    session_id: String,
    entry: Option<Arc<super::AgentEntry>>,
}

impl Drop for CheckpointRestoreGuard {
    fn drop(&mut self) {
        if let Some(entry) = self.entry.take() {
            entry.release_driver();
        }
        if let Ok(mut restoring) = self.runtime.restoring_checkpoints.lock() {
            restoring.remove(&self.session_id);
        }
        if self
            .runtime
            .sessions
            .has_ready_input(&self.session_id)
            .unwrap_or(false)
        {
            let _ = self.runtime.wake(&self.session_id);
        }
    }
}

/// Resolves the terminal transport that an Agent turn is allowed to lock.
/// macOS sandbox (`MacNono`) sessions execute visible commands exclusively in
/// their managed sandbox PTY and must never lock the source host terminal.
pub(super) fn resolve_effective_bound_terminal_id(
    broker: &crate::terminal_broker::TerminalSessionBroker,
    agent_session_id: &str,
    target: &super::AgentSessionTarget,
) -> Result<Option<String>, String> {
    if target.local_sandbox_required == Some(super::event::LocalSandboxKind::MacNono) {
        return Ok(broker
            .active_sandbox_transports_for_agent(agent_session_id)?
            .into_iter()
            .next()
            .map(|(transport_id, _)| transport_id));
    }
    Ok(Some(target.session_id.clone()))
}

fn terminal_turn_ancestors(
    sessions: &AgentSessionStore,
    snapshot: &AgentSessionSnapshot,
) -> Result<Vec<String>, String> {
    let mut ancestors = Vec::new();
    if snapshot.header.subagent.is_none() {
        return Ok(ancestors);
    }
    let terminal = snapshot
        .header
        .target
        .as_ref()
        .ok_or("missing child terminal target")?;
    let mut parent_id = snapshot.header.parent_session_id.clone();
    while let Some(id) = parent_id {
        if ancestors.len() >= 16 || ancestors.contains(&id) {
            return Err("invalid terminal delegation lineage".into());
        }
        let parent = sessions.snapshot(&id)?;
        if parent.ended
            || parent.archived
            || parent.header.execution_surface != super::AgentExecutionSurface::BoundTerminal
            || parent
                .header
                .target
                .as_ref()
                .is_none_or(|target| target != terminal)
        {
            return Err(
                "terminal delegation requires live ancestors on the same frozen target".into(),
            );
        }
        ancestors.push(id);
        parent_id = if parent.header.subagent.is_some() {
            parent.header.parent_session_id
        } else {
            None
        };
    }
    Ok(ancestors)
}

impl Drop for ActiveDriverLease {
    fn drop(&mut self) {
        self.0.release_driver();
    }
}

impl Default for AgentRuntime {
    fn default() -> Self {
        AgentRuntimeBuilder::new().build()
    }
}

impl Default for AgentRuntimeBuilder {
    fn default() -> Self {
        let native_slot = NativeToolRuntimeSlot::default();
        let native_engine = Arc::new(NativeToolEngine::default());
        Self {
            sessions: AgentSessionStore::default(),
            models: ModelRegistry::default(),
            hooks: AgentHookBus::default(),
            driver_config: AgentDriverConfig::default(),
            native_tools: Arc::new(native_slot.clone()),
            native_slot: Some(native_slot),
            native_engine,
            artifacts: AgentArtifactStore::default(),
            orchestration_slot: OrchestrationToolRuntimeSlot::default(),
        }
    }
}

impl AgentRuntime {
    pub(crate) async fn prepare_images(
        &self,
        uploads: Vec<super::images::ImageUpload>,
    ) -> Result<Vec<super::images::ImageUpload>, String> {
        let permit = self.models.images.import_permit()?;
        let store = self.models.images.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            store.normalize_draft(&uploads)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(test)]
    pub(crate) async fn submit_images(
        &self,
        input: super::images::ImageSubmission,
    ) -> Result<AgentSessionSnapshot, String> {
        self.submit_images_with_admission(input, false, None).await
    }

    pub(crate) async fn submit_images_with_admission(
        &self,
        input: super::images::ImageSubmission,
        paused: bool,
        target_turn_id: Option<&str>,
    ) -> Result<AgentSessionSnapshot, String> {
        let runtime = self.clone();
        let target_turn_id = target_turn_id.map(str::to_owned);
        tokio::task::spawn_blocking(move || {
            runtime.admit_images(input, paused, target_turn_id.as_deref())
        })
        .await
        .map_err(|error| error.to_string())?
    }

    fn admit_images(
        &self,
        input: super::images::ImageSubmission,
        paused: bool,
        target_turn_id: Option<&str>,
    ) -> Result<AgentSessionSnapshot, String> {
        use super::images::{digest, ImageOperation};
        self.check_terminal_submission_owner(&input.session_id, &input.client_operation_id)?;
        super::images::validate_upload_envelope(&input.images)?;
        if input.content.len() > super::MAX_AGENT_MESSAGE_BYTES {
            return Err("IMAGE_TEXT_LIMIT".into());
        }
        let terminal_context =
            self.prepare_terminal_context(&input.session_id, input.terminal_context.clone())?;
        let operation = ImageOperation {
            session_id: input.session_id.clone(),
            client_operation_id: input.client_operation_id.clone(),
        };
        // Fingerprint original input, not sanitized text or normalized pixels.
        let fingerprint = digest(&serde_json::to_vec(&serde_json::json!({"content":input.content, "lane":input.lane, "images":input.images})).map_err(|e| e.to_string())?);
        if let Some(receipt) =
            self.image_submission_receipt(&operation, &fingerprint, target_turn_id)?
        {
            return Ok(receipt);
        }
        let store = &self.models.images;
        let lease = store.begin_operation(&operation)?;
        let _permit = store.import_permit()?;
        self.with_image_store(|| {
            if let Some(receipt) =
                self.image_submission_receipt(&operation, &fingerprint, target_turn_id)?
            {
                return Ok(receipt);
            }
            let entry = self
                .agents
                .get(&input.session_id)?
                .ok_or("IMAGE_SESSION_NOT_STARTED")?;
            if entry.cancellation().is_cancelled() || lease.token.is_cancelled() {
                return Err("IMAGE_CANCELLED".into());
            }
            super::images::vision_route(&entry.model()?.provider)?;
            let images = store.import(&input.images, &lease.token)?;
            store.boundary("beforeInbox", &lease.token)?;
            let (snapshot, mut reservation, _terminal_gate) =
                store.commit_operation(&lease, || {
                    if entry.cancellation().is_cancelled() {
                        return Err("IMAGE_CANCELLED".into());
                    }
                    let provider = entry.model()?.provider;
                    let route = super::images::vision_route(&provider)?;
                    let mut source = AgentMessageSource::user();
                    source
                        .metadata
                        .insert("imageFingerprint".into(), fingerprint.into());
                    let terminal_gate = self
                        .terminal_submission_gate
                        .lock()
                        .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
                    let mut reservation = self.reserve_terminal_submission(
                        &input.session_id,
                        &input.client_operation_id,
                        paused,
                    )?;
                    let snapshot = self.sessions.enqueue_submission_checked(
                        &input.session_id,
                        input.lane,
                        AgentInboxMessage {
                            images,
                            message_id: input.client_operation_id.clone(),
                            client_submission_id: Some(input.client_operation_id),
                            content: crate::redaction::redact_sensitive_text(&input.content),
                            source,
                            terminal_context,
                        },
                        paused,
                        target_turn_id,
                        Some(
                            |snapshot: &AgentSessionSnapshot, message: &AgentInboxMessage| {
                                validate_image_queue_budget(
                                    &provider,
                                    &route,
                                    snapshot,
                                    &message.content,
                                    &message.images,
                                    message.terminal_context.as_ref(),
                                    None,
                                )
                            },
                        ),
                    )?;
                    if let Some(guard) = reservation.as_mut() {
                        guard.committed = !snapshot.ended && !paused;
                    }
                    Ok((snapshot, reservation, terminal_gate))
                })?;
            let _ = store.boundary("afterInbox", &lease.token);
            // Inbox commit is the acknowledgement. A wake failure cannot undo acceptance.
            if !paused {
                match self.wake_with_outcome(&input.session_id) {
                    Ok(WakeOutcome::Started | WakeOutcome::AlreadyRunning) => {}
                    Ok(WakeOutcome::NotStarted) | Err(_) => {
                        if let Some(guard) = reservation.as_mut() {
                            guard.committed = false;
                        }
                    }
                }
            }
            drop(reservation);
            drop(_terminal_gate);
            Ok(snapshot)
        })
    }

    fn image_submission_receipt(
        &self,
        operation: &super::images::ImageOperation,
        fingerprint: &str,
        target_turn_id: Option<&str>,
    ) -> Result<Option<AgentSessionSnapshot>, String> {
        let matches = self.sessions.read_events(&operation.session_id, |events| {
            events.iter().find_map(|event| {
                let super::AgentSessionEventPayload::InboxSpliced {
                    operation: super::AgentInboxOperation::Enqueued,
                    messages,
                    ..
                } = &event.payload
                else {
                    return None;
                };
                let message = messages.iter().find(|message| {
                    message.client_submission_id.as_ref() == Some(&operation.client_operation_id)
                })?;
                let metadata = &message.source.metadata;
                Some(
                    metadata
                        .get("imageFingerprint")
                        .and_then(serde_json::Value::as_str)
                        == Some(fingerprint)
                        && metadata
                            .get("targetTurnId")
                            .and_then(serde_json::Value::as_str)
                            == target_turn_id,
                )
            })
        })?;
        match matches {
            Some(true) => self.sessions.snapshot(&operation.session_id).map(Some),
            Some(false) => Err("IMAGE_SUBMISSION_CONFLICT".into()),
            None => Ok(None),
        }
    }

    pub(crate) fn cancel_image_submission(
        &self,
        input: super::images::ImageOperation,
    ) -> Result<bool, String> {
        self.models.images.cancel_operation(&input)?;
        // A new conversation may still be in creation when its image operation is
        // cancelled. The cancelled token prevents a later submit from committing.
        let events = match self.sessions.all_events(&input.session_id) {
            Ok(events) => events,
            Err(error) if error == "Agent session was not found" => return Ok(false),
            Err(error) => return Err(error),
        };
        Ok(events.iter().any(|e| matches!(&e.payload,
            super::AgentSessionEventPayload::InboxSpliced { operation: super::AgentInboxOperation::Enqueued, messages, .. }
                if messages.iter().any(|m| m.client_submission_id.as_deref() == Some(&input.client_operation_id)))))
    }

    pub(crate) fn image_preview(
        &self,
        input: super::images::ImagePreviewRequest,
    ) -> Result<String, String> {
        // The renderer cannot read by a guessed global blob hash. Require a committed input
        // in the addressed Session, never an arbitrary path or renderer-provided reference.
        let reference = self
            .sessions
            .all_events(&input.session_id)?
            .into_iter()
            .find_map(|e| match e.payload {
                super::AgentSessionEventPayload::InboxSpliced {
                    operation: super::AgentInboxOperation::Enqueued,
                    messages,
                    ..
                } => messages
                    .into_iter()
                    .flat_map(|m| m.images)
                    .find(|r| r.sha256 == input.sha256),
                super::AgentSessionEventPayload::InboxItemUpdated {
                    images: Some(images),
                    ..
                } => images.into_iter().find(|r| r.sha256 == input.sha256),
                _ => None,
            })
            .ok_or("IMAGE_REFERENCE_NOT_IN_SESSION")?;
        Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(self.models.images.read(&reference)?)
        ))
    }

    pub(crate) async fn list_skills(
        &self,
        session_id: &str,
    ) -> Result<super::skill_runtime::SkillUserList, String> {
        self.tools
            .skills
            .list(session_id, tokio_util::sync::CancellationToken::new())
            .await
    }

    pub(crate) async fn resolve_skill_proposal(
        &self,
        input: super::skill_proposals::ResolveSkillProposalInput,
        _credentials: Option<&crate::keychain::CredentialManager>,
    ) -> Result<AgentSessionSnapshot, String> {
        input.validate()?;
        let session_id = input.identity.session_id.clone();
        let records = super::skill_proposals::records(&self.sessions.all_events(&session_id)?);
        let proposal = records
            .iter()
            .find(|r| r.identity == input.identity)
            .ok_or("unknown or stale skill proposal identity")?;
        if proposal.cancelled
            || self.sessions.snapshot(&session_id)?.status == super::AgentSessionStatus::Cancelled
        {
            return Err("skill proposal was cancelled".into());
        }
        if proposal.resolution.is_some()
            && !super::skill_proposals::is_same_submission(proposal, &input)?
        {
            return Err("skill proposal resolution conflicts with its committed decision".into());
        }
        if self.sessions.snapshot(&session_id)?.ended {
            return if super::skill_proposals::is_same_submission(proposal, &input)? {
                self.sessions.snapshot(&session_id)
            } else {
                Err("skill proposal Session has ended".into())
            };
        }
        if self.agents.get(&session_id)?.is_none() {
            let selected = self.sessions.snapshot(&session_id)?.header.model_selection;
            let provider = self
                .models
                .restore_selection(selected.as_ref().unwrap_or(&proposal.provider))?;
            crate::ai::validate_provider_config(&provider, true)?;
            #[cfg(not(test))]
            let api_key = None;
            #[cfg(test)]
            let api_key = if self.models.uses_route_store() {
                None
            } else {
                match _credentials {
                    Some(credentials) => crate::ai::api_key_for_provider(credentials, &provider)?,
                    None if provider.requires_api_key => {
                        return Err(
                            "skill proposal continuation requires provider credentials".into()
                        )
                    }
                    None => None,
                }
            };
            self.start(&session_id, provider, api_key)?;
        }
        let entry = self
            .agents
            .get(&session_id)?
            .ok_or("skill proposal Agent is not live")?;
        let saved_file = self.tools.submit_skill_proposal_resolution(&entry, input)?;
        if saved_file {
            let _ = self.tools.skills.refresh(&session_id).await;
        }
        self.wake(&session_id)?;
        self.sessions.snapshot(&session_id)
    }

    pub(crate) fn inspect_skill_target(
        &self,
        input: super::skill_proposals::InspectSkillTargetInput,
    ) -> Result<super::skill_proposals::SkillTargetInspection, String> {
        let header = self.sessions.snapshot(&input.session_id)?.header;
        let user_dir = self.tools.skills.user_skills_dir();
        super::skill_proposals::inspect_target(
            &header,
            user_dir.as_deref(),
            input.scope,
            &input.name,
        )
    }

    pub(crate) fn list_managed_skills(
        &self,
    ) -> Result<super::skill_proposals::ManagedSkillCatalog, String> {
        let user_dir = self.tools.skills.user_skills_dir();
        super::skill_proposals::list_managed_skills(user_dir.as_deref())
    }

    pub(crate) fn save_user_skill(
        &self,
        input: super::skill_proposals::SaveUserSkillInput,
    ) -> Result<super::skill_proposals::ManagedSkillItem, String> {
        let user_dir = self.tools.skills.user_skills_dir();
        super::skill_proposals::save_user_skill(user_dir.as_deref(), input)
    }

    pub(crate) fn delete_user_skill(
        &self,
        input: super::skill_proposals::DeleteUserSkillInput,
    ) -> Result<(), String> {
        let user_dir = self.tools.skills.user_skills_dir();
        super::skill_proposals::delete_user_skill(user_dir.as_deref(), input)
    }

    pub(crate) fn open_user_skills_dir(&self) -> Result<(), String> {
        let user_dir = self.tools.skills.user_skills_dir();
        super::skill_proposals::open_user_skills_dir(user_dir.as_deref())
    }

    pub(crate) fn answer_question(
        &self,
        input: super::user_questions::AnswerQuestionInput,
        _credentials: Option<&crate::keychain::CredentialManager>,
    ) -> Result<AgentSessionSnapshot, String> {
        input.validate()?;
        let session_id = input.identity.session_id.clone();
        let records = super::user_questions::records(&self.sessions.all_events(&session_id)?);
        let question = records
            .iter()
            .find(|r| r.identity == input.identity)
            .ok_or("unknown or stale question identity")?;
        question.validate_submission(&input)?;
        if question.cancelled
            || self.sessions.snapshot(&session_id)?.status == super::AgentSessionStatus::Cancelled
        {
            return Err("question was cancelled".into());
        }
        let already_committed = if input.action.is_some()
            && question.answer.as_ref().is_some_and(|a| a.action.is_none())
        {
            question.action_answer.is_some()
        } else {
            question.answer.is_some()
        };
        if already_committed && !super::user_questions::is_same_submission(question, &input)? {
            return Err("question answer conflicts with its committed answer".into());
        }
        if self.sessions.snapshot(&session_id)?.ended {
            return if super::user_questions::is_same_submission(question, &input)? {
                self.sessions.snapshot(&session_id)
            } else {
                Err("question Session has ended".into())
            };
        }
        if self.agents.get(&session_id)?.is_none() {
            let selected = self.sessions.snapshot(&session_id)?.header.model_selection;
            let provider = self
                .models
                .restore_selection(selected.as_ref().unwrap_or(&question.provider))?;
            crate::ai::validate_provider_config(&provider, true)?;
            // Production continuations resolve the exact versioned credential in
            // LlmRuntime::prepare_model. Isolated unit tests install fixture keys.
            #[cfg(not(test))]
            let api_key = None;
            #[cfg(test)]
            let api_key = if self.models.uses_route_store() {
                None
            } else {
                match _credentials {
                    Some(credentials) => crate::ai::api_key_for_provider(credentials, &provider)?,
                    None if provider.requires_api_key => {
                        return Err("question continuation requires provider credentials".into())
                    }
                    None => None,
                }
            };
            self.start(&session_id, provider, api_key)?;
        }
        let entry = self
            .agents
            .get(&session_id)?
            .ok_or("question Agent is not live")?;
        self.tools.submit_question_answer(&entry, input)?;
        self.wake(&session_id)?;
        self.sessions.snapshot(&session_id)
    }

    pub(crate) fn configure_llm(
        &self,
        runtime: crate::llm::runtime::LlmRuntime,
    ) -> Result<(), String> {
        self.models.configure_llm(runtime)
    }

    #[cfg(test)]
    pub(crate) fn configure_test_model(
        &self,
        provider: crate::ai::AiProviderConfig,
    ) -> Result<(), String> {
        self.models.register_test_config(provider)
    }
    pub(crate) fn configure_credentials(
        &self,
        credentials: crate::keychain::CredentialManager,
    ) -> Result<(), String> {
        self.subagents.set_credentials(credentials)
    }

    pub(crate) fn is_app_configured(&self) -> bool {
        self.app_configured
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn mark_app_configured(&self) {
        self.app_configured
            .store(true, std::sync::atomic::Ordering::Release);
    }

    pub(crate) fn configure_app_inspector(
        &self,
        inspector: Arc<dyn super::app_actions::AppWorkspaceInspector>,
    ) -> Result<(), String> {
        self.tools.configure_app_inspector(inspector)
    }

    pub(crate) fn configure_app_session_coordinator(
        &self,
        coordinator: Arc<dyn super::app_actions::AppSessionCoordinator>,
    ) -> Result<(), String> {
        self.tools.configure_app_session_coordinator(coordinator)
    }

    pub(crate) fn configure_memory_database(
        &self,
        database: crate::db::Database,
    ) -> Result<(), String> {
        self.tools.configure_memory_database(database)
    }

    pub(crate) fn configure_native(&self, app: tauri::AppHandle) -> Result<(), String> {
        self.native_engine.reconcile_remote_visible_rollout()?;
        let sudo_emitter = app.clone();
        self.native_engine
            .sudo_prompts
            .set_publisher(Arc::new(move |event| {
                sudo_emitter
                    .emit(super::AGENT_SUDO_PROMPT_EVENT, event)
                    .map_err(|_| "failed to open the sudo password prompt".into())
            }))?;
        let emitter = app.clone();
        self.native_engine
            .set_terminal_lease_publisher(Arc::new(move |event| {
                if let Err(error) = emitter.emit(super::AGENT_TERMINAL_LEASE_EVENT, event) {
                    log::warn!("Failed to publish Agent terminal lease event: {error}");
                }
                if event.reason == Some(super::TerminalLeaseReleaseReason::HandedOff) {
                    if let Err(error) = crate::commands::publish_terminal_integration_state(
                        &emitter,
                        &event.session_id,
                    ) {
                        log::warn!("Failed to publish foreground terminal handoff: {error}");
                    }
                }
            }))?;
        let progress_emitter = app.clone();
        self.native_engine
            .set_tool_progress_publisher(Arc::new(move |event| {
                if let Err(error) = progress_emitter.emit(super::AGENT_TOOL_PROGRESS_EVENT, event) {
                    log::warn!("Failed to publish Agent tool progress event: {error}");
                }
            }))?;
        if let Some(slot) = &self.native_slot {
            let adapter = Arc::new(NativeToolAdapter::new(
                app,
                Arc::clone(&self.native_engine),
            )?);
            if let Ok(mut guard) = self.scratch.lock() {
                *guard = Some(adapter.scratch_store());
            }
            slot.install(adapter)?;
        }
        Ok(())
    }

    pub(crate) fn respond_to_sudo_prompt(
        &self,
        prompt_id: uuid::Uuid,
        password: Option<zeroize::Zeroizing<String>>,
    ) -> Result<(), String> {
        self.native_engine.sudo_prompts.respond(prompt_id, password)
    }

    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    pub(crate) fn observe_terminal_raw_output(
        &self,
        session_id: &str,
        bytes: &[u8],
    ) -> Result<Option<crate::terminal_broker::TerminalRawOutputFrame>, String> {
        self.native_engine
            .observe_terminal_raw_output(session_id, bytes)
    }

    pub(super) fn effective_bound_terminal_id(
        &self,
        agent_session_id: &str,
        target: &super::AgentSessionTarget,
    ) -> Result<Option<String>, String> {
        resolve_effective_bound_terminal_id(self.terminal_broker(), agent_session_id, target)
    }

    pub(crate) fn terminal_broker(&self) -> &crate::terminal_broker::TerminalSessionBroker {
        self.native_engine.terminal_broker()
    }

    pub(crate) fn attach_native_terminal_transport(
        &self,
        transport: &str,
        predecessor: Option<&str>,
        kind: crate::terminal_broker::TerminalTransportKind,
        geometry: crate::terminal_broker::TerminalGeometry,
        mode: crate::terminal_command::protocol::InputMode,
    ) -> Result<Option<crate::terminal_broker::TerminalBrokerAttachment>, String> {
        self.native_engine.attach_native_terminal_transport(
            transport,
            predecessor,
            kind,
            geometry,
            mode,
        )
    }
    pub(crate) fn register_native_terminal(
        &self,
        transport: &str,
        profile: crate::terminal_command::registration::VerifiedNativeProfile,
    ) -> Result<crate::terminal_command::protocol::ConnectionEnvelope, String> {
        self.native_engine
            .register_native_terminal(transport, profile)
    }
    pub(crate) fn accept_native_terminal_message(
        &self,
        transport: &str,
        message: crate::terminal_command::protocol::Message,
    ) -> Result<(), String> {
        self.native_engine
            .accept_native_terminal_message(transport, message)
    }
    pub(crate) fn native_terminal_control_closed(&self, transport: &str) -> Result<(), String> {
        self.native_engine.native_terminal_control_closed(transport)
    }
    #[cfg(unix)]
    pub(crate) fn wait_native_initialization(
        &self,
        transport: &str,
        timeout: std::time::Duration,
    ) -> Result<Option<crate::terminal_command::protocol::DisplayBinding>, String> {
        self.native_engine
            .wait_native_initialization(transport, timeout)
    }

    pub(crate) fn terminal_broker_attachment(
        &self,
        transport_session_id: &str,
    ) -> Result<Option<crate::terminal_broker::TerminalBrokerAttachment>, String> {
        self.native_engine
            .terminal_broker_attachment(transport_session_id)
    }

    pub(crate) fn close_terminal_broker_transport(
        &self,
        transport_session_id: &str,
        reason: crate::terminal_broker::TerminalGenerationCloseReason,
    ) -> Result<bool, String> {
        self.native_engine
            .close_terminal_broker_transport(transport_session_id, reason)
    }

    pub(crate) fn resize_terminal_broker(
        &self,
        transport_session_id: &str,
        columns: u32,
        rows: u32,
    ) -> Result<(), String> {
        self.native_engine.resize_terminal_broker(
            transport_session_id,
            crate::terminal_broker::TerminalGeometry::new(columns, rows),
        )
    }

    pub(crate) fn mark_terminal_broker_output_ready(
        &self,
        transport_session_id: &str,
    ) -> Result<(), String> {
        self.native_engine
            .mark_terminal_broker_output_ready(transport_session_id)
    }

    pub(crate) fn set_terminal_broker_output_paused(
        &self,
        transport_session_id: &str,
        paused: bool,
    ) -> Result<(), String> {
        self.native_engine
            .set_terminal_broker_output_paused(transport_session_id, paused)
    }

    pub(crate) fn terminal_broker_snapshot(
        &self,
        transport_session_id: Option<&str>,
    ) -> Result<crate::terminal_broker::TerminalBrokerSnapshot, String> {
        self.native_engine
            .terminal_broker_snapshot(transport_session_id)
    }

    pub(crate) fn terminal_shell_integration_enabled(&self) -> Result<bool, String> {
        self.native_engine.terminal_shell_integration_enabled()
    }

    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    pub(crate) fn terminal_acceptance_raw_output(
        &self,
        transport_session_id: &str,
    ) -> Result<crate::terminal_broker::TerminalAcceptanceRawOutput, String> {
        self.native_engine
            .terminal_acceptance_raw_output(transport_session_id)
    }

    /// Exercises the installed production adapter's preparation boundary without
    /// starting a model, driver, approval or execution. The source is fixed and
    /// bounded to the explicitly isolated acceptance HOME.
    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    pub(crate) fn terminal_acceptance_prepare_raw(
        &self,
        agent_session_id: &str,
        home: &std::path::Path,
        data: &std::path::Path,
        background: bool,
    ) -> Result<serde_json::Value, String> {
        let snapshot = self.sessions.snapshot(agent_session_id)?;
        let header = &snapshot.header;
        let target = header.target.as_ref().ok_or("ACCEPTANCE_TARGET_REQUIRED")?;
        if snapshot.ended
            || header.model_selection.is_some()
            || header.execution_surface != super::AgentExecutionSurface::BoundTerminal
            || header.permission_mode != Some(super::AgentSessionPermissionMode::RequestApproval)
            || target.kind != "local"
            || target.cwd.as_deref() != home.to_str()
            || target.local_root.as_deref() != home.to_str()
        {
            return Err("ACCEPTANCE_ISOLATED_BOUND_TARGET_REQUIRED".into());
        }
        let before = self.terminal_broker_snapshot(Some(&target.session_id))?;
        let raw = before.session.as_ref().map(|session| session.input_mode)
            == Some(crate::terminal_command::protocol::InputMode::Raw);
        let private_eof = std::env::var("SHELLSPAN_ACCEPTANCE_PRIVATE_EOF_PREPARE").as_deref()
            == Ok("1")
            && before.session.as_ref().is_some_and(|session| {
                session.input_mode == crate::terminal_command::protocol::InputMode::NativeInline
                    && session.transport_kind
                        == crate::terminal_broker::TerminalTransportKind::LocalPty
                    && session.integration_state
                        == crate::terminal_broker::TerminalIntegrationState::Unavailable
                    && session.integration_reason.as_deref() == Some("nativeControlClosed")
                    && session.native_peer_profile.is_some()
                    && session.open
            });
        if !raw && !private_eof {
            return Err("ACCEPTANCE_ACTUAL_RAW_TRANSPORT_REQUIRED".into());
        }
        let effect = home.join("phase2-raw-agent-effect");
        let effect_before = effect.try_exists().map_err(|error| error.to_string())?;
        let recovery_before = self.terminal_submission_recovery(data, agent_session_id)?;
        let scratch_target = self
            .sessions
            .scratch_ownership_target(agent_session_id, target)?;
        let request_id = format!("acceptance-{}", uuid::Uuid::new_v4());
        let source = "printf '%s' RAW_AGENT_EFFECT > \"$HOME/phase2-raw-agent-effect\"";
        let request = super::tool_pipeline::NativeToolRequest {
            session_id: header.session_id.clone(),
            task_id: header.task_id.clone(),
            goal: header.goal.clone(),
            success_criteria: header.success_criteria.clone(),
            turn_id: request_id.clone(),
            step_id: request_id.clone(),
            request_id: request_id.clone(),
            model_call: crate::llm::types::ModelToolCall {
                call_id: request_id.clone(),
                provider_call_id: None,
                name: "run_terminal_command".into(),
                arguments: serde_json::json!({
                    "command": source,
                    "explanation": "Verify actual unavailable cooperative terminal preparation refusal without execution",
                    "background": background,
                    "timeoutMs": 5000
                }),
            },
            target: target.clone(),
            scratch_target,
            permission_mode: super::AgentSessionPermissionMode::RequestApproval,
            execution_surface: super::AgentExecutionSurface::BoundTerminal,
        };
        let adapter = self
            .native_slot
            .as_ref()
            .ok_or("ACCEPTANCE_ADAPTER_REQUIRED")?;
        let (rejection, unexpected_preparation_abandoned) = match adapter.prepare(request) {
            Err(error) => (Some(error), false),
            Ok(prepared) => {
                adapter.abandon(&prepared.token);
                (None, true)
            }
        };
        let after = self.terminal_broker_snapshot(Some(&target.session_id))?;
        let recovery_after = self.terminal_submission_recovery(data, agent_session_id)?;
        let effect_after = effect.try_exists().map_err(|error| error.to_string())?;
        Ok(serde_json::json!({
            "requestId": request_id,
            "invocationOrigin": "explicit no-model acceptance request",
            "stage": "installed NativeToolAdapter.prepare",
            "source": source,
            "background": background,
            "rejection": rejection,
            "unexpectedPreparationAbandoned": unexpected_preparation_abandoned,
            "headerBefore": header,
            "sessionAfter": self.sessions.snapshot(agent_session_id)?,
            "brokerBefore": before,
            "brokerAfter": after,
            "recoveryBefore": recovery_before,
            "recoveryAfter": recovery_after,
            "effectPath": effect,
            "effectBefore": effect_before,
            "effectAfter": effect_after
        }))
    }

    pub(crate) fn terminal_submission_recovery(
        &self,
        app_data_root: &std::path::Path,
        agent_session_id: &str,
    ) -> Result<Vec<crate::terminal_command::journal::SubmissionIntent>, String> {
        self.native_engine
            .configure_terminal_submission_root(app_data_root)?;
        self.native_engine
            .terminal_submission_recovery(agent_session_id)
    }

    #[cfg(all(
        feature = "native-input-acceptance",
        debug_assertions,
        target_os = "macos",
        target_arch = "aarch64"
    ))]
    pub(crate) fn terminal_acceptance_input_lease(
        &self,
        agent_session_id: &str,
        home: &std::path::Path,
        release: bool,
    ) -> Result<serde_json::Value, String> {
        let snapshot = self.sessions.snapshot(agent_session_id)?;
        let header = &snapshot.header;
        let target = header.target.as_ref().ok_or("ACCEPTANCE_TARGET_REQUIRED")?;
        if snapshot.ended
            || !agent_session_id.starts_with("phase2-toast-")
            || header.model_selection.is_some()
            || header.execution_surface != super::AgentExecutionSurface::BoundTerminal
            || header.permission_mode != Some(super::AgentSessionPermissionMode::RequestApproval)
            || target.kind != "local"
            || target.cwd.as_deref() != home.to_str()
            || target.local_root.as_deref() != home.to_str()
        {
            return Err("ACCEPTANCE_ISOLATED_BOUND_TARGET_REQUIRED".into());
        }
        self.native_engine.terminal_acceptance_input_lease(
            &target.session_id,
            &header.session_id,
            &header.task_id,
            release,
        )
    }

    pub(crate) fn register_terminal_integration_channel(
        &self,
        transport_session_id: &str,
        integration_id: &str,
        shell: crate::terminal_integration::TerminalShellKind,
    ) -> Result<(), String> {
        self.native_engine.register_terminal_integration_channel(
            transport_session_id,
            integration_id,
            shell,
        )
    }

    pub(crate) fn accept_terminal_integration_event(
        &self,
        transport_session_id: &str,
        integration_id: &str,
        event: crate::terminal_integration::TerminalIntegrationControlEvent,
    ) -> Result<(), String> {
        self.native_engine.accept_terminal_integration_event(
            transport_session_id,
            integration_id,
            event,
        )
    }

    pub(crate) fn terminal_integration_channel_closed(
        &self,
        transport_session_id: &str,
        integration_id: &str,
        reason: &str,
    ) -> Result<(), String> {
        self.native_engine.terminal_integration_channel_closed(
            transport_session_id,
            integration_id,
            reason,
        )
    }

    pub(crate) fn mark_terminal_integration_degraded(
        &self,
        transport_session_id: &str,
        shell: crate::terminal_integration::TerminalShellKind,
        reason: &str,
    ) -> Result<(), String> {
        self.native_engine
            .mark_terminal_integration_degraded(transport_session_id, shell, reason)
    }

    pub(crate) fn mark_terminal_integration_unavailable(
        &self,
        transport_session_id: &str,
        shell: crate::terminal_integration::TerminalShellKind,
        reason: &str,
    ) -> Result<(), String> {
        self.native_engine.mark_terminal_integration_unavailable(
            transport_session_id,
            shell,
            reason,
        )
    }

    pub(crate) fn write_user_terminal_input(
        &self,
        sessions: &crate::models::SessionManager,
        session_id: &str,
        data: String,
    ) -> Result<(), String> {
        self.native_engine
            .write_user_terminal_input(sessions, session_id, data)
    }

    pub(crate) fn write_user_terminal_binary_input(
        &self,
        sessions: &crate::models::SessionManager,
        session_id: &str,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        self.native_engine
            .write_user_terminal_binary_input(sessions, session_id, bytes)
    }

    pub(crate) fn acknowledge_terminal_lease_ready(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
        terminal_connected: bool,
        output_listener_ready: bool,
        has_pending_user_input: bool,
        has_unverified_user_submission: bool,
        has_credential_prompt: bool,
        reduced_motion: bool,
    ) -> Result<bool, String> {
        self.native_engine.acknowledge_terminal_lease_ready(
            session_id,
            agent_session_id,
            operation_id,
            terminal_connected,
            output_listener_ready,
            has_pending_user_input,
            has_unverified_user_submission,
            has_credential_prompt,
            reduced_motion,
        )
    }

    pub(crate) fn takeover_terminal(
        &self,
        sessions: &crate::models::SessionManager,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
    ) -> Result<bool, String> {
        self.native_engine
            .takeover_terminal(sessions, session_id, agent_session_id, operation_id)
    }

    pub(crate) fn handoff_uncertain_foreground(
        &self,
        session_id: &str,
        agent_session_id: &str,
        operation_id: &str,
    ) -> Result<bool, String> {
        self.native_engine
            .handoff_uncertain_foreground(session_id, agent_session_id, operation_id)
    }

    pub(crate) fn terminal_closed(&self, session_id: &str) -> Result<bool, String> {
        self.native_engine.terminal_closed(session_id)
    }

    pub(crate) async fn close_terminal(
        &self,
        sessions: &crate::models::SessionManager,
        terminal_id: &str,
    ) -> Result<(), String> {
        let _closing = self.begin_terminal_close(terminal_id)?;
        let stopped = self.stop_terminal_agents(terminal_id).await;
        self.finish_terminal_close(sessions, terminal_id, stopped)
            .await
    }

    async fn finish_terminal_close(
        &self,
        sessions: &crate::models::SessionManager,
        terminal_id: &str,
        stopped: Result<(), String>,
    ) -> Result<(), String> {
        if !self
            .closing_terminals
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?
            .contains(terminal_id)
        {
            return Err("TERMINAL_CLOSE_NOT_STARTED".into());
        }
        match stopped {
            Ok(()) => {
                self.terminal_closed(terminal_id)?;
                self.drain_and_close_terminal_transport(sessions, terminal_id)
                    .await
            }
            Err(error) if error.starts_with("TERMINAL_INPUT_RECOVERY_REQUIRED:") => {
                // The recovery fence stays in place while the worker drains.
                // Closing retires the registration without settling the intent.
                let completed = self
                    .drain_and_close_terminal_transport(sessions, terminal_id)
                    .await;
                self.terminal_closed(terminal_id)?;
                let agents = self.stop_terminal_agents(terminal_id).await;
                completed.and(agents)
            }
            Err(error) => Err(error),
        }
    }

    async fn drain_and_close_terminal_transport(
        &self,
        sessions: &crate::models::SessionManager,
        terminal_id: &str,
    ) -> Result<(), String> {
        // Remove the input sink while the close guard still owns admission.
        // Keep raw capture until the worker finalizes and publishes its output.
        let completed = match sessions.close_with_completion(terminal_id) {
            Ok(Some(completion)) => tokio::task::spawn_blocking(move || {
                completion.recv_timeout(std::time::Duration::from_secs(10))
            })
            .await
            .map_err(|error| format!("TERMINAL_CLOSE_OUTPUT_UNCONFIRMED: waiter failed: {error}"))
            .and_then(|result| {
                result.map_err(|error| format!("TERMINAL_CLOSE_OUTPUT_UNCONFIRMED: {error}"))
            }),
            Ok(None) => Ok(()),
            Err(error) => Err(error),
        };
        let reason = if completed.is_ok() {
            crate::terminal_broker::TerminalGenerationCloseReason::UserClosed
        } else {
            crate::terminal_broker::TerminalGenerationCloseReason::TransportDisconnected
        };
        self.close_terminal_broker_transport(terminal_id, reason)?;
        completed
    }

    pub(crate) fn begin_terminal_close(
        &self,
        terminal_id: &str,
    ) -> Result<TerminalCloseGuard, String> {
        // Serialize with the final registration in start(), without holding a
        // synchronous lock while waiting for model/tool cancellation.
        let _handles = self
            .handles
            .lock()
            .map_err(|_| "Agent handle registry is unavailable")?;
        let mut terminals = self
            .closing_terminals
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        if !terminals.insert(terminal_id.to_string()) {
            return Err("TERMINAL_CLOSE_IN_PROGRESS".into());
        }
        Ok(TerminalCloseGuard {
            terminals: Arc::clone(&self.closing_terminals),
            terminal_id: terminal_id.to_string(),
        })
    }

    fn require_open_terminal_target(&self, session_id: &str) -> Result<(), String> {
        let snapshot = self.sessions.snapshot(session_id)?;
        if let Some(target) = snapshot.header.target {
            if self
                .closing_terminals
                .lock()
                .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?
                .contains(&target.session_id)
            {
                return Err("TERMINAL_CLOSE_IN_PROGRESS".into());
            }
        }
        Ok(())
    }

    pub(crate) async fn stop_terminal_agents(&self, terminal_id: &str) -> Result<(), String> {
        let mut associated = self.sessions.terminal_root_sessions(terminal_id)?;
        if let Ok(Some(binding)) = self.terminal_broker().local_sandbox_binding(terminal_id) {
            if !associated.contains(&binding.agent_session_id) {
                associated.push(binding.agent_session_id);
            }
        }
        for id in &associated {
            if let Some(entry) = self.agents.get(id)? {
                entry.stop_admission()?;
            }
        }
        let mut failure = None;
        for id in associated {
            if let Err(error) = self.cancel(&id).await {
                failure.get_or_insert(error);
            }
        }
        failure.map_or(Ok(()), Err)
    }

    pub(crate) fn native_engine(&self) -> &Arc<NativeToolEngine> {
        &self.native_engine
    }

    pub(crate) fn prepare_for_shutdown(
        &self,
        sessions: &crate::models::SessionManager,
    ) -> Result<usize, String> {
        self.sessions.clear_publisher();
        self.native_engine.prepare_for_shutdown(sessions)
    }

    pub(crate) fn configure(&self, app_data_root: PathBuf) -> Result<(), String> {
        let mut configured = self
            .configured_root
            .lock()
            .map_err(|_| "Agent configuration is unavailable")?;
        if let Some(root) = configured.as_ref() {
            return if root == &app_data_root {
                Ok(())
            } else {
                Err("Agent data root changed after initialization".into())
            };
        }
        self.native_engine
            .configure_terminal_submission_root(&app_data_root)?;
        self.native_engine.configure_terminal_broker_rollout()?;
        let parallelism = std::env::var("SHELLSPAN_MAX_PARALLEL_TOOL_CALLS")
            .map(Some)
            .or_else(|error| match error {
                std::env::VarError::NotPresent => Ok(None),
                _ => Err("invalid parallel tool limit environment value".to_string()),
            })?;
        self.tools.configure_parallelism(parallelism.as_deref())?;
        self.sessions.configure(app_data_root.clone())?;
        self.tools.skills.configure(&app_data_root)?;
        self.sessions.pause_restored_inputs()?;
        self.models.images.configure(&app_data_root)?;
        self.cleanup_images();
        self.artifacts.configure(&app_data_root)?;
        self.reconcile_artifacts()?;
        *configured = Some(app_data_root);
        Ok(())
    }

    pub(crate) fn set_event_publisher(
        &self,
        publisher: Arc<dyn Fn(&AgentSessionEvent) + Send + Sync>,
    ) -> Result<(), String> {
        let native_engine = Arc::downgrade(&self.native_engine);
        let sessions = self.sessions.downgrade();
        let tools = self.tools.downgrade_turn_cleanup();
        self.sessions.set_publisher(Arc::new(move |event| {
            if matches!(event.payload, super::AgentSessionEventPayload::TurnStart) {
                tools.clear_ephemeral_terminal_results(&event.session_id);
                if let (Some(sessions), Some(native_engine)) =
                    (sessions.upgrade(), native_engine.upgrade())
                {
                    if let Ok(snapshot) = sessions.snapshot(&event.session_id) {
                        if snapshot.header.execution_surface
                            == super::AgentExecutionSurface::BoundTerminal
                        {
                            if let Some(target) = &snapshot.header.target {
                                let effective_terminal = match resolve_effective_bound_terminal_id(
                                    native_engine.terminal_broker(),
                                    &event.session_id,
                                    target,
                                ) {
                                    Ok(terminal_id) => terminal_id,
                                    Err(error) => {
                                        log::warn!(
                                            "Failed to resolve Agent terminal for the turn: {error}"
                                        );
                                        None
                                    }
                                };
                                if let Some(terminal_id) = effective_terminal {
                                    if native_engine
                                        .terminal_turn_owner(&terminal_id)
                                        .ok()
                                        .flatten()
                                        .as_deref()
                                        != Some(&event.session_id)
                                    {
                                        if let Err(error) =
                                            native_engine.release_terminal_turn(&event.session_id)
                                        {
                                            log::warn!(
                                                "Failed to clear previous Agent terminal turn guard: {error}"
                                            );
                                        }
                                    }
                                    let admitted =
                                        terminal_turn_ancestors(&sessions, &snapshot).and_then(
                                            |ancestors| {
                                                if ancestors.is_empty() {
                                                    native_engine.begin_terminal_turn(
                                                        &terminal_id,
                                                        &event.session_id,
                                                    )
                                                } else {
                                                    native_engine.begin_delegated_terminal_turn(
                                                        &terminal_id,
                                                        &event.session_id,
                                                        &ancestors,
                                                    )
                                                }
                                            },
                                        );
                                    if let Err(error) = admitted {
                                        log::warn!(
                                            "Failed to lock Agent terminal for the turn: {error}"
                                        );
                                    }
                                } else if let Err(error) =
                                    native_engine.release_terminal_turn(&event.session_id)
                                {
                                    log::warn!(
                                        "Failed to clear previous Agent terminal turn guard: {error}"
                                    );
                                }
                            }
                        }
                    }
                }
            } else if matches!(
                event.payload,
                super::AgentSessionEventPayload::TurnEnd { .. }
                    | super::AgentSessionEventPayload::SessionEnded { .. }
                    | super::AgentSessionEventPayload::SessionResumed { .. }
                    | super::AgentSessionEventPayload::SessionTerminalReconnected { .. }
                    | super::AgentSessionEventPayload::AgentStatus {
                        status: super::AgentSessionStatus::Idle,
                        ..
                    }
            ) {
                if matches!(
                    event.payload,
                    super::AgentSessionEventPayload::SessionEnded { .. }
                        | super::AgentSessionEventPayload::SessionTerminalReconnected { .. }
                ) {
                    tools.clear_session_allowlist(&event.session_id);
                }
                if !matches!(
                    event.payload,
                    super::AgentSessionEventPayload::SessionTerminalReconnected { .. }
                ) {
                    if !matches!(
                        event.payload,
                        super::AgentSessionEventPayload::AgentStatus { .. }
                    ) {
                        tools.clear_ephemeral_terminal_results(&event.session_id);
                    }
                    if let Some(native_engine) = native_engine.upgrade() {
                        if let Err(error) = native_engine.release_terminal_turn(&event.session_id) {
                            log::warn!(
                                "Failed to release Agent terminal turn input guard: {error}"
                            );
                        }
                    }
                }
            }
            publisher(event);
        }))
    }

    pub(crate) fn attach_petdex(
        &self,
        adapter: crate::petdex::PetdexAdapter,
    ) -> Result<(), String> {
        self.sessions.attach_petdex(adapter)
    }

    pub(crate) fn create_session(
        &self,
        request: CreateAgentSessionRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        self.sessions.create(request)
    }

    pub(crate) fn reconnect_terminal(
        &self,
        terminals: &crate::models::SessionManager,
        session_id: &str,
        previous_session_id: &str,
        terminal_session_id: &str,
        default_permission_mode: super::AgentSessionPermissionMode,
    ) -> Result<AgentSessionSnapshot, String> {
        // Close and start publish terminal ownership under this lock. Do not move
        // a conversation while an old close can still cancel its selected Agents.
        let _handles = self
            .handles
            .lock()
            .map_err(|_| "Agent handle registry is unavailable")?;
        let closing = self
            .closing_terminals
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        if closing.contains(previous_session_id) || closing.contains(terminal_session_id) {
            return Err("TERMINAL_RECONNECT_BUSY: wait for terminal closure to settle".into());
        }
        drop(closing);
        let entry = self.agents.get(session_id)?;
        let _reserved = if let Some(entry) = &entry {
            if !entry.try_acquire_archive() {
                return Err("terminal reconnect requires a settled driver".into());
            }
            Some(ActiveDriverLease(Arc::clone(entry)))
        } else {
            None
        };
        let snapshot = self.sessions.snapshot(session_id)?;
        let mut target = snapshot
            .header
            .target
            .clone()
            .ok_or("Agent target is missing")?;
        if target.target_id == super::prompt::WORKBENCH_ASK_TARGET_ID
            || target.session_id == super::prompt::WORKBENCH_ASK_TARGET_ID
            || target.session_id.starts_with("direct-")
            || previous_session_id == super::prompt::WORKBENCH_ASK_TARGET_ID
            || previous_session_id.starts_with("direct-")
        {
            return Err(
                "TERMINAL_RECONNECT_UNSUPPORTED: non-terminal sessions cannot be rebound to a terminal"
                    .into(),
            );
        }
        if let Some(entry) = &entry {
            if entry.scope()?.is_some() {
                return Err("terminal reconnect requires a settled turn".into());
            }
        }
        let validate_identity = |target: &super::AgentSessionTarget,
                                 state: &crate::models::SessionTargetState|
         -> Result<(), String> {
            let local = target.kind == "local";
            if state.status != crate::models::SessionStatus::Connected
                || (local
                    && (state.terminal_kind != crate::models::SessionTerminalKind::Local
                        || state.identity.host != "local"))
                || (!local
                    && (target.kind != "remote"
                        || state.terminal_kind != crate::models::SessionTerminalKind::Remote
                        || target.host.as_deref() != Some(state.identity.host.as_str())
                        || target.port != Some(state.identity.port)
                        || target.username.as_deref() != Some(state.identity.username.as_str())))
            {
                return Err(
                    "TERMINAL_RECONNECT_UNVERIFIED: requires the same connected identity".into(),
                );
            }
            Ok(())
        };
        // Pre-validate session identity without holding SessionManager::registry
        // across BrokerState or TerminalLeaseManager locks (lock order is always
        // TerminalLeaseManager -> BrokerState -> SessionManager::registry).
        terminals.with_reconnect_targets(
            previous_session_id,
            terminal_session_id,
            |_previous, state| validate_identity(&target, &state),
        )?;
        if self.native_engine.has_terminal_lease(previous_session_id)?
            || self.native_engine.has_terminal_lease(terminal_session_id)?
        {
            return Err("terminal reconnect requires no execution lease".into());
        }
        let replacement = self.native_engine.verify_reconnect_transport(
            previous_session_id,
            terminal_session_id,
            snapshot.header.execution_surface == super::AgentExecutionSurface::BoundTerminal,
        )?;
        terminals.with_reconnect_targets(
            previous_session_id,
            terminal_session_id,
            |previous, state| {
                validate_identity(&target, &state)?;
                if !replacement
                    && previous.is_some_and(|state| {
                        matches!(
                            state.status,
                            crate::models::SessionStatus::Connected
                                | crate::models::SessionStatus::Connecting
                        )
                    })
                {
                    return Err(
                        "TERMINAL_RECONNECT_SOURCE_ACTIVE: previous terminal is still available"
                            .into(),
                    );
                }
                target.session_id = terminal_session_id.into();
                target.target_id = format!("terminal-{terminal_session_id}");
                let updated = if entry.is_none() {
                    self.sessions.reconnect_terminal_settling_orphaned_turn(
                        session_id,
                        previous_session_id,
                        target,
                        replacement,
                        default_permission_mode,
                    )?
                } else {
                    self.sessions.reconnect_terminal(
                        session_id,
                        previous_session_id,
                        target,
                        replacement,
                        default_permission_mode,
                    )?
                };
                if let Some(entry) = &entry {
                    entry.set_capability_scope(updated.header.capability_scope.clone());
                }
                Ok(updated)
            },
        )
    }

    pub(crate) fn continue_on_target(
        &self,
        request: CreateAgentSessionRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        let entry = request
            .continued_from_session_id
            .as_deref()
            .map(|source| self.agents.get(source))
            .transpose()?
            .flatten();
        let _reserved = if let Some(entry) = &entry {
            if !entry.try_acquire_archive() {
                return Err("target switch requires a settled source driver".into());
            }
            Some(ActiveDriverLease(Arc::clone(entry)))
        } else {
            None
        };
        self.sessions.continue_on_target(request)
    }

    pub(crate) fn select_model(
        &self,
        session_id: &str,
        provider: AiProviderConfig,
        api_key: Option<String>,
    ) -> Result<AgentSessionSnapshot, String> {
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.header.subagent.is_some() || snapshot.ended || snapshot.archived {
            return Err("Model selection requires an active root session".into());
        }
        crate::ai::validate_provider_config(&provider, true)?;
        // Retained image history must remain consumable by the selected model.
        if snapshot.surface.messages.iter().any(|message| {
            matches!(message,
            super::AgentSurfaceMessage::UserImages { images, .. } if !images.is_empty())
        }) || snapshot
            .inbox
            .next_turn
            .iter()
            .chain(&snapshot.inbox.next_step)
            .any(|message| !message.images.is_empty())
        {
            super::images::vision_route(&provider)?;
        }
        let descriptor = super::subagent::provider_descriptor(&provider);
        let adapter = self.models.resolve(provider.clone(), api_key)?;
        let entry = self.agents.get(session_id)?;
        let mut current = entry
            .as_ref()
            .map(|entry| {
                entry
                    .model
                    .lock()
                    .map_err(|_| "Agent model selection lock is unavailable".to_string())
            })
            .transpose()?;
        if self
            .sessions
            .snapshot(session_id)?
            .header
            .model_selection
            .as_ref()
            != Some(&descriptor)
        {
            self.sessions.append(
                session_id,
                None,
                None,
                super::AgentSessionEventPayload::SessionModelSelected {
                    provider: descriptor,
                },
            )?;
        }
        if let Some(current) = current.as_mut() {
            **current = Some(super::AgentModelSelection { provider, adapter });
        }
        self.sessions.snapshot(session_id)
    }

    pub(crate) fn set_permission_mode(
        &self,
        session_id: &str,
        mode: super::AgentSessionPermissionMode,
    ) -> Result<AgentSessionSnapshot, String> {
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.header.subagent.is_some() || snapshot.ended || snapshot.archived {
            return Err("Permission selection requires an active root session".into());
        }
        if snapshot.header.permission_mode != Some(mode) {
            if matches!(
                mode,
                super::AgentSessionPermissionMode::Plan
                    | super::AgentSessionPermissionMode::RequestApproval
            ) {
                self.tools.clear_session_allowlist(session_id);
            }
            self.sessions.append(
                session_id,
                None,
                None,
                super::AgentSessionEventPayload::SessionPermissionChanged { mode },
            )?;
        }
        self.sessions.snapshot(session_id)
    }

    pub(crate) fn bind_project_root(
        &self,
        session_id: &str,
        root: String,
    ) -> Result<AgentSessionSnapshot, String> {
        let entry = self.agents.get(session_id)?;
        let _reserved = if let Some(entry) = &entry {
            if !entry.try_acquire_archive() {
                return Err("Busy: wait for the current operation to finish".into());
            }
            Some(ActiveDriverLease(Arc::clone(entry)))
        } else {
            None
        };
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.uncertain_native_effects
            || snapshot.recovery.kind == super::AgentRecoveryCheckpointKind::WaitingApproval
        {
            return Err("Busy: resolve pending recovery before binding a directory".into());
        }
        if let Some(agent) = &entry {
            if agent.phase()? != AgentLifecyclePhase::Idle || agent.scope()?.is_some() {
                return Err("Busy: wait for the Agent to become idle".into());
            }
        }
        if let Some(target) = &snapshot.header.target {
            if let Some(kind) = target.local_sandbox_required {
                let code = match kind {
                    super::LocalSandboxKind::WindowsAppContainer => {
                        "WINDOWS_SANDBOX_MANAGED_ROOT_REQUIRED"
                    }
                    super::LocalSandboxKind::MacNono => "MAC_SANDBOX_MANAGED_ROOT_REQUIRED",
                };
                return Err(code.into());
            }
            if self.native_engine.has_terminal_lease(&target.session_id)? {
                return Err("Busy: wait for the terminal lease to be released".into());
            }
        }
        self.sessions.append(
            session_id,
            None,
            None,
            super::AgentSessionEventPayload::SessionProjectRootBound { root },
        )?;
        self.sessions.snapshot(session_id)
    }

    pub(crate) fn set_execution_surface(
        &self,
        session_id: &str,
        surface: super::AgentExecutionSurface,
    ) -> Result<AgentSessionSnapshot, String> {
        let entry = self.agents.get(session_id)?;
        let reserved = if let Some(entry) = &entry {
            if !entry.try_acquire_archive() {
                return Err(
                    "EXECUTION_SURFACE_BUSY: wait for the current operation to finish".into(),
                );
            }
            Some(ActiveDriverLease(Arc::clone(entry)))
        } else {
            None
        };
        let result = (|| {
            let snapshot = self.sessions.snapshot(session_id)?;
            if snapshot.header.subagent.is_some() || snapshot.ended || snapshot.archived {
                return Err("Execution surface selection requires an active root Session".into());
            }
            if snapshot.status != super::AgentSessionStatus::Idle
                || snapshot.uncertain_native_effects
                || snapshot.recovery.kind == super::AgentRecoveryCheckpointKind::WaitingApproval
            {
                return Err(
                    "EXECUTION_SURFACE_BUSY: wait for the Agent and terminal to become idle".into(),
                );
            }
            if let Some(agent) = &entry {
                if agent.phase()? != AgentLifecyclePhase::Idle || agent.scope()?.is_some() {
                    return Err("EXECUTION_SURFACE_BUSY: wait for the Agent to become idle".into());
                }
            }
            if let Some(target) = &snapshot.header.target {
                if let Some(kind) = target.local_sandbox_required {
                    if surface != super::AgentExecutionSurface::Direct
                        && !kind.supports_visible_pty()
                    {
                        return Err(kind.direct_required_error().into());
                    }
                }
                if let Some(effective_terminal_id) =
                    self.effective_bound_terminal_id(session_id, target)?
                {
                    if self
                        .native_engine
                        .has_terminal_lease(&effective_terminal_id)?
                    {
                        return Err(
                            "EXECUTION_SURFACE_BUSY: wait for the terminal lease to be released"
                                .into(),
                        );
                    }
                }
            }
            if snapshot.header.execution_surface != surface {
                self.sessions.append(
                    session_id,
                    None,
                    None,
                    super::AgentSessionEventPayload::SessionExecutionSurfaceChanged { surface },
                )?;
            }
            self.sessions.snapshot(session_id)
        })();
        drop(reserved);
        if self.sessions.snapshot(session_id).is_ok_and(|snapshot| {
            !snapshot.inbox.next_turn.is_empty() || !snapshot.inbox.next_step.is_empty()
        }) {
            let _ = self.wake(session_id);
        }
        result
    }

    pub(crate) fn start(
        &self,
        session_id: &str,
        provider: AiProviderConfig,
        api_key: Option<String>,
    ) -> Result<AgentSessionSnapshot, String> {
        let _terminal_gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        self.start_under_admission(session_id, provider, api_key, true)
    }

    fn start_under_admission(
        &self,
        session_id: &str,
        provider: AiProviderConfig,
        api_key: Option<String>,
        wake: bool,
    ) -> Result<AgentSessionSnapshot, String> {
        self.require_session_not_stopping(session_id)?;
        self.require_session_not_compacting(session_id)?;
        self.require_open_terminal_target(session_id)?;
        if self.agents.get(session_id)?.is_some() {
            if wake {
                self.wake(session_id)?;
            }
            return self.sessions.snapshot(session_id);
        }
        if let Some(policy) = provider.retry_policy {
            policy.validate()?;
        }
        self.sessions.repair_step_claims(session_id)?;
        let adapter = self.models.resolve(provider.clone(), api_key)?;
        if self
            .sessions
            .snapshot(session_id)?
            .header
            .model_selection
            .is_none()
        {
            self.sessions.append(
                session_id,
                None,
                None,
                super::AgentSessionEventPayload::SessionModelSelected {
                    provider: super::subagent::provider_descriptor(&provider),
                },
            )?;
        }
        let handle = self.agents.attach(
            self.sessions.clone(),
            session_id.to_string(),
            provider,
            adapter,
        )?;
        let entry = handle.entry();
        *entry
            .model_registry
            .lock()
            .map_err(|_| "MODEL_REGISTRY_UNAVAILABLE")? = Some(self.models.clone());
        if let Err(error) = self.restore_runtime_entry(&entry) {
            self.agents.detach(session_id)?;
            return Err(error);
        }
        let mut handles = match self.handles.lock() {
            Ok(handles) => handles,
            Err(_) => {
                self.agents.detach(session_id)?;
                return Err("Agent handle registry is unavailable".into());
            }
        };
        if let Err(error) = self.require_open_terminal_target(session_id) {
            self.agents.detach(session_id)?;
            return Err(error);
        }
        if handles.contains_key(session_id) {
            self.agents.detach(session_id)?;
            return Err("Agent Session already has an owning handle".into());
        }
        handles.insert(session_id.to_string(), handle);
        drop(handles);
        if wake {
            self.wake(session_id)?;
        }
        self.sessions.snapshot(session_id)
    }

    fn restore_runtime_entry(&self, entry: &Arc<super::AgentEntry>) -> Result<(), String> {
        let session_id = &entry.session_id;
        if entry.subagent.is_some() {
            self.subagents.require_open_fleet_for_child(session_id)?;
        }
        let recovery = self.sessions.snapshot(session_id)?.recovery;
        let observing_closed_execution = recovery.kind
            == super::AgentRecoveryCheckpointKind::ExecutionInFlight
            && entry.subagent.is_none()
            && self.sessions.read_events(session_id, |events| {
                super::recovery::open_turn_id(events).is_none()
            })?;
        if !observing_closed_execution
            && (matches!(
                recovery.status,
                super::AgentRecoveryStatus::Available | super::AgentRecoveryStatus::Required
            ) || recovery.kind == super::AgentRecoveryCheckpointKind::WaitingApproval)
        {
            entry.set_phase(AgentLifecyclePhase::Waiting)?;
        }
        recover_open_scope(&self.sessions, entry)?;
        self.tools.restore_question_phase(entry)?;
        self.tools.restore_skill_proposal_phase(entry)?;
        self.tools.recover_waiting(entry)?;
        self.tools.restore_skill_phase(entry)
    }

    pub(crate) fn generate_session_title(&self, session_id: &str, submission_id: String) {
        if let Ok(Some(entry)) = self.agents.get(session_id) {
            super::session_title::spawn(self.sessions.clone(), entry, submission_id);
        }
    }

    fn prepare_terminal_context(
        &self,
        session_id: &str,
        context: Option<super::AgentTerminalContextSnapshot>,
    ) -> Result<Option<super::AgentTerminalContextSnapshot>, String> {
        let Some(mut context) = context else {
            return Ok(None);
        };
        let snapshot = self.sessions.snapshot(session_id)?;
        let target = snapshot.header.target.as_ref();
        let bound_session_id = target.map(|target| target.session_id.as_str());
        let matches_target = bound_session_id == Some(context.session_id.as_str())
            || (target.is_some_and(|target| target.requires_local_sandbox())
                && self
                    .terminal_broker()
                    .local_sandbox_binding(&context.session_id)
                    .ok()
                    .flatten()
                    .is_some_and(|binding| binding.agent_session_id == session_id));
        if !matches_target {
            return Err("TERMINAL_CONTEXT_TARGET_MISMATCH".into());
        }
        if context.version == 0
            || context.version > 9_007_199_254_740_991
            || context.max_lines == 0
            || context.max_lines > 10_000
            || context.max_bytes == 0
            || context.max_bytes as usize > super::MAX_TERMINAL_CONTEXT_BYTES
            || context.content.len() > context.max_bytes as usize
        {
            return Err("TERMINAL_CONTEXT_LIMIT".into());
        }
        let plain = super::strip_ansi(&context.content);
        context.content = plain
            .lines()
            .map(|line| {
                let clean = line
                    .chars()
                    .filter(|ch| !ch.is_control() || *ch == '\t')
                    .collect::<String>();
                crate::redaction::redact_sensitive_text(&clean)
            })
            .collect::<Vec<_>>()
            .join("\n");
        let max_bytes = context.max_bytes as usize;
        if context.content.len() > max_bytes {
            let mut start = context.content.len() - max_bytes;
            while start < context.content.len() && !context.content.is_char_boundary(start) {
                start += 1;
            }
            if let Some(newline_offset) = context.content[start..].find('\n') {
                let after_newline = start + newline_offset + 1;
                if !context.content[after_newline..].trim().is_empty() {
                    start = after_newline;
                }
            }
            context.content = context.content[start..].to_string();
        }
        if context.content.trim().is_empty()
            || crate::redaction::redact_sensitive_text(&context.content) != context.content
        {
            return Err("TERMINAL_CONTEXT_UNSAFE".into());
        }
        Ok(Some(context))
    }

    #[cfg(test)]
    pub(crate) fn followup_submission(
        &self,
        session_id: &str,
        message_id: String,
        client_submission_id: String,
        content: String,
        terminal_context: Option<super::AgentTerminalContextSnapshot>,
    ) -> Result<AgentSessionSnapshot, String> {
        self.receive_submission(
            session_id,
            message_id,
            client_submission_id,
            content,
            terminal_context,
            AgentInboxLane::NextTurn,
            false,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn receive_submission(
        &self,
        session_id: &str,
        message_id: String,
        client_submission_id: String,
        content: String,
        terminal_context: Option<super::AgentTerminalContextSnapshot>,
        lane: AgentInboxLane,
        paused: bool,
        target_turn_id: Option<&str>,
    ) -> Result<AgentSessionSnapshot, String> {
        self.check_terminal_submission_owner(session_id, &client_submission_id)?;
        let terminal_context = self.prepare_terminal_context(session_id, terminal_context)?;
        let terminal_gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        let mut reservation =
            self.reserve_terminal_submission(session_id, &client_submission_id, paused)?;
        let snapshot = self.sessions.enqueue_submission(
            session_id,
            lane,
            AgentInboxMessage {
                images: Vec::new(),
                message_id,
                client_submission_id: Some(client_submission_id),
                content,
                source: AgentMessageSource::user(),
                terminal_context,
            },
            paused,
            target_turn_id,
        )?;
        if let Some(guard) = reservation.as_mut() {
            guard.committed = !snapshot.ended && !paused;
        }
        // Admission is durable. Scheduling failure cannot turn this receipt into
        // a failed send; the input remains available for explicit continuation.
        if !paused && !snapshot.ended {
            match self.wake_with_outcome(session_id) {
                Ok(WakeOutcome::Started | WakeOutcome::AlreadyRunning) => {}
                Ok(WakeOutcome::NotStarted) => {
                    if let Some(guard) = reservation.as_mut() {
                        guard.committed = false;
                    }
                }
                Err(error) => {
                    if let Some(guard) = reservation.as_mut() {
                        guard.committed = false;
                    }
                    log::warn!(
                        "Agent input accepted but scheduling failed: {}",
                        crate::redaction::redact_sensitive_text(&error)
                    );
                }
            }
        }
        drop(reservation);
        drop(terminal_gate);
        Ok(snapshot)
    }

    pub(crate) fn terminal_turn_owner(&self, session_id: &str) -> Result<Option<String>, String> {
        self.native_engine.terminal_turn_owner(session_id)
    }

    pub(crate) fn terminal_manual_handoffs(
        &self,
        terminals: &crate::models::SessionManager,
    ) -> Result<Vec<super::user_questions::LiveTerminalManualHandoff>, String> {
        self.tools.terminal_manual_handoffs(terminals)
    }

    fn reserve_terminal_submission(
        &self,
        session_id: &str,
        submission_id: &str,
        paused: bool,
    ) -> Result<Option<TerminalAdmissionGuard>, String> {
        self.check_terminal_submission_owner(session_id, submission_id)?;
        if self.sessions.has_submission(session_id, submission_id)? {
            return Ok(None);
        }
        self.require_session_not_stopping(session_id)?;
        self.require_session_not_compacting(session_id)?;
        let snapshot = self.sessions.snapshot(session_id)?;
        let entry = self
            .handles
            .lock()
            .map_err(|_| "Agent handle registry is unavailable".to_string())?
            .get(session_id)
            .map(|handle| handle.entry());
        let Some(entry) = entry else {
            return Ok(None);
        };
        if paused
            || snapshot.ended
            || entry.phase()? == AgentLifecyclePhase::Waiting
            || snapshot.header.execution_surface != super::AgentExecutionSurface::BoundTerminal
        {
            return Ok(None);
        }
        let Some(target) = snapshot.header.target else {
            return Ok(None);
        };
        let Some(effective_terminal_id) = self.effective_bound_terminal_id(session_id, &target)?
        else {
            return Ok(None);
        };
        if self.terminal_turn_owner(&effective_terminal_id)?.as_deref() == Some(session_id) {
            return Ok(None);
        }
        // Atomic acquisition closes the gap between two simultaneous submissions.
        self.native_engine
            .begin_terminal_turn(&effective_terminal_id, session_id)
            .map_err(|error| {
                if error.contains("Agent owner") {
                    "TERMINAL_AGENT_CONFLICT".into()
                } else {
                    error
                }
            })?;
        Ok(Some(TerminalAdmissionGuard {
            engine: Arc::clone(&self.native_engine),
            agent_session_id: session_id.to_string(),
            committed: false,
        }))
    }

    fn check_terminal_submission_owner(
        &self,
        session_id: &str,
        submission_id: &str,
    ) -> Result<(), String> {
        self.require_open_terminal_target(session_id)?;
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.header.execution_surface != super::AgentExecutionSurface::BoundTerminal {
            return Ok(());
        }
        let Some(target) = snapshot.header.target else {
            return Ok(());
        };
        let Some(effective_terminal_id) = self.effective_bound_terminal_id(session_id, &target)?
        else {
            return Ok(());
        };
        let Some(owner) = self.terminal_turn_owner(&effective_terminal_id)? else {
            return Ok(());
        };
        if owner == session_id {
            return Ok(());
        }
        if self.sessions.has_submission(session_id, submission_id)? {
            return Ok(());
        }
        Err(format!("TERMINAL_AGENT_CONFLICT: {owner}"))
    }

    #[cfg(test)]
    pub(crate) fn followup(
        &self,
        session_id: &str,
        message_id: String,
        content: String,
    ) -> Result<AgentSessionSnapshot, String> {
        let client_submission_id = message_id.clone();
        self.followup_submission(session_id, message_id, client_submission_id, content, None)
    }

    #[cfg(test)]
    pub(crate) fn steer_submission(
        &self,
        session_id: &str,
        message_id: String,
        client_submission_id: String,
        content: String,
        terminal_context: Option<super::AgentTerminalContextSnapshot>,
    ) -> Result<AgentSessionSnapshot, String> {
        self.receive_submission(
            session_id,
            message_id,
            client_submission_id,
            content,
            terminal_context,
            AgentInboxLane::NextStep,
            false,
            None,
        )
    }

    #[cfg(test)]
    pub(crate) fn steer(
        &self,
        session_id: &str,
        message_id: String,
        content: String,
    ) -> Result<AgentSessionSnapshot, String> {
        let client_submission_id = message_id.clone();
        self.steer_submission(session_id, message_id, client_submission_id, content, None)
    }

    pub(crate) fn inject(
        &self,
        session_id: &str,
        message_id: String,
        label: String,
        content: String,
    ) -> Result<AgentSessionSnapshot, String> {
        self.sessions.enqueue(
            session_id,
            AgentInboxLane::NextStep,
            AgentInboxMessage {
                images: Vec::new(),
                message_id,
                client_submission_id: None,
                content,
                source: AgentMessageSource::runtime(label),
                terminal_context: None,
            },
        )
    }

    pub(crate) fn mutate_inbox(
        &self,
        input: super::AgentInboxMutationInput,
    ) -> Result<AgentSessionSnapshot, String> {
        // Steer only accepts a running open turn under the Session lock. Its
        // driver owns the next-step boundary (including the atomic TurnEnd
        // check); waking here could restart a stopped/recovered Session or
        // turn an already committed receipt into a scheduling failure.
        let active = self
            .agents
            .get(&input.session_id)
            .ok()
            .flatten()
            .is_some_and(|entry| {
                entry.is_driver_active()
                    && !entry.cancellation().is_cancelled()
                    && entry.phase().ok() == Some(super::AgentLifecyclePhase::Running)
            });
        // Session checks receipts before this admission flag, so cold/stopped
        // instances can still acknowledge an earlier successful operation.
        let resume = matches!(input.mutation, super::AgentInboxMutation::Resume { .. });
        let session_id = input.session_id.clone();
        let (_terminal_gate, mut reservation) = if resume {
            let terminal_gate = self
                .terminal_submission_gate
                .lock()
                .map_err(|_| "Agent terminal submission gate is unavailable".to_string())?;
            self.require_session_not_stopping(&session_id)?;
            let reservation =
                self.reserve_terminal_submission(&session_id, &input.client_operation_id, false)?;
            (Some(terminal_gate), reservation)
        } else {
            (None, None)
        };
        let writes_images = matches!(&input.mutation, super::AgentInboxMutation::UpdateWithImages { images, .. } if !images.added.is_empty());
        let mutate = || {
            self.sessions.mutate_inbox_preparing_images(
                input,
                active,
                |snapshot, current, content, edit| {
                    let mut images = edit.kept.clone();
                    if edit.added.is_empty() {
                        return Ok(images);
                    }
                    let provider = match self.agents.get(&session_id)? {
                        Some(entry) => entry.model()?.provider.clone(),
                        None => self.models.restore_selection(
                            snapshot
                                .header
                                .model_selection
                                .as_ref()
                                .ok_or("MODEL_SELECTION_REQUIRED")?,
                        )?,
                    };
                    let route = super::images::vision_route(&provider)?;
                    let _permit = self.models.images.import_permit()?;
                    images.extend(
                        self.models
                            .images
                            .import(&edit.added, &tokio_util::sync::CancellationToken::new())?,
                    );
                    validate_image_queue_budget(
                        &provider,
                        &route,
                        snapshot,
                        content,
                        &images,
                        current.terminal_context.as_ref(),
                        Some(&current.message_id),
                    )?;
                    Ok(images)
                },
            )
        };
        let snapshot = if writes_images {
            self.with_image_store(mutate)
        } else {
            mutate()
        }?;
        if let Some(guard) = reservation.as_mut() {
            guard.committed = !snapshot.ended;
        }
        if resume {
            match self.wake_with_outcome(&session_id) {
                Ok(WakeOutcome::Started | WakeOutcome::AlreadyRunning) => {}
                Ok(WakeOutcome::NotStarted) => {
                    if let Some(guard) = reservation.as_mut() {
                        guard.committed = false;
                    }
                }
                Err(error) => {
                    if let Some(guard) = reservation.as_mut() {
                        guard.committed = false;
                    }
                    return Err(error);
                }
            }
        }
        drop(reservation);
        drop(_terminal_gate);
        Ok(snapshot)
    }

    pub(crate) fn rename_session(
        &self,
        input: super::AgentSessionRenameInput,
    ) -> Result<AgentSessionSnapshot, String> {
        self.sessions.rename(input)
    }

    pub(crate) async fn cancel(&self, session_id: &str) -> Result<AgentSessionSnapshot, String> {
        self.stop_session(session_id, true).await
    }

    pub(crate) fn wake_retry(&self, session_id: &str) -> Result<bool, String> {
        Ok(self
            .agents
            .get(session_id)?
            .is_some_and(|entry| entry.wake_retry()))
    }

    pub(crate) async fn interrupt(&self, session_id: &str) -> Result<AgentSessionSnapshot, String> {
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.header.subagent.is_some() {
            // The terminal UI identifies the exact operation owner. After a
            // verified child takeover, stop the owning root and its complete
            // delegation, rather than rejecting that UI request as child input.
            let ancestors = terminal_turn_ancestors(&self.sessions, &snapshot)?;
            let root = ancestors
                .last()
                .ok_or("human interruption requires a root Session")?;
            let terminal = snapshot
                .header
                .target
                .as_ref()
                .ok_or("missing child terminal target")?;
            let effective_terminal_id = self
                .effective_bound_terminal_id(session_id, terminal)?
                .unwrap_or_else(|| terminal.session_id.clone());
            let mut taken_over = self
                .native_engine
                .terminal_turn_was_taken_over(&effective_terminal_id, session_id)?;
            for ancestor in &ancestors {
                taken_over |= self
                    .native_engine
                    .terminal_turn_was_taken_over(&effective_terminal_id, ancestor)?;
            }
            if !taken_over {
                return Err("human interruption requires a root Session".into());
            }
            return self.stop_session(root, false).await;
        }
        self.stop_session(session_id, false).await
    }

    pub(crate) async fn retry_model_failure(
        &self,
        session_id: &str,
        turn_id: &str,
        provider: AiProviderConfig,
        api_key: Option<String>,
    ) -> Result<AgentSessionSnapshot, String> {
        self.sessions.validate_model_retry(session_id, turn_id)?;
        let snapshot = self.sessions.snapshot(session_id)?;
        let operation_id = format!("model-retry-{turn_id}");
        let committed = self.sessions.read_events(session_id, |events| events.iter().any(|event| {
            matches!(&event.payload, super::AgentSessionEventPayload::InboxSpliced { messages, .. }
                if messages.iter().any(|message| message.client_submission_id.as_deref() == Some(operation_id.as_str())))
        }))?;
        if committed
            && !snapshot
                .inbox
                .next_turn
                .iter()
                .any(|message| message.message_id == operation_id)
        {
            return Ok(snapshot);
        }
        // Join the failed driver before admitting a new recovery input.
        self.resume(session_id).await?;
        // Resolve and attach the model first: a configuration/start failure must
        // leave the recovery button usable, not strand a hidden queued input.
        self.start(session_id, provider, api_key)?;
        let entry = self
            .agents
            .get(session_id)?
            .ok_or("MODEL_RETRY_UNAVAILABLE: runtime is stopping")?;
        entry
            .with_input_admission(|| self.sessions.retry_model_failure(session_id, turn_id))?
            .ok_or("MODEL_RETRY_UNAVAILABLE: runtime is stopping")?;
        self.wake(session_id)?;
        self.sessions.snapshot(session_id)
    }

    pub(crate) async fn resume(&self, session_id: &str) -> Result<AgentSessionSnapshot, String> {
        self.require_open_terminal_target(session_id)?;
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.archived || snapshot.header.subagent.is_some() {
            return Err("only an unarchived root Session can be resumed".into());
        }
        if !snapshot.ended {
            return Ok(snapshot);
        }
        // Join and detach the previous entry before creating a fresh cancellation token.
        // Do not call cancel(session_id): a concurrent retry may have already resumed it.
        let handle = self
            .handles
            .lock()
            .map_err(|_| "Agent handle registry is unavailable")?
            .remove(session_id);
        if let Some(handle) = handle {
            let result = async {
                handle.entry().stop_admission()?;
                let descendants = self.subagents.cancel_descendants(session_id).await;
                self.tools.cancel_session_interactions(&handle.entry())?;
                descendants?;
                self.tools.await_pending_executions(&handle.entry()).await?;
                handle.dispose().await
            }
            .await;
            if let Err(error) = result {
                if self.agents.get(session_id)?.is_some() {
                    self.handles
                        .lock()
                        .map_err(|_| "Agent handle registry is unavailable")?
                        .insert(session_id.to_string(), handle);
                }
                return Err(error);
            }
        } else if self.agents.get(session_id)?.is_some() {
            return Err("Agent Session is already stopping".into());
        }
        self.sessions.resume(session_id)
    }

    pub(crate) fn preview_session_rewind_with_checkpoints(
        &self,
        session_id: &str,
        target_message_id: &str,
        database: &crate::db::Database,
        credentials: &crate::keychain::CredentialManager,
        known_hosts_path: &std::path::Path,
    ) -> Result<super::AgentSessionRewindPreview, String> {
        let refs = self
            .sessions
            .rewind_checkpoint_refs(session_id, target_message_id)?;
        if refs.is_empty() {
            return self.sessions.preview_rewind(session_id, target_message_id);
        }
        let snapshot = self.sessions.snapshot(session_id)?;
        let Some(target) = snapshot.header.target.as_ref() else {
            return self.sessions.preview_rewind(session_id, target_message_id);
        };
        let native_target = super::native_adapter::target_native(target)?;
        let sandbox =
            crate::remote_sandbox::binding_for_target(&native_target, database, known_hosts_path)?;
        let checkpoint_ids: Vec<String> = refs.iter().map(|(_, cp_id)| cp_id.clone()).collect();
        let inspection = self.native_engine().inspect_rewind_file_changes(
            &snapshot.header.task_id,
            &checkpoint_ids,
            &native_target,
            database,
            credentials,
            known_hosts_path,
            sandbox.as_ref(),
            true,
        )?;
        let covered_call_ids: std::collections::HashSet<String> = refs
            .into_iter()
            .filter_map(|(call_id, cp_id)| {
                inspection
                    .active_checkpoint_ids
                    .contains(&cp_id)
                    .then_some(call_id)
            })
            .collect();
        self.sessions.preview_rewind_with_files(
            session_id,
            target_message_id,
            inspection.file_changes,
            &covered_call_ids,
        )
    }

    pub(crate) fn rewind_session_with_checkpoints(
        &self,
        session_id: &str,
        target_message_id: &str,
        rollback_files: bool,
        database: &crate::db::Database,
        credentials: &crate::keychain::CredentialManager,
        known_hosts_path: &std::path::Path,
    ) -> Result<super::AgentSessionRewindResult, String> {
        if !rollback_files {
            return self.rewind_session(session_id, target_message_id, false);
        }
        let (_guard, snapshot) = self.acquire_checkpoint_restore_guard(session_id)?;
        if snapshot.archived || snapshot.ended || snapshot.header.subagent.is_some() {
            return Err(
                "REWIND_REQUIRES_IDLE_SESSION: only an active idle root session can be rewound"
                    .into(),
            );
        }
        let refs = self
            .sessions
            .rewind_checkpoint_refs(session_id, target_message_id)?;
        let empty_reverted = std::collections::HashSet::new();
        if refs.is_empty() {
            return self.sessions.rewind(
                session_id,
                target_message_id,
                None,
                Vec::new(),
                &empty_reverted,
            );
        }
        let target = snapshot
            .header
            .target
            .as_ref()
            .ok_or_else(|| "Agent Session has no target".to_string())?;
        let native_target = super::native_adapter::target_native(target)?;
        let sandbox =
            crate::remote_sandbox::binding_for_target(&native_target, database, known_hosts_path)?;
        let checkpoint_ids: Vec<String> = refs.iter().map(|(_, cp_id)| cp_id.clone()).collect();
        let inspection = self.native_engine().inspect_rewind_file_changes(
            &snapshot.header.task_id,
            &checkpoint_ids,
            &native_target,
            database,
            credentials,
            known_hosts_path,
            sandbox.as_ref(),
            false,
        )?;
        if inspection.active_checkpoint_ids.is_empty() {
            return self.sessions.rewind(
                session_id,
                target_message_id,
                None,
                Vec::new(),
                &empty_reverted,
            );
        }
        if sandbox.as_ref().is_some_and(|b| {
            b.state.policy.as_ref().is_some_and(|p| {
                matches!(
                    p.mode,
                    crate::remote_sandbox::Mode::ClientReadOnly
                        | crate::remote_sandbox::Mode::ReadOnly
                )
            })
        }) {
            return Err(
                "SANDBOX_READ_ONLY: read-only SSH sandbox does not permit file rollback".into(),
            );
        }
        let active_ids: Vec<String> = checkpoint_ids
            .into_iter()
            .filter(|id| inspection.active_checkpoint_ids.contains(id))
            .collect();
        let batch = self.native_engine().restore_file_checkpoints_batch(
            &snapshot.header.task_id,
            &active_ids,
            &native_target,
            database,
            credentials,
            known_hosts_path,
            sandbox.as_ref(),
            false,
        )?;
        if !batch.failed.is_empty() {
            let first = &batch.failed[0];
            let target_label = first.target_path.as_deref().unwrap_or(&first.checkpoint_id);
            return Err(format!(
                "REWIND_FILE_ROLLBACK_FAILED: failed to restore {target_label}: {}",
                first.error
            ));
        }
        let (file_rollback, skipped_conflict_paths) = super::build_rewind_file_rollback_summary(
            batch.restored.len(),
            &batch.conflicts,
            &inspection.checkpoint_paths,
        );
        let conflicted_paths: std::collections::HashSet<&str> =
            skipped_conflict_paths.iter().map(String::as_str).collect();
        let reverted_call_ids: std::collections::HashSet<String> = refs
            .into_iter()
            .filter_map(|(call_id, cp_id)| {
                if !inspection.active_checkpoint_ids.contains(&cp_id) {
                    return None;
                }
                let path_conflicted = inspection
                    .checkpoint_paths
                    .get(&cp_id)
                    .is_some_and(|path| conflicted_paths.contains(path.as_str()));
                (!path_conflicted).then_some(call_id)
            })
            .collect();
        self.sessions.rewind(
            session_id,
            target_message_id,
            file_rollback,
            skipped_conflict_paths,
            &reverted_call_ids,
        )
    }

    pub(crate) fn rewind_session(
        &self,
        session_id: &str,
        target_message_id: &str,
        _rollback_files: bool,
    ) -> Result<super::AgentSessionRewindResult, String> {
        let _terminal_gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        self.require_session_not_stopping(session_id)?;
        if self.is_session_compacting(session_id)? {
            return Err(
                "REWIND_REQUIRES_IDLE_SESSION: wait for context compaction to finish before rewinding"
                    .into(),
            );
        }
        if self.is_session_restoring_checkpoint(session_id)? {
            return Err(
                "REWIND_REQUIRES_IDLE_SESSION: wait for file rollback to finish before rewinding"
                    .into(),
            );
        }
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.archived || snapshot.ended || snapshot.header.subagent.is_some() {
            return Err(
                "REWIND_REQUIRES_IDLE_SESSION: only an active idle root session can be rewound"
                    .into(),
            );
        }
        if snapshot.status != super::AgentSessionStatus::Idle {
            return Err(
                "REWIND_REQUIRES_IDLE_SESSION: wait for the current run to finish before rewinding"
                    .into(),
            );
        }
        let _driver_lease = if let Some(entry) = self.agents.get(session_id)? {
            if entry.phase()? != AgentLifecyclePhase::Idle
                || entry.scope()?.is_some()
                || !entry.try_acquire_driver()?
            {
                return Err(
                    "REWIND_REQUIRES_IDLE_SESSION: wait for the current run to finish before rewinding"
                        .into(),
                );
            }
            Some(ActiveDriverLease(Arc::clone(&entry)))
        } else {
            None
        };
        self.sessions.rewind(
            session_id,
            target_message_id,
            None,
            Vec::new(),
            &std::collections::HashSet::new(),
        )
    }

    pub(crate) async fn compact_session(
        &self,
        session_id: &str,
    ) -> Result<AgentSessionSnapshot, String> {
        let (_compact_guard, primary_model, compaction_model, cancellation) =
            self.begin_session_compact(session_id)?;
        let surface = self.sessions.model_surface(session_id)?;
        let request = crate::llm::types::ModelRequest::from_surface(
            format!("manual-compact-{}", uuid::Uuid::new_v4().simple()),
            &surface,
            String::new(),
            Vec::new(),
        );
        let mut budget =
            super::budget::estimate_model_surface_budget(&primary_model.provider, &request)?;
        if let Ok(Some((system_tokens, tool_schema_tokens))) =
            self.sessions.read_events(session_id, |events| {
                events.iter().rev().find_map(|event| {
                    let super::AgentSessionEventPayload::RequestContext {
                        context_window: Some(prev_window),
                        system_tokens: Some(system_tokens),
                        tool_schema_tokens: Some(tool_schema_tokens),
                        ..
                    } = &event.payload
                    else {
                        return None;
                    };
                    if super::budget::uses_compact_prompt_profile(*prev_window)
                        != super::budget::uses_compact_prompt_profile(budget.context_window)
                    {
                        return None;
                    }
                    Some((*system_tokens, *tool_schema_tokens))
                })
            })
        {
            let fixed_tokens = system_tokens.saturating_add(tool_schema_tokens);
            if fixed_tokens < budget.compaction_target_tokens {
                budget.system_tokens = system_tokens;
                budget.tool_schema_tokens = tool_schema_tokens;
                budget.estimated_input_tokens = fixed_tokens.saturating_add(budget.message_tokens);
                budget.estimated_input_bytes = budget
                    .estimated_input_bytes
                    .saturating_add(fixed_tokens.saturating_mul(4));
            }
        }
        let target_kind = if self
            .sessions
            .snapshot(session_id)
            .ok()
            .and_then(|s| s.header.target)
            .is_some_and(|t| t.kind == "remote")
        {
            crate::llm_usage::LlmUsageTargetKind::Remote
        } else {
            crate::llm_usage::LlmUsageTargetKind::Local
        };
        let compactions = self.compactions.clone().with_model_and_usage(
            compaction_model.adapter.clone(),
            compaction_model.provider.clone(),
            compaction_model
                .provider
                .retry_policy
                .unwrap_or(self.driver_config.retry_policy),
            self.models.usage_database(),
            compaction_model.route.display_name.clone(),
            target_kind,
        );
        let turn_id = format!("manual-compact-turn-{}", uuid::Uuid::new_v4().simple());
        let step_id = format!("manual-compact-step-{}", uuid::Uuid::new_v4().simple());
        match compactions
            .compact(
                session_id,
                &turn_id,
                &step_id,
                None,
                "manualCompact",
                &budget,
                true,
                &cancellation,
            )
            .await
        {
            Ok(_) => self.sessions.snapshot(session_id),
            Err(error) if error.contains("no completed safe Step or Turn prefix") => Err(
                "NOTHING_TO_COMPACT: there are no completed turns available to compact yet".into(),
            ),
            Err(error) => Err(error),
        }
    }

    fn begin_session_compact(
        &self,
        session_id: &str,
    ) -> Result<
        (
            AgentCompactGuard,
            crate::llm::runtime::PreparedModel,
            crate::llm::runtime::PreparedModel,
            tokio_util::sync::CancellationToken,
        ),
        String,
    > {
        // Serialize session-level admission with start/submission/stop so
        // compaction cannot race with a newly started turn or duplicate request.
        let _terminal_gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        self.require_session_not_stopping(session_id)?;
        if self.is_session_compacting(session_id)? {
            return Err(
                "COMPACT_REQUIRES_IDLE_SESSION: context compaction is already in progress".into(),
            );
        }
        if self.is_session_restoring_checkpoint(session_id)? {
            return Err(
                "COMPACT_REQUIRES_IDLE_SESSION: wait for file rollback to finish before compacting"
                    .into(),
            );
        }
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.archived || snapshot.ended || snapshot.header.subagent.is_some() {
            return Err(
                "COMPACT_REQUIRES_IDLE_SESSION: only an active idle root session can be compacted"
                    .into(),
            );
        }
        if snapshot.status != super::AgentSessionStatus::Idle {
            return Err(
                "COMPACT_REQUIRES_IDLE_SESSION: wait for the current run to finish before compacting"
                    .into(),
            );
        }
        let (driver_lease, primary_model, compaction_model, cancellation) = if let Some(entry) =
            self.agents.get(session_id)?
        {
            if entry.phase()? != AgentLifecyclePhase::Idle
                || entry.scope()?.is_some()
                || !entry.try_acquire_driver()?
            {
                return Err(
                        "COMPACT_REQUIRES_IDLE_SESSION: wait for the current run to finish before compacting"
                            .into(),
                    );
            }
            let lease = ActiveDriverLease(Arc::clone(&entry));
            let primary = entry.prepare_model()?;
            let utility = entry
                .prepare_utility_model()
                .unwrap_or_else(|_| primary.clone());
            (
                Some(lease),
                primary,
                utility,
                entry.cancellation().child_token(),
            )
        } else {
            let selection = snapshot
                .header
                .model_selection
                .as_ref()
                .ok_or_else(|| "MODEL_SELECTION_REQUIRED".to_string())?;
            let primary = self.models.prepare_from_session_selection(selection)?;
            let utility = self
                .models
                .prepare_configured_utility()
                .unwrap_or_else(|| primary.clone());
            (
                None,
                primary,
                utility,
                tokio_util::sync::CancellationToken::new(),
            )
        };
        let (completed, _) = tokio::sync::watch::channel(false);
        self.compacting_sessions
            .lock()
            .map_err(|_| "Agent compaction registry is unavailable")?
            .insert(
                session_id.to_string(),
                ActiveCompaction {
                    cancellation: cancellation.clone(),
                    completed: completed.clone(),
                },
            );
        let guard = AgentCompactGuard {
            sessions: Arc::clone(&self.compacting_sessions),
            session_id: session_id.to_string(),
            completed,
            _driver_lease: driver_lease,
        };
        Ok((guard, primary_model, compaction_model, cancellation))
    }

    fn is_session_compacting(&self, session_id: &str) -> Result<bool, String> {
        Ok(self
            .compacting_sessions
            .lock()
            .map_err(|_| "Agent compaction registry is unavailable")?
            .contains_key(session_id))
    }

    fn is_session_restoring_checkpoint(&self, session_id: &str) -> Result<bool, String> {
        Ok(self
            .restoring_checkpoints
            .lock()
            .map_err(|_| "Agent checkpoint restore registry is unavailable")?
            .contains(session_id))
    }

    fn require_session_not_compacting(&self, session_id: &str) -> Result<(), String> {
        if self.is_session_compacting(session_id)? {
            return Err(
                "COMPACT_REQUIRES_IDLE_SESSION: wait for context compaction to finish".into(),
            );
        }
        Ok(())
    }

    fn cancel_session_compaction(
        &self,
        session_id: &str,
    ) -> Option<tokio::sync::watch::Receiver<bool>> {
        if let Ok(sessions) = self.compacting_sessions.lock() {
            if let Some(active) = sessions.get(session_id) {
                active.cancellation.cancel();
                return Some(active.completed.subscribe());
            }
        }
        None
    }

    async fn stop_session(
        &self,
        session_id: &str,
        terminate: bool,
    ) -> Result<AgentSessionSnapshot, String> {
        let (_stop, pending_compaction) = self.begin_session_stop(session_id)?;
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        crate::terminal_command::acceptance_trace::record(
            "session-stop-entered",
            serde_json::json!({"agentSessionId":session_id,"terminate":terminate}),
        )?;
        self.models.images.cancel_session(session_id)?;
        let descendants = self.subagents.cancel_descendants(session_id).await;
        let handle = self
            .handles
            .lock()
            .map_err(|_| "Agent handle registry is unavailable".to_string())?
            .remove(session_id);
        let snapshot = if let Some(handle) = handle {
            let result = async {
                handle.entry().stop_admission()?;
                // Always cancel the entry's token before checking descendant
                // cancellation so an in-flight root LLM stream never stays live
                // if a child fails to cancel and the handle is retained for retry.
                handle.entry().cancel();
                self.tools.cancel_session_interactions(&handle.entry())?;
                descendants?;
                self.tools.await_pending_executions(&handle.entry()).await?;
                if terminate {
                    handle.dispose().await
                } else {
                    handle.interrupt().await
                }
            }
            .await;
            match result {
                Ok(snapshot) => snapshot,
                Err(error) => {
                    if self.agents.get(session_id)?.is_some() {
                        self.handles
                            .lock()
                            .map_err(|_| "Agent handle registry is unavailable".to_string())?
                            .insert(session_id.to_string(), handle);
                    }
                    return Err(error);
                }
            }
        } else {
            if self.agents.get(session_id)?.is_some() {
                return Err("Agent Session is already stopping".into());
            }
            if let Some(mut compaction_done) = pending_compaction {
                let _ = compaction_done.wait_for(|done| *done).await;
            }
            descendants?;
            let gate = self.tools.question_gate(session_id)?;
            let _gate = gate.lock().map_err(|_| "question gate unavailable")?;
            self.tools.cancel_questions(session_id)?;
            self.tools.cancel_skill_proposals(session_id)?;
            if self.sessions.snapshot(session_id)?.ended {
                self.sessions.snapshot(session_id)?
            } else if terminate {
                self.sessions.cancel(session_id)?
            } else {
                self.sessions.interrupt(session_id)?
            }
        };
        // Submission can reserve input before TurnStart. Stopping in that gap
        // emits no TurnEnd, so event-driven cleanup alone leaves the guard held.
        // The stop fence remains held until cleanup finishes, so a replacement
        // Agent cannot acquire a new turn guard before this release.
        // The broker's independent dirty-editor recovery guard stays intact.
        self.native_engine.release_terminal_turn(session_id)?;
        Ok(snapshot)
    }

    fn require_session_not_stopping(&self, session_id: &str) -> Result<(), String> {
        if self
            .stopping_sessions
            .lock()
            .map_err(|_| "Agent stop registry is unavailable")?
            .contains(session_id)
        {
            return Err("Agent Session is already stopping".into());
        }
        Ok(())
    }

    fn begin_session_stop(
        &self,
        session_id: &str,
    ) -> Result<(AgentStopGuard, Option<tokio::sync::watch::Receiver<bool>>), String> {
        // Drain synchronous starts/submissions before closing admission. Never
        // hold this mutex while joining asynchronous drivers or tool workers.
        let _terminal_gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        if !self
            .stopping_sessions
            .lock()
            .map_err(|_| "Agent stop registry is unavailable")?
            .insert(session_id.to_string())
        {
            return Err("Agent Session is already stopping".into());
        }
        let stop = AgentStopGuard {
            sessions: Arc::clone(&self.stopping_sessions),
            session_id: session_id.to_string(),
        };
        if let Some(entry) = self.agents.get(session_id)? {
            entry.stop_admission()?;
        }
        let pending_compaction = self.cancel_session_compaction(session_id);
        Ok((stop, pending_compaction))
    }

    pub(crate) async fn spawn_subagent(
        &self,
        request: super::AgentSubagentSpawnRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        self.subagents.spawn_from_command(request).await
    }

    pub(crate) async fn retry_child_failure(
        &self,
        request: super::AgentChildRetryRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        if self
            .sessions
            .validate_child_retry(&request, self.driver_config.max_turns_per_session)?
        {
            return self.sessions.snapshot(&request.child_session_id);
        }
        self.require_open_terminal_target(&request.child_session_id)?;
        self.require_session_not_stopping(&request.child_session_id)?;
        // A UI retry after restart restores the owner chain without resuming
        // ended parents or changing the frozen child model/permissions.
        let mut owner_id = request.parent_session_id.clone();
        loop {
            self.require_session_not_stopping(&owner_id)?;
            let owner = self.sessions.snapshot(&owner_id)?;
            if owner.ended || owner.archived {
                return Err("CHILD_RETRY_UNAVAILABLE: parent conversation is closed".into());
            }
            if let Some(parent) = owner.header.parent_session_id {
                owner_id = parent;
            } else {
                if self.agents.get(&owner_id)?.is_none() {
                    let selected = owner
                        .header
                        .model_selection
                        .ok_or("CHILD_RETRY_UNAVAILABLE: parent has no saved model")?;
                    self.start(&owner_id, self.models.restore_selection(&selected)?, None)?;
                }
                break;
            }
        }
        self.subagents.retry_child(request).await
    }

    pub(crate) async fn send_child_input(
        &self,
        request: super::AgentChildInputRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        self.subagents.send_from_command(request).await
    }

    pub(crate) fn inspect_child_agent(
        &self,
        request: super::AgentChildRequest,
    ) -> Result<super::AgentChildInspection, String> {
        self.subagents.inspect_from_command(request)
    }

    pub(crate) async fn cancel_child_agent(
        &self,
        request: super::AgentChildRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        self.subagents.cancel_from_command(request).await
    }

    pub(crate) fn plan_fleet(
        &self,
        request: super::AgentFleetPlanRequest,
    ) -> Result<super::AgentFleetInspection, String> {
        self.subagents.plan_fleet(request)
    }

    pub(crate) async fn start_fleet(
        &self,
        request: super::AgentFleetControlRequest,
    ) -> Result<super::AgentFleetInspection, String> {
        self.subagents.start_fleet(request).await
    }

    pub(crate) fn pause_fleet(
        &self,
        request: super::AgentFleetControlRequest,
    ) -> Result<super::AgentFleetInspection, String> {
        self.subagents.pause_fleet(request)
    }

    pub(crate) async fn abort_fleet(
        &self,
        request: super::AgentFleetControlRequest,
    ) -> Result<super::AgentFleetInspection, String> {
        self.subagents.abort_fleet(request).await
    }

    pub(crate) fn reconcile_fleet(
        &self,
        request: super::AgentFleetReconcileRequest,
    ) -> Result<super::AgentFleetInspection, String> {
        self.subagents.reconcile_fleet(request)
    }

    pub(crate) async fn approve_tool(
        &self,
        input: AgentToolDecisionInput,
    ) -> Result<AgentSessionSnapshot, String> {
        self.decide_tool(input, AgentToolDecision::Approve).await
    }

    pub(crate) async fn reject_tool(
        &self,
        input: AgentToolDecisionInput,
    ) -> Result<AgentSessionSnapshot, String> {
        self.decide_tool(input, AgentToolDecision::Reject).await
    }

    pub(crate) fn pending_approval_arguments(
        &self,
        input: &AgentToolDecisionInput,
    ) -> Result<Option<serde_json::Value>, String> {
        self.tools.pending_approval_arguments(input)
    }

    async fn decide_tool(
        &self,
        input: AgentToolDecisionInput,
        decision: AgentToolDecision,
    ) -> Result<AgentSessionSnapshot, String> {
        let Some(entry) = self.admit_tool_decision(&input, decision).await? else {
            return self.sessions.snapshot(&input.session_id);
        };
        let session_id = input.session_id.clone();
        let settlement = self.tools.decide(&entry, input, decision).await?;
        self.wake_after_tool_decision(entry)?;
        settlement.acknowledge()?;
        self.sessions.snapshot(&session_id)
    }

    async fn admit_tool_decision(
        &self,
        input: &AgentToolDecisionInput,
        decision: AgentToolDecision,
    ) -> Result<Option<Arc<super::AgentEntry>>, String> {
        let session_id = &input.session_id;
        let is_child = match self.agents.get(session_id)? {
            Some(entry) => entry.subagent.is_some(),
            None => self
                .sessions
                .snapshot(session_id)?
                .header
                .subagent
                .is_some(),
        };
        let child_recovery = if is_child {
            Some(self.subagents.lock_recovery().await)
        } else {
            None
        };
        let _gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        self.require_session_not_stopping(session_id)?;
        if child_recovery.is_some() {
            self.subagents.require_open_fleet_for_child(session_id)?;
        }
        if let Some(entry) = self.agents.get(session_id)? {
            return Ok(Some(entry));
        }
        // Reject or expire the exact recorded approval before resolving a model
        // or preparing any tool. Those dependencies are needed for continuation.
        if let Some(settlement) = self.sessions.settle_recovered_approval(input, decision)? {
            if let Err(error) = self.continue_recovered_approval(session_id) {
                log::warn!(
                    "Agent approval settled but continuation is unavailable: {}",
                    crate::redaction::redact_sensitive_text(&error)
                );
            }
            settlement.acknowledge()?;
            return Ok(None);
        }
        let snapshot = self.sessions.snapshot(session_id)?;
        let recovery = &snapshot.recovery;
        if recovery.kind != super::AgentRecoveryCheckpointKind::WaitingApproval
            || recovery.turn_id.as_deref() != Some(&input.turn_id)
            || recovery.request_id.as_deref() != Some(&input.request_id)
            || recovery.call_id.as_deref() != Some(&input.call_id)
        {
            return Err("Approval identity or state is stale".into());
        }
        let entry = self.restore_for_tool_decision(session_id, snapshot)?;
        // Recovery can settle a volatile or newly expired request while
        // attaching. Let the restored turn run even if the click is now stale.
        if entry.phase()? == AgentLifecyclePhase::Running {
            self.wake_after_tool_decision(entry.clone())?;
        }
        Ok(Some(entry))
    }

    fn continue_recovered_approval(&self, session_id: &str) -> Result<(), String> {
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.recovery.kind != super::AgentRecoveryCheckpointKind::ToolResultCommitted {
            return Ok(());
        }
        let entry = self.restore_for_tool_decision(session_id, snapshot)?;
        self.tools.resume_after_tool(&entry)?;
        self.wake_after_tool_decision(entry)
    }

    fn wake_after_tool_decision(&self, entry: Arc<super::AgentEntry>) -> Result<(), String> {
        if entry.subagent.is_some() {
            self.subagents.wake_after_approval(entry)
        } else {
            self.wake(&entry.session_id)
        }
    }

    fn restore_for_tool_decision(
        &self,
        session_id: &str,
        snapshot: AgentSessionSnapshot,
    ) -> Result<Arc<super::AgentEntry>, String> {
        self.require_open_terminal_target(session_id)?;
        if let Some(mut owner_id) = snapshot.header.parent_session_id {
            loop {
                self.require_session_not_stopping(&owner_id)?;
                let owner = self.sessions.snapshot(&owner_id)?;
                if owner.ended || owner.archived {
                    return Err("Cannot restore approval in a closed delegation".into());
                }
                if let Some(parent) = owner.header.parent_session_id {
                    owner_id = parent;
                } else {
                    if self.agents.get(&owner_id)?.is_none() {
                        let selected = owner
                            .header
                            .model_selection
                            .ok_or("MODEL_SELECTION_REQUIRED")?;
                        self.start_under_admission(
                            &owner_id,
                            self.models.restore_selection(&selected)?,
                            None,
                            false,
                        )?;
                    }
                    break;
                }
            }
            return self
                .subagents
                .restore_approval_entry(session_id, |entry| self.restore_runtime_entry(entry));
        }
        let selected = snapshot
            .header
            .model_selection
            .ok_or("MODEL_SELECTION_REQUIRED")?;
        let provider = self.models.restore_selection(&selected)?;
        self.start_under_admission(session_id, provider, None, false)?;
        self.agents
            .get(session_id)?
            .ok_or_else(|| "Agent Session is not started".into())
    }

    #[cfg(test)]
    pub(crate) async fn await_idle(&self, session_id: &str) -> Result<(), String> {
        if let Some(entry) = self.agents.get(session_id)? {
            loop {
                entry.await_idle().await;
                let snapshot = self.sessions.snapshot(session_id)?;
                if !self.sessions.has_ready_input(session_id)?
                    || snapshot.ended
                    || entry.phase()? == AgentLifecyclePhase::Waiting
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        }
        Ok(())
    }

    pub(crate) fn session(&self, session_id: &str) -> Result<AgentSessionSnapshot, String> {
        let mut snapshot = self.sessions.snapshot(session_id)?;
        if let Some(child) = &snapshot.header.subagent {
            let now = super::driver::current_unix_ms()?;
            snapshot.child_continuation =
                Some(self.sessions.read_events(session_id, |events| {
                    super::subagent::child_continuation(
                        &child.budget,
                        events,
                        self.driver_config.max_turns_per_session,
                        now,
                    )
                })?);
        }
        Ok(snapshot)
    }

    pub(crate) fn record_orchestrated_session(
        &self,
        target_session_id: &str,
        origin_session_id: &str,
    ) {
        self.sessions
            .record_orchestrated_session(target_session_id, origin_session_id);
    }

    pub(crate) fn sessions(
        &self,
        request: AgentSessionListRequest,
    ) -> Result<AgentSessionListPage, String> {
        self.sessions.list_page(request)
    }

    pub(crate) fn archive_session(&self, session_id: &str) -> Result<AgentSessionSnapshot, String> {
        let result = {
            let _terminal_gate = self
                .terminal_submission_gate
                .lock()
                .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
            if self.is_session_compacting(session_id)?
                || self.is_session_restoring_checkpoint(session_id)?
            {
                return Err("AGENT_SESSION_ARCHIVE_BUSY".into());
            }
            let entry = self.agents.get(session_id)?;
            let lease = if let Some(entry) = &entry {
                if !entry.try_acquire_archive() {
                    return Err("AGENT_SESSION_ARCHIVE_BUSY".into());
                }
                Some(ActiveDriverLease(Arc::clone(entry)))
            } else {
                None
            };
            let result = (|| {
                if let Some(entry) = &entry {
                    if !self.sessions.snapshot(session_id)?.ended
                        && (entry.phase()? != AgentLifecyclePhase::Idle || entry.scope()?.is_some())
                    {
                        return Err("AGENT_SESSION_ARCHIVE_BUSY".into());
                    }
                }
                let archived = self.sessions.archive(session_id)?;
                self.tools.skills.invalidate_session_cache(session_id);
                self.subagents.forget_session(session_id);
                if let Some(entry) = entry {
                    entry.stop_admission()?;
                    entry.set_phase(AgentLifecyclePhase::Disposed)?;
                    self.agents.detach(session_id)?;
                    self.handles
                        .lock()
                        .map_err(|_| "Agent handle registry is unavailable".to_string())?
                        .remove(session_id);
                }
                Ok(archived)
            })();
            drop(lease);
            result
        };
        if result.is_err()
            && self.sessions.snapshot(session_id).is_ok_and(|snapshot| {
                !snapshot.ended
                    && (snapshot.status == super::AgentSessionStatus::Running
                        || !snapshot.inbox.next_turn.is_empty()
                        || !snapshot.inbox.next_step.is_empty())
            })
        {
            // A message may have committed while archive reserved the worker
            // slot. Its first wake was blocked; retry after releasing the slot.
            let _ = self.wake(session_id);
        }
        result
    }

    pub(crate) fn delete_session(&self, session_id: &str) -> Result<(), String> {
        let _ = self.cancel_session_compaction(session_id);
        let _blobs = self.models.images.lock_blobs()?;
        #[cfg(windows)]
        let windows_sandbox_cwd = self
            .sessions
            .snapshot(session_id)
            .ok()
            .and_then(|snapshot| snapshot.header.target)
            .filter(|target| target.requires_windows_sandbox())
            .and_then(|target| target.cwd);
        #[cfg(target_os = "macos")]
        let mac_sandbox_cwd = self
            .sessions
            .snapshot(session_id)
            .ok()
            .and_then(|snapshot| snapshot.header.target)
            .filter(|target| target.requires_mac_sandbox())
            .and_then(|target| target.cwd);
        self.sessions.delete_archived(session_id)?;
        #[cfg(windows)]
        if let Some(cwd) = windows_sandbox_cwd {
            if let Err(error) = self
                .native_engine
                .reclaim_windows_sandbox_workspace(std::path::Path::new(&cwd))
            {
                log::warn!(
                    "Failed to reclaim Windows sandbox workspace: {}",
                    crate::redaction::redact_sensitive_text(&error)
                );
            }
        }
        #[cfg(target_os = "macos")]
        if let Some(cwd) = mac_sandbox_cwd {
            if let Err(error) = self
                .native_engine
                .reclaim_mac_sandbox_workspace(std::path::Path::new(&cwd))
            {
                log::warn!(
                    "Failed to reclaim macOS sandbox workspace: {}",
                    crate::redaction::redact_sensitive_text(&error)
                );
            }
        }
        self.native_engine.clear_session_sandbox_domains(session_id);
        self.tools.skills.invalidate_session_cache(session_id);
        self.subagents.forget_session(session_id);
        if let Err(error) = self.artifacts.remove_session(session_id) {
            log::warn!(
                "Failed to remove deleted session artifacts session_id={session_id}: {error}"
            );
        }
        self.cleanup_images();
        Ok(())
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn local_sandbox_cwds(
        &self,
        kind: super::LocalSandboxKind,
        active_only: bool,
    ) -> Result<std::collections::HashSet<String>, String> {
        let mut known_cwds = std::collections::HashSet::new();
        let mut cursor = None;
        loop {
            let page = self
                .sessions
                .list_page(super::AgentSessionListRequest { cursor, limit: 256 })?;
            for item in page.sessions {
                if active_only && item.archived {
                    continue;
                }
                if let Some(target) = item.header.target {
                    if target.local_sandbox_required == Some(kind) {
                        if let Some(cwd) = target.cwd {
                            known_cwds.insert(crate::path_utils::portable_local_path(
                                std::path::Path::new(&cwd),
                            ));
                        }
                    }
                }
            }
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        Ok(known_cwds)
    }

    #[cfg(any(windows, target_os = "macos"))]
    pub(crate) fn active_local_sandbox_cwds(
        &self,
        kind: super::LocalSandboxKind,
    ) -> Result<std::collections::HashSet<String>, String> {
        self.local_sandbox_cwds(kind, true)
    }

    #[cfg(windows)]
    pub(crate) fn reclaim_orphaned_windows_sandboxes(&self, data_root: &std::path::Path) {
        let Ok(known_cwds) =
            self.local_sandbox_cwds(super::LocalSandboxKind::WindowsAppContainer, false)
        else {
            return;
        };
        super::native::windows_sandbox::reclaim_orphaned_workspaces(data_root, &known_cwds);
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn reclaim_orphaned_mac_sandboxes(&self, data_dir: &std::path::Path) {
        let Ok(known_cwds) = self.local_sandbox_cwds(super::LocalSandboxKind::MacNono, false)
        else {
            return;
        };
        super::native::mac_sandbox::reclaim_orphaned_workspaces(data_dir, &known_cwds);
    }

    fn with_image_store<T>(&self, write: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let _blobs = self.models.images.lock_blobs()?;
        let result = write();
        if result.is_err() {
            self.cleanup_images();
        }
        result
    }

    fn cleanup_images(&self) {
        let result = self
            .sessions
            .referenced_image_hashes()
            .and_then(|referenced| self.models.images.cleanup_unreferenced(&referenced));
        if let Err(error) = result {
            log::warn!(
                "Failed to reclaim unreferenced Agent images: {}",
                crate::redaction::redact_sensitive_text(&error)
            );
        }
    }

    pub(crate) fn referenced_artifact_keys(&self) -> Result<HashSet<(String, String)>, String> {
        let mut referenced = HashSet::new();
        for session_id in self.sessions.session_ids()? {
            let active_replay_artifacts = self.sessions.active_replay_artifact_ids(&session_id)?;
            for event in self.sessions.all_events(&session_id)? {
                match &event.payload {
                    super::AgentSessionEventPayload::ContextArtifact {
                        artifact_id,
                        size_bytes: Some(_),
                        media_type: Some(_),
                        sha256: Some(_),
                        sensitivity: Some(_),
                        ..
                    } => {
                        referenced.insert((session_id.clone(), artifact_id.clone()));
                    }
                    super::AgentSessionEventPayload::AssistantMessage {
                        replay:
                            Some(super::AgentStoredReplay::Artifact(super::AgentReplayArtifact {
                                artifact,
                                ..
                            })),
                        ..
                    } if active_replay_artifacts.contains(&artifact.artifact_id) => {
                        referenced.insert((session_id.clone(), artifact.artifact_id.clone()));
                    }
                    _ => {}
                }
            }
        }
        Ok(referenced)
    }

    pub(crate) fn active_session_ids(&self) -> Result<HashSet<String>, String> {
        let mut active = HashSet::new();
        for session_id in self.sessions.session_ids()? {
            let snapshot = self.sessions.snapshot(&session_id)?;
            if !snapshot.archived && !snapshot.ended && !snapshot.status.is_terminal() {
                active.insert(session_id);
            }
        }
        if let Ok(restoring) = self.restoring_checkpoints.lock() {
            active.extend(restoring.iter().cloned());
        }
        Ok(active)
    }

    pub(crate) fn session_storage_counts(&self) -> Result<(usize, usize), String> {
        let mut total = 0_usize;
        let mut archived = 0_usize;
        for session_id in self.sessions.session_ids()? {
            total = total.saturating_add(1);
            if self.sessions.snapshot(&session_id)?.archived {
                archived = archived.saturating_add(1);
            }
        }
        Ok((total, archived))
    }

    pub(crate) fn inspect_runtime_cache_storage(&self) -> Result<(u64, usize, u64, usize), String> {
        let referenced_artifacts = self.referenced_artifact_keys()?;
        let (art_total, art_count, art_reclaim, art_reclaim_count) =
            self.artifacts.inspect_storage(&referenced_artifacts)?;

        let referenced_images = self.sessions.referenced_image_hashes()?;
        let (img_total, img_count, img_reclaim, img_reclaim_count) =
            self.models.images.inspect_storage(&referenced_images)?;

        let active_sessions = self.active_session_ids()?;
        let (cp_total, cp_count, cp_reclaim, cp_reclaim_count) = self
            .native_engine
            .inspect_reclaimable_checkpoints(&active_sessions)?;

        Ok((
            art_total.saturating_add(img_total).saturating_add(cp_total),
            art_count.saturating_add(img_count).saturating_add(cp_count),
            art_reclaim
                .saturating_add(img_reclaim)
                .saturating_add(cp_reclaim),
            art_reclaim_count
                .saturating_add(img_reclaim_count)
                .saturating_add(cp_reclaim_count),
        ))
    }

    pub(crate) fn cleanup_runtime_cache(&self) -> Result<(usize, u64), String> {
        let referenced_artifacts = self.referenced_artifact_keys()?;
        let (art_removed, art_freed) = self
            .artifacts
            .cleanup_unreferenced_immediate(&referenced_artifacts)?;

        let (img_removed, img_freed) = {
            let _blobs = self.models.images.lock_blobs()?;
            let referenced_images = self.sessions.referenced_image_hashes()?;
            self.models
                .images
                .cleanup_unreferenced_with_stats(&referenced_images)?
        };

        let active_sessions = self.active_session_ids()?;
        let (cp_removed, cp_freed) = self
            .native_engine
            .cleanup_reclaimable_checkpoints(&active_sessions)?;

        Ok((
            art_removed
                .saturating_add(img_removed)
                .saturating_add(cp_removed),
            art_freed.saturating_add(img_freed).saturating_add(cp_freed),
        ))
    }

    pub(crate) fn inspect_agent_temp_storage(&self) -> Result<(u64, usize, u64, usize), String> {
        let scratch = self
            .scratch
            .lock()
            .map_err(|_| "Agent scratch store lock unavailable".to_string())?
            .clone();
        match scratch {
            Some(store) => store.inspect_local_storage(),
            None => Ok((0, 0, 0, 0)),
        }
    }

    pub(crate) fn cleanup_agent_temp_storage(&self) -> Result<(usize, u64, usize), String> {
        let scratch = self
            .scratch
            .lock()
            .map_err(|_| "Agent scratch store lock unavailable".to_string())?
            .clone();
        match scratch {
            Some(store) => store.cleanup_local_reclaimable_now(Some(&self.native_engine)),
            None => Ok((0, 0, 0)),
        }
    }

    pub(crate) fn settled_terminal_submission_stats(&self) -> Result<(usize, u64), String> {
        self.native_engine
            .terminal_broker()
            .settled_submission_stats()
    }

    pub(crate) fn prune_settled_terminal_submissions(&self) -> Result<(usize, u64), String> {
        self.native_engine
            .terminal_broker()
            .prune_settled_submissions()
    }

    pub(crate) fn events(
        &self,
        request: AgentSessionEventsRequest,
    ) -> Result<AgentSessionEventPage, String> {
        self.sessions.events_page(request)
    }

    pub(crate) fn committed_events(
        &self,
        request: super::AgentCommittedEventsRequest,
    ) -> Result<AgentSessionEventPage, String> {
        self.sessions.committed_events_page(request)
    }

    pub(crate) fn artifact(
        &self,
        request: super::AgentArtifactRequest,
    ) -> Result<super::AgentArtifactResponse, String> {
        let metadata = self
            .sessions
            .all_events(&request.session_id)?
            .iter()
            .find_map(|event| match &event.payload {
                super::AgentSessionEventPayload::ContextArtifact {
                    artifact_id,
                    kind,
                    title,
                    size_bytes: Some(size_bytes),
                    media_type: Some(media_type),
                    sha256: Some(sha256),
                    sensitivity: Some(sensitivity),
                } if artifact_id == &request.artifact_id => Some(super::AgentArtifactMetadata {
                    artifact_id: artifact_id.clone(),
                    kind: kind.clone(),
                    title: title.clone(),
                    media_type: media_type.clone(),
                    sha256: sha256.clone(),
                    size_bytes: *size_bytes,
                    sensitivity: *sensitivity,
                    created_at_unix_ms: event.time_unix_ms,
                }),
                _ => None,
            })
            .ok_or_else(|| {
                "Agent artifact metadata was not found in the committed log".to_string()
            })?;
        let bytes = self
            .artifacts
            .retrieve(&request.session_id, &metadata, request.max_bytes)?;
        Ok(super::AgentArtifactResponse {
            truncated: bytes.len() < metadata.size_bytes as usize,
            body_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            metadata,
        })
    }

    fn reconcile_artifacts(&self) -> Result<(), String> {
        let mut referenced = HashSet::new();
        for session_id in self.sessions.session_ids()? {
            let snapshot = self.sessions.snapshot(&session_id)?;
            let writable = !snapshot.archived && !snapshot.ended && !snapshot.status.is_terminal();
            let active_replay_artifacts = self.sessions.active_replay_artifact_ids(&session_id)?;
            let events = self.sessions.all_events(&session_id)?;
            let mut existing_evidence = events
                .iter()
                .filter_map(|event| match &event.payload {
                    super::AgentSessionEventPayload::TaskEvidence { evidence_id, .. } => {
                        Some(evidence_id.clone())
                    }
                    _ => None,
                })
                .collect::<HashSet<_>>();
            for event in events {
                let metadata = match &event.payload {
                    super::AgentSessionEventPayload::ContextArtifact {
                        artifact_id,
                        kind,
                        title,
                        size_bytes: Some(size_bytes),
                        media_type: Some(media_type),
                        sha256: Some(sha256),
                        sensitivity: Some(sensitivity),
                    } => super::AgentArtifactMetadata {
                        artifact_id: artifact_id.clone(),
                        kind: kind.clone(),
                        title: title.clone(),
                        media_type: media_type.clone(),
                        sha256: sha256.clone(),
                        size_bytes: *size_bytes,
                        sensitivity: *sensitivity,
                        created_at_unix_ms: event.time_unix_ms,
                    },
                    super::AgentSessionEventPayload::AssistantMessage {
                        replay:
                            Some(super::AgentStoredReplay::Artifact(super::AgentReplayArtifact {
                                artifact,
                                ..
                            })),
                        ..
                    } if active_replay_artifacts.contains(&artifact.artifact_id) => {
                        artifact.clone()
                    }
                    _ => continue,
                };
                let artifact_id = metadata.artifact_id.clone();
                referenced.insert((session_id.clone(), artifact_id.clone()));
                let integrity = self.artifacts.verify(&session_id, &metadata)?;
                if integrity == super::AgentArtifactIntegrity::Verified {
                    continue;
                }
                let evidence_id = format!("artifact-integrity-{}", artifact_id);
                if existing_evidence.contains(&evidence_id) {
                    continue;
                }
                let summary = match integrity {
                    super::AgentArtifactIntegrity::Missing => {
                        format!("Artifact {artifact_id} is missing; recovery is blocked.")
                    }
                    super::AgentArtifactIntegrity::Tampered => {
                        format!(
                            "Artifact {artifact_id} failed hash verification; recovery is blocked."
                        )
                    }
                    super::AgentArtifactIntegrity::Verified => unreachable!(),
                };
                if !writable {
                    log::warn!(
                        "Agent Session {session_id} has unavailable retained artifact {artifact_id}; historical viewing remains available"
                    );
                    continue;
                }
                self.sessions.append_batch(
                    &session_id,
                    vec![
                        super::AgentScopedPayload {
                            turn_id: None,
                            step_id: None,
                            payload: super::AgentSessionEventPayload::TaskEvidence {
                                evidence_id,
                                kind: "artifact-integrity".into(),
                                summary: summary.clone(),
                            },
                        },
                        super::AgentScopedPayload {
                            turn_id: None,
                            step_id: None,
                            payload: super::AgentSessionEventPayload::TaskState {
                                status: "waiting".into(),
                                phase: Some("artifact-recovery".into()),
                                progress: None,
                                recovery: Some(super::AgentRecoveryState {
                                    status: super::AgentRecoveryStatus::Required,
                                    summary: Some(summary),
                                }),
                                fleet: None,
                            },
                        },
                    ],
                )?;
                existing_evidence.insert(format!("artifact-integrity-{}", artifact_id));
            }
        }
        self.artifacts.cleanup_unreferenced(&referenced)?;
        Ok(())
    }

    pub(crate) fn inspect_recovery(
        &self,
        session_id: &str,
    ) -> Result<super::AgentRecoveryCheckpoint, String> {
        Ok(self.sessions.snapshot(session_id)?.recovery)
    }

    fn begin_session_recovery(&self, session_id: &str) -> Result<SessionRecoveryGuard, String> {
        let mut recovering = self
            .recovering_sessions
            .lock()
            .map_err(|_| "Agent recovery registry is unavailable".to_string())?;
        if !recovering.insert(session_id.to_string()) {
            return Err("Agent Session recovery is already in progress".into());
        }
        Ok(SessionRecoveryGuard {
            sessions: Arc::clone(&self.recovering_sessions),
            session_id: session_id.to_string(),
        })
    }

    pub(crate) fn acquire_checkpoint_restore_guard(
        &self,
        session_id: &str,
    ) -> Result<(CheckpointRestoreGuard, AgentSessionSnapshot), String> {
        let _terminal_gate = self
            .terminal_submission_gate
            .lock()
            .map_err(|_| "TERMINAL_ADMISSION_UNAVAILABLE")?;
        self.require_session_not_stopping(session_id)?;
        if self.is_session_compacting(session_id)? {
            return Err(
                "CHECKPOINT_RESTORE_BUSY: wait for context compaction to finish before rolling back files"
                    .into(),
            );
        }
        {
            let mut restoring = self
                .restoring_checkpoints
                .lock()
                .map_err(|_| "Agent checkpoint restore registry is unavailable".to_string())?;
            if !restoring.insert(session_id.to_string()) {
                return Err(
                    "CHECKPOINT_RESTORE_BUSY: wait for the Agent session to become idle before rolling back files"
                        .into(),
                );
            }
        }
        let mut guard = CheckpointRestoreGuard {
            runtime: self.clone(),
            session_id: session_id.to_string(),
            entry: None,
        };
        if let Some(entry) = self.agents.get(session_id)? {
            if !entry.try_acquire_driver()? {
                return Err(
                    "CHECKPOINT_RESTORE_BUSY: wait for the Agent session to become idle before rolling back files"
                        .into(),
                );
            }
            guard.entry = Some(entry);
        }
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.status != super::AgentSessionStatus::Idle
            || snapshot.uncertain_native_effects
            || snapshot.recovery.kind == super::AgentRecoveryCheckpointKind::WaitingApproval
        {
            return Err(
                "CHECKPOINT_RESTORE_BUSY: wait for the Agent session to become idle before rolling back files"
                    .into(),
            );
        }
        Ok((guard, snapshot))
    }

    pub(crate) async fn resume_recovery(
        &self,
        session_id: &str,
    ) -> Result<AgentSessionSnapshot, String> {
        self.require_session_not_stopping(session_id)?;
        let _recovery_guard = self.begin_session_recovery(session_id)?;
        let snapshot = self.sessions.snapshot(session_id)?;
        if snapshot.header.subagent.is_some() {
            self.subagents.require_open_fleet_for_child(session_id)?;
        }
        let checkpoint = snapshot.recovery;
        let attached_entry = || {
            self.agents
                .get(session_id)?
                .ok_or_else(|| "start the Agent Session before resuming recovery".to_string())
        };
        match checkpoint.kind {
            super::AgentRecoveryCheckpointKind::AuthorizedBeforeExecute => {
                let entry = attached_entry()?;
                if !self.tools.resume_authorized(&entry).await? {
                    return Err("authorized recovery boundary is not prepared".into());
                }
                self.wake_after_tool_decision(entry)?;
            }
            super::AgentRecoveryCheckpointKind::OpenModelRequest
            | super::AgentRecoveryCheckpointKind::ToolResultCommitted => {
                let entry = attached_entry()?;
                let scope = entry
                    .scope()?
                    .ok_or_else(|| "recovery boundary lost its active Turn".to_string())?;
                let mut payloads = Vec::new();
                if let Some(step_id) = scope.step_id.clone() {
                    payloads.push(super::AgentScopedPayload {
                        turn_id: Some(scope.turn_id.clone()),
                        step_id: Some(step_id),
                        payload: super::AgentSessionEventPayload::StepEnd {
                            reason: "recoveryRetryFromCommittedSurface".into(),
                        },
                    });
                }
                payloads.extend([
                    super::AgentScopedPayload {
                        turn_id: None,
                        step_id: None,
                        payload: super::AgentSessionEventPayload::AgentStatus {
                            status: super::AgentSessionStatus::Running,
                            reason: Some("recoveryResumed".into()),
                        },
                    },
                    super::AgentScopedPayload {
                        turn_id: None,
                        step_id: None,
                        payload: super::AgentSessionEventPayload::TaskState {
                            status: "running".into(),
                            phase: Some("recovered".into()),
                            progress: None,
                            recovery: Some(super::AgentRecoveryState {
                                status: super::AgentRecoveryStatus::Completed,
                                summary: Some(
                                    "Continuation resumed from the last committed Model Surface."
                                        .into(),
                                ),
                            }),
                            fleet: None,
                        },
                    },
                ]);
                self.sessions.append_batch(session_id, payloads)?;
                entry.set_scope(Some(super::AgentActiveScope {
                    turn_id: scope.turn_id,
                    step_id: None,
                }))?;
                entry.set_phase(AgentLifecyclePhase::Running)?;
                self.wake_after_tool_decision(entry)?;
            }
            super::AgentRecoveryCheckpointKind::WaitingApproval => {
                return Err("the durable approval request is still waiting for a decision".into())
            }
            super::AgentRecoveryCheckpointKind::ExecutionInFlight
            | super::AgentRecoveryCheckpointKind::CompactionInFlight => {
                return Err("this recovery boundary requires reconciliation or abort".into())
            }
            _ => return Err("the Agent Session has no resumable recovery boundary".into()),
        }
        self.sessions.snapshot(session_id)
    }

    pub(crate) fn reconcile_recovery(
        &self,
        input: super::AgentRecoveryReconcileInput,
    ) -> Result<AgentSessionSnapshot, String> {
        self.require_session_not_stopping(&input.session_id)?;
        let _recovery_guard = self.begin_session_recovery(&input.session_id)?;
        let snapshot = self.sessions.snapshot(&input.session_id)?;
        let checkpoint = snapshot.recovery;
        if checkpoint.kind != super::AgentRecoveryCheckpointKind::ExecutionInFlight {
            return Err("manual reconciliation requires an uncertain native execution".into());
        }
        if input.evidence.trim().is_empty() {
            return Err("reconciliation evidence is required".into());
        }
        let call_id = checkpoint
            .call_id
            .clone()
            .ok_or_else(|| "recovery checkpoint lost callId".to_string())?;
        if checkpoint.turn_id.is_none() || checkpoint.step_id.is_none() {
            return Err("recovery checkpoint lost its tool scope".into());
        }
        let events = self.sessions.all_events(&input.session_id)?;
        let (turn_id, step_id, name) = events
            .iter()
            .filter(|event| {
                event.turn_id == checkpoint.turn_id && event.step_id == checkpoint.step_id
            })
            .find_map(|event| match &event.payload {
                super::AgentSessionEventPayload::ToolCall { call } if call.call_id == call_id => {
                    Some((
                        event.turn_id.clone(),
                        event.step_id.clone(),
                        call.name.clone(),
                    ))
                }
                _ => None,
            })
            .ok_or_else(|| "recovery checkpoint lost its durable tool call".to_string())?;
        let evidence_id = format!("recovery-{}", uuid::Uuid::new_v4().simple());
        if matches!(
            input.outcome,
            super::AgentRecoveryReconcileOutcome::Probe
                | super::AgentRecoveryReconcileOutcome::Unknown
        ) {
            let mut payloads = vec![super::AgentScopedPayload {
                turn_id: turn_id.clone(),
                step_id: step_id.clone(),
                payload: super::AgentSessionEventPayload::TaskEvidence {
                    evidence_id,
                    kind: "recovery-reconciliation".into(),
                    summary: input.evidence,
                },
            }];
            if !snapshot.ended {
                payloads.push(super::AgentScopedPayload {
                    turn_id: None,
                    step_id: None,
                    payload: super::AgentSessionEventPayload::TaskState {
                        status: "waiting".into(),
                        phase: Some("reconciliation".into()),
                        progress: None,
                        recovery: Some(super::AgentRecoveryState {
                            status: super::AgentRecoveryStatus::Required,
                            summary: Some(if input.outcome
                                == super::AgentRecoveryReconcileOutcome::Probe
                            {
                                "No authoritative native probe is available for this tool; manual evidence is still required."
                                    .into()
                            } else {
                                "The native outcome remains unknown; it was not replayed.".into()
                            }),
                        }),
                        fleet: None,
                    },
                });
            }
            self.sessions.append_batch(&input.session_id, payloads)?;
            return self.sessions.snapshot(&input.session_id);
        }
        let (result_status, summary) = match input.outcome {
            super::AgentRecoveryReconcileOutcome::ConfirmedApplied => (
                super::AgentToolResultStatus::Completed,
                "Manual reconciliation confirmed that the native effect was applied.",
            ),
            super::AgentRecoveryReconcileOutcome::ConfirmedNotApplied => (
                super::AgentToolResultStatus::Cancelled,
                "Manual reconciliation confirmed that the native effect was not applied.",
            ),
            _ => unreachable!(),
        };
        let payloads = vec![
            super::AgentScopedPayload {
                turn_id: turn_id.clone(),
                step_id: step_id.clone(),
                payload: super::AgentSessionEventPayload::TaskEvidence {
                    evidence_id: evidence_id.clone(),
                    kind: "recovery-reconciliation".into(),
                    summary: input.evidence,
                },
            },
            super::AgentScopedPayload {
                turn_id: turn_id.clone(),
                step_id: step_id.clone(),
                payload: super::AgentSessionEventPayload::ToolResult {
                    call_id,
                    name,
                    status: result_status,
                    summary: summary.into(),
                    data: None,
                    duration_ms: None,
                    evidence_refs: vec![evidence_id],
                },
            },
        ];
        self.sessions.append_batch(&input.session_id, payloads)?;
        if snapshot.ended {
            return self.sessions.snapshot(&input.session_id);
        }
        // Only close the step and resume the driver once every unresolved execution is reconciled.
        let has_remaining_unresolved = self
            .sessions
            .read_events(&input.session_id, super::recovery::unresolved_execution)?
            .is_some();
        if has_remaining_unresolved {
            return self.sessions.snapshot(&input.session_id);
        }
        let mut completion_payloads = Vec::new();
        if !events.iter().any(|event| {
            event.turn_id == turn_id
                && event.step_id == step_id
                && matches!(
                    event.payload,
                    super::AgentSessionEventPayload::StepEnd { .. }
                )
        }) {
            completion_payloads.push(super::AgentScopedPayload {
                turn_id: turn_id.clone(),
                step_id: step_id.clone(),
                payload: super::AgentSessionEventPayload::StepEnd {
                    reason: "reconciled".into(),
                },
            });
        }
        let entry = self.agents.get(&input.session_id)?;
        let turn_already_ended = events.iter().any(|event| {
            event.turn_id == turn_id
                && matches!(
                    event.payload,
                    super::AgentSessionEventPayload::TurnEnd { .. }
                )
        });
        let should_resume_running = entry.is_some() && !turn_already_ended && turn_id.is_some();
        completion_payloads.push(super::AgentScopedPayload {
            turn_id: None,
            step_id: None,
            payload: super::AgentSessionEventPayload::TaskState {
                status: if should_resume_running {
                    "running"
                } else {
                    "idle"
                }
                .into(),
                phase: Some("recovered".into()),
                progress: None,
                recovery: Some(super::AgentRecoveryState {
                    status: super::AgentRecoveryStatus::Completed,
                    summary: Some(summary.into()),
                }),
                fleet: None,
            },
        });
        completion_payloads.push(super::AgentScopedPayload {
            turn_id: None,
            step_id: None,
            payload: super::AgentSessionEventPayload::AgentStatus {
                status: if should_resume_running {
                    super::AgentSessionStatus::Running
                } else {
                    super::AgentSessionStatus::Idle
                },
                reason: Some("reconciliationCompleted".into()),
            },
        });
        self.sessions
            .append_batch(&input.session_id, completion_payloads)?;
        if let Some(entry) = entry {
            if turn_already_ended {
                entry.set_scope(None)?;
                entry.set_phase(AgentLifecyclePhase::Idle)?;
            } else if let Some(turn_id) = turn_id {
                entry.set_scope(Some(super::AgentActiveScope {
                    turn_id,
                    step_id: None,
                }))?;
                entry.set_phase(AgentLifecyclePhase::Running)?;
                self.wake_after_tool_decision(entry)?;
            }
        }
        self.sessions.snapshot(&input.session_id)
    }

    pub(crate) async fn abort_recovery(
        &self,
        session_id: &str,
    ) -> Result<AgentSessionSnapshot, String> {
        self.sessions.append(
            session_id,
            None,
            None,
            super::AgentSessionEventPayload::TaskState {
                status: "cancelled".into(),
                phase: Some("recovery-aborted".into()),
                progress: None,
                recovery: Some(super::AgentRecoveryState {
                    status: super::AgentRecoveryStatus::Completed,
                    summary: Some(
                        "Recovery was aborted without claiming that an uncertain effect was absent."
                            .into(),
                    ),
                }),
                fleet: None,
            },
        )?;
        self.cancel(session_id).await
    }

    fn wake(&self, session_id: &str) -> Result<(), String> {
        self.wake_with_outcome(session_id).map(|_| ())
    }

    fn wake_with_outcome(&self, session_id: &str) -> Result<WakeOutcome, String> {
        // An attached entry accepts question answers while it is being
        // restored. Only the registered handle may start its driver.
        let entry = self
            .handles
            .lock()
            .map_err(|_| "Agent handle registry is unavailable")?
            .get(session_id)
            .map(|handle| handle.entry());
        let Some(entry) = entry else {
            return Ok(WakeOutcome::NotStarted);
        };
        if entry.scope()?.is_none() && !self.sessions.has_ready_input(session_id)? {
            return Ok(if entry.is_driver_active() {
                WakeOutcome::AlreadyRunning
            } else {
                WakeOutcome::NotStarted
            });
        }
        if !entry.try_acquire_driver()? {
            return Ok(if entry.is_driver_active() {
                WakeOutcome::AlreadyRunning
            } else {
                WakeOutcome::NotStarted
            });
        }
        let restoring = self.is_session_restoring_checkpoint(session_id)?;
        if restoring || self.is_session_compacting(session_id)? {
            entry.release_driver();
            return Ok(WakeOutcome::NotStarted);
        }
        super::driver::spawn_driver_loop(
            self.sessions.clone(),
            entry,
            self.hooks.clone(),
            self.tools.clone(),
            self.compactions.clone(),
            self.driver_config,
        );
        Ok(WakeOutcome::Started)
    }

    #[cfg(test)]
    pub(crate) fn append_for_driver(
        &self,
        session_id: &str,
        turn_id: Option<String>,
        step_id: Option<String>,
        payload: AgentSessionEventPayload,
    ) -> Result<AgentSessionEvent, String> {
        self.sessions.append(session_id, turn_id, step_id, payload)
    }
}

#[cfg(test)]
pub(crate) use super::session::resolve_reconnected_permission_mode;

pub(crate) fn load_default_agent_permission_mode(
    database: &crate::db::Database,
) -> super::AgentSessionPermissionMode {
    let Ok(entries) = database.load_preferences() else {
        return super::AgentSessionPermissionMode::RequestApproval;
    };
    let permission_mode = entries
        .iter()
        .find(|(key, _)| key == "ai.agentPermissionMode")
        .and_then(|(_, value)| serde_json::from_str::<String>(value).ok());
    let full_access_confirmed = entries
        .iter()
        .find(|(key, _)| key == "ai.agentPermissionFullAccessConfirmed")
        .and_then(|(_, value)| serde_json::from_str::<bool>(value).ok())
        == Some(true);
    match permission_mode.as_deref() {
        Some("plan") => super::AgentSessionPermissionMode::Plan,
        Some("fullAccess") if full_access_confirmed => super::AgentSessionPermissionMode::Operator,
        _ => super::AgentSessionPermissionMode::ScopedAutopilot,
    }
}

#[cfg(test)]
mod tests {
    include!("tests/runtime/mod.rs");
}

#[cfg(all(test, unix))]
#[path = "tests/runtime/native_regressions.rs"]
mod native_regression_tests;

#[cfg(test)]
#[path = "tests/runtime/sandbox_disconnect.rs"]
mod sandbox_disconnect;
