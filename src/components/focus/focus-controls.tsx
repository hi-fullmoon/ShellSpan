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
  const { enabled, sidebarOpen, terminalOpen, toggleSidebar, setTerminalOpen } = useFocusStore();
  if (!enabled) return null;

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
                aria-label={t('focus.expandTerminal')}
                aria-expanded={false}
                onClick={() => setTerminalOpen(true)}
              />
            )}
          >
            <PanelRightOpenIcon />
          </TooltipTrigger>
          <TooltipContent>{t('focus.expandTerminal')}</TooltipContent>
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
              aria-label={t(terminalOpen ? 'focus.collapseTerminal' : 'focus.expandTerminal')}
              aria-expanded={terminalOpen}
              onClick={() => setTerminalOpen(!terminalOpen)}
            />
          )}
        >
          {terminalOpen ? <PanelRightCloseIcon /> : <PanelRightOpenIcon />}
        </TooltipTrigger>
        <TooltipContent>
          {t(terminalOpen ? 'focus.collapseTerminal' : 'focus.expandTerminal')}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}
