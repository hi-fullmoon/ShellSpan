import { create } from 'zustand';
import {
  DEFAULT_TERMINAL_MINIMUM_CONTRAST_RATIO,
  normalizeTerminalColorOverrides,
  normalizeTerminalMinimumContrastRatio,
  type TerminalColorOverrides,
  type TerminalMinimumContrastRatio,
} from '@/lib/terminal/terminal-colors';
import { DEFAULT_TAB_TITLE_TEMPLATE, normalizeTabTitleOverrides, validTabTitleTemplate } from '@/lib/terminal/tab-title';
import { subscribeWithSelector } from 'zustand/middleware';
import { shallow } from 'zustand/shallow';
import { changeLocale } from '@/locales';
import type { AppSection, Locale, NotificationTriggerPolicy, PetdexDiagnostic, SettingsSection, SettingsTarget, SftpConflictPolicy, ShortcutAction, ShortcutBindings, TerminalBellStyle, TerminalColorScheme, TerminalCursorStyle, TerminalFontFamily, TerminalOsc52Policy, TerminalTabPosition, ThemeMode, WorkbenchTab } from '@/types';
import {
  invokeLoadPreferences,
  invokeSavePreferences,
} from '@/lib/ipc/tauri';
import { createLogger } from '@/lib/logger';
import { findShortcutConflict } from '@/lib/shortcuts';
import { configurePetdexSettings, newestMessageDiagnostic, type PetdexMessageDiagnostic, type PetdexSettings } from '@/lib/petdex/messages';
import { DEFAULT_PETDEX_MESSAGE_PREFERENCES, normalizePetdexMessagePreferences, type PetdexMessagePreferences } from '@/lib/petdex/message-preferences';
import { DEFAULT_PETDEX_CATEGORIES, normalizePetdexCategories, resolvePetdexSettings } from '@/lib/petdex/preferences';
import type { PetdexConfigurationPatch } from '@/lib/petdex/preferences';
import type { PetdexCategories } from '@/types';
import { DEFAULT_TERMINAL_FONT_SIZE, normalizeTerminalFontName, normalizeTerminalFontSize } from '@/lib/terminal/terminal-font';

const logger = createLogger('appStore');

const CURRENT_SHORTCUTS_VERSION = 2;

// These actions were added to an existing persisted shortcut map. An older
// customization takes precedence when a newly introduced default overlaps it.
const SHORTCUT_MIGRATION_ACTIONS: readonly ShortcutAction[] = [
  'openCommandPalette', 'newTerminalTab', 'newSftpConnection',
  'findSftp', 'closeSftpTab', 'switchSftpTab', 'nextSftpTab', 'previousSftpTab',
  'terminalZoomPane', 'terminalEqualizePanes', 'terminalSwapPane',
  'terminalPreviousCommand', 'terminalNextCommand',
  'openShortcuts', 'toggleAgentWorkspace', 'toggleAgentWorkspaceSidebar',
  'terminalClearScreen', 'terminalSendToAi',
  'terminalToggleBroadcast', 'terminalScrollToBottom',
  'sftpRefresh', 'sftpNewFolder', 'sftpToggleHiddenFiles',
  'sftpFocusPath', 'sftpParentDirectory', 'sftpOpenTerminalHere',
];

export const DEFAULT_SHORTCUTS: ShortcutBindings = {
  openWorkbench: 'mod+1',
  openTerminal: 'mod+2',
  openSftp: 'mod+3',
  openSettings: 'mod+,',
  openShortcuts: 'mod+/',
  openCommandPalette: 'mod+k',
  toggleAiPanel: 'mod+shift+a',
  toggleAgentWorkspace: 'mod+shift+f',
  toggleAgentWorkspaceSidebar: 'mod+shift+b',
  newTerminalTab: 'mod+t',
  closeTerminalTab: 'mod+w',
  switchTerminalTab: 'mod+shift+o',
  nextTerminalTab: 'mod+shift+]',
  previousTerminalTab: 'mod+shift+[',
  findTerminal: 'mod+f',
  terminalClearScreen: 'mod+shift+k',
  terminalSendToAi: 'mod+shift+l',
  newSftpConnection: 'mod+t',
  findSftp: 'mod+f',
  closeSftpTab: 'mod+w',
  switchSftpTab: 'mod+shift+o',
  nextSftpTab: 'mod+shift+]',
  previousSftpTab: 'mod+shift+[',
  sftpRefresh: 'mod+r',
  sftpNewFolder: 'mod+shift+n',
  sftpToggleHiddenFiles: 'mod+shift+.',
  sftpFocusPath: 'mod+l',
  sftpParentDirectory: 'mod+arrowup',
  sftpOpenTerminalHere: 'mod+shift+t',
  terminalLeader: 'ctrl+b',
  terminalFocusLeft: 'h',
  terminalFocusDown: 'j',
  terminalFocusUp: 'k',
  terminalFocusRight: 'l',
  terminalSplitRight: 'v',
  terminalSplitDown: 's',
  terminalZoomPane: 'z',
  terminalEqualizePanes: '=',
  terminalSwapPane: '}',
  terminalPreviousCommand: '[',
  terminalNextCommand: ']',
  terminalToggleBroadcast: 'b',
  terminalScrollToBottom: 'g',
  terminalClosePane: 'x',
};

