import type { LocaleKey } from '@/locales';
import { aiErrorMessage } from './error-message';
import { requestErrorMessageKey } from './request-error';

type Translate = (key: LocaleKey, values?: Record<string, string | number>) => string;

/** Shared localized action titles for tools referenced in approvals, markers, and notifications. */
export const APPROVAL_TOOL_TITLE_KEYS: Readonly<Record<string, LocaleKey>> = {
  exec_command: 'ai.workspace.tool.title.terminal',
  terminal_execute: 'ai.workspace.tool.title.terminal',
  run_terminal_command: 'ai.workspace.tool.title.terminal',
  read_terminal: 'ai.workspace.tool.title.readTerminal',
  wait_terminal: 'ai.workspace.tool.title.waitTerminal',
  write_terminal_input: 'ai.workspace.tool.title.writeTerminalInput',
  write_process_input: 'ai.workspace.tool.title.writeProcessInput',
  write_stdin: 'ai.workspace.tool.title.writeProcessInput',
  kill_process: 'ai.workspace.tool.title.killProcess',
  wait_process: 'ai.workspace.tool.title.checkBackgroundJob',
  read_file: 'ai.workspace.approval.action.readFile',
  list_directory: 'ai.workspace.approval.action.listDirectory',
  search_text: 'ai.workspace.approval.action.searchText',
  write_file: 'ai.workspace.approval.action.writeFile',
  edit_file: 'ai.workspace.approval.action.editFile',
  apply_patch: 'ai.workspace.approval.action.editFile',
  trash_file: 'ai.workspace.approval.action.trashFile',
  transfer_file: 'ai.workspace.tool.title.transferFile',
  probe_http: 'ai.workspace.tool.title.httpProbe',
  inspect_host: 'ai.workspace.tool.title.inspectHost',
  inspect_service: 'ai.workspace.tool.title.inspectService',
  query_logs: 'ai.workspace.tool.title.queryLogs',
  diagnose_endpoint: 'ai.workspace.tool.title.diagnoseEndpoint',
  inspect_vim_buffer: 'ai.workspace.tool.title.inspectVim',
  insert_vim_text: 'ai.workspace.tool.title.insertVim',
  save_vim_buffer: 'ai.workspace.tool.title.saveVim',
  close_vim_editor: 'ai.workspace.tool.title.closeVim',
  call_mcp_tool: 'ai.workspace.tool.title.mcp',
  skill: 'ai.workspace.tool.title.skill',
  propose_skill: 'ai.workspace.tool.title.proposeSkill',
  ask_user_question: 'ai.workspace.question.historyTitle',
  request_user_action: 'ai.workspace.question.actionHistoryTitle',
  app_inspect: 'ai.workspace.tool.title.appInspect',
  app_navigate: 'ai.workspace.tool.title.appNavigate',
  app_propose_action: 'ai.workspace.tool.title.appPropose',
  app_configure_ai: 'ai.workspace.tool.title.appConfigureAi',
  app_terminal: 'ai.workspace.tool.title.appTerminal',
  app_session: 'ai.workspace.tool.title.appSession',
};

const DETAILED_VIM_APPROVAL_ACTION_KEYS: Readonly<Record<string, LocaleKey>> = {
  inspect_vim_buffer: 'ai.workspace.approval.action.inspectVimBuffer',
  insert_vim_text: 'ai.workspace.approval.action.insertVimText',
  save_vim_buffer: 'ai.workspace.approval.action.saveVimBuffer',
  close_vim_editor: 'ai.workspace.approval.action.closeVimEditor',
};

const OPAQUE_APPROVAL_TARGET_PATTERN = /^(?:(?:terminal|local|remote|target|proc|job|session)-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{8,})|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;

const MACHINE_APPROVAL_PROMPT_RE = /^Allow\s+([^\s?]+)(?:\s+on\s+(.+?))?(?:\s+for\s+Session\s+task\b.*)?\??$/iu;

const REJECTION_NOTE_PREFIX_RE = /^Native approval was rejected:\s*(.+)$/is;

const AUTOMATIC_APPROVAL_REASONS = new Set([
  'nativePolicyAutoApproved',
  'frozenSkillsReadAuthorized',
  'sessionRuntimeAuthorized',
  'sessionToolResultReadAuthorized',
  'orchestrationCapabilityAuthorized',
]);

