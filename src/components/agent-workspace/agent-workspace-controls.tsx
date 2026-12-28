import {
  MaximizeIcon,
  MinimizeIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
} from 'lucide-react';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { getShortcutKeys } from '@/lib/shortcuts';
import { AiHeaderIconButton } from '@/components/ai/workspace/ai-header-icon-button';
import { Kbd } from '@/components/ui/kbd';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface AgentWorkspaceControlsProps {
  readonly variant?: 'sidebar' | 'agent' | 'terminal';
  readonly className?: string;
}

export function AgentWorkspaceControls({ variant = 'terminal', className }: AgentWorkspaceControlsProps): React.ReactNode {
  const { t } = useI18n();
  const platform = usePlatform();
  const sidebarBinding = useAppStore(
    (state) => state.shortcuts.toggleAgentWorkspaceSidebar ?? DEFAULT_SHORTCUTS.toggleAgentWorkspaceSidebar,
  );
  const rightPaneBinding = useAppStore(
    (state) => state.shortcuts.toggleAiPanel ?? DEFAULT_SHORTCUTS.toggleAiPanel,
  );
  const maximizeBinding = useAppStore(
    (state) => state.shortcuts.toggleAgentWorkspaceRightPaneMaximized ?? DEFAULT_SHORTCUTS.toggleAgentWorkspaceRightPaneMaximized,
  );
  const {
    enabled,
    sidebarOpen,
    terminalOpen,
    rightPaneMaximized,
    rightPaneTab,
    toggleSidebar,
    setRightPaneOpen,
    toggleRightPaneMaximized,
  } = useAgentWorkspaceStore();
  if (!enabled) return null;

  const formatShortcut = (binding: string): string =>
    binding ? getShortcutKeys(binding, platform).join(platform === 'macos' ? '' : '+') : '';
  const sidebarShortcut = formatShortcut(sidebarBinding);
  const rightPaneShortcut = formatShortcut(rightPaneBinding);
  const maximizeShortcut = formatShortcut(maximizeBinding);

  const expandLabel = t(
    rightPaneTab === 'changes'
      ? 'agentWorkspace.expandChanges'
      : rightPaneTab === 'file' || rightPaneTab === 'launcher'
        ? 'agentWorkspace.expandRightPane'
        : 'agentWorkspace.expandTerminal',
  );
  const collapseLabel = t(
    rightPaneTab === 'changes'
      ? 'agentWorkspace.collapseChanges'
      : rightPaneTab === 'file' || rightPaneTab === 'launcher'
        ? 'agentWorkspace.collapseRightPane'
        : 'agentWorkspace.collapseTerminal',
  );
  const maximizeLabel = t(
    rightPaneMaximized ? 'agentWorkspace.restoreRightPane' : 'agentWorkspace.maximizeRightPane',
  );

  if (variant === 'sidebar') {
    return (
      <Tooltip>
        <TooltipTrigger
          render={(
            <AiHeaderIconButton
              type="button"
              data-slot="agent-workspace-sidebar-toggle"
              data-shortcut-action="toggleAgentWorkspaceSidebar"
              aria-label={t(sidebarOpen ? 'agentWorkspace.collapseSidebar' : 'agentWorkspace.expandSidebar')}
              aria-expanded={sidebarOpen}
              className={className}
              onClick={toggleSidebar}
            />
          )}
        >
          {sidebarOpen ? <PanelLeftCloseIcon /> : <PanelLeftOpenIcon />}
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span>{t(sidebarOpen ? 'agentWorkspace.collapseSidebar' : 'agentWorkspace.expandSidebar')}</span>
          {sidebarShortcut && (
            <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
              {sidebarShortcut}
            </Kbd>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }

  if (variant === 'agent') {
    if (terminalOpen) return null;
    return (
      <div data-slot="agent-workspace-controls" className="flex min-w-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger
            render={(
              <AiHeaderIconButton
                type="button"
                data-shortcut-action="toggleAiPanel"
                aria-label={expandLabel}
                aria-expanded={false}
                onClick={() => setRightPaneOpen(true)}
              />
            )}
          >
            <PanelRightOpenIcon />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span>{expandLabel}</span>
            {rightPaneShortcut && (
              <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                {rightPaneShortcut}
              </Kbd>
            )}
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }

  return (
    <div data-slot="agent-workspace-controls" className="flex min-w-0 shrink-0 items-center gap-1">
      {terminalOpen && (
        <Tooltip>
          <TooltipTrigger
            render={(
              <AiHeaderIconButton
                type="button"
                data-slot="agent-workspace-right-pane-maximize"
                data-shortcut-action="toggleAgentWorkspaceRightPaneMaximized"
                aria-label={maximizeLabel}
                aria-pressed={rightPaneMaximized}
                className="[&_svg]:size-3.5"
                onClick={toggleRightPaneMaximized}
              />
            )}
          >
            {rightPaneMaximized ? <MinimizeIcon /> : <MaximizeIcon />}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span>{maximizeLabel}</span>
            {maximizeShortcut && (
              <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                {maximizeShortcut}
              </Kbd>
            )}
          </TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger
          render={(
            <AiHeaderIconButton
              type="button"
              data-shortcut-action="toggleAiPanel"
              aria-label={terminalOpen ? collapseLabel : expandLabel}
              aria-expanded={terminalOpen}
              onClick={() => setRightPaneOpen(!terminalOpen)}
            />
          )}
        >
          {terminalOpen ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span>{terminalOpen ? collapseLabel : expandLabel}</span>
          {rightPaneShortcut && (
            <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
              {rightPaneShortcut}
            </Kbd>
          )}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
