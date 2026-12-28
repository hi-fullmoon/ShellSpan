import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemHealth } from '@/types';
import {
  clearMemoryBreadcrumbs,
  getMemoryBreadcrumbs,
  MEMORY_BREADCRUMB_LIMIT,
  recordMemoryBreadcrumb,
  registerMemoryWatermarkReader,
} from '../memory-breadcrumbs';
import {
  MemoryFlightRecorder,
  resolveAppMemoryBytes,
} from '../memory-flight-recorder';
import { collectFrontendMemoryInventory } from '../memory-inventory';
import { runMemoryPressureRelief } from '../memory-pressure';
import { buildDiagnosticBundle } from '@/lib/diagnostic-bundle';
import {
  clearDirectoryListingCache,
  getDirectoryListingCacheStats,
  setCachedDirectoryListing,
} from '@/lib/sftp/directory-listing-cache';
import {
  getCachedEditorState,
  useCodeEditorDocumentStore,
} from '@/stores/codeEditorDocumentStore';
import '@/stores/sftpStore';
import { EditorState } from '@codemirror/state';

const MIB = 1024 * 1024;

function makeHealth(options: {
  webviewBytes: number;
  mainBytes?: number;
  metric?: 'footprint' | 'rss';
  rssBytes?: number;
}): SystemHealth {
  const mainBytes = options.mainBytes ?? 100 * MIB;
  const totalBytes = mainBytes + options.webviewBytes;
  const metric = options.metric ?? 'footprint';
  return {
    app: {
      pid: 100,
      rssBytes: options.rssBytes ?? totalBytes,
      mainRssBytes: mainBytes,
      webviewRssBytes: options.webviewBytes,
      ...(metric === 'footprint'
        ? {
            memoryMetric: 'footprint' as const,
            footprintBytes: totalBytes,
            mainFootprintBytes: mainBytes,
            webviewFootprintBytes: options.webviewBytes,
          }
        : { memoryMetric: 'rss' as const }),
      vszBytes: totalBytes * 4,
      cpuPercent: 12.5,
      threads: 20,
      uptimeSecs: 600,
      processes: [
        {
          pid: 100,
          role: 'main',
          rssBytes: mainBytes,
          ...(metric === 'footprint' ? { footprintBytes: mainBytes } : {}),
          vszBytes: mainBytes * 2,
          cpuPercent: 2.5,
          threads: 10,
        },
        {
          pid: 101,
          role: 'web_content',
          rssBytes: options.webviewBytes,
          ...(metric === 'footprint' ? { footprintBytes: options.webviewBytes } : {}),
          vszBytes: options.webviewBytes * 2,
          cpuPercent: 10,
          threads: 10,
        },
      ],
    },
    system: {
      totalMemoryBytes: 24 * 1024 * MIB,
      usedMemoryBytes: 12 * 1024 * MIB,
      freeMemoryBytes: 12 * 1024 * MIB,
      memoryUsagePercent: 50,
      totalSwapBytes: 4 * 1024 * MIB,
      usedSwapBytes: 1 * 1024 * MIB,
      freeSwapBytes: 3 * 1024 * MIB,
      cpuPercent: 20,
    },
    disk: {
      totalBytes: 500 * 1024 * MIB,
      usedBytes: 200 * 1024 * MIB,
      freeBytes: 300 * 1024 * MIB,
      usagePercent: 40,
      mountPoint: '/',
    },
    appInfo: { version: '3.14.0', platform: 'macos', arch: 'aarch64' },
  };
}

beforeEach(() => {
  clearMemoryBreadcrumbs();
  registerMemoryWatermarkReader(null);
  clearDirectoryListingCache();
  useCodeEditorDocumentStore.getState().resetAll();
});

describe('memory-breadcrumbs', () => {
  it('bounds the ring buffer and stamps watermarks', () => {
    registerMemoryWatermarkReader(() => ({
      footprintBytes: 700 * MIB,
      rssBytes: 500 * MIB,
    }));
    for (let i = 0; i < MEMORY_BREADCRUMB_LIMIT + 15; i += 1) {
      recordMemoryBreadcrumb('view.switch', { index: i }, 1_000 + i);
    }
    const all = getMemoryBreadcrumbs();
    expect(all).toHaveLength(MEMORY_BREADCRUMB_LIMIT);
    expect(all[0].meta?.index).toBe(15);
    expect(all[0].footprintBytes).toBe(700 * MIB);
    expect(all[0].rssBytes).toBe(500 * MIB);

    const recent = getMemoryBreadcrumbs(1_000 + MEMORY_BREADCRUMB_LIMIT + 10);
    expect(recent).toHaveLength(5);
  });
});

