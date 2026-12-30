import { memo, useEffect, useState } from 'react';
import {
  ArrowLeftIcon,
  DownloadIcon,
  EllipsisIcon,
  HistoryIcon,
  MessageCircleQuestionIcon,
  NetworkIcon,
  PanelRightCloseIcon,
  SquarePenIcon,
} from 'lucide-react';

import { BADGE_TONES, Badge } from '@/components/ui/badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Kbd } from '@/components/ui/kbd';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import type { AiSessionStatus } from '@/lib/ai/conversation-node';
import { getShortcutKeys } from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { AiHeaderIconButton } from './ai-header-icon-button';
import { ShellSpanGlyph } from '@/components/brand/shellspan-mark';

export interface AiSessionHeaderSubagentNav {
  readonly roleLabel: string;
  readonly subtitle: string;
  readonly subtitleTooltip: string;
  readonly backLabel?: string;
  readonly onBack?: () => void;
  readonly switcher: React.ReactNode;
  readonly hideSessionChrome?: boolean;
}

export interface AiSessionHeaderOverflowAction {
  readonly id: string;
  readonly label: string;
  readonly icon: React.ReactNode;
  readonly onSelect: () => void;
  readonly dataSlot?: string;
}

export interface AiSessionHeaderProps {
  readonly leadingAction?: React.ReactNode;
  readonly hideModeIcon?: boolean;
  readonly title: string;
  readonly context: string;
  readonly contextControl?: React.ReactNode;
  readonly status: AiSessionStatus;
  readonly mode?: 'ask' | 'agent';
  readonly lineage?: React.ReactNode;
  readonly activeTasksSwitcher?: React.ReactNode;
  readonly editorBadge?: React.ReactNode;
  readonly sandboxBadge?: React.ReactNode;
  readonly memoryBadge?: React.ReactNode;
  readonly subagentNav?: AiSessionHeaderSubagentNav;
  readonly sessionActions?: React.ReactNode;
  readonly extraActions?: React.ReactNode;
  readonly overflowActions?: readonly AiSessionHeaderOverflowAction[];
  readonly onClose?: () => void;
  readonly onHistory?: () => void;
  readonly historyOpen?: boolean;
  readonly historyContent?: React.ReactNode;
  readonly onHistoryClose?: () => void;
  readonly onNewSession?: () => void;
  readonly onExportMarkdown?: () => void;
}

