import { useEffect, useRef, useState } from 'react';
import { usePlatform } from '@/hooks/usePlatform';

export const DEFAULT_HOLD_DELAY_MACOS_MS = 350;
export const DEFAULT_HOLD_DELAY_OTHER_MS = 450;

export interface ModifierHoldState {
  visible: boolean;
  shiftHeld: boolean;
  altHeld: boolean;
}

const INITIAL_STATE: ModifierHoldState = {
  visible: false,
  shiftHeld: false,
  altHeld: false,
};

export interface UseModifierHoldHintOptions {
  delayMs?: number;
}

export function useModifierHoldHint(
  enabled: boolean,
  options?: UseModifierHoldHintOptions,
): ModifierHoldState {
  const platform = usePlatform();
  const [state, setState] = useState<ModifierHoldState>(INITIAL_STATE);
  const timerRef = useRef<number | null>(null);
  const primaryHeldRef = useRef(false);
  const visibleRef = useRef(false);
  const shiftHeldRef = useRef(false);
  const altHeldRef = useRef(false);

  const delayMs = options?.delayMs
    ?? (platform === 'macos' ? DEFAULT_HOLD_DELAY_MACOS_MS : DEFAULT_HOLD_DELAY_OTHER_MS);

  useEffect(() => {
    const clearTimer = (): void => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const reset = (): void => {
      clearTimer();
      primaryHeldRef.current = false;
      shiftHeldRef.current = false;
      altHeldRef.current = false;
      if (visibleRef.current) {
        visibleRef.current = false;
        setState(INITIAL_STATE);
      }
    };

    if (!enabled) {
      reset();
      return;
    }

    const primaryKey = platform === 'macos' ? 'Meta' : 'Control';

    const syncVisibleModifiers = (): void => {
      if (!visibleRef.current) return;
      const nextShift = shiftHeldRef.current;
      const nextAlt = altHeldRef.current;
      setState((prev) => (
        prev.visible && prev.shiftHeld === nextShift && prev.altHeld === nextAlt
          ? prev
          : { visible: true, shiftHeld: nextShift, altHeld: nextAlt }
      ));
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) {
        reset();
        return;
      }

      if (event.key === primaryKey) {
        // Ignore conflicting primary modifier combinations (e.g. Ctrl+Meta on macOS).
        if (platform === 'macos' ? event.ctrlKey : event.metaKey) {
          reset();
          return;
        }
        shiftHeldRef.current = event.shiftKey;
        altHeldRef.current = event.altKey;

        if (primaryHeldRef.current) {
          syncVisibleModifiers();
          return;
        }

        // Ignore OS key-repeat events after a chord dismissed the hold state so
        // keeping the modifier pressed post-chord does not re-open the overlay.
        if (event.repeat) return;

        primaryHeldRef.current = true;
        clearTimer();
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (!primaryHeldRef.current) return;
          visibleRef.current = true;
          setState({
            visible: true,
            shiftHeld: shiftHeldRef.current,
            altHeld: altHeldRef.current,
          });
        }, delayMs);
        return;
      }

      if (event.key === 'Shift') {
        if (!primaryHeldRef.current) return;
        shiftHeldRef.current = true;
        syncVisibleModifiers();
        return;
      }

      if (event.key === 'Alt') {
        if (!primaryHeldRef.current) return;
        altHeldRef.current = true;
        syncVisibleModifiers();
        return;
      }

      // Any non-modifier key press cancels the pending timer or dismisses the overlay
      // so fast chords (Cmd+C, Cmd+W, Cmd+Tab, etc.) never flicker or linger.
      if (primaryHeldRef.current || visibleRef.current) {
        reset();
      }
    };

    const handleKeyUp = (event: KeyboardEvent): void => {
      if (event.key === primaryKey) {
        reset();
        return;
      }
      if (event.key === 'Shift' && primaryHeldRef.current) {
        shiftHeldRef.current = false;
        syncVisibleModifiers();
        return;
      }
      if (event.key === 'Alt' && primaryHeldRef.current) {
        altHeldRef.current = false;
        syncVisibleModifiers();
      }
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState !== 'visible') {
        reset();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', reset);
    window.addEventListener('pointerdown', reset, true);
    window.addEventListener('wheel', reset, { capture: true, passive: true });
    window.addEventListener('contextmenu', reset, true);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearTimer();
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', reset);
      window.removeEventListener('pointerdown', reset, true);
      window.removeEventListener('wheel', reset, true);
      window.removeEventListener('contextmenu', reset, true);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [delayMs, enabled, platform]);

  return state;
}