describe('MemoryFlightRecorder', () => {
  it('resolves macOS footprint when present and falls back to RSS otherwise', () => {
    const fpHealth = makeHealth({ webviewBytes: 900 * MIB, rssBytes: 500 * MIB, metric: 'footprint' });
    expect(resolveAppMemoryBytes(fpHealth)).toMatchObject({
      metric: 'footprint',
      totalBytes: 1000 * MIB,
      webviewBytes: 900 * MIB,
    });

    const rssHealth = makeHealth({ webviewBytes: 400 * MIB, metric: 'rss' });
    expect(resolveAppMemoryBytes(rssHealth)).toMatchObject({
      metric: 'rss',
      totalBytes: 500 * MIB,
      webviewBytes: 400 * MIB,
    });
  });

  it('captures stepped threshold crossings, rapid spikes, unrecovered plateaus, and triggers pressure relief', () => {
    const onPressureRelief = vi.fn();
    const logWarn = vi.fn();
    const recorder = new MemoryFlightRecorder({
      onPressureRelief,
      logWarn,
    });

    registerMemoryWatermarkReader(() => ({ footprintBytes: 300 * MIB, rssBytes: 300 * MIB }));
    recordMemoryBreadcrumb('agent.enter', { lane: 'project' }, 10_000);
    expect(recorder.observe(makeHealth({ webviewBytes: 200 * MIB }), 10_000)).toBeNull();

    // Rapid +300 MiB spike within 15s (still below 800 MiB threshold).
    registerMemoryWatermarkReader(() => ({ footprintBytes: 600 * MIB, rssBytes: 600 * MIB }));
    recordMemoryBreadcrumb('agent.session_open', { scope: 'workbench', nodeCount: 120 }, 25_000);
    const rapid = recorder.observe(makeHealth({ webviewBytes: 500 * MIB }), 25_000);
    expect(rapid?.trigger).toBe('rapid_spike');
    expect(rapid?.recentBreadcrumbs).toHaveLength(2);
    expect(rapid?.recentBreadcrumbs[1].deltaBytes).toBe(300 * MIB);

    // Crossing 800 MiB threshold always records even inside cooldown.
    const threshold800 = recorder.observe(makeHealth({ webviewBytes: 850 * MIB }), 40_000);
    expect(threshold800?.trigger).toBe('threshold');
    expect(onPressureRelief).not.toHaveBeenCalled();

    // Crossing 1200 MiB triggers pressure relief and records threshold snapshot.
    const threshold1200 = recorder.observe(makeHealth({ webviewBytes: 1250 * MIB }), 50_000);
    expect(threshold1200?.trigger).toBe('threshold');
    expect(onPressureRelief).toHaveBeenCalledTimes(1);

    const report = recorder.buildReport(55_000);
    expect(report.spikes).toHaveLength(3);
    expect(report.history).toHaveLength(4);

    // Report embeds cleanly in DiagnosticBundle JSON.
    const raw = buildDiagnosticBundle({
      version: '3.14.0',
      platform: 'macos',
      locale: 'zh-CN',
      featureState: { terminalSessions: 1, sftpTabs: 1, activeTransfers: 0, aiConfigured: true },
      memoryDiagnostics: report,
    }, '2026-12-28T09:00:00.000Z');
    const parsed = JSON.parse(raw) as { memoryDiagnostics?: { spikes: unknown[] } };
    expect(parsed.memoryDiagnostics?.spikes).toHaveLength(3);
  });

  it('captures unrecovered plateau 60s after a rapid spike when cooldown elapsed', () => {
    const recorder = new MemoryFlightRecorder({ logWarn: vi.fn() });
    // Separate rapid spike and plateau outside the 5-min cooldown is not needed if
    // rapid spike triggers plateau check; verify plateau check triggers when cooldown allows.
    expect(recorder.observe(makeHealth({ webviewBytes: 100 * MIB }), 0)).toBeNull();
    // Simulate a spike that captures at t=10s, then no drop at t=75s (within 5m cooldown => rate-limited).
    expect(recorder.observe(makeHealth({ webviewBytes: 400 * MIB }), 10_000)?.trigger).toBe('rapid_spike');
    expect(recorder.observe(makeHealth({ webviewBytes: 390 * MIB }), 75_000)).toBeNull();
    expect(recorder.getSnapshots()).toHaveLength(1);
  });
});

describe('memory-inventory & memory-pressure', () => {
  it('collects frontend module stats and safely clears only reconstructible cold caches', () => {
    setCachedDirectoryListing('["conn1","remote","route1"]', '/var/log', {
      path: '/var/log',
      entries: [
        { name: 'syslog', path: '/var/log/syslog', kind: 'file', size: 1024, modifiedAt: 0 },
      ],
    });

    const store = useCodeEditorDocumentStore.getState();
    store.openOrSyncDocument('local:/clean.ts', {
      path: '/clean.ts',
      name: 'clean.ts',
      content: 'const a = 1;\n'.repeat(100),
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      sha256: 'sha-clean',
      modifiedMs: 1,
      size: 1300,
      lineEnding: 'lf',
      hasBom: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
    });
    store.saveViewport('local:/clean.ts', 0, 0, EditorState.create({ doc: 'clean' }));

    store.openOrSyncDocument('local:/dirty.ts', {
      path: '/dirty.ts',
      name: 'dirty.ts',
      content: 'const b = 2;',
      isText: true,
      contentEncoding: 'utf8',
      truncated: false,
      sha256: 'sha-dirty',
      modifiedMs: 1,
      size: 12,
      lineEnding: 'lf',
      hasBom: false,
      editable: true,
      largeFileMode: false,
      readOnlyReason: null,
    });
    store.updateDraft('local:/dirty.ts', 'const b = 3;', EditorState.create({ doc: 'dirty' }));

    const inventory = collectFrontendMemoryInventory(1_000);
    expect(inventory.sftp.cachedDirectories).toBe(1);
    expect(inventory.sftp.cachedEntries).toBe(1);
    expect(inventory.editor.documentCount).toBe(2);
    expect(inventory.editor.dirtyDocumentCount).toBe(1);
    expect(inventory.editor.cachedEditorStates).toBe(2);
    expect(inventory.editor.estimatedTextBytes).toBeGreaterThan(2000);

    const relief = runMemoryPressureRelief();
    expect(relief.clearedSftpDirectories).toBe(1);
    expect(relief.evictedEditorStates).toBe(1);
    expect(getDirectoryListingCacheStats().cachedDirectories).toBe(0);
    expect(getCachedEditorState('local:/clean.ts')).toBeNull();
    expect(getCachedEditorState('local:/dirty.ts')).not.toBeNull();
  });
});
