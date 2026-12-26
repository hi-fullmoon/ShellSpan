#!/usr/bin/env node
/**
 * Read-only offline Agent harness metrics analyzer for event-v5 JSONL session logs.
 * Outputs only aggregate counters and rates — never message text, commands, paths, or secrets.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function classifyEditFailure(summary) {
  if (typeof summary !== 'string') return 'other';
  const lower = summary.toLowerCase();
  if (lower.includes('sha256') || lower.includes('digest') || lower.includes('precondition')) {
    return 'sha256Mismatch';
  }
  if (lower.includes('not unique') || lower.includes('multiple')) {
    return 'notUnique';
  }
  if (lower.includes('not found')) {
    return 'notFound';
  }
  if (lower.includes('no prior read_file')) {
    return 'missingPriorRead';
  }
  if (lower.includes('unchanged') || lower.includes('no changes')) {
    return 'unchanged';
  }
  return 'other';
}

function classifyPatchFailure(summary) {
  if (typeof summary !== 'string') return 'other';
  const lower = summary.toLowerCase();
  if (lower.includes('sha256') || lower.includes('digest') || lower.includes('precondition')) {
    return 'sha256Mismatch';
  }
  if (lower.includes('hunk') || lower.includes('context') || lower.includes('patch')) {
    return 'hunkOrContextMismatch';
  }
  return 'other';
}

function createProviderBucket() {
  return {
    requests: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheHitRate: null,
  };
}

function createToolBucket() {
  return {
    total: 0,
    completed: 0,
    failed: 0,
    rejected: 0,
    timedOut: 0,
    cancelled: 0,
    uncertain: 0,
    failureRate: 0,
    totalDurationMs: 0,
    durationSamples: 0,
    avgDurationMs: null,
    failureReasons: {},
  };
}

function finalizeRate(numerator, denominator) {
  if (!denominator) return null;
  return Number((numerator / denominator).toFixed(4));
}

export function createEmptyMetrics() {
  return {
    sessionsAnalyzed: 0,
    malformedLines: 0,
    turns: 0,
    steps: 0,
    avgStepsPerTurn: null,
    requests: 0,
    avgToolSchemasPerRequest: null,
    avgSystemTokens: null,
    avgToolSchemaTokens: null,
    avgMessageTokens: null,
    usage: {
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalInputTokens: 0,
      cacheHitRate: null,
    },
    byProvider: {},
    tools: {
      totalCalls: 0,
      maxCallsInSingleStep: 0,
      avgCallsPerToolStep: null,
      byName: {},
    },
    controlFlow: {
      compactionsCompleted: 0,
      compactionsFailed: 0,
      microCompactions: 0,
      loopRecoveries: 0,
      outputLimitStops: 0,
      steeringInterrupts: 0,
      priorFailureSkips: 0,
    },
  };
}

export function createAccumulator() {
  return {
    metrics: createEmptyMetrics(),
    toolSchemaSamples: 0,
    toolSchemaTotal: 0,
    systemTokenSamples: 0,
    systemTokenTotal: 0,
    toolTokenSamples: 0,
    toolTokenTotal: 0,
    messageTokenSamples: 0,
    messageTokenTotal: 0,
    toolSteps: 0,
    toolCallsInToolSteps: 0,
  };
}

export function ingestSessionEvents(acc, events) {
  if (!Array.isArray(events) || events.length === 0) return;
  acc.metrics.sessionsAnalyzed += 1;

  const requestProvider = new Map();
  const callsPerStep = new Map();

  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const type = typeof event.type === 'string' ? event.type : event.payload?.type;
    const payload =
      event.data && typeof event.data === 'object'
        ? event.data
        : event.payload && typeof event.payload === 'object'
          ? event.payload
          : event;
    if (!type || !payload || typeof payload !== 'object') continue;

    if (type === 'turn/start') {
      acc.metrics.turns += 1;
      continue;
    }

    if (type === 'step/start') {
      acc.metrics.steps += 1;
      continue;
    }

    if (type === 'request/header') {
      const providerKey = `${payload.providerId || 'unknown'}:${payload.model || 'unknown'}`;
      if (typeof payload.requestId === 'string') {
        requestProvider.set(payload.requestId, providerKey);
      }
      if (Array.isArray(payload.toolSchemas)) {
        acc.toolSchemaSamples += 1;
        acc.toolSchemaTotal += payload.toolSchemas.length;
      }
      continue;
    }

    if (type === 'request/start') {
      const providerKey = `${payload.providerId || 'unknown'}:${payload.model || 'unknown'}`;
      if (typeof payload.requestId === 'string' && !requestProvider.has(payload.requestId)) {
        requestProvider.set(payload.requestId, providerKey);
      }
      continue;
    }

    if (type === 'request/context') {
      if (typeof payload.systemTokens === 'number') {
        acc.systemTokenSamples += 1;
        acc.systemTokenTotal += payload.systemTokens;
      }
      if (typeof payload.toolSchemaTokens === 'number') {
        acc.toolTokenSamples += 1;
        acc.toolTokenTotal += payload.toolSchemaTokens;
      }
      if (typeof payload.messageTokens === 'number') {
        acc.messageTokenSamples += 1;
        acc.messageTokenTotal += payload.messageTokens;
      }
      continue;
    }

    if (type === 'request/usage') {
      acc.metrics.requests += 1;
      const usage = payload.usage || {};
      const uncached = Number(usage.uncachedInputTokens || 0);
      const cacheRead = Number(usage.cacheReadTokens || 0);
      const cacheWrite = Number(usage.cacheWriteTokens || 0);
      const output = Number(usage.outputTokens || 0);
      const reasoning = Number(usage.reasoningTokens || 0);

      acc.metrics.usage.uncachedInputTokens += uncached;
      acc.metrics.usage.cacheReadTokens += cacheRead;
      acc.metrics.usage.cacheWriteTokens += cacheWrite;
      acc.metrics.usage.outputTokens += output;
      acc.metrics.usage.reasoningTokens += reasoning;

      const providerKey = requestProvider.get(payload.requestId) || 'unknown:unknown';
      if (!acc.metrics.byProvider[providerKey]) {
        acc.metrics.byProvider[providerKey] = createProviderBucket();
      }
      const bucket = acc.metrics.byProvider[providerKey];
      bucket.requests += 1;
      bucket.uncachedInputTokens += uncached;
      bucket.cacheReadTokens += cacheRead;
      bucket.cacheWriteTokens += cacheWrite;
      bucket.outputTokens += output;
      bucket.reasoningTokens += reasoning;

      if (payload.finishReason === 'length') {
        acc.metrics.controlFlow.outputLimitStops += 1;
      }
      continue;
    }

    if (type === 'tool/call') {
      const stepKey = event.stepId || `seq-${event.seq}`;
      callsPerStep.set(stepKey, (callsPerStep.get(stepKey) || 0) + 1);
      continue;
    }

    if (type === 'tool/result') {
      const name = typeof payload.name === 'string' && payload.name ? payload.name : 'unknown';
      const status = payload.status;
      if (!acc.metrics.tools.byName[name]) {
        acc.metrics.tools.byName[name] = createToolBucket();
      }
      const bucket = acc.metrics.tools.byName[name];
      bucket.total += 1;
      acc.metrics.tools.totalCalls += 1;

      if (status === 'completed') bucket.completed += 1;
      else if (status === 'failed') bucket.failed += 1;
      else if (status === 'rejected') bucket.rejected += 1;
      else if (status === 'timedOut') bucket.timedOut += 1;
      else if (status === 'cancelled') bucket.cancelled += 1;
      else if (status === 'uncertain') bucket.uncertain += 1;

      if (typeof payload.durationMs === 'number' && payload.durationMs >= 0) {
        bucket.totalDurationMs += payload.durationMs;
        bucket.durationSamples += 1;
      }

      if (status === 'failed') {
        if (name === 'edit_file') {
          const reason = classifyEditFailure(payload.summary);
          bucket.failureReasons[reason] = (bucket.failureReasons[reason] || 0) + 1;
        } else if (name === 'apply_patch') {
          const reason = classifyPatchFailure(payload.summary);
          bucket.failureReasons[reason] = (bucket.failureReasons[reason] || 0) + 1;
        }
      }

      if (
        (status === 'cancelled' || status === 'rejected') &&
        typeof payload.summary === 'string'
      ) {
        if (payload.summary.includes('supersededByUserSteering')) {
          acc.metrics.controlFlow.steeringInterrupts += 1;
        } else if (payload.summary.includes('skippedAfterPriorToolFailure')) {
          acc.metrics.controlFlow.priorFailureSkips += 1;
        }
      }
      continue;
    }

    if (type === 'compaction/end') {
      if (payload.status === 'completed') {
        acc.metrics.controlFlow.compactionsCompleted += 1;
      } else if (payload.status === 'failed') {
        acc.metrics.controlFlow.compactionsFailed += 1;
      }
      continue;
    }

    if (type === 'context/micro_compacted') {
      acc.metrics.controlFlow.microCompactions += 1;
      continue;
    }

    if (type === 'user/message') {
      const label = payload.message?.source?.label;
      if (label === 'loop-recovery') {
        acc.metrics.controlFlow.loopRecoveries += 1;
      }
    }
  }

  for (const count of callsPerStep.values()) {
    acc.toolSteps += 1;
    acc.toolCallsInToolSteps += count;
    if (count > acc.metrics.tools.maxCallsInSingleStep) {
      acc.metrics.tools.maxCallsInSingleStep = count;
    }
  }
}

export function finalizeMetrics(acc) {
  const m = acc.metrics;
  m.avgStepsPerTurn = m.turns > 0 ? Number((m.steps / m.turns).toFixed(2)) : null;
  m.avgToolSchemasPerRequest =
    acc.toolSchemaSamples > 0
      ? Number((acc.toolSchemaTotal / acc.toolSchemaSamples).toFixed(2))
      : null;
  m.avgSystemTokens =
    acc.systemTokenSamples > 0 ? Math.round(acc.systemTokenTotal / acc.systemTokenSamples) : null;
  m.avgToolSchemaTokens =
    acc.toolTokenSamples > 0 ? Math.round(acc.toolTokenTotal / acc.toolTokenSamples) : null;
  m.avgMessageTokens =
    acc.messageTokenSamples > 0 ? Math.round(acc.messageTokenTotal / acc.messageTokenSamples) : null;

  const totalInput =
    m.usage.uncachedInputTokens + m.usage.cacheReadTokens + m.usage.cacheWriteTokens;
  m.usage.totalInputTokens = totalInput;
  m.usage.cacheHitRate = finalizeRate(m.usage.cacheReadTokens, totalInput);

  for (const bucket of Object.values(m.byProvider)) {
    const providerInput =
      bucket.uncachedInputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens;
    bucket.cacheHitRate = finalizeRate(bucket.cacheReadTokens, providerInput);
  }

  m.tools.avgCallsPerToolStep =
    acc.toolSteps > 0 ? Number((acc.toolCallsInToolSteps / acc.toolSteps).toFixed(2)) : null;

  for (const bucket of Object.values(m.tools.byName)) {
    bucket.failureRate = bucket.total > 0 ? Number((bucket.failed / bucket.total).toFixed(4)) : 0;
    bucket.avgDurationMs =
      bucket.durationSamples > 0 ? Math.round(bucket.totalDurationMs / bucket.durationSamples) : null;
  }

  return m;
}

export function parseJsonlFile(filePath, acc) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const events = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      acc.metrics.malformedLines += 1;
    }
  }
  ingestSessionEvents(acc, events);
}

export function analyzeSessionDirectory(dirPath) {
  const acc = createAccumulator();
  if (!fs.existsSync(dirPath)) {
    return finalizeMetrics(acc);
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    parseJsonlFile(path.join(dirPath, entry.name), acc);
  }
  return finalizeMetrics(acc);
}

function formatPct(rate) {
  if (rate === null || rate === undefined) return 'n/a';
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatMarkdownReport(metrics) {
  const lines = [
    '# Agent Harness Offline Metrics',
    '',
    `- Sessions analyzed: ${metrics.sessionsAnalyzed} (malformed lines: ${metrics.malformedLines})`,
    `- Turns: ${metrics.turns} | Steps: ${metrics.steps} | Avg steps/turn: ${metrics.avgStepsPerTurn ?? 'n/a'}`,
    `- Requests: ${metrics.requests} | Avg tool schemas/req: ${metrics.avgToolSchemasPerRequest ?? 'n/a'}`,
    `- Avg context tokens (system / tools / messages): ${metrics.avgSystemTokens ?? 'n/a'} / ${metrics.avgToolSchemaTokens ?? 'n/a'} / ${metrics.avgMessageTokens ?? 'n/a'}`,
    `- Prompt cache hit rate: ${formatPct(metrics.usage.cacheHitRate)} (read=${metrics.usage.cacheReadTokens}, write=${metrics.usage.cacheWriteTokens}, uncached=${metrics.usage.uncachedInputTokens})`,
    `- Control flow: compactions=${metrics.controlFlow.compactionsCompleted} (failed=${metrics.controlFlow.compactionsFailed}), microCompactions=${metrics.controlFlow.microCompactions}, loopRecoveries=${metrics.controlFlow.loopRecoveries}, outputLimitStops=${metrics.controlFlow.outputLimitStops}, steeringInterrupts=${metrics.controlFlow.steeringInterrupts}, priorFailureSkips=${metrics.controlFlow.priorFailureSkips}`,
    '',
    '## Tool Summary',
    '',
    '| Tool | Total | Completed | Failed | Failure Rate | Avg ms |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  ];

  const sortedTools = Object.entries(metrics.tools.byName).sort((a, b) => b[1].total - a[1].total);
  for (const [name, bucket] of sortedTools) {
    lines.push(
      `| ${name} | ${bucket.total} | ${bucket.completed} | ${bucket.failed} | ${formatPct(bucket.failureRate)} | ${bucket.avgDurationMs ?? 'n/a'} |`,
    );
  }
  return lines.join('\n');
}

function defaultSessionsDir() {
  const dataRoot =
    process.env.SHELLSPAN_DATA_DIR || path.join(os.homedir(), '.shellspan-dev');
  return path.join(dataRoot, 'agent', 'sessions');
}

export function parseCliArgs(argv) {
  let dir = defaultSessionsDir();
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--dir' && i + 1 < argv.length) {
      dir = argv[i + 1];
      i += 1;
    }
  }
  return { dir, json };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { dir, json } = parseCliArgs(process.argv.slice(2));
  const metrics = analyzeSessionDirectory(dir);
  process.stdout.write(json ? `${JSON.stringify(metrics, null, 2)}\n` : `${formatMarkdownReport(metrics)}\n`);
}
