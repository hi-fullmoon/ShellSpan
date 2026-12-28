import type { AppMemoryMetric, AppProcessDetail, SystemHealth } from '@/types';
import { createLogger } from '@/lib/logger';
import { getMemoryBreadcrumbs, type MemoryBreadcrumb } from './memory-breadcrumbs';
import { collectFrontendMemoryInventory, type FrontendMemoryInventory } from './memory-inventory';
import { runMemoryPressureRelief } from './memory-pressure';

const logger = createLogger('memory-monitor');

const MIB = 1024 * 1024;

export const FLIGHT_RECORDER_HISTORY_LIMIT = 180;
export const FLIGHT_RECORDER_MAX_SNAPSHOTS = 5;
export const FLIGHT_RECORDER_COOLDOWN_MS = 5 * 60 * 1000;
export const FLIGHT_RECORDER_BREADCRUMB_WINDOW_MS = 5 * 60 * 1000;

export const WEBVIEW_THRESHOLD_BYTES = [
  800 * MIB,
  1200 * MIB,
  1600 * MIB,
] as const;

export const RAPID_SPIKE_WINDOW_MS = 30 * 1000;
export const RAPID_SPIKE_DELTA_BYTES = 250 * MIB;
export const UNRECOVERED_CHECK_DELAY_MS = 60 * 1000;
export const UNRECOVERED_MIN_DROP_RATIO = 0.2;
export const PRESSURE_RELIEF_THRESHOLD_BYTES = 1200 * MIB;

export type MemorySpikeTrigger = 'threshold' | 'rapid_spike' | 'unrecovered_plateau';

export interface FlightRecorderSample {
  readonly ts: number;
  readonly metric: AppMemoryMetric;
  readonly totalBytes: number;
  readonly mainBytes: number;
  readonly webviewBytes: number;
  readonly totalRssBytes: number;
  readonly cpuPercent: number;
}

export interface MemoryBreadcrumbWithDelta extends MemoryBreadcrumb {
  readonly deltaBytes?: number;
}

export interface MemorySpikeSnapshot {
  readonly capturedAt: string;
  readonly trigger: MemorySpikeTrigger;
  readonly triggerDetail: string;
  readonly metric: AppMemoryMetric;
  readonly totalBytes: number;
  readonly webviewBytes: number;
  readonly mainBytes: number;
  readonly totalRssBytes: number;
  readonly processes: readonly AppProcessDetail[];
  readonly inventory: FrontendMemoryInventory;
  readonly recentBreadcrumbs: readonly MemoryBreadcrumbWithDelta[];
  readonly recentSamples: readonly FlightRecorderSample[];
}

export interface MemoryDiagnosticsReport {
  readonly capturedAt: string;
  readonly metric: AppMemoryMetric;
  readonly latestSample?: FlightRecorderSample;
  readonly inventory: FrontendMemoryInventory;
  readonly recentBreadcrumbs: readonly MemoryBreadcrumbWithDelta[];
  readonly history: readonly FlightRecorderSample[];
  readonly spikes: readonly MemorySpikeSnapshot[];
}

export function resolveAppMemoryBytes(health: SystemHealth): {
  readonly metric: AppMemoryMetric;
  readonly totalBytes: number;
  readonly mainBytes: number;
  readonly webviewBytes: number;
} {
  const app = health.app;
  if (app.memoryMetric === 'footprint' && typeof app.footprintBytes === 'number') {
    const mainBytes = app.mainFootprintBytes ?? app.mainRssBytes ?? app.rssBytes;
    const webviewBytes = app.webviewFootprintBytes ?? app.webviewRssBytes ?? 0;
    return {
      metric: 'footprint',
      totalBytes: Math.max(app.footprintBytes, mainBytes + webviewBytes),
      mainBytes,
      webviewBytes,
    };
  }
  const mainBytes = app.mainRssBytes ?? app.rssBytes;
  const webviewBytes = app.webviewRssBytes ?? 0;
  return {
    metric: 'rss',
    totalBytes: Math.max(app.rssBytes, mainBytes + webviewBytes),
    mainBytes,
    webviewBytes,
  };
}

function annotateBreadcrumbDeltas(
  items: readonly MemoryBreadcrumb[],
  metric: AppMemoryMetric,
): MemoryBreadcrumbWithDelta[] {
  let prevBytes: number | undefined;
  return items.map((item) => {
    const currentBytes = metric === 'footprint'
      ? (item.footprintBytes ?? item.rssBytes)
      : (item.rssBytes ?? item.footprintBytes);
    const deltaBytes = currentBytes !== undefined && prevBytes !== undefined
      ? currentBytes - prevBytes
      : undefined;
    if (currentBytes !== undefined) {
      prevBytes = currentBytes;
    }
    return deltaBytes !== undefined ? { ...item, deltaBytes } : { ...item };
  });
}

