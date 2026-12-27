//! Bounded model views of durable tool evidence. Full redacted data stays retrievable.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::LazyLock;

use super::{
    AgentArtifactMetadata, AgentArtifactStore, AgentSessionEventPayload, AgentSessionStore,
    ModelMessage, ModelRequest, ModelSurfaceBudget,
};

pub(crate) const READ_TOOL_RESULT: &str = "read_tool_result";
pub(crate) const READ_TOOL_RESULT_PAGE_BYTES: usize = 32 * 1024;

static ARTIFACT_REFERENCES: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?-u:\b)artifact-[0-9a-f]{32}(?-u:\b)")
        .expect("canonical artifact reference pattern")
});

fn tool_result_metadata(event: &super::AgentSessionEvent) -> Option<AgentArtifactMetadata> {
    match &event.payload {
        AgentSessionEventPayload::ContextArtifact {
            artifact_id,
            kind,
            title,
            size_bytes: Some(size_bytes),
            media_type: Some(media_type),
            sha256: Some(sha256),
            sensitivity: Some(sensitivity),
        } if matches!(kind.as_str(), "tool-result" | "model-tool-result") => {
            Some(AgentArtifactMetadata {
                artifact_id: artifact_id.clone(),
                kind: kind.clone(),
                title: title.clone(),
                size_bytes: *size_bytes,
                media_type: media_type.clone(),
                sha256: sha256.clone(),
                sensitivity: *sensitivity,
                created_at_unix_ms: event.time_unix_ms,
            })
        }
        _ => None,
    }
}

fn artifact_references(text: &str) -> impl Iterator<Item = String> + '_ {
    ARTIFACT_REFERENCES
        .find_iter(text)
        .map(|matched| matched.as_str().to_string())
}

pub(crate) fn materialize_inherited_results(
    sessions: &AgentSessionStore,
    artifacts: &AgentArtifactStore,
    child_session_id: &str,
    turn_id: &str,
    step_id: &str,
    inherited: &super::AgentSurfaceSnapshot,
    cancellation: &tokio_util::sync::CancellationToken,
) -> Result<(), String> {
    let cancelled = || {
        if cancellation.is_cancelled() {
            Err("Inherited tool-result transfer cancelled".to_string())
        } else {
            Ok(())
        }
    };
    cancelled()?;
    let header = sessions.snapshot(child_session_id)?.header;
    let Some(subagent) = header.subagent else {
        return Ok(());
    };
    if !subagent
        .capability_scope
        .tool_names
        .iter()
        .any(|name| name == READ_TOOL_RESULT)
        || !subagent
            .capability_scope
            .effects
            .contains(&super::AgentSessionEffect::ReadOnly)
    {
        return Ok(());
    }
    let super::AgentSubagentInheritance::SafePrefix {
        parent_through_seq: Some(boundary),
    } = subagent.inheritance
    else {
        return Ok(());
    };
    let parent_id = header
        .parent_session_id
        .ok_or("Inherited tool results have no parent Session")?;
    let events = sessions.all_events(&parent_id)?;
    if !events.iter().any(|event| {
        event.seq == boundary
            && matches!(
                event.payload,
                AgentSessionEventPayload::StepEnd { .. } | AgentSessionEventPayload::TurnEnd { .. }
            )
    }) {
        return Err("Inherited tool-result boundary is not a completed prefix".into());
    }
    let mut catalog = HashMap::new();
    for event in events.iter().filter(|event| event.seq <= boundary) {
        if let Some(metadata) = tool_result_metadata(event) {
            catalog
                .entry(metadata.artifact_id.clone())
                .or_insert(metadata);
        }
    }
    // Surface serialization omits private replay. Every reference, including
    // nested claim checks, must still belong to this frozen parent prefix.
    let surface = serde_json::to_string(inherited).map_err(|error| error.to_string())?;
    let mut pending: VecDeque<String> = artifact_references(&surface)
        .filter(|id| catalog.contains_key(id))
        .collect();
    let mut visited = HashSet::new();
    while let Some(id) = pending.pop_front() {
        cancelled()?;
        if !visited.insert(id.clone()) {
            continue;
        }
        let metadata = &catalog[&id];
        let existing = sessions.read_events(child_session_id, |events| {
            events
                .iter()
                .filter_map(tool_result_metadata)
                .find(|item| item.artifact_id == id)
        })?;
        let (bytes, copied) = if let Some(existing) = &existing {
            if existing.sha256 != metadata.sha256
                || existing.size_bytes != metadata.size_bytes
                || artifacts.verify(child_session_id, existing)?
                    != super::AgentArtifactIntegrity::Verified
            {
                return Err("Inherited child tool result failed integrity verification".into());
            }
            (
                artifacts.retrieve(child_session_id, existing, existing.size_bytes as usize)?,
                None,
            )
        } else {
            let (copied, bytes) =
                artifacts.copy_tool_result(&parent_id, child_session_id, metadata)?;
            (bytes, Some(copied))
        };
        cancelled()?;
        let text = std::str::from_utf8(&bytes).map_err(|_| "Inherited tool result is not UTF-8")?;
        pending.extend(
            artifact_references(text).filter(|reference| {
                catalog.contains_key(reference) && !visited.contains(reference)
            }),
        );
        if let Some(copied) = copied {
            cancelled()?;
            publish_artifact(sessions, child_session_id, turn_id, step_id, &copied)?;
        }
    }
    Ok(())
}

