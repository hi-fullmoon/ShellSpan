const REDACTION_MARKER: &str = "[REDACTED]";

/// Decode structured output before comparing credential values. Replacing text in
/// serialized JSON misses escaped secrets and can corrupt keys/numeric fields.
pub(crate) fn redact_known_json_values(
    value: &serde_json::Value,
    secrets: &[String],
) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::String(text) => Value::String(redact_known_secrets(text, secrets)),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| redact_known_json_values(item, secrets))
                .collect(),
        ),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, value)| {
                    (
                        redact_known_secrets(key, secrets),
                        redact_known_json_values(value, secrets),
                    )
                })
                .collect(),
        ),
        _ => value.clone(),
    }
}

/// Replaces exact secret values in one pass over the original input.
///
/// Longest matches win at the same position. A single pass prevents a shorter
/// secret from exposing the suffix of an overlapping longer secret, and keeps
/// replacement text from being processed as input for a later secret.
pub(crate) fn redact_known_secrets(value: &str, secrets: &[String]) -> String {
    redact_known_secrets_with_count(value, secrets).0
}

pub(crate) fn redact_known_secrets_with_count(value: &str, secrets: &[String]) -> (String, usize) {
    let mut needles = secrets
        .iter()
        .map(String::as_str)
        .filter(|secret| !secret.is_empty())
        .collect::<Vec<_>>();
    needles
        .sort_unstable_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
    needles.dedup();

    if needles.is_empty() {
        return (value.to_string(), 0);
    }

    let mut output = String::with_capacity(value.len());
    let mut offset = 0;
    let mut count = 0;
    while offset < value.len() {
        let next_match = needles
            .iter()
            .filter_map(|secret| value[offset..].find(secret).map(|index| (index, *secret)))
            .min_by(|(left_index, left_secret), (right_index, right_secret)| {
                left_index
                    .cmp(right_index)
                    .then_with(|| right_secret.len().cmp(&left_secret.len()))
            });
        let Some((relative_index, secret)) = next_match else {
            output.push_str(&value[offset..]);
            break;
        };
        let match_start = offset + relative_index;
        output.push_str(&value[offset..match_start]);
        output.push_str(REDACTION_MARKER);
        count += 1;
        offset = match_start + secret.len();
    }
    (output, count)
}

/// Redacts both known connection secrets and common inline credential patterns
/// (PEM private keys, Bearer tokens, and secret key=value assignments) before
/// output is returned to the model.
pub(crate) fn redact_sensitive_output(value: &str, secrets: &[String]) -> (String, usize) {
    let (mut text, mut count) = redact_known_secrets_with_count(value, secrets);

    // 1. Redact PEM private key blocks (header must be on a single line so
    //    earlier public CERTIFICATE blocks are not swallowed).
    let mut search_from = 0;
    while let Some(rel_begin) = text[search_from..].find("-----BEGIN ") {
        let begin = search_from + rel_begin;
        let line_end = text[begin..]
            .find('\n')
            .map(|rel| begin + rel)
            .unwrap_or(text.len());
        let header_line = &text[begin..line_end];
        let Some(header_key_pos) = header_line.find("PRIVATE KEY-----") else {
            search_from = line_end;
            continue;
        };
        let body_start = begin + header_key_pos + "PRIVATE KEY-----".len();
        let end = text[body_start..]
            .find("-----END ")
            .and_then(|end_rel| {
                let end_pos = body_start + end_rel;
                let end_line_end = text[end_pos..]
                    .find('\n')
                    .map(|r| end_pos + r)
                    .unwrap_or(text.len());
                text[end_pos..end_line_end]
                    .find("PRIVATE KEY-----")
                    .map(|tail| end_pos + tail + "PRIVATE KEY-----".len())
            })
            .unwrap_or(text.len());
        text.replace_range(begin..end, REDACTION_MARKER);
        count += 1;
        search_from = begin + REDACTION_MARKER.len();
    }

    // 2. Redact line-scoped Bearer tokens and password/secret/api_key assignments.
    let mut lines = Vec::new();
    let had_trailing_newline = text.ends_with('\n');
    for line in text.lines() {
        let (redacted_line, line_hits) = redact_sensitive_line(line);
        count += line_hits;
        lines.push(redacted_line);
    }
    let mut out = lines.join("\n");
    if had_trailing_newline {
        out.push('\n');
    }
    (out, count)
}

