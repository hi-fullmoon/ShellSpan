import type {
  AiBackgroundJobLink,
  AiBackgroundJobObservationSummary,
  AiConversationNode,
  AiToolNode,
  AiTurnProcessChildNode,
} from './conversation-node';

/**
 * Settle an unfinished tool node once its enclosing step, turn, or session has
 * stopped without a durable `tool/result`. A dispatched execution (`idempotency`
 * recorded by `tool/execution`) has an unknown outcome; never-dispatched calls
 * settle as failed without implying execution.
 */
export function settleUnsettledToolState(node: AiToolNode): AiToolNode['state'] {
  if (node.state !== 'preparing' && node.state !== 'approval' && node.state !== 'running') {
    return node.state;
  }
  return node.idempotency !== null ? 'uncertain' : 'failed';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function firstString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function firstNumber(record: Record<string, unknown> | null, keys: readonly string[]): number | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function normalizedToolName(name: string | null | undefined): string {
  return (name ?? '').trim().toLowerCase().replace(/[.\-]/gu, '_');
}

function backgroundObservationAction(node: AiToolNode): 'wait' | 'kill' | null {
  const names = [normalizedToolName(node.name), normalizedToolName(node.nativeName)];
  if (names.some(name => name === 'kill_process' || name === 'process_kill' || name === 'stop_process')) return 'kill';
  if (names.some(name => name === 'wait_process' || name === 'process_wait' || name === 'wait_terminal')) return 'wait';
  return null;
}

function extractProcessHandle(node: AiToolNode): string | null {
  const output = asRecord(node.output);
  const job = asRecord(output?.job);
  const input = asRecord(node.input);
  return firstString(output, ['processHandle', 'process_handle'])
    ?? firstString(job, ['processHandle', 'process_handle'])
    ?? firstString(input, ['processHandle', 'process_handle']);
}

function extractObservationOutput(output: Record<string, unknown> | null): string {
  if (!output) return '';
  if (typeof output.combinedOutput === 'string') return output.combinedOutput;
  const stdout = typeof output.stdout === 'string' ? output.stdout : '';
  const stderr = typeof output.stderr === 'string' ? output.stderr : '';
  const separator = stdout && stderr && !stdout.endsWith('\n') && !stderr.startsWith('\n') ? '\n' : '';
  return `${stdout}${separator}${stderr}`;
}

function parseObservedJobState(
  node: AiToolNode,
  output: Record<string, unknown> | null,
  exitCode: number | null,
): AiBackgroundJobObservationSummary['state'] {
  if (node.state === 'running' || node.state === 'preparing') return 'running';
  const job = asRecord(output?.job);
  const rawState = (firstString(job, ['state']) ?? firstString(output, ['state']) ?? '').toLowerCase();
  if (rawState === 'exited' || rawState === 'completed') return 'exited';
  if (rawState === 'running' || rawState === 'starting') return 'running';
  if (rawState === 'rejected') return 'rejected';
  if (rawState === 'uncertain' || node.state === 'uncertain') return 'uncertain';
  if (exitCode !== null) return 'exited';
  return 'unknown';
}

/** Link wait_process / kill_process observations back to their background launch card in the same turn. */
export function linkBackgroundJobTools(children: readonly AiTurnProcessChildNode[]): AiTurnProcessChildNode[] {
  const tools = children.filter((child): child is AiToolNode => child.kind === 'tool')
    .sort((left, right) => left.firstSeq - right.firstSeq || left.lastSeq - right.lastSeq);
  const launchesByHandle = new Map<string, AiToolNode>();
  const observationsByLaunchKey = new Map<string, Array<{ node: AiToolNode; action: 'wait' | 'kill'; handle: string }>>();

  for (const tool of tools) {
    const input = asRecord(tool.input);
    const observationAction = backgroundObservationAction(tool);
    if (observationAction) {
      const handle = extractProcessHandle(tool);
      if (!handle) continue;
      const launch = launchesByHandle.get(JSON.stringify([tool.sessionId, handle]));
      if (!launch || tool.firstSeq < launch.firstSeq) continue;
      const list = observationsByLaunchKey.get(launch.key) ?? [];
      list.push({ node: tool, action: observationAction, handle });
      observationsByLaunchKey.set(launch.key, list);
      continue;
    }
    if (input?.background === true) {
      const handle = extractProcessHandle(tool);
      if (!handle) continue;
      launchesByHandle.set(JSON.stringify([tool.sessionId, handle]), tool);
    }
  }

  if (observationsByLaunchKey.size === 0) return [...children];

  const launchSummaries = new Map<string, AiBackgroundJobObservationSummary>();
  const observationLinks = new Map<string, AiBackgroundJobLink>();

  for (const [launchKey, observations] of observationsByLaunchKey) {
    let latestState: AiBackgroundJobObservationSummary['state'] = 'unknown';
    let latestExitCode: number | null = null;
    let stopRequested = false;
    let observing = false;
    let combinedOutput = '';
    let lastChunk = '';
    let latestObserverToolKey = '';
    let handle = '';

    for (const { node, action, handle: obsHandle } of observations) {
      handle = obsHandle;
      latestObserverToolKey = node.key;
      const output = asRecord(node.output);
      const job = asRecord(output?.job);
      const rawExit = firstNumber(job ?? output, ['exitCode', 'exit_code', 'code'])
        ?? firstNumber(output, ['exitCode', 'exit_code', 'code']);
      const observedState = parseObservedJobState(node, output, rawExit);
      const exitCode = observedState === 'running' ? null : rawExit;

      latestState = observedState;
      if (exitCode !== null) latestExitCode = exitCode;
      if (action === 'kill' || output?.stopRequested === true) stopRequested = true;
      observing = node.state === 'running' || node.state === 'preparing';

      const chunk = extractObservationOutput(output);
      if (chunk && chunk !== lastChunk) {
        const sep = combinedOutput && !combinedOutput.endsWith('\n') && !chunk.startsWith('\n') ? '\n' : '';
        combinedOutput = `${combinedOutput}${sep}${chunk}`;
        lastChunk = chunk;
      }

      observationLinks.set(node.key, {
        launchToolKey: launchKey,
        processHandle: obsHandle,
        action,
        observedState,
        exitCode,
      });
    }

    launchSummaries.set(launchKey, {
      processHandle: handle,
      state: latestState,
      exitCode: latestExitCode,
      output: combinedOutput,
      observing,
      ...(stopRequested ? { stopRequested: true } : {}),
      latestObserverToolKey,
      observationCount: observations.length,
    });
  }

  return children.map((child) => {
    if (child.kind !== 'tool') return child;
    const backgroundJob = launchSummaries.get(child.key);
    if (backgroundJob) return { ...child, backgroundJob };
    const linkedBackgroundJob = observationLinks.get(child.key);
    if (linkedBackgroundJob) return { ...child, linkedBackgroundJob };
    return child;
  });
}

export function storedToolOutputId(node: AiToolNode): string | undefined {
  if (typeof node.output !== 'object' || node.output === null || Array.isArray(node.output)) return;
  const output = node.output as Record<string, unknown>;
  if (output.readWith === 'read_tool_result' && typeof output.artifactRef === 'string'
    && /^artifact-[0-9a-f]{32}$/u.test(output.artifactRef)) return output.artifactRef;
}

function resultReadIdentity(node: AiToolNode): string | null {
  if (node.name !== 'read_tool_result' || node.effect !== 'readOnly' || !node.turnId) return null;
  if (typeof node.input !== 'object' || node.input === null || Array.isArray(node.input)) return null;
  const input = node.input as Record<string, unknown>;
  const offset = input.offset === undefined ? 0 : input.offset;
  if (typeof input.artifactId !== 'string' || !input.artifactId
    || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return null;
  if (node.state === 'succeeded') {
    if (typeof node.output !== 'object' || node.output === null || Array.isArray(node.output)) return null;
    const output = node.output as Record<string, unknown>;
    if (output.artifactRef !== input.artifactId || output.offset !== offset
      || typeof output.nextOffset !== 'number' || !Number.isSafeInteger(output.nextOffset)
      || output.nextOffset < offset) return null;
  }
  return JSON.stringify([node.sessionId, node.turnId, input.artifactId, offset]);
}

const RECOVERABLE_FILE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'read_file',
  'list_directory',
  'search_text',
  'trash_file',
]);
const READ_ONLY_PROBE_FILE_TOOLS = new Set(['read_file', 'list_directory', 'search_text']);
const RECOVERABLE_TERMINAL_TOOLS = new Set(['run_terminal_command', 'terminal_execute', 'exec_command']);
const RECOVERABLE_PROCESS_TOOLS = new Set(['wait_process', 'kill_process', 'write_process_input']);

