import React, {
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  PinIcon,
  SearchIcon,
} from 'lucide-react';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Kbd } from '@/components/ui/kbd';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { getShortcutKeys } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import type { TerminalSession } from '@/stores/terminalStore';
import type { SessionStatus } from '@/types';
import { isManagedSandboxSession } from '@/lib/terminal/sandbox-terminal';
import {
  SandboxTabIcon,
  syncAiPanelToSandboxSession,
  useSandboxTabPresentation,
} from './tab-bar-shared';

export interface TerminalTabSwitcherProps {
  sessions: TerminalSession[];
  activeSessionId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (sessionId: string) => void;
}

const statusDotClass = (status: SessionStatus): string => {
  switch (status) {
    case 'connected':
      return 'bg-app-success';
    case 'connecting':
      return 'bg-app-warning';
    case 'error':
      return 'bg-app-error';
    case 'disconnected':
    default:
      return 'bg-app-text-soft';
  }
};

function matchesSession(session: TerminalSession, query: string): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const binding = session.ptyInfo?.sandboxBinding;
  const haystack = [
    session.title,
    session.host,
    session.username,
    String(session.port),
    session.status,
    binding ? `sandbox ${binding.workspaceRoot}` : '',
  ].join(' ').toLocaleLowerCase();
  return terms.every((term) => haystack.includes(term));
}

interface TabSwitcherRowProps {
  session: TerminalSession;
  index: number;
  selected: boolean;
  current: boolean;
  onHover: (index: number) => void;
  onFocus: (index: number) => void;
  onSelect: (session: TerminalSession) => void;
}