interface AppPreferences extends PetdexMessagePreferences {
  terminalTabTitleTemplate: string;
  terminalTabTitleOverrides: Record<string, string>;
  terminalTabTitleCustom: boolean;
  terminalTabTitleCustomOverrides: Record<string, boolean>;
  theme: ThemeMode;
  locale: Locale;
  profileName: string;
  profileAvatar: string;
  startupUpdateCheck: boolean;
  showAgentWorkspace: boolean;
  petdexEnabled: boolean;
  petdexCategories: PetdexCategories;
  startupSection: AppSection;
  terminalFontSize: number;
  terminalFontFamily: TerminalFontFamily;
  terminalCustomFontFamily: string;
  terminalMacOptionIsMeta: boolean;
  terminalAltClickMovesCursor: boolean;
  terminalWebglRenderer: boolean;
  terminalOsc52Policy: TerminalOsc52Policy;
  terminalCommandNotificationThresholdSec: number;
  terminalCursorBlink: boolean;
  terminalCursorStyle: TerminalCursorStyle;
  terminalCopyOnSelect: boolean;
  terminalScrollback: number;
  terminalColorScheme: TerminalColorScheme;
  terminalColorOverrides: TerminalColorOverrides;
  terminalMinimumContrastRatio: TerminalMinimumContrastRatio;
  terminalMultiLinePasteWarning: boolean;
  terminalLargePasteWarning: boolean;
  terminalAutoReconnect: boolean;
  terminalLineHeight: number;
  terminalLetterSpacing: number;
  terminalUrlDetection: boolean;
  terminalTrimTrailingWhitespace: boolean;
  terminalBellStyle: TerminalBellStyle;
  confirmBeforeExit: boolean;
  restoreWorkspace: boolean;
  sftpShowHiddenFiles: boolean;
  sftpConflictPolicy: SftpConflictPolicy;
  sftpRetryCount: number;
  sftpDownloadDirectory: string;
  sftpCompletionNotification: boolean;
  notificationsEnabled: boolean;
  notificationTriggerPolicy: NotificationTriggerPolicy;
  aiNotifyApproval: boolean;
  aiNotifyQuestion: boolean;
  aiNotifySudo: boolean;
  aiNotifyCompleted: boolean;
  aiNotifyFailed: boolean;
  terminalHideSingleTabBar: boolean;
  terminalTabPosition: TerminalTabPosition;
  terminalSideTabWidth: number;
  terminalSideTabCollapsed: boolean;
  sftpHideSingleTabBar: boolean;
  shortcutHoldHints: boolean;
  shortcutsVersion: number;
  shortcuts: ShortcutBindings;
}

interface AppState extends AppPreferences {
  setTerminalTabTitleTemplate: (template: string, custom?: boolean) => void;
  setTerminalTabTitleOverride: (profileId: string, template: string | null, custom?: boolean) => void;
  initialized: boolean;
  petdexBackendEnabled: boolean;
  petdexBackendCategories: PetdexCategories;
  petdexRequestedCategories: PetdexCategories | null;
  petdexRequestedEnabled: boolean | null;
  petdexConfiguring: boolean;
  petdexBackendMessages: PetdexMessagePreferences;
  petdexRequestedMessages: PetdexMessagePreferences | null;
  petdexMessageDiagnostic: PetdexMessageDiagnostic | null;
  petdexConfigurationFailed: boolean;
  setPetdexMessagePreference: (key: keyof PetdexMessagePreferences, enabled: boolean) => Promise<PetdexDiagnostic>;
  receivePetdexMessageDiagnostic: (snapshot: PetdexMessageDiagnostic) => void;
  activeSection: AppSection;
  activeWorkbenchTab: WorkbenchTab;
  activeSettingsSection: SettingsSection;
  settingsDialogOpen: boolean;
  pendingSettingsTarget: SettingsTarget | null;
  pendingWorkbenchAction: 'newConnection' | null;
  hydrateFromDb: () => Promise<void>;
  setActiveSection: (section: AppSection) => void;
  setActiveWorkbenchTab: (tab: WorkbenchTab) => void;
  setActiveSettingsSection: (section: SettingsSection) => void;
  setSettingsDialogOpen: (open: boolean) => void;
  openSettings: (section?: SettingsSection, target?: SettingsTarget) => void;
  consumeSettingsTarget: (target: SettingsTarget) => void;
  requestNewConnection: () => void;
  consumeWorkbenchAction: (action: 'newConnection') => void;
  setTheme: (theme: ThemeMode) => void;
  setLocale: (locale: Locale) => void;
  setProfileName: (name: string) => void;
  setProfileAvatar: (avatar: string) => void;
  setStartupUpdateCheck: (enabled: boolean) => void;
  setShowAgentWorkspace: (enabled: boolean) => void;
  setPetdexEnabled: (enabled: boolean) => Promise<PetdexDiagnostic>;
  setPetdexCategory: (category: keyof PetdexCategories, enabled: boolean) => Promise<PetdexDiagnostic>;
  setStartupSection: (section: AppSection) => void;
  setTerminalFontSize: (fontSize: number) => void;
  setTerminalFontFamily: (fontFamily: TerminalFontFamily) => void;
  setTerminalCustomFontFamily: (name: string) => void;
  setTerminalMacOptionIsMeta: (enabled: boolean) => void;
  setTerminalAltClickMovesCursor: (enabled: boolean) => void;
  setTerminalWebglRenderer: (enabled: boolean) => void;
  setTerminalOsc52Policy: (policy: TerminalOsc52Policy) => void;
  setTerminalCommandNotificationThresholdSec: (seconds: number) => void;
  setTerminalCursorBlink: (enabled: boolean) => void;
  setTerminalCursorStyle: (cursorStyle: TerminalCursorStyle) => void;
  setTerminalCopyOnSelect: (enabled: boolean) => void;
  setTerminalScrollback: (lines: number) => void;
  setTerminalColorScheme: (scheme: TerminalColorScheme) => void;
  setTerminalColorOverrides: (colors: TerminalColorOverrides) => void;
  setTerminalMinimumContrastRatio: (ratio: TerminalMinimumContrastRatio) => void;
  setTerminalMultiLinePasteWarning: (enabled: boolean) => void;
  setTerminalLargePasteWarning: (enabled: boolean) => void;
  setTerminalAutoReconnect: (enabled: boolean) => void;
  setTerminalLineHeight: (lineHeight: number) => void;
  setTerminalLetterSpacing: (letterSpacing: number) => void;
  setTerminalUrlDetection: (enabled: boolean) => void;
  setTerminalTrimTrailingWhitespace: (enabled: boolean) => void;
  setTerminalBellStyle: (style: TerminalBellStyle) => void;
  setConfirmBeforeExit: (enabled: boolean) => void;
  setRestoreWorkspace: (enabled: boolean) => void;
  setSftpShowHiddenFiles: (enabled: boolean) => void;
  setSftpConflictPolicy: (policy: SftpConflictPolicy) => void;
  setSftpRetryCount: (count: number) => void;
  setSftpDownloadDirectory: (path: string) => void;
  setSftpCompletionNotification: (enabled: boolean) => void;
  setNotificationsEnabled: (enabled: boolean) => void;
  setNotificationTriggerPolicy: (policy: NotificationTriggerPolicy) => void;
  setAiNotifyApproval: (enabled: boolean) => void;
  setAiNotifyQuestion: (enabled: boolean) => void;
  setAiNotifySudo: (enabled: boolean) => void;
  setAiNotifyCompleted: (enabled: boolean) => void;
  setAiNotifyFailed: (enabled: boolean) => void;
  setTerminalHideSingleTabBar: (enabled: boolean) => void;
  setTerminalTabPosition: (position: TerminalTabPosition) => void;
  setTerminalSideTabWidth: (width: number) => void;
  setTerminalSideTabCollapsed: (collapsed: boolean) => void;
  setSftpHideSingleTabBar: (enabled: boolean) => void;
  setShortcutHoldHints: (enabled: boolean) => void;
  setShortcut: (action: ShortcutAction, shortcut: string) => void;
  resetShortcut: (action: ShortcutAction) => void;
  resetShortcuts: () => void;
}