export const AiSessionHeader = memo(function AiSessionHeader({
  leadingAction,
  hideModeIcon = false,
  title,
  context,
  contextControl,
  status,
  mode = 'agent',
  lineage,
  activeTasksSwitcher,
  editorBadge,
  sandboxBadge,
  memoryBadge,
  subagentNav,
  sessionActions,
  extraActions,
  overflowActions,
  onClose,
  onHistory,
  historyOpen = false,
  historyContent,
  onHistoryClose,
  onNewSession,
  onExportMarkdown,
}: AiSessionHeaderProps): React.ReactNode {
  const { t } = useI18n();
  const platform = usePlatform();
  const newAiSessionBinding = useAppStore(
    (state) => state.shortcuts.newAiSession ?? DEFAULT_SHORTCUTS.newAiSession,
  );
  const newAiSessionShortcut = newAiSessionBinding
    ? getShortcutKeys(newAiSessionBinding, platform).join(platform === 'macos' ? '' : '+')
    : '';
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const statusLabel = status === 'idle'
    ? t('agent.session.status.idle')
    : status === 'waiting'
      ? t('agent.session.status.waiting')
      : t(`agent.outcome.${status}`);
  const showHistory = !(subagentNav?.hideSessionChrome) && (onHistory || historyOpen);
  const showNewSession = !(subagentNav?.hideSessionChrome) && Boolean(onNewSession);
  const secondaryActions: AiSessionHeaderOverflowAction[] = [];
  if (!(subagentNav?.hideSessionChrome)) {
    if (overflowActions) secondaryActions.push(...overflowActions);
    if (onExportMarkdown) {
      secondaryActions.push({
        id: 'export-markdown',
        label: t('ai.workspace.export.markdown'),
        icon: <DownloadIcon data-icon="inline-start" aria-hidden="true" />,
        onSelect: onExportMarkdown,
      });
    }
  }
  useEffect(() => {
    if (secondaryActions.length < 2 && moreMenuOpen) {
      setMoreMenuOpen(false);
    }
  }, [moreMenuOpen, secondaryActions.length]);
  const hasTrailingChrome = showNewSession || showHistory || secondaryActions.length > 0 || Boolean(extraActions) || Boolean(onClose);

  return (
    <header
      data-slot="ai-workspace-header"
      data-session-status={status}
      data-subagent-view={subagentNav ? 'true' : undefined}
      className="ai-session-header relative flex h-10 min-h-10 min-w-0 shrink-0 items-center gap-2 border-b border-app-border/50 px-2.5"
      data-ai-mode={mode}
    >
      {subagentNav ? (
        <div className="ai-session-title-cluster flex min-w-0 flex-1 items-center gap-2">
          {leadingAction}
          {subagentNav.onBack && subagentNav.backLabel ? (
            <Tooltip>
              <TooltipTrigger
                render={(
                  <AiHeaderIconButton
                    onClick={subagentNav.onBack}
                    aria-label={subagentNav.backLabel}
                  />
                )}
              >
                <ArrowLeftIcon data-icon="inline-start" />
              </TooltipTrigger>
              <TooltipContent>{subagentNav.backLabel}</TooltipContent>
            </Tooltip>
          ) : (
            <span className="ai-session-mode-icon relative grid size-7 shrink-0 place-items-center rounded-[9px] bg-primary/10 text-primary [&>svg]:size-[15px]" aria-hidden="true">
              <NetworkIcon />
              <span className="ai-session-status-dot absolute -right-0.5 -bottom-0.5 size-2 shrink-0" data-state={status} />
            </span>
          )}
          <span className="ai-session-heading flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1">
              <h2 className="ai-session-title min-w-0 truncate text-sm font-medium leading-5 text-foreground">{title}</h2>
              <Badge variant="secondary" size="sm" className={cn('shrink-0', BADGE_TONES.indigo)}>
                {subagentNav.roleLabel}
              </Badge>
            </span>
            <Tooltip>
              <TooltipTrigger render={<span tabIndex={0} className="ai-session-context w-fit max-w-full truncate text-[11px] leading-[15px] text-muted-foreground" />}>
                {subagentNav.subtitle}
              </TooltipTrigger>
              <TooltipContent role="tooltip" align="start" className="max-w-[min(20rem,var(--available-width))]">{subagentNav.subtitleTooltip}</TooltipContent>
            </Tooltip>
          </span>
          <span className="sr-only">{statusLabel}</span>
        </div>
      ) : (
        <div className="ai-session-title-cluster flex min-w-0 flex-1 items-center gap-2">
          {leadingAction}
          {!hideModeIcon && (
            <span className="ai-session-mode-icon relative grid size-7 shrink-0 place-items-center rounded-[9px] bg-primary/10 text-primary [&>svg]:size-[15px]" aria-hidden="true">
              {mode === 'ask' ? <MessageCircleQuestionIcon /> : <ShellSpanGlyph />}
              <span className="ai-session-status-dot absolute -right-0.5 -bottom-0.5 size-2 shrink-0" data-state={status} />
            </span>
          )}
          <span className="ai-session-heading flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1">
              <h2 className="ai-session-title min-w-0 truncate text-sm font-medium leading-5 text-foreground">{title}</h2>
              {editorBadge}
              {sandboxBadge}
              {memoryBadge}
            </span>
            {contextControl ?? (
              <Tooltip>
                <TooltipTrigger render={<span tabIndex={0} className="ai-session-context w-fit max-w-full truncate text-[11px] leading-[15px] text-muted-foreground" />}>
                  {context}
                </TooltipTrigger>
                <TooltipContent role="tooltip" align="start" className="max-w-[min(20rem,var(--available-width))]">{context}</TooltipContent>
              </Tooltip>
            )}
          </span>
          <span className="sr-only">{statusLabel}</span>
        </div>
      )}

      <div className="ai-session-actions flex min-w-0 shrink-0 items-center gap-1 @min-[400px]/ai-workspace:gap-2">
        {subagentNav ? subagentNav.switcher : (
          <>
            {lineage}
            {activeTasksSwitcher}
          </>
        )}
        {sessionActions && (
          <div
            data-slot="ai-session-leading-actions"
            className={cn(
              'flex shrink-0 items-center gap-1 empty:hidden @min-[400px]/ai-workspace:gap-2',
              hasTrailingChrome && "after:h-3.5 after:w-px after:bg-app-border/70 after:content-['']",
            )}
          >
            {sessionActions}
          </div>
        )}
        {showNewSession && (
          <Tooltip>
            <TooltipTrigger
              render={(
                <AiHeaderIconButton
                  data-shortcut-action="newAiSession"
                  onClick={onNewSession}
                  aria-label={t('ai.newConversation')}
                />
              )}
            >
              <SquarePenIcon data-icon="inline-start" />
            </TooltipTrigger>
            <TooltipContent>
              <span>{t('ai.newConversation')}</span>
              {newAiSessionShortcut && (
                <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                  {newAiSessionShortcut}
                </Kbd>
              )}
            </TooltipContent>
          </Tooltip>
        )}

        {showHistory && (
          <Popover
            open={historyOpen}
            onOpenChange={(open) => {
              if (open) onHistory?.();
              else onHistoryClose?.();
            }}
          >
            <Tooltip disabled={historyOpen}>
              <TooltipTrigger
                render={(
                  <PopoverTrigger
                    render={<AiHeaderIconButton aria-label={t('ai.history')} />}
                  />
                )}
              >
                <HistoryIcon data-icon="inline-start" />
              </TooltipTrigger>
              <TooltipContent>{t('ai.history')}</TooltipContent>
            </Tooltip>
            <PopoverContent
              side="bottom"
              align="end"
              sideOffset={7}
              className="ai-session-history-popover"
            >
              <PopoverTitle className="sr-only">{t('ai.workspace.sessions.title')}</PopoverTitle>
              {historyContent}
            </PopoverContent>
          </Popover>
        )}

        {secondaryActions.length === 1 && (
          <Tooltip>
            <TooltipTrigger
              render={(
                <AiHeaderIconButton
                  data-slot={secondaryActions[0].dataSlot}
                  onClick={secondaryActions[0].onSelect}
                  aria-label={secondaryActions[0].label}
                />
              )}
            >
              {secondaryActions[0].icon}
            </TooltipTrigger>
            <TooltipContent>{secondaryActions[0].label}</TooltipContent>
          </Tooltip>
        )}

        {secondaryActions.length >= 2 && (
          <DropdownMenu open={moreMenuOpen} onOpenChange={setMoreMenuOpen}>
            <Tooltip disabled={moreMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <AiHeaderIconButton
                        data-slot="ai-session-more-actions"
                        aria-label={t('ai.workspace.header.moreActions')}
                      />
                    )}
                  />
                )}
              >
                <EllipsisIcon data-icon="inline-start" aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>{t('ai.workspace.header.moreActions')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" sideOffset={6} className="w-max min-w-44">
              {secondaryActions.map((action) => (
                <DropdownMenuItem
                  key={action.id}
                  size="sm"
                  data-slot={action.dataSlot}
                  className="[&_svg:not([class*='size-'])]:size-3.5 [&_svg]:text-muted-foreground focus:[&_svg]:text-accent-foreground"
                  onClick={action.onSelect}
                >
                  {action.icon}
                  <span>{action.label}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {extraActions}

        {onClose && (
          <Tooltip>
            <TooltipTrigger
              render={(
                <AiHeaderIconButton
                  onClick={onClose}
                  aria-label={t('ai.close')}
                />
              )}
            >
              <PanelRightCloseIcon data-icon="inline-start" />
            </TooltipTrigger>
            <TooltipContent>{t('ai.close')}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
});
