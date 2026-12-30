use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use uuid::Uuid;

use super::request_budget::estimate_request_budget;

use super::{
    assemble_model_input, model_tools_with_terminal_interaction, recorded_tool_call,
    AgentActiveScope, AgentAssistantContentBlock, AgentCompactionManager, AgentEntry, AgentHookBus,
    AgentLifecyclePhase, AgentPreStepContext, AgentPreStepDecision, AgentScopedPayload,
    AgentSessionEventPayload, AgentSessionStatus, AgentSessionStore, AgentStopReason,
    AgentTokenUsage, AgentToolCallDelta, AgentToolPipeline, ModelContentBlock, ModelFinishReason,
    ModelMessage, ModelRequest, ModelResponse, ModelStreamSink, NormalizedModelError,
    NormalizedModelErrorKind, RetryPolicy, StreamDelta, ToolPipelineSettlement,
    MAX_AGENT_STREAM_DELTA_BYTES,
};

mod step;
use step::run_step;

#[cfg(test)]
use super::{estimate_model_surface_budget, AgentInboxLane, AgentInboxMessage, AgentMessageSource};

#[derive(Debug, Clone, Copy)]
pub(crate) struct AgentDriverConfig {
    pub(crate) max_steps_per_turn: Option<usize>,
    pub(crate) max_turns_per_session: usize,
    pub(crate) max_identical_tool_steps: usize,
    /// Zero disables cumulative token admission limits without disabling usage tracking.
    pub(crate) max_model_tokens_per_session: u64,
    pub(crate) max_active_duration_ms: u64,
    pub(crate) max_model_stream_duration_ms: u64,
    pub(crate) network_recovery_window_ms: u64,
    pub(crate) network_recovery_max_attempts: u32,
    pub(crate) network_recovery_initial_delay_ms: u64,
    pub(crate) network_recovery_max_delay_ms: u64,
    pub(crate) retry_policy: RetryPolicy,
}

impl Default for AgentDriverConfig {
    fn default() -> Self {
        Self {
            // Root turns are unlimited unless explicitly bounded; child defaults apply in step_limit_for.
            max_steps_per_turn: None,
            max_turns_per_session: 64,
            max_identical_tool_steps: 5,
            max_model_tokens_per_session: 0,
            max_active_duration_ms: 60 * 60 * 1_000,
            max_model_stream_duration_ms: 15 * 60 * 1_000,
            network_recovery_window_ms: 2 * 60 * 1_000,
            network_recovery_max_attempts: 8,
            network_recovery_initial_delay_ms: 3_000,
            network_recovery_max_delay_ms: 30_000,
            retry_policy: RetryPolicy::default(),
        }
    }
}

