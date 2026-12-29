import { useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type Ref } from 'react';
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import { registerPlainText } from '@lexical/plain-text';
import {
  $createLineBreakNode, $createParagraphNode, $createTextNode, $getRoot, $getSelection,
  $isRangeSelection, $isTextNode, $isElementNode, $isLineBreakNode, createEditor, TextNode,
  HISTORY_PUSH_TAG, KEY_DOWN_COMMAND, COMMAND_PRIORITY_CRITICAL,
  type EditorConfig, type NodeKey, type SerializedTextNode, type LexicalNode,
} from 'lexical';

import { cn } from '@/lib/utils';
import { activeFileToken } from '@/lib/ai/file-reference-grammar';
import { createComposerMarkdown } from './composer-markdown';
import {
  useInlineQuoteHoverPreview,
  type InlineQuoteReference,
  type QuoteNavigationTarget,
} from './ai-quote-preview-popover';
import { findTargetReferenceMatch } from './workbench-target-picker';

export interface ComposerTargetReference {
  readonly label: string;
  readonly kind: 'terminal' | 'profile';
}

/** Plain-text offsets shared by the editor and completion menus. */
export interface ComposerEditorHandle {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly completionAllowed: boolean;
  readonly element: HTMLDivElement | null;
  focus(): void;
  setSelectionRange(start: number, end: number): void;
}

class CommandNode extends TextNode {
  static getType() { return 'composer-command'; }
  static clone(node: CommandNode) { return new CommandNode(node.__text, node.__key); }
  constructor(text: string, key?: NodeKey) { super(text, key); }
  static importJSON(json: SerializedTextNode) { return new CommandNode(json.text).updateFromJSON(json); }
  exportJSON(): SerializedTextNode { return { ...super.exportJSON(), type: CommandNode.getType() }; }
  createDOM(config: EditorConfig) {
    const element = super.createDOM(config);
    element.classList.add('ai-composer-command');
    element.dataset.composerCommand = this.getTextContent().slice(1);
    return element;
  }
  isTextEntity() { return true; }
}

class DirectoryReferenceNode extends TextNode {
  static getType() { return 'composer-directory-reference'; }
  static clone(node: DirectoryReferenceNode) { return new DirectoryReferenceNode(node.__text, node.__key); }
  constructor(text: string, key?: NodeKey) { super(text, key); }
  static importJSON(json: SerializedTextNode) { return new DirectoryReferenceNode(json.text).updateFromJSON(json); }
  exportJSON(): SerializedTextNode { return { ...super.exportJSON(), type: DirectoryReferenceNode.getType() }; }
  canInsertTextBefore() { return false; }
  canInsertTextAfter() { return false; }
  isTextEntity() { return true; }
  createDOM(config: EditorConfig) {
    const element = super.createDOM(config);
    element.classList.add('ai-composer-command');
    element.classList.add('ai-composer-directory-reference');
    element.dataset.composerDirectory = '';
    return element;
  }
}

class ChatReferenceNode extends TextNode {
  static getType() { return 'composer-chat-reference'; }
  static clone(node: ChatReferenceNode) { return new ChatReferenceNode(node.__text, node.__key); }
  constructor(text: string, key?: NodeKey) { super(text, key); }
  static importJSON(json: SerializedTextNode) { return new ChatReferenceNode(json.text).updateFromJSON(json); }
  exportJSON(): SerializedTextNode { return { ...super.exportJSON(), type: ChatReferenceNode.getType() }; }
  createDOM(config: EditorConfig) {
    const element = super.createDOM(config);
    element.classList.add('ai-composer-command', 'ai-composer-chat-reference');
    element.dataset.composerChatReference = this.getTextContent();
    return element;
  }
  isTextEntity() { return true; }
}

class QuoteReferenceNode extends TextNode {
  static getType() { return 'composer-quote-reference'; }
  static clone(node: QuoteReferenceNode) { return new QuoteReferenceNode(node.__text, node.__key); }
  constructor(text: string, key?: NodeKey) { super(text, key); }
  static importJSON(json: SerializedTextNode) { return new QuoteReferenceNode(json.text).updateFromJSON(json); }
  exportJSON(): SerializedTextNode { return { ...super.exportJSON(), type: QuoteReferenceNode.getType() }; }
  canInsertTextBefore() { return false; }
  canInsertTextAfter() { return false; }
  isTextEntity() { return true; }
  createDOM(config: EditorConfig) {
    const element = super.createDOM(config);
    element.classList.add('ai-composer-quote-reference');
    element.dataset.composerQuoteReference = this.getTextContent();
    return element;
  }
}

