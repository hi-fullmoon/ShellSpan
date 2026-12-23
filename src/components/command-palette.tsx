import React from 'react';
import {
  BotIcon,
  CableIcon,
  CircleDotIcon,
  DownloadIcon,
  FolderOpenIcon,
  FolderSyncIcon,
  HardDriveIcon,
  InfoIcon,
  KeyboardIcon,
  LogsIcon,
  LockIcon,
  MessageSquarePlusIcon,
  MonitorIcon,
  NetworkIcon,
  PaletteIcon,
  PanelBottomIcon,
  PanelLeftIcon,
  PanelRightIcon,
  RadioTowerIcon,
  SearchIcon,
  ServerIcon,
  Settings2Icon,
  SettingsIcon,
  SparklesIcon,
  SquareIcon,
  SquareTerminalIcon,
  WrenchIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Kbd } from '@/components/ui/kbd';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { useToast } from '@/hooks/useToast';
import { getShortcutKeys } from '@/lib/shortcuts';
import { openHostPath } from '@/lib/host/host-navigation';
import {
  invokeGetTerminalRecordingStatus,
  invokeListSftpBookmarks,
  isTauriRuntime,
  type TerminalExportFormat,
  type TerminalRecordingFormat,
} from '@/lib/ipc/tauri';
import {
  changeTerminalRecording,
  exportTerminalOutput,
  isTerminalRecordingBusy,
  subscribeTerminalRecordingBusy,
} from '@/lib/terminal/terminal-buffer-export';
import type { LocaleKey } from '@/locales';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { dispatchAppAction, switchSftpConnection } from '@/lib/app-actions/registry';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { isPortForwardActive, usePortForwardStore } from '@/stores/portForwardStore';
import { useProfileStore } from '@/stores/profileStore';
import { useSftpStore, type SftpConnection } from '@/stores/sftpStore';
import { useTerminalStore } from '@/stores/terminalStore';
import { terminalRegistry } from '@/components/terminal/registry/terminal-registry';
import { canSplitTerminalPane, getTerminalGroups } from '@/components/terminal/terminal-split';
import type { TerminalSession } from '@/stores/terminalStore';
import type {
  AppSection,
  ConnectionProfile,
  PortForwardRuntime,
  SettingsSection,
  SftpBookmarkRow,
  WorkbenchTab,
} from '@/types';

type PaletteGroup =
  | 'navigation'
  | 'connection'
  | 'session'
  | 'bookmark'
  | 'forward'
  | 'settings';

export interface CommandPaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  detail?: string;
  keywords: string;
  icon: React.ElementType;
  disabled?: boolean;
  disabledReason?: string;
  run: () => void | Promise<void>;
}

export interface ProfileBookmark {
  profileId: string;
  bookmark: SftpBookmarkRow;
}

interface BuildCommandPaletteItemsOptions {
  profiles: ConnectionProfile[];
  terminalSessions: TerminalSession[];
  activeTerminalSessionId: string | null;
  sftpConnections: SftpConnection[];
  bookmarks: ProfileBookmark[];
  portForwardRuntimes: PortForwardRuntime[];
  label: (key: LocaleKey, values?: Record<string, string | number>) => string;
  navigate: (section: AppSection, tab?: WorkbenchTab) => void;
  openSettings: (section: SettingsSection) => void;
  connect: (profileId: string, target: 'terminal' | 'sftp') => void;
  openHostTool: (profileId: string, tool: 'overview' | 'portForward') => void;
  switchTerminal: (sessionId: string) => void;
  switchSftp: (connectionId: string) => void;
  openBookmark: (profile: ConnectionProfile, bookmark: SftpBookmarkRow) => void;
  splitTerminal: (direction: 'right' | 'bottom') => void;
  canSplitTerminal?: (direction: 'right' | 'bottom') => boolean;
  startForward: (profile: ConnectionProfile, ruleId: string) => void | Promise<void>;
  exportTerminal?: (sessionId: string, format: TerminalExportFormat) => void | Promise<void>;
  changeTerminalRecording?: (sessionId: string, format?: TerminalRecordingFormat) => void | Promise<void>;
  recordingBusy?: boolean;
  agentWorkspaceEnabled?: boolean;
  showAgentWorkspace?: boolean;
  toggleAiPanel?: () => void;
  newAiSession?: () => void;
  toggleAgentWorkspace?: () => void;
  toggleAgentWorkspaceSidebar?: () => void;
}