impl AgentDriverConfig {
    fn step_limit_for(self, subagent: Option<&super::AgentSubagentSession>) -> Option<usize> {
        subagent.map_or(self.max_steps_per_turn, |child| {
            let child_limit = child
                .budget
                .max_steps_per_turn
                .unwrap_or(if child.continuable {
                    super::subagent::DEFAULT_CONTINUABLE_MAX_STEPS_PER_TURN
                } else {
                    super::subagent::DEFAULT_ONE_SHOT_MAX_STEPS_PER_TURN
                });
            self.max_steps_per_turn
                .into_iter()
                .chain(Some(usize::from(child_limit)))
                .min()
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentDriverSettlement {
    Idle,
    Waiting,
    Cancelled,
    Failed,
}

struct ActiveDriverLease(Arc<AgentEntry>);

impl Drop for ActiveDriverLease {
    fn drop(&mut self) {
        self.0.release_driver();
    }
}

/// Shared driver loop for both root and child Agent entries.
/// Caller must have already acquired `entry.try_acquire_driver()`.
pub(super) fn spawn_driver_loop(
    sessions: AgentSessionStore,
    entry: Arc<AgentEntry>,
    hooks: AgentHookBus,
    tools: AgentToolPipeline,
    compactions: AgentCompactionManager,
    config: AgentDriverConfig,
) {
    tauri::async_runtime::spawn(async move {
        let mut lease = Some(ActiveDriverLease(Arc::clone(&entry)));
        loop {
            let settlement = drive_agent(
                sessions.clone(),
                Arc::clone(&entry),
                hooks.clone(),
                tools.clone(),
                compactions.clone(),
                config,
            )
            .await;
            #[cfg(test)]
            if settlement == AgentDriverSettlement::Waiting {
                let pause = tools.question_lease_pause.lock().unwrap().take();
                if let Some((entered, release)) = pause {
                    entered.notify_one();
                    release.notified().await;
                }
            }
            if settlement == AgentDriverSettlement::Waiting {
                // Keep the current lease if an answer already committed. Otherwise
                // publish idle while holding the same gate used by answer/cancel,
                // so no accepted answer can fall into a release/reacquire gap.
                let resume = {
                    let Ok(gate) = tools.question_gate(&entry.session_id) else {
                        break;
                    };
                    let Ok(_gate) = gate.lock() else {
                        break;
                    };
                    if entry.phase().ok() == Some(AgentLifecyclePhase::Running)
                        && !entry.cancellation().is_cancelled()
                    {
                        true
                    } else {
                        drop(lease.take());
                        false
                    }
                };
                if resume {
                    continue;
                }
                // Recheck after releasing the driver lease so concurrent approval/recovery
                // wakes or new inputs arriving after `pause_context_budget` are never lost.
                if !entry.cancellation().is_cancelled() {
                    let phase = entry.phase().ok();
                    let should_reacquire = phase == Some(AgentLifecyclePhase::Running)
                        || (phase == Some(AgentLifecyclePhase::Idle)
                            && sessions.has_ready_input(&entry.session_id).unwrap_or(false));
                    if should_reacquire && entry.try_acquire_driver().unwrap_or(false) {
                        lease = Some(ActiveDriverLease(Arc::clone(&entry)));
                        continue;
                    }
                }
                match tools.wait_for_expiry(&entry).await {
                    Ok(true) if !entry.cancellation().is_cancelled() => {
                        if entry.try_acquire_driver().unwrap_or(false) {
                            lease = Some(ActiveDriverLease(Arc::clone(&entry)));
                            continue;
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        // Re-acquire exclusive driver ownership before terminating so we
                        // never race a concurrently resumed driver or clobber a new turn.
                        if !entry.cancellation().is_cancelled() && entry.try_acquire_archive() {
                            let _termination_lease = ActiveDriverLease(Arc::clone(&entry));
                            if entry.phase().ok() == Some(AgentLifecyclePhase::Waiting)
                                && !entry.cancellation().is_cancelled()
                            {
                                let reason = format!("approvalExpiryFailure: {error}");
                                let _ = entry.set_phase(AgentLifecyclePhase::Stopping);
                                let _ = close_open_scope(&sessions, &entry, &reason);
                                let _ = sessions.terminate(
                                    &entry.session_id,
                                    AgentSessionStatus::Failed,
                                    reason,
                                );
                            }
                        }
                    }
                }
                break;
            }
            drop(lease.take());
            if settlement != AgentDriverSettlement::Idle || entry.cancellation().is_cancelled() {
                break;
            }
            let has_work = sessions.has_ready_input(&entry.session_id).unwrap_or(false);
            if !has_work || !entry.try_acquire_driver().unwrap_or(false) {
                break;
            }
            lease = Some(ActiveDriverLease(Arc::clone(&entry)));
        }
    });
}

struct PetdexDriverLease<'a> {
    sessions: &'a AgentSessionStore,
    entry: &'a AgentEntry,
    generation: u64,
    settled: bool,
}

impl Drop for PetdexDriverLease<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.sessions.settle_petdex_driver(
                &self.entry.session_id,
                self.generation,
                if self.entry.cancellation().is_cancelled() {
                    AgentDriverSettlement::Cancelled
                } else {
                    AgentDriverSettlement::Failed
                },
            );
        }
    }
}

pub(crate) async fn drive_agent(
    sessions: AgentSessionStore,
    entry: Arc<AgentEntry>,
    hooks: AgentHookBus,
    tools: AgentToolPipeline,
    compactions: AgentCompactionManager,
    config: AgentDriverConfig,
) -> AgentDriverSettlement {
    let generation = sessions.begin_petdex_driver(&entry.session_id);
    let mut observation = PetdexDriverLease {
        sessions: &sessions,
        entry: &entry,
        generation,
        settled: false,
    };
    let settlement =
        match drive_agent_inner(&sessions, &entry, &hooks, &tools, &compactions, config).await {
            Ok(settlement) => settlement,
            Err(message)
                if message.starts_with("ephemeralInputRecoveryRequired:")
                    || super::terminal_execution_needs_user_action(&message) =>
            {
                let paused = if super::terminal_execution_needs_user_action(&message) {
                    tools.mark_terminal_execution_blocked(&entry, &message)
                } else {
                    tools.mark_ephemeral_input_failure(&entry, &message)
                };
                match paused {
                    Ok(()) if entry.phase().ok() == Some(AgentLifecyclePhase::Idle) => {
                        AgentDriverSettlement::Idle
                    }
                    Ok(()) => AgentDriverSettlement::Waiting,
                    Err(error) => settle_failed_driver(&sessions, &entry, &error),
                }
            }
            Err(message) if message.starts_with("toolSchedulerFailure:") => {
                let _ = tools.mark_scheduler_failure(&entry, &message);
                AgentDriverSettlement::Waiting
            }
            Err(_) if entry.cancellation().is_cancelled() => {
                if close_open_scope(&sessions, &entry, "cancelled").is_err() {
                    sessions.record_storage_fault(&entry.session_id);
                }
                AgentDriverSettlement::Cancelled
            }
            Err(message) => settle_failed_driver(&sessions, &entry, &message),
        };
    sessions.settle_petdex_driver(&entry.session_id, generation, settlement);
    observation.settled = true;
    settlement
}

fn settle_failed_driver(
    sessions: &AgentSessionStore,
    entry: &AgentEntry,
    message: &str,
) -> AgentDriverSettlement {
    let reason = if message.starts_with(super::session::JOURNAL_WRITE_FAILED) {
        super::session::JOURNAL_WRITE_FAILED.to_string()
    } else {
        format!("runtimeFailure: {message}")
    };
    let _ = entry.set_phase(AgentLifecyclePhase::Stopping);
    let _ = close_open_scope(sessions, entry, &reason);
    if sessions
        .terminate(&entry.session_id, AgentSessionStatus::Failed, reason)
        .is_err()
    {
        let _ = entry.stop_admission();
        log::warn!(
            "Could not persist Agent Session settlement for {}",
            entry.session_id
        );
        sessions.record_storage_fault(&entry.session_id);
    }
    AgentDriverSettlement::Failed
}

fn effective_driver_config(
    config: AgentDriverConfig,
    subagent: Option<&super::AgentSubagentSession>,
) -> AgentDriverConfig {
    let Some(subagent) = subagent else {
        return config;
    };
    AgentDriverConfig {
        max_steps_per_turn: config.step_limit_for(Some(subagent)),
        max_turns_per_session: config
            .max_turns_per_session
            .min(subagent.budget.max_turns as usize),
        ..config
    }
}

fn terminate_failed(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    reason: String,
) -> Result<AgentDriverSettlement, String> {
    sessions.terminate(&entry.session_id, AgentSessionStatus::Failed, reason)?;
    entry.set_phase(AgentLifecyclePhase::Stopping)?;
    Ok(AgentDriverSettlement::Failed)
}

fn settle_pre_step_hook_reason(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    compactions: &AgentCompactionManager,
    reason: String,
) -> Result<AgentDriverSettlement, String> {
    if reason.starts_with("contextBudgetExceeded:") {
        pause_context_budget(sessions, entry, compactions, &reason)?;
        return Ok(AgentDriverSettlement::Waiting);
    }
    close_open_scope(sessions, entry, &reason)?;
    terminate_failed(sessions, entry, reason)
}

enum TurnAdmission {
    Ready {
        turn_id: String,
        step_id: String,
        step_index: usize,
        prepared_model: Box<crate::llm::runtime::PreparedModel>,
    },
    ContinueLoop,
    Settle(AgentDriverSettlement),
}

async fn continue_open_turn_step(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    hooks: &AgentHookBus,
    tools: &AgentToolPipeline,
    compactions: &AgentCompactionManager,
    prepared_model: crate::llm::runtime::PreparedModel,
    turn_id: String,
    turn_steps: usize,
    config: AgentDriverConfig,
) -> Result<TurnAdmission, String> {
    let step_index = turn_steps.saturating_add(1);
    if let Some(limit) = config
        .max_steps_per_turn
        .filter(|limit| step_index > *limit)
    {
        let recoverable = step_budget_recoverable(entry.subagent.as_ref());
        let reason = step_budget_reason(limit, recoverable);
        close_open_scope(sessions, entry, &reason)?;
        if recoverable {
            return Ok(TurnAdmission::ContinueLoop);
        }
        return Ok(TurnAdmission::Settle(terminate_failed(
            sessions, entry, reason,
        )?));
    }
    let step_id = format!("step-{}", Uuid::new_v4().simple());
    if let PreStepOutcome::Stop(reason) = apply_pre_step_hooks(
        sessions,
        entry,
        hooks,
        tools,
        &prepared_model,
        compactions,
        &turn_id,
        &step_id,
        step_index,
        config.retry_policy,
    )
    .await?
    {
        return Ok(TurnAdmission::Settle(settle_pre_step_hook_reason(
            sessions,
            entry,
            compactions,
            reason,
        )?));
    }
    entry.set_phase(AgentLifecyclePhase::Running)?;
    sessions.begin_continuation_step(&entry.session_id, turn_id.clone(), step_id.clone())?;
    Ok(TurnAdmission::Ready {
        turn_id,
        step_id,
        step_index,
        prepared_model: Box::new(prepared_model),
    })
}

async fn start_new_turn_step(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    hooks: &AgentHookBus,
    tools: &AgentToolPipeline,
    compactions: &AgentCompactionManager,
    prepared_model: crate::llm::runtime::PreparedModel,
    config: AgentDriverConfig,
) -> Result<TurnAdmission, String> {
    let turn_id = format!("turn-{}", Uuid::new_v4().simple());
    let step_id = format!("step-{}", Uuid::new_v4().simple());
    let (_, pending) = sessions.driver_control(&entry.session_id)?;
    let prepared_input = pending
        .next_turn
        .into_iter()
        .filter(|message| !pending.paused_ids.contains(&message.message_id))
        .take(1)
        .chain(
            pending
                .next_step
                .into_iter()
                .filter(|message| !pending.paused_ids.contains(&message.message_id)),
        )
        .collect::<Vec<_>>();
    let preparation = apply_pre_step_hooks(
        sessions,
        entry,
        hooks,
        tools,
        &prepared_model,
        compactions,
        &turn_id,
        &step_id,
        1,
        config.retry_policy,
    )
    .await;
    let abandon_preparation = |reason: &str| {
        sessions.abandon_step_preparation(
            &entry.session_id,
            &turn_id,
            &step_id,
            prepared_input
                .iter()
                .map(|message| message.message_id.clone())
                .collect(),
            reason,
        )
    };
    // Preparation failures belong to the input that triggered them.
    // Commit that input to the transcript before settling the failure;
    // subsequent queued turns remain available for paused recovery.
    if !entry.is_admitting() || entry.cancellation().is_cancelled() {
        abandon_preparation("stoppedByUser")?;
        return Ok(TurnAdmission::Settle(AgentDriverSettlement::Cancelled));
    }
    if !matches!(&preparation, Ok(PreStepOutcome::Continue(_))) {
        let admitted = entry.with_input_admission(|| {
            let claimed = sessions.begin_turn_step_checked(
                &entry.session_id,
                turn_id.clone(),
                step_id.clone(),
                Some(&prepared_input),
            )?;
            if claimed.is_some() {
                entry.set_scope(Some(AgentActiveScope {
                    turn_id: turn_id.clone(),
                    step_id: Some(step_id.clone()),
                }))?;
            }
            Ok(claimed)
        })?;
        match admitted {
            None => {
                abandon_preparation("stoppedByUser")?;
                return Ok(TurnAdmission::Settle(AgentDriverSettlement::Cancelled));
            }
            Some(None) => {
                abandon_preparation("inputChanged")?;
                return Ok(TurnAdmission::ContinueLoop);
            }
            Some(Some(_)) => {}
        }
    }
    if let PreStepOutcome::Stop(reason) = preparation? {
        return Ok(TurnAdmission::Settle(settle_pre_step_hook_reason(
            sessions,
            entry,
            compactions,
            reason,
        )?));
    }
    let admitted = entry.with_input_admission(|| {
        let claimed =
            sessions.begin_turn_step(&entry.session_id, turn_id.clone(), step_id.clone())?;
        if claimed.is_some() {
            entry.set_scope(Some(AgentActiveScope {
                turn_id: turn_id.clone(),
                step_id: Some(step_id.clone()),
            }))?;
            entry.set_phase(AgentLifecyclePhase::Running)?;
            append_status(sessions, entry, AgentSessionStatus::Running, None)?;
        } else {
            entry.set_phase(AgentLifecyclePhase::Idle)?;
            append_status(sessions, entry, AgentSessionStatus::Idle, None)?;
        }
        Ok(claimed)
    })?;
    match admitted {
        None => {
            abandon_preparation("stoppedByUser")?;
            return Ok(TurnAdmission::Settle(AgentDriverSettlement::Cancelled));
        }
        Some(None) => {
            abandon_preparation("inputChanged")?;
            return Ok(TurnAdmission::Settle(AgentDriverSettlement::Idle));
        }
        Some(Some(_)) => {}
    }
    Ok(TurnAdmission::Ready {
        turn_id,
        step_id,
        step_index: 1,
        prepared_model: Box::new(prepared_model),
    })
}

async fn admit_turn_step(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    hooks: &AgentHookBus,
    tools: &AgentToolPipeline,
    compactions: &AgentCompactionManager,
    existing_scope: Option<AgentActiveScope>,
    turn_steps: usize,
    config: AgentDriverConfig,
) -> Result<TurnAdmission, String> {
    let prepared_model = entry.prepare_model()?;
    match existing_scope {
        Some(AgentActiveScope {
            turn_id,
            step_id: Some(step_id),
        }) => Ok(TurnAdmission::Ready {
            turn_id,
            step_id,
            step_index: turn_steps,
            prepared_model: Box::new(prepared_model),
        }),
        Some(AgentActiveScope {
            turn_id,
            step_id: None,
        }) => {
            continue_open_turn_step(
                sessions,
                entry,
                hooks,
                tools,
                compactions,
                prepared_model,
                turn_id,
                turn_steps,
                config,
            )
            .await
        }
        None => {
            start_new_turn_step(
                sessions,
                entry,
                hooks,
                tools,
                compactions,
                prepared_model,
                config,
            )
            .await
        }
    }
}

async fn run_turn_steps(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    hooks: &AgentHookBus,
    tools: &AgentToolPipeline,
    compactions: &AgentCompactionManager,
    config: AgentDriverConfig,
    turn_id: &str,
    step_id: String,
    mut step_index: usize,
    prepared_model: &mut crate::llm::runtime::PreparedModel,
) -> Result<Option<AgentDriverSettlement>, String> {
    let mut current_step_id = step_id;
    let mut pre_step_assembly: Option<PreStepAssembly> = None;
    loop {
        let (continue_after_tools, turn_end_reason) = match run_step(
            sessions,
            entry,
            tools,
            prepared_model,
            compactions,
            turn_id,
            &current_step_id,
            step_index,
            config,
            pre_step_assembly.take(),
        )
        .await?
        {
            StepSettlement::Completed => (false, "completed"),
            StepSettlement::Incomplete => (false, "incomplete"),
            StepSettlement::ToolsCompleted => (true, "completed"),
            StepSettlement::Waiting => return Ok(Some(AgentDriverSettlement::Waiting)),
            StepSettlement::Cancelled => {
                close_open_scope(sessions, entry, "cancelled")?;
                return Ok(Some(AgentDriverSettlement::Cancelled));
            }
            StepSettlement::BudgetPaused(reason) => {
                close_open_scope(sessions, entry, &reason)?;
                break;
            }
            StepSettlement::Failed(reason) => {
                close_open_scope(sessions, entry, &reason)?;
                return Ok(Some(terminate_failed(sessions, entry, reason)?));
            }
        };

        if entry.cancellation().is_cancelled() {
            close_open_scope(sessions, entry, "cancelled")?;
            return Ok(Some(AgentDriverSettlement::Cancelled));
        }
        let (_, inbox) = sessions.driver_control(&entry.session_id)?;
        let has_ready_user_steer = inbox.next_step.iter().any(|message| {
            message.source.kind == super::AgentMessageSourceKind::User
                && !inbox.paused_ids.contains(&message.message_id)
        });
        let has_ready_next_turn = inbox
            .next_turn
            .iter()
            .any(|message| !inbox.paused_ids.contains(&message.message_id));
        let reason = no_progress_from_counts(
            sessions.loop_progress_counts(&entry.session_id, turn_id)?,
            config,
        )
        .filter(|_| continue_after_tools && !has_ready_user_steer);
        if let Some(reason) = recover_loop_if_possible(
            sessions,
            &entry.session_id,
            turn_id,
            reason,
            has_ready_next_turn,
        )? {
            close_open_scope(sessions, entry, &reason)?;
            let updated_inbox = sessions.driver_control(&entry.session_id)?.1;
            if updated_inbox
                .next_turn
                .iter()
                .any(|message| !updated_inbox.paused_ids.contains(&message.message_id))
            {
                break;
            }
            return Ok(Some(terminate_failed(sessions, entry, reason)?));
        }
        if !continue_after_tools
            && sessions.end_turn_if_no_step_input(&entry.session_id, turn_id, turn_end_reason)?
        {
            entry.set_scope(None)?;
            if entry.subagent.is_none() {
                tools.index_completed_turn_digest(&entry.session_id, turn_id);
            }
            break;
        }
        if let Some(limit) = config
            .max_steps_per_turn
            .filter(|limit| step_index >= *limit)
        {
            let recoverable = step_budget_recoverable(entry.subagent.as_ref());
            let reason = step_budget_reason(limit, recoverable);
            close_open_scope(sessions, entry, &reason)?;
            if recoverable {
                break;
            }
            return Ok(Some(terminate_failed(sessions, entry, reason)?));
        }
        step_index += 1;
        *prepared_model = entry.prepare_model()?;
        current_step_id = format!("step-{}", Uuid::new_v4().simple());
        pre_step_assembly = match apply_pre_step_hooks(
            sessions,
            entry,
            hooks,
            tools,
            prepared_model,
            compactions,
            turn_id,
            &current_step_id,
            step_index,
            config.retry_policy,
        )
        .await?
        {
            PreStepOutcome::Continue(assembly) => assembly,
            PreStepOutcome::Stop(reason) => {
                return Ok(Some(settle_pre_step_hook_reason(
                    sessions,
                    entry,
                    compactions,
                    reason,
                )?));
            }
        };
        if continue_after_tools {
            sessions.begin_continuation_step(
                &entry.session_id,
                turn_id.to_string(),
                current_step_id.clone(),
            )?;
        } else if sessions
            .begin_step_or_end_turn(
                &entry.session_id,
                turn_id.to_string(),
                current_step_id.clone(),
                turn_end_reason,
            )?
            .is_none()
        {
            // An operator may remove the final queued input while hooks
            // run. End atomically instead of running a nonexistent step.
            entry.set_scope(None)?;
            break;
        }
        entry.set_scope(Some(AgentActiveScope {
            turn_id: turn_id.to_string(),
            step_id: Some(current_step_id.clone()),
        }))?;
    }
    Ok(None)
}

async fn drive_agent_inner(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    hooks: &AgentHookBus,
    tools: &AgentToolPipeline,
    compactions: &AgentCompactionManager,
    config: AgentDriverConfig,
) -> Result<AgentDriverSettlement, String> {
    let config = effective_driver_config(config, entry.subagent.as_ref());
    loop {
        if entry.cancellation().is_cancelled() {
            close_open_scope(sessions, entry, "cancelled")?;
            return Ok(AgentDriverSettlement::Cancelled);
        }
        if let Some(settlement) = tools.continue_questions(entry).await? {
            match settlement {
                ToolPipelineSettlement::Completed => continue,
                ToolPipelineSettlement::Waiting => return Ok(AgentDriverSettlement::Waiting),
                ToolPipelineSettlement::Cancelled => {
                    close_open_scope(sessions, entry, "cancelled")?;
                    return Ok(AgentDriverSettlement::Cancelled);
                }
            }
        }
        if let Some(settlement) = tools.continue_skill_proposals(entry).await? {
            match settlement {
                ToolPipelineSettlement::Completed => continue,
                ToolPipelineSettlement::Waiting => return Ok(AgentDriverSettlement::Waiting),
                ToolPipelineSettlement::Cancelled => {
                    close_open_scope(sessions, entry, "cancelled")?;
                    return Ok(AgentDriverSettlement::Cancelled);
                }
            }
        }
        if let Some(settlement) = tools.continue_skills(entry).await? {
            match settlement {
                ToolPipelineSettlement::Completed => continue,
                ToolPipelineSettlement::Waiting => return Ok(AgentDriverSettlement::Waiting),
                ToolPipelineSettlement::Cancelled => {
                    close_open_scope(sessions, entry, "cancelled")?;
                    return Ok(AgentDriverSettlement::Cancelled);
                }
            }
        }
        if let Some(reason) = sessions.read_events(&entry.session_id, |events| {
            subagent_budget_failure(entry.subagent.as_ref(), events)
        })?? {
            close_open_scope(sessions, entry, &reason)?;
            return terminate_failed(sessions, entry, reason);
        }
        let metrics = sessions.driver_metrics(&entry.session_id)?;
        let started_turns = metrics.started_turns;
        let (_, inbox) = sessions.driver_control(&entry.session_id)?;
        let existing_scope = entry.scope()?;
        if let Some(scope) = &existing_scope {
            let has_ready_user_steer = inbox.next_step.iter().any(|message| {
                message.source.kind == super::AgentMessageSourceKind::User
                    && !inbox.paused_ids.contains(&message.message_id)
            });
            let has_ready_next_turn = inbox
                .next_turn
                .iter()
                .any(|message| !inbox.paused_ids.contains(&message.message_id));
            let reason = no_progress_from_counts(
                sessions.loop_progress_counts(&entry.session_id, &scope.turn_id)?,
                config,
            )
            .filter(|_| scope.step_id.is_none() && !has_ready_user_steer);
            if let Some(reason) = recover_loop_if_possible(
                sessions,
                &entry.session_id,
                &scope.turn_id,
                reason,
                has_ready_next_turn,
            )? {
                close_open_scope(sessions, entry, &reason)?;
                if has_ready_next_turn {
                    continue;
                }
                return terminate_failed(sessions, entry, reason);
            }
        }
        // A waiting tool/question can resume inside the already admitted Turn.
        if existing_scope.is_none()
            && started_turns >= config.max_turns_per_session
            && sessions.has_ready_input(&entry.session_id)?
        {
            let reason = format!(
                "turnLimitExceeded: maximum {} Turns per Session",
                config.max_turns_per_session
            );
            return terminate_failed(sessions, entry, reason);
        }

        // Descendant cancellation may still be joining. Never claim another
        // queued turn after the user has requested a stop.
        if existing_scope.is_none() && !entry.is_admitting() {
            return Ok(AgentDriverSettlement::Cancelled);
        }
        if existing_scope.is_none() && !sessions.has_ready_input(&entry.session_id)? {
            entry.set_phase(AgentLifecyclePhase::Idle)?;
            append_status(sessions, entry, AgentSessionStatus::Idle, None)?;
            return Ok(AgentDriverSettlement::Idle);
        }
        let (turn_id, step_id, step_index, mut prepared_model) = match admit_turn_step(
            sessions,
            entry,
            hooks,
            tools,
            compactions,
            existing_scope,
            metrics.turn_steps,
            config,
        )
        .await?
        {
            TurnAdmission::Ready {
                turn_id,
                step_id,
                step_index,
                prepared_model,
            } => (turn_id, step_id, step_index, *prepared_model),
            TurnAdmission::ContinueLoop => continue,
            TurnAdmission::Settle(settlement) => return Ok(settlement),
        };
        entry.set_scope(Some(AgentActiveScope {
            turn_id: turn_id.clone(),
            step_id: Some(step_id.clone()),
        }))?;
        if let Some(settlement) = run_turn_steps(
            sessions,
            entry,
            hooks,
            tools,
            compactions,
            config,
            &turn_id,
            step_id,
            step_index,
            &mut prepared_model,
        )
        .await?
        {
            return Ok(settlement);
        }
    }
}

fn is_final_child_step(
    subagent: Option<&super::AgentSubagentSession>,
    max_steps_per_turn: Option<usize>,
    step_index: usize,
) -> bool {
    subagent.is_some() && max_steps_per_turn.is_some_and(|limit| limit >= 2 && step_index >= limit)
}

fn step_budget_recoverable(subagent: Option<&super::AgentSubagentSession>) -> bool {
    subagent.is_none_or(|child| child.continuable)
}

fn step_budget_notice(limit: usize, step_index: usize, final_wrap_up: bool) -> String {
    let remaining = limit.saturating_sub(step_index);
    if final_wrap_up {
        format!(
            "Delegated execution budget: this is step {step_index} of {limit}; {remaining} further model steps remain in this turn. Tool calls are disabled for this final step. Synthesize all completed work, collected evidence, remaining work, and blockers directly in your final response. Do not claim unfinished work is complete. A step-budget pause preserves executed actions; the parent may continue an eligible child using send_child_input in the same Session. Never restart completed commands or spawn replacement children to bypass cumulative budgets."
        )
    } else {
        format!(
            "Delegated execution budget: this is step {step_index} of {limit}; {remaining} further model steps remain in this turn. When at most two further steps remain, prioritize verification and report completed work, evidence, remaining work, and blockers to the parent. Do not claim unfinished work is complete. A step-budget pause preserves executed actions; the parent may continue an eligible child using send_child_input in the same Session. Never restart completed commands or spawn replacement children to bypass cumulative budgets."
        )
    }
}

fn step_budget_reason(limit: usize, recoverable: bool) -> String {
    if recoverable {
        format!("stepBudgetReached: maximum {} Steps per Turn", limit)
    } else {
        format!("stepLimitExceeded: maximum {} Steps per Turn", limit)
    }
}

fn child_cumulative_budget_notice(
    budget: &super::AgentSubagentBudget,
    usage: &super::subagent::ChildBudgetUsage,
) -> String {
    let token_limit = budget
        .max_tokens
        .map_or_else(|| "unlimited".into(), |limit| limit.to_string());
    let tool_limit = budget
        .max_tool_calls
        .map_or_else(|| "unlimited".into(), |limit| limit.to_string());
    let mut notice = format!(
        "Cumulative child budget: {} / {} provider-reported total tokens, {} / {} admitted tool calls, {} / {} turns, {} / {} ms elapsed. Tokens include repeated model inputs, not just the final answer; missing provider usage is unknown, not free. These counters never reset on continuation. Keep tool output bounded and reserve budget for a concise handoff.",
        usage.reported_tokens, token_limit, usage.tool_calls, tool_limit,
        usage.turns, budget.max_turns, usage.elapsed_ms, budget.timeout_ms,
    );
    if child_budget_near_limit(budget, usage) {
        notice.push_str(" A cumulative limit is near. Finish with the evidence already collected, completed checks, remaining work and blockers now; avoid starting new exploratory work. Never claim unchecked work is complete. Unless the current turn has an explicitly completed task plan, this handoff is recorded as incomplete even when no plan exists.");
    }
    notice
}

fn child_budget_reminder_message(
    limit: Option<usize>,
    step_index: usize,
    final_wrap_up: bool,
    budget: &super::AgentSubagentBudget,
    usage: &super::subagent::ChildBudgetUsage,
) -> String {
    let mut sections = vec!["[Runtime budget reminder — not a new user request]".to_string()];
    if let Some(limit) = limit {
        sections.push(step_budget_notice(limit, step_index, final_wrap_up));
    }
    sections.push(child_cumulative_budget_notice(budget, usage));
    sections.join("\n")
}

fn child_budget_near_limit(
    budget: &super::AgentSubagentBudget,
    usage: &super::subagent::ChildBudgetUsage,
) -> bool {
    let near_limit = |used: u64, limit: u64| used >= limit.saturating_sub(limit / 5);
    budget
        .max_tokens
        .is_some_and(|limit| near_limit(usage.reported_tokens, limit))
        || budget
            .max_tool_calls
            .is_some_and(|limit| near_limit(u64::from(usage.tool_calls), u64::from(limit)))
        || near_limit(usage.elapsed_ms, budget.timeout_ms)
}

fn child_budget_requires_handoff(
    child: Option<&super::AgentSubagentSession>,
    events: &[super::AgentSessionEvent],
    turn_id: &str,
    now: u64,
) -> bool {
    let Some(child) = child else {
        return false;
    };
    let plan = latest_plan_for_turn(events, turn_id);
    child_budget_near_limit(
        &child.budget,
        &super::subagent::child_budget_usage(events, now),
    ) && (plan.is_empty() || incomplete_plan_for_turn(events, turn_id))
}

fn pause_context_budget(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    compactions: &AgentCompactionManager,
    reason: &str,
) -> Result<(), String> {
    compactions.checkpoint_context(&entry.session_id, reason)?;
    sessions.pause_for_input(&entry.session_id, reason)?;
    entry.set_scope(None)?;
    entry.set_phase(AgentLifecyclePhase::Idle)
}

pub(super) async fn compact_prepared_budget(
    compactions: &AgentCompactionManager,
    session_id: &str,
    turn_id: &str,
    step_id: &str,
    surface_generation: u64,
    budget: &super::ModelSurfaceBudget,
    attempted: &mut bool,
    cancellation: &tokio_util::sync::CancellationToken,
) -> Result<bool, String> {
    if *attempted || budget.fits_hard_limit() {
        return Ok(false);
    }
    *attempted = true;
    let outcome = compactions
        .compact(
            session_id,
            turn_id,
            step_id,
            Some(turn_id),
            "preparedProviderInputBudget",
            budget,
            true,
            cancellation,
        )
        .await?;
    if outcome.previous_generation != surface_generation
        || outcome.surface_generation <= surface_generation
    {
        return Err("prepared context recovery did not advance the expected generation".into());
    }
    Ok(true)
}

pub(super) struct PreStepAssembly {
    pub(super) surface_generation: u64,
    pub(super) permission_mode: Option<super::AgentSessionPermissionMode>,
    pub(super) assembly: super::ModelInputAssembly,
}

enum PreStepOutcome {
    Continue(Option<PreStepAssembly>),
    Stop(String),
}

pub(super) fn assemble_step_input(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    tools: &AgentToolPipeline,
    snapshot: &super::AgentSessionSnapshot,
    turn_id: &str,
    context_window: Option<u64>,
) -> Result<super::ModelInputAssembly, String> {
    let mut assembly = assemble_model_input(
        &snapshot.header,
        model_tools_for(
            entry,
            snapshot.header.target.as_ref(),
            tools.terminal_interactive_tools_enabled(snapshot.header.target.as_ref()),
            tools.vim_bridge_available(snapshot.header.target.as_ref()),
        ),
    );
    if tools.has_live_parent(entry)? {
        assembly
            .tools
            .retain(|tool| !super::user_questions::is_question_tool(&tool.name));
    }
    scope_current_task_context(sessions, snapshot, &mut assembly)?;
    tools.sync_terminal_execution_context_for_window(
        &snapshot.header,
        &snapshot.surface,
        context_window,
        &mut assembly,
    )?;
    append_current_task_plan_context(sessions, snapshot, turn_id, &mut assembly)?;
    Ok(assembly)
}

async fn apply_pre_step_hooks(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    hooks: &AgentHookBus,
    tools: &AgentToolPipeline,
    model: &crate::llm::runtime::PreparedModel,
    compactions: &AgentCompactionManager,
    turn_id: &str,
    step_id: &str,
    step_index: usize,
    retry_policy: RetryPolicy,
) -> Result<PreStepOutcome, String> {
    let compaction_model = entry
        .prepare_utility_model()
        .unwrap_or_else(|_| model.clone());
    let snapshot = sessions.snapshot(&entry.session_id)?;
    let target_kind = if snapshot
        .header
        .target
        .as_ref()
        .is_some_and(|t| t.kind == "remote")
    {
        crate::llm_usage::LlmUsageTargetKind::Remote
    } else {
        crate::llm_usage::LlmUsageTargetKind::Local
    };
    let compactions = compactions.clone().with_model_and_usage(
        compaction_model.adapter.clone(),
        compaction_model.provider.clone(),
        compaction_model
            .provider
            .retry_policy
            .unwrap_or(retry_policy),
        entry.usage_database(),
        compaction_model.route.display_name.clone(),
        target_kind,
    );
    let surface_generation = snapshot.surface.generation;
    let permission_mode = snapshot.header.permission_mode;
    let context_window = crate::llm::catalog::resolve(&model.provider)
        .ok()
        .map(|definition| definition.context_window);
    let assembly = assemble_step_input(sessions, entry, tools, &snapshot, turn_id, context_window)?;
    let mut request = ModelRequest::from_surface(
        "pre-step-budget".into(),
        &snapshot.surface,
        assembly.system_prompt.clone(),
        assembly.tools.clone(),
    );
    tools.apply_ephemeral_terminal_results(&entry.session_id, turn_id, &mut request)?;
    request
        .messages
        .extend(assembly.context.iter().map(|injection| ModelMessage::User {
            content: injection.content.clone(),
        }));
    let pending: Vec<_> = if entry.scope()?.is_some() {
        snapshot
            .inbox
            .next_step
            .into_iter()
            .filter(|message| !snapshot.inbox.paused_ids.contains(&message.message_id))
            .collect()
    } else {
        snapshot
            .inbox
            .next_turn
            .into_iter()
            .filter(|message| !snapshot.inbox.paused_ids.contains(&message.message_id))
            .take(1)
            .chain(
                snapshot
                    .inbox
                    .next_step
                    .into_iter()
                    .filter(|message| !snapshot.inbox.paused_ids.contains(&message.message_id)),
            )
            .collect()
    };
    let has_pending_input = !pending.is_empty();
    let pending_messages: Vec<ModelMessage> = pending
        .into_iter()
        .flat_map(|message| {
            let mut messages = Vec::with_capacity(2);
            if let Some(context) = message.terminal_context {
                messages.push(ModelMessage::User {
                    content: context.model_content(),
                });
            }
            if message.images.is_empty() {
                messages.push(ModelMessage::User {
                    content: crate::ai_attachment::model_content(&message.content),
                });
            } else {
                messages.push(ModelMessage::UserImages {
                    content: crate::ai_attachment::model_content(&message.content),
                    images: message.images,
                    data_urls: Vec::new(),
                });
            }
            messages
        })
        .collect();
    request.messages.extend(pending_messages.clone());
    let mut raw_budget = estimate_request_budget(sessions, &entry.session_id, model, &request)?;
    let has_read_tool_result = assembly
        .tools
        .iter()
        .any(|tool| tool.name == super::tool_output::READ_TOOL_RESULT);
    if raw_budget.estimated_input_tokens >= raw_budget.compaction_target_tokens
        && tools
            .maybe_micro_compact_surface(
                &entry.session_id,
                turn_id,
                step_id,
                raw_budget.clone(),
                has_read_tool_result,
            )
            .await?
    {
        let refreshed_surface = sessions.model_surface(&entry.session_id)?;
        let mut refreshed_request = ModelRequest::from_surface(
            "pre-step-budget".into(),
            &refreshed_surface,
            assembly.system_prompt.clone(),
            assembly.tools.clone(),
        );
        tools.apply_ephemeral_terminal_results(
            &entry.session_id,
            turn_id,
            &mut refreshed_request,
        )?;
        refreshed_request
            .messages
            .extend(assembly.context.iter().map(|injection| ModelMessage::User {
                content: injection.content.clone(),
            }));
        refreshed_request.messages.extend(pending_messages);
        request = refreshed_request;
        raw_budget = estimate_request_budget(sessions, &entry.session_id, model, &request)?;
    }
    let budget = if raw_budget.requires_compaction() {
        compactions.record_budget(&entry.session_id, turn_id, step_id, &request, &raw_budget)?;
        let request = tools
            .bound_request_results(&entry.session_id, turn_id, step_id, request, raw_budget)
            .await?;
        let budget = estimate_request_budget(sessions, &entry.session_id, model, &request)?;
        if budget.requires_compaction() {
            compactions.record_budget(&entry.session_id, turn_id, step_id, &request, &budget)?;
        }
        budget
    } else {
        raw_budget
    };
    let context = AgentPreStepContext {
        session_id: entry.session_id.clone(),
        turn_id: turn_id.to_string(),
        step_id: step_id.to_string(),
        step_index,
        surface_generation,
        budget: budget.clone(),
    };
    let decisions = hooks
        .pre_step(&context)
        .map_err(|error| format!("preStepHookFailed: {error}"))?;
    let mut mutated_surface = false;
    for decision in decisions {
        match decision {
            AgentPreStepDecision::Continue => {}
            #[cfg(test)]
            AgentPreStepDecision::Reject { reason } => {
                return Ok(PreStepOutcome::Stop(format!("preStepRejected: {reason}")))
            }
            #[cfg(test)]
            AgentPreStepDecision::AppendContext {
                message_id,
                label,
                content,
            } => {
                mutated_surface = true;
                sessions.enqueue(
                    &entry.session_id,
                    AgentInboxLane::NextStep,
                    AgentInboxMessage {
                        images: Vec::new(),
                        message_id,
                        client_submission_id: None,
                        content,
                        source: AgentMessageSource::runtime(label),
                        terminal_context: None,
                    },
                )?;
            }
            AgentPreStepDecision::Compact { reason } => {
                mutated_surface = true;
                let active_turn_id = entry.scope()?.map(|scope| scope.turn_id);
                let cancellation = entry.cancellation();
                let result = compactions
                    .compact(
                        &entry.session_id,
                        turn_id,
                        step_id,
                        active_turn_id.as_deref(),
                        &reason,
                        &budget,
                        false,
                        &cancellation,
                    )
                    .await;
                if cancellation.is_cancelled() {
                    return Err("Agent operation cancelled".into());
                }
                if let Err(error) = result {
                    if !budget.fits_hard_limit() {
                        return Ok(PreStepOutcome::Stop(format!("contextBudgetExceeded: {}; {error}. Select a larger-context model or reduce attached input, then continue; completed work is preserved.", budget.diagnostic())));
                    }
                }
            }
        }
    }
    let reusable = (!has_pending_input && !mutated_surface).then_some(PreStepAssembly {
        surface_generation,
        permission_mode,
        assembly,
    });
    Ok(PreStepOutcome::Continue(reusable))
}

enum StepSettlement {
    Completed,
    Incomplete,
    ToolsCompleted,
    Waiting,
    Cancelled,
    BudgetPaused(String),
    Failed(String),
}

fn model_block_has_output(block: &ModelContentBlock) -> bool {
    crate::llm::replay::model_block_has_output(block)
}

fn model_response_has_output(response: &ModelResponse) -> bool {
    response.content.iter().any(|block| {
        (matches!(
            response.finish_reason,
            ModelFinishReason::Length | ModelFinishReason::ContentFilter
        ) || !matches!(block, ModelContentBlock::Reasoning { .. }))
            && model_block_has_output(block)
    })
}

const LEAKED_TOOL_BLOCKS: &[(&str, &str)] = &[
    ("<minimax:tool_call>", "</minimax:tool_call>"),
    ("<tool_call>", "</tool_call>"),
    ("<function_call>", "</function_call>"),
    ("<｜dsml｜function_calls>", "</｜dsml｜function_calls>"),
    ("<|dsml|function_calls>", "</|dsml|function_calls>"),
    ("<｜tool▁calls▁begin｜>", "<｜tool▁calls▁end｜>"),
    ("<|tool_calls_section_begin|>", "<|tool_calls_section_end|>"),
    ("<|tool_call_begin|>", "<|tool_call_end|>"),
];

const UNCLOSED_TOOL_BLOCK_PREFIXES: &[&str] = &[
    "<minimax:tool_call>",
    "<｜dsml｜function_calls>",
    "<|dsml|function_calls>",
    "<｜tool▁calls▁begin｜>",
    "<|tool_calls_section_begin|>",
    "<|tool_call_begin|>",
];

const TOOL_MARKUP_KEYWORDS: &[&str] = &[
    "minimax",
    "tool_call",
    "tool_calls",
    "tool_call_begin",
    "tool_call_end",
    "tool_calls_section_begin",
    "tool_calls_section_end",
    "tool_call_argument_begin",
    "tool_call_argument_end",
    "tool▁call",
    "tool▁calls",
    "tool▁calls▁begin",
    "tool▁calls▁end",
    "tool▁call▁begin",
    "tool▁call▁end",
    "function_call",
    "function_calls",
    "invoke",
    "parameter",
    "dsml",
    "observation",
    "call",
];

fn is_tool_markup_delimiter(ch: char) -> bool {
    matches!(
        ch,
        '<' | '>' | '[' | ']' | '{' | '}' | '/' | ':' | '|' | '~' | '｜'
    )
}

fn classify_tool_markup_word(
    word: &str,
    minimax_count: &mut usize,
    has_strong_anchor: &mut bool,
) -> bool {
    if !TOOL_MARKUP_KEYWORDS.contains(&word) {
        return false;
    }
    if word == "minimax" {
        *minimax_count += 1;
    }
    if matches!(
        word,
        "tool_call"
            | "tool_calls"
            | "tool_call_begin"
            | "tool_call_end"
            | "tool_calls_section_begin"
            | "tool_calls_section_end"
            | "tool_call_argument_begin"
            | "tool_call_argument_end"
            | "tool▁call"
            | "tool▁calls"
            | "tool▁calls▁begin"
            | "tool▁calls▁end"
            | "tool▁call▁begin"
            | "tool▁call▁end"
            | "function_call"
            | "function_calls"
            | "dsml"
    ) {
        *has_strong_anchor = true;
    }
    true
}

fn is_garbled_tool_control_soup(segment: &str) -> bool {
    let mut has_bracket_or_angle = false;
    let mut has_angle_or_colon = false;
    let mut has_strong_anchor = false;
    let mut minimax_count = 0_usize;

    let mut word_start: Option<usize> = None;
    for (idx, ch) in segment.char_indices() {
        if ch.is_whitespace() || is_tool_markup_delimiter(ch) {
            if let Some(start) = word_start.take() {
                if !classify_tool_markup_word(
                    &segment[start..idx],
                    &mut minimax_count,
                    &mut has_strong_anchor,
                ) {
                    return false;
                }
            }
            if matches!(ch, '<' | '>' | '[' | ']' | '|' | '｜') {
                has_bracket_or_angle = true;
            }
            if matches!(ch, '<' | '>' | ':') {
                has_angle_or_colon = true;
            }
        } else if ch.is_ascii_alphanumeric() || ch == '_' || ch == '▁' {
            word_start.get_or_insert(idx);
        } else {
            return false;
        }
    }
    if let Some(start) = word_start {
        if !classify_tool_markup_word(
            &segment[start..],
            &mut minimax_count,
            &mut has_strong_anchor,
        ) {
            return false;
        }
    }

    has_bracket_or_angle
        && (has_strong_anchor || (minimax_count >= 1 && has_angle_or_colon) || minimax_count >= 2)
}

fn is_pure_malformed_tool_markup(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed.starts_with('`') || trimmed.contains("```") {
        return false;
    }
    let lower = trimmed.to_lowercase();
    let mut rest = lower.as_str();
    let mut matched_any = false;
    while !rest.is_empty() {
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        if let Some((open, close_pos, close_len)) =
            LEAKED_TOOL_BLOCKS.iter().find_map(|(open, close)| {
                rest.starts_with(open)
                    .then(|| {
                        rest[open.len()..]
                            .find(close)
                            .map(|pos| (*open, pos, close.len()))
                    })
                    .flatten()
            })
        {
            rest = &rest[open.len() + close_pos + close_len..];
            matched_any = true;
            continue;
        }
        if let Some(prefix) = UNCLOSED_TOOL_BLOCK_PREFIXES
            .iter()
            .find(|prefix| rest.starts_with(*prefix))
        {
            let tail = rest[prefix.len()..].trim_start();
            return tail.is_empty()
                || tail.starts_with('<')
                || tail.starts_with('{')
                || tail.starts_with('[')
                || tail.starts_with("functions.");
        }
        let next_open = LEAKED_TOOL_BLOCKS
            .iter()
            .filter_map(|(open, _)| rest.find(open))
            .filter(|pos| *pos > 0)
            .min()
            .unwrap_or(rest.len());
        let segment = &rest[..next_open];
        if is_garbled_tool_control_soup(segment) {
            rest = &rest[segment.len()..];
            matched_any = true;
            continue;
        }
        return false;
    }
    matched_any
}

fn model_response_is_malformed_tool_markup(response: &ModelResponse) -> bool {
    if matches!(
        response.finish_reason,
        ModelFinishReason::Length | ModelFinishReason::ContentFilter
    ) {
        return false;
    }
    if response
        .content
        .iter()
        .any(|block| matches!(block, ModelContentBlock::ToolCall { .. }))
    {
        return false;
    }
    let mut combined = String::new();
    for block in &response.content {
        if let ModelContentBlock::Text { text } = block {
            if !text.trim().is_empty() {
                if !combined.is_empty() {
                    combined.push('\n');
                }
                combined.push_str(text);
            }
        }
    }
    is_pure_malformed_tool_markup(&combined)
}

fn scope_current_task_context(
    sessions: &AgentSessionStore,
    snapshot: &super::AgentSessionSnapshot,
    assembly: &mut super::ModelInputAssembly,
) -> Result<(), String> {
    let task = sessions.read_events(&snapshot.header.session_id, |events| {
        super::prompt::current_task_context(&snapshot.header, events)
    })?;
    let latest_visible = task.latest_message_id.as_deref().is_some_and(|latest_id| {
        snapshot
            .surface
            .messages
            .iter()
            .any(|message| match message {
                super::AgentSurfaceMessage::User { message_id, .. }
                | super::AgentSurfaceMessage::UserImages { message_id, .. } => {
                    message_id == latest_id
                }
                _ => false,
            })
    });
    super::prompt::set_current_task_context_with_visibility(assembly, &task, latest_visible);
    Ok(())
}

fn is_assembled_context_source(source: &super::AgentMessageSource) -> bool {
    matches!(
        source.producer_id.as_str(),
        "shellspan.runtime-context.v1"
            | "shellspan.agent-instructions.v1"
            | "shellspan.task-plan.v1"
            | "shellspan.terminal-execution-state.v1"
            | "shellspan.mcp-catalog.v1"
            | "shellspan.project-rules.v1"
            | "shellspan.host-memory.v1"
            | "shellspan.user-memory.v1"
    )
}

fn ensure_model_context(
    sessions: &AgentSessionStore,
    session_id: &str,
    turn_id: &str,
    step_id: &str,
    surface: &super::AgentSurfaceSnapshot,
    assembly: &super::ModelInputAssembly,
) -> Result<(), String> {
    let payloads = assembly
        .context
        .iter()
        .filter(|injection| {
            surface
                .messages
                .iter()
                .rev()
                .find_map(|message| match message {
                    super::AgentSurfaceMessage::User {
                        source, content, ..
                    } if source.producer_id == injection.source.producer_id => Some(content),
                    _ => None,
                })
                != Some(&injection.content)
        })
        .cloned()
        .map(|injection| AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: AgentSessionEventPayload::UserMessage {
                message: injection.into_message(format!("message-{}", Uuid::new_v4().simple())),
            },
        })
        .collect::<Vec<_>>();
    if !payloads.is_empty() {
        sessions.append_batch(session_id, payloads)?;
    }
    Ok(())
}

