import {
  MaximizeIcon,
  MinimizeIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
} from 'lucide-react';
import { useFocusStore } from '@/stores/focusStore';
import { useI18n } from '@/hooks/useI18n';
import { AiHeaderIconButton } from '@/components/ai/workspace/ai-header-icon-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface FocusControlsProps {
  readonly variant?: 'sidebar' | 'agent' | 'terminal';
  readonly className?: string;
}

export function FocusControls({ variant = 'terminal', className }: FocusControlsProps): React.ReactNode {
  const { t } = useI18n();
  const {
    enabled,
    sidebarOpen,
    terminalOpen,
    rightPaneMaximized,
    rightPaneTab,
    toggleSidebar,
    setRightPaneOpen,
    toggleRightPaneMaximized,
  } = useFocusStore();
  if (!enabled) return null;

  const expandLabel = t(
    rightPaneTab === 'changes'
      ? 'focus.expandChanges'
      : rightPaneTab === 'file' || rightPaneTab === 'launcher'
        ? 'focus.expandRightPane'
        : 'focus.expandTerminal',
  );
  const collapseLabel = t(
    rightPaneTab === 'changes'
      ? 'focus.collapseChanges'
      : rightPaneTab === 'file' || rightPaneTab === 'launcher'
        ? 'focus.collapseRightPane'
        : 'focus.collapseTerminal',
  );
  const maximizeLabel = t(
    rightPaneMaximized ? 'focus.restoreRightPane' : 'focus.maximizeRightPane',
  );

  if (variant === 'sidebar') {
    return (
      <Tooltip>
        <TooltipTrigger
          render={(
            <AiHeaderIconButton
              type="button"
              data-slot="focus-sidebar-toggle"
              aria-label={t(sidebarOpen ? 'focus.collapseSidebar' : 'focus.expandSidebar')}
              aria-expanded={sidebarOpen}
              className={className}
              onClick={toggleSidebar}
            />
          )}
        >
          {sidebarOpen ? <PanelLeftCloseIcon /> : <PanelLeftOpenIcon />}
        </TooltipTrigger>
        <TooltipContent>
          {t(sidebarOpen ? 'focus.collapseSidebar' : 'focus.expandSidebar')}
        </TooltipContent>
      </Tooltip>
    );
  }

  if (variant === 'agent') {
    if (terminalOpen) return null;
    return (
      <div data-slot="focus-controls" className="flex min-w-0 items-center gap-1">
        <Tooltip>
          <TooltipTrigger
            render={(
              <AiHeaderIconButton
                type="button"
                aria-label={expandLabel}
                aria-expanded={false}
                onClick={() => setRightPaneOpen(true)}
              />
            )}
          >
            <PanelRightOpenIcon />
          </TooltipTrigger>
          <TooltipContent>{expandLabel}</TooltipContent>
        </Tooltip>
      </div>
    );
  }

  return (
    <div data-slot="focus-controls" className="flex min-w-0 shrink-0 items-center gap-1">
      {terminalOpen && (
        <Tooltip>
          <TooltipTrigger
            render={(
              <AiHeaderIconButton
                type="button"
                data-slot="focus-right-pane-maximize"
                aria-label={maximizeLabel}
                aria-pressed={rightPaneMaximized}
                className="text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
                onClick={toggleRightPaneMaximized}
              />
            )}
          >
            {rightPaneMaximized ? <MinimizeIcon /> : <MaximizeIcon />}
          </TooltipTrigger>
          <TooltipContent>{maximizeLabel}</TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger
          render={(
            <AiHeaderIconButton
              type="button"
              aria-label={terminalOpen ? collapseLabel : expandLabel}
              aria-expanded={terminalOpen}
              className="text-muted-foreground hover:text-foreground"
              onClick={() => setRightPaneOpen(!terminalOpen)}
            />
          )}
        >
          {terminalOpen ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
        </TooltipTrigger>
        <TooltipContent>
          {terminalOpen ? collapseLabel : expandLabel}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
