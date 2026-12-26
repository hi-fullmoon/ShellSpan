import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedModel } from '@/lib/ai/provider-contract';
import { OPEN_AI_PROVIDER_DRAFT_EVENT } from '@/lib/app-actions/types';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import catalogModels from '../../../../protocol/llm/fixtures/resolved-models.json';

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  hydrate: vi.fn(),
  toast: vi.fn(),
  getCatalogDefaults: vi.fn(),
  applyCatalogOverride: vi.fn(),
  resetCatalogOverrides: vi.fn(),
  reloadCatalogOverrides: vi.fn(),
  openModelsConfig: vi.fn(),
  setupDialogProps: vi.fn(),
  invalidateCache: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  isTauriRuntime: () => true,
  invokeLocalSandboxStatus: vi.fn().mockResolvedValue({ supported: false }),
  invokeGetAgentMemorySettings: vi.fn().mockResolvedValue({ autoHostFacts: true, proposalsEnabled: true }),
  invokeSetAgentMemorySettings: vi.fn().mockImplementation(async (input) => input),
  invokeListAgentRuntimeSessions: vi.fn().mockResolvedValue({ sessions: [] }),
  invokeCancelAgentRuntime: vi.fn(),
  invokeArchiveAgentRuntimeSession: vi.fn(),
  invokeGetAiCatalogDefaults: (...args: unknown[]) => mocks.getCatalogDefaults(...args),
  invokeApplyAiCatalogOverrideDraft: (...args: unknown[]) => mocks.applyCatalogOverride(...args),
  invokeResetAiCatalogOverrides: (...args: unknown[]) => mocks.resetCatalogOverrides(...args),
  invokeReloadAiCatalogOverrides: (...args: unknown[]) => mocks.reloadCatalogOverrides(...args),
  invokeOpenAiModelsConfig: (...args: unknown[]) => mocks.openModelsConfig(...args),
}));

vi.mock('@/lib/ai/provider-contract', async () => {
  const actual = await vi.importActual<typeof import('@/lib/ai/provider-contract')>('@/lib/ai/provider-contract');
  return {
    ...actual,
    invalidateResolvedModelCache: () => {
      mocks.invalidateCache();
      actual.invalidateResolvedModelCache();
    },
  };
});

vi.mock('@/hooks/useToast', () => ({
  useToast: () => ({ error: mocks.toast, success: mocks.toast }),
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, variables?: Record<string, string | number>) => variables
      ? `${key}:${Object.values(variables).join(':')}`
      : key,
  }),
}));

vi.mock('../provider-setup-dialog', () => ({
  ProviderSetupDialog: (props: Record<string, unknown>) => {
    mocks.setupDialogProps(props);
    return null;
  },
}));

import { AiSettingsSection } from '../ai-settings-section';

const compat = {
  protocol: 'openAiCompatible' as const,
  cumulativeStream: false,
  supportsStreamUsage: true,
  nativeReasoning: false,
  splitReasoning: false,
  replayReasoningContent: false,
  thinkTagFallback: false,
  parallelToolCalls: true,
  strictSchema: true,
  preservesReasoningAcrossTurns: false,
  reasoningEncoding: 'effort' as const,
  clearThinking: false,
  defaultThinking: false,
};

function model(modelId: string): ResolvedModel {
  return {
    catalogVersion: 1,
    routeId: 'route-a',
    providerId: 'route-a',
    modelId,
    profile: 'generic',
    kind: 'openAiCompatible',
    source: 'userDeclaration',
    capacityPolicy: 'explicit',
    contextWindow: 8192,
    maxOutputTokens: 1024,
    toolCalling: 'supported',
    textInput: 'supported',
    imageInput: 'unsupported',
    reasoning: [],
    compat,
  };
}

function definition(modelId: string) {
  const resolved = model(modelId);
  return {
    contextWindow: resolved.contextWindow,
    maxOutputTokens: resolved.maxOutputTokens,
    toolCalling: resolved.toolCalling,
    textInput: resolved.textInput,
    imageInput: resolved.imageInput,
    reasoning: resolved.reasoning,
    compat: resolved.compat,
  };
}