type PersistedAppPreferences = Omit<
  AppPreferences,
  'petdexEnabled' | 'petdexCategories' | 'petdexMessagesEnabled' | 'petdexMessageDetailsEnabled'
>;

const PREFERENCE_KEYS: readonly (keyof PersistedAppPreferences)[] = [
  'terminalTabTitleTemplate', 'terminalTabTitleOverrides',
  'terminalTabTitleCustom', 'terminalTabTitleCustomOverrides',
  'theme', 'locale', 'profileName', 'profileAvatar', 'startupUpdateCheck', 'showAgentWorkspace', 'startupSection',
  'terminalFontSize', 'terminalFontFamily', 'terminalCursorBlink',
  'terminalCustomFontFamily', 'terminalMacOptionIsMeta', 'terminalAltClickMovesCursor', 'terminalWebglRenderer', 'terminalOsc52Policy',
  'terminalCommandNotificationThresholdSec',
  'terminalCursorStyle', 'terminalCopyOnSelect', 'terminalScrollback',
  'terminalColorScheme', 'terminalColorOverrides', 'terminalMinimumContrastRatio', 'terminalMultiLinePasteWarning',
  'terminalLargePasteWarning', 'terminalAutoReconnect',
  'terminalLineHeight', 'terminalLetterSpacing', 'terminalUrlDetection',
  'terminalTrimTrailingWhitespace',
  'terminalBellStyle', 'confirmBeforeExit', 'restoreWorkspace',
  'sftpShowHiddenFiles', 'sftpConflictPolicy', 'sftpRetryCount',
  'sftpDownloadDirectory', 'sftpCompletionNotification',
  'notificationsEnabled', 'notificationTriggerPolicy',
  'aiNotifyApproval', 'aiNotifyQuestion', 'aiNotifySudo', 'aiNotifyCompleted', 'aiNotifyFailed',
  'terminalHideSingleTabBar', 'terminalTabPosition', 'terminalSideTabWidth', 'terminalSideTabCollapsed', 'sftpHideSingleTabBar', 'shortcutHoldHints', 'shortcuts',
];

export const DEFAULT_TERMINAL_SIDE_TAB_WIDTH = 176;
export const MIN_TERMINAL_SIDE_TAB_WIDTH = 128;
export const MAX_TERMINAL_SIDE_TAB_WIDTH = 360;

export function normalizeTerminalTabPosition(value: unknown): TerminalTabPosition {
  return value === 'left' || value === 'right' ? 'left' : 'top';
}

export function normalizeTerminalSideTabWidth(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TERMINAL_SIDE_TAB_WIDTH;
  return Math.round(Math.min(MAX_TERMINAL_SIDE_TAB_WIDTH, Math.max(MIN_TERMINAL_SIDE_TAB_WIDTH, value)));
}

function getDefaultPreferences(): AppPreferences {
  return {
    terminalTabTitleTemplate: DEFAULT_TAB_TITLE_TEMPLATE,
    terminalTabTitleOverrides: {},
    terminalTabTitleCustom: false,
    terminalTabTitleCustomOverrides: {},
    theme: 'system',
    locale: 'zh-CN',
    profileName: '',
    profileAvatar: '',
    startupUpdateCheck: true,
    showAgentWorkspace: false,
    petdexEnabled: false,
    ...DEFAULT_PETDEX_MESSAGE_PREFERENCES,
    petdexCategories: { ...DEFAULT_PETDEX_CATEGORIES },
    startupSection: 'workbench',
    terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
    terminalFontFamily: 'system',
    terminalCustomFontFamily: '',
    terminalMacOptionIsMeta: false,
    terminalAltClickMovesCursor: true,
    terminalWebglRenderer: false,
    terminalOsc52Policy: 'writeOnly',
    terminalCommandNotificationThresholdSec: 10,
    terminalCursorBlink: true,
    terminalCursorStyle: 'block',
    terminalCopyOnSelect: true,
    terminalScrollback: 10000,
    terminalColorScheme: 'app',
    terminalColorOverrides: {},
    terminalMinimumContrastRatio: DEFAULT_TERMINAL_MINIMUM_CONTRAST_RATIO,
    terminalMultiLinePasteWarning: true,
    terminalLargePasteWarning: true,
    terminalAutoReconnect: true,
    terminalLineHeight: 1,
    terminalLetterSpacing: 0,
    terminalUrlDetection: true,
    terminalTrimTrailingWhitespace: true,
    terminalBellStyle: 'none',
    confirmBeforeExit: true,
    restoreWorkspace: true,
    sftpShowHiddenFiles: true,
    sftpConflictPolicy: 'ask',
    sftpRetryCount: 1,
    sftpDownloadDirectory: '',
    sftpCompletionNotification: true,
    notificationsEnabled: true,
    notificationTriggerPolicy: 'whenUnfocusedOrHidden',
    aiNotifyApproval: true,
    aiNotifyQuestion: true,
    aiNotifySudo: true,
    aiNotifyCompleted: true,
    aiNotifyFailed: true,
    terminalHideSingleTabBar: false,
    terminalTabPosition: 'top',
    terminalSideTabWidth: DEFAULT_TERMINAL_SIDE_TAB_WIDTH,
    terminalSideTabCollapsed: false,
    sftpHideSingleTabBar: false,
    shortcutHoldHints: true,
    shortcutsVersion: CURRENT_SHORTCUTS_VERSION,
    shortcuts: DEFAULT_SHORTCUTS,
  };
}

const defaults = getDefaultPreferences();

