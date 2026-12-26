use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use futures_util::stream::{FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[cfg(test)]
use crate::ai::api_key_for_provider;
use crate::ai::AiProviderConfig;
use crate::keychain::CredentialManager;

use super::{
    default_model_tools, AgentCapabilityScope, AgentCompactionManager, AgentDriverConfig,
    AgentEntry, AgentFleetState, AgentFleetTargetState, AgentHandle, AgentHookBus, AgentInboxLane,
    AgentInboxMessage, AgentLifecyclePhase, AgentMessageSource, AgentPlanStepStatus,
    AgentRecoveryState, AgentRecoveryStatus, AgentRegistry, AgentSessionEffect,
    AgentSessionEventPayload, AgentSessionSnapshot, AgentSessionStatus, AgentSessionStore,
    AgentSubagentBudget, AgentSubagentInheritance, AgentSubagentModel, AgentSubagentRole,
    AgentSubagentSession, AgentSubagentToolSettlement, AgentToolPipeline, AgentToolResultStatus,
    CreateAgentSessionRequest, ModelRegistry, OrchestrationToolRequest, OrchestrationToolResult,
    OrchestrationToolRuntime,
};

pub(super) const DEFAULT_ONE_SHOT_MAX_STEPS_PER_TURN: u16 = 16;
pub(super) const DEFAULT_CONTINUABLE_MAX_STEPS_PER_TURN: u16 = 50;
const MAX_FLEET_WAVE_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentSubagentSpawnRequest {
    pub(crate) parent_session_id: String,
    pub(crate) goal: String,
    pub(crate) role: AgentSubagentRole,
    pub(crate) inheritance_mode: String,
    pub(crate) target_ids: Vec<String>,
    #[serde(default)]
    pub(crate) budget: Option<AgentSubagentBudget>,
    #[serde(default)]
    pub(crate) continuable: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentChildInputRequest {
    pub(crate) parent_session_id: String,
    pub(crate) child_session_id: String,
    pub(crate) content: String,
    #[serde(default)]
    pub(crate) client_submission_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentChildRequest {
    pub(crate) parent_session_id: String,
    pub(crate) child_session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentChildRetryRequest {
    pub(crate) parent_session_id: String,
    pub(crate) child_session_id: String,
    pub(crate) turn_id: String,
    #[serde(default)]
    pub(crate) content: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChildRetryArguments {
    child_session_id: String,
    turn_id: String,
    #[serde(default)]
    content: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentChildInspection {
    pub(crate) snapshot: AgentSessionSnapshot,
    pub(crate) resident: bool,
    pub(crate) descendant_session_ids: Vec<String>,
    pub(crate) tool_calls: u32,
    pub(crate) total_tokens: u64,
    pub(crate) last_summary: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentFleetTargetRequest {
    pub(crate) target_id: String,
    pub(crate) goal: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentFleetPlanRequest {
    pub(crate) parent_session_id: String,
    pub(crate) targets: Vec<AgentFleetTargetRequest>,
    pub(crate) canary_size: u32,
    pub(crate) wave_size: u32,
    pub(crate) failure_threshold: u32,
    #[serde(default)]
    pub(crate) budget: Option<AgentSubagentBudget>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentFleetControlRequest {
    pub(crate) parent_session_id: String,
    pub(crate) fleet_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentFleetReconcileRequest {
    pub(crate) parent_session_id: String,
    pub(crate) fleet_id: String,
    pub(crate) target_id: String,
    pub(crate) evidence: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentFleetInspection {
    pub(crate) fleet: AgentFleetState,
    pub(crate) failure_threshold: u32,
    pub(crate) failures: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpawnArguments {
    goal: String,
    role: AgentSubagentRole,
    inheritance_mode: String,
    target_ids: Vec<String>,
    #[serde(default)]
    required_tools: Vec<String>,
    #[serde(default)]
    budget: Option<AgentSubagentBudget>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChildInputArguments {
    child_session_id: String,
    content: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChildArguments {
    child_session_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FleetPlanArguments {
    targets: Vec<AgentFleetTargetRequest>,
    canary_size: u32,
    wave_size: u32,
    failure_threshold: u32,
    #[serde(default)]
    budget: Option<AgentSubagentBudget>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FleetControlArguments {
    fleet_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FleetReconcileArguments {
    fleet_id: String,
    target_id: String,
    evidence: String,
}

#[derive(Debug, Clone)]
struct FleetTargetRuntime {
    request: AgentFleetTargetRequest,
    task_id: String,
    wave: u32,
    state: String,
    child_session_ids: Vec<String>,
    evidence_refs: Vec<String>,
    recovery: Option<String>,
}

#[derive(Debug, Clone)]
struct FleetRuntime {
    fleet_id: String,
    parent_session_id: String,
    status: String,
    canary_size: u32,
    wave_size: u32,
    failure_threshold: u32,
    failures: u32,
    current_wave: u32,
    total_waves: u32,
    budget: Option<AgentSubagentBudget>,
    targets: Vec<FleetTargetRuntime>,
    runner: Arc<tokio::sync::Mutex<()>>,
}

#[derive(Clone)]
pub(crate) struct SubAgentManager {
    sessions: AgentSessionStore,
    agents: AgentRegistry,
    handles: Arc<Mutex<HashMap<String, Arc<AgentHandle>>>>,
    models: ModelRegistry,
    hooks: AgentHookBus,
    tools: AgentToolPipeline,
    compactions: AgentCompactionManager,
    driver_config: AgentDriverConfig,
    credentials: Arc<Mutex<Option<CredentialManager>>>,
    fleets: Arc<Mutex<HashMap<String, FleetRuntime>>>,
    recovery_gate: Arc<tokio::sync::Mutex<()>>,
    cancelled_children: Arc<Mutex<HashSet<String>>>,
    active_reapers: Arc<Mutex<HashSet<String>>>,
}

struct ChildSettlement {
    snapshot: AgentSessionSnapshot,
    timeout_reason: Option<String>,
}

enum ChildWaitOutcome<T> {
    Settled(T),
    Cancelled,
    TimedOut,
}

async fn wait_for_child<T>(
    wait: impl std::future::Future<Output = T>,
    cancellation: &CancellationToken,
    timeout_ms: u64,
) -> ChildWaitOutcome<T> {
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => ChildWaitOutcome::Cancelled,
        result = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), wait) => {
            match result {
                Ok(result) => ChildWaitOutcome::Settled(result),
                Err(_) => ChildWaitOutcome::TimedOut,
            }
        }
    }
}

impl SubAgentManager {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        sessions: AgentSessionStore,
        agents: AgentRegistry,
        models: ModelRegistry,
        hooks: AgentHookBus,
        tools: AgentToolPipeline,
        compactions: AgentCompactionManager,
        driver_config: AgentDriverConfig,
    ) -> Self {
        Self {
            sessions,
            agents,
            handles: Arc::new(Mutex::new(HashMap::new())),
            models,
            hooks,
            tools,
            compactions,
            driver_config,
            credentials: Arc::new(Mutex::new(None)),
            fleets: Arc::new(Mutex::new(HashMap::new())),
            recovery_gate: Arc::new(tokio::sync::Mutex::new(())),
            cancelled_children: Arc::new(Mutex::new(HashSet::new())),
            active_reapers: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    pub(crate) fn set_credentials(&self, credentials: CredentialManager) -> Result<(), String> {
        *self
            .credentials
            .lock()
            .map_err(|_| "subagent credential resolver is unavailable".to_string())? =
            Some(credentials);
        Ok(())
    }

    pub(crate) async fn spawn_from_command(
        &self,
        request: AgentSubagentSpawnRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        let continuable = request.continuable;
        let child = self
            .spawn_child(
                &request.parent_session_id,
                request.goal,
                request.role,
                &request.inheritance_mode,
                request.target_ids,
                request.budget.unwrap_or_else(default_subagent_budget),
                continuable,
            )
            .await?;
        let snapshot = self.sessions.snapshot(&child)?;
        self.spawn_command_child_reaper(child, continuable);
        Ok(snapshot)
    }

    pub(crate) async fn send_from_command(
        &self,
        request: AgentChildInputRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        self.send_input(
            &request.parent_session_id,
            &request.child_session_id,
            request.content,
            request.client_submission_id,
        )
        .await?;
        let snapshot = self.sessions.snapshot(&request.child_session_id)?;
        let continuable = snapshot
            .header
            .subagent
            .as_ref()
            .is_some_and(|meta| meta.continuable);
        self.spawn_command_child_reaper(request.child_session_id, continuable);
        Ok(snapshot)
    }

    fn spawn_command_child_reaper(&self, child_session_id: String, continuable: bool) {
        let Ok(mut reapers) = self.active_reapers.lock() else {
            return;
        };
        if !reapers.insert(child_session_id.clone()) {
            return;
        }
        drop(reapers);
        let manager = self.clone();
        tauri::async_runtime::spawn(async move {
            struct ReaperGuard {
                active_reapers: Arc<Mutex<HashSet<String>>>,
                session_id: String,
            }
            impl Drop for ReaperGuard {
                fn drop(&mut self) {
                    if let Ok(mut reapers) = self.active_reapers.lock() {
                        reapers.remove(&self.session_id);
                    }
                }
            }
            let _guard = ReaperGuard {
                active_reapers: Arc::clone(&manager.active_reapers),
                session_id: child_session_id.clone(),
            };
            let (entry_weak, mut changes) = {
                let Ok(Some(entry)) = manager.agents.get(&child_session_id) else {
                    return;
                };
                let changes = entry.subscribe_changes();
                (Arc::downgrade(&entry), changes)
            };
            while let Ok(snapshot) = manager.sessions.snapshot(&child_session_id) {
                let Some(entry) = entry_weak.upgrade() else {
                    break;
                };
                let current_matches = manager
                    .agents
                    .get(&child_session_id)
                    .ok()
                    .flatten()
                    .is_some_and(|current| Arc::ptr_eq(&current, &entry));
                if !current_matches {
                    drop(entry);
                    break;
                }
                let disposed = entry
                    .phase()
                    .is_ok_and(|phase| phase == AgentLifecyclePhase::Disposed);
                if disposed {
                    drop(entry);
                    let _ = manager
                        .release_or_dispose_child(&child_session_id, continuable)
                        .await;
                    break;
                }
                let settled = !entry.is_driver_active()
                    && (snapshot.ended
                        || snapshot.status.is_terminal()
                        || (snapshot.status == AgentSessionStatus::Idle
                            && !manager
                                .sessions
                                .has_ready_input(&child_session_id)
                                .unwrap_or(false)));
                drop(entry);
                if settled {
                    if !continuable
                        && snapshot.status == AgentSessionStatus::Idle
                        && !snapshot.ended
                    {
                        let incomplete = manager
                            .sessions
                            .all_events(&child_session_id)
                            .map(|events| last_turn_incomplete(&events))
                            .unwrap_or(false);
                        let _ = manager.sessions.terminate(
                            &child_session_id,
                            if incomplete {
                                AgentSessionStatus::Failed
                            } else {
                                AgentSessionStatus::Completed
                            },
                            if incomplete {
                                "oneShotPlanIncomplete"
                            } else {
                                "oneShotTurnCompleted"
                            }
                            .into(),
                        );
                    }
                    let _ = manager
                        .release_or_dispose_child(&child_session_id, continuable)
                        .await;
                    break;
                }
                if changes.changed().await.is_err() {
                    break;
                }
            }
        });
    }

    pub(crate) fn inspect_from_command(
        &self,
        request: AgentChildRequest,
    ) -> Result<AgentChildInspection, String> {
        self.inspect_child(&request.parent_session_id, &request.child_session_id)
    }

    pub(crate) async fn cancel_from_command(
        &self,
        request: AgentChildRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        self.ensure_owned_child(&request.parent_session_id, &request.child_session_id)?;
        self.cancel_tree(&request.child_session_id).await?;
        self.sessions.snapshot(&request.child_session_id)
    }

    /// Cancel native tasks across the whole tree. The caller settles the root.
    pub(crate) async fn cancel_descendants(&self, parent_session_id: &str) -> Result<(), String> {
        self.cancel_subtree(parent_session_id, false).await
    }

    pub(crate) fn plan_fleet(
        &self,
        request: AgentFleetPlanRequest,
    ) -> Result<AgentFleetInspection, String> {
        self.create_fleet(
            &request.parent_session_id,
            request.targets,
            request.canary_size,
            request.wave_size,
            request.failure_threshold,
            request.budget,
        )
    }

    pub(crate) async fn start_fleet(
        &self,
        request: AgentFleetControlRequest,
    ) -> Result<AgentFleetInspection, String> {
        let cancellation = self
            .agents
            .get(&request.parent_session_id)?
            .map(|entry| entry.cancellation().child_token())
            .unwrap_or_else(CancellationToken::new);
        self.run_fleet(&request.parent_session_id, &request.fleet_id, cancellation)
            .await
    }

    pub(crate) fn pause_fleet(
        &self,
        request: AgentFleetControlRequest,
    ) -> Result<AgentFleetInspection, String> {
        self.set_fleet_status(&request.parent_session_id, &request.fleet_id, "paused")
    }

    pub(crate) async fn abort_fleet(
        &self,
        request: AgentFleetControlRequest,
    ) -> Result<AgentFleetInspection, String> {
        let (inspection, child_ids) = {
            // Serialize the durable abort and the admission fence with approval
            // restoration. Only the worker teardown needs to await outside it.
            let _gate = self.recovery_gate.lock().await;
            let inspection =
                self.set_fleet_status(&request.parent_session_id, &request.fleet_id, "aborted")?;
            let child_ids = inspection
                .fleet
                .targets
                .iter()
                .flat_map(|target| target.child_session_ids.iter().cloned())
                .collect::<Vec<_>>();
            for child in &child_ids {
                if let Some(entry) = self.agents.get(child)? {
                    entry.stop_admission()?;
                }
            }
            (inspection, child_ids)
        };
        for child in child_ids {
            let snapshot = self.sessions.snapshot(&child)?;
            if !snapshot.ended {
                self.cancel_tree(&child).await?;
            }
        }
        Ok(inspection)
    }

    pub(crate) fn reconcile_fleet(
        &self,
        request: AgentFleetReconcileRequest,
    ) -> Result<AgentFleetInspection, String> {
        if request.evidence.trim().is_empty() {
            return Err("Fleet reconciliation evidence is required".into());
        }
        self.ensure_fleet_loaded(&request.parent_session_id, &request.fleet_id)?;
        let evidence_id = format!("fleet-reconcile-{}", Uuid::new_v4().simple());
        let mut fleets = self
            .fleets
            .lock()
            .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
        let fleet = fleets
            .get_mut(&request.fleet_id)
            .ok_or_else(|| "Fleet was not found".to_string())?;
        ensure_fleet_owner(fleet, &request.parent_session_id)?;
        let mut updated = fleet.clone();
        let target = updated
            .targets
            .iter_mut()
            .find(|target| target.request.target_id == request.target_id)
            .ok_or_else(|| "Fleet target was not found".to_string())?;
        target.evidence_refs.push(evidence_id.clone());
        target.recovery = None;
        if target.state == "uncertain" {
            target.state = "reconciled".into();
        }
        let inspection = fleet_inspection(&updated);
        self.sessions.append_batch(
            &request.parent_session_id,
            vec![
                super::AgentScopedPayload {
                    turn_id: None,
                    step_id: None,
                    payload: AgentSessionEventPayload::TaskEvidence {
                        evidence_id,
                        kind: "fleet-reconciliation".into(),
                        summary: request.evidence,
                    },
                },
                super::AgentScopedPayload {
                    turn_id: None,
                    step_id: None,
                    payload: fleet_task_state(&inspection.fleet),
                },
            ],
        )?;
        *fleet = updated;
        Ok(inspection)
    }

    fn create_fleet(
        &self,
        parent_session_id: &str,
        targets: Vec<AgentFleetTargetRequest>,
        canary_size: u32,
        wave_size: u32,
        failure_threshold: u32,
        budget: Option<AgentSubagentBudget>,
    ) -> Result<AgentFleetInspection, String> {
        let parent = self.sessions.snapshot(parent_session_id)?;
        if parent.ended || parent.status.is_terminal() {
            return Err("terminal parent Agent Session cannot plan a Fleet".into());
        }
        if let Some(budget) = &budget {
            super::session::validate_subagent_budget(budget)?;
        }
        if targets.is_empty()
            || targets.len() > 128
            || canary_size == 0
            || wave_size == 0
            || canary_size as usize > targets.len()
            || failure_threshold as usize > targets.len()
        {
            return Err("Fleet policy is outside native bounds".into());
        }
        let mut target_ids = HashSet::new();
        for target in &targets {
            if target.goal.trim().is_empty() || !target_ids.insert(target.target_id.clone()) {
                return Err("Fleet targets must be unique and have non-empty goals".into());
            }
            delegated_scope(
                &parent,
                AgentSubagentRole::Operator,
                std::slice::from_ref(&target.target_id),
            )?;
        }
        let remaining = targets.len().saturating_sub(canary_size as usize);
        let total_waves = 1_u32.saturating_add(
            remaining
                .saturating_add(wave_size as usize - 1)
                .checked_div(wave_size as usize)
                .unwrap_or(0) as u32,
        );
        let fleet_id = format!("fleet-{}", Uuid::new_v4().simple());
        let targets = targets
            .into_iter()
            .enumerate()
            .map(|(index, request)| FleetTargetRuntime {
                task_id: format!("fleet-task-{}", Uuid::new_v4().simple()),
                wave: if index < canary_size as usize {
                    1
                } else {
                    2 + ((index - canary_size as usize) / wave_size as usize) as u32
                },
                request,
                state: "planned".into(),
                child_session_ids: Vec::new(),
                evidence_refs: Vec::new(),
                recovery: None,
            })
            .collect();
        let fleet = FleetRuntime {
            fleet_id: fleet_id.clone(),
            parent_session_id: parent_session_id.into(),
            status: "planned".into(),
            canary_size,
            wave_size,
            failure_threshold,
            failures: 0,
            current_wave: 0,
            total_waves,
            budget,
            targets,
            runner: Default::default(),
        };
        let inspection = fleet_inspection(&fleet);
        {
            let mut fleets = self
                .fleets
                .lock()
                .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
            if fleets.len() >= 64 {
                fleets.retain(|_, existing| {
                    if matches!(existing.status.as_str(), "completed" | "failed" | "aborted") {
                        return false;
                    }
                    if matches!(existing.status.as_str(), "planned" | "paused") {
                        return self.sessions.is_session_active(&existing.parent_session_id);
                    }
                    true
                });
            }
            fleets.insert(fleet_id, fleet);
        }
        self.sessions.append(
            parent_session_id,
            None,
            None,
            fleet_task_state(&inspection.fleet),
        )?;
        Ok(inspection)
    }

    fn set_fleet_status(
        &self,
        parent_session_id: &str,
        fleet_id: &str,
        status: &str,
    ) -> Result<AgentFleetInspection, String> {
        self.ensure_fleet_loaded(parent_session_id, fleet_id)?;
        let mut fleets = self
            .fleets
            .lock()
            .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
        let fleet = fleets
            .get_mut(fleet_id)
            .ok_or_else(|| "Fleet was not found".to_string())?;
        ensure_fleet_owner(fleet, parent_session_id)?;
        if status == "aborted" && fleet.status == "aborted" {
            return Ok(fleet_inspection(fleet));
        }
        if matches!(fleet.status.as_str(), "completed" | "aborted" | "failed") {
            return Err("terminal Fleet cannot change state".into());
        }
        let mut updated = fleet.clone();
        updated.status = status.into();
        let inspection = self.persist_fleet(&updated)?;
        *fleet = updated;
        Ok(inspection)
    }

    fn persist_fleet(&self, fleet: &FleetRuntime) -> Result<AgentFleetInspection, String> {
        let inspection = fleet_inspection(fleet);
        self.sessions.append(
            &fleet.parent_session_id,
            None,
            None,
            fleet_task_state(&inspection.fleet),
        )?;
        Ok(inspection)
    }

    async fn run_fleet(
        &self,
        parent_session_id: &str,
        fleet_id: &str,
        cancellation: CancellationToken,
    ) -> Result<AgentFleetInspection, String> {
        self.ensure_fleet_loaded(parent_session_id, fleet_id)?;
        let _runner = {
            let mut fleets = self
                .fleets
                .lock()
                .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
            let fleet = fleets
                .get_mut(fleet_id)
                .ok_or_else(|| "Fleet was not found".to_string())?;
            ensure_fleet_owner(fleet, parent_session_id)?;
            if matches!(fleet.status.as_str(), "completed" | "aborted" | "failed") {
                return Ok(fleet_inspection(fleet));
            }
            let runner = Arc::clone(&fleet.runner)
                .try_lock_owned()
                .map_err(|_| "Fleet already has an active scheduler")?;
            // A previous scheduler or process stopped after admitting a role.
            // Preserve its child IDs and require reconciliation before resuming.
            let mut updated = fleet.clone();
            for target in &mut updated.targets {
                if matches!(
                    target.state.as_str(),
                    "exploring" | "operating" | "verifying" | "reviewing"
                ) {
                    target.state = "uncertain".into();
                    target.recovery =
                        Some("Fleet stopped before the target outcome was recorded".into());
                }
            }
            if updated
                .targets
                .iter()
                .any(|target| target.state == "uncertain")
            {
                updated.status = "paused".into();
                let inspection = self.persist_fleet(&updated)?;
                *fleet = updated;
                return Ok(inspection);
            }
            fleet.status = "running".into();
            runner
        };
        loop {
            let wave_targets: Vec<(usize, AgentFleetTargetRequest)> = {
                let mut fleets = self
                    .fleets
                    .lock()
                    .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
                let fleet = fleets
                    .get_mut(fleet_id)
                    .ok_or_else(|| "Fleet was not found".to_string())?;
                if fleet.status != "running" {
                    return Ok(fleet_inspection(fleet));
                }
                let next_wave = fleet
                    .targets
                    .iter()
                    .filter(|target| target.state == "planned")
                    .map(|target| target.wave)
                    .min();
                if cancellation.is_cancelled() || next_wave.is_none() {
                    let mut updated = fleet.clone();
                    updated.status = if cancellation.is_cancelled() {
                        "paused"
                    } else if fleet.failures > fleet.failure_threshold {
                        "failed"
                    } else {
                        "completed"
                    }
                    .into();
                    let inspection = self.persist_fleet(&updated)?;
                    *fleet = updated;
                    return Ok(inspection);
                }
                let wave = next_wave.expect("a planned wave was found");
                fleet
                    .targets
                    .iter()
                    .enumerate()
                    .filter(|(_, target)| target.state == "planned" && target.wave == wave)
                    .map(|(index, target)| (index, target.request.clone()))
                    .collect()
            };

            let mut pending = wave_targets.into_iter();
            let mut in_flight = FuturesUnordered::new();
            for _ in 0..MAX_FLEET_WAVE_CONCURRENCY {
                let Some((index, target)) = pending.next() else {
                    break;
                };
                in_flight.push(self.run_fleet_target(
                    parent_session_id,
                    fleet_id,
                    index,
                    target,
                    cancellation.clone(),
                ));
            }
            let mut first_error: Option<String> = None;
            while let Some(outcome) = in_flight.next().await {
                if let Err(error) = outcome {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
                let can_admit_more = first_error.is_none()
                    && !cancellation.is_cancelled()
                    && self
                        .fleets
                        .lock()
                        .ok()
                        .and_then(|fleets| fleets.get(fleet_id).map(|f| f.status == "running"))
                        .unwrap_or(false);
                if can_admit_more {
                    if let Some((index, target)) = pending.next() {
                        in_flight.push(self.run_fleet_target(
                            parent_session_id,
                            fleet_id,
                            index,
                            target,
                            cancellation.clone(),
                        ));
                    }
                }
            }
            if let Some(error) = first_error {
                return Err(error);
            }
            let inspection = {
                let fleets = self
                    .fleets
                    .lock()
                    .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
                let fleet = fleets.get(fleet_id).expect("Fleet remains registered");
                if fleet.status != "running" {
                    Some(fleet_inspection(fleet))
                } else {
                    None
                }
            };
            if let Some(inspection) = inspection {
                return Ok(inspection);
            }
        }
    }

    async fn run_fleet_target(
        &self,
        parent_session_id: &str,
        fleet_id: &str,
        index: usize,
        target: AgentFleetTargetRequest,
        cancellation: CancellationToken,
    ) -> Result<(), String> {
        let mut failed = None;
        for role in [
            AgentSubagentRole::Explorer,
            AgentSubagentRole::Operator,
            AgentSubagentRole::Verifier,
            AgentSubagentRole::Reviewer,
        ] {
            let child = {
                let mut fleets = self
                    .fleets
                    .lock()
                    .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
                let fleet = fleets.get_mut(fleet_id).expect("Fleet remains registered");
                if fleet.status == "aborted"
                    || (fleet.status == "paused" && role == AgentSubagentRole::Explorer)
                    || (fleet.status == "failed" && role == AgentSubagentRole::Explorer)
                {
                    return Ok(());
                }
                if fleet.status == "failed" && role == AgentSubagentRole::Operator {
                    let mut updated = fleet.clone();
                    updated.targets[index].state = "planned".into();
                    updated.targets[index].recovery = Some(
                        "Stopped before Operator because Fleet exceeded failure threshold".into(),
                    );
                    self.persist_fleet(&updated)?;
                    *fleet = updated;
                    return Ok(());
                }
                if cancellation.is_cancelled() {
                    let mut updated = fleet.clone();
                    updated.status = "paused".into();
                    self.persist_fleet(&updated)?;
                    *fleet = updated;
                    return Ok(());
                }
                self.dispatch_fleet_child(fleet, index, role)?
            };
            let settlement = self
                .settle_fleet_child(parent_session_id, fleet_id, &child, cancellation.clone())
                .await;
            let mut fleets = self
                .fleets
                .lock()
                .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
            let fleet = fleets.get_mut(fleet_id).expect("Fleet remains registered");
            if fleet.status == "aborted" {
                return Ok(());
            }
            let settlement = settlement?;
            if settlement.status != AgentSessionStatus::Completed {
                failed = Some(format!(
                    "{:?} child settled as {:?}",
                    role, settlement.status
                ));
                break;
            }
            if role == AgentSubagentRole::Verifier {
                let evidence_seq = self.sessions.read_events(&child, |events| {
                    fleet_verification_evidence(events, &target.target_id)
                })?;
                let Some(evidence_seq) = evidence_seq else {
                    failed =
                        Some("Verifier did not record a passing check with native evidence".into());
                    break;
                };
                let evidence_id = format!("fleet-verifier-{}", Uuid::new_v4().simple());
                self.sessions.append(
                    parent_session_id,
                    None,
                    None,
                    AgentSessionEventPayload::TaskEvidence {
                        evidence_id: evidence_id.clone(),
                        kind: "independent-fleet-verification".into(),
                        summary: format!(
                            "Verifier Session {child} passed a check for target {} using committed tool result at sequence {evidence_seq}",
                            target.target_id
                        ),
                    },
                )?;
                fleet.targets[index].evidence_refs.push(evidence_id);
            }
            if role == AgentSubagentRole::Reviewer {
                let review = self.sessions.read_events(&child, fleet_review_report)?;
                match review {
                    Ok(report) if report.verdict == AgentReviewVerdict::Approve => {
                        let evidence_id = format!("fleet-reviewer-{}", Uuid::new_v4().simple());
                        self.sessions.append(
                            parent_session_id,
                            None,
                            None,
                            AgentSessionEventPayload::TaskEvidence {
                                evidence_id: evidence_id.clone(),
                                kind: "independent-fleet-review".into(),
                                summary: format!(
                                    "Reviewer Session {child} approved target {} after checking {} evidence item(s)",
                                    target.target_id,
                                    report.evidence_checked.len()
                                ),
                            },
                        )?;
                        fleet.targets[index].evidence_refs.push(evidence_id);
                    }
                    Ok(report) if report.verdict == AgentReviewVerdict::Block => {
                        let issues = report
                            .blocking_issues
                            .iter()
                            .map(AgentReviewBlockingIssue::summary_text)
                            .collect::<Vec<_>>()
                            .join("; ");
                        failed = Some(format!(
                            "Reviewer blocked target {}: {issues}",
                            target.target_id
                        ));
                        break;
                    }
                    Ok(_) => {
                        failed = Some(format!(
                            "Reviewer requested more evidence for target {} before approval",
                            target.target_id
                        ));
                        break;
                    }
                    Err(reason) => {
                        failed = Some(format!(
                            "Reviewer did not return a valid structured review contract: {reason}"
                        ));
                        break;
                    }
                }
            }
        }
        let mut fleets = self
            .fleets
            .lock()
            .map_err(|_| "Fleet coordinator is unavailable".to_string())?;
        let fleet = fleets.get_mut(fleet_id).expect("Fleet remains registered");
        if fleet.status == "aborted" {
            return Ok(());
        }
        let mut updated = fleet.clone();
        if let Some(reason) = failed {
            updated.failures = updated.failures.saturating_add(1);
            updated.targets[index].state = "failed".into();
            updated.targets[index].recovery = Some(reason);
            if updated.failures > updated.failure_threshold {
                updated.status = "failed".into();
            }
        } else {
            updated.targets[index].state = "completed".into();
        }
        self.persist_fleet(&updated)?;
        *fleet = updated;
        Ok(())
    }

    // Keep the abort check, durable child registration and wake under the same
    // Fleet lock. Abort either prevents the wake or sees the child to cancel.
    fn dispatch_fleet_child(
        &self,
        fleet: &mut FleetRuntime,
        index: usize,
        role: AgentSubagentRole,
    ) -> Result<String, String> {
        let child = self.create_fleet_child(fleet, &fleet.targets[index].request, role)?;
        fleet.current_wave = fleet.targets[index].wave;
        fleet.targets[index].child_session_ids.push(child.clone());
        fleet.targets[index].state = match role {
            AgentSubagentRole::Explorer => "exploring",
            AgentSubagentRole::Operator => "operating",
            AgentSubagentRole::Verifier => "verifying",
            AgentSubagentRole::Reviewer => "reviewing",
            _ => unreachable!(),
        }
        .into();
        self.persist_fleet(fleet)?;
        self.wake(&child)?;
        Ok(child)
    }

    async fn settle_fleet_child(
        &self,
        parent_session_id: &str,
        fleet_id: &str,
        child_session_id: &str,
        cancellation: CancellationToken,
    ) -> Result<AgentSessionSnapshot, String> {
        let outcome = async {
            let settlement = self
                .await_settlement(child_session_id, cancellation.clone())
                .await?;
            let mut snapshot = settlement.snapshot;
            if snapshot.status == AgentSessionStatus::Idle {
                let incomplete = last_turn_incomplete(&self.sessions.all_events(child_session_id)?);
                snapshot = self.sessions.terminate(
                    child_session_id,
                    if incomplete {
                        AgentSessionStatus::Failed
                    } else {
                        AgentSessionStatus::Completed
                    },
                    if incomplete {
                        "fleetRolePlanIncomplete"
                    } else {
                        "fleetRoleTurnCompleted"
                    }
                    .into(),
                )?;
            }
            let subagent = snapshot
                .header
                .subagent
                .clone()
                .ok_or_else(|| "Fleet child lost subagent metadata".to_string())?;
            let events = self.sessions.all_events(child_session_id)?;
            let summary = settlement
                .timeout_reason
                .or_else(|| child_stop_reason(&events).map(str::to_string))
                .or_else(|| assistant_summary(&events))
                .unwrap_or_else(|| format!("Fleet child settled as {:?}", snapshot.status));
            let fleet_aborted = self
                .fleets
                .lock()
                .ok()
                .and_then(|fleets| fleets.get(fleet_id).map(|fleet| fleet.status == "aborted"))
                .unwrap_or(false);
            let parent_ended = self
                .sessions
                .snapshot(parent_session_id)
                .is_ok_and(|parent| parent.ended);
            if !fleet_aborted && !cancellation.is_cancelled() && !parent_ended {
                self.sessions.commit_subagent_settlement(
                    parent_session_id,
                    &subagent.descriptor_id,
                    &format!("settlement-{}", Uuid::new_v4().simple()),
                    child_session_id,
                    snapshot.status,
                    summary,
                    Vec::new(),
                    false,
                    None,
                )?;
            }
            Ok::<AgentSessionSnapshot, String>(snapshot)
        }
        .await;
        let cleanup = self.dispose_child_handle(child_session_id).await;
        match (outcome, cleanup) {
            (Ok(snapshot), Ok(())) => Ok(snapshot),
            (Err(error), _) => Err(error),
            (Ok(_), Err(error)) => Err(error),
        }
    }

    fn ensure_fleet_loaded(&self, parent_session_id: &str, fleet_id: &str) -> Result<(), String> {
        if self
            .fleets
            .lock()
            .map_err(|_| "Fleet coordinator is unavailable".to_string())?
            .contains_key(fleet_id)
        {
            return Ok(());
        }
        let fleet = self
            .sessions
            .all_events(parent_session_id)?
            .iter()
            .rev()
            .find_map(|event| match &event.payload {
                AgentSessionEventPayload::TaskState {
                    fleet: Some(state), ..
                } if state.fleet_id.as_deref() == Some(fleet_id) => Some(state.clone()),
                _ => None,
            })
            .ok_or_else(|| "Fleet was not found in the durable Session log".to_string())?;
        let canary_size = fleet
            .canary_size
            .ok_or_else(|| "Fleet log is missing canary policy".to_string())?;
        let wave_size = fleet
            .wave_size
            .ok_or_else(|| "Fleet log is missing wave policy".to_string())?;
        let failure_threshold = fleet
            .failure_threshold
            .ok_or_else(|| "Fleet log is missing failure policy".to_string())?;
        let targets = fleet
            .targets
            .into_iter()
            .map(|target| FleetTargetRuntime {
                request: AgentFleetTargetRequest {
                    target_id: target.target_id,
                    goal: target.goal,
                },
                task_id: target.task_id,
                wave: target.wave,
                state: target.state,
                child_session_ids: target.child_session_ids,
                evidence_refs: target.evidence_refs,
                recovery: target.recovery,
            })
            .collect::<Vec<_>>();
        let restored = FleetRuntime {
            fleet_id: fleet_id.into(),
            parent_session_id: parent_session_id.into(),
            status: fleet.status.unwrap_or_else(|| "paused".into()),
            canary_size,
            wave_size,
            failure_threshold,
            failures: fleet.failures.unwrap_or(0),
            current_wave: fleet.wave,
            total_waves: fleet.total_waves,
            budget: fleet.budget,
            targets,
            runner: Default::default(),
        };
        self.fleets
            .lock()
            .map_err(|_| "Fleet coordinator is unavailable".to_string())?
            .entry(fleet_id.into())
            .or_insert(restored);
        Ok(())
    }

    fn create_fleet_child(
        &self,
        fleet: &FleetRuntime,
        target: &AgentFleetTargetRequest,
        role: AgentSubagentRole,
    ) -> Result<String, String> {
        self.create_child(
            &fleet.parent_session_id,
            fleet_role_goal(role, &target.goal),
            role,
            "safePrefix",
            vec![target.target_id.clone()],
            fleet.budget.clone().unwrap_or_else(fleet_role_budget),
            false,
        )
    }

    async fn spawn_child(
        &self,
        parent_session_id: &str,
        goal: String,
        role: AgentSubagentRole,
        inheritance_mode: &str,
        target_ids: Vec<String>,
        budget: AgentSubagentBudget,
        continuable: bool,
    ) -> Result<String, String> {
        let child = self.create_child(
            parent_session_id,
            goal,
            role,
            inheritance_mode,
            target_ids,
            budget,
            continuable,
        )?;
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        if std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_SCENARIO").as_deref() == Ok("delegation")
            && self
                .sessions
                .snapshot(&child)?
                .header
                .subagent
                .is_some_and(|metadata| metadata.provider.is_none())
        {
            return Ok(child);
        }
        self.wake(&child)?;
        Ok(child)
    }

    pub(super) fn create_child(
        &self,
        parent_session_id: &str,
        goal: String,
        role: AgentSubagentRole,
        inheritance_mode: &str,
        target_ids: Vec<String>,
        mut budget: AgentSubagentBudget,
        continuable: bool,
    ) -> Result<String, String> {
        if goal.trim().is_empty() {
            return Err("subagent goal cannot be empty".into());
        }
        let parent = self.sessions.snapshot(parent_session_id)?;
        if parent.ended || parent.status.is_terminal() {
            return Err("terminal parent Agent Session cannot spawn a child".into());
        }
        if parent.header.permission_mode == Some(super::AgentSessionPermissionMode::Plan) {
            return Err("Plan mode Agent Session cannot spawn subagents".into());
        }
        if parent.header.subagent.is_none() {
            if let Some(scope) = &parent.header.capability_scope {
                let spawn_tool = if continuable {
                    "spawn_continuable_agent"
                } else {
                    "spawn_one_shot_agent"
                };
                if !scope.tool_names.iter().any(|name| name == spawn_tool) {
                    return Err(format!(
                        "capabilityDenied: {spawn_tool} exceeds the parent Agent's delegated scope"
                    ));
                }
            }
        }
        if target_ids.is_empty() {
            return Err("subagent target scope cannot be empty".into());
        }
        if continuable {
            budget
                .max_steps_per_turn
                .get_or_insert(DEFAULT_CONTINUABLE_MAX_STEPS_PER_TURN);
        } else {
            budget.max_turns = 1;
            budget
                .max_steps_per_turn
                .get_or_insert(DEFAULT_ONE_SHOT_MAX_STEPS_PER_TURN);
        }
        let parent_entry = self
            .agents
            .get(parent_session_id)?
            .ok_or_else(|| "parent Agent Session is not resident".to_string())?;
        let depth = parent
            .header
            .subagent
            .as_ref()
            .map_or(1, |subagent| subagent.depth.saturating_add(1));
        if depth > 16 {
            return Err("subagent nesting depth exceeds the native limit".into());
        }
        const MAX_CONCURRENT_SUBAGENTS: usize = 16;
        let active_children = self
            .handles
            .lock()
            .map_err(|_| "subagent handle registry is unavailable".to_string())?
            .len();
        if active_children >= MAX_CONCURRENT_SUBAGENTS {
            return Err(format!(
                "concurrent subagent limit ({MAX_CONCURRENT_SUBAGENTS}) reached; wait for an active child to settle before spawning another"
            ));
        }
        let capability_scope = delegated_scope(&parent, role, &target_ids)?;
        let target_scope = target_ids
            .iter()
            .map(|target_id| {
                parent
                    .header
                    .delegated_target(target_id)
                    .cloned()
                    .ok_or("delegated target is not frozen in the parent Session")
            })
            .collect::<Result<Vec<_>, _>>()?;
        let inheritance = match inheritance_mode {
            "blank" => AgentSubagentInheritance::Blank,
            "safePrefix" => AgentSubagentInheritance::SafePrefix {
                parent_through_seq: self.sessions.safe_inheritance_boundary(parent_session_id)?,
            },
            _ => return Err("subagent inheritanceMode is invalid".into()),
        };
        let descriptor_id = format!("descriptor-{}", Uuid::new_v4().simple());
        let child_session_id = format!("session-{}", Uuid::new_v4().simple());
        let child_task_id = format!("task-{}", Uuid::new_v4().simple());
        #[cfg(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        ))]
        let without_model = std::env::var("SHELLSPAN_ACCEPTANCE_SUBMISSION_SCENARIO").as_deref()
            == Ok("delegation")
            && parent_session_id.starts_with("phase3-submission-");
        #[cfg(not(all(
            feature = "native-input-acceptance",
            debug_assertions,
            target_os = "macos",
            target_arch = "aarch64"
        )))]
        let without_model = false;
        let parent_model = if without_model {
            if parent_entry.model().err().as_deref() != Some("MODEL_SELECTION_REQUIRED") {
                return Err("ACCEPTANCE_NO_MODEL_PARENT_REQUIRED".into());
            }
            None
        } else {
            Some(parent_entry.model()?)
        };
        let tiered_utility_model = if !without_model
            && matches!(
                role,
                AgentSubagentRole::Explorer | AgentSubagentRole::Diagnostician
            ) {
            parent_entry.prepare_utility_model().ok()
        } else {
            None
        };
        let (child_model, provider) = if let Some(utility) = tiered_utility_model {
            let mut descriptor = provider_descriptor(&utility.provider);
            descriptor.route_revision = utility.route.revision.into();
            (
                Some(super::AgentModelSelection {
                    provider: utility.provider,
                    adapter: utility.adapter,
                }),
                Some(descriptor),
            )
        } else if let Some(model) = parent_model {
            let mut descriptor = provider_descriptor(&model.provider);
            descriptor.route_revision = parent_entry.prepare_model()?.route.revision.into();
            (Some(model), Some(descriptor))
        } else {
            (None, None)
        };
        let metadata = AgentSubagentSession {
            descriptor_id: descriptor_id.clone(),
            parent_task_id: parent.header.task_id.clone(),
            role,
            continuable,
            depth,
            inheritance: inheritance.clone(),
            capability_scope: capability_scope.clone(),
            target_scope: target_scope.clone(),
            budget: budget.clone(),
            provider,
        };
        let request = CreateAgentSessionRequest {
            session_id: child_session_id.clone(),
            task_id: child_task_id,
            goal: goal.clone(),
            parent_session_id: Some(parent_session_id.into()),
            continued_from_session_id: None,
            target: target_scope.first().cloned(),
            permission_mode: parent.header.permission_mode,
            execution_surface: parent.header.execution_surface,
            success_criteria: parent.header.success_criteria.clone(),
            capability_scope: Some(capability_scope.clone()),
            subagent: Some(metadata),
        };
        let mut handles = self
            .handles
            .lock()
            .map_err(|_| "subagent handle registry is unavailable".to_string())?;
        if handles.len() >= MAX_CONCURRENT_SUBAGENTS {
            return Err(format!(
                "concurrent subagent limit ({MAX_CONCURRENT_SUBAGENTS}) reached; wait for an active child to settle before spawning another"
            ));
        }
        // Stop closes this same gate before enumerating children. Publish the
        // descriptor and register the live handle together under admission.
        parent_entry
            .with_input_admission(|| {
                self.sessions.create_child_with_descriptor(
                    parent_session_id,
                    request,
                    AgentSessionEventPayload::SubagentDescriptor {
                        descriptor_id,
                        child_session_id: child_session_id.clone(),
                        parent_session_id: parent_session_id.into(),
                        parent_task_id: parent.header.task_id,
                        role,
                        continuable,
                        depth,
                        inheritance,
                        capability_scope,
                        target_scope,
                        budget,
                    },
                )?;
                let handle = Arc::new(match child_model {
                    Some(child_model) => self.agents.attach(
                        self.sessions.clone(),
                        child_session_id.clone(),
                        child_model.provider.clone(),
                        Arc::clone(&child_model.adapter),
                    )?,
                    #[cfg(all(
                        feature = "native-input-acceptance",
                        debug_assertions,
                        target_os = "macos",
                        target_arch = "aarch64"
                    ))]
                    None => self
                        .agents
                        .attach_without_model(self.sessions.clone(), child_session_id.clone())?,
                    #[cfg(not(all(
                        feature = "native-input-acceptance",
                        debug_assertions,
                        target_os = "macos",
                        target_arch = "aarch64"
                    )))]
                    None => return Err("MODEL_SELECTION_REQUIRED".into()),
                });
                *handle
                    .entry()
                    .model_registry
                    .lock()
                    .map_err(|_| "MODEL_REGISTRY_UNAVAILABLE")? = Some(self.models.clone());
                self.agents.set_owner(&handle.entry(), &parent_entry)?;
                handles.insert(child_session_id.clone(), handle);
                if let Err(error) = self.sessions.enqueue(
                    &child_session_id,
                    AgentInboxLane::NextTurn,
                    AgentInboxMessage {
                        images: Vec::new(),
                        message_id: format!("delegation-{}", Uuid::new_v4().simple()),
                        client_submission_id: None,
                        content: role_prompt(role, &goal),
                        source: AgentMessageSource::session_reference(parent_session_id.into()),
                        terminal_context: None,
                    },
                ) {
                    if let Some(removed) = handles.remove(&child_session_id) {
                        let _ = removed.entry().stop_admission();
                        removed.entry().cancel();
                    }
                    let _ = self.agents.detach(&child_session_id);
                    let _ = self.sessions.cancel(&child_session_id);
                    return Err(error);
                }
                Ok(child_session_id)
            })?
            .ok_or_else(|| "parent Agent Session is stopping".into())
    }

    pub(crate) async fn retry_child(
        &self,
        request: AgentChildRetryRequest,
    ) -> Result<AgentSessionSnapshot, String> {
        let _gate = self.recovery_gate.lock().await;
        self.ensure_owned_child(&request.parent_session_id, &request.child_session_id)?;
        if self
            .sessions
            .validate_child_retry(&request, self.driver_config.max_turns_per_session)?
        {
            return self.sessions.snapshot(&request.child_session_id);
        }
        let cancelled = self.cancelled_children.lock().map_err(|_| "child cancellation registry is unavailable")?
            .contains(&request.child_session_id)
            || self.sessions.read_events(&request.parent_session_id, |events| events.iter().any(|event| {
                matches!(&event.payload, AgentSessionEventPayload::SubagentDetached { child_session_id, reason, .. }
                    if child_session_id == &request.child_session_id && reason == "cancelCascade")
            }))?;
        if cancelled {
            return Err("CHILD_RETRY_UNAVAILABLE: respect the cancellation of this child".into());
        }
        let parent = self.sessions.snapshot(&request.parent_session_id)?;
        if parent.ended || parent.archived {
            return Err("CHILD_RETRY_UNAVAILABLE: the parent must be live and unarchived".into());
        }
        {
            let mut handles = self
                .handles
                .lock()
                .map_err(|_| "subagent handle registry is unavailable")?;
            let owner = self.ensure_resident(&request.parent_session_id, &mut handles)?;
            if !owner.is_admitting() || owner.cancellation().is_cancelled() {
                return Err("CHILD_RETRY_UNAVAILABLE: parent is stopping".into());
            }
        }
        // Resolve before committing so a missing credential/route leaves recovery available.
        let child = self.sessions.snapshot(&request.child_session_id)?;
        let model = child
            .header
            .subagent
            .as_ref()
            .ok_or("Session is not a subagent")?
            .provider
            .as_ref()
            .ok_or("MODEL_SELECTION_REQUIRED")?;
        let provider = self.models.restore_selection(model)?;
        self.models.resolve(provider, None)?;
        if child.ended {
            let handle = self
                .handles
                .lock()
                .map_err(|_| "subagent handle registry is unavailable")?
                .get(&request.child_session_id)
                .cloned();
            if let Some(handle) = handle {
                handle.entry().stop_admission()?;
                handle.entry().await_idle().await;
                self.tools.await_pending_executions(&handle.entry()).await?;
                handle.dispose().await?;
                self.handles
                    .lock()
                    .map_err(|_| "subagent handle registry is unavailable")?
                    .remove(&request.child_session_id);
            } else if self.agents.get(&request.child_session_id)?.is_some() {
                return Err("CHILD_RETRY_UNAVAILABLE: child is already stopping".into());
            }
        }
        self.sessions
            .retry_child_failure(&request, self.driver_config.max_turns_per_session)?;
        {
            let mut handles = self
                .handles
                .lock()
                .map_err(|_| "subagent handle registry is unavailable")?;
            self.ensure_resident(&request.child_session_id, &mut handles)?;
        }
        self.wake(&request.child_session_id)?;
        self.sessions.snapshot(&request.child_session_id)
    }

    async fn send_input(
        &self,
        parent_session_id: &str,
        child_session_id: &str,
        content: String,
        client_submission_id: Option<String>,
    ) -> Result<(), String> {
        let _gate = self.recovery_gate.lock().await;
        let child = self.ensure_owned_child(parent_session_id, child_session_id)?;
        let subagent = child
            .header
            .subagent
            .as_ref()
            .ok_or_else(|| "child Session lost subagent metadata".to_string())?;
        if !subagent.continuable {
            return Err("one-shot child Agent cannot accept continuation input".into());
        }
        let message = AgentInboxMessage {
            images: Vec::new(),
            message_id: client_submission_id
                .clone()
                .unwrap_or_else(|| format!("child-input-{}", Uuid::new_v4().simple())),
            client_submission_id: client_submission_id.clone(),
            content,
            source: if client_submission_id.is_some() {
                AgentMessageSource::user()
            } else {
                AgentMessageSource::session_reference(parent_session_id.into())
            },
            terminal_context: None,
        };
        if let Some(submission_id) = client_submission_id.as_deref() {
            if self
                .sessions
                .has_submission(child_session_id, submission_id)?
            {
                return self
                    .sessions
                    .enqueue(child_session_id, AgentInboxLane::NextTurn, message)
                    .map(|_| ());
            }
        }
        if child.ended || child.status.is_terminal() {
            return Err("terminal child Agent cannot be continued".into());
        }
        let events = self.sessions.all_events(child_session_id)?;
        if !child_has_remaining_budget(
            &subagent.budget,
            &events,
            self.driver_config.max_turns_per_session,
            super::driver::current_unix_ms()?,
        ) {
            return Err("subagentBudgetExhausted: cumulative child budget is exhausted; inspect its saved progress and report or take over the remaining work. Do not spawn a replacement to reset this budget.".into());
        }
        // Serialize cold attachment, admission and wake with idle release and
        // cancellation. Keep the handle reachable until suspension succeeds.
        let mut handles = self
            .handles
            .lock()
            .map_err(|_| "subagent handle registry is unavailable".to_string())?;
        let entry = self.ensure_resident(child_session_id, &mut handles)?;
        entry
            .with_input_admission(|| {
                self.sessions
                    .enqueue(child_session_id, AgentInboxLane::NextTurn, message)
            })?
            .ok_or("child Agent is stopping")?;
        self.wake(child_session_id)
    }

    pub(super) async fn lock_recovery(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.recovery_gate.lock().await
    }

    pub(super) fn require_open_fleet_for_child(&self, session_id: &str) -> Result<(), String> {
        let mut child = session_id.to_owned();
        while let Some(parent) = self.sessions.snapshot(&child)?.header.parent_session_id {
            let aborted = self.sessions.read_events(&parent, |events| {
                events.iter().any(|event| {
                    matches!(&event.payload, AgentSessionEventPayload::TaskState { fleet: Some(fleet), .. }
                        if fleet.status.as_deref() == Some("aborted")
                            && fleet.targets.iter().any(|target| target.child_session_ids.contains(&child)))
                })
            })?;
            if aborted {
                return Err("Cannot restore approval in an aborted Fleet".into());
            }
            child = parent;
        }
        Ok(())
    }

    pub(super) fn restore_approval_entry(
        &self,
        session_id: &str,
        restore: impl FnOnce(&Arc<AgentEntry>) -> Result<(), String>,
    ) -> Result<Arc<AgentEntry>, String> {
        if self
            .cancelled_children
            .lock()
            .map_err(|_| "child cancellation registry is unavailable")?
            .contains(session_id)
        {
            return Err("Agent Session is stopping".into());
        }
        let mut handles = self
            .handles
            .lock()
            .map_err(|_| "subagent handle registry is unavailable")?;
        let entry = self.ensure_resident(session_id, &mut handles)?;
        if let Err(error) = restore(&entry) {
            handles.remove(session_id);
            self.agents.detach(session_id)?;
            return Err(error);
        }
        Ok(entry)
    }

    fn ensure_resident(
        &self,
        child_session_id: &str,
        handles: &mut HashMap<String, Arc<AgentHandle>>,
    ) -> Result<Arc<AgentEntry>, String> {
        if let Some(entry) = self.agents.get(child_session_id)? {
            return Ok(entry);
        }
        let snapshot = self.sessions.snapshot(child_session_id)?;
        let subagent = snapshot
            .header
            .subagent
            .ok_or_else(|| "Session is not a subagent".to_string())?;
        let provider = self.models.restore_selection(
            subagent
                .provider
                .as_ref()
                .ok_or("MODEL_SELECTION_REQUIRED")?,
        )?;
        #[cfg(test)]
        let credentials = self
            .credentials
            .lock()
            .map_err(|_| "subagent credential resolver is unavailable".to_string())?
            .clone();
        #[cfg(not(test))]
        let api_key = None;
        #[cfg(test)]
        let api_key = if self.models.uses_route_store() {
            None
        } else {
            match credentials {
                Some(credentials) => api_key_for_provider(&credentials, &provider)?,
                None if provider.requires_api_key => {
                    return Err(
                        "cold child resume requires the configured credential resolver".into(),
                    )
                }
                None => None,
            }
        };
        let adapter = self.models.resolve(provider.clone(), api_key)?;
        let parent_id = snapshot
            .header
            .parent_session_id
            .as_deref()
            .ok_or("child owner missing")?;
        let parent = match self.agents.get(parent_id)? {
            Some(parent) => parent,
            None => self.ensure_resident(parent_id, handles)?,
        };
        if !parent.is_admitting() || parent.cancellation().is_cancelled() {
            return Err("child owner is stopping".into());
        }
        const MAX_CONCURRENT_SUBAGENTS: usize = 16;
        if handles.len() >= MAX_CONCURRENT_SUBAGENTS {
            return Err(format!(
                "concurrent subagent limit ({MAX_CONCURRENT_SUBAGENTS}) reached; wait for an active child to settle before spawning another"
            ));
        }
        let handle = Arc::new(self.agents.attach(
            self.sessions.clone(),
            child_session_id.into(),
            provider,
            adapter,
        )?);
        let entry = handle.entry();
        *entry
            .model_registry
            .lock()
            .map_err(|_| "MODEL_REGISTRY_UNAVAILABLE")? = Some(self.models.clone());
        self.agents.set_owner(&entry, &parent)?;
        handles.insert(child_session_id.into(), handle);
        Ok(entry)
    }

    fn ensure_owned_child(
        &self,
        parent_session_id: &str,
        child_session_id: &str,
    ) -> Result<AgentSessionSnapshot, String> {
        let child = self.sessions.snapshot(child_session_id)?;
        if child.header.parent_session_id.as_deref() != Some(parent_session_id) {
            return Err("parent Session does not own the requested child".into());
        }
        Ok(child)
    }

    fn ensure_owned_descendant(
        &self,
        ancestor_session_id: &str,
        child_session_id: &str,
    ) -> Result<AgentSessionSnapshot, String> {
        let child = self.sessions.snapshot(child_session_id)?;
        let mut cursor = child.header.parent_session_id.clone();
        let mut visited = HashSet::from([child_session_id.to_owned()]);
        while let Some(parent_id) = cursor {
            if parent_id == ancestor_session_id {
                return Ok(child);
            }
            if !visited.insert(parent_id.clone()) {
                break;
            }
            cursor = self
                .sessions
                .snapshot(&parent_id)
                .ok()
                .and_then(|snapshot| snapshot.header.parent_session_id);
        }
        Err("parent Session does not own the requested child".into())
    }

    fn inspect_child(
        &self,
        parent_session_id: &str,
        child_session_id: &str,
    ) -> Result<AgentChildInspection, String> {
        let snapshot = self.ensure_owned_descendant(parent_session_id, child_session_id)?;
        let events = self.sessions.all_events(child_session_id)?;
        let tool_calls = super::tool_pipeline::admitted_tool_calls(&events);
        let total_tokens = events
            .iter()
            .filter_map(|event| match event.payload {
                AgentSessionEventPayload::RequestUsage { usage, .. } => usage.total_tokens,
                _ => None,
            })
            .fold(0_u64, u64::saturating_add);
        Ok(AgentChildInspection {
            snapshot,
            resident: self.agents.get(child_session_id)?.is_some(),
            descendant_session_ids: self.descendants_postorder(child_session_id, |_| Ok(()))?,
            tool_calls,
            total_tokens,
            last_summary: assistant_summary(&events),
        })
    }

    async fn await_settlement(
        &self,
        child_session_id: &str,
        cancellation: CancellationToken,
    ) -> Result<ChildSettlement, String> {
        let entry = self
            .agents
            .get(child_session_id)?
            .ok_or_else(|| "child Agent is not resident".to_string())?;
        let timeout_ms = entry
            .subagent
            .as_ref()
            .map(|subagent| subagent.budget.timeout_ms)
            .unwrap_or(60_000);
        let wait = async {
            // Subscribe before inspecting the durable state so a driver release
            // between the check and the await cannot be missed.
            let mut changes = entry.subscribe_changes();
            loop {
                let snapshot = self.sessions.snapshot(child_session_id)?;
                if !entry.is_driver_active()
                    && (snapshot.ended
                        || snapshot.status.is_terminal()
                        || (snapshot.status == AgentSessionStatus::Idle
                            && !self.sessions.has_ready_input(child_session_id)?))
                {
                    return Ok::<_, String>(snapshot);
                }
                changes
                    .changed()
                    .await
                    .map_err(|_| "child Agent state channel closed")?;
            }
        };
        let created = self
            .sessions
            .snapshot(child_session_id)?
            .header
            .created_at_unix_ms;
        let remaining_ms =
            timeout_ms.saturating_sub(super::driver::current_unix_ms()?.saturating_sub(created));
        match wait_for_child(wait, &cancellation, remaining_ms).await {
            ChildWaitOutcome::Settled(snapshot) => Ok(ChildSettlement {
                snapshot: snapshot?,
                timeout_reason: None,
            }),
            ChildWaitOutcome::Cancelled => {
                self.cancel_tree(child_session_id).await?;
                Ok(ChildSettlement {
                    snapshot: self.sessions.snapshot(child_session_id)?,
                    timeout_reason: None,
                })
            }
            ChildWaitOutcome::TimedOut => {
                self.cancel_tree(child_session_id).await?;
                Ok(ChildSettlement {
                    snapshot: self.sessions.snapshot(child_session_id)?,
                    timeout_reason: (!cancellation.is_cancelled())
                        .then(|| format!("subagentTimeout: child exceeded {timeout_ms} ms")),
                })
            }
        }
    }

    pub(super) fn wake(&self, session_id: &str) -> Result<(), String> {
        let Some(entry) = self.agents.get(session_id)? else {
            return Ok(());
        };
        self.wake_entry(entry)
    }

    pub(super) fn wake_after_approval(&self, entry: Arc<AgentEntry>) -> Result<(), String> {
        if !entry.is_driver_active() {
            return self.wake_entry(entry);
        }
        // A decision can finish before the waiting driver releases its lease.
        // Keep the wake pending until that release without blocking the IPC.
        let manager = self.clone();
        tauri::async_runtime::spawn(async move {
            let cancellation = entry.cancellation();
            tokio::select! {
                _ = cancellation.cancelled() => return,
                _ = entry.await_idle() => {}
            }
            if entry.phase().ok() == Some(AgentLifecyclePhase::Running) {
                if let Err(error) = manager.wake_entry(entry) {
                    log::warn!(
                        "Failed to wake child Agent after approval: {}",
                        crate::redaction::redact_sensitive_text(&error)
                    );
                }
            }
        });
        Ok(())
    }

    fn wake_entry(&self, entry: Arc<AgentEntry>) -> Result<(), String> {
        if !entry.try_acquire_driver()? {
            return Ok(());
        }
        super::driver::spawn_driver_loop(
            self.sessions.clone(),
            entry,
            self.hooks.clone(),
            self.tools.clone(),
            self.compactions.clone(),
            self.driver_config,
        );
        Ok(())
    }

    fn descendants_postorder(
        &self,
        session_id: &str,
        before_visit: impl Fn(&str) -> Result<(), String>,
    ) -> Result<Vec<String>, String> {
        fn visit(
            sessions: &AgentSessionStore,
            session_id: &str,
            before_visit: &impl Fn(&str) -> Result<(), String>,
            visited: &mut HashSet<String>,
            output: &mut Vec<String>,
        ) -> Result<(), String> {
            before_visit(session_id)?;
            for child in sessions.child_session_ids(session_id)? {
                if visited.insert(child.clone()) {
                    visit(sessions, &child, before_visit, visited, output)?;
                    output.push(child);
                }
            }
            Ok(())
        }
        let mut output = Vec::new();
        visit(
            &self.sessions,
            session_id,
            &before_visit,
            &mut HashSet::from([session_id.to_owned()]),
            &mut output,
        )?;
        Ok(output)
    }

    pub(super) fn forget_session(&self, session_id: &str) {
        if let Ok(mut cancelled) = self.cancelled_children.lock() {
            cancelled.remove(session_id);
        }
        if let Ok(mut fleets) = self.fleets.lock() {
            fleets.retain(|_, existing| {
                existing.parent_session_id != session_id
                    || matches!(existing.status.as_str(), "running")
            });
        }
    }

    async fn cancel_tree(&self, child_session_id: &str) -> Result<(), String> {
        self.cancel_subtree(child_session_id, true).await
    }

    async fn cancel_subtree(&self, root: &str, include_root: bool) -> Result<(), String> {
        let order = {
            let _gate = self.recovery_gate.lock().await;
            // Fence each live parent before reading its children, including
            // intermediate nodes whose own teardown has not started yet.
            let mut order = self.descendants_postorder(root, |id| {
                if let Some(entry) = self.agents.get(id)? {
                    entry.stop_admission()?;
                }
                Ok(())
            })?;
            if include_root {
                order.push(root.into());
            }
            self.cancelled_children
                .lock()
                .map_err(|_| "child cancellation registry is unavailable")?
                .extend(order.iter().cloned());
            order
        };
        // Native processes can outlive their tool calls. Send cancellation to
        // every resident task before waiting for any driver's settlement.
        let native_stops = order
            .iter()
            .map(String::as_str)
            .chain(std::iter::once(root).filter(|_| !include_root))
            .map(|session_id| async move {
                if self.agents.get(session_id)?.is_none() {
                    return Ok(());
                }
                let tools = self.tools.clone();
                let session_id = session_id.to_owned();
                tokio::task::spawn_blocking(move || tools.cancel_native_task(&session_id))
                    .await
                    .map_err(|error| format!("Agent native cancellation worker failed: {error}"))?
            });
        let mut native_results = futures_util::future::join_all(native_stops).await;
        let mut errors = Vec::new();
        if !include_root {
            if let Some(Err(error)) = native_results.pop() {
                errors.push(format!("{root}: {error}"));
            }
        }
        for (session_id, native_result) in order.into_iter().zip(native_results) {
            if let Err(error) = self
                .finish_cancelled_child(&session_id, native_result)
                .await
            {
                errors.push(format!("{session_id}: {error}"));
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("\n"))
        }
    }

    async fn finish_cancelled_child(
        &self,
        session_id: &str,
        native_result: Result<(), String>,
    ) -> Result<(), String> {
        let handle = {
            let _gate = self.recovery_gate.lock().await;
            let handles = self
                .handles
                .lock()
                .map_err(|_| "subagent handle registry is unavailable".to_string())?;
            let handle = handles.get(session_id).cloned();
            if handle.is_none() {
                // Fence cold attachment until cancellation is durable too.
                let snapshot = self.sessions.snapshot(session_id)?;
                if !snapshot.ended {
                    self.sessions.cancel(session_id)?;
                }
            }
            handle
        };
        if let Some(handle) = handle {
            // Always cancel the entry's token so in-flight model streams stop
            // immediately even if native cancellation fails and leaves the
            // handle reachable for retry.
            handle.entry().cancel();
            self.tools.cancel_session_interactions(&handle.entry())?;
            native_result?;
            self.tools.await_pending_executions(&handle.entry()).await?;
            handle.dispose().await?;
            self.handles
                .lock()
                .map_err(|_| "subagent handle registry is unavailable".to_string())?
                .remove(session_id);
        } else {
            native_result?;
        }
        let header = self.sessions.snapshot(session_id)?.header;
        if let Some(parent_session_id) = header.parent_session_id {
            let descriptor_id = header
                .subagent
                .map(|subagent| subagent.descriptor_id)
                .unwrap_or_else(|| "detached".into());
            let parent = self.sessions.snapshot(&parent_session_id)?;
            if !parent.ended {
                self.sessions.append(
                    &parent_session_id,
                    None,
                    None,
                    AgentSessionEventPayload::SubagentDetached {
                        descriptor_id,
                        child_session_id: session_id.to_owned(),
                        reason: "cancelCascade".into(),
                    },
                )?;
            }
        }
        Ok(())
    }

    async fn release_continuable(&self, child_session_id: &str) -> Result<(), String> {
        let grandchildren = self.sessions.child_session_ids(child_session_id)?;
        let mut handles = self
            .handles
            .lock()
            .map_err(|_| "subagent handle registry is unavailable".to_string())?;
        let has_active_grandchild = grandchildren.iter().any(|grandchild_id| {
            handles.contains_key(grandchild_id)
                || self
                    .sessions
                    .snapshot(grandchild_id)
                    .is_ok_and(|snapshot| !snapshot.ended && !snapshot.status.is_terminal())
        });
        if has_active_grandchild {
            return Ok(());
        }
        if let Some(handle) = handles.get(child_session_id) {
            if !handle.try_suspend()? {
                return Ok(());
            }
            handles.remove(child_session_id);
            let child = self.sessions.snapshot(child_session_id)?;
            if let (Some(parent), Some(subagent)) =
                (child.header.parent_session_id, child.header.subagent)
            {
                self.sessions.append(
                    &parent,
                    None,
                    None,
                    AgentSessionEventPayload::SubagentDetached {
                        descriptor_id: subagent.descriptor_id,
                        child_session_id: child_session_id.into(),
                        reason: "idleContinuableReleased".into(),
                    },
                )?;
            }
        }
        Ok(())
    }

    async fn dispose_child_handle(&self, child_session_id: &str) -> Result<(), String> {
        let handle = self
            .handles
            .lock()
            .map_err(|_| "subagent handle registry is unavailable".to_string())?
            .remove(child_session_id);
        if let Some(handle) = handle {
            handle.dispose().await?;
        }
        Ok(())
    }

    async fn release_or_dispose_child(
        &self,
        child_session_id: &str,
        continuable: bool,
    ) -> Result<(), String> {
        let can_suspend = continuable
            && self
                .sessions
                .snapshot(child_session_id)
                .is_ok_and(|snapshot| {
                    !snapshot.ended && snapshot.status == AgentSessionStatus::Idle
                });
        if can_suspend {
            self.release_continuable(child_session_id).await
        } else {
            self.dispose_child_handle(child_session_id).await
        }
    }

    async fn settle_spawn(
        &self,
        request: &OrchestrationToolRequest,
        child_session_id: &str,
        continuable: bool,
        cancellation: CancellationToken,
    ) -> Result<OrchestrationToolResult, String> {
        let child = self.await_settlement(child_session_id, cancellation).await;
        let settlement = match child {
            Ok(snapshot) => snapshot,
            Err(error) => {
                let _ = self
                    .release_or_dispose_child(child_session_id, continuable)
                    .await;
                return Ok(OrchestrationToolResult {
                    status: AgentToolResultStatus::Failed,
                    summary: error,
                    data: Some(json!({ "childSessionId": child_session_id })),
                    evidence_refs: Vec::new(),
                    result_committed: false,
                });
            }
        };
        let timeout_reason = settlement.timeout_reason;
        let mut snapshot = settlement.snapshot;
        let incomplete = last_turn_incomplete(&self.sessions.all_events(child_session_id)?);
        if !continuable && snapshot.status == AgentSessionStatus::Idle {
            snapshot = self.sessions.terminate(
                child_session_id,
                if incomplete {
                    AgentSessionStatus::Failed
                } else {
                    AgentSessionStatus::Completed
                },
                if incomplete {
                    "oneShotPlanIncomplete"
                } else {
                    "oneShotTurnCompleted"
                }
                .into(),
            )?;
        }
        let events = self.sessions.all_events(child_session_id)?;
        let mut summary = assistant_summary(&events)
            .unwrap_or_else(|| format!("Child Agent settled with status {:?}", snapshot.status));
        let stop_reason = timeout_reason
            .as_deref()
            .or_else(|| child_stop_reason(&events));
        if let Some(reason) = stop_reason {
            let report = events
                .iter()
                .rev()
                .find_map(|event| match &event.payload {
                    AgentSessionEventPayload::AssistantMessage { content, .. } => {
                        let text = super::assistant_content_text(content);
                        (!text.trim().is_empty()).then_some(text)
                    }
                    _ => None,
                })
                .unwrap_or_else(|| "No final report; inspect saved tool results and plan.".into());
            summary = format!("Partial child result: {reason}. Progress is saved; this is not task completion. Latest report: {report}");
        }
        let tool_status = if timeout_reason.is_some() {
            AgentToolResultStatus::TimedOut
        } else {
            match snapshot.status {
                AgentSessionStatus::Idle if incomplete => AgentToolResultStatus::Failed,
                AgentSessionStatus::Idle | AgentSessionStatus::Completed => {
                    AgentToolResultStatus::Completed
                }
                AgentSessionStatus::Cancelled => AgentToolResultStatus::Cancelled,
                AgentSessionStatus::Failed => AgentToolResultStatus::Failed,
                AgentSessionStatus::Running | AgentSessionStatus::Waiting => {
                    AgentToolResultStatus::Failed
                }
            }
        };
        let subagent = snapshot
            .header
            .subagent
            .clone()
            .ok_or_else(|| "child Session lost subagent metadata".to_string())?;
        let can_continue = continuable
            && timeout_reason.is_none()
            && snapshot.status == AgentSessionStatus::Idle
            && !snapshot.ended
            && child_has_remaining_budget(
                &subagent.budget,
                &events,
                self.driver_config.max_turns_per_session,
                super::driver::current_unix_ms()?,
            );
        let data = child_handoff_data(
            &snapshot,
            &events,
            can_continue,
            super::driver::current_unix_ms()?,
            timeout_reason.as_deref(),
        )?;
        let parent_closing = self
            .agents
            .get(&request.parent_session_id)?
            .is_some_and(|entry| {
                matches!(
                    entry.phase(),
                    Ok(AgentLifecyclePhase::Stopping | AgentLifecyclePhase::Disposed)
                )
            });
        let commit_result = self.sessions.commit_subagent_settlement(
            &request.parent_session_id,
            &subagent.descriptor_id,
            &format!("settlement-{}", Uuid::new_v4().simple()),
            child_session_id,
            snapshot.status,
            summary.clone(),
            Vec::new(),
            parent_closing,
            Some(AgentSubagentToolSettlement {
                turn_id: request.turn_id.clone(),
                step_id: request.step_id.clone(),
                call_id: request.call.call_id.clone(),
                name: request.call.name.clone(),
                status: tool_status,
                data: Some(data.clone()),
            }),
        );
        let cleanup_result = self
            .release_or_dispose_child(child_session_id, continuable)
            .await;
        commit_result?;
        cleanup_result?;
        Ok(OrchestrationToolResult {
            status: tool_status,
            summary,
            data: Some(data),
            evidence_refs: Vec::new(),
            result_committed: true,
        })
    }
}

#[async_trait]
impl OrchestrationToolRuntime for SubAgentManager {
    async fn execute(
        &self,
        request: OrchestrationToolRequest,
        cancellation: CancellationToken,
    ) -> Result<OrchestrationToolResult, String> {
        match request.call.name.as_str() {
            "spawn_one_shot_agent" | "spawn_continuable_agent" => {
                let arguments: SpawnArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid subagent spawn arguments: {error}"))?;
                let continuable = request.call.name == "spawn_continuable_agent";
                let parent = self.sessions.snapshot(&request.parent_session_id)?;
                let scope = delegated_scope(&parent, arguments.role, &arguments.target_ids)?;
                let mut child_header = parent.header.clone();
                child_header.target = arguments
                    .target_ids
                    .first()
                    .and_then(|id| parent.header.delegated_target(id))
                    .cloned();
                validate_required_tools(&child_header, &scope, &arguments.required_tools)?;
                let child_session_id = self
                    .spawn_child(
                        &request.parent_session_id,
                        arguments.goal,
                        arguments.role,
                        &arguments.inheritance_mode,
                        arguments.target_ids,
                        arguments.budget.unwrap_or_else(default_subagent_budget),
                        continuable,
                    )
                    .await?;
                self.settle_spawn(&request, &child_session_id, continuable, cancellation)
                    .await
            }
            "retry_child_agent" => {
                let arguments: ChildRetryArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid child recovery arguments: {error}"))?;
                self.retry_child(AgentChildRetryRequest {
                    parent_session_id: request.parent_session_id.clone(),
                    child_session_id: arguments.child_session_id.clone(),
                    turn_id: arguments.turn_id,
                    content: arguments.content,
                })
                .await?;
                self.settle_spawn(&request, &arguments.child_session_id, true, cancellation)
                    .await
            }
            "send_child_input" => {
                let arguments: ChildInputArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid child input arguments: {error}"))?;
                self.send_input(
                    &request.parent_session_id,
                    &arguments.child_session_id,
                    arguments.content,
                    None,
                )
                .await?;
                self.settle_spawn(&request, &arguments.child_session_id, true, cancellation)
                    .await
            }
            "inspect_child_agent" => {
                let arguments: ChildArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid child inspection arguments: {error}"))?;
                let inspection =
                    self.inspect_child(&request.parent_session_id, &arguments.child_session_id)?;
                Ok(OrchestrationToolResult {
                    status: AgentToolResultStatus::Completed,
                    summary: format!(
                        "Child {} is {:?}",
                        arguments.child_session_id, inspection.snapshot.status
                    ),
                    data: Some(serde_json::to_value(inspection).map_err(|error| {
                        format!("failed to serialize child inspection: {error}")
                    })?),
                    evidence_refs: Vec::new(),
                    result_committed: false,
                })
            }
            "cancel_child_agent" => {
                let arguments: ChildArguments =
                    serde_json::from_value(request.call.arguments.clone()).map_err(|error| {
                        format!("invalid child cancellation arguments: {error}")
                    })?;
                self.ensure_owned_child(&request.parent_session_id, &arguments.child_session_id)?;
                self.cancel_tree(&arguments.child_session_id).await?;
                Ok(OrchestrationToolResult {
                    status: AgentToolResultStatus::Completed,
                    summary: format!(
                        "Cancelled child tree rooted at {}",
                        arguments.child_session_id
                    ),
                    data: Some(json!({ "childSessionId": arguments.child_session_id })),
                    evidence_refs: Vec::new(),
                    result_committed: false,
                })
            }
            "fleet_plan" => {
                let arguments: FleetPlanArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid Fleet plan arguments: {error}"))?;
                let inspection = self.create_fleet(
                    &request.parent_session_id,
                    arguments.targets,
                    arguments.canary_size,
                    arguments.wave_size,
                    arguments.failure_threshold,
                    arguments.budget,
                )?;
                Ok(fleet_tool_result("Fleet plan committed", inspection)?)
            }
            "fleet_start" | "fleet_resume" => {
                let arguments: FleetControlArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid Fleet control arguments: {error}"))?;
                let inspection = self
                    .run_fleet(
                        &request.parent_session_id,
                        &arguments.fleet_id,
                        cancellation,
                    )
                    .await?;
                Ok(fleet_tool_result("Fleet run settled", inspection)?)
            }
            "fleet_pause" => {
                let arguments: FleetControlArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid Fleet control arguments: {error}"))?;
                let inspection = self.set_fleet_status(
                    &request.parent_session_id,
                    &arguments.fleet_id,
                    "paused",
                )?;
                Ok(fleet_tool_result("Fleet paused", inspection)?)
            }
            "fleet_abort" => {
                let arguments: FleetControlArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid Fleet control arguments: {error}"))?;
                let inspection = self
                    .abort_fleet(AgentFleetControlRequest {
                        parent_session_id: request.parent_session_id,
                        fleet_id: arguments.fleet_id,
                    })
                    .await?;
                Ok(fleet_tool_result("Fleet aborted", inspection)?)
            }
            "fleet_reconcile" => {
                let arguments: FleetReconcileArguments =
                    serde_json::from_value(request.call.arguments.clone())
                        .map_err(|error| format!("invalid Fleet reconcile arguments: {error}"))?;
                let inspection = self.reconcile_fleet(AgentFleetReconcileRequest {
                    parent_session_id: request.parent_session_id,
                    fleet_id: arguments.fleet_id,
                    target_id: arguments.target_id,
                    evidence: arguments.evidence,
                })?;
                Ok(fleet_tool_result("Fleet target reconciled", inspection)?)
            }
            _ => Err("unknown orchestration tool".into()),
        }
    }
}

fn delegated_scope(
    parent: &AgentSessionSnapshot,
    role: AgentSubagentRole,
    requested_targets: &[String],
) -> Result<AgentCapabilityScope, String> {
    let parent_scope =
        parent
            .header
            .capability_scope
            .clone()
            .unwrap_or_else(|| AgentCapabilityScope {
                tool_names: default_model_tools()
                    .into_iter()
                    .map(|tool| tool.name)
                    .collect(),
                effects: vec![
                    AgentSessionEffect::None,
                    AgentSessionEffect::ReadOnly,
                    AgentSessionEffect::SensitiveRead,
                    AgentSessionEffect::StateChange,
                    AgentSessionEffect::Destructive,
                    AgentSessionEffect::ExternalSideEffect,
                    AgentSessionEffect::Unknown,
                ],
                target_ids: parent
                    .header
                    .target
                    .iter()
                    .map(|target| target.target_id.clone())
                    .collect(),
            });
    let requested = requested_targets.iter().collect::<HashSet<_>>();
    if requested.len() != requested_targets.len()
        || requested_targets
            .iter()
            .any(|target| parent.header.delegated_target(target).is_none())
    {
        return Err("subagent requested targets exceed the parent capability".into());
    }
    let allowed_tools = role_tool_names(role);
    let allowed_effects: &[AgentSessionEffect] = match role {
        AgentSubagentRole::Explorer
        | AgentSubagentRole::Diagnostician
        | AgentSubagentRole::Verifier
        | AgentSubagentRole::Reviewer => &[
            AgentSessionEffect::None,
            AgentSessionEffect::ReadOnly,
            AgentSessionEffect::SensitiveRead,
        ],
        AgentSubagentRole::Operator => &[
            AgentSessionEffect::None,
            AgentSessionEffect::ReadOnly,
            AgentSessionEffect::SensitiveRead,
            AgentSessionEffect::StateChange,
            AgentSessionEffect::Destructive,
            AgentSessionEffect::ExternalSideEffect,
        ],
        AgentSubagentRole::General => &[],
    };
    let tool_names = parent_scope
        .tool_names
        .into_iter()
        .filter(|tool| allowed_tools.is_empty() || allowed_tools.contains(&tool.as_str()))
        .collect::<Vec<_>>();
    let effects = parent_scope
        .effects
        .into_iter()
        .filter(|effect| allowed_effects.is_empty() || allowed_effects.contains(effect))
        .collect::<Vec<_>>();
    if tool_names.is_empty() || effects.is_empty() {
        return Err("role allowlist has no intersection with the parent capability".into());
    }
    Ok(AgentCapabilityScope {
        tool_names,
        effects,
        target_ids: requested_targets.to_vec(),
    })
}

// Shared by native delegation and model-facing role/tool guidance.
// An empty list means the role adds no restriction to the parent scope.
pub(super) fn role_tool_names(role: AgentSubagentRole) -> &'static [&'static str] {
    match role {
        AgentSubagentRole::Explorer
        | AgentSubagentRole::Diagnostician
        | AgentSubagentRole::Verifier
        | AgentSubagentRole::Reviewer => &[
            "read_file",
            "list_directory",
            "search_text",
            "inspect_host",
            "inspect_service",
            "query_logs",
            "inspect_child_agent",
            "update_plan",
            "read_tool_result",
        ],
        AgentSubagentRole::Operator => &[
            "run_terminal_command",
            "write_process_input",
            "wait_process",
            "kill_process",
            "probe_http",
            "inspect_host",
            "inspect_service",
            "query_logs",
            "diagnose_endpoint",
            "read_file",
            "list_directory",
            "search_text",
            "write_file",
            "edit_file",
            "trash_file",
            "apply_patch",
            "transfer_file",
            "inspect_child_agent",
            "update_plan",
            "read_tool_result",
        ],
        AgentSubagentRole::General => &[],
    }
}

pub(super) fn validate_required_tools(
    header: &super::AgentSessionHeader,
    scope: &AgentCapabilityScope,
    required_tools: &[String],
) -> Result<(), String> {
    let available = super::prompt::assemble_model_input(header, default_model_tools()).tools;
    let missing = required_tools
        .iter()
        .filter(|name| {
            !scope.tool_names.contains(name) || !available.iter().any(|tool| &tool.name == *name)
        })
        .cloned()
        .collect::<Vec<_>>();
    if missing.is_empty() {
        Ok(())
    } else {
        let recovery = if missing.iter().any(|tool| tool == "run_terminal_command") {
            "Explorer/diagnostician/verifier/reviewer support structured read-only tools, never run_terminal_command, including read-only shell commands such as rg, wc or git log. For file-only review, keep the role and use read_file/list_directory/search_text without requesting shell execution. If shell execution is essential and authorized, select general or operator only when the parent and target supply every required tool; otherwise collect the missing evidence in the parent."
        } else if missing.iter().any(|tool| tool == "trash_file")
            && !available.iter().any(|tool| tool.name == "trash_file")
        {
            "trash_file is only available for frozen local workspaces and is not supported on remote targets or sessions without a local root. Changing roles cannot grant a capability absent from the parent or target. Explain this limitation to the user or use an authorized tool supported on the target."
        } else {
            "These tools are unavailable within the selected role, parent scope or target. Use supplied tools or have the parent collect missing evidence. Changing roles cannot grant a capability absent from the parent or target."
        };
        Err(format!("subagent capability unavailable: {}. No child was created. {recovery} Do not repeat this incompatible role/requiredTools combination for other tasks in the batch. Missing collection is not evidence of target failure.", missing.join(", ")))
    }
}

fn default_subagent_budget() -> AgentSubagentBudget {
    AgentSubagentBudget {
        max_steps_per_turn: None,
        max_turns: 8,
        max_tool_calls: None,
        max_tokens: None,
        timeout_ms: 10 * 60 * 1_000,
    }
}

pub(super) fn provider_descriptor(provider: &AiProviderConfig) -> AgentSubagentModel {
    AgentSubagentModel {
        route_id: provider.id.clone(),
        model_id: provider.model.clone(),
        reasoning_effort: provider.reasoning_effort.clone(),
        route_revision: None,
    }
}

fn role_prompt(role: AgentSubagentRole, goal: &str) -> String {
    if role == AgentSubagentRole::Reviewer {
        return format!(
            "You are a Reviewer child Agent. Stay within the structured tools and exact target scope supplied by ShellSpan. Do not modify state or delegate beyond your capability. Conclude with a fenced ```json block matching this exact contract: {{\"verdict\":\"approve\"|\"block\"|\"needs_more_evidence\",\"blocking_issues\":[],\"evidence_checked\":[\"concrete evidence or check inspected\"]}}. List every blocking issue when verdict is \"block\", leave blocking_issues empty when verdict is \"approve\", and always include at least one inspected item in evidence_checked. Goal: {goal}"
        );
    }
    format!(
        "You are a {:?} child Agent. Stay within the structured tools and exact target scope supplied by ShellSpan. Do not delegate beyond your capability. Goal: {goal}",
        role
    )
}

fn assistant_summary(events: &[super::AgentSessionEvent]) -> Option<String> {
    events
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            AgentSessionEventPayload::AssistantMessage { content, .. } => {
                let text = super::assistant_content_text(content);
                (!text.trim().is_empty()).then_some(text)
            }
            _ => None,
        })
        .or_else(|| {
            events.iter().rev().find_map(|event| match &event.payload {
                AgentSessionEventPayload::SessionEnded { reason, .. } => reason.clone(),
                _ => None,
            })
        })
}

fn last_turn_incomplete(events: &[super::AgentSessionEvent]) -> bool {
    events
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            AgentSessionEventPayload::TurnEnd { reason } => Some(reason == "incomplete"),
            _ => None,
        })
        .unwrap_or(false)
}

