import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@/tests/composer-editor-user';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiComposerSeat } from '@/components/ai/workspace/ai-composer-seat';
import { AiComposerModelSelector } from '@/components/ai/workspace/ai-composer-model-selector';
import '@/components/ai/styles/styles.css';
import { createAiComposerState, type AiComposerState } from '@/lib/ai/composer-machine';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (command: string, args?: Record<string, unknown>) => import('@/tests/llm-resolver-fixture')
    .then(({ fixtureResolve }) => fixtureResolve(command, args)),
}));

function Harness({
  initial,
  onSubmitGesture = vi.fn(),
  onStop = vi.fn(),
}: {
  initial: AiComposerState;
  onSubmitGesture?: (gesture: 'keyboard' | 'primary', accelerated: boolean) => void;
  onStop?: () => void;
}): React.ReactNode {
  const [state, setState] = useState(initial);
  return (
    <div className="@container/ai-workspace">
      <AiComposerSeat
        phase="active"
        status={state.runtimeStatus}
        composerState={state}
        inbox={[
          { id: 'queue-1', lane: 'nextTurn', content: 'Run tests next', state: 'queued', source: 'user' },
          { id: 'steer-1', lane: 'nextStep', content: 'Do not restart', state: 'claimed', source: 'runtime' },
        ]}
        onDraftChange={(draft) => setState((current) => ({ ...current, draft }))}
        onSubmitGesture={onSubmitGesture}
        onStop={onStop}
      />
    </div>
  );
}

beforeEach(async () => {
  cleanup();
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});

afterEach(() => cleanup());

