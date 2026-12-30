import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ExternalLinkIcon, LockIcon, ShieldCheckIcon, ShieldOffIcon } from 'lucide-react';
import type { AppSection } from '@/types';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { AiControlTooltip } from '../ai-control-tooltip';
import type { AiSessionHeaderOverflowAction } from './ai-session-header';
import { useTerminalTaskNavigation } from '@/components/terminal/agent-terminal-task-navigation';
import { latestTerminalBusyAttempt } from '@/lib/ai/terminal-busy-feedback';
import { terminalExecutionRecovery } from '@/lib/ai/terminal-execution-recovery';
import { canContinueOnReconnectedTerminal, isDirectReconnectedTerminal } from '@/lib/ai/reconnected-terminal';
import { canContinueHistoricalConversation } from '@/lib/ai/historical-continuation';
import { terminalLoginLabel, terminalLoginScopeKey } from '@/lib/ai/terminal-login-scope';
import { useResolvedModel } from '@/lib/ai/provider-contract';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { AgentWorkspaceNoTarget } from '@/components/agent-workspace/agent-workspace-no-target';
import { AgentWorkspaceControls } from '@/components/agent-workspace/agent-workspace-controls';
import type { AiAgentWorkspaceChangesBridge } from '@/components/agent-workspace/agent-workspace-changes-panel';
import { summarizeSessionFileChanges } from './ai-turn-changes-summary';
import { useAppStore } from '@/stores/appStore';
import { useLlmRoutesStore } from '@/stores/llmRoutesStore';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';
import {
  RemoteHostSecurityNotice,
  RemoteHostSecurityPopover,
  useRemoteHostSecurity,
} from './remote-host-security-popover';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { useConnectSession } from '@/hooks/useConnectSession';
import { useReconnectSession } from '@/hooks/useReconnectSession';
import { invokePickLocalFolder, isTauriRuntime } from '@/lib/ipc/tauri';
import { ensureManagedSandboxTerminal } from '@/lib/terminal/sandbox-terminal';
import { AgentPermissionSelector } from '../agent-permission-selector';
import { AgentExecutionSurfaceSelector } from '../agent-execution-surface-selector';
import { SandboxStatusBadge } from './sandbox-status-badge';
import { SandboxSyncDialog } from './sandbox-sync-dialog';
import { FileCheckpointRollbackDialog, type FileCheckpointOpenRequest } from './file-checkpoint-rollback-dialog';
import { AgentTerminalBusyNotice } from '../agent-terminal-busy-notice';
import { AiComposerModelSelector } from './ai-composer-model-selector';
import { AiWorkspaceRoot, type AiHistoricalTerminalRecovery } from './ai-workspace-root';
import { AiSessionRewindDialog } from './ai-session-rewind-dialog';
import { AiImageDraftControls } from './ai-image-attachments';
import { WorkbenchFolderMenu } from './workbench-folder-menu';
import { WorkbenchOrchestratedSessionsBar } from './workbench-orchestrated-sessions-bar';
import {
  expandWorkbenchTargetMentions,
  useWorkbenchTargetReferences,
  workbenchTargetKey,
  type WorkbenchTargetReference,
} from './workbench-target-picker';
import { documentErrorKey } from '@/lib/ai/document-import';
import { decodeDocumentMessage, encodeDocumentMessage } from '@/lib/ai/document-message';
import {
  projectHostLabel,
  remoteProjectKey,
  resolveProjectDisplayName,
  useWorkbenchWorkspaceStore,
  type WorkspaceProjectEntry,
} from '@/stores/workbenchWorkspaceStore';

const EMPTY_WORKSPACE_PROJECTS: readonly WorkspaceProjectEntry[] = [];
import {
  useAiSessionController,
  WORKBENCH_AI_TARGET_ID,
  type AiSessionControllerAdapter,
} from './use-ai-session-controller';

export interface AiSidebarBridge {
  readonly sessions: readonly AiSessionSummary[];
  readonly loading: boolean;
  readonly sessionsLoaded?: boolean;
  readonly error: string | null;
  readonly activeSessionId: string | null;
  readonly archivingId: string | null;
  readonly deletingId: string | null;
  readonly renamingId: string | null;
  readonly renameError: string | null;
  readonly openSession: (summary: AiSessionSummary) => void;
  readonly newSession: () => void;
  readonly refreshSessions: () => void;
  readonly archiveSession: (summary: AiSessionSummary) => void;
  readonly deleteSession: (summary: AiSessionSummary) => void;
  readonly renameSession: (summary: AiSessionSummary, title: string) => void;
}

export interface AiWorkspaceControllerProps {
  readonly active?: boolean;
  readonly agentWorkspaceMode?: boolean;
  readonly scope: Extract<AppSection, 'terminal' | 'workbench'>;
  readonly adapter?: AiSessionControllerAdapter;
  readonly onSidebarBridge?: (bridge: AiSidebarBridge) => void;
  readonly onChangesBridge?: (bridge: AiAgentWorkspaceChangesBridge) => void;
  readonly onClose?: () => void;
}

