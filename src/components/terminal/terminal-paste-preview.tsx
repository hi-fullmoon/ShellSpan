import { InfoIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-xs font-medium text-foreground">{t('terminal.broadcast.pasteTargetList')}</p>
          <ul className="m-0 flex max-h-24 list-none flex-col gap-0.5 overflow-y-auto p-0 text-xs text-app-text-soft">
            {broadcastTargets.map((item, index) => (
              <li key={`${index}:${item}`} className="break-all">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="break-all text-sm">{t('terminal.pasteWarning.target', { target })}</p>
      )}
      <p className="text-xs text-app-text-soft">
        {t(/[\r\n]$/.test(text) ? 'terminal.pasteWarning.trailingNewline' : 'terminal.pasteWarning.noTrailingNewline')}
      </p>
      {exceedsViewportHeight && (
        <Alert variant="info" surface="soft" size="sm" data-terminal-paste-tall-notice>
          <InfoIcon aria-hidden="true" />
          <AlertDescription>
            {t('terminal.pasteWarning.exceedsViewportHeight', { lines: lineCount, rows: terminalRows })}
          </AlertDescription>
        </Alert>
      )}
      <ScrollArea className="h-40 min-h-0" aria-label={t('terminal.pasteWarning.preview')}>
        <pre className="whitespace-pre-wrap break-all pr-3 font-mono text-xs">{displayText}</pre>
      </ScrollArea>
    </div>
  );
}
