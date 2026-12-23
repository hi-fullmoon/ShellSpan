import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeComposerToolbar } from '../composer-toolbar-layout';

describe('observeComposerToolbar', () => {
  const resizeCallbacks: ResizeObserverCallback[] = [];
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    resizeCallbacks.length = 0;
    globalThis.ResizeObserver = class MockResizeObserver {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        resizeCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        const index = resizeCallbacks.indexOf(this.callback);
        if (index >= 0) resizeCallbacks.splice(index, 1);
      }
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function createToolbarFixture(widthsByStage: Record<string, [number, number]>) {
    const toolbar = document.createElement('div');
    toolbar.style.paddingLeft = '8px';
    toolbar.style.paddingRight = '8px';
    toolbar.style.columnGap = '12px';

    const leftGroup = document.createElement('div');
    const rightGroup = document.createElement('div');
    toolbar.append(leftGroup, rightGroup);
    document.body.append(toolbar);

    let currentClientWidth = 640;
    Object.defineProperty(toolbar, 'clientWidth', {
      configurable: true,
      get: () => currentClientWidth,
    });

    const leftRectSpy = vi.spyOn(leftGroup, 'getBoundingClientRect').mockImplementation(() => {
      const stage = toolbar.dataset.compact ?? 'full';
      const [width] = widthsByStage[stage] ?? widthsByStage.full;
      return { width, height: 28, top: 0, left: 0, right: width, bottom: 28, x: 0, y: 0, toJSON: () => ({}) };
    });
    const rightRectSpy = vi.spyOn(rightGroup, 'getBoundingClientRect').mockImplementation(() => {
      const stage = toolbar.dataset.compact ?? 'full';
      const [, width] = widthsByStage[stage] ?? widthsByStage.full;
      return { width, height: 28, top: 0, left: 0, right: width, bottom: 28, x: 0, y: 0, toJSON: () => ({}) };
    });

    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const id = nextFrameId++;
      queuedFrames.set(id, callback);
      return id;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      queuedFrames.delete(id);
    });

    const triggerResize = (nextWidth: number) => {
      currentClientWidth = nextWidth;
      for (const callback of resizeCallbacks) {
        callback([], {} as ResizeObserver);
      }
      const callbacks = [...queuedFrames.values()];
      queuedFrames.clear();
      for (const callback of callbacks) callback(16);
    };

    const flushFrames = () => {
      const callbacks = [...queuedFrames.values()];
      queuedFrames.clear();
      for (const callback of callbacks) callback(16);
    };

    return {
      toolbar,
      leftGroup,
      rightGroup,
      leftRectSpy,
      rightRectSpy,
      setClientWidth: (width: number) => { currentClientWidth = width; },
      triggerResize,
      flushFrames,
    };
  }

  it('caches measured stage widths across resizes and avoids redundant reflows when dragging back and forth', () => {
    // Available width = clientWidth - 16; required width = left + right + 12 (columnGap).
    // full: 532, model: 472, sandbox: 412, surface: 352.
    const fixture = createToolbarFixture({
      full: [280, 240],
      model: [280, 180],
      sandbox: [220, 180],
      surface: [160, 180],
      permission: [120, 180],
    });

    const cleanup = observeComposerToolbar(fixture.toolbar);
    try {
      expect(fixture.toolbar.dataset.compact).toBe('full');
      expect(fixture.toolbar.dataset.measuring).toBeUndefined();
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(1);

      // Dragging within the 'full' stage performs zero additional layout measurements.
      fixture.triggerResize(600);
      fixture.triggerResize(580);
      fixture.triggerResize(560);
      expect(fixture.toolbar.dataset.compact).toBe('full');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(1);

      // Crossing into 'model' measures only the newly encountered 'model' stage once.
      fixture.triggerResize(500);
      expect(fixture.toolbar.dataset.compact).toBe('model');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(2);

      // Crossing into 'sandbox', 'surface', and 'permission' measures each non-fallback stage once.
      fixture.triggerResize(440);
      expect(fixture.toolbar.dataset.compact).toBe('sandbox');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(3);

      fixture.triggerResize(380);
      expect(fixture.toolbar.dataset.compact).toBe('surface');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(4);

      // 'permission' is the final fallback stage and does not require a measurement pass.
      fixture.triggerResize(320);
      expect(fixture.toolbar.dataset.compact).toBe('permission');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(4);

      // Dragging all the way back up and down reuses cached thresholds with zero layout reads.
      fixture.triggerResize(380);
      expect(fixture.toolbar.dataset.compact).toBe('surface');
      fixture.triggerResize(440);
      expect(fixture.toolbar.dataset.compact).toBe('sandbox');
      fixture.triggerResize(500);
      expect(fixture.toolbar.dataset.compact).toBe('model');
      fixture.triggerResize(620);
      expect(fixture.toolbar.dataset.compact).toBe('full');
      fixture.triggerResize(320);
      expect(fixture.toolbar.dataset.compact).toBe('permission');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(4);
      expect(fixture.toolbar.dataset.measuring).toBeUndefined();
    } finally {
      cleanup();
    }
  });

  it('invalidates cached measurements when toolbar spacing changes or DOM content mutates', async () => {
    const widths: Record<string, [number, number]> = {
      full: [280, 240],
      model: [280, 180],
      sandbox: [220, 180],
      surface: [160, 180],
    };
    const fixture = createToolbarFixture(widths);
    const cleanup = observeComposerToolbar(fixture.toolbar);
    try {
      expect(fixture.toolbar.dataset.compact).toBe('full');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(1);

      // Crossing a container breakpoint changes padding/columnGap -> measures under the new layout key.
      fixture.toolbar.style.paddingLeft = '7px';
      fixture.toolbar.style.paddingRight = '7px';
      fixture.toolbar.style.columnGap = '4px';
      fixture.triggerResize(380);
      expect(fixture.toolbar.dataset.compact).toBe('surface');
      const readsAfterBreakpoint = fixture.leftRectSpy.mock.calls.length;
      expect(readsAfterBreakpoint).toBeGreaterThan(1);

      // Returning to the original spacing regime reuses its previously cached measurements.
      fixture.toolbar.style.paddingLeft = '8px';
      fixture.toolbar.style.paddingRight = '8px';
      fixture.toolbar.style.columnGap = '12px';
      fixture.triggerResize(620);
      expect(fixture.toolbar.dataset.compact).toBe('full');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(readsAfterBreakpoint);

      // Mutating toolbar DOM invalidates all cached measurements and re-evaluates stages.
      widths.full = [420, 260];
      fixture.leftGroup.append(document.createElement('span'));
      await Promise.resolve();
      fixture.flushFrames();
      expect(fixture.toolbar.dataset.compact).toBe('model');
      expect(fixture.leftRectSpy.mock.calls.length).toBeGreaterThan(readsAfterBreakpoint);
    } finally {
      cleanup();
    }
  });

  it('does not cache zero-width measurements while hidden and measures accurately once visible', () => {
    const fixture = createToolbarFixture({
      full: [280, 240],
      model: [280, 180],
      sandbox: [220, 180],
      surface: [160, 180],
    });
    fixture.setClientWidth(0);

    const cleanup = observeComposerToolbar(fixture.toolbar);
    try {
      expect(fixture.toolbar.dataset.compact).toBe('full');
      expect(fixture.leftRectSpy).not.toHaveBeenCalled();

      fixture.triggerResize(440);
      expect(fixture.toolbar.dataset.compact).toBe('sandbox');
      expect(fixture.leftRectSpy).toHaveBeenCalledTimes(3);
    } finally {
      cleanup();
    }
  });
});