const SETTINGS: Array<{ id: SettingsSection; icon: React.ElementType }> = [
  { id: 'general', icon: Settings2Icon },
  { id: 'appearance', icon: PaletteIcon },
  { id: 'terminal', icon: SquareTerminalIcon },
  { id: 'sftp', icon: FolderSyncIcon },
  { id: 'ai', icon: BotIcon },
  { id: 'network', icon: NetworkIcon },
  { id: 'storage', icon: HardDriveIcon },
  { id: 'shortcuts', icon: KeyboardIcon },
];

export async function loadCommandPaletteBookmarks(
  profiles: ConnectionProfile[],
): Promise<ProfileBookmark[]> {
  const endpointProfiles = new Map<string, ConnectionProfile[]>();
  for (const profile of profiles) {
    const endpoint = `${profile.username}\u0000${profile.host}\u0000${profile.port}`;
    endpointProfiles.set(endpoint, [...(endpointProfiles.get(endpoint) ?? []), profile]);
  }
  const rows = await Promise.all([...endpointProfiles.values()].map(async (endpointGroup) => {
    const profile = endpointGroup[0];
    if (!profile) return [];
    try {
      const bookmarks = await invokeListSftpBookmarks(
        profile.host,
        profile.port,
        profile.username,
      );
      return endpointGroup.flatMap((candidate) => (
        bookmarks.map((bookmark) => ({ profileId: candidate.id, bookmark }))
      ));
    } catch {
      return [];
    }
  }));
  return rows.flat();
}

