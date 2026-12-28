import React from 'react';
import { cn } from '@/lib/utils';
import { usePlatform } from '@/hooks/usePlatform';
import { SectionNav } from './section-nav';
import { WindowControls } from './window-controls';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { getShortcutKeys } from '@/lib/shortcuts';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useI18n } from '@/hooks/useI18n';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';

function RightSidebarToggleIcon({ open }: { readonly open: boolean }): React.ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-slot="sidebar-toggle-icon"
      data-open={open ? 'true' : 'false'}
    >
      <rect x="2.5" y="3" width="19" height="18" rx="4" />
      {open ? (
        <rect
          x="14"
          y="6"
          width="4.5"
          height="12"
          rx="1.5"
          fill="currentColor"
          stroke="none"
          data-slot="sidebar-toggle-fill"
        />
      ) : (
        <line
          x1="17.6"
          y1="6.9"
          x2="17.6"
          y2="17.1"
          data-slot="sidebar-toggle-line"
        />
      )}
    </svg>
  );
}

export const TitleBar: React.FC = () => {
  const platform = usePlatform();
  const isMacOS = platform === 'macos';
  const { t } = useI18n();
  const activeSection = useAppStore((state) => state.activeSection);
  const agentWorkspaceEnabled = useAgentWorkspaceStore(state => state.enabled);
  const panelSection = activeSection === 'terminal' ? 'terminal' : 'workbench';
  const aiOpen = useAiPanelStore((state) => (
    activeSection !== 'sftp' && state.panelOpenBySection[panelSection]
  ));
  const toggleAi = useAiPanelStore((state) => state.toggleOpen);
  const aiLabel = activeSection === 'terminal'
    ? t('ai.terminal.toggle')
    : t('ai.workbench.toggle');
  const toggleAiBinding = useAppStore(
    (state) => state.shortcuts.toggleAiPanel ?? DEFAULT_SHORTCUTS.toggleAiPanel,
  );
  const toggleAiShortcut = toggleAiBinding
    ? getShortcutKeys(toggleAiBinding, platform).join(platform === 'macos' ? '' : '+')
    : '';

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
        {activeSection !== 'sftp' && !agentWorkspaceEnabled && (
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
                />
              )}
            >
              <RightSidebarToggleIcon open={aiOpen} />
            </TooltipTrigger>
            <TooltipContent side="bottom" align="end">
              <span>{aiLabel}</span>
              {toggleAiShortcut && (
                <Kbd className="in-data-[slot=tooltip-content]:bg-muted in-data-[slot=tooltip-content]:text-muted-foreground">
                  {toggleAiShortcut}
                </Kbd>
              )}
            </TooltipContent>
          </Tooltip>
        )}
        {!isMacOS && <WindowControls />}
      </div>
    </div>
  );
};