pub(crate) fn bounded_text(text: &str, maximum: usize) -> String {
    if text.len() <= maximum {
        return text.to_string();
    }
    const MARKER: &str = " …[truncated; read_tool_result] ";
    if maximum <= MARKER.len() + 32 {
        let mut end = maximum.saturating_sub(32).min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        return format!("{} …[truncated; read_tool_result]", &text[..end]);
    }
    let available = maximum - MARKER.len();
    // For multi-line command/log outputs with ample space, retain head, high-signal
    // middle error lines, and a larger tail where build/runtime failures concentrate,
    // while strictly staying within `maximum` bytes.
    const MID_MARKER_A: &str = "\n…[omitted; key middle lines; read_tool_result]…\n";
    const MID_MARKER_B: &str = "\n…[omitted; read_tool_result]…\n";
    let mid_overhead = MID_MARKER_A.len() + MID_MARKER_B.len();
    if maximum > mid_overhead + 512 && text.contains('\n') {
        let mid_available = maximum - mid_overhead;
        let head_budget = (mid_available / 5).max(48);
        let middle_budget = mid_available / 5;
        let tail_budget = mid_available.saturating_sub(head_budget + middle_budget);
        let mut head_end = head_budget.min(text.len());
        while !text.is_char_boundary(head_end) {
            head_end -= 1;
        }
        let mut tail_start = text.len().saturating_sub(tail_budget).max(head_end);
        while tail_start < text.len() && !text.is_char_boundary(tail_start) {
            tail_start += 1;
        }
        let middle_signal = extract_high_signal_middle(&text[head_end..tail_start], middle_budget);
        if !middle_signal.is_empty() {
            return format!(
                "{}{}{}{}{}",
                &text[..head_end],
                MID_MARKER_A,
                middle_signal,
                MID_MARKER_B,
                &text[tail_start..]
            );
        }
    }
    let head_budget = (available / 3).max(24).min(available);
    let tail_budget = available.saturating_sub(head_budget);
    let mut head_end = head_budget.min(text.len());
    while !text.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = text.len().saturating_sub(tail_budget).max(head_end);
    while tail_start < text.len() && !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    format!("{}{}{}", &text[..head_end], MARKER, &text[tail_start..])
}

