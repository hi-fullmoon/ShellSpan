import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
} from '@codemirror/language';
import { highlightSelectionMatches, search } from '@codemirror/search';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import {
  getCachedEditorState,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import { cn } from '@/lib/utils';
import { CodeEditorFindReplaceBar } from './find-replace-bar';
import { loadCodeEditorLanguage } from './language-loader';
import { createShellSpanCodeEditorTheme } from './theme';

// Compartments act purely as keys inside each EditorState, so module-level singletons
// let restored cached EditorStates be cleanly reconfigured across component remounts.
const readOnlyCompartment = new Compartment();
const wrapCompartment = new Compartment();
const gutterCompartment = new Compartment();
const richFeaturesCompartment = new Compartment();
const languageCompartment = new Compartment();
const handlersCompartment = new Compartment();
const sharedThemeExtension = createShellSpanCodeEditorTheme();

const SCROLLBAR_TRACK_PADDING_PX = 2;
const SCROLLBAR_CORNER_PX = 10;
const SCROLLBAR_MIN_THUMB_PX = 36;
const SCROLLBAR_SCROLL_REVEAL_MS = 500;

interface CodeEditorOverlayScrollbarsProps {
  readonly view: EditorView | null;
  readonly docVersion: number;
  readonly wrap: boolean;
  readonly showLineNumbers: boolean;
}

function CodeEditorOverlayScrollbars({
  view,
  docVersion,
  wrap,
  showLineNumbers,
}: CodeEditorOverlayScrollbarsProps): React.ReactNode {
  const [overflow, setOverflow] = useState<{ readonly x: boolean; readonly y: boolean }>({
    x: false,
    y: false,
  });
  const [draggingAxis, setDraggingAxis] = useState<'x' | 'y' | null>(null);
  const [scrolling, setScrolling] = useState(false);
  const vTrackRef = useRef<HTMLDivElement>(null);
  const vThumbRef = useRef<HTMLDivElement>(null);
  const hTrackRef = useRef<HTMLDivElement>(null);
  const hThumbRef = useRef<HTMLDivElement>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedAtRef = useRef<number>(0);
  const dragRef = useRef<{
    readonly axis: 'x' | 'y';
    readonly pointerId: number;
    readonly startClient: number;
    readonly startScroll: number;
    readonly maxScroll: number;
    readonly maxTravel: number;
  } | null>(null);

  const syncMetrics = useCallback(() => {
    const scroller = view?.scrollDOM;
    if (!scroller) return;

    const maxScrollY = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const maxScrollX = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    const hasY = maxScrollY > 1;
    const hasX = maxScrollX > 1;

    setOverflow((prev) => (prev.x === hasX && prev.y === hasY ? prev : { x: hasX, y: hasY }));

    const corner = hasX && hasY ? SCROLLBAR_CORNER_PX : 0;

    if (hasY && vThumbRef.current) {
      const trackSpan = Math.max(0, scroller.clientHeight - corner - SCROLLBAR_TRACK_PADDING_PX * 2);
      const thumbSize = Math.min(
        trackSpan,
        Math.max(SCROLLBAR_MIN_THUMB_PX, (scroller.clientHeight / scroller.scrollHeight) * trackSpan),
      );
      const maxTravel = Math.max(0, trackSpan - thumbSize);
      const offset = maxScrollY > 0 ? (scroller.scrollTop / maxScrollY) * maxTravel : 0;
      vThumbRef.current.style.height = `${thumbSize}px`;
      vThumbRef.current.style.transform = `translate3d(0, ${offset}px, 0)`;
    }

    if (hasX && hThumbRef.current) {
      const trackSpan = Math.max(0, scroller.clientWidth - corner - SCROLLBAR_TRACK_PADDING_PX * 2);
      const thumbSize = Math.min(
        trackSpan,
        Math.max(SCROLLBAR_MIN_THUMB_PX, (scroller.clientWidth / scroller.scrollWidth) * trackSpan),
      );
      const maxTravel = Math.max(0, trackSpan - thumbSize);
      const offset = maxScrollX > 0 ? (scroller.scrollLeft / maxScrollX) * maxTravel : 0;
      hThumbRef.current.style.width = `${thumbSize}px`;
      hThumbRef.current.style.transform = `translate3d(${offset}px, 0, 0)`;
    }
  }, [view]);

  useEffect(() => {
    const scroller = view?.scrollDOM;
    if (!scroller) {
      setOverflow({ x: false, y: false });
      setDraggingAxis(null);
      setScrolling(false);
      dragRef.current = null;
      return undefined;
    }

    mountedAtRef.current = performance.now();
    syncMetrics();
    const rafId = window.requestAnimationFrame(syncMetrics);
    const handleScroll = (): void => {
      syncMetrics();
      // Skip initial scroll-position restore right after mount so opening a file
      // does not flash scrollbars while the pointer sits outside the editor.
      if (performance.now() - mountedAtRef.current < 120) return;
      setScrolling(true);
      if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null;
        setScrolling(false);
      }, SCROLLBAR_SCROLL_REVEAL_MS);
    };
    scroller.addEventListener('scroll', handleScroll, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncMetrics);
      observer.observe(scroller);
      observer.observe(view.contentDOM);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      if (scrollTimerRef.current) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      dragRef.current = null;
      setDraggingAxis(null);
      setScrolling(false);
      scroller.removeEventListener('scroll', handleScroll);
      observer?.disconnect();
    };
  }, [view, syncMetrics]);

  useLayoutEffect(() => {
    syncMetrics();
  }, [docVersion, showLineNumbers, syncMetrics, wrap, overflow.x, overflow.y]);

  const startThumbDrag = useCallback(
    (axis: 'x' | 'y', event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !view) return;
      const scroller = view.scrollDOM;
      const track = axis === 'y' ? vTrackRef.current : hTrackRef.current;
      const thumb = axis === 'y' ? vThumbRef.current : hThumbRef.current;
      if (!track || !thumb) return;

      event.preventDefault();
      event.stopPropagation();

      const maxScroll = axis === 'y'
        ? Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        : Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      const trackSpan = (axis === 'y' ? track.clientHeight : track.clientWidth) - SCROLLBAR_TRACK_PADDING_PX * 2;
      const thumbSize = axis === 'y' ? thumb.offsetHeight : thumb.offsetWidth;
      const maxTravel = Math.max(1, trackSpan - thumbSize);

      event.currentTarget.setPointerCapture(event.pointerId);
      setDraggingAxis(axis);
      dragRef.current = {
        axis,
        pointerId: event.pointerId,
        startClient: axis === 'y' ? event.clientY : event.clientX,
        startScroll: axis === 'y' ? scroller.scrollTop : scroller.scrollLeft,
        maxScroll,
        maxTravel,
      };
    },
    [view],
  );

  const handleThumbPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId || !view) return;
      const delta = (drag.axis === 'y' ? event.clientY : event.clientX) - drag.startClient;
      const nextScroll = Math.max(
        0,
        Math.min(drag.maxScroll, drag.startScroll + (delta / drag.maxTravel) * drag.maxScroll),
      );
      if (drag.axis === 'y') view.scrollDOM.scrollTop = nextScroll;
      else view.scrollDOM.scrollLeft = nextScroll;
    },
    [view],
  );

  const handleThumbPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      setDraggingAxis(null);
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  const handleTrackPointerDown = useCallback(
    (axis: 'x' | 'y', event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || event.target !== event.currentTarget || !view) return;
      const scroller = view.scrollDOM;
      const thumb = axis === 'y' ? vThumbRef.current : hThumbRef.current;
      if (!thumb) return;
      event.preventDefault();

      const rect = event.currentTarget.getBoundingClientRect();
      const clickPos = (axis === 'y' ? event.clientY - rect.top : event.clientX - rect.left) - SCROLLBAR_TRACK_PADDING_PX;
      const trackSpan = (axis === 'y' ? rect.height : rect.width) - SCROLLBAR_TRACK_PADDING_PX * 2;
      const thumbSize = axis === 'y' ? thumb.offsetHeight : thumb.offsetWidth;
      const maxTravel = Math.max(1, trackSpan - thumbSize);
      const ratio = Math.max(0, Math.min(1, (clickPos - thumbSize / 2) / maxTravel));

      if (axis === 'y') {
        scroller.scrollTop = ratio * Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      } else {
        scroller.scrollLeft = ratio * Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      }
    },
    [view],
  );

  return (
    <>
      {overflow.y && (
        <div
          ref={vTrackRef}
          aria-hidden="true"
          data-slot="code-editor-scrollbar"
          data-orientation="vertical"
          data-dragging={draggingAxis === 'y' ? 'true' : undefined}
          data-scrolling={scrolling ? 'true' : undefined}
          onPointerDown={(event) => handleTrackPointerDown('y', event)}
          className={cn(
            'absolute top-0 right-0 z-10 flex w-2.5 touch-none flex-col p-0.5 select-none transition-opacity delay-[350ms] duration-300 ease-out [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/code-editor:opacity-100 [@media(hover:hover)]:group-hover/code-editor:delay-0 [@media(hover:hover)]:group-hover/code-editor:duration-200 [@media(hover:hover)]:hover:opacity-100 [@media(hover:hover)]:hover:delay-0 [@media(hover:hover)]:hover:duration-200 [@media(hover:hover)]:active:opacity-100 [@media(hover:hover)]:active:delay-0 [@media(hover:hover)]:active:duration-200 [@media(hover:hover)]:data-[dragging=true]:opacity-100 [@media(hover:hover)]:data-[dragging=true]:delay-0 [@media(hover:hover)]:data-[dragging=true]:duration-200 [@media(hover:hover)]:data-[scrolling=true]:opacity-100 [@media(hover:hover)]:data-[scrolling=true]:delay-0 [@media(hover:hover)]:data-[scrolling=true]:duration-200 motion-reduce:transition-none',
            overflow.x ? 'bottom-2.5' : 'bottom-0',
          )}
        >
          <div
            ref={vThumbRef}
            data-slot="code-editor-scrollbar-thumb"
            data-dragging={draggingAxis === 'y' ? 'true' : undefined}
            onPointerDown={(event) => startThumbDrag('y', event)}
            onPointerMove={handleThumbPointerMove}
            onPointerUp={handleThumbPointerUp}
            onLostPointerCapture={() => {
              dragRef.current = null;
              setDraggingAxis(null);
            }}
            className="w-full shrink-0 rounded-full bg-app-scrollbar-thumb transition-colors duration-150 ease-out hover:bg-app-scrollbar-thumb-hover active:bg-app-scrollbar-thumb-active data-[dragging=true]:bg-app-scrollbar-thumb-active motion-reduce:transition-none"
          />
        </div>
      )}
      {overflow.x && (
        <div
          ref={hTrackRef}
          aria-hidden="true"
          data-slot="code-editor-scrollbar"
          data-orientation="horizontal"
          data-dragging={draggingAxis === 'x' ? 'true' : undefined}
          data-scrolling={scrolling ? 'true' : undefined}
          onPointerDown={(event) => handleTrackPointerDown('x', event)}
          className={cn(
            'absolute bottom-0 left-0 z-10 flex h-2.5 touch-none flex-row p-0.5 select-none transition-opacity delay-[350ms] duration-300 ease-out [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/code-editor:opacity-100 [@media(hover:hover)]:group-hover/code-editor:delay-0 [@media(hover:hover)]:group-hover/code-editor:duration-200 [@media(hover:hover)]:hover:opacity-100 [@media(hover:hover)]:hover:delay-0 [@media(hover:hover)]:hover:duration-200 [@media(hover:hover)]:active:opacity-100 [@media(hover:hover)]:active:delay-0 [@media(hover:hover)]:active:duration-200 [@media(hover:hover)]:data-[dragging=true]:opacity-100 [@media(hover:hover)]:data-[dragging=true]:delay-0 [@media(hover:hover)]:data-[dragging=true]:duration-200 [@media(hover:hover)]:data-[scrolling=true]:opacity-100 [@media(hover:hover)]:data-[scrolling=true]:delay-0 [@media(hover:hover)]:data-[scrolling=true]:duration-200 motion-reduce:transition-none',
            overflow.y ? 'right-2.5' : 'right-0',
          )}
        >
          <div
            ref={hThumbRef}
            data-slot="code-editor-scrollbar-thumb"
            data-dragging={draggingAxis === 'x' ? 'true' : undefined}
            onPointerDown={(event) => startThumbDrag('x', event)}
            onPointerMove={handleThumbPointerMove}
            onPointerUp={handleThumbPointerUp}
            onLostPointerCapture={() => {
              dragRef.current = null;
              setDraggingAxis(null);
            }}
            className="h-full shrink-0 rounded-full bg-app-scrollbar-thumb transition-colors duration-150 ease-out hover:bg-app-scrollbar-thumb-hover active:bg-app-scrollbar-thumb-active data-[dragging=true]:bg-app-scrollbar-thumb-active motion-reduce:transition-none"
          />
        </div>
      )}
    </>
  );
}

