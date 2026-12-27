import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AiPanel, AiPanelShell } from '@/components/ai/ai-panel';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { saveLocalState } from '@/lib/preferences/local-state';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ locale: 'en-US', ready: true, setLocale: vi.fn(), t: (key: string) => key }),
}));

const initialAiState = useAiPanelStore.getState();
const initialAiSettingsState = useAiSettingsStore.getState();
const initialTerminalState = useTerminalStore.getState();

let nextAnimationFrameId = 1;
let animationFrames = new Map<number, FrameRequestCallback>();

function setViewport(width: number, reducedMotion = false): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: (query === '(max-width: 479px)' && width <= 479)
        || (query === '(prefers-reduced-motion: reduce)' && reducedMotion),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function flushAnimationFrames(): void {
  const pending = [...animationFrames.values()];
  animationFrames.clear();
  for (const callback of pending) callback(0);
}

beforeEach(() => {
  cleanup();
  saveLocalState('shellspan.aiPanelWidth.workbench', '400');
  saveLocalState('shellspan.aiPanelWidth.terminal', '400');
  setViewport(1_200);
  nextAnimationFrameId = 1;
  animationFrames = new Map();
  Object.defineProperty(window, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: (callback: FrameRequestCallback) => {
      const id = nextAnimationFrameId++;
      animationFrames.set(id, callback);
      return id;
    },
  });
  Object.defineProperty(window, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: (id: number) => animationFrames.delete(id),
  });
  useAiPanelStore.setState(initialAiState, true);
  useAiSettingsStore.setState(initialAiSettingsState, true);
  useTerminalStore.setState(initialTerminalState, true);
  useAppStore.setState({ activeSection: 'workbench' });
  useAiPanelStore.setState({ panelOpenBySection: { workbench: true, terminal: false } });
});

afterEach(() => {
  cleanup();
  animationFrames.clear();
});

