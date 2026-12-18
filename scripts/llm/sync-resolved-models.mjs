#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const catalogPath = fileURLToPath(new URL('../../protocol/llm/catalog.json', import.meta.url));
const fixturePath = fileURLToPath(new URL('../../protocol/llm/fixtures/resolved-models.json', import.meta.url));

const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

function resolveCompat(presetCompat, override) {
  const merged = { ...presetCompat, ...(override ?? {}) };
  return {
    cumulativeStream: merged.cumulativeStream,
    supportsStreamUsage: merged.supportsStreamUsage,
    nativeReasoning: merged.nativeReasoning,
    splitReasoning: merged.splitReasoning,
    replayReasoningContent: merged.replayReasoningContent,
    thinkTagFallback: merged.thinkTagFallback,
    parallelToolCalls: merged.parallelToolCalls,
    strictSchema: merged.strictSchema,
    preservesReasoningAcrossTurns: merged.preservesReasoningAcrossTurns,
    protocol: merged.protocol,
    reasoningEncoding: merged.reasoningEncoding,
    clearThinking: merged.clearThinking,
    defaultThinking: merged.defaultThinking,
  };
}

function buildFixtures() {
  const fixtures = [];
  for (const [profile, preset] of Object.entries(catalog.presets)) {
    for (const [modelId, model] of Object.entries(preset.models)) {
      const resolved = {
        catalogVersion: catalog.version,
        routeId: 'fixture',
        providerId: 'fixture',
        profile,
        kind: preset.kind,
        modelId,
        source: 'builtinCatalog',
        capacityPolicy: profile === 'anthropic' ? 'providerPublished2026-09-05' : 'conservativeApplicationBudget',
        ...(model.displayName ? { displayName: model.displayName } : {}),
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        toolCalling: model.toolCalling,
        textInput: model.textInput,
        imageInput: model.imageInput,
        reasoning: model.reasoning,
        compat: resolveCompat(preset.compat, model.compat),
        ...(model.vision ? { vision: model.vision } : {}),
      };
      fixtures.push({
        provider: {
          id: 'fixture',
          profile,
          kind: preset.kind,
          baseUrl: 'https://proxy.example/v1',
          model: modelId,
          requiresApiKey: false,
        },
        resolved,
      });
    }
  }
  return fixtures;
}

const nextContent = `${JSON.stringify(buildFixtures(), null, 2)}\n`;
if (process.argv.includes('--check')) {
  const current = fs.readFileSync(fixturePath, 'utf8');
  if (current !== nextContent) {
    console.error('protocol/llm/fixtures/resolved-models.json is out of sync with protocol/llm/catalog.json. Run: node scripts/llm/sync-resolved-models.mjs');
    process.exit(1);
  }
  process.exit(0);
}

fs.writeFileSync(fixturePath, nextContent, 'utf8');
console.log(`Synced ${buildFixtures().length} resolved model fixtures to protocol/llm/fixtures/resolved-models.json.`);
