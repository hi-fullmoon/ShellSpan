import { invoke } from '@tauri-apps/api/core';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  EyeIcon,
  EyeOffIcon,
  InfoIcon,
  ServerIcon,
} from 'lucide-react';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { DEFAULT_RETRY_POLICY } from '@/lib/ai/retry-policy';
import { Button } from '@/components/ui/button';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@/components/ui/combobox';
import { Dialog } from '@/components/ui/dialog';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { Separator } from '@/components/ui/separator';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import {
  invokeGetAiRouteApiKey,
  invokeAiSetupModelDefinition,
  invokeListAiModels,
  invokeTestAiConnection,
  isTauriRuntime,
} from '@/lib/ipc/tauri';
import type { LocaleKey } from '@/locales';
import {
  AI_PROVIDER_PRESETS,
  type AiProviderPresetDefinition,
  isBundledCatalogModel,
  useAiSettingsStore,
} from '@/stores/aiSettingsStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import type {
  AiConnectionTestResult,
  AiProviderConnectionConfig,
  AiProviderKind,
  AiProviderPreset,
  AiProviderProfile,
} from '@/types/ai';
import type { AiProviderRouteDraft } from '@/types/agent-app-action';
import {
  AnthropicBrandIcon,
  DeepSeekBrandIcon,
  GlmBrandIcon,
  KimiBrandIcon,
  MiniMaxBrandIcon,
  OllamaBrandIcon,
  OpenAiBrandIcon,
  OpenRouterBrandIcon,
  QwenBrandIcon,
  VolcengineBrandIcon,
} from './provider-brand-icons';

import { PROVIDER_PROFILE_IDS, modelDefinitionOf, resolveProviderProfile, useResolvedModel, profileProtocol, type DiscoveredModel, type ModelDefinition, type ProviderProfileId, type VisionBudget } from '@/lib/ai/provider-contract';
import {
  ProviderModelCatalogEditor,
  type ProviderModelDraft,
  validateProviderModels,
} from './provider-model-catalog-editor';

type ProviderDraft = Omit<AiProviderProfile, 'id'> & { apiKey?: string };
type ModelCatalogMode = 'inherited' | 'overrides' | 'explicit';

interface ProviderSetupDialogProps {
  open: boolean;
  provider?: AiProviderProfile;
  initialDraft?: AiProviderRouteDraft;
  onOpenChange: (open: boolean) => void;
  onSaved: (providerId: string) => void;
  onDelete?: () => void;
}

type Feedback = {
  kind: 'error' | 'success';
  message: string;
  labelKey?: LocaleKey;
  label?: string;
};

const PRESET_OPTIONS = [...AI_PROVIDER_PRESETS];

const PRESET_ICONS: Record<AiProviderPreset, React.ComponentType<React.SVGProps<SVGSVGElement>>> = {
  ollama: OllamaBrandIcon,
  openai: OpenAiBrandIcon,
  anthropic: AnthropicBrandIcon,
  deepseek: DeepSeekBrandIcon,
  minimax: MiniMaxBrandIcon,
  kimi: KimiBrandIcon,
  qwen: QwenBrandIcon,
  glm: GlmBrandIcon,
  volcengine: VolcengineBrandIcon,
  openrouter: OpenRouterBrandIcon,
  custom: ServerIcon,
};

const PROFILE_ICONS: Record<
  (typeof PROVIDER_PROFILE_IDS)[number],
  React.ComponentType<React.SVGProps<SVGSVGElement>>
> = {
  openai: OpenAiBrandIcon,
  anthropic: AnthropicBrandIcon,
  ollama: OllamaBrandIcon,
  deepseek: DeepSeekBrandIcon,
  minimax: MiniMaxBrandIcon,
  qwen: QwenBrandIcon,
  glm: GlmBrandIcon,
  kimi: KimiBrandIcon,
  volcengine: VolcengineBrandIcon,
  openrouter: OpenRouterBrandIcon,
  generic: ServerIcon,
};

const PROTOCOL_LABEL_KEYS: Record<AiProviderKind, LocaleKey> = {
  ollama: 'settings.ai.protocol.ollama',
  openAi: 'settings.ai.protocol.openAi',
  openAiCompatible: 'settings.ai.protocol.openAiCompatible',
  anthropicMessages: 'settings.ai.protocol.anthropicMessages',
};

const ENDPOINT_SUFFIXES = [
  '/chat/completions',
  '/responses',
  '/models',
  '/api/chat',
  '/api/tags',
  '/api/show',
  '/messages',
] as const;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const SYSTEM_INPUT_CLASS = 'bg-transparent';
const SYSTEM_INPUT_GROUP_CLASS =
  'h-9 bg-transparent has-[[data-slot=input-group-control]:disabled]:bg-transparent dark:bg-transparent dark:has-[[data-slot=input-group-control]:disabled]:bg-transparent';

function parseProviderBaseUrl(baseUrl: string): URL | undefined {
  try {
    const url = new URL(baseUrl.trim());
    if (url.username || url.password) return undefined;
    if (url.protocol === 'https:') return url;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(hostname)) return url;
    return undefined;
  } catch {
    return undefined;
  }
}

export function buildProviderRequestEndpoint(
  baseUrl: string,
  kind: AiProviderKind,
): string | undefined {
  const url = parseProviderBaseUrl(baseUrl);
  if (!url) return undefined;
  let basePath = url.pathname.replace(/\/$/, '');
  let hadEndpoint = false;
  for (const suffix of ENDPOINT_SUFFIXES) {
    if (basePath.endsWith(suffix)) {
      basePath = basePath.slice(0, -suffix.length);
      hadEndpoint = true;
      break;
    }
  }
  if (kind === 'openAiCompatible' && url.hostname === 'api.deepseek.com') {
    if (basePath === '/v1') basePath = '';
  } else if (kind === 'openAiCompatible' && url.hostname === 'open.bigmodel.cn') {
    if (!basePath || basePath === '/v1') basePath = '/api/paas/v4';
  } else if (
    kind === 'openAiCompatible'
    && (url.hostname === 'volces.com' || url.hostname.endsWith('.volces.com'))
  ) {
    if (!basePath || basePath === '/v1') basePath = '/api/v3';
  } else if (!hadEndpoint && kind !== 'ollama' && !basePath.endsWith('/v1')) {
    basePath = `${basePath.replace(/\/$/, '')}/v1`;
  }
  const requestPath = kind === 'ollama'
    ? 'api/chat'
    : kind === 'openAi'
      ? 'responses'
      : kind === 'anthropicMessages'
        ? 'messages'
        : 'chat/completions';
  url.pathname = `${basePath.replace(/\/$/, '')}/${requestPath}`;
  url.hash = '';
  return url.toString();
}

