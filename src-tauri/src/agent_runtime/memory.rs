//! Durable, bounded, secret-free Agent memory for global user preferences and
//! per-profile host context.
//!
//! Two model-facing synthetic tools operate here:
//! - `record_host_facts`: records concise, objective environment facts for a
//!   saved remote SSH profile (`source = "auto"`, undoable, never overwrites
//!   user-pinned entries).
//! - `propose_memory`: queues a non-blocking durable proposal (`status = "proposed"`)
//!   for behavioral rules or user preferences so human confirmation never pauses
//!   an active turn.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::db::{
    current_timestamp_ms, AgentMemoryRow, AgentSessionDigestRow, Database, UpsertAutoFactOutcome,
};
use crate::redaction::redact_sensitive_text;

use super::{
    assistant_content_text, AgentMessageSourceKind, AgentSessionEvent, AgentSessionEventPayload,
    AgentSessionHeader, AgentSessionTarget,
};

pub(crate) const RECORD_HOST_FACTS_TOOL: &str = "record_host_facts";
pub(crate) const PROPOSE_MEMORY_TOOL: &str = "propose_memory";
pub(crate) const RECALL_HOST_HISTORY_TOOL: &str = "recall_host_history";

pub(crate) const MAX_USER_MEMORY_ENTRIES: usize = 20;
pub(crate) const MAX_USER_MEMORY_BYTES: usize = 2 * 1024;
pub(crate) const MAX_PROFILE_PINNED_RULES: usize = 15;
pub(crate) const MAX_PROFILE_AUTO_FACTS: usize = 20;
pub(crate) const MAX_PROFILE_MEMORY_BYTES: usize = 3 * 1024;

const MAX_MEMORY_CONTENT_CHARS: usize = 240;
const MAX_FACT_VALUE_CHARS: usize = 140;
const MAX_QUALIFIER_CHARS: usize = 48;
const MAX_REASON_CHARS: usize = 240;
const MAX_FACTS_PER_CALL: usize = 8;
const STALE_AUTO_FACT_MS: i64 = 30 * 24 * 60 * 60 * 1000;

const ALLOWED_FACT_KEYS: &[&str] = &[
    "os",
    "arch",
    "shell",
    "pkg_manager",
    "container_runtime",
    "service_manager",
    "app_path",
    "log_path",
    "config_path",
    "deploy_entry",
    "custom",
];

pub(crate) fn is_memory_tool(name: &str) -> bool {
    matches!(
        name,
        RECORD_HOST_FACTS_TOOL | PROPOSE_MEMORY_TOOL | RECALL_HOST_HISTORY_TOOL
    )
}

pub(crate) fn recall_host_history_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["query"],
        "properties": {
            "query": {
                "type": "string",
                "minLength": 1,
                "maxLength": 200
            },
            "scope": {
                "type": "string",
                "enum": ["currentHost", "all"],
                "default": "currentHost"
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": 5,
                "default": 3
            }
        }
    })
}

pub(crate) fn record_host_facts_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["facts"],
        "properties": {
            "facts": {
                "type": "array",
                "minItems": 1,
                "maxItems": MAX_FACTS_PER_CALL,
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["key", "action"],
                    "properties": {
                        "key": {
                            "type": "string",
                            "enum": ALLOWED_FACT_KEYS
                        },
                        "qualifier": {
                            "type": "string",
                            "maxLength": MAX_QUALIFIER_CHARS
                        },
                        "value": {
                            "type": "string",
                            "maxLength": MAX_FACT_VALUE_CHARS,
                            "description": "Required for upsert; omit for remove."
                        },
                        "action": {
                            "type": "string",
                            "enum": ["upsert", "remove"],
                            "default": "upsert"
                        }
                    }
                }
            }
        }
    })
}

pub(crate) fn propose_memory_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["mode", "scope", "kind", "reason"],
        "properties": {
            "mode": {
                "type": "string",
                "enum": ["create", "update", "delete"]
            },
            "scope": {
                "type": "string",
                "enum": ["user", "profile"]
            },
            "kind": {
                "type": "string",
                "enum": ["preference", "rule"]
            },
            "targetMemoryId": {
                "type": "string",
                "maxLength": 64,
                "description": "Required for update/delete."
            },
            "content": {
                "type": "string",
                "maxLength": MAX_MEMORY_CONTENT_CHARS,
                "description": "Required for create/update."
            },
            "reason": {
                "type": "string",
                "minLength": 1,
                "maxLength": MAX_REASON_CHARS
            }
        }
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentMemorySettings {
    pub(crate) auto_host_facts: bool,
    pub(crate) proposals_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfileMemorySummary {
    pub(crate) profile_id: String,
    pub(crate) active_rule_count: usize,
    pub(crate) active_fact_count: usize,
    pub(crate) stale_count: usize,
    pub(crate) pending_proposal_count: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct MemoryToolOutcome {
    pub(crate) content: String,
    pub(crate) data: Value,
}

fn new_memory_id() -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("m_{}", &raw[..10])
}

fn normalize_single_line(raw: &str, max_chars: usize, label: &str) -> Result<String, String> {
    if raw
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(format!("{label} contains unsupported control characters"));
    }
    let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        return Err(format!("{label} must not be empty"));
    }
    if normalized.chars().count() > max_chars {
        return Err(format!("{label} must be at most {max_chars} characters"));
    }
    let redacted = redact_sensitive_text(&normalized);
    if redacted != normalized {
        return Err(format!(
            "{label} was rejected because it appears to contain sensitive data or credentials"
        ));
    }
    Ok(normalized)
}

fn normalize_fact_key(key: &str, qualifier: Option<&str>) -> Result<String, String> {
    let trimmed_key = key.trim();
    if !ALLOWED_FACT_KEYS.contains(&trimmed_key) {
        return Err(format!("unsupported host fact key: {trimmed_key}"));
    }
    let Some(raw_q) = qualifier.map(str::trim).filter(|q| !q.is_empty()) else {
        return Ok(trimmed_key.to_string());
    };
    let lowered = raw_q.to_ascii_lowercase();
    if lowered.chars().count() > MAX_QUALIFIER_CHARS
        || !lowered
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '/'))
    {
        return Err(format!(
            "qualifier must use at most {MAX_QUALIFIER_CHARS} safe identifier characters"
        ));
    }
    Ok(format!("{trimmed_key}:{lowered}"))
}