fn model_tools_for(
    entry: &AgentEntry,
    target: Option<&super::AgentSessionTarget>,
    interactive_terminal_enabled: bool,
    vim_bridge_available: bool,
) -> Vec<super::ModelToolDefinition> {
    let mut tools = model_tools_with_terminal_interaction(interactive_terminal_enabled);
    if vim_bridge_available {
        tools.extend(super::model_tools::vim_model_tools());
    }
    let Some(scope) = entry.capability_scope() else {
        return tools;
    };
    let local_sandboxed = target.is_some_and(super::AgentSessionTarget::requires_local_sandbox);
    tools
        .into_iter()
        // Human input has its own live-root admission boundary, independent of
        // historical native capability scopes retained by a resumed root.
        // Local-sandboxed roots must remain strictly bounded by LOCAL_SANDBOX_ALLOWED_TOOLS
        // and cannot invoke app_* orchestration tools that escape sandbox isolation.
        .filter(|tool| {
            (super::user_questions::is_question_tool(&tool.name)
                || (super::app_actions::is_app_control_tool(&tool.name)
                    && entry.subagent.is_none()
                    && !local_sandboxed)
                || (super::memory::is_memory_tool(&tool.name) && entry.subagent.is_none())
                || (super::skill_proposals::is_proposal_tool(&tool.name)
                    && entry.subagent.is_none()
                    && scope
                        .tool_names
                        .iter()
                        .any(|name| name == super::skills::SKILL_TOOL))
                || scope.tool_names.iter().any(|name| name == &tool.name))
                && (!super::app_actions::is_root_only_app_tool(&tool.name)
                    || entry.subagent.is_none())
                && (tool.name != super::tool_output::READ_TOOL_RESULT
                    || scope.effects.contains(&super::AgentSessionEffect::ReadOnly))
        })
        .collect()
}

