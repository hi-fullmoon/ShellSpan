import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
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
      !options.largeFileMode ? foldGutter() : [],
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
          ?.closest('[data-slot="focus-file-preview-panel"], [data-slot="sftp-preview-surface"]')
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
      className={cn('relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden', className)}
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
    </div>
  );
});