export function AiWorkspaceController({
  scope,
  active = true,
  agentWorkspaceMode = false,
  adapter,
  onSidebarBridge,
  onChangesBridge,
  onClose,
}: AiWorkspaceControllerProps): React.ReactNode {
  const { t } = useI18n();
  const { error: showError } = useToast();
  const projectAgentWorkspaceMode = scope === 'workbench' && agentWorkspaceMode;
  const terminalAgentWorkspaceMode = scope === 'terminal' && agentWorkspaceMode;
  const showAgentWorkspace = useAppStore((state) => state.showAgentWorkspace);
  const controller = useAiSessionController({ scope, active, adapter, agentWorkspaceMode });
  const sandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);
  const workbenchSelectedRoot = useWorkbenchWorkspaceStore((state) => (
    projectAgentWorkspaceMode ? state.selectedRoot : null
  ));
  const workbenchSelectedProjectKey = useWorkbenchWorkspaceStore((state) => (
    projectAgentWorkspaceMode ? state.selectedProjectKey : null
  ));
  const workspaceProjects = useWorkbenchWorkspaceStore((state) => (
    projectAgentWorkspaceMode ? state.projects : EMPTY_WORKSPACE_PROJECTS
  ));
  const customGeneralGroupName = useWorkbenchWorkspaceStore((state) => (
    projectAgentWorkspaceMode ? state.generalGroupName : null
  ));
  const generalGroupLabel = customGeneralGroupName ?? t('agentWorkspace.sidebar.general');
  const displayedSessionId = active ? (controller.view?.summary.id ?? null) : null;
  useLayoutEffect(() => {
    if (!active) return;
    const activeScope = agentWorkspaceMode ? 'agentWorkspace' : scope;
    useAiPanelStore.getState().setActiveSession(activeScope, displayedSessionId);
    if (scope === 'terminal') {
      const workspace = agentWorkspaceMode ? 'agentWorkspace' : 'terminal';
      useTerminalTaskNavigation.getState().setDisplayedSession(workspace, displayedSessionId);
    }
    return () => {
      if (useAiPanelStore.getState().activeSessionByScope[activeScope] === displayedSessionId) {
        useAiPanelStore.getState().setActiveSession(activeScope, null);
      }
      if (scope === 'terminal') {
        const workspace = agentWorkspaceMode ? 'agentWorkspace' : 'terminal';
        if (useTerminalTaskNavigation.getState().displayedSessionByWorkspace[workspace] === displayedSessionId) {
          useTerminalTaskNavigation.getState().setDisplayedSession(workspace, null);
        }
      }
    };
  }, [active, scope, agentWorkspaceMode, displayedSessionId]);
  const sidebarActionsRef = useRef({
    openSession: controller.openSession,
    newSession: controller.newSession,
    refreshSessions: controller.refreshSessions,
    archiveSession: controller.archiveSession,
    deleteSession: controller.deleteSession,
    renameSession: controller.renameSession,
  });
  sidebarActionsRef.current = {
    openSession: controller.openSession,
    newSession: controller.newSession,
    refreshSessions: controller.refreshSessions,
    archiveSession: controller.archiveSession,
    deleteSession: controller.deleteSession,
    renameSession: controller.renameSession,
  };
  useEffect(() => {
    if (!onSidebarBridge) return;
    onSidebarBridge({
      sessions: controller.sessions,
      loading: controller.sessionsLoading,
      sessionsLoaded: controller.sessionsLoaded,
      error: controller.sessionsError,
      activeSessionId: controller.view?.summary.id ?? null,
      archivingId: controller.archivingSessionId,
      deletingId: controller.deletingSessionId,
      renamingId: controller.renamingSessionId,
      renameError: controller.renameError,
      openSession: (summary) => sidebarActionsRef.current.openSession(summary),
      newSession: () => sidebarActionsRef.current.newSession(),
      refreshSessions: () => sidebarActionsRef.current.refreshSessions(),
      archiveSession: (summary) => sidebarActionsRef.current.archiveSession(summary),
      deleteSession: (summary) => sidebarActionsRef.current.deleteSession(summary),
      renameSession: (summary, title) => sidebarActionsRef.current.renameSession(summary, title),
    });
  }, [
    onSidebarBridge,
    controller.sessions,
    controller.sessionsLoading,
    controller.sessionsLoaded,
    controller.sessionsError,
    controller.view?.summary.id,
    controller.archivingSessionId,
    controller.deletingSessionId,
    controller.renamingSessionId,
    controller.renameError,
  ]);
  const pendingNewSessionScope = useAiPanelStore((state) => state.pendingNewSessionScope);
  useEffect(() => {
    if (!active) return;
    const myScope = agentWorkspaceMode ? 'agentWorkspace' : scope;
    if (pendingNewSessionScope === myScope) {
      useAiPanelStore.getState().consumePendingNewSession(myScope);
      if (agentWorkspaceMode && useAgentWorkspaceStore.getState().rightPaneMaximized) {
        useAgentWorkspaceStore.getState().setRightPaneMaximized(false);
      }
      controller.newSession();
    }
  }, [active, controller.newSession, agentWorkspaceMode, pendingNewSessionScope, scope]);
  useEffect(() => {
    if (!active) return;
    const myScope = agentWorkspaceMode ? 'agentWorkspace' : scope;
    const handleNewSession = (event: Event): void => {
      const targetScope = (event as CustomEvent<{ scope?: string }>).detail?.scope;
      if (targetScope && targetScope !== myScope) return;
      if (agentWorkspaceMode && useAgentWorkspaceStore.getState().rightPaneMaximized) {
        useAgentWorkspaceStore.getState().setRightPaneMaximized(false);
      }
      controller.newSession();
    };
    document.addEventListener('shellspan:new-ai-session', handleNewSession);
    return () => document.removeEventListener('shellspan:new-ai-session', handleNewSession);
  }, [active, controller.newSession, agentWorkspaceMode, scope]);
  const modelResolution = useResolvedModel(controller.selectedProvider);
  const sessionModel = controller.view?.snapshot.value.header.modelSelection;
  // Display the current route capacity even when its revision has changed and
  // the session must explicitly reselect the model before another request.
  const routeModel = useLlmRoutesStore(state => sessionModel
    ? state.modelsByRoute[sessionModel.routeId]?.find(model => model.modelId === sessionModel.modelId)
    : undefined);
  const activeModel = routeModel ?? (modelResolution.status === 'ready' ? modelResolution.model : undefined);
  const { connect, openLocal } = useConnectSession();
  const reconnectSession = useReconnectSession();
  const agentWorkspaceTargetId = useAgentWorkspaceStore(state => state.targetSessionId);
  const agentWorkspaceTerminalOpen = useAgentWorkspaceStore(state => state.terminalOpen);
  const agentWorkspaceSidebarOpen = useAgentWorkspaceStore(state => state.sidebarOpen);
  const activeTerminalId = useTerminalStore((state) => (
    scope !== 'terminal'
      ? null
      : agentWorkspaceMode
        ? agentWorkspaceTargetId
        : state.workspace === 'terminal'
          ? state.activeSessionId
          : (state.workspaceViews.terminal?.activeSessionId ?? null)
  ));
  const activeTerminal = useTerminalStore((state) => (
    activeTerminalId === null
      ? undefined
      : state.sessions.find((candidate) => candidate.sessionId === activeTerminalId)
  ));
  const remoteProfileId = scope === 'terminal'
    && !controller.canToggleLocalSandbox
    && activeTerminal
    && !(activeTerminal.host === 'local' && activeTerminal.port === 0)
    ? activeTerminal.profileId
    : undefined;
  const profiles = useProfileStore((state) => state.profiles);
  const remoteProfile = useMemo(
    () => (remoteProfileId ? profiles.find((candidate) => candidate.id === remoteProfileId) : undefined),
    [profiles, remoteProfileId],
  );
  const remoteHostSecurity = useRemoteHostSecurity(remoteProfile, { profiles });
  const activeTerminalTargetIds = useMemo(() => {
    if (scope !== 'terminal' || agentWorkspaceMode) return undefined;
    if (!activeTerminal) return [];
    const ids = new Set<string>([`terminal-${activeTerminal.sessionId}`]);
    if (activeTerminal.replacesSessionId) ids.add(`terminal-${activeTerminal.replacesSessionId}`);
    for (const previous of activeTerminal.replacedSessionIds ?? []) {
      ids.add(`terminal-${previous}`);
    }
    return [...ids];
  }, [activeTerminal, agentWorkspaceMode, scope]);
  const activeTerminalStatus = activeTerminal?.status;
  const activeTerminalIntegrationReason = activeTerminalStatus === 'connected'
    ? activeTerminal?.integrationReason
    : undefined;
  const nativeStartupTimedOut = activeTerminalIntegrationReason === 'nativeStartupTimedOut';
  const terminalReconnecting = activeTerminal?.reconnecting ?? false;
  const activeTerminalNativeRecoveryRequired = activeTerminal?.nativeRecoveryRequired ?? false;
  const terminalRecovery = !controller.readOnlySession && terminalExecutionRecovery(controller.view);
  const terminalGeneration = activeTerminal?.terminalGeneration;
  const terminalSessionId = activeTerminal?.terminalSessionId;
  const activeSandboxAgentId = activeTerminal?.ptyInfo?.sandboxBinding?.agentSessionId;
  const session = controller.view?.snapshot.value;
  const boundSandbox = useTerminalStore((state) => {
    const id = session?.header.sessionId;
    if (!id) return null;
    const match = state.sessions.find(
      (candidate) => candidate.ptyInfo?.sandboxBinding?.agentSessionId === id
        && candidate.status !== 'disconnected'
        && candidate.status !== 'error',
    );
    return match?.ptyInfo?.sandboxBinding ?? null;
  });
  const blockedAttempt = latestTerminalBusyAttempt(controller.view?.nodes ?? [], activeTerminalId);
  const configuringContinuation = controller.historicalContinuationAvailable;
  const existingSessionLocked = !configuringContinuation
    && Boolean(session?.archived || session?.header.subagent);
  const modelSettingsLocked = controller.settingsBusy || !controller.canStartAgent
    || controller.historicalContinuationBusy
    || (controller.readOnlySession && !configuringContinuation)
    || existingSessionLocked;
  const runtimeSettingsLocked = modelSettingsLocked;
  const uncertainNativeEffects = Boolean(controller.view?.snapshot.value.uncertainNativeEffects);
  const agentTurnActive = controller.composer.phase === 'submitting'
    || controller.composer.phase === 'stopping'
    || controller.view?.status === 'running'
    || controller.view?.status === 'waiting';
  const switchDirectBlockedByGate = Boolean(
    controller.view?.pendingApproval
    || controller.view?.pendingQuestion
    || controller.view?.pendingSkillProposal,
  );
  const executionSurfaceLocked = modelSettingsLocked
    || (!configuringContinuation && (
      agentTurnActive
      || (controller.view
        ? uncertainNativeEffects || switchDirectBlockedByGate
        : Boolean(controller.composer.sessionId))
    ));
  const realTerminalState = controller.realTerminalState;
  const terminalNeedsRecovery = activeTerminalStatus === 'connected' && activeTerminalNativeRecoveryRequired;
  const noticeState = terminalNeedsRecovery && !controller.glibcMismatch && !controller.windowsPowerShell7Fallback
    ? 'recoveryRequired'
    : realTerminalState !== 'ready'
      ? realTerminalState
      : null;
  const [pendingReconnectTerminal, setPendingReconnectTerminal] = useState<{
    readonly terminalId: string;
    readonly sessionId: string | null;
    readonly reason: 'recovery' | 'disconnected';
  } | null>(null);
  const [pendingSwitchDirect, setPendingSwitchDirect] = useState<{
    readonly terminalId: string;
    readonly sessionId: string | null;
  } | null>(null);
  const activeSessionId = session?.header.sessionId ?? null;
  const activeTerminalDisconnected = activeTerminalStatus === 'disconnected' || activeTerminalStatus === 'error';
  const reconnectActionDisabled = terminalReconnecting
    || controller.composer.phase === 'submitting'
    || controller.composer.phase === 'stopping'
    || Boolean(terminalRecovery && terminalRecovery.needsStop)
    || controller.view?.status === 'running'
    || controller.view?.status === 'waiting';
  const canStopAndReconnect = Boolean(
    activeTerminalId
    && terminalNeedsRecovery
    && agentTurnActive
    && !terminalReconnecting
    && !(terminalRecovery && terminalRecovery.needsStop),
  );
  const canStopAndReconnectDisconnected = Boolean(
    activeTerminalId
    && activeSessionId
    && controller.composer.sessionId
    && activeTerminalDisconnected
    && agentTurnActive
    && !controller.readOnlySession
    && !session?.header.subagent
    && !terminalReconnecting
    && !(terminalRecovery && terminalRecovery.needsStop),
  );
  const stoppingForReconnect = Boolean(
    pendingReconnectTerminal
    && pendingReconnectTerminal.reason === 'recovery'
    && pendingReconnectTerminal.terminalId === activeTerminalId,
  );
  const stoppingForDisconnectedReconnect = Boolean(
    pendingReconnectTerminal
    && pendingReconnectTerminal.reason === 'disconnected'
    && pendingReconnectTerminal.terminalId === activeTerminalId,
  );
  const canStopAndSwitchDirect = Boolean(
    scope === 'terminal'
    && activeTerminalId
    && activeSessionId
    && controller.composer.sessionId
    && !configuringContinuation
    && !modelSettingsLocked
    && !terminalNeedsRecovery
    && controller.selectedExecutionSurface === 'boundTerminal'
    && agentTurnActive
    && !switchDirectBlockedByGate,
  );
  const stoppingForSwitchDirect = Boolean(
    pendingSwitchDirect
    && pendingSwitchDirect.terminalId === activeTerminalId
    && pendingSwitchDirect.sessionId === activeSessionId,
  );
  const selectExecutionSurface = controller.selectExecutionSurface;
  useEffect(() => {
    if (!pendingSwitchDirect) return;
    if (
      pendingSwitchDirect.terminalId !== activeTerminalId
      || pendingSwitchDirect.sessionId !== activeSessionId
      || activeTerminalStatus !== 'connected'
      || controller.selectedExecutionSurface !== 'boundTerminal'
      || terminalNeedsRecovery
      || controller.composer.phase === 'error'
    ) {
      setPendingSwitchDirect(null);
      return;
    }
    if (agentTurnActive || controller.settingsBusy) return;
    setPendingSwitchDirect(null);
    if (executionSurfaceLocked || uncertainNativeEffects) return;
    selectExecutionSurface('direct', { persistDefault: false });
  }, [
    pendingSwitchDirect,
    activeTerminalId,
    activeSessionId,
    activeTerminalStatus,
    controller.selectedExecutionSurface,
    controller.settingsBusy,
    controller.composer.phase,
    terminalNeedsRecovery,
    agentTurnActive,
    executionSurfaceLocked,
    uncertainNativeEffects,
    selectExecutionSurface,
  ]);
  const pendingContinueAfterReconnectRef = useRef<{
    terminalId: string;
    sessionId: string;
    started: boolean;
  } | null>(null);
  useEffect(() => {
    if (!pendingReconnectTerminal) return;
    const stillApplicable = pendingReconnectTerminal.reason === 'recovery'
      ? activeTerminalStatus === 'connected' && terminalNeedsRecovery
      : activeTerminalDisconnected;
    if (
      activeTerminalId !== pendingReconnectTerminal.terminalId
      || activeSessionId !== pendingReconnectTerminal.sessionId
      || !stillApplicable
      || controller.composer.phase === 'error'
    ) {
      setPendingReconnectTerminal(null);
      return;
    }
    if (
      agentTurnActive
      || terminalReconnecting
      || Boolean(terminalRecovery && terminalRecovery.needsStop)
    ) {
      return;
    }
    const { reason } = pendingReconnectTerminal;
    setPendingReconnectTerminal(null);
    if (reason === 'disconnected' && !terminalRecovery && !uncertainNativeEffects && session) {
      pendingContinueAfterReconnectRef.current = {
        terminalId: activeTerminalId,
        sessionId: session.header.sessionId,
        started: false,
      };
    }
    controller.dismissError();
    void reconnectSession(activeTerminalId);
  }, [
    pendingReconnectTerminal,
    activeTerminalId,
    activeSessionId,
    activeTerminalStatus,
    activeTerminalDisconnected,
    terminalNeedsRecovery,
    controller.composer.phase,
    controller.dismissError,
    agentTurnActive,
    terminalReconnecting,
    terminalRecovery,
    uncertainNativeEffects,
    session,
    reconnectSession,
  ]);
  const handleReconnectTerminal = activeTerminalId
    ? () => {
      // Stopping must settle first; reconnect must never bypass an active recovery gate.
      if (reconnectActionDisabled) return;
      if (
        !terminalRecovery
        && !uncertainNativeEffects
        && session
        && (
          activeTerminalStatus === 'disconnected'
          || activeTerminalStatus === 'error'
          || controller.boundTerminalReconnectUnavailable
        )
      ) {
        pendingContinueAfterReconnectRef.current = {
          terminalId: activeTerminalId,
          sessionId: session.header.sessionId,
          started: false,
        };
      }
      controller.dismissError();
      void reconnectSession(activeTerminalId);
    }
    : undefined;
  const continueOnReconnectedTerminal = controller.continueOnReconnectedTerminal;
  useEffect(() => {
    const pending = pendingContinueAfterReconnectRef.current;
    if (!pending) return;
    const isSameOrReplacement = activeTerminalId === pending.terminalId
      || activeTerminal?.replacesSessionId === pending.terminalId
      || Boolean(activeTerminal?.replacedSessionIds?.includes(pending.terminalId));
    if (
      !isSameOrReplacement
      || !session
      || session.header.sessionId !== pending.sessionId
      || terminalRecovery
      || uncertainNativeEffects
    ) {
      pendingContinueAfterReconnectRef.current = null;
      return;
    }
    if (terminalReconnecting || activeTerminalStatus === 'connecting') {
      pending.started = true;
      return;
    }
    if (activeTerminalStatus === 'connected' && activeTerminal) {
      // Automatic broker-backed rebinding is already handled by useAiSessionController.
      if (canContinueOnReconnectedTerminal(session, activeTerminal)) {
        pendingContinueAfterReconnectRef.current = null;
        return;
      }
      const sessionBlocked = ['running', 'waiting'].includes(session.status)
        || Boolean(session.header.capabilityScope)
        || session.inbox.nextTurn.length > 0
        || session.inbox.nextStep.length > 0
        || (session.recovery.kind !== 'executionInFlight' && (
          session.recovery.status === 'available'
          || session.recovery.status === 'required'
          || session.recovery.status === 'reconciling'
          || session.recovery.kind === 'authorizedBeforeExecute'
        ));
      if (!isDirectReconnectedTerminal(session, activeTerminal) || sessionBlocked) {
        pendingContinueAfterReconnectRef.current = null;
        return;
      }
      const integrationReady = session.header.executionSurface !== 'boundTerminal'
        || (activeTerminal.integrationState === 'ready' && activeTerminal.promptReady === true);
      if (!integrationReady) {
        if (
          pending.started
          && activeTerminal.sessionId !== pending.terminalId
          && (
            activeTerminal.integrationState === 'unavailable'
            || activeTerminal.integrationState === 'degraded'
            || activeTerminal.integrationState === 'invalidated'
          )
        ) {
          pendingContinueAfterReconnectRef.current = null;
        }
        return;
      }
      if (continueOnReconnectedTerminal && !controller.terminalReconnectBusy) {
        pendingContinueAfterReconnectRef.current = null;
        continueOnReconnectedTerminal();
      }
      return;
    }
    if (pending.started && (activeTerminalStatus === 'disconnected' || activeTerminalStatus === 'error')) {
      pendingContinueAfterReconnectRef.current = null;
    }
  }, [
    activeTerminal,
    activeTerminalId,
    activeTerminalStatus,
    continueOnReconnectedTerminal,
    controller.terminalReconnectBusy,
    session,
    terminalReconnecting,
    terminalRecovery,
    uncertainNativeEffects,
  ]);
  const handleStopAndReconnect = canStopAndReconnect && activeTerminalId
    ? () => {
      if (stoppingForReconnect || controller.composer.phase === 'stopping' || terminalReconnecting) return;
      setPendingReconnectTerminal({
        terminalId: activeTerminalId,
        sessionId: activeSessionId,
        reason: 'recovery',
      });
      controller.stop();
    }
    : undefined;
  const handleStopAndReconnectDisconnected = canStopAndReconnectDisconnected && activeTerminalId
    ? () => {
      if (stoppingForDisconnectedReconnect || controller.composer.phase === 'stopping' || terminalReconnecting) return;
      setPendingReconnectTerminal({
        terminalId: activeTerminalId,
        sessionId: activeSessionId,
        reason: 'disconnected',
      });
      controller.stop();
    }
    : undefined;
  const handleStopAndSwitchDirect = canStopAndSwitchDirect && activeTerminalId
    ? () => {
      if (stoppingForSwitchDirect || controller.composer.phase === 'stopping') return;
      setPendingSwitchDirect({ terminalId: activeTerminalId, sessionId: activeSessionId });
      controller.stop();
    }
    : undefined;
  const [pendingHistoricalRecovery, setPendingHistoricalRecovery] = useState<{
    readonly sessionId: string;
    readonly summary: AiSessionSummary;
    readonly scopeKey: string | null;
    readonly kind: 'local' | 'remote';
    readonly attemptId: string | null;
    readonly settled: boolean;
    readonly knownSessionIds: ReadonlySet<string>;
  } | null>(null);
  const pendingReopenHistoricalSummaryRef = useRef<{
    readonly terminalId: string;
    readonly summary: AiSessionSummary;
  } | null>(null);

  useEffect(() => {
    const pending = pendingReopenHistoricalSummaryRef.current;
    if (!pending || agentWorkspaceMode || activeTerminalId !== pending.terminalId) return;
    pendingReopenHistoricalSummaryRef.current = null;
    controller.openSession(pending.summary);
  }, [activeTerminalId, controller.openSession, agentWorkspaceMode]);

  const pendingHistoricalRecoveryCandidate = useTerminalStore((state) => {
    if (!pendingHistoricalRecovery) return undefined;
    return (pendingHistoricalRecovery.attemptId
      ? state.sessions.find(
          (item) => (
            item.sessionId === pendingHistoricalRecovery.attemptId
            || item.replacesSessionId === pendingHistoricalRecovery.attemptId
          ) && !item.ptyInfo?.sandboxBinding,
        )
      : undefined)
      ?? (pendingHistoricalRecovery.scopeKey
        ? state.sessions.find(
            (item) => !pendingHistoricalRecovery.knownSessionIds.has(item.sessionId)
              && !item.ptyInfo?.sandboxBinding
              && terminalLoginScopeKey(item) === pendingHistoricalRecovery.scopeKey,
          )
        : undefined);
  });

  useEffect(() => {
    if (!pendingHistoricalRecovery) return;
    if (agentWorkspaceMode && activeSessionId !== pendingHistoricalRecovery.sessionId) {
      setPendingHistoricalRecovery(null);
      return;
    }
    const candidate = pendingHistoricalRecoveryCandidate;
    if (candidate) {
      if (candidate.status === 'connected') {
        const targetSummary = pendingHistoricalRecovery.summary;
        setPendingHistoricalRecovery(null);
        if (agentWorkspaceMode) {
          useAgentWorkspaceStore.getState().alignTargetForSession(candidate.sessionId);
        } else if (activeTerminalId === candidate.sessionId) {
          controller.openSession(targetSummary);
        } else {
          pendingReopenHistoricalSummaryRef.current = {
            terminalId: candidate.sessionId,
            summary: targetSummary,
          };
          useTerminalStore.getState().setActiveSession(candidate.sessionId);
        }
        return;
      }
      if (candidate.status === 'error' || candidate.status === 'disconnected') {
        setPendingHistoricalRecovery(null);
      }
      return;
    }
    if (pendingHistoricalRecovery.settled) {
      setPendingHistoricalRecovery(null);
    }
  }, [activeSessionId, activeTerminalId, controller.openSession, agentWorkspaceMode, pendingHistoricalRecovery, pendingHistoricalRecoveryCandidate]);

  const isOfflineHistoricalReadOnly = Boolean(
    scope === 'terminal'
    && session
    && !session.header.subagent
    && controller.readOnlySession
    && controller.historicalTargetUnavailable
    && !controller.historicalContinuationAvailable
    && !controller.continueOnReconnectedTerminal
    && !terminalRecovery
    && !controller.terminalConflict
    && controller.agentUnavailableReason === t('ai.workspace.sessions.previousTerminalReadOnly'),
  );
  const historicalSessionTarget = session?.header.target;
  const matchedLiveHistoricalTerminal = useTerminalStore((state) => {
    if (!isOfflineHistoricalReadOnly || !session) return undefined;
    return state.sessions.find(
      (candidate) => candidate.status === 'connected'
        && !candidate.ptyInfo?.sandboxBinding
        && canContinueHistoricalConversation(session, candidate),
    );
  });
  const matchedHistoricalProfile = useMemo(() => {
    if (!isOfflineHistoricalReadOnly || !historicalSessionTarget || historicalSessionTarget.kind !== 'remote') {
      return undefined;
    }
    if (historicalSessionTarget.profileId) {
      const byId = profiles.find((candidate) => candidate.id === historicalSessionTarget.profileId);
      if (byId) return byId;
    }
    const targetScopeKey = terminalLoginScopeKey(historicalSessionTarget);
    if (!targetScopeKey) return undefined;
    return profiles.find((candidate) => terminalLoginScopeKey(candidate) === targetScopeKey);
  }, [historicalSessionTarget, isOfflineHistoricalReadOnly, profiles]);

  const historicalTerminalRecovery = useMemo<AiHistoricalTerminalRecovery | null>(() => {
    if (!isOfflineHistoricalReadOnly || !session || !controller.view) return null;
    const summary = controller.view.summary;
    const sessionId = session.header.sessionId;
    const isBusy = pendingHistoricalRecovery?.sessionId === sessionId;

    if (matchedLiveHistoricalTerminal && !isBusy) {
      const isLocalTarget = historicalSessionTarget?.kind === 'local';
      const targetName = isLocalTarget
        ? (matchedLiveHistoricalTerminal.title || t('ai.workspace.localTarget'))
        : (terminalLoginLabel(matchedLiveHistoricalTerminal) ?? matchedLiveHistoricalTerminal.title);
      return {
        kind: 'switch',
        title: t(
          isLocalTarget
            ? 'ai.workspace.sessions.recoveryTitleSwitchLocal'
            : 'ai.workspace.sessions.recoveryTitleSwitchRemote',
        ),
        targetLabel: targetName,
        description: t(
          isLocalTarget
            ? 'ai.workspace.sessions.recoveryDescriptionSwitchLocal'
            : 'ai.workspace.sessions.recoveryDescriptionSwitchRemote',
        ),
        actionLabel: t('ai.workspace.sessions.actionSwitchTerminal'),
        onAction: () => {
          if (agentWorkspaceMode) {
            useAgentWorkspaceStore.getState().alignTargetForSession(matchedLiveHistoricalTerminal.sessionId);
          } else {
            pendingReopenHistoricalSummaryRef.current = {
              terminalId: matchedLiveHistoricalTerminal.sessionId,
              summary,
            };
            useTerminalStore.getState().setActiveSession(matchedLiveHistoricalTerminal.sessionId);
          }
        },
      };
    }

    if (historicalSessionTarget?.kind === 'local') {
      const localName = historicalSessionTarget.label?.trim();
      const scopeKey = terminalLoginScopeKey(historicalSessionTarget);
      return {
        kind: 'local',
        title: t('ai.workspace.sessions.recoveryTitleLocalClosed'),
        targetLabel: localName || undefined,
        description: t('ai.workspace.sessions.recoveryDescriptionLocalClosed'),
        actionLabel: t('ai.workspace.sessions.actionOpenLocalTerminal'),
        busyLabel: t('ai.workspace.sessions.actionOpeningLocalTerminal'),
        busy: isBusy,
        onAction: () => {
          if (isBusy) return;
          const knownSessionIds = new Set(useTerminalStore.getState().sessions.map((item) => item.sessionId));
          setPendingHistoricalRecovery({
            sessionId,
            summary,
            scopeKey,
            kind: 'local',
            attemptId: null,
            settled: false,
            knownSessionIds,
          });
          void openLocal(undefined, {
            onAttemptStarted: (attemptId) => {
              setPendingHistoricalRecovery((current) => (
                current && current.sessionId === sessionId ? { ...current, attemptId } : current
              ));
            },
          }).finally(() => {
            setPendingHistoricalRecovery((current) => (
              current && current.sessionId === sessionId ? { ...current, settled: true } : current
            ));
          });
        },
      };
    }

    const remoteLabel = historicalSessionTarget
      ? (terminalLoginLabel(historicalSessionTarget) ?? historicalSessionTarget.label ?? historicalSessionTarget.host)
      : null;
    if (matchedHistoricalProfile) {
      const scopeKey = historicalSessionTarget ? terminalLoginScopeKey(historicalSessionTarget) : null;
      return {
        kind: 'remote',
        title: t('ai.workspace.sessions.recoveryTitleRemoteDisconnected'),
        targetLabel: remoteLabel || undefined,
        description: t('ai.workspace.sessions.recoveryDescriptionRemoteReconnect'),
        actionLabel: t('ai.workspace.sessions.actionReconnectTerminal'),
        busyLabel: t('ai.workspace.sessions.actionReconnectingTerminal'),
        busy: isBusy,
        onAction: () => {
          if (isBusy) return;
          const knownSessionIds = new Set(useTerminalStore.getState().sessions.map((item) => item.sessionId));
          setPendingHistoricalRecovery({
            sessionId,
            summary,
            scopeKey,
            kind: 'remote',
            attemptId: null,
            settled: false,
            knownSessionIds,
          });
          void connect(matchedHistoricalProfile, {
            onAttemptStarted: (attemptId) => {
              setPendingHistoricalRecovery((current) => (
                current && current.sessionId === sessionId ? { ...current, attemptId } : current
              ));
            },
          }).finally(() => {
            setPendingHistoricalRecovery((current) => (
              current && current.sessionId === sessionId ? { ...current, settled: true } : current
            ));
          });
        },
      };
    }

    return {
      kind: 'newConnection',
      title: t('ai.workspace.sessions.recoveryTitleRemoteDisconnected'),
      targetLabel: remoteLabel || undefined,
      description: t('ai.workspace.sessions.recoveryDescriptionNewConnection'),
      actionLabel: t('ai.workspace.sessions.actionNewConnection'),
      onAction: () => {
        document.dispatchEvent(new CustomEvent('shellspan:new-terminal-tab', {
          detail: { mode: 'open' },
        }));
      },
    };
  }, [
    connect,
    controller.view,
    agentWorkspaceMode,
    historicalSessionTarget,
    isOfflineHistoricalReadOnly,
    matchedHistoricalProfile,
    matchedLiveHistoricalTerminal,
    openLocal,
    pendingHistoricalRecovery?.sessionId,
    session,
    t,
  ]);
  const imageDraftVisible = Boolean(
    controller.imageDraft.draft?.images.length || controller.imageDraft.pendingFiles.length,
  );
  const openAiSettings = (): void => useAppStore.getState().openSettings('ai');
  const [checkpointCount, setCheckpointCount] = useState(0);
  const [rollbackRequest, setRollbackRequest] = useState<FileCheckpointOpenRequest | null>(null);
  useEffect(() => {
    setCheckpointCount(0);
    setRollbackRequest(null);
  }, [activeSessionId]);
  const handleOpenRollback = useCallback((focusPaths: readonly string[]) => {
    setRollbackRequest((current) => ({ nonce: (current?.nonce ?? 0) + 1, focusPaths }));
  }, []);
  const activeRemoteProject = useMemo(() => {
    if (!projectAgentWorkspaceMode) return null;
    if (session) {
      const target = session.header.target;
      if (target?.kind !== 'remote') return null;
      const rootPath = target.rootPath ?? target.cwd ?? null;
      if (!rootPath) return null;
      const scope = target.profileId?.trim()
        || (target.username && target.host ? `${target.username}@${target.host}:${target.port ?? 22}` : null);
      const key = target.profileId?.trim()
        ? remoteProjectKey(target.profileId, rootPath)
        : (scope ? `remote:${scope}:${rootPath}` : `remote:${rootPath}`);
      const entry = workspaceProjects.find((item) => item.key === key);
      const hostLabel = entry?.location.kind === 'remote'
        ? projectHostLabel(entry.location)
        : (target.host ?? target.label ?? '');
      const displayName = entry?.displayName
        ? `${entry.displayName}${hostLabel ? ` · ${hostLabel}` : ''}`
        : (target.label?.trim() || `${resolveProjectDisplayName(workspaceProjects, key)}${hostLabel ? ` · ${hostLabel}` : ''}`);
      const endpoint = target.username && target.host
        ? `${target.username}@${target.host}:${target.port ?? 22}:${rootPath}`
        : rootPath;
      return { key, path: rootPath, label: displayName, endpoint, frozen: true };
    }
    if (!workbenchSelectedProjectKey) return null;
    const entry = workspaceProjects.find((item) => item.key === workbenchSelectedProjectKey);
    if (!entry || entry.location.kind !== 'remote') return null;
    const loc = entry.location;
    const hostLabel = projectHostLabel(loc);
    const displayName = `${resolveProjectDisplayName(workspaceProjects, entry.key)} · ${hostLabel}`;
    const endpoint = `${loc.username}@${loc.host}:${loc.port}:${loc.path}`;
    return { key: entry.key, path: loc.path, label: displayName, endpoint, frozen: false };
  }, [projectAgentWorkspaceMode, session, workbenchSelectedProjectKey, workspaceProjects]);
  const sessionFrozenWorkbenchRoot = projectAgentWorkspaceMode
    ? (session?.header.target?.kind === 'remote'
      ? null
      : session?.header.target?.localSandboxRequired
        ? (session.header.target.sourceRoot ?? null)
        : (session?.header.target?.localRoot ?? session?.header.target?.cwd ?? null))
    : null;
  const effectiveWorkbenchRoot = projectAgentWorkspaceMode && !activeRemoteProject
    ? (session ? sessionFrozenWorkbenchRoot : workbenchSelectedRoot)
    : null;
  const workbenchFolderName = activeRemoteProject
    ? activeRemoteProject.label
    : effectiveWorkbenchRoot
      ? resolveProjectDisplayName(workspaceProjects, effectiveWorkbenchRoot)
      : null;
  const workbenchAgentActive = projectAgentWorkspaceMode;
  const workbenchTargets = useWorkbenchTargetReferences(projectAgentWorkspaceMode);
  const [selectedWorkbenchTargets, setSelectedWorkbenchTargets] = useState<readonly WorkbenchTargetReference[]>([]);
  const pickingWorkbenchFolderRef = useRef(false);
  useEffect(() => {
    setSelectedWorkbenchTargets([]);
  }, [activeSessionId, controller.submissionContext, projectAgentWorkspaceMode]);
  const handleSelectWorkbenchTarget = useCallback((target: WorkbenchTargetReference) => {
    const key = workbenchTargetKey(target);
    setSelectedWorkbenchTargets((current) => [
      ...current.filter((item) => workbenchTargetKey(item) !== key),
      target,
    ]);
  }, []);
  const handleMountWorkbenchFolder = useCallback(() => {
    if (!projectAgentWorkspaceMode || !isTauriRuntime() || pickingWorkbenchFolderRef.current) return;
    if (agentTurnActive || controller.settingsBusy) return;
    pickingWorkbenchFolderRef.current = true;
    const startNewSession = Boolean(session && !sessionFrozenWorkbenchRoot);
    void invokePickLocalFolder(t('ai.workbench.workspace.pickTitle'))
      .then((paths) => {
        const picked = paths[0] ?? null;
        if (!picked) return;
        useWorkbenchWorkspaceStore.getState().setSelectedRoot(picked);
        if (startNewSession) controller.newSession();
      })
      .catch((error: unknown) => {
        showError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        pickingWorkbenchFolderRef.current = false;
      });
  }, [agentTurnActive, controller.newSession, controller.settingsBusy, projectAgentWorkspaceMode, session, sessionFrozenWorkbenchRoot, showError, t]);
  const handleWorkbenchSubmitGesture = useCallback((gesture: 'keyboard' | 'primary', accelerated: boolean) => {
    if (projectAgentWorkspaceMode && selectedWorkbenchTargets.length > 0) {
      const decoded = decodeDocumentMessage(controller.composer.draft);
      const nextText = expandWorkbenchTargetMentions(
        decoded.text,
        selectedWorkbenchTargets,
        (kind) => t(kind === 'terminal' ? 'ai.workbench.targets.terminalKind' : 'ai.workbench.targets.hostKind'),
      );
      if (nextText !== decoded.text) {
        let encoded: string;
        try {
          encoded = encodeDocumentMessage(nextText, decoded.documents, true, decoded.skills);
        } catch (error) {
          showError(t(documentErrorKey(error)));
          return;
        }
        if (controller.submit(gesture, accelerated, { draftOverride: encoded })) {
          setSelectedWorkbenchTargets([]);
        }
        return;
      }
      setSelectedWorkbenchTargets([]);
    }
    controller.submit(gesture, accelerated);
  }, [controller.composer.draft, controller.submit, projectAgentWorkspaceMode, selectedWorkbenchTargets, showError, t]);
  const workbenchFolderDisabled = agentTurnActive || controller.settingsBusy;
  const canMountWorkbenchFolder = projectAgentWorkspaceMode
    && !activeRemoteProject
    && !(session && sessionFrozenWorkbenchRoot)
    && isTauriRuntime();
  const targetSupportsCheckpoints = Boolean(
    session?.header.target
    && (session.header.target.targetId !== WORKBENCH_AI_TARGET_ID
      || session.header.target.localRoot
      || session.header.target.cwd),
  );
  const canRollbackCheckpoints = Boolean(
    targetSupportsCheckpoints
    && !session?.header.target?.localSandboxRequired
    && !controller.readOnlySession
    && checkpointCount > 0,
  );
  const sessionFileChangesCacheRef = useRef<{
    readonly enabled: boolean;
    readonly processes: readonly { readonly key: string; readonly children: readonly unknown[] }[];
    readonly result: ReturnType<typeof summarizeSessionFileChanges> | null;
  }>({ enabled: false, processes: [], result: null });
  const sessionFileChanges = useMemo(() => {
    if (!onChangesBridge) {
      sessionFileChangesCacheRef.current = { enabled: false, processes: [], result: null };
      return null;
    }
    const nodes = controller.view?.nodes ?? [];
    const processes: { readonly key: string; readonly children: readonly unknown[] }[] = [];
    for (const node of nodes) {
      if (node.kind === 'turnProcess') {
        processes.push({ key: node.key, children: node.children });
      }
    }
    const previous = sessionFileChangesCacheRef.current;
    if (
      previous.enabled
      && previous.result !== null
      && previous.processes.length === processes.length
      && previous.processes.every((entry, index) => (
        entry.key === processes[index]?.key && entry.children === processes[index]?.children
      ))
    ) {
      return previous.result;
    }
    const result = summarizeSessionFileChanges(nodes);
    sessionFileChangesCacheRef.current = { enabled: true, processes, result };
    return result;
  }, [controller.view?.nodes, onChangesBridge]);
  const isRemoteBridgeTarget = session?.header.target?.kind === 'remote';
  const resolvedBridgeWorkspaceRoot = isRemoteBridgeTarget
    ? null
    : (session?.header.target?.localSandboxRequired
      ? (session.header.target.sourceRoot ?? session.header.target.localRoot ?? session.header.target.cwd ?? null)
      : (session?.header.target?.localRoot
        ?? session?.header.target?.cwd
        ?? workbenchSelectedRoot
        ?? null));
  useEffect(() => {
    if (!onChangesBridge || !sessionFileChanges) return;
    onChangesBridge({
      sessionId: controller.view?.summary.id ?? null,
      sessionTitle: controller.view?.summary.title ?? null,
      workspaceRoot: resolvedBridgeWorkspaceRoot,
      isRemoteTarget: isRemoteBridgeTarget,
      listFileReferences: controller.listFileReferences,
      changes: sessionFileChanges,
      onOpenRollback: canRollbackCheckpoints ? handleOpenRollback : undefined,
    });
  }, [
    canRollbackCheckpoints,
    controller.listFileReferences,
    controller.view?.summary.id,
    controller.view?.summary.title,
    handleOpenRollback,
    isRemoteBridgeTarget,
    onChangesBridge,
    resolvedBridgeWorkspaceRoot,
    sessionFileChanges,
  ]);
  const handleOpenAgentWorkspaceTurnChanges = useCallback((turnKey: string, filePath?: string) => {
    useAgentWorkspaceStore.getState().openChangesPane({
      sessionId: controller.view?.summary.id ?? null,
      turnKey,
      filePath: filePath ?? null,
    });
  }, [controller.view?.summary.id]);
  const sandboxSyncAction = session?.header.target?.localSandboxRequired
    ? (
        <SandboxSyncDialog
          key={session.header.sessionId}
          sessionId={session.header.sessionId}
          refreshEnabled={controller.view?.status === 'idle'}
          refreshSignal={controller.view?.nodes.length ?? 0}
        />
      )
    : targetSupportsCheckpoints && session && !controller.readOnlySession
      ? (
          <FileCheckpointRollbackDialog
            key={session.header.sessionId}
            sessionId={session.header.sessionId}
            refreshEnabled={controller.view?.status === 'idle'}
            refreshSignal={controller.view?.nodes.length ?? 0}
            openRequest={rollbackRequest}
            onCheckpointsCountChange={setCheckpointCount}
          />
        )
      : undefined;
  const headerLeadingAction = agentWorkspaceMode ? <AgentWorkspaceControls variant="sidebar" /> : undefined;
  const headerActions = agentWorkspaceMode && !agentWorkspaceTerminalOpen
    ? <AgentWorkspaceControls variant="agent" />
    : undefined;
  const headerOverflowActions = useMemo<readonly AiSessionHeaderOverflowAction[] | undefined>(() => {
    if (agentWorkspaceMode || !showAgentWorkspace) return undefined;
    return [{
      id: 'open-agent-workspace',
      dataSlot: 'ai-open-agent-workspace',
      label: t(scope === 'workbench' ? 'ai.workbench.openAgentWorkspace' : 'ai.terminal.openAgentWorkspace'),
      icon: <ExternalLinkIcon data-icon="inline-start" aria-hidden="true" />,
      onSelect: () => {
        if (scope === 'workbench') {
          useAgentWorkspaceStore.getState().enterForProject();
        } else {
          useAgentWorkspaceStore.getState().enterForTerminal(activeTerminalId ?? undefined);
        }
      },
    }];
  }, [activeTerminalId, agentWorkspaceMode, scope, showAgentWorkspace, t]);
  const canOpenSandboxTerminal = scope === 'terminal'
    && controller.sandboxVisiblePty
    && session?.header.target?.localSandboxRequired === 'macNono'
    && !controller.readOnlySession
    && activeSandboxAgentId !== session.header.sessionId;
  const openSandboxTerminalDisabled = controller.selectedExecutionSurface === 'direct'
    ? executionSurfaceLocked
    : false;
  const handleOpenSandboxTerminal = canOpenSandboxTerminal && session
    ? () => {
      if (controller.selectedExecutionSurface === 'direct') {
        controller.selectExecutionSurface('boundTerminal');
        return;
      }
      void ensureManagedSandboxTerminal(session.header.sessionId, {
        insertAfterId: activeTerminalId ?? undefined,
        formatTitle: (shell) => t('terminal.sandbox.tabTitle', { shell }),
      }).catch(() => showError(t('terminal.sandbox.restartFailed')));
    }
    : undefined;
  const showMessageRewind = Boolean(
    controller.view
    && !controller.readOnlySession
    && !controller.historicalTargetUnavailable
    && !controller.view.snapshot.value.header.subagent
    && !controller.view.snapshot.value.ended
    && !controller.view.summary.archived,
  );
  const messageRewindContext = useMemo(() => (
    showMessageRewind ? {
      enabled: controller.messageRewind.canRewind,
      disabledReason: controller.messageRewind.disabledReason,
      onRequestRewind: controller.messageRewind.requestRewind,
    } : undefined
  ), [
    controller.messageRewind.canRewind,
    controller.messageRewind.disabledReason,
    controller.messageRewind.requestRewind,
    showMessageRewind,
  ]);

  return (
    <>
    <AiWorkspaceRoot
      headerLeadingAction={headerLeadingAction}
      hideHeaderModeIcon={agentWorkspaceMode}
      headerSessionActions={sandboxSyncAction}
      headerActions={headerActions}
      headerOverflowActions={headerOverflowActions}
      hideHistory={agentWorkspaceMode && agentWorkspaceSidebarOpen}
      showTurnNavigation={agentWorkspaceMode}
      headerBadge={session?.header.target ? (
        <SandboxStatusBadge
          sessionId={session.header.sessionId}
          target={session.header.target}
          boundSandbox={boundSandbox}
          onOpenSandboxTerminal={handleOpenSandboxTerminal}
          openSandboxTerminalDisabled={openSandboxTerminalDisabled}
        />
      ) : undefined}
      headerContextControl={projectAgentWorkspaceMode ? (
        activeRemoteProject ? (
          <Tooltip>
            <TooltipTrigger
              render={(
                <span
                  tabIndex={0}
                  data-slot="workbench-remote-folder"
                  data-workspace-state={activeRemoteProject.frozen ? 'frozen' : 'mounted'}
                  className="ai-session-context inline-flex w-fit max-w-full items-center gap-1 truncate text-[11px] leading-[15px] text-muted-foreground"
                />
              )}
            >
              <span className="min-w-0 truncate">
                {t('ai.workbench.workspaceScopeDescription', { folder: activeRemoteProject.label })}
              </span>
              {activeRemoteProject.frozen && (
                <LockIcon className="size-3 shrink-0 opacity-70" aria-hidden="true" />
              )}
            </TooltipTrigger>
            <TooltipContent role="tooltip" align="start" className="max-w-[min(22rem,var(--available-width))] wrap-anywhere">
              {activeRemoteProject.endpoint}
            </TooltipContent>
          </Tooltip>
        ) : (
          <WorkbenchFolderMenu
            variant="header"
            unmountedLabel={generalGroupLabel}
            frozenRoot={sessionFrozenWorkbenchRoot}
            hasActiveSession={Boolean(session)}
            disabled={workbenchFolderDisabled}
            onStartWithFolder={() => controller.newSession()}
          />
        )
      ) : undefined}
      workbenchTargets={projectAgentWorkspaceMode ? workbenchTargets : undefined}
      selectedWorkbenchTargets={projectAgentWorkspaceMode ? selectedWorkbenchTargets : undefined}
      onSelectTarget={projectAgentWorkspaceMode ? handleSelectWorkbenchTarget : undefined}
      onMountFolder={canMountWorkbenchFolder ? handleMountWorkbenchFolder : undefined}
      mode={scope === 'workbench' && !workbenchAgentActive ? 'ask' : 'agent'}
      workbenchFolderName={workbenchFolderName}
      workspaceBar={projectAgentWorkspaceMode ? (
        <WorkbenchOrchestratedSessionsBar nodes={controller.view?.nodes ?? []} />
      ) : undefined}
      view={controller.view}
      contextWindow={activeModel?.contextWindow}
      maxOutputTokens={activeModel?.maxOutputTokens}
      requestOutputTokens={activeModel?.requestOutputTokens}
      restoringSession={controller.restoringSession}
      contextSettling={controller.contextSettling}
      imageControls={imageDraftVisible
        ? <AiImageDraftControls state={controller.imageDraft} selection={controller.selectedProvider} />
        : null}
      onPasteImages={controller.canStartAgent ? controller.imageDraft.add : undefined}
      hasImages={Boolean(controller.imageDraft.draft?.images.length)}
      imageBusy={controller.imageDraft.busy}
      imageSubmissionId={controller.imageDraft.submittedOperationId}
      imageLocked={controller.imageDraft.locked}
      submissionContext={controller.submissionContext}
      onAnswerQuestion={controller.answerQuestion}
      onRefreshQuestionAnswer={controller.refreshQuestionAnswer}
      onResolveSkillProposal={controller.resolveSkillProposal}
      onInspectSkillTarget={controller.inspectSkillTarget}
      onListFileReferences={controller.listFileReferences}
      onListProjectDirectories={controller.listProjectDirectories}
      onListSkills={controller.listSkills}
      skillsScopeKey={controller.skillsScopeKey}
      skillsNeedsRoot={controller.skillsNeedsRoot}
      projectTargetLabel={controller.projectTargetLabel}
      pendingNodes={controller.pendingNodes}
      scope={scope}
      composerState={controller.composer}
      announcement={controller.announcement}
      navigation={controller.navigation}
      sessions={controller.sessions}
      activeTerminalTargetIds={activeTerminalTargetIds}
      sandboxAgentSessionId={activeSandboxAgentId}
      sessionsLoading={controller.sessionsLoading}
      sessionsError={controller.sessionsError}
      archivingSessionId={controller.archivingSessionId}
      deletingSessionId={controller.deletingSessionId}
      approvalDecision={controller.approvalDecision}
      approvalError={controller.approvalError}
      approvalArguments={controller.approvalArguments}
      approvalArgumentsLoading={controller.approvalArgumentsLoading}
      approvalArgumentsError={controller.approvalArgumentsError}
      loadingOlder={controller.loadingOlder}
      queueMutation={controller.queueMutation}
      onRetryQueueMutation={controller.retryQueueMutation}
      onDismissQueueMutation={controller.dismissQueueMutation}
      renamingSessionId={controller.renamingSessionId}
      renameError={controller.renameError}
      canStartAgent={controller.canStartAgent}
      submissionDisabled={!controller.canSubmitAgent}
      agentUnavailableReason={controller.agentUnavailableReason}
      agentUnavailableAction={controller.agentUnavailableAction}
      agentUnavailableTone={controller.agentUnavailableTone}
      terminalConflict={controller.terminalConflict}
      historyScopeLabel={controller.historyScopeLabel}
      terminalConnected={activeTerminalStatus === 'connected'}
      terminalConnecting={activeTerminalStatus === 'connecting'}
      terminalReconnecting={terminalReconnecting}
      readOnlySession={controller.readOnlySession}
      historicalTargetUnavailable={controller.historicalTargetUnavailable}
      historicalTerminalRecovery={historicalTerminalRecovery}
      providerLabel={controller.providerLabel}
      modelLabel={controller.modelLabel}
      modelControl={(
        <AiComposerModelSelector
          disabled={modelSettingsLocked}
          selection={controller.selectedProvider}
          onSelect={controller.view && !configuringContinuation ? controller.selectModel : undefined}
          onConfigureModel={scope === 'workbench' ? openAiSettings : undefined}
        />
      )}
      permissionControl={scope === 'terminal' && activeTerminalId
        ? (
            <AgentPermissionSelector
              sessionId={activeTerminalId}
              variant="composer"
              disabled={runtimeSettingsLocked}
              mode={controller.selectedPermission}
              localDirectSandboxEnabled={controller.localSandbox && sandboxEnabled && controller.selectedExecutionSurface === 'direct'}
              onModeChange={controller.view && !configuringContinuation ? controller.selectPermission : undefined}
            />
        )
        : workbenchAgentActive
          ? (
              <AgentPermissionSelector
                sessionId={WORKBENCH_AI_TARGET_ID}
                variant="composer"
                disabled={runtimeSettingsLocked}
                mode={controller.selectedPermission}
                localDirectSandboxEnabled={!activeRemoteProject && controller.localSandbox && sandboxEnabled}
                nonTerminalTarget={{
                  identity: activeRemoteProject
                    ? activeRemoteProject.key
                    : `${WORKBENCH_AI_TARGET_ID}:${effectiveWorkbenchRoot ?? 'general'}`,
                  label: activeRemoteProject
                    ? activeRemoteProject.label
                    : workbenchFolderName
                      ? `${t('ai.workbench.workspaceTitle')} (${workbenchFolderName})`
                      : `${t('ai.workbench.workspaceTitle')} (${generalGroupLabel})`,
                  sandboxed: activeRemoteProject ? false : controller.localSandbox,
                }}
                onModeChange={controller.selectPermission}
              />
          )
          : undefined}
      executionSurfaceControl={scope === 'terminal' && activeTerminalId
        ? (
            <AgentExecutionSurfaceSelector
              surface={controller.selectedExecutionSurface}
              realTerminalState={realTerminalState}
              nativeStartupTimedOut={nativeStartupTimedOut}
              integrationReason={activeTerminalIntegrationReason}
              glibcMismatch={controller.glibcMismatch}
              windowsPowerShell7Fallback={controller.windowsPowerShell7Fallback}
              sandboxDirectOnly={controller.sandboxDirectOnly}
              sandboxVisiblePty={controller.sandboxVisiblePty}
              disabled={executionSurfaceLocked}
              disabledReason={agentTurnActive
                && !configuringContinuation
                && controller.selectedExecutionSurface === 'boundTerminal'
                && realTerminalState === 'unavailable'
                ? t('agent.executionSurface.runningSwitchHint')
                : undefined}
              onSurfaceChange={controller.selectExecutionSurface}
            />
          )
        : undefined}
      sandboxToggleControl={controller.canToggleLocalSandbox
        ? (
            <AiControlTooltip
              controlDisabled={executionSurfaceLocked}
              label={t(controller.localSandboxOptOut ? 'ai.composer.sandbox.offTooltip' : 'ai.composer.sandbox.onTooltip')}
            >
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="ai-sandbox-trigger h-7 shrink-0 gap-1 px-[7px]"
                disabled={executionSurfaceLocked}
                aria-pressed={!controller.localSandboxOptOut}
                aria-label={t(controller.localSandboxOptOut ? 'ai.composer.sandbox.off' : 'ai.composer.sandbox.on')}
                data-slot="ai-composer-sandbox-toggle"
                onClick={() => controller.setLocalSandboxOptOut(!controller.localSandboxOptOut)}
              >
                {controller.localSandboxOptOut
                  ? <ShieldOffIcon data-icon="inline-start" strokeWidth={1.75} />
                  : <ShieldCheckIcon data-icon="inline-start" className="text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />}
                <span className="ai-sandbox-trigger-label truncate">
                  {t(controller.localSandboxOptOut ? 'ai.composer.sandbox.off' : 'ai.composer.sandbox.on')}
                </span>
              </Button>
            </AiControlTooltip>
          )
        : remoteProfile
          ? (
              <RemoteHostSecurityPopover
                profile={remoteProfile}
                disabled={executionSurfaceLocked}
                security={remoteHostSecurity}
              />
            )
          : undefined}
      executionSurfaceNotice={session?.header.subagent ? undefined : <>
        {scope === 'terminal' && activeTerminalStatus === 'connected'
          && (!controller.readOnlySession || (agentWorkspaceMode && controller.historicalContinuationAvailable))
          ? (
              <RemoteHostSecurityNotice
                security={remoteHostSecurity}
                disabled={executionSurfaceLocked}
              />
            )
          : undefined}
        {terminalAgentWorkspaceMode && activeTerminalStatus !== 'connected' && !controller.readOnlySession ? (
          <AgentWorkspaceNoTarget
            onStopAndReconnect={canStopAndReconnectDisconnected ? handleStopAndReconnectDisconnected : undefined}
            stoppingForReconnect={stoppingForDisconnectedReconnect || (canStopAndReconnectDisconnected && controller.composer.phase === 'stopping')}
            stopAndReconnectDisabled={terminalReconnecting || controller.composer.phase === 'stopping'}
          />
        ) : scope === 'terminal' && activeTerminalStatus === 'connected' && noticeState !== null
        && !(controller.sandboxVisiblePty && !activeSandboxAgentId)
        && !(terminalNeedsRecovery && terminalRecovery)
        && (controller.selectedExecutionSurface === 'boundTerminal' || controller.glibcMismatch || controller.windowsPowerShell7Fallback)
        && (!controller.readOnlySession || (agentWorkspaceMode && controller.historicalContinuationAvailable))
        ? <AgentTerminalBusyNotice
            key={JSON.stringify([activeTerminalId, terminalSessionId, terminalGeneration])}
            context={controller.submissionContext}
            disabled={executionSurfaceLocked}
            state={noticeState}
            nativeStartupTimedOut={nativeStartupTimedOut}
            integrationReason={activeTerminalIntegrationReason}
            glibcMismatch={controller.glibcMismatch}
            windowsPowerShell7Fallback={controller.windowsPowerShell7Fallback}
            blockedAttempt={blockedAttempt}
            switchDirectLockedByUncertain={!configuringContinuation && !agentTurnActive && uncertainNativeEffects}
            reconnectDisabled={reconnectActionDisabled}
            stopAndReconnectDisabled={terminalReconnecting || controller.composer.phase === 'stopping'}
            stoppingForReconnect={stoppingForReconnect || (canStopAndReconnect && controller.composer.phase === 'stopping')}
            stopAndSwitchDirectDisabled={controller.composer.phase === 'stopping' || controller.settingsBusy}
            stoppingForSwitchDirect={stoppingForSwitchDirect || (canStopAndSwitchDirect && controller.composer.phase === 'stopping')}
            onReconnectTerminal={handleReconnectTerminal}
            onStopAndReconnect={handleStopAndReconnect}
            onStopAndSwitchDirect={handleStopAndSwitchDirect}
            onSwitchDirect={controller.selectedExecutionSurface === 'direct' || switchDirectBlockedByGate
              ? undefined : () => controller.selectExecutionSurface('direct', { persistDefault: false })} />
        : undefined}
      </>}
      onDraftChange={controller.setDraft}
      onSubmit={controller.submitPrompt}
      onSubmitGesture={projectAgentWorkspaceMode ? handleWorkbenchSubmitGesture : controller.submit}
      onStop={controller.stop}
      onContinueOnReconnectedTerminal={controller.continueOnReconnectedTerminal ?? undefined}
      onContinueInDirect={controller.continueReconnectedInDirect ?? undefined}
      terminalReconnectBusy={controller.terminalReconnectBusy}
      terminalReconnectBusyVisible={controller.terminalReconnectBusyVisible}
      terminalReconnectDisabled={reconnectActionDisabled}
      onReconnectTerminal={scope === 'terminal' && activeTerminalId
        && (terminalRecovery || controller.agentUnavailableAction === 'reconnect')
        ? handleReconnectTerminal : undefined}
      onStopAndReconnect={scope === 'terminal' && activeTerminalId
        && !terminalRecovery
        && controller.agentUnavailableAction === 'reconnect'
        && canStopAndReconnectDisconnected
        ? handleStopAndReconnectDisconnected : undefined}
      stoppingForReconnect={stoppingForDisconnectedReconnect || (canStopAndReconnectDisconnected && controller.composer.phase === 'stopping')}
      stopAndReconnectDisabled={terminalReconnecting || controller.composer.phase === 'stopping'}
      historicalContinuationAvailable={controller.historicalContinuationAvailable}
      historicalContinuationBusy={controller.historicalContinuationBusy}
      historicalContinuationError={controller.historicalContinuationError}
      onDismissError={controller.dismissError}
      onRetryFailedDraft={controller.retryFailedDraft}
      onDiscardFailedDraft={controller.discardFailedDraft}
      failedDraftRetryBlockedReason={controller.failedDraftRetryBlockedReason}
      onRetrySync={controller.retrySync}
      onRetryModel={controller.canSubmitAgent ? controller.retryModel : undefined}
      retryingModel={controller.retryingModel}
      onWakeRetry={controller.wakeRetry}
      wakingRetry={controller.wakingRetry}
      onCompactSession={controller.compactSession}
      compactingSession={controller.compacting}
      onOpenModel={openAiSettings}
      onHistory={controller.openSessions}
      onRefreshSessions={controller.refreshSessions}
      onReadSession={controller.readSessionReference}
      onNewSession={controller.newSession}
      onOpenSession={controller.openSession}
      onArchiveSession={controller.archiveSession}
      onDeleteSession={controller.deleteSession}
      onEditQueueItem={controller.editQueueItem}
      onUpdateQueueItem={controller.updateQueueItem}
      onDiscardQueueEdit={controller.discardQueueEdit}
      onRemoveQueueItem={controller.removeQueueItem}
      onSteerQueueItem={controller.steerQueueItem}
      onResumeQueueItem={controller.resumeQueueItem}
      onReorderQueueLane={controller.reorderQueueLane}
      onRenameSession={controller.renameSession}
      onBack={controller.back}
      onOpenStoredOutput={controller.openStoredToolOutput}
      onOpenArtifact={controller.openArtifactDetails}
      onScrollAnchorChange={controller.saveScrollAnchor}
      onRouteReturnComplete={controller.completeRouteReturn}
      onApprove={controller.approve}
      onReject={controller.reject}
      onOpenRollback={canRollbackCheckpoints ? handleOpenRollback : undefined}
      onOpenTurnChanges={agentWorkspaceMode ? handleOpenAgentWorkspaceTurnChanges : undefined}
      messageRewind={messageRewindContext}
      onLoadOlder={controller.loadOlder}
      loadArtifact={controller.loadArtifact}
      onClose={onClose}
    />
    <AiSessionRewindDialog
      open={controller.messageRewind.open}
      loading={controller.messageRewind.loading}
      submitting={controller.messageRewind.submitting}
      error={controller.messageRewind.error}
      preview={controller.messageRewind.preview}
      hasCurrentDraft={controller.messageRewind.hasCurrentDraft}
      onCancel={controller.messageRewind.cancelRewind}
      onConfirm={controller.messageRewind.confirmRewind}
    />
    </>
  );
}

type AiScopedControllerProps = Omit<AiWorkspaceControllerProps, 'scope'>;

/** Lightweight, terminal-free question and answer surface. */
export function WorkbenchAskController(props: AiScopedControllerProps): React.ReactNode {
  return <AiWorkspaceController {...props} scope="workbench" />;
}

/** Full Agent surface bound to the active terminal session. */
export function TerminalAgentController(props: AiScopedControllerProps): React.ReactNode {
  return <AiWorkspaceController {...props} scope="terminal" />;
}
