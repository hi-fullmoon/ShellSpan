import { loadResolvedModel } from '@/lib/ai/provider-contract';
vi.mock('@tauri-apps/api/core', async () => ({ invoke: (await import('@/tests/llm-resolver-fixture')).fixtureResolve }));
import { describe, expect, it, vi } from 'vitest';
import {
  effectiveReasoningEffort,
  reasoningCapability,
  reasoningEffortOptions,
} from '@/lib/ai/ai-reasoning';
import type { AiProviderProfile } from '@/types/ai';

async function provider(overrides: Partial<AiProviderProfile> = {}): Promise<AiProviderProfile> {
  const config: AiProviderProfile = {
    id: 'provider',
    name: 'Provider',
    kind: 'openAiCompatible',
    preset: 'custom',
    profile: 'generic',
    baseUrl: 'https://example.com',
    model: 'model',
    requiresApiKey: true,
    ...overrides,
  };
  await loadResolvedModel(config).catch(() => {});
  return config;
}

describe('AI reasoning capabilities', async () => {
  it('exposes only the effort levels supported by Kimi K3.1 and DeepSeek Flash', async () => {
    expect(reasoningEffortOptions(await provider({
      preset: 'kimi',
      profile: 'kimi',
      baseUrl: 'https://api.kimi.com/coding',
      model: 'k3.1-pro',
    }))).toEqual(['low', 'high', 'max']);

    expect(reasoningEffortOptions(await provider({
      preset: 'deepseek',
      profile: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
    }))).toEqual(['off', 'low', 'high', 'max']);
  });

  it('exposes MiniMax M4 effort levels without inventing controls for non-reasoning models', async () => {
    expect(reasoningCapability(await provider({
      preset: 'minimax',
      profile: 'minimax',
      baseUrl: 'https://api.minimaxi.com',
      model: 'MiniMax-M4',
    }))).toEqual({ kind: 'effort', options: ['low', 'medium', 'high', 'xhigh', 'max'] });

    expect(reasoningEffortOptions(await provider({
      kind: 'ollama',
      preset: 'ollama',
      profile: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3-coder:30b',
    }))).toEqual([]);
  });

  it('uses the official Qwen, Volcengine, and GLM compatible-API reasoning controls', async () => {
    expect(reasoningCapability(await provider({
      profile: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.8-max',
    }))).toEqual({ kind: 'toggle', options: ['off', 'on'] });
    expect(reasoningEffortOptions(await provider({
      profile: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen4-max',
    }))).toEqual(['off', 'low', 'high', 'xhigh']);

    expect(reasoningCapability(await provider({
      profile: 'volcengine',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      model: 'doubao-seed-2-2-turbo-261215',
    }))).toEqual({ kind: 'toggle', options: ['off', 'on'] });
    expect(reasoningEffortOptions(await provider({
      profile: 'glm',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      model: 'glm-5.4',
    }))).toEqual(['low', 'high', 'max']);
  });

  it('uses model-specific OpenAI effort levels', async () => {
    expect(reasoningEffortOptions(await provider({
      kind: 'openAi',
      preset: 'openai',
      profile: 'openai',
      baseUrl: 'https://api.openai.com',
      model: 'gpt-6.3-astra',
    }))).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

    expect(reasoningEffortOptions(await provider({
      kind: 'openAi',
      preset: 'openai',
      profile: 'openai',
      baseUrl: 'https://api.openai.com',
      model: 'gpt-6.2-sol',
    }))).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('distinguishes Ollama thinking toggles from adjustable GPT-OSS effort', async () => {
    const qwen = await provider({
      kind: 'ollama',
      preset: 'ollama',
      profile: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3.8',
    });
    const gptOss = { ...qwen, model: 'gpt-oss:20b' };
    await loadResolvedModel(gptOss);

    expect(reasoningCapability(qwen)).toEqual({ kind: 'toggle', options: ['off', 'on'] });
    expect(reasoningCapability(gptOss)).toEqual({
      kind: 'effort',
      options: ['low', 'medium', 'high'],
    });
  });

  it('omits unsupported or stale settings instead of sending them optimistically', async () => {
    expect(effectiveReasoningEffort(await provider({ reasoningEffort: 'max' }))).toBeUndefined();
    expect(effectiveReasoningEffort(await provider({
      kind: 'openAi',
      preset: 'openai',
      profile: 'openai',
      baseUrl: 'https://api.openai.com',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'none',
    }))).toBeUndefined();
  });
});
