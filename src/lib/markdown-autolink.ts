type MicromarkCode = number | null;
type MicromarkState = (code: MicromarkCode) => MicromarkState | void;

interface MicromarkEffects {
  attempt: (
    construct: unknown,
    returnState: MicromarkState,
    bogusState?: MicromarkState,
  ) => MicromarkState;
  check: (
    construct: unknown,
    returnState: MicromarkState,
    bogusState?: MicromarkState,
  ) => MicromarkState;
  [key: string]: unknown;
}

interface MicromarkConstruct {
  name?: string;
  tokenize: (
    this: unknown,
    effects: MicromarkEffects,
    ok: MicromarkState,
    nok: MicromarkState,
  ) => MicromarkState;
  [key: string]: unknown;
}

interface RemarkProcessor {
  data: () => unknown;
}

interface MdastPoint {
  line: number;
  column: number;
  offset?: number;
}

interface MdastPosition {
  start: MdastPoint;
  end: MdastPoint;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
  position?: MdastPosition;
}

/**
 * Character-class source for non-ASCII characters that terminate bare URLs in
 * mixed prose: Unicode punctuation/symbols, CJK scripts, and fullwidth forms.
 */
export const AUTOLINK_NON_ASCII_BOUNDARY_SOURCE =
  '[\\p{P}\\p{S}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3000-\\u303F\\uFF00-\\uFFEF]';

const AUTOLINK_CONSTRUCT_NAMES = new Set(['protocolAutolink', 'wwwAutolink']);
const NON_ASCII_BOUNDARY_RE = new RegExp(AUTOLINK_NON_ASCII_BOUNDARY_SOURCE, 'u');
const TRAILING_ENTITY_RE = /&[A-Za-z]+;$/;
const SUFFIX_AUTOLINK_RE = new RegExp(
  `(https?:\\/\\/|www(?=\\.))(?:[^\\s<>"'\`\\u0080-\\u{10FFFF}]|(?!${AUTOLINK_NON_ASCII_BOUNDARY_SOURCE})[\\u0080-\\uFFFF])+`,
  'giu',
);
const PREVIOUS_AUTOLINK_BOUNDARY_RE = /[\s\p{P}]/u;

const wrappedConstructCache = new WeakMap<MicromarkConstruct, MicromarkConstruct>();

function isAutolinkBoundaryCode(code: MicromarkCode): boolean {
  if (code === null || code < 0) return false;
  // Backtick starts inline code and is invalid in RFC 3986 URIs.
  if (code === 96) return true;
  if (code <= 0x7f) return false;
  // UTF-16 surrogates represent astral code points (emojis, CJK Extension B+, etc.).
  if (code >= 0xd800 && code <= 0xdfff) return true;
  return NON_ASCII_BOUNDARY_RE.test(String.fromCodePoint(code));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isConstruct(value: unknown): value is MicromarkConstruct {
  return isRecord(value) && typeof value.tokenize === 'function';
}

function isMdastNode(value: unknown): value is MdastNode {
  return isRecord(value) && typeof value.type === 'string';
}

function getWrappedConstruct(construct: MicromarkConstruct): MicromarkConstruct {
  const cached = wrappedConstructCache.get(construct);
  if (cached) return cached;

  const originalTokenize = construct.tokenize;
  const wrapped: MicromarkConstruct = {
    ...construct,
    tokenize(effects, ok, nok) {
      let pendingBoundaryCode: MicromarkCode = null;
      let finished = false;

      const wrapState = (state: MicromarkState | void): MicromarkState | void => {
        if (typeof state !== 'function') return state;
        return function wrappedState(code: MicromarkCode): MicromarkState | void {
          finished = false;
          let next: MicromarkState | void;
          if (isAutolinkBoundaryCode(code)) {
            pendingBoundaryCode = code;
            next = state(null);
          } else {
            pendingBoundaryCode = null;
            next = state(code);
          }
          return finished ? next : wrapState(next);
        };
      };

      const restoreCode = (fn: MicromarkState): MicromarkState => (code: MicromarkCode) => {
        finished = true;
        const actual = code === null && pendingBoundaryCode !== null ? pendingBoundaryCode : code;
        pendingBoundaryCode = null;
        return fn(actual);
      };

      const wrapSubConstruct = (sub: unknown): unknown => {
        if (Array.isArray(sub)) return sub.map(wrapSubConstruct);
        if (isConstruct(sub)) return getWrappedConstruct(sub);
        return sub;
      };

      const wrapEffect = (
        method: MicromarkEffects['attempt'],
      ): MicromarkEffects['attempt'] => (sub, returnState, bogusState) => {
        const inner = method(
          wrapSubConstruct(sub),
          wrapState(returnState) as MicromarkState,
          bogusState ? (wrapState(bogusState) as MicromarkState) : undefined,
        );
        return (code: MicromarkCode) => {
          finished = true;
          const actual = code === null && pendingBoundaryCode !== null ? pendingBoundaryCode : code;
          pendingBoundaryCode = null;
          return inner(actual);
        };
      };

      const wrappedEffects: MicromarkEffects = {
        ...effects,
        attempt: wrapEffect(effects.attempt.bind(effects)),
        check: wrapEffect(effects.check.bind(effects)),
      };

      return wrapState(
        originalTokenize.call(this, wrappedEffects, restoreCode(ok), restoreCode(nok)),
      ) as MicromarkState;
    },
  };

  wrappedConstructCache.set(construct, wrapped);
  return wrapped;
}

function wrapGfmAutolinkExtensions(rawData: unknown): void {
  if (!isRecord(rawData) || !Array.isArray(rawData.micromarkExtensions)) return;
  const extensions = rawData.micromarkExtensions as unknown[];

  for (let index = 0; index < extensions.length; index++) {
    const extension = extensions[index];
    if (!isRecord(extension) || !isRecord(extension.text)) continue;
    let changed = false;
    const nextText: Record<string, unknown> = { ...extension.text };

    const maybeWrap = (item: unknown): unknown => {
      if (!isConstruct(item) || !item.name || !AUTOLINK_CONSTRUCT_NAMES.has(item.name)) return item;
      changed = true;
      return getWrappedConstruct(item);
    };

    for (const key of Object.keys(nextText)) {
      const entry = nextText[key];
      if (!entry) continue;
      nextText[key] = Array.isArray(entry) ? entry.map(maybeWrap) : maybeWrap(entry);
    }

    if (changed) {
      extensions[index] = { ...extension, text: nextText };
    }
  }
}

function findAutolinkBoundaryIndex(value: string): number {
  for (let index = 0; index < value.length; index++) {
    if (isAutolinkBoundaryCode(value.charCodeAt(index))) return index;
  }
  return -1;
}

function countChar(value: string, target: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === target) count++;
  }
  return count;
}

