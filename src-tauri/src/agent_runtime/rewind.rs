use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::{
    AgentMessageSourceKind, AgentRewindFileRollbackSummary, AgentSessionEffect, AgentSessionEvent,
    AgentSessionEventPayload, AgentSessionSnapshot,
};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentSessionRewindDraft {
    pub(crate) content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) images: Vec<super::images::ImageRef>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRewindSideEffect {
    pub(crate) call_id: String,
    pub(crate) tool_name: String,
    pub(crate) summary: String,
    pub(crate) effect: AgentSessionEffect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) target_label: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentRewindFileChange {
    pub(crate) checkpoint_id: String,
    pub(crate) target_kind: String,
    pub(crate) target_id: String,
    pub(crate) target_path: String,
    pub(crate) original_exists: bool,
    pub(crate) has_conflict: bool,
    pub(crate) edit_count: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentSessionRewindPreview {
    pub(crate) target_message_id: String,
    pub(crate) target_message_seq: u64,
    pub(crate) keep_through_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) target_turn_id: Option<String>,
    pub(crate) removed_turn_count: u32,
    pub(crate) removed_user_message_count: u32,
    pub(crate) crosses_compaction: bool,
    pub(crate) restorable_draft: AgentSessionRewindDraft,
    #[serde(default)]
    pub(crate) unreverted_side_effects: Vec<AgentRewindSideEffect>,
    pub(crate) active_subagent_count: u32,
    #[serde(default)]
    pub(crate) file_changes: Vec<AgentRewindFileChange>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentSessionRewindResult {
    pub(crate) snapshot: AgentSessionSnapshot,
    pub(crate) rewind_id: String,
    pub(crate) restored_draft: AgentSessionRewindDraft,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) file_rollback: Option<AgentRewindFileRollbackSummary>,
    #[serde(default)]
    pub(crate) skipped_conflict_paths: Vec<String>,
}

/// Session-level configuration events survive conversation rewinds so the user's
/// selected model, permission mode, workspace root, rename, and terminal binding
/// are never rolled back unexpectedly.
pub(crate) fn is_rewind_preserved_config_event(payload: &AgentSessionEventPayload) -> bool {
    matches!(
        payload,
        AgentSessionEventPayload::SessionCreated { .. }
            | AgentSessionEventPayload::AgentCreated { .. }
            | AgentSessionEventPayload::SessionModelSelected { .. }
            | AgentSessionEventPayload::SessionPermissionChanged { .. }
            | AgentSessionEventPayload::SessionExecutionSurfaceChanged { .. }
            | AgentSessionEventPayload::SessionProjectRootBound { .. }
            | AgentSessionEventPayload::SessionTerminalReconnected { .. }
            | AgentSessionEventPayload::SessionRenamed { .. }
            | AgentSessionEventPayload::SessionRewound { .. }
    )
}

/// Compute a boolean mask over the append-only raw event slice.
/// Events masked `false` remain in durable storage for auditability, while
/// surface, task, inbox, compaction, and chat projections skip them.
pub(crate) fn active_event_mask(events: &[AgentSessionEvent]) -> Vec<bool> {
    let mut mask = vec![true; events.len()];
    let mut min_keep_through_seq: Option<u64> = None;
    for (index, event) in events.iter().enumerate().rev() {
        if let Some(keep_through_seq) = min_keep_through_seq {
            if event.seq > keep_through_seq && !is_rewind_preserved_config_event(&event.payload) {
                mask[index] = false;
            }
        }
        if let AgentSessionEventPayload::SessionRewound {
            keep_through_seq, ..
        } = &event.payload
        {
            min_keep_through_seq = Some(match min_keep_through_seq {
                Some(current) => current.min(*keep_through_seq),
                None => *keep_through_seq,
            });
        }
    }
    mask
}

/// Borrow `events` directly when the log has no `session/rewound` barriers;
/// materialize an owned filtered timeline only when rewind events exist.
pub(crate) fn effective_events_cow(
    events: &[AgentSessionEvent],
) -> std::borrow::Cow<'_, [AgentSessionEvent]> {
    if !events.iter().any(|event| {
        matches!(
            event.payload,
            AgentSessionEventPayload::SessionRewound { .. }
        )
    }) {
        return std::borrow::Cow::Borrowed(events);
    }
    std::borrow::Cow::Owned(effective_events(events))
}

/// Materialize the effective timeline in original sequence order while preserving
/// session-level configuration events and `session/rewound` generation barriers.
pub(crate) fn effective_events(events: &[AgentSessionEvent]) -> Vec<AgentSessionEvent> {
    let mask = active_event_mask(events);
    events
        .iter()
        .enumerate()
        .filter(|(index, _)| mask[*index])
        .map(|(_, event)| event.clone())
        .collect()
}