export interface CodeEditorHandle {
  focus: () => void;
  getValue: () => string;
  replaceAllContent: (nextText: string) => void;
  openFind: (withReplace?: boolean) => void;
  closeFind: () => void;
}

export interface CodeEditorProps {
  readonly documentKey: string;
  readonly value: string;
  readonly revision?: number;
  readonly fileName?: string;
  readonly readOnly?: boolean;
  readonly largeFileMode?: boolean;
  readonly wrap?: boolean;
  readonly showLineNumbers?: boolean;
  readonly active?: boolean;
  readonly findOpen?: boolean;
  readonly onFindOpenChange?: (open: boolean) => void;
  readonly onChange?: (nextValue: string, state: EditorState) => void;
  readonly onSave?: () => void;
  readonly className?: string;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const FOLD_CHEVRON_OPEN_PATH = 'M6 9 12 15 18 9';
const FOLD_CHEVRON_CLOSED_PATH = 'M9 6 15 12 9 18';

function createFoldMarkerDOM(open: boolean): HTMLElement {
  const marker = document.createElement('span');
  marker.className = 'cm-fold-marker';
  marker.dataset.slot = 'code-editor-fold-marker';
  marker.dataset.state = open ? 'open' : 'closed';

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', open ? FOLD_CHEVRON_OPEN_PATH : FOLD_CHEVRON_CLOSED_PATH);
  svg.append(path);
  marker.append(svg);

  return marker;
}

const sharedFoldGutterExtension = foldGutter({
  markerDOM: createFoldMarkerDOM,
});

function buildDynamicCompartmentExtensions(options: {
  readOnly: boolean;
  wrap: boolean;
  showLineNumbers: boolean;
  largeFileMode: boolean;
  language: Extension | null;
}) {
  return {
    readOnly: [
      EditorState.readOnly.of(options.readOnly),
      EditorView.editable.of(!options.readOnly),
    ],
    wrap: options.wrap ? EditorView.lineWrapping : [],
    gutter: [
      options.showLineNumbers ? lineNumbers() : [],
      !options.largeFileMode ? sharedFoldGutterExtension : [],
    ],
    richFeatures: options.largeFileMode
      ? []
      : [
          bracketMatching(),
          closeBrackets(),
          indentOnInput(),
          highlightSelectionMatches(),
        ],
    language: options.largeFileMode || !options.language ? [] : options.language,
  };
}

export const CodeEditor = forwardRef<CodeEditorHandle, CodeEditorProps>(function CodeEditor(
  {
    documentKey,
    value,
    revision = 0,
    fileName,
    readOnly = false,
    largeFileMode = false,
    wrap = false,
    showLineNumbers = true,
    active = true,
    findOpen: controlledFindOpen,
    onFindOpenChange,
    onChange,
    onSave,
    className,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [viewInstance, setViewInstance] = useState<EditorView | null>(null);
  const [internalFindOpen, setInternalFindOpen] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [docVersion, setDocVersion] = useState(0);

  const findOpen = controlledFindOpen ?? internalFindOpen;
  const setFindOpen = useCallback(
    (next: boolean) => {
      if (controlledFindOpen === undefined) {
        setInternalFindOpen(next);
      }
      onFindOpenChange?.(next);
    },
    [controlledFindOpen, onFindOpenChange],
  );

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const setFindOpenRef = useRef(setFindOpen);
  setFindOpenRef.current = setFindOpen;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const documentKeyRef = useRef(documentKey);
  documentKeyRef.current = documentKey;

  const buildHandlersExtension = useCallback((): Extension => [
    keymap.of([
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          onSaveRef.current?.();
          return true;
        },
      },
      {
        key: 'Mod-f',
        preventDefault: true,
        run: () => {
          setShowReplace(false);
          setFindOpenRef.current(true);
          return true;
        },
      },
      {
        key: 'Mod-Alt-f',
        preventDefault: true,
        run: () => {
          if (!readOnlyRef.current) setShowReplace(true);
          setFindOpenRef.current(true);
          return true;
        },
      },
      {
        key: 'Ctrl-h',
        preventDefault: true,
        run: () => {
          if (!readOnlyRef.current) setShowReplace(true);
          setFindOpenRef.current(true);
          return true;
        },
      },
      ...closeBracketsKeymap,
      ...foldKeymap,
      ...historyKeymap,
      indentWithTab,
      ...defaultKeymap,
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        const nextText = update.state.doc.toString();
        setDocVersion((v) => v + 1);
        onChangeRef.current?.(nextText, update.state);
      }
    }),
  ], []);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => viewRef.current?.focus(),
      getValue: () => viewRef.current?.state.doc.toString() ?? value,
      replaceAllContent: (nextText: string) => {
        const view = viewRef.current;
        if (!view || readOnlyRef.current) return;
        const current = view.state.doc.toString();
        if (current === nextText) return;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: nextText },
        });
      },
      openFind: (withReplace = false) => {
        setShowReplace(withReplace && !readOnlyRef.current);
        setFindOpen(true);
      },
      closeFind: () => {
        setFindOpen(false);
      },
    }),
    [setFindOpen, value],
  );

  // Mount or recreate the EditorView when switching documentKey or explicit document revision.
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return undefined;

    const initialCompartments = buildDynamicCompartmentExtensions({
      readOnly,
      wrap,
      showLineNumbers,
      largeFileMode,
      language: null,
    });
    const handlersExtension = buildHandlersExtension();

    const baseExtensions: Extension[] = [
      sharedThemeExtension,
      history(),
      drawSelection(),
      dropCursor(),
      rectangularSelection(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      search({ createPanel: () => ({ dom: document.createElement('div') }) }),
      readOnlyCompartment.of(initialCompartments.readOnly),
      wrapCompartment.of(initialCompartments.wrap),
      gutterCompartment.of(initialCompartments.gutter),
      richFeaturesCompartment.of(initialCompartments.richFeatures),
      languageCompartment.of(initialCompartments.language),
      handlersCompartment.of(handlersExtension),
    ];

    const cachedState = getCachedEditorState(documentKey);
    const canReuseCached = Boolean(cachedState && cachedState.doc.toString() === value);
    const initialState = canReuseCached && cachedState
      ? cachedState
      : EditorState.create({
          doc: value,
          extensions: baseExtensions,
        });

    const view = new EditorView({
      state: initialState,
      parent: container,
    });
    viewRef.current = view;
    setViewInstance(view);

    // Rebind live handlers and current compartment values when restoring a cached EditorState.
    if (canReuseCached) {
      view.dispatch({
        effects: [
          readOnlyCompartment.reconfigure(initialCompartments.readOnly),
          wrapCompartment.reconfigure(initialCompartments.wrap),
          gutterCompartment.reconfigure(initialCompartments.gutter),
          richFeaturesCompartment.reconfigure(initialCompartments.richFeatures),
          handlersCompartment.reconfigure(handlersExtension),
        ],
      });
    }

    const savedDoc = useCodeEditorDocumentStore.getState().documents[documentKey];
    if (savedDoc && (savedDoc.scrollTop > 0 || savedDoc.scrollLeft > 0)) {
      window.requestAnimationFrame(() => {
        if (viewRef.current === view) {
          view.scrollDOM.scrollTop = savedDoc.scrollTop;
          view.scrollDOM.scrollLeft = savedDoc.scrollLeft;
        }
      });
    }

    return () => {
      const currentKey = documentKeyRef.current;
      useCodeEditorDocumentStore
        .getState()
        .saveViewport(currentKey, view.scrollDOM.scrollTop, view.scrollDOM.scrollLeft, view.state);
      view.destroy();
      if (viewRef.current === view) {
        viewRef.current = null;
        setViewInstance(null);
      }
    };
    // Deliberately recreate only on documentKey or explicit document revision changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentKey, revision]);

  // Reconfigure dynamic compartments without resetting editor state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const dynamic = buildDynamicCompartmentExtensions({
      readOnly,
      wrap,
      showLineNumbers,
      largeFileMode,
      language: null,
    });
    view.dispatch({
      effects: [
        readOnlyCompartment.reconfigure(dynamic.readOnly),
        wrapCompartment.reconfigure(dynamic.wrap),
        gutterCompartment.reconfigure(dynamic.gutter),
        richFeaturesCompartment.reconfigure(dynamic.richFeatures),
      ],
    });
  }, [largeFileMode, readOnly, showLineNumbers, wrap]);

  // Lazily load language grammar when not in largeFileMode.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return undefined;
    if (largeFileMode || !fileName) {
      view.dispatch({ effects: languageCompartment.reconfigure([]) });
      return undefined;
    }
    let cancelled = false;
    void loadCodeEditorLanguage(fileName).then((extension) => {
      if (cancelled || viewRef.current !== view) return;
      view.dispatch({ effects: languageCompartment.reconfigure(extension ?? []) });
    });
    return () => {
      cancelled = true;
    };
  }, [documentKey, fileName, largeFileMode, revision]);

  // Capture Mod+S / Mod+F when focus sits on the editor's surrounding toolbar/panel.
  useEffect(() => {
    if (!active) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey) return;
      const key = event.key.toLowerCase();
      const target = event.target as HTMLElement | null;
      const insideEditorPanel = Boolean(
        hostRef.current
          ?.closest('[data-slot="agent-workspace-file-preview-panel"], [data-slot="sftp-preview-surface"]')
          ?.contains(target),
      );
      if (!insideEditorPanel) return;

      if (key === 's' && !event.altKey) {
        event.preventDefault();
        onSaveRef.current?.();
      } else if (key === 'f' && !event.altKey) {
        event.preventDefault();
        setShowReplace(false);
        setFindOpen(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [active, setFindOpen]);

  return (
    <div
      data-slot="code-editor"
      data-readonly={readOnly ? 'true' : 'false'}
      data-large-file={largeFileMode ? 'true' : 'false'}
      className={cn('group/code-editor relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden', className)}
    >
      <CodeEditorFindReplaceBar
        view={viewInstance}
        open={findOpen}
        showReplace={showReplace}
        readOnly={readOnly}
        docVersion={docVersion}
        onToggleReplace={() => setShowReplace((value) => !value)}
        onClose={() => setFindOpen(false)}
      />
      <div
        ref={hostRef}
        data-slot="code-editor-host"
        className="min-h-0 min-w-0 flex-1 overflow-hidden"
      />
      <CodeEditorOverlayScrollbars
        view={viewInstance}
        docVersion={docVersion}
        wrap={wrap}
        showLineNumbers={showLineNumbers}
      />
    </div>
  );
});