const LEGACY_SHORTCUT_ACTION_KEYS: Partial<Record<ShortcutAction, string>> = {
  toggleAgentWorkspace: 'toggleFocusMode',
  toggleAgentWorkspaceSidebar: 'toggleFocusSidebar',
};

export function mergeShortcutBindings(
  value: unknown,
  storedVersion = 1,
): ShortcutBindings {
  const stored = value && typeof value === 'object'
    ? value as Record<string, unknown>
    : {};
  const merged = Object.fromEntries(
    (Object.entries(DEFAULT_SHORTCUTS) as Array<[ShortcutAction, string]>).map(
      ([action, fallback]) => {
        const legacyKey = LEGACY_SHORTCUT_ACTION_KEYS[action];
        const candidate = stored[action] !== undefined
          ? stored[action]
          : (legacyKey ? stored[legacyKey] : undefined);
        const usable = typeof candidate === 'string'
          && (candidate.length > 0 || SHORTCUT_MIGRATION_ACTIONS.includes(action));
        return [action, usable ? candidate : fallback];
      },
    ),
  ) as ShortcutBindings;

  if (storedVersion < CURRENT_SHORTCUTS_VERSION) {
    const isLegacyPalette = stored.openCommandPalette === undefined || stored.openCommandPalette === 'mod+shift+p';
    const isLegacyTerminalNew = stored.newTerminalTab === undefined || stored.newTerminalTab === 'mod+k';
    const isLegacySftpNew = stored.newSftpConnection === undefined || stored.newSftpConnection === 'mod+k';
    const hasLegacyTrio = stored.openCommandPalette === 'mod+shift+p'
      || stored.newTerminalTab === 'mod+k'
      || stored.newSftpConnection === 'mod+k';
    if (hasLegacyTrio && isLegacyPalette && isLegacyTerminalNew && isLegacySftpNew) {
      const candidate: ShortcutBindings = {
        ...merged,
        openCommandPalette: DEFAULT_SHORTCUTS.openCommandPalette,
        newTerminalTab: DEFAULT_SHORTCUTS.newTerminalTab,
        newSftpConnection: DEFAULT_SHORTCUTS.newSftpConnection,
      };
      const canUpgrade = !findShortcutConflict(candidate, 'openCommandPalette', candidate.openCommandPalette)
        && !findShortcutConflict(candidate, 'newTerminalTab', candidate.newTerminalTab)
        && !findShortcutConflict(candidate, 'newSftpConnection', candidate.newSftpConnection);
      if (canUpgrade) {
        merged.openCommandPalette = candidate.openCommandPalette;
        merged.newTerminalTab = candidate.newTerminalTab;
        merged.newSftpConnection = candidate.newSftpConnection;
      }
    }
  }

  for (const action of SHORTCUT_MIGRATION_ACTIONS) {
    const legacyKey = LEGACY_SHORTCUT_ACTION_KEYS[action];
    const raw = stored[action] !== undefined ? stored[action] : (legacyKey ? stored[legacyKey] : undefined);
    const hasValidStored = typeof raw === 'string' && raw.length > 0;
    if (!hasValidStored && findShortcutConflict(merged, action, merged[action])) {
      merged[action] = '';
    }
  }
  return merged;
}

export const PROFILE_NAME_MAX_LENGTH = 32;
const PROFILE_AVATAR_MAX_LENGTH = 2_000_000;
const PROFILE_AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

export function sanitizeProfileName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, PROFILE_NAME_MAX_LENGTH);
}

export function sanitizeProfileAvatar(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.length > PROFILE_AVATAR_MAX_LENGTH
    || !PROFILE_AVATAR_PATTERN.test(value)
  ) {
    return '';
  }
  return value;
}