pub(crate) fn max_surface_generation(events: &[AgentSessionEvent]) -> u64 {
    events
        .iter()
        .fold(0_u64, |max_gen, event| match &event.payload {
            AgentSessionEventPayload::CompactionSummary {
                surface_generation, ..
            }
            | AgentSessionEventPayload::SessionRewound {
                surface_generation, ..
            } => max_gen.max(*surface_generation),
            _ => max_gen,
        })
}

pub(crate) fn extract_rewind_checkpoint_refs(
    events: &[AgentSessionEvent],
    target_message_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let scope = locate_rewind_scope(events, target_message_id)?;
    let mut refs = Vec::new();
    let mut seen_ids = HashSet::<String>::new();
    for event in scope.removed_slice {
        if let AgentSessionEventPayload::ToolResult {
            call_id,
            data: Some(data),
            ..
        } = &event.payload
        {
            if let Some(checkpoint_id) = data.get("checkpointId").and_then(|value| value.as_str()) {
                let trimmed = checkpoint_id.trim();
                if !trimmed.is_empty() && seen_ids.insert(trimmed.to_string()) {
                    refs.push((call_id.clone(), trimmed.to_string()));
                }
            }
        }
    }
    Ok(refs)
}

pub(crate) fn build_rewind_file_rollback_summary(
    restored_count: usize,
    conflict_checkpoint_ids: &[String],
    checkpoint_paths: &HashMap<String, String>,
) -> (Option<super::AgentRewindFileRollbackSummary>, Vec<String>) {
    let mut skipped_conflict_paths = Vec::new();
    let mut seen_paths = HashSet::<String>::new();
    for checkpoint_id in conflict_checkpoint_ids {
        let path = checkpoint_paths
            .get(checkpoint_id)
            .cloned()
            .unwrap_or_else(|| checkpoint_id.clone());
        if seen_paths.insert(path.clone()) {
            skipped_conflict_paths.push(path);
        }
    }
    let skipped_conflict_count = skipped_conflict_paths.len() as u32;
    let restored_count_u32 = restored_count as u32;
    let summary = if restored_count_u32 == 0 && skipped_conflict_count == 0 {
        None
    } else {
        let mode = if skipped_conflict_count > 0 {
            super::AgentRewindFileRollbackMode::Partial
        } else {
            super::AgentRewindFileRollbackMode::Restored
        };
        Some(super::AgentRewindFileRollbackSummary {
            mode,
            restored_count: restored_count_u32,
            skipped_conflict_count,
            failed_count: 0,
        })
    };
    (summary, skipped_conflict_paths)
}

struct RewindScope<'a> {
    target_event: &'a AgentSessionEvent,
    target_message: &'a super::AgentInboxMessage,
    target_turn_id: Option<String>,
    keep_through_seq: u64,
    removed_slice: Vec<&'a AgentSessionEvent>,
}

fn locate_rewind_scope<'a>(
    events: &'a [AgentSessionEvent],
    target_message_id: &str,
) -> Result<RewindScope<'a>, String> {
    let mask = active_event_mask(events);
    let active_events: Vec<&AgentSessionEvent> = events
        .iter()
        .enumerate()
        .filter_map(|(index, event)| mask[index].then_some(event))
        .collect();

    let (target_pos, target_event, target_message) = active_events
        .iter()
        .enumerate()
        .find_map(|(pos, event)| match &event.payload {
            AgentSessionEventPayload::UserMessage { message }
                if message.message_id == target_message_id =>
            {
                Some((pos, *event, message))
            }
            _ => None,
        })
        .ok_or_else(|| {
            "REWIND_TARGET_NOT_FOUND: target user message is not in the active timeline".to_string()
        })?;

    if target_message.source.kind != AgentMessageSourceKind::User {
        return Err("REWIND_INVALID_TARGET: only user messages can be rewound".into());
    }

    // Reject mid-turn steer messages: rewinding must start cleanly at a turn boundary.
    if is_mid_turn_steer(&active_events, target_pos, target_event) {
        return Err(
            "REWIND_INVALID_TARGET: mid-turn steering messages cannot be used as a rewind boundary"
                .into(),
        );
    }

    // Exclude the target turn's start, its user message, its input claims,
    // its inbox enqueue/claim entries, and any immediately preceding
    // `agent/status: running` transition so rewinding lands cleanly on an idle boundary.
    let target_turn_id = target_event.turn_id.clone();
    let mut boundary_seq = target_event.seq;
    if let Some(turn_id) = target_turn_id.as_deref() {
        if let Some(turn_start) = active_events.iter().take(target_pos + 1).find(|event| {
            matches!(event.payload, AgentSessionEventPayload::TurnStart)
                && event.turn_id.as_deref() == Some(turn_id)
        }) {
            boundary_seq = boundary_seq.min(turn_start.seq);
        }
    }
    for event in active_events.iter().take(target_pos + 1) {
        let references_target = match &event.payload {
            AgentSessionEventPayload::StepInputClaim {
                turn_messages,
                step_messages,
                ..
            } => turn_messages
                .iter()
                .chain(step_messages.iter())
                .any(|msg| msg.message_id == target_message_id),
            AgentSessionEventPayload::InboxSpliced { messages, .. } => messages
                .iter()
                .any(|msg| msg.message_id == target_message_id),
            _ => false,
        };
        if references_target {
            boundary_seq = boundary_seq.min(event.seq);
        }
    }

    let mut keep_through_seq = 0_u64;
    for event in active_events.iter().rev() {
        if event.seq >= boundary_seq {
            continue;
        }
        if matches!(
            event.payload,
            AgentSessionEventPayload::AgentStatus {
                status: super::AgentSessionStatus::Running,
                ..
            }
        ) {
            continue;
        }
        keep_through_seq = event.seq;
        break;
    }

    let removed_slice: Vec<&AgentSessionEvent> = active_events
        .iter()
        .copied()
        .filter(|event| event.seq > keep_through_seq)
        .collect();

    Ok(RewindScope {
        target_event,
        target_message,
        target_turn_id,
        keep_through_seq,
        removed_slice,
    })
}