function trimTrailingGfmPunctuation(candidate: string): string {
  let trimmed = candidate;
  while (trimmed.length > 0) {
    const last = trimmed[trimmed.length - 1];
    if (last === ')') {
      if (countChar(trimmed, ')') > countChar(trimmed, '(')) {
        trimmed = trimmed.slice(0, -1);
        continue;
      }
      break;
    }
    if (last === ']') {
      if (countChar(trimmed, ']') > countChar(trimmed, '[')) {
        trimmed = trimmed.slice(0, -1);
        continue;
      }
      break;
    }
    if (last === ';' && TRAILING_ENTITY_RE.test(trimmed)) {
      trimmed = trimmed.replace(TRAILING_ENTITY_RE, '');
      continue;
    }
    if ('!"\',.:;?*_~'.includes(last)) {
      trimmed = trimmed.slice(0, -1);
      continue;
    }
    break;
  }
  return trimmed;
}

function isGfmAutolinkLiteral(node: MdastNode): boolean {
  if (node.type !== 'link' || node.title != null || node.children?.length !== 1) return false;
  const child = node.children[0];
  if (child.type !== 'text' || typeof child.value !== 'string' || typeof node.url !== 'string') return false;
  const text = child.value;
  const matchesUrl = node.url === text || (/^www\./iu.test(text) && node.url === `http://${text}`);
  if (!matchesUrl) return false;
  if (!node.position) return true;
  const startOffset = node.position.start.offset;
  const endOffset = node.position.end.offset;
  if (typeof startOffset !== 'number' || typeof endOffset !== 'number') return false;
  return endOffset - startOffset === text.length;
}