export function buildCommandPaletteItems({
  profiles,
  terminalSessions,
  activeTerminalSessionId,
  sftpConnections,
  bookmarks,
  portForwardRuntimes,
  label,
  navigate,
  openSettings,
  connect,
  openHostTool,
  switchTerminal,
  switchSftp,
  openBookmark,
  splitTerminal,
  canSplitTerminal,
  startForward,
  exportTerminal,
  changeTerminalRecording,
  recordingBusy,
  agentWorkspaceEnabled = false,
  showAgentWorkspace = true,
  toggleAiPanel,
  newAiSession,
  toggleAgentWorkspace,
  toggleAgentWorkspaceSidebar,
}: BuildCommandPaletteItemsOptions): CommandPaletteItem[] {
  const navigation: CommandPaletteItem[] = [
    ['workbench', 'workbench', undefined, WrenchIcon],
    ['terminal', 'terminal', undefined, SquareTerminalIcon],
    ['sftp', 'sftp', undefined, FolderSyncIcon],
    ['portForwards', 'workbench', 'portForwards', CableIcon],
    ['logs', 'workbench', 'logs', LogsIcon],
    ['monitor', 'workbench', 'monitor', MonitorIcon],
  ].map(([id, section, tab, icon]) => ({
    id: `navigation-${String(id)}`,
    group: 'navigation' as const,
    label: label(`commandPalette.action.${String(id)}` as LocaleKey),
    keywords: `${String(id)} ${String(section)} ${String(tab ?? '')}`,
    icon: icon as React.ElementType,
    run: () => navigate(section as AppSection, tab as WorkbenchTab | undefined),
  }));

  navigation.push({
    id: 'navigation-settings',
    group: 'navigation',
    label: label('commandPalette.action.settings'),
    keywords: 'settings preferences',
    icon: SettingsIcon,
    run: () => openSettings('general'),
  });

  navigation.push(
    {
      id: 'ai-toggle-panel',
      group: 'navigation',
      label: label('commandPalette.action.toggleAiPanel'),
      keywords: 'ai agent assistant chat panel toggle sidebar 助手 面板 对话',
      icon: BotIcon,
      run: () => {
        if (toggleAiPanel) {
          toggleAiPanel();
        } else {
          const agentWorkspace = useAgentWorkspaceStore.getState();
          const section = useAppStore.getState().activeSection === 'terminal' ? 'terminal' : 'workbench';
          if (agentWorkspace.enabled) {
            const nextOpen = !agentWorkspace.terminalOpen;
            agentWorkspace.setRightPaneOpen(nextOpen);
            if (!nextOpen) {
              requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
            }
          } else {
            useAiPanelStore.getState().toggleOpen(section);
          }
        }
      },
    },
    {
      id: 'ai-new-session',
      group: 'navigation',
      label: label('commandPalette.action.newAiSession'),
      keywords: 'ai agent new conversation session chat reset 新建 对话 会话 助手',
      icon: MessageSquarePlusIcon,
      run: () => {
        if (newAiSession) {
          newAiSession();
        } else if (useAgentWorkspaceStore.getState().enabled) {
          useAiPanelStore.getState().requestNewSession('agentWorkspace');
        } else {
          const section = useAppStore.getState().activeSection === 'terminal' ? 'terminal' : 'workbench';
          useAiPanelStore.getState().setOpen(true, section);
          useAiPanelStore.getState().requestNewSession(section);
        }
      },
    },
  );

  if (showAgentWorkspace || agentWorkspaceEnabled) {
    navigation.push({
      id: 'ai-toggle-agent-workspace',
      group: 'navigation',
      label: label(agentWorkspaceEnabled ? 'commandPalette.action.exitAgentWorkspace' : 'commandPalette.action.enterAgentWorkspace'),
      keywords: 'ai agent workspace mode fullscreen 工作区 模式 专注',
      icon: SparklesIcon,
      run: () => {
        if (toggleAgentWorkspace) {
          toggleAgentWorkspace();
        } else {
          const agentWorkspace = useAgentWorkspaceStore.getState();
          if (agentWorkspace.enabled) agentWorkspace.leave();
          else if (showAgentWorkspace) agentWorkspace.enter();
        }
      },
    });
  }

  if (agentWorkspaceEnabled) {
    navigation.push({
      id: 'ai-toggle-agent-workspace-sidebar',
      group: 'navigation',
      label: label('commandPalette.action.toggleAgentWorkspaceSidebar'),
      keywords: 'ai agent workspace project sidebar left panel toggle 项目 侧栏 左侧栏 侧边栏',
      icon: PanelLeftIcon,
      run: () => {
        if (toggleAgentWorkspaceSidebar) {
          toggleAgentWorkspaceSidebar();
        } else {
          useAgentWorkspaceStore.getState().toggleSidebar();
        }
      },
    });
  }

  const activeTerminal = terminalSessions.find((session) => session.sessionId === activeTerminalSessionId);
  if (activeTerminal && !activeTerminal.pendingConnection) {
    navigation.push({
      id: 'terminal-toggle-read-only',
      group: 'navigation',
      label: label(activeTerminal.readOnly ? 'terminal.inputLock.unlock' : 'terminal.inputLock.lock'),
      keywords: 'terminal input lock read only',
      icon: LockIcon,
      run: () => useTerminalStore.getState().toggleReadOnly(activeTerminal.sessionId),
    });
    navigation.push({
      id: 'terminal-export-ansi',
      group: 'navigation',
      label: label('terminal.recording.exportAnsi'),
      detail: activeTerminal.title,
      keywords: 'terminal export ansi formatting color output 导出 终端 输出 格式',
      icon: DownloadIcon,
      run: () => exportTerminal?.(activeTerminal.sessionId, 'ansi'),
    });
    if (activeTerminal.recording) {
      navigation.push({
        id: 'terminal-recording-stop',
        group: 'navigation',
        label: label('terminal.recording.stop'),
        detail: activeTerminal.title,
        keywords: 'terminal recording stop asciinema log 停止 录制 日志',
        icon: SquareIcon,
        disabled: Boolean(recordingBusy),
        run: () => changeTerminalRecording?.(activeTerminal.sessionId),
      });
    } else {
      const disconnected = activeTerminal.status !== 'connected';
      navigation.push({
        id: 'terminal-recording-cast',
        group: 'navigation',
        label: label('terminal.recording.startCast'),
        detail: activeTerminal.title,
        keywords: 'terminal record asciinema cast recording session 录制 会话',
        icon: CircleDotIcon,
        disabled: disconnected || Boolean(recordingBusy),
        disabledReason: disconnected ? label('terminal.recording.requiresConnection') : undefined,
        run: () => changeTerminalRecording?.(activeTerminal.sessionId, 'asciinema-v2'),
      });
    }
  }
  if (terminalSessions.filter((session) => session.status === 'connected' && !session.pendingConnection).length >= 2) navigation.push({
    id: 'terminal-configure-broadcast',
    group: 'navigation',
    label: label('terminal.broadcast.configure'),
    keywords: 'terminal broadcast input synchronize panes',
    icon: RadioTowerIcon,
    run: () => {
      const agentWorkspace = useAgentWorkspaceStore.getState();
      if (agentWorkspace.enabled && !agentWorkspace.terminalOpen) agentWorkspace.setTerminalOpen(true);
      useAppStore.getState().setActiveSection('terminal');
      requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:configure-terminal-broadcast')));
    },
  });
  const canSplit = (direction: 'right' | 'bottom'): boolean =>
    canSplitTerminal?.(direction) ?? Boolean(activeTerminal && !activeTerminal.pendingConnection
      && (terminalSessions.length > 1 || (activeTerminal.host === 'local' && activeTerminal.port === 0)
        || profiles.some((profile) => profile.id === activeTerminal.profileId)));
  navigation.push(
    {
      id: 'terminal-split-right',
      group: 'navigation',
      label: label('commandPalette.action.splitRight'),
      keywords: 'terminal split pane right vertical',
      icon: PanelRightIcon,
      disabled: !canSplit('right'),
      disabledReason: !canSplit('right') ? label('commandPalette.disabled.split') : undefined,
      run: () => splitTerminal('right'),
    },
    {
      id: 'terminal-split-bottom',
      group: 'navigation',
      label: label('commandPalette.action.splitBottom'),
      keywords: 'terminal split pane bottom horizontal down',
      icon: PanelBottomIcon,
      disabled: !canSplit('bottom'),
      disabledReason: !canSplit('bottom') ? label('commandPalette.disabled.split') : undefined,
      run: () => splitTerminal('bottom'),
    },
  );

  const connections = profiles.flatMap((profile): CommandPaletteItem[] => [
    {
      id: `profile-terminal-${profile.id}`,
      group: 'connection',
      label: `${label('commandPalette.action.connectTerminal')}: ${profile.name}`,
      detail: `${profile.username}@${profile.host}:${profile.port}`,
      keywords: `${profile.name} ${profile.host} ${profile.username} ssh terminal`,
      icon: SquareTerminalIcon,
      run: () => connect(profile.id, 'terminal'),
    },
    {
      id: `profile-sftp-${profile.id}`,
      group: 'connection',
      label: `${label('commandPalette.action.connectSftp')}: ${profile.name}`,
      detail: `${profile.username}@${profile.host}:${profile.port}`,
      keywords: `${profile.name} ${profile.host} ${profile.username} sftp files`,
      icon: ServerIcon,
      run: () => connect(profile.id, 'sftp'),
    },
    {
      id: `profile-overview-${profile.id}`,
      group: 'connection',
      label: `${label('commandPalette.action.hostOverview')}: ${profile.name}`,
      detail: `${profile.username}@${profile.host}:${profile.port}`,
      keywords: `${profile.name} ${profile.host} overview health diagnostic`,
      icon: InfoIcon,
      run: () => openHostTool(profile.id, 'overview'),
    },
    {
      id: `profile-port-forward-${profile.id}`,
      group: 'connection',
      label: `${label('commandPalette.action.manageForwards')}: ${profile.name}`,
      detail: `${profile.username}@${profile.host}:${profile.port}`,
      keywords: `${profile.name} ${profile.host} port forward tunnel`,
      icon: CableIcon,
      run: () => openHostTool(profile.id, 'portForward'),
    },
  ]);

  const openTerminalSessions = terminalSessions.map((session): CommandPaletteItem => ({
    id: `terminal-session-${session.sessionId}`,
    group: 'session',
    label: `${label('commandPalette.action.switchTerminal')}: ${session.title}`,
    detail: `${session.username}@${session.host}${session.port ? `:${session.port}` : ''}`,
    keywords: `${session.title} ${session.host} ${session.username} terminal session ${session.status}`,
    icon: SquareTerminalIcon,
    run: () => switchTerminal(session.sessionId),
  }));

  const openSftpSessions = sftpConnections.map((connection): CommandPaletteItem => ({
    id: `sftp-session-${connection.id}`,
    group: 'session',
    label: `${label('commandPalette.action.switchSftp')}: ${connection.title}`,
    detail: connection.localOnly
      ? label('commandPalette.detail.localFiles')
      : `${connection.connection.username}@${connection.connection.host}:${connection.connection.port}`,
    keywords: `${connection.title} ${connection.connection.host} ${connection.connection.username} ${connection.leftTitle ?? ''} ${connection.leftConnection?.host ?? ''} ${connection.leftConnection?.username ?? ''} sftp files session`,
    icon: FolderSyncIcon,
    run: () => switchSftp(connection.id),
  }));

  const bookmarkItems = bookmarks.flatMap(({ profileId, bookmark }): CommandPaletteItem[] => {
    const profile = profiles.find((candidate) => candidate.id === profileId);
    if (!profile) return [];
    return [{
      id: `bookmark-${profileId}-${bookmark.id}`,
      group: 'bookmark',
      label: `${label('commandPalette.action.openBookmark')}: ${bookmark.label || bookmark.path}`,
      detail: `${profile.name} · ${bookmark.path}`,
      keywords: `${profile.name} ${profile.host} ${bookmark.path} ${bookmark.label ?? ''} bookmark directory path sftp`,
      icon: FolderOpenIcon,
      run: () => openBookmark(profile, bookmark),
    }];
  });

  const forwards = profiles.flatMap((profile) => (
    (profile.portForwards ?? []).map((rule): CommandPaletteItem => {
      const active = portForwardRuntimes.some((runtime) => (
        runtime.profileId === profile.id
        && runtime.configId === rule.id
        && isPortForwardActive(runtime)
      ));
      return {
        id: `forward-${profile.id}-${rule.id}`,
        group: 'forward',
        label: `${label('commandPalette.action.startForward')}: ${rule.name}`,
        detail: rule.kind === 'dynamic' ? `${profile.name} · SOCKS5 · 127.0.0.1:${rule.localPort}`
          : `${profile.name} · ${rule.kind === 'local' ? rule.localPort : rule.remotePort} → ${rule.remoteHost}:${rule.remotePort}`,
        keywords: `${profile.name} ${profile.host} ${rule.name} ${rule.kind} port forward tunnel`,
        icon: CableIcon,
        disabled: active,
        disabledReason: active ? label('commandPalette.disabled.forwardActive') : undefined,
        run: () => startForward(profile, rule.id),
      };
    })
  ));

  const settings = SETTINGS.map(({ id, icon }): CommandPaletteItem => ({
    id: `settings-${id}`,
    group: 'settings',
    label: label(`settings.${id}.title` as LocaleKey),
    detail: label('commandPalette.detail.settings'),
    keywords: `${id} settings preferences configuration ${label(`settings.${id}.title` as LocaleKey)}`,
    icon,
    run: () => openSettings(id),
  }));

  return [
    ...navigation,
    ...connections,
    ...openTerminalSessions,
    ...openSftpSessions,
    ...bookmarkItems,
    ...forwards,
    ...settings,
  ];
}