pub(crate) fn build_rewind_preview(
    events: &[AgentSessionEvent],
    target_message_id: &str,
) -> Result<AgentSessionRewindPreview, String> {
    build_rewind_preview_with_checkpoints(events, target_message_id, Vec::new(), &HashSet::new())
}

struct RecordedCallInfo {
    tool_name: String,
    effect: AgentSessionEffect,
    target_label: Option<String>,
    summary: Option<String>,
}

const MAX_SIDE_EFFECT_SUMMARY_CHARS: usize = 160;

fn normalize_side_effect_summary(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let redacted = crate::redaction::redact_sensitive_text(&collapsed);
    let trimmed = redacted.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() <= MAX_SIDE_EFFECT_SUMMARY_CHARS {
        return Some(trimmed.to_string());
    }
    let truncated: String = trimmed
        .chars()
        .take(MAX_SIDE_EFFECT_SUMMARY_CHARS)
        .collect();
    Some(format!("{truncated}…"))
}

fn is_boilerplate_tool_result_summary(summary: &str) -> bool {
    let normalized = summary.trim();
    normalized.starts_with("Direct command reached ") || normalized.starts_with("Command reached ")
}

fn summarize_tool_call(call: &super::RecordedToolCall) -> Option<String> {
    let candidates = [
        call.arguments
            .get("command")
            .and_then(serde_json::Value::as_str),
        call.arguments
            .get("cmd")
            .and_then(serde_json::Value::as_str),
        call.arguments
            .get("destinationPath")
            .or_else(|| call.arguments.get("path"))
            .and_then(serde_json::Value::as_str),
        call.title
            .as_deref()
            .filter(|title| title.trim() != call.name.as_str()),
    ];
    for candidate in candidates.into_iter().flatten() {
        if let Some(summary) = normalize_side_effect_summary(candidate) {
            return Some(summary);
        }
    }
    None
}