fn extract_high_signal_middle(middle: &str, budget: usize) -> String {
    if middle.is_empty() || budget < 64 {
        return String::new();
    }
    let mut selected = String::new();
    for line in middle.lines() {
        let lower = line.to_ascii_lowercase();
        let is_signal = lower.contains("error:")
            || lower.contains("error[")
            || lower.contains("failed")
            || lower.contains("panic")
            || lower.contains("exception")
            || lower.contains("traceback")
            || lower.contains("fatal:");
        if !is_signal {
            continue;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let piece_len = trimmed.len() + usize::from(!selected.is_empty());
        if selected.len() + piece_len > budget {
            break;
        }
        if !selected.is_empty() {
            selected.push('\n');
        }
        selected.push_str(trimmed);
    }
    selected
}

const MICRO_COMPACT_MIN_RECLAIM_BYTES: usize = 16 * 1024;
const MICRO_COMPACT_TOOL_THRESHOLD_BYTES: usize = 2 * 1024;
const MICRO_COMPACT_SUPERSEDED_READ_MIN_BYTES: usize = 512;
const MICRO_COMPACT_PROTECTED_RECENT_STEPS: usize = 3;

/// Sticky-watermark micro-compaction: when input pressure reaches the 60% target line
/// and at least 16 KiB of older (outside the latest 3 completed steps) tool outputs
/// can be reclaimed, externalizes them into durable `model-tool-result` artifacts and
/// appends a single `context/micro_compacted` event so subsequent steps keep an
/// invariant prompt-cache prefix until the next watermark or full compaction.
pub(crate) fn maybe_micro_compact_surface(
    sessions: &AgentSessionStore,
    artifacts: &AgentArtifactStore,
    session_id: &str,
    turn_id: &str,
    step_id: &str,
    budget: &ModelSurfaceBudget,
    has_read_tool_result: bool,
) -> Result<bool, String> {
    if !has_read_tool_result || budget.estimated_input_tokens < budget.compaction_target_tokens {
        return Ok(false);
    }
    let events = sessions.all_events(session_id)?;
    let mask = super::active_event_mask(&events);

    let mut replaced_through_seq = 0_u64;
    let mut already_compacted = HashSet::<u64>::new();
    let mut completed_step_end_seqs = Vec::<u64>::new();
    let mut call_meta = HashMap::<String, (String, String, Option<String>)>::new();
    let mut latest_file_seq = HashMap::<(String, String, String), u64>::new();

    for (idx, event) in events.iter().enumerate() {
        if !mask[idx] {
            continue;
        }
        match &event.payload {
            super::AgentSessionEventPayload::CompactionSummary {
                replaced_through_seq: through,
                ..
            } => {
                replaced_through_seq = replaced_through_seq.max(*through);
            }
            super::AgentSessionEventPayload::ContextMicroCompacted { replacements, .. } => {
                for item in replacements {
                    already_compacted.insert(item.target_seq);
                }
            }
            super::AgentSessionEventPayload::StepEnd { .. } if event.seq > replaced_through_seq => {
                completed_step_end_seqs.push(event.seq);
            }
            super::AgentSessionEventPayload::ToolCall { call } => {
                let target_id = call
                    .target
                    .as_ref()
                    .map(|t| t.target_id.clone())
                    .unwrap_or_default();
                let scope = call
                    .arguments
                    .get("fileScope")
                    .and_then(Value::as_str)
                    .unwrap_or("workspace")
                    .to_string();
                let path = call
                    .arguments
                    .get("path")
                    .and_then(Value::as_str)
                    .map(|p| p.trim().replace('\\', "/"));
                call_meta.insert(call.call_id.clone(), (target_id, scope, path));
            }
            super::AgentSessionEventPayload::ToolResult {
                call_id,
                name,
                status: super::AgentToolResultStatus::Completed,
                data: Some(data),
                ..
            } if event.seq > replaced_through_seq
                && matches!(
                    name.as_str(),
                    "read_file" | "write_file" | "edit_file" | "apply_patch"
                ) =>
            {
                let (target_id, scope, call_path) = call_meta
                    .get(call_id)
                    .cloned()
                    .unwrap_or_else(|| (String::new(), "workspace".into(), None));
                let observed_path = data
                    .get("path")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        data.get("files")
                            .and_then(Value::as_array)
                            .and_then(|files| files.first())
                            .and_then(|item| item.get("path"))
                            .and_then(Value::as_str)
                    })
                    .map(|p| p.trim().replace('\\', "/"))
                    .or(call_path);
                if let Some(path) = observed_path {
                    latest_file_seq.insert((target_id, scope, path), event.seq);
                }
            }
            _ => {}
        }
    }

    if completed_step_end_seqs.len() <= MICRO_COMPACT_PROTECTED_RECENT_STEPS {
        return Ok(false);
    }
    let cutoff_seq = completed_step_end_seqs
        [completed_step_end_seqs.len() - MICRO_COMPACT_PROTECTED_RECENT_STEPS - 1];

    struct Candidate {
        target_seq: u64,
        call_id: String,
        body: Value,
        original_len: usize,
        superseded_read: bool,
    }

    let mut candidates = Vec::<Candidate>::new();
    let mut total_reclaim_estimate = 0_usize;

    for (idx, event) in events.iter().enumerate() {
        if !mask[idx] || event.seq <= replaced_through_seq || event.seq > cutoff_seq {
            continue;
        }
        if already_compacted.contains(&event.seq) {
            continue;
        }
        let super::AgentSessionEventPayload::ToolResult {
            call_id,
            name,
            status,
            summary,
            data,
            ..
        } = &event.payload
        else {
            continue;
        };
        if matches!(
            name.as_str(),
            "skill"
                | "read_terminal"
                | "wait_terminal"
                | "ask_user_question"
                | "request_user_action"
                | READ_TOOL_RESULT
        ) {
            continue;
        }
        let body = json!({
            "status": status,
            "summary": summary,
            "data": data,
        });
        let serialized_len = serde_json::to_string(&body).map_or(0, |text| text.len());
        let superseded_read = name == "read_file"
            && *status == super::AgentToolResultStatus::Completed
            && data.as_ref().is_some_and(|d| {
                let (target_id, scope, call_path) = call_meta
                    .get(call_id)
                    .cloned()
                    .unwrap_or_else(|| (String::new(), "workspace".into(), None));
                let observed_path = d
                    .get("path")
                    .and_then(Value::as_str)
                    .map(|p| p.trim().replace('\\', "/"))
                    .or(call_path);
                observed_path.is_some_and(|path| {
                    latest_file_seq
                        .get(&(target_id, scope, path))
                        .is_some_and(|latest| *latest > event.seq)
                })
            });
        let eligible = if superseded_read {
            serialized_len > MICRO_COMPACT_SUPERSEDED_READ_MIN_BYTES
        } else {
            serialized_len > MICRO_COMPACT_TOOL_THRESHOLD_BYTES
        };
        if !eligible {
            continue;
        }
        total_reclaim_estimate =
            total_reclaim_estimate.saturating_add(serialized_len.saturating_sub(384));
        candidates.push(Candidate {
            target_seq: event.seq,
            call_id: call_id.clone(),
            body,
            original_len: serialized_len,
            superseded_read,
        });
    }

    if candidates.is_empty() || total_reclaim_estimate < MICRO_COMPACT_MIN_RECLAIM_BYTES {
        return Ok(false);
    }

    let mut replacements = Vec::with_capacity(candidates.len());
    let mut saved_bytes = 0_u64;
    for mut candidate in candidates.into_iter().take(512) {
        let artifact = artifacts.store_json(
            session_id,
            "model-tool-result",
            "Complete redacted tool result",
            &candidate.body,
        )?;
        publish_artifact(sessions, session_id, turn_id, step_id, &artifact)?;
        let is_failed = candidate
            .body
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| status == "failed");
        let compact_data = if candidate.superseded_read {
            let mut map = serde_json::Map::new();
            if let Some(path) = candidate.body.pointer("/data/path").and_then(Value::as_str) {
                map.insert("path".into(), json!(path));
            }
            if let Some(sha) = candidate
                .body
                .pointer("/data/sha256")
                .and_then(Value::as_str)
            {
                map.insert("sha256".into(), json!(sha));
            }
            map.insert("superseded".into(), json!(true));
            map.insert("artifactRef".into(), json!(artifact.artifact_id));
            map.insert("sizeBytes".into(), json!(artifact.size_bytes));
            map.insert("readWith".into(), json!(READ_TOOL_RESULT));
            Value::Object(map)
        } else {
            result_reference(
                candidate.body.get("data").unwrap_or(&Value::Null),
                &artifact,
                if is_failed { 1024 } else { 256 },
            )
        };
        candidate.body["data"] = compact_data;
        if let Some(summary) = candidate.body.get("summary").and_then(Value::as_str) {
            candidate.body["summary"] =
                json!(bounded_text(summary, if is_failed { 1024 } else { 256 }));
        }
        let compact_str =
            serde_json::to_string(&candidate.body).map_err(|error| error.to_string())?;
        if compact_str.len() >= candidate.original_len {
            continue;
        }
        saved_bytes =
            saved_bytes.saturating_add((candidate.original_len - compact_str.len()) as u64);
        replacements.push(super::AgentMicroCompactedToolReplacement {
            target_seq: candidate.target_seq,
            call_id: candidate.call_id,
            content: compact_str,
        });
    }

    if replacements.is_empty() || saved_bytes < MICRO_COMPACT_MIN_RECLAIM_BYTES as u64 {
        return Ok(false);
    }

    sessions.append(
        session_id,
        Some(turn_id.to_string()),
        Some(step_id.to_string()),
        super::AgentSessionEventPayload::ContextMicroCompacted {
            cutoff_seq,
            saved_bytes,
            replacements,
        },
    )?;
    Ok(true)
}

