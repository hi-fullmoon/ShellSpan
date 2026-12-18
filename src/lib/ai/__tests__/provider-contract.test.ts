vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('@/tests/llm-resolver-fixture')).fixtureResolve }));
import { describe, it, expect, vi } from 'vitest';
import { providerCapabilities, resolveProviderProfile, validateProviderCapabilities, loadResolvedModel } from '../provider-contract';
import fixtures from './provider-contract-fixtures.json';
import type { AiProviderConfig } from '@/types/ai';

describe('shared provider contract', async () => {
  it.each(fixtures)('explicit $provider.profile survives proxy routing', async ({ provider }) => {
    const config = provider as AiProviderConfig;
    await loadResolvedModel(config);
    expect(resolveProviderProfile(config)).toBe(provider.profile);
    expect(() => validateProviderCapabilities(config)).not.toThrow();
    expect(providerCapabilities(config).kind).toBe(provider.kind);
  });
  it('uses explicit profiles and never infers one from a URL', () => {
    const provider = fixtures[0].provider as AiProviderConfig;
    expect(resolveProviderProfile({ ...provider, profile: 'generic', baseUrl: 'https://api.deepseek.com' })).toBe('generic');
  });
  it('rejects unsupported fields and separates Qwen toggle vs effort thinking controls', async () => {
    const qwenToggle = fixtures[4].provider as AiProviderConfig;
    const qwenEffort = fixtures[5].provider as AiProviderConfig;
    const generic = fixtures[9].provider as AiProviderConfig;
    await loadResolvedModel(qwenToggle);
    await loadResolvedModel(qwenEffort);
    await loadResolvedModel(generic);
    expect(providerCapabilities(qwenToggle)).toMatchObject({ nativeReasoning: true, reasoningOptions: ['off', 'on'], preservesReasoningAcrossTurns: false });
    expect(() => validateProviderCapabilities({ ...qwenToggle, reasoningEffort: 'max' })).toThrow('Unsupported');
    expect(providerCapabilities(qwenEffort)).toMatchObject({ nativeReasoning: true, reasoningOptions: ['off', 'low', 'high', 'xhigh'], preservesReasoningAcrossTurns: false });
    expect(providerCapabilities(generic).nativeReasoning).toBe(false);
    await expect(loadResolvedModel({ ...qwenToggle, profile: 'openai' })).rejects.toThrow('UNKNOWN_MODEL');
  });
});
