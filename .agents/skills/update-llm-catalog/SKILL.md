---
name: update-llm-catalog
description: Update, calibrate, or add built-in AI provider presets and default models in ShellSpan's LLM catalog (`protocol/llm/catalog.json`), sync `protocol/llm/fixtures/resolved-models.json`, and run all schema, Rust, and frontend checks. Use when asked to refresh default models, add a new AI vendor/model, or calibrate context windows, output token limits, vision support, or reasoning encodings.
---

# Update ShellSpan LLM Catalog

Use this workflow whenever updating built-in AI provider presets, default models, or model capability facts in ShellSpan.

## 1. Verify Official Provider Contracts First

Before editing `protocol/llm/catalog.json`, check each vendor's official API documentation for:

- **Exact wire model ID** (case-sensitive, e.g., `MiniMax-M4`, `claude-sonnet-5-5`, `doubao-seed-2-2-turbo-261215`, `k3.1-pro`).
- **Context window** and **max output tokens** (ensure `maxOutputTokens <= contextWindow`).
- **Native image input support**:
  - When `imageInput` is `"supported"`, `vision` is required (`maxRequestImages <= 20`, `maxRequestImageBytes <= 20971520` or provider-specific lower limit like MiniMax `10485760`, `reservedTokensPerImage`, `imageTokenBudgetPolicy`).
  - When `imageInput` is `"unsupported"` or `"unknown"`, omit `vision`.
- **Reasoning wire encoding & supported levels**:
  - Match the preset's `kind` and `compat.reasoningEncoding` allowed by `protocol/llm/catalog.schema.json` and `src-tauri/src/llm/catalog.rs`.
  - Never add redundant `compat` overrides whose value already equals the preset's `compat` value (`pnpm check:llm:catalog` rejects redundant overrides).
- **Model catalog lifecycle**:
  - Keep `protocol/llm/catalog.json` focused on active, officially supported models for each preset and update `defaultModel` when flagship defaults change.
  - When pruning retired models, update any affected unit tests and fixtures that referenced those model IDs.

## 2. Adding a New Provider Preset (When Applicable)

If introducing a new provider preset ID (not just models under an existing preset), update all touchpoints symmetrically:

1. `protocol/llm/catalog.json`: add the preset and `defaultModel`.
2. `src-tauri/src/llm/config.rs` (`endpoint_url`) and `src/components/ai/provider-setup-dialog.tsx` (`buildProviderRequestEndpoint`): add host/path preservation rules if the official endpoint does not end with `/v1` (e.g., GLM `/api/paas/v4`, Volcengine Ark `/api/v3`).
3. `src/types/ai.ts` (`AiProviderPreset`) & `src/lib/ai/provider-contract.ts` (`PROVIDER_PROFILE_IDS`).
4. `src/stores/aiSettingsStore.ts` (`AI_PROVIDER_PRESETS`).
5. `src/components/ai/provider-brand-icons.tsx`, `src/components/ai/provider-setup-dialog.tsx` (`PRESET_ICONS`, `PROFILE_ICONS`), `src/components/ai/ai-settings-section.tsx` (`PRESET_DESCRIPTION_KEYS`, `PRESET_ICONS`).
6. `src-tauri/src/agent_runtime/app_actions.rs` & `src/lib/app-actions/registry.ts` (allowed preset/profile lists for AI proposals).
7. Bilingual locales: `src/locales/zh-CN.ts` and `src/locales/en-US.ts` (`settings.ai.profileName.<id>` and `settings.ai.preset.<id>`).

## 3. Sync Fixtures and Documentation

1. Regenerate `protocol/llm/fixtures/resolved-models.json` from `protocol/llm/catalog.json`:
   ```bash
   node scripts/llm/sync-resolved-models.mjs
   ```
2. Record notable model or protocol additions in `protocol/llm/README.md`.
3. Update affected preset/default assertions in:
   - `src/stores/__tests__/aiSettingsStore.test.ts`
   - `src/components/ai/__tests__/provider-setup-dialog.test.tsx`
   - `src-tauri/src/llm/catalog_tests.rs`

## 4. Required Verification

Run all of the following before finishing:

```bash
pnpm check:llm:catalog
node scripts/llm/sync-resolved-models.mjs --check
cargo test --manifest-path src-tauri/Cargo.toml llm:: --lib
cargo test --manifest-path src-tauri/Cargo.toml agent_runtime::app_actions --lib
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
pnpm test
pnpm build
```
