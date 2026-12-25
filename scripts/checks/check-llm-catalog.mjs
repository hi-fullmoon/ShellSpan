import fs from 'node:fs';
import assert from 'node:assert/strict';
import Ajv from 'ajv';

const schema = JSON.parse(fs.readFileSync(new URL('../../protocol/llm/catalog.schema.json', import.meta.url)));
const catalog = JSON.parse(fs.readFileSync(new URL('../../protocol/llm/catalog.json', import.meta.url)));
const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
assert(validate(catalog), JSON.stringify(validate.errors));
for (const [presetId, preset] of Object.entries(catalog.presets)) {
  const modelIds = Object.keys(preset.models);
  if (modelIds.length > 0) {
    assert(
      typeof preset.defaultModel === 'string' && Object.hasOwn(preset.models, preset.defaultModel),
      `preset "${presetId}" must declare a defaultModel present in its models`,
    );
  } else {
    assert.equal(
      preset.defaultModel,
      undefined,
      `preset "${presetId}" with no built-in models must not declare defaultModel`,
    );
  }
  for (const model of Object.values(preset.models)) {
    assert(model.maxOutputTokens <= model.contextWindow);
    assert(!model.vision || model.vision.reservedTokensPerImage <= model.contextWindow);
    assert.equal(new Set(model.reasoning.map(o => o.id)).size, model.reasoning.length);
    for (const [field, value] of Object.entries(model.compat ?? {})) {
      assert.notDeepEqual(value, preset.compat[field], `redundant model compat override: ${field}`);
    }
  }
}
for (const mutate of [
  c => { c.presets.qwen.compat.unknownPatch = {}; },
  c => { c.presets.qwen.models['qwen4-max'].compat.protocol = 'ollama'; },
  c => { c.presets.qwen.models['qwen4-max'].maxOutputTokens = 0; },
  c => { c.presets.qwen.models['qwen4-max'].reasoning[0].id = 'ultra'; },
  c => { c.presets.qwen.defaultModel = ' '; },
]) {
  const invalid = structuredClone(catalog);
  mutate(invalid);
  assert(!validate(invalid), 'invalid catalog unexpectedly passed schema validation');
}
const overridesSchema = JSON.parse(
  fs.readFileSync(new URL('../../protocol/llm/catalog-overrides.schema.json', import.meta.url)),
);
const validateOverrides = new Ajv({ strict: false, allErrors: true }).compile(overridesSchema);
const staticPresets = Object.entries(catalog.presets)
  .filter(([, preset]) => Object.keys(preset.models).length > 0)
  .map(([id]) => id)
  .sort();
const schemaOverridePresets = Object.keys(overridesSchema.properties.presets.properties).sort();
assert.deepEqual(
  schemaOverridePresets,
  staticPresets,
  'catalog-overrides.schema.json preset keys must match static presets in catalog.json',
);
for (const validFixture of [
  { $schema: './cache/models.schema.json', schemaVersion: 1, presets: {} },
  {
    $schema: './cache/models.schema.json',
    schemaVersion: 1,
    presets: {
      minimax: {
        defaultModel: 'MiniMax-M4',
        models: {
          'MiniMax-M4': { contextWindow: 1048576, requestOutputTokens: 32768 },
          'MiniMax-M4-Custom': {
            displayName: 'MiniMax M4 Custom',
            contextWindow: 524288,
            maxOutputTokens: 131072,
            toolCalling: 'supported',
            imageInput: 'supported',
          },
        },
      },
    },
  },
]) {
  assert(validateOverrides(validFixture), JSON.stringify(validateOverrides.errors));
}
for (const invalidFixture of [
  { schemaVersion: 2, presets: {} },
  { schemaVersion: 1, presets: { openrouter: { models: {} } } },
  { schemaVersion: 1, presets: { minimax: { apiKey: 'sk-secret' } } },
  { schemaVersion: 1, presets: { minimax: { models: { 'MiniMax-M4': { contextWindow: 0 } } } } },
  { schemaVersion: 1, presets: { minimax: { models: { ' ': { contextWindow: 8192 } } } } },
  { schemaVersion: 1, presets: { minimax: { defaultModel: ' ' } } },
]) {
  assert(!validateOverrides(invalidFixture), 'invalid catalog overrides unexpectedly passed schema validation');
}
console.log(`LLM catalog schema: ${Object.values(catalog.presets).reduce((n, p) => n + Object.keys(p.models).length, 0)} exact models validated; 5 catalog and 6 override negative fixtures rejected.`);