fn verified_remote_profile_id(
    database: &Database,
    target: &AgentSessionTarget,
) -> Result<String, String> {
    if target.kind != "remote" {
        return Err("Host memory is only available for saved remote SSH profiles".into());
    }
    let profile_id = target
        .profile_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Host memory requires a saved SSH connection profile".to_string())?;
    let profile = database
        .get_profile(profile_id)?
        .ok_or_else(|| format!("Saved SSH profile {profile_id} was not found"))?;
    if let Some(host) = target.host.as_deref() {
        if profile.host != host {
            return Err("Target host does not match the saved SSH profile identity".into());
        }
    }
    if let Some(port) = target.port {
        if profile.port != port {
            return Err("Target port does not match the saved SSH profile identity".into());
        }
    }
    if let Some(username) = target.username.as_deref() {
        if profile.username != username {
            return Err("Target username does not match the saved SSH profile identity".into());
        }
    }
    Ok(profile.id)
}

pub(crate) fn execute_memory_tool(
    database: &Database,
    session_id: &str,
    target: &AgentSessionTarget,
    tool_name: &str,
    arguments: Value,
) -> Result<MemoryToolOutcome, String> {
    match tool_name {
        RECORD_HOST_FACTS_TOOL => execute_record_host_facts(database, target, arguments),
        PROPOSE_MEMORY_TOOL => execute_propose_memory(database, target, arguments),
        RECALL_HOST_HISTORY_TOOL => {
            execute_recall_host_history(database, session_id, target, arguments)
        }
        _ => Err(format!("Unsupported memory tool: {tool_name}")),
    }
}