interface PendingPlateauCheck {
  readonly baselineBytes: number;
  readonly peakBytes: number;
  readonly triggeredAt: number;
}

export interface FlightRecorderDeps {
  readonly collectInventory?: (now: number) => FrontendMemoryInventory;
  readonly getBreadcrumbs?: (sinceTs?: number) => readonly MemoryBreadcrumb[];
  readonly onPressureRelief?: () => void;
  readonly logWarn?: (message: string, detail: Record<string, unknown>) => void;
}

export class MemoryFlightRecorder {
  private readonly samples: FlightRecorderSample[] = [];
  private readonly snapshots: MemorySpikeSnapshot[] = [];
  private highestThresholdIndex = -1;
  private lastRapidSpikeCaptureAt = -Infinity;
  private lastPlateauCaptureAt = -Infinity;
  private lastPressureReliefAt = -Infinity;
  private pendingPlateau: PendingPlateauCheck | null = null;

  constructor(private readonly deps: FlightRecorderDeps = {}) {}

  observe(health: SystemHealth, now = Date.now()): MemorySpikeSnapshot | null {
    const resolved = resolveAppMemoryBytes(health);
    const sample: FlightRecorderSample = {
      ts: now,
      metric: resolved.metric,
      totalBytes: resolved.totalBytes,
      mainBytes: resolved.mainBytes,
      webviewBytes: resolved.webviewBytes,
      totalRssBytes: health.app.rssBytes,
      cpuPercent: health.app.cpuPercent,
    };

    this.samples.push(sample);
    if (this.samples.length > FLIGHT_RECORDER_HISTORY_LIMIT) {
      this.samples.splice(0, this.samples.length - FLIGHT_RECORDER_HISTORY_LIMIT);
    }

    // Reset threshold watermark if WebView drops well below the lowest threshold.
    if (sample.webviewBytes < WEBVIEW_THRESHOLD_BYTES[0] * 0.8) {
      this.highestThresholdIndex = -1;
    }

    let trigger: { readonly kind: MemorySpikeTrigger; readonly detail: string } | null = null;

    // 1. Stepped WebView threshold crossings (800MB / 1.2GB / 1.6GB).
    for (let index = WEBVIEW_THRESHOLD_BYTES.length - 1; index >= 0; index -= 1) {
      if (sample.webviewBytes >= WEBVIEW_THRESHOLD_BYTES[index]) {
        if (index > this.highestThresholdIndex) {
          this.highestThresholdIndex = index;
          trigger = {
            kind: 'threshold',
            detail: `webview >= ${Math.round(WEBVIEW_THRESHOLD_BYTES[index] / MIB)} MiB`,
          };
        }
        break;
      }
    }

    // 2. Rapid spike (> 250 MiB within 30 seconds).
    if (!trigger) {
      const windowStart = now - RAPID_SPIKE_WINDOW_MS;
      let minInWindow = sample.webviewBytes;
      for (let index = this.samples.length - 2; index >= 0; index -= 1) {
        const candidate = this.samples[index];
        if (candidate.ts < windowStart) break;
        if (candidate.webviewBytes < minInWindow) {
          minInWindow = candidate.webviewBytes;
        }
      }
      const delta = sample.webviewBytes - minInWindow;
      if (delta >= RAPID_SPIKE_DELTA_BYTES) {
        trigger = {
          kind: 'rapid_spike',
          detail: `webview +${Math.round(delta / MIB)} MiB in <= 30s`,
        };
        this.pendingPlateau = {
          baselineBytes: minInWindow,
          peakBytes: sample.webviewBytes,
          triggeredAt: now,
        };
      }
    }

    // 3. Unrecovered plateau check 60s after a rapid spike.
    if (this.pendingPlateau && now - this.pendingPlateau.triggeredAt >= UNRECOVERED_CHECK_DELAY_MS) {
      const check = this.pendingPlateau;
      this.pendingPlateau = null;
      const spikeSize = Math.max(1, check.peakBytes - check.baselineBytes);
      const dropped = Math.max(0, check.peakBytes - sample.webviewBytes);
      if (dropped / spikeSize < UNRECOVERED_MIN_DROP_RATIO && !trigger) {
        trigger = {
          kind: 'unrecovered_plateau',
          detail: `retained ${Math.round(sample.webviewBytes / MIB)} MiB 60s after spike`,
        };
      }
    }

    // Trigger safe cold-cache relief under severe WebView memory pressure.
    if (
      sample.webviewBytes >= PRESSURE_RELIEF_THRESHOLD_BYTES
      && now - this.lastPressureReliefAt >= FLIGHT_RECORDER_COOLDOWN_MS
    ) {
      this.lastPressureReliefAt = now;
      (this.deps.onPressureRelief ?? (() => { runMemoryPressureRelief(); }))();
    }

    if (!trigger) return null;
    // Always record a stepped threshold crossing; rate-limit rapid spikes and
    // unrecovered-plateau follow-ups independently so a spike's own cooldown
    // never suppresses its 60s plateau verification.
    if (
      trigger.kind === 'rapid_spike'
      && now - this.lastRapidSpikeCaptureAt < FLIGHT_RECORDER_COOLDOWN_MS
    ) {
      return null;
    }
    if (
      trigger.kind === 'unrecovered_plateau'
      && now - this.lastPlateauCaptureAt < FLIGHT_RECORDER_COOLDOWN_MS
    ) {
      return null;
    }

    if (trigger.kind === 'rapid_spike') {
      this.lastRapidSpikeCaptureAt = now;
    } else if (trigger.kind === 'unrecovered_plateau') {
      this.lastPlateauCaptureAt = now;
    }
    const collectInventory = this.deps.collectInventory ?? collectFrontendMemoryInventory;
    const readBreadcrumbs = this.deps.getBreadcrumbs ?? getMemoryBreadcrumbs;
    const snapshot: MemorySpikeSnapshot = {
      capturedAt: new Date(now).toISOString(),
      trigger: trigger.kind,
      triggerDetail: trigger.detail,
      metric: sample.metric,
      totalBytes: sample.totalBytes,
      webviewBytes: sample.webviewBytes,
      mainBytes: sample.mainBytes,
      totalRssBytes: sample.totalRssBytes,
      processes: health.app.processes ? [...health.app.processes] : [],
      inventory: collectInventory(now),
      recentBreadcrumbs: annotateBreadcrumbDeltas(
        readBreadcrumbs(now - FLIGHT_RECORDER_BREADCRUMB_WINDOW_MS),
        sample.metric,
      ),
      recentSamples: this.samples.slice(-60),
    };

    this.snapshots.push(snapshot);
    if (this.snapshots.length > FLIGHT_RECORDER_MAX_SNAPSHOTS) {
      this.snapshots.splice(0, this.snapshots.length - FLIGHT_RECORDER_MAX_SNAPSHOTS);
    }

    const logWarn = this.deps.logWarn ?? ((msg, detail) => logger.warn(msg, detail));
    logWarn('Memory spike snapshot captured', {
      trigger: snapshot.trigger,
      detail: snapshot.triggerDetail,
      metric: snapshot.metric,
      totalMiB: Math.round(snapshot.totalBytes / MIB),
      webviewMiB: Math.round(snapshot.webviewBytes / MIB),
      agentSessions: snapshot.inventory.agent.totalSessions,
      agentEventMiB: Math.round(snapshot.inventory.agent.estimatedEventBytes / MIB),
      domElements: snapshot.inventory.dom.elementCount,
    });

    return snapshot;
  }

