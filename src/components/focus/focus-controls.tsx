import {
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
}

export function FocusControls({ variant = 'terminal' }: FocusControlsProps): React.ReactNode {
  const { t } = useI18n();
  const {
    enabled,
    sidebarOpen,
    terminalOpen,
    rightPaneTab,
    toggleSidebar,
    setRightPaneOpen,
  } = useFocusStore();
  if (!enabled) return null;

  const isChangesTab = rightPaneTab === 'changes';
  const expandLabel = t(isChangesTab ? 'focus.expandChanges' : 'focus.expandTerminal');
  const collapseLabel = t(isChangesTab ? 'focus.collapseChanges' : 'focus.collapseTerminal');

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
    <div data-slot="focus-controls" className="flex min-w-0 items-center gap-1">
      <Tooltip>
        <TooltipTrigger
          render={(
            <AiHeaderIconButton
              type="button"
              aria-label={terminalOpen ? collapseLabel : expandLabel}
              aria-expanded={terminalOpen}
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