class TargetReferenceNode extends TextNode {
  __targetKind: 'terminal' | 'profile';
  static getType() { return 'composer-target-reference'; }
  static clone(node: TargetReferenceNode) {
    return new TargetReferenceNode(node.__text, node.__targetKind, node.__key);
  }
  constructor(text: string, targetKind: 'terminal' | 'profile' = 'profile', key?: NodeKey) {
    super(text, key);
    this.__targetKind = targetKind;
  }
  static importJSON(json: SerializedTextNode & { targetKind?: 'terminal' | 'profile' }) {
    return new TargetReferenceNode(json.text, json.targetKind ?? 'profile').updateFromJSON(json);
  }
  exportJSON(): SerializedTextNode & { targetKind: 'terminal' | 'profile' } {
    return { ...super.exportJSON(), type: TargetReferenceNode.getType(), targetKind: this.__targetKind };
  }
  canInsertTextBefore() { return false; }
  canInsertTextAfter() { return false; }
  isTextEntity() { return true; }
  createDOM(config: EditorConfig) {
    const element = super.createDOM(config);
    element.classList.add('ai-composer-command', 'ai-composer-target-reference');
    element.dataset.composerTargetReference = this.getTextContent();
    element.dataset.targetKind = this.__targetKind;
    return element;
  }
  updateDOM(prevNode: this, dom: HTMLElement, config: EditorConfig) {
    const updated = super.updateDOM(prevNode, dom, config);
    if (prevNode.__targetKind !== this.__targetKind) {
      dom.dataset.targetKind = this.__targetKind;
    }
    return updated;
  }
}

const COMPOSER_NODE_CLASSES = [
  CommandNode,
  ChatReferenceNode,
  QuoteReferenceNode,
  DirectoryReferenceNode,
  TargetReferenceNode,
] as const;

function createComposerEditor() {
  return createEditor({
    namespace: 'ai-composer',
    nodes: [...COMPOSER_NODE_CLASSES],
    onError: error => { throw error; },
  });
}

function leaves(): LexicalNode[] {
  const result: LexicalNode[] = [];
  const visit = (node: LexicalNode) => {
    if ($isElementNode(node)) node.getChildren().forEach(visit);
    else result.push(node);
  };
  visit($getRoot());
  return result;
}

function selectionOffsets(): [number, number] | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return null;
  const offset = (point: typeof selection.anchor) => {
    let total = 0;
    const target = point.getNode();
    if ($isElementNode(target)) {
      const preceding = target.getChildren().slice(0, point.offset);
      const first = target.getFirstDescendant();
      for (const node of leaves()) { if (node === first) break; total += node.getTextContentSize(); }
      return total + preceding.reduce((sum, node) => sum + node.getTextContentSize(), 0);
    }
    for (const node of leaves()) { if (node === target) return total + point.offset; total += node.getTextContentSize(); }
    return total;
  };
  const a = offset(selection.anchor), b = offset(selection.focus);
  return [Math.min(a, b), Math.max(a, b)];
}

function selectOffsets(start: number, end: number) {
  const paragraph = $getRoot().getFirstChild();
  if (!$isElementNode(paragraph)) return;
  const selection = paragraph.select(0, 0);
  const set = (point: typeof selection.anchor, offset: number) => {
    for (const node of leaves()) {
      const length = node.getTextContentSize();
      if ($isTextNode(node) && offset <= length) { point.set(node.getKey(), offset, 'text'); return; }
      if (offset === 0) { point.set(paragraph.getKey(), node.getIndexWithinParent(), 'element'); return; }
      offset -= length;
    }
    point.set(paragraph.getKey(), paragraph.getChildrenSize(), 'element');
  };
  set(selection.anchor, start); set(selection.focus, end);
}

interface Props extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange' | 'onSelect' | 'onKeyDown'> {
  ref?: Ref<ComposerEditorHandle>;
  value: string;
  historyKey?: string;
  markdown?: boolean;
  disabled?: boolean;
  placeholder: string;
  commandNames: readonly string[];
  chatTitles?: readonly string[];
  quoteLabels?: readonly string[];
  quoteReferences?: readonly InlineQuoteReference[];
  onNavigateQuote?: (target: QuoteNavigationTarget) => void;
  targetReferences?: readonly ComposerTargetReference[];
  onKeyDown?(event: KeyboardEvent): void;
  onChange(value: string): void;
  onSelectionChange(): void;
}

