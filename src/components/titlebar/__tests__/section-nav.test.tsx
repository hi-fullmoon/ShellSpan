import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SectionNav } from '../section-nav';
import { useAppStore } from '@/stores/appStore';
import type { Locale } from '@/types';

const mocks = vi.hoisted(() => ({
  locale: 'zh-CN' as Locale,
}));

vi.mock('@/hooks/usePlatform', () => ({
  usePlatform: () => 'windows',
}));

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: mocks.locale,
  }),
}));

const initialState = useAppStore.getState();

describe('SectionNav', () => {
  beforeEach(() => {
    mocks.locale = 'zh-CN';
    useAppStore.setState(initialState, true);
  });

  it('keeps the navigation controls out of the Tauri drag region', () => {
    const { container } = render(<SectionNav />);

    expect(container.querySelector('[data-tauri-drag-region]')).not.toBeInTheDocument();
  });

  it('hides focus mode by default and responds to the visibility preference', () => {
    render(<SectionNav />);
    expect(useAppStore.getState().showAgentWorkspace).toBe(false);
    expect(screen.queryByRole('button', { name: 'section.agentWorkspace' })).not.toBeInTheDocument();
    act(() => useAppStore.getState().setShowAgentWorkspace(true));
    expect(screen.getByRole('button', { name: 'section.agentWorkspace' })).toBeVisible();
    act(() => useAppStore.getState().setShowAgentWorkspace(false));
    expect(screen.queryByRole('button', { name: 'section.agentWorkspace' })).not.toBeInTheDocument();
  });

  it('centers minimum-width items with compact corners and decorative icons', () => {
    render(<SectionNav />);

    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveClass('min-w-20', 'shrink-0', 'justify-center', 'gap-1', 'whitespace-nowrap', 'rounded-lg');
      expect(button).not.toHaveClass('w-24');
      expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
      expect(button.querySelector('svg')).not.toHaveClass('-translate-y-px');
      expect(button.querySelector('svg')).toHaveClass('size-3.5');
      expect(button).toHaveClass('min-h-7');
    }
    expect(screen.getByRole('button', { name: 'section.workbench' })).toHaveAttribute('aria-current', 'page');
  });

  it.each<Locale>(['zh-CN', 'en-US'])('centers Windows %s labels without font trimming or vertical offsets', (locale) => {
    mocks.locale = locale;
    useAppStore.setState({ showAgentWorkspace: true });
    render(<SectionNav />);

    for (const button of screen.getAllByRole('button')) {
      expect(button).toHaveClass('items-center', 'min-h-7', 'gap-1');
      expect(button.querySelector('span')).not.toHaveClass(/^(relative|-top-px|\[text-box:.*\])$/);
      expect(button.querySelector('span')).toHaveClass('after:font-medium');
    }
  });

  it('uses a visible selected surface and one weight step for emphasis', () => {
    render(<SectionNav />);
    const workbench = screen.getByRole('button', { name: 'section.workbench' });
    const terminal = screen.getByRole('button', { name: 'section.terminal' });

    expect(workbench).toHaveClass(
      'bg-[color-mix(in_srgb,var(--app-surface-muted)_95%,var(--app-text))]',
      'font-medium',
    );
    expect(terminal).toHaveClass('font-normal');
    expect(workbench.querySelector('span')).toHaveClass('after:font-medium');

    fireEvent.click(terminal, { detail: 0 });

    expect(terminal).toHaveClass(
      'bg-[color-mix(in_srgb,var(--app-surface-muted)_95%,var(--app-text))]',
      'font-medium',
    );
    expect(workbench).toHaveClass('font-normal');
  });

  it('activates a section when WKWebView only delivers pointerup', () => {
    render(<SectionNav />);
    expect(useAppStore.getState().activeSection).toBe('workbench');

    fireEvent.pointerUp(screen.getByRole('button', { name: 'section.terminal' }), {
      button: 0,
      pointerId: 12,
      pointerType: 'mouse',
    });

    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('activates immediately on pointerdown without duplicating the following click', () => {
    render(<SectionNav />);
    const terminal = screen.getByRole('button', { name: 'section.terminal' });
    const onStoreChange = vi.fn();
    const unsubscribe = useAppStore.subscribe(onStoreChange);

    try {
      fireEvent.pointerDown(terminal, { button: 0, pointerId: 12, pointerType: 'mouse' });
      expect(useAppStore.getState().activeSection).toBe('terminal');

      fireEvent.pointerUp(terminal, { button: 0, pointerId: 12, pointerType: 'mouse' });
      fireEvent.click(terminal, { detail: 1 });

      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(onStoreChange).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('retains keyboard click activation', () => {
    render(<SectionNav />);

    fireEvent.click(screen.getByRole('button', { name: 'section.sftp' }), { detail: 0 });

    expect(useAppStore.getState().activeSection).toBe('sftp');
  });

  it('does not let a cancelled pointer sequence suppress the next click', () => {
    render(<SectionNav />);
    const terminal = screen.getByRole('button', { name: 'section.terminal' });
    Object.defineProperty(terminal, 'setPointerCapture', { value: vi.fn() });

    fireEvent.pointerDown(terminal, { button: 0, pointerId: 12, pointerType: 'mouse' });
    fireEvent.pointerCancel(terminal, { pointerId: 12, pointerType: 'mouse' });
    useAppStore.getState().setActiveSection('workbench');
    fireEvent.click(terminal, { detail: 1 });

    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('expires pointerup-only click suppression when no click follows', () => {
    vi.useFakeTimers();
    try {
      render(<SectionNav />);
      const terminal = screen.getByRole('button', { name: 'section.terminal' });

      fireEvent.pointerUp(terminal, { button: 0, pointerId: 12, pointerType: 'mouse' });
      vi.runAllTimers();
      useAppStore.getState().setActiveSection('workbench');
      fireEvent.click(terminal, { detail: 1 });

      expect(useAppStore.getState().activeSection).toBe('terminal');
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears a dropped pointerup on buttonless movement so the next tap-to-click still activates', () => {
    render(<SectionNav />);
    const terminal = screen.getByRole('button', { name: 'section.terminal' });
    const hasPointerCapture = vi.fn(() => true);
    const releasePointerCapture = vi.fn();
    Object.defineProperty(terminal, 'setPointerCapture', { configurable: true, value: vi.fn() });
    Object.defineProperty(terminal, 'hasPointerCapture', { configurable: true, value: hasPointerCapture });
    Object.defineProperty(terminal, 'releasePointerCapture', { configurable: true, value: releasePointerCapture });

    // First tap delivers pointerdown, but WKWebView drops pointerup.
    fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    expect(useAppStore.getState().activeSection).toBe('terminal');

    // Moving the cursor with no button held proves the press ended.
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', buttons: 0 });
    expect(releasePointerCapture).toHaveBeenCalledWith(1);

    act(() => {
      useAppStore.getState().setActiveSection('sftp');
    });

    // A later tap whose pointerdown is omitted must still activate immediately.
    fireEvent.pointerUp(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.click(terminal, { detail: 1 });

    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('clears a dropped pointerup after interacting elsewhere, releasing outside, or blurring the window', () => {
    render(<SectionNav />);
    const workbench = screen.getByRole('button', { name: 'section.workbench' });
    const terminal = screen.getByRole('button', { name: 'section.terminal' });
    const sftp = screen.getByRole('button', { name: 'section.sftp' });

    // 1. Dropped pointerup followed by tapping another section.
    fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerDown(sftp, { button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(sftp, { button: 0, pointerId: 1, pointerType: 'mouse' });
    expect(useAppStore.getState().activeSection).toBe('sftp');

    fireEvent.pointerUp(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    expect(useAppStore.getState().activeSection).toBe('terminal');

    // 2. Dropped pointerup on the button, released outside on document.body.
    fireEvent.pointerDown(workbench, { button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(document.body, { button: 0, pointerId: 1, pointerType: 'mouse' });
    act(() => {
      useAppStore.getState().setActiveSection('sftp');
    });

    fireEvent.click(workbench, { detail: 1 });
    expect(useAppStore.getState().activeSection).toBe('workbench');

    // 3. Dropped pointerup followed by window blur.
    fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.blur(window);
    act(() => {
      useAppStore.getState().setActiveSection('sftp');
    });

    fireEvent.pointerUp(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('keeps press deduplication intact when the pointer jitters while the button is still held', () => {
    render(<SectionNav />);
    const terminal = screen.getByRole('button', { name: 'section.terminal' });
    const onStoreChange = vi.fn();
    const unsubscribe = useAppStore.subscribe(onStoreChange);

    try {
      fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
      fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', buttons: 1 });
      fireEvent.pointerUp(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
      fireEvent.click(terminal, { detail: 1 });

      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(onStoreChange).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('cancels a prior pending-click timer when a rapid second press starts', () => {
    vi.useFakeTimers();
    const onStoreChange = vi.fn();
    let unsubscribe: (() => void) | undefined;
    try {
      render(<SectionNav />);
      const terminal = screen.getByRole('button', { name: 'section.terminal' });

      // First tap ends without a click, scheduling the 0ms reset timer.
      fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
      fireEvent.pointerUp(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });

      act(() => {
        useAppStore.getState().setActiveSection('workbench');
      });

      unsubscribe = useAppStore.subscribe(onStoreChange);

      // Second press begins before the previous reset timer fires.
      fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
      vi.runAllTimers();
      fireEvent.pointerUp(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
      fireEvent.click(terminal, { detail: 1 });

      expect(useAppStore.getState().activeSection).toBe('terminal');
      expect(onStoreChange).toHaveBeenCalledOnce();
    } finally {
      unsubscribe?.();
      vi.useRealTimers();
    }
  });

  it('clears press state even when an outside pointerup stops propagation', () => {
    render(
      <>
        <SectionNav />
        <div
          data-testid="outside-stopper"
          onPointerUp={(event) => event.stopPropagation()}
        />
      </>,
    );
    const terminal = screen.getByRole('button', { name: 'section.terminal' });
    const outside = screen.getByTestId('outside-stopper');

    fireEvent.pointerDown(terminal, { button: 0, pointerId: 1, pointerType: 'mouse' });
    fireEvent.pointerUp(outside, { button: 0, pointerId: 1, pointerType: 'mouse' });
    act(() => {
      useAppStore.getState().setActiveSection('sftp');
    });

    fireEvent.click(terminal, { detail: 1 });
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });
});
