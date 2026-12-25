import { useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { DragDropEvent } from '@tauri-apps/api/window';
import type { Event as TauriEvent } from '@tauri-apps/api/event';

export interface UseSystemFileDropOptions {
  enabled?: boolean;
  leftPaneRef: React.RefObject<HTMLElement | null>;
  rightPaneRef: React.RefObject<HTMLElement | null>;
  onDrop: (paths: string[], side: 'local' | 'remote') => void;
  onDropRejected?: (side: 'local' | 'remote') => void;
  canDrop?: (side: 'local' | 'remote') => boolean;
}

export interface UseSystemFileDropResult {
  dragActive: boolean;
  hoveredSide: 'local' | 'remote' | null;
}

export function useSystemFileDrop(options: UseSystemFileDropOptions): UseSystemFileDropResult {
  const [dragActive, setDragActive] = useState(false);
  const [hoveredSide, setHoveredSide] = useState<'local' | 'remote' | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const enabled = options.enabled !== false;

  useEffect(() => {
    if (!enabled) {
      setDragActive(false);
      setHoveredSide(null);
      return;
    }
    let cancelled = false;
    let cachedRects: { left?: DOMRect; right?: DOMRect; measuredAt: number } | null = null;
    const RECT_CACHE_TTL_MS = 120;

    const getPaneRects = (forceFresh: boolean): { left?: DOMRect; right?: DOMRect } => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!forceFresh && cachedRects && now - cachedRects.measuredAt < RECT_CACHE_TTL_MS) {
        return cachedRects;
      }
      cachedRects = {
        left: optionsRef.current.leftPaneRef.current?.getBoundingClientRect(),
        right: optionsRef.current.rightPaneRef.current?.getBoundingClientRect(),
        measuredAt: now,
      };
      return cachedRects;
    };

    const toLogicalPosition = (position: { x: number; y: number }): { x: number; y: number } => {
      const scale = window.devicePixelRatio || 1;
      return { x: position.x / scale, y: position.y / scale };
    };

    const unlistenPromise = getCurrentWindow().onDragDropEvent((event: TauriEvent<DragDropEvent>) => {
      if (cancelled) return;
      const { payload } = event;
      switch (payload.type) {
        case 'enter': {
          setDragActive(true);
          const rects = getPaneRects(true);
          setHoveredSide(resolveSideFromRects(toLogicalPosition(payload.position), rects.left, rects.right));
          break;
        }
        case 'over': {
          setDragActive(true);
          const rects = getPaneRects(false);
          setHoveredSide(resolveSideFromRects(toLogicalPosition(payload.position), rects.left, rects.right));
          break;
        }
        case 'leave': {
          cachedRects = null;
          setDragActive(false);
          setHoveredSide(null);
          break;
        }
        case 'drop': {
          const rects = getPaneRects(true);
          cachedRects = null;
          setDragActive(false);
          setHoveredSide(null);
          const side = resolveSideFromRects(toLogicalPosition(payload.position), rects.left, rects.right);
          if (side) {
            if (!optionsRef.current.canDrop || optionsRef.current.canDrop(side)) {
              optionsRef.current.onDrop(payload.paths, side);
            } else {
              optionsRef.current.onDropRejected?.(side);
            }
          }
          break;
        }
      }
    });

    return () => {
      cancelled = true;
      cachedRects = null;
      // The listener may still be registering when we unmount; wait for the
      // registration promise so the unlisten function is never dropped.
      void unlistenPromise.then((unlisten) => unlisten?.());
    };
  }, [enabled]);

  return { dragActive, hoveredSide };
}

function resolveSideFromRects(
  position: { x: number; y: number },
  leftRect: DOMRect | undefined,
  rightRect: DOMRect | undefined,
): 'local' | 'remote' | null {
  if (leftRect && containsPoint(leftRect, position)) return 'local';
  if (rightRect && containsPoint(rightRect, position)) return 'remote';
  return null;
}

function containsPoint(rect: DOMRect, point: { x: number; y: number }): boolean {
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  );
}
