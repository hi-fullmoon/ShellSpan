import { describe, expect, it } from 'vitest';
import {
  belongsToWorkspaceSurface,
  resolveAgentWorkspaceSessionLane,
  resolveSessionOwner,
} from '../session-ownership';

describe('session ownership (disjoint three-entry AI partition)', () => {
  it('assigns each session prefix to exactly one AI surface', () => {
    expect(resolveSessionOwner('ask-workbench-1')).toBe('workbench');
    expect(resolveSessionOwner('agent-workspace-project-1')).toBe('agentWorkspace');
    expect(resolveSessionOwner('agent-workspace-agent-term-1')).toBe('agentWorkspace');
    expect(resolveSessionOwner('agent-term-1')).toBe('terminal');

    expect(resolveAgentWorkspaceSessionLane('ask-workbench-1')).toBeNull();
    expect(resolveAgentWorkspaceSessionLane('agent-workspace-project-1')).toBe('project');
    expect(resolveAgentWorkspaceSessionLane('agent-workspace-agent-term-1')).toBe('terminal');
    expect(resolveAgentWorkspaceSessionLane('agent-term-1')).toBeNull();
  });

  it('keeps Workbench Ask, Agent Workspace Project, Terminal Copilot, and Agent Workspace Terminal strictly disjoint', () => {
    const ask = { id: 'ask-workbench-1' };
    const focusProject = { id: 'agent-workspace-project-1', workspaceRoot: '/repo/a' };
    const focusTerminal = { id: 'agent-workspace-agent-s1-1' };
    const terminal = { id: 'agent-s1-1' };

    // Workbench Ask drawer (scope='workbench', agentWorkspaceMode=false)
    expect(belongsToWorkspaceSurface(ask, 'workbench', false)).toBe(true);
    expect(belongsToWorkspaceSurface(focusProject, 'workbench', false)).toBe(false);
    expect(belongsToWorkspaceSurface(focusTerminal, 'workbench', false)).toBe(false);
    expect(belongsToWorkspaceSurface(terminal, 'workbench', false)).toBe(false);

    // Unprefixed orchestrated session-* IDs must route by targetId without leaking into Workbench Ask
    const unprefixedWorkbench = { id: 'session-wb-1', targetId: 'workbench-ai' };
    const unprefixedRemote = { id: 'session-remote-1', targetId: 'profile-prod-1' };
    expect(resolveSessionOwner(unprefixedWorkbench)).toBe('workbench');
    expect(belongsToWorkspaceSurface(unprefixedWorkbench, 'workbench', false)).toBe(true);
    expect(belongsToWorkspaceSurface(unprefixedWorkbench, 'terminal', false)).toBe(false);
    expect(resolveSessionOwner(unprefixedRemote)).toBe('terminal');
    expect(belongsToWorkspaceSurface(unprefixedRemote, 'workbench', false)).toBe(false);
    expect(belongsToWorkspaceSurface(unprefixedRemote, 'terminal', false)).toBe(true);

    // Agent Workspace Project lane (scope='workbench', agentWorkspaceMode=true)
    expect(belongsToWorkspaceSurface(ask, 'workbench', true)).toBe(false);
    expect(belongsToWorkspaceSurface(focusProject, 'workbench', true)).toBe(true);
    expect(belongsToWorkspaceSurface(focusTerminal, 'workbench', true)).toBe(false);

    // Terminal Copilot drawer (scope='terminal', agentWorkspaceMode=false)
    expect(belongsToWorkspaceSurface(terminal, 'terminal', false)).toBe(true);
    expect(belongsToWorkspaceSurface(focusTerminal, 'terminal', false)).toBe(false);
    expect(belongsToWorkspaceSurface(focusProject, 'terminal', false)).toBe(false);
    expect(belongsToWorkspaceSurface(ask, 'terminal', false)).toBe(false);

    // Agent Workspace Terminal lane (scope='terminal', agentWorkspaceMode=true)
    expect(belongsToWorkspaceSurface(terminal, 'terminal', true)).toBe(false);
    expect(belongsToWorkspaceSurface(focusTerminal, 'terminal', true)).toBe(true);
    expect(belongsToWorkspaceSurface(focusProject, 'terminal', true)).toBe(false);
    expect(belongsToWorkspaceSurface(ask, 'terminal', true)).toBe(false);
  });

  it('inherits root ownership across subagent chains including missing archived parents', () => {
    const rootProject = { id: 'agent-workspace-project-root', workspaceRoot: '/repo/a' };
    const child = { id: 'sub-1', parentSessionId: rootProject.id };
    const grandChild = { id: 'sub-2', parentSessionId: child.id };

    expect(resolveSessionOwner(grandChild, [rootProject, child, grandChild])).toBe('agentWorkspace');
    expect(resolveAgentWorkspaceSessionLane(grandChild, [rootProject, child, grandChild])).toBe('project');
    expect(belongsToWorkspaceSurface(grandChild, 'workbench', true, [rootProject, child, grandChild])).toBe(true);
    expect(belongsToWorkspaceSurface(grandChild, 'workbench', false, [rootProject, child, grandChild])).toBe(false);

    // Missing archived parent still routes by known parent prefix.
    const orphanProjectChild = { id: 'sub-orphan', parentSessionId: 'agent-workspace-project-archived' };
    expect(resolveSessionOwner(orphanProjectChild)).toBe('agentWorkspace');
    expect(resolveAgentWorkspaceSessionLane(orphanProjectChild)).toBe('project');
    expect(belongsToWorkspaceSurface(orphanProjectChild, 'workbench', true)).toBe(true);
    expect(belongsToWorkspaceSurface(orphanProjectChild, 'workbench', false)).toBe(false);
  });

  it('routes remote project sessions into the project lane instead of terminals', () => {
    const remoteProject = {
      id: 'agent-workspace-project-remote-1',
      targetId: 'project-remote-prof-175',
      workspaceRoot: '/srv/api-gateway',
    };
    expect(resolveSessionOwner(remoteProject)).toBe('agentWorkspace');
    expect(resolveAgentWorkspaceSessionLane(remoteProject)).toBe('project');
    expect(belongsToWorkspaceSurface(remoteProject, 'workbench', true)).toBe(true);
    expect(belongsToWorkspaceSurface(remoteProject, 'workbench', false)).toBe(false);
    expect(belongsToWorkspaceSurface(remoteProject, 'terminal', true)).toBe(false);
    expect(belongsToWorkspaceSurface(remoteProject, 'terminal', false)).toBe(false);
  });
});
