import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  analyzeSessionDirectory,
  createAccumulator,
  finalizeMetrics,
  formatMarkdownReport,
  ingestSessionEvents,
} from '../evals/harness-metrics.mjs';

describe('offline agent harness metrics analyzer', () => {
  it('computes cache hit rate, tool failure breakdown, and control-flow counters without leaking payloads', () => {
    const acc = createAccumulator();
    ingestSessionEvents(acc, [
      { version: 5, seq: 1, turnId: 't1', stepId: 's1', type: 'turn/start' },
      { version: 5, seq: 2, turnId: 't1', stepId: 's1', type: 'step/start' },
      {
        version: 5,
        seq: 3,
        turnId: 't1',
        stepId: 's1',
        type: 'request/header',
        data: {
          requestId: 'r1',
          providerId: 'anthropic',
          model: 'claude-sonnet',
          toolSchemas: [{ name: 'read_file' }, { name: 'edit_file' }],
        },
      },
      {
        version: 5,
        seq: 4,
        turnId: 't1',
        stepId: 's1',
        type: 'request/context',
        data: {
          requestId: 'r1',
          systemTokens: 1200,
          toolSchemaTokens: 2400,
          messageTokens: 3600,
        },
      },
      {
        version: 5,
        seq: 5,
        turnId: 't1',
        stepId: 's1',
        type: 'request/usage',
        data: {
          requestId: 'r1',
          finishReason: 'toolCalls',
          usage: {
            uncachedInputTokens: 1000,
            cacheReadTokens: 3000,
            cacheWriteTokens: 0,
            outputTokens: 200,
          },
        },
      },
      {
        version: 5,
        seq: 6,
        turnId: 't1',
        stepId: 's1',
        type: 'tool/call',
        data: { call: { callId: 'c1', name: 'edit_file', arguments: { oldString: 'SECRET_PAYLOAD_SHOULD_NOT_APPEAR' } } },
      },
      {
        version: 5,
        seq: 7,
        turnId: 't1',
        stepId: 's1',
        type: 'tool/call',
        data: { call: { callId: 'c2', name: 'read_file', arguments: { path: 'a.ts' } } },
      },
      {
        version: 5,
        seq: 8,
        turnId: 't1',
        stepId: 's1',
        type: 'tool/result',
        data: {
          callId: 'c1',
          name: 'edit_file',
          status: 'failed',
          summary: 'edit_file oldString was not found; SECRET_VALUE_123',
          durationMs: 40,
        },
      },
      {
        version: 5,
        seq: 9,
        turnId: 't1',
        stepId: 's1',
        type: 'tool/result',
        data: {
          callId: 'c2',
          name: 'read_file',
          status: 'rejected',
          summary: 'Not started (supersededByUserSteering)',
        },
      },
      {
        version: 5,
        seq: 10,
        turnId: 't1',
        stepId: 's2',
        type: 'user/message',
        data: {
          message: { source: { label: 'loop-recovery' }, content: 'SECRET_USER_TEXT' },
        },
      },
      {
        version: 5,
        seq: 11,
        turnId: 't1',
        stepId: 's2',
        type: 'compaction/end',
        data: { status: 'completed', durationMs: 300 },
      },
      {
        version: 5,
        seq: 12,
        turnId: 't1',
        stepId: 's2',
        type: 'context/micro_compacted',
        data: { cutoffSeq: 9 },
      },
    ]);

    const metrics = finalizeMetrics(acc);
    expect(metrics.sessionsAnalyzed).toBe(1);
    expect(metrics.turns).toBe(1);
    expect(metrics.steps).toBe(1);
    expect(metrics.avgToolSchemasPerRequest).toBe(2);
    expect(metrics.usage.cacheHitRate).toBe(0.75);
    expect(metrics.byProvider['anthropic:claude-sonnet'].cacheHitRate).toBe(0.75);
    expect(metrics.tools.maxCallsInSingleStep).toBe(2);
    expect(metrics.tools.byName.edit_file.failed).toBe(1);
    expect(metrics.tools.byName.edit_file.failureReasons.notFound).toBe(1);
    expect(metrics.controlFlow.steeringInterrupts).toBe(1);
    expect(metrics.controlFlow.loopRecoveries).toBe(1);
    expect(metrics.controlFlow.compactionsCompleted).toBe(1);
    expect(metrics.controlFlow.microCompactions).toBe(1);

    const report = formatMarkdownReport(metrics);
    expect(report).toContain('Prompt cache hit rate: 75.0%');
    expect(report).not.toContain('SECRET_PAYLOAD_SHOULD_NOT_APPEAR');
    expect(report).not.toContain('SECRET_VALUE_123');
    expect(report).not.toContain('SECRET_USER_TEXT');
  });

  it('reads jsonl files from a directory and tolerates malformed lines', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellspan-harness-metrics-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'session-1.jsonl'),
        `${JSON.stringify({ seq: 1, payload: { type: 'turn/start' } })}\nnot-json\n`,
      );
      const metrics = analyzeSessionDirectory(dir);
      expect(metrics.sessionsAnalyzed).toBe(1);
      expect(metrics.turns).toBe(1);
      expect(metrics.malformedLines).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