describe('AI panel production path and immutable shell', () => {
  it('renders the real V2 workspace by default with no content-selection seam', () => {
    render(<div data-testid="outside-ai-scope"><AiPanel /></div>);

    const panel = screen.getByRole('complementary', { name: 'ai.workbench.title' });
    const workspace = panel.querySelector<HTMLElement>('[data-slot="ai-workspace-root"]')!;
    expect(panel).toHaveClass('ai-panel-shell', 'bg-card');
    expect(panel).not.toHaveClass('bg-background');
    expect(panel).toHaveClass('max-w-full');
    expect(getComputedStyle(workspace).getPropertyValue('--ai-transcript-extra-inset').trim())
      .toBe('8px');
    expect(getComputedStyle(panel).getPropertyValue('--ai-canvas').trim())
      .toBe('var(--card)');
    expect(getComputedStyle(screen.getByTestId('outside-ai-scope'))
      .getPropertyValue('--ai-canvas').trim()).toBe('');
    expect(workspace).toHaveAttribute('data-phase', 'hero');
    expect(workspace).toHaveClass('ai-workspace-root');
    expect(workspace).toHaveClass('overflow-x-hidden');
    expect(panel.querySelector('[data-slot="ai-empty-hero"]')).toHaveClass('ai-empty-hero');
    expect(panel.querySelector('[data-slot="empty-state-title"]')).toHaveTextContent('ai.workbench.emptyTitle');
    const header = panel.querySelector('[data-slot="ai-workspace-header"]');
    expect(header).toHaveClass('h-10', 'items-center', 'px-2.5');
    expect(within(panel).queryByRole('button', { name: 'ai.close' })).toBeNull();
    expect(within(panel).getByRole('textbox'))
      .toHaveAttribute('aria-label', 'ai.workbench.composerPlaceholder');
    expect(panel.querySelector('[data-slot="panel-empty-state"]')).toBeNull();
  });

  it.each([320, 400, 560, 720])('restores a persisted %d px desktop width', (width) => {
    saveLocalState('shellspan.aiPanelWidth.workbench', String(width));
    render(<div><AiPanel /></div>);

    const panel = screen.getByRole('complementary', { name: 'ai.workbench.title' });
    expect(panel).toHaveStyle({ width: `${width}px` });
    expect(screen.getByRole('separator', { name: 'ai.resize' })).toHaveAttribute('aria-valuenow', String(width));
  });

  it('resizes through pointer capture and requestAnimationFrame', () => {
    saveLocalState('shellspan.aiPanelWidth.workbench', '400');
    render(<div><AiPanel /></div>);
    const handle = screen.getByRole('separator', { name: 'ai.resize' });
    expect(handle).toHaveClass('ai-panel-resize-handle');
    expect(handle).toBeEmptyDOMElement();
    expect(getComputedStyle(handle).left).toBe('0px');
    expect(getComputedStyle(handle).width).toBe('8px');
    Object.defineProperties(handle, {
      setPointerCapture: { configurable: true, value: vi.fn() },
      releasePointerCapture: { configurable: true, value: vi.fn() },
    });

    const releaseDefer = vi.fn();
    const deferPtyResizeSpy = vi.spyOn(terminalRegistry, 'deferPtyResize').mockReturnValue(releaseDefer);
    try {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 500 });
      expect(deferPtyResizeSpy).toHaveBeenCalledTimes(1);
      expect(releaseDefer).not.toHaveBeenCalled();
      fireEvent.pointerMove(handle, { pointerId: 7, clientX: 420 });
      act(flushAnimationFrames);
      expect(screen.getByRole('complementary', { name: 'ai.workbench.title' })).toHaveStyle({ width: '480px' });
      fireEvent.pointerUp(handle, { pointerId: 7, clientX: 420 });
      expect(handle).not.toHaveAttribute('data-resizing');
      expect(releaseDefer).toHaveBeenCalledTimes(1);
    } finally {
      deferPtyResizeSpy.mockRestore();
    }
  });

  it('resizes by the 24 px keyboard contract', () => {
    saveLocalState('shellspan.aiPanelWidth.workbench', '400');
    render(<div><AiPanel /></div>);
    const handle = screen.getByRole('separator', { name: 'ai.resize' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(handle).toHaveAttribute('aria-valuenow', '424');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle).toHaveAttribute('aria-valuenow', '400');
  });

  it.each([1_200, 420])('keeps each open surface mounted across section changes at %d px', (width) => {
    setViewport(width);
    useAiPanelStore.setState({ panelOpenBySection: { workbench: true, terminal: true } });
    render(<div><AiPanel /></div>);

    const workbenchPanel = document.querySelector<HTMLElement>('[data-slot="ai-panel"][data-ai-scope="workbench"]');
    const terminalPanel = document.querySelector<HTMLElement>('[data-slot="ai-panel"][data-ai-scope="terminal"]');
    expect(workbenchPanel).not.toHaveAttribute('hidden');
    expect(terminalPanel).toHaveAttribute('hidden');

    act(() => useAppStore.setState({ activeSection: 'terminal' }));
    expect(document.querySelector('[data-slot="ai-panel"][data-ai-scope="workbench"]'))
      .toBe(workbenchPanel);
    expect(document.querySelector('[data-slot="ai-panel"][data-ai-scope="terminal"]'))
      .toBe(terminalPanel);
    expect(workbenchPanel).toHaveAttribute('hidden');
    expect(terminalPanel).not.toHaveAttribute('hidden');

    act(() => useAppStore.setState({ activeSection: 'workbench' }));
    expect(document.querySelector('[data-slot="ai-panel"][data-ai-scope="workbench"]'))
      .toBe(workbenchPanel);
    expect(workbenchPanel).not.toHaveAttribute('hidden');
  });

  it('keeps the desktop aside and compact Drawer structures', () => {
    const { unmount } = render(<div><AiPanel /></div>);
    expect(screen.getByRole('complementary', { name: 'ai.workbench.title' }))
      .toHaveAttribute('data-ai-scope', 'workbench');
    expect(screen.getByRole('separator', { name: 'ai.resize' })).toBeVisible();
    unmount();

    setViewport(420);
    render(<div><AiPanel /></div>);
    const drawer = document.body.querySelector<HTMLElement>('[data-slot="drawer-content"]');
    const panel = screen.getByRole('complementary', { name: 'ai.workbench.title' });
    expect(drawer).toContainElement(panel);
    expect(panel).toHaveStyle({ width: '100%' });
    expect(panel).toHaveAttribute('data-compact');
    expect(screen.queryByRole('separator', { name: 'ai.resize' })).toBeNull();
    expect(drawer?.querySelector('[data-slot="drawer-title"]')).toHaveTextContent('ai.workbench.title');
  });

  it('animates desktop expand and collapse while locking inner content width and preserving lifecycle', () => {
    const originalGetAnimations = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getAnimations');
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      writable: true,
      value: () => [],
    });

    const dispatchWidthTransitionEnd = (element: HTMLElement): void => {
      const event = new Event('transitionend', { bubbles: true });
      Object.defineProperty(event, 'propertyName', { value: 'width' });
      element.dispatchEvent(event);
    };

    const resumeResize = vi.fn();
    const suspendResizeSpy = vi.spyOn(terminalRegistry, 'suspendResize').mockReturnValue(resumeResize);

    try {
      const { rerender } = render(
        <AiPanelShell open={false} visible panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
          <div data-testid="terminal-child">Agent</div>
        </AiPanelShell>,
      );
      expect(document.querySelector('[data-slot="ai-panel"]')).toBeNull();
      expect(suspendResizeSpy).not.toHaveBeenCalled();

      rerender(
        <AiPanelShell open visible panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
          <div data-testid="terminal-child">Agent</div>
        </AiPanelShell>,
      );
      const panel = document.querySelector<HTMLElement>('[data-slot="ai-panel"]')!;
      const content = panel.querySelector<HTMLElement>('[data-slot="ai-panel-content"]')!;
      expect(panel).toHaveAttribute('data-panel-transition', 'opening-start');
      expect(panel).toHaveStyle({ width: '0px' });
      expect(content).toHaveStyle({ width: '400px' });
      expect(suspendResizeSpy).toHaveBeenCalledTimes(1);
      expect(resumeResize).not.toHaveBeenCalled();

      act(flushAnimationFrames);
      act(flushAnimationFrames);
      expect(panel).toHaveAttribute('data-panel-transition', 'opening');
      expect(panel).toHaveStyle({ width: '400px' });
      expect(content).toHaveStyle({ width: '400px' });
      expect(suspendResizeSpy).toHaveBeenCalledTimes(1);
      expect(resumeResize).not.toHaveBeenCalled();

      act(() => dispatchWidthTransitionEnd(panel));
      expect(panel).not.toHaveAttribute('data-panel-transition');
      expect(panel).toHaveStyle({ width: '400px' });
      expect(content.style.width).toBe('');
      expect(resumeResize).toHaveBeenCalledTimes(1);

      // Closing animates to 0px while keeping content width locked, then hides and retains terminal.
      rerender(
        <AiPanelShell open={false} visible panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
          <div data-testid="terminal-child">Agent</div>
        </AiPanelShell>,
      );
      expect(panel).toHaveAttribute('data-panel-transition', 'closing');
      expect(panel).toHaveStyle({ width: '0px' });
      expect(panel).not.toHaveAttribute('hidden');
      expect(panel).toHaveAttribute('aria-hidden', 'true');
      expect(content).toHaveStyle({ width: '400px' });
      expect(suspendResizeSpy).toHaveBeenCalledTimes(2);
      expect(resumeResize).toHaveBeenCalledTimes(1);

      // Reopening mid-close smoothly reverses without resetting back to opening-start or releasing resize.
      rerender(
        <AiPanelShell open visible panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
          <div data-testid="terminal-child">Agent</div>
        </AiPanelShell>,
      );
      expect(panel).toHaveAttribute('data-panel-transition', 'opening');
      expect(panel).toHaveStyle({ width: '400px' });
      expect(suspendResizeSpy).toHaveBeenCalledTimes(2);
      expect(resumeResize).toHaveBeenCalledTimes(1);

      // Close completely and verify retained hidden mount after transitionend.
      rerender(
        <AiPanelShell open={false} visible panelTitle="AI" scope="terminal" onOpenChange={() => {}}>
          <div data-testid="terminal-child">Agent</div>
        </AiPanelShell>,
      );
      expect(panel).toHaveAttribute('data-panel-transition', 'closing');
      act(() => dispatchWidthTransitionEnd(panel));
      expect(document.querySelector('[data-slot="ai-panel"]')).toBe(panel);
      expect(panel).toHaveAttribute('hidden');
      expect(panel).not.toHaveAttribute('data-panel-transition');
      expect(resumeResize).toHaveBeenCalledTimes(2);
    } finally {
      suspendResizeSpy.mockRestore();
      if (originalGetAnimations) {
        Object.defineProperty(HTMLElement.prototype, 'getAnimations', originalGetAnimations);
      } else {
        delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations;
      }
    }
  });

  it('skips desktop transitions on section switch and when reduced motion is preferred', () => {
    const originalGetAnimations = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getAnimations');
    Object.defineProperty(HTMLElement.prototype, 'getAnimations', {
      configurable: true,
      writable: true,
      value: () => [],
    });

    try {
      const { rerender, unmount } = render(
        <AiPanelShell open visible panelTitle="AI" scope="workbench" onOpenChange={() => {}}>
          <div>Workbench</div>
        </AiPanelShell>,
      );
      const panel = document.querySelector<HTMLElement>('[data-slot="ai-panel"]')!;
      expect(panel).not.toHaveAttribute('data-panel-transition');

      // Section switch (visible -> false) hides immediately with no closing animation.
      rerender(
        <AiPanelShell open visible={false} panelTitle="AI" scope="workbench" onOpenChange={() => {}}>
          <div>Workbench</div>
        </AiPanelShell>,
      );
      expect(panel).toHaveAttribute('hidden');
      expect(panel).not.toHaveAttribute('data-panel-transition');
      unmount();

      // Reduced motion disables expand/collapse transitions.
      setViewport(1_200, true);
      const reduced = render(
        <AiPanelShell open={false} visible panelTitle="AI" scope="workbench" onOpenChange={() => {}}>
          <div>Workbench</div>
        </AiPanelShell>,
      );
      reduced.rerender(
        <AiPanelShell open visible panelTitle="AI" scope="workbench" onOpenChange={() => {}}>
          <div>Workbench</div>
        </AiPanelShell>,
      );
      const reducedPanel = document.querySelector<HTMLElement>('[data-slot="ai-panel"]')!;
      expect(reducedPanel).not.toHaveAttribute('data-panel-transition');
      expect(reducedPanel).toHaveStyle({ width: '400px' });

      reduced.rerender(
        <AiPanelShell open={false} visible panelTitle="AI" scope="workbench" onOpenChange={() => {}}>
          <div>Workbench</div>
        </AiPanelShell>,
      );
      expect(reducedPanel).toHaveAttribute('hidden');
      expect(reducedPanel).not.toHaveAttribute('data-panel-transition');
    } finally {
      if (originalGetAnimations) {
        Object.defineProperty(HTMLElement.prototype, 'getAnimations', originalGetAnimations);
      } else {
        delete (HTMLElement.prototype as { getAnimations?: unknown }).getAnimations;
      }
    }
  });
});
