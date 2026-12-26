use std::collections::{BTreeMap, HashMap};

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::db::{current_timestamp_ms, Database};
use crate::llm::config::AiProviderKind;
use crate::llm::usage::ProviderUsage;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LlmUsageSourceKind {
    Main,
    Subagent,
    Compaction,
    Title,
    Other,
}

impl LlmUsageSourceKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Subagent => "subagent",
            Self::Compaction => "compaction",
            Self::Title => "title",
            Self::Other => "other",
        }
    }

    fn from_str(raw: &str) -> Self {
        match raw {
            "main" => Self::Main,
            "subagent" => Self::Subagent,
            "compaction" => Self::Compaction,
            "title" => Self::Title,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LlmUsageTargetKind {
    Local,
    Remote,
}

impl LlmUsageTargetKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Remote => "remote",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct LlmUsageRecord {
    pub(crate) request_id: String,
    pub(crate) recorded_at_ms: i64,
    pub(crate) provider_preset: String,
    pub(crate) provider_kind: String,
    pub(crate) route_id: String,
    pub(crate) route_name: String,
    pub(crate) model_id: String,
    pub(crate) source_kind: LlmUsageSourceKind,
    pub(crate) target_kind: LlmUsageTargetKind,
    pub(crate) usage: Option<ProviderUsage>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageQuery {
    pub(crate) start_day: String,
    pub(crate) end_day: String,
    #[serde(default)]
    pub(crate) provider_preset: Option<String>,
    #[serde(default)]
    pub(crate) model_id: Option<String>,
    #[serde(default)]
    pub(crate) source_kind: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageDayDetailQuery {
    pub(crate) day: String,
    #[serde(default)]
    pub(crate) provider_preset: Option<String>,
    #[serde(default)]
    pub(crate) model_id: Option<String>,
    #[serde(default)]
    pub(crate) source_kind: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageBreakdown {
    pub(crate) requests: u64,
    pub(crate) reported_requests: u64,
    pub(crate) uncached_input_tokens: u64,
    pub(crate) cache_read_tokens: u64,
    pub(crate) cache_write_tokens: u64,
    pub(crate) output_tokens: u64,
    pub(crate) reasoning_tokens: u64,
    pub(crate) total_tokens: u64,
}

impl TokenUsageBreakdown {
    fn add_values(
        &mut self,
        requests: u64,
        reported_requests: u64,
        uncached_input: u64,
        cache_read: u64,
        cache_write: u64,
        output: u64,
        reasoning: u64,
        total: u64,
    ) {
        self.requests = self.requests.saturating_add(requests);
        self.reported_requests = self.reported_requests.saturating_add(reported_requests);
        self.uncached_input_tokens = self.uncached_input_tokens.saturating_add(uncached_input);
        self.cache_read_tokens = self.cache_read_tokens.saturating_add(cache_read);
        self.cache_write_tokens = self.cache_write_tokens.saturating_add(cache_write);
        self.output_tokens = self.output_tokens.saturating_add(output);
        self.reasoning_tokens = self.reasoning_tokens.saturating_add(reasoning);
        self.total_tokens = self.total_tokens.saturating_add(total);
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageDayPoint {
    pub(crate) day: String,
    pub(crate) requests: u64,
    pub(crate) reported_requests: u64,
    pub(crate) uncached_input_tokens: u64,
    pub(crate) cache_read_tokens: u64,
    pub(crate) cache_write_tokens: u64,
    pub(crate) output_tokens: u64,
    pub(crate) reasoning_tokens: u64,
    pub(crate) total_tokens: u64,
    pub(crate) top_model_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageModelRow {
    pub(crate) model_id: String,
    pub(crate) provider_preset: String,
    pub(crate) requests: u64,
    pub(crate) reported_requests: u64,
    pub(crate) uncached_input_tokens: u64,
    pub(crate) cache_read_tokens: u64,
    pub(crate) cache_write_tokens: u64,
    pub(crate) output_tokens: u64,
    pub(crate) reasoning_tokens: u64,
    pub(crate) total_tokens: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageSourceRow {
    pub(crate) source_kind: LlmUsageSourceKind,
    pub(crate) requests: u64,
    pub(crate) reported_requests: u64,
    pub(crate) total_tokens: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageSummary {
    pub(crate) breakdown: TokenUsageBreakdown,
    pub(crate) active_days: u32,
    pub(crate) current_streak_days: u32,
    pub(crate) longest_streak_days: u32,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageOverview {
    pub(crate) start_day: String,
    pub(crate) end_day: String,
    pub(crate) summary: TokenUsageSummary,
    pub(crate) days: Vec<TokenUsageDayPoint>,
    pub(crate) by_model: Vec<TokenUsageModelRow>,
    pub(crate) by_source: Vec<TokenUsageSourceRow>,
    pub(crate) available_providers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsageDayDetail {
    pub(crate) day: String,
    pub(crate) breakdown: TokenUsageBreakdown,
    pub(crate) by_model: Vec<TokenUsageModelRow>,
    pub(crate) by_source: Vec<TokenUsageSourceRow>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClearTokenUsageResult {
    pub(crate) deleted_daily_rows: u64,
    pub(crate) deleted_request_rows: u64,
}

pub(crate) fn provider_kind_str(kind: AiProviderKind) -> &'static str {
    match kind {
        AiProviderKind::OpenAi => "openAi",
        AiProviderKind::OpenAiCompatible => "openAiCompatible",
        AiProviderKind::Ollama => "ollama",
        AiProviderKind::AnthropicMessages => "anthropicMessages",
    }
}

pub(crate) fn provider_usage_from_model_usage(
    usage: crate::llm::types::ModelUsage,
) -> Option<ProviderUsage> {
    let provider_usage = ProviderUsage {
        uncached_input_tokens: usage.uncached_input_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cache_write_tokens: usage.cache_write_tokens,
        output_tokens: usage.output_tokens,
        reasoning_tokens: usage.reasoning_tokens,
        total_tokens: usage.total_tokens,
    };
    (!provider_usage.is_empty()).then_some(provider_usage)
}

pub(crate) fn spawn_record_llm_usage(db: Option<Database>, record: LlmUsageRecord) {
    let Some(db) = db else {
        return;
    };
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = record_llm_usage(&db, &record) {
            log::warn!("failed to persist llm usage record: {error}");
        }
    });
}

fn validate_iso_day(value: &str) -> Result<(), String> {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !bytes[0..4].iter().all(u8::is_ascii_digit)
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        return Err(format!("invalid ISO day: {value}"));
    }
    let month: u32 = value[5..7]
        .parse()
        .map_err(|_| format!("invalid ISO day: {value}"))?;
    let day: u32 = value[8..10]
        .parse()
        .map_err(|_| format!("invalid ISO day: {value}"))?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err(format!("invalid ISO day: {value}"));
    }
    Ok(())
}

fn normalize_optional_filter(value: Option<&str>) -> Option<&str> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "all")
}

fn normalized_usage_numbers(usage: Option<ProviderUsage>) -> (u64, u64, u64, u64, u64, u64, u64) {
    let Some(u) = usage else {
        return (0, 0, 0, 0, 0, 0, 0);
    };
    if u.is_empty() {
        return (0, 0, 0, 0, 0, 0, 0);
    }
    let uncached_input = u.uncached_input_tokens.unwrap_or(0);
    let cache_read = u.cache_read_tokens.unwrap_or(0);
    let cache_write = u.cache_write_tokens.unwrap_or(0);
    let output = u.output_tokens.unwrap_or(0);
    let reasoning = u.reasoning_tokens.unwrap_or(0);
    let computed_total = uncached_input
        .saturating_add(cache_read)
        .saturating_add(cache_write)
        .saturating_add(output);
    let total = u.total_tokens.unwrap_or(computed_total).max(computed_total);
    (
        1,
        uncached_input,
        cache_read,
        cache_write,
        output,
        reasoning,
        total,
    )
}

fn non_empty_or<'a>(value: &'a str, fallback: &'a str) -> &'a str {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        fallback
    } else {
        trimmed
    }
}

fn record_in_tx(tx: &rusqlite::Transaction<'_>, record: &LlmUsageRecord) -> Result<bool, String> {
    let request_id = record.request_id.trim();
    if request_id.is_empty() {
        return Ok(false);
    }
    let recorded_at = if record.recorded_at_ms > 0 {
        record.recorded_at_ms
    } else {
        current_timestamp_ms()
    };
    let inserted = tx
        .execute(
            "INSERT OR IGNORE INTO llm_usage_recorded_requests (request_id, recorded_at) VALUES (?1, ?2)",
            params![request_id, recorded_at],
        )
        .map_err(|error| format!("failed to record llm usage dedupe entry: {error}"))?;
    if inserted == 0 {
        return Ok(false);
    }

    let day_local: String = tx
        .query_row(
            "SELECT date(?1 / 1000.0, 'unixepoch', 'localtime')",
            params![recorded_at],
            |row| row.get(0),
        )
        .map_err(|error| format!("failed to resolve local usage day: {error}"))?;

    let (reported_usage_count, uncached_input, cache_read, cache_write, output, reasoning, total) =
        normalized_usage_numbers(record.usage);

    let preset = non_empty_or(&record.provider_preset, "custom");
    let kind = non_empty_or(&record.provider_kind, "openAiCompatible");
    let route_id = non_empty_or(&record.route_id, "unknown");
    let route_name = non_empty_or(&record.route_name, route_id);
    let model_id = non_empty_or(&record.model_id, "unknown");

    tx.execute(
        "INSERT INTO llm_usage_daily (
            day_local, provider_preset, provider_kind, route_id, route_name, model_id,
            source_kind, target_kind, request_count, reported_usage_count,
            uncached_input_tokens, cache_read_tokens, cache_write_tokens,
            output_tokens, reasoning_tokens, total_tokens, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
        ON CONFLICT(day_local, route_id, model_id, source_kind, target_kind) DO UPDATE SET
            provider_preset = excluded.provider_preset,
            provider_kind = excluded.provider_kind,
            route_name = excluded.route_name,
            request_count = llm_usage_daily.request_count + excluded.request_count,
            reported_usage_count = llm_usage_daily.reported_usage_count + excluded.reported_usage_count,
            uncached_input_tokens = llm_usage_daily.uncached_input_tokens + excluded.uncached_input_tokens,
            cache_read_tokens = llm_usage_daily.cache_read_tokens + excluded.cache_read_tokens,
            cache_write_tokens = llm_usage_daily.cache_write_tokens + excluded.cache_write_tokens,
            output_tokens = llm_usage_daily.output_tokens + excluded.output_tokens,
            reasoning_tokens = llm_usage_daily.reasoning_tokens + excluded.reasoning_tokens,
            total_tokens = llm_usage_daily.total_tokens + excluded.total_tokens,
            updated_at = MAX(llm_usage_daily.updated_at, excluded.updated_at)",
        params![
            day_local,
            preset,
            kind,
            route_id,
            route_name,
            model_id,
            record.source_kind.as_str(),
            record.target_kind.as_str(),
            reported_usage_count as i64,
            uncached_input as i64,
            cache_read as i64,
            cache_write as i64,
            output as i64,
            reasoning as i64,
            total as i64,
            recorded_at,
        ],
    )
    .map_err(|error| format!("failed to upsert llm usage daily aggregate: {error}"))?;

    Ok(true)
}

pub(crate) fn record_llm_usage(db: &Database, record: &LlmUsageRecord) -> Result<bool, String> {
    db.with_connection_mut(|conn| {
        let tx = conn
            .transaction()
            .map_err(|error| format!("failed to start llm usage transaction: {error}"))?;
        let recorded = record_in_tx(&tx, record)?;
        tx.commit()
            .map_err(|error| format!("failed to commit llm usage transaction: {error}"))?;
        Ok(recorded)
    })
}

struct RawDailyRow {
    day_local: String,
    provider_preset: String,
    model_id: String,
    source_kind: String,
    request_count: u64,
    reported_usage_count: u64,
    uncached_input_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    output_tokens: u64,
    reasoning_tokens: u64,
    total_tokens: u64,
}

fn load_filtered_rows(
    conn: &rusqlite::Connection,
    start_day: &str,
    end_day: &str,
    provider_preset: Option<&str>,
    model_id: Option<&str>,
    source_kind: Option<&str>,
) -> Result<Vec<RawDailyRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT day_local, provider_preset, model_id, source_kind,
                    request_count, reported_usage_count,
                    uncached_input_tokens, cache_read_tokens, cache_write_tokens,
                    output_tokens, reasoning_tokens, total_tokens
             FROM llm_usage_daily
             WHERE day_local >= ?1 AND day_local <= ?2
               AND (?3 IS NULL OR provider_preset = ?3)
               AND (?4 IS NULL OR model_id = ?4)
               AND (?5 IS NULL OR source_kind = ?5)
             ORDER BY day_local ASC",
        )
        .map_err(|error| format!("failed to prepare llm usage query: {error}"))?;

    let rows = stmt
        .query_map(
            params![start_day, end_day, provider_preset, model_id, source_kind],
            |row| {
                Ok(RawDailyRow {
                    day_local: row.get(0)?,
                    provider_preset: row.get(1)?,
                    model_id: row.get(2)?,
                    source_kind: row.get(3)?,
                    request_count: row.get::<_, i64>(4)?.max(0) as u64,
                    reported_usage_count: row.get::<_, i64>(5)?.max(0) as u64,
                    uncached_input_tokens: row.get::<_, i64>(6)?.max(0) as u64,
                    cache_read_tokens: row.get::<_, i64>(7)?.max(0) as u64,
                    cache_write_tokens: row.get::<_, i64>(8)?.max(0) as u64,
                    output_tokens: row.get::<_, i64>(9)?.max(0) as u64,
                    reasoning_tokens: row.get::<_, i64>(10)?.max(0) as u64,
                    total_tokens: row.get::<_, i64>(11)?.max(0) as u64,
                })
            },
        )
        .map_err(|error| format!("failed to execute llm usage query: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("failed to read llm usage rows: {error}"))?;

    Ok(rows)
}

fn aggregate_models_and_sources(
    rows: &[RawDailyRow],
) -> (
    TokenUsageBreakdown,
    Vec<TokenUsageModelRow>,
    Vec<TokenUsageSourceRow>,
) {
    let mut total_breakdown = TokenUsageBreakdown::default();
    let mut model_map: HashMap<(String, String), TokenUsageModelRow> = HashMap::new();
    let mut source_map: HashMap<String, TokenUsageSourceRow> = HashMap::new();

    for row in rows {
        total_breakdown.add_values(
            row.request_count,
            row.reported_usage_count,
            row.uncached_input_tokens,
            row.cache_read_tokens,
            row.cache_write_tokens,
            row.output_tokens,
            row.reasoning_tokens,
            row.total_tokens,
        );

        let model_entry = model_map
            .entry((row.provider_preset.clone(), row.model_id.clone()))
            .or_insert_with(|| TokenUsageModelRow {
                model_id: row.model_id.clone(),
                provider_preset: row.provider_preset.clone(),
                requests: 0,
                reported_requests: 0,
                uncached_input_tokens: 0,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                output_tokens: 0,
                reasoning_tokens: 0,
                total_tokens: 0,
            });
        model_entry.requests = model_entry.requests.saturating_add(row.request_count);
        model_entry.reported_requests = model_entry
            .reported_requests
            .saturating_add(row.reported_usage_count);
        model_entry.uncached_input_tokens = model_entry
            .uncached_input_tokens
            .saturating_add(row.uncached_input_tokens);
        model_entry.cache_read_tokens = model_entry
            .cache_read_tokens
            .saturating_add(row.cache_read_tokens);
        model_entry.cache_write_tokens = model_entry
            .cache_write_tokens
            .saturating_add(row.cache_write_tokens);
        model_entry.output_tokens = model_entry.output_tokens.saturating_add(row.output_tokens);
        model_entry.reasoning_tokens = model_entry
            .reasoning_tokens
            .saturating_add(row.reasoning_tokens);
        model_entry.total_tokens = model_entry.total_tokens.saturating_add(row.total_tokens);

        let source_entry = source_map
            .entry(row.source_kind.clone())
            .or_insert_with(|| TokenUsageSourceRow {
                source_kind: LlmUsageSourceKind::from_str(&row.source_kind),
                requests: 0,
                reported_requests: 0,
                total_tokens: 0,
            });
        source_entry.requests = source_entry.requests.saturating_add(row.request_count);
        source_entry.reported_requests = source_entry
            .reported_requests
            .saturating_add(row.reported_usage_count);
        source_entry.total_tokens = source_entry.total_tokens.saturating_add(row.total_tokens);
    }

    let mut by_model: Vec<TokenUsageModelRow> = model_map.into_values().collect();
    by_model.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| b.requests.cmp(&a.requests))
            .then_with(|| a.model_id.cmp(&b.model_id))
    });

    let mut by_source: Vec<TokenUsageSourceRow> = source_map.into_values().collect();
    by_source.sort_by(|a, b| {
        b.total_tokens
            .cmp(&a.total_tokens)
            .then_with(|| b.requests.cmp(&a.requests))
    });

    (total_breakdown, by_model, by_source)
}

fn parse_day_ordinal(day: &str) -> Option<i64> {
    let year: i64 = day.get(0..4)?.parse().ok()?;
    let month: i64 = day.get(5..7)?.parse().ok()?;
    let d: i64 = day.get(8..10)?.parse().ok()?;
    // Howard Hinnant's civil-to-days algorithm (UTC/calendar day ordinal).
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

fn compute_streaks(active_days: &[String], end_day: &str) -> (u32, u32) {
    if active_days.is_empty() {
        return (0, 0);
    }
    let mut ordinals: Vec<i64> = active_days
        .iter()
        .filter_map(|day| parse_day_ordinal(day))
        .collect();
    ordinals.sort_unstable();
    ordinals.dedup();
    if ordinals.is_empty() {
        return (0, 0);
    }

    let mut longest: u32 = 1;
    let mut run: u32 = 1;
    for pair in ordinals.windows(2) {
        if pair[1] == pair[0] + 1 {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 1;
        }
    }

    let Some(end_ord) = parse_day_ordinal(end_day) else {
        return (0, longest);
    };
    let Some(&last_active) = ordinals.last() else {
        return (0, longest);
    };
    if last_active != end_ord && last_active != end_ord - 1 {
        return (0, longest);
    }

    let mut current: u32 = 1;
    for idx in (0..ordinals.len().saturating_sub(1)).rev() {
        if ordinals[idx] + 1 == ordinals[idx + 1] {
            current += 1;
        } else {
            break;
        }
    }
    (current, longest)
}

pub(crate) fn query_token_usage_overview(
    db: &Database,
    query: &TokenUsageQuery,
) -> Result<TokenUsageOverview, String> {
    validate_iso_day(&query.start_day)?;
    validate_iso_day(&query.end_day)?;
    if query.start_day > query.end_day {
        return Err("startDay must be less than or equal to endDay".into());
    }
    let provider_preset = normalize_optional_filter(query.provider_preset.as_deref());
    let model_id = normalize_optional_filter(query.model_id.as_deref());
    let source_kind = normalize_optional_filter(query.source_kind.as_deref());

    db.with_connection(|conn| {
        let rows = load_filtered_rows(
            conn,
            &query.start_day,
            &query.end_day,
            provider_preset,
            model_id,
            source_kind,
        )?;

        let mut provider_stmt = conn
            .prepare(
                "SELECT DISTINCT provider_preset
                 FROM llm_usage_daily
                 WHERE day_local >= ?1 AND day_local <= ?2
                 ORDER BY provider_preset ASC",
            )
            .map_err(|error| format!("failed to prepare available providers query: {error}"))?;
        let available_providers = provider_stmt
            .query_map(params![&query.start_day, &query.end_day], |row| {
                row.get::<_, String>(0)
            })
            .map_err(|error| format!("failed to query available providers: {error}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("failed to read available providers: {error}"))?;

        let (breakdown, by_model, by_source) = aggregate_models_and_sources(&rows);

        struct DayAccum {
            breakdown: TokenUsageBreakdown,
            model_totals: HashMap<String, u64>,
        }

        let mut day_map: BTreeMap<String, DayAccum> = BTreeMap::new();
        for row in &rows {
            let entry = day_map
                .entry(row.day_local.clone())
                .or_insert_with(|| DayAccum {
                    breakdown: TokenUsageBreakdown::default(),
                    model_totals: HashMap::new(),
                });
            entry.breakdown.add_values(
                row.request_count,
                row.reported_usage_count,
                row.uncached_input_tokens,
                row.cache_read_tokens,
                row.cache_write_tokens,
                row.output_tokens,
                row.reasoning_tokens,
                row.total_tokens,
            );
            let m = entry.model_totals.entry(row.model_id.clone()).or_insert(0);
            *m = m.saturating_add(row.total_tokens.max(row.request_count));
        }

        let active_day_keys: Vec<String> = day_map
            .iter()
            .filter(|(_, acc)| acc.breakdown.requests > 0)
            .map(|(day, _)| day.clone())
            .collect();
        let active_days = active_day_keys.len() as u32;
        let (current_streak_days, longest_streak_days) =
            compute_streaks(&active_day_keys, &query.end_day);

        let days = day_map
            .into_iter()
            .map(|(day, acc)| {
                let top_model_id = acc
                    .model_totals
                    .into_iter()
                    .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
                    .map(|(model, _)| model);
                TokenUsageDayPoint {
                    day,
                    requests: acc.breakdown.requests,
                    reported_requests: acc.breakdown.reported_requests,
                    uncached_input_tokens: acc.breakdown.uncached_input_tokens,
                    cache_read_tokens: acc.breakdown.cache_read_tokens,
                    cache_write_tokens: acc.breakdown.cache_write_tokens,
                    output_tokens: acc.breakdown.output_tokens,
                    reasoning_tokens: acc.breakdown.reasoning_tokens,
                    total_tokens: acc.breakdown.total_tokens,
                    top_model_id,
                }
            })
            .collect();

        Ok(TokenUsageOverview {
            start_day: query.start_day.clone(),
            end_day: query.end_day.clone(),
            summary: TokenUsageSummary {
                breakdown,
                active_days,
                current_streak_days,
                longest_streak_days,
            },
            days,
            by_model,
            by_source,
            available_providers,
        })
    })
}

pub(crate) fn query_token_usage_day_detail(
    db: &Database,
    query: &TokenUsageDayDetailQuery,
) -> Result<TokenUsageDayDetail, String> {
    validate_iso_day(&query.day)?;
    let provider_preset = normalize_optional_filter(query.provider_preset.as_deref());
    let model_id = normalize_optional_filter(query.model_id.as_deref());
    let source_kind = normalize_optional_filter(query.source_kind.as_deref());

    db.with_connection(|conn| {
        let rows = load_filtered_rows(
            conn,
            &query.day,
            &query.day,
            provider_preset,
            model_id,
            source_kind,
        )?;
        let (breakdown, by_model, by_source) = aggregate_models_and_sources(&rows);
        Ok(TokenUsageDayDetail {
            day: query.day.clone(),
            breakdown,
            by_model,
            by_source,
        })
    })
}

pub(crate) fn clear_token_usage_history(db: &Database) -> Result<ClearTokenUsageResult, String> {
    db.with_connection_mut(|conn| {
        let tx = conn
            .transaction()
            .map_err(|error| format!("failed to start clear token usage transaction: {error}"))?;
        let deleted_daily_rows = tx
            .execute("DELETE FROM llm_usage_daily", [])
            .map_err(|error| format!("failed to clear llm_usage_daily: {error}"))?
            as u64;
        let deleted_request_rows = tx
            .execute("DELETE FROM llm_usage_recorded_requests", [])
            .map_err(|error| format!("failed to clear llm_usage_recorded_requests: {error}"))?
            as u64;
        tx.commit()
            .map_err(|error| format!("failed to commit clear token usage transaction: {error}"))?;
        Ok(ClearTokenUsageResult {
            deleted_daily_rows,
            deleted_request_rows,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use tempfile::TempDir;

    fn open_test_db() -> (TempDir, Database) {
        let dir = TempDir::new().unwrap();
        let db = Database::open(&dir.path().join("main.db")).unwrap();
        (dir, db)
    }

    fn utc_midday_ms(year: i32, month: u32, day: u32) -> i64 {
        // Compute UTC midday unix ms so local timezone offsets (-12..+12) stay on the same day.
        let iso = format!("{year:04}-{month:02}-{day:02}");
        let ord = parse_day_ordinal(&iso).unwrap();
        ord * 86_400_000 + 43_200_000
    }

    #[test]
    fn records_deduplicates_and_aggregates_usage() {
        let (_dir, db) = open_test_db();
        let ts = utc_midday_ms(2026, 6, 15);
        let rec = LlmUsageRecord {
            request_id: "req-1".into(),
            recorded_at_ms: ts,
            provider_preset: "anthropic".into(),
            provider_kind: "anthropicMessages".into(),
            route_id: "route-a".into(),
            route_name: "Anthropic".into(),
            model_id: "claude-sonnet-5-5".into(),
            source_kind: LlmUsageSourceKind::Main,
            target_kind: LlmUsageTargetKind::Local,
            usage: Some(ProviderUsage {
                uncached_input_tokens: Some(1_000),
                cache_read_tokens: Some(4_000),
                cache_write_tokens: Some(500),
                output_tokens: Some(600),
                reasoning_tokens: Some(100),
                total_tokens: Some(6_100),
            }),
        };

        assert!(record_llm_usage(&db, &rec).unwrap());
        // Duplicate request_id must be ignored.
        assert!(!record_llm_usage(&db, &rec).unwrap());

        let rec2 = LlmUsageRecord {
            request_id: "req-2".into(),
            source_kind: LlmUsageSourceKind::Subagent,
            usage: None, // Unreported usage still counts request.
            ..rec.clone()
        };
        assert!(record_llm_usage(&db, &rec2).unwrap());

        let overview = query_token_usage_overview(
            &db,
            &TokenUsageQuery {
                start_day: "2026-06-01".into(),
                end_day: "2026-06-30".into(),
                provider_preset: None,
                model_id: None,
                source_kind: None,
            },
        )
        .unwrap();

        assert_eq!(overview.summary.active_days, 1);
        assert_eq!(overview.summary.breakdown.requests, 2);
        assert_eq!(overview.summary.breakdown.reported_requests, 1);
        assert_eq!(overview.summary.breakdown.uncached_input_tokens, 1_000);
        assert_eq!(overview.summary.breakdown.cache_read_tokens, 4_000);
        assert_eq!(overview.summary.breakdown.cache_write_tokens, 500);
        assert_eq!(overview.summary.breakdown.output_tokens, 600);
        assert_eq!(overview.summary.breakdown.reasoning_tokens, 100);
        assert_eq!(overview.summary.breakdown.total_tokens, 6_100);
        assert_eq!(overview.by_model.len(), 1);
        assert_eq!(overview.by_source.len(), 2);
        assert_eq!(overview.available_providers, vec!["anthropic"]);

        let day_detail = query_token_usage_day_detail(
            &db,
            &TokenUsageDayDetailQuery {
                day: "2026-06-15".into(),
                provider_preset: Some("anthropic".into()),
                model_id: None,
                source_kind: None,
            },
        )
        .unwrap();
        assert_eq!(day_detail.breakdown.total_tokens, 6_100);
        assert_eq!(day_detail.by_source.len(), 2);
    }

    #[test]
    fn computes_streaks_across_consecutive_days_and_month_boundary() {
        let days = vec![
            "2026-05-29".to_string(),
            "2026-05-30".to_string(),
            "2026-05-31".to_string(),
            "2026-06-01".to_string(),
            "2026-06-03".to_string(),
            "2026-06-04".to_string(),
        ];
        assert_eq!(compute_streaks(&days, "2026-06-04"), (2, 4));
        assert_eq!(compute_streaks(&days, "2026-06-05"), (2, 4));
        assert_eq!(compute_streaks(&days, "2026-06-06"), (0, 4));
    }

    #[test]
    fn rejects_invalid_iso_day_ranges() {
        assert!(validate_iso_day("2026-12-26").is_ok());
        assert!(validate_iso_day("2026-00-10").is_err());
        assert!(validate_iso_day("2026-13-10").is_err());
        assert!(validate_iso_day("2026-06-32").is_err());
        assert!(validate_iso_day("2026-6-1").is_err());
    }
}
