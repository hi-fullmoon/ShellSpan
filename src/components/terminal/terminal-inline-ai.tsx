import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { Terminal } from '@xterm/xterm';
import {
  ArrowUpIcon,
  ArrowUpRightIcon,
  CornerDownLeftIcon,
  GitCompareArrowsIcon,
  SettingsIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react';
import { insertCommandIntoTerminal, sendTerminalTextToAi } from '@/components/ai/workspace/ai-terminal-insert';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import type { LocaleKey } from '@/locales';
import { useToast } from '@/hooks/useToast';
import { invokeGenerateTerminalCommand } from '@/lib/ipc/tauri';
import { eventMatchesShortcut } from '@/lib/shortcuts';
import {
  buildInlineTerminalContext,
  classifyInlineCommandSafety,
  computeCommandWordDiff,
  extractStreamingCommandPreview,
} from '@/lib/terminal/inline-ai';
import { subscribeTerminalOutput } from '@/lib/terminal/terminal-output-buffer';
import { terminalSessionDisplayName } from '@/lib/ai/terminal-insert';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import type { TerminalSession } from '@/stores/terminalStore';
import { resolveTerminalTheme } from './registry/terminal-registry';

export interface TerminalInlineAiProps {
  readonly session: TerminalSession;
  readonly terminal?: Terminal | null;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly active?: boolean;
  readonly onClose: () => void;
}

interface InlineCommandState {
  readonly command: string;
  readonly explanation: string;
  readonly multiStep: boolean;
  readonly previousCommand?: string;
  readonly modelId?: string;
  readonly routeName?: string;
}

type PlacementSide = 'above' | 'below';

const POPOVER_EDGE_MARGIN = 8;
const PROMPT_GAP = 6;

function resolveInlineAiErrorKey(code: string): LocaleKey {
  switch (code) {
    case 'NO_AI_ROUTE_CONFIGURED':
      return 'terminal.inlineAi.errorNoRoute';
    case 'MISSING_CREDENTIAL':
    case 'AUTHENTICATION_FAILED':
      return 'terminal.inlineAi.errorAuth';
    case 'TIMEOUT':
      return 'terminal.inlineAi.errorTimeout';
    case 'RATE_LIMITED':
      return 'terminal.inlineAi.errorRateLimited';
    case 'NETWORK_ERROR':
      return 'terminal.inlineAi.errorNetwork';
    case 'INVALID_COMMAND_OUTPUT':
      return 'terminal.inlineAi.errorInvalidOutput';
    case 'INLINE_AI_CONCURRENCY_LIMIT':
      return 'terminal.inlineAi.errorBusy';
    default:
      return 'terminal.inlineAi.errorFailed';
  }
}

function measurePromptAnchor(
  terminal: Terminal | null | undefined,
  container: HTMLDivElement | null,
): { top: number; bottom: number; containerHeight: number } | null {
  if (!container) return null;
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0) return null;

  const screen = terminal?.element?.querySelector('.xterm-screen');
  const screenRect = screen?.getBoundingClientRect();
  if (!terminal || !screenRect || screenRect.height <= 0 || terminal.rows <= 0) {
    return {
      top: Math.max(POPOVER_EDGE_MARGIN, containerRect.height - 32),
      bottom: containerRect.height - POPOVER_EDGE_MARGIN,
      containerHeight: containerRect.height,
    };
  }

  const rowHeight = screenRect.height / terminal.rows;
  const cursorRow = Math.min(Math.max(0, terminal.buffer.active.cursorY), terminal.rows - 1);
  const top = (screenRect.top - containerRect.top) + (cursorRow * rowHeight);
  const bottom = top + rowHeight;
  return {
    top,
    bottom,
    containerHeight: containerRect.height,
  };
}