fn redact_sensitive_line(line: &str) -> (String, usize) {
    let mut current = line.to_string();
    let mut hits = 0;

    // Authorization: Bearer <token> (loop to handle multiple occurrences on one line)
    let mut bearer_from = 0;
    while bearer_from < current.len() {
        let lower = current[bearer_from..].to_ascii_lowercase();
        let Some(rel) = lower.find("bearer ") else {
            break;
        };
        let token_start = bearer_from + rel + "bearer ".len();
        let rest = &current[token_start..];
        let token_len = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | ','))
            .unwrap_or(rest.len());
        let token = &rest[..token_len];
        if token.len() >= 8 && token != REDACTION_MARKER {
            current.replace_range(token_start..token_start + token_len, REDACTION_MARKER);
            hits += 1;
            bearer_from = token_start + REDACTION_MARKER.len();
        } else {
            bearer_from = token_start + token_len;
        }
    }

    // KEY=VALUE or "key": "value" for high-confidence secret names
    for key in [
        "password",
        "passwd",
        "api_key",
        "apikey",
        "secret_key",
        "access_token",
        "private_key",
        "x-internal-token",
    ] {
        let mut key_from = 0;
        while key_from < current.len() {
            let lower_now = current[key_from..].to_ascii_lowercase();
            let Some(rel) = lower_now.find(key) else {
                break;
            };
            let after_key = key_from + rel + key.len();
            let remainder = &current[after_key..];
            let mut idx = 0;
            let bytes = remainder.as_bytes();
            while idx < bytes.len() && matches!(bytes[idx], b'"' | b'\'' | b' ') {
                idx += 1;
            }
            if idx >= bytes.len() || !matches!(bytes[idx], b'=' | b':') {
                key_from = after_key;
                continue;
            }
            idx += 1;
            while idx < bytes.len() && matches!(bytes[idx], b' ' | b'\t') {
                idx += 1;
            }
            if idx >= bytes.len() {
                break;
            }
            let quote = if matches!(bytes[idx], b'"' | b'\'') {
                let q = bytes[idx] as char;
                idx += 1;
                Some(q)
            } else {
                None
            };
            let val_start = after_key + idx;
            let val_slice = &current[val_start..];
            let val_len = match quote {
                Some(q) => val_slice.find(q).unwrap_or(val_slice.len()),
                None => val_slice
                    .find(|c: char| c.is_whitespace() || matches!(c, ';' | ',' | '"' | '\''))
                    .unwrap_or(val_slice.len()),
            };
            let val = &val_slice[..val_len];
            if val.len() >= 4 && val != REDACTION_MARKER {
                current.replace_range(val_start..val_start + val_len, REDACTION_MARKER);
                hits += 1;
                key_from = val_start + REDACTION_MARKER.len();
            } else {
                key_from = val_start + val_len;
            }
        }
    }

    (current, hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_overlapping_values_without_leaking_a_suffix() {
        let secrets = vec!["short".to_string(), "short-secret".to_string()];
        assert_eq!(
            redact_known_secrets("value=short-secret", &secrets),
            "value=[REDACTED]"
        );
    }

    #[test]
    fn does_not_redact_the_replacement_marker_again() {
        let secrets = vec!["token".to_string(), "REDACTED".to_string()];
        assert_eq!(redact_known_secrets("token", &secrets), "[REDACTED]");
    }

    #[test]
    fn redacts_bearer_tokens_secret_assignments_and_pem_keys_with_counts() {
        let raw = "-----BEGIN CERTIFICATE-----\npublic-cert\n-----END CERTIFICATE-----\n\
                   Authorization: Bearer supersecretvalue123\n\
                   db_password=my-prod-pass backup_password=second-pass\n\
                   -----BEGIN OPENSSH PRIVATE KEY-----\nabc123\n-----END OPENSSH PRIVATE KEY-----\n";
        let (out, count) = redact_sensitive_output(raw, &[]);
        assert_eq!(count, 4);
        assert!(out.contains("-----BEGIN CERTIFICATE-----\npublic-cert\n-----END CERTIFICATE-----"));
        assert!(!out.contains("supersecretvalue123"));
        assert!(!out.contains("my-prod-pass"));
        assert!(!out.contains("second-pass"));
        assert!(!out.contains("abc123"));
        assert!(out.contains("Authorization: Bearer [REDACTED]"));
        assert!(out.contains("db_password=[REDACTED] backup_password=[REDACTED]"));
    }
}