pub(crate) fn build_rewind_preview_with_checkpoints(
    events: &[AgentSessionEvent],
    target_message_id: &str,
    file_changes: Vec<AgentRewindFileChange>,
    covered_call_ids: &HashSet<String>,
) -> Result<AgentSessionRewindPreview, String> {
    let scope = locate_rewind_scope(events, target_message_id)?;
    let target_event = scope.target_event;
    let target_message = scope.target_message;
    let target_turn_id = scope.target_turn_id;
    let keep_through_seq = scope.keep_through_seq;
    let removed_slice = scope.removed_slice;

    let mut removed_turns = HashSet::<&str>::new();
    let mut removed_user_message_count = 0_u32;
    let mut crosses_compaction = false;
    let mut active_subagents = HashSet::<&str>::new();
    let mut calls = HashMap::<String, RecordedCallInfo>::new();
    let mut unreverted_side_effects = Vec::new();
    let mut seen_side_effects = HashSet::<String>::new();

    for event in &removed_slice {
        match &event.payload {
            AgentSessionEventPayload::TurnStart => {
                if let Some(turn_id) = event.turn_id.as_deref() {
                    removed_turns.insert(turn_id);
                }
            }
            AgentSessionEventPayload::UserMessage { message }
                if message.source.kind == AgentMessageSourceKind::User =>
            {
                removed_user_message_count = removed_user_message_count.saturating_add(1);
                if let Some(turn_id) = event.turn_id.as_deref() {
                    removed_turns.insert(turn_id);
                }
            }
            AgentSessionEventPayload::CompactionSummary { .. } => {
                crosses_compaction = true;
            }
            AgentSessionEventPayload::SubagentDescriptor { descriptor_id, .. } => {
                active_subagents.insert(descriptor_id.as_str());
            }
            AgentSessionEventPayload::ToolCall { call } => {
                let target_label = call
                    .target
                    .as_ref()
                    .and_then(|target| target.label.clone().or_else(|| target.host.clone()));
                let summary = summarize_tool_call(call);
                calls.insert(
                    call.call_id.clone(),
                    RecordedCallInfo {
                        tool_name: call.name.clone(),
                        effect: call.effect.unwrap_or(AgentSessionEffect::Unknown),
                        target_label,
                        summary,
                    },
                );
            }
            AgentSessionEventPayload::ToolExecution { call_id, .. }
                if !covered_call_ids.contains(call_id) =>
            {
                if let Some(info) = calls.get(call_id) {
                    if is_irreversible_effect(info.effect)
                        && seen_side_effects.insert(call_id.clone())
                    {
                        unreverted_side_effects.push(AgentRewindSideEffect {
                            call_id: call_id.clone(),
                            tool_name: info.tool_name.clone(),
                            summary: info
                                .summary
                                .clone()
                                .unwrap_or_else(|| info.tool_name.clone()),
                            effect: info.effect,
                            target_label: info.target_label.clone(),
                        });
                    }
                }
            }
            AgentSessionEventPayload::ToolResult {
                call_id,
                name,
                summary,
                ..
            } => {
                let usable_result_summary = if is_boilerplate_tool_result_summary(summary) {
                    None
                } else {
                    normalize_side_effect_summary(summary)
                };
                if covered_call_ids.contains(call_id) {
                    unreverted_side_effects.retain(|item| item.call_id != *call_id);
                } else if let Some(existing) = unreverted_side_effects
                    .iter_mut()
                    .find(|item| item.call_id == *call_id)
                {
                    let has_call_summary = calls
                        .get(call_id)
                        .is_some_and(|info| info.summary.is_some());
                    if !has_call_summary {
                        if let Some(next_summary) = usable_result_summary {
                            existing.summary = next_summary;
                        }
                    }
                } else if let Some(info) = calls.get(call_id) {
                    if is_irreversible_effect(info.effect)
                        && seen_side_effects.insert(call_id.clone())
                    {
                        unreverted_side_effects.push(AgentRewindSideEffect {
                            call_id: call_id.clone(),
                            tool_name: name.clone(),
                            summary: info
                                .summary
                                .clone()
                                .or(usable_result_summary)
                                .unwrap_or_else(|| name.clone()),
                            effect: info.effect,
                            target_label: info.target_label.clone(),
                        });
                    }
                }
            }
            _ => {}
        }
    }

    Ok(AgentSessionRewindPreview {
        target_message_id: target_message.message_id.clone(),
        target_message_seq: target_event.seq,
        keep_through_seq,
        target_turn_id,
        removed_turn_count: removed_turns.len() as u32,
        removed_user_message_count: removed_user_message_count.max(1),
        crosses_compaction,
        restorable_draft: AgentSessionRewindDraft {
            content: target_message.content.clone(),
            images: target_message.images.clone(),
        },
        unreverted_side_effects,
        active_subagent_count: active_subagents.len() as u32,
        file_changes,
    })
}

fn is_mid_turn_steer(
    active_events: &[&AgentSessionEvent],
    target_pos: usize,
    target_event: &AgentSessionEvent,
) -> bool {
    let Some(turn_id) = target_event.turn_id.as_deref() else {
        return false;
    };
    let target_message_id = match &target_event.payload {
        AgentSessionEventPayload::UserMessage { message } => message.message_id.as_str(),
        _ => return false,
    };
    if active_events.iter().take(target_pos).any(|event| {
        matches!(
            &event.payload,
            AgentSessionEventPayload::InboxItemSteered { item_id, .. } if item_id == target_message_id
        )
    }) {
        return true;
    }
    // A second user message inside the same turn after an assistant output or
    // another user message is also treated as mid-turn steering.
    active_events.iter().take(target_pos).any(|event| {
        event.turn_id.as_deref() == Some(turn_id)
            && matches!(
                &event.payload,
                AgentSessionEventPayload::UserMessage { message }
                    if message.source.kind == AgentMessageSourceKind::User
            )
    })
}

fn is_irreversible_effect(effect: AgentSessionEffect) -> bool {
    matches!(
        effect,
        AgentSessionEffect::StateChange
            | AgentSessionEffect::Destructive
            | AgentSessionEffect::ExternalSideEffect
            | AgentSessionEffect::Unknown
    )
}

#[cfg(test)]
include!("tests/rewind.rs");
