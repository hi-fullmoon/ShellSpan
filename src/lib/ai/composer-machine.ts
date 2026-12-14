import type { AiSessionStatus } from './conversation-node';
import {
  resolveAiSubmission,
  type AiBusyPreference,
  type AiSubmissionRejection,
} from './submission-policy';
import type { AiSessionError, AiSubmissionMode, AiSubmitReceipt } from './session-adapter';

export type AiComposerPhase = 'idle' | 'running' | 'waitingApproval' | 'waitingQuestion' | 'submitting' | 'stopping' | 'error';

export interface AiDetachedSubmission {
  readonly hasImages?: boolean;
  readonly admissionOrder?: number;
  readonly clientOperationId: string;
  readonly sessionId: string | null;
  readonly content: string;
  readonly mode: AiSubmissionMode;
  readonly createdAtUnixMs: number;
  readonly retryOf?: string;
}

export interface AiFailedDraft {
  readonly hasImages?: boolean;
  readonly admissionOrder?: number;
  readonly startsTurn?: boolean;
  readonly createdAtUnixMs?: number;
  readonly id: string;
  readonly content: string;
  readonly mode: AiSubmissionMode;
  readonly error: AiSessionError;
}

export type AiPendingSubmission = AiDetachedSubmission & {
  readonly state: 'queued' | 'sending' | 'accepted' | 'confirming';
  readonly startsTurn?: boolean;
};

export interface AiComposerState {
  readonly phase: AiComposerPhase;
  readonly runtimeStatus: AiSessionStatus;
  /** Submission is permanently unavailable (for example, archived or delegated).
   * A stopped/failed root conversation can be continued by the adapter. */
  readonly terminal: boolean;
  readonly sessionId: string | null;
  readonly draft: string;
  readonly detached: AiDetachedSubmission | null;
  readonly pendingSubmissions: readonly AiPendingSubmission[];
  readonly failedDrafts: readonly AiFailedDraft[];
  readonly preferredBusyMode: AiBusyPreference;
  readonly lastError: AiSessionError | null;
  readonly waitingApproval: boolean;
  readonly waitingQuestion?: boolean;
}

export type AiComposerEffect =
  | Readonly<{ type: 'submit'; payload: AiDetachedSubmission }>
  | Readonly<{ type: 'stop'; sessionId: string }>
  | Readonly<{ type: 'announce'; reason: AiSubmissionRejection | 'stopped' | 'submissionFailed' }>
  | Readonly<{ type: 'focusEditor' }>;

export type AiComposerEvent =
  | Readonly<{ type: 'draft.changed'; value: string }>
  | Readonly<{ type: 'preference.changed'; value: AiBusyPreference }>
  | Readonly<{
      type: 'runtime.synchronized';
      sessionId: string | null;
      status: AiSessionStatus;
      terminal: boolean;
      waitingApproval: boolean;
      waitingQuestion?: boolean;
    }>
  | Readonly<{
      type: 'submit.requested';
      hasImages?: boolean;
      content?: string;
      gesture: 'keyboard' | 'primary';
      accelerated: boolean;
      clientOperationId: string;
      now: number;
      hasProvider: boolean;
      canCreateSession: boolean;
    }>
  | Readonly<{ type: 'submit.accepted'; receipt: AiSubmitReceipt }>
  | Readonly<{ type: 'submit.started'; clientOperationId: string }>
  | Readonly<{ type: 'submit.committed'; clientOperationId: string; sessionId?: string }>
  | Readonly<{ type: 'submit.failed'; clientOperationId: string; error: AiSessionError }>
  | Readonly<{ type: 'submit.timedOut'; clientOperationId: string; error: AiSessionError }>
  | Readonly<{
      type: 'retry.requested';
      failedDraftId: string;
      clientOperationId: string;
      now: number;
      hasProvider: boolean;
      canCreateSession: boolean;
    }>
  | Readonly<{ type: 'failedDraft.discarded'; failedDraftId: string }>
  | Readonly<{ type: 'stop.requested' }>
  | Readonly<{ type: 'stop.succeeded' }>
  | Readonly<{ type: 'stop.failed'; error: AiSessionError }>
  | Readonly<{ type: 'error.reported'; error: AiSessionError }>
  | Readonly<{ type: 'error.dismissed' }>;

export interface AiComposerTransition {
  readonly state: AiComposerState;
  readonly effects: readonly AiComposerEffect[];
}

