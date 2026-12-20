import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheckIcon, ShieldOffIcon } from 'lucide-react';
import type { AppSection } from '@/types';
import { Button } from '@/components/ui/button';
import { AiControlTooltip } from '../ai-control-tooltip';
import { useTerminalTaskNavigation } from '@/components/terminal/agent-terminal-task-navigation';
import { latestTerminalBusyAttempt } from '@/lib/ai/terminal-busy-feedback';
import { terminalExecutionRecovery } from '@/lib/ai/terminal-execution-recovery';
import { canContinueOnReconnectedTerminal, isDirectReconnectedTerminal } from '@/lib/ai/reconnected-terminal';
import { useResolvedModel } from '@/lib/ai/provider-contract';
import { useFocusStore } from '@/stores/focusStore';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { FocusNoTarget } from '@/components/focus/focus-no-target';
import { FocusControls } from '@/components/focus/focus-controls';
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
import { AiWorkspaceRoot } from './ai-workspace-root';
import { AiSessionRewindDialog } from './ai-session-rewind-dialog';
import { AiImageDraftControls } from './ai-image-attachments';
import { WorkbenchFolderMenu } from './workbench-folder-menu';
import { WorkbenchOrchestratedSessionsBar } from './workbench-orchestrated-sessions-bar';
import {
  formatWorkbenchTargetMention,
  useWorkbenchTargetReferences,
  WorkbenchTargetChips,
  workbenchTargetKey,
  type WorkbenchTargetReference,
} from './workbench-target-picker';
import { documentErrorKey } from '@/lib/ai/document-import';
import { decodeDocumentMessage, encodeDocumentMessage } from '@/lib/ai/document-message';
import {
  useWorkbenchWorkspaceStore,
  workbenchWorkspaceFolderName,
} from '@/stores/workbenchWorkspaceStore';
import {
  useAiSessionController,
  WORKBENCH_AI_TARGET_ID,
  type AiSessionControllerAdapter,
} from './use-ai-session-controller';

export interface AiWorkspaceControllerProps {
  readonly active?: boolean;
  readonly focusMode?: boolean;
  readonly scope: Extract<AppSection, 'terminal' | 'workbench'>;
  readonly adapter?: AiSessionControllerAdapter;
  readonly onClose?: () => void;
}