pub(super) fn current_unix_ms() -> Result<u64, String> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "system clock is before the Unix epoch".to_string())?
        .as_millis() as u64)
}

#[cfg(test)]
fn current_task_events(events: &[super::AgentSessionEvent]) -> &[super::AgentSessionEvent] {
    let start = events
        .iter()
        .rposition(|event| matches!(event.payload, AgentSessionEventPayload::SessionResumed {}))
        .map_or(0, |index| index + 1);
    &events[start..]
}

#[cfg(test)]
fn consumed_model_tokens(events: &[super::AgentSessionEvent]) -> u64 {
    current_task_events(events)
        .iter()
        .filter_map(|event| match &event.payload {
            AgentSessionEventPayload::RequestContext { input_tokens, .. } => *input_tokens,
            AgentSessionEventPayload::RequestUsage { usage, .. } => usage.output_tokens,
            _ => None,
        })
        .fold(0_u64, u64::saturating_add)
}

#[cfg(test)]
fn active_duration_ms(events: &[super::AgentSessionEvent], now: u64) -> u64 {
    let mut running_since = None;
    let mut total = 0_u64;
    for event in current_task_events(events) {
        if let AgentSessionEventPayload::AgentStatus { status, .. } = event.payload {
            if status == AgentSessionStatus::Running {
                running_since.get_or_insert(event.time_unix_ms);
            } else if let Some(start) = running_since.take() {
                total = total.saturating_add(event.time_unix_ms.saturating_sub(start));
            }
        }
    }
    if let Some(start) = running_since {
        total = total.saturating_add(now.saturating_sub(start));
    }
    total
}

