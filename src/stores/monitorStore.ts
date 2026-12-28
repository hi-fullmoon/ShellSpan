import { create } from 'zustand';
import type { AppMemoryMetric, DisconnectEvent, HealthStatus, SystemHealth } from '@/types';
import { invokeGetSystemHealth } from '@/lib/ipc/tauri';
import { deriveHealthStatus } from '@/lib/host/monitor';
import { registerMemoryWatermarkReader } from '@/lib/host/memory-breadcrumbs';
import { memoryFlightRecorder, resolveAppMemoryBytes } from '@/lib/host/memory-flight-recorder';

export const MONITOR_POLL_INTERVAL_MS = 2000;
export const MONITOR_BACKGROUND_POLL_INTERVAL_MS = 15_000;
export const MONITOR_HISTORY_LIMIT = 60;
export const MONITOR_DISCONNECT_LIMIT = 20;

export interface MonitorSample {
  ts: number;
  rssBytes: number;
  footprintBytes?: number;
  metric?: AppMemoryMetric;
  cpuPercent: number;
}

interface MonitorState {
  snapshot?: SystemHealth;
  history: MonitorSample[];
  status: HealthStatus;
  loading: boolean;
  error?: string;
  lastUpdatedAt?: number;
  paused: boolean;
  foregroundPolling: boolean;
  /** Bounded history of non-local terminal disconnects, newest last. */
  disconnectEvents: DisconnectEvent[];
  recordDisconnect: (event: DisconnectEvent) => void;
  setPaused: (paused: boolean) => void;
  setForegroundPolling: (active: boolean) => void;
  refresh: (options?: { readonly background?: boolean }) => Promise<void>;
  clear: () => void;
}

export const useMonitorStore = create<MonitorState>()((set, get) => ({
  snapshot: undefined,
  history: [],
  status: 'ok',
  loading: false,
  error: undefined,
  lastUpdatedAt: undefined,
  paused: false,
  foregroundPolling: false,
  disconnectEvents: [],

  recordDisconnect: (event) =>
    set((state) => {
      const events = [...state.disconnectEvents, event];
      const trimmed =
        events.length > MONITOR_DISCONNECT_LIMIT
          ? events.slice(events.length - MONITOR_DISCONNECT_LIMIT)
          : events;
      return { disconnectEvents: trimmed };
    }),

  setPaused: (paused) => set({ paused }),

  setForegroundPolling: (foregroundPolling) => set({ foregroundPolling }),

  refresh: async (options) => {
    if (get().paused) {
      return;
    }
    if (!options?.background && get().snapshot === undefined) {
      set({ loading: true });
    }
    try {
      const snapshot = await invokeGetSystemHealth();
      const ts = Date.now();
      const resolved = resolveAppMemoryBytes(snapshot);
      memoryFlightRecorder.observe(snapshot, ts);
      const sample: MonitorSample = {
        ts,
        rssBytes: snapshot.app.rssBytes,
        ...(resolved.metric === 'footprint' ? { footprintBytes: resolved.totalBytes } : {}),
        metric: resolved.metric,
        cpuPercent: snapshot.app.cpuPercent,
      };
      set((state) => {
        const history = [...state.history, sample];
        const trimmed =
          history.length > MONITOR_HISTORY_LIMIT
            ? history.slice(history.length - MONITOR_HISTORY_LIMIT)
            : history;
        return {
          snapshot,
          history: trimmed,
          status: deriveHealthStatus(snapshot),
          error: undefined,
          lastUpdatedAt: ts,
          loading: false,
        };
      });
    } catch (error) {
      if (options?.background) {
        return;
      }
      set({
        error: error instanceof Error ? error.message : String(error),
        status: 'error',
        loading: false,
      });
    }
  },

  clear: () => {
    memoryFlightRecorder.reset();
    set({
      snapshot: undefined,
      history: [],
      status: 'ok',
      error: undefined,
      lastUpdatedAt: undefined,
      disconnectEvents: [],
    });
  },
}));

registerMemoryWatermarkReader(() => {
  const snapshot = useMonitorStore.getState().snapshot;
  if (!snapshot) return {};
  const resolved = resolveAppMemoryBytes(snapshot);
  return {
    rssBytes: snapshot.app.rssBytes,
    ...(resolved.metric === 'footprint' ? { footprintBytes: resolved.totalBytes } : {}),
  };
});
