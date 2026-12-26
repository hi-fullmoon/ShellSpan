import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import type { PetdexDiagnostic } from '@/types';
import type { PetdexSettings } from '@/lib/petdex/messages';

const disabled: PetdexDiagnostic = { revision: 0, status: 'disabled', errorReason: null, targetAction: null, lastSuccessAt: null };

const mocks = vi.hoisted(() => ({
  configurePetdex: vi.fn(),
  loadPreferences: vi.fn(),
  savePreferences: vi.fn(),
}));

vi.mock('@/lib/ipc/tauri', () => ({
  invokePetdexConfigure: async (configuration: PetdexSettings) => ({
    effective: configuration,
    diagnostic: await mocks.configurePetdex(configuration.enabled, configuration.categories),
    cleanupOutcome: 'notNeeded',
    messageDiagnostic: { revision: 1, status: 'disabled', acceptedCount: 0, lastAcceptedAt: null, usedSlotCount: 0, errorReason: null, unsupported: false, cleanupOutcome: 'notNeeded' },
  }),
  invokeLoadPreferences: mocks.loadPreferences,
  invokeSavePreferences: mocks.savePreferences,
}));

import {
  DEFAULT_SHORTCUTS,
  mergeShortcutBindings,
  sanitizeProfileAvatar,
  sanitizeProfileName,
  useAppStore,
} from '../appStore';

const initialState = useAppStore.getState();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

