import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDownIcon, InfoIcon, ShieldAlertIcon } from 'lucide-react';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Spinner } from '@/components/ui/empty-state';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { InputGroup, InputGroupTextarea } from '@/components/ui/input-group';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { approvalIdentityKey, type ApprovalDecision } from '@/lib/ai/approval-decision';
import {
  approvalToolActionLabel,
  approvalToolShortLabel,
  isMachineApprovalPrompt,
} from '@/lib/ai/approval-presentation';
import { invokeProfileApprovalRuleCount, isTauriRuntime } from '@/lib/ipc/tauri';
import { notifyAgentApprovalRulesUpdated } from '@/components/workbench/connection-approval-rules-dialog';
import type { ProfileApprovalRuleKind } from '@/types/agent-memory';
import type { AiToolNode } from '@/lib/ai/conversation-node';
import { aiErrorMessage } from '@/lib/ai/error-message';
import { cn } from '@/lib/utils';
import type { AiPendingApproval } from '@/lib/ai/session-adapter';
import type { LocaleKey } from '@/locales';
import type { AgentSessionEffect } from '@/types/agent-session';
import { AiErrorNotice } from './ai-error-notice';
import { AiToolCopyButton, AiToolExpandedContent, classifyAiTool, toolDiffPreview } from './ai-tool-presentation';
import { AiContentTitle } from './ai-content-title';
import { AiNativeCodeFade } from './ai-native-code-fade';
import { AiSubmissionButtonLabel, submissionFeedbackMs } from './ai-submission-button-label';
import { AI_CONTENT_CODE_CLASS } from './ai-style-classes';

const MAX_REJECT_NOTE_BYTES = 2048;

export interface AiApprovalPanelProps {
  readonly approval: AiPendingApproval;
  readonly decision: ApprovalDecision | null;
  readonly error: string | null;
  readonly argumentsLoading?: boolean;
  readonly argumentsError?: string | null;
  readonly onApprove: (options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean }) => void;
  readonly onReject: (reason?: string) => void;
}

export function AiApprovalSeat({ approval, decision, error, argumentsLoading, argumentsError,
  onApprove, onReject }: Omit<AiApprovalPanelProps, 'approval' | 'onApprove' | 'onReject'> & {
  readonly approval?: AiPendingApproval | null;
  readonly onApprove?: (options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean }) => void;
  readonly onReject?: (reason?: string) => void;
}): React.ReactNode {
  const [feedback, setFeedback] = useState<(Pick<AiApprovalPanelProps, 'approval' | 'argumentsLoading' | 'argumentsError'> & {
    readonly key: string;
    readonly decision: ApprovalDecision;
  }) | null>(null);
  const currentKey = approval ? approvalIdentityKey(approval) : null;
  const failed = feedback !== null && feedback.key === currentKey && error !== null && decision === null;
  const retained = failed ? null : feedback;
  const restoreFocusRafRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (restoreFocusRafRef.current !== null) {
      cancelAnimationFrame(restoreFocusRafRef.current);
      restoreFocusRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!feedback) return;
    if (failed) {
      setFeedback(null);
      return;
    }
    const timeout = setTimeout(() => {
      const active = document.activeElement;
      const shouldRestoreFocus = active instanceof Element
        && Boolean(active.closest('[data-slot="ai-approval-overlay"]'));
      setFeedback(null);
      if (shouldRestoreFocus) {
        if (restoreFocusRafRef.current !== null) cancelAnimationFrame(restoreFocusRafRef.current);
        restoreFocusRafRef.current = requestAnimationFrame(() => {
          restoreFocusRafRef.current = null;
          if (!document.querySelector('[data-slot="ai-approval-panel"], [data-slot="ai-question-panel"]')) {
            document.dispatchEvent(new Event('shellspan:focus-ai-composer'));
          }
        });
      }
    }, submissionFeedbackMs);
    return () => clearTimeout(timeout);
  }, [feedback, failed]);

  const displayed = retained?.approval ?? approval;
  if (!displayed) return null;

  const submit = (choice: ApprovalDecision, run?: () => void) => {
    if (!approval || !currentKey || !run || retained || decision) return;
    // Keep this card mounted if a committed event clears the approval immediately.
    setFeedback({ key: currentKey, approval, decision: choice, argumentsLoading, argumentsError });
    run();
  };
  const displayedKey = retained?.key ?? currentKey;

  return <div
    data-slot="ai-approval-overlay"
    className="min-h-0 min-w-0 [&>[data-slot=ai-approval-panel]]:max-h-[min(600px,45dvh)]"
  >
    <AiApprovalPanel key={displayedKey} approval={displayed}
      decision={retained?.decision ?? decision}
      error={displayedKey === currentKey ? error : null}
      argumentsLoading={retained ? retained.argumentsLoading : argumentsLoading}
      argumentsError={retained ? retained.argumentsError : argumentsError}
      onApprove={(options) => submit('approve', onApprove ? () => onApprove(options) : undefined)}
      onReject={(reason) => submit('reject', onReject ? () => onReject(reason) : undefined)}
    />
  </div>;
}

