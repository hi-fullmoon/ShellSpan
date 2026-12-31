import React, { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import {
  executeTerminalLeaderAction,
  isTerminalLeaderArmed,
  pauseTerminalLeaderTimeout,
  resetTerminalLeader,
  resumeTerminalLeaderTimeout,
  subscribeTerminalLeaderArmed,
  TERMINAL_LEADER_HINT_DELAY_MS,
} from '@/components/terminal/terminal-leader';
import { useI18n } from '@/hooks/useI18n';
import { useModifierHoldHint, type ModifierHoldState } from '@/hooks/useModifierHoldHint';
import { usePlatform } from '@/hooks/usePlatform';
import type { LocaleKey } from '@/locales';
import type { Platform } from '@/lib/platform';
import {
  getShortcutKeys,
  isLeaderShortcutAction,
  LEADER_SHORTCUT_ACTIONS,
  SHORTCUT_SCOPES,
} from '@/lib/shortcuts';
import { cn } from '@/lib/utils';
import { DEFAULT_SHORTCUTS, useAppStore } from '@/stores/appStore';
import { isAgentWorkspaceTerminalVisible, useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import type { AppSection, ShortcutAction, ShortcutBindings } from '@/types';

export type ShortcutHintPlacement = 'bottom' | 'bottom-end' | 'center' | 'center-end' | 'top-end';

interface ParsedHoldKey {
  keys: string[];
  matchesSecondary: boolean;
}

interface AnchorHint {
  action: ShortcutAction;
  keys: string[];
  matchesSecondary: boolean;
  x: number;
  y: number;
  placement: ShortcutHintPlacement;
}

interface HudHintItem {
  action: ShortcutAction;
  labelKey: LocaleKey;
  keys: string[];
  matchesSecondary: boolean;
}

const ACTION_LABEL_KEYS: Record<ShortcutAction, LocaleKey> = {
  openWorkbench: 'settings.shortcuts.openWorkbench',
  openTerminal: 'settings.shortcuts.openTerminal',
  openSftp: 'settings.shortcuts.openSftp',
  openSettings: 'settings.shortcuts.openSettings',
  openShortcuts: 'settings.shortcuts.openShortcuts',
  openCommandPalette: 'settings.shortcuts.openCommandPalette',
  toggleAiPanel: 'settings.shortcuts.toggleAiPanel',
  newAiSession: 'settings.shortcuts.newAiSession',
  toggleAgentWorkspace: 'settings.shortcuts.toggleAgentWorkspace',
  toggleAgentWorkspaceSidebar: 'settings.shortcuts.toggleAgentWorkspaceSidebar',
  openAgentWorkspaceLauncher: 'settings.shortcuts.openAgentWorkspaceLauncher',
  toggleAgentWorkspaceRightPaneMaximized: 'settings.shortcuts.toggleAgentWorkspaceRightPaneMaximized',
  newTerminalTab: 'settings.shortcuts.newTerminalTab',
  closeTerminalTab: 'settings.shortcuts.closeTerminalTab',
  switchTerminalTab: 'settings.shortcuts.switchTerminalTab',
  nextTerminalTab: 'settings.shortcuts.nextTerminalTab',
  previousTerminalTab: 'settings.shortcuts.previousTerminalTab',
  findTerminal: 'settings.shortcuts.findTerminal',
  terminalInlineAi: 'settings.shortcuts.terminalInlineAi',
  terminalClearScreen: 'settings.shortcuts.terminalClearScreen',
  terminalSendToAi: 'settings.shortcuts.terminalSendToAi',
  newSftpConnection: 'settings.shortcuts.newSftpConnection',
  findSftp: 'settings.shortcuts.findSftp',
  closeSftpTab: 'settings.shortcuts.closeSftpTab',
  switchSftpTab: 'settings.shortcuts.switchSftpTab',
  nextSftpTab: 'settings.shortcuts.nextSftpTab',
  previousSftpTab: 'settings.shortcuts.previousSftpTab',
  sftpRefresh: 'settings.shortcuts.sftpRefresh',
  sftpNewFolder: 'settings.shortcuts.sftpNewFolder',
  sftpToggleHiddenFiles: 'settings.shortcuts.sftpToggleHiddenFiles',
  sftpFocusPath: 'settings.shortcuts.sftpFocusPath',
  sftpParentDirectory: 'settings.shortcuts.sftpParentDirectory',
  sftpOpenTerminalHere: 'settings.shortcuts.sftpOpenTerminalHere',
  terminalLeader: 'settings.shortcuts.terminalLeader',
  terminalFocusLeft: 'settings.shortcuts.terminalFocusLeft',
  terminalFocusDown: 'settings.shortcuts.terminalFocusDown',
  terminalFocusUp: 'settings.shortcuts.terminalFocusUp',
  terminalFocusRight: 'settings.shortcuts.terminalFocusRight',
  terminalSplitRight: 'settings.shortcuts.terminalSplitRight',
  terminalSplitDown: 'settings.shortcuts.terminalSplitDown',
  terminalZoomPane: 'settings.shortcuts.terminalZoomPane',
  terminalEqualizePanes: 'settings.shortcuts.terminalEqualizePanes',
  terminalSwapPane: 'settings.shortcuts.terminalSwapPane',
  terminalPreviousCommand: 'settings.shortcuts.terminalPreviousCommand',
  terminalNextCommand: 'settings.shortcuts.terminalNextCommand',
  terminalToggleBroadcast: 'settings.shortcuts.terminalToggleBroadcast',
  terminalScrollToBottom: 'settings.shortcuts.terminalScrollToBottom',
  terminalClosePane: 'settings.shortcuts.terminalClosePane',
};

const CONTEXT_HUD_ACTIONS: Record<AppSection, readonly ShortcutAction[]> = {
  workbench: ['openCommandPalette', 'openSettings'],
  terminal: [
    'newTerminalTab',
    'switchTerminalTab',
    'findTerminal',
    'terminalInlineAi',
    'terminalClearScreen',
    'terminalSendToAi',
    'openCommandPalette',
  ],
  sftp: [
    'newSftpConnection',
    'sftpRefresh',
    'sftpNewFolder',
    'sftpToggleHiddenFiles',
    'sftpParentDirectory',
    'sftpOpenTerminalHere',
    'openCommandPalette',
  ],
};

const AGENT_WORKSPACE_TERMINAL_ACTIONS = new Set<ShortcutAction>([
  'newTerminalTab',
  'switchTerminalTab',
  'nextTerminalTab',
  'previousTerminalTab',
]);

const AGENT_WORKSPACE_VISIBLE_TERMINAL_ONLY_ACTIONS = new Set<ShortcutAction>([
  'findTerminal',
  'terminalInlineAi',
  'terminalClearScreen',
  'terminalSendToAi',
]);

const VIEWPORT_PADDING = 10;
const EDGE_PADDING = 6;
const BADGE_HALF_HEIGHT = 9;

export function isActionAvailableInContext(
  action: ShortcutAction,
  activeSection: AppSection,
  agentWorkspaceEnabled: boolean,
  showAgentWorkspace: boolean,
  agentWorkspaceTerminalVisible = true,
  agentWorkspaceRightPaneOpen = true,
): boolean {
  if (action === 'terminalLeader' || isLeaderShortcutAction(action)) return false;
  if (action === 'toggleAgentWorkspace' && !showAgentWorkspace) return false;
  if (action === 'toggleAgentWorkspaceSidebar' && !agentWorkspaceEnabled) return false;
  if (action === 'openAgentWorkspaceLauncher' && !agentWorkspaceEnabled) return false;
  if (action === 'toggleAgentWorkspaceRightPaneMaximized' && (!agentWorkspaceEnabled || !agentWorkspaceRightPaneOpen)) return false;
  if ((action === 'toggleAiPanel' || action === 'newAiSession') && activeSection === 'sftp' && !agentWorkspaceEnabled) return false;

  const scope = SHORTCUT_SCOPES[action];
  if (scope === 'global') return true;
  if (agentWorkspaceEnabled) {
    if (action === 'closeTerminalTab') return agentWorkspaceRightPaneOpen;
    if (AGENT_WORKSPACE_VISIBLE_TERMINAL_ONLY_ACTIONS.has(action)) return agentWorkspaceTerminalVisible;
    return AGENT_WORKSPACE_TERMINAL_ACTIONS.has(action);
  }
  if (scope === 'terminal') return activeSection === 'terminal';
  if (scope === 'sftp') return activeSection === 'sftp';
  return false;
}

export function parseHoldShortcut(
  shortcut: string | undefined,
  platform: Platform,
  hold: ModifierHoldState,
): ParsedHoldKey | null {
  if (!shortcut) return null;
  const parts = shortcut.toLowerCase().split('+').filter(Boolean);
  if (parts.length < 2) return null;

  const usesPrimary = parts.includes('mod') || (platform !== 'macos' && parts.includes('ctrl'));
  if (!usesPrimary) return null;

  const hasShift = parts.includes('shift');
  const hasAlt = parts.includes('alt');
  const matchesSecondary = (!hold.shiftHeld || hasShift) && (!hold.altHeld || hasAlt);

  const remainingParts = parts.filter((part) => {
    if (part === 'mod') return false;
    if (platform !== 'macos' && part === 'ctrl') return false;
    if (hold.shiftHeld && part === 'shift') return false;
    if (hold.altHeld && part === 'alt') return false;
    return true;
  });

  if (remainingParts.length === 0) return null;
  return {
    keys: getShortcutKeys(remainingParts.join('+'), platform),
    matchesSecondary,
  };
}

function hasOpenModalDialog(): boolean {
  if (typeof document === 'undefined') return false;
  return document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
}

function isElementVisibleInViewport(el: HTMLElement): boolean {
  if (el.closest('[aria-hidden="true"], [inert]')) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (
    rect.bottom <= 0
    || rect.top >= window.innerHeight
    || rect.right <= 0
    || rect.left >= window.innerWidth
  ) {
    return false;
  }
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  return true;
}

function resolvePlacement(value: string | undefined): ShortcutHintPlacement {
  if (
    value === 'bottom'
    || value === 'bottom-end'
    || value === 'center'
    || value === 'center-end'
    || value === 'top-end'
  ) {
    return value;
  }
  return 'bottom';
}

function estimateBadgeHalfWidth(keys: string[], platform: Platform): number {
  const textLength = keys.reduce(
    (sum, key, index) => sum + key.length + (platform !== 'macos' && index > 0 ? 1 : 0),
    0,
  );
  const horizontalPadding = keys.length > 1 ? 12 : 8;
  const gapWidth = Math.max(0, keys.length - 1) * 2;
  const estimatedWidth = Math.max(18, textLength * 7 + horizontalPadding + gapWidth + 2);
  return Math.ceil(estimatedWidth / 2);
}

function computeAnchorCoords(
  rect: DOMRect,
  placement: ShortcutHintPlacement,
  badgeHalfWidth: number,
): { x: number; y: number } {
  const minX = EDGE_PADDING + badgeHalfWidth;
  const maxX = Math.max(minX, window.innerWidth - EDGE_PADDING - badgeHalfWidth);
  const clampX = (raw: number): number => Math.min(Math.max(raw, minX), maxX);
  const clampY = (raw: number): number =>
    Math.min(Math.max(raw, VIEWPORT_PADDING), Math.max(VIEWPORT_PADDING, window.innerHeight - VIEWPORT_PADDING));

  if (placement === 'bottom') {
    const x = clampX(rect.left + rect.width / 2);
    const minY = EDGE_PADDING + BADGE_HALF_HEIGHT;
    const maxY = Math.max(minY, window.innerHeight - EDGE_PADDING - BADGE_HALF_HEIGHT);
    if (rect.bottom <= maxY) {
      return { x, y: Math.max(minY, rect.bottom) };
    }
    if (rect.top >= minY) {
      return { x, y: Math.min(maxY, rect.top) };
    }
    return { x, y: Math.min(Math.max(rect.bottom, minY), maxY) };
  }
  if (placement === 'center') {
    return {
      x: clampX(rect.left + rect.width / 2),
      y: clampY(rect.top + rect.height / 2),
    };
  }
  if (placement === 'center-end') {
    return {
      x: clampX(rect.right - 16),
      y: clampY(rect.top + rect.height / 2),
    };
  }
  if (placement === 'top-end') {
    return {
      x: clampX(rect.right - 2),
      y: clampY(rect.top + 2),
    };
  }
  return {
    x: clampX(rect.right - 2),
    y: clampY(rect.bottom - 2),
  };
}

function collectVisibleAnchors(
  effectiveShortcuts: ShortcutBindings,
  platform: Platform,
  hold: ModifierHoldState,
  activeSection: AppSection,
  agentWorkspaceEnabled: boolean,
  showAgentWorkspace: boolean,
  agentWorkspaceTerminalVisible: boolean,
  agentWorkspaceRightPaneOpen: boolean,
): AnchorHint[] {
  const nodes = Array.from(document.querySelectorAll<HTMLElement>('[data-shortcut-action]'));
  const focusedSftpPane = document.activeElement?.closest('[data-sftp-pane]') ?? null;

  // Group visible candidates per action so duplicate pane controls (e.g. dual SFTP panes)
  // resolve to the single active pane that will actually execute the shortcut.
  const candidatesByAction = new Map<ShortcutAction, HTMLElement[]>();
  for (const el of nodes) {
    const action = el.dataset.shortcutAction as ShortcutAction | undefined;
    if (!action || !(action in SHORTCUT_SCOPES)) continue;
    if (!isActionAvailableInContext(
      action,
      activeSection,
      agentWorkspaceEnabled,
      showAgentWorkspace,
      agentWorkspaceTerminalVisible,
      agentWorkspaceRightPaneOpen,
    )) continue;
    if (!isElementVisibleInViewport(el)) continue;

    const list = candidatesByAction.get(action);
    if (list) list.push(el);
    else candidatesByAction.set(action, [el]);
  }

  const anchors: AnchorHint[] = [];
  for (const [action, elements] of candidatesByAction.entries()) {
    const parsed = parseHoldShortcut(effectiveShortcuts[action], platform, hold);
    if (!parsed) continue;

    let chosen = elements[0];
    if (elements.length > 1) {
      if (focusedSftpPane) {
        const inFocusedPane = elements.find((el) => el.closest('[data-sftp-pane]') === focusedSftpPane);
        if (inFocusedPane) chosen = inFocusedPane;
      } else if (action === 'sftpOpenTerminalHere') {
        const inRemotePane = elements.find(
          (el) => el.closest('[data-sftp-pane]')?.getAttribute('data-sftp-pane') === 'remote',
        );
        if (inRemotePane) chosen = inRemotePane;
      }
    }

    const placement = resolvePlacement(chosen.dataset.shortcutHintPlacement);
    const { x, y } = computeAnchorCoords(
      chosen.getBoundingClientRect(),
      placement,
      estimateBadgeHalfWidth(parsed.keys, platform),
    );
    anchors.push({
      action,
      keys: parsed.keys,
      matchesSecondary: parsed.matchesSecondary,
      x,
      y,
      placement,
    });
  }

  return anchors;
}

export const ShortcutHintOverlay: React.FC = () => {
  const { t } = useI18n();
  const platform = usePlatform();
  const shortcutHoldHints = useAppStore((state) => state.shortcutHoldHints);
  const shortcuts = useAppStore((state) => state.shortcuts);
  const activeSection = useAppStore((state) => state.activeSection);
  const showAgentWorkspace = useAppStore((state) => state.showAgentWorkspace);
  const agentWorkspaceEnabled = useAgentWorkspaceStore((state) => state.enabled);
  const agentWorkspaceRightPaneOpen = useAgentWorkspaceStore((state) => state.terminalOpen);
  const agentWorkspaceTerminalVisible = useAgentWorkspaceStore((state) => isAgentWorkspaceTerminalVisible(state));

  const holdState = useModifierHoldHint(shortcutHoldHints);
  const [leaderArmed, setLeaderArmed] = useState<boolean>(() => isTerminalLeaderArmed());
  const [leaderHudVisible, setLeaderHudVisible] = useState(false);
  const [anchors, setAnchors] = useState<AnchorHint[]>([]);

  useEffect(() => subscribeTerminalLeaderArmed(setLeaderArmed), []);

  useEffect(() => {
    if (leaderArmed && (activeSection !== 'terminal' || (agentWorkspaceEnabled && !agentWorkspaceTerminalVisible))) {
      resetTerminalLeader();
    }
  }, [activeSection, agentWorkspaceEnabled, agentWorkspaceTerminalVisible, leaderArmed]);

  useEffect(() => {
    if (!leaderArmed) return;

    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-slot="terminal-leader-hud"]')) return;
      resetTerminalLeader();
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      resetTerminalLeader();
    };

    const handleBlur = (): void => {
      resetTerminalLeader();
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleBlur);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleBlur);
    };
  }, [leaderArmed]);

  useEffect(() => {
    if (!leaderArmed || !shortcutHoldHints) {
      setLeaderHudVisible(false);
      return;
    }

    const timer = window.setTimeout(() => {
      setLeaderHudVisible(true);
    }, TERMINAL_LEADER_HINT_DELAY_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [leaderArmed, shortcutHoldHints]);

  const effectiveShortcuts = useMemo<ShortcutBindings>(
    () => ({ ...DEFAULT_SHORTCUTS, ...shortcuts }),
    [shortcuts],
  );

  const shouldShowLeaderHud = shortcutHoldHints
    && leaderArmed
    && leaderHudVisible
    && (agentWorkspaceEnabled ? agentWorkspaceTerminalVisible : activeSection === 'terminal');

  useEffect(() => {
    if (!shouldShowLeaderHud) {
      resumeTerminalLeaderTimeout();
      return;
    }
    return () => {
      resumeTerminalLeaderTimeout();
    };
  }, [shouldShowLeaderHud]);
  const shouldShowHoldHints = shortcutHoldHints && holdState.visible && !leaderArmed;
  const dialogBlocked = (shouldShowHoldHints || shouldShowLeaderHud) && hasOpenModalDialog();

  useLayoutEffect(() => {
    if (!shouldShowHoldHints || dialogBlocked) {
      setAnchors([]);
      return;
    }

    const measure = (): void => {
      setAnchors(
        collectVisibleAnchors(
          effectiveShortcuts,
          platform,
          holdState,
          activeSection,
          agentWorkspaceEnabled,
          showAgentWorkspace,
          agentWorkspaceTerminalVisible,
          agentWorkspaceRightPaneOpen,
        ),
      );
    };

    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [
    activeSection,
    dialogBlocked,
    effectiveShortcuts,
    agentWorkspaceEnabled,
    agentWorkspaceRightPaneOpen,
    agentWorkspaceTerminalVisible,
    holdState,
    platform,
    shouldShowHoldHints,
    showAgentWorkspace,
  ]);

  const anchoredActionSet = useMemo(
    () => new Set<ShortcutAction>(anchors.map((anchor) => anchor.action)),
    [anchors],
  );

  const hudItems = useMemo<HudHintItem[]>(() => {
    if (!shouldShowHoldHints || dialogBlocked) return [];

    const contextSection: AppSection = agentWorkspaceEnabled ? 'terminal' : activeSection;
    const candidateActions: ShortcutAction[] = [
      ...(agentWorkspaceEnabled ? (['openAgentWorkspaceLauncher'] as const) : []),
      ...CONTEXT_HUD_ACTIONS[contextSection],
      'openShortcuts',
    ];

    const items: HudHintItem[] = [];
    const seen = new Set<ShortcutAction>();
    for (const action of candidateActions) {
      if (seen.has(action) || anchoredActionSet.has(action)) continue;
      seen.add(action);
      if (!isActionAvailableInContext(
        action,
        activeSection,
        agentWorkspaceEnabled,
        showAgentWorkspace,
        agentWorkspaceTerminalVisible,
        agentWorkspaceRightPaneOpen,
      )) continue;
      const parsed = parseHoldShortcut(effectiveShortcuts[action], platform, holdState);
      if (!parsed) continue;
      items.push({
        action,
        labelKey: action === 'openShortcuts' ? 'settings.shortcuts.allShortcuts' : ACTION_LABEL_KEYS[action],
        keys: parsed.keys,
        matchesSecondary: parsed.matchesSecondary,
      });
    }
    return items;
  }, [
    activeSection,
    anchoredActionSet,
    dialogBlocked,
    effectiveShortcuts,
    agentWorkspaceEnabled,
    agentWorkspaceRightPaneOpen,
    agentWorkspaceTerminalVisible,
    holdState,
    platform,
    shouldShowHoldHints,
    showAgentWorkspace,
  ]);

  const leaderItems = useMemo(() => {
    if (!shouldShowLeaderHud || dialogBlocked) return [];
    return LEADER_SHORTCUT_ACTIONS
      .map((action) => {
        const binding = effectiveShortcuts[action];
        if (!binding) return null;
        return {
          action,
          label: t(ACTION_LABEL_KEYS[action]),
          keys: getShortcutKeys(binding, platform),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [dialogBlocked, effectiveShortcuts, platform, shouldShowLeaderHud, t]);

  if (typeof document === 'undefined' || dialogBlocked) return null;
  if (!shouldShowHoldHints && !shouldShowLeaderHud) return null;

  const heldModifierLabels: string[] = [platform === 'macos' ? '⌘' : 'Ctrl'];
  if (holdState.shiftHeld) heldModifierLabels.push(platform === 'macos' ? '⇧' : 'Shift');
  if (holdState.altHeld) heldModifierLabels.push(platform === 'macos' ? '⌥' : 'Alt');

  const leaderPrefixKeys = getShortcutKeys(effectiveShortcuts.terminalLeader, platform);
  const compactHudSingleRow = hudItems.length <= 3;

  return createPortal(
    <div
      data-slot="shortcut-hint-overlay"
      aria-live="off"
      className="pointer-events-none fixed inset-0 z-50 select-none"
    >
      {shouldShowHoldHints && (
        <div role="region" aria-label={t('settings.shortcuts.hintsRegion')}>
          {anchors.map((anchor) => {
            const highlighted = anchor.matchesSecondary && (holdState.shiftHeld || holdState.altHeld);
            return (
              <div
                key={anchor.action}
                data-slot="shortcut-hint-badge"
                data-shortcut-hint-action={anchor.action}
                data-shortcut-hint-placement={anchor.placement}
                data-shortcut-hint-matched={anchor.matchesSecondary ? 'true' : 'false'}
                style={{ left: `${anchor.x}px`, top: `${anchor.y}px` }}
                className={cn(
                  'fixed -translate-x-1/2 -translate-y-1/2 transition-opacity duration-100 animate-in fade-in-0 zoom-in-95',
                  !anchor.matchesSecondary && 'opacity-25',
                )}
              >
                <Kbd
                  className={cn(
                    'h-[18px] min-w-[18px] gap-0.5 rounded-[4px] border border-border/70 bg-popover/95 px-1 text-[10px] leading-none font-semibold text-popover-foreground shadow-[var(--shadow-card)] backdrop-blur-sm',
                    anchor.keys.length > 1 && 'px-1.5',
                    highlighted && 'border-primary/70 bg-primary text-primary-foreground',
                  )}
                >
                  {anchor.keys.map((key, index) => (
                    <span key={`${key}-${index}`}>
                      {platform !== 'macos' && index > 0 ? `+${key}` : key}
                    </span>
                  ))}
                </Kbd>
              </div>
            );
          })}

          {hudItems.length > 0 && (
            <div className="fixed inset-x-4 bottom-4 flex justify-center">
              <div
                data-slot="shortcut-hint-hud"
                className={cn(
                  'w-fit max-w-full rounded-lg border border-border/70 bg-popover/95 text-xs text-popover-foreground shadow-[var(--shadow-card)] backdrop-blur-md animate-in fade-in-0 slide-in-from-bottom-2 duration-100',
                  compactHudSingleRow
                    ? 'flex items-center gap-2 px-2 py-1.5'
                    : 'flex flex-col gap-1.5 px-2 py-1.5 xl:flex-row xl:items-center xl:gap-2',
                )}
              >
                <div
                  className={cn(
                    'flex shrink-0 items-center',
                    !compactHudSingleRow && 'border-b border-border/60 pb-1.5 xl:border-b-0 xl:border-r xl:pb-0 xl:pr-2',
                    compactHudSingleRow && 'border-r border-border/60 pr-2',
                  )}
                >
                  <KbdGroup className="gap-0.5">
                    {heldModifierLabels.map((label) => (
                      <Kbd
                        key={label}
                        className="h-[18px] min-w-[18px] rounded-[4px] bg-muted px-1 text-[10px] leading-none font-semibold text-foreground ring-1 ring-inset ring-border/50"
                      >
                        {label}
                      </Kbd>
                    ))}
                  </KbdGroup>
                </div>
                <div
                  className={cn(
                    'min-w-0',
                    compactHudSingleRow
                      ? 'flex items-center gap-3'
                      : 'grid grid-cols-2 gap-x-3.5 gap-y-1.5 sm:grid-cols-3 xl:flex xl:items-center xl:gap-x-3 xl:gap-y-0',
                  )}
                >
                  {hudItems.map((item) => {
                    const highlighted = item.matchesSecondary && (holdState.shiftHeld || holdState.altHeld);
                    return (
                      <div
                        key={item.action}
                        data-slot="shortcut-hint-hud-item"
                        data-shortcut-hint-action={item.action}
                        data-shortcut-hint-matched={item.matchesSecondary ? 'true' : 'false'}
                        className={cn(
                          'flex min-w-0 items-center whitespace-nowrap transition-opacity duration-100',
                          compactHudSingleRow
                            ? 'gap-1.5'
                            : 'justify-between gap-2 xl:justify-start xl:gap-1.5',
                          !item.matchesSecondary && 'opacity-30',
                        )}
                      >
                        <span className="truncate text-[11px] leading-none text-muted-foreground">
                          {t(item.labelKey)}
                        </span>
                        <KbdGroup className="shrink-0 gap-0.5">
                          {item.keys.map((key, index) => (
                            <Kbd
                              key={`${key}-${index}`}
                              className={cn(
                                'h-[18px] min-w-[18px] rounded-[4px] bg-muted/85 px-1 text-[10px] leading-none font-medium text-foreground ring-1 ring-inset ring-border/50',
                                highlighted && 'bg-primary text-primary-foreground ring-primary/60',
                              )}
                            >
                              {key}
                            </Kbd>
                          ))}
                        </KbdGroup>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {shouldShowLeaderHud && leaderItems.length > 0 && (
        <div className="fixed inset-x-4 bottom-4 flex justify-center">
          <div
            role="region"
            aria-label={t('settings.shortcuts.leaderHintsRegion')}
            data-slot="terminal-leader-hud"
            onPointerEnter={pauseTerminalLeaderTimeout}
            onPointerLeave={resumeTerminalLeaderTimeout}
            className="pointer-events-auto flex w-fit max-w-full flex-col gap-1 rounded-lg border border-border/70 bg-popover/95 px-2 pt-1.5 pb-1 text-xs text-popover-foreground shadow-[var(--shadow-card)] backdrop-blur-md animate-in fade-in-0 slide-in-from-bottom-2 duration-100"
          >
            <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-1.5">
              <div className="flex items-center gap-1">
                <KbdGroup className="gap-0.5">
                  {leaderPrefixKeys.map((key) => (
                    <Kbd
                      key={key}
                      className="h-[18px] min-w-[18px] rounded-[4px] bg-muted px-1 text-[10px] leading-none font-semibold text-foreground ring-1 ring-inset ring-border/50"
                    >
                      {key}
                    </Kbd>
                  ))}
                </KbdGroup>
                <span className="text-[11px] leading-none font-medium text-foreground">
                  {t('settings.shortcuts.leaderPrefix')}
                </span>
              </div>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={resetTerminalLeader}
                className="-my-0.5 -mr-1 flex shrink-0 cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground"
              >
                <span className="text-[11px] leading-none">{t('common.cancel')}</span>
                <Kbd className="h-[18px] min-w-[18px] rounded-[4px] bg-muted/85 px-1 text-[10px] leading-none font-medium text-foreground ring-1 ring-inset ring-border/50">
                  Esc
                </Kbd>
              </button>
            </div>
            <div className="-mx-1 grid grid-cols-2 gap-x-1.5 gap-y-0.5 sm:grid-cols-3 md:grid-cols-4">
              {leaderItems.map((item) => (
                <button
                  key={item.action}
                  type="button"
                  data-slot="terminal-leader-hud-item"
                  data-shortcut-hint-action={item.action}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => executeTerminalLeaderAction(item.action)}
                  className="group/leader-item flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded px-1 py-0.5 text-left whitespace-nowrap transition-colors hover:bg-accent/70"
                >
                  <span className="truncate text-[11px] leading-none text-muted-foreground transition-colors group-hover/leader-item:text-foreground">
                    {item.label}
                  </span>
                  <KbdGroup className="shrink-0 gap-0.5">
                    {item.keys.map((key, index) => (
                      <Kbd
                        key={`${key}-${index}`}
                        className="h-[18px] min-w-[18px] rounded-[4px] bg-muted/85 px-1 text-[10px] leading-none font-medium text-foreground ring-1 ring-inset ring-border/50"
                      >
                        {key}
                      </Kbd>
                    ))}
                  </KbdGroup>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
};