export function isUnexecutedRejectedTool(node: AiToolNode): boolean {
  if (node.state !== 'rejected') return false;
  if (typeof node.output !== 'object' || node.output === null || Array.isArray(node.output)) return false;
  const output = node.output as Record<string, unknown>;
  return output.executed === false || output.schedulerAdmission === 'notStarted';
}

export function isPreparationValidationFailure(node: AiToolNode): boolean {
  if (node.state !== 'rejected' || node.approval?.status === 'rejected') return false;
  if (typeof node.output !== 'object' || node.output === null || Array.isArray(node.output)) return false;
  const output = node.output as Record<string, unknown>;
  if (output.code !== 'TOOL_PREPARATION_REJECTED' || output.policyDenied === true) {
    return false;
  }
  const diagnostic = `${node.error ?? ''} ${node.summary ?? ''}`.toLowerCase();
  return !(
    /\bagent_[a-z_]+_denied\b/.test(diagnostic)
    || diagnostic.includes('policy_denied')
    || diagnostic.includes('traversal is denied')
    || diagnostic.includes('escapes the frozen root')
  );
}

function fileToolTarget(node: AiToolNode): { readonly scope: string; readonly path: string; readonly query?: string } | null {
  if (typeof node.input !== 'object' || node.input === null || Array.isArray(node.input)) return null;
  const input = node.input as Record<string, unknown>;
  const scope = typeof input.fileScope === 'string' && input.fileScope.trim()
    ? input.fileScope.trim()
    : 'workspace';
  const query = typeof input.query === 'string' ? input.query : undefined;
  const direct = typeof input.path === 'string' ? input.path.trim() : '';
  if (direct) return { scope, path: direct, query };
  if (Array.isArray(input.preconditions)) {
    for (const item of input.preconditions) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const candidate = (item as Record<string, unknown>).path;
        if (typeof candidate === 'string' && candidate.trim()) {
          return { scope, path: candidate.trim(), query };
        }
      }
    }
  }
  return null;
}

