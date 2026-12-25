import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiWorkspaceRoot } from '@/components/ai/workspace/ai-workspace-root';
import { agentSessionView } from '@/lib/ai/agent-session-adapter';
import { createAiComposerState } from '@/lib/ai/composer-machine';
import { initI18n } from '@/locales';
import { useAppStore } from '@/stores/appStore';
import { agentSessionEventFixture, sessionEvent } from '@/tests/fixtures/agent-session';

function waitingView(secondTurn = false) {
  const completedStep = agentSessionEventFixture.findIndex((event) => event.type === 'step/end');
  const events = agentSessionEventFixture.slice(0, completedStep + 1);
  const firstCall = events.find((event) => event.type === 'tool/call');
  if (!firstCall || firstCall.type !== 'tool/call') throw new Error('Missing tool fixture');
  const push = (draft: Parameters<typeof sessionEvent>[1]) => events.push(sessionEvent(events.length, draft));
  const turnId = secondTurn ? 'turn-2' : 'turn-1';
  const stepId = 'step-2';
  if (secondTurn) {
    push({ type: 'turn/end', turnId: 'turn-1', data: { reason: 'completed' } });
    push({ type: 'turn/start', turnId });
  }
  push({ type: 'step/start', turnId, stepId });
  const call = {
    ...firstCall.data.call,
    arguments: { command: 'systemctl restart nginx' },
    effect: 'stateChange' as const,
  };
  push({ type: 'tool/call', turnId, stepId, data: { call } });
  push({
    type: 'tool/approval', turnId, stepId,
    data: {
      requestId: 'request-2', callId: call.callId, approvalId: 'approval-2',
      status: 'requested', risk: 'stateChange', prompt: 'Restart nginx?',
    },
  });
  return agentSessionView({
    events, lastCommittedSeq: events.length - 1, hasTerminalEvent: false,
    snapshot: {
      header: { sessionId: 'session-fixture', taskId: 'task-fixture', goal: 'Check nginx', executionSurface: 'direct', createdAtUnixMs: 1_000 },
      status: 'waiting', ended: false, archived: false, eventCount: events.length,
      surface: { generation: 0, messages: [] }, inbox: { nextTurn: [], nextStep: [] }, task: { evidence: [] },
      recovery: { kind: 'waitingApproval', status: 'none', summary: 'Waiting', lastCommittedSeq: events.length - 1 },
    },
  });
}

beforeEach(async () => {
  useAppStore.setState({ locale: 'en-US' });
  await initI18n('en-US');
});
afterEach(cleanup);