function runtimePhase(state: Pick<AiComposerState, 'runtimeStatus' | 'waitingApproval' | 'waitingQuestion'>): AiComposerPhase {
  if (state.waitingQuestion) return 'waitingQuestion';
  if (state.waitingApproval) return 'waitingApproval';
  return state.runtimeStatus === 'running' || state.runtimeStatus === 'waiting' ? 'running' : 'idle';
}

export function createAiComposerState(input?: Partial<AiComposerState>): AiComposerState {
  const base: AiComposerState = {
    phase: 'idle',
    runtimeStatus: 'idle',
    terminal: false,
    sessionId: null,
    draft: '',
    detached: null,
    pendingSubmissions: [],
    failedDrafts: [],
    preferredBusyMode: 'queue',
    lastError: null,
    waitingApproval: false,
  };
  const state = { ...base, ...input };
  return { ...state, phase: input?.phase ?? runtimePhase(state) };
}

function rejected(state: AiComposerState, reason: AiSubmissionRejection): AiComposerTransition {
  return { state, effects: reason === 'empty' ? [] : [{ type: 'announce', reason }] };
}

function beginSubmission(
  state: AiComposerState,
  payload: AiDetachedSubmission,
  draft: string,
  failedDrafts = state.failedDrafts,
): AiComposerTransition {
  const orderedPayload = { ...payload, admissionOrder: payload.admissionOrder ?? (
    [...state.pendingSubmissions, ...state.failedDrafts]
      .reduce((order, item) => Math.max(order, item.admissionOrder ?? 0), 0) + 1
  ) };
  return {
    state: {
      ...state,
      phase: 'submitting',
      draft,
      detached: orderedPayload,
      pendingSubmissions: [
        ...state.pendingSubmissions.filter((item) => item.clientOperationId !== payload.clientOperationId),
        {
          ...orderedPayload,
          state: 'queued',
          // Capture the gesture's intent before acceptance changes the runtime status.
          startsTurn: payload.mode === 'start' || (payload.mode !== 'nextStep'
            && state.pendingSubmissions.length === 0
            && state.runtimeStatus !== 'running' && state.runtimeStatus !== 'waiting'),
        },
      ],
      failedDrafts,
      lastError: null,
    },
    effects: [{ type: 'submit', payload: orderedPayload }, { type: 'focusEditor' }],
  };
}

function settleFailure(
  state: AiComposerState,
  clientOperationId: string,
  error: AiSessionError,
): AiComposerTransition {
  const pending = state.pendingSubmissions.find((item) => item.clientOperationId === clientOperationId);
  if (!pending) return { state, effects: [] };
  const failedDrafts = [
        ...state.failedDrafts.filter((entry) => entry.id !== clientOperationId),
        { id: clientOperationId, content: pending.content, mode: pending.mode, hasImages: pending.hasImages, error,
          admissionOrder: pending.admissionOrder, startsTurn: pending.startsTurn,
          createdAtUnixMs: pending.createdAtUnixMs },
      ];
  return {
    state: {
      ...state,
      phase: state.phase === 'stopping' ? 'stopping' : state.detached !== null && state.detached.clientOperationId !== clientOperationId
        ? 'submitting'
        : 'error',
      draft: state.draft,
      detached: state.detached?.clientOperationId === clientOperationId ? null : state.detached,
      pendingSubmissions: state.pendingSubmissions.filter((item) => item.clientOperationId !== clientOperationId),
      failedDrafts,
      lastError: error,
    },
    effects: [{ type: 'announce', reason: 'submissionFailed' }, { type: 'focusEditor' }],
  };
}

