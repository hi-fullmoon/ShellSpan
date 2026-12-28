import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { PreviewCard } from '@base-ui/react/preview-card';
import {
  DndContext,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type Modifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  ArchiveIcon,
  ClockIcon,
  EllipsisVerticalIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  MessageSquareIcon,
  PinIcon,
  PlusIcon,
  RotateCwIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon,
  SquareTerminalIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from '@/components/ui/input-group';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { useDismissOnSurfaceHide, useSurfaceVisible } from '@/components/ui/surface-visibility';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/empty-state';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AiErrorNotice } from '@/components/ai/workspace/ai-error-notice';
import { AiHeaderIconButton } from '@/components/ai/workspace/ai-header-icon-button';
import type { AiSidebarBridge } from '@/components/ai/workspace/ai-workspace-controller';
import { useConnectSession } from '@/hooks/useConnectSession';
import { useI18n } from '@/hooks/useI18n';
import { useLastValue } from '@/hooks/useLastValue';
import { useToast } from '@/hooks/useToast';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { isTopLevelAiSession } from '@/lib/ai/session-list';
import { terminalLoginLabel, terminalLoginScopeKey } from '@/lib/ai/terminal-login-scope';
import { writeClipboardText } from '@/lib/clipboard';
import { invokePickLocalFolder, invokeRevealPath, isTauriRuntime } from '@/lib/ipc/tauri';
import { TrackpadSafePointerSensor } from '@/lib/trackpad-safe-pointer-sensor';
import { cn } from '@/lib/utils';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore, type TerminalSession } from '@/stores/terminalStore';
import {
  extractProjectKeyPath,
  localProjectKey,
  normalizeWorkbenchRootPath,
  parseRemoteProjectKey,
  projectHostLabel,
  resolveProjectDisplayName,
  useWorkbenchWorkspaceStore,
  workbenchWorkspaceFolderName,
  type RemoteProjectInput,
  type RemoteProjectLocation,
  type WorkspaceProjectSortBy,
  type WorkspaceSidebarViewMode,
} from '@/stores/workbenchWorkspaceStore';
import { RemoteProjectDialog } from './remote-project-dialog';

type SessionStatusFilter = 'all' | 'active' | 'archived';

const INITIAL_GROUP_SESSION_LIMIT = 5;
const GROUP_SESSION_LOAD_STEP = 15;
const INITIAL_RECENT_SESSION_LIMIT = 30;
const RECENT_SESSION_LOAD_STEP = 30;
const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });
const relativeTimeFormatterCache = new Map<string, Intl.RelativeTimeFormat>();

function getRelativeTimeFormatter(locale: string): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormatterCache.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'narrow' });
    relativeTimeFormatterCache.set(locale, formatter);
  }
  return formatter;
}

function relativeTimeLabel(timestamp: string, locale: string): string {
  const then = Date.parse(timestamp);
  if (!Number.isFinite(then)) return timestamp;
  const deltaSeconds = Math.round((then - Date.now()) / 1_000);
  const absoluteSeconds = Math.abs(deltaSeconds);
  const [value, unit]: [number, Intl.RelativeTimeFormatUnit] = absoluteSeconds < 60
    ? [deltaSeconds, 'second']
    : absoluteSeconds < 3_600
      ? [Math.round(deltaSeconds / 60), 'minute']
      : absoluteSeconds < 86_400
        ? [Math.round(deltaSeconds / 3_600), 'hour']
        : [Math.round(deltaSeconds / 86_400), 'day'];
  return getRelativeTimeFormatter(locale).format(value, unit);
}

function matchesStatusFilter(summary: AiSessionSummary, filter: SessionStatusFilter): boolean {
  if (filter === 'archived') return summary.archived;
  if (filter === 'all') return !summary.archived;
  return !summary.archived && (summary.status === 'running' || summary.status === 'waiting');
}

function countActiveSessions(sessions: readonly AiSessionSummary[]): {
  readonly waiting: number;
  readonly running: number;
} {
  let waiting = 0;
  let running = 0;
  for (const session of sessions) {
    if (session.archived) continue;
    if (session.status === 'waiting') waiting += 1;
    else if (session.status === 'running') running += 1;
  }
  return { waiting, running };
}

function latestTimestampMs(sessions: readonly AiSessionSummary[], fallbackMs = 0): number {
  let max = fallbackMs;
  for (const session of sessions) {
    const parsed = Date.parse(session.updatedAt);
    if (Number.isFinite(parsed) && parsed > max) max = parsed;
  }
  return max;
}

function formatPreviewTime(timestamp: string, locale: string): string {
  const thenMs = Date.parse(timestamp);
  if (!Number.isFinite(thenMs)) return timestamp;
  const then = new Date(thenMs);
  const now = new Date();
  const sameDay = then.getFullYear() === now.getFullYear()
    && then.getMonth() === now.getMonth()
    && then.getDate() === now.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(then);
  }
  const sameYear = then.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(locale, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(then);
}

interface SidebarNodePreviewPayload {
  readonly title: string;
  readonly locationKind: SessionSubtitleKind;
  readonly location: string;
  readonly originalLocation?: string;
  readonly updatedAt?: string;
}

type SidebarPreviewHandle = ReturnType<typeof PreviewCard.createHandle<SidebarNodePreviewPayload>>;

function matchTerminalForSession(
  summary: AiSessionSummary,
  terminals: readonly TerminalSession[],
): TerminalSession | undefined {
  if (summary.targetId?.startsWith('terminal-')) {
    const id = summary.targetId.slice('terminal-'.length);
    const direct = terminals.find((item) => item.sessionId === id);
    if (direct) return direct;
  }
  return terminals.find((item) => terminalLoginScopeKey(item) === summary.scopeKey);
}

function readableTerminalScopeLabel(scopeKey: string, localLabel: string): string {
  if (scopeKey === 'terminal-login:local') return localLabel;
  if (scopeKey.startsWith('terminal-login:')) {
    try {
      const parsed = JSON.parse(scopeKey.slice('terminal-login:'.length)) as unknown;
      if (Array.isArray(parsed) && parsed.length === 3) {
        const [username, host, port] = parsed;
        if (typeof username === 'string' && typeof host === 'string' && typeof port === 'number') {
          const formattedHost = host.includes(':') ? `[${host}]` : host;
          return `${username}@${formattedHost}:${port}`;
        }
      }
    } catch {
      // Fall through to raw scope key when malformed.
    }
  }
  if (scopeKey.startsWith('ssh:')) return scopeKey.slice(4);
  return scopeKey;
}

const SIDEBAR_MENU_LABEL_CLASS = 'px-2 py-1 text-[11px]';
const SIDEBAR_MENU_ITEM_CLASS = "px-2 py-1.5 text-xs leading-4 [&_svg:not([class*='size-'])]:size-3.5";
const SIDEBAR_MENU_RADIO_ITEM_CLASS = "px-2 py-1.5 pr-8 text-xs leading-4 [&_svg:not([class*='size-'])]:size-3.5";
const SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS = 'w-max min-w-40 max-w-(--available-width)';
const SIDEBAR_ROW_ICON_BTN_CLASS = 'inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground disabled:pointer-events-none disabled:opacity-50 dark:hover:bg-foreground/15 data-popup-open:bg-foreground/10 data-popup-open:text-foreground dark:data-popup-open:bg-foreground/15';

type SessionSubtitleKind = 'general' | 'project' | 'terminal';

function AgentWorkspaceSidebarLoading({ label }: { readonly label: string }): React.ReactNode {
  const skeletonFill = 'bg-foreground/[0.08] dark:bg-foreground/[0.12]';
  return (
    <div
      data-slot="agent-workspace-sidebar-loading"
      role="status"
      aria-label={label}
      className="flex flex-col gap-1"
    >
      <div className="flex h-7 items-center px-1.5">
        <Skeleton className={cn('h-3 w-12 rounded', skeletonFill)} />
      </div>
      {(['w-3/5', 'w-4/5', 'w-2/3'] as const).map((widthClass, index) => (
        <div key={`project-${index}`} className="flex h-7 items-center gap-1.5 px-1.5">
          <Skeleton className={cn('size-3.5 shrink-0 rounded', skeletonFill)} />
          <Skeleton className={cn('h-3.5 rounded', widthClass, skeletonFill)} />
          <Skeleton className={cn('ml-auto h-2.5 w-8 shrink-0 rounded', skeletonFill)} />
        </div>
      ))}
      <div className="mt-2 flex h-7 items-center border-t border-app-border/50 px-1.5 pt-2">
        <Skeleton className={cn('h-3 w-10 rounded', skeletonFill)} />
      </div>
      {(['w-1/2', 'w-3/4'] as const).map((widthClass, index) => (
        <div key={`terminal-${index}`} className="flex h-7 items-center gap-1.5 px-1.5">
          <Skeleton className={cn('size-3.5 shrink-0 rounded', skeletonFill)} />
          <Skeleton className={cn('h-3.5 rounded', widthClass, skeletonFill)} />
          <Skeleton className={cn('ml-auto h-2.5 w-8 shrink-0 rounded', skeletonFill)} />
        </div>
      ))}
    </div>
  );
}

interface SidebarSessionRowProps {
  readonly summary: AiSessionSummary;
  readonly selected: boolean;
  readonly busy: boolean;
  readonly locale: string;
  readonly subtitle?: string;
  readonly subtitleKind?: SessionSubtitleKind;
  readonly previewHandle: SidebarPreviewHandle;
  readonly previewPayload: SidebarNodePreviewPayload;
  readonly onClosePreview: () => void;
  readonly leadingIcon?: 'status' | 'chat' | 'pin';
  readonly indented?: boolean;
  readonly pinned?: boolean;
  readonly projectPinned?: boolean;
  readonly onOpen: () => void;
  readonly onRename: () => void;
  readonly onTogglePin?: () => void;
  readonly onTogglePinProject?: () => void;
  readonly onCopyTitle?: () => void;
  readonly onCopySessionId?: () => void;
  readonly onArchive: () => void;
  readonly onDelete: () => void;
}

