import type { IDisposable, IMarker, Terminal } from '@xterm/xterm';
import type { NativeInputDisplayBinding } from '@/lib/terminal/native-input-display';
import { subscribeLocale, t } from '@/locales';
import { agentTerminalCommandMeta, type AgentTerminalCommandMeta } from '../agent-terminal-command-meta';
import { agentTerminalLeaseState } from '../agent-terminal-lease-state';

interface CommandRange {
  operationId: string;
  start: IMarker;
  end?: { marker: IMarker; exclusive: boolean };
  element?: HTMLDivElement;
  bounds?: { top: number; height: number };
  state?: 'typing' | 'settled';
  lastStyle?: string;
}

interface PendingCommand {
  operationId: string;
  visible: boolean;
  anchored: boolean;
  range?: CommandRange;
  submitted?: boolean;
}

interface RenderServiceDimensions {
  css?: {
    cell?: {
      height?: number;
    };
  };
}

interface TerminalRenderInternals {
  _core?: {
    _renderService?: {
      dimensions?: RenderServiceDimensions;
    };
  };
}

const MAX_PENDING_COMMANDS = 256;
const NATIVE_CAPTURE_MARKER = /^ShellSpanCapture=[0-9a-f]{64}$/;
const GUTTER_HIT_WIDTH_PX = 14;
const HOVER_SHOW_DELAY_MS = 200;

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
  range: CommandRange,
  meta: AgentTerminalCommandMeta | undefined,
  isCurrentLease: boolean,
): { label: string; tone: 'ok' | 'error' | 'active' | 'neutral' } {
  if (range.state === 'typing') {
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

/** Presentation only. OSC markers never acknowledge execution or release input. */
export function installTerminalCommandDecorations(
  terminal: Terminal,
  sessionId: string,
  nativeDisplay?: NativeInputDisplayBinding,
  writeBarrier?: (callback: () => void) => void,
): IDisposable & { rebind(): void } {
  const ranges = new Set<CommandRange>();
  const pendingCommands: PendingCommand[] = [];
  const submittedOperations = new Set<string>();
  const flushWriteBarrier = writeBarrier ?? ((callback: () => void) => terminal.write('', callback));
  let operationId: string | undefined;
  let prompt: IMarker | undefined;
  let promptReady = true;
  let disposed = false;
  let frame: number | undefined;
  let cachedScreen: HTMLElement | null = null;
  let cachedRows: HTMLElement | null = null;
  let cachedTerminalElement: HTMLElement | null = null;
  let layoutVersion = 0;
  let rangesVersion = 0;
  let lastRenderSignature = '';
  let hoveredRange: CommandRange | undefined;
  let tooltipElement: HTMLDivElement | undefined;
  let hoverShowTimer: ReturnType<typeof setTimeout> | undefined;
  let tooltipOpenFrame: number | undefined;
  let lastPointerX = Number.NaN;
  let lastPointerY = Number.NaN;
  const markRangesDirty = () => {
    rangesVersion += 1;
  };
  const cancelHoverTimers = () => {
    if (hoverShowTimer !== undefined) {
      clearTimeout(hoverShowTimer);
      hoverShowTimer = undefined;
    }
    if (tooltipOpenFrame !== undefined) {
      cancelAnimationFrame(tooltipOpenFrame);
      tooltipOpenFrame = undefined;
    }
  };
  const positionTooltip = (range: CommandRange) => {
    if (!tooltipElement || !cachedScreen || !range.bounds) return;
    const screenHeight = cachedScreen.clientHeight || cachedScreen.getBoundingClientRect().height;
    const tipHeight = tooltipElement.offsetHeight || 52;
    const railCenterY = range.bounds.top + range.bounds.height / 2;
    const minTop = 4;
    const maxTop = Math.max(minTop, screenHeight - tipHeight - 4);
    const top = Math.min(maxTop, Math.max(minTop, railCenterY - tipHeight / 2));
    tooltipElement.style.top = `${Math.round(top)}px`;
  };
  const populateTooltip = (range: CommandRange) => {
    if (!tooltipElement) return;
    const meta = agentTerminalCommandMeta.get(range.operationId);
    const currentLease = agentTerminalLeaseState.get(sessionId);
    const isCurrentLease = currentLease?.operationId === range.operationId;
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

    const status = resolveStatusDisplay(range, meta, isCurrentLease);
    const outcome = document.createElement('span');
    outcome.className = 'terminal-agent-command-tooltip-outcome';
    const statusEl = document.createElement('span');
    statusEl.className = 'terminal-agent-command-tooltip-status';
    statusEl.dataset.tone = status.tone;
    statusEl.textContent = status.label;
    outcome.appendChild(statusEl);

    if (meta?.durationMs !== undefined && range.state !== 'typing') {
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
  };
  const showTooltipFor = (range: CommandRange) => {
    if (disposed || terminal.buffer.active.type !== 'normal' || !cachedScreen || !range.element?.isConnected || !range.bounds) {
      return;
    }
    const alreadyOpen = Boolean(tooltipElement && tooltipElement.isConnected && tooltipElement.dataset.open === 'true');
    if (!tooltipElement || !tooltipElement.isConnected) {
      tooltipElement = document.createElement('div');
      tooltipElement.className = 'terminal-agent-command-tooltip';
      tooltipElement.setAttribute('role', 'tooltip');
      tooltipElement.setAttribute('aria-hidden', 'true');
      tooltipElement.dataset.open = alreadyOpen ? 'true' : 'false';
      cachedScreen.appendChild(tooltipElement);
    }
    tooltipElement.dataset.operationId = range.operationId;
    populateTooltip(range);
    positionTooltip(range);
    if (!alreadyOpen) {
      tooltipOpenFrame = requestAnimationFrame(() => {
        tooltipOpenFrame = undefined;
        if (tooltipElement && hoveredRange === range) {
          tooltipElement.dataset.open = 'true';
          positionTooltip(range);
        }
      });
    }
  };
  const clearHover = () => {
    cancelHoverTimers();
    if (hoveredRange?.element) {
      delete hoveredRange.element.dataset.hovered;
    }
    hoveredRange = undefined;
    tooltipElement?.remove();
    tooltipElement = undefined;
  };
  const setHoveredRange = (nextRange: CommandRange | undefined) => {
    if (nextRange === hoveredRange) return;
    cancelHoverTimers();
    if (hoveredRange?.element) {
      delete hoveredRange.element.dataset.hovered;
    }
    hoveredRange = nextRange;
    if (!nextRange || !nextRange.element?.isConnected || !nextRange.bounds) {
      tooltipElement?.remove();
      tooltipElement = undefined;
      return;
    }
    nextRange.element.dataset.hovered = 'true';
    if (tooltipElement?.isConnected) {
      showTooltipFor(nextRange);
    } else {
      hoverShowTimer = setTimeout(() => {
        hoverShowTimer = undefined;
        if (hoveredRange === nextRange) showTooltipFor(nextRange);
      }, HOVER_SHOW_DELAY_MS);
    }
  };
  const handlePointerMove = (event: MouseEvent) => {
    if (event.clientX === lastPointerX && event.clientY === lastPointerY) return;
    lastPointerX = event.clientX;
    lastPointerY = event.clientY;
    if (disposed || ranges.size === 0 || terminal.buffer.active.type !== 'normal' || event.buttons !== 0) {
      if (hoveredRange) clearHover();
      return;
    }
    const hostEl = cachedTerminalElement;
    if (!hostEl) return;
    const hostRect = hostEl.getBoundingClientRect();
    const localX = event.clientX - hostRect.left;
    if (localX < 0 || localX > GUTTER_HIT_WIDTH_PX) {
      if (hoveredRange) clearHover();
      return;
    }
    let hit: CommandRange | undefined;
    for (const range of ranges) {
      if (!range.element?.isConnected || !range.bounds) continue;
      const rect = range.element.getBoundingClientRect();
      if (rect.height > 0 && event.clientY >= rect.top - 1 && event.clientY <= rect.bottom + 1) {
        hit = range;
        break;
      }
    }
    setHoveredRange(hit);
  };
  const handlePointerLeave = () => {
    lastPointerX = Number.NaN;
    lastPointerY = Number.NaN;
    if (hoveredRange) clearHover();
  };
  const handlePointerDown = () => {
    if (hoveredRange) clearHover();
  };
  const detachTerminalPointerListeners = () => {
    if (!cachedTerminalElement) return;
    cachedTerminalElement.removeEventListener('mousemove', handlePointerMove);
    cachedTerminalElement.removeEventListener('mouseleave', handlePointerLeave);
    cachedTerminalElement.removeEventListener('pointerdown', handlePointerDown);
    cachedTerminalElement = null;
  };
  const ensureTerminalPointerListeners = () => {
    const nextEl = terminal.element ?? null;
    if (nextEl === cachedTerminalElement) return;
    detachTerminalPointerListeners();
    if (!nextEl) return;
    cachedTerminalElement = nextEl;
    nextEl.addEventListener('mousemove', handlePointerMove, { passive: true });
    nextEl.addEventListener('mouseleave', handlePointerLeave);
    nextEl.addEventListener('pointerdown', handlePointerDown, { passive: true });
  };
  const refreshOpenTooltip = () => {
    if (hoveredRange && tooltipElement?.isConnected) {
      populateTooltip(hoveredRange);
      positionTooltip(hoveredRange);
    }
  };
  const invalidateLayout = () => {
    if (hoveredRange) clearHover();
    layoutVersion += 1;
    schedule();
  };
  const resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(invalidateLayout)
    : null;
  const resolveCellHeight = (screen: HTMLElement): number => {
    const cssCellHeight = (terminal as unknown as TerminalRenderInternals)
      ._core?._renderService?.dimensions?.css?.cell?.height;
    if (typeof cssCellHeight === 'number' && Number.isFinite(cssCellHeight) && cssCellHeight > 0) {
      return cssCellHeight;
    }
    if (terminal.rows <= 0) return 0;
    const rectHeight = screen.getBoundingClientRect().height;
    if (Number.isFinite(rectHeight) && rectHeight > 0) {
      return rectHeight / terminal.rows;
    }
    return screen.clientHeight / terminal.rows;
  };
  const resolveRangeBounds = (
    screenRect: DOMRect | null,
    rowsElement: HTMLElement | null,
    first: number,
    last: number,
    cellHeight: number,
  ): { top: number; height: number } | undefined => {
    if (rowsElement && rowsElement.children.length === terminal.rows) {
      const firstRow = rowsElement.children[first] as HTMLElement | undefined;
      const lastRow = rowsElement.children[last] as HTMLElement | undefined;
      if (firstRow && lastRow) {
        if (screenRect) {
          const firstRect = firstRow.getBoundingClientRect();
          const lastRect = lastRow.getBoundingClientRect();
          if (firstRect.height > 0 && lastRect.height > 0) {
            const top = firstRect.top - screenRect.top;
            const height = lastRect.bottom - firstRect.top;
            if (height > 0) return { top, height };
          }
        }
        if (firstRow.offsetHeight > 0 && lastRow.offsetHeight > 0) {
          const top = firstRow.offsetTop;
          const height = lastRow.offsetTop + lastRow.offsetHeight - top;
          if (height > 0) return { top, height };
        }
      }
    }
    if (cellHeight <= 0) return undefined;
    return {
      top: first * cellHeight,
      height: (last - first + 1) * cellHeight,
    };
  };
  const isObservedSubmitted = (
    lease: ReturnType<typeof agentTerminalLeaseState.get>,
    targetOperationId: string | undefined,
  ): boolean => {
    if (!targetOperationId) return false;
    const observed = lease?.backendObservation?.value.activeCommand;
    return Boolean(
      observed
      && observed.operationId === targetOperationId
      && (
        observed.phase === 'submissionAttempted'
        || observed.phase === 'running'
        || observed.phase === 'completed'
      ),
    );
  };
  const displayScope = () => {
    if (terminal.buffer.active.type !== 'normal') return undefined;
    const pending = pendingCommands[0];
    const lease = agentTerminalLeaseState.get(sessionId);
    if (!pending?.visible || !pending.range || lease?.takeoverRequested || lease?.takeoverFailed) return undefined;
    const submitted = Boolean(pending.submitted) || isObservedSubmitted(lease, pending.operationId);
    const typing = lease?.operationId === pending.operationId
      && lease.terminalOwned
      && lease.commandPhase === 'typing'
      && !submitted;
    if (!typing && (nativeDisplay || !pending.submitted)) return undefined;
    if (pending.range.start.isDisposed) return undefined;
    return { operationId: pending.operationId, start: pending.range.start.line, typing };
  };

  const remove = (range: CommandRange) => {
    if (hoveredRange === range) clearHover();
    if (ranges.delete(range)) markRangesDirty();
    range.element?.remove();
    range.element = undefined;
    range.bounds = undefined;
    range.state = undefined;
    range.lastStyle = undefined;
    range.start.dispose();
    range.end?.marker.dispose();
  };
  const startPendingCommand = () => {
    const pending = pendingCommands[0];
    if (!pending || pending.anchored || !promptReady || terminal.buffer.active.type !== 'normal') return;
    pending.anchored = true;
    if (!pending.visible) return;
    const cursor = terminal.buffer.active.baseY + terminal.buffer.active.cursorY;
    const start = terminal.registerMarker(prompt && !prompt.isDisposed ? prompt.line - cursor : 0);
    if (start) {
      if (ranges.size >= MAX_PENDING_COMMANDS) {
        const oldest = ranges.values().next().value;
        if (oldest) remove(oldest);
      }
      pending.range = { operationId: pending.operationId, start };
      ranges.add(pending.range);
      markRangesDirty();
    }
  };
  const markEnd = (range: CommandRange) => {
    range.end?.marker.dispose();
    const marker = terminal.registerMarker(0);
    // On shell handoff the cursor is usually at the start of the output row.
    // Keep that row's marker so reflow moves the exclusive boundary with it.
    range.end = marker ? { marker, exclusive: terminal.buffer.active.cursorX === 0 } : undefined;
    markRangesDirty();
  };
  const finishPendingCommand = (range: CommandRange) => {
    const end = range.end;
    if (!end || range.start.isDisposed || end.marker.line - Number(end.exclusive) < range.start.line) {
      remove(range);
    }
  };
  const render = () => {
    frame = undefined;
    if (ranges.size === 0) return;
    ensureTerminalPointerListeners();
    const buffer = terminal.buffer.active;
    if (buffer.type !== 'normal' && hoveredRange) clearHover();
    if (!cachedScreen || !cachedScreen.isConnected) {
      cachedScreen = terminal.element?.querySelector<HTMLElement>('.xterm-screen') ?? null;
      cachedRows = cachedScreen?.querySelector<HTMLElement>('.xterm-rows') ?? null;
      resizeObserver?.disconnect();
      if (cachedScreen) resizeObserver?.observe(cachedScreen);
      if (cachedRows) resizeObserver?.observe(cachedRows);
      layoutVersion += 1;
    } else if (!cachedRows || !cachedRows.isConnected || !cachedScreen.contains(cachedRows)) {
      const nextRows = cachedScreen.querySelector<HTMLElement>('.xterm-rows') ?? null;
      if (nextRows !== cachedRows) {
        if (cachedRows) resizeObserver?.unobserve(cachedRows);
        cachedRows = nextRows;
        if (cachedRows) resizeObserver?.observe(cachedRows);
        layoutVersion += 1;
      }
    }
    const screen = cachedScreen;
    if (!screen) return;
    const cellHeight = resolveCellHeight(screen);
    const scope = displayScope();
    const scopeKey = scope ? `${scope.operationId}:${scope.typing ? 1 : 0}` : '';
    const renderSignature = `${buffer.type}|${buffer.viewportY}|${buffer.baseY}|${buffer.cursorY}|${terminal.rows}|${cellHeight}|${layoutVersion}|${scopeKey}|${rangesVersion}`;
    if (renderSignature === lastRenderSignature) return;
    lastRenderSignature = renderSignature;

    // Pass 1 (read-only): resolve all visible row boxes before mutating DOM to avoid layout thrashing.
    let screenRect: DOMRect | null | undefined;
    const disposedRanges: CommandRange[] = [];
    const hiddenRanges: CommandRange[] = [];
    const visibleUpdates: Array<{
      range: CommandRange;
      bounds: { top: number; height: number };
      state: 'typing' | 'settled';
    }> = [];
    for (const range of ranges) {
      if (range.start.isDisposed || range.end?.marker.isDisposed) {
        disposedRanges.push(range);
        continue;
      }
      const inScope = scope?.operationId === range.operationId;
      const end = range.end
        ? range.end.marker.line - Number(range.end.exclusive)
        : buffer.baseY + buffer.cursorY;
      const first = Math.max(0, range.start.line - buffer.viewportY);
      const last = Math.min(terminal.rows - 1, end - buffer.viewportY);
      let bounds: { top: number; height: number } | undefined;
      if (buffer.type === 'normal' && first <= last && (range.end || inScope)) {
        if (screenRect === undefined) {
          screenRect = cachedRows && cachedRows.children.length === terminal.rows
            ? screen.getBoundingClientRect()
            : null;
        }
        bounds = resolveRangeBounds(screenRect, cachedRows, first, last, cellHeight);
      }
      if (!bounds) {
        hiddenRanges.push(range);
        continue;
      }
      visibleUpdates.push({
        range,
        bounds,
        state: inScope && scope?.typing ? 'typing' : 'settled',
      });
    }

    // Pass 2 (write-only): apply DOM updates in a single batch.
    for (const range of disposedRanges) {
      remove(range);
    }
    for (const range of hiddenRanges) {
      if (hoveredRange === range) clearHover();
      range.element?.remove();
      range.element = undefined;
      range.bounds = undefined;
      range.state = undefined;
      range.lastStyle = undefined;
    }
    for (const { range, bounds, state } of visibleUpdates) {
      range.bounds = bounds;
      range.state = state;
      if (!range.element) {
        range.element = document.createElement('div');
        range.element.className = 'terminal-agent-command';
        range.element.setAttribute('aria-hidden', 'true');
        screen.appendChild(range.element);
      }
      const styleKey = `${state}|${bounds.top}|${bounds.height}`;
      if (range.lastStyle !== styleKey) {
        range.lastStyle = styleKey;
        range.element.dataset.state = state;
        range.element.style.top = `${bounds.top}px`;
        range.element.style.height = `${bounds.height}px`;
        if (hoveredRange === range) refreshOpenTooltip();
      }
    }
  };
  const schedule = () => {
    if (!disposed && ranges.size > 0 && frame === undefined) frame = requestAnimationFrame(render);
  };
  let lastScopeKey = '';
  const syncLease = () => {
    const lease = agentTerminalLeaseState.get(sessionId);
    const next = lease?.terminalOwned && typeof lease.commandExecution === 'boolean'
      && (!nativeDisplay || lease.commandExecution) ? lease.operationId : undefined;
    const visible = lease?.commandExecution === true;
    if (next && visible && lease) {
      agentTerminalCommandMeta.recordLeaseStart(next, lease.agentSessionId, lease.acquiredAtUnixMs);
    }
    const observedSubmitted = isObservedSubmitted(lease, next);
    let submittedChanged = false;
    if (next && (lease?.commandPhase === 'running' || observedSubmitted)) {
      if (!submittedOperations.has(next)) {
        submittedOperations.add(next);
        submittedChanged = true;
      }
      const pending = pendingCommands.find(command => command.operationId === next);
      if (pending && !pending.submitted) {
        pending.submitted = true;
        submittedChanged = true;
      }
    }
    const currentScope = displayScope();
    const currentScopeKey = currentScope ? `${currentScope.operationId}:${currentScope.typing ? 1 : 0}` : '';
    const scopeChanged = currentScopeKey !== lastScopeKey;
    lastScopeKey = currentScopeKey;
    if (submittedChanged || scopeChanged) {
      schedule();
      refreshOpenTooltip();
    }
    if (next === operationId) return;
    const released = operationId;
    operationId = next;
    if (released && isObservedSubmitted(lease, released)) {
      submittedOperations.add(released);
    }
    // Queue behind already received PTY writes, before the readiness handshake
    // allows the backend to type. Never inspect prompts or command text.
    flushWriteBarrier(() => {
      if (disposed) return;
      if (released) {
        // Running is published under the submission fence before release. An
        // aborted draft has no command start boundary to consume.
        if (!submittedOperations.has(released)) {
          const index = pendingCommands.findIndex(pending => pending.operationId === released);
          if (index >= 0) {
            const [aborted] = pendingCommands.splice(index, 1);
            if (aborted.range) remove(aborted.range);
          }
        }
        submittedOperations.delete(released);
      }
      // Submitted scopes survive release until their ordered PTY boundary.
      if (!next) {
        if (!nativeDisplay) startPendingCommand();
        schedule();
        return;
      }
      // Lease events can outrun several PTY display batches. Consume command
      // scopes in stream order; only the next prompt may start a later scope.
      if (pendingCommands.length >= MAX_PENDING_COMMANDS) {
        const expired = pendingCommands.shift();
        if (expired?.range) remove(expired.range);
      }
      pendingCommands.push({ operationId: next, visible, anchored: false, submitted: submittedOperations.has(next) });
      if (!nativeDisplay) startPendingCommand();
      schedule();
    });
  };
  const boundaryHandler = nativeDisplay
    ? terminal.parser.registerOscHandler(nativeDisplay.oscIdentifier, data => {
      if (terminal.buffer.active.type !== 'normal') return false;
      if (data === nativeDisplay.enterPayload) {
        startPendingCommand();
        const range = pendingCommands[0]?.range;
        // Readline can briefly leave display mode to process a resize.
        range?.end?.marker.dispose();
        if (range) range.end = undefined;
      } else if (data === nativeDisplay.exitPayload) {
        const range = pendingCommands[0]?.range;
        if (range && !range.end) markEnd(range);
      } else if (NATIVE_CAPTURE_MARKER.test(data) && pendingCommands[0]?.range) {
        // The first capture boundary after editor handoff is before output.
        // Keep the editor's end marker, even if the cursor has since moved.
        const pending = pendingCommands.shift();
        if (pending?.range) finishPendingCommand(pending.range);
      } else {
        return false;
      }
      schedule();
      return false;
    })
    : terminal.parser.registerOscHandler(133, data => {
      if (data === 'A' && terminal.buffer.active.type === 'normal') {
        const pending = pendingCommands[0];
        if (pending?.anchored) {
          if (pending.range) remove(pending.range);
          pending.range = undefined;
          pending.anchored = false;
          // A fresh prompt without C discards cancelled input. The first
          // delayed prompt can still reanchor a scope acquired before display.
          if (prompt && pending.operationId !== operationId) {
            pendingCommands.shift();
          }
        }
        prompt?.dispose();
        prompt = terminal.registerMarker(0);
        promptReady = true;
        startPendingCommand();
        schedule();
        return false;
      }
      if (data !== 'C' || !promptReady || terminal.buffer.active.type !== 'normal') return false;
      promptReady = false;
      const pending = pendingCommands.shift();
      if (pending?.range) {
        markEnd(pending.range);
        finishPendingCommand(pending.range);
      }
      schedule();
      return false;
    });
  const handleScroll = () => {
    if (hoveredRange) clearHover();
    schedule();
  };
  const handleBufferChange = () => {
    if (terminal.buffer.active.type !== 'normal' && hoveredRange) clearHover();
    schedule();
  };
  const subscriptions = [
    boundaryHandler,
    terminal.onRender(schedule),
    terminal.onScroll(handleScroll),
    terminal.onResize(invalidateLayout),
    terminal.onWriteParsed(schedule),
    terminal.buffer.onBufferChange(handleBufferChange),
  ];
  ensureTerminalPointerListeners();
  window.addEventListener('blur', handlePointerLeave);
  const unsubscribe = agentTerminalLeaseState.subscribe(syncLease);
  const unsubscribeMeta = agentTerminalCommandMeta.subscribe(refreshOpenTooltip);
  const unsubscribeLocale = subscribeLocale(refreshOpenTooltip);
  syncLease();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearHover();
    detachTerminalPointerListeners();
    window.removeEventListener('blur', handlePointerLeave);
    unsubscribe();
    unsubscribeMeta();
    unsubscribeLocale();
    resizeObserver?.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    subscriptions.forEach(subscription => subscription.dispose());
    for (const range of ranges) remove(range);
    pendingCommands.length = 0;
    submittedOperations.clear();
    prompt?.dispose();
  };
  return { dispose, rebind: dispose };
}