/** Pure per-session Composer reducer. Commands are returned as explicit effects. */
export function reduceAiComposer(
  state: AiComposerState,
  event: AiComposerEvent,
): AiComposerTransition {
  switch (event.type) {
    case 'draft.changed':
      return { state: { ...state, draft: event.value }, effects: [] };
    case 'preference.changed':
      return { state: { ...state, preferredBusyMode: event.value }, effects: [] };
    case 'runtime.synchronized': {
      const adoptsCreatedSession = state.sessionId === null
        && event.sessionId !== null
        && state.pendingSubmissions.some((item) => item.sessionId === null);
      const sessionChanged = state.sessionId !== event.sessionId && !adoptsCreatedSession;
      const nextWaitingQuestion = event.waitingQuestion ?? false;
      const next = {
        ...state,
        sessionId: event.sessionId,
        runtimeStatus: event.status,
        terminal: event.terminal,
        waitingApproval: event.waitingApproval,
        waitingQuestion: nextWaitingQuestion,
        ...(adoptsCreatedSession ? {
          pendingSubmissions: state.pendingSubmissions.map((item) => (
            item.sessionId === null ? { ...item, sessionId: event.sessionId } : item
          )),
          detached: state.detached ? { ...state.detached, sessionId: event.sessionId } : null,
        } : {}),
        ...(sessionChanged ? {
          detached: null,
          pendingSubmissions: [],
          failedDrafts: [],
          lastError: null,
        } : {}),
      };
      const nextPhase = (state.phase === 'submitting' || state.phase === 'stopping') && !sessionChanged
        ? state.phase
        : state.phase === 'error' && !sessionChanged
          ? 'error'
          : runtimePhase(next);
      if (
        !adoptsCreatedSession
        && !sessionChanged
        && state.sessionId === event.sessionId
        && state.runtimeStatus === event.status
        && state.terminal === event.terminal
        && state.waitingApproval === event.waitingApproval
        && state.waitingQuestion === nextWaitingQuestion
        && state.phase === nextPhase
      ) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...next,
          phase: nextPhase,
        },
        effects: [],
      };
    }
    case 'submit.requested': {
      if (state.phase === 'stopping') return rejected(state, 'stopping');
      if (state.pendingSubmissions.some(item => item.clientOperationId === event.clientOperationId)) return { state, effects: [] };
      const content = event.content ?? state.draft;
      const decision = resolveAiSubmission({
        sessionStatus: state.runtimeStatus,
        terminal: state.terminal,
        sessionId: state.sessionId,
        waitingApproval: state.waitingApproval,
        waitingQuestion: state.waitingQuestion,
        hasProvider: event.hasProvider,
        canCreateSession: event.canCreateSession,
        draft: content,
        hasImages: event.hasImages,
        gesture: event.gesture,
        accelerated: event.accelerated,
        preferredBusyMode: state.preferredBusyMode,
        submitting: state.detached !== null,
      });
      if (decision.kind === 'reject') return rejected(state, decision.reason);
      if (decision.kind === 'stop') {
        return state.sessionId === null
          ? rejected(state, 'sessionUnavailable')
          : { state: { ...state, phase: 'stopping' }, effects: [{ type: 'stop', sessionId: state.sessionId }] };
      }
      const payload: AiDetachedSubmission = {
        hasImages: event.hasImages,
        clientOperationId: event.clientOperationId,
        sessionId: state.sessionId,
        content,
        mode: decision.mode === 'start' && state.pendingSubmissions.length > 0 ? 'nextTurn' : decision.mode,
        createdAtUnixMs: event.now,
      };
      return beginSubmission(state, payload, event.content === undefined ? '' : state.draft);
    }
    case 'retry.requested': {
      if (state.phase === 'stopping') return rejected(state, 'stopping');
      const failed = state.failedDrafts.find((entry) => entry.id === event.failedDraftId);
      if (!failed) return { state, effects: [] };
      if (!failed.error.retryable) return { state, effects: [] };
      const decision = resolveAiSubmission({
        sessionStatus: state.runtimeStatus,
        terminal: state.terminal,
        sessionId: state.sessionId,
        waitingApproval: state.waitingApproval,
        waitingQuestion: state.waitingQuestion,
        hasProvider: event.hasProvider,
        canCreateSession: event.canCreateSession,
        draft: failed.content,
        hasImages: failed.hasImages,
        gesture: 'retry',
        accelerated: failed.mode === 'nextStep',
        preferredBusyMode: failed.mode === 'nextStep' ? 'queue' : state.preferredBusyMode,
        submitting: false,
      });
      if (decision.kind !== 'submit') {
        return rejected(state, decision.kind === 'reject' ? decision.reason : 'sessionUnavailable');
      }
      const payload: AiDetachedSubmission = {
        clientOperationId: failed.id,
        hasImages: failed.hasImages,
        sessionId: state.sessionId,
        content: failed.content,
        mode: failed.mode,
        createdAtUnixMs: failed.createdAtUnixMs ?? event.now,
        retryOf: failed.id,
        admissionOrder: failed.admissionOrder,
      };
      const transition = beginSubmission(
        state,
        payload,
        state.draft,
        state.failedDrafts.filter((entry) => entry.id !== failed.id),
      );
      const pending = transition.state.pendingSubmissions.map(item => item.clientOperationId === failed.id
        ? { ...item, startsTurn: failed.startsTurn ?? item.startsTurn } : item
      ).sort((left, right) => (left.admissionOrder ?? 0) - (right.admissionOrder ?? 0));
      return { ...transition, state: { ...transition.state, pendingSubmissions: pending } };
    }
    case 'submit.started':
      return { state: { ...state, pendingSubmissions: state.pendingSubmissions.map(item => (
        item.clientOperationId === event.clientOperationId ? { ...item, state: 'sending' } : item
      )) }, effects: [] };
    case 'submit.accepted':
      if (!state.pendingSubmissions.some((item) => (
        item.clientOperationId === event.receipt.clientOperationId
      ))) {
        return { state, effects: [] };
      }
      return {
        state: {
          ...state,
          phase: state.phase === 'stopping'
            ? 'stopping'
            : state.detached !== null && state.detached.clientOperationId !== event.receipt.clientOperationId
              ? 'submitting'
              : runtimePhase(state),
          sessionId: event.receipt.sessionId,
          detached: state.detached?.clientOperationId === event.receipt.clientOperationId
            ? null
            : state.detached,
          pendingSubmissions: state.pendingSubmissions.map((item) => (
            item.clientOperationId === event.receipt.clientOperationId
              ? { ...item, sessionId: event.receipt.sessionId, state: 'accepted' }
              : item.sessionId === null ? { ...item, sessionId: event.receipt.sessionId } : item
          )),
        },
        effects: [],
      };
    case 'submit.committed':
      if (!state.pendingSubmissions.some((item) => item.clientOperationId === event.clientOperationId)
        && !state.failedDrafts.some(item => item.id === event.clientOperationId)) {
        return { state, effects: [] };
      }
      const remainingFailedDrafts = state.failedDrafts.filter((item) => item.id !== event.clientOperationId);
      return {
        state: {
          ...state,
          sessionId: state.sessionId ?? event.sessionId ?? null,
          pendingSubmissions: state.pendingSubmissions.filter((item) => (
            item.clientOperationId !== event.clientOperationId
          )),
          detached: state.detached?.clientOperationId === event.clientOperationId ? null : state.detached,
          failedDrafts: remainingFailedDrafts,
          phase: state.phase === 'stopping' ? 'stopping' : state.detached !== null && state.detached.clientOperationId !== event.clientOperationId
            ? 'submitting'
            : runtimePhase(state),
          lastError: state.failedDrafts.some(item => (
            item.id === event.clientOperationId && item.error === state.lastError
          )) ? null : state.lastError,
        },
        effects: [],
      };
    case 'submit.timedOut':
      return { state: { ...state, pendingSubmissions: state.pendingSubmissions.map(item => (
        item.clientOperationId === event.clientOperationId && item.state !== 'queued' ? { ...item, state: 'confirming' } : item
      )) }, effects: [] };
    case 'submit.failed':
      return settleFailure(state, event.clientOperationId, event.error);
    case 'failedDraft.discarded': {
      const target = state.failedDrafts.find((entry) => entry.id === event.failedDraftId);
      if (!target) return { state, effects: [] };
      const failedDrafts = state.failedDrafts.filter((entry) => entry.id !== event.failedDraftId);
      const nextLastError = state.lastError === target.error
        ? (failedDrafts[failedDrafts.length - 1]?.error ?? null)
        : state.lastError;
      const nextPhase = state.phase === 'stopping'
        ? 'stopping'
        : state.detached !== null || state.pendingSubmissions.length > 0
          ? 'submitting'
          : failedDrafts.length > 0
            ? 'error'
            : runtimePhase(state);
      return {
        state: {
          ...state,
          phase: nextPhase,
          failedDrafts,
          lastError: nextLastError,
        },
        effects: [],
      };
    }
    case 'stop.requested':
      if (state.phase === 'stopping') return { state, effects: [] };
      return state.sessionId === null
        ? rejected(state, 'sessionUnavailable')
        : { state: { ...state, phase: 'stopping' }, effects: [{ type: 'stop', sessionId: state.sessionId }] };
    case 'stop.succeeded':
      return { state: { ...state, phase: 'idle', runtimeStatus: 'idle', waitingApproval: false, waitingQuestion: false }, effects: [{ type: 'announce', reason: 'stopped' }, { type: 'focusEditor' }] };
    case 'stop.failed':
      return {
        state: { ...state, phase: 'error', lastError: event.error },
        effects: [{ type: 'announce', reason: 'submissionFailed' }],
      };
    case 'error.reported':
      return { state: { ...state, lastError: event.error }, effects: [] };
    case 'error.dismissed':
      return {
        state: { ...state, phase: state.phase === 'error' ? runtimePhase(state) : state.phase, lastError: null },
        effects: [],
      };
  }
}