#[derive(Debug, PartialEq, Eq)]
enum TaskBudgetOutcome {
    Pause(String),
    Fail(String),
}

fn active_time_budget_recoverable(subagent: Option<&super::AgentSubagentSession>) -> bool {
    subagent.is_none()
}

fn active_time_budget_reason(maximum_ms: u64, recoverable: bool) -> String {
    if recoverable {
        format!("activeTimeBudgetReached: maximum {} active ms", maximum_ms)
    } else {
        format!("taskActiveTimeExceeded: maximum {} active ms", maximum_ms)
    }
}

fn active_duration_for_session(
    metrics: &super::driver_metrics::DriverMetrics,
    subagent: Option<&super::AgentSubagentSession>,
    now_unix_ms: u64,
    live_now: Option<std::time::Instant>,
) -> u64 {
    if active_time_budget_recoverable(subagent) {
        metrics.turn_active_duration_ms_at(now_unix_ms, live_now)
    } else {
        metrics.active_duration_ms_at(now_unix_ms, live_now)
    }
}

fn check_task_budget(
    metrics: &super::driver_metrics::DriverMetrics,
    config: AgentDriverConfig,
    subagent: Option<&super::AgentSubagentSession>,
    live_now: Option<std::time::Instant>,
) -> Result<Option<TaskBudgetOutcome>, String> {
    if config.max_model_tokens_per_session > 0
        && metrics.model_tokens >= config.max_model_tokens_per_session
    {
        return Ok(Some(TaskBudgetOutcome::Fail(format!(
            "taskTokenBudgetExceeded: maximum {} estimated model tokens",
            config.max_model_tokens_per_session
        ))));
    }
    if active_duration_for_session(metrics, subagent, current_unix_ms()?, live_now)
        >= config.max_active_duration_ms
    {
        let recoverable = active_time_budget_recoverable(subagent);
        let reason = active_time_budget_reason(config.max_active_duration_ms, recoverable);
        return Ok(Some(if recoverable {
            TaskBudgetOutcome::Pause(reason)
        } else {
            TaskBudgetOutcome::Fail(reason)
        }));
    }
    Ok(None)
}

#[cfg(test)]
fn task_budget_failure(
    metrics: &super::driver_metrics::DriverMetrics,
    config: AgentDriverConfig,
) -> Result<Option<String>, String> {
    if config.max_model_tokens_per_session > 0
        && metrics.model_tokens >= config.max_model_tokens_per_session
    {
        return Ok(Some(format!(
            "taskTokenBudgetExceeded: maximum {} estimated model tokens",
            config.max_model_tokens_per_session
        )));
    }
    if metrics.active_duration_ms(current_unix_ms()?) >= config.max_active_duration_ms {
        return Ok(Some(format!(
            "taskActiveTimeExceeded: maximum {} active ms",
            config.max_active_duration_ms
        )));
    }
    Ok(None)
}

fn stop_for_token_budget(
    compactions: &AgentCompactionManager,
    session_id: &str,
    turn_id: &str,
    step_id: &str,
    maximum_tokens: u64,
    cancellation: &tokio_util::sync::CancellationToken,
) -> StepSettlement {
    let checkpoint = compactions.checkpoint_task_budget(
        session_id,
        turn_id,
        step_id,
        maximum_tokens,
        super::TaskBudgetCheckpointStage::Exhausted,
        cancellation,
    );
    if cancellation.is_cancelled() {
        return StepSettlement::Cancelled;
    }
    StepSettlement::Failed(format!(
        "taskTokenBudgetExceeded: maximum {} estimated model tokens{}",
        maximum_tokens,
        if checkpoint.is_err() {
            "; checkpointUnavailable"
        } else {
            ""
        },
    ))
}

#[cfg(test)]
fn no_progress_reason(
    events: &[super::AgentSessionEvent],
    turn_id: &str,
    config: AgentDriverConfig,
) -> Option<String> {
    let mut progress = super::driver_progress::LoopProgress::default();
    for event in events
        .iter()
        .filter(|event| event.turn_id.as_deref() == Some(turn_id))
    {
        progress.observe(event);
    }
    no_progress_from_counts(progress.counts(turn_id), config)
}

fn no_progress_from_counts(
    (_failures, repetitions): (usize, usize),
    config: AgentDriverConfig,
) -> Option<String> {
    (config.max_identical_tool_steps > 0 && repetitions >= config.max_identical_tool_steps).then(
        || {
            format!(
                "noProgress: a tool cycle repeated {} times without new results",
                config.max_identical_tool_steps
            )
        },
    )
}

fn recover_loop_if_possible(
    sessions: &AgentSessionStore,
    session_id: &str,
    turn_id: &str,
    reason: Option<String>,
    queued_turn: bool,
) -> Result<Option<String>, String> {
    let Some(reason) = reason else {
        return Ok(None);
    };
    if queued_turn || sessions.loop_recovery_used(session_id, turn_id)? {
        return Ok(Some(reason));
    }
    let step_id = sessions
        .read_turn_events(session_id, |events| {
            events
                .iter()
                .rev()
                .find(|event| event.turn_id.as_deref() == Some(turn_id) && event.step_id.is_some())
                .and_then(|event| event.step_id.clone())
        })?
        .ok_or("Loop recovery requires a recorded tool step")?;
    sessions.append(session_id, Some(turn_id.into()), Some(step_id), AgentSessionEventPayload::UserMessage {
        message: super::AgentInboxMessage {
            images: Vec::new(), message_id: format!("message-{}", Uuid::new_v4().simple()),
            client_submission_id: None,
            content: "Potential tool loop detected: the same calls and results have repeated. Review the tool errors and choose a materially different approach that makes progress. For oversized writes, create a smaller initial file and apply focused patches within the tool limits. Avoid repeating unchanged reads or failed edits. If blocked, explain the blocker. Another detected loop will stop this run.".into(),
            source: super::AgentMessageSource::runtime("loop-recovery".into()), terminal_context: None,
        }
    })?;
    Ok(None)
}

// File reads, plan updates and changing patch syntax are not successful edits.
// Only a verified write to the same target/path or new user input resets its streak.
#[cfg(test)]
fn failed_file_edit_streak(events: &[super::AgentSessionEvent], turn_id: &str) -> usize {
    let mut calls = BTreeMap::new();
    let mut failures = BTreeMap::new();
    for event in events
        .iter()
        .filter(|event| event.turn_id.as_deref() == Some(turn_id))
    {
        match &event.payload {
            AgentSessionEventPayload::UserMessage { message }
                if message.source.kind == super::AgentMessageSourceKind::User =>
            {
                calls.clear();
                failures.clear();
            }
            AgentSessionEventPayload::ToolCall { call }
                if matches!(
                    call.name.as_str(),
                    "apply_patch" | "write_file" | "edit_file"
                ) =>
            {
                calls.insert(call.call_id.as_str(), call);
            }
            AgentSessionEventPayload::ToolResult {
                call_id,
                status,
                summary,
                data,
                ..
            } => {
                let Some(call) = calls.remove(call_id.as_str()) else {
                    continue;
                };
                let path = if call.name == "apply_patch" {
                    call.arguments.pointer("/preconditions/0/path")
                } else {
                    call.arguments.get("path")
                };
                let Some(path) = path.and_then(serde_json::Value::as_str) else {
                    continue;
                };
                let key = (
                    call.target.as_ref().map(|target| target.target_id.as_str()),
                    path,
                );
                // Patch validation runs during preparation, whose failures are
                // recorded as Rejected rather than Failed. Do not count user or
                // policy denials as malformed edits.
                let preparation_error = *status == super::AgentToolResultStatus::Rejected
                    && [
                        "apply_patch ",
                        "write_file ",
                        "edit_file ",
                        "invalid apply_patch ",
                        "invalid write_file ",
                        "invalid edit_file ",
                    ]
                    .iter()
                    .any(|prefix| summary.starts_with(prefix));
                if *status == super::AgentToolResultStatus::Failed || preparation_error {
                    *failures.entry(key).or_insert(0_usize) += 1;
                } else if *status == super::AgentToolResultStatus::Completed {
                    let Some(data) = data else { continue };
                    let digest_data = if matches!(call.name.as_str(), "apply_patch" | "edit_file") {
                        data.pointer("/files/0")
                    } else {
                        Some(data)
                    };
                    let before = digest_data.and_then(|value| value.get("beforeSha256"));
                    let after = digest_data.and_then(|value| value.get("afterSha256"));
                    let wrote = data.get("applied").or_else(|| data.get("written"))
                        == Some(&serde_json::Value::Bool(true));
                    if wrote
                        && data.get("verified") == Some(&serde_json::Value::Bool(true))
                        && after.and_then(serde_json::Value::as_str).is_some()
                        && before != after
                    {
                        failures.remove(&key);
                    }
                }
            }
            _ => {}
        }
    }
    failures.values().copied().max().unwrap_or(0)
}

#[cfg(test)]
fn repeated_tool_step_streak(events: &[super::AgentSessionEvent], turn_id: &str) -> usize {
    repeated_tool_step_streak_bounded(events, turn_id, usize::MAX)
}

#[cfg(test)]
fn repeated_tool_step_streak_bounded(
    events: &[super::AgentSessionEvent],
    turn_id: &str,
    limit: usize,
) -> usize {
    // Visit each event once; never scan the full log again for each StepEnd.
    let mut signatures = std::collections::VecDeque::new();
    let mut steps: BTreeMap<&str, Vec<&super::AgentSessionEvent>> = BTreeMap::new();
    let mut progress = std::collections::HashSet::new();
    let mut evidence = std::collections::HashSet::new();
    for event in events {
        if event.turn_id.as_deref() != Some(turn_id) {
            continue;
        }
        let Some(step_id) = event.step_id.as_deref() else {
            continue;
        };
        let made_progress = match &event.payload {
            AgentSessionEventPayload::TaskEvidence { kind, summary, .. } => {
                evidence.insert((kind, summary))
            }
            AgentSessionEventPayload::UserMessage { message } => {
                message.source.kind == super::AgentMessageSourceKind::User
            }
            AgentSessionEventPayload::ToolApproval {
                status: super::AgentToolApprovalStatus::Approved,
                approval_id: Some(_),
                ..
            }
            | AgentSessionEventPayload::QuestionActionAnswered { .. } => true,
            AgentSessionEventPayload::QuestionAnswered { submission, .. } => {
                !submission.client_operation_id.starts_with("reused-")
            }
            _ => false,
        };
        if made_progress {
            progress.insert(step_id);
        }
        match &event.payload {
            AgentSessionEventPayload::ToolCall { .. }
            | AgentSessionEventPayload::ToolResult { .. }
            | AgentSessionEventPayload::TaskPlan { .. } => {
                steps.entry(step_id).or_default().push(event)
            }
            AgentSessionEventPayload::StepEnd { reason } => {
                let step = steps.remove(step_id).unwrap_or_default();
                let reset = progress.remove(step_id);
                if reset || reason != "toolsCompleted" {
                    signatures.clear();
                }
                if reason == "toolsCompleted" {
                    if let Some(signature) = tool_step_signature(&step) {
                        signatures.push_front(signature);
                        signatures.truncate(limit);
                    } else {
                        signatures.clear();
                    }
                }
            }
            _ => {}
        }
    }
    let mut longest = 0;
    for period in 1..=5.min(signatures.len() / 2) {
        let count = signatures
            .iter()
            .enumerate()
            .take_while(|(index, signature)| *signature == &signatures[index % period])
            .count();
        if count >= 2 * period {
            longest = longest.max(count / period);
        }
    }
    longest.max(signatures.len().min(1))
}

