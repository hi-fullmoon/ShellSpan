import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon, SearchIcon } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Separator } from '@/components/ui/separator';
import { cn } from '@/lib/utils';
import { AiControlTooltip } from '../ai-control-tooltip';
import { invokeResolveAiSelection, isTauriRuntime } from '@/lib/ipc/tauri';
import { modelDefinitionOf, useResolvedModel } from '@/lib/ai/provider-contract';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useI18n } from '@/hooks/useI18n';
import { aiErrorMessage } from '@/lib/ai/error-message';
import {
  effectiveReasoningEffort,
  reasoningEffortOptions,
} from '@/lib/ai/ai-reasoning';
import type { LocaleKey } from '@/locales';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import type { AiProviderConfig, AiProviderProfile, AiProviderPreset, AiReasoningOption } from '@/types/ai';

type ModelMenuPane = 'root' | 'model' | 'reasoning';

/** Model pane height cap; keep in sync with the max-h utility on the menu. */
const MODEL_MENU_HEIGHT_LIMIT = 380;
const MODEL_TRIGGER_CLASS = 'ai-model-trigger h-7 min-w-0 max-w-full flex-[0_1_auto] overflow-hidden pr-1.5 pl-2 @max-[400px]/ai-workspace:px-1';

const REASONING_LABEL_KEYS: Record<string, LocaleKey> = {
  off: 'ai.reasoningEffort.off',
  on: 'ai.reasoningEffort.on',
  none: 'ai.reasoningEffort.off',
  minimal: 'ai.reasoningEffort.minimal',
  low: 'ai.reasoningEffort.low',
  medium: 'ai.reasoningEffort.medium',
  high: 'ai.reasoningEffort.high',
  xhigh: 'ai.reasoningEffort.xhigh',
  max: 'ai.reasoningEffort.max',
};

interface ProviderGroup {
  readonly id: string;
  readonly label: string;
  readonly providers: readonly AiProviderProfile[];
}

function groupProviders(providers: readonly AiProviderProfile[]): readonly ProviderGroup[] {
  const groups = new Map<string, AiProviderProfile[]>();
  for (const provider of providers) {
    if (!provider.model.trim()) continue;
    const key = provider.id;
    const group = groups.get(key) ?? [];
    group.push(provider);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([id, items]) => ({
    id,
    label: items[0]?.name ?? id,
    providers: items,
  }));
}

export interface AiComposerModelSelectorProps {
  readonly disabled?: boolean;
  readonly selection?: AiProviderConfig;
  readonly onSelect?: (provider: AiProviderConfig) => Promise<void>;
  readonly onConfigureModel?: () => void;
}

