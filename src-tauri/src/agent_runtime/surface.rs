use serde::{Deserialize, Serialize};

use super::{
    AgentAssistantContentBlock, AgentCompactionStatus, AgentMessageSource, AgentSessionEvent,
    AgentSessionEventPayload, AgentToolResultStatus,
};

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(
    tag = "role",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum AgentSurfaceMessage {
    UserImages {
        message_id: String,
        content: String,
        source: AgentMessageSource,
        images: Vec<super::images::ImageRef>,
    },
    User {
        message_id: String,
        content: String,
        source: AgentMessageSource,
    },
    Assistant {
        message_id: String,
        content: Vec<AgentAssistantContentBlock>,
        interrupted: bool,
        #[serde(skip)]
        replay: Option<Box<super::AgentStoredReplay>>,
    },
    Tool {
        call_id: String,
        name: String,
        status: AgentToolResultStatus,
        content: String,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AgentSurfaceSnapshot {
    pub(crate) generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) replaced_through_seq: Option<u64>,
    pub(crate) messages: Vec<AgentSurfaceMessage>,
}

pub(crate) fn derive_surface(events: &[AgentSessionEvent]) -> Result<AgentSurfaceSnapshot, String> {
    let mask = super::active_event_mask(events);
    let mut generation = 0_u64;
    let mut replaced_through_seq = None;
    let mut replacement = None;
    let mut pending_summary = None;
    let mut micro_replacements = std::collections::HashMap::<u64, String>::new();

    for (index, event) in events.iter().enumerate() {
        if let AgentSessionEventPayload::SessionRewound {
            surface_generation, ..
        } = &event.payload
        {
            if *surface_generation <= generation {
                return Err("Agent rewind surface generation did not advance".into());
            }
            generation = *surface_generation;
            // Only invalidated CompactionSummary events are masked out by
            // `active_event_mask`; keep any still-active compaction prefix intact
            // when a rewind lands after the compaction boundary.
            pending_summary = None;
            continue;
        }
        if !mask[index] {
            continue;
        }
        match &event.payload {
            AgentSessionEventPayload::CompactionSummary {
                summary,
                replaced_through_seq: through,
                surface_generation,
            } => {
                if pending_summary.is_some() {
                    return Err("Agent compaction summaries cannot overlap".into());
                }
                if *surface_generation != generation.saturating_add(1) {
                    return Err("Agent Model Surface generation was not consecutive".into());
                }
                if *through >= event.seq
                    || replaced_through_seq.is_some_and(|previous| *through <= previous)
                {
                    return Err("Agent compaction replacement prefix did not advance".into());
                }
                let replaced_event = usize::try_from(*through)
                    .ok()
                    .filter(|index| mask.get(*index).copied().unwrap_or(false))
                    .and_then(|index| events.get(index));
                if !replaced_event.is_some_and(|candidate| {
                    candidate.seq == *through && is_completed_compaction_boundary(candidate)
                }) {
                    return Err(
                        "Agent compaction must replace through a completed Step or Turn boundary"
                            .into(),
                    );
                }
                generation = *surface_generation;
                replaced_through_seq = Some(*through);
                replacement = Some(AgentSurfaceMessage::User {
                    message_id: format!("compaction-{surface_generation}"),
                    content: summary.clone(),
                    source: AgentMessageSource::runtime("Compaction summary".into()),
                });
                pending_summary = Some((*surface_generation, *through));
            }
            AgentSessionEventPayload::ContextMicroCompacted { replacements, .. } => {
                for item in replacements {
                    micro_replacements.insert(item.target_seq, item.content.clone());
                }
            }
            AgentSessionEventPayload::CompactionEnd {
                surface_generation,
                replaced_through_seq: through,
                status,
                ..
            } => match (*status, pending_summary) {
                (_, Some(summary)) if summary == (*surface_generation, *through) => {
                    pending_summary = None;
                }
                (AgentCompactionStatus::Completed, _) => {
                    return Err("Agent compaction/end did not match its summary".into());
                }
                (AgentCompactionStatus::Failed | AgentCompactionStatus::Cancelled, None) => {
                    if *surface_generation != generation.saturating_add(1)
                        || *through >= event.seq
                        || replaced_through_seq.is_some_and(|previous| *through <= previous)
                    {
                        return Err("failed Agent compaction described an invalid prefix".into());
                    }
                    let replaced_event = usize::try_from(*through)
                        .ok()
                        .filter(|index| mask.get(*index).copied().unwrap_or(false))
                        .and_then(|index| events.get(index));
                    if !replaced_event.is_some_and(|candidate| {
                        candidate.seq == *through && is_completed_compaction_boundary(candidate)
                    }) {
                        return Err(
                            "failed Agent compaction did not reference a completed Step or Turn"
                                .into(),
                        );
                    }
                }
                (AgentCompactionStatus::Failed | AgentCompactionStatus::Cancelled, Some(_)) => {
                    return Err("Agent compaction/end did not match its summary".into());
                }
            },
            _ => {}
        }
    }

    let mut messages = Vec::new();
    if let (Some(through), Some(summary)) = (replaced_through_seq, replacement) {
        messages.push(summary);
        // Summaries cannot stand in for pixels. Retain the immutable image inputs across
        // compaction; request budgets may explicitly refuse a history with too many images.
        messages.extend(
            events
                .iter()
                .enumerate()
                .filter(|(index, event)| mask[*index] && event.seq <= through)
                .filter_map(|(_, event)| {
                    if let AgentSessionEventPayload::UserMessage { message } = &event.payload {
                        if !message.images.is_empty() {
                            return Some(AgentSurfaceMessage::UserImages {
                                message_id: message.message_id.clone(),
                                content: "Image retained from compacted history".into(),
                                source: message.source.clone(),
                                images: message.images.clone(),
                            });
                        }
                    }
                    None
                }),
        );
        append_surface_events(
            events
                .iter()
                .enumerate()
                .filter_map(|(index, event)| (mask[index] && event.seq > through).then_some(event)),
            &micro_replacements,
            &mut messages,
        );
    } else {
        append_surface_events(
            events
                .iter()
                .enumerate()
                .filter_map(|(index, event)| mask[index].then_some(event)),
            &micro_replacements,
            &mut messages,
        );
    }

    Ok(AgentSurfaceSnapshot {
        generation,
        replaced_through_seq,
        messages,
    })
}

fn is_completed_compaction_boundary(event: &AgentSessionEvent) -> bool {
    matches!(
        event.payload,
        AgentSessionEventPayload::StepEnd { .. } | AgentSessionEventPayload::TurnEnd { .. }
    )
}

pub(crate) fn surface_messages_after(
    events: &[AgentSessionEvent],
    replaced_through_seq: u64,
) -> Vec<AgentSurfaceMessage> {
    let mask = super::active_event_mask(events);
    let mut micro_replacements = std::collections::HashMap::<u64, String>::new();
    for (index, event) in events.iter().enumerate() {
        if !mask[index] {
            continue;
        }
        if let AgentSessionEventPayload::ContextMicroCompacted { replacements, .. } = &event.payload
        {
            for item in replacements {
                micro_replacements.insert(item.target_seq, item.content.clone());
            }
        }
    }
    let mut messages = Vec::new();
    append_surface_events(
        events.iter().enumerate().filter_map(|(index, event)| {
            (mask[index] && event.seq > replaced_through_seq).then_some(event)
        }),
        &micro_replacements,
        &mut messages,
    );
    messages
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct SurfaceToolCall<'a> {
    turn_id: Option<&'a str>,
    step_id: Option<&'a str>,
    call_id: &'a str,
    name: &'a str,
}

fn append_surface_events<'a>(
    events: impl Iterator<Item = &'a AgentSessionEvent>,
    micro_replacements: &std::collections::HashMap<u64, String>,
    messages: &mut Vec<AgentSurfaceMessage>,
) {
    let mut synthetic_results = std::collections::HashMap::<SurfaceToolCall<'a>, usize>::new();
    let mut uncertain_results = std::collections::HashMap::<SurfaceToolCall<'a>, usize>::new();
    let mut pending_calls: Vec<SurfaceToolCall<'a>> = Vec::new();
    for event in events {
        let scoped_call = |call_id, name| SurfaceToolCall {
            turn_id: event.turn_id.as_deref(),
            step_id: event.step_id.as_deref(),
            call_id,
            name,
        };
        match &event.payload {
            AgentSessionEventPayload::SessionResumed {}
            | AgentSessionEventPayload::SubagentRecoveryStarted { .. }
            | AgentSessionEventPayload::TurnEnd { .. } => {
                // An interrupted session may contain tool calls without outcomes.
                // Close their model protocol pairs without executing or asserting an outcome.
                for call in pending_calls.drain(..) {
                    synthetic_results.insert(call, messages.len());
                    messages.push(AgentSurfaceMessage::Tool {
                        call_id: call.call_id.into(), name: call.name.into(), status: AgentToolResultStatus::Cancelled,
                        content: "The previous turn ended without a recorded outcome for this call. Do not automatically repeat it; inspect the current state before deciding whether further work is needed.".into(),
                    });
                }
            }
            AgentSessionEventPayload::SessionTerminalReconnected { .. } => {
                messages.push(AgentSurfaceMessage::User {
                    message_id: format!("terminal-reconnected-{}", event.seq),
                    content: "The terminal connection was replaced. Conversation history is preserved, but previous shell state, environment, process handles and approvals are not valid for the new connection. Inspect the current directory and relevant execution state before acting. Never replay a previous command merely because the terminal reconnected. Follow the next explicit human input.".into(),
                    source: AgentMessageSource::runtime("Terminal reconnected".into()),
                });
            }
            AgentSessionEventPayload::SkillCatalogPublished { catalog } => {
                let mut source = AgentMessageSource::runtime("Skills catalog".into());
                source.kind = super::AgentMessageSourceKind::SkillCatalog;
                source.producer_id = "shellspan.skills.v1".into();
                source
                    .metadata
                    .insert("digest".into(), catalog.model_catalog_digest.clone().into());
                messages.push(AgentSurfaceMessage::User {
                    message_id: format!("skills-catalog-{}", event.seq),
                    content: catalog.content.clone(),
                    source,
                });
            }
            AgentSessionEventPayload::SkillStepPrepared { prepared } => {
                if let Some(catalog) = &prepared.catalog {
                    let mut source = AgentMessageSource::runtime("Skills catalog".into());
                    source.kind = super::AgentMessageSourceKind::SkillCatalog;
                    source.producer_id = "shellspan.skills.v1".into();
                    source
                        .metadata
                        .insert("digest".into(), catalog.model_catalog_digest.clone().into());
                    source.metadata.insert(
                        "scope".into(),
                        serde_json::to_value(&catalog.scope).unwrap_or_default(),
                    );
                    messages.push(AgentSurfaceMessage::User {
                        message_id: format!("skills-catalog-{}", event.seq),
                        content: catalog.content.clone(),
                        source,
                    });
                }
                for outcome in &prepared.outcomes {
                    if let Some(loaded) = &outcome.loaded {
                        let mut source =
                            AgentMessageSource::runtime(format!("Skill /{}", loaded.name));
                        source.kind = super::AgentMessageSourceKind::SkillInvocation;
                        source.producer_id = "shellspan.skills.v1".into();
                        source.metadata.insert(
                            "provenance".into(),
                            serde_json::to_value(&loaded.provenance).unwrap_or_default(),
                        );
                        source
                            .metadata
                            .insert("renderedHash".into(), loaded.rendered_hash.clone().into());
                        messages.push(AgentSurfaceMessage::User {
                            message_id: format!("skills-invocation-{}-{}", event.seq, loaded.name),
                            content: loaded.rendered.clone(),
                            source,
                        });
                    }
                }
            }
            AgentSessionEventPayload::UserMessage { message } => {
                if let Some(context) = &message.terminal_context {
                    messages.push(AgentSurfaceMessage::User {
                        message_id: format!("{}-terminal-context", message.message_id),
                        content: context.model_content(),
                        source: AgentMessageSource::terminal_output(
                            &context.session_id,
                            context.version,
                            context.max_lines,
                            context.max_bytes,
                        ),
                    });
                }
                messages.push(if message.images.is_empty() {
                    AgentSurfaceMessage::User {
                        message_id: message.message_id.clone(),
                        content: message.content.clone(),
                        source: message.source.clone(),
                    }
                } else {
                    AgentSurfaceMessage::UserImages {
                        message_id: message.message_id.clone(),
                        content: message.content.clone(),
                        source: message.source.clone(),
                        images: message.images.clone(),
                    }
                });
            }
            AgentSessionEventPayload::AssistantMessage {
                message_id,
                content,
                interrupted,
                replay,
                ..
            } => {
                pending_calls.extend(content.iter().filter_map(|block| {
                    if let AgentAssistantContentBlock::ToolCall { call } = block {
                        let identity = scoped_call(&call.call_id, &call.name);
                        // Only a new occurrence of this exact call supersedes its
                        // replacement slot. Later steps can reconcile older calls.
                        synthetic_results.remove(&identity);
                        uncertain_results.remove(&identity);
                        Some(identity)
                    } else {
                        None
                    }
                }));
                let mut content = content.clone();
                for block in &mut content {
                    match block {
                        AgentAssistantContentBlock::Reasoning { provider_item, .. } => {
                            *provider_item = None;
                        }
                        AgentAssistantContentBlock::ToolCall { call } => {
                            call.provider_call_id = None;
                        }
                        AgentAssistantContentBlock::Text { .. } => {}
                    }
                }
                messages.push(AgentSurfaceMessage::Assistant {
                    message_id: message_id.clone(),
                    content,
                    interrupted: *interrupted,
                    replay: replay.clone().map(Box::new),
                });
            }
            AgentSessionEventPayload::ToolResult {
                call_id,
                name,
                status,
                summary,
                data,
                ..
            } => {
                let call = scoped_call(call_id, name);
                let pending = pending_calls.contains(&call);
                pending_calls.retain(|candidate| *candidate != call);
                let synthetic_index = synthetic_results.remove(&call);
                let uncertain_index = uncertain_results.remove(&call).filter(|_| {
                    matches!(
                        status,
                        AgentToolResultStatus::Completed | AgentToolResultStatus::Cancelled
                    )
                });
                let index = synthetic_index.or(uncertain_index);
                if *status == AgentToolResultStatus::Uncertain
                    && (pending || synthetic_index.is_some())
                {
                    uncertain_results.insert(call, index.unwrap_or(messages.len()));
                }
                let result = AgentSurfaceMessage::Tool {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    status: *status,
                    content: if let Some(compacted) = micro_replacements.get(&event.seq) {
                        compacted.clone()
                    } else if name == super::skills::SKILL_TOOL
                        && *status == AgentToolResultStatus::Completed
                    {
                        data.clone()
                            .and_then(|d| {
                                serde_json::from_value::<super::skills::LoadedSkill>(d).ok()
                            })
                            .filter(|l| l.validate().is_ok())
                            .map(|l| l.rendered)
                            .unwrap_or_else(|| "invalid complete Skill result".into())
                    } else if super::user_questions::is_question_tool(name)
                        && *status == AgentToolResultStatus::Completed
                    {
                        serde_json::to_string(data).unwrap_or_default()
                    } else {
                        tool_result_content(*status, summary, data.as_ref())
                    },
                };
                if let Some(index) = index {
                    messages[index] = result;
                } else {
                    messages.push(result);
                }
            }
            _ => {}
        }
    }
}

fn tool_result_content(
    status: AgentToolResultStatus,
    summary: &str,
    data: Option<&serde_json::Value>,
) -> String {
    serde_json::to_string(&serde_json::json!({
        "status": status,
        "summary": summary,
        "data": data,
    }))
    .unwrap_or_else(|_| summary.to_string())
}

#[cfg(test)]
mod tests {
    include!("tests/surface.rs");
}
