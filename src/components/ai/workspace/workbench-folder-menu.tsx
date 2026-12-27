import { useState } from 'react';
import {
  ChevronDownIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderXIcon,
  LockIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { invokePickLocalFolder, isTauriRuntime } from '@/lib/ipc/tauri';
import {
  resolveProjectDisplayName,
  useWorkbenchWorkspaceStore,
} from '@/stores/workbenchWorkspaceStore';

export interface WorkbenchFolderMenuProps {
  /** Where the trigger is rendered: header subtitle or bottom-left Ask pill. */
  readonly variant: 'header' | 'composer';
  /** Optional custom subtitle when no local workspace folder is mounted. */
  readonly unmountedLabel?: string;
  /** Frozen folder path when viewing an existing workspace session. */
  readonly frozenRoot?: string | null;
  /** True when an existing session (Ask or Workspace) is already open/active. */
  readonly hasActiveSession: boolean;
  /** True when folder selection should be disabled (e.g. submitting or stopping). */
  readonly disabled?: boolean;
  /** Called to start a fresh Workbench session after choosing a folder while viewing an active Ask session. */
  readonly onStartWithFolder?: (path: string) => void;
  /** Optional override for picking a local folder (primarily for tests). */
  readonly onPickFolder?: () => Promise<string | null>;
}

const FOLDER_MENU_LABEL_CLASS = 'px-2.5 py-1 text-[11px]';
const FOLDER_MENU_ITEM_CLASS = "[&_svg:not([class*='size-'])]:size-3.5";
const FOLDER_MENU_RADIO_ITEM_CLASS = "items-start gap-1 py-1.5 pr-8 pl-2.5 text-xs leading-4 [&_svg:not([class*='size-'])]:size-3.5";

/**
 * Integrated local workspace folder selector for the Workbench AI panel.
 * Lives cleanly in the session header subtitle and the Ask-mode composer pill
 * so no permanent bar crowds the space above the composer.
 */
export function WorkbenchFolderMenu({
  variant,
  unmountedLabel,
  frozenRoot,
  hasActiveSession,
  disabled = false,
  onStartWithFolder,
  onPickFolder,
}: WorkbenchFolderMenuProps): React.ReactNode {
  const { t } = useI18n();
  const { error: showError } = useToast();
  const selectedRoot = useWorkbenchWorkspaceStore((state) => state.selectedRoot);
  const recentRoots = useWorkbenchWorkspaceStore((state) => state.recentRoots);
  const projects = useWorkbenchWorkspaceStore((state) => state.projects);
  const setSelectedRoot = useWorkbenchWorkspaceStore((state) => state.setSelectedRoot);
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState(false);

  const effectiveRoot = hasActiveSession ? (frozenRoot ?? null) : selectedRoot;
  const folderName = effectiveRoot ? resolveProjectDisplayName(projects, effectiveRoot) : null;
  const folderPickerAvailable = Boolean(onPickFolder) || isTauriRuntime();
  const startNewOnSelect = hasActiveSession && !effectiveRoot;

  const handlePickFolder = async (): Promise<void> => {
    if (picking || disabled) return;
    setPicking(true);
    try {
      const picked = onPickFolder
        ? await onPickFolder()
        : isTauriRuntime()
          ? (await invokePickLocalFolder(t('ai.workbench.workspace.pickTitle')))[0] ?? null
          : null;
      if (!picked) return;
      setSelectedRoot(picked);
      if (startNewOnSelect) onStartWithFolder?.(picked);
    } catch (error: unknown) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setPicking(false);
    }
  };

  const handleSelectRecent = (path: string): void => {
    setSelectedRoot(path);
    if (startNewOnSelect) onStartWithFolder?.(path);
  };

  if (variant === 'header' && hasActiveSession && effectiveRoot) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={(
            <span
              tabIndex={0}
              data-slot="workbench-folder-frozen"
              data-workspace-state="frozen"
              className="ai-session-context inline-flex w-fit max-w-full items-center gap-1 truncate text-[11px] leading-[15px] text-muted-foreground"
            />
          )}
        >
          <span className="min-w-0 truncate">
            {t('ai.workbench.workspaceScopeDescription', { folder: folderName ?? '' })}
          </span>
          <LockIcon className="size-3 shrink-0 opacity-70" aria-hidden="true" />
        </TooltipTrigger>
        <TooltipContent role="tooltip" align="start" className="max-w-[min(20rem,var(--available-width))] break-all">
          {t('ai.workbench.workspace.frozenTooltip', { path: effectiveRoot })}
        </TooltipContent>
      </Tooltip>
    );
  }

  const headerLabel = effectiveRoot && folderName
    ? t('ai.workbench.workspaceScopeDescription', { folder: folderName })
    : unmountedLabel ?? t('ai.workbench.headerSubtitleUnmounted');
  const tooltipLabel = variant === 'composer'
    ? t('ai.workbench.askPillTooltip')
    : effectiveRoot ?? t('ai.workbench.askPillTooltip');

  const triggerNode = variant === 'header' ? (
    <button
      type="button"
      disabled={disabled || picking}
      data-slot="workbench-folder-trigger"
      data-workspace-state={effectiveRoot ? 'mounted' : 'unmounted'}
      className="ai-session-context -ml-1 inline-flex w-fit max-w-full items-center gap-1 rounded px-1 text-left text-[11px] leading-[15px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-popup-open:bg-accent data-popup-open:text-foreground"
    >
      <span className="min-w-0 truncate">{headerLabel}</span>
      <ChevronDownIcon className="size-3 shrink-0 opacity-70" aria-hidden="true" />
    </button>
  ) : (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={disabled || picking}
      data-slot="workbench-ask-mode-trigger"
      data-workspace-state="unmounted"
      className="h-7 min-w-0 max-w-full shrink gap-1 px-[7px] text-muted-foreground hover:text-foreground"
    >
      <ShieldCheckIcon data-icon="inline-start" className="text-primary" strokeWidth={1.75} aria-hidden="true" />
      <span className="min-w-0 truncate">{t('ai.workbench.askPillLabel')}</span>
      <ChevronDownIcon data-icon="inline-end" aria-hidden="true" />
    </Button>
  );

  return (
    <DropdownMenu open={open && !disabled} onOpenChange={setOpen}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={(
            <DropdownMenuTrigger render={triggerNode} />
          )}
        />
        <TooltipContent
          side={variant === 'header' ? 'bottom' : 'top'}
          align="start"
          className="max-w-[min(20rem,var(--available-width))] break-all"
        >
          {tooltipLabel}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side={variant === 'header' ? 'bottom' : 'top'}
        align="start"
        sideOffset={6}
        className="w-64 max-w-[calc(100vw-16px)]"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className={FOLDER_MENU_LABEL_CLASS}>
            {t('ai.workbench.workspace.menuTitle')}
          </DropdownMenuLabel>
          <DropdownMenuItem
            size="sm"
            className={FOLDER_MENU_ITEM_CLASS}
            disabled={!folderPickerAvailable || picking}
            onClick={() => void handlePickFolder()}
          >
            <FolderOpenIcon className="text-muted-foreground" aria-hidden="true" />
            {startNewOnSelect
              ? t('ai.workbench.workspace.mountAndNew')
              : t('ai.workbench.workspace.chooseLocalFolder')}
          </DropdownMenuItem>
        </DropdownMenuGroup>

        {recentRoots.length > 0 && (
          <>
            <DropdownMenuSeparator inset className="my-1" />
            <DropdownMenuGroup>
              <DropdownMenuLabel className={FOLDER_MENU_LABEL_CLASS}>
                {t('ai.workbench.workspace.recentFolders')}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={effectiveRoot ?? ''}
                onValueChange={(value) => {
                  if (value) handleSelectRecent(value);
                }}
              >
                {recentRoots.map((path) => (
                  <DropdownMenuRadioItem
                    key={path}
                    value={path}
                    closeOnClick
                    className={FOLDER_MENU_RADIO_ITEM_CLASS}
                  >
                    <FolderIcon className="mt-px text-muted-foreground" aria-hidden="true" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="max-w-full truncate font-medium">
                        {resolveProjectDisplayName(projects, path)}
                      </span>
                      <span className="max-w-full truncate text-[11px] leading-3.5 text-muted-foreground">
                        {path}
                      </span>
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </>
        )}

        {effectiveRoot && !hasActiveSession && (
          <>
            <DropdownMenuSeparator inset className="my-1" />
            <DropdownMenuGroup>
              <DropdownMenuItem
                size="sm"
                className={FOLDER_MENU_ITEM_CLASS}
                onClick={() => setSelectedRoot(null)}
              >
                <FolderXIcon className="text-muted-foreground" aria-hidden="true" />
                {t('ai.workbench.workspace.unmount')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
