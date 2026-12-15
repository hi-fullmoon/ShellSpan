import type React from 'react';
import { useRef } from 'react';

const EMPTY_SPACE_DBLCLICK_FIRST_PRESS_MAX_AGE_MS = 1000;

interface EmptySpacePressState {
  firstDownEmpty: boolean | null;
  firstDownTimeStamp: number | null;
  lastDownEmpty: boolean | null;
  lastUpEmpty: boolean | null;
}

export function useTabBarEmptySpaceDoubleClick(options: {
  enabled: boolean;
  excludedSelector: string;
  onDoubleClick?: () => void;
}): {
  onMouseDownCapture: React.MouseEventHandler<HTMLElement>;
  onMouseUpCapture: React.MouseEventHandler<HTMLElement>;
  onDoubleClick: React.MouseEventHandler<HTMLElement>;
} {
  const { enabled, excludedSelector, onDoubleClick } = options;
  const pressStateRef = useRef<EmptySpacePressState>({
    firstDownEmpty: null,
    firstDownTimeStamp: null,
    lastDownEmpty: null,
    lastUpEmpty: null,
  });

  const isEmptySpaceTarget = (target: EventTarget | null, container: EventTarget & Element): boolean => (
    target instanceof Element
    && container.contains(target)
    && !target.closest(excludedSelector)
  );

  // Track primary-button press/release origins in the capture phase. On macOS
  // trackpad tap-to-click in WKWebView, a tab double-tap can drop its second
  // mouseup; the next tap on another tab then synthesizes a dblclick on their
  // lowest common ancestor (e.g. role="tablist" or the tab bar container),
  // which must not be treated as double-clicking empty tab-bar space.
  const onMouseDownCapture: React.MouseEventHandler<HTMLElement> = (event) => {
    if (event.button !== 0) return;
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
    const empty = !event.target.closest(excludedSelector);
    if (event.detail <= 1) {
      pressStateRef.current = {
        firstDownEmpty: empty,
        firstDownTimeStamp: event.timeStamp,
        lastDownEmpty: empty,
        lastUpEmpty: null,
      };
    } else {
      pressStateRef.current.lastDownEmpty = empty;
      pressStateRef.current.lastUpEmpty = null;
    }
  };

  const onMouseUpCapture: React.MouseEventHandler<HTMLElement> = (event) => {
    if (event.button !== 0) return;
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
    pressStateRef.current.lastUpEmpty = !event.target.closest(excludedSelector);
  };

  const handleDoubleClick: React.MouseEventHandler<HTMLElement> = (event) => {
    if (!enabled || !onDoubleClick) return;
    if (!isEmptySpaceTarget(event.target, event.currentTarget)) return;
    if (event.detail > 0) {
      const { firstDownEmpty, firstDownTimeStamp, lastDownEmpty, lastUpEmpty } = pressStateRef.current;
      const hasRecentFirstDown = firstDownTimeStamp !== null
        && event.timeStamp - firstDownTimeStamp >= 0
        && event.timeStamp - firstDownTimeStamp <= EMPTY_SPACE_DBLCLICK_FIRST_PRESS_MAX_AGE_MS;
      if (
        (hasRecentFirstDown && firstDownEmpty === false)
        || lastDownEmpty === false
        || lastUpEmpty === false
      ) {
        return;
      }
    }
    onDoubleClick();
  };

  return {
    onMouseDownCapture,
    onMouseUpCapture,
    onDoubleClick: handleDoubleClick,
  };
}