pub(super) fn tool_step_signature(
    step_events: &[&super::AgentSessionEvent],
) -> Option<Vec<serde_json::Value>> {
    let mut signature = Vec::new();
    for event in step_events {
        let AgentSessionEventPayload::ToolCall { call } = &event.payload else {
            continue;
        };
        let result = step_events
            .iter()
            .find_map(|candidate| match &candidate.payload {
                AgentSessionEventPayload::ToolResult {
                    call_id,
                    name,
                    status,
                    summary,
                    data,
                    ..
                } if call_id == &call.call_id => Some((name, status, summary, data)),
                _ => None,
            })?;
        if call.name == "update_plan" && *result.1 == super::AgentToolResultStatus::Completed {
            // Plan bookkeeping alone is not observable tool progress.
            signature.push(serde_json::json!([call.name, result.1]));
            continue;
        }
        signature.push(serde_json::json!([
            call.name,
            call.arguments,
            call.target.as_ref().map(|target| &target.target_id),
            result.0,
            result.1,
            result.2,
            result.3.as_ref().map(normalize_tool_data),
        ]));
    }
    (!signature.is_empty()).then_some(signature)
}

fn normalize_tool_data(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(fields) => serde_json::Value::Object(
            fields
                .iter()
                .filter(|(key, _)| {
                    !matches!(
                        key.as_str(),
                        "callId"
                            | "processHandle"
                            | "durationMs"
                            | "startedAtUnixMs"
                            | "completedAtUnixMs"
                            | "collectedAtUnixMs"
                            | "collectionStartedAtUnixMs"
                            | "collectionCompletedAtUnixMs"
                            | "evidenceRef"
                            | "nativeCallId"
                    )
                })
                .map(|(key, value)| (key.clone(), normalize_tool_data(value)))
                .collect(),
        ),
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.iter().map(normalize_tool_data).collect())
        }
        _ => value.clone(),
    }
}

fn subagent_budget_failure(
    subagent: Option<&super::AgentSubagentSession>,
    events: &[super::AgentSessionEvent],
) -> Result<Option<String>, String> {
    let Some(subagent) = subagent else {
        return Ok(None);
    };
    let tool_calls = super::tool_pipeline::admitted_tool_calls(events);
    if let Some(limit) = subagent
        .budget
        .max_tool_calls
        .filter(|limit| tool_calls > *limit)
    {
        return Ok(Some(format!(
            "subagentToolBudgetExceeded: maximum {} calls",
            limit
        )));
    }
    let tokens = events
        .iter()
        .filter_map(|event| match event.payload {
            AgentSessionEventPayload::RequestUsage { usage, .. } => usage.total_tokens,
            _ => None,
        })
        .fold(0_u64, u64::saturating_add);
    if let Some(limit) = subagent.budget.max_tokens.filter(|limit| tokens > *limit) {
        return Ok(Some(format!(
            "subagentTokenBudgetExceeded: maximum {} tokens",
            limit
        )));
    }
    let created = events
        .first()
        .map(|event| event.time_unix_ms)
        .ok_or_else(|| "subagent Session log is empty".to_string())?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "system clock is before the Unix epoch".to_string())?
        .as_millis() as u64;
    if now.saturating_sub(created) > subagent.budget.timeout_ms {
        return Ok(Some(format!(
            "subagentTimeout: maximum {} ms",
            subagent.budget.timeout_ms
        )));
    }
    Ok(None)
}

fn output_limit_continuation_count(events: &[super::AgentSessionEvent], turn_id: &str) -> usize {
    events
        .iter()
        .filter(|event| {
            event.turn_id.as_deref() == Some(turn_id)
                && matches!(&event.payload, AgentSessionEventPayload::StepEnd { reason }
                    if reason == "outputLimitContinuation")
        })
        .count()
}

fn settle_output_limit(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    turn_id: &str,
    step_id: &str,
    request_id: &str,
    partial: Vec<AgentAssistantContentBlock>,
    usage: Option<AgentTokenUsage>,
) -> Result<StepSettlement, String> {
    let continuation_count = sessions.read_turn_events(&entry.session_id, |events| {
        output_limit_continuation_count(events, turn_id)
    })?;
    let continue_turn = continuation_count < 2;
    let mut payloads = Vec::new();
    if !partial.is_empty() {
        payloads.push(AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: AgentSessionEventPayload::AssistantMessage {
                message_id: format!("message-{}", Uuid::new_v4().simple()),
                content: partial,
                usage: usage.unwrap_or_default(),
                stop_reason: AgentStopReason::Length,
                interrupted: true,
                replay: None,
            },
        });
    }
    if let Some(usage) = usage {
        payloads.push(AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: AgentSessionEventPayload::RequestUsage {
                request_id: request_id.to_string(),
                usage,
                finish_reason: AgentStopReason::Length,
            },
        });
    }
    if continue_turn {
        payloads.push(AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: AgentSessionEventPayload::UserMessage {
                message: super::AgentInboxMessage {
                    images: Vec::new(),
                    message_id: format!("message-{}", Uuid::new_v4().simple()),
                    client_submission_id: None,
                    content: "The previous model response reached its output limit. Any unfinished tool call was discarded and did not execute. Continue the same task with a smaller complete next action. Inspect uncertain outcomes using only the tools supplied in the current request; successful tool results establish what was saved. Keep commentary brief, preserve completed work, and wait for each operation result before continuing. Complete the remaining functionality and verify it before reporting success; do not substitute placeholders or stop after the first section.".into(),
                    source: super::AgentMessageSource::runtime("output-limit-continuation".into()),
                    terminal_context: None,
                },
            },
        });
    }
    payloads.push(AgentScopedPayload {
        turn_id: Some(turn_id.to_string()),
        step_id: Some(step_id.to_string()),
        payload: AgentSessionEventPayload::StepEnd {
            reason: if continue_turn {
                "outputLimitContinuation"
            } else {
                "outputLimit"
            }
            .into(),
        },
    });
    sessions.append_batch(&entry.session_id, payloads)?;
    entry.set_scope(Some(AgentActiveScope {
        turn_id: turn_id.to_string(),
        step_id: None,
    }))?;
    Ok(if continue_turn {
        StepSettlement::ToolsCompleted
    } else {
        StepSettlement::Failed(
            "outputLimit: AI provider repeatedly reached its output token limit".into(),
        )
    })
}

async fn commit_response(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    tools: &AgentToolPipeline,
    turn_id: &str,
    step_id: &str,
    request_id: &str,
    skip_completion_check: bool,
    response: ModelResponse,
) -> Result<StepSettlement, String> {
    if entry.cancellation().is_cancelled() {
        return Ok(StepSettlement::Cancelled);
    }
    let ModelResponse {
        content: model_content,
        finish_reason,
        usage: model_usage,
        replay: _,
        replay_envelope,
    } = response;
    let replay = replay_envelope.ok_or_else(|| {
        "REPLAY_CAPTURE_MISSING: successful prepared response has no replay envelope".to_string()
    })?;
    // Providers may emit whitespace-only text beside valid reasoning/tool calls.
    // Drop only empty blocks before durable validation; retain all whitespace in
    // meaningful content, including code and formatted answers.
    let model_content = model_content
        .into_iter()
        .filter(model_block_has_output)
        .collect::<Vec<_>>();
    if model_content.is_empty() {
        return Ok(StepSettlement::Failed(
            "emptyResponse: AI provider returned no text or tool calls".into(),
        ));
    }
    if finish_reason == ModelFinishReason::Length {
        // A length stop is a valid partial response. Keep its text, but never
        // execute tool calls whose arguments may have been cut off.
        let partial = model_content
            .into_iter()
            .filter_map(|block| match block {
                ModelContentBlock::Text { text } => Some(AgentAssistantContentBlock::Text { text }),
                ModelContentBlock::Reasoning { text, .. } => {
                    Some(AgentAssistantContentBlock::Reasoning {
                        text,
                        provider_item: None,
                    })
                }
                ModelContentBlock::ToolCall { .. } => None,
            })
            .collect::<Vec<_>>();
        return settle_output_limit(
            sessions,
            entry,
            turn_id,
            step_id,
            request_id,
            partial,
            Some(token_usage(model_usage)),
        );
    }
    let model_tool_calls = model_content
        .iter()
        .filter_map(|block| match block {
            ModelContentBlock::ToolCall { call } => Some(call.clone()),
            _ => None,
        })
        .collect::<Vec<_>>();
    let tool_calls = model_tool_calls
        .iter()
        .cloned()
        .map(recorded_tool_call)
        .collect::<Vec<_>>();
    let has_ephemeral_tool_arguments = model_tool_calls
        .iter()
        .any(|call| super::model::tool_call_arguments_are_ephemeral(&call.name, &call.arguments));
    let usage = token_usage(model_usage);
    let stop_reason = stop_reason(finish_reason);
    // The Assistant event and its replay envelope bind the same redacted
    // projection. Raw tool arguments remain above for policy/collision checks.
    let committed_model_content = crate::llm::replay::committed_model_content(&model_content)
        .map_err(crate::llm::replay::replay_error_string)?;
    let content = committed_model_content
        .into_iter()
        .map(|block| match block {
            ModelContentBlock::Text { text } => AgentAssistantContentBlock::Text { text },
            ModelContentBlock::Reasoning { text, .. } => AgentAssistantContentBlock::Reasoning {
                text,
                provider_item: None,
            },
            ModelContentBlock::ToolCall { call } => AgentAssistantContentBlock::ToolCall {
                call: Box::new(recorded_tool_call(call)),
            },
        })
        .collect();
    let message_id = format!("message-{}", Uuid::new_v4().simple());
    let mut assistant_payload = AgentSessionEventPayload::AssistantMessage {
        message_id,
        content,
        usage,
        stop_reason,
        interrupted: false,
        replay: (!has_ephemeral_tool_arguments)
            .then(|| super::AgentStoredReplay::inline(replay.clone())),
    };
    if !super::event_payload_fits_inline_replay_boundary(
        &entry.session_id,
        Some(turn_id),
        Some(step_id),
        &assistant_payload,
    )? && !has_ephemeral_tool_arguments
    {
        let stored = tools.store_replay_artifact(&entry.session_id, &replay)?;
        let AgentSessionEventPayload::AssistantMessage {
            replay: destination,
            ..
        } = &mut assistant_payload
        else {
            unreachable!("assistant payload remains an assistant message");
        };
        *destination = Some(stored);
    }
    if !super::event_payload_fits_storage_boundary(
        &entry.session_id,
        Some(turn_id),
        Some(step_id),
        &assistant_payload,
    )? {
        return Err(
            "assistantResponseTooLarge: assistant content exceeds the durable event boundary"
                .into(),
        );
    }
    let mut payloads = vec![
        AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: assistant_payload,
        },
        AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: AgentSessionEventPayload::RequestUsage {
                request_id: request_id.to_string(),
                usage,
                finish_reason: stop_reason,
            },
        },
    ];
    if entry.cancellation().is_cancelled() {
        return Ok(StepSettlement::Cancelled);
    }
    if tool_calls.is_empty() {
        let now = current_unix_ms()?;
        let budget_handoff = sessions.read_events(&entry.session_id, |events| {
            child_budget_requires_handoff(entry.subagent.as_ref(), events, turn_id, now)
        })?;
        let completion = sessions.read_turn_events(&entry.session_id, |events| {
            text_response_completion_for_step(
                events,
                turn_id,
                budget_handoff,
                skip_completion_check,
            )
        })?;
        if completion == TextResponseCompletion::CheckPlan {
            payloads.push(AgentScopedPayload {
                turn_id: Some(turn_id.to_string()),
                step_id: Some(step_id.to_string()),
                payload: AgentSessionEventPayload::UserMessage {
                    message: super::AgentInboxMessage {
                        images: Vec::new(),
                        message_id: format!("message-{}", Uuid::new_v4().simple()),
                        client_submission_id: None,
                        content: "The recorded task plan still has unfinished steps. Continue the task with the available tools, update the plan when work is done, or clearly explain what blocks completion. Do not claim the task is complete while plan steps remain open.".into(),
                        source: super::AgentMessageSource::runtime("completion-check".into()),
                        terminal_context: None,
                    },
                },
            });
        }
        payloads.push(AgentScopedPayload {
            turn_id: Some(turn_id.to_string()),
            step_id: Some(step_id.to_string()),
            payload: AgentSessionEventPayload::StepEnd {
                reason: match completion {
                    TextResponseCompletion::CheckPlan => "completionCheck",
                    TextResponseCompletion::Incomplete => "incomplete",
                    TextResponseCompletion::Completed => "completed",
                }
                .into(),
            },
        });
        sessions.append_batch(&entry.session_id, payloads)?;
        entry.set_scope(Some(AgentActiveScope {
            turn_id: turn_id.to_string(),
            step_id: None,
        }))?;
        return Ok(match completion {
            TextResponseCompletion::CheckPlan => StepSettlement::ToolsCompleted,
            TextResponseCompletion::Incomplete => StepSettlement::Incomplete,
            TextResponseCompletion::Completed => StepSettlement::Completed,
        });
    }

    sessions.append_batch(&entry.session_id, payloads)?;
    match tools
        .process_model_calls(entry, turn_id, step_id, request_id, model_tool_calls)
        .await?
    {
        ToolPipelineSettlement::Completed => Ok(StepSettlement::ToolsCompleted),
        ToolPipelineSettlement::Waiting => Ok(StepSettlement::Waiting),
        ToolPipelineSettlement::Cancelled => Ok(StepSettlement::Cancelled),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TextResponseCompletion {
    CheckPlan,
    Incomplete,
    Completed,
}

#[cfg(test)]
pub(super) fn text_response_completion(
    events: &[super::AgentSessionEvent],
    turn_id: &str,
    budget_handoff: bool,
) -> TextResponseCompletion {
    text_response_completion_for_step(events, turn_id, budget_handoff, false)
}

pub(super) fn text_response_completion_for_step(
    events: &[super::AgentSessionEvent],
    turn_id: &str,
    budget_handoff: bool,
    skip_completion_check: bool,
) -> TextResponseCompletion {
    if budget_handoff {
        return TextResponseCompletion::Incomplete;
    }
    let checked = skip_completion_check
        || events.iter().any(|event| {
            event.turn_id.as_deref() == Some(turn_id)
                && matches!(&event.payload, AgentSessionEventPayload::StepEnd { reason } if reason == "completionCheck")
        });
    if !checked && plan_needs_completion_check(events, turn_id) {
        TextResponseCompletion::CheckPlan
    } else if incomplete_plan_for_turn(events, turn_id)
        || !super::user_questions::can_complete_turn(events, turn_id)
        || !super::skill_proposals::can_complete_turn(events, turn_id)
    {
        TextResponseCompletion::Incomplete
    } else {
        TextResponseCompletion::Completed
    }
}

fn append_current_task_plan_context(
    sessions: &AgentSessionStore,
    snapshot: &super::AgentSessionSnapshot,
    turn_id: &str,
    assembly: &mut super::ModelInputAssembly,
) -> Result<(), String> {
    if let Some(plan) = &snapshot.task.plan {
        let current_turn_owns_plan =
            sessions.read_turn_events(&snapshot.header.session_id, |events| {
                events.iter().any(|event| {
                    event.turn_id.as_deref() == Some(turn_id)
                        && matches!(event.payload, AgentSessionEventPayload::TaskPlan { .. })
                })
            })?;
        super::prompt::append_task_plan_context(assembly, Some(plan), current_turn_owns_plan);
    } else {
        super::prompt::append_task_plan_context(assembly, None, false);
    }
    Ok(())
}

pub(super) fn incomplete_plan_for_turn(events: &[super::AgentSessionEvent], turn_id: &str) -> bool {
    latest_plan_for_turn(events, turn_id)
        .iter()
        .any(|step| step.status != super::AgentPlanStepStatus::Completed)
}

fn plan_needs_completion_check(events: &[super::AgentSessionEvent], turn_id: &str) -> bool {
    latest_plan_for_turn(events, turn_id).iter().any(|step| {
        matches!(
            step.status,
            super::AgentPlanStepStatus::Pending | super::AgentPlanStepStatus::InProgress
        )
    })
}

fn latest_plan_for_turn<'a>(
    events: &'a [super::AgentSessionEvent],
    turn_id: &str,
) -> &'a [super::AgentPlanStep] {
    events
        .iter()
        .rev()
        .find_map(|event| match &event.payload {
            AgentSessionEventPayload::TaskPlan { steps, .. }
                if event.turn_id.as_deref() == Some(turn_id) =>
            {
                Some(steps.as_slice())
            }
            _ => None,
        })
        .unwrap_or_default()
}