describe('appStore', () => {
  beforeEach(() => {
    vi.useRealTimers();
    mocks.configurePetdex.mockReset().mockResolvedValue(disabled);
    mocks.loadPreferences.mockReset().mockResolvedValue([]);
    mocks.savePreferences.mockReset().mockResolvedValue(undefined);
    useAppStore.setState(initialState, true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults to workbench section', () => {
    expect(useAppStore.getState().activeSection).toBe('workbench');
  });

  it('sets active section', () => {
    useAppStore.getState().setActiveSection('terminal');
    expect(useAppStore.getState().activeSection).toBe('terminal');
  });

  it('defaults to connections workbench tab', () => {
    expect(useAppStore.getState().activeWorkbenchTab).toBe('connections');
  });

  it('commits an explicit Petdex opt-in only after backend confirmation', async () => {
    expect(useAppStore.getState().petdexEnabled).toBe(false);

    const confirmation = useAppStore.getState().setPetdexEnabled(true);

    expect(useAppStore.getState()).toMatchObject({
      petdexEnabled: false,
      petdexRequestedEnabled: true,
      petdexConfiguring: true,
    });
    await expect(confirmation).resolves.toEqual(disabled);
    expect(useAppStore.getState().petdexEnabled).toBe(true);
    expect(mocks.configurePetdex).toHaveBeenCalledWith(true, { ssh: true, sftp: true, ai: false });
  });

  it('rolls back the requested state when backend confirmation fails', async () => {
    useAppStore.setState({ petdexBackendEnabled: true, petdexEnabled: true });
    mocks.configurePetdex.mockRejectedValueOnce(new Error('backend unavailable'));

    await expect(useAppStore.getState().setPetdexEnabled(false)).rejects.toThrow(
      'backend unavailable',
    );

    expect(useAppStore.getState()).toMatchObject({
      petdexEnabled: true,
      petdexRequestedEnabled: null,
      petdexConfiguring: false,
    });
  });

  it('serializes rapid changes and commits only the latest intent', async () => {
    const enable = deferred<PetdexDiagnostic>();
    const disable = deferred<PetdexDiagnostic>();
    mocks.configurePetdex
      .mockImplementationOnce(() => enable.promise)
      .mockImplementationOnce(() => disable.promise);

    const enabling = useAppStore.getState().setPetdexEnabled(true);
    await Promise.resolve();
    const disabling = useAppStore.getState().setPetdexEnabled(false);
    expect(useAppStore.getState()).toMatchObject({
      petdexEnabled: false,
      petdexRequestedEnabled: false,
      petdexConfiguring: true,
    });

    enable.resolve(disabled);
    await enabling;
    expect(useAppStore.getState()).toMatchObject({
      petdexEnabled: false,
      petdexRequestedEnabled: false,
      petdexConfiguring: true,
    });

    await Promise.resolve();
    disable.resolve(disabled);
    await disabling;
    expect(useAppStore.getState()).toMatchObject({
      petdexEnabled: false,
      petdexRequestedEnabled: null,
      petdexConfiguring: false,
    });
    expect(mocks.configurePetdex.mock.calls).toEqual([
      [true, { ssh: true, sftp: true, ai: false }],
      [false, { ssh: true, sftp: true, ai: false }],
    ]);
  });

  it('rolls back to the actual backend state when the latest rapid change fails', async () => {
    const enable = deferred<PetdexDiagnostic>();
    const disable = deferred<PetdexDiagnostic>();
    mocks.configurePetdex
      .mockImplementationOnce(() => enable.promise)
      .mockImplementationOnce(() => disable.promise);

    const enabling = useAppStore.getState().setPetdexEnabled(true);
    await Promise.resolve();
    const disabling = useAppStore.getState().setPetdexEnabled(false);
    enable.resolve(disabled);
    await enabling;
    expect(useAppStore.getState()).toMatchObject({
      petdexBackendEnabled: true,
      petdexEnabled: false,
      petdexRequestedEnabled: false,
    });

    await Promise.resolve();
    disable.reject(new Error('disable failed'));
    await expect(disabling).rejects.toThrow('disable failed');
    expect(useAppStore.getState()).toMatchObject({
      petdexBackendEnabled: true,
      petdexEnabled: true,
      petdexRequestedEnabled: null,
      petdexConfiguring: false,
    });
  });

  it('hydrates Petdex configuration through the configuration command without debounced overwrites', async () => {
    mocks.loadPreferences.mockResolvedValue([['petdexConfiguration', JSON.stringify({
      enabled: true,
      categories: { ssh: true, sftp: true, ai: false },
      petdexMessagesEnabled: false,
      petdexMessageDetailsEnabled: false,
      locale: 'zh-CN',
    })]]);

    await useAppStore.getState().hydrateFromDb();

    expect(useAppStore.getState().petdexEnabled).toBe(true);
    expect(mocks.configurePetdex).toHaveBeenCalledWith(true, { ssh: true, sftp: true, ai: false });

    vi.useFakeTimers();
    await useAppStore.getState().setPetdexEnabled(false);
    await useAppStore.getState().setPetdexCategory('ai', true);
    await useAppStore.getState().setPetdexMessagePreference('petdexMessagesEnabled', true);
    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.savePreferences).not.toHaveBeenCalled();
  });

  it('keeps message diagnostic reference stable when revision does not advance', () => {
    const initial = {
      revision: 2,
      status: 'ready' as const,
      acceptedCount: 1,
      lastAcceptedAt: 1000,
      usedSlotCount: 1,
      errorReason: null,
      unsupported: false,
      cleanupOutcome: 'notNeeded' as const,
    };
    useAppStore.getState().receivePetdexMessageDiagnostic(initial);
    const listener = vi.fn();
    const unsubscribe = useAppStore.subscribe(
      (state) => state.petdexMessageDiagnostic,
      listener,
    );
    useAppStore.getState().receivePetdexMessageDiagnostic({ ...initial, revision: 2 });
    useAppStore.getState().receivePetdexMessageDiagnostic({ ...initial, revision: 1 });
    expect(listener).not.toHaveBeenCalled();
    useAppStore.getState().receivePetdexMessageDiagnostic({ ...initial, revision: 3 });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('opens settings without replacing the current workspace context', () => {
    useAppStore.getState().setActiveSection('terminal');
    useAppStore.getState().openSettings('shortcuts');

    expect(useAppStore.getState()).toMatchObject({
      activeSection: 'terminal',
      activeSettingsSection: 'shortcuts',
      settingsDialogOpen: true,
    });

    useAppStore.getState().setSettingsDialogOpen(false);
    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
  });

  it('fails closed when a persisted Petdex opt-in cannot reach the backend', async () => {
    mocks.loadPreferences.mockResolvedValue([['petdexConfiguration', JSON.stringify({
      enabled: true,
      categories: { ssh: true, sftp: true, ai: false },
      petdexMessagesEnabled: false,
      petdexMessageDetailsEnabled: false,
      locale: 'zh-CN',
    })]]);
    mocks.configurePetdex.mockRejectedValueOnce(new Error('backend unavailable'));

    await useAppStore.getState().hydrateFromDb();

    expect(useAppStore.getState()).toMatchObject({
      initialized: true,
      petdexEnabled: false,
      petdexRequestedEnabled: null,
      petdexConfiguring: false,
    });
  });

  it('routes a new connection request to the workbench until it is consumed', () => {
    useAppStore.getState().setActiveSection('terminal');
    useAppStore.getState().setActiveWorkbenchTab('logs');

    useAppStore.getState().requestNewConnection();

    expect(useAppStore.getState()).toMatchObject({
      activeSection: 'workbench',
      activeWorkbenchTab: 'connections',
      pendingWorkbenchAction: 'newConnection',
    });

    useAppStore.getState().consumeWorkbenchAction('newConnection');
    expect(useAppStore.getState().pendingWorkbenchAction).toBeNull();
  });

  it('customizes and resets shortcuts', () => {
    useAppStore.getState().setShortcut('openTerminal', 'mod+shift+t');
    expect(useAppStore.getState().shortcuts.openTerminal).toBe('mod+shift+t');

    useAppStore.getState().resetShortcut('openTerminal');
    expect(useAppStore.getState().shortcuts.openTerminal).toBe(DEFAULT_SHORTCUTS.openTerminal);
  });

  it('fills shortcuts added after an older persisted configuration', () => {
    expect(mergeShortcutBindings({
      openWorkbench: 'mod+9',
      openTerminal: 'mod+2',
      openSftp: 'mod+3',
      openSettings: 'mod+,',
    })).toEqual({
      ...DEFAULT_SHORTCUTS,
      openWorkbench: 'mod+9',
    });
  });

  it('rejects invalid persisted shortcut values', () => {
    expect(mergeShortcutBindings({ openWorkbench: 42, findTerminal: '' })).toEqual(
      DEFAULT_SHORTCUTS,
    );
  });

  it('keeps every valid customized binding', () => {
    expect(mergeShortcutBindings({ newTerminalTab: 'mod+t' })).toEqual({
      ...DEFAULT_SHORTCUTS,
      newTerminalTab: 'mod+t',
    });
    expect(mergeShortcutBindings({ newTerminalTab: 'mod+shift+n' })).toEqual({
      ...DEFAULT_SHORTCUTS,
      newTerminalTab: 'mod+shift+n',
    });
  });

  it('migrates the legacy v1 Mod+K / Mod+Shift+P defaults without conflicts and preserves v2 choices', () => {
    const legacyDefaults = {
      openCommandPalette: 'mod+shift+p',
      newTerminalTab: 'mod+k',
      newSftpConnection: 'mod+k',
    };
    expect(mergeShortcutBindings(legacyDefaults, 1)).toEqual(DEFAULT_SHORTCUTS);

    expect(mergeShortcutBindings(legacyDefaults, 2)).toEqual({
      ...DEFAULT_SHORTCUTS,
      ...legacyDefaults,
    });

    // If the user already bound mod+t elsewhere in v1, do not create a conflict.
    const occupied = mergeShortcutBindings({
      ...legacyDefaults,
      openWorkbench: 'mod+t',
    }, 1);
    expect(occupied.openWorkbench).toBe('mod+t');
    expect(occupied.openCommandPalette).toBe('mod+shift+p');
    expect(occupied.newTerminalTab).toBe('mod+k');
    expect(occupied.newSftpConnection).toBe('mod+k');

    // If an omitted action's new default collides with a stored binding, clear the omitted action.
    const partialCustom = mergeShortcutBindings({
      newTerminalTab: 'mod+k',
      newSftpConnection: 'mod+n',
    }, 1);
    expect(partialCustom.newTerminalTab).toBe('mod+k');
    expect(partialCustom.newSftpConnection).toBe('mod+n');
    expect(partialCustom.openCommandPalette).toBe('');
    expect(mergeShortcutBindings(partialCustom, 2)).toEqual(partialCustom);
  });

  it('persists shortcutsVersion so v2 customizations back to legacy bindings survive restart', async () => {
    await useAppStore.getState().hydrateFromDb();
    vi.useFakeTimers();

    useAppStore.getState().setShortcut('openCommandPalette', 'mod+shift+p');
    useAppStore.getState().setShortcut('newTerminalTab', 'mod+k');
    useAppStore.getState().setShortcut('newSftpConnection', 'mod+k');

    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.savePreferences).toHaveBeenCalledTimes(1);
    const savedEntries = mocks.savePreferences.mock.calls[0][0] as [string, string][];
    expect(savedEntries).toEqual(
      expect.arrayContaining([
        ['shortcutsVersion', '2'],
      ]),
    );

    useAppStore.setState(initialState, true);
    mocks.loadPreferences.mockResolvedValueOnce(savedEntries);
    await useAppStore.getState().hydrateFromDb();

    expect(useAppStore.getState().shortcuts).toMatchObject({
      openCommandPalette: 'mod+shift+p',
      newTerminalTab: 'mod+k',
      newSftpConnection: 'mod+k',
    });
  });

  it('updates terminal preferences', () => {
    useAppStore.getState().setTerminalFontSize(16);
    useAppStore.getState().setTerminalFontFamily('consolas');
    useAppStore.getState().setTerminalCursorBlink(false);
    useAppStore.getState().setTerminalCursorStyle('bar');
    useAppStore.getState().setTerminalCopyOnSelect(false);
    useAppStore.getState().setTerminalScrollback(50000);

    expect(useAppStore.getState()).toMatchObject({
      terminalFontSize: 16,
      terminalFontFamily: 'consolas',
      terminalCursorBlink: false,
      terminalCursorStyle: 'bar',
      terminalCopyOnSelect: false,
      terminalScrollback: 50000,
    });
  });

  it('updates startup and SFTP preferences', () => {
    useAppStore.getState().setStartupSection('sftp');
    useAppStore.getState().setSftpShowHiddenFiles(false);
    useAppStore.getState().setSftpConflictPolicy('skip');
    useAppStore.getState().setSftpRetryCount(3);
    useAppStore.getState().setSftpDownloadDirectory('/downloads');
    useAppStore.getState().setSftpCompletionNotification(false);
    useAppStore.getState().setNotificationsEnabled(false);
    useAppStore.getState().setNotificationTriggerPolicy('whenWindowUnfocused');
    useAppStore.getState().setAiNotifyApproval(false);
    useAppStore.getState().setAiNotifyQuestion(false);
    useAppStore.getState().setAiNotifySudo(false);
    useAppStore.getState().setAiNotifyCompleted(false);
    useAppStore.getState().setAiNotifyFailed(false);

    expect(useAppStore.getState()).toMatchObject({
      startupSection: 'sftp',
      sftpShowHiddenFiles: false,
      sftpConflictPolicy: 'skip',
      sftpRetryCount: 3,
      sftpDownloadDirectory: '/downloads',
      sftpCompletionNotification: false,
      notificationsEnabled: false,
      notificationTriggerPolicy: 'whenWindowUnfocused',
      aiNotifyApproval: false,
      aiNotifyQuestion: false,
      aiNotifySudo: false,
      aiNotifyCompleted: false,
      aiNotifyFailed: false,
    });
  });

  it('updates terminal safety and continuity preferences', () => {
    const state = useAppStore.getState();
    expect(state.terminalAutoReconnect).toBe(true);
    state.setTerminalColorScheme('solarizedDark');
    state.setTerminalMinimumContrastRatio(7);
    state.setTerminalMultiLinePasteWarning(false);
    state.setTerminalLargePasteWarning(false);
    state.setTerminalAutoReconnect(false);
    state.setConfirmBeforeExit(false);
    state.setRestoreWorkspace(false);
    state.setTerminalLineHeight(1.2);
    state.setTerminalLetterSpacing(1);
    state.setTerminalUrlDetection(false);
    state.setTerminalTrimTrailingWhitespace(false);
    state.setTerminalBellStyle('sound');

    expect(useAppStore.getState()).toMatchObject({
      terminalColorScheme: 'solarizedDark',
      terminalMinimumContrastRatio: 7,
      terminalMultiLinePasteWarning: false,
      terminalLargePasteWarning: false,
      terminalAutoReconnect: false,
      confirmBeforeExit: false,
      restoreWorkspace: false,
      terminalLineHeight: 1.2,
      terminalLetterSpacing: 1,
      terminalUrlDetection: false,
      terminalTrimTrailingWhitespace: false,
      terminalBellStyle: 'sound',
    });
  });

  it('updates and persists profile preferences', async () => {
    await useAppStore.getState().hydrateFromDb();
    const avatar = 'data:image/png;base64,aGVsbG8=';
    vi.useFakeTimers();
    useAppStore.getState().setProfileName('  小明  ');
    useAppStore.getState().setProfileAvatar(avatar);

    expect(useAppStore.getState()).toMatchObject({
      profileName: '小明',
      profileAvatar: avatar,
    });

    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.savePreferences).toHaveBeenCalledWith(
      expect.arrayContaining([
        ['profileName', '"小明"'],
        ['profileAvatar', `"${avatar}"`],
      ]),
    );
  });

  it('drops invalid persisted profile values during hydration', async () => {
    mocks.loadPreferences.mockResolvedValue([
      ['profileName', 42],
      ['profileAvatar', 'javascript:alert(1)'],
    ]);

    await useAppStore.getState().hydrateFromDb();

    expect(useAppStore.getState()).toMatchObject({
      profileName: '',
      profileAvatar: '',
    });
  });

  it('sanitizes profile names and rejects unsafe avatar payloads', () => {
    expect(sanitizeProfileName('  Alice  ')).toBe('Alice');
    expect(sanitizeProfileName('x'.repeat(40))).toHaveLength(32);
    expect(sanitizeProfileName(undefined)).toBe('');

    expect(sanitizeProfileAvatar('data:image/png;base64,aGVsbG8=')).toBe(
      'data:image/png;base64,aGVsbG8=',
    );
    expect(sanitizeProfileAvatar('data:image/svg+xml;base64,PHN2Zz4=')).toBe('');
    expect(sanitizeProfileAvatar('not a data url')).toBe('');
    expect(sanitizeProfileAvatar(`data:image/png;base64,${'A'.repeat(3_000_000)}`)).toBe('');
    expect(sanitizeProfileAvatar(null)).toBe('');
  });

  it('normalizes and persists terminal side tab bar preferences', async () => {
    mocks.loadPreferences.mockResolvedValue([
      ['terminalTabPosition', JSON.stringify('invalid')],
      ['terminalSideTabWidth', JSON.stringify(999)],
      ['terminalSideTabCollapsed', JSON.stringify(true)],
    ]);

    await useAppStore.getState().hydrateFromDb();

    expect(useAppStore.getState()).toMatchObject({
      terminalTabPosition: 'top',
      terminalSideTabWidth: 360,
      terminalSideTabCollapsed: true,
    });

    vi.useFakeTimers();
    useAppStore.getState().setTerminalTabPosition('left');
    useAppStore.getState().setTerminalSideTabWidth(80);
    useAppStore.getState().setTerminalSideTabCollapsed(false);

    expect(useAppStore.getState()).toMatchObject({
      terminalTabPosition: 'left',
      terminalSideTabWidth: 128,
      terminalSideTabCollapsed: false,
    });

    await vi.advanceTimersByTimeAsync(500);

    expect(mocks.savePreferences).toHaveBeenCalledWith(
      expect.arrayContaining([
        ['terminalTabPosition', '"left"'],
        ['terminalSideTabWidth', '128'],
        ['terminalSideTabCollapsed', 'false'],
      ]),
    );
  });
});
