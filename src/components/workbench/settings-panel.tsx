import React, { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  KeyboardIcon,
  MonitorIcon,
  MoonIcon,
  RotateCcwIcon,
  SearchIcon,
  SunIcon,
  XIcon,
} from 'lucide-react';
import { useTheme } from '@/hooks/useTheme';
import { useI18n } from '@/hooks/useI18n';
import { usePlatform } from '@/hooks/usePlatform';
import { findShortcutConflict, getShortcutKeys, isLeaderShortcutAction, shortcutFromBareKeyEvent, shortcutFromKeyboardEvent } from '@/lib/shortcuts';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { Button } from '@/components/ui/button';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { UpdateSection } from './update-section';
import type {
  AppSection,
  Locale,
  SettingsSection,
  SettingsTarget,
  SftpConflictPolicy,
  ShortcutAction,
  TerminalBellStyle,
  TerminalCursorStyle,
  TerminalFontFamily,
  TerminalTabPosition,
  ThemeMode,
} from '@/types';
import { invokePickLocalFolder, isTauriRuntime } from '@/lib/ipc/tauri';
import { preloadAllLocales, type LocaleKey } from '@/locales';
import { searchSettings, type SettingsSearchResult } from '@/lib/settings/settings-search';
import { cn } from '@/lib/utils';
import { AiSettingsSection } from '@/components/ai/ai-settings-section';
import { AiUsageSettingsSection } from '@/components/ai/ai-usage-settings-section';
import { clearTerminalWorkspace } from '@/lib/terminal/terminal-workspace-persistence';
import { clearSftpWorkspace } from '@/lib/sftp/sftp-workspace-persistence';
import { checkPetdexHealth, getPetdexStatus, listenToPetdexStatus, testPetdexConnection } from '@/lib/petdex/petdex';
import { PetdexDiagnostics } from './petdex-diagnostics';
import { PetdexMessageSettings } from './petdex-message-settings';
import { openFeedback } from '@/lib/feedback';
import type { PetdexCategories, PetdexDiagnostic, PetdexHealth } from '@/types';
import { INITIAL_PETDEX_DIAGNOSTIC_VIEW, petdexDiagnosticStatus, reducePetdexDiagnosticView, PETDEX_STATUS_LABEL_KEYS, PETDEX_PREVIEW_LABEL_KEYS } from '@/lib/petdex/diagnostic';
import { SettingRow, SettingsGroup } from './settings-layout';
import { SettingsSearchResults } from './settings-search-results';
import { NotificationSettingsSection } from './notification-settings-section';
import { NetworkDiagnosticsSection } from './network-diagnostics-section';
import { StorageSettingsSection } from './storage-settings-section';
import { TerminalTitleSettings } from '@/components/terminal/terminal-title-settings';
import { TerminalColorSchemeControl } from '@/components/terminal/terminal-color-settings';
import {
  normalizeTerminalMinimumContrastRatio,
  TERMINAL_MINIMUM_CONTRAST_RATIOS,
} from '@/lib/terminal/terminal-colors';

interface ShortcutGroup {
  id: 'app' | 'ai' | 'terminal' | 'sftp';
  actions: ShortcutAction[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    id: 'app',
    actions: [
      'openWorkbench',
      'openTerminal',
      'openSftp',
      'openSettings',
      'openShortcuts',
      'openCommandPalette',
    ],
  },
  {
    id: 'ai',
    actions: [
      'toggleAiPanel',
      'newAiSession',
      'toggleAgentWorkspace',
      'toggleAgentWorkspaceSidebar',
      'openAgentWorkspaceLauncher',
      'toggleAgentWorkspaceRightPaneMaximized',
    ],
  },
  {
    id: 'terminal',
    actions: [
      'newTerminalTab',
      'closeTerminalTab',
      'switchTerminalTab',
      'nextTerminalTab',
      'previousTerminalTab',
      'findTerminal',
      'terminalInlineAi',
      'terminalClearScreen',
      'terminalSendToAi',
      'terminalLeader',
      'terminalFocusLeft',
      'terminalFocusDown',
      'terminalFocusUp',
      'terminalFocusRight',
      'terminalSplitRight',
      'terminalSplitDown',
      'terminalZoomPane',
      'terminalEqualizePanes',
      'terminalSwapPane',
      'terminalPreviousCommand',
      'terminalNextCommand',
      'terminalToggleBroadcast',
      'terminalScrollToBottom',
      'terminalClosePane',
    ],
  },
  {
    id: 'sftp',
    actions: [
      'newSftpConnection',
      'findSftp',
      'closeSftpTab',
      'switchSftpTab',
      'nextSftpTab',
      'previousSftpTab',
      'sftpRefresh',
      'sftpNewFolder',
      'sftpToggleHiddenFiles',
      'sftpFocusPath',
      'sftpParentDirectory',
      'sftpOpenTerminalHere',
    ],
  },
];

const SHORTCUT_GROUP_LABEL_KEYS: Record<ShortcutGroup['id'], LocaleKey> = {
  app: 'settings.shortcuts.groupApp',
  ai: 'settings.shortcuts.groupAi',
  terminal: 'settings.shortcuts.groupTerminal',
  sftp: 'settings.shortcuts.groupSftp',
};

const SETTINGS_SECTIONS: {
  id: SettingsSection;
  titleKey: LocaleKey;
  descriptionKey: LocaleKey;
}[] = [
  { id: 'general', titleKey: 'settings.general.title', descriptionKey: 'settings.general.description' },
  { id: 'appearance', titleKey: 'settings.appearance.title', descriptionKey: 'settings.appearance.description' },
  { id: 'notifications', titleKey: 'settings.notifications.title', descriptionKey: 'settings.notifications.description' },
  { id: 'terminal', titleKey: 'settings.terminal.title', descriptionKey: 'settings.terminal.description' },
  { id: 'sftp', titleKey: 'settings.sftp.title', descriptionKey: 'settings.sftp.description' },
  { id: 'ai', titleKey: 'settings.ai.title', descriptionKey: 'settings.ai.description' },
  { id: 'usage', titleKey: 'settings.usage.title', descriptionKey: 'settings.usage.description' },
  { id: 'network', titleKey: 'settings.network.title', descriptionKey: 'settings.network.description' },
  { id: 'storage', titleKey: 'settings.storage.title', descriptionKey: 'settings.storage.description' },
  { id: 'shortcuts', titleKey: 'settings.shortcuts.title', descriptionKey: 'settings.shortcuts.description' },
  { id: 'experimental', titleKey: 'settings.experimental.title', descriptionKey: 'settings.experimental.description' },
  { id: 'feedback', titleKey: 'settings.feedback.title', descriptionKey: 'settings.feedback.description' },
];

const SETTINGS_SECTION_DIVIDERS = new Set<SettingsSection>(['shortcuts', 'experimental']);

interface SettingGroupLabelProps {
  children: React.ReactNode;
}

const SettingGroupLabel: React.FC<SettingGroupLabelProps> = () => null;

const IntegrationGroup: React.FC<{ title: string; description?: string; descriptionId?: string; targetId?: SettingsTarget; children: React.ReactNode }> = ({ title, description, descriptionId, targetId, children }) => {
  const titleId = React.useId();
  return (
    <section aria-labelledby={titleId} data-settings-target={targetId} data-slot="integration-group" className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-col gap-1 px-1">
        <div data-slot="settings-group-header" className="flex min-h-8 min-w-0 items-center">
          <h3 id={titleId} className="min-w-0 text-sm font-medium break-words text-foreground">{title}</h3>
        </div>
        {description && <p id={descriptionId} className="text-xs leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      <Card size="sm" radius="compact" variant="outline" className="gap-0 py-0">
        {children}
      </Card>
    </section>
  );
};

const SettingsGrid: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const groups: Array<{ rows: React.ReactNode[]; title?: React.ReactNode }> = [];
  let currentGroup: { rows: React.ReactNode[]; title?: React.ReactNode } = { rows: [] };

  React.Children.forEach(children, (child) => {
    if (child === null || child === undefined || typeof child === 'boolean') return;
    if (
      React.isValidElement<SettingGroupLabelProps>(child)
      && child.type === SettingGroupLabel
    ) {
      if (currentGroup.rows.length > 0) groups.push(currentGroup);
      currentGroup = { rows: [], title: child.props.children };
      return;
    }
    currentGroup.rows.push(child);
  });

  if (currentGroup.rows.length > 0) groups.push(currentGroup);

  return (
    <div data-slot="settings-groups" className="flex flex-col gap-3">
      {groups.map((group, groupIndex) => (
        <SettingsGroup key={groupIndex} title={group.title}>
          {group.rows}
        </SettingsGroup>
      ))}
    </div>
  );
};