const INTERNAL_APPROVAL_REASONS = new Set([
  ...AUTOMATIC_APPROVAL_REASONS,
  'nativeApprovalCommitted',
  'nativePolicyRequiresApproval',
  'toolApprovalPending',
  'toolBoundaryResolved',
  'authorizedCallRecoveryAvailable',
  'modeRequiresApproval',
  'approvedOnce',
  'approved',
  'rejected',
  'expired',
  'cancelled',
]);

const INTERNAL_APPROVAL_BOILERPLATE_PATTERNS = [
  /^approval expired\.?$/iu,
  /^native approval expired before the decision was committed\.?$/iu,
  /^native approval was rejected\.?$/iu,
  /^agent stopped before native dispatch\.?$/iu,
  /^cancelled by user\.?$/iu,
];

const INTERNAL_RUNTIME_STATUS_REASONS = new Set([
  'waitingForNetwork',
  'toolApprovalPending',
  'waitingForUserQuestion',
  'waitingForSkillProposal',
  'waitingForUserAction',
  'waitingForTool',
  'toolSchedulerRecoveryRequired',
  'terminalExecutionRecoveryRequired',
  'ephemeralInputRecoveryRequired',
  'authorizedCallRecoveryAvailable',
  'toolBoundaryResolved',
  'userQuestionAnswered',
  'skillProposalResolved',
  'recoveryResumed',
  'reconciliationCompleted',
  'recoveryRetryFromCommittedSurface',
  'reconciled',
  'stoppedByUser',
  'terminalExecutionBlocked',
  'cancelled by user',
  'archived',
  'completed',
  'cancelled',
  'incomplete',
]);

/** Single-token camelCase or UPPER_SNAKE_CASE runtime identifiers should never leak into user UI. */
const MACHINE_IDENTIFIER_RE = /^(?:[a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*|[A-Z][A-Z0-9]*_[A-Z0-9_]+)$/;

export function isMachineIdentifier(value: string): boolean {
  return MACHINE_IDENTIFIER_RE.test(value.trim());
}

function isToolIdentifier(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return Boolean(normalized && (
    normalized in APPROVAL_TOOL_TITLE_KEYS
    || /[_.:]/.test(normalized)
  ));
}

function matchMachineApprovalPrompt(firstLine: string): {
  readonly rawTool: string;
  readonly rawTarget: string;
} | null {
  const machineMatch = MACHINE_APPROVAL_PROMPT_RE.exec(firstLine);
  if (!machineMatch) return null;
  const rawTool = machineMatch[1]?.trim() ?? '';
  const rawTarget = machineMatch[2]?.trim() ?? '';
  if (!rawTool) return null;
  if (!isToolIdentifier(rawTool) && !/\bfor\s+Session\s+task\b/iu.test(firstLine)) {
    return null;
  }
  return { rawTool, rawTarget };
}

export function isMachineApprovalPrompt(value: string): boolean {
  const trimmed = value.trim();
  return value.length > 240
    || value.includes('\n')
    || /Session task|Native effect:|Sensitive paths:|Network destinations:|TTL:/i.test(value)
    || matchMachineApprovalPrompt(trimmed) !== null;
}

export function isAutomaticApprovalReason(reason: string | null | undefined): boolean {
  const trimmed = reason?.trim();
  return Boolean(trimmed && AUTOMATIC_APPROVAL_REASONS.has(trimmed));
}

export function isInternalApprovalReason(reason: string | null | undefined): boolean {
  const trimmed = reason?.trim();
  if (!trimmed) return false;
  if (INTERNAL_APPROVAL_REASONS.has(trimmed)) return true;
  if (INTERNAL_APPROVAL_BOILERPLATE_PATTERNS.some((pattern) => pattern.test(trimmed))) return true;
  return isMachineIdentifier(trimmed);
}

export function isInternalRuntimeStatusReason(
  reason: string | null | undefined,
  options?: { readonly includeUnknownIdentifiers?: boolean },
): boolean {
  const trimmed = reason?.trim();
  if (!trimmed) return false;
  if (INTERNAL_RUNTIME_STATUS_REASONS.has(trimmed)) return true;
  return options?.includeUnknownIdentifiers === false ? false : isMachineIdentifier(trimmed);
}

export function approvalToolActionLabel(
  toolName: string,
  t: Translate,
  options?: { readonly detailedVim?: boolean },
): string {
  const normalized = toolName.trim().toLowerCase();
  const key = (options?.detailedVim ? DETAILED_VIM_APPROVAL_ACTION_KEYS[normalized] : undefined)
    ?? APPROVAL_TOOL_TITLE_KEYS[normalized];
  if (key) return t(key);
  return t('ai.workspace.approval.action.tool', { tool: toolName });
}

export function approvalToolShortLabel(toolName: string, t: Translate): string | null {
  const key = APPROVAL_TOOL_TITLE_KEYS[toolName.trim().toLowerCase()];
  return key ? t(key) : null;
}

export function formatMachineApprovalPrompt(prompt: string, t: Translate): string | null {
  const firstLine = prompt.trim().split(/\r?\n/u)[0]?.trim() ?? '';
  if (!firstLine) return null;
  const machineMatch = matchMachineApprovalPrompt(firstLine);
  if (!machineMatch) return null;
  const { rawTool, rawTarget } = machineMatch;
  const actionLabel = approvalToolActionLabel(rawTool, t);
  const readableTarget = rawTarget && !OPAQUE_APPROVAL_TARGET_PATTERN.test(rawTarget) ? rawTarget : null;
  if (actionLabel && readableTarget) {
    return t('ai.workspace.approval.markerOnTarget', { action: actionLabel, target: readableTarget });
  }
  return actionLabel ?? readableTarget;
}

export function extractApprovalRejectionNote(reason: string | null | undefined): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const match = REJECTION_NOTE_PREFIX_RE.exec(trimmed);
  if (!match) return null;
  const note = match[1]?.trim().split(/\r?\n/u)[0]?.trim() ?? '';
  return note || null;
}

