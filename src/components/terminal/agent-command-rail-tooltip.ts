import { t } from '@/locales';
import { agentTerminalCommandMeta, type AgentTerminalCommandMeta } from './agent-terminal-command-meta';
import { agentTerminalLeaseState } from './agent-terminal-lease-state';

export interface AgentCommandRailTooltipTarget {
  sessionId: string;
  operationId: string;
  state?: 'typing' | 'settled';
}

function formatTimeOfDay(unixMs: number): string {
  const date = new Date(unixMs);
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${hours}:${minutes}:${seconds}`;
}

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return t('terminal.agentCommand.durationMs', { ms: Math.round(durationMs) });
  }
  return t('terminal.agentCommand.durationSeconds', { seconds: (durationMs / 1000).toFixed(1) });
}

function resolveStatusDisplay(
  state: 'typing' | 'settled' | undefined,
  meta: AgentTerminalCommandMeta | undefined,
  isCurrentLease: boolean,
): { label: string; tone: 'ok' | 'error' | 'active' | 'neutral' } {
  if (state === 'typing') {
    return { label: t('terminal.agentCommand.statusTyping'), tone: 'active' };
  }
  if (meta?.status === 'completed') {
    if (meta.handedOffToUser) {
      return { label: t('terminal.agentCommand.statusRunning'), tone: 'active' };
    }
    if (meta.exitCode !== undefined) {
      return {
        label: t('terminal.agentCommand.statusExitCode', { code: meta.exitCode }),
        tone: meta.exitCode === 0 ? 'ok' : 'error',
      };
    }
    return { label: t('terminal.agentCommand.statusExecuted'), tone: 'ok' };
  }
  if (meta?.status === 'failed') {
    if (meta.exitCode !== undefined) {
      return {
        label: t('terminal.agentCommand.statusExitCode', { code: meta.exitCode }),
        tone: 'error',
      };
    }
    return { label: t('terminal.agentCommand.statusFailed'), tone: 'error' };
  }
  if (meta?.status === 'timedOut') {
    return { label: t('terminal.agentCommand.statusTimedOut'), tone: 'error' };
  }
  if (meta?.status === 'cancelled') {
    return { label: t('terminal.agentCommand.statusCancelled'), tone: 'neutral' };
  }
  if (meta?.status === 'rejected') {
    return { label: t('terminal.agentCommand.statusRejected'), tone: 'error' };
  }
  if (meta?.status === 'uncertain') {
    return { label: t('terminal.agentCommand.statusUncertain'), tone: 'neutral' };
  }
  if (isCurrentLease) {
    return { label: t('terminal.agentCommand.statusRunning'), tone: 'active' };
  }
  return { label: t('terminal.agentCommand.statusExecuted'), tone: 'neutral' };
}

/** Renders Agent command metadata (never PTY/command text) into the gutter hover tooltip. */
export function renderAgentCommandRailTooltip(
  tooltipElement: HTMLDivElement,
  target: AgentCommandRailTooltipTarget,
): void {
  const meta = agentTerminalCommandMeta.get(target.operationId);
  const currentLease = agentTerminalLeaseState.get(target.sessionId);
  const isCurrentLease = currentLease?.operationId === target.operationId;
  const body = document.createElement('div');
  body.className = 'terminal-agent-command-tooltip-body';

  if (meta?.explanation) {
    const summary = document.createElement('div');
    summary.className = 'terminal-agent-command-tooltip-summary';
    summary.textContent = meta.explanation;
    body.appendChild(summary);
  }

  const rows = document.createElement('div');
  rows.className = 'terminal-agent-command-tooltip-rows';
  const appendRow = (labelText: string, valueNode: HTMLElement) => {
    const label = document.createElement('span');
    label.className = 'terminal-agent-command-tooltip-label';
    label.textContent = labelText;
    const value = document.createElement('span');
    value.className = 'terminal-agent-command-tooltip-value';
    value.appendChild(valueNode);
    rows.appendChild(label);
    rows.appendChild(value);
  };

  const source = document.createElement('span');
  source.className = 'terminal-agent-command-tooltip-source';
  const dot = document.createElement('span');
  dot.className = 'terminal-agent-command-tooltip-dot';
  dot.setAttribute('aria-hidden', 'true');
  source.appendChild(dot);
  const sourceLabel = document.createElement('span');
  sourceLabel.textContent = meta?.sessionTitle
    ? t('terminal.agentCommand.sourceWithSession', { session: meta.sessionTitle })
    : t('terminal.agentCommand.source');
  source.appendChild(sourceLabel);
  appendRow(t('terminal.agentCommand.fieldSource'), source);

  const status = resolveStatusDisplay(target.state, meta, isCurrentLease);
  const outcome = document.createElement('span');
  outcome.className = 'terminal-agent-command-tooltip-outcome';
  const statusEl = document.createElement('span');
  statusEl.className = 'terminal-agent-command-tooltip-status';
  statusEl.dataset.tone = status.tone;
  statusEl.textContent = status.label;
  outcome.appendChild(statusEl);

  if (meta?.durationMs !== undefined && target.state !== 'typing') {
    const sep = document.createElement('span');
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';
    outcome.appendChild(sep);
    const durationEl = document.createElement('span');
    durationEl.className = 'terminal-agent-command-tooltip-time';
    durationEl.textContent = formatDuration(meta.durationMs);
    outcome.appendChild(durationEl);
  }
  appendRow(t('terminal.agentCommand.fieldStatus'), outcome);

  if (meta?.startedAtUnixMs !== undefined) {
    const timeEl = document.createElement('span');
    timeEl.className = 'terminal-agent-command-tooltip-time';
    timeEl.textContent = formatTimeOfDay(meta.startedAtUnixMs);
    appendRow(t('terminal.agentCommand.fieldTime'), timeEl);
  }

  if (meta?.cwd) {
    const cwdEl = document.createElement('span');
    cwdEl.className = 'terminal-agent-command-tooltip-cwd';
    cwdEl.textContent = meta.cwd;
    appendRow(t('terminal.agentCommand.fieldDirectory'), cwdEl);
  }

  body.appendChild(rows);
  tooltipElement.replaceChildren(body);
}
