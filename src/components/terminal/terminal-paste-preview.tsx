import { InfoIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useI18n } from '@/hooks/useI18n';

const PREVIEW_HIDDEN_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function formatPastePreviewText(text: string): string {
  return text.replace(PREVIEW_HIDDEN_CHAR_PATTERN, (char) => {
    const code = char.charCodeAt(0);
    if (code === 0x1b) return '␛';
    if (code === 0x7f) return '␡';
    if (code < 0x20) return `^${String.fromCharCode(code + 64)}`;
    if (code <= 0x9f) return `\\x${code.toString(16).toUpperCase().padStart(2, '0')}`;
    return `<U+${code.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

export function TerminalPastePreview({
  text,
  target,
  broadcastTargets,
  terminalRows,
  isAlternateBuffer = false,
}: {
  text: string;
  target: string;
  broadcastTargets?: readonly string[];
  terminalRows?: number;
  isAlternateBuffer?: boolean;
}) {
  const { t } = useI18n();
  const displayText = formatPastePreviewText(text);
  const lineCount = text.split(/\r\n|\r|\n/).length;
  const exceedsViewportHeight = !isAlternateBuffer
    && typeof terminalRows === 'number'
    && terminalRows > 0
    && lineCount > terminalRows;

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-3" data-terminal-paste-preview>
      {broadcastTargets && broadcastTargets.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5" data-terminal-paste-targets-section>
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t('terminal.broadcast.pasteTargetList')}
            </span>
            <Badge variant="secondary" size="sm" className="h-4 px-1.5 text-[11px] tabular-nums">
              {broadcastTargets.length}
            </Badge>
          </div>
          <ScrollArea
            data-terminal-paste-targets
            className="max-h-24 min-h-0 rounded-lg border border-app-border/80 bg-app-surface-muted/45 [&_[data-slot=scroll-area-viewport]]:max-h-[inherit]"
          >
            <ul className="m-0 flex list-none flex-col gap-0.5 px-3 py-2 text-xs leading-5 text-foreground group-data-[has-overflow-y]/scroll-area:pr-4">
              {broadcastTargets.map((item, index) => (
                <li key={`${index}:${item}`} className="min-w-0 wrap-anywhere">
                  {item}
                </li>
              ))}
            </ul>
          </ScrollArea>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-1.5" data-terminal-paste-target-section>
          <span className="text-xs font-medium text-muted-foreground">
            {t('terminal.pasteWarning.targetLabel')}
          </span>
          <p
            data-terminal-paste-target
            className="rounded-lg border border-app-border/80 bg-app-surface-muted/45 px-3 py-2 text-xs leading-5 text-foreground wrap-anywhere"
          >
            {target}
          </p>
        </div>
      )}

      {exceedsViewportHeight && (
        <Alert variant="info" surface="soft" size="sm" data-terminal-paste-tall-notice>
          <InfoIcon aria-hidden="true" />
          <AlertDescription>
            {t('terminal.pasteWarning.exceedsViewportHeight', { lines: lineCount, rows: terminalRows })}
          </AlertDescription>
        </Alert>
      )}

      <div className="flex min-h-0 min-w-0 flex-col gap-1.5" data-terminal-paste-code-section>
        <span className="text-xs font-medium text-muted-foreground">
          {t('terminal.pasteWarning.preview')}
        </span>
        <ScrollArea
          data-terminal-paste-code
          className="max-h-40 min-h-0 rounded-lg border border-app-border/80 bg-app-surface-muted/60 [&_[data-slot=scroll-area-viewport]]:max-h-[inherit]"
          aria-label={t('terminal.pasteWarning.preview')}
        >
          <pre className="m-0 select-text whitespace-pre-wrap break-all px-3 py-2.5 font-mono text-xs leading-5 text-foreground group-data-[has-overflow-y]/scroll-area:pr-4">
            {displayText}
          </pre>
        </ScrollArea>
        <p className="text-xs leading-5 text-muted-foreground">
          {t(/[\r\n]$/.test(text) ? 'terminal.pasteWarning.trailingNewline' : 'terminal.pasteWarning.noTrailingNewline')}
        </p>
      </div>
    </div>
  );
}
