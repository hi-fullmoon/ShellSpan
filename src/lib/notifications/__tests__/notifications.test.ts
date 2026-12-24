import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatAgentNotificationContent } from '@/hooks/useDesktopNotifications';
import { OPEN_AGENT_SESSION_EVENT } from '@/lib/app-actions/types';
import { initI18n } from '@/locales';
import { AgentNotificationMonitor } from '@/lib/notifications/agent-notification-monitor';
import { navigateToNotificationTarget } from '@/lib/notifications/navigation';
import {
  isAgentSessionCurrentlyVisible,
  isTerminalSessionCurrentlyVisible,
  sanitizeNotificationText,
  shouldDeliverDesktopNotification,
} from '@/lib/notifications/policy';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { AgentSessionEvent } from '@/types/agent-session';

function baseEvent(overrides: { seq?: number; sessionId?: string; turnId?: string; stepId?: string } = {}) {
  return {
    version: 5 as const,
    seq: overrides.seq ?? 1,
    timeUnixMs: 1_760_000_000_000,
    sessionId: overrides.sessionId ?? 'agent-root',
    turnId: overrides.turnId ?? 'turn-1',
    ...(overrides.stepId ? { stepId: overrides.stepId } : {}),
  };
}

describe('desktop notification policy', () => {
  it('evaluates trigger policies and master/category toggles', () => {
    expect(shouldDeliverDesktopNotification({
      enabled: false,
      categoryEnabled: true,
      policy: 'always',
      windowFocused: false,
      targetVisible: false,
    })).toBe(false);

    expect(shouldDeliverDesktopNotification({
      enabled: true,
      categoryEnabled: false,
      policy: 'always',
      windowFocused: false,
      targetVisible: false,
    })).toBe(false);

    expect(shouldDeliverDesktopNotification({
      enabled: true,
      categoryEnabled: true,
      policy: 'whenUnfocusedOrHidden',
      windowFocused: true,
      targetVisible: true,
    })).toBe(false);

    expect(shouldDeliverDesktopNotification({
      enabled: true,
      categoryEnabled: true,
      policy: 'whenUnfocusedOrHidden',
      windowFocused: true,
      targetVisible: false,
    })).toBe(true);

    expect(shouldDeliverDesktopNotification({
      enabled: true,
      categoryEnabled: true,
      policy: 'whenWindowUnfocused',
      windowFocused: true,
      targetVisible: false,
    })).toBe(false);

    expect(shouldDeliverDesktopNotification({
      enabled: true,
      categoryEnabled: true,
      policy: 'whenWindowUnfocused',
      windowFocused: false,
      targetVisible: false,
    })).toBe(true);

    expect(shouldDeliverDesktopNotification({
      enabled: true,
      categoryEnabled: true,
      policy: 'always',
      windowFocused: true,
      targetVisible: true,
    })).toBe(true);
  });

  it('sanitizes C0/C1 control characters and avoids splitting surrogate pairs on truncation', () => {
    expect(sanitizeNotificationText('  hello\n\t\x07world  ')).toBe('hello world');
    expect(sanitizeNotificationText('line\u0085break\u009B[31m')).toBe('line break [31m');
    expect(sanitizeNotificationText('abcdefghij', 6)).toBe('abcde…');
    const truncatedEmoji = sanitizeNotificationText('ab😀cd', 4);
    expect(truncatedEmoji).toBe('ab…');
    expect(/[\uD800-\uDFFF]/.test(truncatedEmoji)).toBe(false);
  });

  it('checks terminal and agent session visibility across normal panel, focus mode, and settings dialog', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    useAgentWorkspaceStore.setState({ enabled: false, terminalOpen: true, conversationSessionId: null });
    useAppStore.setState({ activeSection: 'terminal', settingsDialogOpen: false });
    useTerminalStore.setState({ activeSessionId: 'term-1' });
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: true },
      activeSessionByScope: { workbench: null, terminal: 'agent-1', agentWorkspace: null },
    });

    expect(isTerminalSessionCurrentlyVisible('term-1')).toBe(true);
    expect(isAgentSessionCurrentlyVisible('agent-1')).toBe(true);
    expect(isAgentSessionCurrentlyVisible('agent-2')).toBe(false);

    useAppStore.setState({ settingsDialogOpen: true });
    expect(isTerminalSessionCurrentlyVisible('term-1')).toBe(false);
    expect(isAgentSessionCurrentlyVisible('agent-1')).toBe(false);
    useAppStore.setState({ settingsDialogOpen: false });

    useAiPanelStore.getState().setOpen(false, 'terminal');
    expect(isAgentSessionCurrentlyVisible('agent-1')).toBe(false);

    useAgentWorkspaceStore.setState({ enabled: true, terminalOpen: true, rightPaneTab: 'terminal', rightPaneMaximized: false, conversationSessionId: 'agent-workspace-agent-9' });
    useAiPanelStore.setState({
      activeSessionByScope: { workbench: null, terminal: null, agentWorkspace: 'agent-workspace-agent-9' },
    });
    expect(isAgentSessionCurrentlyVisible('agent-workspace-agent-9')).toBe(true);
    expect(isAgentSessionCurrentlyVisible('agent-1')).toBe(false);
    expect(isTerminalSessionCurrentlyVisible('term-1')).toBe(true);

    // Viewing a companion file/changes tab hides the terminal from visibility checks.
    useAgentWorkspaceStore.setState({ rightPaneTab: 'file' });
    expect(isTerminalSessionCurrentlyVisible('term-1')).toBe(false);

    // Maximizing the right pane hides the Focus agent panel from visibility checks.
    useAgentWorkspaceStore.setState({ rightPaneMaximized: true });
    expect(isAgentSessionCurrentlyVisible('agent-workspace-agent-9')).toBe(false);

    vi.restoreAllMocks();
  });
});

