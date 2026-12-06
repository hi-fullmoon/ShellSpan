import { useCallback, useEffect, useRef } from 'react';

/**
 * Makes discrete desktop navigation actions resilient to WKWebView dropping a
 * trackpad tap event. macOS tap-to-click can occasionally omit pointerdown on
 * a rapid subsequent tap, even though pointerup still reaches the target; it
 * can also omit pointerup after pointerdown, which would otherwise leave press
 * tracking stuck and swallow a later tap.
 *
 * Pointer interactions activate as soon as they begin, so an omitted native
 * click cannot leave the UI unchanged. Keyboard activation continues to use
 * click, preserving the button's normal accessibility behavior.
 */
export function useTrackpadSafeActivation(onActivate: () => void): {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: React.PointerEvent<HTMLElement>) => void;
  onClick: (event: React.MouseEvent<HTMLElement>) => void;
} {
  const pressedPointerIdRef = useRef<number | null>(null);
  const capturedTargetRef = useRef<HTMLElement | null>(null);
  const pointerActivationPendingClickRef = useRef(false);
  const pendingClickResetTimerRef = useRef<number | null>(null);
  const removeWindowListenersRef = useRef<(() => void) | null>(null);

  const detachWindowListeners = useCallback((): void => {
    removeWindowListenersRef.current?.();
    removeWindowListenersRef.current = null;
  }, []);

  const releaseCapturedPointer = useCallback((pointerId: number | null): void => {
    const target = capturedTargetRef.current;
    capturedTargetRef.current = null;
    if (!target || pointerId === null) return;
    try {
      if (typeof target.hasPointerCapture === 'function' && target.hasPointerCapture(pointerId)) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Pointer capture cleanup is best-effort in WKWebView.
    }
  }, []);

  const cancelPendingClickResetTimer = useCallback((): void => {
    if (pendingClickResetTimerRef.current !== null) {
      window.clearTimeout(pendingClickResetTimerRef.current);
      pendingClickResetTimerRef.current = null;
    }
  }, []);

  const clearPendingClick = useCallback((): void => {
    cancelPendingClickResetTimer();
    pointerActivationPendingClickRef.current = false;
  }, [cancelPendingClickResetTimer]);

  const clearPressedPointer = useCallback((): void => {
    const pointerId = pressedPointerIdRef.current;
    pressedPointerIdRef.current = null;
    detachWindowListeners();
    releaseCapturedPointer(pointerId);
    clearPendingClick();
  }, [clearPendingClick, detachWindowListeners, releaseCapturedPointer]);

  const schedulePendingClickReset = useCallback((): void => {
    cancelPendingClickResetTimer();
    pendingClickResetTimerRef.current = window.setTimeout(() => {
      pendingClickResetTimerRef.current = null;
      pointerActivationPendingClickRef.current = false;
    }, 0);
  }, [cancelPendingClickResetTimer]);

  const attachWindowReleaseListeners = useCallback((pointerId: number): void => {
    detachWindowListeners();

    const handleWindowPointerMove = (event: PointerEvent): void => {
      if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
        clearPressedPointer();
      }
    };

    const handleWindowPointerDown = (): void => {
      clearPressedPointer();
    };

    const handleWindowPointerEnd = (event: PointerEvent): void => {
      if (pressedPointerIdRef.current !== pointerId || event.pointerId !== pointerId) return;
      if (event.target instanceof Node && capturedTargetRef.current?.contains(event.target)) {
        return;
      }
      clearPressedPointer();
    };

    const handleWindowBlur = (): void => {
      clearPressedPointer();
    };

    window.addEventListener('pointermove', handleWindowPointerMove, true);
    window.addEventListener('pointerdown', handleWindowPointerDown, true);
    window.addEventListener('pointerup', handleWindowPointerEnd, true);
    window.addEventListener('pointercancel', handleWindowPointerEnd, true);
    window.addEventListener('blur', handleWindowBlur);

    removeWindowListenersRef.current = () => {
      window.removeEventListener('pointermove', handleWindowPointerMove, true);
      window.removeEventListener('pointerdown', handleWindowPointerDown, true);
      window.removeEventListener('pointerup', handleWindowPointerEnd, true);
      window.removeEventListener('pointercancel', handleWindowPointerEnd, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [clearPressedPointer, detachWindowListeners]);

  useEffect(() => clearPressedPointer, [clearPressedPointer]);

  const activateFromPointer = useCallback((): void => {
    cancelPendingClickResetTimer();
    pointerActivationPendingClickRef.current = true;
    onActivate();
  }, [cancelPendingClickResetTimer, onActivate]);

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    pressedPointerIdRef.current = event.pointerId;
    capturedTargetRef.current = event.currentTarget;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best-effort in WKWebView.
    }
    attachWindowReleaseListeners(event.pointerId);
    activateFromPointer();
  }, [activateFromPointer, attachWindowReleaseListeners]);

  const onPointerUp = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    if (event.pointerType !== 'mouse' || event.button !== 0) return;
    // If this element did not receive the corresponding pointerdown, this is
    // the WKWebView trackpad-tap case. The release is still a valid activation.
    const matchedPress = pressedPointerIdRef.current === event.pointerId;
    pressedPointerIdRef.current = null;
    capturedTargetRef.current = null;
    detachWindowListeners();
    if (!matchedPress) {
      activateFromPointer();
    }
    schedulePendingClickReset();
  }, [activateFromPointer, detachWindowListeners, schedulePendingClickReset]);

  const onPointerCancel = useCallback((event: React.PointerEvent<HTMLElement>): void => {
    if (
      pressedPointerIdRef.current !== null
      && pressedPointerIdRef.current !== event.pointerId
    ) return;
    clearPressedPointer();
  }, [clearPressedPointer]);

  const onClick = useCallback((event: React.MouseEvent<HTMLElement>): void => {
    // Pointer clicks normally follow pointerdown/pointerup. They have a
    // positive detail value, while keyboard-synthesized clicks use 0.
    if (event.detail > 0 && pointerActivationPendingClickRef.current) {
      clearPendingClick();
      return;
    }
    clearPendingClick();
    onActivate();
  }, [clearPendingClick, onActivate]);

  return { onPointerDown, onPointerUp, onPointerCancel, onClick };
}