export function formatApprovalDetail(
  approval: {
    readonly status?: 'requested' | 'approved' | 'rejected' | 'expired' | 'cancelled';
    readonly prompt?: string | null;
    readonly reason?: string | null;
  },
  t: Translate,
): string | null {
  const rawPrompt = approval.prompt?.trim() ?? '';
  let promptDetail: string | null = null;
  if (rawPrompt) {
    const formattedMachinePrompt = formatMachineApprovalPrompt(rawPrompt, t);
    if (formattedMachinePrompt) {
      promptDetail = formattedMachinePrompt;
    } else if (!isMachineApprovalPrompt(rawPrompt)) {
      promptDetail = rawPrompt.split(/\r?\n/u)[0]?.trim() || null;
    }
  }

  const rejectionNote = approval.status === 'rejected'
    ? extractApprovalRejectionNote(approval.reason)
    : null;
  if (rejectionNote) {
    return promptDetail ? `${promptDetail} · ${rejectionNote}` : rejectionNote;
  }

  if (promptDetail) {
    return promptDetail;
  }

  const rawReason = approval.reason?.trim() ?? '';
  if (!rawReason) return null;
  if (rawReason.startsWith('Permission mode changed to Plan')) {
    return t('ai.error.planModeReadOnly');
  }
  const translatedReason = aiErrorMessage(rawReason, t);
  if (translatedReason !== rawReason) {
    return translatedReason;
  }
  if (isInternalApprovalReason(rawReason) || isMachineApprovalPrompt(rawReason)) {
    return null;
  }
  return rawReason.split(/\r?\n/u)[0]?.trim() || null;
}

/** Localize runtime failure or subagent status details while filtering internal machine codes. */
export function formatRuntimeStatusDetail(
  reason: string | null | undefined,
  t: Translate,
  options?: { readonly isFailure?: boolean },
): string | null {
  const trimmed = reason?.trim();
  if (!trimmed) return null;
  const translated = aiErrorMessage(trimmed, t);
  if (translated !== trimmed) return translated;
  if (isInternalRuntimeStatusReason(trimmed)) {
    if (options?.isFailure) {
      const key = requestErrorMessageKey(trimmed);
      return key === 'ai.error.generic' ? null : t(key);
    }
    return null;
  }
  if (options?.isFailure) {
    const key = requestErrorMessageKey(trimmed);
    if (key !== 'ai.error.generic') return t(key);
  }
  return trimmed.split(/\r?\n/u)[0]?.trim() || null;
}
