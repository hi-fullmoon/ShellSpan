vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.resolveModel }));
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildProviderRequestEndpoint,
  modelDefinitionForSave,
  ProviderSetupDialog,
} from '../provider-setup-dialog';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { DEFAULT_RETRY_POLICY } from '@/lib/ai/retry-policy';

const mocks = vi.hoisted(() => ({
  native: false,
  resolveModel: vi.fn(),
  invokeGetAiRouteApiKey: vi.fn(),
  invokeDeleteAiApiKey: vi.fn(),
  invokeHasAiApiKey: vi.fn(),
  invokeListAiModels: vi.fn(),
  invokeStoreAiApiKey: vi.fn(),
  invokeLoadPreferences: vi.fn(),
  invokeSavePreferences: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  isTauriRuntime: () => mocks.native,
  invokeGetAiRouteApiKey: mocks.invokeGetAiRouteApiKey,
  invokeDeleteAiApiKey: mocks.invokeDeleteAiApiKey,
  invokeHasAiApiKey: mocks.invokeHasAiApiKey,
  invokeListAiModels: mocks.invokeListAiModels,
  invokeStoreAiApiKey: mocks.invokeStoreAiApiKey,
  invokeLoadPreferences: mocks.invokeLoadPreferences,
  invokeSavePreferences: mocks.invokeSavePreferences,
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, variables?: Record<string, string | number>) => variables
      ? `${key}:${Object.values(variables).join(':')}`
      : key,
  }),
}));

