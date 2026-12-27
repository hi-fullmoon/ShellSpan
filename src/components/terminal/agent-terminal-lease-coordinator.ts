import { flushSync } from 'react-dom';
import { useTerminalStore, type TerminalWorkspace } from '@/stores/terminalStore';
import { useAppStore } from '@/stores/appStore';
import { isAgentWorkspaceTerminalVisible, useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import {
  invokeGetAgentRuntimeSession,
  invokeAgentTerminalLeaseReady,
  invokeGetTerminalBrokerSnapshot,
  invokeInterruptAgentRuntime,
  invokeTakeoverAgentTerminal,
} from '@/lib/ipc/tauri';
import { createLogger } from '@/lib/logger';
import { findManagedSandboxTerminal } from '@/lib/terminal/sandbox-terminal';
import { terminalRegistry, type TerminalController } from './registry/terminal-registry';
import { agentTerminalLeaseState, type AgentTerminalLeaseView } from './agent-terminal-lease-state';
import { agentTerminalCommandMeta } from './agent-terminal-command-meta';
import {
  isAgentWorkspaceProjectSessionId,
  isAgentWorkspaceTerminalSessionId,
  isTerminalAgentSessionId,
} from '@/lib/ai/session-ownership';
import type { AgentSessionEvent, AgentTerminalLeaseEvent, LiveTerminalManualHandoff, TerminalManualHandoff } from '@/types/agent-session';
import type { ClosedEvent } from '@/types';

const logger = createLogger('agent-terminal-lease');
export const TAKEOVER_CONFIRMATION_TIMEOUT_MS = 5_000;
const INPUT_BLOCKED_DISMISS_MS = 2_500;

function rootWorkspace(sessionId: string): TerminalWorkspace | undefined {
  if (isAgentWorkspaceTerminalSessionId(sessionId) || isAgentWorkspaceProjectSessionId(sessionId)) return 'agentWorkspace';
  if (isTerminalAgentSessionId(sessionId)) return 'terminal';
  return undefined;
}

export async function refreshTerminalIntegrationState(sessionId: string): Promise<void> {
  try {
    const snapshot = await invokeGetTerminalBrokerSnapshot(sessionId);
    const integrated = snapshot.session;
    if (!integrated) return;
    const remoteRolloutMissing = integrated.transportKind === 'sshPty'
      && !snapshot.remoteBoundTerminalRollout.enabled;
    const executionRolloutMissing = !snapshot.terminalExecuteRollout.enabled
      || remoteRolloutMissing;
    useTerminalStore.getState().setIntegrationState({
      sessionId,
      inputObservation: integrated.inputObservation,
      terminalSessionId: integrated.terminalSessionId,
      terminalGeneration: integrated.terminalGeneration,
      integrationStateRevision: integrated.integrationStateRevision,
      state: integrated.integrationState === 'ready' && executionRolloutMissing
        ? 'unavailable'
        : integrated.integrationState === 'degraded'
          ? 'unavailable'
          : integrated.integrationState,
      promptReady: integrated.promptReady,
      promptReadyRevision: integrated.promptReadyRevision,
      currentDirectory: integrated.currentDirectory,
      shell: integrated.integrationShell,
      reason: integrated.integrationState === 'ready' && executionRolloutMissing
        ? remoteRolloutMissing ? 'remoteBoundTerminalDisabled' : 'terminalExecuteDisabled'
        : integrated.integrationReason,
    });
    const current = useTerminalStore.getState().sessions.find((session) => session.sessionId === sessionId);
    if (integrated.inputObservation && current?.terminalSessionId === integrated.terminalSessionId
      && current.terminalGeneration === integrated.terminalGeneration) {
      agentTerminalLeaseState.observe(sessionId, integrated.terminalSessionId, integrated.terminalGeneration, integrated.inputObservation);
    }
  } catch (error) {
    logger.warn(`Failed to read terminal integration state ${sessionId}`, error);
  }
}

function isManagedSandboxTerminalOf(sessionId: string, agentSessionId: string): boolean {
  return findManagedSandboxTerminal(agentSessionId)?.sessionId === sessionId;
}

interface ActiveLeaseResources {
  readonly lease: AgentTerminalLeaseEvent & { state: 'acquired' };
  readonly controller?: TerminalController;
  releaseInput?: () => void;
  removeLifecycle?: () => void;
}

interface PendingTurnStop {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly focusTerminal: () => void;
}

export interface AgentTerminalLeaseCoordinator {
  handle(lease: AgentTerminalLeaseEvent): Promise<void>;
  handleSession(event: AgentSessionEvent): void;
  handleTerminalClosed(event: ClosedEvent): void;
  restoreLiveManualHandoffs(handoffs: readonly LiveTerminalManualHandoff[]): void;
  dispose(): void;
}

export function createAgentTerminalLeaseCoordinator(): AgentTerminalLeaseCoordinator {
  let disposed = false;
  const activeLeases = new Map<string, ActiveLeaseResources>();
  const retainedInputs = new Map<string, {
    sessionId: string;
    controller: TerminalController;
    release?: () => void;
    removeLifecycle: () => void;
  }>();
  const turnSurfaces = new Map<string, { sessionId: string; operationId: string; turnId?: string }>();
  const frozenTurnTargets = new Map<string, {
    readonly sessionId: string;
    readonly taskId: string;
    readonly turnId: string;
    readonly acquiredAtUnixMs: number;
    readonly workspace?: TerminalWorkspace;
    readonly rootAgentSessionId: string;
  }>();
  const suspendedTurnViews = new Map<string, AgentTerminalLeaseView>();
  const currentTurns = new Map<string, string>();
  const closedTransports = new Set<string>();
  const lastTurnEventSeq = new Map<string, number>();
  const waitingForUserAction = new Set<string>();
  const pendingTurnBindings = new Map<string, Promise<void>>();
  const workspaceOwners = new Map<string, TerminalWorkspace>();
  const rootSessionOwners = new Map<string, string>();
  const fencedTurns = new Map<string, string | undefined>();
  const pendingTurnStops = new Map<string, PendingTurnStop>();
  const releasedOperations = new Set<string>();
  const MAX_RELEASED_OPERATION_TOMBSTONES = 256;
  const MAX_CLOSED_TRANSPORTS = 512;
  const MAX_TRACKED_TURN_SEQS = 512;

  const rememberClosedTransport = (sessionId: string): void => {
    closedTransports.delete(sessionId);
    closedTransports.add(sessionId);
    if (closedTransports.size > MAX_CLOSED_TRANSPORTS) {
      const oldest = closedTransports.values().next().value;
      if (oldest !== undefined) closedTransports.delete(oldest);
    }
  };
  const recordTurnEventSeq = (sessionId: string, seq: number): void => {
    const nextSeq = Math.max(seq, lastTurnEventSeq.get(sessionId) ?? -1);
    lastTurnEventSeq.delete(sessionId);
    lastTurnEventSeq.set(sessionId, nextSeq);
    if (lastTurnEventSeq.size > MAX_TRACKED_TURN_SEQS) {
      const oldest = lastTurnEventSeq.keys().next().value;
      if (oldest !== undefined) lastTurnEventSeq.delete(oldest);
    }
  };

  const operationKey = (sessionId: string, operationId: string): string => `${sessionId}\0${operationId}`;
  const markOperationReleased = (sessionId: string, operationId: string): void => {
    const key = operationKey(sessionId, operationId);
    releasedOperations.delete(key);
    releasedOperations.add(key);
    if (releasedOperations.size > MAX_RELEASED_OPERATION_TOMBSTONES) {
      const oldest = releasedOperations.values().next().value;
      if (oldest !== undefined) releasedOperations.delete(oldest);
    }
  };

  const runsBehindAgentWorkspace = (agentSessionId: string): boolean => {
    const agentWorkspace = useAgentWorkspaceStore.getState();
    if (!agentWorkspace.enabled) return false;
    const owner = workspaceOwners.get(agentSessionId) ?? rootWorkspace(agentSessionId);
    if (owner === 'terminal') return true;
    // Inside Agent Workspace, a terminal lease must not pop open the terminal pane
    // while working in the Project lane or switch tabs behind another session.
    if (agentWorkspace.activeLane !== 'terminal') return true;
    const rootId = rootSessionOwners.get(agentSessionId) ?? agentSessionId;
    if (agentWorkspace.conversationSessionId && agentWorkspace.conversationSessionId !== rootId) {
      return true;
    }
    return false;
  };

  const releaseResources = (active: ActiveLeaseResources, focus: boolean): boolean => {
    const { lease, controller } = active;
    const current = activeLeases.get(lease.sessionId);
    if (current?.lease.operationId !== lease.operationId) return false;
    activeLeases.delete(lease.sessionId);
    active.removeLifecycle?.();
    active.releaseInput?.();
    if (
      focus
      && !runsBehindAgentWorkspace(lease.agentSessionId)
      && controller
      && terminalRegistry.get(lease.sessionId) === controller
      && controller.sessionId === lease.sessionId
    ) {
      controller.focus();
    }
    return true;
  };

  const inputBlockedTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearInputBlockedTimer = (sessionId: string): void => {
    const timer = inputBlockedTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      inputBlockedTimers.delete(sessionId);
    }
  };

  const suppressTerminalInput = (
    agentSessionId: string,
    sessionId: string,
    controller: TerminalController,
  ): (() => void) => controller.suppressUserInput(() => {
    const current = agentTerminalLeaseState.get(sessionId);
    if (current?.agentSessionId === agentSessionId) {
      agentTerminalLeaseState.update(sessionId, current.operationId, (view) => ({
        ...view,
        inputBlocked: true,
      }));
      clearInputBlockedTimer(sessionId);
      const operationId = current.operationId;
      inputBlockedTimers.set(sessionId, setTimeout(() => {
        inputBlockedTimers.delete(sessionId);
        const latest = agentTerminalLeaseState.get(sessionId);
        if (latest?.agentSessionId === agentSessionId && latest.operationId === operationId && latest.inputBlocked) {
          agentTerminalLeaseState.update(sessionId, operationId, (view) => ({
            ...view,
            inputBlocked: false,
          }));
        }
      }, INPUT_BLOCKED_DISMISS_MS));
    }
  }, () => !useTerminalStore.getState().sessions.find((session) => session.sessionId === sessionId)?.foregroundHandoffActive);

  const releaseRetainedInput = (agentSessionId: string): void => {
    const retained = retainedInputs.get(agentSessionId);
    retained?.release?.();
    retained?.removeLifecycle();
    retainedInputs.delete(agentSessionId);
  };

  const retainTurnInput = (agentSessionId: string, sessionId: string, controller: TerminalController, suppress = true): void => {
    releaseRetainedInput(agentSessionId);
    retainedInputs.set(agentSessionId, {
      sessionId,
      controller,
      release: suppress ? suppressTerminalInput(agentSessionId, sessionId, controller) : undefined,
      removeLifecycle: controller.subscribeLifecycle((lifecycle) => {
        if (lifecycle.type === 'rebound' || lifecycle.type === 'disposed') clearTurn(agentSessionId);
      }),
    });
  };

  const clearTurn = (agentSessionId: string): void => {
    waitingForUserAction.delete(agentSessionId);
    frozenTurnTargets.delete(agentSessionId);
    workspaceOwners.delete(agentSessionId);
    rootSessionOwners.delete(agentSessionId);
    const pendingStop = pendingTurnStops.get(agentSessionId);
    if (pendingStop) clearTimeout(pendingStop.timer);
    pendingTurnStops.delete(agentSessionId);
    const surface = turnSurfaces.get(agentSessionId);
    if (surface) {
      const active = activeLeases.get(surface.sessionId);
      if (active?.lease.agentSessionId === agentSessionId) releaseResources(active, false);
      agentTerminalLeaseState.clear(surface.sessionId, surface.operationId);
      turnSurfaces.delete(agentSessionId);
    }
    releaseRetainedInput(agentSessionId);
    suspendedTurnViews.delete(agentSessionId);
    if (disposed || !surface || agentTerminalLeaseState.get(surface.sessionId)) return;
    for (const view of [...suspendedTurnViews.values()].reverse()) {
      const owner = turnSurfaces.get(view.agentSessionId);
      const retained = retainedInputs.get(view.agentSessionId);
      const liveController = terminalRegistry.get(view.sessionId);
      if (view.sessionId !== surface.sessionId
        || owner?.sessionId !== view.sessionId || owner.operationId !== view.operationId
        || !currentTurns.has(view.agentSessionId) || fencedTurns.has(view.agentSessionId)
        || !retained || liveController !== retained.controller) continue;
      suspendedTurnViews.delete(view.agentSessionId);
      if (!retained.release && !waitingForUserAction.has(view.agentSessionId) && liveController) {
        retainTurnInput(view.agentSessionId, view.sessionId, liveController, true);
      }
      agentTerminalLeaseState.set(view);
      break;
    }
  };

  const cleanup = (active: ActiveLeaseResources, focus: boolean, keepForTurn = false): void => {
    if (activeLeases.get(active.lease.sessionId)?.lease.operationId !== active.lease.operationId) return;
    if (keepForTurn && active.releaseInput && active.controller) {
      releaseRetainedInput(active.lease.agentSessionId);
      retainedInputs.set(active.lease.agentSessionId, {
        sessionId: active.lease.sessionId,
        controller: active.controller,
        release: active.releaseInput,
        removeLifecycle: active.controller.subscribeLifecycle((lifecycle) => {
          if (lifecycle.type === 'rebound' || lifecycle.type === 'disposed') {
            clearTurn(active.lease.agentSessionId);
          }
        }),
      });
      active.releaseInput = undefined;
    }
    if (!releaseResources(active, focus)) return;
    const { lease } = active;
    if (keepForTurn) {
      agentTerminalLeaseState.update(lease.sessionId, lease.operationId, (current) => ({
        ...current,
        terminalOwned: false,
        inputBlocked: false,
        takeoverRequested: false,
        takeoverFailed: false,
      }));
      return;
    }
    releaseRetainedInput(lease.agentSessionId);
    agentTerminalLeaseState.clear(lease.sessionId, lease.operationId);
    const pendingStop = pendingTurnStops.get(lease.agentSessionId);
    if (pendingStop) clearTimeout(pendingStop.timer);
    pendingTurnStops.delete(lease.agentSessionId);
    if (turnSurfaces.get(lease.agentSessionId)?.operationId === lease.operationId) {
      turnSurfaces.delete(lease.agentSessionId);
    }
  };

  const updateManualInput = (agentSessionId: string, waiting: boolean, focus = true): void => {
    if (waiting) waitingForUserAction.add(agentSessionId);
    else waitingForUserAction.delete(agentSessionId);
    const surface = turnSurfaces.get(agentSessionId);
    if (!surface) {
      if (waiting) {
        const frozen = frozenTurnTargets.get(agentSessionId);
        if (frozen) {
          bindTurnSurface({
            sessionId: frozen.sessionId,
            agentSessionId,
            taskId: frozen.taskId,
            turnId: frozen.turnId,
            acquiredAtUnixMs: frozen.acquiredAtUnixMs,
          }, frozen.workspace, focus, frozen.rootAgentSessionId);
        }
      }
      return;
    }
    const { sessionId } = surface;
    const controller = terminalRegistry.get(sessionId);
    if (waiting) {
      // A released native operation can still have a queued frontend release event.
      const active = activeLeases.get(sessionId);
      if (active) cleanup(active, false, true);
      for (const [owner, retained] of retainedInputs) {
        if (retained.sessionId !== sessionId) continue;
        if (owner !== agentSessionId && suspendedTurnViews.has(owner)) {
          retained.release?.();
          retained.release = undefined;
        } else {
          releaseRetainedInput(owner);
        }
      }
      if (controller) retainTurnInput(agentSessionId, sessionId, controller, false);
      const displayed = agentTerminalLeaseState.get(sessionId);
      const view = displayed?.agentSessionId === agentSessionId
        ? displayed
        : suspendedTurnViews.get(agentSessionId);
      if (view) {
        suspendedTurnViews.delete(agentSessionId);
        agentTerminalLeaseState.set({ ...view, terminalOwned: false, inputBlocked: false, waitingForUserAction: true });
      }
      if (focus && !runsBehindAgentWorkspace(agentSessionId) && useAppStore.getState().activeSection === 'terminal'
        && useTerminalStore.getState().activeSessionId === sessionId) controller?.focus();
    } else {
      if (controller) retainTurnInput(agentSessionId, sessionId, controller);
      agentTerminalLeaseState.update(sessionId, surface.operationId, (view) => ({
        ...view,
        waitingForUserAction: false,
      }));
    }
  };

  const bindTurnSurface = (
    binding: Omit<TerminalManualHandoff, 'throughSeq'>,
    workspace: TerminalWorkspace | undefined,
    focus = true,
    rootAgentSessionId?: string,
  ): void => {
    const { sessionId, agentSessionId, taskId, turnId, acquiredAtUnixMs } = binding;
    if (turnSurfaces.has(agentSessionId)) return;
    if (workspace) workspaceOwners.set(agentSessionId, workspace);
    const resolvedRoot = rootAgentSessionId ?? rootSessionOwners.get(agentSessionId) ?? agentSessionId;
    rootSessionOwners.set(agentSessionId, resolvedRoot);
    const operationId = `turn:${turnId}`;
    // Preserve the frozen target even when another Agent is visible.
    turnSurfaces.set(agentSessionId, { sessionId, operationId, turnId });
    const existingOwner = agentTerminalLeaseState.get(sessionId);
    const view: AgentTerminalLeaseView = {
      sessionId, agentSessionId, rootAgentSessionId: resolvedRoot, workspace, taskId, operationId, acquiredAtUnixMs,
      state: 'acquired',
      terminalOwned: false,
      waitingForUserAction: waitingForUserAction.has(agentSessionId),
      inputBlocked: false,
      takeoverRequested: false,
      takeoverFailed: false,
      requestTakeover: () => requestTakeover(sessionId, operationId),
    };
    if (existingOwner && existingOwner.agentSessionId !== agentSessionId) {
      suspendedTurnViews.set(agentSessionId, view);
    } else {
      const controller = terminalRegistry.get(sessionId);
      if (controller && !view.waitingForUserAction) retainTurnInput(agentSessionId, sessionId, controller);
      agentTerminalLeaseState.set(view);
    }
    if (view.waitingForUserAction) updateManualInput(agentSessionId, true, focus);
  };

  const requestTakeover = (sessionId: string, operationId: string): void => {
    const view = agentTerminalLeaseState.get(sessionId);
    if (
      view?.operationId !== operationId
      || view.waitingForUserAction
      || view.takeoverRequested
      || pendingTurnStops.has(view.agentSessionId)
    ) return;
    const agentSessionId = view.agentSessionId;
    const controller = terminalRegistry.get(sessionId);
    const workspace = useTerminalStore.getState().workspace;
    const focusTerminal = (): void => {
      const store = useTerminalStore.getState();
      const agentWorkspaceState = useAgentWorkspaceStore.getState();
      if (!controller?.terminal.textarea?.isConnected || controller.sessionId !== sessionId
        || terminalRegistry.get(sessionId) !== controller || store.workspace !== workspace
        || useAppStore.getState().activeSection !== 'terminal' || !isAgentWorkspaceTerminalVisible(agentWorkspaceState)
        || agentTerminalLeaseState.blocksUserInput(sessionId)) return;
      store.setActiveSession(sessionId);
      controller.focus();
    };
    agentTerminalLeaseState.update(sessionId, operationId, (current) => ({
      ...current,
      takeoverRequested: true,
      takeoverFailed: false,
    }));
    const markTakeoverFailed = (): void => {
      const current = agentTerminalLeaseState.get(sessionId);
      if (current?.agentSessionId !== agentSessionId) return;
      agentTerminalLeaseState.update(sessionId, current.operationId, (activeView) => ({
        ...activeView,
        takeoverRequested: false,
        takeoverFailed: true,
      }));
    };
    let pendingStop: PendingTurnStop;
    const timer = setTimeout(() => {
      if (pendingTurnStops.get(agentSessionId) !== pendingStop) return;
      pendingTurnStops.delete(agentSessionId);
      markTakeoverFailed();
      logger.warn(`Timed out waiting for Agent turn cancellation ${agentSessionId}`);
    }, TAKEOVER_CONFIRMATION_TIMEOUT_MS);
    pendingStop = { timer, focusTerminal };
    pendingTurnStops.set(agentSessionId, pendingStop);
    const completeTakeover = (): void => {
      fencedTurns.set(agentSessionId, currentTurns.get(agentSessionId));
      clearTurn(agentSessionId);
      focusTerminal();
    };
    void (async () => {
      let backendFenced = false;
      try {
        backendFenced = await invokeTakeoverAgentTerminal({
          sessionId,
          agentSessionId,
          operationId,
        });
      } catch (error) {
        logger.warn(`Terminal takeover failed ${operationId}`, error);
      }
      if (pendingTurnStops.get(agentSessionId) !== pendingStop) return;

      if (backendFenced) {
        completeTakeover();
        void invokeInterruptAgentRuntime({ sessionId: agentSessionId }).catch((error) => {
          logger.warn(`Failed to stop taken-over Agent turn ${agentSessionId}`, error);
        });
        return;
      }

      try {
        await invokeInterruptAgentRuntime({ sessionId: agentSessionId });
        if (pendingTurnStops.get(agentSessionId) !== pendingStop) return;
        completeTakeover();
      } catch (error) {
        if (pendingTurnStops.get(agentSessionId) !== pendingStop) return;
        clearTimeout(pendingStop.timer);
        pendingTurnStops.delete(agentSessionId);
        markTakeoverFailed();
        logger.warn(`Failed to cancel Agent turn ${agentSessionId}`, error);
      }
    })();
  };

  const restoreManualHandoff = (handoff: TerminalManualHandoff): boolean => {
    const { agentSessionId, sessionId, turnId, throughSeq } = handoff;
    const previousTurn = currentTurns.get(agentSessionId);
    const previousSurface = turnSurfaces.get(agentSessionId);
    const previousTarget = frozenTurnTargets.get(agentSessionId);
    if (disposed || fencedTurns.has(agentSessionId) || activeLeases.has(sessionId)
      || (lastTurnEventSeq.get(agentSessionId) ?? -1) > throughSeq
      || (previousTurn && previousTurn !== turnId)
      || (previousSurface && previousSurface.sessionId !== sessionId)
      || (previousTarget && previousTarget.sessionId !== sessionId)) return false;
    currentTurns.set(agentSessionId, turnId);
    if (previousSurface) {
      if (!waitingForUserAction.has(agentSessionId)) updateManualInput(agentSessionId, true, false);
    } else {
      waitingForUserAction.add(agentSessionId);
      const resolvedRoot = rootSessionOwners.get(agentSessionId);
      const resolvedWorkspace = workspaceOwners.get(agentSessionId)
        ?? (resolvedRoot ? (workspaceOwners.get(resolvedRoot) ?? rootWorkspace(resolvedRoot)) : undefined)
        ?? rootWorkspace(agentSessionId);
      bindTurnSurface(handoff, resolvedWorkspace, false, resolvedRoot);
    }
    return true;
  };

  const unsubscribeRegistry = terminalRegistry.subscribe(() => {
    if (disposed) return;
    for (const [agentSessionId, surface] of turnSurfaces) {
      if (activeLeases.get(surface.sessionId)?.lease.agentSessionId === agentSessionId) continue;
      const controller = terminalRegistry.get(surface.sessionId);
      if (!controller || retainedInputs.get(agentSessionId)?.controller === controller) continue;
      const waitingOnSession = waitingForUserAction.has(agentSessionId)
        || [...waitingForUserAction].some((owner) => turnSurfaces.get(owner)?.sessionId === surface.sessionId);
      const suspended = suspendedTurnViews.has(agentSessionId);
      retainTurnInput(agentSessionId, surface.sessionId, controller, !waitingOnSession && !suspended);
    }
  });

  return {
    restoreLiveManualHandoffs(handoffs) {
      const store = useTerminalStore.getState();
      const activeSessionId = store.activeSessionId;
      for (const { handoff, terminal, profileId } of handoffs) {
        const { sessionId } = terminal;
        const previous = useTerminalStore.getState().sessions.find((session) => session.sessionId === sessionId);
        if (closedTransports.has(sessionId) || previous?.closed || sessionId !== handoff.sessionId
          || !terminal.terminalSessionId || terminal.terminalGeneration === undefined
          || (previous?.terminalSessionId && (previous.terminalSessionId !== terminal.terminalSessionId
            || previous.terminalGeneration !== terminal.terminalGeneration))
          || !restoreManualHandoff(handoff)) continue;
        if (!previous) store.addSession(terminal, profileId ?? undefined);
        if (previous?.status !== 'connected' && !previous?.restoreDisplay) {
          useTerminalStore.setState(({ sessions }) => ({
            sessions: sessions.map(session => session.sessionId !== sessionId ? session : {
              ...session,
              status: 'connecting',
              statusMessage: undefined,
              restoreDisplay: true,
              terminalSessionId: terminal.terminalSessionId,
              terminalGeneration: terminal.terminalGeneration,
              ptyInfo: terminal.ptyInfo,
            }),
          }));
        }
      }
      if (activeSessionId && useTerminalStore.getState().activeSessionId !== activeSessionId) {
        store.setActiveSession(activeSessionId);
      }
    },

    handleTerminalClosed(event) {
      if (disposed) return;
      // Transport session IDs are single-use, including on reconnect.
      rememberClosedTransport(event.sessionId);
      useTerminalStore.getState().setClosed(event.sessionId, event);
      for (const [owner, surface] of turnSurfaces) {
        if (surface.sessionId === event.sessionId) clearTurn(owner);
      }
      for (const [owner, target] of frozenTurnTargets) {
        if (target.sessionId === event.sessionId) clearTurn(owner);
      }
    },

    async handle(lease) {
      if (disposed) return;
      if (lease.state === 'activity') {
        agentTerminalLeaseState.update(lease.sessionId, lease.operationId, (current) => (
          current.terminalOwned && current.agentSessionId === lease.agentSessionId && !current.backendObservation
            ? { ...current, commandPhase: lease.commandPhase }
            : current
        ));
        await refreshTerminalIntegrationState(lease.sessionId);
        return;
      }
      if (lease.state === 'acquired') {
        if (releasedOperations.has(operationKey(lease.sessionId, lease.operationId))) return;
        await pendingTurnBindings.get(lease.agentSessionId);
        if (disposed || releasedOperations.has(operationKey(lease.sessionId, lease.operationId))) return;
      }
      if (lease.state === 'released' && lease.reason === 'handedOff') {
        markOperationReleased(lease.sessionId, lease.operationId);
        clearInputBlockedTimer(lease.sessionId);
        const pendingStop = pendingTurnStops.get(lease.agentSessionId);
        const active = activeLeases.get(lease.sessionId);
        if (pendingStop) {
          fencedTurns.set(lease.agentSessionId, currentTurns.get(lease.agentSessionId));
        }
        if (active?.lease.operationId === lease.operationId) {
          cleanup(active, true);
          clearTurn(lease.agentSessionId);
        } else {
          clearTurn(lease.agentSessionId);
        }
        if (pendingStop) {
          pendingStop.focusTerminal();
          void invokeInterruptAgentRuntime({ sessionId: lease.agentSessionId }).catch((error) => {
            logger.warn(`Failed to stop taken-over Agent turn ${lease.agentSessionId}`, error);
          });
        }
        await refreshTerminalIntegrationState(lease.sessionId);
        return;
      }
      if (fencedTurns.has(lease.agentSessionId)) {
        if (lease.state === 'acquired') {
          try {
            await invokeAgentTerminalLeaseReady({
              sessionId: lease.sessionId,
              agentSessionId: lease.agentSessionId,
              operationId: lease.operationId,
              terminalConnected: false,
              outputListenerReady: false,
              hasPendingUserInput: false,
              hasUnverifiedUserSubmission: false,
              hasCredentialPrompt: false,
            });
          } catch (error) {
            logger.warn(`Failed to reject fenced Agent terminal lease ${lease.operationId}`, error);
          }
        }
        return;
      }
      if (lease.state === 'released' && lease.reason === 'takenOver') {
        markOperationReleased(lease.sessionId, lease.operationId);
        clearInputBlockedTimer(lease.sessionId);
        const pendingStop = pendingTurnStops.get(lease.agentSessionId);
        fencedTurns.set(lease.agentSessionId, currentTurns.get(lease.agentSessionId));
        clearTurn(lease.agentSessionId);
        pendingStop?.focusTerminal();
        void invokeInterruptAgentRuntime({ sessionId: lease.agentSessionId }).catch((error) => {
          logger.warn(`Failed to stop taken-over Agent turn ${lease.agentSessionId}`, error);
        });
        return;
      }
      if (lease.state === 'released') {
        markOperationReleased(lease.sessionId, lease.operationId);
        clearInputBlockedTimer(lease.sessionId);
        const active = activeLeases.get(lease.sessionId);
        if (active?.lease.operationId === lease.operationId) {
          // A command ending does not end the Agent turn. Keep the same input
          // suppression until TurnEnd (or an explicit confirmed takeover).
          cleanup(active, false, true);
        }
        return;
      }

      const frozenSurface = turnSurfaces.get(lease.agentSessionId);
      const frozenTarget = frozenTurnTargets.get(lease.agentSessionId);
      const expectedSessionId = frozenSurface?.sessionId ?? frozenTarget?.sessionId;
      // The backend only routes a sandbox Agent to its own managed PTY. A restart
      // replaces that PTY mid-turn, so the frozen surface follows the lease.
      const leaseInOwnSandbox = isManagedSandboxTerminalOf(lease.sessionId, lease.agentSessionId);
      if (
        currentTurns.has(lease.agentSessionId)
        && (!expectedSessionId || expectedSessionId !== lease.sessionId)
        && !leaseInOwnSandbox
      ) {
        try {
          await invokeAgentTerminalLeaseReady({
            sessionId: lease.sessionId,
            agentSessionId: lease.agentSessionId,
            operationId: lease.operationId,
            terminalConnected: false,
            outputListenerReady: false,
            hasPendingUserInput: false,
            hasUnverifiedUserSubmission: false,
            hasCredentialPrompt: false,
          });
        } catch (error) {
          logger.warn(`Failed to reject lease outside the frozen terminal ${lease.operationId}`, error);
        }
        return;
      }

      const previous = activeLeases.get(lease.sessionId);
      if (previous?.lease.operationId === lease.operationId) return;
      const controller = terminalRegistry.get(lease.sessionId);
      let inheritedInput: (() => void) | undefined;
      if (previous?.lease.agentSessionId === lease.agentSessionId && previous.controller === controller) {
        inheritedInput = previous.releaseInput;
        previous.releaseInput = undefined;
      }
      if (previous) releaseResources(previous, false);

      const acquiredLease = { ...lease, state: 'acquired' as const };
      waitingForUserAction.delete(lease.agentSessionId);
      const retained = retainedInputs.get(lease.agentSessionId);
      if (retained) {
        retainedInputs.delete(lease.agentSessionId);
        retained.removeLifecycle();
        if (retained.sessionId === lease.sessionId && retained.controller === controller) {
          if (inheritedInput) {
            retained.release?.();
          } else {
            inheritedInput = retained.release;
          }
        } else {
          retained.release?.();
        }
      }
      const previousView = agentTerminalLeaseState.get(lease.sessionId);
      const delegatedInput = previousView && retainedInputs.get(previousView.agentSessionId);
      const preserveDelegatedView = previousView?.agentSessionId !== lease.agentSessionId
        && !!previousView && currentTurns.has(previousView.agentSessionId)
        && turnSurfaces.get(previousView.agentSessionId)?.operationId === previousView.operationId
        && delegatedInput?.sessionId === lease.sessionId && delegatedInput.controller === controller;
      let delegatedRoot = previousView && previousView.agentSessionId !== lease.agentSessionId
        && currentTurns.has(previousView.agentSessionId)
        && turnSurfaces.get(previousView.agentSessionId)?.operationId === previousView.operationId
        ? (previousView.rootAgentSessionId ?? previousView.agentSessionId)
        : undefined;
      if (!delegatedRoot) {
        for (const [owner, target] of frozenTurnTargets) {
          if (owner !== lease.agentSessionId && target.sessionId === lease.sessionId && currentTurns.has(owner)) {
            delegatedRoot = target.rootAgentSessionId;
            break;
          }
        }
      }
      suspendedTurnViews.delete(lease.agentSessionId);
      if (delegatedRoot && previousView) {
        suspendedTurnViews.set(previousView.agentSessionId, previousView);
      }
      const rootAgentSessionId = rootSessionOwners.get(lease.agentSessionId)
        ?? frozenTarget?.rootAgentSessionId
        ?? delegatedRoot
        ?? lease.agentSessionId;
      const pendingTurnStop = pendingTurnStops.has(lease.agentSessionId);
      const turnStartedAtUnixMs = previousView?.agentSessionId === lease.agentSessionId
        ? previousView.acquiredAtUnixMs
        : lease.acquiredAtUnixMs;
      const previousSurface = frozenSurface ?? turnSurfaces.get(lease.agentSessionId);
      if (
        previousSurface
        && (
          previousSurface.sessionId !== lease.sessionId
          || previousSurface.operationId !== lease.operationId
        )
      ) {
        agentTerminalLeaseState.clear(
          previousSurface.sessionId,
          previousSurface.operationId,
        );
      }
      if (disposed || releasedOperations.has(operationKey(lease.sessionId, lease.operationId))) {
        inheritedInput?.();
        return;
      }
      const active: ActiveLeaseResources = {
        lease: acquiredLease,
        controller,
        releaseInput: inheritedInput,
      };
      activeLeases.set(lease.sessionId, active);
      turnSurfaces.set(lease.agentSessionId, {
        sessionId: leaseInOwnSandbox ? lease.sessionId : (expectedSessionId ?? lease.sessionId),
        operationId: lease.operationId,
        ...(currentTurns.get(lease.agentSessionId)
          ? { turnId: currentTurns.get(lease.agentSessionId) }
          : {}),
      });
      if (controller) {
        active.releaseInput ??= suppressTerminalInput(lease.agentSessionId, lease.sessionId, controller);
        active.removeLifecycle = controller.subscribeLifecycle((lifecycle) => {
          if (lifecycle.type === 'rebound' || lifecycle.type === 'disposed') {
            cleanup(active, false);
          }
        });
      }
      if (lease.commandExecution === true) {
        const terminalSession = useTerminalStore.getState().sessions.find(
          (session) => session.sessionId === lease.sessionId,
        );
        agentTerminalCommandMeta.recordLeaseStart(
          lease.operationId,
          lease.agentSessionId,
          acquiredLease.acquiredAtUnixMs,
          terminalSession?.currentDirectory,
        );
      }
      agentTerminalLeaseState.set({
        ...acquiredLease,
        rootAgentSessionId,
        workspace: workspaceOwners.get(lease.agentSessionId)
          ?? frozenTarget?.workspace
          ?? rootWorkspace(rootAgentSessionId)
          ?? previousView?.workspace,
        acquiredAtUnixMs: turnStartedAtUnixMs,
        terminalOwned: true,
        inputBlocked: false,
        takeoverRequested: pendingTurnStop,
        takeoverFailed: false,
        requestTakeover: () => requestTakeover(lease.sessionId, lease.operationId),
      });
      const integrationRefresh = refreshTerminalIntegrationState(lease.sessionId);

      let outputListenerReady = false;
      if (controller) {
        try {
          await controller.whenOutputReady();
          // Always await the live broker snapshot so prompt state and kernel
          // termios ECHO credential detection are fresh before ready-gate ack.
          await integrationRefresh;
          const current = activeLeases.get(lease.sessionId);
          outputListenerReady = !disposed
            && current?.lease.operationId === lease.operationId
            && current.controller === controller
            && terminalRegistry.get(lease.sessionId) === controller;
        } catch (error) {
          logger.warn(`Terminal output readiness failed for ${lease.sessionId}`, error);
        }
      }
      if (
        disposed
        || activeLeases.get(lease.sessionId)?.lease.operationId !== lease.operationId
      ) return;

      const focused = document.activeElement;
      const changesSection = useAppStore.getState().activeSection !== 'terminal';
      const changesView = changesSection
        || useTerminalStore.getState().activeSessionId !== lease.sessionId;
      // Never pull the user out of Workbench/SFTP or detach a focused input.
      const preserveView = inheritedInput !== undefined || preserveDelegatedView || runsBehindAgentWorkspace(lease.agentSessionId)
        || changesSection
        || (changesView && focused !== null && focused !== document.body);
      if (controller && controller.sessionId === lease.sessionId
        && terminalRegistry.get(lease.sessionId) === controller && !preserveView) {
        // Commit the pane's attachment before acknowledging the output listener.
        flushSync(() => {
          // Agent Workspace commands use whichever terminal workspace the user is viewing.
          // A lease must not re-enter Agent Workspace after the user has left it.
          const workspace = workspaceOwners.get(lease.agentSessionId) ?? rootWorkspace(lease.agentSessionId);
          if (workspace === 'terminal') useAgentWorkspaceStore.getState().leave();
          useTerminalStore.getState().setActiveSession(lease.sessionId);
          useAppStore.getState().setActiveSection('terminal');
          if (useAgentWorkspaceStore.getState().enabled) useAgentWorkspaceStore.getState().setTerminalOpen(true);
        });
        // Switching sections can synchronously dispose or rebind a controller.
        // Reject explicitly instead of letting the backend stall for 5s.
        if (disposed || activeLeases.get(lease.sessionId) !== active
          || controller.sessionId !== lease.sessionId
          || terminalRegistry.get(lease.sessionId) !== controller) {
          if (!disposed) {
            try {
              await invokeAgentTerminalLeaseReady({
                sessionId: lease.sessionId,
                agentSessionId: lease.agentSessionId,
                operationId: lease.operationId,
                terminalConnected: false,
                outputListenerReady: false,
                hasPendingUserInput: false,
                hasUnverifiedUserSubmission: false,
                hasCredentialPrompt: false,
              });
            } catch (error) {
              logger.warn(`Failed to reject rebound Agent terminal lease ${lease.operationId}`, error);
            }
          }
          return;
        }
        controller.fit();
        if (disposed || activeLeases.get(lease.sessionId) !== active
          || controller.sessionId !== lease.sessionId
          || terminalRegistry.get(lease.sessionId) !== controller) {
          if (!disposed) {
            try {
              await invokeAgentTerminalLeaseReady({
                sessionId: lease.sessionId,
                agentSessionId: lease.agentSessionId,
                operationId: lease.operationId,
                terminalConnected: false,
                outputListenerReady: false,
                hasPendingUserInput: false,
                hasUnverifiedUserSubmission: false,
                hasCredentialPrompt: false,
              });
            } catch (error) {
              logger.warn(`Failed to reject rebound Agent terminal lease ${lease.operationId}`, error);
            }
          }
          return;
        }
      }
      const currentSession = useTerminalStore.getState().sessions.find(
        (session) => session.sessionId === lease.sessionId,
      );
      const terminalConnected = currentSession?.status === 'connected';
      try {
        await invokeAgentTerminalLeaseReady({
          sessionId: lease.sessionId,
          agentSessionId: lease.agentSessionId,
          operationId: lease.operationId,
          terminalConnected,
          outputListenerReady,
          hasPendingUserInput: controller?.hasPendingUserInput() ?? false,
          hasUnverifiedUserSubmission: controller?.hasUnverifiedUserSubmission() ?? false,
          hasCredentialPrompt: Boolean(currentSession?.credentialPromptActive)
            || (controller?.hasKnownCredentialPrompt() ?? false),
          reducedMotion: typeof window.matchMedia !== 'function'
            || window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        });
      } catch (error) {
        logger.warn(`Failed to acknowledge Agent terminal lease ${lease.operationId}`, error);
      }
    },

    handleSession(event) {
      if (disposed) return;
      if (event.type === 'session/renamed') {
        agentTerminalCommandMeta.setSessionTitle(event.sessionId, event.data.title);
        return;
      }
      if (event.type === 'tool/call') {
        agentTerminalCommandMeta.recordToolCall(
          event.sessionId,
          event.data.call.callId,
          event.data.call.nativeName ?? event.data.call.name,
          event.data.call.arguments,
          event.data.call.title,
        );
        return;
      }
      if (event.type === 'tool/result') {
        agentTerminalCommandMeta.recordToolResult(
          event.data.callId,
          event.data.name,
          {
            status: event.data.status,
            durationMs: event.data.durationMs,
            data: event.data.data,
          },
        );
        return;
      }
      const manualResponse = (event.type === 'question/answered' || event.type === 'question/action_answered')
        && event.data.submission.action !== undefined;
      const manualStatus = event.type === 'agent/status'
        && (event.data.reason === 'waitingForUserAction' || event.data.reason === 'userActionSubmitted');
      if (manualResponse || manualStatus || event.type === 'turn/start' || event.type === 'turn/end'
        || event.type === 'session/ended' || event.type === 'session/resumed') {
        recordTurnEventSeq(event.sessionId, event.seq);
      }
      const restoredManualResponse = manualResponse
        && !turnSurfaces.has(event.sessionId) && !pendingTurnBindings.has(event.sessionId);
      if ((event.type === 'turn/start' || restoredManualResponse) && event.turnId) {
        if (fencedTurns.has(event.sessionId)) {
          if (fencedTurns.get(event.sessionId) === event.turnId) return;
          fencedTurns.delete(event.sessionId);
        }
        const currentTurn = currentTurns.get(event.sessionId);
        const surface = turnSurfaces.get(event.sessionId);
        if (currentTurn && currentTurn !== event.turnId) clearTurn(event.sessionId);
        else if (surface && !surface.turnId) {
          turnSurfaces.set(event.sessionId, { ...surface, turnId: event.turnId });
        }
        currentTurns.set(event.sessionId, event.turnId);
        const turnId = event.turnId;
        const binding = invokeGetAgentRuntimeSession({ sessionId: event.sessionId }).then(async (snapshot) => {
          if (disposed || currentTurns.get(event.sessionId) !== turnId) return;
          if (snapshot.header.title) {
            agentTerminalCommandMeta.setSessionTitle(event.sessionId, snapshot.header.title);
          }
          if (snapshot.header.executionSurface !== 'boundTerminal') return;
          let workspace = rootWorkspace(event.sessionId);
          let rootAgentSessionId = event.sessionId;
          let parentId = snapshot.header.parentSessionId;
          const visited = new Set([event.sessionId]);
          while (parentId && !visited.has(parentId)) {
            visited.add(parentId);
            const knownRoot = rootSessionOwners.get(parentId);
            workspace ??= workspaceOwners.get(parentId) ?? rootWorkspace(parentId);
            if (knownRoot) {
              rootAgentSessionId = knownRoot;
              if (workspace) break;
            } else {
              rootAgentSessionId = parentId;
              if (rootWorkspace(parentId)) break;
            }
            const parent = await invokeGetAgentRuntimeSession({ sessionId: parentId });
            if (disposed || currentTurns.get(event.sessionId) !== turnId) return;
            parentId = parent.header.parentSessionId;
          }
          if (workspace) workspaceOwners.set(event.sessionId, workspace);
          rootSessionOwners.set(event.sessionId, rootAgentSessionId);
          // macOS sandbox sessions run visible commands in their managed sandbox PTY,
          // never in the source terminal recorded on the target.
          const sessionId = snapshot.header.target?.localSandboxRequired === 'macNono'
            ? findManagedSandboxTerminal(event.sessionId)?.sessionId
            : snapshot.header.target?.sessionId;
          if (sessionId) {
            frozenTurnTargets.set(event.sessionId, {
              sessionId,
              taskId: snapshot.header.taskId,
              turnId,
              acquiredAtUnixMs: event.timeUnixMs,
              workspace,
              rootAgentSessionId,
            });
            const current = agentTerminalLeaseState.get(sessionId);
            if (current?.agentSessionId === event.sessionId && current.rootAgentSessionId !== rootAgentSessionId) {
              agentTerminalLeaseState.update(sessionId, current.operationId, (view) => ({
                ...view,
                rootAgentSessionId,
                workspace: workspace ?? view.workspace,
              }));
            }
            if (restoredManualResponse || waitingForUserAction.has(event.sessionId)) {
              bindTurnSurface({
                sessionId, agentSessionId: event.sessionId, taskId: snapshot.header.taskId,
                turnId, acquiredAtUnixMs: event.timeUnixMs,
              }, workspace, true, rootAgentSessionId);
            }
          }
        }).catch((error) => {
          logger.warn(`Failed to bind Agent turn terminal ${event.sessionId}`, error);
        });
        pendingTurnBindings.set(event.sessionId, binding);
        void binding.then(() => {
          if (pendingTurnBindings.get(event.sessionId) === binding) {
            pendingTurnBindings.delete(event.sessionId);
          }
        });
        return;
      }
      if (event.type === 'agent/status' && currentTurns.has(event.sessionId) && !fencedTurns.has(event.sessionId)) {
        if (event.data.reason === 'waitingForUserAction') updateManualInput(event.sessionId, true);
        else if (event.data.reason === 'userActionSubmitted' && waitingForUserAction.has(event.sessionId)) {
          updateManualInput(event.sessionId, false);
        }
      }
      if (event.type === 'turn/end') {
        const surface = turnSurfaces.get(event.sessionId);
        const frozen = frozenTurnTargets.get(event.sessionId);
        const trackedTurnId = surface?.turnId ?? frozen?.turnId;
        if (!trackedTurnId || trackedTurnId === event.turnId) {
          const pendingStop = pendingTurnStops.get(event.sessionId);
          clearTurn(event.sessionId);
          pendingStop?.focusTerminal();
        }
        if (!event.turnId || currentTurns.get(event.sessionId) === event.turnId) {
          currentTurns.delete(event.sessionId);
          fencedTurns.delete(event.sessionId);
        }
        return;
      }
      if (event.type === 'session/ended' || event.type === 'session/resumed') {
        clearTurn(event.sessionId);
        currentTurns.delete(event.sessionId);
        fencedTurns.delete(event.sessionId);
        if (event.type === 'session/ended') {
          lastTurnEventSeq.delete(event.sessionId);
        }
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeRegistry();
      for (const active of [...activeLeases.values()]) cleanup(active, false);
      activeLeases.clear();
      for (const agentSessionId of [...turnSurfaces.keys()]) clearTurn(agentSessionId);
      for (const retained of retainedInputs.values()) {
        retained.release?.();
        retained.removeLifecycle();
      }
      retainedInputs.clear();
      turnSurfaces.clear();
      frozenTurnTargets.clear();
      suspendedTurnViews.clear();
      currentTurns.clear();
      closedTransports.clear();
      releasedOperations.clear();
      lastTurnEventSeq.clear();
      waitingForUserAction.clear();
      pendingTurnBindings.clear();
      workspaceOwners.clear();
      rootSessionOwners.clear();
      fencedTurns.clear();
      for (const pending of pendingTurnStops.values()) clearTimeout(pending.timer);
      pendingTurnStops.clear();
      for (const timer of inputBlockedTimers.values()) clearTimeout(timer);
      inputBlockedTimers.clear();
    },
  };
}