function entriesToPreferences(entries: [string, string][]): Partial<AppPreferences> {
  const prefs: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    try { prefs[key] = JSON.parse(value); } catch { prefs[key] = value; }
  }
  const savedPetdex = prefs.petdexConfiguration;
  if (savedPetdex && typeof savedPetdex === 'object') {
    Object.assign(prefs, normalizePetdexMessagePreferences(savedPetdex));
    if ('enabled' in savedPetdex && typeof savedPetdex.enabled === 'boolean') prefs.petdexEnabled = savedPetdex.enabled;
    if ('categories' in savedPetdex) prefs.petdexCategories = savedPetdex.categories;
  }

  return {
    theme: (prefs.theme as ThemeMode) ?? defaults.theme,
    terminalTabTitleTemplate: validTabTitleTemplate(prefs.terminalTabTitleTemplate) ? prefs.terminalTabTitleTemplate : DEFAULT_TAB_TITLE_TEMPLATE,
    terminalTabTitleOverrides: normalizeTabTitleOverrides(prefs.terminalTabTitleOverrides),
    terminalTabTitleCustom: prefs.terminalTabTitleCustom === true,
    terminalTabTitleCustomOverrides: Object.fromEntries(
      Object.keys(normalizeTabTitleOverrides(prefs.terminalTabTitleOverrides)).map((id) => [
        id,
        prefs.terminalTabTitleCustomOverrides !== null
          && typeof prefs.terminalTabTitleCustomOverrides === 'object'
          && !Array.isArray(prefs.terminalTabTitleCustomOverrides)
          && (prefs.terminalTabTitleCustomOverrides as Record<string, unknown>)[id] === true,
      ]),
    ),
    locale: (prefs.locale as Locale) ?? defaults.locale,
    profileName: sanitizeProfileName(prefs.profileName),
    profileAvatar: sanitizeProfileAvatar(prefs.profileAvatar),
    startupUpdateCheck: (prefs.startupUpdateCheck as boolean) ?? defaults.startupUpdateCheck,
    showAgentWorkspace: typeof prefs.showAgentWorkspace === 'boolean'
      ? prefs.showAgentWorkspace
      : typeof prefs.showFocusMode === 'boolean'
        ? prefs.showFocusMode
        : defaults.showAgentWorkspace,
    petdexEnabled: (prefs.petdexEnabled as boolean) ?? defaults.petdexEnabled,
    petdexCategories: normalizePetdexCategories(prefs.petdexCategories),
    ...normalizePetdexMessagePreferences(prefs),
    startupSection: (prefs.startupSection as AppSection) ?? defaults.startupSection,
    terminalFontSize: normalizeTerminalFontSize(prefs.terminalFontSize),
    terminalFontFamily: (prefs.terminalFontFamily as TerminalFontFamily) ?? defaults.terminalFontFamily,
    terminalCustomFontFamily: normalizeTerminalFontName(prefs.terminalCustomFontFamily),
    terminalMacOptionIsMeta: prefs.terminalMacOptionIsMeta === true,
    terminalAltClickMovesCursor: prefs.terminalAltClickMovesCursor !== false,
    terminalWebglRenderer: prefs.terminalWebglRenderer === true,
    terminalOsc52Policy: prefs.terminalOsc52Policy === 'disabled' ? 'disabled' : 'writeOnly',
    terminalCommandNotificationThresholdSec: typeof prefs.terminalCommandNotificationThresholdSec === 'number'
      && [0, 5, 10, 30, 60].includes(prefs.terminalCommandNotificationThresholdSec)
      ? prefs.terminalCommandNotificationThresholdSec : defaults.terminalCommandNotificationThresholdSec,
    terminalCursorBlink: (prefs.terminalCursorBlink as boolean) ?? defaults.terminalCursorBlink,
    terminalCursorStyle: (prefs.terminalCursorStyle as TerminalCursorStyle) ?? defaults.terminalCursorStyle,
    terminalCopyOnSelect: (prefs.terminalCopyOnSelect as boolean) ?? defaults.terminalCopyOnSelect,
    terminalScrollback: (prefs.terminalScrollback as number) ?? defaults.terminalScrollback,
    terminalColorScheme: (prefs.terminalColorScheme as TerminalColorScheme) ?? defaults.terminalColorScheme,
    terminalColorOverrides: normalizeTerminalColorOverrides(prefs.terminalColorOverrides),
    terminalMinimumContrastRatio: normalizeTerminalMinimumContrastRatio(prefs.terminalMinimumContrastRatio),
    terminalMultiLinePasteWarning: (prefs.terminalMultiLinePasteWarning as boolean) ?? defaults.terminalMultiLinePasteWarning,
    terminalLargePasteWarning: (prefs.terminalLargePasteWarning as boolean) ?? defaults.terminalLargePasteWarning,
    terminalAutoReconnect: (prefs.terminalAutoReconnect as boolean) ?? defaults.terminalAutoReconnect,
    terminalLineHeight: (prefs.terminalLineHeight as number) ?? defaults.terminalLineHeight,
    terminalLetterSpacing: (prefs.terminalLetterSpacing as number) ?? defaults.terminalLetterSpacing,
    terminalUrlDetection: (prefs.terminalUrlDetection as boolean) ?? defaults.terminalUrlDetection,
    terminalTrimTrailingWhitespace: (prefs.terminalTrimTrailingWhitespace as boolean) ?? defaults.terminalTrimTrailingWhitespace,
    terminalBellStyle: (prefs.terminalBellStyle as TerminalBellStyle) ?? defaults.terminalBellStyle,
    confirmBeforeExit: (prefs.confirmBeforeExit as boolean) ?? defaults.confirmBeforeExit,
    restoreWorkspace: (prefs.restoreWorkspace as boolean) ?? defaults.restoreWorkspace,
    sftpShowHiddenFiles: (prefs.sftpShowHiddenFiles as boolean) ?? defaults.sftpShowHiddenFiles,
    sftpConflictPolicy: (prefs.sftpConflictPolicy as SftpConflictPolicy) ?? defaults.sftpConflictPolicy,
    sftpRetryCount: (prefs.sftpRetryCount as number) ?? defaults.sftpRetryCount,
    sftpDownloadDirectory: (prefs.sftpDownloadDirectory as string) ?? defaults.sftpDownloadDirectory,
    sftpCompletionNotification: (prefs.sftpCompletionNotification as boolean) ?? defaults.sftpCompletionNotification,
    notificationsEnabled: typeof prefs.notificationsEnabled === 'boolean'
      ? prefs.notificationsEnabled
      : defaults.notificationsEnabled,
    notificationTriggerPolicy: prefs.notificationTriggerPolicy === 'whenWindowUnfocused'
      || prefs.notificationTriggerPolicy === 'always'
      || prefs.notificationTriggerPolicy === 'whenUnfocusedOrHidden'
      ? prefs.notificationTriggerPolicy
      : defaults.notificationTriggerPolicy,
    aiNotifyApproval: typeof prefs.aiNotifyApproval === 'boolean'
      ? prefs.aiNotifyApproval
      : defaults.aiNotifyApproval,
    aiNotifyQuestion: typeof prefs.aiNotifyQuestion === 'boolean'
      ? prefs.aiNotifyQuestion
      : defaults.aiNotifyQuestion,
    aiNotifySudo: typeof prefs.aiNotifySudo === 'boolean'
      ? prefs.aiNotifySudo
      : defaults.aiNotifySudo,
    aiNotifyCompleted: typeof prefs.aiNotifyCompleted === 'boolean'
      ? prefs.aiNotifyCompleted
      : defaults.aiNotifyCompleted,
    aiNotifyFailed: typeof prefs.aiNotifyFailed === 'boolean'
      ? prefs.aiNotifyFailed
      : defaults.aiNotifyFailed,
    terminalHideSingleTabBar: (prefs.terminalHideSingleTabBar as boolean) ?? defaults.terminalHideSingleTabBar,
    terminalTabPosition: normalizeTerminalTabPosition(prefs.terminalTabPosition),
    terminalSideTabWidth: normalizeTerminalSideTabWidth(prefs.terminalSideTabWidth),
    terminalSideTabCollapsed: prefs.terminalSideTabCollapsed === true,
    sftpHideSingleTabBar: (prefs.sftpHideSingleTabBar as boolean) ?? defaults.sftpHideSingleTabBar,
    shortcutHoldHints: typeof prefs.shortcutHoldHints === 'boolean' ? prefs.shortcutHoldHints : defaults.shortcutHoldHints,
    shortcutsVersion: CURRENT_SHORTCUTS_VERSION,
    shortcuts: mergeShortcutBindings(
      prefs.shortcuts,
      typeof prefs.shortcutsVersion === 'number' ? prefs.shortcutsVersion : 1,
    ),
  };
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let petdexConfigurationRevision = 0;
let petdexConfigurationQueue: Promise<void> = Promise.resolve();