const TASK_PLAN_REMINDER_STEP_INTERVAL: usize = 5;
const TASK_PLAN_REMINDER_MAX_STEPS: usize = 32;
const TASK_PLAN_REMINDER_MAX_TITLE_CHARS: usize = 160;

fn truncate_reminder_title(title: &str) -> String {
    let mut chars = title.chars();
    let prefix = chars
        .by_ref()
        .take(TASK_PLAN_REMINDER_MAX_TITLE_CHARS)
        .collect::<String>();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

pub(super) fn task_plan_progress_reminder_message(
    events: &[super::AgentSessionEvent],
    turn_id: &str,
) -> Option<String> {
    let (latest_plan_index, steps) =
        events
            .iter()
            .enumerate()
            .rev()
            .find_map(|(index, event)| match &event.payload {
                AgentSessionEventPayload::TaskPlan { steps, .. }
                    if event.turn_id.as_deref() == Some(turn_id) =>
                {
                    Some((index, steps.as_slice()))
                }
                _ => None,
            })?;
    let mut in_progress = 0usize;
    let mut pending = 0usize;
    for step in steps {
        match step.status {
            super::AgentPlanStepStatus::InProgress => in_progress += 1,
            super::AgentPlanStepStatus::Pending => pending += 1,
            _ => {}
        }
    }
    if in_progress == 0 && pending == 0 {
        return None;
    }
    let mut work_steps = std::collections::HashSet::new();
    for event in &events[latest_plan_index + 1..] {
        if event.turn_id.as_deref() != Some(turn_id) {
            continue;
        }
        if let AgentSessionEventPayload::ToolResult { name, .. } = &event.payload {
            if name != "update_plan" {
                if let Some(step_id) = event.step_id.as_deref() {
                    work_steps.insert(step_id);
                }
            }
        }
    }
    let stale_steps = work_steps.len();
    if stale_steps < TASK_PLAN_REMINDER_STEP_INTERVAL
        || !stale_steps.is_multiple_of(TASK_PLAN_REMINDER_STEP_INTERVAL)
    {
        return None;
    }
    let compact_steps = steps
        .iter()
        .take(TASK_PLAN_REMINDER_MAX_STEPS)
        .map(|step| {
            serde_json::json!({
                "id": step.id,
                "status": step.status,
                "title": truncate_reminder_title(&step.title),
            })
        })
        .collect::<Vec<_>>();
    let omitted = steps.len().saturating_sub(compact_steps.len());
    let overflow_note = if omitted > 0 {
        format!(" (+{omitted} more steps)")
    } else {
        String::new()
    };
    Some(format!(
        "[Runtime task-plan reminder — not a new user request] {} tool steps have completed since the last update_plan call, and the current turn's plan still has {} inProgress and {} pending steps. If any step's state changed based on observed tool results, call update_plan now before continuing so progress stays current (mark verified steps completed, keep the active step inProgress, or mark blocked/failed with details); if the active step is still unchanged, continue without an extra update_plan call. Current steps: {}{}",
        stale_steps,
        in_progress,
        pending,
        serde_json::to_string(&compact_steps).expect("compact task plan is JSON-serializable"),
        overflow_note,
    ))
}

fn append_interrupted_message(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    turn_id: &str,
    step_id: &str,
    partial: Vec<AgentAssistantContentBlock>,
    stop_reason: AgentStopReason,
) -> Result<(), String> {
    sessions.append(
        &entry.session_id,
        Some(turn_id.to_string()),
        Some(step_id.to_string()),
        AgentSessionEventPayload::AssistantMessage {
            message_id: format!("message-{}", Uuid::new_v4().simple()),
            content: partial,
            usage: AgentTokenUsage::default(),
            stop_reason,
            interrupted: true,
            replay: None,
        },
    )?;
    Ok(())
}

fn token_usage(usage: super::ModelUsage) -> AgentTokenUsage {
    AgentTokenUsage {
        uncached_input_tokens: usage.uncached_input_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cache_write_tokens: usage.cache_write_tokens,
        output_tokens: usage.output_tokens,
        reasoning_tokens: usage.reasoning_tokens,
        total_tokens: usage.total_tokens,
    }
}

fn stop_reason(reason: ModelFinishReason) -> AgentStopReason {
    match reason {
        ModelFinishReason::Stop => AgentStopReason::Stop,
        ModelFinishReason::ToolCalls => AgentStopReason::ToolCalls,
        ModelFinishReason::Length => AgentStopReason::Length,
        ModelFinishReason::ContentFilter => AgentStopReason::ContentFilter,
        ModelFinishReason::Other => AgentStopReason::Other,
    }
}

pub(crate) fn close_open_scope(
    sessions: &AgentSessionStore,
    entry: &AgentEntry,
    reason: &str,
) -> Result<(), String> {
    let Some(scope) = entry.scope()? else {
        return Ok(());
    };
    let mut payloads = Vec::new();
    if let Some(step_id) = scope.step_id {
        payloads.push(AgentScopedPayload {
            turn_id: Some(scope.turn_id.clone()),
            step_id: Some(step_id),
            payload: AgentSessionEventPayload::StepEnd {
                reason: reason.to_string(),
            },
        });
    }
    payloads.push(AgentScopedPayload {
        turn_id: Some(scope.turn_id),
        step_id: None,
        payload: AgentSessionEventPayload::TurnEnd {
            reason: reason.to_string(),
        },
    });
    sessions.append_batch(&entry.session_id, payloads)?;
    entry.set_scope(None)
}

fn append_status(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
    status: AgentSessionStatus,
    reason: Option<String>,
) -> Result<(), String> {
    if sessions.driver_control(&entry.session_id)?.0 == status {
        return Ok(());
    }
    sessions.append(
        &entry.session_id,
        None,
        None,
        AgentSessionEventPayload::AgentStatus { status, reason },
    )?;
    Ok(())
}

fn request_failure_payload(
    request_id: &str,
    error: &NormalizedModelError,
    attempt: u32,
    max_attempts: u32,
    cumulative_delay_ms: u64,
    interrupted: bool,
) -> AgentSessionEventPayload {
    AgentSessionEventPayload::RequestFailure {
        request_id: request_id.to_string(),
        attempt,
        max_attempts,
        cumulative_delay_ms,
        interrupted,
        failure: error.clone(),
    }
}

fn model_error_reason(
    error: &NormalizedModelError,
    attempt: u32,
    max_attempts: u32,
    cumulative_delay_ms: u64,
) -> String {
    let prefix = if error.code.as_deref() == Some("OUTPUT_LIMIT") {
        "outputLimit"
    } else {
        match error.kind {
            NormalizedModelErrorKind::Cancelled => "cancelled",
            NormalizedModelErrorKind::Retryable
            | NormalizedModelErrorKind::Transport
            | NormalizedModelErrorKind::Timeout
            | NormalizedModelErrorKind::EmptyResponse => "providerRetryExhausted",
            NormalizedModelErrorKind::Protocol => "providerProtocolFailure",
            NormalizedModelErrorKind::ContextTooLarge => "contextTooLarge",
            NormalizedModelErrorKind::Authentication => "authenticationFailed",
            NormalizedModelErrorKind::RateLimited => "rateLimited",
            NormalizedModelErrorKind::Terminal => "providerFailure",
        }
    };
    format!(
        "{prefix}: attempt={attempt} maxAttempts={max_attempts} cumulativeDelayMs={cumulative_delay_ms} kind={:?} status={} code={} message={}",
        error.kind,
        error
            .status
            .map(|status| status.to_string())
            .unwrap_or_else(|| "none".into()),
        error.code.as_deref().unwrap_or("none"),
        error.message
    )
}

enum PartialContentBlock {
    Text(String),
    Reasoning(String),
}

#[derive(Default)]
struct PartialContentAccumulator {
    blocks: BTreeMap<u32, PartialContentBlock>,
    has_output: bool,
    usage: Option<AgentTokenUsage>,
}

impl PartialContentAccumulator {
    fn push_text(&mut self, index: u32, text: &str) {
        self.has_output = true;
        match self
            .blocks
            .entry(index)
            .or_insert_with(|| PartialContentBlock::Text(String::new()))
        {
            PartialContentBlock::Text(value) => value.push_str(text),
            PartialContentBlock::Reasoning(_) => {}
        }
    }

    fn push_reasoning(&mut self, index: u32, text: &str) {
        self.has_output = true;
        match self
            .blocks
            .entry(index)
            .or_insert_with(|| PartialContentBlock::Reasoning(String::new()))
        {
            PartialContentBlock::Reasoning(value) => value.push_str(text),
            PartialContentBlock::Text(_) => {}
        }
    }

    fn mark_output(&mut self) {
        self.has_output = true;
    }

    fn merge_usage(&mut self, next: AgentTokenUsage) {
        if next.uncached_input_tokens.is_none()
            && next.cache_read_tokens.is_none()
            && next.cache_write_tokens.is_none()
            && next.output_tokens.is_none()
            && next.reasoning_tokens.is_none()
            && next.total_tokens.is_none()
        {
            return;
        }
        let current = self.usage.get_or_insert_with(AgentTokenUsage::default);
        if next.uncached_input_tokens.is_some() {
            current.uncached_input_tokens = next.uncached_input_tokens;
        }
        if next.cache_read_tokens.is_some() {
            current.cache_read_tokens = next.cache_read_tokens;
        }
        if next.cache_write_tokens.is_some() {
            current.cache_write_tokens = next.cache_write_tokens;
        }
        if next.output_tokens.is_some() {
            current.output_tokens = next.output_tokens;
        }
        if next.reasoning_tokens.is_some() {
            current.reasoning_tokens = next.reasoning_tokens;
        }
        if let Some(total_tokens) = next.total_tokens {
            current.total_tokens = Some(total_tokens);
        } else {
            current.total_tokens = current
                .uncached_input_tokens
                .zip(current.output_tokens)
                .and_then(|(input, output)| {
                    input
                        .checked_add(current.cache_read_tokens.unwrap_or_default())?
                        .checked_add(current.cache_write_tokens.unwrap_or_default())?
                        .checked_add(output)
                });
        }
    }

    fn usage(&self) -> Option<AgentTokenUsage> {
        self.usage
    }

    fn is_empty(&self) -> bool {
        !self.has_output
    }

    fn content(&self) -> Vec<AgentAssistantContentBlock> {
        self.blocks
            .values()
            .filter_map(|block| match block {
                PartialContentBlock::Text(text) if !text.trim().is_empty() => {
                    Some(AgentAssistantContentBlock::Text { text: text.clone() })
                }
                PartialContentBlock::Reasoning(text) if !text.trim().is_empty() => {
                    Some(AgentAssistantContentBlock::Reasoning {
                        text: text.clone(),
                        provider_item: None,
                    })
                }
                _ => None,
            })
            .collect()
    }
}

struct DurableModelStreamSink {
    #[cfg(test)]
    sessions: AgentSessionStore,
    turn_id: String,
    step_id: String,
    request_id: String,
    collected: Arc<Mutex<PartialContentAccumulator>>,
    cancellation: tokio_util::sync::CancellationToken,
    pending: Mutex<StreamBatch>,
    dirty: std::sync::atomic::AtomicBool,
    writer: super::stream_writer::StreamWriter,
}

const STREAM_FLUSH_INTERVAL_MS: u64 = 16;
const STREAM_BATCH_MAX_BYTES: usize = 64 * 1024;
const STREAM_BATCH_MAX_EVENTS: usize = 128;

#[derive(Default)]
struct StreamBatch {
    payloads: Vec<AgentScopedPayload>,
    bytes: usize,
    text: crate::redaction::StreamingRedactor,
    reasoning: crate::redaction::StreamingRedactor,
    undrained_bytes: usize,
    tool_indices: std::collections::HashSet<u32>,
    closed: bool,
    error: Option<String>,
}

fn stream_storage_error(message: String) -> NormalizedModelError {
    NormalizedModelError::new(NormalizedModelErrorKind::Terminal, message)
}

impl DurableModelStreamSink {
    fn flush_locked(&self, batch: &mut StreamBatch) -> Result<(), String> {
        if let Some(error) = &batch.error {
            return Err(error.clone());
        }
        if batch.payloads.is_empty() {
            return Ok(());
        }
        let payloads = std::mem::take(&mut batch.payloads);
        batch.bytes = 0;
        if let Err(error) = self.writer.append(payloads) {
            batch.error = Some(error.clone());
            return Err(error);
        }
        Ok(())
    }

    fn flush_nonblocking(&self) -> Result<(), String> {
        if !self.dirty.swap(false, std::sync::atomic::Ordering::AcqRel) {
            return self.writer.check();
        }
        let mut batch = self
            .pending
            .lock()
            .map_err(|_| "model stream buffer is unavailable")?;
        self.drain_text_locked(&mut batch, false)?;
        self.flush_locked(&mut batch)?;
        self.writer.check()
    }

    async fn flush_async(self: &Arc<Self>, close: bool) -> Result<(), String> {
        if !close && !self.dirty.swap(false, std::sync::atomic::Ordering::AcqRel) {
            return self.writer.check();
        }
        let sink = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let mut batch = sink
                .pending
                .lock()
                .map_err(|_| "model stream buffer is unavailable")?;
            batch.closed |= close;
            sink.drain_text_locked(&mut batch, close)?;
            sink.flush_locked(&mut batch)?;
            if let Err(error) = sink.writer.fence() {
                batch.error = Some(error.clone());
                return Err(error);
            }
            Ok(())
        })
        .await
        .map_err(|error| format!("model stream writer failed: {error}"))?
    }

    fn lock_batch(&self) -> Result<std::sync::MutexGuard<'_, StreamBatch>, NormalizedModelError> {
        let batch = self
            .pending
            .lock()
            .map_err(|_| stream_storage_error("model stream buffer is unavailable".into()))?;
        if let Some(error) = &batch.error {
            return Err(stream_storage_error(error.clone()));
        }
        if batch.closed || self.cancellation.is_cancelled() {
            return Err(NormalizedModelError::cancelled());
        }
        self.writer.check().map_err(stream_storage_error)?;
        Ok(batch)
    }

    fn drain_text_locked(&self, batch: &mut StreamBatch, close: bool) -> Result<(), String> {
        if !close && batch.undrained_bytes == 0 {
            return Ok(());
        }
        batch.undrained_bytes = 0;
        let reasoning = batch.reasoning.drain(close);
        let text = batch.text.drain(close);
        for (value, is_reasoning) in [(&reasoning, true), (&text, false)] {
            if value.is_empty() {
                continue;
            }
            for chunk in super::session::stream_chunks::split_delta(Some(value)) {
                self.queue_locked(
                    batch,
                    AgentSessionEventPayload::AssistantChunk {
                        request_id: self.request_id.clone(),
                        text_delta: (!is_reasoning).then(|| chunk.to_owned()),
                        reasoning_delta: is_reasoning.then(|| chunk.to_owned()),
                        tool_call_delta: None,
                        usage: None,
                    },
                    chunk.len(),
                )?;
            }
        }
        Ok(())
    }

    fn queue_locked(
        &self,
        batch: &mut StreamBatch,
        payload: AgentSessionEventPayload,
        bytes: usize,
    ) -> Result<(), String> {
        if batch.bytes.saturating_add(bytes) > STREAM_BATCH_MAX_BYTES
            || batch.payloads.len() >= STREAM_BATCH_MAX_EVENTS
        {
            self.flush_locked(batch)?;
        }
        batch.payloads.push(AgentScopedPayload {
            turn_id: Some(self.turn_id.clone()),
            step_id: Some(self.step_id.clone()),
            payload,
        });
        batch.bytes = batch.bytes.saturating_add(bytes);
        self.dirty.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    }

    fn accept_text(
        &self,
        text: &str,
        index: u32,
        reasoning: bool,
    ) -> Result<(), NormalizedModelError> {
        for chunk in utf8_chunks(text, MAX_AGENT_STREAM_DELTA_BYTES) {
            let mut batch = self.lock_batch()?;
            if reasoning {
                batch.reasoning.push(chunk);
            } else {
                batch.text.push(chunk);
            }
            batch.undrained_bytes += chunk.len();
            self.dirty.store(true, std::sync::atomic::Ordering::Release);
            if batch.undrained_bytes >= MAX_AGENT_STREAM_DELTA_BYTES {
                self.drain_text_locked(&mut batch, false)
                    .map_err(stream_storage_error)?;
            }
            let mut collected = self.collected.lock().map_err(|_| {
                stream_storage_error("model stream accumulator is unavailable".into())
            })?;
            if reasoning {
                collected.push_reasoning(index, chunk);
            } else {
                collected.push_text(index, chunk);
            }
        }
        Ok(())
    }
}