describe('route-backed AI settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.save.mockResolvedValue(undefined);
    mocks.hydrate.mockResolvedValue(undefined);
    mocks.getCatalogDefaults.mockResolvedValue({
      defaults: {},
      hasOverrides: false,
      overrideModelCount: 0,
      configPath: '/Users/dev/.shellspan/models.json',
      configExists: false,
    });
    mocks.applyCatalogOverride.mockResolvedValue({
      defaults: { openai: 'gpt-6.4-sol' },
      hasOverrides: true,
      overrideModelCount: 1,
      configPath: '/Users/dev/.shellspan/models.json',
      configExists: true,
    });
    mocks.resetCatalogOverrides.mockResolvedValue({
      defaults: { openai: 'gpt-6.2-sol' },
      hasOverrides: false,
      overrideModelCount: 0,
      configPath: '/Users/dev/.shellspan/models.json',
      configExists: true,
    });
    mocks.reloadCatalogOverrides.mockResolvedValue({
      defaults: {},
      hasOverrides: true,
      overrideModelCount: 1,
      configPath: '/Users/dev/.shellspan/models.json',
      configExists: true,
    });
    mocks.openModelsConfig.mockResolvedValue({
      defaults: {},
      hasOverrides: false,
      overrideModelCount: 0,
      configPath: '/Users/dev/.shellspan/models.json',
      configExists: true,
    });
    useAiSettingsStore.setState({
      hasCatalogOverrides: false,
      catalogOverrideModelCount: 0,
      catalogConfigPath: undefined,
      catalogConfigExists: false,
      catalogLoadError: undefined,
    });
    useLlmRoutesStore.setState({
      snapshot: {
        schemaVersion: 1,
        revision: 8,
        defaultSelection: { routeId: 'route-a', modelId: 'model-b' },
        routes: [{
          id: 'route-a',
          revision: 4,
          displayName: 'Connection A',
          adapterId: 'chat-completions',
          baseUrl: 'https://example.com',
          auth: { kind: 'none' },
          replayDomainId: 'domain-a',
          presetId: 'generic',
          models: {
            'model-a': definition('model-a'),
            'model-b': definition('model-b'),
          },
          defaults: { routeId: 'route-a', modelId: 'model-b' },
          retryPolicy: { maxAttempts: 3, initialDelayMs: 250, maxDelayMs: 4000, maxServerDelayMs: 30_000, jitterRatio: 0.2 },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      status: 'ready',
      error: undefined,
      modelsByRoute: { 'route-a': [model('model-a'), model('model-b')] },
      save: mocks.save,
      hydrate: mocks.hydrate,
    });
  });

  it('shows every configured route model and keeps model edits in the provider editor', async () => {
    render(<AiSettingsSection />);
    expect(screen.getByText('model-a')).toBeVisible();
    expect(screen.getByText('model-b')).toBeVisible();
    const providerRow = document.querySelector('[data-slot="ai-provider-row"]');
    expect(providerRow?.querySelector('svg')).toHaveClass('size-5', 'shrink-0');
    expect(screen.queryByRole('button', { name: /settings.ai.showMoreModels/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.ai.removeModel:model-b' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.editProvider' }));
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('does not show the provider empty state while the route snapshot is still loading', () => {
    useLlmRoutesStore.setState({ snapshot: undefined, status: 'loading', modelsByRoute: {} });

    render(<AiSettingsSection />);

    expect(screen.queryByText('settings.ai.providersEmpty')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.providersEmptyDescription')).not.toBeInTheDocument();
  });

  it('collapses a real catalog list and allows every model to be revealed and collapsed again', () => {
    const models = catalogModels.slice(0, 6).map(({ resolved }) => resolved) as ResolvedModel[];
    useLlmRoutesStore.setState({ modelsByRoute: { 'route-a': models } });

    render(<AiSettingsSection />);

    const list = screen.getByLabelText('settings.ai.modelsLabel:Connection A');
    expect(list.querySelectorAll('span[data-slot="badge"]')).toHaveLength(3);
    for (const [index, badge] of [...list.querySelectorAll('span[data-slot="badge"]')].entries()) {
      expect(badge).not.toHaveAttribute('title');
      expect(badge).toHaveTextContent(models[index].modelId);
      expect(badge).toHaveClass('max-w-full');
      expect(badge.firstElementChild).toHaveClass('truncate');
    }
    expect(screen.getByText(/settings.ai.modelCount:6/)).toBeVisible();
    const expand = screen.getByRole('button', { name: 'settings.ai.showMoreModels:3' });
    expect(expand).toHaveAttribute('aria-expanded', 'false');
    expect(expand).toHaveTextContent('settings.ai.showMoreModels:3…');
    expect(expand).toHaveAttribute('data-slot', 'badge');
    expect(expand).toHaveClass('h-5');
    expect(expand).toHaveAttribute('aria-controls', list.id);
    fireEvent.click(expand);
    expect(list.querySelectorAll('span[data-slot="badge"]')).toHaveLength(6);
    const collapse = screen.getByRole('button', { name: 'settings.ai.collapseModels' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(collapse);
    expect(list.querySelectorAll('span[data-slot="badge"]')).toHaveLength(3);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('allows deleting the last remaining provider and clears its default and utility selections', async () => {
    const current = useLlmRoutesStore.getState().snapshot!;
    useLlmRoutesStore.setState({
      snapshot: {
        ...current,
        utilitySelection: { routeId: 'route-a', modelId: 'model-a' },
      },
    });
    mocks.save.mockImplementationOnce(async () => {
      useLlmRoutesStore.setState({
        snapshot: { schemaVersion: 1, revision: 9, defaultSelection: undefined, routes: [] },
        modelsByRoute: {},
      });
    });

    render(<AiSettingsSection />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.editProvider' }));
    const editCall = [...mocks.setupDialogProps.mock.calls]
      .reverse()
      .map(([props]) => props as { open?: boolean; provider?: { id: string }; onDelete?: () => void })
      .find((props) => props.open && props.provider?.id === 'route-a');
    expect(editCall?.onDelete).toEqual(expect.any(Function));

    act(() => {
      editCall?.onDelete?.();
    });

    const confirmButton = await screen.findByRole('button', { name: 'common.delete' });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(mocks.save).toHaveBeenCalledWith([], undefined, undefined, null);
    });
    expect(await screen.findByText('settings.ai.providersEmpty')).toBeVisible();
  });

  it('shows the provider empty state once a loaded snapshot has no routes', () => {
    useLlmRoutesStore.setState({
      snapshot: { schemaVersion: 1, revision: 9, defaultSelection: undefined, routes: [] },
      status: 'ready',
      modelsByRoute: {},
    });

    render(<AiSettingsSection />);

    expect(screen.getByText('settings.ai.providersEmpty')).toBeVisible();
    expect(screen.getByText('settings.ai.providersEmptyDescription')).toBeVisible();
  });

  it('defers an edit route draft event until routes finish hydrating instead of opening the add dialog', async () => {
    const loadedSnapshot = useLlmRoutesStore.getState().snapshot!;
    const loadedModels = useLlmRoutesStore.getState().modelsByRoute;
    useLlmRoutesStore.setState({ snapshot: undefined, status: 'loading', modelsByRoute: {} });

    render(<AiSettingsSection />);
    act(() => {
      document.dispatchEvent(new CustomEvent(OPEN_AI_PROVIDER_DRAFT_EVENT, {
        detail: { draft: { routeId: 'route-a', model: 'model-a' } },
      }));
    });

    const openCallsBeforeLoad = mocks.setupDialogProps.mock.calls
      .map(([props]) => props as { open?: boolean; provider?: { id: string } })
      .filter((props) => props.open);
    expect(openCallsBeforeLoad).toHaveLength(0);

    act(() => {
      useLlmRoutesStore.setState({
        snapshot: loadedSnapshot,
        status: 'ready',
        modelsByRoute: loadedModels,
      });
    });

    await waitFor(() => {
      const editOpenCall = mocks.setupDialogProps.mock.calls
        .map(([props]) => props as { open?: boolean; provider?: { id: string }; initialDraft?: { routeId?: string } })
        .find((props) => props.open && props.provider?.id === 'route-a');
      expect(editOpenCall).toBeDefined();
      expect(editOpenCall?.initialDraft).toEqual({ routeId: 'route-a', model: 'model-a' });
    });
  });

  it('opens and reloads models.json and surfaces loadError inline', async () => {
    mocks.reloadCatalogOverrides.mockResolvedValueOnce({
      defaults: {},
      hasOverrides: false,
      overrideModelCount: 0,
      configPath: '/Users/dev/.shellspan/models.json',
      configExists: true,
      loadError: 'INVALID_MODELS_CONFIG_JSON: expected value at line 1',
    });

    render(<AiSettingsSection />);
    await waitFor(() => expect(mocks.getCatalogDefaults).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.catalogOverridesOpenFile' }));
    await waitFor(() => expect(mocks.openModelsConfig).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.catalogOverridesReload' }));
    await waitFor(() => expect(mocks.reloadCatalogOverrides).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('settings.ai.catalogOverridesLoadErrorTitle')).toBeVisible();
    expect(screen.getByText('INVALID_MODELS_CONFIG_JSON: expected value at line 1')).toBeVisible();
  });

  it('reloads models.json cleanly, invalidates cache, and refreshes routes', async () => {
    render(<AiSettingsSection />);
    await waitFor(() => expect(mocks.getCatalogDefaults).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: 'settings.ai.catalogOverridesReload' }));
    await waitFor(() => expect(mocks.reloadCatalogOverrides).toHaveBeenCalledTimes(1));
    expect(mocks.invalidateCache).toHaveBeenCalledTimes(1);
    expect(mocks.hydrate).toHaveBeenCalled();
  });
});