function targetLabel(approval: AiPendingApproval): string {
  const target = approval.target;
  if (!target) return approval.callId;
  return target.label ?? target.host ?? target.targetId;
}

function argumentString(approval: AiPendingApproval, key: string): string | null {
  if (!approval.arguments || typeof approval.arguments !== 'object' || Array.isArray(approval.arguments)) return null;
  const value = (approval.arguments as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function trimmedArgumentString(approval: AiPendingApproval, key: string): string | null {
  const value = argumentString(approval, key)?.trim();
  return value ? value : null;
}

function intentLabel(approval: AiPendingApproval): string | null {
  const explanation = trimmedArgumentString(approval, 'explanation');
  if (explanation) return explanation;
  const prompt = approval.prompt?.trim();
  return prompt && !isMachineApprovalPrompt(prompt) ? prompt : null;
}

const APPROVAL_RISK_KEYS = {
  none: {
    label: 'ai.workspace.approval.risk.none',
    description: 'ai.workspace.approval.risk.none.description',
  },
  readOnly: {
    label: 'ai.workspace.approval.risk.readOnly',
    description: 'ai.workspace.approval.risk.readOnly.description',
  },
  sensitiveRead: {
    label: 'ai.workspace.approval.risk.sensitiveRead',
    description: 'ai.workspace.approval.risk.sensitiveRead.description',
  },
  stateChange: {
    label: 'ai.workspace.approval.risk.stateChange',
    description: 'ai.workspace.approval.risk.stateChange.description',
  },
  destructive: {
    label: 'ai.workspace.approval.risk.destructive',
    description: 'ai.workspace.approval.risk.destructive.description',
  },
  externalSideEffect: {
    label: 'ai.workspace.approval.risk.externalSideEffect',
    description: 'ai.workspace.approval.risk.externalSideEffect.description',
  },
  unknown: {
    label: 'ai.workspace.approval.risk.unknown',
    description: 'ai.workspace.approval.risk.unknown.description',
  },
} as const satisfies Record<AgentSessionEffect, { readonly label: LocaleKey; readonly description: LocaleKey }>;

function approvalTitleKey(approval: AiPendingApproval, command: string | null): LocaleKey {
  if (!command) return 'ai.workspace.approval.title';
  return approval.target?.kind === 'remote'
    ? 'ai.workspace.approval.commandTitle.remote'
    : 'ai.workspace.approval.commandTitle.local';
}

function approvalDescriptionKey(approval: AiPendingApproval, command: string | null): LocaleKey {
  if (!command) return 'ai.workspace.approval.description';
  return approval.target?.kind === 'remote'
    ? 'ai.workspace.approval.commandDescription.remote'
    : 'ai.workspace.approval.commandDescription.local';
}

function ApprovalCommandPreview({ text, label, copyLabel, trailingMeta }: {
  readonly text: string;
  readonly label: string;
  readonly copyLabel: string;
  readonly trailingMeta?: React.ReactNode;
}) {
  const viewportRef = useRef<HTMLPreElement>(null);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <p className="shrink-0 text-xs font-medium text-muted-foreground" data-slot="ai-approval-command-label">{label}</p>
        {trailingMeta}
      </div>
      <div className="ai-approval-command ai-approval-command-card ai-tool-content-region relative min-w-0 overflow-hidden" data-ai-copy-region>
        <pre ref={viewportRef} className={cn(AI_CONTENT_CODE_CLASS, 'max-h-65 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]')} tabIndex={0} aria-label={label}><code>{text}</code></pre>
        <AiToolCopyButton text={text} label={copyLabel} />
        <AiNativeCodeFade viewportRef={viewportRef} text={text} />
      </div>
    </div>
  );
}

const BLOCKED_SESSION_EXECUTABLES = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ash', 'ksh', 'csh', 'tcsh',
  'cmd', 'cmd.exe', 'powershell', 'pwsh',
  'python', 'python3', 'node', 'deno', 'bun', 'ruby', 'perl', 'php', 'lua',
  'awk', 'sed', 'xargs', 'env',
  'sudo', 'su', 'doas', 'pkexec', 'runuser',
  'rm', 'rmdir', 'mv', 'dd', 'mkfs', 'wipefs', 'chmod', 'chown', 'chgrp',
  'kill', 'killall', 'pkill', 'shutdown', 'reboot', 'halt',
  'curl', 'wget', 'nc', 'ncat', 'ssh', 'scp', 'rsync',
]);

