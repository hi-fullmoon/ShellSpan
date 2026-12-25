import { describe, expect, it } from 'vitest';
import { parseTerminalWorkspace, serializeTerminalWorkspace } from '../terminal-workspace';
import type { TerminalSession } from '@/stores/terminalStore';
import type { TerminalSplitState } from '@/components/terminal/terminal-split';

describe('terminal workspace serialization', () => {
  it('persists restorable remote and local metadata and layout while excluding sandbox and malformed sessions', () => {
    const sessions: TerminalSession[] = [
      {
        sessionId: 'session-1',
        title: 'Production',
        host: 'prod.example.com',
        port: 22,
        username: 'alice',
        status: 'connected',
        statusMessage: 'ready',
        profileId: 'profile-1',
        pinned: true,
        color: '#22d3ee',
      },
      {
        sessionId: 'local-1',
        title: 'zsh',
        baseTitle: 'zsh',
        host: 'local',
        port: 0,
        username: 'alice',
        status: 'connected',
        currentDirectory: '/Users/alice/projects/app',
        ptyInfo: {
          transportKind: 'localPty',
          localProfile: 'shellSpanBash',
        },
      },
      {
        sessionId: 'sandbox-1',
        title: 'Sandbox',
        host: 'local',
        port: 0,
        username: 'alice',
        status: 'connected',
        ptyInfo: {
          transportKind: 'localPty',
          sandboxBinding: {
            agentSessionId: 'agent-1',
            kind: 'macNono',
            workspaceRoot: '/sandbox/work',
            policyDigest: 'digest',
            networkMode: 'blocked',
          },
        },
      },
      {
        sessionId: 'malformed-local',
        title: 'Local',
        host: '',
        port: 0,
        username: '',
        status: 'connected',
      },
    ];

    const layout: TerminalSplitState = {
      kind: 'split',
      orientation: 'horizontal',
      first: {
        kind: 'group',
        id: 'first',
        sessionIds: ['session-1'],
        activeSessionId: 'session-1',
      },
      second: {
        kind: 'group',
        id: 'second',
        sessionIds: ['local-1'],
        activeSessionId: 'local-1',
      },
    };

    expect(JSON.parse(serializeTerminalWorkspace(sessions, layout))).toEqual({
      version: 1,
      sessions: [
        {
          sessionId: 'session-1',
          title: 'Production',
          host: 'prod.example.com',
          port: 22,
          username: 'alice',
          profileId: 'profile-1',
          pinned: true,
          color: '#22d3ee',
        },
        {
          sessionId: 'local-1',
          title: 'zsh',
          baseTitle: 'zsh',
          host: 'local',
          port: 0,
          username: 'alice',
          localProfile: 'shellSpanBash',
          currentDirectory: '/Users/alice/projects/app',
        },
      ],
      layout,
    });
  });

  it('round-trips workspace snapshot including layout', () => {
    const sessions: TerminalSession[] = [{
      sessionId: 'session-1',
      title: 'Production',
      host: 'prod.example.com',
      port: 22,
      username: 'alice',
      status: 'connected',
      profileId: 'profile-1',
      readOnly: true,
    }];
    const layout: TerminalSplitState = {
      kind: 'split',
      orientation: 'vertical',
      split: 0.37,
      first: {
        kind: 'group',
        id: 'first',
        sessionIds: ['session-1'],
        activeSessionId: 'session-1',
      },
      second: {
        kind: 'group',
        id: 'second',
        sessionIds: ['session-2'],
        activeSessionId: 'session-2',
      },
    };

    const serialized = serializeTerminalWorkspace(sessions, layout);
    const parsed = parseTerminalWorkspace(serialized);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]).toMatchObject({
      sessionId: 'session-1',
      title: 'Production',
      profileId: 'profile-1',
      readOnly: true,
    });
    expect(parsed.layout).toEqual(layout);
  });

  it('round-trips local sessions including unstarted restored localProfile and currentDirectory', () => {
    const sessions: TerminalSession[] = [{
      sessionId: 'local-1',
      title: 'app',
      baseTitle: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      status: 'disconnected',
      pendingLocalRestore: true,
      localProfile: 'shellSpanBash',
      currentDirectory: '/Users/alice/app',
      pinned: true,
      color: '#10b981',
      readOnly: true,
    }];
    const serialized = serializeTerminalWorkspace(sessions, null);
    const parsed = parseTerminalWorkspace(serialized);
    expect(parsed.sessions).toEqual([{
      sessionId: 'local-1',
      title: 'zsh',
      baseTitle: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      localProfile: 'shellSpanBash',
      currentDirectory: '/Users/alice/app',
      pinned: true,
      color: '#10b981',
      readOnly: true,
    }]);
  });

  it('strips excluded sandbox session ids from serialized layout while keeping regular local sessions', () => {
    const sessions: TerminalSession[] = [
      {
        sessionId: 'remote-1',
        title: 'Remote',
        host: 'example.com',
        port: 22,
        username: 'alice',
        status: 'connected',
        profileId: 'profile-1',
      },
      {
        sessionId: 'local-1',
        title: 'zsh',
        host: 'local',
        port: 0,
        username: 'alice',
        status: 'connected',
      },
      {
        sessionId: 'sandbox-1',
        title: 'Sandbox',
        host: 'local',
        port: 0,
        username: 'alice',
        status: 'connected',
        ptyInfo: {
          transportKind: 'localPty',
          sandboxBinding: {
            agentSessionId: 'agent-1',
            kind: 'macNono',
            workspaceRoot: '/sandbox/work',
            policyDigest: 'digest',
            networkMode: 'blocked',
          },
        },
      },
    ];
    const layout: TerminalSplitState = {
      kind: 'split',
      orientation: 'horizontal',
      first: {
        kind: 'group',
        id: 'first',
        sessionIds: ['remote-1', 'sandbox-1'],
        activeSessionId: 'sandbox-1',
      },
      second: {
        kind: 'group',
        id: 'second',
        sessionIds: ['local-1', 'sandbox-1'],
        activeSessionId: 'sandbox-1',
      },
    };
    const parsed = parseTerminalWorkspace(serializeTerminalWorkspace(sessions, layout));
    expect(parsed.layout).toEqual({
      kind: 'split',
      orientation: 'horizontal',
      first: {
        kind: 'group',
        id: 'first',
        sessionIds: ['remote-1'],
        activeSessionId: 'remote-1',
      },
      second: {
        kind: 'group',
        id: 'second',
        sessionIds: ['local-1'],
        activeSessionId: 'local-1',
      },
    });
  });

  it('rejects invalid localProfile, control-character directories, or local-only fields on remote sessions', () => {
    const parsed = parseTerminalWorkspace(JSON.stringify({
      version: 1,
      sessions: [
        {
          sessionId: 'bad-profile',
          title: 'zsh',
          host: 'local',
          port: 0,
          username: 'alice',
          localProfile: 'invalidProfile',
        },
        {
          sessionId: 'bad-cwd',
          title: 'zsh',
          host: 'local',
          port: 0,
          username: 'alice',
          currentDirectory: '/tmp/\nrm -rf /',
        },
        {
          sessionId: 'remote-with-cwd',
          title: 'Prod',
          host: 'example.com',
          port: 22,
          username: 'alice',
          profileId: 'profile-1',
          currentDirectory: '/root',
        },
        {
          sessionId: 'good-local',
          title: 'zsh',
          host: 'local',
          port: 0,
          username: 'alice',
          currentDirectory: '/Users/alice/work',
          localProfile: 'shellSpanBash',
        },
      ],
      layout: null,
    }));
    expect(parsed.sessions).toEqual([{
      sessionId: 'good-local',
      title: 'zsh',
      host: 'local',
      port: 0,
      username: 'alice',
      currentDirectory: '/Users/alice/work',
      localProfile: 'shellSpanBash',
    }]);
  });

  it('rejects non-boolean readOnly fields in persisted workspace entries', () => {
    const parsed = parseTerminalWorkspace(JSON.stringify({
      version: 1,
      sessions: [{
        sessionId: 's1',
        title: 'Invalid readOnly',
        host: 'example.com',
        port: 22,
        username: 'alice',
        profileId: 'profile-1',
        readOnly: 'yes',
      }],
      layout: null,
    }));
    expect(parsed.sessions).toEqual([]);
  });

  it('ignores corrupt and invalid workspace entries', () => {
    expect(parseTerminalWorkspace('not-json')).toEqual({ sessions: [], layout: null });
    expect(parseTerminalWorkspace(JSON.stringify({
      version: 1,
      sessions: [
        { title: 'Missing profile', host: 'example.com', port: 22, username: 'alice' },
        {
          sessionId: 's1',
          title: 'Valid',
          host: 'example.com',
          port: 22,
          username: 'alice',
          profileId: 'profile-1',
        },
      ],
      layout: { kind: 'invalid' },
    }))).toEqual({
      sessions: [{
        sessionId: 's1',
        title: 'Valid',
        host: 'example.com',
        port: 22,
        username: 'alice',
        profileId: 'profile-1',
      }],
      layout: null,
    });
  });

  it('rejects malformed layout nodes', () => {
    const raw = JSON.stringify({
      version: 1,
      sessions: [{
        sessionId: 's1',
        title: 'Valid',
        host: 'example.com',
        port: 22,
        username: 'alice',
        profileId: 'profile-1',
      }],
      layout: {
        kind: 'split',
        orientation: 'horizontal',
        first: { kind: 'group', id: 'first', sessionIds: ['s1'], activeSessionId: 's1' },
        second: { kind: 'group', id: 'second', sessionIds: [1], activeSessionId: 's2' },
      },
    });
    const parsed = parseTerminalWorkspace(raw);
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.layout).toBeNull();
  });

  it('rejects an invalid persisted split ratio', () => {
    const parsed = parseTerminalWorkspace(JSON.stringify({
      version: 1,
      sessions: [],
      layout: {
        kind: 'split',
        orientation: 'horizontal',
        split: 1.5,
        first: { kind: 'group', id: 'first', sessionIds: [], activeSessionId: '' },
        second: { kind: 'group', id: 'second', sessionIds: [], activeSessionId: '' },
      },
    }));

    expect(parsed.layout).toBeNull();
  });

  it('rejects missing and unknown versions', () => {
    const unversioned = JSON.stringify({
      sessions: [{
        sessionId: 's1', title: 'Unversioned', host: 'example.com', port: 22,
        username: 'alice', profileId: 'profile-1',
      }],
      layout: null,
    });

    expect(parseTerminalWorkspace(unversioned)).toEqual({ sessions: [], layout: null });
    expect(parseTerminalWorkspace(JSON.stringify({ version: 2, sessions: [], layout: null })))
      .toEqual({ sessions: [], layout: null });
  });

  it('fails closed for oversized snapshots and excessively deep layouts', () => {
    expect(parseTerminalWorkspace(JSON.stringify({
      version: 1,
      sessions: [],
      layout: null,
      padding: 'x'.repeat(1024 * 1024),
    }))).toEqual({ sessions: [], layout: null });

    let layout: unknown = { kind: 'group', id: 'leaf', sessionIds: [], activeSessionId: '' };
    for (let index = 0; index < 18; index += 1) {
      layout = {
        kind: 'split',
        orientation: 'horizontal',
        first: layout,
        second: { kind: 'group', id: `leaf-${index}`, sessionIds: [], activeSessionId: '' },
      };
    }
    expect(parseTerminalWorkspace(JSON.stringify({ version: 1, sessions: [], layout })).layout).toBeNull();
  });

  it('prunes groups that become empty after stripping excluded sessions', () => {
    const sessions: TerminalSession[] = [
      {
        sessionId: 'remote-1',
        title: 'Remote',
        host: 'prod.example.com',
        port: 22,
        username: 'alice',
        status: 'connected',
        profileId: 'profile-1',
      },
      {
        sessionId: 'sandbox-only',
        title: 'Sandbox',
        host: 'local',
        port: 0,
        username: 'alice',
        status: 'connected',
        ptyInfo: {
          transportKind: 'localPty',
          sandboxBinding: {
            agentSessionId: 'agent-1',
            kind: 'macNono',
            workspaceRoot: '/sandbox/work',
            policyDigest: 'digest',
            networkMode: 'blocked',
          },
        },
      },
    ];
    const layout: TerminalSplitState = {
      kind: 'split',
      orientation: 'vertical',
      first: { kind: 'group', id: 'first', sessionIds: ['remote-1'], activeSessionId: 'remote-1' },
      second: { kind: 'group', id: 'second', sessionIds: ['sandbox-only'], activeSessionId: 'sandbox-only' },
    };

    const parsed = JSON.parse(serializeTerminalWorkspace(sessions, layout));
    expect(parsed.layout).toEqual({
      kind: 'group',
      id: 'first',
      sessionIds: ['remote-1'],
      activeSessionId: 'remote-1',
    });
  });

  it('deduplicates session ids across sessions and layout groups when parsing corrupted snapshots', () => {
    const raw = JSON.stringify({
      version: 1,
      sessions: [
        { sessionId: 's1', title: 'First', host: 'h', port: 22, username: 'u', profileId: 'p1' },
        { sessionId: 's1', title: 'Duplicate', host: 'h', port: 22, username: 'u', profileId: 'p1' },
        { sessionId: 's2', title: 'Second', host: 'h', port: 22, username: 'u', profileId: 'p2' },
      ],
      layout: {
        kind: 'split',
        orientation: 'vertical',
        first: { kind: 'group', id: 'first', sessionIds: ['s1', 's1'], activeSessionId: 's1' },
        second: { kind: 'group', id: 'second', sessionIds: ['s1', 's2'], activeSessionId: 's1' },
      },
    });

    const parsed = parseTerminalWorkspace(raw);
    expect(parsed.sessions.map((s) => `${s.sessionId}:${s.title}`)).toEqual(['s1:First', 's2:Second']);
    expect(parsed.layout).toEqual({
      kind: 'split',
      orientation: 'vertical',
      first: { kind: 'group', id: 'first', sessionIds: ['s1'], activeSessionId: 's1' },
      second: { kind: 'group', id: 'second', sessionIds: ['s2'], activeSessionId: 's2' },
    });
  });
});
