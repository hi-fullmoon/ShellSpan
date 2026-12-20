import React from 'react';
import { cn } from '@/lib/utils';
import { usePlatform } from '@/hooks/usePlatform';
import { SectionNav } from './section-nav';
import { WindowControls } from './window-controls';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { useI18n } from '@/hooks/useI18n';
import { useFocusStore } from '@/stores/focusStore';

function RightSidebarToggleIcon({ open }: { readonly open: boolean }): React.ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-slot="sidebar-toggle-icon"
      data-open={open ? 'true' : 'false'}
    >
      <rect x="3" y="3.5" width="18" height="17" rx="3" />
      {open && (
        <path
          d="M15 3.5h3a3 3 0 0 1 3 3v11a3 3 0 0 1-3 3h-3z"
          fill="currentColor"
          stroke="none"
          data-slot="sidebar-toggle-fill"
        />
      )}
      <path d="M15 3.5v17" />
    </svg>
  );
}

export const TitleBar: React.FC = () => {
  const platform = usePlatform();
  const isMacOS = platform === 'macos';
  const { t } = useI18n();
  const activeSection = useAppStore((state) => state.activeSection);
  const focusEnabled = useFocusStore(state => state.enabled);
  const panelSection = activeSection === 'terminal' ? 'terminal' : 'workbench';
  const aiOpen = useAiPanelStore((state) => (
    activeSection !== 'sftp' && state.panelOpenBySection[panelSection]
  ));
  const toggleAi = useAiPanelStore((state) => state.toggleOpen);
  const aiLabel = activeSection === 'terminal'
    ? t('ai.terminal.toggle')
    : t('ai.workbench.toggle');

  return (
    <div
      className={cn(
        'flex h-10 w-full shrink-0 items-center justify-between border-b border-app-border/50 bg-app-surface/90 backdrop-blur-sm',
        isMacOS ? 'pl-[76px]' : 'pl-2',
      )}
      data-tauri-drag-region
    >
      <SectionNav />
      <div
        className={cn('flex h-full min-w-0 items-center gap-2', isMacOS && 'pr-2')}
        data-slot="titlebar-actions"
      >
        {activeSection !== 'sftp' && !focusEnabled && (
          <Tooltip>
            <TooltipTrigger
              render={(
                <Button
                  variant={aiOpen ? 'secondary' : 'ghost'}
                  size="icon"
                  className="size-7 text-app-text-soft hover:text-app-text-soft"
                  onClick={() => toggleAi(panelSection)}
                  aria-pressed={aiOpen}
                  aria-label={aiLabel}
                  data-ai-mode={panelSection === 'terminal' ? 'agent' : 'ask'}
                  data-shortcut-action="toggleAiPanel"
                  data-shortcut-hint-placement="center"
                />
              )}
            >
              <RightSidebarToggleIcon open={aiOpen} />
            </TooltipTrigger>
            <TooltipContent side="bottom" align="end">{aiLabel}</TooltipContent>
          </Tooltip>
        )}
        {!isMacOS && <WindowControls />}
      </div>
    </div>
  );
};