function enqueuePetdexConfiguration(enabled: boolean, categories = DEFAULT_PETDEX_CATEGORIES, messages = DEFAULT_PETDEX_MESSAGE_PREFERENCES, locale: Locale = useAppStore.getState().locale): Promise<PetdexDiagnostic> {
  const request = petdexConfigurationQueue.then(async () => {
    const result = await configurePetdexSettings({ enabled, categories, ...messages, locale });
    useAppStore.setState({ petdexBackendEnabled: result.effective.enabled, petdexBackendCategories: result.effective.categories,
      petdexBackendMessages: normalizePetdexMessagePreferences(result.effective), petdexConfigurationFailed: false,
      petdexMessageDiagnostic: newestMessageDiagnostic(useAppStore.getState().petdexMessageDiagnostic, result.messageDiagnostic) });
    return result.diagnostic;
  });
  petdexConfigurationQueue = request.then(() => undefined, () => undefined);
  return request;
}

async function updatePetdexConfiguration(patch: PetdexConfigurationPatch): Promise<PetdexDiagnostic> {
  const revision = ++petdexConfigurationRevision;
  const current = useAppStore.getState();
  useAppStore.setState({
    petdexRequestedEnabled: patch.enabled ?? current.petdexRequestedEnabled ?? current.petdexEnabled,
    petdexRequestedCategories: { ...(current.petdexRequestedCategories ?? current.petdexCategories), ...patch.categories },
    petdexRequestedMessages: normalizePetdexMessagePreferences({ ...(current.petdexRequestedMessages ?? current), ...patch }),
    petdexConfiguring: true,
  });
  // Compose each patch against the last backend acknowledgement, not a stale
  // UI snapshot. Failed changes cannot leak into a subsequent category update.
  const request = petdexConfigurationQueue.then(async () => {
    const confirmed = useAppStore.getState();
    const settings: PetdexSettings = resolvePetdexSettings({
      enabled: confirmed.petdexBackendEnabled,
      categories: confirmed.petdexBackendCategories,
      ...confirmed.petdexBackendMessages,
      locale: confirmed.locale,
    }, patch);
    const result = await configurePetdexSettings(settings);
    useAppStore.setState({ petdexBackendEnabled: result.effective.enabled, petdexBackendCategories: result.effective.categories,
      petdexConfigurationFailed: false,
      petdexBackendMessages: normalizePetdexMessagePreferences(result.effective),
      petdexMessageDiagnostic: newestMessageDiagnostic(useAppStore.getState().petdexMessageDiagnostic, result.messageDiagnostic) });
    return result.diagnostic;
  });
  petdexConfigurationQueue = request.then(() => undefined, () => undefined);
  try {
    return await request;
  } catch (error) {
    useAppStore.setState({ petdexConfigurationFailed: true });
    logger.warn('failed to update Petdex integration state');
    throw error;
  } finally {
    if (revision === petdexConfigurationRevision) {
      const confirmed = useAppStore.getState();
      useAppStore.setState({
        petdexEnabled: confirmed.petdexBackendEnabled,
        petdexCategories: confirmed.petdexBackendCategories,
        ...confirmed.petdexBackendMessages,
        petdexRequestedMessages: null,
        petdexRequestedEnabled: null,
        petdexRequestedCategories: null,
        petdexConfiguring: false,
      });
    }
  }
}

function debouncedSaveToDb(state: PersistedAppPreferences) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const entries: [string, string][] = PREFERENCE_KEYS.map((key) => [
      key as string,
      JSON.stringify(state[key]),
    ]);
    invokeSavePreferences(entries).catch((error) => {
      logger.error('failed to save preferences to database', error);
    });
  }, 500);
}