describe('AgentNotificationMonitor', () => {
  it('notifies for approval, question, sudo, completion, and failure with deduplication', () => {
    const monitor = new AgentNotificationMonitor();

    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 1 }),
      type: 'session/created',
      data: {
        taskId: 'task-1',
        goal: 'Deploy nginx config',
        executionSurface: 'direct',
        target: { kind: 'remote', targetId: 'terminal-term-1', sessionId: 'term-1', label: 'prod-1' },
      },
    })).toBeNull();

    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 2 }),
      type: 'session/renamed',
      data: { title: 'Nginx Rollout', previousRevision: 0, clientOperationId: 'op-1' },
    })).toBeNull();

    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 3 }),
      type: 'turn/start',
    })).toBeNull();

    const approval = monitor.observeSessionEvent({
      ...baseEvent({ seq: 4 }),
      type: 'tool/approval',
      data: {
        requestId: 'req-1',
        callId: 'call-1',
        approvalId: 'appr-1',
        status: 'requested',
        reason: 'Reload systemd service',
      },
    });
    expect(approval).toMatchObject({
      kind: 'approval',
      sessionId: 'agent-root',
      sessionTitle: 'Nginx Rollout',
      detail: 'Reload systemd service',
      urgency: 'critical',
      target: {
        type: 'agentSession',
        agentSessionId: 'agent-root',
        terminalSessionId: 'term-1',
      },
    });
    // Duplicate approval request is suppressed.
    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 5 }),
      type: 'tool/approval',
      data: {
        requestId: 'req-1',
        callId: 'call-1',
        approvalId: 'appr-1',
        status: 'requested',
      },
    })).toBeNull();

    const question = monitor.observeSessionEvent({
      ...baseEvent({ seq: 6 }),
      type: 'question/requested',
      data: {
        identity: {
          questionRequestId: 'q-1',
          sessionId: 'agent-root',
          turnId: 'turn-1',
          stepId: 'step-1',
          requestId: 'req-q1',
          callId: 'call-q1',
        },
        arguments: {
          questions: [{ id: 'q', header: 'Target host', question: 'Which environment?', multi_select: false, options: [] }],
        },
        provider: { routeId: 'r1', modelId: 'm1' },
      },
    });
    expect(question).toMatchObject({
      kind: 'question',
      sessionTitle: 'Nginx Rollout',
      detail: 'Target host',
      urgency: 'critical',
    });

    const sudo = monitor.observeSudoPrompt({
      state: 'requested',
      promptId: 'sudo-1',
      host: '10.0.0.5',
      port: 22,
      username: 'ops',
      command: 'systemctl reload nginx',
    });
    expect(sudo).toMatchObject({
      kind: 'sudo',
      account: 'ops@10.0.0.5:22',
      urgency: 'critical',
    });
    expect(monitor.observeSudoPrompt({
      state: 'requested',
      promptId: 'sudo-1',
      host: '10.0.0.5',
      port: 22,
      username: 'ops',
      command: 'systemctl reload nginx',
    })).toBeNull();
    expect(monitor.observeSudoPrompt({ state: 'closed', promptId: 'sudo-1' })).toBeNull();

    const completed = monitor.observeSessionEvent({
      ...baseEvent({ seq: 7 }),
      type: 'turn/end',
      data: { reason: 'completed' },
    });
    expect(completed).toMatchObject({
      kind: 'completed',
      sessionId: 'agent-root',
      sessionTitle: 'Nginx Rollout',
      urgency: 'normal',
    });
    // Subsequent session/ended for the same turn does not double-notify.
    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 8 }),
      type: 'session/ended',
      data: { status: 'completed' },
    })).toBeNull();

    // Next turn failure emits once.
    monitor.observeSessionEvent({
      ...baseEvent({ seq: 9, turnId: 'turn-2' }),
      type: 'turn/start',
    });
    const failed = monitor.observeSessionEvent({
      ...baseEvent({ seq: 10, turnId: 'turn-2' }),
      type: 'agent/status',
      data: { status: 'failed', reason: 'Connection dropped' },
    });
    expect(failed).toMatchObject({
      kind: 'failed',
      detail: 'Connection dropped',
      urgency: 'critical',
    });
    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 11, turnId: 'turn-2' }),
      type: 'session/ended',
      data: { status: 'failed', reason: 'Connection dropped' },
    })).toBeNull();
  });

  it('routes child subagent approvals directly to the child session and suppresses child completion notices', () => {
    const monitor = new AgentNotificationMonitor();
    monitor.observeSessionEvent({
      ...baseEvent({ seq: 1, sessionId: 'agent-parent' }),
      type: 'session/created',
      data: { taskId: 'task-p', goal: 'Parent task', executionSurface: 'direct' },
    });
    monitor.observeSessionEvent({
      ...baseEvent({ seq: 2, sessionId: 'agent-child' }),
      type: 'session/created',
      data: {
        taskId: 'task-c',
        goal: 'Child task',
        parentSessionId: 'agent-parent',
        executionSurface: 'direct',
      },
    });

    const childApproval = monitor.observeSessionEvent({
      ...baseEvent({ seq: 3, sessionId: 'agent-child' }),
      type: 'tool/approval',
      data: { requestId: 'child-req', callId: 'c1', status: 'requested' },
    });
    expect(childApproval).toMatchObject({
      kind: 'approval',
      sessionId: 'agent-child',
      sessionTitle: 'Parent task',
      target: {
        type: 'agentSession',
        agentSessionId: 'agent-child',
        rootSessionId: 'agent-parent',
      },
    });

    expect(monitor.observeSessionEvent({
      ...baseEvent({ seq: 4, sessionId: 'agent-child' }),
      type: 'turn/end',
      data: { reason: 'completed' },
    })).toBeNull();
  });

  it('deduplicates agent/status and session/ended failures when no turnId is present', () => {
    const monitor = new AgentNotificationMonitor();
    const withoutTurn = (seq: number) => ({
      version: 5 as const,
      seq,
      timeUnixMs: 1_760_000_000_000,
      sessionId: 'agent-restored',
    });

    const first = monitor.observeSessionEvent({
      ...withoutTurn(10),
      type: 'agent/status',
      data: { status: 'failed', reason: 'Approval expired' },
    });
    expect(first).toMatchObject({
      kind: 'failed',
      sessionId: 'agent-restored',
      detail: 'Approval expired',
      urgency: 'critical',
    });

    expect(monitor.observeSessionEvent({
      ...withoutTurn(11),
      type: 'session/ended',
      data: { status: 'failed', reason: 'Approval expired' },
    })).toBeNull();

    // Starting a new turn resets terminal notification suppression.
    monitor.observeSessionEvent({
      ...baseEvent({ seq: 12, sessionId: 'agent-restored', turnId: 'turn-retry' }),
      type: 'turn/start',
    });
    expect(monitor.observeSessionEvent({
      ...withoutTurn(13),
      type: 'agent/status',
      data: { status: 'failed', reason: 'Retry failed' },
    })).toMatchObject({
      kind: 'failed',
      detail: 'Retry failed',
    });
  });

  it('does not leak internal approval or failure reason codes into notification content', async () => {
    await initI18n('zh-CN');
    const monitor = new AgentNotificationMonitor();
    monitor.observeSessionEvent({
      ...baseEvent({ seq: 1 }),
      type: 'session/created',
      data: { taskId: 'task-1', goal: '检查 H115 服务', executionSurface: 'direct' },
    });

    const approval = monitor.observeSessionEvent({
      ...baseEvent({ seq: 2 }),
      type: 'tool/approval',
      data: {
        requestId: 'req-1',
        callId: 'call-1',
        approvalId: 'appr-1',
        status: 'requested',
        prompt: 'Allow exec_command on prod-web-01 for Session task task-1?\n\nNative effect: StateChange',
        reason: 'nativePolicyRequiresApproval',
      },
    });
    expect(approval).not.toBeNull();
    expect(approval?.detail).toBeUndefined();
    const formattedApproval = formatAgentNotificationContent(approval!);
    expect(formattedApproval.body).toContain('运行命令 · prod-web-01');
    expect(formattedApproval.body).not.toContain('nativePolicyRequiresApproval');

    const failed = monitor.observeSessionEvent({
      ...baseEvent({ seq: 3 }),
      type: 'agent/status',
      data: {
        status: 'failed',
        reason: 'stepLimitExceeded: maximum 24 Steps per Turn',
      },
    });
    expect(failed).not.toBeNull();
    const formattedFailure = formatAgentNotificationContent(failed!);
    expect(formattedFailure.body).toContain('24');
    expect(formattedFailure.body).not.toContain('stepLimitExceeded');

    monitor.observeSessionEvent({
      ...baseEvent({ seq: 4, turnId: 'turn-2' }),
      type: 'turn/start',
    });
    const bareCodeFailure = monitor.observeSessionEvent({
      ...baseEvent({ seq: 5, turnId: 'turn-2' }),
      type: 'agent/status',
      data: {
        status: 'failed',
        reason: 'LOCAL_SANDBOX_UNAVAILABLE',
      },
    });
    expect(bareCodeFailure).not.toBeNull();
    const formattedBareCode = formatAgentNotificationContent(bareCodeFailure!);
    expect(formattedBareCode.body).not.toContain('LOCAL_SANDBOX_UNAVAILABLE');
    expect(formattedBareCode.body).toContain('沙箱');
  });
});

