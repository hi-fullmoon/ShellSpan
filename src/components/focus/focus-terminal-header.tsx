import { useRef } from 'react';
import { useFocusStore, type FocusRightPaneTab } from '@/stores/focusStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { useI18n } from '@/hooks/useI18n';
import { terminalLoginLabel } from '@/lib/ai/terminal-login-scope';
import type { TurnFileChangesSummary } from '@/components/ai/workspace/ai-turn-changes-summary';
import { cn } from '@/lib/utils';
import { FocusControls } from './focus-controls';

export interface FocusTerminalHeaderProps {
  readonly changesSummary?: TurnFileChangesSummary | null;
}

export function FocusTerminalHeader({ changesSummary = null }: FocusTerminalHeaderProps = {}): React.ReactNode {
  const { t } = useI18n();
  const enabled = useFocusStore((state) => state.enabled);
  const rightPaneTab = useFocusStore((state) => state.rightPaneTab);
  const setRightPaneTab = useFocusStore((state) => state.setRightPaneTab);
  const viewing = useTerminalStore((state) => state.sessions.find((s) => s.sessionId === state.activeSessionId));
  const changesTabRef = useRef<HTMLButtonElement>(null);
  const terminalTabRef = useRef<HTMLButtonElement>(null);

  if (!enabled) return null;

  const connected = viewing?.status === 'connected';
  const identity = viewing ? viewing.port === 0 ? t('ai.workspace.localTarget') : terminalLoginLabel(viewing) ?? viewing.host : t('terminal.empty');
  const context = viewing ? `${identity} · ${t(`terminal.status.${viewing.status}`)}` : identity;
  const changedFileCount = changesSummary?.files.length ?? 0;

  const selectTab = (tab: FocusRightPaneTab, focus = false): void => {
    setRightPaneTab(tab);
    if (focus) {
      (tab === 'changes' ? changesTabRef : terminalTabRef).current?.focus();
    }
  };

  return (
    <header
      data-slot="focus-terminal-header"
      data-right-tab={rightPaneTab}
      className="flex h-10 min-h-10 min-w-0 shrink-0 items-center gap-2 border-b border-app-border/50 bg-card px-2.5"
    >
      <div
        role="tablist"
        aria-label={t('focus.rightPane.tabsLabel')}
        data-slot="focus-right-tabs"
        className="inline-flex h-7 shrink-0 items-center rounded-lg bg-muted/70 p-0.5"
      >
        <button
          ref={changesTabRef}
          type="button"
          role="tab"
          aria-selected={rightPaneTab === 'changes'}
          tabIndex={rightPaneTab === 'changes' ? 0 : -1}
          data-slot="focus-right-tab-changes"
          data-active={rightPaneTab === 'changes' || undefined}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
            rightPaneTab === 'changes'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => selectTab('changes')}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
              event.preventDefault();
              selectTab('terminal', true);
            }
          }}
        >
          <span>{t('focus.rightPane.changesTab')}</span>
          {changedFileCount > 0 && (
            <span
              data-slot="focus-changes-count"
              className={cn(
                'rounded-full px-1.5 text-[11px] leading-4 font-medium tabular-nums',
                rightPaneTab === 'changes'
                  ? 'bg-muted text-foreground'
                  : 'bg-background/80 text-muted-foreground',
              )}
            >
              {changedFileCount}
            </span>
          )}
        </button>
        <button
          ref={terminalTabRef}
          type="button"
          role="tab"
          aria-selected={rightPaneTab === 'terminal'}
          tabIndex={rightPaneTab === 'terminal' ? 0 : -1}
          data-slot="focus-right-tab-terminal"
          data-active={rightPaneTab === 'terminal' || undefined}
          className={cn(
            'inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring',
            rightPaneTab === 'terminal'
              ? 'bg-background text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground',
          )}
          onClick={() => selectTab('terminal')}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              selectTab('changes', true);
            }
          }}
        >
          <span
            aria-hidden="true"
            className={cn(
              'size-1.5 shrink-0 rounded-full',
              connected ? 'bg-emerald-500' : 'bg-muted-foreground/40',
            )}
          />
          <span>{t('focus.rightPane.terminalTab')}</span>
        </button>
      </div>

      {rightPaneTab === 'terminal' ? (
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xs font-medium leading-4 text-foreground">{viewing?.title ?? t('section.terminal')}</h2>
          <p className="truncate text-[11px] leading-[14px] text-muted-foreground">{context}</p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center justify-end overflow-hidden pr-0.5">
          {changesSummary && changesSummary.totalAdded !== null && changesSummary.totalRemoved !== null && (
            <span
              className="ai-turn-changes-counts inline-flex shrink-0 items-center gap-1 tabular-nums"
              data-focus-changes-header-totals=""
            >
              <span data-diff-count="added">+{changesSummary.totalAdded}</span>
              <span data-diff-count="removed">-{changesSummary.totalRemoved}</span>
            </span>
          )}
        </div>
      )}

      <FocusControls />
    </header>
  );
}