export const useAppStore = create<AppState>()(
  subscribeWithSelector((set) => ({
    ...defaults,
    initialized: false,
    petdexBackendEnabled: false,
    petdexBackendCategories: { ...DEFAULT_PETDEX_CATEGORIES },
    petdexBackendMessages: { ...DEFAULT_PETDEX_MESSAGE_PREFERENCES },
    petdexRequestedMessages: null,
    petdexMessageDiagnostic: null,
    petdexConfigurationFailed: false,
    petdexRequestedCategories: null,
    petdexRequestedEnabled: null,
    petdexConfiguring: false,
    activeSection: defaults.startupSection,
    activeWorkbenchTab: 'connections' as WorkbenchTab,
    activeSettingsSection: 'general' as SettingsSection,
    settingsDialogOpen: false,
    pendingSettingsTarget: null,
    pendingWorkbenchAction: null,

    hydrateFromDb: async () => {
      const hydrationRevision = petdexConfigurationRevision;
      try {
        const entries = await invokeLoadPreferences();
        if (entries.length > 0) {
          const prefs = entriesToPreferences(entries);
          const requestedPetdexEnabled = prefs.petdexEnabled ?? false;
          try {
            await enqueuePetdexConfiguration(requestedPetdexEnabled, prefs.petdexCategories, normalizePetdexMessagePreferences(prefs), prefs.locale);
          } catch {
            set({ petdexConfigurationFailed: true });
            logger.warn('failed to synchronize Petdex integration state');
          }
          set({
            ...prefs,
            petdexEnabled: useAppStore.getState().petdexBackendEnabled,
            petdexCategories: useAppStore.getState().petdexBackendCategories,
            ...useAppStore.getState().petdexBackendMessages,
            ...(hydrationRevision === petdexConfigurationRevision ? {
              petdexRequestedCategories: null, petdexRequestedEnabled: null, petdexRequestedMessages: null, petdexConfiguring: false,
            } : { locale: useAppStore.getState().locale }),
            initialized: true,
            activeSection: prefs.startupSection ?? defaults.startupSection,
          });
          if (prefs.locale && hydrationRevision === petdexConfigurationRevision) {
            void changeLocale(prefs.locale);
          }
          logger.info('preferences loaded from database');
        } else {
          try {
            await enqueuePetdexConfiguration(false);
          } catch {
            logger.warn('failed to initialize Petdex integration state');
          }
          set({
            petdexEnabled: false,
            petdexBackendEnabled: false,
            petdexRequestedEnabled: null,
            petdexConfiguring: false,
            initialized: true,
          });
        }
      } catch (error) {
        logger.error('failed to hydrate preferences from database', error);
        set({
          petdexEnabled: false,
          petdexBackendEnabled: false,
          petdexRequestedEnabled: null,
          petdexConfiguring: false,
          initialized: true,
        });
      }
    },

    setActiveSection: (activeSection) => set({ activeSection }),
    setActiveWorkbenchTab: (activeWorkbenchTab) => set({ activeWorkbenchTab }),
    setActiveSettingsSection: (activeSettingsSection) => set({ activeSettingsSection, pendingSettingsTarget: null }),
    setSettingsDialogOpen: (settingsDialogOpen) => set((state) => ({
      settingsDialogOpen,
      pendingSettingsTarget: settingsDialogOpen ? state.pendingSettingsTarget : null,
    })),
    openSettings: (section, target) => set((state) => ({
      settingsDialogOpen: true,
      activeSettingsSection: section ?? state.activeSettingsSection,
      pendingSettingsTarget: target ?? null,
    })),
    consumeSettingsTarget: (target) => set((state) => (
      state.pendingSettingsTarget === target
        ? { pendingSettingsTarget: null }
        : {}
    )),
    requestNewConnection: () => set({
      activeSection: 'workbench',
      activeWorkbenchTab: 'connections',
      pendingWorkbenchAction: 'newConnection',
    }),
    consumeWorkbenchAction: (action) => set((state) => (
      state.pendingWorkbenchAction === action
        ? { pendingWorkbenchAction: null }
        : {}
    )),
    setTheme: (theme) => set({ theme }),
    setLocale: (locale) => {
      void changeLocale(locale);
      set({ locale });
      if (useAppStore.getState().initialized) void updatePetdexConfiguration({ locale }).catch(() => undefined);
    },
    setProfileName: (name) => set({ profileName: sanitizeProfileName(name) }),
    setProfileAvatar: (avatar) => set({ profileAvatar: sanitizeProfileAvatar(avatar) }),
    setStartupUpdateCheck: (startupUpdateCheck) => set({ startupUpdateCheck }),
    setShowAgentWorkspace: (showAgentWorkspace) => set({ showAgentWorkspace }),
    setPetdexEnabled: (enabled) => updatePetdexConfiguration({ enabled }),
    setPetdexCategory: (category, enabled) => updatePetdexConfiguration({ categories: { [category]: enabled } }),
    setPetdexMessagePreference: (key, enabled) => updatePetdexConfiguration({ [key]: enabled }),
    receivePetdexMessageDiagnostic: (snapshot) => set((state) => {
      const next = newestMessageDiagnostic(state.petdexMessageDiagnostic, snapshot);
      return next === state.petdexMessageDiagnostic ? state : { petdexMessageDiagnostic: next };
    }),
    setStartupSection: (startupSection) => set({ startupSection }),
    setTerminalFontSize: (fontSize) => set({ terminalFontSize: normalizeTerminalFontSize(fontSize) }),
    setTerminalFontFamily: (terminalFontFamily) => set({ terminalFontFamily }),
    setTerminalCustomFontFamily: (name) => set({ terminalCustomFontFamily: normalizeTerminalFontName(name) }),
    setTerminalMacOptionIsMeta: (terminalMacOptionIsMeta) => set({ terminalMacOptionIsMeta }),
    setTerminalAltClickMovesCursor: (terminalAltClickMovesCursor) => set({ terminalAltClickMovesCursor }),
    setTerminalWebglRenderer: (terminalWebglRenderer) => set({ terminalWebglRenderer }),
    setTerminalOsc52Policy: (terminalOsc52Policy) => set({ terminalOsc52Policy }),
    setTerminalCommandNotificationThresholdSec: (terminalCommandNotificationThresholdSec) => set({ terminalCommandNotificationThresholdSec }),
    setTerminalCursorBlink: (terminalCursorBlink) => set({ terminalCursorBlink }),
    setTerminalCursorStyle: (terminalCursorStyle) => set({ terminalCursorStyle }),
    setTerminalCopyOnSelect: (terminalCopyOnSelect) => set({ terminalCopyOnSelect }),
    setTerminalScrollback: (terminalScrollback) => set({ terminalScrollback }),
    setTerminalColorScheme: (terminalColorScheme) => set({ terminalColorScheme }),
    setTerminalColorOverrides: (colors) => set({ terminalColorOverrides: normalizeTerminalColorOverrides(colors) }),
    setTerminalMinimumContrastRatio: (ratio) => set({ terminalMinimumContrastRatio: normalizeTerminalMinimumContrastRatio(ratio) }),
    setTerminalMultiLinePasteWarning: (terminalMultiLinePasteWarning) => set({ terminalMultiLinePasteWarning }),
    setTerminalLargePasteWarning: (terminalLargePasteWarning) => set({ terminalLargePasteWarning }),
    setTerminalAutoReconnect: (terminalAutoReconnect) => set({ terminalAutoReconnect }),
    setTerminalLineHeight: (terminalLineHeight) => set({ terminalLineHeight }),
    setTerminalLetterSpacing: (terminalLetterSpacing) => set({ terminalLetterSpacing }),
    setTerminalUrlDetection: (terminalUrlDetection) => set({ terminalUrlDetection }),
    setTerminalTrimTrailingWhitespace: (terminalTrimTrailingWhitespace) => set({ terminalTrimTrailingWhitespace }),
    setTerminalBellStyle: (terminalBellStyle) => set({ terminalBellStyle }),
    setTerminalTabTitleTemplate: (template, custom = false) => {
      if (validTabTitleTemplate(template)) set({ terminalTabTitleTemplate: template, terminalTabTitleCustom: custom });
    },
    setTerminalTabTitleOverride: (profileId, template, custom = false) => {
      if (template !== null && !validTabTitleTemplate(template)) return;
      set((state) => {
        const overrides = { ...state.terminalTabTitleOverrides };
        const modes = { ...state.terminalTabTitleCustomOverrides };
        if (template === null) { delete overrides[profileId]; delete modes[profileId]; }
        else { overrides[profileId] = template; modes[profileId] = custom; }
        return { terminalTabTitleOverrides: overrides, terminalTabTitleCustomOverrides: modes };
      });
    },
    setConfirmBeforeExit: (confirmBeforeExit) => set({ confirmBeforeExit }),
    setRestoreWorkspace: (restoreWorkspace) => set({ restoreWorkspace }),
    setSftpShowHiddenFiles: (sftpShowHiddenFiles) => set({ sftpShowHiddenFiles }),
    setSftpConflictPolicy: (sftpConflictPolicy) => set({ sftpConflictPolicy }),
    setSftpRetryCount: (sftpRetryCount) => set({ sftpRetryCount }),
    setSftpDownloadDirectory: (sftpDownloadDirectory) => set({ sftpDownloadDirectory }),
    setSftpCompletionNotification: (sftpCompletionNotification) => set({ sftpCompletionNotification }),
    setNotificationsEnabled: (notificationsEnabled) => set({ notificationsEnabled }),
    setNotificationTriggerPolicy: (notificationTriggerPolicy) => set({ notificationTriggerPolicy }),
    setAiNotifyApproval: (aiNotifyApproval) => set({ aiNotifyApproval }),
    setAiNotifyQuestion: (aiNotifyQuestion) => set({ aiNotifyQuestion }),
    setAiNotifySudo: (aiNotifySudo) => set({ aiNotifySudo }),
    setAiNotifyCompleted: (aiNotifyCompleted) => set({ aiNotifyCompleted }),
    setAiNotifyFailed: (aiNotifyFailed) => set({ aiNotifyFailed }),
    setTerminalHideSingleTabBar: (terminalHideSingleTabBar) => set({ terminalHideSingleTabBar }),
    setTerminalTabPosition: (terminalTabPosition) => set({ terminalTabPosition: normalizeTerminalTabPosition(terminalTabPosition) }),
    setTerminalSideTabWidth: (terminalSideTabWidth) => set({ terminalSideTabWidth: normalizeTerminalSideTabWidth(terminalSideTabWidth) }),
    setTerminalSideTabCollapsed: (terminalSideTabCollapsed) => set({ terminalSideTabCollapsed }),
    setSftpHideSingleTabBar: (sftpHideSingleTabBar) => set({ sftpHideSingleTabBar }),
    setShortcutHoldHints: (shortcutHoldHints) => set({ shortcutHoldHints }),
    setShortcut: (action, shortcut) =>
      set((state) => ({
        shortcuts: { ...DEFAULT_SHORTCUTS, ...state.shortcuts, [action]: shortcut },
      })),
    resetShortcut: (action) =>
      set((state) => ({
        shortcuts: { ...DEFAULT_SHORTCUTS, ...state.shortcuts, [action]: DEFAULT_SHORTCUTS[action] },
      })),
    resetShortcuts: () => set({ shortcuts: { ...DEFAULT_SHORTCUTS } }),
  })),
);

