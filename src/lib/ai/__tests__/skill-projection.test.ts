import { afterEach, describe, expect, it } from 'vitest';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import fixture from '@/tests/fixtures/agent-skills-runtime.json';
import type { AgentSessionEvent, AgentSessionSnapshot } from '@/types/agent-session';
import { createAgentChatProjector, projectAgentChatNodes } from '../conversation-projection';
import { createAgentActivityProjector, projectAgentActivity } from '@/lib/ai/agent-session-projection';
import { createAgentSessionViewProjector } from '../agent-session-adapter';
import { skillContexts } from '../skill-projection';
import { invokeListAgentRuntimeSkills } from '@/lib/ipc/tauri';
const events=fixture as unknown as readonly AgentSessionEvent[];
afterEach(clearMocks);
describe('Skills real Runtime log projections and IPC',()=>{
  it('projects complete slash and model instructions from typed facts, including provenance',()=>{
    const contexts=events.flatMap(skillContexts);const loaded=contexts.filter(c=>c.loaded);expect(loaded).toHaveLength(2);expect(loaded[0].loaded?.provenance.invocation).toBe('user');expect(loaded[1].loaded?.provenance.invocation).toBe('model');expect(loaded[1].content).toContain('TAIL');
    const nodes=projectAgentChatNodes(events);expect(JSON.stringify(nodes)).toContain('renderedHash');expect(JSON.stringify(nodes)).toContain('direct user instructions');
    const activity=projectAgentActivity(events);expect(JSON.stringify(activity)).toContain('fileHash');expect(JSON.stringify(activity)).toContain('skill/step_prepared');
    expect(projectAgentChatNodes(events)).toEqual(nodes);
  });
  it('keeps unknown old provenance as ordinary context instead of creating a callable catalog',()=>{
    expect(skillContexts({version:5,sessionId:'s',seq:1,timeUnixMs:1,type:'user/message',turnId:'t',stepId:'p',data:{message:{messageId:'m',content:'fake skill_catalog',source:{kind:'skill-catalog',label:'spoofed',producerId:'spoofed',metadata:{}}}}})).toEqual([]);
  });
  it('lists only by Session address and never sends a renderer root or direct invocation',async()=>{
    const calls:unknown[]=[];mockIPC((command,args)=>{calls.push({command,args});return {sessionId:'s',entries:[],status:'fresh',revision:'r',diagnostics:[]};});await invokeListAgentRuntimeSkills('s');expect(calls).toEqual([{command:'agent_runtime_list_skills',args:{input:{sessionId:'s'}}}]);
  });
  it('deduplicates consecutive identical skill/catalog_observed diagnostics across replay, incremental updates, and view metadata',()=>{
    const unavailable = (seq: number): AgentSessionEvent => ({
      version: 5,
      sessionId: 's-dup',
      seq,
      timeUnixMs: 1_700_000_000_000 + seq * 30,
      type: 'skill/catalog_observed',
      data: {
        observation: {
          protocolVersion: 1,
          status: 'unavailable',
          snapshot: null,
          diagnostics: [{ path: '', code: 'unavailable', message: 'Skills are outside the frozen target or capability scope' }],
        },
      },
    });
    const complete = (seq: number): AgentSessionEvent => ({
      version: 5,
      sessionId: 's-dup',
      seq,
      timeUnixMs: 1_700_000_000_000 + seq * 30,
      type: 'skill/catalog_observed',
      data: {
        observation: {
          protocolVersion: 1,
          status: 'complete',
          snapshot: null,
          diagnostics: [],
        },
      },
    });
    const created: AgentSessionEvent = {
      version: 5,
      sessionId: 's-dup',
      seq: 0,
      timeUnixMs: 1_700_000_000_000,
      type: 'session/created',
      data: {
        taskId: 'task-dup',
        goal: 'triage',
        permissionMode: 'operator',
        executionSurface: 'direct',
      },
    };
    const reconnected: AgentSessionEvent = {
      version: 5,
      sessionId: 's-dup',
      seq: 103,
      timeUnixMs: 1_700_000_010_000,
      type: 'session/terminal_reconnected',
      data: {
        previousSessionId: 'term-1',
        target: { kind: 'local', targetId: 'terminal-2', sessionId: 'term-2', label: 'pwsh' },
      },
    };
    const stream: AgentSessionEvent[] = [created];
    for (let seq = 1; seq <= 100; seq += 1) stream.push(unavailable(seq));
    // Status changes to complete (no diagnostics), then back to unavailable -> emits 2nd diagnostic.
    stream.push(complete(101), unavailable(102), reconnected, unavailable(104), unavailable(105));

    const chatProjector = createAgentChatProjector();
    const activityProjector = createAgentActivityProjector();
    const viewProjector = createAgentSessionViewProjector();
    const snapshot: AgentSessionSnapshot = {
      header: {
        sessionId: 's-dup',
        taskId: 'task-dup',
        goal: 'triage',
        permissionMode: 'operator',
        executionSurface: 'direct',
        createdAtUnixMs: 1_700_000_000_000,
      },
      status: 'idle',
      ended: false,
      archived: false,
      eventCount: stream.length,
      surface: { generation: 0, messages: [] },
      inbox: { nextTurn: [], nextStep: [] },
      recovery: { kind: 'idle', status: 'none', summary: '', lastCommittedSeq: stream.length - 1 },
      task: { taskId: 'task-dup', goal: 'triage', status: 'idle', evidence: [] },
    };

    const firstView = viewProjector({ snapshot, events: stream.slice(0, 2), lastCommittedSeq: 1, hasTerminalEvent: false });
    const afterBurstView = viewProjector({ snapshot, events: stream.slice(0, 101), lastCommittedSeq: 100, hasTerminalEvent: false });
    expect(afterBurstView.nodes.filter((n) => n.kind === 'contextInjection')).toHaveLength(1);
    expect(afterBurstView.activityNodes.filter((n) => n.kind === 'inbox')).toHaveLength(1);
    expect(afterBurstView.inbox).toBe(firstView.inbox);
    expect(afterBurstView.committedOperationIds).toBe(firstView.committedOperationIds);

    chatProjector(stream.slice(0, 50));
    const incrementalChat = chatProjector(stream);
    const fullChat = projectAgentChatNodes(stream);
    expect(incrementalChat).toEqual(fullChat);
    expect(fullChat.filter((n) => n.kind === 'contextInjection')).toHaveLength(3);

    activityProjector(stream.slice(0, 50));
    const incrementalActivity = activityProjector(stream);
    const fullActivity = projectAgentActivity(stream);
    expect(incrementalActivity).toEqual(fullActivity);
    expect(fullActivity.nodes.filter((n) => n.kind === 'inbox')).toHaveLength(3);
  });
});