function hasUsableAutolinkHost(text: string): boolean {
  const host = text.replace(/^https?:\/\//iu, '').split(/[/?#]/u, 1)[0];
  return host.length > 0 && !/^www\.?$/iu.test(host);
}

function isValidGfmDomain(domain: string): boolean {
  const parts = domain.split('.');
  if (parts.length < 2) return false;
  const last = parts[parts.length - 1];
  const penultimate = parts[parts.length - 2];
  return Boolean(
    last && !/_/.test(last) && /[a-zA-Z\d]/.test(last) &&
    penultimate && !/_/.test(penultimate) && /[a-zA-Z\d]/.test(penultimate),
  );
}

function sliceNodePosition(
  position: MdastPosition | undefined,
  startDelta: number,
  endDelta: number,
): MdastPosition | undefined {
  if (!position) return undefined;
  const { start, end } = position;
  if (start.line !== end.line) return undefined;
  return {
    start: {
      line: start.line,
      column: start.column + startDelta,
      ...(typeof start.offset === 'number' ? { offset: start.offset + startDelta } : {}),
    },
    end: {
      line: start.line,
      column: start.column + endDelta,
      ...(typeof start.offset === 'number' ? { offset: start.offset + endDelta } : {}),
    },
  };
}

function buildAutolinkNode(
  template: MdastNode,
  text: string,
  position: MdastPosition | undefined,
): MdastNode {
  const isWww = /^www\./iu.test(text);
  return {
    ...template,
    url: isWww ? `http://${text}` : text,
    children: [{ type: 'text', value: text, ...(position ? { position } : {}) }],
    ...(position ? { position } : {}),
  };
}

function splitSuffixAutolinks(
  template: MdastNode,
  suffix: string,
  basePosition: MdastPosition | undefined,
  baseOffset: number,
): MdastNode[] {
  const nodes: MdastNode[] = [];
  let cursor = 0;

  for (const match of suffix.matchAll(SUFFIX_AUTOLINK_RE)) {
    const startIndex = match.index;
    if (startIndex < cursor) continue;
    const isWww = /^w/iu.test(match[1]);
    if (startIndex > 0) {
      const previousChar = suffix[startIndex - 1];
      const allowedPrevious = isWww
        ? PREVIOUS_AUTOLINK_BOUNDARY_RE.test(previousChar)
        : !/[a-zA-Z]/.test(previousChar);
      if (!allowedPrevious) continue;
    }

    const candidate = trimTrailingGfmPunctuation(match[0]);
    const host = candidate.replace(/^https?:\/\//iu, '').split(/[/?#:]/u, 1)[0];
    if (!hasUsableAutolinkHost(candidate) || (isWww && !isValidGfmDomain(host))) continue;

    if (startIndex > cursor) {
      const textPosition = sliceNodePosition(basePosition, baseOffset + cursor, baseOffset + startIndex);
      nodes.push({
        type: 'text',
        value: suffix.slice(cursor, startIndex),
        ...(textPosition ? { position: textPosition } : {}),
      });
    }

    const endIndex = startIndex + candidate.length;
    const linkPosition = sliceNodePosition(basePosition, baseOffset + startIndex, baseOffset + endIndex);
    nodes.push(buildAutolinkNode(template, candidate, linkPosition));
    cursor = endIndex;
  }

  if (cursor < suffix.length) {
    const tailPosition = sliceNodePosition(basePosition, baseOffset + cursor, baseOffset + suffix.length);
    nodes.push({
      type: 'text',
      value: suffix.slice(cursor),
      ...(tailPosition ? { position: tailPosition } : {}),
    });
  }

  return nodes;
}

function trimAutolinkNodes(node: MdastNode): void {
  const children = node.children;
  if (!Array.isArray(children) || children.length === 0) return;

  const nextChildren: MdastNode[] = [];
  let mutated = false;

  for (const child of children) {
    if (isGfmAutolinkLiteral(child) && child.children?.[0]?.value) {
      const text = child.children[0].value;
      const boundaryIndex = findAutolinkBoundaryIndex(text);
      if (boundaryIndex !== -1) {
        const trimmedText = trimTrailingGfmPunctuation(text.slice(0, boundaryIndex));
        mutated = true;
        if (!hasUsableAutolinkHost(trimmedText)) {
          nextChildren.push({ type: 'text', value: text, ...(child.position ? { position: child.position } : {}) });
          continue;
        }
        const suffix = text.slice(trimmedText.length);
        const linkPosition = sliceNodePosition(child.position, 0, trimmedText.length);
        nextChildren.push(buildAutolinkNode(child, trimmedText, linkPosition));
        if (suffix) {
          nextChildren.push(...splitSuffixAutolinks(child, suffix, child.position, trimmedText.length));
        }
        continue;
      }
    }

    trimAutolinkNodes(child);
    nextChildren.push(child);
  }

  if (mutated) {
    node.children = nextChildren;
  }
}

/**
 * Constrain GFM bare URL autolinks so adjacent CJK text, fullwidth/Unicode
 * punctuation or symbols, and backticks are not absorbed into the link target.
 * Explicit Markdown links (`[label](url)`) and CommonMark `<url>` autolinks
 * are left untouched.
 */
export function remarkAutolinkBoundaries(this: RemarkProcessor): (tree: unknown) => void {
  wrapGfmAutolinkExtensions(this.data());
  return (tree: unknown) => {
    if (isMdastNode(tree)) {
      trimAutolinkNodes(tree);
    }
  };
}