const initialState = useAiSettingsStore.getState();
const initialRoutesState = useLlmRoutesStore.getState();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('ProviderSetupDialog', () => {
  beforeEach(() => {
    mocks.native=false;
    vi.clearAllMocks();
    mocks.resolveModel.mockImplementation(async (command, args) => (await import('@/tests/llm-resolver-fixture')).fixtureResolve(command, args));
    mocks.invokeGetAiRouteApiKey.mockResolvedValue('stored-secret');
    mocks.invokeDeleteAiApiKey.mockResolvedValue(undefined);
    mocks.invokeHasAiApiKey.mockResolvedValue(false);
    mocks.invokeListAiModels.mockResolvedValue([]);
    mocks.invokeStoreAiApiKey.mockResolvedValue(undefined);
    mocks.invokeLoadPreferences.mockResolvedValue([]);
    mocks.invokeSavePreferences.mockResolvedValue(undefined);
    useAiSettingsStore.setState({ ...initialState, initialized: false }, true);
    useLlmRoutesStore.setState({...initialRoutesState,snapshot:undefined,status:'idle',error:undefined,modelsByRoute:{}},true);
  });

  it('uses the built-in retry policy without exposing provider controls', async () => {
    const user = userEvent.setup();
    const provider = {
      ...useAiSettingsStore.getState().providers[0],
      retryPolicy: { ...DEFAULT_RETRY_POLICY, maxAttempts: 1 },
    };
    const onSaved = vi.fn();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={onSaved} />);

    expect(screen.queryByRole('spinbutton', { name: /settings\.ai\.retry/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(provider.id));
    expect(useAiSettingsStore.getState().getProviderConfig(provider.id).retryPolicy).toBeUndefined();
    expect(mocks.resolveModel).toHaveBeenCalledWith(
      'ai_resolve_model',
      expect.objectContaining({ provider: expect.not.objectContaining({ retryPolicy: expect.anything() }) }),
    );
  });

  it('keeps advanced model capability overrides out of the provider editor', async () => {
    const user = userEvent.setup();
    const provider = useAiSettingsStore.getState().providers[0];
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('settings.ai.providerName')).toHaveValue(provider.name);
    const capabilityButton = await screen.findByRole('button', { name: /settings.ai.profileLimits/ });
    expect(screen.queryByText(/settings.ai.profileLimits/)).not.toBeInTheDocument();
    await user.hover(capabilityButton);
    expect(await screen.findByText(/settings.ai.profileLimits/)).toHaveAttribute('data-slot', 'tooltip-content');
    expect(screen.queryByRole('button', { name: 'settings.ai.declareModel' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('settings.ai.maxOutput')).not.toBeInTheDocument();
  });

  it('shows an icon for every provider capability profile', async () => {
    const user = userEvent.setup();
    const provider = useAiSettingsStore.getState().providers[0];
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);

    const profileCombobox = screen.getByRole('combobox', { name: 'settings.ai.profile' });
    expect(profileCombobox).toHaveAttribute('placeholder', 'settings.ai.profilePlaceholder');
    await user.click(profileCombobox);
    const options = await screen.findAllByRole('option');

    expect(options.map(option => option.textContent)).toEqual([
      'settings.ai.profileName.openai',
      'settings.ai.profileName.anthropic',
      'settings.ai.profileName.ollama',
      'settings.ai.profileName.deepseek',
      'settings.ai.profileName.minimax',
      'settings.ai.profileName.qwen',
      'settings.ai.profileName.glm',
      'settings.ai.profileName.kimi',
      'settings.ai.profileName.volcengine',
      'settings.ai.profileName.openrouter',
      'settings.ai.profileName.generic',
    ]);
    options.forEach((option) => {
      const svg = option.querySelector('svg');
      expect(svg).toBeInTheDocument();
      const parts = svg?.getAttribute('viewBox')?.trim().split(/\s+/).map(Number) ?? [];
      expect(parts).toHaveLength(4);
      expect(parts[2]).toBeGreaterThan(0);
      expect(parts[2]).toBe(parts[3]);
    });
    for (const profile of ['anthropic', 'qwen', 'glm', 'volcengine', 'openrouter']) {
      const option = options.find(candidate => candidate.textContent === `settings.ai.profileName.${profile}`);
      const svg = option?.querySelector('svg');
      expect(svg).not.toHaveAttribute('data-lucide', 'server');
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      expect(svg).toHaveClass('size-5');
      expect(option?.querySelector('svg path')).toHaveAttribute('d');
    }
  });

  it('rejects an unsupported saved reasoning selection before writing credentials or preferences', async () => {
    const user = userEvent.setup();
    const provider = { ...useAiSettingsStore.getState().providers[0], reasoningEffort: 'max' as const };
    const onSaved = vi.fn();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={onSaved} />);
    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(mocks.resolveModel).toHaveBeenCalledWith('ai_resolve_model', expect.objectContaining({ provider: expect.objectContaining({ reasoningEffort: 'max' }) })));
    await screen.findByRole('alert');
    expect(onSaved).not.toHaveBeenCalled();
    expect(mocks.invokeStoreAiApiKey).not.toHaveBeenCalled();
    expect(mocks.invokeDeleteAiApiKey).not.toHaveBeenCalled();
  });

  it('uses the shared compact shell and grouped responsive form layout', () => {
    render(
      <ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={vi.fn()} />,
    );

    const dialog = screen.getByRole('dialog');
    const scrollArea = dialog.querySelector('[data-slot="provider-dialog-scroll-area"]');
    const providerControl = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    const inputs = dialog.querySelectorAll('[data-slot="input"]');
    const inputGroups = dialog.querySelectorAll('[data-slot="input-group"]');
    const fieldGroups = scrollArea?.querySelectorAll('[data-slot="field-group"]');
    expect(dialog).toHaveClass('h-[min(680px,calc(100vh-2rem))]', 'max-w-xl', 'gap-0', 'p-0');
    expect(dialog.querySelector('[data-slot="dialog-footer"]')).toHaveClass('px-4', 'pb-4', 'pt-3');
    expect(scrollArea).toHaveClass(
      'flex-1',
      'overflow-y-auto',
      'px-4',
      'py-3',
      'has-[+[data-slot=dialog-footer]]:pb-1',
      'gap-4',
      'native-scrollbar-default',
    );
    expect(scrollArea).not.toHaveClass('pr-1');
    expect(fieldGroups).toHaveLength(2);
    expect(dialog.querySelector('[data-slot="collapsible"]')).toBeNull();
    expect(screen.getByLabelText('settings.ai.baseUrl')).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'settings.ai.profile' })).toHaveAttribute(
      'placeholder',
      'settings.ai.chooseProviderFirst',
    );
    expect(screen.queryByText('settings.ai.modelsRequired')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.modelsCustomized')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.modelsInherited')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.provider', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.connectionDetails', { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.credentials', { exact: true })).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent('settings.ai.addProviderDescription');
    expect(dialog).not.toHaveTextContent('settings.ai.connectionDetailsHint');
    expect(dialog).not.toHaveTextContent('settings.ai.credentialsHint');
    expect(dialog).toHaveClass('[&_[data-slot=dialog-close]]:size-6');
    expect(screen.getByRole('button', { name: 'common.cancel' })).toHaveClass('h-8');
    expect(screen.getByRole('button', { name: 'common.save' })).toHaveClass('h-8');
    expect(screen.getByRole('button', { name: 'settings.ai.addModel' }).querySelector('svg')).toBeNull();
    const loadModelsButton = screen.getByRole('button', { name: 'settings.ai.loadModels' });
    expect(loadModelsButton.querySelectorAll('svg:not([data-slot="spinner"])')).toHaveLength(0);
    expect(loadModelsButton.querySelector(':scope > span > span:not([aria-hidden="true"]) svg')).toBeNull();
    expect(fieldGroups?.[0]).toHaveClass('gap-4');
    expect(fieldGroups?.[1]).toHaveClass('gap-3', '@min-[30rem]:grid', '@min-[30rem]:grid-cols-2');
    expect(providerControl).toHaveAttribute('data-slot', 'input-group-control');
    expect(inputGroups).toHaveLength(2);
    inputGroups.forEach((inputGroup) => {
      expect(inputGroup).toHaveClass(
        'h-9',
        'bg-transparent',
        'has-[[data-slot=input-group-control]:disabled]:bg-transparent',
      );
      expect(inputGroup).not.toHaveClass('has-[[data-slot=input-group-control]:disabled]:bg-input/50');
    });
    inputs.forEach((input) => {
      expect(input).toHaveClass('bg-transparent');
      expect(input).not.toHaveClass('bg-background');
    });
  });

  it('keeps the provider as a draft until every required field is complete and saved', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();
    const originalCount = useAiSettingsStore.getState().providers.length;
    render(
      <ProviderSetupDialog open onOpenChange={onOpenChange} onSaved={onSaved} />,
    );

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    const ollamaOption = await screen.findByRole('option', { name: /Ollama/ });
    expect(ollamaOption).toHaveClass('py-1.5', '[&>svg]:size-4!');
    expect(ollamaOption).not.toHaveClass('py-1');
    expect(within(ollamaOption).getByText('ai.local')).toHaveAttribute('data-variant', 'secondary');
    expect(within(ollamaOption).getByText('ai.local')).toHaveClass('ml-auto', 'border-transparent', 'bg-teal-500/12');
    await user.type(providerInput, 'DeepSeek');
    const deepSeekOption = await screen.findByRole('option', { name: /DeepSeek/ });
    const providerPopup = document.querySelector('[data-slot="combobox-content"]');
    expect(providerPopup).toHaveClass('min-w-[calc(var(--anchor-width)+--spacing(7))]');
    expect(deepSeekOption).toHaveClass('pr-1.5');
    expect(deepSeekOption).not.toHaveClass('pr-8');
    expect(within(deepSeekOption).getByText('ai.cloud')).toHaveAttribute('data-variant', 'secondary');
    expect(within(deepSeekOption).getByText('ai.cloud')).toHaveClass('ml-auto', 'border-transparent', 'bg-sky-500/12');
    await user.click(deepSeekOption);

    expect(useAiSettingsStore.getState().providers).toHaveLength(originalCount);
    expect(providerInput).toHaveValue('DeepSeek');
    const apiKeyInput = screen.getByLabelText(/settings\.ai\.apiKey/);
    const providerNameInput = screen.getByLabelText('settings.ai.providerName');
    expect(providerNameInput).toHaveValue('DeepSeek');
    const modelRow = screen.getByText('deepseek-flash');
    expect(apiKeyInput.compareDocumentPosition(modelRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(providerNameInput.compareDocumentPosition(modelRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const baseUrlInput = screen.getByLabelText('settings.ai.baseUrl');
    expect(baseUrlInput).toHaveValue('https://api.deepseek.com');
    expect(baseUrlInput.closest('[data-slot="field"]')).toHaveClass('@min-[30rem]:col-span-2');
    expect(modelRow).toBeVisible();
    const endpointLabel = 'settings.ai.requestEndpoint:https://api.deepseek.com/chat/completions';
    const endpointButton = screen.getByRole('button', { name: endpointLabel });
    expect(endpointButton).toHaveClass(
      'relative',
      'size-4',
      'p-0',
      'after:absolute',
      'after:-inset-1',
    );
    expect(endpointButton).not.toHaveClass('size-5');
    expect(screen.queryByText(endpointLabel)).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.protocolHint')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.modelHint')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.keyHint')).not.toBeInTheDocument();

    await user.hover(endpointButton);
    expect(await screen.findByText(endpointLabel)).toHaveAttribute('data-slot', 'tooltip-content');
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();

    await user.type(screen.getByLabelText(/settings\.ai\.apiKey/), 'secret-key');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(useAiSettingsStore.getState().providers).toHaveLength(originalCount + 1));
    const savedProviders = useAiSettingsStore.getState().providers;
    const saved = savedProviders[savedProviders.length - 1];
    expect(saved).toEqual(expect.objectContaining({
      name: 'DeepSeek',
      preset: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash',
    }));
    expect(saved).not.toHaveProperty('apiKey');
    expect(mocks.invokeStoreAiApiKey).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledWith(saved?.id);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('keeps custom providers on the preset API key policy without an extra switch', async () => {
    const user = userEvent.setup();
    render(
      <ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={vi.fn()} />,
    );

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    await user.type(providerInput, 'Custom Provider');
    await user.click(await screen.findByRole('option', { name: /Custom Provider/ }));

    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/settings\.ai\.apiKey/)).toBeEnabled();
  });

  it('discovers OpenRouter models into its initially empty catalog', async () => {
    mocks.invokeListAiModels.mockResolvedValue([{
      id: 'deepseek/deepseek-flash',
      name: 'DeepSeek Flash',
      contextWindow: 1_048_576,
      maxOutputTokens: 384_000,
    }]);
    const user = userEvent.setup();
    render(<ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={vi.fn()} />);

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    await user.type(providerInput, 'OpenRouter');
    await user.click(await screen.findByRole('option', { name: /OpenRouter/ }));
    await user.type(screen.getByLabelText(/settings\.ai\.apiKey/), 'router-key');

    expect(screen.getByLabelText('settings.ai.baseUrl')).toHaveValue('https://openrouter.ai/api/v1');
    expect(screen.getByText('settings.ai.modelsRequired')).toBeInTheDocument();
    expect(screen.queryByLabelText('settings.ai.modelIdNumber:1')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await waitFor(() => expect(mocks.invokeListAiModels).toHaveBeenCalledWith(expect.objectContaining({
      profile: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: '',
      apiKey: 'router-key',
    })));
    await user.click(screen.getByRole('checkbox', { name: /deepseek\/deepseek-flash/ }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.addSelectedModels' }));

    expect(screen.getByText('deepseek/deepseek-flash')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    expect(screen.getByLabelText('settings.ai.modelIdNumber:1'))
      .toHaveValue('deepseek/deepseek-flash');
    expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(1_048_576);
    expect(screen.getByLabelText('settings.ai.maxOutput')).toHaveValue(384_000);
  });

  it('does not call the retired provider-key command while editing a browser draft', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    mocks.invokeStoreAiApiKey.mockRejectedValueOnce(new Error('keychain unavailable'));
    render(
      <ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={onSaved} />,
    );

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    await user.type(providerInput, 'DeepSeek');
    await user.click(await screen.findByRole('option', { name: /DeepSeek/ }));
    await user.type(screen.getByLabelText(/settings\.ai\.apiKey/), 'secret-key');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(()=>expect(onSaved).toHaveBeenCalled());
    expect(mocks.invokeStoreAiApiKey).not.toHaveBeenCalled();
  });

  it('does not consult the retired provider-key command for an existing browser draft', async () => {
    const provider = useAiSettingsStore.getState().providers[1];
    mocks.invokeHasAiApiKey.mockResolvedValueOnce(true);
    render(
      <ProviderSetupDialog
        open
        provider={provider}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
    expect(mocks.invokeHasAiApiKey).not.toHaveBeenCalled();
    expect(mocks.invokeStoreAiApiKey).not.toHaveBeenCalled();
    expect(useAiSettingsStore.getState().providers[1]).not.toHaveProperty('apiKey');
  });

  it('reveals a stored route API key on demand and hides it from the input again', async () => {
    mocks.native = true;
    mocks.invokeGetAiRouteApiKey.mockResolvedValueOnce('sk-stored-secret');
    const provider = useAiSettingsStore.getState().providers[1];
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: provider.model },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'responses',
          baseUrl: provider.baseUrl,
          auth: { kind: 'keychain', reference: 'llm-versioned-secret' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          defaults: { routeId: provider.id, modelId: provider.model },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [] },
      status: 'ready',
    }, true);

    const user = userEvent.setup();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    const apiKeyInput = screen.getByLabelText(/settings\.ai\.apiKey/);
    expect(apiKeyInput).toHaveAttribute('type', 'password');
    expect(apiKeyInput).toHaveValue('');
    expect(apiKeyInput).toHaveAttribute('placeholder', '••••••••');
    expect(mocks.invokeGetAiRouteApiKey).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'settings.ai.showApiKey' }));

    await waitFor(() => expect(apiKeyInput).toHaveAttribute('type', 'text'));
    expect(apiKeyInput).toHaveValue('sk-stored-secret');
    expect(mocks.invokeGetAiRouteApiKey).toHaveBeenCalledOnce();
    expect(mocks.invokeGetAiRouteApiKey).toHaveBeenCalledWith(provider.id);

    await user.click(screen.getByRole('button', { name: 'settings.ai.hideApiKey' }));
    expect(apiKeyInput).toHaveAttribute('type', 'password');
    expect(apiKeyInput).toHaveValue('');

    await user.click(screen.getByRole('button', { name: 'settings.ai.showApiKey' }));
    expect(apiKeyInput).toHaveAttribute('type', 'text');
    expect(apiKeyInput).toHaveValue('sk-stored-secret');
    expect(mocks.invokeGetAiRouteApiKey).toHaveBeenCalledOnce();
  });

  it('loads models from the draft without creating a provider', async () => {
    const user = userEvent.setup();
    const originalCount = useAiSettingsStore.getState().providers.length;
    mocks.invokeListAiModels.mockResolvedValue([{ id: 'llama3.3' }, { id: 'qwen3' }]);
    render(
      <ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={vi.fn()} />,
    );

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    await user.type(providerInput, 'Ollama');
    await user.click(await screen.findByRole('option', { name: /Ollama/ }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));

    await waitFor(() => expect(mocks.invokeListAiModels).toHaveBeenCalledWith({
      id: 'provider-setup-draft',
      profile: 'ollama',
      kind: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3.8',
      requiresApiKey: false,
    }));
    expect(useAiSettingsStore.getState().providers).toHaveLength(originalCount);
    await user.click(screen.getByRole('button', { name: 'settings.ai.selectAll' }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.addSelectedModels' }));
    const feedback = await screen.findByRole('status');
    const dialog = screen.getByRole('dialog', { name: 'settings.ai.addProviderTitle' });
    const footer = dialog.querySelector<HTMLElement>('[data-slot="dialog-footer"]');
    const scrollArea = dialog.querySelector<HTMLElement>('[data-slot="provider-dialog-scroll-area"]');
    expect(feedback).toHaveTextContent('settings.ai.modelsLoaded:2');
    expect(feedback).not.toHaveTextContent('settings.ai.connectionSuccess:2');
    expect(feedback).toHaveClass('ml-auto', 'h-6', 'items-center', 'leading-none');
    expect(footer).toHaveClass('pt-3');
    expect(footer).toContainElement(feedback);
    expect(feedback.parentElement?.parentElement).toBe(footer);
    expect(feedback).not.toHaveClass('col-span-2');
    expect(scrollArea).not.toContainElement(feedback);

    const detailsButton = within(feedback as HTMLElement).getByRole('button', {
      name: /settings\.ai\.modelsLoaded:2: settings\.ai\.connectionSuccess:2/,
    });
    expect(detailsButton).toHaveClass('h-6', 'min-w-0', 'max-w-full');
    expect(detailsButton.querySelector('svg')).toBeNull();
    await user.hover(detailsButton);
    expect(await screen.findByText('settings.ai.connectionSuccess:2')).toHaveAttribute(
      'data-slot',
      'tooltip-content',
    );
  });

  it('shows a short text-only failure status and reveals the provider error on hover', async () => {
    const user = userEvent.setup();
    mocks.invokeListAiModels.mockRejectedValueOnce(new Error('provider rejected API key'));
    render(
      <ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={vi.fn()} />,
    );

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    await user.type(providerInput, 'Ollama');
    await user.click(await screen.findByRole('option', { name: /Ollama/ }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));

    const feedback = (await screen.findByText('settings.ai.connectionFailed')).closest('[role="alert"]');
    expect(feedback).not.toBeNull();
    expect(feedback).toHaveTextContent('settings.ai.connectionFailed');
    expect(feedback).not.toHaveTextContent('provider rejected API key');
    expect(feedback?.querySelector('svg')).toBeNull();

    const detailsButton = within(feedback as HTMLElement).getByRole('button', {
      name: 'settings.ai.connectionFailed: provider rejected API key',
    });
    await user.hover(detailsButton);
    await waitFor(() => expect(screen.getAllByText('provider rejected API key').some(
      (message) => message.getAttribute('data-slot') === 'tooltip-content',
    )).toBe(true));
  });

  it('ignores a model response after switching presets', async () => {
    const user = userEvent.setup();
    const pendingModels = deferred<import('@/lib/ai/provider-contract').DiscoveredModel[]>();
    mocks.invokeListAiModels.mockReturnValueOnce(pendingModels.promise);
    render(
      <ProviderSetupDialog open onOpenChange={vi.fn()} onSaved={vi.fn()} />,
    );

    const providerInput = screen.getByRole('combobox', { name: 'settings.ai.chooseProvider' });
    await user.click(providerInput);
    await user.type(providerInput, 'Ollama');
    await user.click(await screen.findByRole('option', { name: /Ollama/ }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await waitFor(() => expect(mocks.invokeListAiModels).toHaveBeenCalledTimes(1));

    await user.click(providerInput);
    await user.clear(providerInput);
    await user.type(providerInput, 'DeepSeek');
    await user.click(await screen.findByRole('option', { name: /DeepSeek/ }));
    await act(async () => {
      pendingModels.resolve([{ id: 'stale-ollama-model' }]);
      await pendingModels.promise;
    });

    expect(screen.getByText('deepseek-flash')).toBeVisible();
    expect(screen.queryByText('settings.ai.connectionSuccess:1')).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'stale-ollama-model' })).not.toBeInTheDocument();
  });

  it('ignores a model response from before the dialog was closed and reopened', async () => {
    const user = userEvent.setup();
    const pendingModels = deferred<import('@/lib/ai/provider-contract').DiscoveredModel[]>();
    mocks.invokeListAiModels.mockReturnValueOnce(pendingModels.promise);
    const provider = { ...useAiSettingsStore.getState().providers[0], model: '' };
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();
    const { rerender } = render(
      <ProviderSetupDialog
        open
        provider={provider}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await waitFor(() => expect(mocks.invokeListAiModels).toHaveBeenCalledTimes(1));
    rerender(
      <ProviderSetupDialog
        open={false}
        provider={provider}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );
    rerender(
      <ProviderSetupDialog
        open
        provider={provider}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );
    await act(async () => {
      pendingModels.resolve([{ id: 'stale-model' }]);
      await pendingModels.promise;
    });

    expect(screen.queryByLabelText('settings.ai.modelIdNumber:1')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.connectionSuccess:1')).not.toBeInTheDocument();
  });

  it('ignores a model response after changing the provider being edited', async () => {
    const user = userEvent.setup();
    const pendingModels = deferred<import('@/lib/ai/provider-contract').DiscoveredModel[]>();
    mocks.invokeListAiModels.mockReturnValueOnce(pendingModels.promise);
    const [firstProvider, secondProvider] = useAiSettingsStore.getState().providers;
    const providerA = { ...firstProvider, model: '' };
    const providerB = { ...secondProvider, model: '' };
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();
    const { rerender } = render(
      <ProviderSetupDialog
        open
        provider={providerA}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await waitFor(() => expect(mocks.invokeListAiModels).toHaveBeenCalledTimes(1));
    rerender(
      <ProviderSetupDialog
        open
        provider={providerB}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );
    await act(async () => {
      pendingModels.resolve([{ id: 'provider-a-model' }]);
      await pendingModels.promise;
    });

    expect(screen.getByLabelText('settings.ai.providerName')).toHaveValue(providerB.name);
    expect(screen.getByLabelText('settings.ai.baseUrl')).toHaveValue(providerB.baseUrl);
    expect(screen.queryByLabelText('settings.ai.modelIdNumber:1')).not.toBeInTheDocument();
    expect(screen.queryByText('settings.ai.connectionSuccess:1')).not.toBeInTheDocument();
  });

  it('cancels without creating a provider', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const originalProviders = useAiSettingsStore.getState().providers;
    render(
      <ProviderSetupDialog open onOpenChange={onOpenChange} onSaved={vi.fn()} />,
    );

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'common.cancel' }));

    expect(useAiSettingsStore.getState().providers).toEqual(originalProviders);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('edits an existing provider without creating another profile', async () => {
    const user = userEvent.setup();
    const provider = useAiSettingsStore.getState().providers[0];
    useAiSettingsStore.setState({ providers: [provider], defaultProviderId: provider.id });
    const onSaved = vi.fn();
    render(
      <ProviderSetupDialog
        open
        provider={provider}
        onOpenChange={vi.fn()}
        onSaved={onSaved}
      />,
    );

    expect(screen.getByText('settings.ai.editProviderTitle')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'settings.ai.chooseProvider' })).not.toBeInTheDocument();
    await user.clear(screen.getByLabelText('settings.ai.providerName'));
    await user.type(screen.getByLabelText('settings.ai.providerName'), 'Renamed provider');
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    await user.clear(screen.getByLabelText('settings.ai.modelIdNumber:1'));
    await user.type(screen.getByLabelText('settings.ai.modelIdNumber:1'), 'qwen3.8:27b');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(useAiSettingsStore.getState().providers).toHaveLength(1));
    expect(useAiSettingsStore.getState().providers[0]).toEqual(expect.objectContaining({
      id: provider.id,
      name: 'Renamed provider',
      model: 'qwen3.8:27b',
    }));
    expect(onSaved).toHaveBeenCalledWith(provider.id);
  });

  it('persists a model display name and edited capacities', async () => {
    const user = userEvent.setup();
    const provider = useAiSettingsStore.getState().providers[0];
    useAiSettingsStore.setState({ providers: [provider], defaultProviderId: provider.id });
    render(
      <ProviderSetupDialog
        open
        provider={provider}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    await user.type(screen.getByLabelText('settings.ai.modelNameNumber:1'), 'Local Qwen');
    const contextInput = screen.getByLabelText('settings.ai.contextWindow');
    const maxOutputInput = screen.getByLabelText('settings.ai.maxOutput');
    await waitFor(() => expect(contextInput).toHaveValue(131_072));
    await user.clear(contextInput);
    await user.type(contextInput, '64000');
    await user.clear(maxOutputInput);
    await user.type(maxOutputInput, '8000');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(useAiSettingsStore.getState().providers[0]?.modelDefinition)
      .toEqual(expect.objectContaining({
        displayName: 'Local Qwen',
        contextWindow: 64_000,
        maxOutputTokens: 8_000,
      })));
  });

  it('materializes a conservative definition when saving an uncatalogued model', async () => {
    mocks.native = true;
    const provider = {
      id: 'deepseek-route',
      preset: 'deepseek' as const,
      profile: 'deepseek' as const,
      name: 'DeepSeek',
      kind: 'openAiCompatible' as const,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-preview',
      requiresApiKey: false,
    };
    const fallback = {
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      toolCalling: 'unknown' as const,
      textInput: 'supported' as const,
      imageInput: 'unsupported' as const,
      reasoning: [],
      compat: {
        protocol: 'openAiCompatible' as const,
        cumulativeStream: false,
        supportsStreamUsage: true,
        nativeReasoning: true,
        splitReasoning: false,
        replayReasoningContent: true,
        thinkTagFallback: false,
        parallelToolCalls: false,
        strictSchema: false,
        preservesReasoningAcrossTurns: true,
        reasoningEncoding: 'none' as const,
        clearThinking: false,
        defaultThinking: false,
      },
    };
    mocks.resolveModel.mockImplementation(async (command, args) => {
      if (command === 'ai_model_declaration_template') return fallback;
      return (await import('@/tests/llm-resolver-fixture')).fixtureResolve(command, args);
    });
    const routeSave = vi.fn().mockResolvedValue(undefined);
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: provider.model },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'chat-completions',
          baseUrl: provider.baseUrl,
          auth: { kind: 'none' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          models: {},
          defaults: { routeId: provider.id, modelId: provider.model },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [] },
      status: 'ready',
      save: routeSave,
    }, true);

    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('settings.ai.unknownModelDescription')).toBeVisible();
    await userEvent.setup().click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(routeSave).toHaveBeenCalledTimes(1));
    expect(routeSave.mock.calls[0][0][0]).toEqual(expect.objectContaining({
      presetId: 'deepseek',
      models: { 'deepseek-preview': fallback },
    }));
  });

  it('removes a model in the draft and saves the remaining model as the route default', async () => {
    mocks.native = true;
    const baseProvider = useAiSettingsStore.getState().providers[0];
    const first = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider: baseProvider },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    const second = { ...first, modelId: 'qwen3.8:27b' };
    const provider = {
      ...baseProvider,
      model: second.modelId,
      reasoningEffort: 'high',
      modelDefinition: {
        contextWindow: second.contextWindow,
        maxOutputTokens: second.maxOutputTokens,
        toolCalling: second.toolCalling,
        textInput: second.textInput,
        imageInput: second.imageInput,
        reasoning: second.reasoning,
        compat: second.compat,
        vision: second.vision,
      },
    };
    const routeSave = vi.fn().mockResolvedValue(undefined);
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: second.modelId },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'ollama',
          baseUrl: provider.baseUrl,
          auth: { kind: 'none' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          models: {
            [first.modelId]: {
              contextWindow: first.contextWindow,
              maxOutputTokens: first.maxOutputTokens,
              toolCalling: first.toolCalling,
              textInput: first.textInput,
              imageInput: first.imageInput,
              reasoning: first.reasoning,
              compat: first.compat,
              vision: first.vision,
            },
            [second.modelId]: provider.modelDefinition!,
          },
          defaults: { routeId: provider.id, modelId: second.modelId },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [first, second] },
      status: 'ready',
      save: routeSave,
    }, true);

    const user = userEvent.setup();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'settings.ai.removeModelNumber:2' }));
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(routeSave).toHaveBeenCalledTimes(1));
    const [routes, defaultSelection] = routeSave.mock.calls[0];
    expect(Object.keys(routes[0].models)).toEqual([first.modelId]);
    expect(routes[0].defaults).toEqual({ routeId: provider.id, modelId: first.modelId });
    expect(defaultSelection).toEqual({ routeId: provider.id, modelId: first.modelId });
  });

  it('preserves modelOverrides when saving provider fields without editing the catalog', async () => {
    mocks.native = true;
    const provider = useAiSettingsStore.getState().providers[0];
    const resolved = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    const override = {
      displayName: 'Local Qwen',
      contextWindow: resolved.contextWindow / 2,
      maxOutputTokens: resolved.maxOutputTokens,
      toolCalling: resolved.toolCalling,
      textInput: resolved.textInput,
      imageInput: resolved.imageInput,
      reasoning: resolved.reasoning,
      compat: resolved.compat,
      vision: resolved.vision,
    };
    const routeSave = vi.fn().mockResolvedValue(undefined);
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: provider.model },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'ollama',
          baseUrl: provider.baseUrl,
          auth: { kind: 'none' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          modelOverrides: { [provider.model]: override },
          defaults: { routeId: provider.id, modelId: provider.model },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [{ ...resolved, ...override }] },
      status: 'ready',
      save: routeSave,
    }, true);

    const user = userEvent.setup();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    await user.clear(screen.getByLabelText('settings.ai.providerName'));
    await user.type(screen.getByLabelText('settings.ai.providerName'), 'Renamed Ollama');
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(routeSave).toHaveBeenCalledTimes(1));
    expect(routeSave.mock.calls[0][0][0]).toEqual(expect.objectContaining({
      displayName: 'Renamed Ollama',
      models: undefined,
      modelOverrides: { [provider.model]: override },
    }));
  });

  it('re-resolves explicit model definitions after changing the provider profile', async () => {
    mocks.native = true;
    const provider = { ...useAiSettingsStore.getState().providers[0], model: 'qwen3.8' };
    const resolved = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    const qwenFallback = {
      contextWindow: 131_072,
      maxOutputTokens: 16_384,
      toolCalling: 'unknown' as const,
      textInput: 'supported' as const,
      imageInput: 'unsupported' as const,
      reasoning: [],
      compat: {
        protocol: 'openAiCompatible' as const,
        cumulativeStream: false,
        supportsStreamUsage: true,
        nativeReasoning: true,
        splitReasoning: false,
        replayReasoningContent: true,
        thinkTagFallback: false,
        parallelToolCalls: false,
        strictSchema: false,
        preservesReasoningAcrossTurns: false,
        reasoningEncoding: 'none' as const,
        clearThinking: false,
        defaultThinking: false,
      },
    };
    mocks.resolveModel.mockImplementation(async (command, args) => {
      if (command === 'ai_model_declaration_template') return qwenFallback;
      return (await import('@/tests/llm-resolver-fixture')).fixtureResolve(command, args);
    });
    const routeSave = vi.fn().mockResolvedValue(undefined);
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: provider.model },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'ollama',
          baseUrl: provider.baseUrl,
          auth: { kind: 'none' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          models: { [provider.model]: provider.modelDefinition ?? resolved },
          defaults: { routeId: provider.id, modelId: provider.model },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [resolved] },
      status: 'ready',
      save: routeSave,
    }, true);

    const user = userEvent.setup();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    expect(screen.getByLabelText('settings.ai.contextWindow')).toBeVisible();
    const profileCombobox = screen.getByRole('combobox', { name: 'settings.ai.profile' });
    expect(profileCombobox).toHaveAttribute('placeholder', 'settings.ai.profilePlaceholder');
    await user.click(profileCombobox);
    await user.click(await screen.findByRole('option', { name: 'settings.ai.profileName.qwen' }));
    expect(screen.queryByLabelText('settings.ai.contextWindow')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(routeSave).toHaveBeenCalledTimes(1));
    const saved = routeSave.mock.calls[0][0][0];
    expect(saved.adapterId).toBe('chat-completions');
    expect(saved.models[provider.model].compat.protocol).toBe('openAiCompatible');
    expect(saved.models[provider.model].compat.protocol).not.toBe(resolved.compat.protocol);
  });

  it('ignores a stale catalog lookup result after the edited provider changes', async () => {
    const pendingCatalogLookup = deferred<import('@/lib/ai/provider-contract').ResolvedModel>();
    const [providerA, providerB] = useAiSettingsStore.getState().providers;
    mocks.resolveModel.mockImplementation(async (command, args) => {
      const target = (args as { provider?: { profile?: string } } | undefined)?.provider;
      if (command === 'ai_resolve_model' && target?.profile === providerA.profile) {
        return pendingCatalogLookup.promise;
      }
      return (await import('@/tests/llm-resolver-fixture')).fixtureResolve(command, args);
    });
    const onOpenChange = vi.fn();
    const onSaved = vi.fn();
    const { rerender } = render(
      <ProviderSetupDialog
        open
        provider={providerA}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );

    rerender(
      <ProviderSetupDialog
        open
        provider={providerB}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />,
    );
    const resolvedA = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider: providerA },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    await act(async () => {
      pendingCatalogLookup.resolve({
        ...resolvedA,
        modelId: providerB.model,
        displayName: 'Stale catalog lookup',
        contextWindow: 12_345,
        maxOutputTokens: 1_234,
      });
      await pendingCatalogLookup.promise;
    });

    const resolvedB = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider: providerB },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    await waitFor(() => expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(resolvedB.contextWindow));
    expect(screen.getByLabelText('settings.ai.modelNameNumber:1')).toHaveValue('');
  });

  it('auto-resolves built-in model limits when adding a preset and allows resetting a saved override back to baseline', async () => {
    mocks.native = true;
    const provider = useAiSettingsStore.getState().providers[0];
    const resolved = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    const override = {
      contextWindow: 65_536,
      maxOutputTokens: resolved.maxOutputTokens,
      toolCalling: resolved.toolCalling,
      textInput: resolved.textInput,
      imageInput: resolved.imageInput,
      reasoning: resolved.reasoning,
      compat: resolved.compat,
      vision: resolved.vision,
    };
    const routeSave = vi.fn().mockResolvedValue(undefined);
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: provider.model },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'ollama',
          baseUrl: provider.baseUrl,
          auth: { kind: 'none' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          modelOverrides: { [provider.model]: override },
          defaults: { routeId: provider.id, modelId: provider.model },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [{ ...resolved, ...override }] },
      status: 'ready',
      save: routeSave,
    }, true);

    const user = userEvent.setup();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);

    expect(screen.getByText('settings.ai.modelSpecOverridden')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    const resetButton = await screen.findByRole('button', { name: 'settings.ai.resetSingleModel' });
    await user.click(resetButton);
    expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(resolved.contextWindow);
    expect(screen.queryByText('settings.ai.modelSpecOverridden')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(routeSave).toHaveBeenCalledTimes(1));
    expect(routeSave.mock.calls[0][0][0]).toEqual(expect.objectContaining({
      models: undefined,
      modelOverrides: undefined,
    }));
  });

  it('keeps RouteStore as the sole persisted state when a native save fails', async () => {
    mocks.native=true;
    const provider=useAiSettingsStore.getState().providers[0];
    const resolved=await (await import('@/tests/llm-resolver-fixture')).fixtureResolve('ai_resolve_model',{provider}) as import('@/lib/ai/provider-contract').ResolvedModel;
    const routeSave=vi.fn().mockRejectedValue(new Error('REVISION_CONFLICT'));
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot:{schemaVersion:1,revision:3,defaultSelection:{routeId:provider.id,modelId:provider.model},routes:[{
        id:provider.id,revision:2,displayName:provider.name,adapterId:provider.kind==='ollama'?'ollama':'chat-completions',baseUrl:provider.baseUrl,auth:{kind:'none'},replayDomainId:'domain',presetId:provider.profile,
        models:{[provider.model]:{contextWindow:resolved.contextWindow,maxOutputTokens:resolved.maxOutputTokens,toolCalling:resolved.toolCalling,textInput:resolved.textInput,imageInput:resolved.imageInput,reasoning:resolved.reasoning,compat:resolved.compat,vision:resolved.vision}},
        defaults:{routeId:provider.id,modelId:provider.model},retryPolicy:provider.retryPolicy!,timeouts:{requestHeadersMs:30000,firstByteMs:30000,streamIdleMs:300000},
      }]},
      modelsByRoute:{[provider.id]:[resolved]},status:'ready',save:routeSave,
    },true);
    const before=structuredClone(useAiSettingsStore.getState().providers);
    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()}/>);
    await userEvent.setup().click(screen.getByRole('button',{name:'common.save'}));
    await waitFor(()=>expect(routeSave).toHaveBeenCalledTimes(1));
    expect(routeSave.mock.calls[0][0][0].retryPolicy).toEqual(DEFAULT_RETRY_POLICY);
    expect(useAiSettingsStore.getState().providers).toEqual(before);
    expect(mocks.invokeSavePreferences).not.toHaveBeenCalled();
    const feedback=await screen.findByRole('alert');
    expect(feedback).toHaveTextContent('settings.ai.saveFailed');
    expect(within(feedback).getByRole('button',{name:/REVISION_CONFLICT/})).toBeVisible();
  });

  it('does not dismiss on backdrop click while editing a provider and still allows Escape', () => {
    const provider = useAiSettingsStore.getState().providers[0];
    const onOpenChange = vi.fn();
    render(<ProviderSetupDialog open provider={provider} onOpenChange={onOpenChange} onSaved={vi.fn()} />);

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);

    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('saves user-enabled image input with a valid default vision budget for custom models', async () => {
    const user = userEvent.setup();
    const provider = {
      id: 'custom-minimax-gateway',
      preset: 'custom' as const,
      profile: 'generic' as const,
      name: 'Gateway',
      kind: 'openAiCompatible' as const,
      baseUrl: 'https://gateway.example.com/v1',
      model: 'MiniMax/MiniMax-M4',
      requiresApiKey: false,
    };
    useAiSettingsStore.setState({ providers: [provider], defaultProviderId: provider.id });
    const fallbackDefinition = {
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      toolCalling: 'unknown' as const,
      textInput: 'supported' as const,
      imageInput: 'unsupported' as const,
      reasoning: [],
      compat: {
        protocol: 'openAiCompatible' as const,
        cumulativeStream: false,
        supportsStreamUsage: true,
        nativeReasoning: false,
        splitReasoning: false,
        replayReasoningContent: false,
        thinkTagFallback: false,
        parallelToolCalls: true,
        strictSchema: false,
        preservesReasoningAcrossTurns: false,
        reasoningEncoding: 'none' as const,
        clearThinking: false,
        defaultThinking: false,
      },
    };
    mocks.resolveModel.mockImplementation(async (command: string) => {
      if (command === 'ai_resolve_model') throw new Error('UNKNOWN_MODEL: declare capacities and capabilities for generic/MiniMax/MiniMax-M4');
      if (command === 'ai_model_declaration_template') return fallbackDefinition;
      return undefined;
    });

    render(<ProviderSetupDialog open provider={provider} onOpenChange={vi.fn()} onSaved={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    const imageSwitch = screen.getByRole('switch', { name: 'settings.ai.imageSupport' });
    expect(imageSwitch).not.toBeChecked();
    await user.click(imageSwitch);
    expect(imageSwitch).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      const saved = useAiSettingsStore.getState().providers.find((item) => item.id === provider.id);
      expect(saved?.modelDefinition?.imageInput).toBe('supported');
      expect(saved?.modelDefinition?.vision).toEqual({
        maxRequestImages: 20,
        maxRequestImageBytes: 20 * 1024 * 1024,
        reservedTokensPerImage: 4_096,
        imageTokenBudgetPolicy: expect.any(String),
      });
    });
  });

  it('synthesizes profile-aware vision budgets on enable and clears vision on disable in modelDefinitionForSave', () => {
    const baseDefinition = {
      contextWindow: 2_048,
      maxOutputTokens: 512,
      toolCalling: 'supported' as const,
      textInput: 'supported' as const,
      imageInput: 'unsupported' as const,
      reasoning: [],
      compat: {
        protocol: 'openAiCompatible' as const,
        cumulativeStream: false,
        supportsStreamUsage: true,
        nativeReasoning: false,
        splitReasoning: false,
        replayReasoningContent: false,
        thinkTagFallback: false,
        parallelToolCalls: true,
        strictSchema: false,
        preservesReasoningAcrossTurns: false,
        reasoningEncoding: 'none' as const,
        clearThinking: false,
        defaultThinking: false,
      },
    };

    const enabledMinimax = modelDefinitionForSave(
      { id: 'MiniMax/MiniMax-M4', imageInput: 'supported' },
      baseDefinition,
      'minimax',
    );
    expect(enabledMinimax.imageInput).toBe('supported');
    expect(enabledMinimax.vision).toEqual({
      maxRequestImages: 20,
      maxRequestImageBytes: 10 * 1024 * 1024,
      reservedTokensPerImage: 2_048,
      imageTokenBudgetPolicy: expect.any(String),
    });

    const disabled = modelDefinitionForSave(
      { id: 'MiniMax/MiniMax-M4', imageInput: 'unsupported' },
      enabledMinimax,
      'minimax',
    );
    expect(disabled.imageInput).toBe('unsupported');
    expect(disabled.vision).toBeUndefined();

    const clampedExisting = modelDefinitionForSave(
      { id: 'MiniMax-M4', contextWindow: 1_500 },
      {
        ...baseDefinition,
        contextWindow: 128_000,
        imageInput: 'supported',
        vision: {
          maxRequestImages: 20,
          maxRequestImageBytes: 10 * 1024 * 1024,
          reservedTokensPerImage: 4_096,
          imageTokenBudgetPolicy: 'builtin',
        },
      },
      'minimax',
    );
    expect(clampedExisting.vision?.reservedTokensPerImage).toBe(1_500);
    expect(clampedExisting.vision?.maxRequestImageBytes).toBe(10 * 1024 * 1024);
  });

  it('shows image input enabled before saving when adding a built-in vision preset', async () => {
    const user = userEvent.setup();
    render(
      <ProviderSetupDialog
        open
        initialDraft={{ preset: 'minimax' }}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: 'settings.ai.imageSupport' })).toBeChecked();
    });
  });
});