const SUBCOMMAND_SESSION_CLIS = new Set([
  'git', 'cargo', 'npm', 'pnpm', 'yarn', 'docker', 'kubectl', 'systemctl',
  'journalctl', 'brew', 'apt', 'apt-get', 'dnf', 'yum', 'pacman', 'uv', 'pip',
  'go', 'rustup', 'make', 'just', 'gh', 'glab', 'terraform', 'helm',
]);

const BLOCKED_SESSION_SUBCOMMANDS = new Set([
  'push', 'reset', 'clean', 'rebase', 'checkout', 'rm', 'rmi', 'prune', 'delete',
  'apply', 'destroy', 'exec', 'run', 'publish', 'install', 'uninstall', 'remove',
  'purge', 'stop', 'restart', 'disable', 'mask', 'config', 'remote',
]);

const ALLOWLISTABLE_NON_COMMAND_TOOLS = new Set([
  'read_file', 'list_directory', 'search_text',
  'inspect_host', 'inspect_service', 'query_logs', 'diagnose_endpoint', 'probe_http',
  'write_file', 'edit_file', 'apply_patch',
]);

const PERSISTENT_HOST_READONLY_TOOLS = new Set([
  'read_file', 'list_directory', 'search_text',
  'inspect_host', 'inspect_service', 'query_logs', 'diagnose_endpoint', 'probe_http',
]);

const CONVERGENCE_NUDGE_THRESHOLD = 3;

interface PersistentHostAllowCandidate {
  readonly profileId: string;
  readonly ruleKind: ProfileApprovalRuleKind;
  readonly ruleKey: string;
}

function derivePersistentHostAllowCandidate(
  approval: AiPendingApproval,
  argumentRecord: Record<string, unknown> | null,
  command: string | null,
  sessionAllowLabel: string | null,
): PersistentHostAllowCandidate | null {
  if (!sessionAllowLabel) return null;
  const target = approval.target;
  const profileId = target?.profileId?.trim();
  if (target?.kind !== 'remote' || !profileId) return null;
  const toolName = approval.toolName;
  if (toolName === 'exec_command' || toolName === 'terminal_execute' || toolName === 'run_terminal_command') {
    if (!command || argumentRecord?.elevated === true || argumentRecord?.background === true
      || argumentRecord?.sudoOperationId !== undefined) {
      return null;
    }
    return { profileId, ruleKind: 'commandPrefix', ruleKey: sessionAllowLabel };
  }
  if (PERSISTENT_HOST_READONLY_TOOLS.has(toolName)) {
    return { profileId, ruleKind: 'tool', ruleKey: toolName };
  }
  return null;
}

