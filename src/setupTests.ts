import '@testing-library/jest-dom';
import { beforeEach, vi } from 'vitest';
import { clearDirectoryListingCache } from '@/lib/sftp/directory-listing-cache';
import { useAiDraftStore } from '@/stores/aiDraftStore';
import '@/tests/real-canvas';

// The directory listing cache is module-level state; reset it between tests
// so cached entries never leak across test cases.
beforeEach(() => {
  clearDirectoryListingCache();
  useAiDraftStore.setState({ drafts: {} });
});

// Node >= 22 ships an experimental `localStorage` global that shadows jsdom's
// Storage during environment population and returns `undefined` unless the
// process was started with `--localstorage-file`. Provide a real in-memory
// Storage so tests that read/write window.localStorage behave correctly.
const store = new Map<string, string>();
const localStorageMock: Storage = {
  get length() {
    return store.size;
  },
  clear() {
    store.clear();
  },
  getItem(key) {
    return store.get(key) ?? null;
  },
  key(index) {
    return Array.from(store.keys())[index] ?? null;
  },
  removeItem(key) {
    store.delete(key);
  },
  setItem(key, value) {
    store.set(key, String(value));
  },
};

Object.defineProperty(window, 'localStorage', {
  configurable: true,
  value: localStorageMock,
});

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: localStorageMock,
});

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

class ResizeObserverMock implements ResizeObserver {
  disconnect(): void {}

  observe(target: Element): void {
    // Base UI's scroll viewport assumes Web Animations is available whenever
    // ResizeObserver is. Keep that polyfill scoped to the observed viewport so
    // popup/tab exit behavior still matches jsdom's animation-free behavior.
    if (
      target.getAttribute('data-slot') === 'scroll-area-viewport'
      || target.classList.contains('base-ui-disable-scrollbar')
    ) {
      Object.defineProperty(target, 'getAnimations', {
        configurable: true,
        value: () => [],
      });
    }
  }

  unobserve(): void {}
}

Object.defineProperty(window, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: ResizeObserverMock,
});

Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: ResizeObserverMock,
});

// Keep the existing no-canvas fallback for layout-free component tests.
// Terminal suites use enableRealCanvas() to run xterm's real 2D renderer.
Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
  configurable: true,
  value: vi.fn(() => null),
});

// jsdom does not yet expose the ARIA reflection properties used by
// react-resizable-panels to distinguish enabled separators.
if (!('ariaDisabled' in Element.prototype)) {
  Object.defineProperty(Element.prototype, 'ariaDisabled', {
    configurable: true,
    get() {
      return this.getAttribute('aria-disabled');
    },
    set(value: string | null) {
      if (value === null) this.removeAttribute('aria-disabled');
      else this.setAttribute('aria-disabled', value);
    },
  });
}

// jsdom has selection ranges but no layout measurements; Lexical scrolls caret ranges.
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null });

// ClipboardEvent is absent in jsdom; Lexical uses its identity for plain-text paste.
if (typeof ClipboardEvent === 'undefined') {
  class TestClipboardEvent extends Event {
    readonly clipboardData: DataTransfer | null;
    constructor(type: string, init: ClipboardEventInit = {}) {
      super(type, init);
      this.clipboardData = init.clipboardData ?? null;
    }
  }
  Object.defineProperty(globalThis, 'ClipboardEvent', { configurable: true, value: TestClipboardEvent });
  Object.defineProperty(window, 'ClipboardEvent', { configurable: true, value: TestClipboardEvent });
}
