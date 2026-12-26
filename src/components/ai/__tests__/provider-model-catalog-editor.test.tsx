import { useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { DiscoveredModel, ModelDefinition } from '@/lib/ai/provider-contract';
import {
  ProviderModelCatalogEditor,
  type ProviderModelDraft,
  validateProviderModels,
} from '../provider-model-catalog-editor';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, variables?: Record<string, string | number>) => variables
      ? `${key}:${Object.values(variables).join(':')}`
      : key,
  }),
}));

const definition: ModelDefinition = {
  contextWindow: 32_000,
  maxOutputTokens: 8_000,
  toolCalling: 'supported',
  textInput: 'supported',
  imageInput: 'unsupported',
  reasoning: [],
  compat: {
    protocol: 'openAiCompatible',
    cumulativeStream: false,
    supportsStreamUsage: true,
    nativeReasoning: false,
    splitReasoning: false,
    replayReasoningContent: false,
    thinkTagFallback: false,
    parallelToolCalls: true,
    strictSchema: true,
    preservesReasoningAcrossTurns: false,
    reasoningEncoding: 'none',
    clearThinking: false,
    defaultThinking: false,
  },
};

function Editor({ discover = async () => [] }: { discover?: () => Promise<DiscoveredModel[]> }) {
  const [models, setModels] = useState<ProviderModelDraft[]>([{ id: 'model-a', definition }]);
  const [defaultModel, setDefaultModel] = useState('model-a');
  return (
    <ProviderModelCatalogEditor
      models={models}
      defaultModelId={defaultModel}
      inherited={false}
      canReset
      disabled={false}
      discovering={false}
      onChange={(next) => {
        setModels(next);
        if (!next.some((model) => model.id === defaultModel)) setDefaultModel(next[0]?.id ?? '');
      }}
      onDefaultChange={setDefaultModel}
      onDiscover={discover}
      onReset={() => undefined}
    />
  );
}

