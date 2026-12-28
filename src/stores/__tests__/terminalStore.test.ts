import { describe, expect, it, beforeEach } from 'vitest';
import { useTerminalStore } from '../terminalStore';
import type { TerminalWorkspaceSession } from '../terminalStore';
import type { TerminalSplitState } from '@/components/terminal/terminal-split';

const initialState = useTerminalStore.getState();

describe('terminalStore', () => {
  beforeEach(() => {
    useTerminalStore.setState(initialState, true);
  });

  it('keeps selection, order and split state in separate workspaces over the same connections', () => {
    const store = useTerminalStore.getState();
    for (const sessionId of ['one', 'two', 'three']) {
      store.addSession({ sessionId, title: sessionId, host: 'localhost', username: 'user', port: 22 });
    }
    store.setActiveSession('one');
    const split: TerminalSplitState = { kind: 'split', orientation: 'horizontal', split: 0.35,
      first: { kind: 'group', id: 'first', sessionIds: ['one', 'two'], activeSessionId: 'one' },
      second: { kind: 'group', id: 'second', sessionIds: ['three'], activeSessionId: 'three' } };
    store.setWorkspaceSplit(split);
    store.setWorkspaceFocusedSlot('second');
    const connection = useTerminalStore.getState().sessions[0];
    store.switchWorkspace('agentWorkspace');
    expect(useTerminalStore.getState().workspaceSplit).toBeNull();
    expect(useTerminalStore.getState().sessions[0]).toBe(connection);
    store.setActiveSession('two');
    store.reorderSessions('three', 0);
    store.switchWorkspace('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('one');
    expect(useTerminalStore.getState().sessions.map(session => session.sessionId)).toEqual(['one', 'two', 'three']);
    expect(useTerminalStore.getState().workspaceSplit).toEqual(split);
    expect(useTerminalStore.getState().workspaceFocusedSlot).toBe('second');
    store.switchWorkspace('agentWorkspace');
    expect(useTerminalStore.getState().activeSessionId).toBe('two');
    expect(useTerminalStore.getState().sessions.map(session => session.sessionId)).toEqual(['three', 'one', 'two']);
    expect(useTerminalStore.getState().workspaceSplit).toBeNull();
  });

  it('reconciles hidden workspaces when shared connections are replaced, disconnected or closed', () => {
    const store = useTerminalStore.getState();
    for (const sessionId of ['one', 'two']) store.addSession({ sessionId, title: sessionId, host: 'localhost', username: 'user', port: 22 });
    store.setActiveSession('one');
    store.setWorkspaceSplit({ kind: 'split', orientation: 'vertical', split: 0.6,
      first: { kind: 'group', id: 'first', sessionIds: ['one'], activeSessionId: 'one' },
      second: { kind: 'group', id: 'second', sessionIds: ['two'], activeSessionId: 'two' } });
    store.switchWorkspace('agentWorkspace');
    store.reconnectSession('one', { sessionId: 'replacement', title: 'Replacement', host: 'localhost', username: 'user', port: 22 });
    store.setStatus('replacement', { sessionId: 'replacement', status: 'disconnected' });
    store.switchWorkspace('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('replacement');
    expect(useTerminalStore.getState().sessions.find(session => session.sessionId === 'replacement')?.status).toBe('disconnected');
    expect(useTerminalStore.getState().workspaceSplit?.first).toMatchObject({ sessionIds: ['replacement'], activeSessionId: 'replacement' });
    store.switchWorkspace('agentWorkspace');
    store.removeSession('replacement');
    store.switchWorkspace('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('two');
    expect(useTerminalStore.getState().workspaceSplit).toBeNull();
    expect(useTerminalStore.getState().sessions.map(session => session.sessionId)).toEqual(['two']);
  });

  it('keeps an asynchronous connection replacement in both views without stealing their selections', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 'existing', title: 'Existing', host: 'localhost', username: 'user', port: 22 });
    store.switchWorkspace('agentWorkspace');
    store.beginConnectionAttempt({ title: 'Local', host: 'localhost', username: 'user', port: 22 }, 'pending');
    store.switchWorkspace('terminal');
    expect(useTerminalStore.getState().activeSessionId).toBe('existing');
    store.resolveConnectionAttempt('pending', { sessionId: 'connected', title: 'Local', host: 'localhost', username: 'user', port: 22 });
    expect(useTerminalStore.getState().activeSessionId).toBe('existing');
    store.switchWorkspace('agentWorkspace');
    expect(useTerminalStore.getState().activeSessionId).toBe('connected');
    store.removeSession('connected');
    store.removeSession('existing');
    store.switchWorkspace('terminal');
    expect(useTerminalStore.getState().sessions).toEqual([]);
    expect(useTerminalStore.getState().activeSessionId).toBeNull();
    store.switchWorkspace('agentWorkspace');
    expect(useTerminalStore.getState().activeSessionId).toBeNull();
  });

  it('adds a session and marks it active', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'Test',
      host: 'h',
      port: 22,
      username: 'u',
    });
    const state = useTerminalStore.getState();
    expect(state.sessions).toHaveLength(1);
    expect(state.activeSessionId).toBe('s1');
  });

  it('tracks concurrent connection attempts independently', () => {
    const store = useTerminalStore.getState();
    const pending = { title: 'Pending', host: 'h', port: 22, username: 'u' };

    expect(store.beginConnectionAttempt(pending, 'attempt-1')).toBe('attempt-1');
    store.beginConnectionAttempt({ ...pending, title: 'Second' }, 'attempt-2');
    store.beginConnectionAttempt({ ...pending, title: 'Updated' }, 'attempt-1');

    expect(useTerminalStore.getState().sessions).toMatchObject([
      { sessionId: 'attempt-1', title: 'Updated', pendingConnection: true },
      { sessionId: 'attempt-2', title: 'Second', pendingConnection: true },
    ]);

    store.endConnectionAttempt('attempt-1');
    expect(useTerminalStore.getState().sessions).toMatchObject([
      { sessionId: 'attempt-2', pendingConnection: true },
    ]);
  });

  it('retains a failed remote attempt for retry while removing cancelled attempts', () => {
    const store = useTerminalStore.getState();
    const pending = { title: 'Remote', host: 'host', port: 22, username: 'user', profileId: 'remote' };
    const attemptId = store.beginConnectionAttempt(pending);
    store.setStatus(attemptId, { sessionId: attemptId, status: 'error', message: 'Authentication failed' });
    store.endConnectionAttempt(attemptId);
    expect(useTerminalStore.getState().sessions).toMatchObject([{
      ...pending, sessionId: attemptId, status: 'error', pendingConnection: false,
      statusMessage: 'Authentication failed',
    }]);
    expect(useTerminalStore.getState().activeSessionId).toBe(attemptId);
    const cancelled = store.beginConnectionAttempt(pending);
    store.endConnectionAttempt(cancelled);
    expect(useTerminalStore.getState().sessions).toHaveLength(1);
  });

  it('replaces a connection placeholder in place with the real session', () => {
    const store = useTerminalStore.getState();
    store.beginConnectionAttempt(
      { title: 'Pending', host: 'h', port: 22, username: 'u', profileId: 'p1' },
      'attempt-1',
    );
    store.resolveConnectionAttempt('attempt-1', {
      sessionId: 's1', title: 'Connected', host: 'h', port: 22, username: 'u',
    }, 'p1');

    expect(useTerminalStore.getState().sessions).toMatchObject([{
      sessionId: 's1',
      title: 'Connected',
      profileId: 'p1',
      status: 'connecting',
      replacesSessionId: 'attempt-1',
    }]);
    expect(useTerminalStore.getState().sessions[0]?.pendingConnection).toBeUndefined();
    expect(useTerminalStore.getState().activeSessionId).toBe('s1');
  });

  it('removes a session and updates active session', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's1',
      title: 'A',
      host: 'h',
      port: 22,
      username: 'u',
    });
    store.addSession({
      sessionId: 's2',
      title: 'B',
      host: 'h',
      port: 22,
      username: 'u',
    });
    store.removeSession('s1');
    const state = useTerminalStore.getState();
    expect(state.sessions).toHaveLength(1);
    expect(state.activeSessionId).toBe('s2');
  });

  it('updates session status', () => {
    useTerminalStore.getState().addSession({
      sessionId: 's1',
      title: 'Test',
      host: 'h',
      port: 22,
      username: 'u',
    });
    useTerminalStore.getState().setStatus('s1', {
      sessionId: 's1',
      status: 'connected',
      message: 'ok',
    });
    expect(useTerminalStore.getState().sessions[0]?.status).toBe('connected');
  });

  it('accepts only generation-matched ephemeral integration state', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    useTerminalStore.getState().setIntegrationState({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 1,
      integrationStateRevision: 1,
      state: 'ready',
      promptReady: true,
    });
    expect(useTerminalStore.getState().sessions[0]?.integrationState).toBeUndefined();

    useTerminalStore.getState().setIntegrationState({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      integrationStateRevision: 2,
      state: 'degraded',
      promptReady: false,
      reason: 'unsupportedShell',
    });
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      integrationState: 'degraded',
      integrationReason: 'unsupportedShell',
      integrationStateRevision: 2,
      promptReady: false,
    });
  });

  it('ignores stale prompt readiness from an older integration event', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });

    useTerminalStore.getState().setIntegrationState({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      integrationStateRevision: 8,
      state: 'ready',
      promptReady: true,
    });
    useTerminalStore.getState().setIntegrationState({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      integrationStateRevision: 7,
      state: 'ready',
      promptReady: false,
    });

    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      integrationState: 'ready',
      integrationStateRevision: 8,
      promptReady: true,
    });
  });

  it('rejects a duplicate revision even when it carries a different presentation', () => {
    useTerminalStore.getState().addSession({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'user',
    });
    const store = useTerminalStore.getState();
    store.setIntegrationState({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      integrationStateRevision: 9,
      state: 'unavailable',
      promptReady: false,
      reason: 'controlChannelClosed',
    });
    store.setIntegrationState({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-1',
      terminalGeneration: 2,
      integrationStateRevision: 9,
      state: 'ready',
      promptReady: true,
    });

    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      integrationState: 'unavailable',
      integrationReason: 'controlChannelClosed',
      integrationStateRevision: 9,
      promptReady: false,
    });
  });

  it('reorderSessions moves active to insert index', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' });
    store.addSession({ sessionId: 's2', title: 'B', host: 'h', port: 22, username: 'u' });
    store.addSession({ sessionId: 's3', title: 'C', host: 'h', port: 22, username: 'u' });
    store.reorderSessions('s3', 0);
    const ids = useTerminalStore.getState().sessions.map((s) => s.sessionId);
    expect(ids).toEqual(['s3', 's1', 's2']);
  });

  it('togglePin toggles the pinned state of a session', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' });

    store.togglePin('s1');
    expect(useTerminalStore.getState().sessions[0]?.pinned).toBe(true);

    store.togglePin('s1');
    expect(useTerminalStore.getState().sessions[0]?.pinned).toBe(false);
  });

  it('setTabColor sets and clears the session color', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' });

    store.setTabColor('s1', '#ef4444');
    expect(useTerminalStore.getState().sessions[0]?.color).toBe('#ef4444');

    store.setTabColor('s1', undefined);
    expect(useTerminalStore.getState().sessions[0]?.color).toBeUndefined();
  });

  it('addSession persists profileId when provided', () => {
    useTerminalStore.getState().addSession(
      { sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' },
      'profile-1',
    );
    expect(useTerminalStore.getState().sessions[0]?.profileId).toBe('profile-1');
  });

  it('reconnectSession replaces the old session while preserving metadata', () => {
    const store = useTerminalStore.getState();
    store.addSession(
      { sessionId: 's1', title: 'Old', host: 'h', port: 22, username: 'u' },
      'profile-1',
    );
    store.updateTitle('s1', 'Renamed');
    store.togglePin('s1');
    store.setTabColor('s1', '#ef4444');
    store.reconnectSession(
      's1',
      { sessionId: 's2', title: 'New', host: 'h2', port: 2222, username: 'u2' },
      'profile-1',
    );

    const state = useTerminalStore.getState();
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0]?.sessionId).toBe('s2');
    expect(state.sessions[0]?.replacesSessionId).toBe('s1');
    expect(state.sessions[0]?.title).toBe('Renamed');
    expect(state.sessions[0]?.profileId).toBe('profile-1');
    expect(state.sessions[0]?.pinned).toBe(true);
    expect(state.sessions[0]?.color).toBe('#ef4444');
    expect(state.sessions[0]?.reconnecting).toBe(true);
    expect(state.activeSessionId).toBe('s2');
  });

  it('keeps broker identity stable while reconnect advances its generation', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 'transport-1',
      terminalSessionId: 'terminal-stable',
      terminalGeneration: 1,
      title: 'Local',
      host: 'local',
      port: 0,
      username: 'tester',
    });

    store.reconnectSession('transport-1', {
      sessionId: 'transport-2',
      terminalSessionId: 'terminal-stable',
      terminalGeneration: 2,
      title: 'Local',
      host: 'local',
      port: 0,
      username: 'tester',
    });

    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 'transport-2',
      terminalSessionId: 'terminal-stable',
      terminalGeneration: 2,
      replacesSessionId: 'transport-1',
      brokerReplacedSessionIds: ['transport-1'],
    });
  });

  it('starts broker ancestry fresh after restoring a terminal across restart', () => {
    const store = useTerminalStore.getState();
    store.addRestoredSessions([{
      sessionId: 'before-restart', title: 'Remote', host: 'h', port: 22, username: 'u',
    }]);
    store.reconnectSession('before-restart', {
      sessionId: 'after-restart', terminalSessionId: 'fresh-broker', terminalGeneration: 1,
      title: 'Remote', host: 'h', port: 22, username: 'u',
    });
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      replacedSessionIds: ['before-restart'], brokerReplacedSessionIds: [],
    });
    store.reconnectSession('after-restart', {
      sessionId: 'next', terminalSessionId: 'fresh-broker', terminalGeneration: 2,
      title: 'Remote', host: 'h', port: 22, username: 'u',
    });
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      replacedSessionIds: ['before-restart', 'after-restart'],
      brokerReplacedSessionIds: ['after-restart'],
    });
  });

  it('does not inherit broker identity or verified ancestry from a replaced transport', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 'old', terminalSessionId: 'broker-old', terminalGeneration: 1,
      title: 'Local', host: 'local', port: 0, username: 'u',
    });
    store.reconnectSession('old', {
      sessionId: 'new', title: 'Local', host: 'local', port: 0, username: 'u',
    });
    const terminal = useTerminalStore.getState().sessions[0]!;
    expect(terminal.terminalSessionId).toBeUndefined();
    expect(terminal.terminalGeneration).toBeUndefined();
    expect(terminal.brokerReplacedSessionIds).toEqual([]);
  });

  it('tracks reconnecting until the connection status settles', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' });

    store.setReconnecting('s1', true);
    expect(useTerminalStore.getState().sessions[0]?.reconnecting).toBe(true);

    store.setStatus('s1', { sessionId: 's1', status: 'connected' });
    expect(useTerminalStore.getState().sessions[0]?.reconnecting).toBe(false);
  });

  it('does not activate a background session when it reconnects', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h1', port: 22, username: 'u' });
    store.addSession({ sessionId: 's2', title: 'B', host: 'h2', port: 22, username: 'u' });
    expect(useTerminalStore.getState().activeSessionId).toBe('s2');

    store.reconnectSession('s1', {
      sessionId: 's1-next',
      title: 'A',
      host: 'h1',
      port: 22,
      username: 'u',
    });

    expect(useTerminalStore.getState().activeSessionId).toBe('s2');
  });

  it('restores saved profile tabs as disconnected sessions preserving ids', () => {
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'saved-1',
      title: 'Saved',
      host: 'example.com',
      port: 22,
      username: 'tester',
      profileId: 'profile-1',
      readOnly: true,
    }]);

    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 'saved-1',
      title: 'Saved',
      status: 'disconnected',
      profileId: 'profile-1',
      readOnly: true,
      restoredFromWorkspace: true,
      closed: { retryable: true },
    });

    useTerminalStore.getState().reconnectSession('saved-1', {
      sessionId: 'live-1',
      title: 'Saved',
      host: 'example.com',
      port: 22,
      username: 'tester',
    }, 'profile-1');
    expect(useTerminalStore.getState().sessions[0]?.restoredFromWorkspace).toBeUndefined();
  });

  it('never restores ephemeral broker identity from workspace-shaped input', () => {
    const restored = {
      sessionId: 'saved-1',
      title: 'Saved',
      host: 'example.com',
      port: 22,
      username: 'tester',
      profileId: 'profile-1',
      terminalSessionId: 'must-not-survive-restart',
      terminalGeneration: 99,
      ptyInfo: { transportKind: 'windowsConPty' as const, windowsBuildNumber: 26300 },
      brokerReplacedSessionIds: ['earlier-transport'],
    } as TerminalWorkspaceSession & {
      terminalSessionId: string;
      terminalGeneration: number;
      brokerReplacedSessionIds: string[];
    };

    useTerminalStore.getState().addRestoredSessions([restored]);

    expect(useTerminalStore.getState().sessions[0]?.terminalSessionId).toBeUndefined();
    expect(useTerminalStore.getState().sessions[0]?.terminalGeneration).toBeUndefined();
    expect(useTerminalStore.getState().sessions[0]?.ptyInfo).toBeUndefined();
    expect(useTerminalStore.getState().sessions[0]?.brokerReplacedSessionIds).toBeUndefined();
  });

  it('stores restored layout alongside restored sessions', () => {
    const layout = {
      kind: 'split' as const,
      orientation: 'horizontal' as const,
      first: {
        kind: 'group' as const,
        id: 'first',
        sessionIds: ['saved-1'],
        activeSessionId: 'saved-1',
      },
      second: {
        kind: 'group' as const,
        id: 'second',
        sessionIds: [],
        activeSessionId: '',
      },
    };
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'saved-1',
      title: 'Saved',
      host: 'example.com',
      port: 22,
      username: 'tester',
      profileId: 'profile-1',
    }], layout);

    expect(useTerminalStore.getState().restoredLayout).toEqual(layout);
  });

  it('restores local sessions with pendingLocalRestore, directory, and localProfile without fabricating manualTitle', () => {
    useTerminalStore.getState().addRestoredSessions([
      {
        sessionId: 'local-1',
        title: 'zsh',
        host: 'local',
        port: 0,
        username: 'alice',
        currentDirectory: '/Users/alice/work',
        localProfile: 'shellSpanBash',
      },
      {
        sessionId: 'local-2',
        title: 'Dev Server',
        baseTitle: 'zsh',
        manualTitle: 'Dev Server',
        host: 'local',
        port: 0,
        username: 'alice',
      },
    ]);

    const [first, second] = useTerminalStore.getState().sessions;
    expect(first).toMatchObject({
      sessionId: 'local-1',
      title: 'zsh',
      baseTitle: 'zsh',
      manualTitle: undefined,
      host: 'local',
      port: 0,
      profileId: undefined,
      currentDirectory: '/Users/alice/work',
      localProfile: 'shellSpanBash',
      pendingLocalRestore: true,
      status: 'disconnected',
    });
    expect(second).toMatchObject({
      sessionId: 'local-2',
      title: 'Dev Server',
      baseTitle: 'zsh',
      manualTitle: 'Dev Server',
      pendingLocalRestore: true,
    });

    useTerminalStore.getState().reconnectSession('local-1', {
      sessionId: 'live-local-1',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      ptyInfo: { transportKind: 'localPty', localProfile: 'shellSpanBash' },
    });
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 'live-local-1',
      localProfile: 'shellSpanBash',
      pendingLocalRestore: true,
      status: 'connecting',
    });

    useTerminalStore.getState().setStatus('live-local-1', { sessionId: 'live-local-1', status: 'connected' });
    expect(useTerminalStore.getState().sessions[0]?.pendingLocalRestore).toBeUndefined();

    useTerminalStore.getState().setStatus('local-2', { sessionId: 'local-2', status: 'error', message: 'spawn failed' });
    expect(useTerminalStore.getState().sessions[1]?.pendingLocalRestore).toBeUndefined();
    expect(useTerminalStore.getState().sessions[1]?.status).toBe('error');

    // Immediate exit before connected must also clear pendingLocalRestore and reconnecting.
    useTerminalStore.setState({ sessions: [], activeSessionId: null });
    useTerminalStore.getState().addRestoredSessions([{
      sessionId: 'local-early-exit',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
    }]);
    useTerminalStore.getState().reconnectSession('local-early-exit', {
      sessionId: 'live-early-exit',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
    });
    useTerminalStore.getState().setClosed('live-early-exit', {
      sessionId: 'live-early-exit',
      reasonKind: 'transport_disconnect',
      retryable: true,
    });
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 'live-early-exit',
      status: 'disconnected',
      reconnecting: false,
      pendingLocalRestore: undefined,
    });
  });

  it('inserts a duplicated session after the source tab', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' }, 'p1');
    store.addSession({ sessionId: 's2', title: 'B', host: 'h', port: 22, username: 'u' }, 'p1');
    store.addSession(
      { sessionId: 's3', title: 'C', host: 'h', port: 22, username: 'u' },
      'p1',
      { insertAfterId: 's1', pinned: true, color: '#ef4444' },
    );

    const ids = useTerminalStore.getState().sessions.map((s) => s.sessionId);
    expect(ids).toEqual(['s3', 's1', 's2']);
    expect(useTerminalStore.getState().sessions[0]).toMatchObject({
      sessionId: 's3',
      pinned: true,
      color: '#ef4444',
    });
  });

  it('marks a closed session as disconnected', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'A', host: 'h', port: 22, username: 'u' });
    store.setClosed('s1', {
      sessionId: 's1',
      reasonKind: 'transport_disconnect',
      retryable: true,
    });
    expect(useTerminalStore.getState().sessions[0]?.status).toBe('disconnected');
  });

  it('syncs foregroundHandoffActive updates into agentTerminalLeaseState', async () => {
    const { agentTerminalLeaseState } = await import('@/components/terminal/agent-terminal-lease-state');
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      title: 'A',
      host: 'local',
      port: 0,
      username: 'u',
    });
    agentTerminalLeaseState.set({
      sessionId: 's1',
      agentSessionId: 'agent-1',
      taskId: 'task-1',
      operationId: 'op-1',
      state: 'acquired',
      acquiredAtUnixMs: 1,
      terminalOwned: true,
      inputBlocked: true,
      takeoverRequested: false,
      takeoverFailed: false,
      requestTakeover: () => {},
    });

    expect(agentTerminalLeaseState.blocksUserInput('s1')).toBe(true);

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'ready',
      integrationStateRevision: 1,
      promptReady: true,
      promptReadyRevision: 1,
      inputObservation: {
        snapshotSequence: 1,
        commandInputPending: false,
        nativeRecoveryRequired: false,
        nativeClearPending: false,
        commandObservationUnavailable: false,
        foregroundHandoffActive: true,
        credentialPromptActive: true,
      },
    });

    expect(useTerminalStore.getState().sessions[0]?.foregroundHandoffActive).toBe(true);
    expect(useTerminalStore.getState().sessions[0]?.credentialPromptActive).toBe(true);
    expect(agentTerminalLeaseState.blocksUserInput('s1')).toBe(false);

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'ready',
      integrationStateRevision: 2,
      promptReady: true,
      promptReadyRevision: 1,
      inputObservation: {
        snapshotSequence: 2,
        commandInputPending: false,
        nativeRecoveryRequired: false,
        nativeClearPending: false,
        commandObservationUnavailable: false,
        foregroundHandoffActive: false,
        credentialPromptActive: false,
      },
    });

    expect(useTerminalStore.getState().sessions[0]?.foregroundHandoffActive).toBe(false);
    expect(useTerminalStore.getState().sessions[0]?.credentialPromptActive).toBe(false);
    expect(agentTerminalLeaseState.blocksUserInput('s1')).toBe(true);
    agentTerminalLeaseState.clearAll();
  });

  it('tracks inputObservation.nativeRecoveryRequired across integration state updates', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      title: 'local',
      host: 'localhost',
      port: 0,
      username: 'local',
    });

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'degraded',
      reason: 'promptDuringUnsubmittedInput:sourceMayBeEnqueued',
      integrationStateRevision: 1,
      promptReady: false,
      promptReadyRevision: 1,
      inputObservation: {
        snapshotSequence: 1,
        commandInputPending: true,
        nativeRecoveryRequired: true,
        nativeClearPending: false,
        commandObservationUnavailable: false,
      },
    });
    expect(useTerminalStore.getState().sessions[0]?.nativeRecoveryRequired).toBe(true);

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'ready',
      integrationStateRevision: 2,
      promptReady: true,
      promptReadyRevision: 2,
      inputObservation: {
        snapshotSequence: 2,
        commandInputPending: false,
        nativeRecoveryRequired: false,
        nativeClearPending: false,
        commandObservationUnavailable: false,
      },
    });
    expect(useTerminalStore.getState().sessions[0]?.nativeRecoveryRequired).toBe(false);
  });

  it('tracks uncertainCommand from inputObservation and clears it on handoff or settlement', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      title: 'local',
      host: 'localhost',
      port: 0,
      username: 'local',
    });

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'ready',
      integrationStateRevision: 1,
      promptReady: false,
      promptReadyRevision: 1,
      inputObservation: {
        snapshotSequence: 1,
        commandInputPending: false,
        nativeRecoveryRequired: false,
        nativeClearPending: false,
        commandObservationUnavailable: false,
        foregroundHandoffActive: false,
        activeCommand: {
          submissionIntentDurable: true,
          draftCleared: false,
          phase: 'uncertain',
          mayHaveSubmitted: true,
          fullInputConfirmed: true,
          leaseGeneration: 1,
          sourceRevision: 1,
          safeActions: ['query', 'requestStop'],
          agentSessionId: 'agent-1',
          taskId: 'task-1',
          operationId: 'op-1',
          commandId: 'cmd-1',
          legacyState: 'uncertain',
          legacyRevision: 2,
          sourceMayBeEnqueued: false,
          executionEvidence: 'startObserved',
          noAutoReplay: true,
        },
      },
    });
    expect(useTerminalStore.getState().sessions[0]?.uncertainCommand).toEqual({
      agentSessionId: 'agent-1',
      operationId: 'op-1',
      startObserved: true,
    });

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'ready',
      integrationStateRevision: 2,
      promptReady: false,
      promptReadyRevision: 1,
      inputObservation: {
        snapshotSequence: 2,
        commandInputPending: false,
        nativeRecoveryRequired: false,
        nativeClearPending: false,
        commandObservationUnavailable: false,
        foregroundHandoffActive: true,
        activeCommand: {
          submissionIntentDurable: true,
          draftCleared: false,
          phase: 'uncertain',
          mayHaveSubmitted: true,
          fullInputConfirmed: true,
          leaseGeneration: 1,
          sourceRevision: 1,
          safeActions: ['query', 'requestStop'],
          agentSessionId: 'agent-1',
          taskId: 'task-1',
          operationId: 'op-1',
          commandId: 'cmd-1',
          legacyState: 'uncertain',
          legacyRevision: 2,
          sourceMayBeEnqueued: false,
          executionEvidence: 'startObserved',
          noAutoReplay: true,
        },
      },
    });
    expect(useTerminalStore.getState().sessions[0]?.uncertainCommand).toBeUndefined();
    expect(useTerminalStore.getState().sessions[0]?.foregroundHandoffActive).toBe(true);
  });

  it('avoids cascading workspaceViews churn on non-topology updates and no-op setters', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 's1', host: 'localhost', username: 'user', port: 22 });
    store.switchWorkspace('agentWorkspace');
    store.switchWorkspace('terminal');
    const viewsBefore = useTerminalStore.getState().workspaceViews;

    store.setUnreadCommand('s1', 'completed');
    expect(useTerminalStore.getState().workspaceViews).toBe(viewsBefore);

    const sessionsBeforeReset = useTerminalStore.getState().sessions;
    store.resetTitle('s1');
    expect(useTerminalStore.getState().sessions).toBe(sessionsBeforeReset);

    store.setRecording('s1', undefined);
    expect(useTerminalStore.getState().sessions).toBe(sessionsBeforeReset);
  });

  it('syncs vimAttached and vimEditor from integration state and clears them on close', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      title: 'remote',
      host: '10.0.0.1',
      port: 22,
      username: 'root',
    });

    store.setIntegrationState({
      sessionId: 's1',
      terminalSessionId: 'term-1',
      terminalGeneration: 1,
      state: 'ready',
      integrationStateRevision: 1,
      promptReady: false,
      promptReadyRevision: 1,
      inputObservation: {
        snapshotSequence: 1,
        commandInputPending: false,
        nativeRecoveryRequired: false,
        nativeClearPending: false,
        commandObservationUnavailable: false,
        foregroundHandoffActive: true,
        vimAttached: true,
        vimEditor: 'neovim',
      },
    });
    expect(useTerminalStore.getState().sessions[0]?.vimAttached).toBe(true);
    expect(useTerminalStore.getState().sessions[0]?.vimEditor).toBe('neovim');

    store.setClosed('s1', {
      sessionId: 's1',
      reason: 'closed',
      reasonKind: 'remote_exit',
      retryable: false,
    });
    expect(useTerminalStore.getState().sessions[0]?.vimAttached).toBe(false);
    expect(useTerminalStore.getState().sessions[0]?.vimEditor).toBeUndefined();
  });

  it('avoids creating new state references for no-op status, reconnecting, and selection updates', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's1',
      title: 'Alpha',
      host: 'example.com',
      port: 22,
      username: 'root',
    });
    store.setStatus('s1', { sessionId: 's1', status: 'connected', message: 'ready' });
    const afterConnected = useTerminalStore.getState();

    store.setStatus('s1', { sessionId: 's1', status: 'connected', message: 'ready' });
    expect(useTerminalStore.getState().sessions).toBe(afterConnected.sessions);

    store.setReconnecting('s1', false);
    expect(useTerminalStore.getState().sessions).toBe(afterConnected.sessions);

    store.setActiveSession('s1');
    expect(useTerminalStore.getState()).toBe(afterConnected);
  });

  it('keeps active selection inside the same split group when removing an active session or pending attempt', () => {
    const store = useTerminalStore.getState();
    for (const sessionId of ['a1', 'a2', 'b1', 'b2']) {
      store.addSession({ sessionId, title: sessionId, host: 'localhost', username: 'user', port: 22 });
    }
    store.setWorkspaceSplit({
      kind: 'split',
      orientation: 'vertical',
      split: 0.5,
      first: { kind: 'group', id: 'first', sessionIds: ['a1', 'a2'], activeSessionId: 'a2' },
      second: { kind: 'group', id: 'second', sessionIds: ['b1', 'b2'], activeSessionId: 'b1' },
    });
    store.setWorkspaceFocusedSlot('first');
    store.setActiveSession('a2');

    store.removeSession('a2');
    expect(useTerminalStore.getState().activeSessionId).toBe('a1');

    // Closing the last tab in the first group should fall back to the other group's active tab (b1), not global tail (b2).
    store.setWorkspaceSplit({
      kind: 'split',
      orientation: 'vertical',
      split: 0.5,
      first: { kind: 'group', id: 'first', sessionIds: ['a1'], activeSessionId: 'a1' },
      second: { kind: 'group', id: 'second', sessionIds: ['b1', 'b2'], activeSessionId: 'b1' },
    });
    store.removeSession('a1');
    expect(useTerminalStore.getState().activeSessionId).toBe('b1');

    // Cancelling a pending attempt inside a split group should also stay in that group.
    const pendingId = store.beginConnectionAttempt(
      { title: 'Pending', host: 'localhost', username: 'user', port: 22 },
      'pending-a',
    );
    store.setWorkspaceSplit({
      kind: 'split',
      orientation: 'vertical',
      split: 0.5,
      first: { kind: 'group', id: 'first', sessionIds: ['b1', pendingId], activeSessionId: pendingId },
      second: { kind: 'group', id: 'second', sessionIds: ['b2'], activeSessionId: 'b2' },
    });
    store.setActiveSession(pendingId);
    store.endConnectionAttempt(pendingId);
    expect(useTerminalStore.getState().activeSessionId).toBe('b1');
  });

  it('normalizes manual titles with cleanTerminalTitle and ignores control-only renames', () => {
    const store = useTerminalStore.getState();
    store.addSession({ sessionId: 's1', title: 'Initial', host: 'localhost', username: 'user', port: 22 });

    store.updateTitle('s1', '  Prod\n\u001b[31m\u202eServer  ');
    expect(useTerminalStore.getState().sessions[0]?.title).toBe('Prod[31mServer');
    expect(useTerminalStore.getState().sessions[0]?.manualTitle).toBe('Prod[31mServer');

    store.updateTitle('s1', ' \n\u001b\u202e ');
    expect(useTerminalStore.getState().sessions[0]?.title).toBe('Prod[31mServer');
  });

  it('clears detected ports and migrates dismissed ports when reconnecting a session', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's-old',
      title: 'Prod',
      host: '10.0.0.5',
      port: 22,
      username: 'root',
    });
    store.addDetectedRemotePort('s-old', {
      port: 3000,
      scheme: 'http',
      detectedAt: 1000,
    });
    store.addDetectedRemotePort('s-old', {
      port: 5173,
      scheme: 'http',
      detectedAt: 1001,
    });
    store.dismissDetectedRemotePort('s-old', 3000);

    expect(useTerminalStore.getState().detectedPortsBySession['s-old']?.map((p) => p.port)).toEqual([5173]);
    expect(useTerminalStore.getState().dismissedPortsBySession['s-old']).toEqual([3000]);

    store.reconnectSession(
      's-old',
      {
        sessionId: 's-new',
        title: 'Prod',
        host: '10.0.0.5',
        port: 22,
        username: 'root',
      },
      'profile-1',
    );

    const next = useTerminalStore.getState();
    expect(next.detectedPortsBySession['s-old']).toBeUndefined();
    expect(next.detectedPortsBySession['s-new']).toBeUndefined();
    expect(next.dismissedPortsBySession['s-old']).toBeUndefined();
    expect(next.dismissedPortsBySession['s-new']).toEqual([3000]);
  });

  it('enriches detected remote ports with processName without duplicating entries', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's-proc',
      title: 'Dev',
      host: '10.0.0.8',
      port: 22,
      username: 'dev',
    });
    store.addDetectedRemotePort('s-proc', {
      port: 5173,
      scheme: 'http',
      detectedAt: 1000,
    });
    store.addDetectedRemotePort('s-proc', {
      port: 5173,
      scheme: 'http',
      detectedAt: 2000,
      processName: 'vite',
    });

    const ports = useTerminalStore.getState().detectedPortsBySession['s-proc'] ?? [];
    expect(ports).toHaveLength(1);
    expect(ports[0]?.port).toBe(5173);
    expect(ports[0]?.processName).toBe('vite');
  });

  it('establishes a baseline on first remote helper snapshot and only surfaces newly appeared ports', () => {
    const store = useTerminalStore.getState();
    store.addSession({
      sessionId: 's-helper',
      title: 'Prod',
      host: '10.0.0.9',
      port: 22,
      username: 'root',
    });

    const initialAdded = store.syncRemoteHelperPorts('s-helper', [
      { port: 3306, scheme: 'http', detectedAt: 1000, processName: 'mysqld', source: 'helper' },
      { port: 42263, scheme: 'http', detectedAt: 1000, processName: 'MainThread', source: 'helper' },
    ]);
    expect(initialAdded).toEqual([]);
    expect(useTerminalStore.getState().detectedPortsBySession['s-helper']).toEqual([
      expect.objectContaining({ port: 3306, isBaseline: true, source: 'helper' }),
      expect.objectContaining({ port: 42263, isBaseline: true, source: 'helper' }),
    ]);

    const secondAdded = store.syncRemoteHelperPorts('s-helper', [
      { port: 42263, scheme: 'http', detectedAt: 2000, processName: 'MainThread', source: 'helper' },
      { port: 18080, scheme: 'http', detectedAt: 2000, processName: 'python3', source: 'helper' },
    ]);
    expect(secondAdded).toEqual([
      expect.objectContaining({ port: 18080, processName: 'python3', isBaseline: false, source: 'helper' }),
    ]);
    // Stopped baseline port 3306 is removed automatically from the live helper list.
    expect(useTerminalStore.getState().detectedPortsBySession['s-helper']?.map((p) => p.port)).toEqual([
      42263,
      18080,
    ]);
  });
});