fn child_stop_reason(events: &[super::AgentSessionEvent]) -> Option<&str> {
    for event in events.iter().rev() {
        match &event.payload {
            AgentSessionEventPayload::SessionEnded { status, reason } => {
                if matches!(
                    status,
                    AgentSessionStatus::Failed | AgentSessionStatus::Cancelled
                ) {
                    return reason.as_deref();
                }
                return None;
            }
            AgentSessionEventPayload::TurnEnd { reason } => {
                return (reason != "completed").then_some(reason.as_str());
            }
            AgentSessionEventPayload::TurnStart => return None,
            _ => {}
        }
    }
    None
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChildBudgetUsage {
    pub(super) reported_tokens: u64,
    pub(super) tool_calls: u32,
    pub(super) turns: usize,
    pub(super) elapsed_ms: u64,
}

pub(super) fn child_budget_usage(
    events: &[super::AgentSessionEvent],
    now: u64,
) -> ChildBudgetUsage {
    ChildBudgetUsage {
        reported_tokens: events
            .iter()
            .filter_map(|event| match &event.payload {
                AgentSessionEventPayload::RequestUsage { usage, .. } => usage.total_tokens,
                _ => None,
            })
            .fold(0_u64, u64::saturating_add),
        tool_calls: super::tool_pipeline::admitted_tool_calls(events),
        turns: events
            .iter()
            .filter(|event| matches!(event.payload, AgentSessionEventPayload::TurnStart))
            .count(),
        elapsed_ms: events
            .first()
            .map_or(0, |event| now.saturating_sub(event.time_unix_ms)),
    }
}

fn child_handoff_data(
    snapshot: &AgentSessionSnapshot,
    events: &[super::AgentSessionEvent],
    can_continue: bool,
    now: u64,
    timeout_reason: Option<&str>,
) -> Result<serde_json::Value, String> {
    let subagent = snapshot
        .header
        .subagent
        .as_ref()
        .ok_or_else(|| "child Session lost subagent metadata".to_string())?;
    let stop_reason = timeout_reason.or_else(|| child_stop_reason(events));
    let partial = stop_reason.is_some()
        || last_turn_incomplete(events)
        || matches!(
            snapshot.status,
            AgentSessionStatus::Failed | AgentSessionStatus::Cancelled
        );
    let plan = events.iter().rev().find_map(|event| match &event.payload {
        AgentSessionEventPayload::TaskPlan { steps, .. } => Some(steps.iter().map(|step| json!({
            "id": step.id, "title": step.title, "status": step.status,
            "detail": step.detail.as_ref().map(|detail| detail.chars().take(1_024).collect::<String>()),
            "evidenceRefs": step.evidence_refs,
        })).collect::<Vec<_>>()),
        _ => None,
    });
    let has_partial_results = events.iter().any(|event| match &event.payload {
        AgentSessionEventPayload::ToolResult {
            status: AgentToolResultStatus::Completed,
            ..
        } => true,
        AgentSessionEventPayload::AssistantMessage { content, .. } => {
            !super::assistant_content_text(content).trim().is_empty()
        }
        _ => false,
    });
    let review_outcome = (subagent.role == AgentSubagentRole::Reviewer && !partial)
        .then(|| fleet_review_report(events));
    let next_action = if snapshot.child_failure_recovery.is_some() {
        "Inspect saved progress and failureRecovery. For a transient failure, use retry_child_agent with this childSessionId and failureRecovery.turnId. For request/configuration errors, fix the cause first and provide content explaining the correction. Recovery retains completed operations and cumulative budgets."
    } else if snapshot.status == AgentSessionStatus::Cancelled && timeout_reason.is_none() {
        "Preserve saved evidence and respect cancellation. Do not automatically restart cancelled work."
    } else if !partial {
        match review_outcome.as_ref() {
            Some(Ok(report)) if report.verdict == AgentReviewVerdict::Block => {
                "Reviewer returned verdict 'block'. Resolve every item in review.blockingIssues before proceeding."
            }
            Some(Ok(report)) if report.verdict == AgentReviewVerdict::NeedsMoreEvidence => {
                "Reviewer returned verdict 'needs_more_evidence'. Collect the missing evidence before re-reviewing or proceeding."
            }
            Some(Ok(_)) => "Inspect the child outcome, review verdict, and evidenceChecked.",
            Some(Err(_)) => {
                "Reviewer output did not satisfy the structured review contract. Do not treat this result as approval; request a structured verdict with evidence_checked or inspect the evidence directly."
            }
            None => "Inspect the child outcome and evidence.",
        }
    } else if can_continue {
        "Inspect progress; if useful work remains, use send_child_input with this childSessionId. Continue from saved state without repeating completed actions."
    } else {
        "Inspect saved progress and other child outcomes. Take over only the remaining work within the parent's authorized tools and remaining budget, or report specific gaps. Do not repeat completed actions or create replacement children to bypass the exhausted budget. A child failure is not evidence that the target is unhealthy."
    };
    let mut payload = json!({
        "childSessionId": snapshot.header.session_id,
        "descriptorId": subagent.descriptor_id,
        "continuable": can_continue,
        "status": snapshot.status,
        "timedOut": timeout_reason.is_some(),
        "partial": partial,
        "hasPartialResults": partial && has_partial_results,
        "stopReason": stop_reason,
        "budget": subagent.budget,
        "usage": child_budget_usage(events, now),
        "plan": plan,
        "recentToolResults": if partial { partial_tool_results(events) } else { Vec::new() },
        "failureRecovery": snapshot.child_failure_recovery,
        "nextAction": next_action,
    });
    if let Some(outcome) = review_outcome {
        if let Some(object) = payload.as_object_mut() {
            match outcome {
                Ok(report) => {
                    object.insert(
                        "review".into(),
                        serde_json::to_value(report).map_err(|error| {
                            format!("failed to serialize structured review report: {error}")
                        })?,
                    );
                    object.insert("reviewContractError".into(), serde_json::Value::Null);
                }
                Err(error) => {
                    object.insert("review".into(), serde_json::Value::Null);
                    object.insert("reviewContractError".into(), json!(error));
                }
            }
        }
    }
    Ok(payload)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentChildContinuation {
    pub(crate) budget_exhausted: bool,
    pub(crate) expires_at_unix_ms: u64,
}

pub(super) fn child_continuation(
    budget: &AgentSubagentBudget,
    events: &[super::AgentSessionEvent],
    max_turns: usize,
    now: u64,
) -> AgentChildContinuation {
    let turns = events
        .iter()
        .filter(|event| matches!(event.payload, AgentSessionEventPayload::TurnStart))
        .count();
    let tokens = events
        .iter()
        .filter_map(|event| match &event.payload {
            AgentSessionEventPayload::RequestUsage { usage, .. } => usage.total_tokens,
            _ => None,
        })
        .fold(0_u64, u64::saturating_add);
    let within_budget = turns < max_turns.min(budget.max_turns as usize)
        && budget
            .max_tool_calls
            .is_none_or(|limit| super::tool_pipeline::admitted_tool_calls(events) < limit)
        && budget.max_tokens.is_none_or(|limit| tokens < limit)
        && events
            .first()
            .is_some_and(|event| now.saturating_sub(event.time_unix_ms) < budget.timeout_ms);
    AgentChildContinuation {
        budget_exhausted: !within_budget,
        expires_at_unix_ms: events
            .first()
            .map(|event| event.time_unix_ms.saturating_add(budget.timeout_ms))
            .unwrap_or(now),
    }
}

pub(super) fn child_has_remaining_budget(
    budget: &AgentSubagentBudget,
    events: &[super::AgentSessionEvent],
    max_turns: usize,
    now: u64,
) -> bool {
    !child_continuation(budget, events, max_turns, now).budget_exhausted
}

fn partial_tool_results(events: &[super::AgentSessionEvent]) -> Vec<serde_json::Value> {
    let mut results = events
        .iter()
        .rev()
        .filter_map(|event| match &event.payload {
            AgentSessionEventPayload::ToolResult {
                call_id,
                name,
                status,
                summary,
                evidence_refs,
                ..
            } => Some(json!({
                "callId": call_id, "name": name, "status": status,
                "summary": summary.chars().take(1_024).collect::<String>(),
                "evidenceRefs": evidence_refs,
            })),
            _ => None,
        })
        .take(8)
        .collect::<Vec<_>>();
    results.reverse();
    results
}

fn ensure_fleet_owner(fleet: &FleetRuntime, parent_session_id: &str) -> Result<(), String> {
    if fleet.parent_session_id != parent_session_id {
        return Err("parent Session does not own the Fleet".into());
    }
    Ok(())
}

fn fleet_inspection(fleet: &FleetRuntime) -> AgentFleetInspection {
    let targets_completed = fleet
        .targets
        .iter()
        .filter(|target| matches!(target.state.as_str(), "completed" | "reconciled"))
        .count() as u32;
    AgentFleetInspection {
        fleet: AgentFleetState {
            fleet_id: Some(fleet.fleet_id.clone()),
            status: Some(fleet.status.clone()),
            wave: fleet.current_wave,
            total_waves: fleet.total_waves,
            targets_completed,
            targets_total: fleet.targets.len() as u32,
            canary_size: Some(fleet.canary_size),
            wave_size: Some(fleet.wave_size),
            failure_threshold: Some(fleet.failure_threshold),
            failures: Some(fleet.failures),
            budget: fleet.budget.clone(),
            targets: fleet
                .targets
                .iter()
                .map(|target| AgentFleetTargetState {
                    target_id: target.request.target_id.clone(),
                    task_id: target.task_id.clone(),
                    goal: target.request.goal.clone(),
                    wave: target.wave,
                    state: target.state.clone(),
                    child_session_ids: target.child_session_ids.clone(),
                    evidence_refs: target.evidence_refs.clone(),
                    recovery: target.recovery.clone(),
                })
                .collect(),
        },
        failure_threshold: fleet.failure_threshold,
        failures: fleet.failures,
    }
}

fn fleet_task_state(fleet: &AgentFleetState) -> AgentSessionEventPayload {
    let status = fleet.status.clone().unwrap_or_else(|| "planned".into());
    let progress = (fleet.targets_total > 0)
        .then_some(fleet.targets_completed as f64 / fleet.targets_total as f64);
    let recovery = fleet
        .targets
        .iter()
        .any(|target| target.recovery.is_some())
        .then(|| AgentRecoveryState {
            status: AgentRecoveryStatus::Required,
            summary: Some("One or more Fleet targets require reconciliation.".into()),
        });
    AgentSessionEventPayload::TaskState {
        status: status.clone(),
        phase: Some(format!("fleet-{status}")),
        progress,
        recovery,
        fleet: Some(fleet.clone()),
    }
}

fn fleet_role_goal(role: AgentSubagentRole, goal: &str) -> String {
    match role {
        AgentSubagentRole::Explorer => {
            format!("Inspect the exact target and produce evidence before any change. {goal}")
        }
        AgentSubagentRole::Operator => {
            format!("Apply the bounded target change using only authorized native tools. {goal}")
        }
        AgentSubagentRole::Verifier => format!(
            "Independently verify the target outcome with a read-only native tool on this target. After observing a successful check, record a completed step with id verify-target using update_plan. If the check fails or you cannot verify the outcome, leave that step failed or blocked and explain why. {goal}"
        ),
        AgentSubagentRole::Reviewer => format!(
            "Review the target evidence and identify residual risk without changing state. Conclude with a fenced ```json review object containing verdict (\"approve\", \"block\", or \"needs_more_evidence\"), blocking_issues, and non-empty evidence_checked. {goal}"
        ),
        _ => goal.into(),
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AgentReviewVerdict {
    Approve,
    Block,
    #[serde(alias = "needsMoreEvidence")]
    NeedsMoreEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub(crate) enum AgentReviewBlockingIssue {
    Detailed {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        severity: Option<String>,
        message: String,
        #[serde(
            default,
            alias = "evidence_ref",
            rename = "evidenceRef",
            skip_serializing_if = "Option::is_none"
        )]
        evidence_ref: Option<String>,
    },
    Summary(String),
}

impl AgentReviewBlockingIssue {
    pub(crate) fn summary_text(&self) -> &str {
        match self {
            Self::Detailed { message, .. } => message.trim(),
            Self::Summary(message) => message.trim(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentReviewReport {
    pub(crate) verdict: AgentReviewVerdict,
    #[serde(default, alias = "blocking_issues")]
    pub(crate) blocking_issues: Vec<AgentReviewBlockingIssue>,
    #[serde(default, alias = "evidence_checked")]
    pub(crate) evidence_checked: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) summary: Option<String>,
}

fn extract_fenced_json_blocks(text: &str) -> Vec<&str> {
    let mut blocks = Vec::new();
    let mut rest = text;
    while let Some(open_index) = rest.find("```") {
        let after_open = &rest[open_index + 3..];
        let Some(newline_index) = after_open.find('\n') else {
            break;
        };
        let header = after_open[..newline_index].trim();
        let body_and_after = &after_open[newline_index + 1..];
        let Some(close_index) = body_and_after.find("```") else {
            break;
        };
        if header.is_empty() || header.eq_ignore_ascii_case("json") {
            let candidate = body_and_after[..close_index].trim();
            if candidate.starts_with('{') && candidate.ends_with('}') {
                blocks.push(candidate);
            }
        }
        rest = &body_and_after[close_index + 3..];
    }
    blocks
}

pub(crate) fn parse_reviewer_report(text: &str) -> Result<AgentReviewReport, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("reviewer reply was empty".into());
    }
    let mut parsed = None;
    let mut last_error = None;
    for candidate in extract_fenced_json_blocks(trimmed).into_iter().rev() {
        match serde_json::from_str::<AgentReviewReport>(candidate) {
            Ok(report) => {
                parsed = Some(report);
                break;
            }
            Err(error) => {
                last_error = Some(error.to_string());
            }
        }
    }
    if parsed.is_none() && trimmed.starts_with('{') && trimmed.ends_with('}') {
        match serde_json::from_str::<AgentReviewReport>(trimmed) {
            Ok(report) => parsed = Some(report),
            Err(error) => last_error = Some(error.to_string()),
        }
    }
    let mut report = parsed.ok_or_else(|| {
        last_error.map_or_else(
            || {
                "missing JSON review object with verdict, blocking_issues, and evidence_checked"
                    .into()
            },
            |error| format!("invalid JSON review object: {error}"),
        )
    })?;
    report.evidence_checked = report
        .evidence_checked
        .into_iter()
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .collect();
    if report.evidence_checked.is_empty() {
        return Err("evidence_checked must contain at least one concrete inspected item".into());
    }
    if report
        .blocking_issues
        .iter()
        .any(|issue| issue.summary_text().is_empty())
    {
        return Err("blocking_issues entries must be non-empty".into());
    }
    if report.verdict == AgentReviewVerdict::Approve && !report.blocking_issues.is_empty() {
        return Err("verdict 'approve' cannot include blocking_issues".into());
    }
    if report.verdict == AgentReviewVerdict::Block && report.blocking_issues.is_empty() {
        return Err("verdict 'block' must include at least one blocking_issues entry".into());
    }
    Ok(report)
}

fn fleet_review_report(events: &[super::AgentSessionEvent]) -> Result<AgentReviewReport, String> {
    let text = assistant_summary(events)
        .ok_or_else(|| "Reviewer produced no assistant response".to_string())?;
    parse_reviewer_report(&text)
}

fn fleet_verification_evidence(
    events: &[super::AgentSessionEvent],
    target_id: &str,
) -> Option<u64> {
    let turn_id = events
        .iter()
        .rfind(|event| matches!(event.payload, AgentSessionEventPayload::TurnEnd { .. }))?
        .turn_id
        .as_deref()?;
    let (plan, steps) = events.iter().rev().find_map(|event| match &event.payload {
        AgentSessionEventPayload::TaskPlan { steps, .. }
            if event.turn_id.as_deref() == Some(turn_id) =>
        {
            Some((event, steps))
        }
        _ => None,
    })?;
    if !steps
        .iter()
        .any(|step| step.id == "verify-target" && step.status == AgentPlanStepStatus::Completed)
    {
        return None;
    }

    let mut reads = HashSet::new();
    let mut evidence = None;
    for event in events.iter().take_while(|event| event.seq < plan.seq) {
        if event.turn_id.as_deref() != Some(turn_id) || event.step_id == plan.step_id {
            continue;
        }
        match &event.payload {
            AgentSessionEventPayload::ToolCall { call }
                if call.native_name.is_some()
                    && call.effect == Some(AgentSessionEffect::ReadOnly)
                    && call
                        .target
                        .as_ref()
                        .is_some_and(|target| target.target_id == target_id) =>
            {
                reads.insert((
                    event.step_id.as_deref(),
                    call.call_id.as_str(),
                    call.name.as_str(),
                ));
            }
            AgentSessionEventPayload::ToolResult {
                call_id,
                name,
                status: AgentToolResultStatus::Completed,
                ..
            } if reads.contains(&(event.step_id.as_deref(), call_id.as_str(), name.as_str())) => {
                evidence = Some(event.seq);
            }
            _ => {}
        }
    }
    evidence
}

fn fleet_role_budget() -> AgentSubagentBudget {
    let mut budget = default_subagent_budget();
    budget.max_steps_per_turn = Some(DEFAULT_ONE_SHOT_MAX_STEPS_PER_TURN);
    budget.max_turns = 1;
    budget
}

fn fleet_tool_result(
    summary: &str,
    inspection: AgentFleetInspection,
) -> Result<OrchestrationToolResult, String> {
    let status = if inspection.fleet.status.as_deref() == Some("failed") {
        AgentToolResultStatus::Failed
    } else if inspection.fleet.status.as_deref() == Some("aborted") {
        AgentToolResultStatus::Cancelled
    } else {
        AgentToolResultStatus::Completed
    };
    Ok(OrchestrationToolResult {
        status,
        summary: summary.into(),
        data: Some(
            serde_json::to_value(inspection)
                .map_err(|error| format!("failed to serialize Fleet state: {error}"))?,
        ),
        evidence_refs: Vec::new(),
        result_committed: false,
    })
}

#[cfg(test)]
mod lifecycle_tests {
    include!("tests/subagent_lifecycle.rs");
}

#[cfg(test)]
mod retry_policy_tests {
    use super::*;

    #[test]
    fn diagnostic_preflight_preserves_role_and_parent_boundaries() {
        let root = tempfile::tempdir().unwrap();
        let store = AgentSessionStore::default();
        store.configure(root.path().to_path_buf()).unwrap();
        let mut parent = store
            .create(CreateAgentSessionRequest {
                session_id: "diagnostic-parent".into(),
                task_id: "diagnostic-task".into(),
                goal: "Collect system metrics".into(),
                parent_session_id: None,
                continued_from_session_id: None,
                target: Some(super::super::AgentSessionTarget {
                    kind: "local".into(),
                    target_id: "diagnostic-target".into(),
                    session_id: "diagnostic-terminal".into(),
                    label: None,
                    profile_id: None,
                    host: None,
                    port: None,
                    username: None,
                    cwd: Some(root.path().to_string_lossy().into_owned()),
                    root_path: None,
                    local_root: None,
                    source_root: None,
                    remote_sandbox_required: None,
                    local_sandbox_required: None,
                }),
                permission_mode: Some(super::super::AgentSessionPermissionMode::Operator),
                execution_surface: super::super::AgentExecutionSurface::Direct,
                success_criteria: Vec::new(),
                capability_scope: None,
                subagent: None,
            })
            .unwrap();
        let targets = vec!["diagnostic-target".into()];
        let required = vec!["run_terminal_command".into()];
        for role in [
            AgentSubagentRole::Diagnostician,
            AgentSubagentRole::Explorer,
            AgentSubagentRole::Verifier,
            AgentSubagentRole::Reviewer,
        ] {
            let scope = delegated_scope(&parent, role, &targets).unwrap();
            assert!(validate_required_tools(&parent.header, &scope, &required).is_err());
            assert!(validate_required_tools(&parent.header, &scope, &["read_file".into()]).is_ok());
            let error = validate_required_tools(&parent.header, &scope, &["write_file".into()])
                .unwrap_err();
            assert!(error.contains(
                "Changing roles cannot grant a capability absent from the parent or target"
            ));
            assert!(!error.contains("For file-only review"));
        }
        let operator = delegated_scope(&parent, AgentSubagentRole::Operator, &targets).unwrap();
        assert!(validate_required_tools(&parent.header, &operator, &required).is_ok());
        let general = delegated_scope(&parent, AgentSubagentRole::General, &targets).unwrap();
        assert!(validate_required_tools(&parent.header, &general, &required).is_ok());
        let mut restricted = operator;
        restricted
            .tool_names
            .retain(|name| name != "run_terminal_command");
        parent.header.capability_scope = Some(restricted);
        let operator = delegated_scope(&parent, AgentSubagentRole::Operator, &targets).unwrap();
        assert!(validate_required_tools(&parent.header, &operator, &required).is_err());
        let general = delegated_scope(&parent, AgentSubagentRole::General, &targets).unwrap();
        assert!(validate_required_tools(&parent.header, &general, &required).is_err());
        assert!(delegated_scope(
            &parent,
            AgentSubagentRole::Operator,
            &["another-target".into()]
        )
        .is_err());
    }

    fn budget_event(
        seq: u64,
        payload: AgentSessionEventPayload,
    ) -> super::super::AgentSessionEvent {
        super::super::AgentSessionEvent::new(
            "budget-session".into(),
            seq,
            1_000 + seq,
            Some("budget-turn".into()),
            None,
            payload,
        )
    }

    #[test]
    fn child_continuation_preserves_cumulative_budgets() {
        let mut events = vec![
            budget_event(0, AgentSessionEventPayload::TurnStart),
            budget_event(
                1,
                AgentSessionEventPayload::RequestUsage {
                    request_id: "budget-request".into(),
                    usage: super::super::AgentTokenUsage {
                        total_tokens: Some(100),
                        ..Default::default()
                    },
                    finish_reason: super::super::AgentStopReason::Stop,
                },
            ),
            budget_event(
                2,
                AgentSessionEventPayload::TurnEnd {
                    reason: "stepBudgetReached: maximum 8 Steps per Turn".into(),
                },
            ),
        ];
        let budget = AgentSubagentBudget {
            max_steps_per_turn: Some(8),
            max_turns: 2,
            max_tool_calls: Some(2),
            max_tokens: Some(200),
            timeout_ms: 1_000,
        };
        assert!(child_has_remaining_budget(&budget, &events, 64, 1_500));
        assert!(!child_has_remaining_budget(&budget, &events, 1, 1_500));
        assert!(!child_has_remaining_budget(&budget, &events, 64, 2_000));
        assert!(!child_has_remaining_budget(
            &AgentSubagentBudget {
                max_tokens: Some(100),
                ..budget.clone()
            },
            &events,
            64,
            1_500
        ));
        assert!(child_has_remaining_budget(
            &AgentSubagentBudget {
                max_tokens: None,
                ..budget.clone()
            },
            &events,
            64,
            1_500
        ));
        let call = super::super::recorded_tool_call(super::super::ModelToolCall {
            call_id: "budget-call".into(),
            provider_call_id: None,
            name: "read_terminal".into(),
            arguments: json!({}),
        });
        events.push(budget_event(3, AgentSessionEventPayload::ToolCall { call }));
        assert!(!child_has_remaining_budget(
            &AgentSubagentBudget {
                max_tool_calls: Some(1),
                ..budget.clone()
            },
            &events,
            64,
            1_500
        ));
        assert!(child_has_remaining_budget(
            &AgentSubagentBudget {
                max_tool_calls: None,
                ..budget.clone()
            },
            &events,
            64,
            1_500
        ));
        events.push(budget_event(4, AgentSessionEventPayload::TurnStart));
        assert!(!child_has_remaining_budget(&budget, &events, 64, 1_500));
    }

    #[test]
    fn default_and_fleet_budgets_leave_cumulative_tokens_and_tool_calls_unlimited() {
        assert_eq!(default_subagent_budget().max_tokens, None);
        assert_eq!(default_subagent_budget().max_tool_calls, None);
        assert_eq!(fleet_role_budget().max_tokens, None);
        assert_eq!(fleet_role_budget().max_tool_calls, None);
        assert_eq!(fleet_role_budget().max_turns, 1);
    }

    #[test]
    fn only_the_latest_turn_controls_partial_budget_settlement() {
        for reason in [
            "stepBudgetReached: maximum 8 Steps per Turn",
            "stepLimitExceeded: maximum 8 Steps per Turn",
            "subagentTokenBudgetExceeded: maximum 32000 tokens",
            "subagentToolBudgetExceeded: maximum 25 calls",
            "subagentTimeout: maximum 300000 ms",
            "turnLimitExceeded: maximum 1 Turns per Session",
            "providerUnavailable",
        ] {
            let mut events = vec![budget_event(
                0,
                AgentSessionEventPayload::TurnEnd {
                    reason: reason.into(),
                },
            )];
            assert_eq!(child_stop_reason(&events), Some(reason));
            events.push(budget_event(
                1,
                AgentSessionEventPayload::TurnEnd {
                    reason: "completed".into(),
                },
            ));
            assert_eq!(child_stop_reason(&events), None);
        }
    }

    #[tokio::test]
    async fn terminal_budget_handoff_survives_store_reload_without_a_model_call() {
        for (status, reason) in [
            (
                AgentSessionStatus::Failed,
                "subagentTokenBudgetExceeded: maximum 32000 tokens",
            ),
            (
                AgentSessionStatus::Failed,
                "subagentToolBudgetExceeded: maximum 25 calls",
            ),
            (
                AgentSessionStatus::Failed,
                "subagentTimeout: maximum 300000 ms",
            ),
            (
                AgentSessionStatus::Failed,
                "turnLimitExceeded: maximum 1 Turns per Session",
            ),
            (AgentSessionStatus::Failed, "providerUnavailable"),
            (AgentSessionStatus::Cancelled, "cancelled"),
            (AgentSessionStatus::Completed, "oneShotTurnCompleted"),
        ] {
            let root = tempfile::tempdir().unwrap();
            let store = AgentSessionStore::default();
            store.configure(root.path().to_path_buf()).unwrap();
            let target = super::super::AgentSessionTarget {
                kind: "local".into(),
                target_id: "handoff-target".into(),
                session_id: "handoff-terminal".into(),
                label: None,
                profile_id: None,
                host: None,
                port: None,
                username: None,
                cwd: Some(root.path().to_string_lossy().into_owned()),
                root_path: None,
                local_root: None,
                source_root: None,
                remote_sandbox_required: None,
                local_sandbox_required: None,
            };
            let scope = AgentCapabilityScope {
                tool_names: vec!["list_directory".into()],
                effects: vec![AgentSessionEffect::ReadOnly],
                target_ids: vec![target.target_id.clone()],
            };
            store
                .create(CreateAgentSessionRequest {
                    session_id: "handoff-child".into(),
                    task_id: "handoff-task".into(),
                    goal: "Inspect saved progress".into(),
                    parent_session_id: Some("handoff-parent".into()),
                    continued_from_session_id: None,
                    target: Some(target.clone()),
                    permission_mode: None,
                    execution_surface: super::super::AgentExecutionSurface::Direct,
                    success_criteria: Vec::new(),
                    capability_scope: Some(scope.clone()),
                    subagent: Some(AgentSubagentSession {
                        descriptor_id: "handoff-descriptor".into(),
                        parent_task_id: "parent-task".into(),
                        role: AgentSubagentRole::Explorer,
                        continuable: false,
                        depth: 1,
                        inheritance: AgentSubagentInheritance::Blank,
                        capability_scope: scope,
                        target_scope: vec![target],
                        budget: default_subagent_budget(),
                        provider: Some(AgentSubagentModel {
                            route_id: "route".into(),
                            model_id: "model".into(),
                            reasoning_effort: None,
                            route_revision: None,
                        }),
                    }),
                })
                .unwrap();
            store
                .terminate("handoff-child", status, reason.into())
                .unwrap();
            drop(store);
            let store = AgentSessionStore::default();
            store.configure(root.path().to_path_buf()).unwrap();
            let snapshot = store.snapshot("handoff-child").unwrap();
            let events = store.all_events("handoff-child").unwrap();
            let data = child_handoff_data(
                &snapshot,
                &events,
                false,
                super::super::driver::current_unix_ms().unwrap(),
                None,
            )
            .unwrap();
            assert_eq!(data["partial"], status != AgentSessionStatus::Completed);
            assert_eq!(data["continuable"], false);
            assert_eq!(data["hasPartialResults"], false);
            assert_eq!(data["usage"]["reportedTokens"], 0);
            assert!(data["budget"].get("maxTokens").is_none());
            if status == AgentSessionStatus::Completed {
                assert!(data["stopReason"].is_null());
            } else {
                assert_eq!(data["stopReason"], reason);
            }
            let action = data["nextAction"].as_str().unwrap();
            if status == AgentSessionStatus::Cancelled {
                assert!(action.contains("Do not automatically restart"));
                let signal = tokio::sync::Notify::new();
                let cancellation = CancellationToken::new();
                assert!(matches!(
                    wait_for_child(signal.notified(), &cancellation, 1).await,
                    ChildWaitOutcome::TimedOut
                ));
                let timeout = "subagentTimeout: child exceeded 1 ms";
                let timed_out = child_handoff_data(
                    &snapshot,
                    &events,
                    false,
                    super::super::driver::current_unix_ms().unwrap(),
                    Some(timeout),
                )
                .unwrap();
                assert_eq!(timed_out["timedOut"], true);
                assert_eq!(timed_out["partial"], true);
                assert_eq!(timed_out["stopReason"], timeout);
                assert!(timed_out["nextAction"]
                    .as_str()
                    .unwrap()
                    .contains("remaining work"));
                assert!(!timed_out["nextAction"]
                    .as_str()
                    .unwrap()
                    .contains("Do not automatically restart"));
                cancellation.cancel();
                assert!(matches!(
                    wait_for_child(signal.notified(), &cancellation, 0).await,
                    ChildWaitOutcome::Cancelled
                ));
                let finished = async { store.snapshot("handoff-child").unwrap() };
                assert!(matches!(
                    wait_for_child(finished, &CancellationToken::new(), 100).await,
                    ChildWaitOutcome::Settled(_)
                ));
            } else if status == AgentSessionStatus::Failed {
                assert!(action.contains("remaining work"));
                assert!(action.contains("remaining budget"));
                assert!(action.contains("Do not repeat completed actions"));
            }
        }
    }

    #[test]
    fn partial_handoff_is_bounded_and_does_not_copy_raw_tool_data() {
        let events = (0..10)
            .map(|seq| {
                budget_event(
                    seq,
                    AgentSessionEventPayload::ToolResult {
                        call_id: format!("call-{seq}"),
                        name: "read_terminal".into(),
                        status: AgentToolResultStatus::Completed,
                        summary: "终端状态已读取".repeat(300),
                        data: Some(json!({ "content": "private-terminal-content" })),
                        duration_ms: None,
                        evidence_refs: Vec::new(),
                    },
                )
            })
            .collect::<Vec<_>>();
        let results = partial_tool_results(&events);
        assert_eq!(results.len(), 8);
        assert_eq!(results[0]["callId"], "call-2");
        assert_eq!(results[7]["callId"], "call-9");
        assert_eq!(
            results[0]["summary"].as_str().unwrap().chars().count(),
            1_024
        );
        assert!(!serde_json::to_string(&results)
            .unwrap()
            .contains("private-terminal-content"));
    }

    #[test]
    fn child_descriptor_contains_only_model_selection() {
        let config: AiProviderConfig = serde_json::from_value(serde_json::json!({
            "id":"proxy", "profile":"deepseek", "kind":"openAiCompatible", "baseUrl":"https://proxy.example/v1",
            "model":"deepseek-flash", "requiresApiKey":false,
            "retryPolicy":{"maxAttempts":1,"initialDelayMs":0,"maxDelayMs":500,"maxServerDelayMs":1000,"jitterRatio":0.5}
        })).unwrap();
        let encoded = serde_json::to_value(provider_descriptor(&config)).unwrap();
        assert_eq!(
            encoded,
            serde_json::json!({"routeId":"proxy","modelId":"deepseek-flash"})
        );
    }

    #[test]
    fn parse_reviewer_report_enforces_verdict_blocking_issues_and_evidence_contract() {
        let approved = parse_reviewer_report(
            "Looks safe.\n```json\n{\"verdict\":\"approve\",\"blocking_issues\":[],\"evidence_checked\":[\"list_directory:.\",\"verifier:verify-target\"]}\n```",
        )
        .unwrap();
        assert_eq!(approved.verdict, AgentReviewVerdict::Approve);
        assert!(approved.blocking_issues.is_empty());
        assert_eq!(
            approved.evidence_checked,
            vec!["list_directory:.", "verifier:verify-target"]
        );

        let blocked = parse_reviewer_report(
            "{\"verdict\":\"block\",\"blockingIssues\":[{\"severity\":\"high\",\"message\":\"nginx reload failed\",\"evidence_ref\":\"check-1\"}],\"evidenceChecked\":[\"inspect_service:nginx\"]}",
        )
        .unwrap();
        assert_eq!(blocked.verdict, AgentReviewVerdict::Block);
        assert_eq!(blocked.blocking_issues.len(), 1);
        assert_eq!(
            blocked.blocking_issues[0].summary_text(),
            "nginx reload failed"
        );

        let needs_more = parse_reviewer_report(
            "```json\n{\"verdict\":\"needs_more_evidence\",\"blocking_issues\":[],\"evidence_checked\":[\"read_file:nginx.conf\"]}\n```",
        )
        .unwrap();
        assert_eq!(needs_more.verdict, AgentReviewVerdict::NeedsMoreEvidence);

        assert!(parse_reviewer_report("plain prose without structured json")
            .unwrap_err()
            .contains("missing JSON review object"));
        assert!(parse_reviewer_report(
            "{\"verdict\":\"approve\",\"blocking_issues\":[],\"evidence_checked\":[]}"
        )
        .unwrap_err()
        .contains("evidence_checked"));
        assert!(parse_reviewer_report(
            "{\"verdict\":\"approve\",\"blocking_issues\":[\"unverified port\"],\"evidence_checked\":[\"read_file:a\"]}"
        )
        .unwrap_err()
        .contains("approve"));
        assert!(parse_reviewer_report(
            "{\"verdict\":\"block\",\"blocking_issues\":[],\"evidence_checked\":[\"read_file:a\"]}"
        )
        .unwrap_err()
        .contains("block"));
    }
}