fn execute_recall_host_history(
    database: &Database,
    current_session_id: &str,
    target: &AgentSessionTarget,
    arguments: Value,
) -> Result<MemoryToolOutcome, String> {
    let obj = arguments
        .as_object()
        .ok_or_else(|| "recall_host_history arguments must be an object".to_string())?;
    let raw_query = obj
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if raw_query.is_empty() || raw_query.chars().count() > 200 {
        return Err("query must be between 1 and 200 characters".into());
    }
    let scope = obj
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("currentHost");
    if !matches!(scope, "currentHost" | "all") {
        return Err(format!("unsupported scope: {scope}"));
    }
    let limit = obj
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(3)
        .clamp(1, 5) as usize;

    let profile_filter = if scope == "currentHost" {
        if target.kind == "remote" {
            match verified_remote_profile_id(database, target) {
                Ok(pid) => Some(pid),
                Err(_) => {
                    return Ok(MemoryToolOutcome {
                        content: "No saved SSH profile is attached to this target; try scope=\"all\" to search other remembered sessions.".into(),
                        data: json!({
                            "memoryAction": "recallHostHistory",
                            "query": raw_query,
                            "scope": scope,
                            "matches": [],
                        }),
                    });
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let rows = database.search_agent_session_digests(
        raw_query,
        profile_filter.as_deref(),
        Some(current_session_id),
        limit,
    )?;

    let now_ms = current_timestamp_ms();
    let matches_json: Vec<Value> = rows
        .iter()
        .map(|row| {
            let user_request = readable_digest_user_request(&row.user_request);
            json!({
                "id": row.id,
                "sessionId": row.session_id,
                "turnId": row.turn_id,
                "profileId": row.profile_id,
                "hostLabel": row.host_label,
                "sessionTitle": row.session_title,
                "userRequest": user_request.as_ref(),
                "outcomeSummary": row.outcome_summary,
                "commandsSummary": row.commands_summary,
                "updatedAt": row.updated_at,
                "ageLabel": format_relative_age(now_ms, row.updated_at),
            })
        })
        .collect();

    let content = if rows.is_empty() {
        format!("No past session digests matched \"{raw_query}\".")
    } else {
        let mut lines = vec![format!(
            "Found {} past session digest(s) matching \"{}\" (redacted historical notes; verify live host state before acting):",
            rows.len(),
            raw_query
        )];
        for (idx, row) in rows.iter().enumerate() {
            let title = row
                .session_title
                .as_deref()
                .filter(|v| !v.trim().is_empty())
                .unwrap_or("Untitled session");
            let host = row.host_label.as_deref().unwrap_or(&row.target_kind);
            let age = format_relative_age(now_ms, row.updated_at);
            let user_request = readable_digest_user_request(&row.user_request);
            lines.push(format!(
                "{}. [{} | {} | {}] Request: {} | Outcome: {}{}",
                idx + 1,
                title,
                host,
                age,
                user_request,
                row.outcome_summary,
                if row.commands_summary.is_empty() {
                    String::new()
                } else {
                    format!(" | Commands: {}", row.commands_summary)
                }
            ));
        }
        lines.join("\n")
    };

    Ok(MemoryToolOutcome {
        content,
        data: json!({
            "memoryAction": "recallHostHistory",
            "query": raw_query,
            "scope": scope,
            "profileId": profile_filter,
            "matches": matches_json,
        }),
    })
}

fn truncate_redacted_single_line(raw: &str, max_chars: usize) -> String {
    let redacted = redact_sensitive_text(raw);
    let collapsed = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (idx, ch) in collapsed.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

pub(crate) fn readable_digest_user_request(raw: &str) -> std::borrow::Cow<'_, str> {
    let summary = crate::ai_attachment::user_prompt_summary(raw);
    if let std::borrow::Cow::Owned(text) = summary {
        return std::borrow::Cow::Owned(text);
    }
    const TRUNCATED_PREFIX: &str = "{\"shellspanDocumentMessage\":1,\"text\":";
    if let Some(rest) = raw.strip_prefix(TRUNCATED_PREFIX) {
        let mut de = serde_json::Deserializer::from_str(rest);
        if let Ok(text) = String::deserialize(&mut de) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return std::borrow::Cow::Owned(trimmed.to_string());
            }
        }
    }
    std::borrow::Cow::Borrowed(raw)
}

pub(crate) fn index_completed_turn_digest(
    database: &Database,
    header: &AgentSessionHeader,
    turn_id: &str,
    events: &[AgentSessionEvent],
) -> Result<bool, String> {
    if header.subagent.is_some() {
        return Ok(false);
    }
    let mut user_parts: Vec<String> = Vec::new();
    let mut assistant_parts: Vec<String> = Vec::new();
    let mut commands: Vec<String> = Vec::new();
    let mut seen_commands = std::collections::HashSet::<String>::new();

    for event in events {
        if event.turn_id.as_deref() != Some(turn_id) {
            continue;
        }
        match &event.payload {
            AgentSessionEventPayload::UserMessage { message }
                if message.source.kind == AgentMessageSourceKind::User =>
            {
                let summary = crate::ai_attachment::user_prompt_summary(&message.content);
                let trimmed = summary.trim();
                if !trimmed.is_empty() {
                    user_parts.push(trimmed.to_string());
                }
            }
            AgentSessionEventPayload::AssistantMessage { content, .. } => {
                let text = assistant_content_text(content);
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    assistant_parts.push(trimmed.to_string());
                }
            }
            AgentSessionEventPayload::ToolCall { call } => {
                if let Some(cmd) = call.arguments.get("command").and_then(Value::as_str) {
                    let clean = truncate_redacted_single_line(cmd, 80);
                    if !clean.is_empty()
                        && seen_commands.insert(clean.clone())
                        && commands.len() < 6
                    {
                        commands.push(clean);
                    }
                } else if matches!(
                    call.name.as_str(),
                    "inspect_host"
                        | "inspect_service"
                        | "query_logs"
                        | "diagnose_endpoint"
                        | "probe_http"
                ) {
                    let label = call.name.clone();
                    if seen_commands.insert(label.clone()) && commands.len() < 6 {
                        commands.push(label);
                    }
                }
            }
            _ => {}
        }
    }

    let user_request = truncate_redacted_single_line(&user_parts.join(" "), 400);
    let outcome_summary = truncate_redacted_single_line(
        assistant_parts.last().map(String::as_str).unwrap_or(""),
        800,
    );
    if user_request.chars().count() < 4 || outcome_summary.chars().count() < 8 {
        return Ok(false);
    }

    let commands_summary = truncate_redacted_single_line(&commands.join(" ; "), 400);
    let (target_kind, profile_id, host_label) = match header.target.as_ref() {
        Some(target) if target.kind == "remote" => {
            let verified_pid = verified_remote_profile_id(database, target).ok();
            let label = target
                .label
                .as_deref()
                .or(target.host.as_deref())
                .map(|v| truncate_redacted_single_line(v, 100));
            ("remote".to_string(), verified_pid, label)
        }
        Some(target) => {
            let label = target
                .label
                .as_deref()
                .map(|v| truncate_redacted_single_line(v, 100));
            ("local".to_string(), None, label)
        }
        None => ("local".to_string(), None, None),
    };

    let session_title = header
        .title
        .as_deref()
        .map(|v| truncate_redacted_single_line(v, 120))
        .filter(|v| !v.is_empty());
    let now_ms = current_timestamp_ms();
    let row = AgentSessionDigestRow {
        id: format!("{}:{turn_id}", header.session_id),
        session_id: header.session_id.clone(),
        turn_id: turn_id.to_string(),
        profile_id,
        target_kind,
        host_label,
        session_title,
        user_request,
        outcome_summary,
        commands_summary,
        created_at: now_ms,
        updated_at: now_ms,
    };
    database.upsert_agent_session_digest(&row)?;
    Ok(true)
}

fn execute_record_host_facts(
    database: &Database,
    target: &AgentSessionTarget,
    arguments: Value,
) -> Result<MemoryToolOutcome, String> {
    if !database.agent_memory_auto_host_facts_enabled()? {
        return Err("Automatic host fact recording is disabled in AI Settings.".into());
    }
    let profile_id = verified_remote_profile_id(database, target)?;
    let facts = arguments
        .get("facts")
        .and_then(Value::as_array)
        .ok_or_else(|| "facts must be a non-empty array".to_string())?;
    if facts.is_empty() || facts.len() > MAX_FACTS_PER_CALL {
        return Err(format!(
            "facts must contain between 1 and {MAX_FACTS_PER_CALL} items"
        ));
    }

    let now_ms = current_timestamp_ms();
    let mut applied: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();

    for item in facts {
        let Some(obj) = item.as_object() else {
            skipped.push(json!({ "reason": "invalidItem" }));
            continue;
        };
        let key = obj.get("key").and_then(Value::as_str).unwrap_or("");
        let qualifier = obj.get("qualifier").and_then(Value::as_str);
        let action = obj
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("upsert");
        let fact_key = match normalize_fact_key(key, qualifier) {
            Ok(k) => k,
            Err(error) => {
                skipped.push(json!({ "key": key, "reason": error }));
                continue;
            }
        };

        if action == "remove" {
            match database.remove_auto_host_fact(&profile_id, &fact_key)? {
                Some(removed) => {
                    applied.push(json!({
                        "id": removed.id,
                        "action": "removed",
                        "factKey": fact_key,
                        "previousContent": removed.content,
                    }));
                }
                None => {
                    skipped.push(json!({
                        "factKey": fact_key,
                        "reason": "notFoundOrPinned",
                    }));
                }
            }
            continue;
        }

        if action != "upsert" {
            skipped.push(json!({ "factKey": fact_key, "reason": "unsupportedAction" }));
            continue;
        }

        let raw_value = obj.get("value").and_then(Value::as_str).unwrap_or("");
        let value = match normalize_single_line(raw_value, MAX_FACT_VALUE_CHARS, "value") {
            Ok(v) => v,
            Err(error) => {
                skipped.push(json!({ "factKey": fact_key, "reason": error }));
                continue;
            }
        };

        let id = new_memory_id();
        match database.upsert_auto_host_fact(
            &id,
            &profile_id,
            &fact_key,
            &value,
            MAX_PROFILE_AUTO_FACTS,
            now_ms,
        )? {
            UpsertAutoFactOutcome::Inserted { entry, evicted_id } => {
                applied.push(json!({
                    "id": entry.id,
                    "action": "inserted",
                    "factKey": fact_key,
                    "content": entry.content,
                    "evictedId": evicted_id,
                }));
            }
            UpsertAutoFactOutcome::Updated {
                entry,
                previous_content,
            } => {
                applied.push(json!({
                    "id": entry.id,
                    "action": "updated",
                    "factKey": fact_key,
                    "content": entry.content,
                    "previousContent": previous_content,
                }));
            }
            UpsertAutoFactOutcome::SkippedPinned { existing } => {
                skipped.push(json!({
                    "id": existing.id,
                    "factKey": fact_key,
                    "reason": "pinnedByUser",
                }));
            }
        }
    }

    let summary = if applied.is_empty() {
        format!("No host facts were updated ({} skipped).", skipped.len())
    } else {
        format!(
            "Recorded {} host environment fact(s) for profile {} ({} skipped).",
            applied.len(),
            profile_id,
            skipped.len()
        )
    };

    Ok(MemoryToolOutcome {
        content: summary,
        data: json!({
            "memoryAction": "recordHostFacts",
            "profileId": profile_id,
            "applied": applied,
            "skipped": skipped,
        }),
    })
}

fn proposal_target_key(mode: &str, target_id: &str) -> String {
    format!("proposal:{mode}:{target_id}")
}

fn parse_proposal_target_key(fact_key: Option<&str>) -> Option<(&str, &str)> {
    let raw = fact_key?;
    let rest = raw.strip_prefix("proposal:")?;
    let (mode, target_id) = rest.split_once(':')?;
    if matches!(mode, "update" | "delete") && !target_id.is_empty() {
        Some((mode, target_id))
    } else {
        None
    }
}

fn execute_propose_memory(
    database: &Database,
    target: &AgentSessionTarget,
    arguments: Value,
) -> Result<MemoryToolOutcome, String> {
    if !database.agent_memory_proposals_enabled()? {
        return Err("Memory proposals are disabled in AI Settings.".into());
    }
    let obj = arguments
        .as_object()
        .ok_or_else(|| "propose_memory arguments must be an object".to_string())?;
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .ok_or_else(|| "mode is required".to_string())?;
    if !matches!(mode, "create" | "update" | "delete") {
        return Err(format!("unsupported mode: {mode}"));
    }
    let scope = obj
        .get("scope")
        .and_then(Value::as_str)
        .ok_or_else(|| "scope is required".to_string())?;
    if !matches!(scope, "user" | "profile") {
        return Err(format!("unsupported scope: {scope}"));
    }
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| "kind is required".to_string())?;
    if !matches!(kind, "preference" | "rule") {
        return Err(format!("unsupported kind: {kind}"));
    }
    let reason = normalize_single_line(
        obj.get("reason").and_then(Value::as_str).unwrap_or(""),
        MAX_REASON_CHARS,
        "reason",
    )?;

    let profile_id = if scope == "profile" {
        Some(verified_remote_profile_id(database, target)?)
    } else {
        None
    };

    let target_memory_id = obj
        .get("targetMemoryId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if mode == "update" {
        let has_content = obj
            .get("content")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.trim().is_empty());
        if target_memory_id.is_none() && !has_content {
            return Err(
                "propose_memory mode='update' requires 'targetMemoryId' and 'content'".into(),
            );
        }
    }

    let content = match mode {
        "create" | "update" => normalize_single_line(
            obj.get("content").and_then(Value::as_str).unwrap_or(""),
            MAX_MEMORY_CONTENT_CHARS,
            "content",
        )?,
        "delete" => {
            let tid = target_memory_id
                .ok_or_else(|| "targetMemoryId is required when mode=delete".to_string())?;
            let existing = database
                .get_agent_memory(tid)?
                .ok_or_else(|| format!("Memory entry {tid} was not found"))?;
            existing.content
        }
        _ => unreachable!(),
    };

    let fact_key = match mode {
        "update" | "delete" => {
            let tid = target_memory_id
                .ok_or_else(|| format!("targetMemoryId is required when mode={mode}"))?;
            if database.get_agent_memory(tid)?.is_none() {
                return Err(format!("Memory entry {tid} was not found"));
            }
            Some(proposal_target_key(mode, tid))
        }
        _ => None,
    };

    // Deduplicate identical active or pending proposals for `create`.
    if mode == "create" {
        let existing = database.list_agent_memories(Some(scope), profile_id.as_deref(), None)?;
        if let Some(dup) = existing.iter().find(|entry| {
            matches!(entry.status.as_str(), "active" | "proposed")
                && entry.content.eq_ignore_ascii_case(&content)
        }) {
            return Ok(MemoryToolOutcome {
                content: format!(
                    "Equivalent memory already exists ({}, status={}).",
                    dup.id, dup.status
                ),
                data: json!({
                    "memoryAction": "proposeMemory",
                    "proposalId": dup.id,
                    "mode": mode,
                    "scope": dup.scope,
                    "profileId": dup.profile_id,
                    "kind": dup.kind,
                    "content": dup.content,
                    "reason": reason,
                    "status": if dup.status == "active" { "alreadyActive" } else { "proposed" },
                    "deduplicated": true,
                }),
            });
        }
    }

    let now_ms = current_timestamp_ms();
    let id = new_memory_id();
    let row = AgentMemoryRow {
        id: id.clone(),
        scope: scope.to_string(),
        profile_id: profile_id.clone(),
        kind: kind.to_string(),
        fact_key,
        content: content.clone(),
        reason: Some(reason.clone()),
        source: "proposed".into(),
        pinned: false,
        status: "proposed".into(),
        hit_count: 0,
        created_at: now_ms,
        updated_at: now_ms,
        verified_at: now_ms,
    };
    database.insert_agent_memory(&row)?;

    Ok(MemoryToolOutcome {
        content: format!(
            "Queued non-blocking memory proposal {id} ({scope}/{kind}) for user confirmation. Continue helping the user without waiting."
        ),
        data: json!({
            "memoryAction": "proposeMemory",
            "proposalId": id,
            "mode": mode,
            "scope": scope,
            "profileId": profile_id,
            "kind": kind,
            "content": content,
            "reason": reason,
            "targetMemoryId": target_memory_id,
            "status": "proposed",
        }),
    })
}

