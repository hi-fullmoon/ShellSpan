import React from 'react';
import { cn } from '@/lib/utils';
import { getPlatform } from '@/lib/platform';
import { getShortcutKeys } from '@/lib/shortcuts';
import { useI18n } from '@/hooks/useI18n';
import { useTrackpadSafeActivation } from '@/hooks/useTrackpadSafeActivation';
import { Sidebar } from '@/components/layout/app-shell';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { SettingsSection, WorkbenchTab } from '@/types';
import { isPortForwardActive, usePortForwardStore } from '@/stores/portForwardStore';
import { useUpdateStore } from '@/stores/updateStore';
import { useAppStore } from '@/stores/appStore';
import {
  ActivityIcon,
  CableIcon,
  FileTextIcon,
  InfoIcon,
  KeyboardIcon,
  KeyRoundIcon,
  LogOutIcon,
  PaletteIcon,
  PencilIcon,
  RefreshCwIcon,
  ServerIcon,
  SettingsIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import { UserAvatar } from '@/components/workbench/user-avatar';
import { UserProfileDialog } from '@/components/workbench/user-profile-dialog';

interface WorkbenchSidebarProps {
  activeTab: WorkbenchTab;
  onTabChange: (tab: WorkbenchTab) => void;
  onOpenSettings: (section?: SettingsSection) => void;
  onCheckForUpdates: () => void;
  onOpenAbout: () => void;
  onRequestExit: () => void;
}

interface MenuItem {
  key: WorkbenchTab;
  label: string;
  icon: React.ElementType;
  badge?: number;
  badgeTone?: 'destructive' | 'secondary';
}

interface WorkbenchSidebarItemProps {
  item: MenuItem;
  active: boolean;
  onActivate: (tab: WorkbenchTab) => void;
}

const WorkbenchSidebarItem: React.FC<WorkbenchSidebarItemProps> = ({
  item,
  active,
  onActivate,
}) => {
  const Icon = item.icon;
  const activation = useTrackpadSafeActivation(() => onActivate(item.key));

  return (
    <button
      {...activation}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-8 w-full items-center justify-start gap-1 rounded-lg px-2.5 text-[13px] transition-colors [&_svg]:size-4 [&_svg]:shrink-0',
        active
          ? 'bg-app-tab-active font-semibold text-app-tab-accent'
          : 'font-medium text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
    >
      <Icon aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
      {item.badge != null && item.badge > 0 && (
        <span
          className={cn(
            'min-w-5 rounded-full px-1.5 text-center text-[11px] leading-5 font-medium tabular-nums',
            item.badgeTone === 'secondary'
              ? 'bg-primary/10 text-primary'
              : 'bg-destructive text-destructive-foreground',
          )}
          aria-label={item.badge.toString()}
        >
          {item.badge > 99 ? '99+' : item.badge}
        </span>
      )}
    </button>
  );
};

export const WorkbenchSidebar: React.FC<WorkbenchSidebarProps> = ({
  activeTab,
  onTabChange,
  onOpenSettings,
  onCheckForUpdates,
  onOpenAbout,
  onRequestExit,
}) => {
  const { t } = useI18n();
  const settingsShortcut = useAppStore((state) => state.shortcuts.openSettings);
  const shortcutsShortcut = useAppStore((state) => state.shortcuts.openShortcuts);
  const profileName = useAppStore((state) => state.profileName);
  const profileAvatar = useAppStore((state) => state.profileAvatar);
  const [profileDialogOpen, setProfileDialogOpen] = React.useState(false);
  const displayName = profileName || t('workbench.userMenu.name');
  const platform = getPlatform();
  const settingsShortcutLabel = getShortcutKeys(settingsShortcut, platform)
    .join(platform === 'macos' ? '' : '+');
  const shortcutsShortcutLabel = getShortcutKeys(shortcutsShortcut, platform)
    .join(platform === 'macos' ? '' : '+');
  const updatePhase = useUpdateStore((state) => state.phase);
  const checkingForUpdates = updatePhase === 'checking';
  const downloadingUpdate = updatePhase === 'update_available' || updatePhase === 'downloading';
  const updateBusy = checkingForUpdates || downloadingUpdate;
  const activePortForwardCount = usePortForwardStore(
    (state) => state.runtimes.filter(isPortForwardActive).length,
  );
  const items: MenuItem[] = [
    {
      key: 'connections',
      label: t('workbench.connections.title'),
      icon: ServerIcon,
    },
    {
      key: 'portForwards',
      label: t('workbench.portForwards.title'),
      icon: CableIcon,
      badge: activePortForwardCount > 0 ? activePortForwardCount : undefined,
      badgeTone: 'secondary',
    },
    {
      key: 'keychain',
      label: t('workbench.keychain.title'),
      icon: KeyRoundIcon,
    },
    {
      key: 'knownHosts',
      label: t('workbench.knownHosts.title'),
      icon: ShieldCheckIcon,
    },
    {
      key: 'monitor',
      label: t('workbench.monitor.title'),
      icon: ActivityIcon,
    },
    {
      key: 'logs',
      label: t('workbench.logs.title'),
      icon: FileTextIcon,
    },
  ];

  return (
    <Sidebar className="border-r border-border/50 p-2">
      <nav className="flex flex-1 flex-col gap-0.5">
        {items.map((item) => {
          return (
            <WorkbenchSidebarItem
              key={item.key}
              item={item}
              active={activeTab === item.key}
              onActivate={onTabChange}
            />
          );
        })}
      </nav>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              className="h-auto w-full justify-start rounded-lg px-2 py-1.5 data-popup-open:bg-app-tab-active"
              aria-label={t('workbench.userMenu.open')}
            />
          }
        >
          <UserAvatar avatar={profileAvatar} name={displayName} className="size-7 shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 leading-none">
            <span className="max-w-full truncate text-sm font-medium text-foreground">{displayName}</span>
            <span className="max-w-full truncate text-[11px] text-muted-foreground">{t('workbench.userMenu.localProfile')}</span>
          </span>
        </DropdownMenuTrigger>

        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={6}
          className="workbench-user-menu max-h-[calc(100vh-6rem)] w-(--anchor-width) max-w-[calc(100vw-1rem)] overflow-y-auto rounded-2xl border border-border p-1 shadow-[var(--shadow-dialog)] ring-0 backdrop-blur-xl [&_[data-slot=menu-item-label]]:min-w-0 [&_[data-slot=menu-item-label]]:truncate"
        >
          <DropdownMenuGroup>
            <DropdownMenuItem
              className="flex items-center gap-1 px-1.5 pt-1.5 pb-2"
              onClick={() => setProfileDialogOpen(true)}
            >
              <UserAvatar avatar={profileAvatar} name={displayName} className="size-10 shrink-0" iconClassName="size-5" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5 leading-[18px]">
                <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
                <span className="truncate text-xs font-normal text-muted-foreground">{t('workbench.userMenu.localProfile')}</span>
              </span>
              <PencilIcon className="size-3 shrink-0 text-muted-foreground/60 opacity-0 group-hover/dropdown-menu-item:opacity-100 group-focus-visible/dropdown-menu-item:opacity-100" aria-hidden />
              <span className="sr-only">{t('workbench.userMenu.editProfile')}</span>
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuGroup>
            <DropdownMenuItem onClick={() => onOpenSettings('general')}>
              <SettingsIcon aria-hidden />
              {t('workbench.settings.title')}
              <DropdownMenuShortcut aria-hidden>{settingsShortcutLabel}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpenSettings('appearance')}>
              <PaletteIcon aria-hidden />
              {t('settings.appearance.title')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onOpenSettings('shortcuts')}>
              <KeyboardIcon aria-hidden />
              {t('settings.shortcuts.title')}
              {shortcutsShortcutLabel && (
                <DropdownMenuShortcut aria-hidden>{shortcutsShortcutLabel}</DropdownMenuShortcut>
              )}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuGroup>
            <DropdownMenuItem
              closeOnClick={false}
              disabled={updateBusy}
              onClick={onCheckForUpdates}
            >
              {updateBusy
                ? <Spinner />
                : <RefreshCwIcon aria-hidden />}
              {checkingForUpdates
                ? t('workbench.userMenu.checkingUpdate')
                : downloadingUpdate
                  ? t('workbench.userMenu.downloadingUpdate')
                  : t('settings.general.checkUpdate')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onOpenAbout}>
              <InfoIcon aria-hidden />
              {t('workbench.userMenu.about')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onRequestExit}>
              <LogOutIcon aria-hidden />
              {t('workbench.userMenu.quit')}
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <UserProfileDialog open={profileDialogOpen} onOpenChange={setProfileDialogOpen} />
    </Sidebar>
  );
};