function SidebarSessionRow({
  summary,
  selected,
  busy,
  locale,
  subtitle,
  subtitleKind,
  previewHandle,
  previewPayload,
  onClosePreview,
  leadingIcon = 'status',
  indented = true,
  pinned = false,
  projectPinned = false,
  onOpen,
  onRename,
  onTogglePin,
  onTogglePinProject,
  onCopyTitle,
  onCopySessionId,
  onArchive,
  onDelete,
}: SidebarSessionRowProps): React.ReactNode {
  const { t } = useI18n();
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [dropdownMenuOpen, setDropdownMenuOpen] = useState(false);
  const active = summary.status === 'running' || summary.status === 'waiting';
  const terminal = summary.status === 'completed'
    || summary.status === 'failed'
    || summary.status === 'cancelled';
  const canRename = !summary.archived && !terminal;
  const canTogglePin = Boolean(onTogglePin) && (!summary.archived || pinned);
  const canTogglePinProject = Boolean(onTogglePinProject);
  const canCopy = Boolean(onCopyTitle || onCopySessionId);
  const canArchive = !summary.archived && !active;
  const canDelete = summary.archived;
  const hasPrimaryGroup = canRename || canTogglePin || canTogglePinProject;
  const hasLifecycleGroup = canArchive || canDelete;
  const hasActions = hasPrimaryGroup || canCopy || hasLifecycleGroup;

  const mainButton = (
    <button
      type="button"
      onClick={() => {
        onClosePreview();
        onOpen();
      }}
      aria-current={selected ? 'page' : undefined}
      className={cn(
        'flex min-h-7 min-w-0 flex-1 items-center overflow-hidden text-left text-[13px] pl-1.5',
        leadingIcon === 'status' ? 'gap-0' : 'gap-1',
        subtitle ? 'py-1.5' : 'h-7 py-0',
      )}
    >
      <span className="inline-flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
        {summary.status === 'idle' && leadingIcon === 'chat' ? (
          <MessageSquareIcon
            data-slot="agent-workspace-session-icon"
            strokeWidth={2.15}
            className={cn(
              'size-3 shrink-0',
              selected ? 'text-app-tab-accent/75' : 'text-muted-foreground',
            )}
          />
        ) : summary.status === 'idle' && leadingIcon === 'pin' && pinned ? (
          <PinIcon data-slot="agent-workspace-session-pin-indicator" className="size-3 shrink-0 text-muted-foreground/70" />
        ) : (
          <span
            className="ai-session-row-status relative size-1.5 shrink-0"
            data-state={summary.status}
          />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn(!subtitle && 'agent-workspace-sidebar-text-trim', 'truncate font-normal')}>
          {summary.title}
        </span>
        {subtitle && (
          <span className="inline-flex min-w-0 items-center gap-1 text-[10px] leading-3.5 text-muted-foreground">
            {(subtitleKind === 'general' || subtitleKind === 'project') && <FolderIcon className="size-2.5 shrink-0" aria-hidden="true" />}
            {subtitleKind === 'terminal' && <SquareTerminalIcon className="size-2.5 shrink-0" aria-hidden="true" />}
            <span className="agent-workspace-sidebar-text-trim min-w-0 truncate">{subtitle}</span>
          </span>
        )}
      </span>
      <span className={cn(
        'agent-workspace-sidebar-session-time agent-workspace-sidebar-text-trim shrink-0 pr-0.5 whitespace-nowrap text-[11px] text-muted-foreground tabular-nums',
        leadingIcon === 'status' ? 'ml-2' : 'ml-1',
      )}>
        {relativeTimeLabel(summary.updatedAt, locale)}
      </span>
    </button>
  );

  const rowNode = (
    <div
      data-slot="agent-workspace-sidebar-session-row"
      data-selected={selected || undefined}
      data-pinned={pinned || undefined}
      data-menu-busy={busy || undefined}
      data-status={summary.status}
      className={cn(
        'agent-workspace-sidebar-session-row relative flex min-w-0 items-center rounded-lg pr-1 transition-colors',
        indented ? 'ml-3' : '',
        selected
          ? 'bg-app-tab-active text-app-tab-accent'
          : 'text-foreground hover:bg-accent focus-within:bg-accent has-[.agent-workspace-sidebar-session-actions_[data-popup-open]]:bg-accent data-popup-open:bg-accent',
      )}
    >
      <PreviewCard.Trigger
        handle={previewHandle}
        payload={previewPayload}
        delay={300}
        closeDelay={0}
        render={mainButton}
      />
      {hasActions && (
        <div className="agent-workspace-sidebar-session-actions flex shrink-0 items-center">
          <DropdownMenu
            open={dropdownMenuOpen}
            onOpenChange={(open) => {
              setDropdownMenuOpen(open);
              if (open) onClosePreview();
            }}
          >
            <Tooltip disabled={contextMenuOpen || dropdownMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={t('ai.workspace.sessions.actions', { title: summary.title })}
                        className={cn('agent-workspace-sidebar-session-menu', SIDEBAR_ROW_ICON_BTN_CLASS)}
                      />
                    )}
                  />
                )}
              >
                {busy ? <Spinner className="size-3" /> : <EllipsisVerticalIcon className="size-3" />}
              </TooltipTrigger>
              <TooltipContent>{t('ai.workspace.sessions.actions', { title: summary.title })}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
              {hasPrimaryGroup && (
                <DropdownMenuGroup>
                  {canRename && (
                    <DropdownMenuItem size="sm" onClick={onRename}>
                      {t('ai.workspace.sessions.rename')}
                    </DropdownMenuItem>
                  )}
                  {canTogglePin && (
                    <DropdownMenuItem size="sm" onClick={onTogglePin}>
                      {t(pinned ? 'agentWorkspace.sidebar.unpinSession' : 'agentWorkspace.sidebar.pinSession')}
                    </DropdownMenuItem>
                  )}
                  {canTogglePinProject && (
                    <DropdownMenuItem size="sm" onClick={onTogglePinProject}>
                      {t(projectPinned ? 'agentWorkspace.sidebar.unpinEntireProject' : 'agentWorkspace.sidebar.pinEntireProject')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              )}
              {hasPrimaryGroup && canCopy && <DropdownMenuSeparator inset />}
              {canCopy && (
                <DropdownMenuGroup>
                  {onCopyTitle && (
                    <DropdownMenuItem size="sm" onClick={onCopyTitle}>
                      {t('agentWorkspace.sidebar.copyTitle')}
                    </DropdownMenuItem>
                  )}
                  {onCopySessionId && (
                    <DropdownMenuItem size="sm" onClick={onCopySessionId}>
                      {t('agentWorkspace.sidebar.copySessionId')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              )}
              {(hasPrimaryGroup || canCopy) && hasLifecycleGroup && <DropdownMenuSeparator inset />}
              {hasLifecycleGroup && (
                <DropdownMenuGroup>
                  {canArchive && (
                    <DropdownMenuItem size="sm" onClick={onArchive}>
                      {t('ai.workspace.sessions.archive')}
                    </DropdownMenuItem>
                  )}
                  {canDelete && (
                    <DropdownMenuItem size="sm" variant="destructive" onClick={onDelete}>
                      {t('ai.workspace.sessions.delete')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );

  if (!hasActions) return rowNode;

  return (
    <ContextMenu
      open={contextMenuOpen}
      onOpenChange={(open) => {
        setContextMenuOpen(open);
        if (open) onClosePreview();
      }}
    >
      <ContextMenuTrigger render={rowNode} />
      <ContextMenuContent className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
        {hasPrimaryGroup && (
          <ContextMenuGroup>
            {canRename && (
              <ContextMenuItem disabled={busy} onClick={onRename}>
                {t('ai.workspace.sessions.rename')}
              </ContextMenuItem>
            )}
            {canTogglePin && (
              <ContextMenuItem disabled={busy} onClick={onTogglePin}>
                {t(pinned ? 'agentWorkspace.sidebar.unpinSession' : 'agentWorkspace.sidebar.pinSession')}
              </ContextMenuItem>
            )}
            {canTogglePinProject && (
              <ContextMenuItem disabled={busy} onClick={onTogglePinProject}>
                {t(projectPinned ? 'agentWorkspace.sidebar.unpinEntireProject' : 'agentWorkspace.sidebar.pinEntireProject')}
              </ContextMenuItem>
            )}
          </ContextMenuGroup>
        )}
        {hasPrimaryGroup && canCopy && <ContextMenuSeparator />}
        {canCopy && (
          <ContextMenuGroup>
            {onCopyTitle && (
              <ContextMenuItem onClick={onCopyTitle}>
                {t('agentWorkspace.sidebar.copyTitle')}
              </ContextMenuItem>
            )}
            {onCopySessionId && (
              <ContextMenuItem onClick={onCopySessionId}>
                {t('agentWorkspace.sidebar.copySessionId')}
              </ContextMenuItem>
            )}
          </ContextMenuGroup>
        )}
        {(hasPrimaryGroup || canCopy) && hasLifecycleGroup && <ContextMenuSeparator />}
        {hasLifecycleGroup && (
          <ContextMenuGroup>
            {canArchive && (
              <ContextMenuItem disabled={busy} onClick={onArchive}>
                {t('ai.workspace.sessions.archive')}
              </ContextMenuItem>
            )}
            {canDelete && (
              <ContextMenuItem disabled={busy} variant="destructive" onClick={onDelete}>
                {t('ai.workspace.sessions.delete')}
              </ContextMenuItem>
            )}
          </ContextMenuGroup>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function GroupLeadingIcon({
  icon,
}: {
  readonly icon: React.ReactNode;
}): React.ReactNode {
  return (
    <span
      data-slot="agent-workspace-group-leading-icon"
      className="inline-flex size-3.5 shrink-0 items-center justify-center"
      aria-hidden="true"
    >
      {icon}
    </span>
  );
}

function CollapsedActiveSessionIndicator({ label }: { readonly label: string }): React.ReactNode {
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <span
            data-slot="agent-workspace-group-active-dot"
            aria-label={label}
            className="mr-0.5 inline-flex size-3.5 shrink-0 items-center justify-center"
          />
        )}
      >
        <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function GroupActivityIndicator({
  waiting,
  running,
  waitingLabel,
  runningLabel,
}: {
  readonly waiting: number;
  readonly running: number;
  readonly waitingLabel: string;
  readonly runningLabel: string;
}): React.ReactNode {
  if (waiting === 0 && running === 0) return null;
  if (waiting > 0) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={(
            <Badge
              variant="secondary"
              size="sm"
              data-slot="agent-workspace-group-waiting-badge"
              className={cn('mr-0.5 rounded-full px-1.5 tabular-nums', BADGE_TONES.amber)}
            />
          )}
        >
          {waiting}
        </TooltipTrigger>
        <TooltipContent>{waitingLabel}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <Badge
            variant="secondary"
            size="sm"
            data-slot="agent-workspace-group-running-badge"
            className="mr-0.5 rounded-full bg-primary/10 px-1.5 text-primary tabular-nums"
          />
        )}
      >
        {running}
      </TooltipTrigger>
      <TooltipContent>{runningLabel}</TooltipContent>
    </Tooltip>
  );
}

interface ProjectGroupItem {
  readonly key: string;
  readonly locationKind: 'local' | 'remote';
  readonly path: string;
  readonly name: string;
  readonly originalName: string;
  readonly hasCustomName: boolean;
  readonly hostLabel?: string;
  readonly remoteLocation?: RemoteProjectLocation;
  readonly profileMissing?: boolean;
  readonly pinned: boolean;
  readonly collapsed: boolean;
  readonly sessions: readonly AiSessionSummary[];
  readonly waitingCount: number;
  readonly runningCount: number;
}

interface SortableProjectGroupProps {
  readonly group: ProjectGroupItem;
  readonly draggable: boolean;
  readonly hasHiddenActiveSession: boolean;
  readonly showPinIndicator?: boolean;
  readonly onClosePreview: () => void;
  readonly onToggle: () => void;
  readonly onTogglePin: () => void;
  readonly onRename: () => void;
  readonly onRemove: () => void;
  readonly onNewSession: () => void;
  readonly onCopyPath?: () => void;
  readonly onRevealPath?: () => void;
  readonly onRebind?: () => void;
  readonly children: React.ReactNode;
}

function SortableProjectGroup({
  group,
  draggable,
  hasHiddenActiveSession,
  showPinIndicator = false,
  onClosePreview,
  onToggle,
  onTogglePin,
  onRename,
  onRemove,
  onNewSession,
  onCopyPath,
  onRevealPath,
  onRebind,
  children,
}: SortableProjectGroupProps): React.ReactNode {
  const { t } = useI18n();
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [dropdownMenuOpen, setDropdownMenuOpen] = useState(false);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: group.key,
    disabled: !draggable,
  });
  const style = transform || transition
    ? { transform: CSS.Translate.toString(transform), transition }
    : undefined;
  const expanded = !group.collapsed;
  const isRemote = group.locationKind === 'remote';
  const iconToneClass = group.profileMissing ? 'text-destructive' : 'text-muted-foreground';
  const endpointTooltip = isRemote && group.remoteLocation
    ? `${group.remoteLocation.username}@${group.remoteLocation.host}:${group.remoteLocation.port}:${group.path}`
    : group.path;
  const showActiveDot = hasHiddenActiveSession && group.waitingCount === 0 && group.runningCount === 0;

  const folderRow = (
    <div
      className="agent-workspace-sidebar-folder-row relative flex h-7 min-w-0 items-center rounded-lg pr-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground has-[.agent-workspace-sidebar-folder-actions_[data-popup-open]]:bg-accent has-[.agent-workspace-sidebar-folder-actions_[data-popup-open]]:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground"
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        aria-expanded={expanded}
        {...(draggable ? { ...attributes, ...listeners } : {})}
        onClick={() => {
          onClosePreview();
          onToggle();
        }}
        className={cn(
          'flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden pl-1.5 text-left text-[13px] font-normal',
          draggable && 'touch-none select-none',
          isDragging && 'cursor-grabbing',
        )}
      >
        <GroupLeadingIcon
          icon={isRemote
            ? <ServerIcon data-slot="agent-workspace-project-folder-icon" data-state={expanded ? 'expanded' : 'collapsed'} className={cn('size-3.5 shrink-0', iconToneClass)} />
            : expanded
              ? <FolderOpenIcon data-slot="agent-workspace-project-folder-icon" data-state="expanded" className={cn('size-3.5 shrink-0', iconToneClass)} />
              : <FolderIcon data-slot="agent-workspace-project-folder-icon" data-state="collapsed" className={cn('size-3.5 shrink-0', iconToneClass)} />}
        />
        <Tooltip disabled={contextMenuOpen || dropdownMenuOpen || (!isRemote && !group.hasCustomName)}>
          <TooltipTrigger
            render={(
              <span className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden" />
            )}
          >
            <span className="agent-workspace-sidebar-text-trim min-w-0 flex-1 truncate">{group.name}</span>
            {isRemote && group.profileMissing ? (
              <Badge variant="destructive" size="sm" className="shrink-0">
                {t('agentWorkspace.sidebar.profileMissing')}
              </Badge>
            ) : isRemote && group.hostLabel ? (
              <span className="agent-workspace-sidebar-text-trim max-w-20 shrink-0 truncate text-[11px] text-muted-foreground/80">
                {group.hostLabel}
              </span>
            ) : null}
          </TooltipTrigger>
          <TooltipContent className="max-w-[min(22rem,var(--available-width))]">
            {group.hasCustomName ? (
              <div className="flex flex-col gap-0.5">
                <span>{t('agentWorkspace.sidebar.projectOriginalFolderTooltip', { folder: group.originalName })}</span>
                <span className="wrap-anywhere font-mono text-[11px] opacity-80">{endpointTooltip}</span>
              </div>
            ) : (
              endpointTooltip
            )}
          </TooltipContent>
        </Tooltip>
        {group.pinned && showPinIndicator && (
          <PinIcon className="size-3 shrink-0 text-muted-foreground/70" aria-hidden="true" />
        )}
      </button>

      {group.collapsed && (
        <span className="agent-workspace-sidebar-group-trailing shrink-0 items-center">
          <GroupActivityIndicator
            waiting={group.waitingCount}
            running={group.runningCount}
            waitingLabel={t('agentWorkspace.sidebar.waitingBadge', { count: group.waitingCount })}
            runningLabel={t('agentWorkspace.sidebar.runningBadge', { count: group.runningCount })}
          />
          {showActiveDot && (
            <CollapsedActiveSessionIndicator label={t('agentWorkspace.sidebar.activeInCollapsedGroup')} />
          )}
        </span>
      )}

      <div className="agent-workspace-sidebar-folder-actions flex shrink-0 items-center gap-0.5">
        <DropdownMenu
          open={dropdownMenuOpen}
          onOpenChange={(open) => {
            setDropdownMenuOpen(open);
            if (open) onClosePreview();
          }}
        >
          <Tooltip disabled={contextMenuOpen || dropdownMenuOpen}>
            <TooltipTrigger
              render={(
                <DropdownMenuTrigger
                  render={(
                    <button
                      type="button"
                      aria-label={t('agentWorkspace.sidebar.projectActions', { name: group.name })}
                      className={SIDEBAR_ROW_ICON_BTN_CLASS}
                    />
                  )}
                />
              )}
            >
              <EllipsisVerticalIcon className="size-3" />
            </TooltipTrigger>
            <TooltipContent>{t('agentWorkspace.sidebar.projectActions', { name: group.name })}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
            <DropdownMenuGroup>
              <DropdownMenuItem size="sm" onClick={onNewSession}>
                {t('agentWorkspace.sidebar.newSession')}
              </DropdownMenuItem>
              <DropdownMenuItem size="sm" onClick={onTogglePin}>
                {t(group.pinned ? 'agentWorkspace.sidebar.unpinProject' : 'agentWorkspace.sidebar.pinProject')}
              </DropdownMenuItem>
              <DropdownMenuItem size="sm" onClick={onRename}>
                {t('agentWorkspace.sidebar.renameProject')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
            {(onCopyPath || onRevealPath || onRebind) && (
              <>
                <DropdownMenuSeparator inset />
                <DropdownMenuGroup>
                  {onCopyPath && (
                    <DropdownMenuItem size="sm" onClick={onCopyPath}>
                      {t('agentWorkspace.sidebar.copyPath')}
                    </DropdownMenuItem>
                  )}
                  {onRevealPath && (
                    <DropdownMenuItem size="sm" onClick={onRevealPath}>
                      {t('agentWorkspace.sidebar.revealProject')}
                    </DropdownMenuItem>
                  )}
                  {onRebind && (
                    <DropdownMenuItem size="sm" onClick={onRebind}>
                      {t('agentWorkspace.sidebar.rebindProject')}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuGroup>
              </>
            )}
            <DropdownMenuSeparator inset />
            <DropdownMenuGroup>
              <DropdownMenuItem size="sm" variant="destructive" onClick={onRemove}>
                {t('agentWorkspace.sidebar.removeProject')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>

        <Tooltip disabled={contextMenuOpen}>
          <TooltipTrigger
            render={(
              <button
                type="button"
                data-slot="agent-workspace-project-new-session"
                aria-label={t('agentWorkspace.sidebar.newProjectSession', { name: group.name })}
                onClick={onNewSession}
                className={SIDEBAR_ROW_ICON_BTN_CLASS}
              />
            )}
          >
            <PlusIcon className="size-3" />
          </TooltipTrigger>
          <TooltipContent>{t('agentWorkspace.sidebar.newProjectSession', { name: group.name })}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        'flex min-w-0 flex-col',
        isDragging && 'relative z-10 rounded-lg bg-card/95 opacity-90 shadow-sm ring-1 ring-border/70',
      )}
      data-slot="agent-workspace-project-group"
      data-project-key={group.key}
      data-project-path={group.path}
      data-project-kind={group.locationKind}
      data-draggable={draggable || undefined}
      data-dragging={isDragging || undefined}
      data-has-active-session={hasHiddenActiveSession || undefined}
    >
      <ContextMenu
        open={contextMenuOpen}
        onOpenChange={(open) => {
          setContextMenuOpen(open);
          if (open) onClosePreview();
        }}
      >
        <ContextMenuTrigger render={folderRow} />
        <ContextMenuContent className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
          <ContextMenuGroup>
            <ContextMenuItem onClick={onNewSession}>
              {t('agentWorkspace.sidebar.newSession')}
            </ContextMenuItem>
            <ContextMenuItem onClick={onTogglePin}>
              {t(group.pinned ? 'agentWorkspace.sidebar.unpinProject' : 'agentWorkspace.sidebar.pinProject')}
            </ContextMenuItem>
            <ContextMenuItem onClick={onRename}>
              {t('agentWorkspace.sidebar.renameProject')}
            </ContextMenuItem>
          </ContextMenuGroup>
          {(onCopyPath || onRevealPath || onRebind) && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroup>
                {onCopyPath && (
                  <ContextMenuItem onClick={onCopyPath}>
                    {t('agentWorkspace.sidebar.copyPath')}
                  </ContextMenuItem>
                )}
                {onRevealPath && (
                  <ContextMenuItem onClick={onRevealPath}>
                    {t('agentWorkspace.sidebar.revealProject')}
                  </ContextMenuItem>
                )}
                {onRebind && (
                  <ContextMenuItem onClick={onRebind}>
                    {t('agentWorkspace.sidebar.rebindProject')}
                  </ContextMenuItem>
                )}
              </ContextMenuGroup>
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuGroup>
            <ContextMenuItem variant="destructive" onClick={onRemove}>
              {t('agentWorkspace.sidebar.removeProject')}
            </ContextMenuItem>
          </ContextMenuGroup>
        </ContextMenuContent>
      </ContextMenu>

      {children}
    </div>
  );
}

interface TerminalGroupItem {
  readonly kind: 'live' | 'offline';
  readonly key: string;
  readonly scopeKey: string | null;
  readonly terminalId: string | null;
  readonly label: string;
  readonly detail: string;
  readonly sessions: readonly AiSessionSummary[];
  readonly waitingCount: number;
  readonly runningCount: number;
}

interface SortableTerminalGroupProps {
  readonly group: TerminalGroupItem;
  readonly draggable: boolean;
  readonly collapsed: boolean;
  readonly hasHiddenActiveSession: boolean;
  readonly isRecovering: boolean;
  readonly recoverLabel: string;
  readonly onClosePreview: () => void;
  readonly onToggle: () => void;
  readonly onNewSession?: () => void;
  readonly onOpenInPane?: () => void;
  readonly onAddToProjects?: () => void;
  readonly onRecover?: () => void;
  readonly onCopyEndpoint: () => void;
  readonly onHideOffline?: () => void;
  readonly children: React.ReactNode;
}

function SortableTerminalGroup({
  group,
  draggable,
  collapsed,
  hasHiddenActiveSession,
  isRecovering,
  recoverLabel,
  onClosePreview,
  onToggle,
  onNewSession,
  onOpenInPane,
  onAddToProjects,
  onRecover,
  onCopyEndpoint,
  onHideOffline,
  children,
}: SortableTerminalGroupProps): React.ReactNode {
  const { t } = useI18n();
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [dropdownMenuOpen, setDropdownMenuOpen] = useState(false);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: group.key,
    disabled: !draggable,
  });
  const style = transform || transition
    ? { transform: CSS.Translate.toString(transform), transition }
    : undefined;
  const isOffline = group.kind === 'offline';
  const iconTone = isOffline ? 'text-muted-foreground/60' : 'text-muted-foreground';
  const showActiveDot = hasHiddenActiveSession && group.waitingCount === 0 && group.runningCount === 0;
  const terminalActionsLabel = t('agentWorkspace.sidebar.terminalActions', { name: group.label });

  const terminalRow = (
    <div
      className={cn(
        'agent-workspace-sidebar-folder-row relative flex h-7 min-w-0 items-center rounded-lg pr-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground has-[.agent-workspace-sidebar-folder-actions_[data-popup-open]]:bg-accent has-[.agent-workspace-sidebar-folder-actions_[data-popup-open]]:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground',
        isOffline && 'text-muted-foreground/75 hover:text-muted-foreground',
      )}
    >
      <button
        ref={setActivatorNodeRef}
        type="button"
        aria-expanded={!collapsed}
        {...(draggable ? { ...attributes, ...listeners } : {})}
        onClick={() => {
          onClosePreview();
          onToggle();
        }}
        className={cn(
          'flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden pl-1.5 text-left text-[13px] font-normal',
          draggable && 'touch-none select-none',
          isDragging && 'cursor-grabbing',
        )}
      >
        <GroupLeadingIcon
          icon={<SquareTerminalIcon className={cn('size-3.5 shrink-0', iconTone)} />}
        />
        <span className="agent-workspace-sidebar-text-trim min-w-0 flex-1 truncate">{group.label}</span>
        {isOffline && (
          <span className="agent-workspace-sidebar-group-trailing shrink-0 items-center">
            <Badge
              variant="secondary"
              size="sm"
              className="mr-0.5 text-muted-foreground"
            >
              {t('agentWorkspace.sidebar.offline')}
            </Badge>
          </span>
        )}
      </button>

      {collapsed && (
        <span className="agent-workspace-sidebar-group-trailing shrink-0 items-center">
          <GroupActivityIndicator
            waiting={group.waitingCount}
            running={group.runningCount}
            waitingLabel={t('agentWorkspace.sidebar.waitingBadge', { count: group.waitingCount })}
            runningLabel={t('agentWorkspace.sidebar.runningBadge', { count: group.runningCount })}
          />
          {showActiveDot && (
            <CollapsedActiveSessionIndicator label={t('agentWorkspace.sidebar.activeInCollapsedGroup')} />
          )}
        </span>
      )}

      {group.terminalId ? (
        <div className="agent-workspace-sidebar-folder-actions flex shrink-0 items-center gap-0.5">
          <DropdownMenu
            open={dropdownMenuOpen}
            onOpenChange={(open) => {
              setDropdownMenuOpen(open);
              if (open) onClosePreview();
            }}
          >
            <Tooltip disabled={contextMenuOpen || dropdownMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <button
                        type="button"
                        data-slot="agent-workspace-terminal-actions"
                        aria-label={terminalActionsLabel}
                        className={SIDEBAR_ROW_ICON_BTN_CLASS}
                      />
                    )}
                  />
                )}
              >
                <EllipsisVerticalIcon className="size-3" />
              </TooltipTrigger>
              <TooltipContent>{terminalActionsLabel}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
              <DropdownMenuGroup>
                {onNewSession && (
                  <DropdownMenuItem size="sm" onClick={onNewSession}>
                    {t('agentWorkspace.sidebar.newSession')}
                  </DropdownMenuItem>
                )}
                {onOpenInPane && (
                  <DropdownMenuItem size="sm" onClick={onOpenInPane}>
                    {t('agentWorkspace.sidebar.openTerminalInPane')}
                  </DropdownMenuItem>
                )}
                {onAddToProjects && (
                  <DropdownMenuItem size="sm" onClick={onAddToProjects}>
                    {t('agentWorkspace.sidebar.pinCurrentDirToProjects')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              <DropdownMenuSeparator inset />
              <DropdownMenuGroup>
                <DropdownMenuItem size="sm" onClick={onCopyEndpoint}>
                  {t('agentWorkspace.sidebar.copyEndpoint')}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          {onNewSession && (
            <Tooltip disabled={contextMenuOpen}>
              <TooltipTrigger
                render={(
                  <button
                    type="button"
                    data-slot="agent-workspace-terminal-new-session"
                    aria-label={t('agentWorkspace.sidebar.newTerminalSession', { name: group.label })}
                    onClick={onNewSession}
                    className={SIDEBAR_ROW_ICON_BTN_CLASS}
                  />
                )}
              >
                <PlusIcon className="size-3" />
              </TooltipTrigger>
              <TooltipContent>
                {t('agentWorkspace.sidebar.newTerminalSession', { name: group.label })}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      ) : group.scopeKey ? (
        <div className="agent-workspace-sidebar-folder-actions flex shrink-0 items-center gap-0.5">
          <DropdownMenu
            open={dropdownMenuOpen}
            onOpenChange={(open) => {
              setDropdownMenuOpen(open);
              if (open) onClosePreview();
            }}
          >
            <Tooltip disabled={contextMenuOpen || dropdownMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <button
                        type="button"
                        data-slot="agent-workspace-terminal-actions"
                        aria-label={terminalActionsLabel}
                        className={SIDEBAR_ROW_ICON_BTN_CLASS}
                      />
                    )}
                  />
                )}
              >
                <EllipsisVerticalIcon className="size-3" />
              </TooltipTrigger>
              <TooltipContent>{terminalActionsLabel}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
              <DropdownMenuGroup>
                {onRecover && (
                  <DropdownMenuItem size="sm" disabled={isRecovering} onClick={onRecover}>
                    {recoverLabel}
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              <DropdownMenuSeparator inset />
              <DropdownMenuGroup>
                <DropdownMenuItem size="sm" onClick={onCopyEndpoint}>
                  {t('agentWorkspace.sidebar.copyEndpoint')}
                </DropdownMenuItem>
              </DropdownMenuGroup>
              {onHideOffline && (
                <>
                  <DropdownMenuSeparator inset />
                  <DropdownMenuGroup>
                    <DropdownMenuItem size="sm" onClick={onHideOffline}>
                      {t('agentWorkspace.sidebar.hideOfflineTerminal')}
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {onRecover && (
            <Tooltip disabled={contextMenuOpen}>
              <TooltipTrigger
                render={(
                  <button
                    type="button"
                    data-slot="agent-workspace-terminal-reconnect"
                    disabled={isRecovering}
                    aria-busy={isRecovering || undefined}
                    aria-label={recoverLabel}
                    onClick={onRecover}
                    className={SIDEBAR_ROW_ICON_BTN_CLASS}
                  />
                )}
              >
                {isRecovering
                  ? <Spinner className="size-3" aria-hidden="true" />
                  : <RotateCwIcon className="size-3" aria-hidden="true" />}
              </TooltipTrigger>
              <TooltipContent>{recoverLabel}</TooltipContent>
            </Tooltip>
          )}
        </div>
      ) : null}
    </div>
  );

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={cn(
        'flex min-w-0 flex-col',
        isDragging && 'relative z-10 rounded-lg bg-card/95 opacity-90 shadow-sm ring-1 ring-border/70',
      )}
      data-slot="agent-workspace-terminal-group"
      data-terminal-id={group.terminalId ?? undefined}
      data-terminal-scope={group.scopeKey ?? undefined}
      data-terminal-offline={isOffline || undefined}
      data-draggable={draggable || undefined}
      data-dragging={isDragging || undefined}
      data-recovering={isRecovering || undefined}
      data-has-active-session={hasHiddenActiveSession || undefined}
    >
      {(group.terminalId || group.scopeKey) ? (
        <ContextMenu
          open={contextMenuOpen}
          onOpenChange={(open) => {
            setContextMenuOpen(open);
            if (open) onClosePreview();
          }}
        >
          <ContextMenuTrigger render={terminalRow} />
          <ContextMenuContent className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
            {group.terminalId ? (
              <>
                <ContextMenuGroup>
                  {onNewSession && (
                    <ContextMenuItem onClick={onNewSession}>
                      {t('agentWorkspace.sidebar.newSession')}
                    </ContextMenuItem>
                  )}
                  {onOpenInPane && (
                    <ContextMenuItem onClick={onOpenInPane}>
                      {t('agentWorkspace.sidebar.openTerminalInPane')}
                    </ContextMenuItem>
                  )}
                  {onAddToProjects && (
                    <ContextMenuItem onClick={onAddToProjects}>
                      {t('agentWorkspace.sidebar.pinCurrentDirToProjects')}
                    </ContextMenuItem>
                  )}
                </ContextMenuGroup>
                <ContextMenuSeparator />
                <ContextMenuGroup>
                  <ContextMenuItem onClick={onCopyEndpoint}>
                    {t('agentWorkspace.sidebar.copyEndpoint')}
                  </ContextMenuItem>
                </ContextMenuGroup>
              </>
            ) : (
              <>
                <ContextMenuGroup>
                  {onRecover && (
                    <ContextMenuItem disabled={isRecovering} onClick={onRecover}>
                      {recoverLabel}
                    </ContextMenuItem>
                  )}
                </ContextMenuGroup>
                <ContextMenuSeparator />
                <ContextMenuGroup>
                  <ContextMenuItem onClick={onCopyEndpoint}>
                    {t('agentWorkspace.sidebar.copyEndpoint')}
                  </ContextMenuItem>
                </ContextMenuGroup>
                {onHideOffline && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuGroup>
                      <ContextMenuItem onClick={onHideOffline}>
                        {t('agentWorkspace.sidebar.hideOfflineTerminal')}
                      </ContextMenuItem>
                    </ContextMenuGroup>
                  </>
                )}
              </>
            )}
          </ContextMenuContent>
        </ContextMenu>
      ) : terminalRow}

      {children}
    </div>
  );
}

export interface AgentWorkspaceSidebarProps {
  readonly projectBridge: AiSidebarBridge | null;
  readonly terminalBridge: AiSidebarBridge | null;
  /** Optional override for picking a local folder (primarily for tests). */
  readonly onPickFolder?: () => Promise<string | null>;
}

interface PendingSessionAction {
  readonly lane: 'project' | 'terminal';
  readonly summary: AiSessionSummary;
}

export function AgentWorkspaceSidebar({
  projectBridge,
  terminalBridge,
  onPickFolder,
}: AgentWorkspaceSidebarProps): React.ReactNode {
  const { locale, t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const renameInputId = useId();
  const projectRenameInputId = useId();
  const generalRenameInputId = useId();
  const sidebarAsideRef = useRef<HTMLElement>(null);
  const sidebarScrollViewportRef = useRef<HTMLDivElement>(null);
  const savedSidebarScrollTopRef = useRef(0);

  const activeLane = useAgentWorkspaceStore((state) => state.activeLane);
  const agentWorkspaceTargetId = useAgentWorkspaceStore((state) => state.targetSessionId);

  const selectedProjectKey = useWorkbenchWorkspaceStore((state) => state.selectedProjectKey);
  const projects = useWorkbenchWorkspaceStore((state) => state.projects);
  const hiddenAutoRoots = useWorkbenchWorkspaceStore((state) => state.hiddenAutoRoots);
  const pinnedSessionIds = useWorkbenchWorkspaceStore((state) => state.pinnedSessionIds);
  const viewMode = useWorkbenchWorkspaceStore((state) => state.viewMode);
  const sortBy = useWorkbenchWorkspaceStore((state) => state.sortBy);
  const customGeneralGroupName = useWorkbenchWorkspaceStore((state) => state.generalGroupName);
  const generalCollapsed = useWorkbenchWorkspaceStore((state) => state.generalCollapsed);
  const collapsedTerminalKeys = useWorkbenchWorkspaceStore((state) => state.collapsedTerminalKeys);
  const hiddenOfflineTerminalScopes = useWorkbenchWorkspaceStore((state) => state.hiddenOfflineTerminalScopes);
  const terminalOrder = useWorkbenchWorkspaceStore((state) => state.terminalOrder);
  const addProject = useWorkbenchWorkspaceStore((state) => state.addProject);
  const addRemoteProject = useWorkbenchWorkspaceStore((state) => state.addRemoteProject);
  const rebindProject = useWorkbenchWorkspaceStore((state) => state.rebindProject);
  const renameProjectByKey = useWorkbenchWorkspaceStore((state) => state.renameProjectByKey);
  const removeProjectByKey = useWorkbenchWorkspaceStore((state) => state.removeProjectByKey);
  const togglePinProjectByKey = useWorkbenchWorkspaceStore((state) => state.togglePinProjectByKey);
  const togglePinSession = useWorkbenchWorkspaceStore((state) => state.togglePinSession);
  const unpinSession = useWorkbenchWorkspaceStore((state) => state.unpinSession);
  const toggleCollapseProjectByKey = useWorkbenchWorkspaceStore((state) => state.toggleCollapseProjectByKey);
  const setProjectCollapsed = useWorkbenchWorkspaceStore((state) => state.setProjectCollapsed);
  const setProjectCollapsedByKey = useWorkbenchWorkspaceStore((state) => state.setProjectCollapsedByKey);
  const setViewMode = useWorkbenchWorkspaceStore((state) => state.setViewMode);
  const setSortBy = useWorkbenchWorkspaceStore((state) => state.setSortBy);
  const setGeneralGroupName = useWorkbenchWorkspaceStore((state) => state.setGeneralGroupName);
  const setGeneralCollapsed = useWorkbenchWorkspaceStore((state) => state.setGeneralCollapsed);
  const toggleGeneralCollapsed = useWorkbenchWorkspaceStore((state) => state.toggleGeneralCollapsed);
  const setTerminalCollapsed = useWorkbenchWorkspaceStore((state) => state.setTerminalCollapsed);
  const toggleTerminalCollapsed = useWorkbenchWorkspaceStore((state) => state.toggleTerminalCollapsed);
  const hideOfflineTerminalScope = useWorkbenchWorkspaceStore((state) => state.hideOfflineTerminalScope);
  const unhideOfflineTerminalScope = useWorkbenchWorkspaceStore((state) => state.unhideOfflineTerminalScope);
  const reorderProjects = useWorkbenchWorkspaceStore((state) => state.reorderProjects);
  const reorderTerminals = useWorkbenchWorkspaceStore((state) => state.reorderTerminals);

  const projectSensors = useSensors(
    useSensor(TrackpadSafePointerSensor, { activationConstraint: { distance: 5 } }),
  );

  const terminals = useTerminalStore((state) => state.sessions);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<SessionStatusFilter>('all');
  const [explicitGeneralDraft, setExplicitGeneralDraft] = useState(false);
  const [generalRenameOpen, setGeneralRenameOpen] = useState(false);
  const [generalRenameValue, setGeneralRenameValue] = useState('');
  const [generalMenuOpen, setGeneralMenuOpen] = useState(false);
  const [openContextMenuKey, setOpenContextMenuKey] = useState<string | null>(null);
  const [filteredCollapsedGroups, setFilteredCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set());
  const [terminalKeyOrder, setTerminalKeyOrder] = useState<readonly string[]>([]);
  const [previewHandle] = useState<SidebarPreviewHandle>(() => PreviewCard.createHandle<SidebarNodePreviewPayload>());
  const previewActionsRef = useRef<PreviewCard.Root.Actions | null>(null);
  const surfaceVisible = useSurfaceVisible();
  const previewDismiss = useDismissOnSurfaceHide({ actionsRef: previewActionsRef });
  const closeNodePreview = (): void => {
    previewActionsRef.current?.close();
  };
  const [expandedLimits, setExpandedLimits] = useState<Readonly<Record<string, number>>>({});
  const [recentLimit, setRecentLimit] = useState(INITIAL_RECENT_SESSION_LIMIT);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [addProjectMenuOpen, setAddProjectMenuOpen] = useState(false);
  const [remoteProjectDialog, setRemoteProjectDialog] = useState<{
    readonly mode: 'add' | 'rebind';
    readonly rebindKey?: string;
    readonly initialProfileId?: string | null;
    readonly initialPath?: string | null;
  } | null>(null);

  const [archiveTarget, setArchiveTarget] = useState<PendingSessionAction | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<PendingSessionAction | null>(null);
  const [renameProjectTarget, setRenameProjectTarget] = useState<{
    readonly key: string;
    readonly name: string;
    readonly originalName: string;
    readonly path: string;
    readonly endpoint: string;
    readonly remoteLocation?: RemoteProjectLocation;
  } | null>(null);
  const [projectRenameValue, setProjectRenameValue] = useState('');
  const [removeProjectTarget, setRemoveProjectTarget] = useState<{
    readonly key: string;
    readonly name: string;
    readonly path: string;
    readonly hasCustomName: boolean;
  } | null>(null);
  const lastArchiveTarget = useLastValue(archiveTarget);
  const lastDeleteTarget = useLastValue(deleteTarget);
  const lastRenameProjectTarget = useLastValue(renameProjectTarget);
  const lastRemoveProjectTarget = useLastValue(removeProjectTarget);
  const { connect, openLocal } = useConnectSession();
  const profiles = useProfileStore((state) => state.profiles);
  const [pendingOfflineRecovery, setPendingOfflineRecovery] = useState<{
    readonly groupKey: string;
    readonly scopeKey: string;
    readonly attemptId: string | null;
    readonly settled: boolean;
    readonly knownSessionIds: ReadonlySet<string>;
  } | null>(null);
  const [renameTarget, setRenameTarget] = useState<PendingSessionAction | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [submittedTitle, setSubmittedTitle] = useState<string | null>(null);

  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  const isFilteringGroups = normalizedQuery.length > 0 || statusFilter !== 'all';
  const folderPickerAvailable = Boolean(onPickFolder) || isTauriRuntime();
  const generalGroupLabel = customGeneralGroupName ?? t('agentWorkspace.sidebar.general');

  useEffect(() => {
    setFilteredCollapsedGroups((prev) => (prev.size === 0 ? prev : new Set()));
  }, [normalizedQuery, statusFilter]);

  const toggleFilteredGroupCollapse = (groupKey: string): void => {
    setFilteredCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  };

  useEffect(() => {
    const viewport = sidebarScrollViewportRef.current;
    if (!viewport) return undefined;
    const onScroll = (): void => {
      previewActionsRef.current?.close();
      if (viewport.clientHeight > 0) {
        savedSidebarScrollTopRef.current = viewport.scrollTop;
      }
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      let wasHidden = viewport.clientHeight === 0;
      observer = new ResizeObserver(() => {
        const isHidden = viewport.clientHeight === 0;
        if (wasHidden && !isHidden && savedSidebarScrollTopRef.current > 0) {
          viewport.scrollTop = savedSidebarScrollTopRef.current;
        }
        wasHidden = isHidden;
      });
      observer.observe(viewport);
    }
    return () => {
      viewport.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, []);

  const projectSessions = projectBridge?.sessions ?? [];
  const terminalSessions = terminalBridge?.sessions ?? [];
  const activeProjectSessionId = activeLane === 'project' ? (projectBridge?.activeSessionId ?? null) : null;
  const activeTerminalSessionId = activeLane === 'terminal' ? (terminalBridge?.activeSessionId ?? null) : null;

  const topLevelProjectSessions = useMemo(
    () => projectSessions.filter((summary) => (
      isTopLevelAiSession(summary, projectSessions)
      && matchesStatusFilter(summary, statusFilter)
    )),
    [projectSessions, statusFilter],
  );

  const generalHasActiveSessions = useMemo(
    () => topLevelProjectSessions.some((summary) => !normalizeWorkbenchRootPath(summary.workspaceRoot)),
    [topLevelProjectSessions],
  );

  useEffect(() => {
    if (activeLane !== 'project' || selectedProjectKey !== null || generalHasActiveSessions) {
      setExplicitGeneralDraft(false);
    }
  }, [activeLane, generalHasActiveSessions, selectedProjectKey]);

  const topLevelTerminalSessions = useMemo(
    () => terminalSessions.filter((summary) => (
      isTopLevelAiSession(summary, terminalSessions)
      && matchesStatusFilter(summary, statusFilter)
    )),
    [statusFilter, terminalSessions],
  );

  const pinnedSessionIdSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);

  // Build unified project groups from explicit workspace projects (local + remote) + discovered session roots.
  const projectGroups = useMemo(() => {
    const byKey = new Map<string, AiSessionSummary[]>();
    const general: AiSessionSummary[] = [];
    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));

    for (const summary of topLevelProjectSessions) {
      const normalizedRoot = normalizeWorkbenchRootPath(summary.workspaceRoot);
      const groupKey = summary.projectKey?.trim()
        || (normalizedRoot ? localProjectKey(normalizedRoot) : null);
      if (!groupKey) {
        general.push(summary);
        continue;
      }
      const list = byKey.get(groupKey);
      if (list) list.push(summary);
      else byKey.set(groupKey, [summary]);
    }

    const entryMap = new Map(projects.map((entry) => [entry.key, entry]));
    const hiddenSet = new Set(hiddenAutoRoots);
    const allKeys = new Set<string>(projects.map((entry) => entry.key));
    for (const key of byKey.keys()) {
      const rawLocalPath = key.startsWith('local:') ? normalizeWorkbenchRootPath(key.slice('local:'.length)) : null;
      if (!hiddenSet.has(key) && (!rawLocalPath || !hiddenSet.has(rawLocalPath))) {
        allKeys.add(key);
      }
    }

    const groups: Array<ProjectGroupItem & { readonly addedAt: number; readonly allSessionsCount: number; readonly hasActiveSession: boolean; readonly latestActivityMs: number; readonly visible: boolean }> = [...allKeys].map((key) => {
      const entry = entryMap.get(key);
      const isRemote = entry?.location?.kind === 'remote' || key.startsWith('remote:');
      const path = entry?.path ?? extractProjectKeyPath(key);
      const parsedRemoteKey = !entry && isRemote ? parseRemoteProjectKey(key) : null;
      const discoveredProfile = parsedRemoteKey ? profileById.get(parsedRemoteKey.scope) : undefined;
      const remoteLocation: RemoteProjectLocation | undefined = entry?.location?.kind === 'remote'
        ? entry.location
        : discoveredProfile
          ? {
              kind: 'remote',
              profileId: discoveredProfile.id,
              path,
              host: discoveredProfile.host,
              port: discoveredProfile.port,
              username: discoveredProfile.username,
              ...(discoveredProfile.name?.trim() ? { alias: discoveredProfile.name.trim() } : {}),
            }
          : undefined;
      const locationKind: 'local' | 'remote' = isRemote ? 'remote' : 'local';
      const originalName = workbenchWorkspaceFolderName(path);
      const customName = entry?.displayName?.trim();
      const hasCustomName = Boolean(customName && customName !== originalName);
      const name = hasCustomName && customName ? customName : originalName;
      const matchingProfile = remoteLocation ? profileById.get(remoteLocation.profileId) : undefined;
      const profileMissing = Boolean(
        isRemote && (
          !remoteLocation
          || !matchingProfile
          || matchingProfile.host !== remoteLocation.host
          || matchingProfile.port !== remoteLocation.port
          || matchingProfile.username !== remoteLocation.username
        ),
      );
      const hostLabel = remoteLocation ? projectHostLabel(remoteLocation) : undefined;
      const sessions = byKey.get(key) ?? [];
      const activity = countActiveSessions(sessions);
      const hasActiveSession = sessions.some((session) => session.id === activeProjectSessionId);
      const matchesProjectQuery = normalizedQuery.length === 0
        || name.toLocaleLowerCase(locale).includes(normalizedQuery)
        || originalName.toLocaleLowerCase(locale).includes(normalizedQuery)
        || path.toLocaleLowerCase(locale).includes(normalizedQuery)
        || (hostLabel ? hostLabel.toLocaleLowerCase(locale).includes(normalizedQuery) : false)
        || (remoteLocation ? remoteLocation.host.toLocaleLowerCase(locale).includes(normalizedQuery) : false);
      const filteredSessions = normalizedQuery.length === 0 || matchesProjectQuery
        ? sessions
        : sessions.filter((session) => session.title.toLocaleLowerCase(locale).includes(normalizedQuery));
      const visible = statusFilter !== 'all'
        ? filteredSessions.length > 0
        : normalizedQuery.length === 0 || matchesProjectQuery || filteredSessions.length > 0;
      const collapsed = isFilteringGroups
        ? filteredCollapsedGroups.has(`project:${key}`)
        : entry?.collapsed ?? false;
      return {
        key,
        locationKind,
        path,
        name,
        originalName,
        hasCustomName,
        ...(hostLabel ? { hostLabel } : {}),
        ...(remoteLocation ? { remoteLocation } : {}),
        ...(profileMissing ? { profileMissing: true } : {}),
        pinned: entry?.pinned ?? false,
        collapsed,
        addedAt: entry?.addedAt ?? 0,
        sessions: filteredSessions,
        allSessionsCount: sessions.length,
        waitingCount: activity.waiting,
        runningCount: activity.running,
        hasActiveSession,
        latestActivityMs: latestTimestampMs(sessions, entry?.addedAt ?? 0),
        visible,
      };
    }).filter((group) => group.visible);

    const entryIndexMap = new Map(projects.map((entry, index) => [entry.key, index]));
    groups.sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (sortBy === 'manual') {
        const leftIdx = entryIndexMap.get(left.key) ?? Number.MAX_SAFE_INTEGER;
        const rightIdx = entryIndexMap.get(right.key) ?? Number.MAX_SAFE_INTEGER;
        if (leftIdx !== rightIdx) return leftIdx - rightIdx;
      }
      if (sortBy === 'name') {
        return left.name.localeCompare(right.name, locale)
          || (left.hostLabel ?? '').localeCompare(right.hostLabel ?? '', locale);
      }
      return right.latestActivityMs - left.latestActivityMs
        || left.name.localeCompare(right.name, locale);
    });

    const generalQueryMatch = normalizedQuery.length === 0
      || generalGroupLabel.toLocaleLowerCase(locale).includes(normalizedQuery);
    const filteredGeneral = normalizedQuery.length === 0 || generalQueryMatch
      ? general
      : general.filter((session) => session.title.toLocaleLowerCase(locale).includes(normalizedQuery));
    const unpinnedGeneral = filteredGeneral.filter((session) => !pinnedSessionIdSet.has(session.id));
    const generalActivity = countActiveSessions(unpinnedGeneral);
    const generalVisible = statusFilter !== 'all'
      ? unpinnedGeneral.length > 0
      : normalizedQuery.length > 0
        ? unpinnedGeneral.length > 0 || (general.some((session) => !pinnedSessionIdSet.has(session.id)) && generalQueryMatch)
        : unpinnedGeneral.length > 0 || (explicitGeneralDraft && activeLane === 'project' && selectedProjectKey === null);

    return {
      general: {
        sessions: filteredGeneral,
        waitingCount: generalActivity.waiting,
        runningCount: generalActivity.running,
        visible: generalVisible,
      },
      projects: groups,
    };
  }, [
    activeLane,
    activeProjectSessionId,
    explicitGeneralDraft,
    filteredCollapsedGroups,
    generalGroupLabel,
    hiddenAutoRoots,
    isFilteringGroups,
    locale,
    normalizedQuery,
    pinnedSessionIdSet,
    profiles,
    projects,
    selectedProjectKey,
    sortBy,
    statusFilter,
    topLevelProjectSessions,
  ]);

  const collapsedTerminalKeySet = useMemo(
    () => new Set(collapsedTerminalKeys),
    [collapsedTerminalKeys],
  );
  const hiddenOfflineScopeSet = useMemo(
    () => new Set(hiddenOfflineTerminalScopes),
    [hiddenOfflineTerminalScopes],
  );

  // Build terminal groups: all connected terminals + any offline terminal scope with existing sessions.
  const terminalGroups = useMemo(() => {
    const liveBySessionId = new Map<string, {
      readonly terminal: TerminalSession;
      readonly sessions: AiSessionSummary[];
    }>();
    const connected = terminals.filter((item) => item.status === 'connected' && !item.ptyInfo?.sandboxBinding);
    for (const terminal of connected) {
      liveBySessionId.set(terminal.sessionId, { terminal, sessions: [] });
    }

    const orphanByScope = new Map<string, {
      readonly key: string;
      readonly label: string;
      readonly sessions: AiSessionSummary[];
    }>();

    for (const summary of topLevelTerminalSessions) {
      const matched = matchTerminalForSession(summary, connected);
      if (matched) {
        liveBySessionId.get(matched.sessionId)?.sessions.push(summary);
      } else {
        const key = summary.scopeKey;
        const existing = orphanByScope.get(key);
        if (existing) {
          existing.sessions.push(summary);
        } else {
          const readable = readableTerminalScopeLabel(key, t('ai.workspace.localTarget'));
          orphanByScope.set(key, {
            key,
            label: summary.targetLabel || readable,
            sessions: [summary],
          });
        }
      }
    }

    const liveGroups = [...liveBySessionId.values()].map(({ terminal, sessions }) => {
      const detail = terminal.host === 'local' && terminal.port === 0
        ? t('ai.workspace.localTarget')
        : terminalLoginLabel(terminal) ?? terminal.host;
      const matchesQuery = normalizedQuery.length === 0
        || terminal.title.toLocaleLowerCase(locale).includes(normalizedQuery)
        || detail.toLocaleLowerCase(locale).includes(normalizedQuery);
      const filteredSessions = normalizedQuery.length === 0 || matchesQuery
        ? sessions
        : sessions.filter((session) => session.title.toLocaleLowerCase(locale).includes(normalizedQuery));
      const activity = countActiveSessions(sessions);
      return {
        kind: 'live' as const,
        key: `live:${terminal.sessionId}`,
        scopeKey: terminalLoginScopeKey(terminal),
        terminalId: terminal.sessionId,
        label: terminal.title,
        detail,
        sessions: filteredSessions,
        waitingCount: activity.waiting,
        runningCount: activity.running,
        visible: statusFilter !== 'all'
          ? filteredSessions.length > 0
          : normalizedQuery.length === 0 || matchesQuery || filteredSessions.length > 0,
      };
    }).filter((group) => group.visible);

    const orphanGroups = [...orphanByScope.values()].map((entry) => {
      const readableDetail = readableTerminalScopeLabel(entry.key, t('ai.workspace.localTarget'));
      const matchesQuery = normalizedQuery.length === 0
        || entry.label.toLocaleLowerCase(locale).includes(normalizedQuery)
        || readableDetail.toLocaleLowerCase(locale).includes(normalizedQuery);
      const filteredSessions = normalizedQuery.length === 0 || matchesQuery
        ? entry.sessions
        : entry.sessions.filter((session) => session.title.toLocaleLowerCase(locale).includes(normalizedQuery));
      const activity = countActiveSessions(entry.sessions);
      const hiddenByUser = normalizedQuery.length === 0
        && statusFilter === 'all'
        && hiddenOfflineScopeSet.has(entry.key);
      return {
        kind: 'offline' as const,
        key: `offline:${entry.key}`,
        scopeKey: entry.key,
        terminalId: null,
        label: entry.label,
        detail: readableDetail,
        sessions: filteredSessions,
        waitingCount: activity.waiting,
        runningCount: activity.running,
        visible: !hiddenByUser && filteredSessions.length > 0,
      };
    }).filter((group) => group.visible);

    const combined = [...liveGroups, ...orphanGroups];
    if (terminalOrder.length > 0 || terminalKeyOrder.length > 0) {
      const scopeIndexMap = new Map(terminalOrder.map((scope, index) => [scope, index]));
      const keyIndexMap = new Map(terminalKeyOrder.map((key, index) => [key, index]));
      combined.sort((left, right) => {
        const leftKeyIdx = keyIndexMap.get(left.key);
        const rightKeyIdx = keyIndexMap.get(right.key);
        if (leftKeyIdx !== undefined && rightKeyIdx !== undefined && leftKeyIdx !== rightKeyIdx) {
          return leftKeyIdx - rightKeyIdx;
        }
        const leftScopeIdx = left.scopeKey
          ? (scopeIndexMap.get(left.scopeKey) ?? Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;
        const rightScopeIdx = right.scopeKey
          ? (scopeIndexMap.get(right.scopeKey) ?? Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;
        if (leftScopeIdx !== rightScopeIdx) return leftScopeIdx - rightScopeIdx;
        return 0;
      });
    }
    return combined;
  }, [
    hiddenOfflineScopeSet,
    locale,
    normalizedQuery,
    statusFilter,
    t,
    terminalKeyOrder,
    terminalOrder,
    terminals,
    topLevelTerminalSessions,
  ]);

  const recentFlatSessions = useMemo(() => {
    const items: Array<{
      readonly lane: 'project' | 'terminal';
      readonly subtitleKind: SessionSubtitleKind;
      readonly summary: AiSessionSummary;
      readonly subtitle: string;
      readonly originalLocation?: string;
    }> = [];
    const entryByKey = new Map(projects.map((entry) => [entry.key, entry]));
    for (const summary of topLevelProjectSessions) {
      const normalizedRoot = normalizeWorkbenchRootPath(summary.workspaceRoot);
      const groupKey = summary.projectKey?.trim()
        || (normalizedRoot ? localProjectKey(normalizedRoot) : null);
      const subtitle = groupKey
        ? resolveProjectDisplayName(projects, groupKey)
        : generalGroupLabel;
      const rawProjectPath = groupKey
        ? (entryByKey.get(groupKey)?.path
          ?? normalizedRoot
          ?? extractProjectKeyPath(groupKey))
        : null;
      const originalFolderName = rawProjectPath ? workbenchWorkspaceFolderName(rawProjectPath) : '';
      const originalLocation = originalFolderName && originalFolderName !== subtitle
        ? originalFolderName
        : undefined;
      const subtitleKind: SessionSubtitleKind = groupKey ? 'project' : 'general';
      if (
        normalizedQuery.length === 0
        || summary.title.toLocaleLowerCase(locale).includes(normalizedQuery)
        || subtitle.toLocaleLowerCase(locale).includes(normalizedQuery)
        || (originalFolderName && originalFolderName.toLocaleLowerCase(locale).includes(normalizedQuery))
        || (summary.workspaceRoot?.toLocaleLowerCase(locale).includes(normalizedQuery) ?? false)
      ) {
        items.push({ lane: 'project', subtitleKind, summary, subtitle, ...(originalLocation ? { originalLocation } : {}) });
      }
    }
    for (const summary of topLevelTerminalSessions) {
      const subtitle = summary.targetLabel || readableTerminalScopeLabel(summary.scopeKey, t('ai.workspace.localTarget'));
      if (
        normalizedQuery.length === 0
        || summary.title.toLocaleLowerCase(locale).includes(normalizedQuery)
        || subtitle.toLocaleLowerCase(locale).includes(normalizedQuery)
      ) {
        items.push({ lane: 'terminal', subtitleKind: 'terminal', summary, subtitle });
      }
    }
    items.sort((left, right) => {
      const leftPinnedIndex = pinnedSessionIds.indexOf(left.summary.id);
      const rightPinnedIndex = pinnedSessionIds.indexOf(right.summary.id);
      const leftPinned = leftPinnedIndex !== -1;
      const rightPinned = rightPinnedIndex !== -1;
      if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
      if (leftPinned && rightPinned) return leftPinnedIndex - rightPinnedIndex;
      return (
        right.summary.updatedAt.localeCompare(left.summary.updatedAt)
        || right.summary.id.localeCompare(left.summary.id)
      );
    });
    return items;
  }, [generalGroupLabel, locale, normalizedQuery, pinnedSessionIds, projects, t, topLevelProjectSessions, topLevelTerminalSessions]);

  const pinnedProjectKeySet = useMemo(
    () => new Set(projects.filter((entry) => entry.pinned).map((entry) => entry.key)),
    [projects],
  );
  const pinnedProjects = useMemo(
    () => projectGroups.projects.filter((group) => group.pinned),
    [projectGroups.projects],
  );
  const unpinnedProjects = useMemo(
    () => projectGroups.projects.filter((group) => !group.pinned),
    [projectGroups.projects],
  );
  const pinnedSessions = useMemo(() => {
    if (pinnedSessionIds.length === 0) return [];
    const byId = new Map(recentFlatSessions.map((item) => [item.summary.id, item] as const));
    const ordered: typeof recentFlatSessions = [];
    for (const id of pinnedSessionIds) {
      const match = byId.get(id);
      if (match) ordered.push(match);
    }
    return ordered;
  }, [pinnedSessionIds, recentFlatSessions]);
  const canRevealProjectLocally = isTauriRuntime();

  const handleCopyText = (text: string, doneMessage: string): void => {
    void writeClipboardText(text)
      .then(() => showSuccess(doneMessage))
      .catch(() => undefined);
  };

  const activeRenameBridge = renameTarget?.lane === 'terminal' ? terminalBridge : projectBridge;
  const activeRenamingId = activeRenameBridge?.renamingId ?? null;
  const activeRenameError = submittedTitle !== null ? (activeRenameBridge?.renameError ?? null) : null;

  useEffect(() => {
    if (!renameTarget || !submittedTitle || activeRenamingId !== null) return;
    if (activeRenameError) return;
    const list = renameTarget.lane === 'terminal' ? terminalSessions : projectSessions;
    const committed = list.find((summary) => summary.id === renameTarget.summary.id);
    if (committed?.title === submittedTitle) {
      setRenameTarget(null);
      setSubmittedTitle(null);
    } else if (committed && committed.revision !== renameTarget.summary.revision) {
      setRenameTarget({ ...renameTarget, summary: committed });
    }
  }, [activeRenameError, activeRenamingId, projectSessions, renameTarget, submittedTitle, terminalSessions]);

  const handleAddProject = async (): Promise<void> => {
    if (pickingFolder || !folderPickerAvailable) return;
    setPickingFolder(true);
    try {
      const picked = onPickFolder
        ? await onPickFolder()
        : isTauriRuntime()
          ? (await invokePickLocalFolder(t('ai.workbench.workspace.pickTitle')))[0] ?? null
          : null;
      if (!picked) return;
      addProject(picked);
      setProjectCollapsed(picked, false);
      useAgentWorkspaceStore.getState().enterForProject(picked);
      projectBridge?.newSession();
    } catch (error: unknown) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setPickingFolder(false);
    }
  };

  const handleNewGeneralSession = (): void => {
    setExplicitGeneralDraft(true);
    setGeneralCollapsed(false);
    useAgentWorkspaceStore.getState().enterForProject(null);
    projectBridge?.newSession();
  };

  const handleOpenGeneralRename = (): void => {
    setGeneralRenameValue(customGeneralGroupName ?? generalGroupLabel);
    setGeneralRenameOpen(true);
  };

  const handleSaveGeneralRename = (): void => {
    setGeneralGroupName(generalRenameValue);
    setGeneralRenameOpen(false);
  };

  const ensureRemoteEntryMaterialized = (
    key: string,
    remoteLocation?: RemoteProjectLocation,
  ): void => {
    if (!remoteLocation) return;
    if (useWorkbenchWorkspaceStore.getState().projects.some((item) => item.key === key)) return;
    addRemoteProject(remoteLocation);
  };

  const handleOpenProjectRename = (group: ProjectGroupItem, endpoint: string): void => {
    setRenameProjectTarget({
      key: group.key,
      name: group.name,
      originalName: group.originalName,
      path: group.path,
      endpoint,
      ...(group.remoteLocation ? { remoteLocation: group.remoteLocation } : {}),
    });
    setProjectRenameValue(group.hasCustomName ? group.name : '');
  };

  const handleSaveProjectRename = (): void => {
    if (renameProjectTarget) {
      ensureRemoteEntryMaterialized(renameProjectTarget.key, renameProjectTarget.remoteLocation);
      renameProjectByKey(renameProjectTarget.key, projectRenameValue);
    }
    setRenameProjectTarget(null);
  };

  const handleNewProjectSession = (group: ProjectGroupItem): void => {
    if (group.locationKind === 'remote' && !group.remoteLocation) {
      setRemoteProjectDialog({
        mode: 'rebind',
        rebindKey: group.key,
        initialProfileId: null,
        initialPath: group.path,
      });
      return;
    }
    ensureRemoteEntryMaterialized(group.key, group.remoteLocation);
    setExplicitGeneralDraft(false);
    setProjectCollapsedByKey(group.key, false);
    useAgentWorkspaceStore.getState().enterForProjectEntry(group.key);
    projectBridge?.newSession();
  };

  const handleConfirmRemoteProject = (input: RemoteProjectInput): void => {
    if (remoteProjectDialog?.mode === 'rebind' && remoteProjectDialog.rebindKey) {
      const nextKey = rebindProject(remoteProjectDialog.rebindKey, input) ?? addRemoteProject(input);
      if (nextKey) {
        showSuccess(t('agentWorkspace.remoteProject.rebound', {
          name: `${workbenchWorkspaceFolderName(input.path)} · ${input.alias ?? input.host}`,
        }));
      }
      setRemoteProjectDialog(null);
      return;
    }
    const key = addRemoteProject(input);
    if (key) {
      setProjectCollapsedByKey(key, false);
      useAgentWorkspaceStore.getState().enterForProjectEntry(key);
      projectBridge?.newSession();
      showSuccess(t('agentWorkspace.remoteProject.addedToProjects', {
        name: `${workbenchWorkspaceFolderName(input.path)} · ${input.alias ?? input.host}`,
      }));
    }
    setRemoteProjectDialog(null);
  };

  const handleAddTerminalDirToProjects = (terminalId: string): void => {
    const terminal = terminals.find((item) => item.sessionId === terminalId);
    if (!terminal) return;
    const isLocal = terminal.host === 'local' && terminal.port === 0;
    const cwd = normalizeWorkbenchRootPath(terminal.currentDirectory);
    if (isLocal) {
      if (cwd) {
        addProject(cwd);
        setProjectCollapsed(cwd, false);
        useAgentWorkspaceStore.getState().enterForProject(cwd);
        projectBridge?.newSession();
        showSuccess(t('agentWorkspace.remoteProject.addedToProjects', {
          name: workbenchWorkspaceFolderName(cwd),
        }));
      } else {
        void handleAddProject();
      }
      return;
    }
    if (terminal.profileId && cwd) {
      const profile = profiles.find((item) => item.id === terminal.profileId);
      const alias = profile?.name?.trim();
      const key = addRemoteProject({
        profileId: terminal.profileId,
        path: cwd,
        host: terminal.host,
        port: terminal.port,
        username: terminal.username,
        ...(alias ? { alias } : {}),
      });
      if (key) {
        setProjectCollapsedByKey(key, false);
        useAgentWorkspaceStore.getState().enterForProjectEntry(key);
        projectBridge?.newSession();
        showSuccess(t('agentWorkspace.remoteProject.addedToProjects', {
          name: `${workbenchWorkspaceFolderName(cwd)} · ${alias || terminal.host}`,
        }));
      }
      return;
    }
    setRemoteProjectDialog({
      mode: 'add',
      initialProfileId: terminal.profileId ?? null,
      initialPath: cwd ?? '/',
    });
  };

  const handleOpenProjectSession = (summary: AiSessionSummary): void => {
    setExplicitGeneralDraft(false);
    const agentWorkspace = useAgentWorkspaceStore.getState();
    if (activeLane === 'project' && summary.id === activeProjectSessionId) {
      if (agentWorkspace.rightPaneMaximized) agentWorkspace.setRightPaneMaximized(false);
      return;
    }
    if (!agentWorkspace.enabled) {
      agentWorkspace.enterForProject(undefined, summary.id);
    } else if (agentWorkspace.activeLane !== 'project') {
      agentWorkspace.setActiveLane('project');
    } else if (agentWorkspace.rightPaneMaximized) {
      agentWorkspace.setRightPaneMaximized(false);
    }
    projectBridge?.openSession(summary);
  };

  const handleNewTerminalSession = (terminalId: string): void => {
    setTerminalCollapsed(`live:${terminalId}`, false);
    useAgentWorkspaceStore.getState().enterForTerminal(terminalId);
    terminalBridge?.newSession();
  };

  const handleOpenTerminalInPane = (terminalId: string): void => {
    useAgentWorkspaceStore.getState().activateTerminalTab(terminalId);
  };

  const handleHideOfflineTerminal = (scopeKey: string, label: string): void => {
    hideOfflineTerminalScope(scopeKey);
    showSuccess(t('agentWorkspace.sidebar.hideOfflineTerminalDone', { name: label }));
  };

  const handleOpenTerminalSession = (summary: AiSessionSummary, terminalId: string | null): void => {
    const agentWorkspace = useAgentWorkspaceStore.getState();
    if (activeLane === 'terminal' && summary.id === activeTerminalSessionId && agentWorkspaceTargetId === terminalId) {
      if (agentWorkspace.rightPaneMaximized) agentWorkspace.setRightPaneMaximized(false);
      if (terminalId) agentWorkspace.activateTerminalTab(terminalId);
      return;
    }
    if (!agentWorkspace.enabled || agentWorkspace.activeLane !== 'terminal' || agentWorkspace.targetSessionId !== terminalId) {
      agentWorkspace.enterForTerminal(terminalId, summary.id);
    } else {
      if (agentWorkspace.rightPaneMaximized) agentWorkspace.setRightPaneMaximized(false);
      if (terminalId) agentWorkspace.activateTerminalTab(terminalId);
    }
    terminalBridge?.openSession(summary);
  };

  useEffect(() => {
    if (!pendingOfflineRecovery) return;
    const candidate = (pendingOfflineRecovery.attemptId
      ? terminals.find(
          (item) => (
            item.sessionId === pendingOfflineRecovery.attemptId
            || item.replacesSessionId === pendingOfflineRecovery.attemptId
          ) && !item.ptyInfo?.sandboxBinding,
        )
      : undefined)
      ?? terminals.find(
        (item) => !pendingOfflineRecovery.knownSessionIds.has(item.sessionId)
          && !item.ptyInfo?.sandboxBinding
          && terminalLoginScopeKey(item) === pendingOfflineRecovery.scopeKey,
      );
    if (candidate) {
      if (candidate.status === 'connected') {
        const targetScopeKey = pendingOfflineRecovery.scopeKey;
        unhideOfflineTerminalScope(targetScopeKey);
        setPendingOfflineRecovery(null);
        const agentWorkspace = useAgentWorkspaceStore.getState();
        const activeSummary = activeTerminalSessionId
          ? terminalSessions.find((item) => item.id === activeTerminalSessionId)
          : undefined;
        if (
          agentWorkspace.enabled
          && agentWorkspace.activeLane === 'terminal'
          && (!activeSummary || activeSummary.scopeKey === targetScopeKey)
          && (!agentWorkspace.targetSessionId
            || !terminals.some((item) => item.sessionId === agentWorkspace.targetSessionId && item.status === 'connected' && !item.ptyInfo?.sandboxBinding)
            || activeSummary?.scopeKey === targetScopeKey)
        ) {
          agentWorkspace.alignTargetForSession(candidate.sessionId);
        }
        return;
      }
      if (candidate.status === 'error' || candidate.status === 'disconnected') {
        setPendingOfflineRecovery(null);
      }
      return;
    }
    if (pendingOfflineRecovery.settled) {
      setPendingOfflineRecovery(null);
    }
  }, [activeTerminalSessionId, pendingOfflineRecovery, terminalSessions, terminals, unhideOfflineTerminalScope]);

  const activeVisibleSessionKey = activeLane === 'project'
    ? (activeProjectSessionId ? `project:${activeProjectSessionId}` : null)
    : (activeTerminalSessionId ? `terminal:${activeTerminalSessionId}` : null);

  useEffect(() => {
    if (!activeVisibleSessionKey) return;
    const activeRow = sidebarAsideRef.current?.querySelector<HTMLElement>(
      '[data-slot="agent-workspace-sidebar-session-row"][data-selected="true"]',
    );
    activeRow?.scrollIntoView?.({ block: 'nearest' });
  }, [activeVisibleSessionKey]);

  const handleRecoverOfflineTerminal = (groupKey: string, scopeKey: string): void => {
    if (pendingOfflineRecovery?.groupKey === groupKey) return;
    if (scopeKey === 'terminal-login:local') {
      const knownSessionIds = new Set(useTerminalStore.getState().sessions.map((item) => item.sessionId));
      setPendingOfflineRecovery({
        groupKey,
        scopeKey,
        attemptId: null,
        settled: false,
        knownSessionIds,
      });
      void openLocal(undefined, {
        onAttemptStarted: (attemptId) => {
          setPendingOfflineRecovery((current) => (
            current && current.groupKey === groupKey ? { ...current, attemptId } : current
          ));
        },
      }).finally(() => {
        setPendingOfflineRecovery((current) => (
          current && current.groupKey === groupKey ? { ...current, settled: true } : current
        ));
      });
      return;
    }
    const matchedProfile = profiles.find((candidate) => terminalLoginScopeKey(candidate) === scopeKey);
    if (matchedProfile) {
      const knownSessionIds = new Set(useTerminalStore.getState().sessions.map((item) => item.sessionId));
      setPendingOfflineRecovery({
        groupKey,
        scopeKey,
        attemptId: null,
        settled: false,
        knownSessionIds,
      });
      void connect(matchedProfile, {
        onAttemptStarted: (attemptId) => {
          setPendingOfflineRecovery((current) => (
            current && current.groupKey === groupKey ? { ...current, attemptId } : current
          ));
        },
      }).finally(() => {
        setPendingOfflineRecovery((current) => (
          current && current.groupKey === groupKey ? { ...current, settled: true } : current
        ));
      });
      return;
    }
    document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', {
      detail: { mode: 'open' },
    }));
  };

  const handleRefreshAll = (): void => {
    projectBridge?.refreshSessions();
    terminalBridge?.refreshSessions();
  };

  const canDragProjects = normalizedQuery.length === 0 && statusFilter === 'all' && projectGroups.projects.length > 1;
  const projectSortableIds = useMemo(
    () => projectGroups.projects.map((group) => group.key),
    [projectGroups.projects],
  );
  const canDragTerminals = normalizedQuery.length === 0 && statusFilter === 'all' && terminalGroups.length > 1;
  const terminalSortableIds = useMemo(
    () => terminalGroups.map((group) => group.key),
    [terminalGroups],
  );

  const handleProjectDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = projectGroups.projects.findIndex((group) => group.key === active.id);
    const newIndex = projectGroups.projects.findIndex((group) => group.key === over.id);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    const activeGroup = projectGroups.projects[oldIndex];
    const overGroup = projectGroups.projects[newIndex];
    const moved = arrayMove(projectGroups.projects, oldIndex, newIndex);
    const pinOverrides = activeGroup.pinned !== overGroup.pinned
      ? { [activeGroup.key]: overGroup.pinned }
      : undefined;
    reorderProjects(moved.map((group) => group.key), pinOverrides);
  };

  const handleTerminalDragEnd = (event: DragEndEvent): void => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = terminalGroups.findIndex((group) => group.key === active.id);
    const newIndex = terminalGroups.findIndex((group) => group.key === over.id);
    if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) return;
    const moved = arrayMove(terminalGroups, oldIndex, newIndex);
    setTerminalKeyOrder(moved.map((group) => group.key));
    reorderTerminals(moved.map((group) => group.scopeKey).filter((scope): scope is string => Boolean(scope)));
  };

  const isLoading = Boolean(projectBridge?.loading || terminalBridge?.loading);
  const sidebarError = projectBridge?.error || terminalBridge?.error || null;
  const projectReady = projectBridge !== null && (projectBridge.sessionsLoaded ?? !projectBridge.loading);
  const terminalReady = terminalBridge !== null && (terminalBridge.sessionsLoaded ?? !terminalBridge.loading);
  const showInitialSkeleton = !sidebarError && (!projectReady || !terminalReady);
  const hasActiveStatusFilter = statusFilter !== 'all';
  const activeFilterText = statusFilter === 'active'
    ? t('ai.workspace.sessions.filter.running')
    : statusFilter === 'archived'
      ? t('ai.workspace.sessions.filter.archived')
      : '';
  const showPinnedSection = pinnedProjects.length > 0 || pinnedSessions.length > 0;
  const showProjectsSection = projectGroups.general.visible
    || unpinnedProjects.length > 0
    || (!normalizedQuery && !hasActiveStatusFilter);
  const hasAnyGroupedMatch = showPinnedSection
    || projectGroups.general.visible
    || unpinnedProjects.length > 0
    || terminalGroups.length > 0;
  const isGroupedFilteredEmpty = (normalizedQuery.length > 0 || hasActiveStatusFilter) && !hasAnyGroupedMatch;
  const resetGroupLimit = (groupKey: string): void => {
    setExpandedLimits((prev) => {
      if (!(groupKey in prev)) return prev;
      const next = { ...prev };
      delete next[groupKey];
      return next;
    });
  };

  const hasHiddenActiveInGroup = (
    sessions: readonly AiSessionSummary[],
    activeSessionId: string | null,
    collapsed: boolean,
  ): boolean => {
    if (!collapsed || !activeSessionId) return false;
    return sessions.some((summary) => (
      summary.id === activeSessionId && !pinnedSessionIdSet.has(summary.id)
    ));
  };

  const renderGroupSessions = (
    groupKey: string,
    rawSessions: readonly AiSessionSummary[],
    lane: 'project' | 'terminal',
    locationKind: SessionSubtitleKind,
    locationLabel: string,
    terminalId: string | null = null,
    originalLocation?: string,
  ): React.ReactNode => {
    const sessions = pinnedSessionIdSet.size > 0
      ? rawSessions.filter((summary) => !pinnedSessionIdSet.has(summary.id))
      : rawSessions;
    if (sessions.length === 0) return null;
    const visibleLimit = normalizedQuery.length > 0
      ? sessions.length
      : (expandedLimits[groupKey] ?? INITIAL_GROUP_SESSION_LIMIT);
    const activeSessionId = lane === 'project' ? activeProjectSessionId : activeTerminalSessionId;
    const baseShown = sessions.slice(0, visibleLimit);
    const activeOutOfSlice = activeSessionId
      && !baseShown.some((summary) => summary.id === activeSessionId)
      ? sessions.find((summary) => summary.id === activeSessionId)
      : undefined;
    const shown = activeOutOfSlice ? [...baseShown, activeOutOfSlice] : baseShown;
    const hiddenSessions = activeOutOfSlice
      ? sessions.slice(visibleLimit).filter((summary) => summary.id !== activeOutOfSlice.id)
      : sessions.slice(visibleLimit);
    const hiddenCount = hiddenSessions.length;
    const hiddenActivity = hiddenCount > 0 ? countActiveSessions(hiddenSessions) : { waiting: 0, running: 0 };
    const canShowLess = normalizedQuery.length === 0
      && visibleLimit > INITIAL_GROUP_SESSION_LIMIT
      && sessions.length > INITIAL_GROUP_SESSION_LIMIT;
    const bridge = lane === 'terminal' ? terminalBridge : projectBridge;

    return (
      <div className="mt-0.5 flex min-w-0 flex-col gap-0.5">
        {shown.map((summary) => {
          const normalizedWorkspaceRoot = lane === 'project'
            ? normalizeWorkbenchRootPath(summary.workspaceRoot)
            : null;
          const summaryProjectKey = lane === 'project'
            ? (summary.projectKey?.trim() || (normalizedWorkspaceRoot ? localProjectKey(normalizedWorkspaceRoot) : null))
            : null;
          return (
            <SidebarSessionRow
              key={`${lane}:${summary.id}`}
              summary={summary}
              previewHandle={previewHandle}
              previewPayload={{
                title: summary.title,
                locationKind,
                location: locationLabel,
                ...(originalLocation ? { originalLocation } : {}),
                updatedAt: summary.updatedAt,
              }}
              onClosePreview={closeNodePreview}
              selected={summary.id === activeSessionId}
              busy={Boolean(
                bridge?.archivingId === summary.id
                || bridge?.deletingId === summary.id
                || bridge?.renamingId === summary.id,
              )}
              locale={locale}
              pinned={pinnedSessionIdSet.has(summary.id)}
              projectPinned={summaryProjectKey ? pinnedProjectKeySet.has(summaryProjectKey) : false}
              onOpen={() => (
                lane === 'project'
                  ? handleOpenProjectSession(summary)
                  : handleOpenTerminalSession(summary, terminalId)
              )}
              onRename={() => {
                setRenameTarget({ lane, summary });
                setRenameValue(summary.title);
                setSubmittedTitle(null);
              }}
              onTogglePin={() => togglePinSession(summary.id)}
              onTogglePinProject={summaryProjectKey ? () => togglePinProjectByKey(summaryProjectKey) : undefined}
              onCopyTitle={() => handleCopyText(summary.title, t('agentWorkspace.sidebar.copyTitleDone'))}
              onCopySessionId={() => handleCopyText(summary.id, t('agentWorkspace.sidebar.copySessionIdDone'))}
              onArchive={() => setArchiveTarget({ lane, summary })}
              onDelete={() => setDeleteTarget({ lane, summary })}
            />
          );
        })}
        {(hiddenCount > 0 || canShowLess) && (
          <div
            data-slot="agent-workspace-sidebar-group-overflow"
            className="ml-3 flex h-7 min-w-0 items-center gap-1 pr-1"
          >
            {hiddenCount > 0 ? (
              <>
                <button
                  type="button"
                  data-slot="agent-workspace-sidebar-show-more"
                  onClick={() => setExpandedLimits((prev) => ({
                    ...prev,
                    [groupKey]: Math.min(
                      sessions.length,
                      (prev[groupKey] ?? INITIAL_GROUP_SESSION_LIMIT) + GROUP_SESSION_LOAD_STEP,
                    ),
                  }))}
                  className="flex h-full min-w-0 flex-1 items-center rounded-lg pr-2 pl-5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <span className="min-w-0 truncate">
                    {t('agentWorkspace.sidebar.showMoreSessions', { count: hiddenCount })}
                  </span>
                </button>
                <GroupActivityIndicator
                  waiting={hiddenActivity.waiting}
                  running={hiddenActivity.running}
                  waitingLabel={t('agentWorkspace.sidebar.waitingBadge', { count: hiddenActivity.waiting })}
                  runningLabel={t('agentWorkspace.sidebar.runningBadge', { count: hiddenActivity.running })}
                />
              </>
            ) : (
              <button
                type="button"
                data-slot="agent-workspace-sidebar-show-less"
                onClick={() => resetGroupLimit(groupKey)}
                className="flex h-full min-w-0 flex-1 items-center rounded-lg pr-2 pl-5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span className="min-w-0 truncate">
                  {t('agentWorkspace.sidebar.showLessSessions')}
                </span>
              </button>
            )}
            {hiddenCount > 0 && canShowLess && (
              <button
                type="button"
                data-slot="agent-workspace-sidebar-show-less"
                onClick={() => resetGroupLimit(groupKey)}
                className="inline-flex h-6 shrink-0 items-center rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              >
                {t('agentWorkspace.sidebar.showLessSessions')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      ref={sidebarAsideRef}
      data-slot="agent-workspace-sidebar"
      aria-label={t('agentWorkspace.sidebar.title')}
      className="ai-panel-shell flex h-full min-h-0 min-w-0 flex-col bg-muted/35 text-foreground"
    >
      <header className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-app-border/50 px-2">
        <InputGroup
          variant="transparent"
          className="ai-session-search agent-workspace-sidebar-search h-7 min-w-0 flex-1 rounded-lg has-[>[data-align=inline-start]]:[&>input]:pl-1"
        >
          <InputGroupAddon className="py-0 pr-0 pl-2">
            <SearchIcon
              className="size-3.5 text-muted-foreground/75 transition-colors group-focus-within/input-group:text-muted-foreground"
              aria-hidden="true"
            />
          </InputGroupAddon>
          <InputGroupInput
            className="agent-workspace-sidebar-search-input h-full min-w-0 py-0 pr-2 pl-1 text-xs placeholder:text-muted-foreground/70"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape' && query.length > 0) {
                event.preventDefault();
                setQuery('');
              }
            }}
            aria-label={t('agentWorkspace.sidebar.searchPlaceholder')}
            placeholder={t('agentWorkspace.sidebar.searchPlaceholder')}
          />
          {query.length > 0 && (
            <InputGroupAddon align="inline-end" className="py-0 pr-1 pl-0">
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <button
                      type="button"
                      data-slot="agent-workspace-sidebar-search-clear"
                      aria-label={t('agentWorkspace.sidebar.clearSearch')}
                      onClick={() => setQuery('')}
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                    />
                  )}
                >
                  <XIcon className="size-3" />
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('agentWorkspace.sidebar.clearSearch')}</TooltipContent>
              </Tooltip>
            </InputGroupAddon>
          )}
        </InputGroup>

        <div className="flex shrink-0 items-center gap-0.5">
          <DropdownMenu open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
            <Tooltip disabled={filterMenuOpen}>
              <TooltipTrigger
                render={(
                  <DropdownMenuTrigger
                    render={(
                      <AiHeaderIconButton
                        type="button"
                        data-slot="agent-workspace-sidebar-filter"
                        data-filter-active={hasActiveStatusFilter || undefined}
                        aria-label={t('agentWorkspace.sidebar.viewOptions')}
                        className={cn(
                          hasActiveStatusFilter && 'relative text-primary hover:text-primary data-popup-open:text-primary',
                        )}
                      />
                    )}
                  />
                )}
              >
                <SlidersHorizontalIcon data-icon="inline-start" />
                {hasActiveStatusFilter && (
                  <span
                    data-slot="agent-workspace-sidebar-filter-dot"
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1 right-1 size-1.5 rounded-full bg-primary"
                  />
                )}
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('agentWorkspace.sidebar.viewOptions')}</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
              <DropdownMenuGroup>
                <DropdownMenuLabel className={SIDEBAR_MENU_LABEL_CLASS}>
                  {t('agentWorkspace.sidebar.viewModeLabel')}
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={viewMode}
                  onValueChange={(value) => setViewMode(value as WorkspaceSidebarViewMode)}
                >
                  <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="grouped" closeOnClick>
                    {t('agentWorkspace.sidebar.viewMode.grouped')}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="recent" closeOnClick>
                    {t('agentWorkspace.sidebar.viewMode.recent')}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
              <DropdownMenuSeparator inset className="my-1" />
              <DropdownMenuGroup>
                <DropdownMenuLabel className={SIDEBAR_MENU_LABEL_CLASS}>
                  {t('ai.workspace.sessions.filter')}
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={statusFilter}
                  onValueChange={(value) => setStatusFilter(value as SessionStatusFilter)}
                >
                  <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="all" closeOnClick>
                    {t('ai.workspace.sessions.filter.all')}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="active" closeOnClick>
                    {t('ai.workspace.sessions.filter.running')}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="archived" closeOnClick>
                    {t('ai.workspace.sessions.filter.archived')}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
              {viewMode === 'grouped' && (
                <>
                  <DropdownMenuSeparator inset className="my-1" />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel className={SIDEBAR_MENU_LABEL_CLASS}>
                      {t('agentWorkspace.sidebar.sortLabel')}
                    </DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={sortBy}
                      onValueChange={(value) => setSortBy(value as WorkspaceProjectSortBy)}
                    >
                      <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="manual" closeOnClick>
                        {t('agentWorkspace.sidebar.sort.manual')}
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="recent" closeOnClick>
                        {t('agentWorkspace.sidebar.sort.recent')}
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem className={SIDEBAR_MENU_RADIO_ITEM_CLASS} value="name" closeOnClick>
                        {t('agentWorkspace.sidebar.sort.name')}
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </>
              )}
              <DropdownMenuSeparator inset className="my-1" />
              <DropdownMenuGroup>
                <DropdownMenuItem
                  className={SIDEBAR_MENU_ITEM_CLASS}
                  disabled={isLoading}
                  onClick={handleRefreshAll}
                >
                  {isLoading ? <Spinner className="size-3.5" /> : null}
                  {t('common.refresh')}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      {hasActiveStatusFilter && (
        <div className="shrink-0 px-2 pt-1.5">
          <div
            data-slot="agent-workspace-sidebar-active-filter"
            className="flex items-center justify-between gap-1 rounded-md bg-primary/8 px-2 py-1 text-[11px] text-foreground"
          >
            <span className="truncate font-medium">
              {t('agentWorkspace.sidebar.activeFilterLabel', { filter: activeFilterText })}
            </span>
            <button
              type="button"
              onClick={() => setStatusFilter('all')}
              className="shrink-0 rounded px-1 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
            >
              {t('agentWorkspace.sidebar.clearFilter')}
            </button>
          </div>
        </div>
      )}

      {sidebarError && (
        <AiErrorNotice
          title={t('ai.workspace.recovery.title')}
          className="mx-2 mt-1.5 w-auto shrink-0"
        >
          {sidebarError}
        </AiErrorNotice>
      )}

      <ScrollArea className="ai-session-browser-scroll min-h-0 min-w-0 flex-1" viewportRef={sidebarScrollViewportRef}>
        <ScrollAreaContent className="flex min-h-full flex-col gap-1 px-2 pt-2 pb-3 group-data-[has-overflow-y]/scroll-area:pr-4" style={{ minWidth: 0 }}>
          {showInitialSkeleton ? (
            <AgentWorkspaceSidebarLoading label={t('common.loading')} />
          ) : viewMode === 'recent' ? (
            <div className="flex min-w-0 flex-col gap-0.5" data-slot="agent-workspace-sidebar-recent-list">
              {recentFlatSessions.length === 0 ? (
                <p className="px-2 py-6 text-center text-xs text-muted-foreground">
                  {normalizedQuery
                    ? t('common.noSearchResults')
                    : hasActiveStatusFilter
                      ? t('agentWorkspace.sidebar.emptyFiltered')
                      : t('ai.workspace.sessions.emptyTitle')}
                </p>
              ) : (() => {
                const effectiveRecentLimit = normalizedQuery.length > 0
                  ? recentFlatSessions.length
                  : recentLimit;
                const baseRecent = recentFlatSessions.slice(0, effectiveRecentLimit);
                const activeRecentOutOfSlice = recentFlatSessions.slice(effectiveRecentLimit).find((item) => (
                  item.lane === 'project'
                    ? item.summary.id === activeProjectSessionId
                    : item.summary.id === activeTerminalSessionId
                ));
                const shownRecent = activeRecentOutOfSlice ? [...baseRecent, activeRecentOutOfSlice] : baseRecent;
                const hiddenRecentCount = recentFlatSessions.length - shownRecent.length;
                const canShowLessRecent = normalizedQuery.length === 0
                  && effectiveRecentLimit > INITIAL_RECENT_SESSION_LIMIT
                  && recentFlatSessions.length > INITIAL_RECENT_SESSION_LIMIT;
                return (
                  <>
                    {shownRecent.map(({ lane, subtitleKind, summary, subtitle, originalLocation }) => {
                      const bridge = lane === 'terminal' ? terminalBridge : projectBridge;
                      const matchedTerminal = lane === 'terminal'
                        ? matchTerminalForSession(summary, terminals.filter((item) => item.status === 'connected' && !item.ptyInfo?.sandboxBinding))
                        : undefined;
                      const normalizedWorkspaceRoot = lane === 'project'
                        ? normalizeWorkbenchRootPath(summary.workspaceRoot)
                        : null;
                      const summaryProjectKey = lane === 'project'
                        ? (summary.projectKey?.trim() || (normalizedWorkspaceRoot ? localProjectKey(normalizedWorkspaceRoot) : null))
                        : null;
                      return (
                        <SidebarSessionRow
                          key={`${lane}:${summary.id}`}
                          summary={summary}
                          subtitle={subtitle}
                          subtitleKind={subtitleKind}
                          previewHandle={previewHandle}
                          previewPayload={{
                            title: summary.title,
                            locationKind: subtitleKind,
                            location: subtitle,
                            ...(originalLocation ? { originalLocation } : {}),
                            updatedAt: summary.updatedAt,
                          }}
                          onClosePreview={closeNodePreview}
                          leadingIcon="pin"
                          indented={false}
                          pinned={pinnedSessionIdSet.has(summary.id)}
                          projectPinned={summaryProjectKey ? pinnedProjectKeySet.has(summaryProjectKey) : false}
                          selected={lane === 'project'
                            ? summary.id === activeProjectSessionId
                            : summary.id === activeTerminalSessionId}
                          busy={Boolean(
                            bridge?.archivingId === summary.id
                            || bridge?.deletingId === summary.id
                            || bridge?.renamingId === summary.id,
                          )}
                          locale={locale}
                          onOpen={() => (
                            lane === 'project'
                              ? handleOpenProjectSession(summary)
                              : handleOpenTerminalSession(summary, matchedTerminal?.sessionId ?? null)
                          )}
                          onRename={() => {
                            setRenameTarget({ lane, summary });
                            setRenameValue(summary.title);
                            setSubmittedTitle(null);
                          }}
                          onTogglePin={() => togglePinSession(summary.id)}
                          onTogglePinProject={summaryProjectKey ? () => togglePinProjectByKey(summaryProjectKey) : undefined}
                          onCopyTitle={() => handleCopyText(summary.title, t('agentWorkspace.sidebar.copyTitleDone'))}
                          onCopySessionId={() => handleCopyText(summary.id, t('agentWorkspace.sidebar.copySessionIdDone'))}
                          onArchive={() => setArchiveTarget({ lane, summary })}
                          onDelete={() => setDeleteTarget({ lane, summary })}
                        />
                      );
                    })}
                    {(hiddenRecentCount > 0 || canShowLessRecent) && (
                      <div
                        data-slot="agent-workspace-sidebar-recent-overflow"
                        className="flex h-7 min-w-0 items-center gap-1 pr-1"
                      >
                        {hiddenRecentCount > 0 ? (
                          <button
                            type="button"
                            data-slot="agent-workspace-sidebar-show-more"
                            onClick={() => setRecentLimit((current) => Math.min(
                              recentFlatSessions.length,
                              current + RECENT_SESSION_LOAD_STEP,
                            ))}
                            className="flex h-full min-w-0 flex-1 items-center rounded-lg pr-2 pl-6 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <span className="min-w-0 truncate">
                              {t('agentWorkspace.sidebar.showMoreSessions', { count: hiddenRecentCount })}
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-slot="agent-workspace-sidebar-show-less"
                            onClick={() => setRecentLimit(INITIAL_RECENT_SESSION_LIMIT)}
                            className="flex h-full min-w-0 flex-1 items-center rounded-lg pr-2 pl-6 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <span className="min-w-0 truncate">
                              {t('agentWorkspace.sidebar.showLessSessions')}
                            </span>
                          </button>
                        )}
                        {hiddenRecentCount > 0 && canShowLessRecent && (
                          <button
                            type="button"
                            data-slot="agent-workspace-sidebar-show-less"
                            onClick={() => setRecentLimit(INITIAL_RECENT_SESSION_LIMIT)}
                            className="inline-flex h-6 shrink-0 items-center rounded-md px-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
                          >
                            {t('agentWorkspace.sidebar.showLessSessions')}
                          </button>
                        )}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          ) : isGroupedFilteredEmpty ? (
            <div
              data-slot="agent-workspace-sidebar-empty"
              className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center"
            >
              <p className="text-xs text-muted-foreground">
                {normalizedQuery ? t('common.noSearchResults') : t('agentWorkspace.sidebar.emptyFiltered')}
              </p>
              {hasActiveStatusFilter && !normalizedQuery && (
                <Button
                  type="button"
                  variant="soft"
                  size="sm"
                  onClick={() => setStatusFilter('all')}
                >
                  {t('agentWorkspace.sidebar.clearFilter')}
                </Button>
              )}
            </div>
          ) : (
            <>
              <DndContext
                sensors={projectSensors}
                collisionDetection={closestCenter}
                modifiers={[restrictToVerticalAxis]}
                onDragStart={closeNodePreview}
                onDragEnd={handleProjectDragEnd}
              >
                <SortableContext items={projectSortableIds} strategy={verticalListSortingStrategy}>
                  {/* Pinned (Pinned Conversations + Pinned Projects) */}
                  {showPinnedSection && (
                    <div
                      className="flex min-w-0 flex-col gap-1"
                      data-slot="agent-workspace-pinned-section"
                    >
                      <div className="flex h-7 items-center justify-between pr-1 pl-1.5">
                        <span className="agent-workspace-sidebar-text-trim truncate text-[11px] font-medium text-muted-foreground">
                          {t('agentWorkspace.sidebar.pinnedTitle')}
                        </span>
                      </div>

                      {pinnedSessions.length > 0 && (
                        <div className="flex min-w-0 flex-col gap-0.5" data-slot="agent-workspace-pinned-sessions">
                          {pinnedSessions.map(({ lane, subtitleKind, summary, subtitle, originalLocation }) => {
                            const bridge = lane === 'terminal' ? terminalBridge : projectBridge;
                            const matchedTerminal = lane === 'terminal'
                              ? matchTerminalForSession(summary, terminals.filter((item) => item.status === 'connected' && !item.ptyInfo?.sandboxBinding))
                              : undefined;
                            const normalizedWorkspaceRoot = lane === 'project'
                              ? normalizeWorkbenchRootPath(summary.workspaceRoot)
                              : null;
                            const summaryProjectKey = lane === 'project'
                              ? (summary.projectKey?.trim() || (normalizedWorkspaceRoot ? localProjectKey(normalizedWorkspaceRoot) : null))
                              : null;
                            return (
                              <SidebarSessionRow
                                key={`pinned:${lane}:${summary.id}`}
                                summary={summary}
                                previewHandle={previewHandle}
                                previewPayload={{
                                  title: summary.title,
                                  locationKind: subtitleKind,
                                  location: subtitle,
                                  ...(originalLocation ? { originalLocation } : {}),
                                  updatedAt: summary.updatedAt,
                                }}
                                onClosePreview={closeNodePreview}
                                leadingIcon="chat"
                                indented={false}
                                pinned
                                projectPinned={summaryProjectKey ? pinnedProjectKeySet.has(summaryProjectKey) : false}
                                selected={lane === 'project'
                                  ? summary.id === activeProjectSessionId
                                  : summary.id === activeTerminalSessionId}
                                busy={Boolean(
                                  bridge?.archivingId === summary.id
                                  || bridge?.deletingId === summary.id
                                  || bridge?.renamingId === summary.id,
                                )}
                                locale={locale}
                                onOpen={() => (
                                  lane === 'project'
                                    ? handleOpenProjectSession(summary)
                                    : handleOpenTerminalSession(summary, matchedTerminal?.sessionId ?? null)
                                )}
                                onRename={() => {
                                  setRenameTarget({ lane, summary });
                                  setRenameValue(summary.title);
                                  setSubmittedTitle(null);
                                }}
                                onTogglePin={() => togglePinSession(summary.id)}
                                onTogglePinProject={summaryProjectKey ? () => togglePinProjectByKey(summaryProjectKey) : undefined}
                                onCopyTitle={() => handleCopyText(summary.title, t('agentWorkspace.sidebar.copyTitleDone'))}
                                onCopySessionId={() => handleCopyText(summary.id, t('agentWorkspace.sidebar.copySessionIdDone'))}
                                onArchive={() => setArchiveTarget({ lane, summary })}
                                onDelete={() => setDeleteTarget({ lane, summary })}
                              />
                            );
                          })}
                        </div>
                      )}

                      {pinnedProjects.map((group) => {
                        const hasHiddenActive = hasHiddenActiveInGroup(
                          group.sessions,
                          activeProjectSessionId,
                          group.collapsed,
                        );
                        const copyTarget = group.locationKind === 'remote' && group.remoteLocation
                          ? `${group.remoteLocation.username}@${group.remoteLocation.host}:${group.remoteLocation.port}:${group.path}`
                          : group.path;
                        return (
                          <div key={group.key} className="flex min-w-0 flex-col">
                            <SortableProjectGroup
                              group={group}
                              draggable={canDragProjects}
                              hasHiddenActiveSession={hasHiddenActive}
                              showPinIndicator={false}
                              onClosePreview={closeNodePreview}
                              onToggle={() => {
                                if (!group.collapsed) resetGroupLimit(`project:${group.key}`);
                                if (isFilteringGroups) {
                                  toggleFilteredGroupCollapse(`project:${group.key}`);
                                } else {
                                  ensureRemoteEntryMaterialized(group.key, group.remoteLocation);
                                  toggleCollapseProjectByKey(group.key);
                                }
                              }}
                              onTogglePin={() => {
                                ensureRemoteEntryMaterialized(group.key, group.remoteLocation);
                                togglePinProjectByKey(group.key);
                              }}
                              onRename={() => handleOpenProjectRename(group, copyTarget)}
                              onRemove={() => setRemoveProjectTarget({
                                key: group.key,
                                name: group.name,
                                path: copyTarget,
                                hasCustomName: group.hasCustomName,
                              })}
                              onNewSession={() => handleNewProjectSession(group)}
                              onCopyPath={() => handleCopyText(copyTarget, t('agentWorkspace.sidebar.copyPathDone'))}
                              onRevealPath={group.locationKind === 'local' && canRevealProjectLocally ? () => {
                                void invokeRevealPath(group.path).catch((reason: unknown) => {
                                  showError(reason instanceof Error ? reason.message : String(reason));
                                });
                              } : undefined}
                              onRebind={group.locationKind === 'remote' ? () => {
                                setRemoteProjectDialog({
                                  mode: 'rebind',
                                  rebindKey: group.key,
                                  initialProfileId: group.remoteLocation?.profileId ?? null,
                                  initialPath: group.path,
                                });
                              } : undefined}
                            >
                              {!group.collapsed && renderGroupSessions(
                                `project:${group.key}`,
                                group.sessions,
                                'project',
                                'project',
                                group.name,
                                null,
                                group.hasCustomName ? group.originalName : undefined,
                              )}
                            </SortableProjectGroup>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Projects (General / Ungrouped + Unpinned Local Projects) */}
                  {showProjectsSection && (
                    <div
                      className={cn(
                        'flex min-w-0 flex-col gap-1',
                        showPinnedSection && 'mt-2 border-t border-app-border/50 pt-2',
                      )}
                      data-slot="agent-workspace-projects-section"
                    >
                      <div className="flex h-7 items-center justify-between pr-1 pl-1.5">
                        <span className="agent-workspace-sidebar-text-trim truncate text-[11px] font-medium text-muted-foreground">
                          {t('agentWorkspace.sidebar.projectsTitle')}
                        </span>
                        <DropdownMenu open={addProjectMenuOpen} onOpenChange={setAddProjectMenuOpen}>
                          <Tooltip disabled={addProjectMenuOpen}>
                            <TooltipTrigger
                              render={(
                                <DropdownMenuTrigger
                                  render={(
                                    <button
                                      type="button"
                                      data-slot="agent-workspace-add-project"
                                      disabled={pickingFolder}
                                      aria-label={t('agentWorkspace.sidebar.addProject')}
                                      className={SIDEBAR_ROW_ICON_BTN_CLASS}
                                    />
                                  )}
                                />
                              )}
                            >
                              <FolderPlusIcon className="size-3.5" />
                            </TooltipTrigger>
                            <TooltipContent>{t('agentWorkspace.sidebar.addProject')}</TooltipContent>
                          </Tooltip>
                          <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
                            <DropdownMenuGroup>
                              <DropdownMenuItem
                                size="sm"
                                disabled={!folderPickerAvailable || pickingFolder}
                                onClick={() => {
                                  setAddProjectMenuOpen(false);
                                  void handleAddProject();
                                }}
                              >
                                {t('agentWorkspace.sidebar.addLocalProject')}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                size="sm"
                                onClick={() => {
                                  setAddProjectMenuOpen(false);
                                  setRemoteProjectDialog({ mode: 'add' });
                                }}
                              >
                                {t('agentWorkspace.sidebar.addRemoteProject')}
                              </DropdownMenuItem>
                            </DropdownMenuGroup>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>

                      {!projectGroups.general.visible && unpinnedProjects.length === 0 && pinnedProjects.length === 0 && (
                        <button
                          type="button"
                          data-slot="agent-workspace-projects-empty-action"
                          disabled={!folderPickerAvailable || pickingFolder}
                          onClick={() => void handleAddProject()}
                          className={cn(
                            'flex h-7 w-full min-w-0 items-center gap-1 overflow-hidden rounded-lg pr-2 pl-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none',
                            pickingFolder && 'opacity-50',
                          )}
                        >
                          <FolderIcon className="size-3.5 shrink-0" aria-hidden="true" />
                          <span className="agent-workspace-sidebar-text-trim min-w-0 flex-1 truncate">
                            {t('agentWorkspace.sidebar.noProjects')}
                          </span>
                        </button>
                      )}

                      {/* General / Ungrouped sessions (shown on demand) */}
                      {projectGroups.general.visible && (() => {
                        const effectiveGeneralCollapsed = isFilteringGroups
                          ? filteredCollapsedGroups.has('general')
                          : generalCollapsed;
                        const generalHiddenActive = hasHiddenActiveInGroup(
                          projectGroups.general.sessions,
                          activeProjectSessionId,
                          effectiveGeneralCollapsed,
                        );
                        const generalExpanded = !effectiveGeneralCollapsed;
                        const generalIconTone = 'text-muted-foreground';
                        const generalShowActiveDot = generalHiddenActive
                          && projectGroups.general.waitingCount === 0
                          && projectGroups.general.runningCount === 0;
                        const generalMenuKey = 'general';
                        const generalContextOpen = openContextMenuKey === generalMenuKey;
                        const generalRow = (
                          <div
                            className="agent-workspace-sidebar-folder-row relative flex h-7 min-w-0 items-center rounded-lg pr-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground has-[.agent-workspace-sidebar-folder-actions_[data-popup-open]]:bg-accent has-[.agent-workspace-sidebar-folder-actions_[data-popup-open]]:text-foreground data-popup-open:bg-accent data-popup-open:text-foreground"
                          >
                            <button
                              type="button"
                              aria-expanded={generalExpanded}
                              onClick={() => {
                                closeNodePreview();
                                if (!effectiveGeneralCollapsed) resetGroupLimit('general');
                                if (isFilteringGroups) {
                                  toggleFilteredGroupCollapse('general');
                                } else {
                                  toggleGeneralCollapsed();
                                }
                              }}
                              className="flex h-full min-w-0 flex-1 items-center gap-1 overflow-hidden pl-1.5 text-left text-[13px] font-normal"
                            >
                              <GroupLeadingIcon
                                icon={generalExpanded
                                  ? <FolderOpenIcon data-slot="agent-workspace-general-folder-icon" data-state="expanded" className={cn('size-3.5 shrink-0', generalIconTone)} />
                                  : <FolderIcon data-slot="agent-workspace-general-folder-icon" data-state="collapsed" className={cn('size-3.5 shrink-0', generalIconTone)} />}
                              />
                              <span className="agent-workspace-sidebar-text-trim min-w-0 flex-1 truncate">{generalGroupLabel}</span>
                            </button>
                            {effectiveGeneralCollapsed && (
                              <span className="agent-workspace-sidebar-group-trailing shrink-0 items-center">
                                <GroupActivityIndicator
                                  waiting={projectGroups.general.waitingCount}
                                  running={projectGroups.general.runningCount}
                                  waitingLabel={t('agentWorkspace.sidebar.waitingBadge', { count: projectGroups.general.waitingCount })}
                                  runningLabel={t('agentWorkspace.sidebar.runningBadge', { count: projectGroups.general.runningCount })}
                                />
                                {generalShowActiveDot && (
                                  <CollapsedActiveSessionIndicator label={t('agentWorkspace.sidebar.activeInCollapsedGroup')} />
                                )}
                              </span>
                            )}
                            <div className="agent-workspace-sidebar-folder-actions flex shrink-0 items-center gap-0.5">
                              <DropdownMenu
                                open={generalMenuOpen}
                                onOpenChange={(open) => {
                                  setGeneralMenuOpen(open);
                                  if (open) closeNodePreview();
                                }}
                              >
                                <Tooltip disabled={generalContextOpen || generalMenuOpen}>
                                  <TooltipTrigger
                                    render={(
                                      <DropdownMenuTrigger
                                        render={(
                                          <button
                                            type="button"
                                            data-slot="agent-workspace-general-actions"
                                            aria-label={t('agentWorkspace.sidebar.generalActions', { name: generalGroupLabel })}
                                            className={SIDEBAR_ROW_ICON_BTN_CLASS}
                                          />
                                        )}
                                      />
                                    )}
                                  >
                                    <EllipsisVerticalIcon className="size-3" />
                                  </TooltipTrigger>
                                  <TooltipContent>{t('agentWorkspace.sidebar.generalActions', { name: generalGroupLabel })}</TooltipContent>
                                </Tooltip>
                                <DropdownMenuContent align="start" className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
                                  <DropdownMenuGroup>
                                    <DropdownMenuItem
                                      size="sm"
                                      onClick={handleNewGeneralSession}
                                    >
                                      {t('agentWorkspace.sidebar.newSession')}
                                    </DropdownMenuItem>
                                    <DropdownMenuItem
                                      size="sm"
                                      onClick={handleOpenGeneralRename}
                                    >
                                      {t('agentWorkspace.sidebar.renameGeneral')}
                                    </DropdownMenuItem>
                                  </DropdownMenuGroup>
                                </DropdownMenuContent>
                              </DropdownMenu>

                              <Tooltip disabled={generalContextOpen}>
                                <TooltipTrigger
                                  render={(
                                    <button
                                      type="button"
                                      data-slot="agent-workspace-general-new-session"
                                      aria-label={t('agentWorkspace.sidebar.newGeneralSession')}
                                      onClick={handleNewGeneralSession}
                                      className={SIDEBAR_ROW_ICON_BTN_CLASS}
                                    />
                                  )}
                                >
                                  <PlusIcon className="size-3" />
                                </TooltipTrigger>
                                <TooltipContent>{t('agentWorkspace.sidebar.newGeneralSession')}</TooltipContent>
                              </Tooltip>
                            </div>
                          </div>
                        );
                        return (
                          <div
                            className="flex min-w-0 flex-col"
                            data-slot="agent-workspace-general-group"
                            data-has-active-session={generalHiddenActive || undefined}
                          >
                            <ContextMenu
                              open={generalContextOpen}
                              onOpenChange={(open) => {
                                if (open) closeNodePreview();
                                setOpenContextMenuKey((prev) => (open ? generalMenuKey : prev === generalMenuKey ? null : prev));
                              }}
                            >
                              <ContextMenuTrigger render={generalRow} />
                              <ContextMenuContent className={SIDEBAR_OVERFLOW_MENU_CONTENT_CLASS}>
                                <ContextMenuGroup>
                                  <ContextMenuItem onClick={handleNewGeneralSession}>
                                    {t('agentWorkspace.sidebar.newSession')}
                                  </ContextMenuItem>
                                  <ContextMenuItem onClick={handleOpenGeneralRename}>
                                    {t('agentWorkspace.sidebar.renameGeneral')}
                                  </ContextMenuItem>
                                </ContextMenuGroup>
                              </ContextMenuContent>
                            </ContextMenu>
                            {!effectiveGeneralCollapsed && renderGroupSessions('general', projectGroups.general.sessions, 'project', 'general', generalGroupLabel)}
                          </div>
                        );
                      })()}

                      {/* Unpinned Projects (Local + Remote) */}
                      {unpinnedProjects.map((group) => {
                        const hasHiddenActive = hasHiddenActiveInGroup(
                          group.sessions,
                          activeProjectSessionId,
                          group.collapsed,
                        );
                        const copyTarget = group.locationKind === 'remote' && group.remoteLocation
                          ? `${group.remoteLocation.username}@${group.remoteLocation.host}:${group.remoteLocation.port}:${group.path}`
                          : group.path;
                        return (
                          <div key={group.key} className="flex min-w-0 flex-col">
                            <SortableProjectGroup
                              group={group}
                              draggable={canDragProjects}
                              hasHiddenActiveSession={hasHiddenActive}
                              onClosePreview={closeNodePreview}
                              onToggle={() => {
                                if (!group.collapsed) resetGroupLimit(`project:${group.key}`);
                                if (isFilteringGroups) {
                                  toggleFilteredGroupCollapse(`project:${group.key}`);
                                } else {
                                  ensureRemoteEntryMaterialized(group.key, group.remoteLocation);
                                  toggleCollapseProjectByKey(group.key);
                                }
                              }}
                              onTogglePin={() => {
                                ensureRemoteEntryMaterialized(group.key, group.remoteLocation);
                                togglePinProjectByKey(group.key);
                              }}
                              onRename={() => handleOpenProjectRename(group, copyTarget)}
                              onRemove={() => setRemoveProjectTarget({
                                key: group.key,
                                name: group.name,
                                path: copyTarget,
                                hasCustomName: group.hasCustomName,
                              })}
                              onNewSession={() => handleNewProjectSession(group)}
                              onCopyPath={() => handleCopyText(copyTarget, t('agentWorkspace.sidebar.copyPathDone'))}
                              onRevealPath={group.locationKind === 'local' && canRevealProjectLocally ? () => {
                                void invokeRevealPath(group.path).catch((reason: unknown) => {
                                  showError(reason instanceof Error ? reason.message : String(reason));
                                });
                              } : undefined}
                              onRebind={group.locationKind === 'remote' ? () => {
                                setRemoteProjectDialog({
                                  mode: 'rebind',
                                  rebindKey: group.key,
                                  initialProfileId: group.remoteLocation?.profileId ?? null,
                                  initialPath: group.path,
                                });
                              } : undefined}
                            >
                              {!group.collapsed && renderGroupSessions(
                                `project:${group.key}`,
                                group.sessions,
                                'project',
                                'project',
                                group.name,
                                null,
                                group.hasCustomName ? group.originalName : undefined,
                              )}
                            </SortableProjectGroup>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </SortableContext>
              </DndContext>

              {/* Connected Terminals */}
              {(terminalGroups.length > 0 || (!normalizedQuery && !hasActiveStatusFilter)) && (
                <div
                  className={cn(
                    'flex min-w-0 flex-col gap-1',
                    (showPinnedSection || showProjectsSection) && 'mt-2 border-t border-app-border/50 pt-2',
                  )}
                  data-slot="agent-workspace-terminals-section"
                >
                  <div className="flex h-7 items-center justify-between pr-1 pl-1.5">
                    <span className="agent-workspace-sidebar-text-trim truncate text-[11px] font-medium text-muted-foreground">
                      {t('agentWorkspace.sidebar.terminalsTitle')}
                    </span>
                    <Tooltip>
                      <TooltipTrigger
                        render={(
                          <button
                            type="button"
                            aria-label={t('agentWorkspace.connect')}
                            onClick={() => {
                              document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', {
                                detail: { mode: 'open' },
                              }));
                            }}
                            className={SIDEBAR_ROW_ICON_BTN_CLASS}
                          />
                        )}
                      >
                        <PlusIcon className="size-3.5" />
                      </TooltipTrigger>
                      <TooltipContent>{t('agentWorkspace.connect')}</TooltipContent>
                    </Tooltip>
                  </div>

                  {terminalGroups.length === 0 ? (
                    <button
                      type="button"
                      data-slot="agent-workspace-terminals-empty-action"
                      onClick={() => {
                        document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', {
                          detail: { mode: 'open' },
                        }));
                      }}
                      className="flex h-7 w-full min-w-0 items-center gap-1 overflow-hidden rounded-lg pr-2 pl-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <SquareTerminalIcon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="agent-workspace-sidebar-text-trim min-w-0 flex-1 truncate">
                        {t('agentWorkspace.sidebar.noTerminals')}
                      </span>
                    </button>
                  ) : (
                    <DndContext
                      sensors={projectSensors}
                      collisionDetection={closestCenter}
                      modifiers={[restrictToVerticalAxis]}
                      onDragStart={closeNodePreview}
                      onDragEnd={handleTerminalDragEnd}
                    >
                      <SortableContext items={terminalSortableIds} strategy={verticalListSortingStrategy}>
                        {terminalGroups.map((group) => {
                          const collapsed = isFilteringGroups
                            ? filteredCollapsedGroups.has(group.key)
                            : collapsedTerminalKeySet.has(group.key);
                          const hasHiddenActive = hasHiddenActiveInGroup(
                            group.sessions,
                            activeTerminalSessionId,
                            collapsed,
                          );
                          const isOffline = group.kind === 'offline';
                          const isRecovering = isOffline && pendingOfflineRecovery?.groupKey === group.key;
                          const isLocalOffline = isOffline && group.scopeKey === 'terminal-login:local';
                          const hasSavedProfile = isOffline && !isLocalOffline && Boolean(group.scopeKey)
                            && profiles.some((candidate) => terminalLoginScopeKey(candidate) === group.scopeKey);
                          const recoverLabel = isLocalOffline
                            ? t('agentWorkspace.sidebar.reopenLocalTerminal')
                            : hasSavedProfile
                              ? t('agentWorkspace.sidebar.reconnectTerminal', { name: group.label })
                              : t('agentWorkspace.sidebar.connectTerminal');
                          const terminalId = group.terminalId;
                          const scopeKey = group.scopeKey;
                          return (
                            <SortableTerminalGroup
                              key={group.key}
                              group={group}
                              draggable={canDragTerminals}
                              collapsed={collapsed}
                              hasHiddenActiveSession={hasHiddenActive}
                              isRecovering={isRecovering}
                              recoverLabel={recoverLabel}
                              onClosePreview={closeNodePreview}
                              onToggle={() => {
                                if (!collapsed) resetGroupLimit(group.key);
                                if (isFilteringGroups) {
                                  toggleFilteredGroupCollapse(group.key);
                                } else {
                                  toggleTerminalCollapsed(group.key);
                                }
                                if (terminalId) {
                                  handleOpenTerminalInPane(terminalId);
                                }
                              }}
                              onNewSession={terminalId ? () => handleNewTerminalSession(terminalId) : undefined}
                              onOpenInPane={terminalId ? () => handleOpenTerminalInPane(terminalId) : undefined}
                              onAddToProjects={terminalId ? () => handleAddTerminalDirToProjects(terminalId) : undefined}
                              onRecover={!terminalId && scopeKey ? () => handleRecoverOfflineTerminal(group.key, scopeKey) : undefined}
                              onCopyEndpoint={() => handleCopyText(group.detail, t('agentWorkspace.sidebar.copyEndpointDone'))}
                              onHideOffline={!terminalId && scopeKey ? () => handleHideOfflineTerminal(scopeKey, group.label) : undefined}
                            >
                              {!collapsed && renderGroupSessions(group.key, group.sessions, 'terminal', 'terminal', group.label, terminalId)}
                            </SortableTerminalGroup>
                          );
                        })}
                      </SortableContext>
                    </DndContext>
                  )}
                </div>
              )}
            </>
          )}
        </ScrollAreaContent>
      </ScrollArea>

      <PreviewCard.Root handle={previewHandle} {...previewDismiss}>
        {({ payload }) => (surfaceVisible ? (
          <PreviewCard.Portal>
            <PreviewCard.Positioner
              side="right"
              align="start"
              sideOffset={13}
              collisionPadding={12}
              className="isolate z-50"
            >
              <PreviewCard.Popup
                data-slot="agent-workspace-node-preview"
                className="pointer-events-none z-50 w-72 max-w-80 origin-(--transform-origin) rounded-xl bg-popover px-3.5 py-2.5 text-popover-foreground shadow-lg ring-1 ring-border/70 outline-hidden duration-100 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fill-mode-forwards data-closed:fade-out-0 data-closed:zoom-out-95"
              >
                {payload && (
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <p className="text-[13px] leading-snug font-medium text-foreground wrap-anywhere">
                      {payload.title}
                    </p>
                    <div className="flex min-w-0 flex-col gap-1 text-xs leading-4 text-muted-foreground">
                      <div className="flex min-w-0 items-start gap-1">
                        <span className="mt-px inline-flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                          {payload.locationKind === 'terminal'
                            ? <SquareTerminalIcon className="size-3.5 shrink-0" />
                            : <FolderIcon className="size-3.5 shrink-0" />}
                        </span>
                        <span className="min-w-0 wrap-anywhere">
                          {payload.location}
                          {payload.originalLocation && (
                            <span className="text-muted-foreground/75">{` (${payload.originalLocation})`}</span>
                          )}
                        </span>
                      </div>
                      {payload.updatedAt && (
                        <div className="flex min-w-0 items-center gap-1">
                          <span className="inline-flex size-3.5 shrink-0 items-center justify-center" aria-hidden="true">
                            <ClockIcon className="size-[13px] shrink-0" />
                          </span>
                          <span className="agent-workspace-sidebar-text-trim min-w-0 truncate tabular-nums">
                            {t('agentWorkspace.sidebar.previewUpdated', {
                              time: formatPreviewTime(payload.updatedAt, locale),
                            })}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </PreviewCard.Popup>
            </PreviewCard.Positioner>
          </PreviewCard.Portal>
        ) : null)}
      </PreviewCard.Root>

      <ConfirmationDialog
        textOnlyActions
        open={removeProjectTarget !== null}
        onOpenChange={(open) => { if (!open) setRemoveProjectTarget(null); }}
        title={t('agentWorkspace.sidebar.removeProjectConfirmTitle')}
        description={lastRemoveProjectTarget?.hasCustomName
          ? t('agentWorkspace.sidebar.removeProjectConfirmDescriptionWithPath', {
              name: lastRemoveProjectTarget.name,
              path: lastRemoveProjectTarget.path,
            })
          : t('agentWorkspace.sidebar.removeProjectConfirmDescription', {
              name: lastRemoveProjectTarget?.name ?? '',
            })}
        confirmLabel={t('agentWorkspace.sidebar.removeProject')}
        media={<FolderIcon />}
        onConfirm={() => {
          if (removeProjectTarget) {
            removeProjectByKey(removeProjectTarget.key);
          }
          setRemoveProjectTarget(null);
        }}
      />

      <RemoteProjectDialog
        open={remoteProjectDialog !== null}
        onOpenChange={(open) => {
          if (!open) setRemoteProjectDialog(null);
        }}
        mode={remoteProjectDialog?.mode ?? 'add'}
        initialProfileId={remoteProjectDialog?.initialProfileId ?? null}
        initialPath={remoteProjectDialog?.initialPath ?? null}
        onConfirm={handleConfirmRemoteProject}
      />

      <ConfirmationDialog
        textOnlyActions
        open={archiveTarget !== null}
        onOpenChange={(open) => { if (!open) setArchiveTarget(null); }}
        title={t('ai.workspace.sessions.archiveConfirmTitle')}
        description={t('ai.workspace.sessions.archiveConfirmDescription', { title: lastArchiveTarget?.summary.title ?? '' })}
        confirmLabel={t('ai.workspace.sessions.archive')}
        media={<ArchiveIcon />}
        onConfirm={() => {
          if (archiveTarget) {
            const bridge = archiveTarget.lane === 'terminal' ? terminalBridge : projectBridge;
            unpinSession(archiveTarget.summary.id);
            bridge?.archiveSession(archiveTarget.summary);
          }
          setArchiveTarget(null);
        }}
      />

      <ConfirmationDialog
        textOnlyActions
        open={deleteTarget !== null}
        onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}
        title={t('ai.workspace.sessions.deleteConfirmTitle')}
        description={t('ai.workspace.sessions.deleteConfirmDescription', { title: lastDeleteTarget?.summary.title ?? '' })}
        confirmLabel={t('ai.workspace.sessions.delete')}
        confirmVariant="destructive"
        media={<Trash2Icon />}
        mediaVariant="destructive"
        onConfirm={() => {
          if (deleteTarget) {
            const bridge = deleteTarget.lane === 'terminal' ? terminalBridge : projectBridge;
            unpinSession(deleteTarget.summary.id);
            bridge?.deleteSession(deleteTarget.summary);
          }
          setDeleteTarget(null);
        }}
      />

      <AlertDialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open && activeRenamingId === null) {
            setRenameTarget(null);
            setSubmittedTitle(null);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('ai.workspace.sessions.renameTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('ai.workspace.sessions.renameDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FieldGroup>
            <Field data-invalid={!renameValue.trim() || activeRenameError !== null}>
              <FieldLabel htmlFor={renameInputId}>
                {t('ai.workspace.sessions.renameLabel')}
              </FieldLabel>
              <Input
                id={renameInputId}
                value={renameValue}
                maxLength={120}
                disabled={activeRenamingId !== null}
                aria-invalid={!renameValue.trim() || activeRenameError !== null}
                autoFocus
                onChange={(event) => {
                  setRenameValue(event.target.value);
                  setSubmittedTitle(null);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Enter' && renameTarget && renameValue.trim() && activeRenamingId === null) {
                    event.preventDefault();
                    const title = renameValue.trim();
                    if (title === renameTarget.summary.title) {
                      setRenameTarget(null);
                      setSubmittedTitle(null);
                      return;
                    }
                    setSubmittedTitle(title);
                    activeRenameBridge?.renameSession(renameTarget.summary, title);
                  }
                }}
              />
              <FieldError>{activeRenameError}</FieldError>
            </Field>
          </FieldGroup>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm" disabled={activeRenamingId !== null}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              disabled={!renameTarget || !renameValue.trim() || activeRenamingId !== null}
              onClick={() => {
                if (!renameTarget) return;
                const title = renameValue.trim();
                if (title === renameTarget.summary.title) {
                  setRenameTarget(null);
                  setSubmittedTitle(null);
                  return;
                }
                setSubmittedTitle(title);
                activeRenameBridge?.renameSession(renameTarget.summary, title);
              }}
            >
              {t('common.save')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={generalRenameOpen}
        onOpenChange={(open) => {
          if (!open) setGeneralRenameOpen(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('agentWorkspace.sidebar.renameGeneralTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('agentWorkspace.sidebar.renameGeneralDescription', { fallback: t('agentWorkspace.sidebar.general') })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={generalRenameInputId}>
                {t('agentWorkspace.sidebar.renameGeneralLabel')}
              </FieldLabel>
              <Input
                id={generalRenameInputId}
                value={generalRenameValue}
                placeholder={t('agentWorkspace.sidebar.general')}
                maxLength={60}
                autoFocus
                onChange={(event) => setGeneralRenameValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleSaveGeneralRename();
                  }
                }}
              />
            </Field>
          </FieldGroup>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction size="sm" onClick={handleSaveGeneralRename}>
              {t('common.save')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={renameProjectTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameProjectTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('agentWorkspace.sidebar.renameProjectTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('agentWorkspace.sidebar.renameProjectDescription', {
                folder: lastRenameProjectTarget?.originalName ?? '',
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={projectRenameInputId}>
                {t('agentWorkspace.sidebar.renameProjectLabel')}
              </FieldLabel>
              <Input
                id={projectRenameInputId}
                value={projectRenameValue}
                placeholder={lastRenameProjectTarget?.originalName ?? ''}
                maxLength={60}
                autoFocus
                onChange={(event) => setProjectRenameValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    handleSaveProjectRename();
                  }
                }}
              />
              <FieldDescription className="wrap-anywhere font-mono text-[11px]">
                {`${t('agentWorkspace.sidebar.renameProjectOriginalPath')}: ${lastRenameProjectTarget?.endpoint ?? ''}`}
              </FieldDescription>
            </Field>
          </FieldGroup>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction size="sm" onClick={handleSaveProjectRename}>
              {t('common.save')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
