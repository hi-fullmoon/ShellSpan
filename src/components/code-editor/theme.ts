import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

const shellSpanHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
      tags.tagName,
      tags.meta,
    ],
    color: 'var(--app-syntax-keyword)',
  },
  {
    tag: [
      tags.string,
      tags.special(tags.string),
      tags.regexp,
      tags.attributeValue,
      tags.inserted,
    ],
    color: 'var(--app-syntax-string)',
  },
  {
    tag: [
      tags.number,
      tags.integer,
      tags.float,
      tags.bool,
      tags.null,
      tags.atom,
      tags.self,
      tags.standard(tags.variableName),
    ],
    color: 'var(--app-syntax-number)',
  },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.variableName),
      tags.className,
      tags.typeName,
      tags.namespace,
      tags.attributeName,
      tags.propertyName,
      tags.heading,
    ],
    color: 'var(--app-syntax-title)',
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.quote],
    color: 'var(--muted-foreground)',
  },
  {
    tag: [tags.invalid, tags.deleted],
    color: 'var(--destructive)',
  },
  {
    tag: tags.strong,
    fontWeight: '600',
  },
  {
    tag: tags.emphasis,
    fontStyle: 'italic',
  },
  {
    tag: tags.link,
    textDecoration: 'underline',
    textUnderlineOffset: '3px',
  },
]);

const shellSpanEditorBaseTheme = EditorView.theme({
  '&': {
    height: '100%',
    width: '100%',
    backgroundColor: 'transparent',
    color: 'var(--foreground)',
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    lineHeight: '20px',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: 'var(--font-mono)',
    lineHeight: '20px',
    scrollbarWidth: 'none',
  },
  '.cm-scroller::-webkit-scrollbar': {
    display: 'none',
    width: '0',
    height: '0',
  },
  '.cm-content': {
    padding: '8px 0 16px',
    caretColor: 'var(--foreground)',
    userSelect: 'text',
    WebkitUserSelect: 'text',
  },
  '.cm-content *': {
    userSelect: 'text',
    WebkitUserSelect: 'text',
  },
  '.cm-line': {
    padding: '0 16px 0 12px',
  },
  '.cm-gutters': {
    backgroundColor: 'color-mix(in oklab, var(--app-surface) 88%, var(--card))',
    color: 'color-mix(in oklab, var(--muted-foreground) 72%, transparent)',
    borderRight: '1px solid color-mix(in oklab, var(--app-border) 55%, transparent)',
    userSelect: 'none',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 10px 0 12px',
    minWidth: '3rem',
    textAlign: 'right',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 4px 0 2px',
    color: 'color-mix(in oklab, var(--muted-foreground) 65%, transparent)',
    cursor: 'pointer',
    transition: 'color 120ms ease-out',
  },
  '.cm-foldGutter .cm-gutterElement:hover': {
    color: 'var(--foreground)',
  },
  '.cm-foldGutter .cm-fold-marker': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '14px',
    height: '20px',
    verticalAlign: 'top',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in oklab, var(--foreground) 3.5%, transparent)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'color-mix(in oklab, var(--foreground) 5%, transparent)',
    color: 'var(--foreground)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--foreground)',
    borderLeftWidth: '1.5px',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 22%, transparent)',
  },
  '.cm-matchingBracket, .cm-nonmatchingBracket': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 16%, transparent)',
    outline: '1px solid color-mix(in oklab, var(--primary) 35%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in oklab, #f59e0b 28%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in oklab, #f59e0b 65%, transparent)',
    outline: '1px solid color-mix(in oklab, #d97706 75%, transparent)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 12%, transparent)',
    borderRadius: '2px',
  },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--muted)',
    border: '1px solid var(--app-border)',
    color: 'var(--muted-foreground)',
    borderRadius: '3px',
    padding: '0 4px',
    margin: '0 2px',
  },
});

export function createShellSpanCodeEditorTheme(): Extension {
  return [
    shellSpanEditorBaseTheme,
    syntaxHighlighting(shellSpanHighlightStyle),
  ];
}
