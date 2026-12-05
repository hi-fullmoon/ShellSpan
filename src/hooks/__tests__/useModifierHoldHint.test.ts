import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Platform } from '@/lib/platform';

const mockPlatform = vi.hoisted(() => ({ current: 'macos' as Platform }));

vi.mock('@/hooks/usePlatform', () => ({
  usePlatform: () => mockPlatform.current,
}));

import {
  DEFAULT_HOLD_DELAY_MACOS_MS,
  DEFAULT_HOLD_DELAY_OTHER_MS,
  useModifierHoldHint,
} from '../useModifierHoldHint';

describe('useModifierHoldHint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockPlatform.current = 'macos';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows after the macOS hold delay and hides immediately on Meta keyup', () => {
    const { result } = renderHook(() => useModifierHoldHint(true));

    expect(result.current.visible).toBe(false);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS - 10);
    });
    expect(result.current.visible).toBe(false);

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(result.current).toEqual({ visible: true, shiftHeld: false, altHeld: false });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', metaKey: false, bubbles: true }));
    });
    expect(result.current.visible).toBe(false);
  });

  it('cancels pending hold when a chord key is pressed quickly and ignores subsequent modifier repeat', () => {
    const { result } = renderHook(() => useModifierHoldHint(true));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, repeat: true, bubbles: true }));
      vi.advanceTimersByTime(500);
    });

    expect(result.current.visible).toBe(false);
  });

  it('cancels pending hold on wheel events such as Ctrl+Wheel zoom', () => {
    mockPlatform.current = 'windows';
    const { result } = renderHook(() => useModifierHoldHint(true));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
      vi.advanceTimersByTime(200);
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true }));
      vi.advanceTimersByTime(500);
    });

    expect(result.current.visible).toBe(false);
  });

  it('tracks Shift progressively while Meta remains held', () => {
    const { result } = renderHook(() => useModifierHoldHint(true));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });
    expect(result.current).toEqual({ visible: true, shiftHeld: false, altHeld: false });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', metaKey: true, shiftKey: true, bubbles: true }));
    });
    expect(result.current).toEqual({ visible: true, shiftHeld: true, altHeld: false });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', metaKey: true, shiftKey: false, bubbles: true }));
    });
    expect(result.current).toEqual({ visible: true, shiftHeld: false, altHeld: false });
  });

  it('dismisses on window blur and pointerdown to avoid stuck hints', () => {
    const { result } = renderHook(() => useModifierHoldHint(true));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.visible).toBe(false);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });
    expect(result.current.visible).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    });
    expect(result.current.visible).toBe(false);
  });

  it('ignores Control hold on macOS so terminal Ctrl sequences stay untouched', () => {
    const { result } = renderHook(() => useModifierHoldHint(true));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
      vi.advanceTimersByTime(1000);
    });

    expect(result.current.visible).toBe(false);
  });

  it('uses Control hold with non-macOS delay on Windows and Linux', () => {
    mockPlatform.current = 'windows';
    const { result } = renderHook(() => useModifierHoldHint(true));

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.visible).toBe(false);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_OTHER_MS - 10);
    });
    expect(result.current.visible).toBe(false);

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(result.current.visible).toBe(true);
  });

  it('resets immediately when disabled while visible', () => {
    const { result, rerender } = renderHook(
      ({ enabled }) => useModifierHoldHint(enabled),
      { initialProps: { enabled: true } },
    );

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true, bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_HOLD_DELAY_MACOS_MS);
    });
    expect(result.current.visible).toBe(true);

    rerender({ enabled: false });
    expect(result.current.visible).toBe(false);
  });
});