function matchesQuery(item: CommandPaletteItem, query: string): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  const haystack = `${item.label} ${item.detail ?? ''} ${item.keywords}`.toLocaleLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function findEnabledItemIndex(
  items: CommandPaletteItem[],
  currentIndex: number,
  direction: 1 | -1,
): number {
  if (items.length === 0 || items.every((item) => item.disabled)) return 0;
  for (let offset = 1; offset <= items.length; offset += 1) {
    const index = (currentIndex + direction * offset + items.length) % items.length;
    if (!items[index]?.disabled) return index;
  }
  return 0;
}

export const CommandPalette: React.FC<{ defaultOpen?: boolean }> = ({ defaultOpen = false }) => {
  const { t } = useI18n();
  const platform = usePlatform();
  const { error: showError } = useToast();
  const commandPaletteShortcut = useAppStore(
    (state) => state.shortcuts.openCommandPalette ?? DEFAULT_SHORTCUTS.openCommandPalette,
  );
  const shortcutLabel = commandPaletteShortcut
    ? getShortcutKeys(commandPaletteShortcut, platform).join(' ')
    : '';
  const activeSection = useAppStore((state) => state.activeSection);
  const showAgentWorkspace = useAppStore((state) => state.showAgentWorkspace);
  const agentWorkspaceEnabled = useAgentWorkspaceStore((state) => state.enabled);
  const profiles = useProfileStore((state) => state.profiles);
  const terminalSessions = useTerminalStore((state) => state.sessions);
  const activeTerminalSessionId = useTerminalStore((state) => state.activeSessionId);
  const terminalSplit = useTerminalStore((state) => state.workspaceSplit);
  const sftpConnections = useSftpStore((state) => state.connections);
  const portForwardRuntimes = usePortForwardStore((state) => state.runtimes);
  const [open, setOpen] = React.useState(defaultOpen);
  const [query, setQuery] = React.useState('');
  const [activeIndex, setActiveIndex] = React.useState(0);
  const [bookmarks, setBookmarks] = React.useState<ProfileBookmark[]>([]);
  const recordingBusy = React.useSyncExternalStore(
    subscribeTerminalRecordingBusy,
    () => isTerminalRecordingBusy(activeTerminalSessionId),
  );
  const activeTerminalConnected = terminalSessions.some(
    (session) => session.sessionId === activeTerminalSessionId && session.status === 'connected',
  );

  React.useEffect(() => {
    const handleOpen = (): void => setOpen(true);
    document.addEventListener('shellspan:open-command-palette', handleOpen);
    return () => document.removeEventListener('shellspan:open-command-palette', handleOpen);
  }, []);

  React.useEffect(() => {
    if (!open || !activeTerminalSessionId || !activeTerminalConnected || !isTauriRuntime()) return;
    let cancelled = false;
    void invokeGetTerminalRecordingStatus(activeTerminalSessionId).then((status) => {
      if (!cancelled) useTerminalStore.getState().setRecording(activeTerminalSessionId, status ?? undefined);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [open, activeTerminalSessionId, activeTerminalConnected]);

  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void loadCommandPaletteBookmarks(profiles).then((loaded) => {
      if (!cancelled) setBookmarks(loaded);
    });
    return () => { cancelled = true; };
  }, [open, profiles]);

  const items = React.useMemo(
    () => buildCommandPaletteItems({
      profiles,
      terminalSessions,
      activeTerminalSessionId,
      sftpConnections,
      bookmarks,
      portForwardRuntimes,
      label: t,
      navigate: (section, tab) => {
        dispatchAppAction(
          { type: 'navigateSection', section, workbenchTab: tab },
          { source: 'palette' },
        );
      },
      openSettings: (section) => {
        dispatchAppAction(
          { type: 'navigateSettings', settingsSection: section },
          { source: 'palette' },
        );
      },
      connect: (profileId, target) => {
        document.dispatchEvent(new CustomEvent('shellspan:connect-profile', {
          detail: { profileId, target },
        }));
      },
      openHostTool: (profileId, tool) => {
        dispatchAppAction(
          { type: 'openHostTool', profileId, tool },
          { source: 'palette' },
        );
      },
      switchTerminal: (sessionId) => {
        const result = dispatchAppAction(
          { type: 'focusTerminal', terminalSessionId: sessionId },
          { source: 'palette' },
        );
        if (result.status !== 'applied') {
          useTerminalStore.getState().setActiveSession(sessionId);
          useAppStore.getState().setActiveSection('terminal');
        }
      },
      switchSftp: (connectionId) => {
        switchSftpConnection(connectionId);
      },
      openBookmark: (profile, bookmark) => {
        openHostPath(profile, bookmark.path);
      },
      splitTerminal: (direction) => {
        useAppStore.getState().setActiveSection('terminal');
        requestAnimationFrame(() => document.dispatchEvent(new CustomEvent('shellspan:split-terminal-pane', {
          detail: { direction },
        })));
      },
      canSplitTerminal: (direction) => {
        const session = terminalSessions.find((item) => item.sessionId === activeTerminalSessionId);
        if (!session || session.pendingConnection) return false;
        const group = terminalSplit && getTerminalGroups(terminalSplit)
          .find((item) => item.sessionIds.includes(session.sessionId));
        const area = document.querySelector('[data-terminal-workspace-area]');
        const groupElement = group ? Array.from(area?.querySelectorAll<HTMLElement>('[data-terminal-group]') ?? [])
          .find((element) => element.dataset.terminalGroup === group.id) : area;
        return canSplitTerminalPane(direction, groupElement?.querySelector('[data-terminal-content]'))
          && ((group ? group.sessionIds.length : terminalSessions.length) > 1
            || (session.host === 'local' && session.port === 0)
            || profiles.some((profile) => profile.id === session.profileId));
      },
      startForward: async (profile, ruleId) => {
        const rule = profile.portForwards?.find((candidate) => candidate.id === ruleId);
        if (rule) await usePortForwardStore.getState().startRule(profile, rule, 'manual');
      },
      exportTerminal: (sessionId, format) => {
        const terminal = terminalRegistry.get(sessionId)?.terminal;
        if (terminal) return exportTerminalOutput(terminal, format, t);
      },
      changeTerminalRecording: (sessionId, format) => {
        const terminal = terminalRegistry.get(sessionId)?.terminal;
        return changeTerminalRecording(sessionId, terminal, format, t);
      },
      recordingBusy,
      agentWorkspaceEnabled,
      showAgentWorkspace,
      toggleAiPanel: () => {
        const agentWorkspace = useAgentWorkspaceStore.getState();
        const section = activeSection === 'terminal' ? 'terminal' : 'workbench';
        if (agentWorkspace.enabled) {
          const nextOpen = !agentWorkspace.terminalOpen;
          agentWorkspace.setRightPaneOpen(nextOpen);
          if (nextOpen) {
            const updatedAgentWorkspace = useAgentWorkspaceStore.getState();
            if (updatedAgentWorkspace.rightPaneTab === 'terminal') {
              const targetId = useTerminalStore.getState().activeSessionId ?? updatedAgentWorkspace.targetSessionId;
              if (targetId) {
                requestAnimationFrame(() => terminalRegistry.get(targetId)?.focus());
              }
            }
          } else {
            requestAnimationFrame(() => document.dispatchEvent(new Event('shellspan:focus-ai-composer')));
          }
          return;
        }
        if (activeSection !== 'terminal' && activeSection !== 'workbench') {
          dispatchAppAction(
            { type: 'navigateSection', section },
            { source: 'palette' },
          );
          useAiPanelStore.getState().setOpen(true, section);
          return;
        }
        useAiPanelStore.getState().toggleOpen(section);
      },
      newAiSession: () => {
        if (useAgentWorkspaceStore.getState().enabled) {
          useAiPanelStore.getState().requestNewSession('agentWorkspace');
          return;
        }
        const section = activeSection === 'terminal' ? 'terminal' : 'workbench';
        if (activeSection !== 'terminal' && activeSection !== 'workbench') {
          dispatchAppAction(
            { type: 'navigateSection', section },
            { source: 'palette' },
          );
        }
        useAiPanelStore.getState().setOpen(true, section);
        useAiPanelStore.getState().requestNewSession(section);
      },
      toggleAgentWorkspace: () => {
        const agentWorkspace = useAgentWorkspaceStore.getState();
        if (agentWorkspace.enabled) agentWorkspace.leave();
        else if (useAppStore.getState().showAgentWorkspace) agentWorkspace.enter();
      },
      toggleAgentWorkspaceSidebar: () => {
        const agentWorkspace = useAgentWorkspaceStore.getState();
        if (agentWorkspace.enabled) agentWorkspace.toggleSidebar();
      },
    }),
    [
      activeSection,
      bookmarks,
      agentWorkspaceEnabled,
      portForwardRuntimes,
      profiles,
      recordingBusy,
      sftpConnections,
      showError,
      showAgentWorkspace,
      t,
      terminalSessions,
      activeTerminalSessionId,
      terminalSplit,
      open,
    ],
  );
  const filteredItems = React.useMemo(
    () => items.filter((item) => matchesQuery(item, query)),
    [items, query],
  );

  const listRef = React.useRef<HTMLDivElement>(null);
  const shouldScrollActiveRef = React.useRef(false);
  const lastPointerRef = React.useRef<{ x: number; y: number } | null>(null);
  const keyboardNavActiveRef = React.useRef(false);

  React.useEffect(() => {
    if (!open) {
      lastPointerRef.current = null;
      keyboardNavActiveRef.current = false;
    }
  }, [open]);

  React.useEffect(() => {
    shouldScrollActiveRef.current = false;
    const firstEnabled = filteredItems.findIndex((item) => !item.disabled);
    setActiveIndex(firstEnabled >= 0 ? firstEnabled : 0);
  }, [filteredItems, open, query]);

  const moveSelection = React.useCallback((direction: 1 | -1): void => {
    shouldScrollActiveRef.current = true;
    keyboardNavActiveRef.current = true;
    setActiveIndex((index) => findEnabledItemIndex(filteredItems, index, direction));
  }, [filteredItems]);

  const handleItemMouseMove = React.useCallback((event: React.MouseEvent, itemIndex: number): void => {
    const last = lastPointerRef.current;
    const next = { x: event.clientX, y: event.clientY };
    if (last && last.x === next.x && last.y === next.y) return;
    if (keyboardNavActiveRef.current && !last) {
      lastPointerRef.current = next;
      return;
    }
    keyboardNavActiveRef.current = false;
    lastPointerRef.current = next;
    shouldScrollActiveRef.current = false;
    setActiveIndex(itemIndex);
  }, []);

  React.useEffect(() => {
    if (!shouldScrollActiveRef.current) return;
    shouldScrollActiveRef.current = false;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${activeIndex}"]`)
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, filteredItems]);

  const runItem = React.useCallback((item: CommandPaletteItem | undefined): void => {
    if (!item || item.disabled) return;
    setOpen(false);
    setQuery('');
    void Promise.resolve()
      .then(() => item.run())
      .catch(() => showError(t('commandPalette.actionFailed')));
  }, [showError, t]);

  const groups: PaletteGroup[] = [
    'navigation',
    'connection',
    'session',
    'bookmark',
    'forward',
    'settings',
  ];

  return (<>
    <Dialog open={open} onOpenChange={(nextOpen) => {
      setOpen(nextOpen);
      if (!nextOpen) setQuery('');
    }}>
      <DialogContent
        className="top-[12vh] flex h-[76vh] max-h-[76vh] w-[calc(100%-2rem)] max-w-2xl translate-y-0 flex-col gap-0 overflow-hidden p-0"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          const key = event.key.toLocaleLowerCase();
          const isCtrlOnly = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
          if (event.key === 'ArrowDown' || (isCtrlOnly && (key === 'j' || key === 'n'))) {
            event.preventDefault();
            moveSelection(1);
          } else if (event.key === 'ArrowUp' || (isCtrlOnly && (key === 'k' || key === 'p'))) {
            event.preventDefault();
            moveSelection(-1);
          }
        }}
      >
        <DialogHeader className="shrink-0 px-4 pb-3 pt-4 pr-12">
          <DialogTitle>{t('commandPalette.title')}</DialogTitle>
          <DialogDescription>{t('commandPalette.description')}</DialogDescription>
        </DialogHeader>

        <div className="shrink-0 px-4 pb-4">
          <InputGroup className="h-10">
            <InputGroupInput
              autoFocus
              aria-label={t('commandPalette.title')}
              placeholder={t('commandPalette.placeholder')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  runItem(filteredItems[activeIndex]);
                }
              }}
            />
            <InputGroupAddon align="inline-start"><SearchIcon /></InputGroupAddon>
            {shortcutLabel && (
              <InputGroupAddon align="inline-end">
                <Kbd aria-label={t('commandPalette.shortcut')}>{shortcutLabel}</Kbd>
              </InputGroupAddon>
            )}
          </InputGroup>
        </div>

        <Separator className="data-horizontal:border-border/65" />
        <ScrollArea className="min-h-0 flex-1">
          <div ref={listRef} className="flex flex-col gap-2 px-4 py-3">
            {filteredItems.length === 0 ? (
              <div className="flex min-h-32 flex-col items-center justify-center gap-1 p-6 text-center">
                <p className="text-sm font-medium">{t('commandPalette.noResults')}</p>
                <p className="text-xs text-muted-foreground">{t('commandPalette.noResultsHint')}</p>
              </div>
            ) : groups.map((group) => {
              const groupItems = filteredItems.filter((item) => item.group === group);
              if (groupItems.length === 0) return null;
              return (
                <section key={group} aria-label={t(`commandPalette.group.${group}`)} className="flex flex-col gap-1">
                  <h3 className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
                    {t(`commandPalette.group.${group}`)}
                  </h3>
                  <div className="flex flex-col gap-0.5">
                    {groupItems.map((item) => {
                      const itemIndex = filteredItems.indexOf(item);
                      const selected = itemIndex === activeIndex;
                      const Icon = item.icon;
                      return (
                        <Button
                          key={item.id}
                          data-command-index={itemIndex}
                          variant="plain"
                          className={cn(
                            'h-auto w-full items-start justify-start gap-1 rounded-lg px-3 py-2 text-left',
                            selected && 'bg-accent text-accent-foreground',
                          )}
                          disabled={item.disabled}
                          onMouseMove={(event) => {
                            if (!item.disabled) {
                              handleItemMouseMove(event, itemIndex);
                            }
                          }}
                          onClick={() => runItem(item)}
                        >
                          <Icon data-icon="inline-start" className="mt-0.5" />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="block truncate text-sm font-medium">{item.label}</span>
                            {(item.disabledReason || item.detail) && (
                              <span className="block truncate text-xs font-normal text-muted-foreground">
                                {item.disabledReason ?? item.detail}
                              </span>
                            )}
                          </span>
                          <span className="flex h-5 w-5 shrink-0 items-center justify-end">
                            {selected && !item.disabled && <Kbd aria-hidden="true">↵</Kbd>}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        </ScrollArea>

        <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 px-4 py-3 pt-3">
          <span className="text-xs text-muted-foreground">
            {t('commandPalette.count', { count: filteredItems.length })}
          </span>
          <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
            <span className="flex items-center gap-1">
              <Kbd>↑</Kbd><Kbd>↓</Kbd>{t('commandPalette.navigate')}
            </span>
            <span className="flex items-center gap-1">
              <Kbd>↵</Kbd>{t('commandPalette.run')}
            </span>
            <span className="flex items-center gap-1">
              <Kbd>Esc</Kbd>{t('commandPalette.close')}
            </span>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>);
};