const TabSwitcherRow: React.FC<TabSwitcherRowProps> = ({
  session,
  index,
  selected,
  current,
  onHover,
  onFocus,
  onSelect,
}) => {
  const { t } = useI18n();
  const sandboxPresentation = useSandboxTabPresentation(session);
  const disconnectedSandbox = sandboxPresentation.isSandbox && sandboxPresentation.visualState === 'disconnected';
  return (
    <Button
      data-command-index={index}
      role="option"
      aria-selected={selected}
      variant="ghost"
      className={cn(
        'h-auto w-full justify-start gap-2.5 rounded-lg px-3 py-2.5 text-left',
        selected && 'bg-accent text-accent-foreground',
        disconnectedSandbox && 'opacity-65',
      )}
      onMouseEnter={() => onHover(index)}
      onFocus={() => onFocus(index)}
      onClick={() => onSelect(session)}
    >
      {sandboxPresentation.isSandbox ? (
        <SandboxTabIcon visualState={sandboxPresentation.visualState} className="size-3.5" />
      ) : (
        <span
          aria-hidden="true"
          className={cn('size-2 shrink-0 rounded-full', statusDotClass(session.status))}
        />
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1">
          <span className="truncate text-sm font-medium">{session.title}</span>
          {current && (
            <Badge variant="secondary" size="sm" className={BADGE_TONES.sky}>
              {t('terminal.tabSwitcher.current')}
            </Badge>
          )}
          {session.pinned && !current && (
            <PinIcon className="size-3 shrink-0 text-muted-foreground" aria-label={t('terminal.tab.pin')} />
          )}
        </span>
        <span className="truncate text-xs font-normal text-muted-foreground">
          {sandboxPresentation.isSandbox
            ? `${sandboxPresentation.stateLabel} · ${sandboxPresentation.networkLabel}`
            : `${session.username}@${session.host}:${session.port}`}
        </span>
      </span>
      <span className="flex w-5 shrink-0 items-center justify-end">
        {selected && <Kbd aria-hidden="true">↵</Kbd>}
      </span>
    </Button>
  );
};

export const TerminalTabSwitcher: React.FC<TerminalTabSwitcherProps> = ({
  sessions,
  activeSessionId,
  open,
  onOpenChange,
  onSelect,
}) => {
  const { t } = useI18n();
  const platform = usePlatform();
  const shortcut = useAppStore((state) => (
    state.shortcuts.switchTerminalTab ?? DEFAULT_SHORTCUTS.switchTerminalTab
  ));
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const filteredSessions = useMemo(
    () => sessions.filter((session) => matchesSession(session, query)),
    [query, sessions],
  );
  const shortcutLabel = getShortcutKeys(shortcut, platform).join(' ');
  const selectedSession = filteredSessions[activeIndex];

  const filteredSessionsRef = useRef(filteredSessions);
  filteredSessionsRef.current = filteredSessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const listRef = useRef<HTMLDivElement>(null);
  const shouldScrollActiveRef = useRef(false);

  useEffect(() => {
    if (!open) return;
    setQuery('');
  }, [open]);

  useEffect(() => {
    if (!open) return;
    shouldScrollActiveRef.current = false;
    const currentIndex = filteredSessionsRef.current.findIndex(
      (session) => session.sessionId === activeSessionIdRef.current,
    );
    setActiveIndex(currentIndex >= 0 ? currentIndex : 0);
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex((index) => (
      filteredSessions.length === 0 ? 0 : Math.min(index, filteredSessions.length - 1)
    ));
  }, [filteredSessions.length, open]);

  useEffect(() => {
    if (!open || !shouldScrollActiveRef.current) return;
    shouldScrollActiveRef.current = false;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${activeIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, filteredSessions.length, open]);

  const moveSelection = (direction: 1 | -1): void => {
    if (filteredSessions.length === 0) return;
    shouldScrollActiveRef.current = true;
    setActiveIndex((index) => (
      (index + direction + filteredSessions.length) % filteredSessions.length
    ));
  };

  const selectSession = (session: TerminalSession | undefined): void => {
    if (!session) return;
    onOpenChange(false);
    onSelect(session.sessionId);
    if (isManagedSandboxSession(session)) {
      syncAiPanelToSandboxSession(session);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        onOpenChange(nextOpen);
        if (!nextOpen) setQuery('');
      }}
    >
      <DialogContent
        data-testid="terminal-tab-switcher"
        className="top-[12vh] flex h-[min(32rem,76vh)] max-h-[76vh] min-h-0 w-[calc(100%-2rem)] max-w-xl translate-y-0 flex-col gap-0 overflow-hidden p-0"
      >
        <DialogHeader className="shrink-0 px-4 pb-3 pt-4 pr-12">
          <DialogTitle>{t('terminal.tabSwitcher.title')}</DialogTitle>
          <DialogDescription>{t('terminal.tabSwitcher.description')}</DialogDescription>
        </DialogHeader>

        <div className="shrink-0 px-4 pb-4">
          <InputGroup className="h-10">
            <InputGroupInput
              autoFocus
              type="search"
              aria-label={t('terminal.tabSwitcher.searchPlaceholder')}
              placeholder={t('terminal.tabSwitcher.searchPlaceholder')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                const key = event.key.toLocaleLowerCase();
                const isCtrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
                const isNext = event.key === 'ArrowDown'
                  || (event.key === 'Tab' && !event.shiftKey)
                  || (isCtrlOnly && (key === 'n' || key === 'j'));
                const isPrevious = event.key === 'ArrowUp'
                  || (event.key === 'Tab' && event.shiftKey)
                  || (isCtrlOnly && (key === 'p' || key === 'k'));

                if (isNext) {
                  event.preventDefault();
                  moveSelection(1);
                } else if (isPrevious) {
                  event.preventDefault();
                  moveSelection(-1);
                } else if (event.key === 'Home') {
                  event.preventDefault();
                  shouldScrollActiveRef.current = true;
                  setActiveIndex(0);
                } else if (event.key === 'End') {
                  event.preventDefault();
                  shouldScrollActiveRef.current = true;
                  setActiveIndex(Math.max(0, filteredSessions.length - 1));
                } else if (event.key === 'Enter') {
                  event.preventDefault();
                  selectSession(selectedSession);
                }
              }}
            />
            <InputGroupAddon align="inline-start"><SearchIcon /></InputGroupAddon>
            <InputGroupAddon align="inline-end">
              <Kbd aria-label={t('terminal.tabSwitcher.shortcut')}>{shortcutLabel}</Kbd>
            </InputGroupAddon>
          </InputGroup>
        </div>

        <Separator className="data-horizontal:border-border/65" />

        <ScrollArea
          aria-label={t('terminal.tabSwitcher.sessions')}
          className="min-h-0 flex-1"
        >
          {filteredSessions.length === 0 ? (
            <div className="flex min-h-32 flex-col items-center justify-center gap-1 p-6 text-center">
              <p className="text-sm font-medium">{t('terminal.tabSwitcher.noResults')}</p>
              <p className="text-xs text-muted-foreground">
                {t('terminal.tabSwitcher.noResultsHint')}
              </p>
            </div>
          ) : (
            <div ref={listRef} role="listbox" className="flex flex-col gap-1 px-4 py-3">
              {filteredSessions.map((session, index) => (
                <TabSwitcherRow
                  key={session.sessionId}
                  session={session}
                  index={index}
                  selected={index === activeIndex}
                  current={session.sessionId === activeSessionId}
                  onHover={(hoveredIndex) => {
                    shouldScrollActiveRef.current = false;
                    setActiveIndex(hoveredIndex);
                  }}
                  onFocus={setActiveIndex}
                  onSelect={selectSession}
                />
              ))}
            </div>
          )}
        </ScrollArea>

        <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 px-4 py-3 pt-3">
          <span className="text-xs text-muted-foreground">
            {t('terminal.tabSwitcher.count', { count: filteredSessions.length })}
          </span>
          <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
            <span className="flex items-center gap-1">
              <Kbd>↑</Kbd><Kbd>↓</Kbd>
              {t('terminal.tabSwitcher.navigate')}
            </span>
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd>
              {t('terminal.tabSwitcher.switch')}
            </span>
            <span className="flex items-center gap-1">
              <Kbd>Esc</Kbd>
              {t('terminal.tabSwitcher.close')}
            </span>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
