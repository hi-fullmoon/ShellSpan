import { useEffect, useRef } from 'react';
import { listen, type Event, type UnlistenFn } from '@tauri-apps/api/event';
import {
  MONITOR_BACKGROUND_POLL_INTERVAL_MS,
  useMonitorStore,
} from '@/stores/monitorStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import { useTerminalStore } from '@/stores/terminalStore';
import type { ClosedEvent, DisconnectEvent, RemoteHelperPortsEvent } from '@/types';
import { createLogger } from '@/lib/logger';
import { isTauriRuntime } from '@/lib/ipc/tauri';
import { recordMemoryBreadcrumb } from '@/lib/host/memory-breadcrumbs';
import { usePortForwardStore } from '@/stores/portForwardStore';
import { notifyNewDetectedRemotePort } from '@/lib/terminal/detected-port-actions';

const logger = createLogger('monitor');

/**
 * Captures non-local terminal disconnects app-wide and records them in the
 * monitor store so the connection-health panel can show a bounded history.
 * Mounted once at the app root; runs for the lifetime of the app.
 */
export function useMonitorEvents(): void {
  const recordDisconnect = useMonitorStore((state) => state.recordDisconnect);
  const recordDisconnectRef = useRef(recordDisconnect);

  useEffect(() => {
    recordDisconnectRef.current = recordDisconnect;
  }, [recordDisconnect]);

  // Continuous low-frequency background memory sampling when not on the
  // Workbench monitor view (where MonitorPanel polls every 2s), plus sanitized
  // navigation breadcrumbs for the memory flight recorder.
  useEffect(() => {
    const unsubSection = useAppStore.subscribe((state, prev) => {
      if (state.activeSection !== prev.activeSection) {
        recordMemoryBreadcrumb('view.switch', {
          from: prev.activeSection,
          to: state.activeSection,
        });
      }
    });
    const unsubAgent = useAgentWorkspaceStore.subscribe((state, prev) => {
      if (state.enabled !== prev.enabled) {
        recordMemoryBreadcrumb(state.enabled ? 'agent.enter' : 'agent.leave', {
          lane: state.activeLane,
        });
      }
    });

    let timer: ReturnType<typeof setInterval> | undefined;
    if (isTauriRuntime()) {
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        const monitor = useMonitorStore.getState();
        if (monitor.foregroundPolling || monitor.paused) return;
        void monitor.refresh({ background: true });
      }, MONITOR_BACKGROUND_POLL_INTERVAL_MS);
    }

    return () => {
      unsubSection();
      unsubAgent();
      if (timer !== undefined) clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlistenClosed: UnlistenFn | undefined;
    let unlistenHelperPorts: UnlistenFn | undefined;

    const handleClosed = (event: Event<ClosedEvent>): void => {
      const payload = event.payload;
      void usePortForwardStore.getState().stopOwner(`terminal:${payload.sessionId}`);
      // A user-initiated close is not a monitored disconnect.
      if (payload.reasonKind === 'local_close') {
        return;
      }
      const session = useTerminalStore
        .getState()
        .sessions.find((s) => s.sessionId === payload.sessionId);
      // Prefer the identity the backend attached to the event (it survives even
      // after the session record is removed from the store); fall back to the
      // store lookup only as a defensive measure.
      const disconnect: DisconnectEvent = {
        sessionId: payload.sessionId,
        title: payload.identity?.title ?? session?.title,
        host: payload.identity?.host ?? session?.host,
        port: payload.identity?.port ?? session?.port,
        username: payload.identity?.username ?? session?.username,
        reasonKind: payload.reasonKind,
        reason: payload.reason,
        retryable: payload.retryable,
        at: Date.now(),
      };
      recordDisconnectRef.current(disconnect);
    };

    listen<ClosedEvent>('ssh-closed', handleClosed)
      .then((unlistenFn) => {
        if (disposed) {
          unlistenFn();
          return;
        }
        unlistenClosed = unlistenFn;
      })
      .catch((error) => {
        logger.error('Failed to register ssh-closed listener', error);
      });

    listen<RemoteHelperPortsEvent>('remote-helper-ports', (event) => {
      const payload = event.payload;
      const store = useTerminalStore.getState();
      const now = Date.now();
      for (const session of store.sessions) {
        if (session.status !== 'connected') {
          continue;
        }
        const hostMatches = session.host === payload.host
          || (Boolean(payload.opensshAlias) && session.host === payload.opensshAlias);
        const portMatches = session.port === payload.port || Boolean(payload.opensshAlias);
        const userMatches = session.username === payload.username
          || (Boolean(payload.opensshAlias) && (!payload.username || !session.username));
        if (!hostMatches || !portMatches || !userMatches) {
          continue;
        }
        const newlyAppeared = store.syncRemoteHelperPorts(
          session.sessionId,
          payload.ports.map((entry) => ({
            port: entry.port,
            scheme: entry.port === 443 || entry.port === 8443 ? 'https' : 'http',
            detectedAt: now,
            processName: entry.processName,
            source: 'helper',
          })),
        );
        if (session.sessionId === store.activeSessionId && newlyAppeared.length > 0) {
          notifyNewDetectedRemotePort(session, newlyAppeared[newlyAppeared.length - 1]);
        }
      }
    })
      .then((unlistenFn) => {
        if (disposed) {
          unlistenFn();
          return;
        }
        unlistenHelperPorts = unlistenFn;
      })
      .catch((error) => {
        logger.error('Failed to register remote-helper-ports listener', error);
      });

    return () => {
      disposed = true;
      unlistenClosed?.();
      unlistenHelperPorts?.();
    };
  }, []);
}