function preparationRetryIdentity(node: AiToolNode): string | null {
  if (!node.turnId) return null;
  if (node.state === 'rejected' && (!isPreparationValidationFailure(node) || !isUnexecutedRejectedTool(node))) {
    return null;
  }
  const input = typeof node.input === 'object' && node.input !== null && !Array.isArray(node.input)
    ? (node.input as Record<string, unknown>)
    : null;
  if (!input) return null;

  const canonicalName = node.name;
  if (RECOVERABLE_FILE_TOOLS.has(canonicalName)) {
    const target = fileToolTarget(node);
    if (!target) return null;
    if (canonicalName === 'search_text') {
      if (!target.query) return null;
      return JSON.stringify(['prep-file', node.sessionId, node.turnId, canonicalName, target.scope, target.path, target.query]);
    }
    return JSON.stringify(['prep-file', node.sessionId, node.turnId, canonicalName, target.scope, target.path]);
  }
  if (RECOVERABLE_TERMINAL_TOOLS.has(canonicalName)) {
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    if (!command) return null;
    return JSON.stringify(['prep-cmd', node.sessionId, node.turnId, command]);
  }
  if (canonicalName === 'probe_http') {
    const port = typeof input.port === 'number' && Number.isSafeInteger(input.port) ? input.port : null;
    const path = typeof input.path === 'string' ? input.path.trim() : '';
    if (port === null || !path) return null;
    return JSON.stringify(['prep-http', node.sessionId, node.turnId, port, path]);
  }
  if (canonicalName === 'transfer_file') {
    const direction = typeof input.direction === 'string' ? input.direction.trim() : '';
    const sourcePath = typeof input.sourcePath === 'string' ? input.sourcePath.trim() : '';
    const destinationPath = typeof input.destinationPath === 'string' ? input.destinationPath.trim() : '';
    if (!direction || !sourcePath || !destinationPath) return null;
    return JSON.stringify(['prep-transfer', node.sessionId, node.turnId, direction, sourcePath, destinationPath]);
  }
  if (RECOVERABLE_PROCESS_TOOLS.has(canonicalName)) {
    const handle = typeof input.processHandle === 'string' ? input.processHandle.trim() : '';
    if (!handle) return null;
    return JSON.stringify(['prep-proc', node.sessionId, node.turnId, canonicalName, handle]);
  }
  return null;
}

function normalizeVirtualRootRelativePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '.';
  if (trimmed === '/') return '.';
  if (trimmed.startsWith('/')) {
    const stripped = trimmed.replace(/^\/+/u, '');
    if (!stripped || stripped.split('/').includes('..')) return null;
    return stripped;
  }
  if (trimmed === '.' || trimmed === './') return '.';
  return trimmed.replace(/^(?:\.\/)+/u, '') || '.';
}