/** Lexical owns editing, history and token selection; persisted drafts remain plain text. */
export function AiComposerEditor({ ref, value, historyKey, markdown = false, disabled, placeholder, commandNames, chatTitles = [], quoteLabels = [], quoteReferences = [], onNavigateQuote, targetReferences = [], onChange, onSelectionChange, onKeyDown, onPaste, className, ...props }: Props) {
  const effectiveQuoteLabels = useMemo(
    () => (quoteReferences.length > 0 ? quoteReferences.map((item) => item.label) : quoteLabels),
    [quoteLabels, quoteReferences],
  );
  const quotePreview = useInlineQuoteHoverPreview({
    quoteReferences,
    selector: '[data-composer-quote-reference]',
    labelAttribute: 'data-composer-quote-reference',
    onNavigate: onNavigateQuote,
  });
  const element = useRef<HTMLDivElement>(null);
  const latest = useRef({ onChange, onSelectionChange, onKeyDown, commandNames, chatTitles, quoteLabels: effectiveQuoteLabels, targetReferences });
  latest.current = { onChange, onSelectionChange, onKeyDown, commandNames, chatTitles, quoteLabels: effectiveQuoteLabels, targetReferences };
  const [editorEntry, setEditorEntry] = useState(() => ({
    editor: createComposerEditor(),
    nodes: COMPOSER_NODE_CLASSES,
  }));
  // Under Vite Fast Refresh, module re-evaluation creates new class references
  // while React preserves useState. Rebuild the editor when its registered node
  // constructors belong to a previous HMR module instance.
  let editor = editorEntry.editor;
  if (editorEntry.nodes !== COMPOSER_NODE_CLASSES) {
    const nextEntry = { editor: createComposerEditor(), nodes: COMPOSER_NODE_CLASSES };
    setEditorEntry(nextEntry);
    editor = nextEntry.editor;
  }
  const [empty, setEmpty] = useState(!value);
  const offsets = useRef<[number, number]>([value.length, value.length]);
  const hasSelection = useRef(false);
  const text = useRef(value);
  const [syntax] = useState(createComposerMarkdown);
  useLayoutEffect(() => {
    editor.setRootElement(element.current);
    const removePlain = registerPlainText(editor);
    // Run the composer's submit/completion policy before Lexical's Enter handling.
    const removeKeys = editor.registerCommand(KEY_DOWN_COMMAND, event => {
      latest.current.onKeyDown?.(event);
      if (!event.defaultPrevented && markdown && !event.isComposing && !editor.isComposing()
        && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.repeat) {
        const marker = ({ b: '**', i: '*', e: '`' } as Record<string, string | undefined>)[event.key.toLowerCase()];
        const selection = $getSelection();
        if (marker && $isRangeSelection(selection)) {
          event.preventDefault();
          const [start, end] = selectionOffsets() ?? [0, 0];
          const selected = selection.getTextContent();
          selection.insertText(`${marker}${selected}${marker}`);
          selectOffsets(start + marker.length, end + marker.length);
        }
      }
      return event.defaultPrevented;
    }, COMMAND_PRIORITY_CRITICAL);
    const transformText = (node: TextNode) => {
      if (editor.isComposing()) return;
      let sourceStart = 0;
      if (markdown) for (const leaf of leaves()) { if (leaf === node) break; sourceStart += leaf.getTextContentSize(); }
      const code = markdown ? syntax.read($getRoot().getTextContent()).filter(span => span.kind === 'code') : [];
      const isCodeAt = (offset: number) => code.some(span => sourceStart + offset >= span.from && sourceStart + offset < span.to);
      if (code.some(span => sourceStart >= span.from && sourceStart + node.getTextContentSize() <= span.to)) {
        if (node instanceof DirectoryReferenceNode || node instanceof CommandNode || node instanceof ChatReferenceNode || node instanceof TargetReferenceNode) node.replace($createTextNode(node.getTextContent()));
        return;
      }
      if (node instanceof DirectoryReferenceNode) {
        return;
      }
      if (node instanceof CommandNode || node instanceof ChatReferenceNode || node instanceof QuoteReferenceNode || node instanceof TargetReferenceNode || !node.isSimpleText()) return;
      const content = node.getTextContent();
      const previous = node.getPreviousSibling();
      if (previous instanceof DirectoryReferenceNode && content.length > 0 && !/^\s/u.test(content)) {
        const selection = $getSelection();
        const caret = $isRangeSelection(selection) && selection.isCollapsed() && selection.anchor.getNode() === node
          ? previous.getTextContentSize() + selection.anchor.offset
          : null;
        const merged = $createTextNode(previous.getTextContent() + content);
        previous.remove();
        node.replace(merged);
        if (caret !== null) merged.select(caret, caret);
        return;
      }
      const next = node.getNextSibling();
      if (next instanceof DirectoryReferenceNode && content.length > 0 && !/\s$/u.test(content)) {
        const selection = $getSelection();
        const caret = $isRangeSelection(selection) && selection.isCollapsed() && selection.anchor.getNode() === node
          ? selection.anchor.offset
          : null;
        const merged = $createTextNode(content + next.getTextContent());
        next.remove();
        node.replace(merged);
        if (caret !== null) merged.select(caret, caret);
        return;
      }
      // Directory references become atomic once terminated by whitespace or line break,
      // matching selected skill commands so ongoing path typing never splits across a token.
      for (let end = content.length; end > 0; end--) {
        if (content[end - 1] !== '/') continue;
        const token = activeFileToken(content, end);
        if (!token || token.query.length <= 1 || isCodeAt(token.start)) continue;
        if (token.quoted && content[end] !== '"') continue;
        const referenceEnd = token.quoted ? end + 1 : end;
        const terminated = referenceEnd < content.length
          ? /\s/u.test(content[referenceEnd])
          : $isLineBreakNode(node.getNextSibling());
        if (!terminated) continue;
        const pieces = node.splitText(token.start, referenceEnd);
        pieces[token.start === 0 ? 0 : 1].replace(new DirectoryReferenceNode(content.slice(token.start, referenceEnd)).setMode('token'));
        return;
      }
      const sortedQuoteLabels = [...latest.current.quoteLabels]
        .filter(Boolean)
        .sort((left, right) => right.length - left.length);
      for (const label of sortedQuoteLabels) {
        const start = content.indexOf(label);
        if (start < 0) continue;
        const pieces = node.splitText(start, start + label.length);
        pieces[start === 0 ? 0 : 1].replace(new QuoteReferenceNode(label).setMode('token'));
        return;
      }
      for (const title of latest.current.chatTitles) {
        if (!title) continue;
        const start = content.indexOf(title);
        if (start < 0 || isCodeAt(start)) continue;
        const pieces = node.splitText(start, start + title.length);
        pieces[start === 0 ? 0 : 1].replace(new ChatReferenceNode(title).setMode('token'));
        return;
      }
      const targetMatch = findTargetReferenceMatch(content, latest.current.targetReferences, isCodeAt);
      if (targetMatch) {
        const pieces = node.splitText(targetMatch.start, targetMatch.end);
        pieces[targetMatch.start === 0 ? 0 : 1].replace(
          new TargetReferenceNode(targetMatch.target.label, targetMatch.target.kind).setMode('token'),
        );
        return;
      }
      const names = new Set(latest.current.commandNames);
      for (const match of content.matchAll(/(^|\s)(\/[\p{L}\p{N}-]+)(?=\s)/gu)) {
        if (!names.has(match[2].slice(1))) continue;
        const start = match.index + match[1].length;
        if (isCodeAt(start)) continue;
        const pieces = node.splitText(start, start + match[2].length);
        const target = pieces[start === 0 ? 0 : 1];
        target.replace(new CommandNode(match[2]).setMode('token'));
        return;
      }
    };
    const removeTransform = editor.registerNodeTransform(TextNode, transformText);
    const removeUpdate = editor.registerUpdateListener(({ editorState }) => {
      editorState.read(() => {
        const next = $getRoot().getTextContent();
        const nextOffsets = selectionOffsets();
        if (nextOffsets) {
          offsets.current = nextOffsets;
          hasSelection.current = true;
        }
        setEmpty(next.length === 0);
        if (next !== text.current) { text.current = next; latest.current.onChange(next); }
        if (markdown) syntax.paint(editor);
        latest.current.onSelectionChange();
      });
    });
    const handle: ComposerEditorHandle = {
      get value() { return text.current; },
      get selectionStart() { return offsets.current[0]; },
      get selectionEnd() { return offsets.current[1]; },
      get completionAllowed() { return !markdown || !syntax.read(text.current).some(span => span.kind === 'code' && offsets.current[0] >= span.from && offsets.current[0] <= span.to); },
      get element() { return element.current; },
      focus() { editor.focus(); },
      setSelectionRange(start, end) { editor.update(() => selectOffsets(start, end), { discrete: true }); },
    };
    if (typeof ref === 'function') ref(handle); else if (ref) ref.current = handle;
    return () => {
      removeUpdate(); removeTransform(); removeKeys(); removePlain(); editor.setRootElement(null);
      syntax.dispose();
      if (typeof ref === 'function') ref(null); else if (ref) ref.current = null;
    };
  }, [editor, ref, markdown, syntax]);
  useLayoutEffect(() => { editor.setEditable(!disabled); }, [editor, disabled]);
  const chatTitlesKey = JSON.stringify(chatTitles);
  const quoteLabelsKey = JSON.stringify(effectiveQuoteLabels);
  const targetReferencesKey = JSON.stringify(targetReferences);
  useLayoutEffect(() => {
    // Reference metadata can arrive after its inline label was inserted.
    editor.update(() => {
      for (const node of leaves()) if ($isTextNode(node) && node.isSimpleText()) node.markDirty();
    }, { discrete: true });
  }, [editor, chatTitlesKey, quoteLabelsKey, targetReferencesKey]);
  useLayoutEffect(() => {
    if (editor.getEditorState().read(() => $getRoot().getChildrenSize() > 0 && $getRoot().getTextContent() === value)) return;
    text.current = value;
    editor.update(() => {
      const focused = document.activeElement === element.current;
      const paragraph = $createParagraphNode();
      const lines = value.split('\n');
      lines.forEach((line, index) => { if (index) paragraph.append($createLineBreakNode()); if (line) paragraph.append($createTextNode(line)); });
      $getRoot().clear().append(paragraph);
      if (focused) {
        selectOffsets(value.length, value.length);
      } else if (!hasSelection.current) {
        offsets.current = [value.length, value.length];
      } else {
        offsets.current = [
          Math.min(offsets.current[0], value.length),
          Math.min(offsets.current[1], value.length),
        ];
      }
    }, { discrete: true, tag: HISTORY_PUSH_TAG });
  }, [editor, value]);
  useLayoutEffect(() => {
    // External draft restoration runs first. A new owner starts from that draft,
    // so undo/redo can never restore text belonging to the previous conversation.
    hasSelection.current = false;
    offsets.current = [text.current.length, text.current.length];
    const history = createEmptyHistoryState();
    history.current = { editor, editorState: editor.getEditorState() };
    return registerHistory(editor, history, 300);
  }, [editor, historyKey]);
  return <div className="ai-composer-editor-wrap relative grid min-w-0 cursor-text" onClick={event => { if (event.target === event.currentTarget && !disabled) editor.focus(); }}>
    <div {...props}
      onMouseDown={event => {
        props.onMouseDown?.(event);
        if (
          !event.defaultPrevented
          && onNavigateQuote
          && event.button === 0
          && event.target instanceof Element
          && event.target.closest('[data-composer-quote-reference]')
        ) {
          // Clicking an inline quote token navigates to its source; avoid placing
          // a stray caret inside the token text in WebKit.
          event.preventDefault();
        }
      }}
      onClick={event => { props.onClick?.(event); quotePreview.onClick(event); }}
      onPointerOver={event => { props.onPointerOver?.(event); quotePreview.onPointerOver(event); }}
      onPointerOut={event => { props.onPointerOut?.(event); quotePreview.onPointerOut(event); }}
      onScroll={event => { props.onScroll?.(event); quotePreview.dismiss(); }}
      onPasteCapture={event => { onPaste?.(event); if (event.defaultPrevented) event.stopPropagation(); }}
      ref={element} contentEditable={!disabled} suppressContentEditableWarning
      role="textbox" aria-multiline="true" aria-label={placeholder} aria-disabled={disabled || undefined}
      className={cn('col-start-1 row-start-1 whitespace-pre-wrap [overflow-wrap:anywhere] outline-none [&_p]:m-0', className)}
      data-slot="input-group-control" data-composer-editor="" />
    {empty && <div className="ai-composer-placeholder pointer-events-none col-start-1 row-start-1 mt-1 mr-3 ml-4" aria-hidden="true">{placeholder}</div>}
    {quotePreview.popover}
  </div>;
}
