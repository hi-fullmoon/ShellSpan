import React from 'react';
import { FolderIcon, LayoutDashboardIcon, SparklesIcon, SquareTerminalIcon, type LucideIcon } from 'lucide-react';
import { useFocusStore } from '@/stores/focusStore';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/stores/appStore';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { useTrackpadSafeActivation } from '@/hooks/useTrackpadSafeActivation';
import type { AppSection, ShortcutAction } from '@/types';

const SECTION_SHORTCUT_ACTION: Record<AppSection | 'focus', ShortcutAction> = {
  workbench: 'openWorkbench',
  terminal: 'openTerminal',
  sftp: 'openSftp',
  focus: 'toggleFocusMode',
};

interface NavItemProps {
  section: AppSection | 'focus';
  label: string;
  icon: LucideIcon;
}

const NavItem: React.FC<NavItemProps> = ({ section, label, icon: Icon }) => {
  const { locale } = useI18n();
  const platform = usePlatform();
  const trimLabel = platform !== 'macos' && platform !== 'windows';
  const activeSection = useAppStore((state) => state.activeSection);
  const setActiveSection = useAppStore((state) => state.setActiveSection);
  const focusEnabled = useFocusStore(state => state.enabled);
  const active = section === 'focus' ? focusEnabled : !focusEnabled && activeSection === section;
  const activate = React.useCallback(() => {
    if (section === 'focus') useFocusStore.getState().enter();
    else { useFocusStore.getState().leave(); setActiveSection(section); }
  }, [section, setActiveSection]);
  const activation = useTrackpadSafeActivation(activate);

  return (
    <button
      {...activation}
      type="button"
      aria-current={active ? 'page' : undefined}
      data-shortcut-action={SECTION_SHORTCUT_ACTION[section]}
      data-shortcut-hint-placement="bottom-end"
      className={cn(
        'flex min-h-7 min-w-20 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-normal transition-colors',
        active
          ? 'bg-[color-mix(in_srgb,var(--app-surface-muted)_95%,var(--app-text))] text-app-text font-medium dark:bg-app-tab-active'
          : 'text-app-text-soft hover:bg-accent hover:text-app-text',
      )}
    >
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span
        data-label={label}
        className={cn(
          'text-center after:invisible after:block after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)]',
          // The normal line box centers the visible glyphs on macOS and Windows.
          trimLabel && (locale === 'zh-CN' && section !== 'sftp' && section !== 'focus'
            ? 'relative -top-px [text-box:trim-both_text_alphabetic]'
            : '[text-box:trim-both_cap_alphabetic]'),
        )}
      >
        {label}
      </span>
    </button>
  );
};

export const SectionNav: React.FC = () => {
  const { t } = useI18n();
  const showFocusMode = useAppStore(state => state.showFocusMode);

  return (
    <nav aria-label={t('app.primaryNavigation')} className="flex h-full items-center gap-1">
      <NavItem section="workbench" label={t('section.workbench')} icon={LayoutDashboardIcon} />
      <NavItem section="terminal" label={t('section.terminal')} icon={SquareTerminalIcon} />
      <NavItem section="sftp" label={t('section.sftp')} icon={FolderIcon} />
      {showFocusMode && <NavItem section="focus" label={t('section.focus')} icon={SparklesIcon} />}
    </nav>
  );
};
