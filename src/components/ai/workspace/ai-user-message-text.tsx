import { Fragment, useContext, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import {
  AiQuoteNavigationContext,
  useInlineQuoteHoverPreview,
  type InlineQuoteReference,
} from './ai-quote-preview-popover';

interface MessageSegment {
  readonly text: string;
  readonly quoted: boolean;
}

function splitMessageQuoteSegments(text: string, quoteLabels: readonly string[]): readonly MessageSegment[] {
  const uniqueLabels = [...new Set(quoteLabels.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!text || uniqueLabels.length === 0) return [{ text, quoted: false }];

  const segments: MessageSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let bestIndex = -1;
    let bestLabel = '';
    for (const label of uniqueLabels) {
      const found = text.indexOf(label, cursor);
      if (found === -1) continue;
      if (bestIndex === -1 || found < bestIndex || (found === bestIndex && label.length > bestLabel.length)) {
        bestIndex = found;
        bestLabel = label;
      }
    }
    if (bestIndex === -1) {
      segments.push({ text: text.slice(cursor), quoted: false });
      break;
    }
    if (bestIndex > cursor) {
      segments.push({ text: text.slice(cursor, bestIndex), quoted: false });
    }
    segments.push({ text: bestLabel, quoted: true });
    cursor = bestIndex + bestLabel.length;
  }
  return segments;
}

export function AiUserMessageText({
  text,
  quoteLabels = [],
  quoteReferences = [],
}: {
  readonly text: string;
  readonly quoteLabels?: readonly string[];
  readonly quoteReferences?: readonly InlineQuoteReference[];
}): React.ReactNode {
  const { t } = useI18n();
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const effectiveQuoteLabels = useMemo(
    () => (quoteReferences.length > 0 ? quoteReferences.map((item) => item.label) : quoteLabels),
    [quoteLabels, quoteReferences],
  );
  const navigateQuote = useContext(AiQuoteNavigationContext);
  const quotePreview = useInlineQuoteHoverPreview({
    quoteReferences,
    selector: '[data-user-quote-reference]',
    labelAttribute: 'data-user-quote-reference',
    onNavigate: navigateQuote,
  });
  const segments = useMemo(
    () => splitMessageQuoteSegments(text, effectiveQuoteLabels),
    [effectiveQuoteLabels, text],
  );

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let disposed = false;
    const measure = () => {
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
      setOverflow(element.scrollHeight > lineHeight * 3 + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    void document.fonts?.ready.then(() => { if (!disposed) measure(); });
    return () => { disposed = true; observer.disconnect(); };
  }, [text]);

  const collapsed = overflow && !expanded;

  return (
    <div className="min-w-0">
      <span
        ref={ref}
        id={id}
        data-collapsed={collapsed || undefined}
        onClick={quotePreview.onClick}
        onPointerOver={quotePreview.onPointerOver}
        onPointerOut={quotePreview.onPointerOut}
        className={cn(
          'ai-user-message-text block',
          !expanded && 'max-h-[3lh] overflow-hidden',
          collapsed && 'ai-user-message-text-collapsed',
        )}
      >
        {segments.map((segment, index) => (
          segment.quoted ? (
            <span
              key={index}
              className="ai-composer-quote-reference"
              data-user-quote-reference={segment.text}
            >
              {segment.text}
            </span>
          ) : (
            <Fragment key={index}>{segment.text}</Fragment>
          )
        ))}
      </span>
      {quotePreview.popover}
      {overflow && (
        <div className="mt-1.5 flex justify-end">
          <Button
            type="button"
            variant="link"
            size="xs"
            className="p-0 underline"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(value => !value)}
          >
            {t(expanded ? 'ai.workspace.userMessage.collapse' : 'ai.workspace.userMessage.expand')}
          </Button>
        </div>
      )}
    </div>
  );
}