pub(crate) fn bound_request_results(
    sessions: &AgentSessionStore,
    artifacts: &AgentArtifactStore,
    session_id: &str,
    turn_id: &str,
    step_id: &str,
    request: &mut ModelRequest,
    budget: &ModelSurfaceBudget,
) -> Result<(), String> {
    if !budget.requires_compaction()
        || !request
            .tools
            .iter()
            .any(|tool| tool.name == READ_TOOL_RESULT)
    {
        return Ok(());
    }
    let maximum = (budget.usable_input_tokens.saturating_mul(4) / 16).clamp(1024, 8192) as usize;
    for message in &mut request.messages {
        let ModelMessage::Tool { name, content, .. } = message else {
            continue;
        };
        // Skill instructions must remain complete. Terminal observations are
        // deliberately ephemeral and must never be copied into an artifact.
        // Human answers use a flat payload and remain complete human input.
        if matches!(
            name.as_str(),
            "skill"
                | "read_terminal"
                | "wait_terminal"
                | "ask_user_question"
                | "request_user_action"
                | READ_TOOL_RESULT
        ) || content.len() <= maximum
        {
            continue;
        }
        let mut body: Value = serde_json::from_str(content)
            .map_err(|error| format!("Invalid structured tool result: {error}"))?;
        let artifact = artifacts.store_json(
            session_id,
            "model-tool-result",
            "Complete redacted tool result",
            &body,
        )?;
        publish_artifact(sessions, session_id, turn_id, step_id, &artifact)?;
        body["data"] = result_reference(
            body.get("data").unwrap_or(&Value::Null),
            &artifact,
            (maximum / 8).clamp(64, 512),
        );
        if let Some(summary) = body.get("summary").and_then(Value::as_str) {
            body["summary"] = json!(bounded_text(summary, (maximum / 4).clamp(128, 1024)));
        }
        *content = serde_json::to_string(&body).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn result_reference(
    original: &Value,
    artifact: &AgentArtifactMetadata,
    preview_bytes: usize,
) -> Value {
    let original = crate::redaction::redact_json_value(original);
    let mut data = serde_json::Map::new();
    if let Some(original) = original.as_object() {
        for (key, value) in original {
            if matches!(
                key.as_str(),
                "status"
                    | "exitCode"
                    | "signal"
                    | "reason"
                    | "processHandle"
                    | "durationMs"
                    | "timedOut"
                    | "cancelled"
                    | "state"
                    | "channel"
                    | "execution"
                    | "path"
                    | "totalLines"
                    | "lineCount"
                    | "matchCount"
                    | "entryCount"
                    | "httpStatus"
                    | "statusCode"
                    | "method"
                    | "url"
                    | "service"
                    | "unit"
                    | "count"
                    | "hasMore"
                    | "nextOffset"
            ) && (value.is_null()
                || value.is_boolean()
                || value.is_number()
                || value.as_str().is_some_and(|text| text.len() <= 256))
            {
                data.insert(key.clone(), value.clone());
            }
        }
        for field in [
            "stdout",
            "stderr",
            "combinedOutput",
            "content",
            "body",
            "detail",
        ] {
            if let Some(text) = original.get(field).and_then(Value::as_str) {
                data.insert(field.into(), json!(bounded_text(text, preview_bytes)));
            }
        }
        if let Some(truncated) = original.get("truncated").and_then(Value::as_bool) {
            data.insert("sourceTruncated".into(), json!(truncated));
        }
    }
    data.insert("artifactRef".into(), json!(artifact.artifact_id));
    data.insert("sizeBytes".into(), json!(artifact.size_bytes));
    data.insert("sha256".into(), json!(artifact.sha256));
    data.insert("truncated".into(), json!(true));
    data.insert("readWith".into(), json!(READ_TOOL_RESULT));
    data.insert("sensitivity".into(), json!(artifact.sensitivity));
    Value::Object(data)
}

pub(crate) fn artifact_event(metadata: &AgentArtifactMetadata) -> AgentSessionEventPayload {
    AgentSessionEventPayload::ContextArtifact {
        artifact_id: metadata.artifact_id.clone(),
        kind: metadata.kind.clone(),
        title: metadata.title.clone(),
        size_bytes: Some(metadata.size_bytes),
        media_type: Some(metadata.media_type.clone()),
        sha256: Some(metadata.sha256.clone()),
        sensitivity: Some(metadata.sensitivity),
    }
}

pub(crate) fn publish_artifact(
    sessions: &AgentSessionStore,
    session_id: &str,
    turn_id: &str,
    step_id: &str,
    metadata: &AgentArtifactMetadata,
) -> Result<(), String> {
    if !sessions.read_events(session_id, |events| events.iter().any(|event| matches!(&event.payload, AgentSessionEventPayload::ContextArtifact { artifact_id, kind, .. } if artifact_id == &metadata.artifact_id && kind == &metadata.kind)))? {
        sessions.append(session_id, Some(turn_id.into()), Some(step_id.into()), artifact_event(metadata))?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadArguments {
    artifact_id: String,
    #[serde(default)]
    offset: usize,
    #[serde(default = "default_read_max_bytes")]
    max_bytes: usize,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    start_line: Option<usize>,
    #[serde(default)]
    end_line: Option<usize>,
    #[serde(default)]
    from_end: Option<bool>,
}

fn default_read_max_bytes() -> usize {
    READ_TOOL_RESULT_PAGE_BYTES
}

pub(crate) fn read_result(
    sessions: &AgentSessionStore,
    artifacts: &AgentArtifactStore,
    session_id: &str,
    arguments: Value,
) -> Result<Value, String> {
    let args: ReadArguments = serde_json::from_value(arguments)
        .map_err(|error| format!("Invalid read_tool_result arguments: {error}"))?;
    super::session::validate_identifier(&args.artifact_id, "artifactId")?;
    if args.max_bytes == 0 {
        return Err(
            "maxBytes must be a positive integer; omit it to use the default page size".into(),
        );
    }
    let max_bytes = args.max_bytes.min(READ_TOOL_RESULT_PAGE_BYTES);
    let mode_count = usize::from(args.query.is_some())
        + usize::from(args.start_line.is_some() || args.end_line.is_some())
        + usize::from(args.from_end == Some(true));
    if mode_count > 1 {
        return Err(
            "read_tool_result accepts at most one of query, startLine/endLine, or fromEnd=true"
                .into(),
        );
    }
    if mode_count == 1 && args.offset > 0 {
        return Err(
            "read_tool_result cannot combine offset with query, startLine/endLine, or fromEnd=true"
                .into(),
        );
    }
    let metadata = sessions
        .read_events(session_id, |events| {
            events
                .iter()
                .filter_map(tool_result_metadata)
                .find(|item| item.artifact_id == args.artifact_id)
        })?
        .ok_or("Tool result artifact was not found in this session")?;
    let bytes = artifacts.retrieve(session_id, &metadata, metadata.size_bytes as usize)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| "Tool result is not UTF-8")?;

    if let Some(query) = args.query.as_deref() {
        if query.is_empty() || query.len() > 1024 {
            return Err("query must be a non-empty string up to 1024 bytes".into());
        }
        let lower_query = query.to_ascii_lowercase();
        let lines: Vec<&str> = text.lines().collect();
        let mut excerpt = String::new();
        let mut matched_lines = 0usize;
        let mut truncated = false;
        let mut last_emitted: Option<usize> = None;
        for (idx, line) in lines.iter().enumerate() {
            if !line.to_ascii_lowercase().contains(&lower_query) {
                continue;
            }
            matched_lines += 1;
            let start = idx.saturating_sub(2);
            let end = (idx + 3).min(lines.len());
            for (cur, cur_line) in lines.iter().enumerate().take(end).skip(start) {
                if last_emitted.is_some_and(|prev| cur <= prev) {
                    continue;
                }
                let formatted = format!("{}| {}\n", cur + 1, cur_line);
                if excerpt.len() + formatted.len() > max_bytes {
                    truncated = true;
                    break;
                }
                excerpt.push_str(&formatted);
                last_emitted = Some(cur);
            }
            if truncated {
                break;
            }
        }
        return Ok(json!({
            "artifactRef": metadata.artifact_id,
            "sha256": metadata.sha256,
            "sizeBytes": text.len(),
            "totalLines": lines.len(),
            "matchedLines": matched_lines,
            "maxBytes": max_bytes,
            "readBytes": excerpt.len(),
            "hasMore": truncated,
            "untrustedExcerpt": excerpt.trim_end_matches('\n')
        }));
    }

    if args.start_line.is_some() || args.end_line.is_some() {
        let lines: Vec<&str> = text.lines().collect();
        let start_line = args.start_line.unwrap_or(1);
        if start_line == 0 {
            return Err("startLine is 1-indexed and must be >= 1".into());
        }
        let end_line = args.end_line.unwrap_or(lines.len().max(start_line));
        if end_line < start_line {
            return Err("endLine must be >= startLine".into());
        }
        if !lines.is_empty() && start_line > lines.len() {
            return Err(format!(
                "startLine {start_line} exceeds artifact totalLines ({})",
                lines.len()
            ));
        }
        let mut excerpt = String::new();
        let mut actual_end = start_line.saturating_sub(1);
        let mut hit_limit = false;
        let target_end = end_line.min(lines.len());
        for line_no in start_line..=target_end {
            let formatted = format!("{line_no}| {}\n", lines[line_no - 1]);
            if !excerpt.is_empty() && excerpt.len() + formatted.len() > max_bytes {
                hit_limit = true;
                break;
            }
            excerpt.push_str(&formatted);
            actual_end = line_no;
        }
        return Ok(json!({
            "artifactRef": metadata.artifact_id,
            "sha256": metadata.sha256,
            "sizeBytes": text.len(),
            "startLine": start_line,
            "endLine": actual_end,
            "totalLines": lines.len(),
            "maxBytes": max_bytes,
            "readBytes": excerpt.len(),
            "hasMore": hit_limit || actual_end < lines.len(),
            "untrustedExcerpt": excerpt.trim_end_matches('\n')
        }));
    }

    if args.from_end == Some(true) {
        let mut start = text.len().saturating_sub(max_bytes);
        while start < text.len() && !text.is_char_boundary(start) {
            start += 1;
        }
        return Ok(json!({
            "artifactRef": metadata.artifact_id,
            "sha256": metadata.sha256,
            "sizeBytes": text.len(),
            "offset": start,
            "maxBytes": max_bytes,
            "readBytes": text.len() - start,
            "nextOffset": text.len(),
            "hasMore": false,
            "fromEnd": true,
            "untrustedExcerpt": &text[start..]
        }));
    }

    if args.offset > text.len() {
        return Err(format!(
            "offset {} exceeds result size ({} bytes); omit offset or pass a byte offset <= {}",
            args.offset,
            text.len(),
            text.len()
        ));
    }
    let offset = text.floor_char_boundary(args.offset);
    let end = text.floor_char_boundary(offset.saturating_add(max_bytes).min(text.len()));
    if end == offset && end < text.len() {
        return Err("maxBytes is too small for the next UTF-8 character; omit it to use the default page size".into());
    }
    let mut result = json!({
        "artifactRef": metadata.artifact_id,
        "sha256": metadata.sha256,
        "sizeBytes": text.len(),
        "offset": offset,
        "maxBytes": max_bytes,
        "readBytes": end - offset,
        "nextOffset": end,
        "hasMore": end < text.len(),
        "untrustedExcerpt": &text[offset..end]
    });
    if offset != args.offset {
        result["alignedFromOffset"] = json!(args.offset);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    include!("tests/tool_output.rs");
}