export function AiWorkspaceController({
  scope,
  active = true,
  focusMode = false,
  adapter,
  onClose,
}: AiWorkspaceControllerProps): React.ReactNode {
  const { t } = useI18n();
  const { error: showError } = useToast();
  const controller = useAiSessionController({ scope, adapter, focusMode });
  const sandboxEnabled = useAiSettingsStore((state) => state.agentSandboxEnabled);
  const workbenchSelectedRoot = useWorkbenchWorkspaceStore((state) => (
    scope === 'workbench' ? state.selectedRoot : null
  ));
  const displayedSessionId = active ? (controller.view?.summary.id ?? null) : null;
  useLayoutEffect(() => {
    const activeScope = focusMode ? 'focus' : scope;
    useAiPanelStore.getState().setActiveSession(activeScope, displayedSessionId);
    if (scope === 'terminal') {
      const workspace = focusMode ? 'focus' : 'terminal';
      useTerminalTaskNavigation.getState().setDisplayedSession(workspace, displayedSessionId);
    }
    return () => {
      useAiPanelStore.getState().setActiveSession(activeScope, null);
      if (scope === 'terminal') {
        const workspace = focusMode ? 'focus' : 'terminal';
        useTerminalTaskNavigation.getState().setDisplayedSession(workspace, null);
      }
    };
  }, [scope, focusMode, displayedSessionId]);
  const pendingNewSessionScope = useAiPanelStore((state) => state.pendingNewSessionScope);
  useEffect(() => {
    if (!active) return;
    const myScope = focusMode ? 'focus' : scope;
    if (pendingNewSessionScope === myScope) {
      useAiPanelStore.getState().consumePendingNewSession(myScope);
      controller.newSession();
    }
  }, [active, controller.newSession, focusMode, pendingNewSessionScope, scope]);
  useEffect(() => {
    if (!active) return;
    const myScope = focusMode ? 'focus' : scope;
    const handleNewSession = (event: Event): void => {
      const targetScope = (event as CustomEvent<{ scope?: string }>).detail?.scope;
      if (targetScope && targetScope !== myScope) return;
      controller.newSession();
    };
    document.addEventListener('shellspan:new-ai-session', handleNewSession);
    return () => document.removeEventListener('shellspan:new-ai-session', handleNewSession);
  }, [active, controller.newSession, focusMode, scope]);
  const modelResolution = useResolvedModel(controller.selectedProvider);
  const sessionModel = controller.view?.snapshot.value.header.modelSelection;
  // Display the current route capacity even when its revision has changed and
  // the session must explicitly reselect the model before another request.
  const routeModel = useLlmRoutesStore(state => sessionModel
    ? state.modelsByRoute[sessionModel.routeId]?.find(model => model.modelId === sessionModel.modelId)
    : undefined);
  const activeModel = routeModel ?? (modelResolution.status === 'ready' ? modelResolution.model : undefined);
  const reconnectSession = useReconnectSession();
  const focusTargetId = useFocusStore(state => state.targetSessionId);
  const terminalOpen = useFocusStore(state => state.terminalOpen);
  const activeTerminalId = useTerminalStore((state) => focusMode ? focusTargetId : state.activeSessionId);
  const activeTerminal = useTerminalStore((state) => state.sessions.find(
    (candidate) => candidate.sessionId === activeTerminalId,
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
    if (scope !== 'terminal' || focusMode) return undefined;
    if (!activeTerminal) return [];
    const ids = new Set<string>([`terminal-${activeTerminal.sessionId}`]);
    if (activeTerminal.replacesSessionId) ids.add(`terminal-${activeTerminal.replacesSessionId}`);
    for (const previous of activeTerminal.replacedSessionIds ?? []) {
      ids.add(`terminal-${previous}`);
    }
    return [...ids];
  }, [activeTerminal, focusMode, scope]);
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
  const [pendingReconnectTerminalId, setPendingReconnectTerminalId] = useState<string | null>(null);
  const [pendingSwitchDirect, setPendingSwitchDirect] = useState<{
    readonly terminalId: string;
    readonly sessionId: string | null;
  } | null>(null);
  const activeSessionId = session?.header.sessionId ?? null;
  const reconnectActionDisabled = terminalReconnecting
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
  const stoppingForReconnect = Boolean(
    pendingReconnectTerminalId && pendingReconnectTerminalId === activeTerminalId,
  );
  const canStopAndSwitchDirect = Boolean(
    !focusMode
    && scope === 'terminal'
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
      || focusMode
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
    focusMode,
    controller.selectedExecutionSurface,
    controller.settingsBusy,
    controller.composer.phase,
    terminalNeedsRecovery,
    agentTurnActive,
    executionSurfaceLocked,
    uncertainNativeEffects,
    selectExecutionSurface,
  ]);
  useEffect(() => {
    if (!pendingReconnectTerminalId) return;
    if (
      activeTerminalId !== pendingReconnectTerminalId
      || activeTerminalStatus !== 'connected'
      || !terminalNeedsRecovery
      || controller.composer.phase === 'error'
    ) {
      setPendingReconnectTerminalId(null);
      return;
    }
    if (
      agentTurnActive
      || terminalReconnecting
      || Boolean(terminalRecovery && terminalRecovery.needsStop)
    ) {
      return;
    }
    setPendingReconnectTerminalId(null);
    void reconnectSession(activeTerminalId);
  }, [
    pendingReconnectTerminalId,
    activeTerminalId,
    activeTerminalStatus,
    terminalNeedsRecovery,
    controller.composer.phase,
    agentTurnActive,
    terminalReconnecting,
    terminalRecovery,
    reconnectSession,
  ]);
  const pendingContinueAfterReconnectRef = useRef<{
    terminalId: string;
    sessionId: string;
    started: boolean;
  } | null>(null);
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
      setPendingReconnectTerminalId(activeTerminalId);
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
  const sessionFrozenWorkbenchRoot = scope === 'workbench'
    ? (session?.header.target?.localRoot ?? session?.header.target?.cwd ?? null)
    : null;
  const effectiveWorkbenchRoot = scope === 'workbench'
    ? (session ? sessionFrozenWorkbenchRoot : workbenchSelectedRoot)
    : null;
  const workbenchFolderName = effectiveWorkbenchRoot
    ? workbenchWorkspaceFolderName(effectiveWorkbenchRoot)
    : null;
  const workbenchWorkspaceActive = scope === 'workbench' && Boolean(effectiveWorkbenchRoot);
  const workbenchTargets = useWorkbenchTargetReferences(scope === 'workbench');
  const [selectedWorkbenchTargets, setSelectedWorkbenchTargets] = useState<readonly WorkbenchTargetReference[]>([]);
  const pickingWorkbenchFolderRef = useRef(false);
  useEffect(() => {
    setSelectedWorkbenchTargets([]);
  }, [activeSessionId, controller.submissionContext, scope]);
  const handleSelectWorkbenchTarget = useCallback((target: WorkbenchTargetReference) => {
    const key = workbenchTargetKey(target);
    setSelectedWorkbenchTargets((current) => (
      current.some((item) => workbenchTargetKey(item) === key) ? current : [...current, target]
    ));
  }, []);
  const handleRemoveWorkbenchTarget = useCallback((target: WorkbenchTargetReference) => {
    const key = workbenchTargetKey(target);
    setSelectedWorkbenchTargets((current) => current.filter((item) => workbenchTargetKey(item) !== key));
  }, []);
  const handleMountWorkbenchFolder = useCallback(() => {
    if (scope !== 'workbench' || !isTauriRuntime() || pickingWorkbenchFolderRef.current) return;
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
      .finally(() => {
        pickingWorkbenchFolderRef.current = false;
      });
  }, [agentTurnActive, controller.newSession, controller.settingsBusy, scope, session, sessionFrozenWorkbenchRoot, t]);
  const handleWorkbenchSubmitGesture = useCallback((gesture: 'keyboard' | 'primary', accelerated: boolean) => {
    if (scope === 'workbench' && selectedWorkbenchTargets.length > 0) {
      const mentions = selectedWorkbenchTargets.map((target) => (
        formatWorkbenchTargetMention(
          target,
          t(target.kind === 'terminal' ? 'ai.workbench.targets.terminalKind' : 'ai.workbench.targets.hostKind'),
        )
      )).join(' ');
      const decoded = decodeDocumentMessage(controller.composer.draft);
      const nextText = decoded.text.trim() ? `${mentions}\n${decoded.text}` : mentions;
      try {
        const encoded = encodeDocumentMessage(nextText, decoded.documents, true, decoded.skills);
        controller.setDraft(encoded);
        setSelectedWorkbenchTargets([]);
      } catch (error) {
        showError(t(documentErrorKey(error)));
        return;
      }
    }
    controller.submit(gesture, accelerated);
  }, [controller.composer.draft, controller.setDraft, controller.submit, scope, selectedWorkbenchTargets, showError, t]);
  const workbenchFolderDisabled = agentTurnActive || controller.settingsBusy;
  const canMountWorkbenchFolder = scope === 'workbench' && !(session && sessionFrozenWorkbenchRoot) && isTauriRuntime();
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
  const headerActions = focusMode && !terminalOpen ? <FocusControls /> : undefined;
  const canOpenSandboxTerminal = scope === 'terminal'
    && !focusMode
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
      headerSessionActions={sandboxSyncAction}
      headerActions={headerActions}
      headerBadge={session?.header.target ? (
        <SandboxStatusBadge
          sessionId={session.header.sessionId}
          target={session.header.target}
          boundSandbox={boundSandbox}
          onOpenSandboxTerminal={handleOpenSandboxTerminal}
          openSandboxTerminalDisabled={openSandboxTerminalDisabled}
        />
      ) : undefined}
      headerContextControl={scope === 'workbench' ? (
        <WorkbenchFolderMenu
          variant="header"
          frozenRoot={sessionFrozenWorkbenchRoot}
          hasActiveSession={Boolean(session)}
          disabled={workbenchFolderDisabled}
          onStartWithFolder={() => controller.newSession()}
        />
      ) : undefined}
      askModeControl={scope === 'workbench' && !workbenchWorkspaceActive ? (
        <WorkbenchFolderMenu
          variant="composer"
          frozenRoot={sessionFrozenWorkbenchRoot}
          hasActiveSession={Boolean(session)}
          disabled={workbenchFolderDisabled}
          onStartWithFolder={() => controller.newSession()}
        />
      ) : undefined}
      targetChips={scope === 'workbench' && selectedWorkbenchTargets.length > 0 ? (
        <WorkbenchTargetChips
          targets={selectedWorkbenchTargets}
          disabled={agentTurnActive || controller.settingsBusy}
          onRemove={handleRemoveWorkbenchTarget}
        />
      ) : undefined}
      workbenchTargets={scope === 'workbench' ? workbenchTargets : undefined}
      onSelectTarget={scope === 'workbench' ? handleSelectWorkbenchTarget : undefined}
      onMountFolder={canMountWorkbenchFolder ? handleMountWorkbenchFolder : undefined}
      mode={scope === 'workbench' && !workbenchWorkspaceActive ? 'ask' : 'agent'}
      workbenchFolderName={workbenchFolderName}
      workspaceBar={scope === 'workbench' ? (
        <WorkbenchOrchestratedSessionsBar nodes={controller.view?.nodes ?? []} />
      ) : undefined}
      view={controller.view}
      contextWindow={activeModel?.contextWindow}
      maxOutputTokens={activeModel?.maxOutputTokens}
      requestOutputTokens={activeModel?.requestOutputTokens}
      restoringSession={controller.restoringSession}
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
        : workbenchWorkspaceActive
          ? (
              <AgentPermissionSelector
                sessionId={WORKBENCH_AI_TARGET_ID}
                variant="composer"
                disabled={runtimeSettingsLocked}
                mode={controller.selectedPermission}
                localDirectSandboxEnabled={controller.localSandbox && sandboxEnabled}
                nonTerminalTarget={{
                  identity: `${WORKBENCH_AI_TARGET_ID}:${effectiveWorkbenchRoot ?? ''}`,
                  label: workbenchFolderName
                    ? `${t('ai.workbench.workspaceTitle')} (${workbenchFolderName})`
                    : t('ai.workbench.workspaceTitle'),
                  sandboxed: controller.localSandbox,
                }}
                onModeChange={controller.selectPermission}
              />
          )
          : undefined}
      executionSurfaceControl={!focusMode && scope === 'terminal' && activeTerminalId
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
                  ? <ShieldOffIcon data-icon="inline-start" className="text-muted-foreground" strokeWidth={1.75} />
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
          && (!controller.readOnlySession || (focusMode && controller.historicalContinuationAvailable))
          ? (
              <RemoteHostSecurityNotice
                security={remoteHostSecurity}
                disabled={executionSurfaceLocked}
              />
            )
          : undefined}
        {focusMode && activeTerminalStatus !== 'connected' ? <FocusNoTarget /> : scope === 'terminal' && activeTerminalStatus === 'connected' && noticeState !== null
        && !(controller.sandboxVisiblePty && !activeSandboxAgentId)
        && !(terminalNeedsRecovery && terminalRecovery)
        && (controller.selectedExecutionSurface === 'boundTerminal' || controller.glibcMismatch || controller.windowsPowerShell7Fallback)
        && (!controller.readOnlySession || (focusMode && controller.historicalContinuationAvailable))
        ? <AgentTerminalBusyNotice
            key={JSON.stringify([activeTerminalId, terminalSessionId, terminalGeneration])}
            context={controller.submissionContext}
            disabled={executionSurfaceLocked}
            state={noticeState}
            nativeStartupTimedOut={nativeStartupTimedOut}
            integrationReason={activeTerminalIntegrationReason}
            glibcMismatch={controller.glibcMismatch}
            windowsPowerShell7Fallback={controller.windowsPowerShell7Fallback}
            focusMode={focusMode}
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
            onSwitchDirect={focusMode || controller.selectedExecutionSurface === 'direct' || switchDirectBlockedByGate
              ? undefined : () => controller.selectExecutionSurface('direct', { persistDefault: false })} />
        : undefined}
      </>}
      onDraftChange={controller.setDraft}
      onSubmit={controller.submitPrompt}
      onSubmitGesture={scope === 'workbench' ? handleWorkbenchSubmitGesture : controller.submit}
      onStop={controller.stop}
      onContinueOnReconnectedTerminal={controller.continueOnReconnectedTerminal ?? undefined}
      onContinueInDirect={controller.continueReconnectedInDirect ?? undefined}
      terminalReconnectBusy={controller.terminalReconnectBusy}
      onReconnectTerminal={scope === 'terminal' && activeTerminalId
        && (terminalRecovery || controller.agentUnavailableAction === 'reconnect')
        ? handleReconnectTerminal : undefined}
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