  getHistory(): readonly FlightRecorderSample[] {
    return [...this.samples];
  }

  getSnapshots(): readonly MemorySpikeSnapshot[] {
    return [...this.snapshots];
  }

  buildReport(now = Date.now()): MemoryDiagnosticsReport {
    const latest = this.samples[this.samples.length - 1];
    const metric = latest?.metric ?? 'rss';
    const collectInventory = this.deps.collectInventory ?? collectFrontendMemoryInventory;
    const readBreadcrumbs = this.deps.getBreadcrumbs ?? getMemoryBreadcrumbs;
    return {
      capturedAt: new Date(now).toISOString(),
      metric,
      latestSample: latest,
      inventory: collectInventory(now),
      recentBreadcrumbs: annotateBreadcrumbDeltas(
        readBreadcrumbs(now - FLIGHT_RECORDER_BREADCRUMB_WINDOW_MS),
        metric,
      ),
      history: this.getHistory(),
      spikes: this.getSnapshots(),
    };
  }

  reset(): void {
    this.samples.length = 0;
    this.snapshots.length = 0;
    this.highestThresholdIndex = -1;
    this.lastRapidSpikeCaptureAt = -Infinity;
    this.lastPlateauCaptureAt = -Infinity;
    this.lastPressureReliefAt = -Infinity;
    this.pendingPlateau = null;
  }
}

export const memoryFlightRecorder = new MemoryFlightRecorder();