fn format_relative_age(now_ms: i64, verified_at: i64) -> String {
    let delta_ms = now_ms.saturating_sub(verified_at).max(0);
    let hours = delta_ms / (60 * 60 * 1000);
    if hours < 24 {
        if hours < 1 {
            "verified recently".into()
        } else {
            format!("verified {hours}h ago")
        }
    } else {
        let days = hours / 24;
        if delta_ms >= STALE_AUTO_FACT_MS {
            format!("verified {days}d ago; stale, re-verify before writes")
        } else {
            format!("verified {days}d ago")
        }
    }
}

fn append_bounded_line(buf: &mut String, line: &str, max_bytes: usize) -> bool {
    let needed = line.len() + usize::from(!buf.is_empty());
    if buf.len() + needed > max_bytes {
        return false;
    }
    if !buf.is_empty() {
        buf.push('\n');
    }
    buf.push_str(line);
    true
}

pub(crate) fn format_user_memory_for_prompt(database: &Database) -> Option<String> {
    let entries = database
        .list_agent_memories(Some("user"), None, Some("active"))
        .ok()?;
    if entries.is_empty() {
        return None;
    }
    let mut body = String::new();
    let mut included = 0usize;
    for entry in entries.into_iter().take(MAX_USER_MEMORY_ENTRIES) {
        let line = format!("- [{}] {}", entry.id, entry.content);
        if !append_bounded_line(&mut body, &line, MAX_USER_MEMORY_BYTES) {
            break;
        }
        included += 1;
    }
    if included == 0 {
        return None;
    }
    Some(format!(
        "User preferences remembered across sessions (follow unless overridden by higher-priority system, security, workspace, or explicit current-turn instructions):\n{body}\n"
    ))
}

