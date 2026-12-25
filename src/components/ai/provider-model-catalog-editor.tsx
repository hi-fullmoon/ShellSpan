import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  SearchIcon,
  Trash2Icon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Dialog } from '@/components/ui/dialog';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { StableContent } from '@/components/ui/stable-content';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import { requestOutputTokenBudget, type DiscoveredModel, type ModelDefinition, type Support } from '@/lib/ai/provider-contract';

const MAX_DISCOVERY_SELECTION = 50;

const CONTEXT_WINDOW_PRESETS = [
  { label: '128K', value: 131_072 },
  { label: '256K', value: 262_144 },
  { label: '512K', value: 524_288 },
  { label: '1M', value: 1_048_576 },
] as const;

function formatCompactTokens(value: number): string {
  const scaled = (candidate: number): string => {
    const rounded = candidate >= 100 ? Math.round(candidate) : Math.round(candidate * 10) / 10;
    return String(rounded);
  };
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${scaled(value / 1_000)}K`;
  return `${scaled(value / 1_000_000)}M`;
}

function isModelOverriddenFromBaseline(
  model: ProviderModelDraft,
  baseline: ModelDefinition | undefined,
): boolean {
  if (!baseline) return false;
  const effectiveContext = model.contextWindow ?? model.definition?.contextWindow;
  const effectiveMaxOutput = model.maxOutputTokens ?? model.definition?.maxOutputTokens;
  const effectiveRequestOutput = model.requestOutputTokens ?? model.definition?.requestOutputTokens;
  const effectiveImageInput = model.imageInput ?? model.definition?.imageInput;
  const effectiveDisplayName = model.displayName === undefined
    ? model.definition?.displayName
    : model.displayName.trim() || undefined;
  return (
    (effectiveContext !== undefined && effectiveContext !== baseline.contextWindow)
    || (effectiveMaxOutput !== undefined && effectiveMaxOutput !== baseline.maxOutputTokens)
    || effectiveRequestOutput !== baseline.requestOutputTokens
    || (effectiveImageInput !== undefined && effectiveImageInput !== baseline.imageInput)
    || effectiveDisplayName !== baseline.displayName
  );
}

export interface ProviderModelDraft {
  id: string;
  displayName?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  requestOutputTokens?: number;
  imageInput?: Support;
  definition?: ModelDefinition;
}

function draftRequestOutputBudget(model: ProviderModelDraft): number | undefined {
  const contextWindow = model.contextWindow ?? model.definition?.contextWindow;
  const maxOutputTokens = model.maxOutputTokens ?? model.definition?.maxOutputTokens;
  const requestOutputTokens = model.requestOutputTokens ?? model.definition?.requestOutputTokens;
  return requestOutputTokens ?? (contextWindow !== undefined && maxOutputTokens !== undefined
    ? requestOutputTokenBudget({ contextWindow, maxOutputTokens }) : undefined);
}

export type ModelCatalogFailure =
  | { kind: 'empty' }
  | { kind: 'missingId'; index: number }
  | { kind: 'duplicateId'; index: number }
  | { kind: 'invalidBudget'; index: number }
  | { kind: 'invalidDefinition'; index: number };

export function validateProviderModels(models: readonly ProviderModelDraft[]): ModelCatalogFailure | undefined {
  if (models.length === 0) return { kind: 'empty' };
  const ids = new Set<string>();
  for (const [index, model] of models.entries()) {
    const id = model.id.trim();
    if (!id) return { kind: 'missingId', index };
    if (ids.has(id)) return { kind: 'duplicateId', index };
    ids.add(id);
    const definition = model.definition;
    const contextWindow = model.contextWindow ?? definition?.contextWindow;
    const maxOutputTokens = model.maxOutputTokens ?? definition?.maxOutputTokens;
    const requestOutputTokens = draftRequestOutputBudget(model);
    const hasExplicitImageOverride = model.imageInput !== undefined;
    const effectiveImageInput = model.imageInput ?? definition?.imageInput;
    const visionToValidate = hasExplicitImageOverride
      ? (effectiveImageInput === 'supported' ? definition?.vision : undefined)
      : definition?.vision;
    if (
      (contextWindow !== undefined && (!Number.isSafeInteger(contextWindow) || contextWindow <= 0))
      || (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0))
      || (requestOutputTokens !== undefined && (!Number.isSafeInteger(requestOutputTokens) || requestOutputTokens <= 0
        || (maxOutputTokens !== undefined && requestOutputTokens > maxOutputTokens)))
      || (visionToValidate !== undefined && (
        effectiveImageInput !== 'supported'
        || !Number.isSafeInteger(visionToValidate.maxRequestImages)
        || visionToValidate.maxRequestImages <= 0
        || visionToValidate.maxRequestImages > 20
        || !Number.isSafeInteger(visionToValidate.maxRequestImageBytes)
        || visionToValidate.maxRequestImageBytes <= 0
        || visionToValidate.maxRequestImageBytes > 20_971_520
        || !Number.isSafeInteger(visionToValidate.reservedTokensPerImage)
        || visionToValidate.reservedTokensPerImage <= 0
        || (contextWindow !== undefined && visionToValidate.reservedTokensPerImage > contextWindow)
        || !visionToValidate.imageTokenBudgetPolicy.trim()
      ))
      || (!hasExplicitImageOverride
        && definition !== undefined
        && (definition.imageInput === 'supported') !== Boolean(definition.vision))
    ) return { kind: 'invalidDefinition', index };
    if (contextWindow !== undefined && requestOutputTokens !== undefined
      && contextWindow - requestOutputTokens - Math.max(Math.floor(contextWindow / 20), 1_024) < 2) {
      return { kind: 'invalidBudget', index };
    }
  }
  return undefined;
}

interface ProviderModelCatalogEditorProps {
  models: readonly ProviderModelDraft[];
  defaultModelId: string;
  defaultModelImageInput?: Support;
  baselineDefinitions?: Readonly<Record<string, ModelDefinition>>;
  overriddenModelIds?: ReadonlySet<string>;
  initialExpandedModelIds?: readonly string[];
  inherited: boolean;
  canReset: boolean;
  disabled: boolean;
  hasProvider?: boolean;
  discovering: boolean;
  discoveryError?: string;
  onChange: (models: ProviderModelDraft[]) => void;
  onDefaultChange: (modelId: string) => void;
  onDiscover: () => Promise<DiscoveredModel[] | undefined>;
  onDeclare: (index: number) => Promise<void>;
  onReset: () => void;
}

function failureMessage(
  failure: ModelCatalogFailure | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string | undefined {
  if (!failure) return undefined;
  if (failure.kind === 'empty') return t('settings.ai.modelsRequired');
  const number = failure.index + 1;
  if (failure.kind === 'missingId') return t('settings.ai.modelIdRequired', { number });
  if (failure.kind === 'duplicateId') return t('settings.ai.modelIdDuplicate', { number });
  if (failure.kind === 'invalidBudget') return t('ai.error.modelInputBudgetInvalid');
  return t('settings.ai.modelDefinitionInvalid', { number });
}

export const ProviderModelCatalogEditor: React.FC<ProviderModelCatalogEditorProps> = ({
  models,
  defaultModelId,
  defaultModelImageInput,
  baselineDefinitions,
  overriddenModelIds,
  initialExpandedModelIds,
  inherited,
  canReset,
  disabled,
  hasProvider = true,
  discovering,
  discoveryError,
  onChange,
  onDefaultChange,
  onDiscover,
  onDeclare,
  onReset,
}) => {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => {
    if (!initialExpandedModelIds || initialExpandedModelIds.length === 0) return new Set();
    const targetIds = new Set(initialExpandedModelIds.map((id) => id.trim()).filter(Boolean));
    const indices = new Set<number>();
    models.forEach((model, index) => {
      if (targetIds.has(model.id.trim())) indices.add(index);
    });
    return indices;
  });
  const initialExpandedSignature = initialExpandedModelIds?.join('\u0000') ?? '';
  useEffect(() => {
    if (!initialExpandedSignature) return;
    const targetIds = new Set(initialExpandedSignature.split('\u0000').map((id) => id.trim()).filter(Boolean));
    if (targetIds.size === 0) return;
    setExpanded((current) => {
      const next = new Set(current);
      models.forEach((model, index) => {
        if (targetIds.has(model.id.trim())) next.add(index);
      });
      return next;
    });
  }, [initialExpandedSignature, models.length]);
  const [candidates, setCandidates] = useState<readonly DiscoveredModel[]>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState('');
  const [pickerError, setPickerError] = useState<string>();
  const pendingFocusIndex = useRef<number | null>(null);
  const modelIdInputs = useRef<Map<number, HTMLInputElement>>(new Map());
  useEffect(() => { setPickerError(undefined); }, [models, discoveryError]);
  useEffect(() => {
    const targetIndex = pendingFocusIndex.current;
    if (targetIndex === null) return;
    const input = modelIdInputs.current.get(targetIndex);
    if (!input) return;
    pendingFocusIndex.current = null;
    input.focus();
    input.scrollIntoView?.({ block: 'nearest' });
  }, [models.length]);
  const failure = validateProviderModels(models);
  const visibleCandidates = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return candidates ?? [];
    return (candidates ?? []).filter((model) => model.id.toLowerCase().includes(normalized)
      || model.name?.toLowerCase().includes(normalized) === true);
  }, [candidates, query]);
  const knownIds = useMemo(() => new Set(models.map((model) => model.id)), [models]);
  const selectableVisible = visibleCandidates.filter((model) => !knownIds.has(model.id));
  const allVisibleSelected = selectableVisible.length > 0
    && selectableVisible.every((model) => selected.has(model.id));

  const patchModel = (index: number, patch: Partial<ProviderModelDraft>): void => {
    onChange(models.map((model, at) => at === index ? { ...model, ...patch } : model));
  };

  const removeModel = (index: number): void => {
    onChange(models.filter((_model, at) => at !== index));
    setExpanded((current) => {
      const next = new Set<number>();
      for (const at of current) {
        if (at < index) next.add(at);
        if (at > index) next.add(at - 1);
      }
      return next;
    });
  };

  const openPicker = async (): Promise<void> => {
    setPickerError(undefined);
    try {
      const found = await onDiscover();
      if (found === undefined) return;
      const unique = [...new Map(found.map((model) => [model.id, model])).values()];
      if (unique.length === 0) {
        setPickerError(t('settings.ai.modelsDiscoveryEmpty'));
        return;
      }
      setCandidates(unique);
      setSelected(new Set());
      setQuery('');
    } catch (error) {
      setPickerError(error instanceof Error ? error.message : String(error));
    }
  };

  const closePicker = (): void => {
    setCandidates(undefined);
    setSelected(new Set());
    setQuery('');
  };

  const adoptSelected = (): void => {
    const byId = new Map(models.map((model) => [model.id, model]));
    for (const candidate of candidates ?? []) {
      if (!selected.has(candidate.id) || byId.has(candidate.id)) continue;
      byId.set(candidate.id, {
        id: candidate.id,
        ...(candidate.name ? { displayName: candidate.name } : {}),
        ...(candidate.contextWindow ? { contextWindow: candidate.contextWindow } : {}),
        ...(candidate.maxOutputTokens ? { maxOutputTokens: candidate.maxOutputTokens } : {}),
        ...(candidate.imageInput ? { imageInput: candidate.imageInput } : {}),
        ...(candidate.definition ? { definition: candidate.definition } : {}),
      });
    }
    onChange([...byId.values()]);
    closePicker();
  };

  const toggleVisible = (): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (selectableVisible.every((model) => current.has(model.id))) {
        for (const model of selectableVisible) next.delete(model.id);
        return next;
      }
      for (const model of selectableVisible) {
        if (next.size >= MAX_DISCOVERY_SELECTION) break;
        next.add(model.id);
      }
      return next;
    });
  };

  const defaultModelItems = useMemo(
    () => models
      .filter((model) => model.id.trim())
      .map((model) => ({
        value: model.id,
        label: model.displayName?.trim() || model.id,
      })),
    [models],
  );

  return (
    <section className="flex flex-col gap-3" aria-label={t('settings.ai.modelCatalog')}>
      <div className="@container/catalog-header flex flex-col gap-1">
        <div className="flex flex-col gap-y-1.5 @min-[28rem]/catalog-header:flex-row @min-[28rem]/catalog-header:items-center @min-[28rem]/catalog-header:justify-between @min-[28rem]/catalog-header:gap-x-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-xs font-medium text-foreground">{t('settings.ai.modelCatalog')}</span>
            {hasProvider && (
              <span className="text-xs text-muted-foreground">
                {t(inherited ? 'settings.ai.modelsInherited' : 'settings.ai.modelsCustomized')}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 @min-[28rem]/catalog-header:shrink-0 @min-[28rem]/catalog-header:flex-row-reverse">
            {!inherited && canReset && (
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto px-0 text-muted-foreground hover:text-foreground"
                disabled={disabled}
                onClick={onReset}
              >
                {t('settings.ai.resetModels')}
              </Button>
            )}
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto px-0"
              disabled={disabled || discovering}
              aria-busy={discovering || undefined}
              onClick={() => void openPicker()}
            >
              <StableContent className="justify-items-start @min-[28rem]/catalog-header:justify-items-end" active={discovering ? 1 : 0} variants={[
                <span>{t('settings.ai.loadModels')}</span>,
                <span className="inline-flex items-center gap-1">
                  <Spinner className={discovering ? undefined : 'animate-none'} data-icon="inline-start" aria-hidden="true" />
                  {t('settings.ai.loadingModels')}
                </span>,
              ]} />
            </Button>
          </div>
        </div>
        <span className="text-xs text-muted-foreground">{t('settings.ai.modelCatalogDescription')}</span>
      </div>

      <Field>
        <FieldLabel htmlFor="ai-provider-default-model">{t('settings.ai.defaultModel')}</FieldLabel>
        <Select items={defaultModelItems} value={defaultModelId || null} onValueChange={(value) => value && onDefaultChange(value)}>
          <SelectTrigger
            id="ai-provider-default-model"
            size="sm"
            className="h-8!"
            disabled={disabled || defaultModelItems.length === 0}
          >
            <SelectValue placeholder={t('settings.ai.chooseDefaultModel')} />
          </SelectTrigger>
          <SelectContent align="start" alignItemWithTrigger={false}>
            <SelectGroup>
              {defaultModelItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </Field>

      <TooltipProvider delay={200}>
      <div className="flex flex-col gap-2">
        {models.map((model, index) => {
          const open = expanded.has(index);
          const idInvalid = failure?.kind !== 'empty' && failure?.index === index
            && (failure.kind === 'missingId' || failure.kind === 'duplicateId');
          const definitionInvalid = (failure?.kind === 'invalidDefinition' || failure?.kind === 'invalidBudget') && failure.index === index;
          const trimmedId = model.id.trim();
          const baseline = trimmedId ? baselineDefinitions?.[trimmedId] : undefined;
          const effectiveContext = model.contextWindow ?? model.definition?.contextWindow;
          const effectiveMaxOutput = model.maxOutputTokens ?? model.definition?.maxOutputTokens;
          const effectiveRequestOutput = draftRequestOutputBudget(model);
          const effectiveImageInput = model.imageInput
            ?? model.definition?.imageInput
            ?? (trimmedId === defaultModelId ? defaultModelImageInput : undefined);
          const isOverridden = Boolean(
            (trimmedId && overriddenModelIds?.has(trimmedId))
            || isModelOverriddenFromBaseline(model, baseline),
          );
          const safetyReserve = effectiveContext !== undefined
            ? Math.max(Math.floor(effectiveContext / 20), 1_024)
            : undefined;
          const usableInput = effectiveContext !== undefined
            && effectiveRequestOutput !== undefined
            && safetyReserve !== undefined
            ? effectiveContext - effectiveRequestOutput - safetyReserve
            : undefined;
          return (
            <Collapsible
              key={index}
              open={open}
              onOpenChange={(nextOpen) => setExpanded((current) => {
                const next = new Set(current);
                if (nextOpen) next.add(index);
                else next.delete(index);
                return next;
              })}
              className="@container/model-row rounded-xl border-[0.5px] border-border/60 bg-muted/20"
            >
              <FieldGroup className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] items-end gap-1 p-2">
                <Field data-invalid={idInvalid || undefined}>
                  <FieldLabel className="sr-only" htmlFor={`ai-model-id-${index}`}>
                    {t('settings.ai.modelIdNumber', { number: index + 1 })}
                  </FieldLabel>
                  <Input
                    ref={(node) => {
                      if (node) modelIdInputs.current.set(index, node);
                      else modelIdInputs.current.delete(index);
                    }}
                    id={`ai-model-id-${index}`}
                    value={model.id}
                    aria-invalid={idInvalid || undefined}
                    placeholder={t('settings.ai.modelId')}
                    disabled={disabled}
                    className="h-8 bg-transparent"
                    autoCapitalize="none"
                    autoCorrect="off"
                    onChange={(event) => patchModel(index, { id: event.target.value })}
                  />
                </Field>
                <Field>
                  <FieldLabel className="sr-only" htmlFor={`ai-model-name-${index}`}>
                    {t('settings.ai.modelNameNumber', { number: index + 1 })}
                  </FieldLabel>
                  <Input
                    id={`ai-model-name-${index}`}
                    value={model.displayName ?? ''}
                    placeholder={t('settings.ai.modelName')}
                    disabled={disabled}
                    className="h-8 bg-transparent"
                    onChange={(event) => patchModel(index, {
                      displayName: event.target.value,
                    })}
                  />
                </Field>
                <div className="flex items-center gap-1">
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <CollapsibleTrigger
                        render={(
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t('settings.ai.modelAdvancedNumber', { number: index + 1 })}
                          />
                        )}
                      />
                    )}
                  >
                    <ChevronDownIcon className={cn('transition-transform', open && 'rotate-180')} />
                  </TooltipTrigger>
                  <TooltipContent>{t('settings.ai.modelCapacityTooltip')}</TooltipContent>
                </Tooltip>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('settings.ai.removeModelNumber', { number: index + 1 })}
                  disabled={disabled}
                  onClick={() => removeModel(index)}
                >
                  <Trash2Icon />
                </Button>
                </div>
              </FieldGroup>
              {effectiveContext !== undefined && effectiveMaxOutput !== undefined && (
                <div
                  data-slot="model-spec-summary"
                  className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-2.5 pb-2 text-[11px] text-muted-foreground"
                >
                  <span>
                    {t('settings.ai.modelSpecSummary', {
                      context: formatCompactTokens(effectiveContext),
                      output: formatCompactTokens(effectiveMaxOutput),
                    })}
                  </span>
                  {effectiveImageInput === 'supported' && (
                    <span>· {t('settings.ai.modelSpecVision')}</span>
                  )}
                  {isOverridden && (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                      {t('settings.ai.modelSpecOverridden')}
                    </Badge>
                  )}
                </div>
              )}
              <CollapsibleContent>
                <FieldGroup className="gap-3 border-t-[0.5px] border-border/50 p-3 @min-[28rem]/model-row:grid @min-[28rem]/model-row:grid-cols-2">
                  <Field data-invalid={definitionInvalid || undefined}>
                    <FieldLabel htmlFor={`ai-model-context-${index}`}>{t('settings.ai.contextWindow')}</FieldLabel>
                    <Input
                      id={`ai-model-context-${index}`}
                      type="number"
                      min={1}
                      step={1}
                      value={model.contextWindow ?? model.definition?.contextWindow ?? ''}
                      aria-invalid={definitionInvalid || undefined}
                      disabled={disabled}
                      onChange={(event) => patchModel(index, {
                        contextWindow: event.target.value ? Number(event.target.value) : undefined,
                      })}
                    />
                    <div className="flex flex-wrap items-center gap-1 pt-1">
                      {CONTEXT_WINDOW_PRESETS.map((preset) => (
                        <Button
                          key={preset.label}
                          type="button"
                          variant={effectiveContext === preset.value ? 'default' : 'soft'}
                          size="xs"
                          disabled={disabled}
                          onClick={() => patchModel(index, { contextWindow: preset.value })}
                        >
                          {preset.label}
                        </Button>
                      ))}
                    </div>
                  </Field>
                  <Field data-invalid={definitionInvalid || undefined}>
                    <FieldLabel htmlFor={`ai-model-output-${index}`}>{t('settings.ai.maxOutput')}</FieldLabel>
                    <Input
                      id={`ai-model-output-${index}`}
                      type="number"
                      min={1}
                      step={1}
                      value={model.maxOutputTokens ?? model.definition?.maxOutputTokens ?? ''}
                      aria-invalid={definitionInvalid || undefined}
                      disabled={disabled}
                      onChange={(event) => patchModel(index, {
                        maxOutputTokens: event.target.value ? Number(event.target.value) : undefined,
                      })}
                    />
                  </Field>
                  <Field
                    className="@min-[28rem]/model-row:col-span-2"
                    data-invalid={definitionInvalid || undefined}
                  >
                    <FieldLabel htmlFor={`ai-model-request-output-${index}`}>{t('settings.ai.requestOutput')}</FieldLabel>
                    <Input
                      id={`ai-model-request-output-${index}`}
                      type="number"
                      min={1}
                      max={model.maxOutputTokens ?? model.definition?.maxOutputTokens}
                      step={1}
                      value={effectiveRequestOutput ?? ''}
                      aria-invalid={definitionInvalid || undefined}
                      disabled={disabled}
                      onChange={(event) => patchModel(index, {
                        requestOutputTokens: event.target.value ? Number(event.target.value) : undefined,
                      })}
                    />
                    <FieldDescription>{t('settings.ai.requestOutputDescription')}</FieldDescription>
                    {usableInput !== undefined && usableInput >= 2 && effectiveRequestOutput !== undefined && (
                      <FieldDescription data-slot="model-budget-preview" className="text-foreground/80">
                        {t('settings.ai.modelBudgetPreview', {
                          input: formatCompactTokens(usableInput),
                          compaction: formatCompactTokens(Math.floor(usableInput * 0.75)),
                          output: formatCompactTokens(effectiveRequestOutput),
                        })}
                      </FieldDescription>
                    )}
                  </Field>
                  <Field className="@min-[28rem]/model-row:col-span-2">
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <FieldLabel
                          htmlFor={`ai-model-image-input-${index}`}
                          className="cursor-pointer text-foreground"
                        >
                          {t('settings.ai.imageSupport')}
                        </FieldLabel>
                        <FieldDescription id={`ai-model-image-input-${index}-description`}>
                          {t('settings.ai.imageSupportDescription')}
                        </FieldDescription>
                      </div>
                      <Switch
                        id={`ai-model-image-input-${index}`}
                        size="sm"
                        checked={effectiveImageInput === 'supported'}
                        disabled={disabled}
                        aria-describedby={`ai-model-image-input-${index}-description`}
                        onCheckedChange={(checked) => patchModel(index, {
                          imageInput: checked ? 'supported' : 'unsupported',
                        })}
                      />
                    </div>
                  </Field>
                  {baseline && isOverridden && (
                    <div className="flex justify-end @min-[28rem]/model-row:col-span-2">
                      <Button
                        type="button"
                        variant="link"
                        size="xs"
                        className="h-auto px-0 text-muted-foreground hover:text-foreground"
                        disabled={disabled}
                        onClick={() => patchModel(index, {
                          displayName: baseline.displayName,
                          contextWindow: undefined,
                          maxOutputTokens: undefined,
                          requestOutputTokens: undefined,
                          imageInput: undefined,
                          definition: baseline,
                        })}
                      >
                        {t('settings.ai.resetSingleModel')}
                      </Button>
                    </div>
                  )}
                  {!model.definition && (
                    <Field className="@min-[28rem]/model-row:col-span-2">
                      <FieldDescription>{t('settings.ai.modelUsesCatalog')}</FieldDescription>
                      <Button
                        type="button"
                        variant="soft"
                        size="xs"
                        disabled={disabled || !model.id.trim()}
                        onClick={() => void onDeclare(index)}
                      >
                        {t('settings.ai.declareModel')}
                      </Button>
                    </Field>
                  )}
                </FieldGroup>
              </CollapsibleContent>
            </Collapsible>
          );
        })}
      </div>
      </TooltipProvider>

      <Button
        type="button"
        variant="soft"
        size="sm"
        className="w-full"
        disabled={disabled}
        onClick={() => {
          pendingFocusIndex.current = models.length;
          onChange([...models, { id: '' }]);
        }}
      >
        {t('settings.ai.addModel')}
      </Button>
      {hasProvider && <FieldError>{failureMessage(failure, t)}</FieldError>}
      {(pickerError ?? discoveryError) && <FieldError>{pickerError ?? discoveryError}</FieldError>}

      <Dialog open={candidates !== undefined} disablePointerDismissal onOpenChange={(open) => { if (!open) closePicker(); }}>
        <CompactDialogContent className="max-w-lg border-border/60 bg-card sm:rounded-2xl" showCloseButton={false}>
          <CompactDialogHeader
            title={t('settings.ai.chooseModelsTitle')}
            description={t('settings.ai.chooseModelsDescription')}
          />
          <CompactDialogBody className="gap-3">
            <div className="flex items-center gap-2">
              <InputGroup className="flex-1">
                <InputGroupAddon><SearchIcon /></InputGroupAddon>
                <InputGroupInput
                  type="search"
                  value={query}
                  aria-label={t('settings.ai.searchModels')}
                  placeholder={t('settings.ai.searchModels')}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </InputGroup>
              {visibleCandidates.length <= MAX_DISCOVERY_SELECTION && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={selectableVisible.length === 0}
                  onClick={toggleVisible}
                >
                  {t(allVisibleSelected ? 'settings.ai.deselectAll' : 'settings.ai.selectAll')}
                </Button>
              )}
            </div>
            {(candidates?.length ?? 0) > MAX_DISCOVERY_SELECTION && (
              <FieldDescription>
                {t('settings.ai.modelSelectionLimit', { count: MAX_DISCOVERY_SELECTION })}
              </FieldDescription>
            )}
            {visibleCandidates.length === 0 ? (
              <p role="status" className="py-6 text-center text-xs text-muted-foreground">
                {t('settings.ai.modelNoResults')}
              </p>
            ) : (
              <div className="flex max-h-72 flex-col gap-1 overflow-y-auto">
                {visibleCandidates.map((model) => (
                  <Field
                    key={model.id}
                    className="flex-row items-center rounded-lg px-2.5 py-2 hover:bg-accent"
                  >
                    <Checkbox
                      id={`ai-model-candidate-${model.id}`}
                      checked={selected.has(model.id)}
                      disabled={knownIds.has(model.id)
                        || (!selected.has(model.id) && selected.size >= MAX_DISCOVERY_SELECTION)}
                      onCheckedChange={() => setSelected((current) => {
                        const next = new Set(current);
                        if (!next.delete(model.id)) next.add(model.id);
                        return next;
                      })}
                    />
                    <FieldLabel
                      htmlFor={`ai-model-candidate-${model.id}`}
                      className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-foreground"
                    >
                      <span className="truncate">{model.id}</span>
                      {model.name && <span className="truncate text-muted-foreground">{model.name}</span>}
                    </FieldLabel>
                  </Field>
                ))}
              </div>
            )}
          </CompactDialogBody>
          <CompactDialogFooter>
            <Button type="button" variant="soft" size="sm" onClick={closePicker}>
              {t('common.cancel')}
            </Button>
            <Button type="button" size="sm" className="rounded-lg" disabled={selected.size === 0} onClick={adoptSelected}>
              {t('settings.ai.addSelectedModels')}
            </Button>
          </CompactDialogFooter>
        </CompactDialogContent>
      </Dialog>
    </section>
  );
};