describe('AiComposerSeat interactions', () => {
  it('matches the AI panel menu and offers file and folder actions', async () => {
    const user = userEvent.setup();
    render(<AiComposerSeat phase="active" status="idle" onPasteImages={vi.fn()} />);
    const addButton = screen.getByRole('button', { name: 'Add file or folder' });
    expect(addButton).toHaveClass('rounded-full');
    const plusIcon = addButton.querySelector('svg');
    expect(plusIcon).toHaveAttribute('stroke-width', '2');
    for (const path of plusIcon?.querySelectorAll('path') ?? []) {
      expect(path).not.toHaveAttribute('vector-effect', 'non-scaling-stroke');
    }
    await user.click(addButton);
    const file = await screen.findByRole('menuitem', { name: 'Add file' });
    expect(file).toBeVisible();
    expect(file).toHaveClass('min-h-7', 'gap-1');
    expect(file.closest('[data-slot="dropdown-menu-content"]')).toHaveClass('ai-composer-add-menu', 'min-h-0', 'overflow-hidden');
    expect(screen.getByRole('menuitem', { name: 'Add folder' })).toBeVisible();
    expect(screen.getByText('Skills')).toBeVisible();
    expect(screen.getByText('Chat history')).toBeVisible();
  });
  it('offers document and image uploads in Ask mode', async () => {
    const user = userEvent.setup();
    const { container } = render(<AiComposerSeat mode="ask" phase="active" status="idle" onPasteImages={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Add file or folder' })).toHaveClass('rounded-full');
    expect(container.querySelector('input[accept*=".pdf"]')).toHaveAttribute('multiple');
    expect(container.querySelector('input[accept*="image/png"]')).toHaveAttribute('multiple');
    await user.click(screen.getByRole('button', { name: 'Add file or folder' }));
    expect(await screen.findByRole('menuitem', { name: 'Add file' })).toBeVisible();
    expect(screen.queryByRole('menuitem', { name: 'Add folder' })).toBeNull();
    expect(screen.queryByText('Skills')).toBeNull();
    expect(screen.queryByText('Available in Agent mode')).toBeNull();
    expect(screen.getByText('Type @ followed by a keyword in the message input to search chats')).toBeVisible();
  });
  it('allows typing during stop cleanup and enables sending after it settles', async () => {
    const user = userEvent.setup();
    const onSubmitGesture = vi.fn();
    const initial = createAiComposerState({ phase: 'stopping', sessionId: 'session-1', runtimeStatus: 'running', draft: 'next draft' });
    const { rerender } = render(<AiComposerSeat phase="active" status="running" composerState={initial} onSubmitGesture={onSubmitGesture} />);
    expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true');
    const editor = screen.getByRole('textbox');
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onSubmitGesture).not.toHaveBeenCalled();
    rerender(<AiComposerSeat phase="active" status="idle" composerState={{ ...initial, phase: 'idle', runtimeStatus: 'idle' }} onSubmitGesture={onSubmitGesture} />);
    await waitFor(() => expect(editor).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSubmitGesture).toHaveBeenCalledWith('primary', false);
  });
  it.each(['running', 'waiting'] as const)('stops %s only on an explicit primary action when empty', async status => {
    const user = userEvent.setup();
    const stop = vi.fn(), submit = vi.fn();
    render(<Harness initial={createAiComposerState({ runtimeStatus: status, draft: ' \n ' })} onStop={stop} onSubmitGesture={submit} />);
    const editor = screen.getByRole('textbox');
    await user.click(editor);
    fireEvent.keyDown(editor, { key: 'Enter' });
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
    expect(stop).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Stop this turn' }));
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each(['completed', 'cancelled', 'failed'] as const)('keeps drafts editable while sending is blocked in a read-only %s session', status => {
    render(<Harness initial={createAiComposerState({ runtimeStatus: status, terminal: true, draft: 'saved draft' })} />);
    expect(screen.getByRole('textbox')).toHaveAttribute('contenteditable', 'true');
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('does not offer a retry action for a failed turn', () => {
    render(<AiComposerSeat phase="active" status="failed" />);

    expect(screen.queryByRole('button', { name: 'Retry this turn' })).toBeNull();
  });

  it.each(['en-US', 'zh-CN'] as const)('keeps the normal send control for a locked image draft in %s', async (locale) => {
    useAppStore.setState({ locale });
    await initI18n(locale);
    render(<AiComposerSeat phase="active" status="failed" imageLocked hasImages />);
    expect(screen.queryByRole('button', { name: /retry|重试/i })).toBeNull();
    expect(screen.getByRole('button', { name: locale === 'zh-CN' ? '发送' : 'Send' })).toBeVisible();
  });

  it('leaves availability notices to the workspace while retaining the accessible reference', () => {
    render(<AiComposerSeat phase="active" status="idle" unavailableReason="Connect a terminal" availabilityHintId="workspace-availability" />);
    expect(screen.queryByRole('status', { name: 'Agent is unavailable' })).toBeNull();
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-describedby', 'workspace-availability');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('does not show a new-terminal continuation button after failure', () => {
    render(<AiComposerSeat phase="active" status="failed" />);
    expect(screen.queryByRole('button', { name: 'Verify and continue' })).toBeNull();
  });

  it('adds pasted images once without submitting the message', () => {
    const onPasteImages = vi.fn();
    const onSubmit = vi.fn();
    render(<AiComposerSeat phase="active" status="idle" defaultDraft="Describe this" onPasteImages={onPasteImages} onSubmit={onSubmit} />);
    const image = new File(['image'], 'screenshot.png', { type: 'image/png' });
    const accepted = fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: {
        files: [image],
        items: [{ kind: 'file', type: image.type, getAsFile: () => image }],
      },
    });
    expect(accepted).toBe(false);
    expect(onPasteImages.mock.calls).toEqual([[[image]]]);
    expect(screen.getByRole('textbox').textContent).toBe('Describe this');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps image pasting available in Ask with the add menu', () => {
    const onPasteImages = vi.fn();
    render(
      <AiComposerSeat
        mode="ask"
        phase="hero"
        status="idle"
        onPasteImages={onPasteImages}
      />,
    );
    const image = new File(['image'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [image], items: [] },
    });

    expect(screen.getByRole('button', { name: 'Add file or folder' })).toBeVisible();
    expect(onPasteImages).toHaveBeenCalledOnce();
    expect(onPasteImages).toHaveBeenCalledWith([image]);
  });

  it('accepts clipboard image items when the browser has no file list', () => {
    const onPasteImages = vi.fn();
    render(<AiComposerSeat phase="hero" status="idle" onPasteImages={onPasteImages} />);
    const image = new File(['image'], 'screenshot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [], items: [{ kind: 'file', type: image.type, getAsFile: () => image }] },
    });
    expect(onPasteImages).toHaveBeenCalledWith([image]);
  });

  it('preserves normal text paste and does not import non-image files', async () => {
    const user = userEvent.setup();
    const onPasteImages = vi.fn();
    render(<AiComposerSeat phase="active" status="idle" onPasteImages={onPasteImages} />);
    const textbox = screen.getByRole('textbox');
    await user.click(textbox);
    await user.paste('Pasted text');
    expect(textbox.textContent).toBe('Pasted text');
    expect(fireEvent.paste(textbox, {
      clipboardData: { files: [new File(['text'], 'notes.txt', { type: 'text/plain' })], items: [], getData: () => '' },
    })).toBe(false);
    expect(textbox.textContent).toBe('Pasted text');
    expect(onPasteImages).not.toHaveBeenCalled();
  });

  it.each([{ imageBusy: true }, { imageLocked: true }, { unavailableReason: 'Unavailable' }])(
    'does not import images when the composer cannot accept them: %o', (props) => {
      const onPasteImages = vi.fn();
      render(<AiComposerSeat phase="active" status="idle" onPasteImages={onPasteImages} {...props} />);
      fireEvent.paste(screen.getByRole('textbox'), {
        clipboardData: { files: [new File(['image'], 'screenshot.png', { type: 'image/png' })], items: [] },
      });
      expect(onPasteImages).not.toHaveBeenCalled();
    },
  );

  it('keeps the placeholder focused on the primary composer actions', () => {
    render(<AiComposerSeat phase="active" status="idle" />);
    expect(screen.getByRole('textbox')).toHaveAttribute(
      'aria-label',
      'Ask anything… · Enter to send · Shift+Enter for a new line',
    );
  });

  it('maps Enter and Ctrl/Cmd+Enter while preserving Shift+Enter and IME composition', () => {
    const submit = vi.fn();
    render(<Harness initial={createAiComposerState({ draft: 'Queue me' })} onSubmitGesture={submit} />);
    const textbox = screen.getByRole('textbox');

    fireEvent.keyDown(textbox, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(textbox, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(textbox, { key: 'Enter', repeat: true });
    expect(submit).not.toHaveBeenCalled();

    fireEvent.keyDown(textbox, { key: 'Enter' });
    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(textbox, { key: 'Enter', metaKey: true });
    expect(submit.mock.calls).toEqual([
      ['keyboard', false],
      ['keyboard', true],
      ['keyboard', true],
    ]);
  });

  it('ignores Safari-style Enter immediately after composition ends', () => {
    const submit = vi.fn();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    render(<Harness initial={createAiComposerState({ draft: '中文输入' })} onSubmitGesture={submit} />);
    const textbox = screen.getByRole('textbox');

    fireEvent.compositionStart(textbox);
    fireEvent.keyDown(textbox, { key: 'Enter' });
    fireEvent.compositionEnd(textbox);
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(submit).not.toHaveBeenCalled();

    clock.mockReturnValue(111);
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(submit).toHaveBeenCalledWith('keyboard', false);
    clock.mockRestore();
  });

  it('opens AI settings from the keyboard when the Ask Assistant has no model', async () => {
    const user = userEvent.setup();
    const { providers, defaultProviderId } = useAiSettingsStore.getState();
    const { settingsDialogOpen, activeSettingsSection } = useAppStore.getState();
    useAiSettingsStore.setState({ providers: [], defaultProviderId: undefined });
    useAppStore.getState().setSettingsDialogOpen(false);
    try {
      render(<AiComposerModelSelector onConfigureModel={() => useAppStore.getState().openSettings('ai')} />);
      const configure = screen.getByRole('button', { name: 'Configure model' });
      await user.tab();
      expect(configure).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(useAppStore.getState()).toMatchObject({ settingsDialogOpen: true, activeSettingsSection: 'ai' });
    } finally {
      useAiSettingsStore.setState({ providers, defaultProviderId });
      useAppStore.setState({ settingsDialogOpen, activeSettingsSection });
    }
  });

  it('selects persisted provider profiles and supported reasoning effort', async () => {
    const user = userEvent.setup();
    const deepseek = {
      id: 'deepseek-profile', preset: 'deepseek' as const, profile: 'deepseek' as const, name: 'DeepSeek',
      kind: 'openAiCompatible' as const, baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-flash', requiresApiKey: true,
    };
    const openai = {
      id: 'openai-profile', preset: 'openai' as const, profile: 'openai' as const, name: 'OpenAI',
      kind: 'openAi' as const, baseUrl: 'https://api.openai.com',
      model: 'gpt-6.2-sol', requiresApiKey: true,
    };
    useAiSettingsStore.setState({ providers: [deepseek, openai], defaultProviderId: deepseek.id });
    render(<AiComposerModelSelector />);

    await user.click(screen.getByRole('button', { name: /Model selection: deepseek-flash/ }));
    await user.click(await screen.findByRole('menuitem', { name: /Model.*deepseek-flash/ }));
    expect(screen.getByText('DeepSeek')).toBeVisible();
    expect(screen.getByText('OpenAI')).toBeVisible();
    await user.click(screen.getByRole('menuitemradio', { name: 'gpt-6.2-sol' }));
    expect(useAiSettingsStore.getState().defaultProviderId).toBe(openai.id);

    await user.click(screen.getByRole('button', { name: /Model selection: gpt-6\.2-sol/ }));
    await user.click(await screen.findByRole('menuitem', { name: /Reasoning effort.*Default/ }));
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }));
    expect(useAiSettingsStore.getState().providers.find((item) => item.id === openai.id))
      .toMatchObject({ reasoningEffort: 'high' });
  });

  it('offers toggle thinking as an on/off control', async () => {
    const user = userEvent.setup();
    const qwen = {
      id: 'qwen-profile', preset: 'qwen' as const, profile: 'qwen' as const, name: 'Qwen',
      kind: 'openAiCompatible' as const, baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3.8-max', requiresApiKey: true,
    };
    useAiSettingsStore.setState({ providers: [qwen], defaultProviderId: qwen.id });
    render(<AiComposerModelSelector />);

    await user.click(screen.getByRole('button', { name: /Model selection: qwen3\.8-max/ }));
    await user.click(await screen.findByRole('menuitem', { name: /Reasoning effort.*Default/ }));
    await user.click(screen.getByRole('menuitemradio', { name: 'On' }));

    expect(useAiSettingsStore.getState().providers[0])
      .toMatchObject({ reasoningEffort: 'on' });
  });

  it('elides the model selection before it can push composer actions out of bounds', async () => {
    const minimax = {
      id: 'minimax-profile', preset: 'minimax' as const, profile: 'minimax' as const, name: 'MiniMax',
      kind: 'openAiCompatible' as const, baseUrl: 'https://api.minimaxi.com',
      model: 'MiniMax-M4', requiresApiKey: true,
    };
    useAiSettingsStore.setState({ providers: [minimax], defaultProviderId: minimax.id });
    render(<AiComposerModelSelector />);

    await screen.findByText('Default');
    const trigger = screen.getByRole('button', { name: /Model selection: MiniMax-M4/ });
    const modelName = screen.getByText('MiniMax-M4');
    expect(trigger).toHaveClass('max-w-full', 'flex-[0_1_auto]', 'overflow-hidden');
    expect(modelName).toHaveClass('max-w-60', 'flex-[0_1_auto]', 'truncate');
  });

  it('shows the Runtime-backed context ring and breakdown without routine explanatory notes', async () => {
    const user = userEvent.setup();
    render(
      <AiComposerSeat
        phase="active"
        status="idle"
        defaultDraft=""
        modelControl={<button type="button">Model fixture</button>}
        contextUsage={{
          usedTokens: 61_800,
          contextWindow: 1_000_000,
          source: 'estimated',
          breakdown: { systemTokens: 1_700, toolsTokens: 6_600, messageTokens: 45_800 },
        }}
      />,
    );
    const model = screen.getByRole('button', { name: 'Model fixture' });
    const meter = screen.getByRole('button', { name: 'Estimated context usage 6%' });
    expect(model.compareDocumentPosition(meter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(meter);
    const panel = screen.getByRole('dialog', { name: 'Context usage' });
    expect(panel).toHaveTextContent('Estimated usage6%~61.8K / 1M');
    expect(panel).toHaveTextContent('System prompt~1.7K');
    expect(panel).toHaveTextContent('Tools~6.6K');
    expect(panel).toHaveTextContent('Conversation messages~45.8K');
    expect(panel.querySelector('.ai-context-meter-note')).toBeNull();
    expect(document.querySelectorAll('.ai-context-meter-bar > span')).toHaveLength(3);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Context usage' })).toBeNull();
  });

  it('omits the context meter when the protocol has no capacity and usage pair', () => {
    render(
      <AiComposerSeat
        phase="active"
        status="idle"
        defaultDraft=""
        modelControl={<button type="button">Model fixture</button>}
      />,
    );
    expect(screen.queryByRole('button', { name: /context usage/i })).toBeNull();
  });

  it('uses an unambiguous Stop button for an empty running Composer', async () => {
    const user = userEvent.setup();
    const stop = vi.fn();
    render(<Harness initial={createAiComposerState({
      phase: 'running', runtimeStatus: 'running',
      sessionId: 'session-1', draft: '',
    })} onStop={stop} />);

    await user.click(screen.getByRole('button', { name: 'Stop this turn' }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Queue for next turn' })).toBeNull();
  });

  it.each(['waitingApproval', 'waitingQuestion'] as const)(
    'keeps Stop enabled with an empty Composer while %s',
    async phase => {
      const user = userEvent.setup();
      const stop = vi.fn();
      render(<Harness initial={createAiComposerState({
        phase,
        runtimeStatus: 'waiting',
        waitingApproval: phase === 'waitingApproval',
        waitingQuestion: phase === 'waitingQuestion',
        sessionId: 'session-1',
        draft: '',
      })} onStop={stop} />);

      const button = screen.getByRole('button', { name: 'Stop this turn' });
      expect(button).toBeEnabled();
      await user.click(button);
      expect(stop).toHaveBeenCalledOnce();
    },
  );

  it('keeps approval drafts editable while awaiting a decision', () => {
    render(<Harness initial={createAiComposerState({
      phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true,
      sessionId: 'session-1', draft: 'keep this draft',
    })} />);
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('textbox').textContent).toBe('keep this draft');
    expect(screen.queryByText('Waiting for approval')).toBeNull();
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
  });

  it('keeps internal step context out of the composer queue throughout consumption', () => {
    const internal = {
      id: 'runtime-verify-step-call', lane: 'nextStep' as const,
      content: 'Native external side effect `run_terminal_command` completed on frozen target `terminal`. Verify its observed outcome before declaring the task complete.',
      state: 'queued' as const, source: 'runtime' as const,
    };
    const userInput = {
      id: 'user-next-step', lane: 'nextStep' as const, content: 'Do not restart the service',
      state: 'queued' as const, source: 'user' as const,
    };
    const { rerender, container } = render(<AiComposerSeat phase="active" status="running" inbox={[]} />);
    const composer = container.querySelector('[data-slot="ai-composer-seat"]')!;
    const initialChildren = [...composer.children];
    for (const inbox of [[internal], [{ ...internal, state: 'claimed' as const }], []]) {
      rerender(<AiComposerSeat phase="active" status="running" inbox={inbox} />);
      expect(screen.queryByRole('region', { name: 'Queued input' })).toBeNull();
      expect([...composer.children]).toEqual(initialChildren);
    }
    rerender(<AiComposerSeat phase="active" status="running" inbox={[internal, userInput]} />);
    expect(screen.getByText(userInput.content)).toBeVisible();
    expect(screen.queryByText(internal.content)).toBeNull();
    expect(screen.getByRole('region', { name: 'Queued input' }).querySelectorAll('li')).toHaveLength(1);
  });

  it('renders Runtime Inbox with lane, state, and mutation controls', () => {
    render(<Harness initial={createAiComposerState()} />);
    const queue = screen.getByRole('region', { name: 'Queued input' });
    expect(queue).toBeVisible();
    expect(screen.getByText('Run tests next')).toBeVisible();
    expect(queue).toHaveTextContent('Next turn · Queued');
    expect(screen.queryByText('Do not restart')).toBeNull();
    expect(queue).not.toHaveTextContent('Claimed');
    expect(screen.getAllByRole('button', { name: /edit|remove/i })).toHaveLength(2);
  });

  it('places approval and question cards after status notices and above task and subagent strips', () => {
    const statusNotice = <div data-testid="dock-status-notice">Status notice</div>;
    const subagentStrip = <div data-slot="ai-subagent-strip">Subagents</div>;
    const taskSteps = [{ id: 'step-1', title: 'Inspect host', status: 'inProgress' as const }];
    const { container, rerender } = render(
      <AiComposerSeat
        phase="active"
        status="waiting"
        statusNotices={statusNotice}
        taskSteps={taskSteps}
        subagentStrip={subagentStrip}
        pendingApproval={{
          sessionId: 'session-1',
          turnId: 'turn-1',
          stepId: 'step-1',
          requestId: 'req-1',
          approvalId: 'appr-1',
          callId: 'call-1',
          toolName: 'inspect_service',
          prompt: null,
          reason: 'Needs approval',
          expiresAtUnixMs: null,
          risk: 'sensitiveRead',
          effect: 'sensitiveRead',
          arguments: {},
          evidenceRefs: [],
          target: { targetId: 'target-1', kind: 'remote', sessionId: 'term-1', host: '127.0.0.1', port: 22, username: 'root' },
        }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );
    const notice = screen.getByTestId('dock-status-notice');
    const approval = container.querySelector('[data-slot="ai-approval-overlay"]')!;
    const taskStrip = container.querySelector('[data-slot="ai-task-strip"]')!;
    const subagents = container.querySelector('[data-slot="ai-subagent-strip"]')!;
    expect(notice.compareDocumentPosition(approval) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(approval.compareDocumentPosition(taskStrip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(taskStrip.compareDocumentPosition(subagents) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    rerender(
      <AiComposerSeat
        phase="active"
        status="waiting"
        statusNotices={statusNotice}
        taskSteps={taskSteps}
        subagentStrip={subagentStrip}
        pendingQuestion={{
          identity: {
            sessionId: 'session-1',
            turnId: 'turn-1',
            stepId: 'step-1',
            callId: 'q-1',
            requestId: 'req-1',
            questionRequestId: 'qreq-1',
          },
          questions: [{
            id: 'target',
            header: 'Choose target',
            question: 'Which host should be checked?',
            options: [{ label: 'Host A', description: 'Primary host' }],
            multi_select: false,
          }],
          status: 'pending',
          answers: [],
          firstSeq: 1,
          lastSeq: 1,
          timestamp: '2026-11-21T00:00:00Z',
        }}
        onAnswerQuestion={vi.fn()}
      />,
    );
    const question = screen.getByText('Which host should be checked?');
    const taskStripAfter = container.querySelector('[data-slot="ai-task-strip"]')!;
    const subagentsAfter = container.querySelector('[data-slot="ai-subagent-strip"]')!;
    expect(screen.getByTestId('dock-status-notice').compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(question.compareDocumentPosition(taskStripAfter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(taskStripAfter.compareDocumentPosition(subagentsAfter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

});
