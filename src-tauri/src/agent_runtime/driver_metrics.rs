use std::time::Instant;

use super::{AgentSessionEvent, AgentSessionEventPayload, AgentSessionStatus};

#[derive(Debug, PartialEq, Eq)]
pub(super) enum TaskTokenBudgetDecision {
    Continue,
    Checkpoint,
    Stop,
}

#[derive(Debug, Clone, Copy, Default)]
struct ActiveClock {
    total_ms: u64,
    running_since: Option<(u64, Option<Instant>)>,
}

impl ActiveClock {
    fn segment_ms(
        (start_unix, start_inst): (u64, Option<Instant>),
        now_unix: u64,
        live_now: Option<Instant>,
    ) -> u64 {
        match (start_inst, live_now) {
            (Some(start), Some(now)) => {
                u64::try_from(now.saturating_duration_since(start).as_millis()).unwrap_or(u64::MAX)
            }
            _ => now_unix.saturating_sub(start_unix),
        }
    }

    fn start(&mut self, unix_ms: u64, live_now: Option<Instant>) {
        self.running_since.get_or_insert((unix_ms, live_now));
    }

    fn stop(&mut self, unix_ms: u64, live_now: Option<Instant>) {
        if let Some(started) = self.running_since.take() {
            self.total_ms = self
                .total_ms
                .saturating_add(Self::segment_ms(started, unix_ms, live_now));
        }
    }

    fn elapsed_ms(&self, now_unix: u64, live_now: Option<Instant>) -> u64 {
        self.total_ms.saturating_add(
            self.running_since
                .map_or(0, |started| Self::segment_ms(started, now_unix, live_now)),
        )
    }
}

/// Rebuilt from the durable log on startup and advanced only by committed events.
#[derive(Debug, Clone, Default)]
pub(super) struct DriverMetrics {
    pub(super) model_tokens: u64,
    pub(super) started_turns: usize,
    pub(super) turn_steps: usize,
    pub(super) turn_start: usize,
    session_clock: ActiveClock,
    turn_clock: ActiveClock,
    in_turn: bool,
    task_budget_checkpointed: bool,
}

impl DriverMetrics {
    pub(super) fn observe(&mut self, event: &AgentSessionEvent) {
        self.observe_at(event, None);
    }

    pub(super) fn observe_live(&mut self, event: &AgentSessionEvent, live_now: Instant) {
        self.observe_at(event, Some(live_now));
    }

    fn observe_at(&mut self, event: &AgentSessionEvent, live_now: Option<Instant>) {
        match &event.payload {
            AgentSessionEventPayload::SessionResumed {} => *self = Self::default(),
            AgentSessionEventPayload::TurnStart => {
                self.started_turns = self.started_turns.saturating_add(1);
                self.turn_steps = 0;
                self.turn_start = event.seq as usize;
                let running = self.session_clock.running_since.is_some();
                if running {
                    self.session_clock.stop(event.time_unix_ms, live_now);
                    self.session_clock.start(event.time_unix_ms, live_now);
                }
                self.in_turn = true;
                self.turn_clock = ActiveClock::default();
                if running {
                    self.turn_clock.start(event.time_unix_ms, live_now);
                }
            }
            AgentSessionEventPayload::TurnEnd { .. } => {
                self.turn_clock.stop(event.time_unix_ms, live_now);
                self.in_turn = false;
            }
            AgentSessionEventPayload::StepStart => {
                self.turn_steps = self.turn_steps.saturating_add(1);
            }
            AgentSessionEventPayload::RequestContext { input_tokens, .. } => {
                self.model_tokens = self.model_tokens.saturating_add(input_tokens.unwrap_or(0));
            }
            AgentSessionEventPayload::RequestUsage { usage, .. } => {
                self.model_tokens = self
                    .model_tokens
                    .saturating_add(usage.output_tokens.unwrap_or(0));
            }
            AgentSessionEventPayload::ContextArtifact { kind, .. }
                if kind == super::TASK_BUDGET_PROGRESS_KIND =>
            {
                self.task_budget_checkpointed = true;
            }
            AgentSessionEventPayload::AgentStatus { status, reason } => {
                if reason.as_deref() == Some("taskBudgetCheckpointUnavailable") {
                    self.task_budget_checkpointed = true;
                }
                if *status == AgentSessionStatus::Running {
                    self.session_clock.start(event.time_unix_ms, live_now);
                    if self.in_turn {
                        self.turn_clock.start(event.time_unix_ms, live_now);
                    }
                } else {
                    self.session_clock.stop(event.time_unix_ms, live_now);
                    self.turn_clock.stop(event.time_unix_ms, live_now);
                }
            }
            _ => {}
        }
    }

    #[cfg(test)]
    pub(super) fn active_duration_ms(&self, now: u64) -> u64 {
        self.active_duration_ms_at(now, None)
    }

    pub(super) fn active_duration_ms_at(&self, now: u64, live_now: Option<Instant>) -> u64 {
        self.session_clock.elapsed_ms(now, live_now)
    }

    pub(super) fn turn_active_duration_ms_at(&self, now: u64, live_now: Option<Instant>) -> u64 {
        self.turn_clock.elapsed_ms(now, live_now)
    }

    pub(super) fn token_budget_decision(
        &self,
        next_request_tokens: u64,
        maximum: u64,
    ) -> TaskTokenBudgetDecision {
        if maximum == 0 {
            return TaskTokenBudgetDecision::Continue;
        }
        let projected = self.model_tokens.saturating_add(next_request_tokens);
        if self.model_tokens >= maximum || projected > maximum {
            TaskTokenBudgetDecision::Stop
        } else if !self.task_budget_checkpointed
            && projected >= maximum.saturating_sub(maximum / 10)
        {
            TaskTokenBudgetDecision::Checkpoint
        } else {
            TaskTokenBudgetDecision::Continue
        }
    }
}