function draftConfig(
  draft: ProviderDraft,
  providerId?: string,
): AiProviderConnectionConfig {
  return {
    modelDefinition: draft.modelDefinition,
    id: providerId ?? 'provider-setup-draft',
    kind: draft.kind,
    profile: resolveProviderProfile(draft),
    baseUrl: draft.baseUrl.trim(),
    model: draft.model,
    ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
    requiresApiKey: draft.requiresApiKey,
    ...(draft.apiKey?.trim() ? { apiKey: draft.apiKey.trim() } : {}),
  };
}

function defaultVisionBudget(
  contextWindow: number,
  profile?: ProviderProfileId,
): VisionBudget {
  return {
    maxRequestImages: 20,
    maxRequestImageBytes: profile === 'minimax' ? 10 * 1024 * 1024 : 20 * 1024 * 1024,
    reservedTokensPerImage: Math.min(4_096, Math.max(1, contextWindow)),
    imageTokenBudgetPolicy: 'Application admission estimate of 4096 tokens per image after normalization; not provider-reported usage. Image count and byte limits are ShellSpan safety limits.',
  };
}

export function modelDefinitionForSave(
  model: ProviderModelDraft,
  definition: ModelDefinition,
  profile?: ProviderProfileId,
): ModelDefinition {
  const displayName = model.displayName === undefined
    ? definition.displayName
    : model.displayName.trim() || undefined;
  const contextWindow = model.contextWindow ?? definition.contextWindow;
  const maxOutputTokens = model.maxOutputTokens ?? definition.maxOutputTokens;
  const imageInput = model.imageInput ?? definition.imageInput;
  const { vision: existingVision, ...baseDefinition } = definition;
  const vision = imageInput === 'supported'
    ? (existingVision
      ? {
          ...existingVision,
          reservedTokensPerImage: Math.min(existingVision.reservedTokensPerImage, Math.max(1, contextWindow)),
        }
      : defaultVisionBudget(contextWindow, profile))
    : undefined;
  return {
    ...baseDefinition,
    ...(displayName ? { displayName } : { displayName: undefined }),
    contextWindow,
    maxOutputTokens,
    imageInput,
    ...(vision ? { vision } : {}),
    ...((model.requestOutputTokens ?? definition.requestOutputTokens) === undefined ? {} : {
      requestOutputTokens: model.requestOutputTokens ?? definition.requestOutputTokens,
    }),
  };
}

function isUnknownModelFailure(reason: unknown): boolean {
  return (reason instanceof Error ? reason.message : String(reason)).includes('UNKNOWN_MODEL');
}

export function connectionTestFailureKey(
  result: Extract<AiConnectionTestResult, { type: 'failed' }>,
  profile: ProviderProfileId,
): LocaleKey {
  if (result.status === 402) return 'settings.ai.testConnectionQuota';
  if (result.status === 404) return profile === 'openrouter'
    ? 'settings.ai.testConnectionNoEndpoint'
    : 'settings.ai.testConnectionNotFound';
  if (result.kind === 'authentication' || result.status === 403) return 'settings.ai.testConnectionAuth';
  switch (result.kind) {
    case 'timeout': return 'settings.ai.testConnectionTimeout';
    case 'transport': return 'settings.ai.testConnectionNetwork';
    case 'rateLimited': return 'settings.ai.testConnectionRateLimit';
    case 'emptyResponse':
    case 'protocol': return 'settings.ai.testConnectionResponse';
    default: return 'settings.ai.testConnectionRejected';
  }
}