const ShortcutKeys: React.FC<{ shortcut: string }> = ({ shortcut }) => {
  const platform = usePlatform();
  const { t } = useI18n();
  if (!shortcut) return <span className="text-xs text-muted-foreground">{t('settings.shortcuts.unassigned')}</span>;
  return (
    <KbdGroup>
      {getShortcutKeys(shortcut, platform).map((key, index) => (
        <Kbd key={`${key}-${index}`}>{key}</Kbd>
      ))}
    </KbdGroup>
  );
};

interface SettingsPanelProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({
  open = true,
  onOpenChange = () => undefined,
}) => {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();
  const startupUpdateCheck = useAppStore((state) => state.startupUpdateCheck);
  const showAgentWorkspace = useAppStore((state) => state.showAgentWorkspace);
  const setShowAgentWorkspace = useAppStore((state) => state.setShowAgentWorkspace);
  const shortcutHoldHints = useAppStore((state) => state.shortcutHoldHints);
  const setShortcutHoldHints = useAppStore((state) => state.setShortcutHoldHints);
  const setStartupUpdateCheck = useAppStore((state) => state.setStartupUpdateCheck);
  const petdexEnabled = useAppStore((state) => state.petdexEnabled);
  const petdexRequestedEnabled = useAppStore((state) => state.petdexRequestedEnabled);
  const petdexConfiguring = useAppStore((state) => state.petdexConfiguring);
  const setPetdexEnabled = useAppStore((state) => state.setPetdexEnabled);
  const petdexCategories = useAppStore((state) => state.petdexRequestedCategories ?? state.petdexCategories);
  const setPetdexCategory = useAppStore((state) => state.setPetdexCategory);
  const startupSection = useAppStore((state) => state.startupSection);
  const setStartupSection = useAppStore((state) => state.setStartupSection);
  const terminalFontSize = useAppStore((state) => state.terminalFontSize);
  const setTerminalFontSize = useAppStore((state) => state.setTerminalFontSize);
  const terminalFontFamily = useAppStore((state) => state.terminalFontFamily);
  const setTerminalFontFamily = useAppStore((state) => state.setTerminalFontFamily);
  const terminalCustomFontFamily = useAppStore((state) => state.terminalCustomFontFamily);
  const setTerminalCustomFontFamily = useAppStore((state) => state.setTerminalCustomFontFamily);
  const terminalMacOptionIsMeta = useAppStore((state) => state.terminalMacOptionIsMeta);
  const terminalPlatform = usePlatform();
  const setTerminalMacOptionIsMeta = useAppStore((state) => state.setTerminalMacOptionIsMeta);
  const terminalAltClickMovesCursor = useAppStore((state) => state.terminalAltClickMovesCursor);
  const setTerminalAltClickMovesCursor = useAppStore((state) => state.setTerminalAltClickMovesCursor);
  const terminalWebglRenderer = useAppStore((state) => state.terminalWebglRenderer);
  const setTerminalWebglRenderer = useAppStore((state) => state.setTerminalWebglRenderer);
  const terminalOsc52Policy = useAppStore((state) => state.terminalOsc52Policy);
  const setTerminalOsc52Policy = useAppStore((state) => state.setTerminalOsc52Policy);
  const localeItems = useMemo(
    () => [
      { value: 'zh-CN', label: t('locale.zh-CN') },
      { value: 'en-US', label: t('locale.en-US') },
    ],
    [t],
  );
  const startupSectionItems = useMemo(
    () => (['workbench', 'terminal', 'sftp'] as const).map((section) => ({
      value: section,
      label: t(`settings.general.startupSection.${section}`),
    })),
    [t],
  );
  const lineHeightItems = useMemo(
    () => [1, 1.1, 1.2, 1.4].map((value) => ({
      value: String(value),
      label: t('settings.terminal.lineHeightValue', { value }),
    })),
    [t],
  );
  const letterSpacingItems = useMemo(
    () => [0, 1, 2].map((value) => ({
      value: String(value),
      label: t('settings.terminal.letterSpacingValue', { value }),
    })),
    [t],
  );
  const cursorStyleItems = useMemo(
    () => (['block', 'underline', 'bar'] as const).map((style) => ({
      value: style,
      label: t(`settings.terminal.cursorStyle.${style}`),
    })),
    [t],
  );
  const bellStyleItems = useMemo(
    () => (['none', 'sound'] as const).map((style) => ({
      value: style,
      label: t(`settings.terminal.bellStyle.${style}`),
    })),
    [t],
  );
  const scrollbackItems = useMemo(
    () => [1000, 5000, 10000, 50000].map((lines) => ({
      value: String(lines),
      label: t('settings.terminal.scrollbackValue', { count: lines.toLocaleString() }),
    })),
    [t],
  );
  const terminalTabPositionItems = useMemo(
    () => (['top', 'left'] as const).map((position) => ({
      value: position,
      label: t(`terminal.tab.position.${position}`),
    })),
    [t],
  );
  const sftpConflictPolicyItems = useMemo(
    () => (['ask', 'overwrite', 'skip'] as const).map((policy) => ({
      value: policy,
      label: t(`settings.sftp.conflictPolicy.${policy}`),
    })),
    [t],
  );
  const sftpRetryCountItems = useMemo(
    () => [0, 1, 3].map((count) => ({
      value: String(count),
      label: t('settings.sftp.retryCountValue', { count }),
    })),
    [t],
  );
  const terminalFontFamilies = useMemo(() => (['system', 'menlo', 'monaco', 'consolas', 'courierNew'] as const)
    .map((value) => ({ value, label: t(`settings.terminal.fontFamily.${value}`) })), [t]);
  const terminalFontSizeItems = useMemo(() => {
    const sizes = [12, 13, 14, 15, 16, 18];
    if (!sizes.includes(terminalFontSize)) sizes.push(terminalFontSize);
    return sizes.sort((a, b) => a - b)
      .map((size) => ({ value: String(size), label: t('settings.terminal.fontSizeValue', { size }) }));
  }, [t, terminalFontSize]);
  const terminalMinimumContrastRatio = useAppStore((state) => state.terminalMinimumContrastRatio);
  const setTerminalMinimumContrastRatio = useAppStore((state) => state.setTerminalMinimumContrastRatio);
  const terminalMinimumContrastItems = useMemo(() => TERMINAL_MINIMUM_CONTRAST_RATIOS.map((ratio) => ({
    value: String(ratio),
    label: ratio === 1
      ? t('settings.terminal.minimumContrastRatio.off')
      : ratio === 7
        ? t('settings.terminal.minimumContrastRatio.high')
        : t('settings.terminal.minimumContrastRatio.standard'),
  })), [t]);
  const terminalCursorBlink = useAppStore((state) => state.terminalCursorBlink);
  const setTerminalCursorBlink = useAppStore((state) => state.setTerminalCursorBlink);
  const terminalCursorStyle = useAppStore((state) => state.terminalCursorStyle);
  const setTerminalCursorStyle = useAppStore((state) => state.setTerminalCursorStyle);
  const terminalCopyOnSelect = useAppStore((state) => state.terminalCopyOnSelect);
  const setTerminalCopyOnSelect = useAppStore((state) => state.setTerminalCopyOnSelect);
  const terminalScrollback = useAppStore((state) => state.terminalScrollback);
  const setTerminalScrollback = useAppStore((state) => state.setTerminalScrollback);
  const terminalPredictiveEcho = useAppStore((state) => state.terminalPredictiveEcho);
  const setTerminalPredictiveEcho = useAppStore((state) => state.setTerminalPredictiveEcho);
  const terminalMultiLinePasteWarning = useAppStore((state) => state.terminalMultiLinePasteWarning);
  const setTerminalMultiLinePasteWarning = useAppStore((state) => state.setTerminalMultiLinePasteWarning);
  const terminalLargePasteWarning = useAppStore((state) => state.terminalLargePasteWarning);
  const setTerminalLargePasteWarning = useAppStore((state) => state.setTerminalLargePasteWarning);
  const terminalAutoReconnect = useAppStore((state) => state.terminalAutoReconnect);
  const setTerminalAutoReconnect = useAppStore((state) => state.setTerminalAutoReconnect);
  const terminalLineHeight = useAppStore((state) => state.terminalLineHeight);
  const setTerminalLineHeight = useAppStore((state) => state.setTerminalLineHeight);
  const terminalLetterSpacing = useAppStore((state) => state.terminalLetterSpacing);
  const setTerminalLetterSpacing = useAppStore((state) => state.setTerminalLetterSpacing);
  const terminalUrlDetection = useAppStore((state) => state.terminalUrlDetection);
  const setTerminalUrlDetection = useAppStore((state) => state.setTerminalUrlDetection);
  const terminalTrimTrailingWhitespace = useAppStore((state) => state.terminalTrimTrailingWhitespace);
  const setTerminalTrimTrailingWhitespace = useAppStore((state) => state.setTerminalTrimTrailingWhitespace);
  const terminalBellStyle = useAppStore((state) => state.terminalBellStyle);
  const setTerminalBellStyle = useAppStore((state) => state.setTerminalBellStyle);
  const confirmBeforeExit = useAppStore((state) => state.confirmBeforeExit);
  const setConfirmBeforeExit = useAppStore((state) => state.setConfirmBeforeExit);
  const restoreWorkspace = useAppStore((state) => state.restoreWorkspace);
  const setRestoreWorkspace = useAppStore((state) => state.setRestoreWorkspace);
  const sftpShowHiddenFiles = useAppStore((state) => state.sftpShowHiddenFiles);
  const setSftpShowHiddenFiles = useAppStore((state) => state.setSftpShowHiddenFiles);
  const sftpConflictPolicy = useAppStore((state) => state.sftpConflictPolicy);
  const setSftpConflictPolicy = useAppStore((state) => state.setSftpConflictPolicy);
  const sftpRetryCount = useAppStore((state) => state.sftpRetryCount);
  const setSftpRetryCount = useAppStore((state) => state.setSftpRetryCount);
  const sftpDownloadDirectory = useAppStore((state) => state.sftpDownloadDirectory);
  const setSftpDownloadDirectory = useAppStore((state) => state.setSftpDownloadDirectory);
  const terminalHideSingleTabBar = useAppStore((state) => state.terminalHideSingleTabBar);
  const setTerminalHideSingleTabBar = useAppStore((state) => state.setTerminalHideSingleTabBar);
  const terminalTabPosition = useAppStore((state) => state.terminalTabPosition);
  const setTerminalTabPosition = useAppStore((state) => state.setTerminalTabPosition);
  const sftpHideSingleTabBar = useAppStore((state) => state.sftpHideSingleTabBar);
  const setSftpHideSingleTabBar = useAppStore((state) => state.setSftpHideSingleTabBar);
  const shortcuts = useAppStore((state) => state.shortcuts);
  const setShortcut = useAppStore((state) => state.setShortcut);
  const resetShortcut = useAppStore((state) => state.resetShortcut);
  const resetShortcuts = useAppStore((state) => state.resetShortcuts);
  const [editingAction, setEditingAction] = useState<ShortcutAction | null>(null);
  const [conflictAction, setConflictAction] = useState<ShortcutAction | null>(null);
  const [petdexView, dispatchPetdexView] = useReducer(reducePetdexDiagnosticView, INITIAL_PETDEX_DIAGNOSTIC_VIEW);
  const petdexStatus = petdexDiagnosticStatus(petdexView);
  const setPetdexStatus = (snapshot: PetdexDiagnostic): void => {
    dispatchPetdexView({ type: 'snapshot', snapshot });
  };
  const [testingPetdex, setTestingPetdex] = useState(false);
  const [checkingPetdex, setCheckingPetdex] = useState(false);
  const [petdexHealth, setPetdexHealth] = useState<PetdexHealth | null>(null);
  const petdexManualBusyRef = useRef(false);
  const activeSection = useAppStore((state) => state.activeSettingsSection);
  const setActiveSection = useAppStore((state) => state.setActiveSettingsSection);
  const openSettings = useAppStore((state) => state.openSettings);
  const pendingSettingsTarget = useAppStore((state) => state.pendingSettingsTarget);
  const consumeSettingsTarget = useAppStore((state) => state.consumeSettingsTarget);
  const activeSectionMeta = SETTINGS_SECTIONS.find((section) => section.id === activeSection) ?? SETTINGS_SECTIONS[0];
  const settingsViewportRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prevPendingTargetRef = useRef<SettingsTarget | null>(pendingSettingsTarget);
  const highlightedTargetRef = useRef<{ element: HTMLElement; timer: number } | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const [bilingualCatalogVersion, setBilingualCatalogVersion] = useState(0);
  const isSearching = searchQuery.trim().length > 0;
  const mergedShortcuts = useMemo(
    () => ({ ...DEFAULT_SHORTCUTS, ...shortcuts }),
    [shortcuts],
  );
  const searchOutput = useMemo(
    () => {
      void bilingualCatalogVersion;
      return searchSettings(searchQuery, {
        t,
        platform: terminalPlatform,
        shortcuts: mergedShortcuts,
        nativeRuntime: isTauriRuntime(),
      });
    },
    [searchQuery, t, terminalPlatform, mergedShortcuts, bilingualCatalogVersion],
  );
  const petdexMountedRef = useRef(true);
  const petdexOperationRevisionRef = useRef(0);
  const petdexLiveStatusRevisionRef = useRef(0);
  const retryPetdexSubscriptionRef = useRef<() => Promise<void>>(async () => {});
  const displayedPetdexEnabled = petdexRequestedEnabled ?? petdexEnabled;

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | undefined;
    let subscribing = false;
    petdexMountedRef.current = true;
    const subscribe = async (): Promise<void> => {
      if (!active || unlisten || subscribing) return;
      subscribing = true;
      try {
        const dispose = await listenToPetdexStatus((status) => {
          petdexLiveStatusRevisionRef.current += 1;
          if (active) {
            setPetdexStatus(status);
          }
        });
        if (!active) {
          dispose();
          return;
        }
        unlisten = dispose;
        dispatchPetdexView({ type: 'subscription', failed: false });
      } catch {
        if (active) dispatchPetdexView({ type: 'subscription', failed: true });
      } finally {
        subscribing = false;
      }
    };
    retryPetdexSubscriptionRef.current = subscribe;
    void (async () => {
      await subscribe();
      if (!active) return;
      const liveRevision = petdexLiveStatusRevisionRef.current;
      const operationRevision = petdexOperationRevisionRef.current;
      try {
        const status = await getPetdexStatus();
        if (active) {
          setPetdexStatus(status);
        }
      } catch {
        if (
          active
          && liveRevision === petdexLiveStatusRevisionRef.current
          && operationRevision === petdexOperationRevisionRef.current
        ) {
          dispatchPetdexView({ type: 'readFailed' });
        }
      }
    })();
    return () => {
      active = false;
      petdexMountedRef.current = false;
      petdexOperationRevisionRef.current += 1;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setSearchQuery('');
      setActiveResultIndex(0);
      if (highlightedTargetRef.current) {
        window.clearTimeout(highlightedTargetRef.current.timer);
        highlightedTargetRef.current.element.removeAttribute('data-settings-highlighted');
        highlightedTargetRef.current = null;
      }
      return;
    }
    let cancelled = false;
    void preloadAllLocales().then(() => {
      if (!cancelled) {
        setBilingualCatalogVersion((version) => version + 1);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open || editingAction !== null) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        event.stopPropagation();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, editingAction]);

  useEffect(() => {
    setActiveResultIndex(0);
    if (isSearching && settingsViewportRef.current) {
      settingsViewportRef.current.scrollTop = 0;
    }
  }, [searchQuery, isSearching]);

  useEffect(() => {
    const previousTarget = prevPendingTargetRef.current;
    prevPendingTargetRef.current = pendingSettingsTarget;
    if (pendingSettingsTarget && pendingSettingsTarget !== previousTarget) {
      setSearchQuery('');
    }
  }, [pendingSettingsTarget]);

  useEffect(() => () => {
    if (highlightedTargetRef.current) {
      window.clearTimeout(highlightedTargetRef.current.timer);
      highlightedTargetRef.current.element.removeAttribute('data-settings-highlighted');
      highlightedTargetRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open || !pendingSettingsTarget || isSearching) return;
    let frame = 0;
    let nestedFrame = 0;
    const highlightTarget = (target: HTMLElement): void => {
      if (highlightedTargetRef.current) {
        window.clearTimeout(highlightedTargetRef.current.timer);
        highlightedTargetRef.current.element.removeAttribute('data-settings-highlighted');
      }
      target.setAttribute('data-settings-highlighted', 'true');
      const timer = window.setTimeout(() => {
        target.removeAttribute('data-settings-highlighted');
        if (highlightedTargetRef.current?.element === target) {
          highlightedTargetRef.current = null;
        }
      }, 1600);
      highlightedTargetRef.current = { element: target, timer };
    };
    const scrollToTarget = (): boolean => {
      const target = settingsViewportRef.current?.querySelector<HTMLElement>(
        `[data-settings-target="${pendingSettingsTarget}"]`,
      );
      if (!target) return false;
      target.scrollIntoView?.({ block: 'center' });
      highlightTarget(target);
      consumeSettingsTarget(pendingSettingsTarget);
      return true;
    };
    frame = window.requestAnimationFrame(() => {
      if (!scrollToTarget()) {
        nestedFrame = window.requestAnimationFrame(() => {
          if (!scrollToTarget()) {
            consumeSettingsTarget(pendingSettingsTarget);
          }
        });
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      window.cancelAnimationFrame(nestedFrame);
    };
  }, [open, activeSection, pendingSettingsTarget, isSearching, consumeSettingsTarget]);

  const clearSearch = (): void => {
    setSearchQuery('');
    setActiveResultIndex(0);
  };

  const handleSelectSearchResult = (result: SettingsSearchResult): void => {
    setSearchQuery('');
    setActiveResultIndex(0);
    openSettings(result.section, result.id);
  };

  const handleSidebarSectionClick = (sectionId: SettingsSection): void => {
    if (!isSearching) return;
    if (searchOutput.countsBySection[sectionId] > 0) {
      const sectionGroup = settingsViewportRef.current?.querySelector<HTMLElement>(
        `[data-search-section="${sectionId}"]`,
      );
      sectionGroup?.scrollIntoView?.({ block: 'start' });
      const firstIndex = searchOutput.flatResults.findIndex((item) => item.section === sectionId);
      if (firstIndex >= 0) setActiveResultIndex(firstIndex);
      return;
    }
    setSearchQuery('');
    setActiveResultIndex(0);
    if (settingsViewportRef.current) settingsViewportRef.current.scrollTop = 0;
    setActiveSection(sectionId);
  };

  const handleSearchInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      if (searchQuery.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
      }
      return;
    }
    if (!isSearching || searchOutput.flatResults.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveResultIndex((index) => (index + 1) % searchOutput.flatResults.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveResultIndex((index) => (index - 1 + searchOutput.flatResults.length) % searchOutput.flatResults.length);
      return;
    }
    if (event.key === 'Enter') {
      const selected = searchOutput.flatResults[activeResultIndex];
      if (!selected) return;
      event.preventDefault();
      handleSelectSearchResult(selected);
    }
  };

  const handleSectionChange = (value: string): void => {
    if (isSearching) return;
    if (value === activeSection) return;
    if (settingsViewportRef.current) settingsViewportRef.current.scrollTop = 0;
    setActiveSection(value as SettingsSection);
  };

  const handleClearWorkspace = (): void => {
    setRestoreWorkspace(false);
    void Promise.all([clearTerminalWorkspace(), clearSftpWorkspace()]);
  };

  const handlePetdexEnabledChange = (enabled: boolean, category?: keyof PetdexCategories): void => {
    const operationRevision = ++petdexOperationRevisionRef.current;
    void retryPetdexSubscriptionRef.current();
    setTestingPetdex(false);
    setCheckingPetdex(false);
    setPetdexHealth(null);
    petdexManualBusyRef.current = false;
    void (category ? setPetdexCategory(category, enabled) : setPetdexEnabled(enabled))
      .then((status) => {
        if (
          petdexMountedRef.current
          && operationRevision === petdexOperationRevisionRef.current
        ) {
          setPetdexStatus(status);
          toast.success(t('settings.experimental.petdex.messages.saved'), { id: 'petdex-preferences-saved' });
        }
      })
      .catch(() => {
        if (
          petdexMountedRef.current
          && operationRevision === petdexOperationRevisionRef.current
        ) {
          toast.error(t('settings.experimental.petdex.messages.saveFailed'));
        }
      });
  };

  const handleTestPetdex = async (checkOnly = false): Promise<void> => {
    if (petdexManualBusyRef.current) return;
    petdexManualBusyRef.current = true;
    const operationRevision = ++petdexOperationRevisionRef.current;
    void retryPetdexSubscriptionRef.current();
    if (checkOnly) setCheckingPetdex(true);
    else setTestingPetdex(true);
    try {
      if (checkOnly) {
        const result = await checkPetdexHealth();
        if (petdexMountedRef.current && operationRevision === petdexOperationRevisionRef.current) {
          setPetdexStatus(result.diagnostic);
          setPetdexHealth(result.health);
          toast.info(t('settings.experimental.petdex.checkComplete'));
        }
        return;
      }
      const result = await testPetdexConnection();
      if (
        petdexMountedRef.current
        && operationRevision === petdexOperationRevisionRef.current
      ) {
        setPetdexStatus(result.diagnostic);
        const message = t(PETDEX_PREVIEW_LABEL_KEYS[result.preview]);
        if (result.preview === 'failed') toast.error(message);
        else if (result.preview === 'requested') toast.success(message);
        else toast.info(message);
      }
    } catch {
      if (
        petdexMountedRef.current
        && operationRevision === petdexOperationRevisionRef.current
      ) {
        toast.error(t('settings.experimental.petdex.operationError'));
      }
    } finally {
      if (
        petdexMountedRef.current
        && operationRevision === petdexOperationRevisionRef.current
      ) {
        setTestingPetdex(false);
        setCheckingPetdex(false);
        petdexManualBusyRef.current = false;
      }
    }
  };

  const shortcutLabels = useMemo<Record<ShortcutAction, string>>(
    () => ({
      openWorkbench: t('settings.shortcuts.openWorkbench'),
      openTerminal: t('settings.shortcuts.openTerminal'),
      openSftp: t('settings.shortcuts.openSftp'),
      openSettings: t('settings.shortcuts.openSettings'),
      openShortcuts: t('settings.shortcuts.openShortcuts'),
      openCommandPalette: t('settings.shortcuts.openCommandPalette'),
      toggleAiPanel: t('settings.shortcuts.toggleAiPanel'),
      newAiSession: t('settings.shortcuts.newAiSession'),
      toggleAgentWorkspace: t('settings.shortcuts.toggleAgentWorkspace'),
      toggleAgentWorkspaceSidebar: t('settings.shortcuts.toggleAgentWorkspaceSidebar'),
      openAgentWorkspaceLauncher: t('settings.shortcuts.openAgentWorkspaceLauncher'),
      toggleAgentWorkspaceRightPaneMaximized: t('settings.shortcuts.toggleAgentWorkspaceRightPaneMaximized'),
      newTerminalTab: t('settings.shortcuts.newTerminalTab'),
      closeTerminalTab: t('settings.shortcuts.closeTerminalTab'),
      switchTerminalTab: t('settings.shortcuts.switchTerminalTab'),
      nextTerminalTab: t('settings.shortcuts.nextTerminalTab'),
      previousTerminalTab: t('settings.shortcuts.previousTerminalTab'),
      findTerminal: t('settings.shortcuts.findTerminal'),
      terminalInlineAi: t('settings.shortcuts.terminalInlineAi'),
      terminalClearScreen: t('settings.shortcuts.terminalClearScreen'),
      terminalSendToAi: t('settings.shortcuts.terminalSendToAi'),
      newSftpConnection: t('settings.shortcuts.newSftpConnection'),
      findSftp: t('settings.shortcuts.findSftp'),
      closeSftpTab: t('settings.shortcuts.closeSftpTab'),
      switchSftpTab: t('settings.shortcuts.switchSftpTab'),
      nextSftpTab: t('settings.shortcuts.nextSftpTab'),
      previousSftpTab: t('settings.shortcuts.previousSftpTab'),
      sftpRefresh: t('settings.shortcuts.sftpRefresh'),
      sftpNewFolder: t('settings.shortcuts.sftpNewFolder'),
      sftpToggleHiddenFiles: t('settings.shortcuts.sftpToggleHiddenFiles'),
      sftpFocusPath: t('settings.shortcuts.sftpFocusPath'),
      sftpParentDirectory: t('settings.shortcuts.sftpParentDirectory'),
      sftpOpenTerminalHere: t('settings.shortcuts.sftpOpenTerminalHere'),
      terminalLeader: t('settings.shortcuts.terminalLeader'),
      terminalFocusLeft: t('settings.shortcuts.terminalFocusLeft'),
      terminalFocusDown: t('settings.shortcuts.terminalFocusDown'),
      terminalFocusUp: t('settings.shortcuts.terminalFocusUp'),
      terminalFocusRight: t('settings.shortcuts.terminalFocusRight'),
      terminalSplitRight: t('settings.shortcuts.terminalSplitRight'),
      terminalSplitDown: t('settings.shortcuts.terminalSplitDown'),
      terminalZoomPane: t('settings.shortcuts.terminalZoomPane'),
      terminalEqualizePanes: t('settings.shortcuts.terminalEqualizePanes'),
      terminalSwapPane: t('settings.shortcuts.terminalSwapPane'),
      terminalPreviousCommand: t('settings.shortcuts.terminalPreviousCommand'),
      terminalNextCommand: t('settings.shortcuts.terminalNextCommand'),
      terminalToggleBroadcast: t('settings.shortcuts.terminalToggleBroadcast'),
      terminalScrollToBottom: t('settings.shortcuts.terminalScrollToBottom'),
      terminalClosePane: t('settings.shortcuts.terminalClosePane'),
    }),
    [t],
  );
  const customizedShortcutCount = useMemo(
    () => (Object.keys(DEFAULT_SHORTCUTS) as ShortcutAction[]).filter((action) => (
      (shortcuts[action] ?? DEFAULT_SHORTCUTS[action]) !== DEFAULT_SHORTCUTS[action]
    )).length,
    [shortcuts],
  );

  const closeRecorder = (): void => {
    setEditingAction(null);
    setConflictAction(null);
  };

  const handleShortcutCapture = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      closeRecorder();
      return;
    }
    if (!editingAction) return;

    // Leader sub-keys are bare keys; everything else records a modifier chord.
    // The leader binding keeps Control literal (ctrl stays off the Cmd/mod
    // namespace so a tmux-style Ctrl+B never collides with Cmd shortcuts).
    const shortcut = isLeaderShortcutAction(editingAction)
      ? shortcutFromBareKeyEvent(event.nativeEvent)
      : shortcutFromKeyboardEvent(event.nativeEvent, editingAction === 'terminalLeader');
    if (!shortcut) return;

    const conflict = findShortcutConflict({ ...DEFAULT_SHORTCUTS, ...shortcuts }, editingAction, shortcut);
    if (conflict) {
      setConflictAction(conflict);
      return;
    }

    setShortcut(editingAction, shortcut);
    closeRecorder();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen, eventDetails) => {
        if (!nextOpen && eventDetails?.reason === 'escape-key' && isSearching && editingAction === null) {
          eventDetails.cancel();
          clearSearch();
          return;
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="flex h-[min(52rem,calc(100vh-2rem))] w-[min(76rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden bg-background p-0 [&_[data-slot=card]]:border-[0.5px] [&_[data-slot=card]]:border-border/50 [&_[data-slot=separator]]:border-t-[0.5px] [&_[data-slot=separator]]:border-border/40 [&_[data-slot=dialog-close]]:size-8 [&_[data-slot=input]]:h-8 [&_[data-slot=input-group]]:h-8 [&_[data-slot=select-trigger]]:h-8 [&_[data-settings-target]:not([data-slot=settings-group]):not([data-slot=integration-group]):not([data-slot=petdex-diagnostics])]:transition-colors [&_[data-settings-target]:not([data-slot=settings-group]):not([data-slot=integration-group]):not([data-slot=petdex-diagnostics])]:duration-500 [&_[data-settings-target]]:motion-reduce:transition-none [&_[data-settings-highlighted=true]:not([data-slot=settings-group]):not([data-slot=integration-group]):not([data-slot=petdex-diagnostics])]:bg-primary/10 [&_[data-settings-highlighted=true]:not([data-slot=settings-group]):not([data-slot=integration-group]):not([data-slot=petdex-diagnostics])]:ring-1 [&_[data-settings-highlighted=true]:not([data-slot=settings-group]):not([data-slot=integration-group]):not([data-slot=petdex-diagnostics])]:ring-inset [&_[data-settings-highlighted=true]:not([data-slot=settings-group]):not([data-slot=integration-group]):not([data-slot=petdex-diagnostics])]:ring-primary/35 [&_[data-settings-highlighted=true]>[data-slot=card]]:bg-primary/8 [&_[data-settings-highlighted=true]>[data-slot=card]]:ring-1 [&_[data-settings-highlighted=true]>[data-slot=card]]:ring-primary/40 sm:rounded-2xl"
      >
        <TooltipProvider>
          <DialogHeader className="flex h-12 shrink-0 flex-row items-center justify-between border-b-[0.5px] border-border/50 bg-card px-5 py-0 pr-12 text-left">
            <DialogTitle className="text-sm font-semibold text-foreground">{t('workbench.settings.title')}</DialogTitle>
            <DialogDescription className="sr-only">{t('settings.description')}</DialogDescription>
          </DialogHeader>
          <Tabs
            value={isSearching ? (searchOutput.flatResults[activeResultIndex]?.section ?? '__search__') : activeSection}
            onValueChange={handleSectionChange}
            orientation="vertical"
            className="@container min-h-0 flex-1 flex-row gap-0 overflow-hidden"
          >
            <aside className="flex min-h-0 w-36 shrink-0 flex-col border-r-[0.5px] border-border/50 bg-muted/35 @min-[48rem]:w-52">
              <div data-slot="settings-sidebar-search" className="shrink-0 px-2.5 pt-3 pb-1.5">
                <InputGroup className="h-8 w-full bg-background/80 dark:bg-input/30">
                  <InputGroupInput
                    ref={searchInputRef}
                    value={searchQuery}
                    onChange={(event) => {
                      const nextQuery = event.target.value;
                      if (nextQuery.trim().length > 0 && pendingSettingsTarget) {
                        consumeSettingsTarget(pendingSettingsTarget);
                      }
                      setSearchQuery(nextQuery);
                    }}
                    onKeyDown={handleSearchInputKeyDown}
                    placeholder={t('settings.search.placeholder')}
                    aria-label={t('settings.search.label')}
                    autoComplete="off"
                    spellCheck={false}
                    className="text-xs"
                  />
                  <InputGroupAddon align="inline-start">
                    <SearchIcon aria-hidden="true" className="size-3.5" />
                  </InputGroupAddon>
                  {searchQuery.length > 0 && (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        onClick={() => {
                          clearSearch();
                          searchInputRef.current?.focus();
                        }}
                        aria-label={t('settings.search.clear')}
                      >
                        <XIcon />
                      </InputGroupButton>
                    </InputGroupAddon>
                  )}
                </InputGroup>
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="px-2.5 pt-1.5 pb-3">
                  <TabsList
                    variant="sidebar"
                    aria-label={t('settings.sectionNavigation')}
                    aria-orientation="vertical"
                    className="h-auto w-full flex-col items-stretch justify-start rounded-none p-0"
                  >
                    {SETTINGS_SECTIONS.map((section) => {
                      const sectionMatches = isSearching ? searchOutput.countsBySection[section.id] : 0;
                      return (
                        <React.Fragment key={section.id}>
                          {SETTINGS_SECTION_DIVIDERS.has(section.id) && (
                            <Separator className="mx-2 my-1.5 data-horizontal:w-auto" />
                          )}
                          <TabsTrigger
                            value={section.id}
                            onClick={() => handleSidebarSectionClick(section.id)}
                            className={cn(
                              'h-8 min-w-0 flex-none justify-start px-2.5',
                              isSearching && sectionMatches === 0 && 'opacity-45',
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate text-left">{t(section.titleKey)}</span>
                            {isSearching && sectionMatches > 0 && (
                              <span
                                data-slot="settings-section-match-count"
                                aria-label={t('settings.search.sectionCount', { count: sectionMatches })}
                                className="ml-auto shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] leading-none font-medium tabular-nums text-muted-foreground"
                              >
                                {sectionMatches}
                              </span>
                            )}
                          </TabsTrigger>
                        </React.Fragment>
                      );
                    })}
                  </TabsList>
                </div>
              </ScrollArea>
            </aside>

            <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
              <ScrollArea viewportRef={settingsViewportRef} className="min-h-0 flex-1">
                <div data-slot="settings-content" className="@container mx-auto w-full max-w-4xl px-2 py-6 @min-[48rem]:px-5">
              {isSearching ? (
                <>
                  <div data-slot="settings-section-header" className="mb-6 flex items-start justify-between gap-3 px-3">
                    <div className="min-w-0 flex-1">
                      <h2 className="text-base font-semibold tracking-tight text-foreground">{t('settings.search.resultsTitle')}</h2>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {t('settings.search.resultsCount', { count: searchOutput.totalCount })}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="soft"
                      size="sm"
                      className="shrink-0"
                      onClick={() => {
                        clearSearch();
                        searchInputRef.current?.focus();
                      }}
                    >
                      {t('settings.search.clear')}
                    </Button>
                  </div>
                  <SettingsSearchResults
                    search={searchOutput}
                    activeIndex={activeResultIndex}
                    shortcuts={mergedShortcuts}
                    onActiveIndexChange={setActiveResultIndex}
                    onSelectResult={handleSelectSearchResult}
                    onClearSearch={() => {
                      clearSearch();
                      searchInputRef.current?.focus();
                    }}
                  />
                </>
              ) : (
                <>
              <div data-slot="settings-section-header" className="mb-6 flex items-start justify-between gap-3 px-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">{t(activeSectionMeta.titleKey)}</h2>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t(activeSectionMeta.descriptionKey)}</p>
                </div>
                {activeSection === 'shortcuts' && (
                  <Button
                    type="button"
                    variant="soft"
                    size="sm"
                    className="shrink-0"
                    disabled={customizedShortcutCount === 0}
                    onClick={resetShortcuts}
                  >
                    {t('settings.shortcuts.resetAll')}
                  </Button>
                )}
              </div>

            <TabsContent value="appearance" className="w-full px-3">
              <SettingsGrid>
                <SettingRow targetId="appearance-theme" label={t('settings.appearance.theme')} description={t('settings.appearance.themeDescription')}>
                  <ToggleGroup
                    aria-label={t('settings.appearance.theme')}
                    variant="surface"
                    spacing={0.5}
                    value={[theme]}
                    onValueChange={(values) => {
                      const nextTheme = values[0] as ThemeMode | undefined;
                      if (nextTheme) setTheme(nextTheme);
                    }}
                    className="h-8 rounded-lg"
                  >
                    {([
                      { value: 'system', icon: MonitorIcon, label: t('theme.system') },
                      { value: 'light', icon: SunIcon, label: t('theme.light') },
                      { value: 'dark', icon: MoonIcon, label: t('theme.dark') },
                    ] as const).map(({ value, icon: Icon, label }) => (
                      <Tooltip key={value}>
                        <TooltipTrigger
                          render={
                            <ToggleGroupItem
                              value={value}
                              aria-label={label}
                              className="size-7 min-w-7 rounded-md px-0 [&_svg:not([class*='size-'])]:size-3.5"
                            />
                          }
                        >
                          <Icon />
                        </TooltipTrigger>
                        <TooltipContent>{label}</TooltipContent>
                      </Tooltip>
                    ))}
                  </ToggleGroup>
                </SettingRow>
                <SettingRow targetId="appearance-language" label={t('settings.appearance.language')} description={t('settings.appearance.languageDescription')}>
                  <Select items={localeItems} value={locale} onValueChange={(value) => { if (value) setLocale(value as Locale); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.appearance.language')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {localeItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
              </SettingsGrid>
            </TabsContent>

            <TabsContent value="notifications" className="w-full px-3">
              <NotificationSettingsSection />
            </TabsContent>

            <TabsContent value="experimental" className="w-full px-3">
              <div className="flex min-w-0 flex-col gap-3">
                <SettingsGroup
                  title={t('settings.experimental.group.integration')}
                  titleId="petdex-integration-group-title"
                  action={(
                    <div
                      role="status"
                      aria-label={t('settings.experimental.petdex.statusAnnouncement', {
                        status: t(PETDEX_STATUS_LABEL_KEYS[petdexStatus]),
                      })}
                      aria-live="polite"
                      aria-atomic="true"
                      aria-busy={testingPetdex || checkingPetdex || petdexConfiguring}
                    >
                      <Badge
                        variant={petdexStatus === 'connectionError' ? 'destructive' : 'secondary'}
                        className={petdexStatus === 'connected'
                          ? BADGE_TONES.emerald
                          : petdexStatus === 'connectionError'
                            ? undefined
                            : BADGE_TONES.neutral}
                      >
                        {t(PETDEX_STATUS_LABEL_KEYS[petdexStatus])}
                      </Badge>
                    </div>
                  )}
                >
                  <SettingRow
                    targetId="experimental-petdex-enabled"
                    controlId="petdex-enabled"
                    labelId="petdex-integration-label"
                    label={t('settings.experimental.petdex.title')}
                    descriptionId="petdex-integration-description"
                    description={t('settings.experimental.petdex.description')}
                  >
                    <Switch
                      id="petdex-enabled"
                      aria-label={t('settings.experimental.petdex.enabled')}
                      aria-describedby="petdex-integration-description petdex-privacy-description"
                      aria-busy={petdexConfiguring}
                      checked={displayedPetdexEnabled}
                      onCheckedChange={(enabled) => handlePetdexEnabledChange(enabled)}
                    />
                  </SettingRow>
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-muted/25 px-4 py-2.5">
                    <p id="petdex-privacy-description" className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
                      {t('settings.experimental.petdex.privacy')}
                      {petdexView.subscriptionFailed && ` ${t('settings.experimental.petdex.subscriptionError')}`}
                    </p>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="soft"
                        type="button"
                        disabled={!petdexEnabled || testingPetdex || checkingPetdex || petdexConfiguring}
                        onClick={() => void handleTestPetdex(true)}
                      >
                        {t(checkingPetdex ? 'settings.experimental.petdex.status.checking' : 'settings.experimental.petdex.recheck')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="soft"
                        aria-describedby="petdex-privacy-description"
                        disabled={!petdexEnabled || testingPetdex || checkingPetdex || petdexConfiguring}
                        onClick={() => void handleTestPetdex()}
                      >
                        {testingPetdex
                          ? t('settings.experimental.petdex.testing')
                          : t('settings.experimental.petdex.testAction')}
                      </Button>
                    </div>
                  </div>
                </SettingsGroup>

                <div
                  data-slot="petdex-preferences"
                  data-inactive={!displayedPetdexEnabled ? 'true' : undefined}
                  className="flex min-w-0 flex-col gap-3"
                >
                  <IntegrationGroup
                    targetId="experimental-petdex-tasks"
                    title={t('settings.experimental.group.tasks')}
                    description={t('settings.experimental.petdex.categoriesDescription')}
                    descriptionId="petdex-categories-description"
                  >
                    <div className="flex flex-col">
                      {(['ssh', 'sftp', 'ai'] as const).map((category, index) => (
                        <React.Fragment key={category}>
                          {index > 0 && <Separator className="mx-4 data-horizontal:w-auto" />}
                          <SettingRow
                            className="min-h-10 flex-row items-center gap-3 py-1 [&>[data-slot=setting-control]]:w-auto"
                            controlId={`petdex-category-${category}`}
                            label={t(`settings.experimental.petdex.category.${category}`)}
                            description={null}
                          >
                            <Switch
                              id={`petdex-category-${category}`}
                              aria-label={t(`settings.experimental.petdex.category.${category}`)}
                              aria-describedby="petdex-categories-description"
                              aria-busy={petdexConfiguring}
                              checked={petdexCategories[category]}
                              onCheckedChange={(enabled) => handlePetdexEnabledChange(enabled, category)}
                            />
                          </SettingRow>
                        </React.Fragment>
                      ))}
                    </div>
                  </IntegrationGroup>
                  <PetdexMessageSettings
                    onPreferenceSync={setPetdexStatus}
                    onRetrySubscription={() => { void retryPetdexSubscriptionRef.current(); }}
                  />
                </div>

                <PetdexDiagnostics snapshot={petdexView.snapshot} status={petdexStatus} health={petdexHealth} />
              </div>
            </TabsContent>

            <TabsContent value="feedback" className="w-full px-3">
              <SettingsGroup>
                <SettingRow targetId="feedback-report" label={t('settings.feedback.reportTitle')} descriptionId="feedback-description" description={t('settings.feedback.privacy')}>
                    <Button
                      type="button"
                      size="sm"
                      variant="soft"
                      aria-describedby="feedback-description"
                      onClick={() => void openFeedback().catch(() => toast.error(t('settings.feedback.openError')))}
                    >
                      {t('settings.feedback.title')}
                    </Button>
                </SettingRow>
                <p
                  id="feedback-guidance"
                  data-slot="feedback-guidance"
                  className="bg-muted/25 px-4 py-2.5 text-xs leading-relaxed text-muted-foreground"
                >
                  {t('settings.feedback.includeDescription')}
                </p>
              </SettingsGroup>
            </TabsContent>

            <TabsContent value="general" className="w-full px-3">
              <SettingsGrid>
                <SettingGroupLabel>{t('settings.general.appBehavior')}</SettingGroupLabel>
                <SettingRow targetId="general-startup-section" label={t('settings.general.startupSection')} description={t('settings.general.startupSectionDescription')}>
                  <Select items={startupSectionItems} value={startupSection} onValueChange={(value) => { if (value) setStartupSection(value as AppSection); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.general.startupSection')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {startupSectionItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="general-show-agent-workspace" label={t('settings.general.showAgentWorkspace')} description={t('settings.general.showAgentWorkspaceDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.general.showAgentWorkspace')} checked={showAgentWorkspace} onCheckedChange={setShowAgentWorkspace} />
                  </div>
                </SettingRow>
                <SettingRow targetId="general-confirm-before-exit" label={t('settings.general.confirmBeforeExit')} description={t('settings.general.confirmBeforeExitDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.general.confirmBeforeExit')} checked={confirmBeforeExit} onCheckedChange={setConfirmBeforeExit} />
                  </div>
                </SettingRow>
                <SettingRow targetId="general-restore-workspace" label={t('settings.general.restoreWorkspace')} description={t('settings.general.restoreWorkspaceDescription')}>
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="soft" size="sm" onClick={handleClearWorkspace}>
                      {t('settings.general.clearWorkspace')}
                    </Button>
                    <Switch aria-label={t('settings.general.restoreWorkspace')} checked={restoreWorkspace} onCheckedChange={setRestoreWorkspace} />
                  </div>
                </SettingRow>
                <SettingGroupLabel>{t('settings.general.softwareUpdate')}</SettingGroupLabel>
                <UpdateSection />
                <SettingRow targetId="general-startup-update-check" label={t('settings.general.startupUpdateCheck')} description={t('settings.general.startupUpdateCheckDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.general.startupUpdateCheck')}
                      checked={startupUpdateCheck}
                      onCheckedChange={setStartupUpdateCheck}
                    />
                  </div>
                </SettingRow>
              </SettingsGrid>
            </TabsContent>

            <TabsContent value="terminal" className="w-full px-3">
              <SettingsGrid>
                <SettingGroupLabel>{t('settings.terminal.groupAppearance')}</SettingGroupLabel>
                <SettingRow targetId="terminal-font-family" label={t('settings.terminal.fontFamily')} description={t('settings.terminal.fontFamilyDescription')}>
                  <Select items={terminalFontFamilies} value={terminalFontFamily} onValueChange={(value) => { if (value) setTerminalFontFamily(value); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.fontFamily')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {terminalFontFamilies.map((font) => (
                          <SelectItem key={font.value} value={font.value}>
                            {font.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="terminal-custom-font" label={t('settings.terminal.customFont')} description={t('settings.terminal.customFontDescription')}>
                  <Input aria-label={t('settings.terminal.customFont')} placeholder="JetBrains Mono"
                    className="h-8 rounded-lg text-xs @min-[32rem]:w-52" maxLength={128} value={terminalCustomFontFamily}
                    onChange={(event) => setTerminalCustomFontFamily(event.target.value)} />
                </SettingRow>
                <SettingRow targetId="terminal-color-scheme" label={t('settings.terminal.colorScheme')} description={t('settings.terminal.colorSchemeDescription')}>
                  <TerminalColorSchemeControl />
                </SettingRow>
                <SettingRow targetId="terminal-minimum-contrast-ratio" label={t('settings.terminal.minimumContrastRatio')} description={t('settings.terminal.minimumContrastRatioDescription')}>
                  <Select
                    items={terminalMinimumContrastItems}
                    value={String(terminalMinimumContrastRatio)}
                    onValueChange={(value) => {
                      if (value) setTerminalMinimumContrastRatio(normalizeTerminalMinimumContrastRatio(Number(value)));
                    }}
                  >
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.minimumContrastRatio')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {terminalMinimumContrastItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="terminal-font-size" label={t('settings.terminal.fontSize')} description={t('settings.terminal.fontSizeDescription')}>
                  <Select items={terminalFontSizeItems} value={String(terminalFontSize)} onValueChange={(value) => { if (value) setTerminalFontSize(Number(value)); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.fontSize')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {terminalFontSizeItems.map((size) => (
                          <SelectItem key={size.value} value={size.value}>
                            {size.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="terminal-line-height" label={t('settings.terminal.lineHeight')} description={t('settings.terminal.lineHeightDescription')}>
                  <Select items={lineHeightItems} value={String(terminalLineHeight)} onValueChange={(value) => { if (value) setTerminalLineHeight(Number(value)); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.lineHeight')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {lineHeightItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="terminal-letter-spacing" label={t('settings.terminal.letterSpacing')} description={t('settings.terminal.letterSpacingDescription')}>
                  <Select items={letterSpacingItems} value={String(terminalLetterSpacing)} onValueChange={(value) => { if (value) setTerminalLetterSpacing(Number(value)); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.letterSpacing')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {letterSpacingItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="terminal-cursor-style" label={t('settings.terminal.cursorStyle')} description={t('settings.terminal.cursorStyleDescription')}>
                  <Select items={cursorStyleItems} value={terminalCursorStyle} onValueChange={(value) => { if (value) setTerminalCursorStyle(value as TerminalCursorStyle); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.cursorStyle')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {cursorStyleItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingGroupLabel>{t('settings.terminal.groupInteraction')}</SettingGroupLabel>
                <SettingRow targetId="terminal-cursor-blink" label={t('settings.terminal.cursorBlink')} description={t('settings.terminal.cursorBlinkDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.terminal.cursorBlink')} checked={terminalCursorBlink} onCheckedChange={setTerminalCursorBlink} />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-copy-on-select" label={t('settings.terminal.copyOnSelect')} description={t('settings.terminal.copyOnSelectDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.copyOnSelect')}
                      checked={terminalCopyOnSelect}
                      onCheckedChange={setTerminalCopyOnSelect}
                    />
                  </div>
                </SettingRow>
                {terminalPlatform === 'macos' && <SettingRow targetId="terminal-mac-option-is-meta" label={t('settings.terminal.macOptionIsMeta')} description={t('settings.terminal.macOptionIsMetaDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.terminal.macOptionIsMeta')} checked={terminalMacOptionIsMeta} onCheckedChange={setTerminalMacOptionIsMeta} />
                  </div>
                </SettingRow>}
                <SettingRow targetId="terminal-alt-click-moves-cursor" label={t('settings.terminal.altClickMovesCursor')} description={t('settings.terminal.altClickMovesCursorDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.terminal.altClickMovesCursor')} checked={terminalAltClickMovesCursor} onCheckedChange={setTerminalAltClickMovesCursor} />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-webgl-renderer" label={t('settings.terminal.webglRenderer')} description={t('settings.terminal.webglRendererDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.terminal.webglRenderer')} checked={terminalWebglRenderer} onCheckedChange={setTerminalWebglRenderer} />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-osc52" label={t('settings.terminal.osc52')} description={t('settings.terminal.osc52Description')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.terminal.osc52')} checked={terminalOsc52Policy === 'writeOnly'}
                      onCheckedChange={(enabled) => setTerminalOsc52Policy(enabled ? 'writeOnly' : 'disabled')} />
                  </div>
                </SettingRow>
                <SettingRow
                  targetId="terminal-predictive-echo"
                  label={t('settings.terminal.predictiveEcho')}
                  description={t('settings.terminal.predictiveEchoDescription')}
                >
                  <div className="flex justify-end">
                    <ToggleGroup
                      value={[terminalPredictiveEcho]}
                      onValueChange={(next) => {
                        const selected = next[0];
                        if (selected === 'off' || selected === 'auto' || selected === 'always') {
                          setTerminalPredictiveEcho(selected);
                        }
                      }}
                      variant="surface"
                      spacing={0.5}
                      aria-label={t('settings.terminal.predictiveEcho')}
                    >
                      <ToggleGroupItem value="off" className="h-7 px-2.5 text-xs">
                        {t('settings.terminal.predictiveEcho.off')}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="auto" className="h-7 px-2.5 text-xs">
                        {t('settings.terminal.predictiveEcho.auto')}
                      </ToggleGroupItem>
                      <ToggleGroupItem value="always" className="h-7 px-2.5 text-xs">
                        {t('settings.terminal.predictiveEcho.always')}
                      </ToggleGroupItem>
                    </ToggleGroup>
                  </div>
                </SettingRow>
                <SettingRow
                  targetId="terminal-trim-trailing-whitespace"
                  label={t('settings.terminal.trimTrailingWhitespace')}
                  description={t('settings.terminal.trimTrailingWhitespaceDescription')}
                >
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.trimTrailingWhitespace')}
                      checked={terminalTrimTrailingWhitespace}
                      onCheckedChange={setTerminalTrimTrailingWhitespace}
                    />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-url-detection" label={t('settings.terminal.urlDetection')} description={t('settings.terminal.urlDetectionDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.urlDetection')}
                      checked={terminalUrlDetection}
                      onCheckedChange={setTerminalUrlDetection}
                    />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-bell-style" label={t('settings.terminal.bellStyle')} description={t('settings.terminal.bellStyleDescription')}>
                  <Select items={bellStyleItems} value={terminalBellStyle} onValueChange={(value) => { if (value) setTerminalBellStyle(value as TerminalBellStyle); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.bellStyle')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {bellStyleItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow
                  targetId="terminal-scrollback"
                  label={t('settings.terminal.scrollback')}
                  description={t('settings.terminal.scrollbackDescription')}
                >
                  <Select items={scrollbackItems} value={String(terminalScrollback)} onValueChange={(value) => { if (value) setTerminalScrollback(Number(value)); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.scrollback')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {scrollbackItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingGroupLabel>{t('settings.terminal.groupSafety')}</SettingGroupLabel>
                <SettingRow
                  targetId="terminal-multi-line-paste-warning"
                  label={t('settings.terminal.multiLinePasteWarning')}
                  description={t('settings.terminal.multiLinePasteWarningDescription')}
                >
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.multiLinePasteWarning')}
                      checked={terminalMultiLinePasteWarning}
                      onCheckedChange={setTerminalMultiLinePasteWarning}
                    />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-large-paste-warning" label={t('settings.terminal.largePasteWarning')} description={t('settings.terminal.largePasteWarningDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.largePasteWarning')}
                      checked={terminalLargePasteWarning}
                      onCheckedChange={setTerminalLargePasteWarning}
                    />
                  </div>
                </SettingRow>
                <SettingGroupLabel>{t('settings.terminal.groupSessions')}</SettingGroupLabel>
                <div className="min-w-0 px-4 py-3" data-terminal-title-settings data-settings-target="terminal-title-template">
                  <TerminalTitleSettings />
                </div>
                <SettingRow targetId="terminal-auto-reconnect" label={t('settings.terminal.autoReconnect')} description={t('settings.terminal.autoReconnectDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.autoReconnect')}
                      checked={terminalAutoReconnect}
                      onCheckedChange={setTerminalAutoReconnect}
                    />
                  </div>
                </SettingRow>
                <SettingRow targetId="terminal-tab-position" label={t('settings.terminal.tabPosition')} description={t('settings.terminal.tabPositionDescription')}>
                  <Select
                    items={terminalTabPositionItems}
                    value={terminalTabPosition}
                    onValueChange={(value) => {
                      if (value) setTerminalTabPosition(value as TerminalTabPosition);
                    }}
                  >
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.terminal.tabPosition')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {terminalTabPositionItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="terminal-hide-single-tab-bar" label={t('settings.terminal.hideSingleTabBar')} description={t('settings.terminal.hideSingleTabBarDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.terminal.hideSingleTabBar')}
                      checked={terminalHideSingleTabBar}
                      onCheckedChange={setTerminalHideSingleTabBar}
                    />
                  </div>
                </SettingRow>
              </SettingsGrid>
            </TabsContent>

            <TabsContent value="sftp" className="w-full px-3">
              <SettingsGrid>
                <SettingRow targetId="sftp-show-hidden-files" label={t('settings.sftp.showHiddenFiles')} description={t('settings.sftp.showHiddenFilesDescription')}>
                  <div className="flex justify-end">
                    <Switch aria-label={t('settings.sftp.showHiddenFiles')} checked={sftpShowHiddenFiles} onCheckedChange={setSftpShowHiddenFiles} />
                  </div>
                </SettingRow>
                <SettingRow targetId="sftp-conflict-policy" label={t('settings.sftp.conflictPolicy')} description={t('settings.sftp.conflictPolicyDescription')}>
                  <Select items={sftpConflictPolicyItems} value={sftpConflictPolicy} onValueChange={(value) => { if (value) setSftpConflictPolicy(value as SftpConflictPolicy); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.sftp.conflictPolicy')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {sftpConflictPolicyItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="sftp-retry-count" label={t('settings.sftp.retryCount')} description={t('settings.sftp.retryCountDescription')}>
                  <Select items={sftpRetryCountItems} value={String(sftpRetryCount)} onValueChange={(value) => { if (value) setSftpRetryCount(Number(value)); }}>
                    <SelectTrigger variant="ghost" size="sm" aria-label={t('settings.sftp.retryCount')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false}>
                      <SelectGroup>
                        {sftpRetryCountItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </SettingRow>
                <SettingRow targetId="sftp-download-directory" label={t('settings.sftp.downloadDirectory')} description={t('settings.sftp.downloadDirectoryDescription')}>
                  <div className="flex gap-2">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            variant="soft"
                            size="sm"
                            className="min-w-0 flex-1 justify-start"
                            onClick={() => {
                              void invokePickLocalFolder().then((folders) => {
                                if (folders[0]) setSftpDownloadDirectory(folders[0]);
                              });
                            }}
                          />
                        }
                      >
                        <span className="truncate">{sftpDownloadDirectory || t('settings.sftp.downloadDirectoryAsk')}</span>
                      </TooltipTrigger>
                      <TooltipContent className="break-all">{sftpDownloadDirectory || t('settings.sftp.downloadDirectoryAsk')}</TooltipContent>
                    </Tooltip>
                    {sftpDownloadDirectory && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0"
                        aria-label={t('settings.sftp.downloadDirectoryClear')}
                        onClick={() => setSftpDownloadDirectory('')}
                      >
                        <XIcon />
                      </Button>
                    )}
                  </div>
                </SettingRow>
                <SettingRow targetId="sftp-hide-single-tab-bar" label={t('settings.sftp.hideSingleTabBar')} description={t('settings.sftp.hideSingleTabBarDescription')}>
                  <div className="flex justify-end">
                    <Switch
                      aria-label={t('settings.sftp.hideSingleTabBar')}
                      checked={sftpHideSingleTabBar}
                      onCheckedChange={setSftpHideSingleTabBar}
                    />
                  </div>
                </SettingRow>
              </SettingsGrid>
            </TabsContent>

            <TabsContent value="ai" className="w-full px-3">
              <AiSettingsSection embedded />
            </TabsContent>

            <TabsContent value="usage" className="w-full px-3">
              <AiUsageSettingsSection active={open && activeSection === 'usage'} />
            </TabsContent>

            <TabsContent value="network" className="w-full px-3">
              <NetworkDiagnosticsSection active={open && activeSection === 'network'} />
            </TabsContent>

            <TabsContent value="storage" className="w-full px-3">
              <StorageSettingsSection active={open && activeSection === 'storage'} />
            </TabsContent>

            <TabsContent value="shortcuts" className="w-full px-3">
              <div className="flex flex-col gap-3">
                <SettingsGroup title={t('settings.shortcuts.groupHints')}>
                  <SettingRow
                    targetId="shortcuts-hold-hints"
                    label={t('settings.shortcuts.holdHints')}
                    description={t('settings.shortcuts.holdHintsDescription')}
                  >
                    <div className="flex items-center justify-end">
                      <Switch
                        aria-label={t('settings.shortcuts.holdHints')}
                        checked={shortcutHoldHints}
                        onCheckedChange={setShortcutHoldHints}
                      />
                    </div>
                  </SettingRow>
                </SettingsGroup>
                {SHORTCUT_GROUPS.map((group) => (
                  <SettingsGroup key={group.id} title={t(SHORTCUT_GROUP_LABEL_KEYS[group.id])}>
                    {group.actions.map((action) => {
                      const binding = shortcuts[action] ?? DEFAULT_SHORTCUTS[action];
                      const leaderBinding = shortcuts.terminalLeader ?? DEFAULT_SHORTCUTS.terminalLeader;
                      return (
                        <div
                          key={action}
                          data-settings-target={`shortcut-${action}`}
                          className="flex min-h-11 items-center justify-between gap-3 px-4 py-1.5"
                        >
                          <span className="text-sm font-medium">{shortcutLabels[action]}</span>
                          <div className="flex items-center gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="min-w-20 justify-end px-1.5"
                              onClick={() => {
                                setConflictAction(null);
                                setEditingAction(action);
                              }}
                            >
                              {isLeaderShortcutAction(action) ? (
                                <span className="flex items-center gap-1.5">
                                  <ShortcutKeys shortcut={leaderBinding} />
                                  <span aria-hidden="true" className="text-muted-foreground">
                                    →
                                  </span>
                                  <ShortcutKeys shortcut={binding} />
                                </span>
                              ) : (
                                <ShortcutKeys shortcut={binding} />
                              )}
                            </Button>
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    disabled={binding === DEFAULT_SHORTCUTS[action]}
                                    aria-label={t('settings.shortcuts.resetOne', { action: shortcutLabels[action] })}
                                  />
                                }
                                onClick={() => {
                                  const conflict = findShortcutConflict({ ...DEFAULT_SHORTCUTS, ...shortcuts }, action, DEFAULT_SHORTCUTS[action]);
                                  if (conflict) {
                                    setEditingAction(action);
                                    setConflictAction(conflict);
                                    return;
                                  }
                                  resetShortcut(action);
                                }}
                              >
                                <RotateCcwIcon />
                              </TooltipTrigger>
                              <TooltipContent>{t('settings.shortcuts.reset')}</TooltipContent>
                            </Tooltip>
                          </div>
                        </div>
                      );
                    })}
                  </SettingsGroup>
                ))}
              </div>
            </TabsContent>
                </>
              )}
                </div>
              </ScrollArea>
            </section>
          </Tabs>

          <Dialog
          open={editingAction !== null}
          disablePointerDismissal
          onOpenChange={(open) => {
            if (!open) closeRecorder();
          }}
        >
          <DialogContent className="max-w-sm gap-4 border-border/60 bg-card p-5 sm:rounded-2xl" showCloseButton={false}>
            <DialogHeader className="gap-1">
              <DialogTitle className="text-sm font-semibold text-foreground">{t('settings.shortcuts.recordTitle')}</DialogTitle>
              <DialogDescription className="text-xs">{editingAction ? shortcutLabels[editingAction] : ''}</DialogDescription>
            </DialogHeader>
            <div
              role="button"
              tabIndex={0}
              autoFocus
              onKeyDown={handleShortcutCapture}
              className="flex min-h-24 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border/80 bg-muted/35 px-4 py-5 text-center outline-none"
            >
              <KeyboardIcon className="size-6 text-muted-foreground" />
              <p className="text-sm font-medium">{t('settings.shortcuts.recordPrompt')}</p>
              <p className="text-xs text-muted-foreground">
                {editingAction && isLeaderShortcutAction(editingAction)
                  ? t('settings.shortcuts.recordHintBareKey')
                  : t('settings.shortcuts.recordHint')}
              </p>
            </div>
            {conflictAction && (
              <p role="alert" className="text-xs text-destructive">
                {t('settings.shortcuts.conflict', { action: shortcutLabels[conflictAction] })}
              </p>
            )}
            <DialogFooter className="pt-0">
              <Button type="button" variant="soft" size="sm" onClick={closeRecorder}>
                {t('common.cancel')}
              </Button>
            </DialogFooter>
          </DialogContent>
          </Dialog>
        </TooltipProvider>
      </DialogContent>
    </Dialog>
  );
};