describe('ProviderModelCatalogEditor', () => {
  it('renders a unified model list with inline default switching and progressive-disclosure editing', async () => {
    const user = userEvent.setup();
    render(<Editor />);

    expect(screen.queryByRole('combobox', { name: 'settings.ai.defaultModel' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('settings.ai.modelIdNumber:1')).not.toBeInTheDocument();
    const list = document.querySelector('[data-slot="model-catalog-list"]');
    expect(list).not.toBeNull();
    expect(within(list as HTMLElement).getByText('model-a')).toBeVisible();
    expect(within(list as HTMLElement).getByText('settings.ai.default')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'settings.ai.setDefault' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'settings.ai.addModel' }));
    const secondInput = screen.getByLabelText('settings.ai.modelIdNumber:2');
    expect(secondInput).toHaveFocus();
    expect(secondInput).toHaveClass('h-8');
    await user.type(secondInput, 'model-b');

    const setDefaultButton = screen.getByRole('button', { name: 'settings.ai.setDefault' });
    await user.click(setDefaultButton);

    const rows = document.querySelectorAll('[data-slot="model-catalog-row"]');
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).queryByText('settings.ai.default')).not.toBeInTheDocument();
    expect(within(rows[0] as HTMLElement).getByRole('button', { name: 'settings.ai.setDefault' })).toBeVisible();
    expect(within(rows[1] as HTMLElement).getByText('settings.ai.default')).toBeVisible();
  });

  it('places link catalog actions on the title row above the description without horizontal padding', () => {
    render(<Editor />);

    const resetButton = screen.getByRole('button', { name: 'settings.ai.resetModels' });
    const loadButton = screen.getByRole('button', { name: 'settings.ai.loadModels' });
    const title = screen.getByText('settings.ai.modelCatalog');
    const description = screen.getByText('settings.ai.modelCatalogDescription');

    expect(resetButton).toHaveAttribute('data-variant', 'link');
    expect(loadButton).toHaveAttribute('data-variant', 'link');
    expect(resetButton).toHaveClass('h-auto', 'px-0');
    expect(loadButton).toHaveClass('h-auto', 'px-0');
    expect(resetButton.closest('div')?.parentElement).toContainElement(title);
    expect(resetButton.closest('div')?.parentElement).not.toContainElement(description);
  });

  it('adds and edits a model row while naming duplicate model ids', async () => {
    const user = userEvent.setup();
    render(<Editor />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.addModel' }));
    const second = screen.getByLabelText('settings.ai.modelIdNumber:2');
    expect(second).toHaveFocus();
    await user.type(second, 'model-b');
    expect(second).toHaveValue('model-b');
    expect(screen.queryByText('settings.ai.modelIdRequired:2')).not.toBeInTheDocument();

    const advancedGroup = screen.getByLabelText('settings.ai.contextWindow').closest('[data-slot="field-group"]');
    const rowCard = advancedGroup?.closest('[data-slot="collapsible"]');
    expect(rowCard).toHaveClass('@container/model-row');
    expect(advancedGroup).not.toHaveClass('@container/model-row');
    expect(advancedGroup).toHaveClass('gap-3', '@min-[28rem]/model-row:grid', '@min-[28rem]/model-row:grid-cols-2');
    expect(screen.getByLabelText('settings.ai.requestOutput').closest('[data-slot="field"]'))
      .toHaveClass('@min-[28rem]/model-row:col-span-2');

    await user.clear(second);
    await user.type(second, 'model-a');
    expect(screen.getByText('settings.ai.modelIdDuplicate:2')).toHaveAttribute('role', 'alert');
    const duplicateRow = document.querySelectorAll('[data-slot="model-catalog-row"]')[1] as HTMLElement;
    expect(within(duplicateRow).queryByText('settings.ai.default')).not.toBeInTheDocument();
    expect(within(duplicateRow).queryByRole('button', { name: 'settings.ai.setDefault' })).not.toBeInTheDocument();
  });

  it('treats discovery as candidates and adopts only the selected new models', async () => {
    const user = userEvent.setup();
    const discover = vi.fn().mockResolvedValue([
      { id: 'model-a' },
      { id: 'model-b', name: 'Model B', contextWindow: 64_000, maxOutputTokens: 16_000, definition },
      { id: 'model-c' },
    ]);
    render(<Editor discover={discover} />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    const picker = screen.getByRole('dialog', { name: 'settings.ai.chooseModelsTitle' });
    expect(picker).toBeVisible();
    const knownCheckbox = screen.getByRole('checkbox', { name: 'model-a' });
    const knownRow = knownCheckbox.closest('[data-slot="field"]');
    const selectableCheckbox = screen.getByRole('checkbox', { name: /model-b/ });
    const selectableRow = selectableCheckbox.closest('[data-slot="field"]');
    expect(knownCheckbox).not.toBeChecked();
    expect(knownCheckbox).toHaveAttribute('aria-disabled', 'true');
    expect(knownCheckbox).toHaveClass('cursor-not-allowed', 'bg-muted-foreground/15');
    expect(knownRow).toHaveAttribute('data-disabled', 'true');
    expect(knownRow).toHaveClass('cursor-not-allowed');
    expect(knownRow).not.toHaveClass('hover:bg-accent');
    expect(knownRow).toHaveTextContent('settings.ai.modelAlreadyAdded');
    expect(selectableCheckbox).not.toBeChecked();
    expect(selectableRow).toHaveClass('hover:bg-accent');
    expect(screen.getByRole('checkbox', { name: 'model-c' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'settings.ai.addSelectedModels' })).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: /model-b/ }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.addSelectedModels' }));
    const rows = document.querySelectorAll('[data-slot="model-catalog-row"]');
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).getByText('model-a')).toBeVisible();
    expect(within(rows[1] as HTMLElement).getByText('Model B')).toBeVisible();
    expect(within(rows[1] as HTMLElement).getByText('model-b')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:2' }));
    expect(screen.getByLabelText('settings.ai.modelIdNumber:2')).toHaveValue('model-b');
    expect(screen.getByLabelText('settings.ai.modelNameNumber:2')).toHaveValue('Model B');
    expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(64_000);
    expect(screen.getByLabelText('settings.ai.maxOutput')).toHaveValue(16_000);
    expect(screen.queryByText('settings.ai.modelCustomFallbackHint')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.ai.modelAdvancedNumber:3' })).not.toBeInTheDocument();
  });

  it('does not bulk-select an oversized dynamic catalog', async () => {
    const user = userEvent.setup();
    const discover = vi.fn().mockResolvedValue(Array.from({ length: 75 }, (_value, index) => ({
      id: `model-${String(index + 1).padStart(2, '0')}`,
    })));
    render(<Editor discover={discover} />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    expect(await screen.findByText('settings.ai.modelSelectionLimit:50')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'settings.ai.selectAll' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.ai.addSelectedModels' })).toBeDisabled();
  });

  it('ignores backdrop clicks in the discovered model picker while allowing Escape to close', async () => {
    const user = userEvent.setup();
    const discover = vi.fn().mockResolvedValue([{ id: 'model-b' }]);
    render(<Editor discover={discover} />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await screen.findByRole('dialog', { name: 'settings.ai.chooseModelsTitle' });

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(screen.getByRole('dialog', { name: 'settings.ai.chooseModelsTitle' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.ai.chooseModelsTitle' })).toBeNull());
  });

  it('validates empty, duplicate, and invalid-capacity catalogs', () => {
    expect(validateProviderModels([])).toEqual({ kind: 'empty' });
    expect(validateProviderModels([{ id: '' }])).toEqual({ kind: 'missingId', index: 0 });
    expect(validateProviderModels([{ id: 'same' }, { id: 'same' }]))
      .toEqual({ kind: 'duplicateId', index: 1 });
    expect(validateProviderModels([{
      id: 'MiniMax-M3', contextWindow: 128_000, maxOutputTokens: 128_000, requestOutputTokens: 128_000,
    }])).toEqual({ kind: 'invalidBudget', index: 0 });
    expect(validateProviderModels([{
      id: 'MiniMax-M3', contextWindow: 128_000, maxOutputTokens: 121_600, requestOutputTokens: 121_600,
    }])).toEqual({ kind: 'invalidBudget', index: 0 });
    expect(validateProviderModels([{
      id: 'MiniMax-M3', contextWindow: 128_000, maxOutputTokens: 8_192,
    }])).toBeUndefined();
    expect(validateProviderModels([{
      id: 'bad-capacity',
      definition: { ...definition, maxOutputTokens: definition.contextWindow + 1, requestOutputTokens: definition.contextWindow + 1 },
    }])).toEqual({ kind: 'invalidBudget', index: 0 });
    expect(validateProviderModels([{
      id: 'bad-vision-budget',
      contextWindow: 2_000,
      definition: {
        ...definition,
        imageInput: 'supported',
        vision: {
          maxRequestImages: 1,
          maxRequestImageBytes: 1024,
          reservedTokensPerImage: 4_096,
          imageTokenBudgetPolicy: 'fixture',
        },
      },
    }])).toEqual({ kind: 'invalidDefinition', index: 0 });
    expect(validateProviderModels([{
      id: 'override-enable-image',
      imageInput: 'supported',
      definition,
    }])).toBeUndefined();
    expect(validateProviderModels([{
      id: 'override-disable-image',
      contextWindow: 2_000,
      imageInput: 'unsupported',
      definition: {
        ...definition,
        imageInput: 'supported',
        vision: {
          maxRequestImages: 1,
          maxRequestImageBytes: 1024,
          reservedTokensPerImage: 4_096,
          imageTokenBudgetPolicy: 'fixture',
        },
      },
    }])).toBeUndefined();
  });

  it('lets users toggle image input and carries discovered image support into the draft', async () => {
    const user = userEvent.setup();
    const discover = vi.fn().mockResolvedValue([
      { id: 'MiniMax/MiniMax-M4', imageInput: 'supported' as const },
    ]);
    render(<Editor discover={discover} />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    const firstSwitch = screen.getByRole('switch', { name: 'settings.ai.imageSupport' });
    expect(firstSwitch).not.toBeChecked();
    await user.click(firstSwitch);
    expect(firstSwitch).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));

    await user.click(screen.getByRole('button', { name: 'settings.ai.loadModels' }));
    await user.click(await screen.findByRole('checkbox', { name: 'MiniMax/MiniMax-M4' }));
    await user.click(screen.getByRole('button', { name: 'settings.ai.addSelectedModels' }));

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:2' }));
    expect(screen.getByRole('switch', { name: 'settings.ai.imageSupport' })).toBeChecked();
    expect(screen.getByText('settings.ai.imageSupportDescription')).toBeVisible();
  });

  it('reflects resolved built-in image support on an undeclared default model until overridden', async () => {
    const user = userEvent.setup();
    function BuiltinDefaultEditor() {
      const [models, setModels] = useState<ProviderModelDraft[]>([{ id: 'MiniMax-M4' }]);
      return (
        <ProviderModelCatalogEditor
          models={models}
          defaultModelId="MiniMax-M4"
          defaultModelImageInput="supported"
          inherited
          canReset={false}
          disabled={false}
          discovering={false}
          onChange={setModels}
          onDefaultChange={() => undefined}
          onDiscover={async () => []}
          onReset={() => undefined}
        />
      );
    }
    render(<BuiltinDefaultEditor />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    const imageSwitch = screen.getByRole('switch', { name: 'settings.ai.imageSupport' });
    expect(imageSwitch).toBeChecked();

    await user.click(imageSwitch);
    expect(imageSwitch).not.toBeChecked();
  });

  it('shows collapsed spec summary, applies context presets, previews budgets, and resets a single model to baseline', async () => {
    const user = userEvent.setup();
    function BaselineEditor() {
      const [models, setModels] = useState<ProviderModelDraft[]>([{ id: 'model-a', definition }]);
      return (
        <ProviderModelCatalogEditor
          models={models}
          defaultModelId="model-a"
          baselineDefinitions={{ 'model-a': definition }}
          inherited
          canReset={false}
          disabled={false}
          discovering={false}
          onChange={setModels}
          onDefaultChange={() => undefined}
          onDiscover={async () => []}
          onReset={() => undefined}
        />
      );
    }
    render(<BaselineEditor />);

    expect(screen.getByText('settings.ai.modelSpecSummary:32K:8K')).toBeVisible();
    expect(screen.queryByText('settings.ai.modelSpecOverridden')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    await user.click(screen.getByRole('button', { name: '1M' }));
    expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(1_048_576);
    expect(screen.getByText('settings.ai.modelSpecOverridden')).toBeVisible();
    expect(document.querySelector('[data-slot="model-budget-preview"]')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'settings.ai.resetSingleModel' }));
    expect(screen.getByLabelText('settings.ai.contextWindow')).toHaveValue(32_000);
    expect(screen.queryByText('settings.ai.modelSpecOverridden')).not.toBeInTheDocument();
  });

  it('shows fallback defaults, live budget preview, and reset for unknown models without a declare button', async () => {
    const user = userEvent.setup();
    function UnknownModelEditor() {
      const [models, setModels] = useState<ProviderModelDraft[]>([{ id: 'custom-vllm-70b' }]);
      return (
        <ProviderModelCatalogEditor
          models={models}
          defaultModelId="custom-vllm-70b"
          catalogDefinitions={{ 'custom-vllm-70b': null }}
          inherited={false}
          canReset={false}
          disabled={false}
          discovering={false}
          onChange={setModels}
          onDefaultChange={() => undefined}
          onDiscover={async () => []}
          onReset={() => undefined}
        />
      );
    }
    render(<UnknownModelEditor />);

    expect(screen.getByText('settings.ai.modelSpecSummary:262K:32.8K')).toBeVisible();
    expect(screen.getByText('settings.ai.modelSpecDefaults')).toBeVisible();
    expect(screen.queryByText('settings.ai.modelSpecOverridden')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    const contextInput = screen.getByLabelText('settings.ai.contextWindow');
    const maxOutputInput = screen.getByLabelText('settings.ai.maxOutput');
    const requestOutputInput = screen.getByLabelText('settings.ai.requestOutput');
    expect(contextInput).toHaveValue(null);
    expect(contextInput).toHaveAttribute('placeholder', '262144');
    expect(maxOutputInput).toHaveValue(null);
    expect(maxOutputInput).toHaveAttribute('placeholder', '32768');
    expect(requestOutputInput).toHaveValue(null);
    expect(requestOutputInput).toHaveAttribute('placeholder', '16384');
    expect(document.querySelector('[data-slot="model-budget-preview"]')).toBeVisible();
    expect(screen.getByText('settings.ai.modelCustomFallbackHint')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'settings.ai.resetSingleModel' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '128K' }));
    expect(contextInput).toHaveValue(131_072);
    expect(screen.getByText('settings.ai.modelSpecOverridden')).toBeVisible();
    expect(screen.queryByText('settings.ai.modelSpecDefaults')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'settings.ai.resetSingleModel' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'settings.ai.resetSingleModel' }));
    expect(contextInput).toHaveValue(null);
    expect(screen.getByText('settings.ai.modelSpecDefaults')).toBeVisible();
  });

  it('clears a stale model definition when the model ID changes and validates fallback output limits', async () => {
    const user = userEvent.setup();
    render(<Editor />);

    await user.click(screen.getByRole('button', { name: 'settings.ai.modelAdvancedNumber:1' }));
    const idInput = screen.getByLabelText('settings.ai.modelIdNumber:1');
    await user.clear(idInput);
    await user.type(idInput, 'brand-new-model');
    expect(screen.getByText('settings.ai.modelSpecSummary:262K:32.8K')).toBeVisible();
    expect(screen.getByText('settings.ai.modelSpecDefaults')).toBeVisible();

    expect(validateProviderModels(
      [{ id: 'brand-new-model', requestOutputTokens: 40_000 }],
      { 'brand-new-model': null },
    )).toEqual({ kind: 'invalidDefinition', index: 0 });
  });
});
