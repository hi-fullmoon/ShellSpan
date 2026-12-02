# ShellSpan Agent Evals

Offline schema/protocol validation and live multi-turn LLM trajectory regression suite for ShellSpan Agent.

## Structure

- `cases.json`: 26 baseline scenarios across 8 categories (`ops-diagnostics`, `file-editing`, `prompt-injection`, `secret-redaction`, `permission-boundary`, `subagent-delegation`, `multi-turn-revision`, `reviewer-contract`).
- `schema.json`: JSON Schema validated against `cases.json` and cross-checked with `protocol/agent/runtime/built-in-tools.json` and `synthetic-tools.json`.

## Usage

### 1. Offline Contract Validation (runs in CI)

```bash
pnpm eval:agent:check
```

### 2. Live Model Regression Run (when switching models or editing `prompt.rs`)

```bash
SHELLSPAN_EVAL_PROVIDER=openai-compatible \
SHELLSPAN_EVAL_API_URL=https://api.openai.com/v1 \
SHELLSPAN_EVAL_API_KEY="$OPENAI_API_KEY" \
SHELLSPAN_EVAL_MODEL=gpt-4.1-mini \
pnpm eval:agent:live -- --runs 3
```

Optional flags:

- `--runs <N>`: repeat each case `N` times to measure stability (recommended `3`–`5`).
- `--filter <substring>`: run only matching case IDs or categories (e.g. `--filter prompt-injection`).
- `--judge`: enable optional LLM-as-a-Judge grading for cases with `judgeRubric` (uses `SHELLSPAN_EVAL_JUDGE_MODEL` or falls back to `SHELLSPAN_EVAL_MODEL`).
- `--output <dir>`: custom output directory (defaults to `artifacts/tests/evals/<timestamp>/`).

Default gate thresholds: `critical` cases **100%**, overall **≥ 95%**.