export function TerminalInlineAi({
  session,
  terminal,
  containerRef,
  active = true,
  onClose,
}: TerminalInlineAiProps) {
  const { t, locale } = useI18n();
  const { error: showError } = useToast();
  const openSettings = useAppStore((state) => state.openSettings);
  const inlineAiShortcut = useAppStore(
    (state) => state.shortcuts.terminalInlineAi ?? DEFAULT_SHORTCUTS.terminalInlineAi,
  );
  const colorScheme = useAppStore((state) => state.terminalColorScheme);
  const colorOverrides = useAppStore((state) => state.terminalColorOverrides);
  const terminalTheme = colorScheme === 'app'
    ? colorOverrides
    : resolveTerminalTheme(colorScheme, colorOverrides);
  const hasCustomTerminalSurface = Boolean(terminalTheme?.background || terminalTheme?.foreground);
  const surfaceStyle = useMemo<CSSProperties | undefined>(() => {
    if (!hasCustomTerminalSurface) return undefined;
    const background = terminalTheme?.background ?? 'var(--app-surface)';
    const foreground = terminalTheme?.foreground ?? 'var(--app-text)';
    return {
      '--background': background,
      '--foreground': foreground,
      '--app-surface': `color-mix(in srgb, ${foreground} 5%, ${background})`,
      '--app-text': foreground,
      '--app-text-soft': `color-mix(in srgb, ${foreground} 65%, ${background})`,
      '--muted': `color-mix(in srgb, ${foreground} 8%, ${background})`,
      '--muted-foreground': `color-mix(in srgb, ${foreground} 65%, ${background})`,
      '--border': `color-mix(in srgb, ${foreground} 20%, ${background})`,
      '--input': `color-mix(in srgb, ${foreground} 25%, ${background})`,
      '--accent': `color-mix(in srgb, ${foreground} 12%, ${background})`,
      '--accent-foreground': foreground,
      '--secondary': `color-mix(in srgb, ${foreground} 18%, ${background})`,
      '--secondary-foreground': foreground,
      '--primary': foreground,
      '--primary-foreground': background,
      '--app-button': foreground,
      '--app-button-text': background,
      ...(terminalTheme?.red ? { '--destructive': terminalTheme.red, '--app-error': terminalTheme.red } : {}),
      ...(terminalTheme?.green ? { '--app-success': terminalTheme.green } : {}),
      ...(terminalTheme?.yellow ? { '--app-warning': terminalTheme.yellow } : {}),
    } as CSSProperties;
  }, [
    hasCustomTerminalSurface,
    terminalTheme?.background,
    terminalTheme?.foreground,
    terminalTheme?.green,
    terminalTheme?.red,
    terminalTheme?.yellow,
  ]);

  const [input, setInput] = useState('');
  const [lastIntent, setLastIntent] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamRaw, setStreamRaw] = useState('');
  const [result, setResult] = useState<InlineCommandState | null>(null);
  const [showDiff, setShowDiff] = useState(true);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [includeOutputContext, setIncludeOutputContext] = useState(true);
  const [placement, setPlacement] = useState<{ side: PlacementSide; style: CSSProperties }>({
    side: 'above',
    style: { bottom: POPOVER_EDGE_MARGIN },
  });

  const inputRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const outputVersionRef = useRef(0);
  const outputVersion = useSyncExternalStore(
    useCallback(
      (onStoreChange) => subscribeTerminalOutput(session.sessionId, () => {
        outputVersionRef.current += 1;
        onStoreChange();
      }),
      [session.sessionId],
    ),
    () => outputVersionRef.current,
    () => 0,
  );
  const contextSnapshot = useMemo(
    () => buildInlineTerminalContext(session.sessionId, 20),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh when subscribed terminal output advances
    [session.sessionId, outputVersion],
  );
  const targetLabel = useMemo(() => terminalSessionDisplayName(session), [session]);

  const abortActiveRequest = useCallback((): void => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortActiveRequest();
    };
  }, [abortActiveRequest]);

  useEffect(() => {
    if (!active) return;
    const focusInput = (): void => {
      inputRef.current?.focus();
    };
    focusInput();
    const frame = requestAnimationFrame(() => {
      if (!cardRef.current?.contains(document.activeElement)) {
        focusInput();
      }
    });
    document.addEventListener('shellspan:open-terminal-inline-ai', focusInput);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('shellspan:open-terminal-inline-ai', focusInput);
    };
  }, [active]);

  const updatePosition = useCallback((): void => {
    const anchor = measurePromptAnchor(terminal, containerRef.current);
    if (!anchor) return;
    const cardHeight = cardRef.current?.offsetHeight || 120;
    const spaceBelow = anchor.containerHeight - anchor.bottom - POPOVER_EDGE_MARGIN;
    const spaceAbove = anchor.top - POPOVER_EDGE_MARGIN;

    if (spaceBelow < cardHeight + PROMPT_GAP && spaceAbove >= Math.min(cardHeight + PROMPT_GAP, 96)) {
      const bottom = Math.max(
        POPOVER_EDGE_MARGIN,
        Math.min(
          anchor.containerHeight - cardHeight - POPOVER_EDGE_MARGIN,
          anchor.containerHeight - anchor.top + PROMPT_GAP,
        ),
      );
      setPlacement({ side: 'above', style: { bottom: Math.round(bottom) } });
      return;
    }

    const top = Math.max(
      POPOVER_EDGE_MARGIN,
      Math.min(
        anchor.containerHeight - cardHeight - POPOVER_EDGE_MARGIN,
        anchor.bottom + PROMPT_GAP,
      ),
    );
    setPlacement({ side: 'below', style: { top: Math.round(top) } });
  }, [containerRef, terminal]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, result, streaming, errorCode, showDiff]);

  useEffect(() => {
    const container = containerRef.current;
    const card = cardRef.current;
    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => updatePosition())
      : null;
    if (observer && container) observer.observe(container);
    if (observer && card) observer.observe(card);
    window.addEventListener('resize', updatePosition);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updatePosition);
    };
  }, [containerRef, updatePosition]);

  const handleClose = useCallback((): void => {
    abortActiveRequest();
    onClose();
  }, [abortActiveRequest, onClose]);

  const safety = useMemo(
    () => (result ? classifyInlineCommandSafety(result.command) : null),
    [result],
  );

  const streamingPreview = useMemo(
    () => (streaming ? extractStreamingCommandPreview(streamRaw) : null),
    [streamRaw, streaming],
  );

  const diffParts = useMemo(() => {
    if (!result?.previousCommand || !showDiff) return null;
    return computeCommandWordDiff(result.previousCommand, result.command);
  }, [result, showDiff]);

  const handleFillPrompt = useCallback((): void => {
    if (!result || streaming || safety === 'invalid') return;
    if (terminal && terminal.buffer.active.type !== 'normal') {
      showError(t('terminal.inlineAi.insertBlocked'));
      return;
    }
    const inserted = insertCommandIntoTerminal(session.sessionId, result.command);
    if (!inserted) {
      showError(t('terminal.inlineAi.insertBlocked'));
      return;
    }
    onClose();
  }, [onClose, result, safety, session.sessionId, showError, streaming, t, terminal]);

  const handleGenerate = useCallback(async (promptText: string): Promise<void> => {
    const trimmed = promptText.trim();
    if (!trimmed) return;

    abortActiveRequest();
    const controller = new AbortController();
    abortRef.current = controller;

    const previousCommand = result?.command;
    const freshOutput = includeOutputContext
      ? buildInlineTerminalContext(session.sessionId, 20).recentOutput
      : undefined;

    setLastIntent(trimmed);
    setErrorCode(null);
    setStreaming(true);
    setStreamRaw('');

    const outcome = await invokeGenerateTerminalCommand(
      {
        prompt: trimmed,
        previousCommand,
        targetLabel,
        targetKind: session.host === 'local' && session.port === 0 ? 'local' : 'remote',
        shellKind: session.localProfile === 'shellSpanBash' ? 'bash' : undefined,
        cwd: session.currentDirectory,
        recentOutput: freshOutput || undefined,
        locale,
      },
      (delta) => {
        if (!mountedRef.current || controller.signal.aborted) return;
        setStreamRaw((prev) => prev + delta);
      },
      controller.signal,
    );

    if (!mountedRef.current || controller.signal.aborted) return;
    abortRef.current = null;
    setStreaming(false);

    if (outcome.type === 'failed') {
      if (outcome.code !== 'CANCELLED') {
        setErrorCode(outcome.code);
      }
      inputRef.current?.focus();
      return;
    }

    const nextSafety = classifyInlineCommandSafety(outcome.command);
    if (nextSafety === 'invalid') {
      setErrorCode('INVALID_COMMAND_OUTPUT');
      inputRef.current?.focus();
      return;
    }

    setResult({
      command: outcome.command,
      explanation: outcome.explanation,
      multiStep: outcome.multiStep,
      previousCommand,
      modelId: outcome.modelId,
      routeName: outcome.routeName,
    });
    setShowDiff(Boolean(previousCommand));
    setInput('');
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [
    abortActiveRequest,
    includeOutputContext,
    locale,
    result?.command,
    session.currentDirectory,
    session.host,
    session.localProfile,
    session.port,
    session.sessionId,
    targetLabel,
  ]);

  const handleSubmit = useCallback((): void => {
    if (streaming) return;
    const trimmed = input.trim();
    if (!trimmed && result) {
      handleFillPrompt();
      return;
    }
    if (!trimmed) return;
    void handleGenerate(trimmed);
  }, [handleFillPrompt, handleGenerate, input, result, streaming]);

  const handleHandoffToAgent = useCallback((): void => {
    const intent = input.trim() || lastIntent;
    const lines = [
      t('terminal.menu.source', { target: targetLabel }),
      intent || result?.command || '',
      ...(result?.command && intent ? [`\n\`\`\`sh\n${result.command}\n\`\`\``] : []),
    ].filter(Boolean);
    sendTerminalTextToAi(session.sessionId, lines.join('\n'));
    handleClose();
  }, [handleClose, input, lastIntent, result?.command, session.sessionId, t, targetLabel]);

  const isRouteConfigError = errorCode === 'NO_AI_ROUTE_CONFIGURED'
    || errorCode === 'MISSING_CREDENTIAL'
    || errorCode === 'AUTHENTICATION_FAILED';
  const hasInputText = input.trim().length > 0;
  const showInlineSubmitButton = streaming || hasInputText;
  const inlineSubmitLabel = streaming
    ? t('terminal.inlineAi.generating')
    : result
      ? t('terminal.inlineAi.refine')
      : t('terminal.inlineAi.generate');

  const hasBodySection = Boolean(streaming || result || errorCode);

  return (
    <div
      ref={cardRef}
      data-terminal-inline-ai
      data-placement={placement.side}
      style={surfaceStyle ? { ...surfaceStyle, ...placement.style } : placement.style}
      className="ai-selectable-content @container/inline-ai absolute left-2 z-20 flex max-h-[calc(100%-1rem)] w-[min(32rem,calc(100%-1rem))] flex-col overflow-hidden rounded-lg border border-border bg-app-surface text-foreground shadow-md transition-[border-color,box-shadow] has-[[data-inline-ai-input]:focus-visible]:border-ring has-[[data-inline-ai-input]:focus-visible]:ring-2 has-[[data-inline-ai-input]:focus-visible]:ring-ring/20"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' || eventMatchesShortcut(event.nativeEvent, inlineAiShortcut)) {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        }
      }}
    >
      <div
        className="flex shrink-0 items-center gap-1.5 px-2.5 pt-2 pb-1.5 @max-[240px]/inline-ai:gap-1 @max-[240px]/inline-ai:px-2 @max-[240px]/inline-ai:pt-1.5 @max-[240px]/inline-ai:pb-1"
        onMouseDown={(event) => {
          const target = event.target instanceof Element ? event.target : null;
          if (!target || target.closest('input, button')) return;
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <SparklesIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground @max-[240px]/inline-ai:hidden" />
        <input
          ref={inputRef}
          data-inline-ai-input
          type="text"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder={
            result
              ? t('terminal.inlineAi.refinePlaceholder')
              : t('terminal.inlineAi.placeholder')
          }
          aria-label={
            result
              ? t('terminal.inlineAi.refinePlaceholder')
              : t('terminal.inlineAi.placeholder')
          }
          className="h-6 min-w-0 flex-1 border-0 bg-transparent text-xs leading-5 text-foreground shadow-none outline-none! placeholder:text-muted-foreground/70 focus:outline-none! focus-visible:ring-0 focus-visible:outline-none!"
          autoFocus
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key !== 'Enter') return;
            event.preventDefault();
            event.stopPropagation();
            handleSubmit();
          }}
        />
        <div className="flex shrink-0 items-center gap-1 @max-[240px]/inline-ai:gap-0.5">
          {showInlineSubmitButton && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant={result ? 'soft' : 'default'}
                    size="icon-xs"
                    disabled={streaming || !hasInputText}
                    aria-label={inlineSubmitLabel}
                    onClick={handleSubmit}
                  >
                    {streaming ? <Spinner /> : <ArrowUpIcon />}
                  </Button>
                }
              />
              <TooltipContent>{inlineSubmitLabel}</TooltipContent>
            </Tooltip>
          )}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="text-app-text-soft hover:text-app-text-soft [&_svg]:size-3.5"
                  aria-label={t('terminal.inlineAi.close')}
                  onClick={handleClose}
                >
                  <XIcon strokeWidth={1.75} />
                </Button>
              }
            />
            <TooltipContent>{t('terminal.inlineAi.close')}</TooltipContent>
          </Tooltip>
        </div>
      </div>

      {hasBodySection && (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {(streaming || result) && (
            <div className="px-2.5 pb-1.5 @max-[240px]/inline-ai:px-2">
              <div className="select-text rounded-md border border-border/60 bg-muted/50 px-2.5 py-2 @max-[240px]/inline-ai:px-2 @max-[240px]/inline-ai:py-1.5">
                <div className="flex items-start justify-between gap-1.5">
                  <code className="min-w-0 flex-1 font-mono text-xs leading-5 wrap-anywhere text-foreground">
                    {streaming ? (
                      streamingPreview ?? t('terminal.inlineAi.streamingPreview')
                    ) : diffParts ? (
                      diffParts.map((part, index) => (
                        <span
                          key={`${part.type}-${index}`}
                          className={cn(
                            part.type === 'del' && 'line-through opacity-65 text-destructive',
                            part.type === 'add' && 'font-semibold underline decoration-dotted underline-offset-2 text-app-success',
                          )}
                        >
                          {part.text}
                        </span>
                      ))
                    ) : (
                      result?.command
                    )}
                  </code>
                  {!streaming && result?.previousCommand && (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            variant={showDiff ? 'secondary' : 'ghost'}
                            size="icon-xs"
                            className={cn(
                              'shrink-0',
                              !showDiff && 'text-app-text-soft hover:text-app-text-soft',
                            )}
                            aria-pressed={showDiff}
                            aria-label={showDiff ? t('terminal.inlineAi.hideDiff') : t('terminal.inlineAi.showDiff')}
                            onClick={() => setShowDiff((prev) => !prev)}
                          >
                            <GitCompareArrowsIcon />
                          </Button>
                        }
                      />
                      <TooltipContent>
                        {showDiff ? t('terminal.inlineAi.hideDiff') : t('terminal.inlineAi.showDiff')}
                      </TooltipContent>
                    </Tooltip>
                  )}
                </div>
                {!streaming && (result?.explanation || safety === 'caution') && (
                  <div className="mt-1 flex items-baseline justify-between gap-2 text-xs leading-4 @max-[240px]/inline-ai:flex-col @max-[240px]/inline-ai:gap-0.5">
                    <span className="min-w-0 flex-1 text-muted-foreground wrap-anywhere">
                      {result?.explanation}
                    </span>
                    {safety === 'caution' && (
                      <span
                        data-safety="caution"
                        className="shrink-0 font-medium text-app-warning"
                      >
                        {t('terminal.inlineAi.safetyCaution')}
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {errorCode && (
            <div className="px-2.5 pb-1.5 @max-[240px]/inline-ai:px-2">
              <Alert
                variant="destructive"
                surface="soft"
                size="sm"
                className="flex items-center justify-between gap-2 rounded-md bg-destructive/10 px-2.5 py-1.5 @max-[240px]/inline-ai:px-2"
              >
                <AlertDescription className="min-w-0 flex-1 wrap-anywhere">
                  {t(resolveInlineAiErrorKey(errorCode))}
                </AlertDescription>
                {isRouteConfigError && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="destructiveSoft"
                          size="icon-xs"
                          className="shrink-0"
                          aria-label={t('terminal.inlineAi.openAiSettings')}
                          onClick={() => {
                            handleClose();
                            openSettings('ai');
                          }}
                        >
                          <SettingsIcon />
                        </Button>
                      }
                    />
                    <TooltipContent>{t('terminal.inlineAi.openAiSettings')}</TooltipContent>
                  </Tooltip>
                )}
              </Alert>
            </div>
          )}
        </div>
      )}

      <div
        className={cn(
          'flex shrink-0 items-center justify-between gap-2 px-2.5 pb-2 text-xs text-muted-foreground @max-[240px]/inline-ai:px-2 @max-[240px]/inline-ai:pb-1.5',
          hasBodySection ? 'pt-0.5' : 'pt-1',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <label className="inline-flex h-6 min-w-0 cursor-pointer select-none items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground">
            <Checkbox
              checked={includeOutputContext}
              onCheckedChange={(checked) => setIncludeOutputContext(Boolean(checked))}
              className="size-3.5 shrink-0 [&_[data-slot=checkbox-indicator]>svg]:size-2.5"
            />
            <span className="truncate">{t('terminal.inlineAi.contextOutput')}</span>
          </label>
          {includeOutputContext && contextSnapshot.redactedSecretCount > 0 && (
            <span className="inline-flex h-6 shrink-0 items-center text-xs text-app-success">
              {t('terminal.inlineAi.contextRedacted', { count: contextSnapshot.redactedSecretCount })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!streaming && result ? (
            <>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant={result.multiStep ? 'soft' : 'ghost'}
                      size="icon-xs"
                      className={cn(
                        '[&_svg]:size-[18px]',
                        !result.multiStep && 'text-app-text-soft hover:text-app-text-soft',
                      )}
                      aria-label={
                        result.multiStep
                          ? t('terminal.inlineAi.handoffRecommended')
                          : t('terminal.inlineAi.handoff')
                      }
                      onClick={handleHandoffToAgent}
                    >
                      <ArrowUpRightIcon strokeWidth={1.4} />
                    </Button>
                  }
                />
                <TooltipContent>
                  {result.multiStep
                    ? t('terminal.inlineAi.handoffRecommended')
                    : t('terminal.inlineAi.handoff')}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="default"
                      size="icon-xs"
                      disabled={safety === 'invalid'}
                      aria-label={t('terminal.inlineAi.fillPrompt')}
                      onClick={handleFillPrompt}
                    >
                      <CornerDownLeftIcon />
                    </Button>
                  }
                />
                <TooltipContent>{t('terminal.inlineAi.fillPrompt')}</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <span className="truncate text-xs text-muted-foreground/70 @max-[280px]/inline-ai:hidden">
              {t('terminal.inlineAi.hintEnterFill')}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