function deriveSessionAllowLabel(
  approval: AiPendingApproval,
  argumentRecord: Record<string, unknown> | null,
  command: string | null,
): string | null {
  if (approval.risk === 'destructive' || approval.prompt?.includes('Sensitive paths:')) {
    return null;
  }
  const toolName = approval.toolName;
  if (toolName === 'exec_command' || toolName === 'terminal_execute' || toolName === 'run_terminal_command') {
    if (!command || argumentRecord?.elevated === true || argumentRecord?.background === true
      || argumentRecord?.sudoOperationId !== undefined) {
      return null;
    }
    const trimmed = command.trim();
    if (!trimmed || trimmed.length > 2048 || /[;|&><`$(){}#~\n\r]/.test(trimmed)) {
      return null;
    }
    const tokens = trimmed.match(/"[^"]*"|'[^']*'|\S+/g);
    if (!tokens?.length) return null;
    const cleaned = tokens.map((token) => token.replace(/^['"]|['"]$/g, ''));
    if (cleaned.slice(1).some((arg) => arg.split(/[/\\]/).includes('..')
      || /(?:^|[/\\])(?:\.env(?:\.|$)|\.ssh|\.aws|\.gnupg|\.kube|id_rsa|id_ed25519|sudoers)/i.test(arg))) {
      return null;
    }
    const exe = cleaned[0].split(/[/\\]/).pop()?.toLowerCase() ?? '';
    if (!exe || BLOCKED_SESSION_EXECUTABLES.has(exe)) return null;
    if (SUBCOMMAND_SESSION_CLIS.has(exe)) {
      const sub = cleaned[1];
      if (!sub || sub.startsWith('-')) return null;
      const normalizedSub = sub.toLowerCase();
      if (BLOCKED_SESSION_SUBCOMMANDS.has(normalizedSub)) return null;
      return `${exe} ${normalizedSub}`;
    }
    return exe;
  }
  if (ALLOWLISTABLE_NON_COMMAND_TOOLS.has(toolName)) {
    return toolName;
  }
  return null;
}

export function AiApprovalPanel({
  approval,
  decision,
  error,
  argumentsLoading = false,
  argumentsError = null,
  onApprove,
  onReject,
}: AiApprovalPanelProps): React.ReactNode {
  const { t } = useI18n();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const rejectNoteRef = useRef<HTMLTextAreaElement>(null);
  const [parametersOpen, setParametersOpen] = useState(false);
  const [rejectNoteOpen, setRejectNoteOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState('');
  const pending = decision !== null;
  const rejectNoteTooLong = new TextEncoder().encode(rejectNote.trim()).length > MAX_REJECT_NOTE_BYTES;
  const command = argumentString(approval, 'command');
  const vimInsertion = approval.toolName === 'insert_vim_text';
  const inputKind = argumentString(approval, 'inputKind');
  const terminalInputText = approval.toolName === 'write_terminal_input' || vimInsertion
    ? argumentString(approval, 'text')
    : null;
  const terminalInput = terminalInputText !== null
    ? JSON.stringify(terminalInputText)
    : approval.toolName === 'write_terminal_input'
      ? argumentString(approval, 'key')
        ?? (inputKind === 'interrupt' ? inputKind : null)
      : null;
  const terminalMatchText = approval.toolName === 'wait_terminal'
    ? argumentString(approval, 'text')
    : null;
  const terminalMatch = terminalMatchText === null ? null : JSON.stringify(terminalMatchText);
  const argumentRecord = approval.arguments && typeof approval.arguments === 'object'
    && !Array.isArray(approval.arguments)
    ? approval.arguments as Record<string, unknown>
    : null;
  const elevated = command !== null && argumentRecord?.elevated === true;
  const commandImpactKey = elevated ? 'ai.workspace.approval.sudoImpact'
    : approval.commandSandbox === 'local' ? 'ai.workspace.approval.localSandboxImpact'
      : approval.commandSandbox === 'remote' ? 'ai.workspace.approval.remoteSandboxImpact'
        : 'ai.workspace.approval.unsandboxedImpact';
  const target = approval.target;
  const runner = argumentRecord?.sudoOperation && typeof argumentRecord.sudoOperation === 'object'
    ? argumentRecord.sudoOperation as Record<string, unknown> : null;
  const username = typeof runner?.runnerUsername === 'string' ? runner.runnerUsername : target?.username;
  const port = typeof runner?.runnerPort === 'number' ? runner.runnerPort : target?.port;
  const remoteAddress = username && target?.host && target.host !== 'local'
    ? `${username}@${target.host.includes(':') ? `[${target.host}]` : target.host}:${port ?? 22}`
    : null;
  const targetDescription = elevated && remoteAddress
    ? remoteAddress
    : remoteAddress && target?.label && !target.label.includes(target.host ?? '')
      ? `${target.label} (${remoteAddress})`
      : targetLabel(approval);
  const workingDirectory = trimmedArgumentString(approval, 'cwd')
    ?? target?.cwd
    ?? target?.rootPath
    ?? target?.localRoot
    ?? null;
  const approveLabelKey = approval.toolName === 'trash_file'
    ? 'ai.workspace.approval.action.trashFile'
    : elevated ? 'ai.workspace.approval.approveAndRun' : 'ai.workspace.approval.approveOnce';
  const approveLabel = t(approveLabelKey);
  const volatileArgumentsRequired = argumentRecord?.contentPersisted === false && (
    approval.toolName === 'write_terminal_input'
      ? inputKind === 'text' || inputKind === 'paste'
      : (approval.toolName === 'wait_terminal' || vimInsertion) && argumentRecord.textProvided === true
  );
  const volatileArgumentsMissing = volatileArgumentsRequired
    && (approval.toolName === 'write_terminal_input' || vimInsertion
      ? terminalInputText === null
      : terminalMatchText === null);
  const volatileArgumentsError = argumentsError
    ?? (volatileArgumentsMissing && !argumentsLoading
      ? t('ai.workspace.approval.previewUnavailable')
      : null);
  const exactValue = elevated ? `sudo -- ${command}` : command ?? terminalInput ?? terminalMatch;
  const action = approvalToolActionLabel(approval.toolName, t, { detailedVim: true });
  const actionPath = argumentString(approval, 'path');
  const searchQuery = approval.toolName === 'search_text' ? argumentString(approval, 'query') : null;
  const exactValueLabel = command
    ? 'ai.workspace.approval.command'
    : vimInsertion ? 'ai.workspace.approval.vimText'
    : terminalMatch
      ? 'ai.workspace.approval.terminalMatch'
      : 'ai.workspace.approval.terminalInput';
  const intent = intentLabel(approval);
  const titleKey = approvalTitleKey(approval, command);
  const remoteAllowOnce = titleKey === 'ai.workspace.approval.commandTitle.remote'
    && approveLabelKey === 'ai.workspace.approval.approveOnce';
  const descriptionKey = approvalDescriptionKey(approval, command);
  const riskKeys = APPROVAL_RISK_KEYS[approval.risk];
  const recoverableDeletion = approval.toolName === 'trash_file';
  const destructive = approval.risk === 'destructive' && !recoverableDeletion;
  const sessionAllowLabel = useMemo(
    () => deriveSessionAllowLabel(approval, argumentRecord, command),
    [approval, argumentRecord, command],
  );
  const sessionAllowDisplayLabel = sessionAllowLabel
    ? (approvalToolShortLabel(sessionAllowLabel, t) ?? sessionAllowLabel)
    : null;
  const persistentHostCandidate = useMemo(
    () => derivePersistentHostAllowCandidate(approval, argumentRecord, command, sessionAllowLabel),
    [approval, argumentRecord, command, sessionAllowLabel],
  );
  const [priorManualApprovals, setPriorManualApprovals] = useState(0);
  useEffect(() => {
    setPriorManualApprovals(0);
    if (!persistentHostCandidate || !isTauriRuntime()) return;
    let cancelled = false;
    void invokeProfileApprovalRuleCount(persistentHostCandidate)
      .then((count) => {
        if (!cancelled) setPriorManualApprovals(count);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [persistentHostCandidate]);
  const diffPreview = useMemo(() => {
    if (volatileArgumentsMissing) return null;
    const variant = classifyAiTool(approval.toolName);
    if (variant !== 'edit' && variant !== 'write') return null;
    const syntheticNode: AiToolNode = {
      kind: 'tool',
      key: `approval-preview:${approval.approvalId}`,
      sourceKind: 'agent',
      sessionId: approval.sessionId,
      turnId: approval.turnId,
      stepId: approval.stepId,
      firstSeq: 0,
      lastSeq: 0,
      timestamp: '',
      callId: approval.callId,
      name: approval.toolName,
      nativeName: approval.toolName,
      title: approval.toolName,
      summary: '',
      state: 'approval',
      effect: approval.effect,
      durationMs: null,
      detailRef: {
        kind: 'agentTool',
        sessionId: approval.sessionId,
        callId: approval.callId,
        turnId: approval.turnId,
        stepId: approval.stepId,
      },
      evidenceRefs: approval.evidenceRefs,
      input: approval.arguments,
      output: null,
      error: null,
      target: approval.target,
      idempotency: null,
      approval: null,
    };
    const model = toolDiffPreview(syntheticNode);
    return model ? { node: syntheticNode, model } : null;
  }, [approval, volatileArgumentsMissing]);

  const openRejectNote = (): void => {
    setRejectNoteOpen(true);
    requestAnimationFrame(() => {
      rejectNoteRef.current?.scrollIntoView?.({ block: 'nearest' });
      rejectNoteRef.current?.focus({ preventScroll: true });
    });
  };
  const submitRejectWithNote = (): void => {
    if (pending || rejectNoteTooLong) return;
    const trimmed = rejectNote.trim();
    onReject(trimmed || undefined);
  };

  useEffect(() => {
    const active = document.activeElement;
    // Never yank keyboard focus out of an active terminal session when an
    // approval card appears in a side-by-side AI panel.
    if (active instanceof Element && active.closest('.xterm')) return;
    headingRef.current?.focus({ preventScroll: true });
  }, [approval.approvalId]);

  const approvalTitleId = useId();
  const approvalDescriptionId = useId();
  return (
    <Card
      className="ai-approval-panel grid min-h-0 max-h-[min(600px,72dvh)] min-w-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-0 py-0"
      size="sm"
      role="group"
      aria-labelledby={approvalTitleId}
      aria-describedby={approvalDescriptionId}
      data-slot="ai-approval-panel"
      data-approval-id={approval.approvalId}
      onKeyDown={(event) => {
        if (rejectNoteOpen || pending || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
          return;
        }
        const targetEl = event.target instanceof HTMLElement ? event.target : null;
        if (targetEl?.closest('textarea, input, [contenteditable="true"]')) return;
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
          if (volatileArgumentsMissing) return;
          event.preventDefault();
          event.stopPropagation();
          onApprove();
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onReject();
        }
      }}
    >
      <CardHeader className="ai-approval-panel-header shrink-0 gap-2 px-4 py-3 has-data-[slot=card-action]:grid-cols-1 @min-[480px]/ai-workspace:has-data-[slot=card-action]:grid-cols-[minmax(0,1fr)_auto]">
        <div className="flex min-w-0 items-start gap-1">
          <span className="flex h-7 w-6 shrink-0 items-center justify-center text-app-warning" aria-hidden="true">
            <ShieldAlertIcon />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <CardTitle className="ai-approval-panel-title">
              <h3 id={approvalTitleId} ref={headingRef} tabIndex={-1} className="outline-none">
                <AiContentTitle>{t(titleKey, { tool: approval.toolName })}</AiContentTitle>
              </h3>
            </CardTitle>
            <CardDescription id={approvalDescriptionId} className="break-words">
              <AiContentTitle>{t(descriptionKey, { target: targetDescription })}</AiContentTitle>
            </CardDescription>
          </div>
        </div>
        <CardAction className="col-start-1 row-span-1 row-start-auto justify-self-start pl-7 @min-[480px]/ai-workspace:col-start-2 @min-[480px]/ai-workspace:row-start-1 @min-[480px]/ai-workspace:pl-0">
          <Badge
            variant={destructive ? 'destructive' : 'secondary'}
            className={!destructive ? (recoverableDeletion ? BADGE_TONES.sky : BADGE_TONES.amber) : undefined}
          >
            {t(recoverableDeletion ? 'ai.workspace.approval.trashRecoveryLabel' : riskKeys.label)}
          </Badge>
        </CardAction>
      </CardHeader>

      <ScrollArea className="flex max-h-65 min-h-0 min-w-0 flex-col" viewportRender={<div className="h-auto min-h-0 flex-1" />}>
        <ScrollAreaContent style={{ minWidth: 0 }}>
          <CardContent className="flex min-w-0 flex-col gap-3 px-4 pb-2">
            {(!exactValue || vimInsertion) && (
              <div className="flex min-w-0 flex-col gap-1" data-slot="ai-approval-action">
                <p className="text-xs font-medium text-muted-foreground">{t('ai.workspace.approval.action')}</p>
                <p className="break-words text-sm">{action}</p>
                {actionPath && (
                  <div className="ai-approval-command ai-tool-content-region relative min-w-0 overflow-hidden" data-ai-copy-region>
                    <pre className={cn(AI_CONTENT_CODE_CLASS, 'max-h-65 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]')} tabIndex={0}><code>{actionPath}</code></pre>
                    <AiToolCopyButton text={actionPath} label={t('ai.workspace.tool.copyInput')} />
                  </div>
                )}
                {searchQuery && <p className="whitespace-pre-wrap break-words text-sm">{t('ai.workspace.approval.query', { query: searchQuery })}</p>}
              </div>
            )}

            {!command && approval.target && (
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">{t('ai.workspace.approval.target')}</p>
                <p className="break-words text-sm">{targetLabel(approval)}</p>
              </div>
            )}

            {exactValue && (command ? (
              <ApprovalCommandPreview
                text={exactValue}
                label={t(exactValueLabel)}
                copyLabel={t('ai.workspace.tool.copyCommand')}
                trailingMeta={workingDirectory ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <p className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" data-slot="ai-approval-cwd">
                          {workingDirectory}
                        </p>
                      }
                    />
                    <TooltipContent className="max-w-[min(28rem,var(--available-width))] break-all font-mono">
                      {workingDirectory}
                    </TooltipContent>
                  </Tooltip>
                ) : undefined}
              />
            ) : (
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">{t(exactValueLabel)}</p>
                <div className="ai-approval-command ai-tool-content-region relative min-w-0 overflow-hidden" data-ai-copy-region>
                  <pre className={cn(AI_CONTENT_CODE_CLASS, 'max-h-65 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]')} tabIndex={0}><code>{exactValue}</code></pre>
                  <AiToolCopyButton text={exactValue} label={t('ai.workspace.tool.copyInput')} />
                </div>
              </div>
            ))}

            {volatileArgumentsMissing && argumentsLoading && !volatileArgumentsError && (
              <Alert variant="info" size="sm" role="status">
                <Spinner aria-hidden="true" data-icon="inline-start" />
                <AlertDescription>{t('ai.workspace.approval.previewLoading')}</AlertDescription>
              </Alert>
            )}

            {volatileArgumentsError && (
              <AiErrorNotice title={t('ai.workspace.approval.previewUnavailableTitle')}>
                {aiErrorMessage(volatileArgumentsError, t)}
              </AiErrorNotice>
            )}

            {diffPreview && (
              <div className="flex min-w-0 flex-col gap-1" data-slot="ai-approval-diff-preview">
                <p className="text-xs font-medium text-muted-foreground">{t('ai.workspace.approval.changesPreview')}</p>
                <AiToolExpandedContent
                  node={diffPreview.node}
                  compact
                  showCopyActions={false}
                  showInput={false}
                  hideHeader
                  foldContext
                  scrollable
                  diffModel={diffPreview.model}
                />
              </div>
            )}

            {intent && (
              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">{t('ai.workspace.approval.intent')}</p>
                <p className="break-words text-sm">{intent}</p>
              </div>
            )}

            <Alert
              variant={destructive ? 'destructiveSubtle' : 'warning'}
              size="sm"
              role="note"
            >
              <ShieldAlertIcon aria-hidden="true" />
              <AlertDescription className="flex flex-wrap items-center gap-x-1">
                <span className="font-medium">{t('ai.workspace.approval.impact')}</span>
                <span>{t(approval.toolName === 'trash_file' ? 'ai.workspace.approval.trashImpact' : riskKeys.description)}</span>
                {command && <span>{t(commandImpactKey)}</span>}
              </AlertDescription>
            </Alert>

            {!volatileArgumentsMissing && approval.arguments !== undefined && approval.arguments !== null && (
              <Collapsible open={parametersOpen} onOpenChange={setParametersOpen}>
                <CollapsibleTrigger
                  render={(
                    <Button variant="ghost" size="xs" className="self-start" aria-expanded={parametersOpen}>
                      {t('ai.workspace.approval.fullParameters')}
                      <ChevronDownIcon className={cn('size-3 transition-transform', parametersOpen && 'rotate-180')} aria-hidden="true" data-icon="inline-end" />
                    </Button>
                  )}
                />
                <CollapsibleContent>
                  <div className="ai-approval-command ai-tool-content-region relative mt-1.5 min-w-0 overflow-hidden" data-ai-copy-region data-slot="ai-approval-full-parameters">
                    <pre className={cn(AI_CONTENT_CODE_CLASS, 'max-h-56 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]')} tabIndex={0}>
                      <code>{typeof approval.arguments === 'string' ? approval.arguments : JSON.stringify(approval.arguments, null, 2)}</code>
                    </pre>
                    <AiToolCopyButton
                      text={typeof approval.arguments === 'string' ? approval.arguments : JSON.stringify(approval.arguments, null, 2)}
                      label={t('ai.workspace.tool.copyInput')}
                    />
                  </div>
                </CollapsibleContent>
              </Collapsible>
            )}

            {error && (
              <AiErrorNotice title={t('ai.workspace.recovery.title')}>
                {aiErrorMessage(error, t)}
              </AiErrorNotice>
            )}
            {persistentHostCandidate && priorManualApprovals >= CONVERGENCE_NUDGE_THRESHOLD && !volatileArgumentsMissing && (
              <Alert variant="info" size="sm" data-testid="ai-approval-convergence-hint">
                <InfoIcon aria-hidden="true" />
                <AlertDescription>
                  {t('ai.workspace.approval.convergenceHint', {
                    count: priorManualApprovals,
                    rule: sessionAllowDisplayLabel ?? persistentHostCandidate.ruleKey,
                  })}
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </ScrollAreaContent>
      </ScrollArea>

      <CardFooter
        className={cn(
          'ai-approval-panel-footer shrink-0 px-4 pb-3',
          rejectNoteOpen ? 'flex-col items-stretch gap-2 pt-1' : 'flex-wrap justify-end gap-2 pt-2',
        )}
      >
        {rejectNoteOpen ? (
          <>
            <Field className="gap-1" data-invalid={rejectNoteTooLong || undefined} data-slot="ai-approval-reject-note">
              <FieldLabel htmlFor={`${approval.approvalId}-reject-note`} className="sr-only">
                {t('ai.workspace.approval.rejectNoteLabel')}
              </FieldLabel>
              <InputGroup
                variant="transparent"
                className="ai-panel-note-input h-auto min-h-0 items-start"
                onClick={(event) => {
                  if (event.target === event.currentTarget) {
                    rejectNoteRef.current?.focus();
                  }
                }}
              >
                <InputGroupTextarea
                  ref={rejectNoteRef}
                  id={`${approval.approvalId}-reject-note`}
                  className="ai-panel-note-textarea min-h-[54px] max-h-28 w-full flex-1 resize-none overflow-y-auto px-3 py-2 [field-sizing:content]"
                  rows={2}
                  disabled={pending}
                  value={rejectNote}
                  aria-invalid={rejectNoteTooLong || undefined}
                  maxLength={MAX_REJECT_NOTE_BYTES}
                  placeholder={t('ai.workspace.approval.rejectNotePlaceholder')}
                  onChange={(event) => setRejectNote(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      setRejectNoteOpen(false);
                      requestAnimationFrame(() => headingRef.current?.focus({ preventScroll: true }));
                      return;
                    }
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      submitRejectWithNote();
                    }
                  }}
                />
              </InputGroup>
              {rejectNoteTooLong && (
                <FieldError>{t('ai.workspace.approval.rejectNoteTooLong')}</FieldError>
              )}
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="ai-panel-note-hint @max-[380px]/ai-workspace:hidden">
                {t('ai.workspace.skillProposal.revisionHint')}
              </span>
              <div className="ml-auto flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => setRejectNoteOpen(false)}
                >
                  {t('ai.workspace.approval.rejectBack')}
                </Button>
                <Button
                  size="sm"
                  variant="default"
                  disabled={pending || rejectNoteTooLong}
                  aria-busy={decision === 'reject' || undefined}
                  onClick={submitRejectWithNote}
                  aria-label={t('ai.workspace.approval.rejectSubmit')}
                >
                  <AiSubmissionButtonLabel label={t('ai.workspace.approval.rejectSubmit')} busy={decision === 'reject'} />
                </Button>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button size="sm" variant="outline" disabled={pending} aria-busy={decision === 'reject' || undefined} onClick={() => onReject()} aria-label={t('ai.workspace.approval.reject')}>
                <AiSubmissionButtonLabel label={t('ai.workspace.approval.reject')} busy={decision === 'reject'} />
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={openRejectNote}
                aria-label={t('ai.workspace.approval.rejectWithNote')}
              >
                {t('ai.workspace.approval.rejectWithNote')}
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {sessionAllowLabel && !volatileArgumentsMissing && (
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending || argumentsLoading}
                        onClick={() => onApprove({ allowForSession: true })}
                        aria-label={t('ai.workspace.approval.allowForSession')}
                      >
                        {t('ai.workspace.approval.allowForSession')}
                      </Button>
                    )}
                  />
                  <TooltipContent className="max-w-72">
                    {t('ai.workspace.approval.allowForSessionTooltip', { rule: sessionAllowDisplayLabel ?? sessionAllowLabel })}
                  </TooltipContent>
                </Tooltip>
              )}
              {persistentHostCandidate && !volatileArgumentsMissing && (
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={pending || argumentsLoading}
                        onClick={() => {
                          notifyAgentApprovalRulesUpdated();
                          onApprove({ allowForHost: true });
                        }}
                        aria-label={t('ai.workspace.approval.allowForHost')}
                      >
                        {t('ai.workspace.approval.allowForHost')}
                      </Button>
                    )}
                  />
                  <TooltipContent className="max-w-72">
                    {t('ai.workspace.approval.allowForHostTooltip', { rule: sessionAllowDisplayLabel ?? persistentHostCandidate.ruleKey })}
                  </TooltipContent>
                </Tooltip>
              )}
              <Button
                size="sm"
                variant="warning"
                data-remote-allow-once={remoteAllowOnce || undefined}
                disabled={pending || volatileArgumentsMissing}
                aria-busy={decision === 'approve' || argumentsLoading || undefined}
                onClick={() => onApprove()}
                aria-label={approveLabel}
              >
                <AiSubmissionButtonLabel label={approveLabel} busy={decision === 'approve'} />
              </Button>
            </div>
          </>
        )}
      </CardFooter>
      <span className="sr-only" aria-live="polite">
        {pending ? t('ai.workspace.approval.pending') : error}
      </span>
    </Card>
  );
}