describe('approval identity across repeated tool calls', () => {
  it.each([false, true])('uses the pending command metadata (second turn: %s)', (secondTurn) => {
    const view = waitingView(secondTurn);
    expect(view.pendingApproval).toMatchObject({
      sessionId: 'session-fixture', turnId: secondTurn ? 'turn-2' : 'turn-1', stepId: 'step-2',
      requestId: 'request-2', callId: 'call-health', approvalId: 'approval-2',
      toolName: 'run_terminal_command', arguments: { command: 'systemctl restart nginx' },
      effect: 'stateChange', risk: 'stateChange', evidenceRefs: [],
    });
  });

  it('expands the pending command full parameters inline inside the approval card', async () => {
    const user = userEvent.setup();
    const view = waitingView();
    const { container } = render(<AiWorkspaceRoot
      view={view}
      scope="terminal"
      composerState={createAiComposerState({
        phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true, sessionId: 'session-fixture',
      })}
    />);
    const detailsButton = screen.getByRole('button', { name: 'View technical details' });
    expect(detailsButton).toHaveAttribute('aria-expanded', 'false');
    await user.click(detailsButton);
    expect(detailsButton).toHaveAttribute('aria-expanded', 'true');
    const parametersRegion = container.querySelector('[data-slot="ai-approval-full-parameters"]');
    expect(parametersRegion).toBeInTheDocument();
    expect(parametersRegion?.textContent).toContain('systemctl restart nginx');
    expect(screen.queryByRole('button', { name: 'Allow for session' })).toBeNull();
  });

  it('supports allow-for-session on safe command prefixes and keyboard shortcuts inside the approval card', async () => {
    const user = userEvent.setup();
    const base = waitingView();
    const safeApproval = {
      ...base.pendingApproval!,
      arguments: { command: 'git status --short' },
    };
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const first = render(<AiWorkspaceRoot
      view={{ ...base, pendingApproval: safeApproval }}
      scope="terminal"
      composerState={createAiComposerState({
        phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true, sessionId: 'session-fixture',
      })}
      onApprove={onApprove}
      onReject={onReject}
    />);

    const allowSessionBtn = screen.getByRole('button', { name: 'Allow for session' });
    expect(allowSessionBtn).toBeVisible();
    await user.click(allowSessionBtn);
    expect(onApprove).toHaveBeenCalledWith({ allowForSession: true });
    first.unmount();

    const secondApproval = { ...safeApproval, approvalId: 'approval-3', callId: 'call-3' };
    onApprove.mockClear();
    const second = render(<AiWorkspaceRoot
      view={{ ...base, pendingApproval: secondApproval }}
      scope="terminal"
      composerState={createAiComposerState({
        phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true, sessionId: 'session-fixture',
      })}
      onApprove={onApprove}
      onReject={onReject}
    />);
    const approveBtn = screen.getByRole('button', { name: 'Allow once' });
    approveBtn.focus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(onApprove).toHaveBeenCalledTimes(1);
    second.unmount();

    const thirdApproval = { ...safeApproval, approvalId: 'approval-4', callId: 'call-4' };
    render(<AiWorkspaceRoot
      view={{ ...base, pendingApproval: thirdApproval }}
      scope="terminal"
      composerState={createAiComposerState({
        phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true, sessionId: 'session-fixture',
      })}
      onApprove={onApprove}
      onReject={onReject}
    />);
    const rejectBtn = screen.getByRole('button', { name: 'Cancel' });
    rejectBtn.focus();
    await user.keyboard('{Escape}');
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it('offers allow-for-host only for safe non-mutating rules on saved remote profiles', async () => {
    const user = userEvent.setup();
    const base = waitingView();
    const remoteTarget = {
      ...(base.pendingApproval!.target ?? { targetId: 'remote-1', sessionId: 'term-1' }),
      kind: 'remote' as const,
      profileId: 'prof-prod',
      host: 'prod.example.com',
      port: 22,
      username: 'ops',
    };
    const onApprove = vi.fn();

    const safeRemote = render(<AiWorkspaceRoot
      view={{
        ...base,
        pendingApproval: {
          ...base.pendingApproval!,
          approvalId: 'approval-host-1',
          callId: 'call-host-1',
          target: remoteTarget,
          arguments: { command: 'docker logs api --tail 50' },
        },
      }}
      scope="terminal"
      composerState={createAiComposerState({
        phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true, sessionId: 'session-fixture',
      })}
      onApprove={onApprove}
      onReject={vi.fn()}
    />);

    const allowHostBtn = screen.getByRole('button', { name: 'Always on host' });
    expect(allowHostBtn).toBeVisible();
    await user.click(allowHostBtn);
    expect(onApprove).toHaveBeenCalledWith({ allowForHost: true });
    safeRemote.unmount();

    // Mutating file tools can be allowed for session, never persisted across sessions for the host.
    render(<AiWorkspaceRoot
      view={{
        ...base,
        pendingApproval: {
          ...base.pendingApproval!,
          approvalId: 'approval-host-2',
          callId: 'call-host-2',
          toolName: 'edit_file',
          target: remoteTarget,
          arguments: { path: '/srv/app/config.yaml' },
        },
      }}
      scope="terminal"
      composerState={createAiComposerState({
        phase: 'waitingApproval', runtimeStatus: 'waiting', waitingApproval: true, sessionId: 'session-fixture',
      })}
      onApprove={vi.fn()}
      onReject={vi.fn()}
    />);

    expect(screen.getByRole('button', { name: 'Allow for session' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Always on host' })).toBeNull();
  });
});