pub(crate) fn format_profile_structured_memory(
    database: &Database,
    profile_id: &str,
) -> Option<String> {
    let entries = database
        .list_agent_memories(Some("profile"), Some(profile_id), Some("active"))
        .ok()?;
    if entries.is_empty() {
        return None;
    }
    let now_ms = current_timestamp_ms();
    let mut rules: Vec<&AgentMemoryRow> = entries
        .iter()
        .filter(|entry| entry.kind == "rule" || entry.pinned)
        .take(MAX_PROFILE_PINNED_RULES)
        .collect();
    rules.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then(b.updated_at.cmp(&a.updated_at))
    });

    let mut facts: Vec<&AgentMemoryRow> = entries
        .iter()
        .filter(|entry| entry.kind == "fact" && !entry.pinned)
        .take(MAX_PROFILE_AUTO_FACTS)
        .collect();
    // Fresh facts first, stale facts last.
    facts.sort_by_key(|entry| std::cmp::Reverse(entry.verified_at));

    let mut sections = String::new();
    if !rules.is_empty() {
        let mut rule_block = String::from(
            "Pinned host rules (follow unless overridden by user or security policy):",
        );
        let mut rule_count = 0usize;
        for entry in rules {
            let line = if let Some(key) = entry.fact_key.as_deref() {
                format!("- [{}] {}: {}", entry.id, key, entry.content)
            } else {
                format!("- [{}] {}", entry.id, entry.content)
            };
            if !append_bounded_line(&mut rule_block, &line, MAX_PROFILE_MEMORY_BYTES / 2) {
                break;
            }
            rule_count += 1;
        }
        if rule_count > 0 {
            sections.push_str(&rule_block);
            sections.push('\n');
        }
    }

    if !facts.is_empty() {
        let remaining = MAX_PROFILE_MEMORY_BYTES.saturating_sub(sections.len());
        if remaining > 120 {
            let mut fact_block = String::from(
                "Observed host environment facts (cached hints; re-verify before mutating or if anything looks outdated):",
            );
            let mut fact_count = 0usize;
            for entry in facts {
                let key = entry.fact_key.as_deref().unwrap_or("fact");
                let age = format_relative_age(now_ms, entry.verified_at);
                let line = format!("- {}: {} [{}]", key, entry.content, age);
                if !append_bounded_line(&mut fact_block, &line, remaining) {
                    break;
                }
                fact_count += 1;
            }
            if fact_count > 0 {
                if !sections.is_empty() {
                    sections.push('\n');
                }
                sections.push_str(&fact_block);
                sections.push('\n');
            }
        }
    }

    if sections.is_empty() {
        None
    } else {
        Some(sections)
    }
}

// --- Management operations for Tauri commands ---

pub(crate) fn get_memory_settings(database: &Database) -> Result<AgentMemorySettings, String> {
    Ok(AgentMemorySettings {
        auto_host_facts: database.agent_memory_auto_host_facts_enabled()?,
        proposals_enabled: database.agent_memory_proposals_enabled()?,
    })
}

pub(crate) fn set_memory_settings(
    database: &Database,
    settings: AgentMemorySettings,
) -> Result<AgentMemorySettings, String> {
    database.set_agent_memory_settings(settings.auto_host_facts, settings.proposals_enabled)?;
    Ok(settings)
}

pub(crate) fn list_memories(
    database: &Database,
    scope: Option<&str>,
    profile_id: Option<&str>,
) -> Result<Vec<AgentMemoryRow>, String> {
    database.list_agent_memories(scope, profile_id, None)
}