fn utf8_chunks(value: &str, max_bytes: usize) -> Vec<&str> {
    assert!(
        max_bytes >= 4,
        "UTF-8 chunk limits must fit one scalar value"
    );
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < value.len() {
        let mut end = (start + max_bytes).min(value.len());
        while !value.is_char_boundary(end) {
            end -= 1;
        }
        chunks.push(&value[start..end]);
        start = end;
    }
    chunks
}

impl ModelStreamSink for DurableModelStreamSink {
    fn emit(&self, delta: StreamDelta) -> Result<(), NormalizedModelError> {
        if self.cancellation.is_cancelled() {
            return Err(NormalizedModelError::cancelled());
        }
        match delta {
            StreamDelta::Text { index, text } => self.accept_text(&text, index, false)?,
            StreamDelta::Reasoning { index, text } => self.accept_text(&text, index, true)?,
            StreamDelta::ToolCall { index, .. } => {
                let mut batch = self.lock_batch()?;
                if batch.tool_indices.insert(index) {
                    self.drain_text_locked(&mut batch, false)
                        .map_err(stream_storage_error)?;
                    self.queue_locked(
                        &mut batch,
                        AgentSessionEventPayload::AssistantChunk {
                            request_id: self.request_id.clone(),
                            text_delta: None,
                            reasoning_delta: None,
                            tool_call_delta: Some(AgentToolCallDelta {
                                index,
                                call_id: None,
                                name_delta: None,
                                arguments_delta: None,
                            }),
                            usage: None,
                        },
                        0,
                    )
                    .map_err(stream_storage_error)?;
                    self.collected
                        .lock()
                        .map_err(|_| {
                            NormalizedModelError::new(
                                NormalizedModelErrorKind::Terminal,
                                "model stream accumulator is unavailable",
                            )
                        })?
                        .mark_output();
                }
            }
            StreamDelta::Usage { usage } => {
                let recorded = token_usage(usage);
                self.collected
                    .lock()
                    .map_err(|_| {
                        NormalizedModelError::new(
                            NormalizedModelErrorKind::Terminal,
                            "model stream accumulator is unavailable",
                        )
                    })?
                    .merge_usage(recorded);
                let mut batch = self.lock_batch()?;
                self.drain_text_locked(&mut batch, false)
                    .map_err(stream_storage_error)?;
                self.queue_locked(
                    &mut batch,
                    AgentSessionEventPayload::AssistantChunk {
                        request_id: self.request_id.clone(),
                        text_delta: None,
                        reasoning_delta: None,
                        tool_call_delta: None,
                        usage: Some(recorded),
                    },
                    0,
                )
                .map_err(stream_storage_error)?;
            }
        }
        Ok(())
    }
}

pub(crate) fn recover_open_scope(
    sessions: &AgentSessionStore,
    entry: &Arc<AgentEntry>,
) -> Result<(), String> {
    let events = sessions.all_events(&entry.session_id)?;
    let mut turn_id = None;
    let mut step_id = None;
    for event in events {
        match event.payload {
            AgentSessionEventPayload::TurnStart => turn_id = event.turn_id,
            AgentSessionEventPayload::TurnEnd { .. }
            | AgentSessionEventPayload::SubagentRecoveryStarted { .. }
            | AgentSessionEventPayload::SessionResumed {} => {
                turn_id = None;
                step_id = None;
            }
            AgentSessionEventPayload::StepStart => step_id = event.step_id,
            AgentSessionEventPayload::StepEnd { .. } => step_id = None,
            _ => {}
        }
    }
    let Some(turn_id) = turn_id else {
        return Ok(());
    };
    entry.set_scope(Some(AgentActiveScope {
        turn_id,
        step_id: step_id.clone(),
    }))?;
    let snapshot = sessions.snapshot(&entry.session_id)?;
    let events = sessions.all_events(&entry.session_id)?;
    let recovery_blocks_auto_resume = snapshot.recovery.status
        == super::AgentRecoveryStatus::Required
        || matches!(
            snapshot.recovery.kind,
            super::AgentRecoveryCheckpointKind::WaitingApproval
                | super::AgentRecoveryCheckpointKind::WaitingQuestion
                | super::AgentRecoveryCheckpointKind::WaitingSkillProposal
                | super::AgentRecoveryCheckpointKind::CompactionInFlight
                | super::AgentRecoveryCheckpointKind::ArtifactIntegrity
                | super::AgentRecoveryCheckpointKind::ExecutionInFlight
        );
    if !recovery_blocks_auto_resume {
        if let Some(step_id) = step_id.as_deref() {
            let step_events: Vec<_> = events
                .iter()
                .filter(|e| e.step_id.as_deref() == Some(step_id))
                .collect();
            if step_events
                .iter()
                .any(|e| matches!(e.payload, AgentSessionEventPayload::StepInputClaim { .. }))
                && !step_events.iter().any(|e| {
                    matches!(
                        e.payload,
                        AgentSessionEventPayload::AssistantMessage { .. }
                            | AgentSessionEventPayload::ToolCall { .. }
                            | AgentSessionEventPayload::RequestStart { .. }
                            | AgentSessionEventPayload::CompactionStart { .. }
                    )
                })
            {
                entry.set_phase(AgentLifecyclePhase::Running)?;
                return Ok(());
            }
        }
    }
    if entry.phase()? == AgentLifecyclePhase::Waiting
        || super::skill_runtime::resumable_skill_queue(&events).is_some()
    {
        return Ok(());
    }
    let reason = "runtimeRestarted: an in-flight Model Step was not replayed";
    close_open_scope(sessions, entry, reason)?;
    sessions.terminate(&entry.session_id, AgentSessionStatus::Failed, reason.into())?;
    entry.set_phase(AgentLifecyclePhase::Stopping)?;
    Err(reason.into())
}

#[cfg(test)]
mod tests {
    include!("tests/driver.rs");
}