describe('navigateToNotificationTarget', () => {
  beforeEach(() => {
    useAppStore.setState({
      activeSection: 'workbench',
      settingsDialogOpen: true,
      activeSettingsSection: 'general',
    });
    useAgentWorkspaceStore.setState({
      enabled: false,
      hasOpened: false,
      terminalOpen: true,
      targetSessionId: null,
      conversationSessionId: null,
    });
    useAiPanelStore.setState({
      panelOpenBySection: { workbench: false, terminal: false },
      activeSessionByScope: { workbench: null, terminal: null, agentWorkspace: null },
      pendingOpenSessionId: null,
    });
    useTerminalStore.setState({
      sessions: [
        {
          sessionId: 'term-1',
          host: '10.0.0.1',
          port: 22,
          username: 'root',
          title: 'prod-1',
          status: 'connected',
        },
      ],
      activeSessionId: null,
    });
  });

  it('opens terminal AI panel, activates bound terminal, closes settings, and requests the session', async () => {
    const received: string[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<{ sessionId: string }>).detail.sessionId);
    };
    window.addEventListener(OPEN_AGENT_SESSION_EVENT, listener);

    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'agent-42',
      terminalSessionId: 'term-1',
    });

    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('term-1');
    expect(useAiPanelStore.getState().panelOpenBySection.terminal).toBe(true);
    expect(useAiPanelStore.getState().pendingOpenSessionId).toBe('agent-42');

    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(received).toEqual(['agent-42']);
    window.removeEventListener(OPEN_AGENT_SESSION_EVENT, listener);
  });

  it('opens workbench AI panel for workbench ask sessions', () => {
    useAppStore.setState({ activeSection: 'sftp' });
    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'ask-workbench-7',
    });

    expect(useAppStore.getState().activeSection).toBe('workbench');
    expect(useAiPanelStore.getState().panelOpenBySection.workbench).toBe(true);
    expect(useAiPanelStore.getState().pendingOpenSessionId).toBe('ask-workbench-7');
  });

  it('enters focus mode project lane for focus-project and legacy workbench-agent sessions', () => {
    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'workbench-agent-legacy-42',
    });
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('workbench-agent-legacy-42');
    expect(useAiPanelStore.getState().pendingOpenSessionId).toBe('workbench-agent-legacy-42');

    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'agent-workspace-project-88',
    });
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('agent-workspace-project-88');
  });

  it('enters focus mode for agent-workspace-agent sessions and focuses terminal or settings targets', () => {
    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'agent-workspace-agent-99',
    });
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('agent-workspace-agent-99');

    navigateToNotificationTarget({
      type: 'settings',
      settingsSection: 'notifications',
    });
    expect(useAppStore.getState().settingsDialogOpen).toBe(true);
    expect(useAppStore.getState().activeSettingsSection).toBe('notifications');

    navigateToNotificationTarget({
      type: 'terminalSession',
      terminalSessionId: 'term-1',
    });
    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
    expect(useAppStore.getState().activeSection).toBe('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('term-1');

    useAppStore.setState({ settingsDialogOpen: true });
    navigateToNotificationTarget({
      type: 'section',
      section: 'sftp',
    });
    expect(useAppStore.getState().settingsDialogOpen).toBe(false);
    expect(useAppStore.getState().activeSection).toBe('sftp');
  });

  it('routes Focus child subagent notifications into the parent Focus lane using rootSessionId', () => {
    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'session-child-1',
      rootSessionId: 'agent-workspace-project-7',
    });
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('project');
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('session-child-1');
    expect(useAiPanelStore.getState().pendingOpenSessionId).toBe('session-child-1');

    navigateToNotificationTarget({
      type: 'agentSession',
      agentSessionId: 'session-child-2',
      rootSessionId: 'agent-workspace-agent-9',
    });
    expect(useAgentWorkspaceStore.getState().enabled).toBe(true);
    expect(useAgentWorkspaceStore.getState().activeLane).toBe('terminal');
    expect(useAgentWorkspaceStore.getState().conversationSessionId).toBe('session-child-2');
    expect(useAiPanelStore.getState().pendingOpenSessionId).toBe('session-child-2');
  });
});