describe('buildProviderRequestEndpoint', () => {
  it('matches the backend endpoint normalization for cloud and local providers', () => {
    expect(buildProviderRequestEndpoint(
      'https://api.deepseek.com',
      'openAiCompatible',
    )).toBe('https://api.deepseek.com/chat/completions');
    expect(buildProviderRequestEndpoint(
      'https://ark.cn-beijing.volces.com/api/v3',
      'openAiCompatible',
    )).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    expect(buildProviderRequestEndpoint(
      'https://ark.cn-beijing.volces.com/api/coding/v3',
      'openAiCompatible',
    )).toBe('https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions');
    expect(buildProviderRequestEndpoint(
      'https://ark.cn-beijing.volces.com',
      'openAiCompatible',
    )).toBe('https://ark.cn-beijing.volces.com/api/v3/chat/completions');
    expect(buildProviderRequestEndpoint(
      'https://api.minimaxi.com/v1/chat/completions',
      'openAiCompatible',
    )).toBe('https://api.minimaxi.com/v1/chat/completions');
    expect(buildProviderRequestEndpoint(
      'http://127.0.0.1:11434',
      'ollama',
    )).toBe('http://127.0.0.1:11434/api/chat');
    for (const baseUrl of [
      'https://api.anthropic.com',
      'https://api.anthropic.com/v1',
      'https://api.anthropic.com/v1/messages',
    ]) {
      expect(buildProviderRequestEndpoint(baseUrl, 'anthropicMessages'))
        .toBe('https://api.anthropic.com/v1/messages');
    }
  });

  it.each([
    'http://example.com/v1',
    'https://user@example.com/v1',
    'https://user:password@example.com/v1',
    'ftp://example.com/v1',
    'file:///tmp/provider',
  ])('rejects backend-invalid provider URL %s', (baseUrl) => {
    expect(buildProviderRequestEndpoint(baseUrl, 'openAiCompatible')).toBeUndefined();
  });

  it.each([
    ['http://localhost:11434', 'http://localhost:11434/api/chat'],
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434/api/chat'],
    ['http://[::1]:11434', 'http://[::1]:11434/api/chat'],
  ])('keeps backend-approved loopback HTTP URL %s', (baseUrl, endpoint) => {
    expect(buildProviderRequestEndpoint(baseUrl, 'ollama')).toBe(endpoint);
  });

  it('prefills an AI-proposed provider route draft for explicit user review without saving automatically', () => {
    const onSaved = vi.fn();
    render(
      <ProviderSetupDialog
        open
        initialDraft={{
          preset: 'volcengine',
          name: '火山引擎 豆包',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          model: 'doubao-seed-2-2-turbo-261215',
        }}
        onOpenChange={vi.fn()}
        onSaved={onSaved}
      />,
    );

    expect(screen.getByLabelText('settings.ai.providerName')).toHaveValue('火山引擎 豆包');
    expect(screen.getByLabelText('settings.ai.baseUrl')).toHaveValue('https://ark.cn-beijing.volces.com/api/v3');
    expect(screen.getByText('doubao-seed-2-2-turbo-261215')).toBeVisible();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeDisabled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('keeps inherited catalog mode when proposing another built-in model for a new preset', () => {
    render(
      <ProviderSetupDialog
        open
        initialDraft={{
          preset: 'anthropic',
          model: 'claude-opus-5-5',
        }}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(screen.getByText('claude-opus-5-5')).toBeVisible();
    expect(screen.getByText('settings.ai.modelsInherited')).toBeVisible();
  });

  it('clears stale reasoningEffort when an edit proposal changes the provider model', async () => {
    const user = userEvent.setup();
    const provider = {
      id: 'openai-edit',
      preset: 'openai' as const,
      profile: 'openai' as const,
      name: 'OpenAI',
      kind: 'openAi' as const,
      baseUrl: 'https://api.openai.com',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'none',
      requiresApiKey: false,
    };
    useAiSettingsStore.setState({ providers: [provider], defaultProviderId: provider.id });

    render(
      <ProviderSetupDialog
        open
        provider={provider}
        initialDraft={{
          routeId: provider.id,
          model: 'gpt-6.3-astra',
        }}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => {
      const saved = useAiSettingsStore.getState().providers.find((item) => item.id === provider.id);
      expect(saved?.model).toBe('gpt-6.3-astra');
      expect(saved?.reasoningEffort).toBeUndefined();
    });
  });

  it('saves single-model capacity edits on an inherited route into modelOverrides instead of freezing explicit models', async () => {
    mocks.native = true;
    const provider = useAiSettingsStore.getState().providers[0];
    const resolved = await (await import('@/tests/llm-resolver-fixture')).fixtureResolve(
      'ai_resolve_model',
      { provider },
    ) as import('@/lib/ai/provider-contract').ResolvedModel;
    const routeSave = vi.fn().mockResolvedValue(undefined);
    useLlmRoutesStore.setState({
      ...initialRoutesState,
      snapshot: {
        schemaVersion: 1,
        revision: 3,
        defaultSelection: { routeId: provider.id, modelId: provider.model },
        routes: [{
          id: provider.id,
          revision: 2,
          displayName: provider.name,
          adapterId: 'ollama',
          baseUrl: provider.baseUrl,
          auth: { kind: 'none' },
          replayDomainId: 'domain',
          presetId: provider.profile,
          defaults: { routeId: provider.id, modelId: provider.model },
          retryPolicy: { ...DEFAULT_RETRY_POLICY },
          timeouts: { requestHeadersMs: 30_000, firstByteMs: 30_000, streamIdleMs: 300_000 },
        }],
      },
      modelsByRoute: { [provider.id]: [resolved] },
      status: 'ready',
      save: routeSave,
    }, true);

    const user = userEvent.setup();
    render(
      <ProviderSetupDialog
        open
        provider={provider}
        initialDraft={{
          routeId: provider.id,
          models: [{ id: provider.model, contextWindow: 1_048_576 }],
        }}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    // Target model from initialDraft.models should auto-expand.
    expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(1_048_576);
    await user.click(screen.getByRole('button', { name: 'common.save' }));

    await waitFor(() => expect(routeSave).toHaveBeenCalledTimes(1));
    expect(routeSave.mock.calls[0][0][0]).toEqual(expect.objectContaining({
      models: undefined,
      modelOverrides: expect.objectContaining({
        [provider.model]: expect.objectContaining({
          contextWindow: 1_048_576,
        }),
      }),
    }));
  });
});