pub(crate) fn profile_memory_summary(
    database: &Database,
    profile_id: &str,
) -> Result<ProfileMemorySummary, String> {
    let entries = database.list_agent_memories(Some("profile"), Some(profile_id), None)?;
    let mut active_rule_count = 0usize;
    let mut active_fact_count = 0usize;
    let mut stale_count = 0usize;
    let mut pending_proposal_count = 0usize;
    for entry in entries {
        match entry.status.as_str() {
            "active" => {
                if entry.kind == "fact" && !entry.pinned {
                    active_fact_count += 1;
                } else {
                    active_rule_count += 1;
                }
            }
            "stale" => stale_count += 1,
            "proposed" => pending_proposal_count += 1,
            _ => {}
        }
    }
    Ok(ProfileMemorySummary {
        profile_id: profile_id.to_string(),
        active_rule_count,
        active_fact_count,
        stale_count,
        pending_proposal_count,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateAgentMemoryInput {
    pub(crate) scope: String,
    #[serde(default)]
    pub(crate) profile_id: Option<String>,
    pub(crate) kind: String,
    #[serde(default)]
    pub(crate) fact_key: Option<String>,
    pub(crate) content: String,
    #[serde(default)]
    pub(crate) pinned: Option<bool>,
}

pub(crate) fn create_manual_memory(
    database: &Database,
    input: CreateAgentMemoryInput,
) -> Result<AgentMemoryRow, String> {
    if !matches!(input.scope.as_str(), "user" | "profile") {
        return Err(format!("unsupported scope: {}", input.scope));
    }
    if !matches!(input.kind.as_str(), "fact" | "rule" | "preference") {
        return Err(format!("unsupported kind: {}", input.kind));
    }
    let profile_id = if input.scope == "profile" {
        let pid = input
            .profile_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "profileId is required for profile-scoped memory".to_string())?;
        if database.get_profile(pid)?.is_none() {
            return Err(format!("SSH profile {pid} was not found"));
        }
        Some(pid.to_string())
    } else {
        None
    };

    let content = normalize_single_line(&input.content, MAX_MEMORY_CONTENT_CHARS, "content")?;
    let fact_key = match input
        .fact_key
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        Some(raw) if input.scope == "profile" && input.kind == "fact" => {
            if let Some((k, q)) = raw.split_once(':') {
                Some(normalize_fact_key(k, Some(q))?)
            } else {
                Some(normalize_fact_key(raw, None)?)
            }
        }
        _ => None,
    };

    let now_ms = current_timestamp_ms();
    let row = AgentMemoryRow {
        id: new_memory_id(),
        scope: input.scope,
        profile_id,
        kind: input.kind,
        fact_key,
        content,
        reason: None,
        source: "manual".into(),
        pinned: input.pinned.unwrap_or(true),
        status: "active".into(),
        hit_count: 0,
        created_at: now_ms,
        updated_at: now_ms,
        verified_at: now_ms,
    };
    database.insert_agent_memory(&row)?;
    Ok(row)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct UpdateAgentMemoryInput {
    pub(crate) id: String,
    #[serde(default)]
    pub(crate) content: Option<String>,
    #[serde(default)]
    pub(crate) pinned: Option<bool>,
    #[serde(default)]
    pub(crate) status: Option<String>,
}

pub(crate) fn update_memory(
    database: &Database,
    input: UpdateAgentMemoryInput,
) -> Result<AgentMemoryRow, String> {
    let normalized_content = match input.content.as_deref() {
        Some(raw) => Some(normalize_single_line(
            raw,
            MAX_MEMORY_CONTENT_CHARS,
            "content",
        )?),
        None => None,
    };
    if let Some(status) = input.status.as_deref() {
        if !matches!(status, "active" | "disabled" | "stale") {
            return Err(format!("unsupported memory status: {status}"));
        }
    }
    let now_ms = current_timestamp_ms();
    database
        .update_agent_memory(
            &input.id,
            normalized_content.as_deref(),
            None,
            None,
            None,
            input.pinned,
            input.status.as_deref(),
            now_ms,
        )?
        .ok_or_else(|| format!("Memory entry {} was not found", input.id))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DecideMemoryProposalInput {
    pub(crate) id: String,
    pub(crate) action: String, // "save" | "dismiss"
    #[serde(default)]
    pub(crate) content: Option<String>,
    #[serde(default)]
    pub(crate) scope: Option<String>,
    #[serde(default)]
    pub(crate) profile_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecideMemoryProposalResult {
    pub(crate) status: String, // "saved" | "deleted" | "dismissed"
    pub(crate) entry: Option<AgentMemoryRow>,
}

pub(crate) fn decide_memory_proposal(
    database: &Database,
    input: DecideMemoryProposalInput,
) -> Result<DecideMemoryProposalResult, String> {
    let proposal = database
        .get_agent_memory(&input.id)?
        .ok_or_else(|| format!("Memory proposal {} was not found", input.id))?;
    if proposal.status != "proposed" {
        return Err("Memory proposal has already been resolved".into());
    }
    if input.action == "dismiss" {
        database.delete_agent_memory(&proposal.id)?;
        return Ok(DecideMemoryProposalResult {
            status: "dismissed".into(),
            entry: None,
        });
    }
    if input.action != "save" {
        return Err(format!("unsupported proposal action: {}", input.action));
    }

    let now_ms = current_timestamp_ms();
    if let Some((mode, target_id)) = parse_proposal_target_key(proposal.fact_key.as_deref()) {
        if mode == "delete" {
            database.delete_agent_memory(target_id)?;
            database.delete_agent_memory(&proposal.id)?;
            return Ok(DecideMemoryProposalResult {
                status: "deleted".into(),
                entry: None,
            });
        }
        if mode == "update" {
            let final_content = match input.content.as_deref() {
                Some(raw) => normalize_single_line(raw, MAX_MEMORY_CONTENT_CHARS, "content")?,
                None => proposal.content.clone(),
            };
            let updated = database.update_agent_memory(
                target_id,
                Some(&final_content),
                None,
                None,
                None,
                Some(true),
                Some("active"),
                now_ms,
            )?;
            database.delete_agent_memory(&proposal.id)?;
            return Ok(DecideMemoryProposalResult {
                status: "saved".into(),
                entry: updated,
            });
        }
    }

    let target_scope = input.scope.as_deref().unwrap_or(proposal.scope.as_str());
    if !matches!(target_scope, "user" | "profile") {
        return Err(format!("unsupported scope: {target_scope}"));
    }
    let resolved_profile_id = if target_scope == "profile" {
        let pid = input
            .profile_id
            .as_deref()
            .or(proposal.profile_id.as_deref())
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| "profileId is required when saving to host scope".to_string())?;
        if database.get_profile(pid)?.is_none() {
            return Err(format!("SSH profile {pid} was not found"));
        }
        Some(pid.to_string())
    } else {
        None
    };
    let final_content = match input.content.as_deref() {
        Some(raw) => normalize_single_line(raw, MAX_MEMORY_CONTENT_CHARS, "content")?,
        None => proposal.content.clone(),
    };
    let resolved_kind = if target_scope == "user" {
        "preference"
    } else {
        "rule"
    };

    let saved = database.update_agent_memory(
        &proposal.id,
        Some(&final_content),
        Some(target_scope),
        Some(resolved_profile_id.as_deref()),
        Some(resolved_kind),
        Some(true),
        Some("active"),
        now_ms,
    )?;
    Ok(DecideMemoryProposalResult {
        status: "saved".into(),
        entry: saved,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProfileAuthMethod, ProfileRow};

    fn sample_db_with_profile() -> (tempfile::TempDir, Database, AgentSessionTarget) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("memory-test.db")).unwrap();
        db.insert_profile(&ProfileRow {
            id: "prof-prod".into(),
            name: "Prod API".into(),
            host: "prod.example.com".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: ProfileAuthMethod::Key,
            keychain_key_id: None,
            jump_host_config: None,
            organization_json: None,
            created_at: 1,
            updated_at: 1,
            transport_mode: crate::models::SshTransportMode::Builtin,
            openssh_alias: None,
            remote_helper_mode: crate::models::RemoteHelperMode::Off,
        })
        .unwrap();
        let target = AgentSessionTarget {
            kind: "remote".into(),
            target_id: "remote-1".into(),
            session_id: "term-1".into(),
            label: Some("Prod API".into()),
            profile_id: Some("prof-prod".into()),
            host: Some("prod.example.com".into()),
            port: Some(22),
            username: Some("deploy".into()),
            cwd: Some("/srv/api".into()),
            root_path: None,
            local_root: None,
            local_sandbox_required: None,
            source_root: None,
            remote_sandbox_required: None,
        };
        (dir, db, target)
    }

    #[test]
    fn records_auto_host_facts_respects_pin_and_rejects_secrets() {
        let (_dir, db, target) = sample_db_with_profile();

        let outcome = execute_memory_tool(
            &db,
            "sess-1",
            &target,
            RECORD_HOST_FACTS_TOOL,
            json!({
                "facts": [
                    { "key": "os", "value": "Ubuntu 22.04 LTS", "action": "upsert" },
                    { "key": "config_path", "qualifier": "nginx", "value": "/etc/openresty/nginx.conf", "action": "upsert" },
                    { "key": "custom", "qualifier": "secret", "value": "token sk-123456789012345678901234567890", "action": "upsert" }
                ]
            }),
        )
        .unwrap();
        assert_eq!(outcome.data["applied"].as_array().unwrap().len(), 2);
        assert_eq!(outcome.data["skipped"].as_array().unwrap().len(), 1);

        // Pin os fact and verify auto upsert cannot overwrite it.
        let os_id = outcome.data["applied"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        update_memory(
            &db,
            UpdateAgentMemoryInput {
                id: os_id,
                content: Some("Ubuntu 22.04 (pinned)".into()),
                pinned: Some(true),
                status: None,
            },
        )
        .unwrap();

        let second = execute_memory_tool(
            &db,
            "sess-1",
            &target,
            RECORD_HOST_FACTS_TOOL,
            json!({
                "facts": [
                    { "key": "os", "value": "Debian 12", "action": "upsert" }
                ]
            }),
        )
        .unwrap();
        assert_eq!(second.data["applied"].as_array().unwrap().len(), 0);
        assert_eq!(second.data["skipped"][0]["reason"], "pinnedByUser");

        let prompt = format_profile_structured_memory(&db, "prof-prod").unwrap();
        assert!(prompt.contains("Ubuntu 22.04 (pinned)"));
        assert!(prompt.contains("config_path:nginx: /etc/openresty/nginx.conf"));
    }

    #[test]
    fn identity_change_invalidates_auto_facts_and_marks_rules_stale() {
        let (_dir, db, target) = sample_db_with_profile();

        execute_memory_tool(
            &db,
            "sess-1",
            &target,
            RECORD_HOST_FACTS_TOOL,
            json!({ "facts": [{ "key": "os", "value": "Ubuntu 22.04", "action": "upsert" }] }),
        )
        .unwrap();

        create_manual_memory(
            &db,
            CreateAgentMemoryInput {
                scope: "profile".into(),
                profile_id: Some("prof-prod".into()),
                kind: "rule".into(),
                fact_key: None,
                content: "Never restart postgres directly.".into(),
                pinned: Some(true),
            },
        )
        .unwrap();

        execute_memory_tool(
            &db,
            "sess-1",
            &target,
            PROPOSE_MEMORY_TOOL,
            json!({
                "mode": "create",
                "scope": "profile",
                "kind": "rule",
                "content": "Always run nginx -t before reload.",
                "reason": "User asked for config validation."
            }),
        )
        .unwrap();

        // Update host identity.
        let mut profile = db.get_profile("prof-prod").unwrap().unwrap();
        profile.host = "other.example.com".into();
        db.update_profile("prof-prod", &profile).unwrap();

        let remaining = db
            .list_agent_memories(Some("profile"), Some("prof-prod"), None)
            .unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].source, "manual");
        assert_eq!(remaining[0].status, "stale");
    }

    #[test]
    fn non_blocking_memory_proposal_saves_and_formats_into_user_prompt() {
        let (_dir, db, target) = sample_db_with_profile();
        let outcome = execute_memory_tool(
            &db,
            "sess-1",
            &target,
            PROPOSE_MEMORY_TOOL,
            json!({
                "mode": "create",
                "scope": "user",
                "kind": "preference",
                "content": "Back up remote config files as .bak before editing.",
                "reason": "User requested backups before config edits."
            }),
        )
        .unwrap();
        let proposal_id = outcome.data["proposalId"].as_str().unwrap().to_string();
        assert!(format_user_memory_for_prompt(&db).is_none());

        let decided = decide_memory_proposal(
            &db,
            DecideMemoryProposalInput {
                id: proposal_id,
                action: "save".into(),
                content: None,
                scope: None,
                profile_id: None,
            },
        )
        .unwrap();
        assert_eq!(decided.status, "saved");

        let prompt = format_user_memory_for_prompt(&db).unwrap();
        assert!(prompt.contains("Back up remote config files as .bak before editing."));
    }

    #[test]
    fn recalls_english_and_chinese_host_digests_excludes_current_and_clears_on_identity_change() {
        let (_dir, db, target) = sample_db_with_profile();

        db.upsert_agent_session_digest(&AgentSessionDigestRow {
            id: "sess-old-1:turn-1".into(),
            session_id: "sess-old-1".into(),
            turn_id: "turn-1".into(),
            profile_id: Some("prof-prod".into()),
            target_kind: "remote".into(),
            host_label: Some("Prod API".into()),
            session_title: Some("Nginx 502 故障排查".into()),
            user_request: "排查 nginx 502 和磁盘告警".into(),
            outcome_summary:
                "上游 php-fpm 连接池耗尽且 /var/log 磁盘占用 98%，清理旧日志并 reload 后恢复。"
                    .into(),
            commands_summary: "df -h ; nginx -t ; systemctl reload nginx".into(),
            created_at: 100,
            updated_at: 100,
        })
        .unwrap();

        db.upsert_agent_session_digest(&AgentSessionDigestRow {
            id: "sess-current:turn-1".into(),
            session_id: "sess-current".into(),
            turn_id: "turn-1".into(),
            profile_id: Some("prof-prod".into()),
            target_kind: "remote".into(),
            host_label: Some("Prod API".into()),
            session_title: Some("Current session".into()),
            user_request: "nginx 502 again".into(),
            outcome_summary: "Investigating nginx 502 right now.".into(),
            commands_summary: "tail -n 50 /var/log/nginx/error.log".into(),
            created_at: 200,
            updated_at: 200,
        })
        .unwrap();

        // English FTS5 recall excludes current session.
        let en = execute_memory_tool(
            &db,
            "sess-current",
            &target,
            RECALL_HOST_HISTORY_TOOL,
            json!({ "query": "nginx 502" }),
        )
        .unwrap();
        let en_matches = en.data["matches"].as_array().unwrap();
        assert_eq!(en_matches.len(), 1);
        assert_eq!(en_matches[0]["sessionId"], "sess-old-1");

        // Chinese substring recall hits 2-char CJK term "磁盘".
        let zh = execute_memory_tool(
            &db,
            "sess-current",
            &target,
            RECALL_HOST_HISTORY_TOOL,
            json!({ "query": "磁盘" }),
        )
        .unwrap();
        let zh_matches = zh.data["matches"].as_array().unwrap();
        assert_eq!(zh_matches.len(), 1);
        assert_eq!(zh_matches[0]["sessionId"], "sess-old-1");

        // Changing host identity clears digests for this profile.
        let mut profile = db.get_profile("prof-prod").unwrap().unwrap();
        profile.host = "new-host.example.com".into();
        db.update_profile("prof-prod", &profile).unwrap();

        let after = db
            .search_agent_session_digests("nginx", Some("prof-prod"), None, 5)
            .unwrap();
        assert!(after.is_empty());
    }

    #[test]
    fn memory_tool_schemas_document_conditional_fields_and_aggregate_update_errors() {
        let facts_schema = record_host_facts_schema();
        let fact_props = &facts_schema["properties"]["facts"]["items"]["properties"];
        assert!(fact_props["value"]["description"]
            .as_str()
            .is_some_and(|d| d.contains("upsert")));

        let propose_schema = propose_memory_schema();
        for field in ["targetMemoryId", "content"] {
            assert!(
                propose_schema["properties"][field]["description"]
                    .as_str()
                    .is_some_and(|d| !d.is_empty()),
                "propose_memory.{field} should have a description"
            );
        }

        let (_dir, db, target) = sample_db_with_profile();
        let err = execute_memory_tool(
            &db,
            "sess-1",
            &target,
            PROPOSE_MEMORY_TOOL,
            json!({
                "mode": "update",
                "scope": "user",
                "kind": "preference",
                "reason": "Refine existing rule"
            }),
        )
        .expect_err("update without targetMemoryId and content must fail");
        assert_eq!(
            err,
            "propose_memory mode='update' requires 'targetMemoryId' and 'content'"
        );
    }

    #[test]
    fn digest_indexing_and_recall_unwrap_document_message_envelopes() {
        use crate::agent_runtime::{
            AgentAssistantContentBlock, AgentExecutionSurface, AgentInboxMessage,
            AgentMessageSource, AgentStopReason, AgentTokenUsage, AGENT_SESSION_EVENT_VERSION,
        };

        let (_dir, db, target) = sample_db_with_profile();
        let header = AgentSessionHeader {
            model_selection: None,
            session_id: "sess-skill".into(),
            task_id: "task-skill".into(),
            goal: "Check System Status".into(),
            title: Some("Check System Status".into()),
            parent_session_id: None,
            continued_from_session_id: None,
            target: Some(target.clone()),
            permission_mode: None,
            execution_surface: AgentExecutionSurface::BoundTerminal,
            success_criteria: Vec::new(),
            capability_scope: None,
            subagent: None,
            created_at_unix_ms: 100,
        };
        let events = vec![
            AgentSessionEvent {
                version: AGENT_SESSION_EVENT_VERSION,
                session_id: "sess-skill".into(),
                seq: 1,
                time_unix_ms: 101,
                turn_id: Some("turn-1".into()),
                step_id: None,
                payload: AgentSessionEventPayload::UserMessage {
                    message: AgentInboxMessage {
                        images: Vec::new(),
                        message_id: "msg-u1".into(),
                        client_submission_id: None,
                        content: r#"{"shellspanDocumentMessage":1,"text":"/system-status ","documents":[],"skills":["system-status"]}"#.into(),
                        source: AgentMessageSource {
                            kind: AgentMessageSourceKind::User,
                            label: "User".into(),
                            producer_id: "user".into(),
                            metadata: std::collections::BTreeMap::new(),
                        },
                        terminal_context: None,
                    },
                },
            },
            AgentSessionEvent {
                version: AGENT_SESSION_EVENT_VERSION,
                session_id: "sess-skill".into(),
                seq: 2,
                time_unix_ms: 102,
                turn_id: Some("turn-1".into()),
                step_id: None,
                payload: AgentSessionEventPayload::AssistantMessage {
                    message_id: "msg-a1".into(),
                    content: vec![AgentAssistantContentBlock::Text {
                        text: "Root disk usage is 56% and load average is 0.08.".into(),
                    }],
                    usage: AgentTokenUsage::default(),
                    stop_reason: AgentStopReason::Stop,
                    interrupted: false,
                    replay: None,
                },
            },
        ];

        assert!(index_completed_turn_digest(&db, &header, "turn-1", &events).unwrap());

        let indexed = db
            .list_profile_session_digests("prof-prod", None, 10)
            .unwrap();
        assert_eq!(indexed.len(), 1);
        assert_eq!(indexed[0].user_request, "/system-status");
        assert!(!indexed[0].user_request.contains("shellspanDocumentMessage"));

        // Legacy stored rows (both complete and truncated mid-documents) are cleaned on read/recall.
        db.upsert_agent_session_digest(&AgentSessionDigestRow {
            id: "sess-legacy:turn-1".into(),
            session_id: "sess-legacy".into(),
            turn_id: "turn-1".into(),
            profile_id: Some("prof-prod".into()),
            target_kind: "remote".into(),
            host_label: Some("Prod API".into()),
            session_title: Some("Legacy Disk Check".into()),
            user_request: r#"{"shellspanDocumentMessage":1,"text":"分析磁盘告警","documents":[{"id":"d1","name":"df.txt","size":500,"text":"truncated..."#
                .into(),
            outcome_summary: "Found large /var/log/syslog archive taking 12G.".into(),
            commands_summary: "du -sh /var/log/*".into(),
            created_at: 200,
            updated_at: 200,
        })
        .unwrap();

        let recalled = execute_memory_tool(
            &db,
            "sess-current",
            &target,
            RECALL_HOST_HISTORY_TOOL,
            json!({ "query": "syslog" }),
        )
        .unwrap();
        let matches = recalled.data["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0]["userRequest"], "分析磁盘告警");
        assert!(!recalled.content.contains("shellspanDocumentMessage"));
    }
}