/** Provider-backed model and reasoning selector using the current persisted AI configuration. */
export function AiComposerModelSelector({
  disabled = false,
  selection,
  onSelect,
  onConfigureModel,
}: AiComposerModelSelectorProps): React.ReactNode {
  const { t } = useI18n();
  const providers = useAiSettingsStore((state) => state.providers);
  const defaultProviderId = useAiSettingsStore((state) => state.defaultProviderId);
  const setDefaultProvider = useAiSettingsStore((state) => state.setDefaultProvider);
  const updateProvider = useAiSettingsStore((state) => state.updateProvider);
  const [open, setOpen] = useState(false);
  const routeSnapshot = useLlmRoutesStore((state) => state.snapshot);
  const hydrateRoutes = useLlmRoutesStore((state) => state.hydrate);
  const saveRoutes = useLlmRoutesStore((state) => state.save);
  useEffect(() => { if (!routeSnapshot && isTauriRuntime()) void hydrateRoutes(); }, [routeSnapshot, hydrateRoutes]);
  const modelsByRoute = useLlmRoutesStore((state) => state.modelsByRoute);
  const routeStatus = useLlmRoutesStore((state) => state.status);
  const routeError = useLlmRoutesStore((state) => state.error);
  const nativeRouteMode = isTauriRuntime();
  const routeProviders = useMemo(() => (routeSnapshot?.routes.flatMap(route =>
    (modelsByRoute[route.id] ?? []).map(resolved => ({
      model: resolved.modelId, modelDefinition: modelDefinitionOf(resolved),
      id: route.id, routeRevision: route.revision, name: route.displayName, preset: (route.presetId === 'generic' ? 'custom' : route.presetId) as AiProviderPreset,
      kind: route.adapterId === 'responses' ? 'openAi' as const : route.adapterId === 'ollama' ? 'ollama' as const : 'openAiCompatible' as const,
      profile: resolved.profile, baseUrl: route.baseUrl,
      reasoningEffort: route.defaults?.modelId === resolved.modelId ? route.defaults.reasoningEffort : undefined,
      requiresApiKey: route.auth.kind === 'keychain',
    }))) ?? []), [routeSnapshot,modelsByRoute]);
  const availableProviders = routeSnapshot ? routeProviders : nativeRouteMode ? [] : providers;
  const [pane, setPane] = useState<ModelMenuPane>('root');
  const [search, setSearch] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const paneNavigationItemRef = useRef<HTMLElement | null>(null);
  // The model pane pins its height to the tallest content seen in the current
  // open: filtering keeps the popup (and the search field) in place, while a
  // short model list keeps a content-sized popup without dead space.
  const [modelPaneHeight, setModelPaneHeight] = useState<number>();
  const tallestModelPaneRef = useRef(0);
  const groups = useMemo(() => groupProviders(availableProviders), [availableProviders]);
  const filteredGroups = useMemo(() => {
    const query = search.trim().toLowerCase();
    return groups.map(group => ({
      ...group,
      providers: group.providers.filter(provider =>
        [group.label, provider.model, provider.modelDefinition?.displayName ?? '']
          .some(value => value.toLowerCase().includes(query))),
    })).filter(group => group.providers.length > 0);
  }, [groups, search]);
  useEffect(() => {
    if (pane === 'model') searchRef.current?.focus();
  }, [pane]);
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [search, pane]);
  useLayoutEffect(() => {
    if (!open || pane !== 'model') return;
    const menu = listRef.current?.closest<HTMLElement>('.ai-model-menu');
    const body = listRef.current?.querySelector<HTMLElement>('[data-slot="ai-model-menu-body"]');
    if (!menu || !body) return;
    const searchArea = menu.querySelector<HTMLElement>('[data-slot="ai-model-search"]');
    const separatorArea = menu.querySelector<HTMLElement>('[data-slot="ai-model-search-separator"]');
    const contentHeight = (searchArea?.offsetHeight ?? 0) + (separatorArea?.offsetHeight ?? 0) + body.offsetHeight;
    // jsdom reports zero-sized layout; keep the popup content-sized there.
    if (contentHeight <= 0) return;
    const available = Number.parseFloat(getComputedStyle(menu).getPropertyValue('--available-height'));
    const limit = Math.min(MODEL_MENU_HEIGHT_LIMIT, Number.isFinite(available) ? available : MODEL_MENU_HEIGHT_LIMIT);
    tallestModelPaneRef.current = Math.max(tallestModelPaneRef.current, contentHeight);
    const next = Math.min(limit, tallestModelPaneRef.current);
    setModelPaneHeight(current => (current === next ? current : next));
  }, [open, pane, filteredGroups]);
  useEffect(() => {
    if (!open) return;
    tallestModelPaneRef.current = 0;
    setModelPaneHeight(undefined);
  }, [open]);
  const defaultSelection=routeSnapshot?.defaultSelection;
  const defaultProvider = availableProviders.find((provider) => defaultSelection ? provider.id===defaultSelection.routeId && provider.model===defaultSelection.modelId : provider.id === defaultProviderId)
    ?? availableProviders[0];
  const current: AiProviderProfile | undefined = selection
    ? { name: selection.id, preset: 'custom' as const, ...availableProviders.find((item) => item.id === selection.id && item.model === selection.model), ...selection }
    : defaultProvider;
  const browserResolution=useResolvedModel(!routeSnapshot ? current : undefined);
  const [validatedModel,setValidatedModel]=useState<import('@/lib/ai/provider-contract').ResolvedModel>();
  const [selectionError,setSelectionError]=useState<string>();
  useEffect(()=>{
    if(!routeSnapshot||!current){setValidatedModel(undefined);setSelectionError(undefined);return;}
    let cancelled=false; setValidatedModel(undefined); setSelectionError(undefined);
    void invokeResolveAiSelection({routeId:current.id,modelId:current.model,reasoningEffort:current.reasoningEffort},current.routeRevision ?? routeSnapshot.revision)
      .then(model=>{if(!cancelled)setValidatedModel(model);})
      .catch(error=>{if(!cancelled)setSelectionError(`INVALID_MODEL_SELECTION: ${String(error)}`);});
    return()=>{cancelled=true;};
  },[routeSnapshot,current?.id,current?.model,current?.reasoningEffort,current?.routeRevision]);
  const resolved = routeSnapshot ? validatedModel : browserResolution.status==='ready'?browserResolution.model:undefined;
  const reasoningOptions = routeSnapshot ? (resolved?.reasoning.map(option=>option.id) ?? []) : (current ? reasoningEffortOptions(current) : []);
  const candidateReasoning=!routeSnapshot&&current ? effectiveReasoningEffort(current) : undefined;
  const reasoning = current?.reasoningEffort ? (reasoningOptions.includes(current.reasoningEffort) ? current.reasoningEffort : undefined) : candidateReasoning;
  const modelLabel = current?.modelDefinition?.displayName?.trim()
    || current?.model.trim()
    || t('ai.modelMissing');
  const reasoningLabel = reasoning
    ? resolved?.reasoning.find(o => o.id === reasoning)?.displayName ?? (REASONING_LABEL_KEYS[reasoning] ? t(REASONING_LABEL_KEYS[reasoning]) : reasoning)
    : t('ai.reasoningEffort.default');
  const hasReasoning = reasoningOptions.length > 0;
  const triggerLabel = hasReasoning
    ? `${modelLabel} · ${reasoningLabel}`
    : modelLabel;

  const close = (): void => {
    paneNavigationItemRef.current = null;
    setOpen(false);
  };

  if (!disabled && onConfigureModel && !current?.model.trim()
    && (!nativeRouteMode || routeStatus === 'ready' || routeStatus === 'error')) {
    return (
      <AiControlTooltip className="max-w-full flex-[0_1_auto]" label={t('ai.modelMissing')}>
        <Button type="button" variant="ghost" size="xs" className={MODEL_TRIGGER_CLASS} onClick={onConfigureModel}>
          <span className="ai-model-trigger-name min-w-0 truncate">{t('ai.workspace.model.configure')}</span>
        </Button>
      </AiControlTooltip>
    );
  }

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(nextOpen, details) => {
        // Drag-release activation removes the root item before Base UI's
        // document mouseup handler checks whether that same target is inside.
        if (!nextOpen && details.reason === 'cancel-open'
          && details.event.target instanceof Node
          && paneNavigationItemRef.current?.contains(details.event.target)) {
          details.cancel();
          return;
        }
        paneNavigationItemRef.current = null;
        setOpen(nextOpen);
        // Keep the current content and geometry throughout the exit animation.
        // Reset navigation only when a new opening begins.
        if (nextOpen) {
          setPane('root');
          setSearch('');
        }
      }}
    >
      <AiControlTooltip menuOpen={open} controlDisabled={disabled || current === undefined || groups.length === 0}
        className="max-w-full flex-[0_1_auto]"
        label={t('ai.workspace.model.trigger', { selection: triggerLabel })}>
      <DropdownMenuTrigger
        render={(
          <Button
            variant="ghost"
            size="xs"
            className={MODEL_TRIGGER_CLASS}
            disabled={disabled || current === undefined || groups.length === 0}
            aria-label={t('ai.workspace.model.trigger', { selection: triggerLabel })}
          />
        )}
      >
        <span className="ai-model-trigger-name min-w-0 max-w-60 flex-[0_1_auto] truncate">{modelLabel}</span>
        {hasReasoning && (
          <span className="ai-model-trigger-reasoning min-w-0 shrink-0 truncate @max-[640px]/ai-workspace:hidden">{reasoningLabel}</span>
        )}
        <ChevronDownIcon
          data-icon="inline-end"
          data-open={open ? '' : undefined}
        />
      </DropdownMenuTrigger>
      </AiControlTooltip>
      <DropdownMenuContent
        side="top"
        sideOffset={8}
        align="end"
        data-pane={pane}
        className="ai-model-menu flex max-h-[min(380px,var(--available-height))] w-max min-w-56 max-w-[min(420px,calc(100vw-16px))] flex-col overflow-hidden p-0"
        style={pane === 'model' && modelPaneHeight !== undefined ? { height: modelPaneHeight } : undefined}
        aria-label={t('ai.workspace.model.menu')}
        onKeyDownCapture={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (pane === 'model' && event.key === 'ArrowUp'
            && event.target === listRef.current?.querySelector('[role="menuitemradio"]')) {
            event.preventDefault();
            event.stopPropagation();
            searchRef.current?.focus();
            return;
          }
          if (event.key !== 'Escape' || pane === 'root') return;
          event.preventDefault();
          event.stopPropagation();
          if (pane === 'model' && search) {
            setSearch('');
            searchRef.current?.focus();
          } else {
            setPane('root');
          }
        }}
      >
        {pane === 'model' && (
          <>
            <div className="shrink-0 px-[3px] py-1" data-slot="ai-model-search">
              <InputGroup className="ai-model-search-input h-[30px]">
                <InputGroupInput
                  className="h-7 min-w-0 pr-2 pl-1"
                  ref={searchRef}
                  value={search}
                  placeholder={t('ai.workspace.model.search')}
                  aria-label={t('ai.workspace.model.search')}
                  onChange={event => setSearch(event.target.value)}
                  onKeyDown={event => {
                    event.stopPropagation();
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      listRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]')?.focus();
                    }
                  }}
                />
                <InputGroupAddon><SearchIcon /></InputGroupAddon>
              </InputGroup>
            </div>
            <div className="shrink-0 px-2" data-slot="ai-model-search-separator">
              <Separator />
            </div>
          </>
        )}
        <div ref={listRef} data-slot="ai-model-menu-scroll" className="min-h-0 flex-auto overflow-x-hidden overflow-y-auto">
          <div data-slot="ai-model-menu-body" className={cn('p-[3px]', pane === 'model' && filteredGroups.length === 0 && 'flex min-h-full flex-col')}>
          {(routeStatus==='error'||selectionError||(routeSnapshot && !resolved)) && <DropdownMenuGroup><DropdownMenuLabel role="status">{aiErrorMessage((routeStatus==='error' ? routeError : selectionError) ?? t('settings.ai.capabilitiesLoading'), t)}</DropdownMenuLabel></DropdownMenuGroup>}
          {pane === 'root' && (
            <DropdownMenuGroup>
              <DropdownMenuItem
                closeOnClick={false}
                className="ai-model-menu-cell min-h-9 min-w-56 gap-1 pr-[5px] pl-2 [&>:first-child]:flex-1"
                onClick={(event) => {
                  paneNavigationItemRef.current = event.currentTarget;
                  setPane('model');
                }}
              >
                <span>{t('ai.workspace.model.model')}</span>
                <span className="max-w-[250px] truncate" data-slot="ai-model-menu-value">{modelLabel}</span>
                <ChevronRightIcon />
              </DropdownMenuItem>
              {hasReasoning && (
                <DropdownMenuItem
                  closeOnClick={false}
                  className="ai-model-menu-cell min-h-9 min-w-56 gap-1 pr-[5px] pl-2 [&>:first-child]:flex-1"
                  onClick={(event) => {
                    paneNavigationItemRef.current = event.currentTarget;
                    setPane('reasoning');
                  }}
                >
                  <span>{t('ai.workspace.model.reasoning')}</span>
                  <span className="max-w-[250px] truncate" data-slot="ai-model-menu-value">{reasoningLabel}</span>
                  <ChevronRightIcon />
                </DropdownMenuItem>
              )}
            </DropdownMenuGroup>
          )}

          {pane === 'model' && filteredGroups.length === 0 && (
            <div role="status" className="flex min-h-0 flex-1 items-center justify-center">
              <EmptyState size="sm" title={t('ai.workspace.model.noResults')} />
            </div>
          )}
          {pane === 'model' && filteredGroups.map((group) => (
            <DropdownMenuGroup key={group.id}>
              <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={current ? `${current.id}\u0000${current.model}` : undefined}
                onValueChange={(value) => {
                  const [routeId, modelId]=value.split('\u0000'); const selected=availableProviders.find(p=>p.id===routeId&&p.model===modelId);
                  if (!selected) return;
                  const {name:_n,preset:_p,...config}=selected;
                  if (onSelect) void onSelect(config);
                  else if (routeSnapshot) void saveRoutes(routeSnapshot.routes,{routeId,modelId,reasoningEffort:selected.reasoningEffort}).then(close);
                  else if (!nativeRouteMode) setDefaultProvider(routeId);
                  if (onSelect || !routeSnapshot) close();
                }}
              >
                {group.providers.map((provider) => (
                  <DropdownMenuRadioItem
                    key={`${provider.id}:${provider.model}`}
                    value={`${provider.id}\u0000${provider.model}`}
                    closeOnClick
                    className="ai-model-menu-option min-h-[34px] gap-1 py-[5px] pl-2"
                  >
                    <span className="truncate">
                      {provider.modelDefinition?.displayName ?? provider.model}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          ))}

          {pane === 'reasoning' && current && (
            <DropdownMenuGroup>
              <DropdownMenuRadioGroup
                value={reasoning ?? 'provider-default'}
                onValueChange={(value) => {
                  const patch = {
                    reasoningEffort: value === 'provider-default'
                      ? undefined
                      : value as AiReasoningOption,
                  };
                  if (onSelect) {
                    const { name: _name, preset: _preset, ...config } = current;
                    void onSelect({ ...config, ...patch });
                  } else if (routeSnapshot) void saveRoutes(routeSnapshot.routes,{routeId:current.id,modelId:current.model,reasoningEffort:patch.reasoningEffort}).then(close);
                  else if (!nativeRouteMode) updateProvider(current.id, patch);
                  if (onSelect || !routeSnapshot) close();
                }}
              >
                <DropdownMenuRadioItem
                  value="provider-default"
                  closeOnClick
                  className="ai-model-menu-option min-h-[34px] gap-1 py-[5px] pl-2"
                >
                  <span>{t('ai.reasoningEffort.default')}</span>
                </DropdownMenuRadioItem>
                {reasoningOptions.map((option) => (
                  <DropdownMenuRadioItem
                    key={option}
                    value={option}
                    closeOnClick
                    className="ai-model-menu-option min-h-[34px] gap-1 py-[5px] pl-2"
                  >
                    <span>{resolved?.reasoning.find(o => o.id === option)?.displayName ?? option}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          )}
          </div>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