// Subscribe to preference changes and persist to database. The selector plus
// shallow equality ensure the comparison/save only runs when a persisted
// preference key actually changes (not on activeSection/activeWorkbenchTab).
useAppStore.subscribe(
  (state): PersistedAppPreferences => ({
    theme: state.theme,
    locale: state.locale,
    profileName: state.profileName,
    profileAvatar: state.profileAvatar,
    startupUpdateCheck: state.startupUpdateCheck,
    showAgentWorkspace: state.showAgentWorkspace,
    startupSection: state.startupSection,
    terminalFontSize: state.terminalFontSize,
    terminalFontFamily: state.terminalFontFamily,
    terminalCustomFontFamily: state.terminalCustomFontFamily,
    terminalMacOptionIsMeta: state.terminalMacOptionIsMeta,
    terminalAltClickMovesCursor: state.terminalAltClickMovesCursor,
    terminalWebglRenderer: state.terminalWebglRenderer,
    terminalOsc52Policy: state.terminalOsc52Policy,
    terminalCommandNotificationThresholdSec: state.terminalCommandNotificationThresholdSec,
    terminalCursorBlink: state.terminalCursorBlink,
    terminalCursorStyle: state.terminalCursorStyle,
    terminalCopyOnSelect: state.terminalCopyOnSelect,
    terminalScrollback: state.terminalScrollback,
    terminalColorScheme: state.terminalColorScheme,
    terminalColorOverrides: state.terminalColorOverrides,
    terminalMinimumContrastRatio: state.terminalMinimumContrastRatio,
    terminalMultiLinePasteWarning: state.terminalMultiLinePasteWarning,
    terminalLargePasteWarning: state.terminalLargePasteWarning,
    terminalAutoReconnect: state.terminalAutoReconnect,
    terminalLineHeight: state.terminalLineHeight,
    terminalLetterSpacing: state.terminalLetterSpacing,
    terminalUrlDetection: state.terminalUrlDetection,
    terminalTrimTrailingWhitespace: state.terminalTrimTrailingWhitespace,
    terminalBellStyle: state.terminalBellStyle,
    terminalTabTitleTemplate: state.terminalTabTitleTemplate,
    terminalTabTitleOverrides: state.terminalTabTitleOverrides,
    terminalTabTitleCustom: state.terminalTabTitleCustom,
    terminalTabTitleCustomOverrides: state.terminalTabTitleCustomOverrides,
    confirmBeforeExit: state.confirmBeforeExit,
    restoreWorkspace: state.restoreWorkspace,
    sftpShowHiddenFiles: state.sftpShowHiddenFiles,
    sftpConflictPolicy: state.sftpConflictPolicy,
    sftpRetryCount: state.sftpRetryCount,
    sftpDownloadDirectory: state.sftpDownloadDirectory,
    sftpCompletionNotification: state.sftpCompletionNotification,
    notificationsEnabled: state.notificationsEnabled,
    notificationTriggerPolicy: state.notificationTriggerPolicy,
    aiNotifyApproval: state.aiNotifyApproval,
    aiNotifyQuestion: state.aiNotifyQuestion,
    aiNotifySudo: state.aiNotifySudo,
    aiNotifyCompleted: state.aiNotifyCompleted,
    aiNotifyFailed: state.aiNotifyFailed,
    terminalHideSingleTabBar: state.terminalHideSingleTabBar,
    terminalTabPosition: state.terminalTabPosition,
    terminalSideTabWidth: state.terminalSideTabWidth,
    terminalSideTabCollapsed: state.terminalSideTabCollapsed,
    sftpHideSingleTabBar: state.sftpHideSingleTabBar,
    shortcutHoldHints: state.shortcutHoldHints,
    shortcutsVersion: state.shortcutsVersion,
    shortcuts: state.shortcuts,
  }),
  (currentPrefs) => {
    // Only save after initialization is complete
    if (!useAppStore.getState().initialized) return;
    debouncedSaveToDb(currentPrefs);
  },
  { equalityFn: shallow },
);