function virtualRootProbeRetryIdentity(node: AiToolNode): string | null {
  if (!node.turnId || !READ_ONLY_PROBE_FILE_TOOLS.has(node.name)) return null;
  if (typeof node.input !== 'object' || node.input === null || Array.isArray(node.input)) return null;
  const input = node.input as Record<string, unknown>;
  const scope = typeof input.fileScope === 'string' && input.fileScope.trim()
    ? input.fileScope.trim()
    : 'workspace';
  const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
  const query = node.name === 'search_text'
    ? (typeof input.query === 'string' ? input.query : null)
    : '';
  if (query === null) return null;

  if (node.state === 'failed' || node.state === 'rejected') {
    if (node.approval?.status === 'rejected') return null;
    if (!rawPath.startsWith('/')) return null;
    const output = typeof node.output === 'object' && node.output !== null && !Array.isArray(node.output)
      ? (node.output as Record<string, unknown>)
      : null;
    if (output?.policyDenied === true) return null;
    const diagnostic = `${node.error ?? ''} ${node.summary ?? ''}`.toLowerCase();
    if (
      /\bagent_[a-z_]+_denied\b/.test(diagnostic)
      || diagnostic.includes('policy_denied')
      || diagnostic.includes('traversal is denied')
      || diagnostic.includes('symlink')
    ) {
      return null;
    }
    const looksLikeVirtualRootError = diagnostic.includes('escapes the frozen root')
      || diagnostic.includes('does not exist')
      || diagnostic.includes('failed to canonicalize scoped path');
    if (!looksLikeVirtualRootError) return null;
    const normalized = normalizeVirtualRootRelativePath(rawPath);
    if (!normalized) return null;
    return JSON.stringify(['virtual-root-probe', node.sessionId, node.turnId, node.name, scope, normalized, query]);
  }

  if (node.state === 'succeeded') {
    const normalized = normalizeVirtualRootRelativePath(rawPath);
    if (!normalized) return null;
    return JSON.stringify(['virtual-root-probe', node.sessionId, node.turnId, node.name, scope, normalized, query]);
  }

  return null;
}

/** Derive presentation metadata from committed retries without changing failure evidence. */
export function markRecoveredToolReads(children: readonly AiTurnProcessChildNode[]): AiTurnProcessChildNode[] {
  const pending = new Map<string, AiToolNode[]>();
  const recovered = new Map<string, string>();
  const tools = children.filter((child): child is AiToolNode => child.kind === 'tool')
    .sort((left, right) => left.lastSeq - right.lastSeq);
  for (const tool of tools) {
    if (tool.state !== 'failed' && tool.state !== 'rejected' && tool.state !== 'succeeded') continue;
    const identities: string[] = [];
    const primary = tool.state === 'rejected'
      ? preparationRetryIdentity(tool)
      : resultReadIdentity(tool) ?? (tool.state === 'succeeded' ? preparationRetryIdentity(tool) : null);
    if (primary) identities.push(primary);
    const probe = virtualRootProbeRetryIdentity(tool);
    if (probe && !identities.includes(probe)) identities.push(probe);
    if (identities.length === 0) continue;
    if (tool.state === 'failed' || tool.state === 'rejected') {
      for (const identity of identities) {
        const failures = pending.get(identity) ?? [];
        failures.push(tool);
        pending.set(identity, failures);
      }
    } else {
      for (const identity of identities) {
        for (const failure of pending.get(identity) ?? []) {
          // A concurrent attempt started before the failure is not a recovery attempt.
          if (tool.firstSeq > failure.lastSeq) recovered.set(failure.key, tool.key);
        }
        pending.set(identity, (pending.get(identity) ?? []).filter(failure => !recovered.has(failure.key)));
      }
    }
  }
  return children.map((child) => child.kind === 'tool' && recovered.has(child.key)
    ? { ...child, recoveredByToolKey: recovered.get(child.key) }
    : child);
}

type ToolIdentity = Pick<AiToolNode, 'sessionId'> & (
  | Readonly<{ nodeKey: string }>
  | Pick<AiToolNode, 'turnId' | 'stepId' | 'callId'>
);

/** Resolve the same scoped tool for approval metadata and parameter inspection. */
export function findConversationTool(
  nodes: readonly AiConversationNode[],
  identity: ToolIdentity,
): AiToolNode | undefined {
  for (const node of nodes) {
    if (node.kind === 'turnProcess') {
      const tool = findConversationTool(node.children, identity);
      if (tool) return tool;
    } else if (node.kind === 'tool'
      && node.sessionId === identity.sessionId
      && ('nodeKey' in identity
        ? node.key === identity.nodeKey
        : node.turnId === identity.turnId
          && node.stepId === identity.stepId
          && node.callId === identity.callId)) {
      return node;
    }
  }
  return undefined;
}