export const ProviderSetupDialog: React.FC<ProviderSetupDialogProps> = ({
  open,
  provider,
  initialDraft,
  onOpenChange,
  onSaved,
  onDelete,
}) => {
  const { t } = useI18n();
  const addProvider = useAiSettingsStore((state) => state.addProvider);
  const updateProvider = useAiSettingsStore((state) => state.updateProvider);
  const catalogDefaults = useAiSettingsStore((state) => state.catalogDefaults);
  const effectiveDefaultModel = (preset: AiProviderPresetDefinition | undefined): string => (
    preset ? (catalogDefaults[preset.profile] ?? preset.model) : ''
  );
  const [draft, setDraft] = useState<ProviderDraft>();
  const resolution = useResolvedModel(draft ? { ...draft, id: provider?.id ?? 'draft' } : undefined);
  const [providerModels, setProviderModels] = useState<ProviderModelDraft[]>([]);
  const [modelCatalogMode, setModelCatalogMode] = useState<ModelCatalogMode>('explicit');
  const [inheritedBaseline, setInheritedBaseline] = useState<Readonly<Record<string, ModelDefinition>>>({});
  const [catalogDefinitions, setCatalogDefinitions] = useState<Readonly<Record<string, ModelDefinition | null>>>({});
  const [catalogEdited, setCatalogEdited] = useState(false);
  const [hasStoredApiKey, setHasStoredApiKey] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [revealedApiKey, setRevealedApiKey] = useState<string>();
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [catalogResetVersion, setCatalogResetVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const connectionTest = useRef<AbortController | undefined>(undefined);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelDiscoveryError, setModelDiscoveryError] = useState<string>();
  const [feedback, setFeedback] = useState<Feedback>();
  const routeSnapshot = useLlmRoutesStore((state) => state.snapshot);
  const hydrateRoutes = useLlmRoutesStore((state) => state.hydrate);
  const saveRoutes = useLlmRoutesStore((state) => state.save);
  const routeModels = useLlmRoutesStore((state) => state.modelsByRoute);
  const nativeRouteMode = isTauriRuntime();
  const modelRequestGeneration = useRef(0);
  const apiKeyRequestGeneration = useRef(0);
  const catalogScopeRef = useRef('');
  const catalogDefinitionsRef = useRef<Readonly<Record<string, ModelDefinition | null>>>({});
  catalogDefinitionsRef.current = catalogDefinitions;
  const cancelConnectionTest = (): void => {
    connectionTest.current?.abort();
    connectionTest.current = undefined;
    setTesting(false);
  };
  useEffect(() => () => {
    connectionTest.current?.abort();
    connectionTest.current = undefined;
  }, []);
  useEffect(() => { cancelConnectionTest(); }, [open, provider, routeSnapshot, routeModels]);
  useEffect(() => { if (open && !routeSnapshot) void hydrateRoutes(); }, [open, routeSnapshot, hydrateRoutes]);

  const invalidateModelRequest = (): void => {
    cancelConnectionTest();
    modelRequestGeneration.current += 1;
    setBusy(false);
    setModelBusy(false);
  };

  useEffect(() => {
    modelRequestGeneration.current += 1;
    apiKeyRequestGeneration.current += 1;
    if (!open) {
      setBusy(false);
      setApiKeyBusy(false);
      return;
    }
    const currentCatalogDefaults = useAiSettingsStore.getState().catalogDefaults;
    const presetForDraft = !provider && initialDraft?.preset
      ? PRESET_OPTIONS.find((item) => item.preset === initialDraft.preset)
      : undefined;
    const defaultForPreset = presetForDraft
      ? (currentCatalogDefaults[presetForDraft.profile] ?? presetForDraft.model)
      : '';
    const baseDraft: ProviderDraft | undefined = provider
      ? {
          ...provider,
          ...(initialDraft?.name ? { name: initialDraft.name } : {}),
          ...(initialDraft?.baseUrl ? { baseUrl: initialDraft.baseUrl } : {}),
          ...(initialDraft?.model
            ? {
                model: initialDraft.model,
                modelDefinition: undefined,
                ...(initialDraft.model !== provider.model ? { reasoningEffort: undefined } : {}),
              }
            : {}),
        }
      : presetForDraft
        ? {
            ...presetForDraft,
            model: defaultForPreset,
            ...(initialDraft?.name ? { name: initialDraft.name } : {}),
            ...(initialDraft?.baseUrl ? { baseUrl: initialDraft.baseUrl } : {}),
            ...(initialDraft?.model ? { model: initialDraft.model } : {}),
          }
        : undefined;
    setDraft(baseDraft);
    const route = provider ? routeSnapshot?.routes.find((item) => item.id === provider.id) : undefined;
    const resolvedModels = provider ? routeModels[provider.id] ?? [] : [];
    const baseModels: ProviderModelDraft[] = resolvedModels.length > 0
      ? resolvedModels.map((model) => ({
          id: model.modelId,
          ...(model.displayName ? { displayName: model.displayName } : {}),
          definition: modelDefinitionOf(model),
        }))
      : baseDraft?.model
        ? [{
            id: baseDraft.model,
            ...(baseDraft.modelDefinition?.displayName
              ? { displayName: baseDraft.modelDefinition.displayName }
              : {}),
            ...(baseDraft.modelDefinition ? { definition: baseDraft.modelDefinition } : {}),
          }]
        : [];
    const mergedModels = [...baseModels];
    if (initialDraft?.models && initialDraft.models.length > 0) {
      for (const proposed of initialDraft.models) {
        const idx = mergedModels.findIndex((item) => item.id.trim() === proposed.id);
        const patch: ProviderModelDraft = {
          id: proposed.id,
          ...(proposed.displayName ? { displayName: proposed.displayName } : {}),
          ...(proposed.contextWindow !== undefined ? { contextWindow: proposed.contextWindow } : {}),
          ...(proposed.maxOutputTokens !== undefined ? { maxOutputTokens: proposed.maxOutputTokens } : {}),
          ...(proposed.requestOutputTokens !== undefined ? { requestOutputTokens: proposed.requestOutputTokens } : {}),
        };
        if (idx >= 0) {
          mergedModels[idx] = { ...mergedModels[idx], ...patch };
        } else {
          mergedModels.push(patch);
        }
      }
    }
    if (baseDraft?.model && !mergedModels.some((item) => item.id.trim() === baseDraft.model)) {
      mergedModels.unshift({ id: baseDraft.model });
    }
    setProviderModels(mergedModels);
    const proposedModelKnownInPreset = Boolean(
      initialDraft?.model
      && presetForDraft
      && (
        initialDraft.model === defaultForPreset
        || isBundledCatalogModel(presetForDraft.profile, initialDraft.model)
      ),
    );
    const baselineMap: Record<string, ModelDefinition> = {};
    if (route && !route.models) {
      for (const model of resolvedModels) {
        if (!route.modelOverrides?.[model.modelId]) {
          baselineMap[model.modelId] = modelDefinitionOf(model);
        }
      }
    }
    setInheritedBaseline(baselineMap);
    const allDraftModelsInInheritedRoute = Boolean(
      route
      && !route.models
      && initialDraft?.models?.length
      && initialDraft.models.every((proposed) => resolvedModels.some((item) => item.modelId === proposed.id)),
    );
    const hasCustomDraftModels = Boolean(
      (initialDraft?.models?.length && !allDraftModelsInInheritedRoute)
      || (initialDraft?.model && !provider && presetForDraft && !proposedModelKnownInPreset)
      || (initialDraft?.model && provider && !resolvedModels.some((item) => item.modelId === initialDraft.model)),
    );
    setCatalogEdited(Boolean(allDraftModelsInInheritedRoute));
    setModelCatalogMode(hasCustomDraftModels
      ? 'explicit'
      : allDraftModelsInInheritedRoute
        ? 'overrides'
      : route?.models
        ? 'explicit'
        : route?.modelOverrides
          ? 'overrides'
          : route
            ? 'inherited'
            : presetForDraft && presetForDraft.preset !== 'custom'
              ? 'inherited'
              : 'explicit');
    setHasStoredApiKey(false);
    setShowApiKey(false);
    setRevealedApiKey(undefined);
    setApiKeyBusy(false);
    setBusy(false);
    setModelBusy(false);
    setModelDiscoveryError(undefined);
    setFeedback(undefined);
  }, [open, provider, initialDraft, routeSnapshot, routeModels]);

  useEffect(() => {
    if (!open || !provider?.requiresApiKey) return;
    setHasStoredApiKey(routeSnapshot?.routes.some(route => route.id === provider.id && route.auth.kind === 'keychain') ?? false);
  }, [open, provider?.id, provider?.requiresApiKey, routeSnapshot]);

  const draftProfile = draft ? resolveProviderProfile(draft) : undefined;
  const draftKind = draft?.kind;
  const draftBaseUrl = draft?.baseUrl;
  const catalogScopeKey = open && draftProfile && draftKind ? `${draftProfile}:${draftKind}` : '';
  const modelIdsKey = useMemo(() => {
    const ids = new Set<string>();
    for (const model of providerModels) {
      const trimmed = model.id.trim();
      if (trimmed) ids.add(trimmed);
    }
    return [...ids].sort().join('\u0000');
  }, [providerModels]);

  useEffect(() => {
    if (!catalogScopeKey) {
      catalogScopeRef.current = '';
      setCatalogDefinitions({});
      return;
    }
    const scopeChanged = catalogScopeRef.current !== catalogScopeKey;
    if (scopeChanged) {
      catalogScopeRef.current = catalogScopeKey;
      catalogDefinitionsRef.current = {};
      setCatalogDefinitions({});
    }
    if (!modelIdsKey || !draftProfile || !draftKind) return;
    const known = scopeChanged ? {} : catalogDefinitionsRef.current;
    const missingIds = modelIdsKey
      .split('\u0000')
      .filter((id) => id && !Object.prototype.hasOwnProperty.call(known, id));
    if (missingIds.length === 0) return;

    let cancelled = false;
    const baseUrl = draftBaseUrl?.trim()
      || (draftKind === 'ollama' ? 'http://127.0.0.1:11434' : 'https://placeholder.invalid');
    const resolveMissing = (): void => {
      void Promise.all(missingIds.map(async (modelId) => {
        try {
          const resolved = await invoke<ModelDefinition & { modelId: string }>('ai_resolve_model', {
            provider: {
              id: provider?.id ?? 'provider-setup-draft',
              kind: draftKind,
              profile: draftProfile,
              baseUrl,
              model: modelId,
              requiresApiKey: false,
            },
          });
          return [modelId, modelDefinitionOf(resolved)] as const;
        } catch (reason) {
          if (isUnknownModelFailure(reason)) return [modelId, null] as const;
          return undefined;
        }
      })).then((entries) => {
        if (cancelled || catalogScopeRef.current !== catalogScopeKey) return;
        const resolved = entries.filter((entry): entry is readonly [string, ModelDefinition | null] => entry !== undefined);
        if (resolved.length === 0) return;
        setCatalogDefinitions((current) => {
          const next = { ...current };
          for (const [modelId, definition] of resolved) next[modelId] = definition;
          return next;
        });
      });
    };

    const immediate = scopeChanged || missingIds.every((id) => isBundledCatalogModel(draftProfile, id));
    if (immediate) {
      resolveMissing();
      return () => { cancelled = true; };
    }
    const timer = window.setTimeout(resolveMissing, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [catalogScopeKey, draftBaseUrl, draftKind, draftProfile, modelIdsKey, provider?.id]);

  const effectiveBaseline = useMemo<Readonly<Record<string, ModelDefinition>>>(() => {
    const merged: Record<string, ModelDefinition> = { ...inheritedBaseline };
    for (const [modelId, definition] of Object.entries(catalogDefinitions)) {
      if (definition && !merged[modelId]) merged[modelId] = definition;
    }
    return merged;
  }, [inheritedBaseline, catalogDefinitions]);

  const selectedPreset = useMemo(
    () => PRESET_OPTIONS.find((preset) => preset.preset === draft?.preset) ?? null,
    [draft?.preset],
  );
  const requestEndpoint = draft
    ? buildProviderRequestEndpoint(draft.baseUrl, draft.kind)
    : undefined;
  const requestEndpointLabel = requestEndpoint
    ? t('settings.ai.requestEndpoint', { endpoint: requestEndpoint })
    : undefined;
  const profileCapabilityLabel = resolution.status === 'ready'
    ? `${t('settings.ai.profileLimits', {
      context: resolution.model.contextWindow,
      output: resolution.model.maxOutputTokens,
    })} · ${t(resolution.model.source === 'builtinCatalog'
      ? 'settings.ai.builtinSource'
      : 'settings.ai.userSource')}`
    : undefined;
  const canTest = Boolean(
    draft
    && requestEndpoint
    && (!draft.requiresApiKey || draft.apiKey?.trim() || (provider && hasStoredApiKey)),
  );
  const modelFailure = validateProviderModels(providerModels, catalogDefinitions);
  const defaultModelExists = Boolean(
    draft?.model && providerModels.some((model) => model.id.trim() === draft.model),
  );
  const canSave = Boolean(
    canTest
    && draft?.name.trim()
    && modelFailure === undefined
    && defaultModelExists
    && (!nativeRouteMode || routeSnapshot),
  );

  const updateDraft = (changes: Partial<ProviderDraft>): void => {
    invalidateModelRequest();
    setDraft((current) => {
      if (!current) return current;
      const next = { ...current, ...changes };
      if (!('modelDefinition' in changes) && (['model', 'kind', 'profile', 'baseUrl'] as const)
        .some(key => key in changes && changes[key] !== current[key])) delete next.modelDefinition;
      return next;
    });
    setModelDiscoveryError(undefined);
    setFeedback(undefined);
  };

  const handleApiKeyChange = (apiKey: string): void => {
    apiKeyRequestGeneration.current += 1;
    setApiKeyBusy(false);
    setRevealedApiKey(undefined);
    updateDraft({ apiKey });
  };

  const handleApiKeyVisibility = async (): Promise<void> => {
    if (showApiKey) {
      setShowApiKey(false);
      return;
    }
    if (draft?.apiKey !== undefined || revealedApiKey !== undefined || !provider || !hasStoredApiKey) {
      setShowApiKey(true);
      return;
    }

    const requestGeneration = apiKeyRequestGeneration.current + 1;
    apiKeyRequestGeneration.current = requestGeneration;
    setApiKeyBusy(true);
    setFeedback(undefined);
    try {
      const apiKey = await invokeGetAiRouteApiKey(provider.id);
      if (apiKeyRequestGeneration.current !== requestGeneration) return;
      setRevealedApiKey(apiKey);
      setShowApiKey(true);
    } catch (reason) {
      if (apiKeyRequestGeneration.current !== requestGeneration) return;
      setFeedback({
        kind: 'error',
        labelKey: 'settings.ai.keyLoadFailed',
        message: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      if (apiKeyRequestGeneration.current === requestGeneration) setApiKeyBusy(false);
    }
  };

  const handlePresetChange = (preset: AiProviderPresetDefinition | null): void => {
    invalidateModelRequest();
    apiKeyRequestGeneration.current += 1;
    setApiKeyBusy(false);
    setRevealedApiKey(undefined);
    setShowApiKey(false);
    if (!preset) {
      setDraft(undefined);
      setProviderModels([]);
      setModelCatalogMode('explicit');
      setFeedback(undefined);
      return;
    }
    const model = effectiveDefaultModel(preset);
    setDraft({ ...preset, model });
    setProviderModels(model ? [{ id: model }] : []);
    setModelCatalogMode(preset.preset === 'custom' ? 'explicit' : 'inherited');
    setCatalogResetVersion((version) => version + 1);
    setModelDiscoveryError(undefined);
    setFeedback(undefined);
  };

  const handleLoadModels = async (): Promise<DiscoveredModel[] | undefined> => {
    if (!draft || !canTest) return undefined;
    const requestGeneration = modelRequestGeneration.current + 1;
    modelRequestGeneration.current = requestGeneration;
    setModelBusy(true);
    setModelDiscoveryError(undefined);
    setFeedback(undefined);
    try {
      const found = await invokeListAiModels(draftConfig(draft, provider?.id));
      if (modelRequestGeneration.current !== requestGeneration) return undefined;
      setFeedback({
        kind: 'success',
        label: t('settings.ai.modelsLoaded', { count: found.length }),
        message: t('settings.ai.connectionSuccess', { count: found.length }),
      });
      return found;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (modelRequestGeneration.current === requestGeneration) {
        setModelDiscoveryError(message);
        setFeedback({ kind: 'error', message });
      }
      throw reason;
    } finally {
      if (modelRequestGeneration.current === requestGeneration) setModelBusy(false);
    }
  };

  const handleModelsChange = (models: ProviderModelDraft[]): void => {
    cancelConnectionTest();
    setCatalogEdited(true);
    const existingRoute = provider ? routeSnapshot?.routes.find((item) => item.id === provider.id) : undefined;
    const inheritedIds = existingRoute && !existingRoute.models
      ? (routeModels[provider!.id] ?? []).map((item) => item.modelId)
      : undefined;
    const nextIds = models.map((model) => model.id.trim());
    const staysWithinInheritedCatalog = Boolean(
      inheritedIds
      && inheritedIds.length > 0
      && modelCatalogMode !== 'explicit'
      && nextIds.length === inheritedIds.length
      && nextIds.every((id) => Boolean(id) && inheritedIds.includes(id))
      && new Set(nextIds).size === inheritedIds.length,
    );
    setModelCatalogMode(staysWithinInheritedCatalog ? 'overrides' : 'explicit');
    setProviderModels(models);
    setModelDiscoveryError(undefined);
    setDraft((current) => {
      if (!current) return current;
      const ids = models.map((model) => model.id.trim()).filter(Boolean);
      return ids.includes(current.model)
        ? current
        : {
            ...current,
            model: ids[0] ?? '',
            modelDefinition: undefined,
            reasoningEffort: undefined,
          };
    });
  };

  const handleProfileChange = (profile: ProviderProfileId): void => {
    invalidateModelRequest();
    const kind = profileProtocol(profile);
    const preset = PRESET_OPTIONS.find((item) => resolveProviderProfile(item) === profile);
    if (modelCatalogMode === 'inherited') {
      const model = effectiveDefaultModel(preset);
      setProviderModels(model ? [{ id: model }] : []);
      setDraft((current) => current ? {
        ...current,
        profile,
        kind,
        model,
        modelDefinition: undefined,
        reasoningEffort: undefined,
      } : current);
    } else {
      setModelCatalogMode('explicit');
      setProviderModels((models) => models.map((model) => {
        const contextWindow = model.contextWindow ?? model.definition?.contextWindow;
        const maxOutputTokens = model.maxOutputTokens ?? model.definition?.maxOutputTokens;
        const requestOutputTokens = model.requestOutputTokens ?? model.definition?.requestOutputTokens;
        const imageInput = model.imageInput ?? model.definition?.imageInput;
        return {
          id: model.id,
          ...(model.displayName ? { displayName: model.displayName } : {}),
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          ...(requestOutputTokens === undefined ? {} : { requestOutputTokens }),
          ...(imageInput === undefined ? {} : { imageInput }),
        };
      }));
      setDraft((current) => current ? {
        ...current,
        profile,
        kind,
        modelDefinition: undefined,
        reasoningEffort: undefined,
      } : current);
    }
    setCatalogResetVersion((version) => version + 1);
    setModelDiscoveryError(undefined);
    setFeedback(undefined);
  };

  const handleResetModels = (): void => {
    if (!draft) return;
    cancelConnectionTest();
    const profile = resolveProviderProfile(draft);
    const definition = PRESET_OPTIONS.find((item) => resolveProviderProfile(item) === profile);
    if (!definition) return;
    const defaultModel = effectiveDefaultModel(definition);
    setCatalogResetVersion((version) => version + 1);
    setModelCatalogMode('inherited');
    setCatalogEdited(false);
    setProviderModels(defaultModel ? [{ id: defaultModel }] : []);
    setDraft((current) => current ? { ...current, model: defaultModel, modelDefinition: undefined } : current);
    setFeedback(undefined);
  };

  const handleOpenChange = (nextOpen: boolean): void => {
    if (!nextOpen) {
      invalidateModelRequest();
      apiKeyRequestGeneration.current += 1;
    }
    onOpenChange(nextOpen);
  };

  const handleSave = async (): Promise<void> => {
    if (!draft || !canSave) return;
    cancelConnectionTest();
    const saveGeneration = ++modelRequestGeneration.current;
    setBusy(true);
    setFeedback(undefined);
    let providerId = provider?.id;
    try {
      const inheritedResolved = modelCatalogMode === 'inherited'
        ? await (async () => {
            const { apiKey: _apiKey, ...modelConfig } = draftConfig(
              { ...draft, modelDefinition: undefined },
              provider?.id,
            );
            return invoke<ModelDefinition & { modelId: string }>('ai_resolve_model', { provider: modelConfig });
          })()
        : undefined;
      const profile = resolveProviderProfile(draft);
      const shouldResolveModels = modelCatalogMode === 'explicit'
        || (modelCatalogMode === 'overrides' && catalogEdited);
      const resolvedEntries = !shouldResolveModels
        ? []
        : await Promise.all(providerModels.map(async (model) => {
            if (model.definition) {
              return [model.id.trim(), modelDefinitionForSave(model, model.definition, profile)] as const;
            }
            const config = draftConfig({ ...draft, model: model.id.trim(), modelDefinition: undefined }, provider?.id);
            const { apiKey: _apiKey, ...modelConfig } = config;
            try {
              const resolved = await invoke<ModelDefinition & { modelId: string }>('ai_resolve_model', { provider: modelConfig });
              return [model.id.trim(), modelDefinitionForSave(model, modelDefinitionOf(resolved), profile)] as const;
            } catch (reason) {
              if (!isUnknownModelFailure(reason)) throw reason;
              const fallback = await invoke<ModelDefinition>('ai_model_declaration_template', { provider: modelConfig });
              return [model.id.trim(), modelDefinitionForSave(model, fallback, profile)] as const;
            }
          }));
      const selectedDefinition = modelCatalogMode === 'inherited'
        ? inheritedResolved && modelDefinitionOf(inheritedResolved)
        : shouldResolveModels
          ? resolvedEntries.find(([modelId]) => modelId === draft.model)?.[1]
          : providerModels.find((model) => model.id.trim() === draft.model)?.definition;
      const changes = {
        modelDefinition: selectedDefinition,
        name: draft.name.trim(),
        kind: draft.kind,
        profile: resolveProviderProfile(draft),
        baseUrl: draft.baseUrl.trim(),
        model: draft.model,
        reasoningEffort: draft.reasoningEffort,
        requiresApiKey: draft.requiresApiKey,
      };
      if (modelRequestGeneration.current !== saveGeneration) return;
      if (routeSnapshot) {
        providerId ??= `route-${crypto.randomUUID()}`;
      } else if (!nativeRouteMode && provider) {
        updateProvider(provider.id, changes);
      } else if (!nativeRouteMode) {
        const newProviderId = addProvider(draft.preset, changes);
        providerId = newProviderId;
      } else throw new Error(t('settings.ai.routeStateUnavailable'));
      if (!providerId) throw new Error(t('settings.ai.providerSaveFailed'));
      if (routeSnapshot) {
        const existing=routeSnapshot.routes.find(route=>route.id===providerId);
        let computedOverrides = existing?.modelOverrides;
        if (modelCatalogMode === 'overrides' && catalogEdited) {
          const overrideEntries: [string, ModelDefinition][] = [];
          for (const [modelId, def] of resolvedEntries) {
            const baseline = effectiveBaseline[modelId];
            if (!baseline || JSON.stringify(def) !== JSON.stringify(baseline)) {
              overrideEntries.push([modelId, def]);
            }
          }
          computedOverrides = overrideEntries.length > 0 ? Object.fromEntries(overrideEntries) : undefined;
        }
        const route={
          ...(existing ?? { id:providerId, revision:routeSnapshot.revision, replayDomainId:'pending', auth:draft.requiresApiKey?{kind:'keychain' as const,reference:'pending'}:{kind:'none' as const}, timeouts:{requestHeadersMs:30000,firstByteMs:30000,streamIdleMs:300000} }),
          auth:draft.requiresApiKey?(existing?.auth.kind==='keychain'?existing.auth:{kind:'keychain' as const,reference:'pending'}):{kind:'none' as const},
          displayName:draft.name.trim(), adapterId:(draft.kind==='openAi'?'responses':draft.kind==='ollama'?'ollama':draft.kind==='anthropicMessages'?'anthropic-messages':'chat-completions') as 'responses'|'ollama'|'anthropic-messages'|'chat-completions',
          baseUrl:draft.baseUrl.trim(), presetId:resolveProviderProfile(draft), retryPolicy:{...DEFAULT_RETRY_POLICY},
          models:modelCatalogMode==='explicit'?Object.fromEntries(resolvedEntries):undefined,
          modelOverrides:modelCatalogMode==='overrides'?computedOverrides:undefined,
          defaults:{routeId:providerId,modelId:draft.model,...(draft.reasoningEffort?{reasoningEffort:draft.reasoningEffort}:{})},
        };
        const defaultSelection = routeSnapshot.defaultSelection?.routeId === providerId
          && !providerModels.some((model) => model.id.trim() === routeSnapshot.defaultSelection?.modelId)
          ? route.defaults
          : routeSnapshot.defaultSelection ?? route.defaults;
        await saveRoutes([...routeSnapshot.routes.filter(item=>item.id!==providerId),route],defaultSelection,draft.apiKey?.trim()?{[providerId]:draft.apiKey.trim()}:{});
      }
      onSaved(providerId);
      handleOpenChange(false);
    } catch (reason) {
      if (modelRequestGeneration.current !== saveGeneration) return;
      setFeedback({
        kind: 'error',
        labelKey: 'settings.ai.saveFailed',
        message: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      if (modelRequestGeneration.current === saveGeneration) setBusy(false);
    }
  };

  const handleTestConnection = async (): Promise<void> => {
    if (!draft || !canTest || !defaultModelExists || modelFailure || busy || connectionTest.current) return;
    const controller = new AbortController();
    connectionTest.current = controller;
    setTesting(true);
    setFeedback(undefined);
    try {
      const selectedModel = providerModels.find((model) => model.id.trim() === draft.model);
      const config = draftConfig(draft, provider?.id);
      if (selectedModel) {
        const definition = selectedModel.definition ?? await invokeAiSetupModelDefinition(config);
        if (controller.signal.aborted) return;
        config.modelDefinition = modelDefinitionForSave(selectedModel, definition, config.profile);
      }
      const result = await invokeTestAiConnection(config, controller.signal);
      if (controller.signal.aborted || connectionTest.current !== controller) return;
      if (result.type === 'success') {
        setFeedback({
          kind: 'success',
          labelKey: 'settings.ai.connectionTestPassed',
          message: t('settings.ai.testConnectionSuccess', { elapsed: result.elapsedMs }),
        });
      } else if (result.kind !== 'cancelled') {
        const key = connectionTestFailureKey(result, config.profile);
        const reason = t(key, { model: config.model });
        setFeedback({
          kind: 'error',
          labelKey: 'settings.ai.connectionTestFailed',
          message: result.status
            ? t('settings.ai.testConnectionHttpError', { status: result.status, reason })
            : reason,
        });
      }
    } catch {
      if (!controller.signal.aborted && connectionTest.current === controller) {
        setFeedback({
          kind: 'error',
          labelKey: 'settings.ai.connectionTestFailed',
          message: t('settings.ai.testConnectionConfigError'),
        });
      }
    } finally {
      if (connectionTest.current === controller) {
        connectionTest.current = undefined;
        setTesting(false);
      }
    }
  };

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={handleOpenChange}>
      <CompactDialogContent className="h-[min(680px,calc(100vh-2rem))] max-w-xl border-border/60 bg-card [&_[data-slot=dialog-close]]:size-6 [&_[data-slot=dialog-header]]:border-b-[0.5px] [&_[data-slot=dialog-header]]:border-border/50 [&_[data-slot=separator]]:border-t-[0.5px] [&_[data-slot=separator]]:border-border/50 sm:rounded-2xl">
        <CompactDialogHeader
          title={t(provider ? 'settings.ai.editProviderTitle' : 'settings.ai.addProviderTitle')}
          description={provider
            ? t('settings.ai.editProviderDescription', { name: provider.name })
            : t('settings.ai.addProviderDescription')}
        />

        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <CompactDialogBody
            data-slot="provider-dialog-scroll-area"
            className="native-scrollbar-default @container flex-1 gap-4"
          >
            <FieldGroup className="gap-4">
              {!provider && <Field>
                <FieldLabel htmlFor="ai-new-provider-preset">{t('settings.ai.chooseProvider')}</FieldLabel>
                <Combobox
                  items={PRESET_OPTIONS}
                  value={selectedPreset}
                  itemToStringLabel={(preset) => preset.name}
                  itemToStringValue={(preset) => preset.name}
                  onValueChange={handlePresetChange}
                  disabled={Boolean(provider)}
                >
                  <ComboboxInput
                    id="ai-new-provider-preset"
                    className={SYSTEM_INPUT_GROUP_CLASS}
                    placeholder={t('settings.ai.chooseProviderPlaceholder')}
                    autoComplete="off"
                    disabled={Boolean(provider)}
                  />
                  <ComboboxContent>
                    <ComboboxEmpty>{t('settings.ai.providerNoResults')}</ComboboxEmpty>
                    <ComboboxList>
                      {(preset: AiProviderPresetDefinition) => {
                        const PresetIcon = PRESET_ICONS[preset.preset];
                        return (
                          <ComboboxItem
                            key={preset.preset}
                            value={preset}
                            showIndicator={false}
                            className="py-1.5 pr-1.5 [&>svg]:size-4!"
                          >
                            <PresetIcon aria-hidden />
                            <span className="min-w-0 flex-1 truncate">{preset.name}</span>
                            <Badge
                              variant="secondary"
                              className={cn(
                                'ml-auto',
                                preset.kind === 'ollama' ? BADGE_TONES.teal : BADGE_TONES.sky,
                              )}
                            >
                              {preset.kind === 'ollama' ? t('ai.local') : t('ai.cloud')}
                            </Badge>
                          </ComboboxItem>
                        );
                      }}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
              </Field>}

              {draft && (
                <Field>
                  <FieldLabel htmlFor="ai-new-provider-name">{t('settings.ai.providerName')}</FieldLabel>
                  <Input
                    id="ai-new-provider-name"
                    className={SYSTEM_INPUT_CLASS}
                    value={draft.name}
                    placeholder={t('settings.ai.providerNamePlaceholder')}
                    onChange={(event) => updateDraft({ name: event.target.value })}
                  />
                </Field>
              )}

              {draft?.requiresApiKey && (
                <Field>
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel htmlFor="ai-new-provider-key">
                      {t('settings.ai.apiKey')}
                      <span className="text-muted-foreground">{t('settings.ai.required')}</span>
                    </FieldLabel>
                    {provider && (
                      <Badge
                        variant="secondary"
                        className={hasStoredApiKey ? BADGE_TONES.emerald : BADGE_TONES.amber}
                      >
                        {t(hasStoredApiKey ? 'settings.ai.keyStored' : 'settings.ai.keyMissing')}
                      </Badge>
                    )}
                  </div>
                  <InputGroup className={SYSTEM_INPUT_GROUP_CLASS}>
                    <InputGroupInput
                      id="ai-new-provider-key"
                      type={showApiKey ? 'text' : 'password'}
                      value={draft.apiKey ?? (showApiKey ? revealedApiKey ?? '' : '')}
                      placeholder={hasStoredApiKey ? '••••••••' : 'sk-...'}
                      onChange={(event) => handleApiKeyChange(event.target.value)}
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        aria-label={t(showApiKey ? 'settings.ai.hideApiKey' : 'settings.ai.showApiKey')}
                        aria-pressed={showApiKey}
                        disabled={apiKeyBusy}
                        onClick={() => void handleApiKeyVisibility()}
                      >
                        {apiKeyBusy ? <Spinner /> : showApiKey ? <EyeOffIcon /> : <EyeIcon />}
                      </InputGroupButton>
                    </InputGroupAddon>
                  </InputGroup>
                </Field>
              )}

            </FieldGroup>

            <Separator />

            <FieldGroup className="gap-3 @min-[30rem]:grid @min-[30rem]:grid-cols-2">
              <Field data-disabled={!draft || undefined}>
                <div className="flex items-center gap-1">
                  <FieldLabel htmlFor="ai-provider-profile">{t('settings.ai.profile')}</FieldLabel>
                  {profileCapabilityLabel && (
                    <TooltipProvider delay={100}>
                      <Tooltip>
                        <TooltipTrigger
                          render={(
                            <Button
                              type="button"
                              variant="plain"
                              size="xs"
                              className="relative size-4 p-0 after:absolute after:-inset-1"
                              aria-label={profileCapabilityLabel}
                            />
                          )}
                        >
                          <InfoIcon />
                        </TooltipTrigger>
                        <TooltipContent align="start" className="max-w-sm break-words">
                          {profileCapabilityLabel}
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )}
                </div>
                <Combobox
                  items={PROVIDER_PROFILE_IDS}
                  itemToStringLabel={(profile) => t(`settings.ai.profileName.${profile}`)}
                  value={draft ? resolveProviderProfile(draft) : null}
                  onValueChange={(profile) => {
                    if (!profile || !draft) return;
                    handleProfileChange(profile);
                  }}
                >
                  <ComboboxInput
                    id="ai-provider-profile"
                    className={SYSTEM_INPUT_GROUP_CLASS}
                    placeholder={t(draft ? 'settings.ai.profilePlaceholder' : 'settings.ai.chooseProviderFirst')}
                    disabled={!draft}
                  />
                  <ComboboxContent>
                    <ComboboxEmpty>{t('settings.ai.providerNoResults')}</ComboboxEmpty>
                    <ComboboxList>
                      {(profile: (typeof PROVIDER_PROFILE_IDS)[number]) => {
                        const ProfileIcon = PROFILE_ICONS[profile];
                        return (
                          <ComboboxItem
                            key={profile}
                            value={profile}
                            className="[&>svg]:size-4!"
                          >
                            <ProfileIcon aria-hidden />
                            <span>{t(`settings.ai.profileName.${profile}`)}</span>
                          </ComboboxItem>
                        );
                      }}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox>
                {draft && resolution.status !== 'ready' && (
                  <FieldDescription aria-live="polite">
                    {resolution.status === 'error'
                      ? isUnknownModelFailure(resolution.error)
                        ? t('settings.ai.unknownModelDescription')
                        : resolution.error
                      : t('settings.ai.capabilitiesLoading')}
                  </FieldDescription>
                )}
              </Field>

              <Field data-disabled={!draft || undefined}>
                <FieldLabel htmlFor="ai-new-provider-protocol">{t('settings.ai.protocol')}</FieldLabel>
                <Input
                  id="ai-new-provider-protocol"
                  className={SYSTEM_INPUT_CLASS}
                  value={draft ? t(PROTOCOL_LABEL_KEYS[draft.kind]) : ''}
                  placeholder={t('settings.ai.chooseProviderFirst')}
                  disabled
                  readOnly
                />
              </Field>

              <Field
                className="@min-[30rem]:col-span-2"
                data-disabled={!draft || undefined}
                data-invalid={Boolean(draft && !requestEndpoint) || undefined}
              >
                <div className="flex items-center gap-1">
                  <FieldLabel htmlFor="ai-new-provider-url">{t('settings.ai.baseUrl')}</FieldLabel>
                  {requestEndpointLabel && (
                    <TooltipProvider delay={100}>
                      <Tooltip>
                        <TooltipTrigger
                          render={(
                            <Button
                              type="button"
                              variant="plain"
                              size="xs"
                              className="relative size-4 p-0 after:absolute after:-inset-1"
                              aria-label={requestEndpointLabel}
                            />
                          )}
                        >
                          <InfoIcon />
                        </TooltipTrigger>
                        <TooltipContent align="start">{requestEndpointLabel}</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )}
                </div>
                <Input
                  id="ai-new-provider-url"
                  className={SYSTEM_INPUT_CLASS}
                  value={draft?.baseUrl ?? ''}
                  placeholder="https://..."
                  disabled={!draft}
                  aria-invalid={Boolean(draft && !requestEndpoint) || undefined}
                  onChange={(event) => updateDraft({ baseUrl: event.target.value })}
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </Field>
            </FieldGroup>

            <Separator />

            <ProviderModelCatalogEditor
              key={`${provider?.id ?? draft?.preset ?? 'empty'}:${catalogResetVersion}`}
              models={providerModels}
              defaultModelId={draft?.model ?? ''}
              defaultModelImageInput={
                resolution.status === 'ready' && resolution.model.modelId === draft?.model
                  ? resolution.model.imageInput
                  : undefined
              }
              catalogDefinitions={catalogDefinitions}
              baselineDefinitions={effectiveBaseline}
              overriddenModelIds={
                provider && routeSnapshot
                  ? new Set(Object.keys(routeSnapshot.routes.find((item) => item.id === provider.id)?.modelOverrides ?? {}))
                  : undefined
              }
              initialExpandedModelIds={initialDraft?.models?.map((item) => item.id)}
              inherited={modelCatalogMode === 'inherited'}
              canReset={Boolean(
                draft
                && PRESET_OPTIONS.some((item) => (
                  resolveProviderProfile(item) === resolveProviderProfile(draft)
                ))
                && modelCatalogMode !== 'inherited'
              )}
              disabled={!draft || busy || modelBusy}
              hasProvider={Boolean(draft)}
              discovering={modelBusy}
              discoveryError={modelDiscoveryError}
              onChange={handleModelsChange}
              onDefaultChange={(model) => updateDraft({ model, reasoningEffort: undefined })}
              onDiscover={handleLoadModels}
              onReset={handleResetModels}
            />
          </CompactDialogBody>

          <TooltipProvider delay={250}>
            <CompactDialogFooter className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 sm:gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-2">
              {onDelete && (
                <Button type="button" variant="destructiveSoft" size="sm" className="min-w-0" onClick={onDelete}>
                  <span className="truncate">{t('settings.ai.deleteProvider')}</span>
                </Button>
              )}
            {feedback && (
              <div
                role={feedback.kind === 'error' ? 'alert' : 'status'}
                aria-atomic="true"
                className={cn(
                  'flex h-6 min-w-5 items-center gap-1 overflow-hidden text-xs font-medium leading-none',
                  feedback.kind === 'error' ? 'text-destructive' : 'text-app-success',
                )}
              >
                <span className="truncate">
                  {feedback.label ?? t(feedback.labelKey ?? (feedback.kind === 'error' ? 'settings.ai.connectionFailed' : 'settings.ai.ready'))}
                </span>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="plain"
                        size="xs"
                        className="size-4 shrink-0 p-0"
                        aria-label={`${feedback.label ?? t(feedback.labelKey ?? (feedback.kind === 'error' ? 'settings.ai.connectionFailed' : 'settings.ai.ready'))}: ${feedback.message}`}
                      />
                    }
                  >
                    {feedback.kind === 'error' ? <CircleAlertIcon /> : <CheckCircle2Icon />}
                  </TooltipTrigger>
                  <TooltipContent align="start" className="max-w-sm break-words">
                    {feedback.message}
                  </TooltipContent>
                </Tooltip>
              </div>
            )}
            </div>
            <div className="flex shrink-0 justify-end gap-1.5 sm:gap-2">
              <Button type="button" variant="soft" size="sm" onClick={() => handleOpenChange(false)}>
                {t('common.cancel')}
              </Button>
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <Button
                      type="button"
                      variant="soft"
                      size="sm"
                      disabled={!canTest || !defaultModelExists || Boolean(modelFailure) || busy || modelBusy || testing}
                      aria-busy={testing}
                      onClick={() => void handleTestConnection()}
                    />
                  )}
                >
                  {testing && <Spinner data-icon="inline-start" />}
                  {t(testing ? 'settings.ai.testingConnection' : 'settings.ai.testConnection')}
                </TooltipTrigger>
                <TooltipContent className="break-words">
                  {t('settings.ai.testConnectionHint')}
                </TooltipContent>
              </Tooltip>
              <Button type="submit" size="sm" className="rounded-lg" disabled={!canSave || busy}>
                {t('common.save')}
              </Button>
            </div>
            </CompactDialogFooter>
          </TooltipProvider>
        </form>
      </CompactDialogContent>
    </Dialog>
  );
};
