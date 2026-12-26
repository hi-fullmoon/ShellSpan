import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlertIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { useI18n } from '@/hooks/useI18n';
import {
  invokeCancelNetworkCheck,
  invokeGetNetworkEnvironment,
  invokeRunNetworkProbe,
  invokeRunNetworkSelfCheck,
  isTauriRuntime,
} from '@/lib/ipc/tauri';
import type { LocaleKey } from '@/locales';
import { cn } from '@/lib/utils';
import type {
  NetworkCheckStatus,
  NetworkEnvironmentResult,
  NetworkProbeChecks,
  NetworkProbeResult,
  NetworkSelfCheckItem,
  NetworkSelfCheckResult,
} from '@/types';
import { SettingRow, SettingsGroup } from './settings-layout';

const STATUS_LABEL_KEYS: Record<NetworkCheckStatus, LocaleKey> = {
  passed: 'settings.network.status.passed',
  warning: 'settings.network.status.warning',
  failed: 'settings.network.status.failed',
  skipped: 'settings.network.status.skipped',
  cancelled: 'settings.network.status.cancelled',
};

type ProbeCheckKey = keyof NetworkProbeChecks;

const PROBE_CHECK_KEYS: readonly { key: ProbeCheckKey; labelKey: LocaleKey }[] = [
  { key: 'dns', labelKey: 'settings.network.probe.check.dns' },
  { key: 'tcp', labelKey: 'settings.network.probe.check.tcp' },
  { key: 'ping', labelKey: 'settings.network.probe.check.ping' },
  { key: 'http', labelKey: 'settings.network.probe.check.http' },
  { key: 'traceroute', labelKey: 'settings.network.probe.check.traceroute' },
];

const QUICK_TARGETS: readonly { label: string; target: string; port: string }[] = [
  { label: 'api.github.com', target: 'https://api.github.com', port: '' },
  { label: '1.1.1.1', target: '1.1.1.1', port: '' },
  { label: '192.168.1.1:22', target: '192.168.1.1:22', port: '' },
];

const BUSY_INDICATOR_DELAY_MS = 150;

const StableBusyLabel: React.FC<{ label: string; busy: boolean }> = ({ label, busy }) => (
  <span className="inline-grid place-items-center">
    <span className={cn('col-start-1 row-start-1', busy && 'invisible')}>{label}</span>
    {busy && <Spinner aria-hidden="true" className="col-start-1 row-start-1" />}
  </span>
);

function createNetworkOperationId(prefix: string): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${random}`;
}

function statusBadgeVariant(status: NetworkCheckStatus): 'destructive' | 'secondary' {
  return status === 'failed' ? 'destructive' : 'secondary';
}

function statusBadgeTone(status: NetworkCheckStatus): string | undefined {
  if (status === 'passed') return BADGE_TONES.emerald;
  if (status === 'warning') return BADGE_TONES.amber;
  if (status === 'failed') return undefined;
  return BADGE_TONES.neutral;
}

function formatMs(value: number | undefined | null): string {
  if (value == null || Number.isNaN(value)) return '—';
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`;
  return `${Math.round(value * 10) / 10} ms`;
}

function isLinkLocalIpv6(ip: string): boolean {
  return /^fe[89ab][0-9a-f]:/i.test(ip.trim());
}

function hasRoutableAddress(iface: { ipv4: string[]; ipv6: string[] }): boolean {
  return iface.ipv4.length > 0 || iface.ipv6.some((ip) => !isLinkLocalIpv6(ip));
}

function formatErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === 'string' && error.trim()) return error;
  return fallback;
}

type TranslateFn = (key: LocaleKey, variables?: Record<string, string | number>) => string;

function localizeCommonNetworkDetail(
  detail: string,
  status: NetworkCheckStatus,
  t: TranslateFn,
): string {
  if (status === 'cancelled' || detail === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  if (detail === 'request timed out') {
    return t('settings.network.detail.timedOut');
  }
  const dnsResMatch = /^DNS resolution failed \((.+)\)$/.exec(detail);
  if (dnsResMatch) {
    return t('settings.network.detail.dnsFailed', { reason: dnsResMatch[1] });
  }
  const connFailedMatch = /^connection failed \((.+)\)$/.exec(detail);
  if (connFailedMatch) {
    return t('settings.network.detail.connectionFailed', { reason: connFailedMatch[1] });
  }
  const invalidUrlMatch = /^invalid endpoint URL: (.+)$/.exec(detail);
  if (invalidUrlMatch) {
    return t('settings.network.detail.invalidEndpointUrl', { reason: invalidUrlMatch[1] });
  }
  const cmdMissingMatch = /^`([^`]+)` is not (?:available|installed) on this system$/.exec(detail);
  if (cmdMissingMatch) {
    return t('settings.network.probe.commandUnavailable', { command: cmdMissingMatch[1] });
  }
  return detail;
}

function formatSelfCheckDetail(item: NetworkSelfCheckItem, t: TranslateFn): string {
  if (item.status === 'cancelled' || item.detail === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  if (item.category === 'localDns') {
    if (item.detail === 'No active non-loopback network interface detected and DNS lookup failed') {
      return t('settings.network.selfCheck.detail.noInterfaceAndDnsFailed');
    }
    const resolvedMatch = /^(\d+) active interface\(s\); resolved (.+)$/.exec(item.detail);
    if (resolvedMatch) {
      return t('settings.network.selfCheck.detail.dnsResolved', {
        count: Number(resolvedMatch[1]),
        addresses: resolvedMatch[2],
      });
    }
    const partialMatch = /^(\d+) active interface\(s\); partial DNS resolution \((.+)\)$/.exec(item.detail);
    if (partialMatch) {
      return t('settings.network.selfCheck.detail.dnsPartial', {
        count: Number(partialMatch[1]),
        address: partialMatch[2],
      });
    }
    const failedMatch = /^(\d+) active interface\(s\), but DNS resolution failed$/.exec(item.detail);
    if (failedMatch) {
      return t('settings.network.selfCheck.detail.dnsFailed', {
        count: Number(failedMatch[1]),
      });
    }
  }
  if (item.httpStatus != null) {
    if (item.detail.includes('checked without API key')) {
      return t('settings.network.selfCheck.detail.httpReachableNoKey', { code: item.httpStatus });
    }
    if (item.detail.includes('TLS verified')) {
      return t('settings.network.selfCheck.detail.httpTlsVerified', { code: item.httpStatus });
    }
    if (item.status === 'passed') {
      return t('settings.network.selfCheck.detail.httpOk', { code: item.httpStatus });
    }
    return t('settings.network.selfCheck.detail.httpServerError', { code: item.httpStatus });
  }
  return localizeCommonNetworkDetail(item.detail, item.status, t);
}

function formatEgressError(
  status: NetworkCheckStatus,
  error: string | undefined,
  t: TranslateFn,
): string | null {
  if (status === 'cancelled' || error === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  if (!error) return null;
  if (error === 'unable to query public IP') {
    return t('settings.network.environment.egressFailed');
  }
  return localizeCommonNetworkDetail(error, status, t);
}

function formatDnsDetail(
  detail: string,
  status: NetworkCheckStatus,
  host: string,
  t: TranslateFn,
): string {
  if (status === 'cancelled' || detail === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  if (status === 'skipped') {
    return t('settings.network.probe.dns.ipLiteralSkipped', { host });
  }
  if (detail === 'DNS returned no address records') {
    return t('settings.network.probe.dns.noRecords');
  }
  const timedOutMatch = /^DNS lookup timed out after (\d+) ms$/.exec(detail);
  if (timedOutMatch) {
    return t('settings.network.probe.dns.timedOut', { ms: Number(timedOutMatch[1]) });
  }
  const failedMatch = /^DNS lookup failed: (.+)$/.exec(detail);
  if (failedMatch) {
    return t('settings.network.probe.dns.failed', { reason: failedMatch[1] });
  }
  return localizeCommonNetworkDetail(detail, status, t);
}

function formatTcpDetail(
  detail: string,
  status: NetworkCheckStatus,
  host: string,
  t: TranslateFn,
): string {
  if (status === 'passed') {
    return t('settings.network.probe.tcp.connected');
  }
  if (status === 'cancelled' || detail === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  const timedOutMatch = /^TCP connect timed out after (\d+) ms$/.exec(detail);
  if (timedOutMatch) {
    return t('settings.network.probe.tcp.timedOut', { ms: Number(timedOutMatch[1]) });
  }
  const failedMatch = /^TCP connect failed: (.+)$/.exec(detail);
  if (failedMatch) {
    return t('settings.network.probe.tcp.failed', { reason: failedMatch[1] });
  }
  return formatDnsDetail(detail, status, host, t);
}

function formatPingDetail(
  detail: string,
  status: NetworkCheckStatus,
  t: TranslateFn,
): string {
  if (status === 'cancelled' || detail === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  if (detail === 'ping timed out') {
    return t('settings.network.probe.ping.timedOut');
  }
  if (detail === 'no ICMP echo replies received') {
    return t('settings.network.probe.ping.noReplies');
  }
  return localizeCommonNetworkDetail(detail, status, t);
}

function formatTracerouteDetail(
  detail: string,
  status: NetworkCheckStatus,
  t: TranslateFn,
): string {
  if (status === 'cancelled' || detail === 'cancelled') {
    return t('settings.network.detail.cancelled');
  }
  const timedOutMatch = /^traceroute timed out after (\d+) s \(0 hop\(s\) captured\)$/.exec(detail);
  if (timedOutMatch) {
    return t('settings.network.probe.traceroute.timedOutNoHops', { seconds: Number(timedOutMatch[1]) });
  }
  if (detail === 'no route hops recorded') {
    return t('settings.network.probe.traceroute.noHops');
  }
  return localizeCommonNetworkDetail(detail, status, t);
}

function formatDiagnosticSummary(
  selfCheck: NetworkSelfCheckResult | null,
  environment: NetworkEnvironmentResult | null,
  probe: NetworkProbeResult | null,
): string {
  const lines: string[] = ['ShellSpan Network Diagnostics Summary'];

  if (selfCheck) {
    lines.push('', '[Self-Check]');
    for (const item of selfCheck.items) {
      const ms = item.latencyMs != null ? ` (${item.latencyMs} ms)` : '';
      lines.push(`- ${item.label} [${item.status}]${ms}: ${item.target} — ${item.detail}`);
    }
  }

  if (environment) {
    lines.push('', '[Local Network]');
    if (environment.interfaces.length === 0) {
      lines.push('- Interfaces: none');
    } else {
      for (const iface of environment.interfaces) {
        const addrs = [...iface.ipv4, ...iface.ipv6].join(', ');
        lines.push(`- Interface ${iface.name}: ${addrs}${iface.mac ? ` (MAC ${iface.mac})` : ''}`);
      }
    }
    if (environment.proxies.length === 0) {
      lines.push('- Proxy: direct (none detected)');
    } else {
      for (const proxy of environment.proxies) {
        lines.push(`- Proxy ${proxy.source}: ${proxy.value}`);
      }
    }
    if (environment.egressIp) {
      const egress = environment.egressIp;
      lines.push(
        egress.ip
          ? `- Egress IP: ${egress.ip}${egress.latencyMs != null ? ` (${egress.latencyMs} ms)` : ''}`
          : `- Egress IP: [${egress.status}] ${egress.error ?? ''}`.trim(),
      );
    }
  }

  if (probe) {
    lines.push('', `[Target Probe: ${probe.target} -> ${probe.host}:${probe.port}]`);
    if (probe.dns) {
      const records = [...probe.dns.ipv4, ...probe.dns.ipv6].join(', ');
      lines.push(`- DNS [${probe.dns.status}] (${probe.dns.latencyMs} ms): ${records || probe.dns.detail}`);
    }
    if (probe.tcp) {
      lines.push(`- TCP [${probe.tcp.status}] (${probe.tcp.latencyMs} ms): ${probe.tcp.endpoint ?? `${probe.host}:${probe.port}`} — ${probe.tcp.detail}`);
    }
    if (probe.ping) {
      lines.push(
        `- Ping [${probe.ping.status}]: ${probe.ping.received}/${probe.ping.transmitted} (${probe.ping.lossPercent}% loss)`
          + (probe.ping.avgMs != null ? `, min/avg/max=${probe.ping.minMs}/${probe.ping.avgMs}/${probe.ping.maxMs} ms` : ''),
      );
    }
    if (probe.http) {
      lines.push(`- HTTP [${probe.http.status}] (${probe.http.latencyMs} ms): ${probe.http.finalUrl} — ${probe.http.detail}`);
    }
    if (probe.traceroute) {
      lines.push(`- Traceroute [${probe.traceroute.status}] (${probe.traceroute.hops.length} hops): ${probe.traceroute.detail}`);
      for (const hop of probe.traceroute.hops) {
        const rtts = hop.rttsMs.map((r) => (r == null ? '*' : `${r} ms`)).join(' / ');
        lines.push(`  ${hop.hop}. ${hop.address}  ${rtts}`);
      }
    }
  }

  return lines.join('\n');
}

interface NetworkDiagnosticsSectionProps {
  active?: boolean;
}

export const NetworkDiagnosticsSection: React.FC<NetworkDiagnosticsSectionProps> = ({
  active = true,
}) => {
  const { t } = useI18n();
  const mountedRef = useRef(true);
  const tRef = useRef(t);
  tRef.current = t;
  const selfCheckOpIdRef = useRef<string | null>(null);
  const egressOpIdRef = useRef<string | null>(null);
  const probeOpIdRef = useRef<string | null>(null);
  const envSeqRef = useRef(0);
  const egressSeqRef = useRef(0);
  const envBusyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const envInFlightRef = useRef(false);

  // 1. Self-Check state
  const [selfCheckResult, setSelfCheckResult] = useState<NetworkSelfCheckResult | null>(null);
  const [selfCheckRunning, setSelfCheckRunning] = useState(false);
  const [selfCheckError, setSelfCheckError] = useState<string | null>(null);

  // 2. Local Environment state
  const [environment, setEnvironment] = useState<NetworkEnvironmentResult | null>(null);
  const [envLoading, setEnvLoading] = useState(false);
  const [envBusyVisible, setEnvBusyVisible] = useState(false);
  const [egressLoading, setEgressLoading] = useState(false);
  const [envError, setEnvError] = useState<string | null>(null);
  const [showLinkLocalInterfaces, setShowLinkLocalInterfaces] = useState(false);

  // 3. Custom Target Probe state
  const [targetInput, setTargetInput] = useState('https://api.github.com');
  const [portInput, setPortInput] = useState('');
  const [checks, setChecks] = useState<NetworkProbeChecks>({
    dns: true,
    tcp: true,
    ping: true,
    http: true,
    traceroute: true,
  });
  const [probeRunning, setProbeRunning] = useState(false);
  const [probeResult, setProbeResult] = useState<NetworkProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [showEmptyTraceroute, setShowEmptyTraceroute] = useState(false);

  const clearEnvBusyTimer = useCallback((): void => {
    if (envBusyTimerRef.current !== null) {
      clearTimeout(envBusyTimerRef.current);
      envBusyTimerRef.current = null;
    }
  }, []);

  const loadEnvironment = useCallback(async (
    includeEgressIp: boolean,
    options: { manual?: boolean } = {},
  ): Promise<void> => {
    const { manual = false } = options;
    if (!isTauriRuntime()) {
      setEnvironment({ interfaces: [], proxies: [] });
      setEnvError(null);
      return;
    }

    if (!includeEgressIp && envInFlightRef.current) return;

    const envSeq = ++envSeqRef.current;
    const egressSeq = includeEgressIp ? ++egressSeqRef.current : egressSeqRef.current;
    const opId = includeEgressIp ? createNetworkOperationId('net-egress') : undefined;
    if (includeEgressIp) {
      if (egressOpIdRef.current) {
        void invokeCancelNetworkCheck(egressOpIdRef.current).catch(() => {});
      }
      egressOpIdRef.current = opId ?? null;
      setEgressLoading(true);
    } else {
      envInFlightRef.current = true;
      setEnvLoading(true);
      clearEnvBusyTimer();
      envBusyTimerRef.current = setTimeout(() => {
        envBusyTimerRef.current = null;
        if (mountedRef.current && envInFlightRef.current) {
          setEnvBusyVisible(true);
        }
      }, BUSY_INDICATOR_DELAY_MS);
    }
    setEnvError(null);

    try {
      const result = await invokeGetNetworkEnvironment(includeEgressIp, opId);
      if (!mountedRef.current) return;
      if (includeEgressIp && egressSeq !== egressSeqRef.current) return;
      setEnvironment((prev) => ({
        interfaces: envSeq === envSeqRef.current ? result.interfaces : (prev?.interfaces ?? result.interfaces),
        proxies: envSeq === envSeqRef.current ? result.proxies : (prev?.proxies ?? result.proxies),
        egressIp: includeEgressIp ? result.egressIp : (result.egressIp ?? prev?.egressIp),
      }));
      if (manual && !includeEgressIp) {
        toast.success(tRef.current('settings.network.environment.refreshed'), {
          id: 'network-env-refreshed',
        });
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (includeEgressIp && egressSeq !== egressSeqRef.current) return;
      if (!includeEgressIp && envSeq !== envSeqRef.current) return;
      const message = formatErrorMessage(error, tRef.current('settings.network.environment.loadFailed'));
      setEnvError(message);
    } finally {
      if (mountedRef.current) {
        if (includeEgressIp) {
          if (egressOpIdRef.current === opId) egressOpIdRef.current = null;
          if (egressSeq === egressSeqRef.current) setEgressLoading(false);
        } else {
          envInFlightRef.current = false;
          clearEnvBusyTimer();
          setEnvLoading(false);
          setEnvBusyVisible(false);
        }
      }
    }
  }, [clearEnvBusyTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearEnvBusyTimer();
      for (const opId of [selfCheckOpIdRef.current, egressOpIdRef.current, probeOpIdRef.current]) {
        if (opId && isTauriRuntime()) {
          void invokeCancelNetworkCheck(opId).catch(() => {});
        }
      }
    };
  }, [clearEnvBusyTimer]);

  useEffect(() => {
    if (!active) return;
    void loadEnvironment(false);
  }, [active, loadEnvironment]);

  const handleToggleSelfCheck = async (): Promise<void> => {
    if (selfCheckRunning) {
      const activeId = selfCheckOpIdRef.current;
      if (activeId && isTauriRuntime()) {
        void invokeCancelNetworkCheck(activeId).catch(() => {});
      }
      return;
    }
    if (!isTauriRuntime()) {
      toast.info(t('settings.network.desktopOnly'));
      return;
    }

    const opId = createNetworkOperationId('net-self');
    selfCheckOpIdRef.current = opId;
    setSelfCheckRunning(true);
    setSelfCheckError(null);

    try {
      const result = await invokeRunNetworkSelfCheck(opId);
      if (!mountedRef.current || selfCheckOpIdRef.current !== opId) return;
      setSelfCheckResult(result);
    } catch (error) {
      if (!mountedRef.current || selfCheckOpIdRef.current !== opId) return;
      setSelfCheckError(formatErrorMessage(error, t('settings.network.selfCheck.failed')));
    } finally {
      if (mountedRef.current && selfCheckOpIdRef.current === opId) {
        selfCheckOpIdRef.current = null;
        setSelfCheckRunning(false);
      }
    }
  };

  const handleToggleProbeCheck = (key: ProbeCheckKey): void => {
    setChecks((prev) => {
      const nextValue = !prev[key];
      const enabledCount = Object.values(prev).filter(Boolean).length;
      if (!nextValue && enabledCount <= 1) {
        toast.info(t('settings.network.probe.atLeastOneCheck'), { id: 'network-probe-min-check' });
        return prev;
      }
      return { ...prev, [key]: nextValue };
    });
  };

  const handleRunOrStopProbe = async (): Promise<void> => {
    if (probeRunning) {
      const activeId = probeOpIdRef.current;
      if (activeId && isTauriRuntime()) {
        void invokeCancelNetworkCheck(activeId).catch(() => {});
      }
      return;
    }

    const trimmedTarget = targetInput.trim();
    if (!trimmedTarget) {
      setProbeError(t('settings.network.probe.emptyTarget'));
      return;
    }

    let parsedPort: number | undefined;
    const trimmedPort = portInput.trim();
    if (trimmedPort) {
      const num = Number(trimmedPort);
      if (!Number.isInteger(num) || num < 1 || num > 65535) {
        setProbeError(t('settings.network.probe.invalidPort'));
        return;
      }
      parsedPort = num;
    }

    if (!isTauriRuntime()) {
      toast.info(t('settings.network.desktopOnly'));
      return;
    }

    const opId = createNetworkOperationId('net-probe');
    probeOpIdRef.current = opId;
    setProbeRunning(true);
    setProbeError(null);
    setShowEmptyTraceroute(false);

    try {
      const result = await invokeRunNetworkProbe({
        operationId: opId,
        target: trimmedTarget,
        port: parsedPort,
        checks,
      });
      if (!mountedRef.current || probeOpIdRef.current !== opId) return;
      setProbeResult(result);
    } catch (error) {
      if (!mountedRef.current || probeOpIdRef.current !== opId) return;
      setProbeError(formatErrorMessage(error, t('settings.network.probe.failed')));
    } finally {
      if (mountedRef.current && probeOpIdRef.current === opId) {
        probeOpIdRef.current = null;
        setProbeRunning(false);
      }
    }
  };

  const handleCopySummary = async (): Promise<void> => {
    const summary = formatDiagnosticSummary(selfCheckResult, environment, probeResult);
    try {
      await navigator.clipboard.writeText(summary);
      toast.success(t('settings.network.probe.copySuccess'), { id: 'network-summary-copied' });
    } catch {
      toast.error(t('settings.network.probe.copyFailed'), { id: 'network-summary-copy-failed' });
    }
  };

  const selfCheckSummary = useMemo(() => {
    if (!selfCheckResult) return null;
    if (selfCheckResult.cancelled) return t('settings.network.status.cancelled');
    const passed = selfCheckResult.items.filter((item) => item.status === 'passed').length;
    const issues = selfCheckResult.items.filter(
      (item) => item.status === 'failed' || item.status === 'warning',
    ).length;
    if (issues > 0) {
      return t('settings.network.selfCheck.summaryWithIssues', { passed, issues });
    }
    return t('settings.network.selfCheck.summaryPassed', { passed });
  }, [selfCheckResult, t]);

  const resolveSelfCheckLabel = (item: NetworkSelfCheckItem): string => {
    if (item.category === 'localDns') return t('settings.network.selfCheck.item.localDns');
    if (item.category === 'updater') return t('settings.network.selfCheck.item.updater');
    return t('settings.network.selfCheck.item.aiRoute', { name: item.label });
  };

  const { primaryInterfaces, linkLocalOnlyInterfaces } = useMemo(() => {
    const all = environment?.interfaces ?? [];
    const primary = all.filter(hasRoutableAddress);
    const linkLocalOnly = all.filter((iface) => !hasRoutableAddress(iface));
    if (primary.length === 0) {
      return { primaryInterfaces: all, linkLocalOnlyInterfaces: [] };
    }
    return { primaryInterfaces: primary, linkLocalOnlyInterfaces: linkLocalOnly };
  }, [environment]);

  const visibleInterfaces = showLinkLocalInterfaces
    ? [...primaryInterfaces, ...linkLocalOnlyInterfaces]
    : primaryInterfaces;

  const hasCopyableData = Boolean(selfCheckResult || probeResult || environment);

  return (
    <div data-slot="network-diagnostics" className="flex min-w-0 flex-col gap-3">
      {/* 1. Local & Service Network Self-Check */}
      <SettingsGroup
        targetId="network-self-check"
        title={t('settings.network.selfCheck.title')}
        action={(
          <div className="flex items-center gap-2">
            {selfCheckSummary && !selfCheckRunning && (
              <span
                role="status"
                aria-live="polite"
                className="text-xs text-muted-foreground"
              >
                {selfCheckSummary}
              </span>
            )}
            <Button
              type="button"
              size="sm"
              variant="soft"
              onClick={() => void handleToggleSelfCheck()}
            >
              {selfCheckRunning && <Spinner aria-hidden="true" />}
              {selfCheckRunning
                ? t('settings.network.action.stop')
                : t('settings.network.selfCheck.run')}
            </Button>
          </div>
        )}
      >
        {selfCheckError && (
          <div className="p-4">
            <Alert variant="destructiveSubtle" size="sm">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription className="min-w-0 wrap-anywhere">{selfCheckError}</AlertDescription>
            </Alert>
          </div>
        )}

        {!selfCheckResult && !selfCheckError && (
          <div className="px-4 py-6 text-center text-xs text-muted-foreground">
            {selfCheckRunning
              ? t('settings.network.selfCheck.running')
              : t('settings.network.selfCheck.empty')}
          </div>
        )}

        {selfCheckResult && selfCheckResult.items.map((item) => (
          <div
            key={item.id}
            className={cn(
              'flex flex-col gap-1.5 px-4 py-3 transition-opacity @min-[32rem]:flex-row @min-[32rem]:items-start @min-[32rem]:justify-between @min-[32rem]:gap-4',
              selfCheckRunning && 'opacity-60',
            )}
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-foreground">
                  {resolveSelfCheckLabel(item)}
                </span>
                <Badge
                  variant={statusBadgeVariant(item.status)}
                  className={statusBadgeTone(item.status)}
                >
                  {t(STATUS_LABEL_KEYS[item.status])}
                </Badge>
              </div>
              <p className="truncate font-mono text-xs text-muted-foreground">{item.target}</p>
              <p className="text-xs text-muted-foreground">{formatSelfCheckDetail(item, t)}</p>
            </div>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground @min-[32rem]:pt-0.5">
              {formatMs(item.latencyMs)}
            </span>
          </div>
        ))}
      </SettingsGroup>

      {/* 2. Local Network Environment */}
      <SettingsGroup
        title={t('settings.network.environment.title')}
        action={(
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="soft"
              disabled={egressLoading}
              onClick={() => void loadEnvironment(true)}
            >
              <StableBusyLabel
                label={t('settings.network.environment.queryEgressIp')}
                busy={egressLoading}
              />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="soft"
              disabled={envBusyVisible}
              aria-busy={envLoading}
              onClick={() => void loadEnvironment(false, { manual: true })}
            >
              <StableBusyLabel
                label={t('settings.network.environment.refresh')}
                busy={envBusyVisible}
              />
            </Button>
          </div>
        )}
      >
        {envError && (
          <div className="p-4">
            <Alert variant="destructiveSubtle" size="sm">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription className="min-w-0 wrap-anywhere">{envError}</AlertDescription>
            </Alert>
          </div>
        )}

        <SettingRow
          targetId="network-environment-egress-ip"
          label={t('settings.network.environment.egressIp')}
          description={t('settings.network.environment.egressIpDescription')}
        >
          <div className="flex flex-wrap items-center gap-2 @min-[32rem]:justify-end">
            {egressLoading ? (
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Spinner aria-hidden="true" />
                {t('settings.network.environment.queryingEgressIp')}
              </span>
            ) : environment?.egressIp ? (
              environment.egressIp.ip ? (
                <>
                  <span className="font-mono text-xs font-medium text-foreground">
                    {environment.egressIp.ip}
                  </span>
                  {environment.egressIp.latencyMs != null && (
                    <Badge variant="secondary" className={cn(BADGE_TONES.emerald, 'font-mono tabular-nums')}>
                      {formatMs(environment.egressIp.latencyMs)}
                    </Badge>
                  )}
                </>
              ) : (
                <>
                  <Badge
                    variant={statusBadgeVariant(environment.egressIp.status)}
                    className={statusBadgeTone(environment.egressIp.status)}
                  >
                    {t(STATUS_LABEL_KEYS[environment.egressIp.status])}
                  </Badge>
                  {(() => {
                    const egressErrorText = formatEgressError(
                      environment.egressIp.status,
                      environment.egressIp.error,
                      t,
                    );
                    return egressErrorText ? (
                      <span className="text-xs text-muted-foreground">
                        {egressErrorText}
                      </span>
                    ) : null;
                  })()}
                </>
              )
            ) : (
              <span className="text-xs text-muted-foreground">
                {t('settings.network.environment.egressNotQueried')}
              </span>
            )}
          </div>
        </SettingRow>

        <SettingRow
          targetId="network-environment-proxy"
          label={t('settings.network.environment.proxy')}
          description={t('settings.network.environment.proxyDescription')}
        >
          <div className="flex flex-wrap items-center gap-1.5 @min-[32rem]:justify-end">
            {environment && environment.proxies.length > 0 ? (
              environment.proxies.map((proxy) => (
                <span
                  key={`${proxy.source}:${proxy.value}`}
                  className="rounded-md border border-border/60 bg-muted/30 px-2 py-1 font-mono text-xs text-foreground"
                >
                  <span className="text-muted-foreground">{proxy.source}: </span>
                  {proxy.value}
                </span>
              ))
            ) : (
              <Badge variant="secondary" className={BADGE_TONES.neutral}>
                {t('settings.network.environment.directConnection')}
              </Badge>
            )}
          </div>
        </SettingRow>

        <div
          data-settings-target="network-environment-interfaces"
          className="flex min-w-0 flex-col gap-3 px-4 py-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="text-sm font-medium text-foreground">
                {t('settings.network.environment.interfaces')}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('settings.network.environment.interfacesDescription')}
              </p>
            </div>
            {linkLocalOnlyInterfaces.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setShowLinkLocalInterfaces((prev) => !prev)}
                className="text-muted-foreground"
              >
                {showLinkLocalInterfaces
                  ? t('settings.network.environment.hideLinkLocal')
                  : t('settings.network.environment.showLinkLocal', {
                    count: linkLocalOnlyInterfaces.length,
                  })}
              </Button>
            )}
          </div>

          {envLoading && !environment ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Spinner aria-hidden="true" />
              {t('settings.network.environment.loading')}
            </span>
          ) : visibleInterfaces.length > 0 ? (
            <div className="grid grid-cols-1 gap-2 @min-[32rem]:grid-cols-2 @min-[52rem]:grid-cols-3">
              {visibleInterfaces.map((iface) => (
                <div
                  key={iface.name}
                  className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-foreground">{iface.name}</span>
                    {iface.mac && (
                      <span className="truncate font-mono text-muted-foreground">{iface.mac}</span>
                    )}
                  </div>
                  {iface.ipv4.map((ip) => (
                    <span key={ip} className="font-mono text-foreground">{ip}</span>
                  ))}
                  {iface.ipv6.map((ip) => (
                    <span key={ip} className="truncate font-mono text-muted-foreground">{ip}</span>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t('settings.network.environment.noInterfaces')}
            </span>
          )}
        </div>
      </SettingsGroup>

      {/* 3. Custom Target Diagnostics */}
      <SettingsGroup
        targetId="network-probe"
        title={t('settings.network.probe.title')}
        action={(
          <Button
            type="button"
            size="sm"
            variant="soft"
            disabled={!hasCopyableData}
            onClick={() => void handleCopySummary()}
          >
            {t('settings.network.probe.copySummary')}
          </Button>
        )}
      >
        <div className="space-y-2.5 px-4 py-3.5">
          <form
            className="flex flex-col gap-2 @min-[34rem]:flex-row @min-[34rem]:items-center"
            onSubmit={(event) => {
              event.preventDefault();
              void handleRunOrStopProbe();
            }}
          >
            <Input
              aria-label={t('settings.network.probe.targetLabel')}
              value={targetInput}
              onChange={(event) => {
                setTargetInput(event.target.value);
                if (probeError) setProbeError(null);
              }}
              placeholder={t('settings.network.probe.targetPlaceholder')}
              disabled={probeRunning}
              className="h-8 min-w-0 rounded-lg font-mono text-xs @min-[34rem]:flex-1"
            />
            <div className="flex items-center gap-2">
              <InputGroup
                variant="transparent"
                data-disabled={probeRunning ? 'true' : undefined}
                className="h-8 min-w-0 flex-1 bg-input-surface @min-[34rem]:w-32 @min-[34rem]:flex-none"
              >
                <InputGroupAddon align="inline-start" className="py-0 pr-0 pl-2.5">
                  <InputGroupText className="text-xs font-normal text-muted-foreground">
                    {t('settings.network.probe.portLabel')}
                  </InputGroupText>
                </InputGroupAddon>
                <InputGroupInput
                  aria-label={t('settings.network.probe.portLabel')}
                  value={portInput}
                  onChange={(event) => {
                    setPortInput(event.target.value);
                    if (probeError) setProbeError(null);
                  }}
                  placeholder={t('settings.network.probe.portPlaceholder')}
                  inputMode="numeric"
                  disabled={probeRunning}
                  className="h-full min-w-0 pr-2.5 pl-1.5 font-mono text-xs tabular-nums"
                />
              </InputGroup>
              <Button
                type="submit"
                size="sm"
                variant="soft"
                className="min-w-[5.25rem] shrink-0"
              >
                {probeRunning && <Spinner aria-hidden="true" />}
                {probeRunning
                  ? t('settings.network.action.stop')
                  : t('settings.network.probe.run')}
              </Button>
            </div>
          </form>

          <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
            <span>{t('settings.network.probe.quickFill')}</span>
            {QUICK_TARGETS.map((preset) => {
              const selected = targetInput === preset.target && portInput === preset.port;
              return (
                <button
                  key={preset.label}
                  type="button"
                  disabled={probeRunning}
                  onClick={() => {
                    setTargetInput(preset.target);
                    setPortInput(preset.port);
                    if (probeError) setProbeError(null);
                  }}
                  className={cn(
                    'rounded px-1.5 py-0.5 font-mono text-xs transition-colors disabled:opacity-50',
                    selected
                      ? 'bg-muted text-foreground'
                      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          {probeError && (
            <Alert variant="destructiveSubtle" size="sm">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription className="min-w-0 wrap-anywhere">{probeError}</AlertDescription>
            </Alert>
          )}
        </div>

        <div className="flex flex-col gap-2 px-4 py-3 @min-[36rem]:flex-row @min-[36rem]:items-center @min-[36rem]:justify-between @min-[36rem]:gap-4">
          <span className="shrink-0 text-xs font-medium text-muted-foreground">
            {t('settings.network.probe.checksLabel')}
          </span>
          <div
            className="flex flex-wrap items-center gap-x-4 gap-y-2 @min-[36rem]:justify-end"
            role="group"
            aria-label={t('settings.network.probe.checksLabel')}
          >
            {PROBE_CHECK_KEYS.map(({ key, labelKey }) => {
              const active = checks[key];
              const checkboxId = `network-probe-check-${key}`;
              return (
                <label
                  key={key}
                  htmlFor={checkboxId}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 text-xs text-foreground select-none',
                    probeRunning && 'cursor-not-allowed opacity-50',
                  )}
                >
                  <Checkbox
                    id={checkboxId}
                    checked={active}
                    disabled={probeRunning}
                    onCheckedChange={() => handleToggleProbeCheck(key)}
                  />
                  <span>{t(labelKey)}</span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="px-4 py-3.5">
          {probeRunning ? (
            <div className="flex items-center justify-center gap-1 rounded-lg border border-dashed border-border/75 bg-muted/30 px-4 py-4 text-xs text-muted-foreground">
              <Spinner aria-hidden="true" />
              <span>{t('settings.network.probe.running')}</span>
            </div>
          ) : !probeResult ? (
            <div
              data-slot="network-probe-empty"
              className="rounded-lg border border-dashed border-border/75 bg-muted/30 px-4 py-4 text-center text-xs text-muted-foreground"
            >
              {t('settings.network.probe.empty')}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                <span className="truncate font-mono text-foreground">
                  {t('settings.network.probe.resultTarget', {
                    target: probeResult.target,
                    port: probeResult.port,
                    duration: formatMs(probeResult.totalLatencyMs),
                  })}
                </span>
                {probeResult.cancelled && (
                  <Badge variant="secondary" className={BADGE_TONES.neutral}>
                    {t('settings.network.status.cancelled')}
                  </Badge>
                )}
              </div>

              <div className="divide-y divide-border/60 rounded-lg border border-border/60">
                {probeResult.dns && (
                  <div className="flex flex-col gap-1.5 px-3 py-2.5 @min-[36rem]:grid @min-[36rem]:h-11 @min-[36rem]:grid-cols-[6rem_minmax(0,1fr)_auto] @min-[36rem]:items-center @min-[36rem]:gap-3 @min-[36rem]:py-0">
                    <span className="shrink-0 text-xs font-medium text-foreground">
                      {t('settings.network.probe.check.dns')}
                    </span>
                    <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                      {probeResult.dns.ipv4.length > 0 || probeResult.dns.ipv6.length > 0 ? (
                        (() => {
                          const records = [
                            ...probeResult.dns.ipv4.map((ip) => ({ key: `v4-${ip}`, text: `A ${ip}`, primary: true })),
                            ...probeResult.dns.ipv6.map((ip) => ({ key: `v6-${ip}`, text: `AAAA ${ip}`, primary: false })),
                          ];
                          const visible = records.slice(0, 2);
                          const hiddenCount = records.length - visible.length;
                          return (
                            <>
                              {visible.map((rec) => (
                                <span
                                  key={rec.key}
                                  className={cn(
                                    'truncate rounded bg-muted/50 px-1.5 py-0.5 font-mono text-xs',
                                    rec.primary ? 'text-foreground' : 'text-muted-foreground',
                                  )}
                                >
                                  {rec.text}
                                </span>
                              ))}
                              {hiddenCount > 0 && (
                                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                  +{hiddenCount}
                                </span>
                              )}
                            </>
                          );
                        })()
                      ) : (
                        <span className="truncate text-xs text-muted-foreground">
                          {formatDnsDetail(probeResult.dns.detail, probeResult.dns.status, probeResult.host, t)}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <span className="w-16 text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {formatMs(probeResult.dns.latencyMs)}
                      </span>
                      <div className="flex min-w-[4.75rem] justify-end">
                        <Badge
                          variant={statusBadgeVariant(probeResult.dns.status)}
                          className={statusBadgeTone(probeResult.dns.status)}
                        >
                          {t(STATUS_LABEL_KEYS[probeResult.dns.status])}
                        </Badge>
                      </div>
                    </div>
                  </div>
                )}

                {probeResult.tcp && (
                  <div className="flex flex-col gap-1.5 px-3 py-2.5 @min-[36rem]:grid @min-[36rem]:h-11 @min-[36rem]:grid-cols-[6rem_minmax(0,1fr)_auto] @min-[36rem]:items-center @min-[36rem]:gap-3 @min-[36rem]:py-0">
                    <span className="shrink-0 text-xs font-medium text-foreground">
                      {t('settings.network.probe.check.tcp')}
                    </span>
                    <div className="flex min-w-0 items-center gap-2 overflow-hidden text-xs">
                      {probeResult.tcp.endpoint && (
                        <span className="shrink-0 font-mono text-foreground">
                          {probeResult.tcp.endpoint}
                        </span>
                      )}
                      {probeResult.tcp.endpoint && (
                        <span aria-hidden="true" className="shrink-0 text-border">·</span>
                      )}
                      <span className="min-w-0 truncate text-muted-foreground">
                        {formatTcpDetail(probeResult.tcp.detail, probeResult.tcp.status, probeResult.host, t)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <span className="w-16 text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {formatMs(probeResult.tcp.latencyMs)}
                      </span>
                      <div className="flex min-w-[4.75rem] justify-end">
                        <Badge
                          variant={statusBadgeVariant(probeResult.tcp.status)}
                          className={statusBadgeTone(probeResult.tcp.status)}
                        >
                          {t(STATUS_LABEL_KEYS[probeResult.tcp.status])}
                        </Badge>
                      </div>
                    </div>
                  </div>
                )}

                {probeResult.ping && (
                  <div className="flex flex-col gap-1.5 px-3 py-2.5 @min-[36rem]:grid @min-[36rem]:h-11 @min-[36rem]:grid-cols-[6rem_minmax(0,1fr)_auto] @min-[36rem]:items-center @min-[36rem]:gap-3 @min-[36rem]:py-0">
                    <span className="shrink-0 text-xs font-medium text-foreground">
                      {t('settings.network.probe.check.ping')}
                    </span>
                    <div className="flex min-w-0 items-center gap-3 overflow-hidden text-xs">
                      {probeResult.ping.received > 0 ? (
                        <>
                          <span className="shrink-0 whitespace-nowrap">
                            <span className="text-muted-foreground">{t('settings.network.probe.ping.packets')} </span>
                            <span className="font-mono tabular-nums text-foreground">
                              {probeResult.ping.received}/{probeResult.ping.transmitted} ({probeResult.ping.lossPercent}%)
                            </span>
                          </span>
                          <span className="shrink-0 whitespace-nowrap">
                            <span className="text-muted-foreground">{t('settings.network.probe.ping.minMaxRtt')} </span>
                            <span className="font-mono tabular-nums text-foreground">
                              {formatMs(probeResult.ping.minMs)} / {formatMs(probeResult.ping.maxMs)}
                            </span>
                          </span>
                          {probeResult.ping.jitterMs != null && (
                            <span className="truncate whitespace-nowrap">
                              <span className="text-muted-foreground">{t('settings.network.probe.ping.jitter')} </span>
                              <span className="font-mono tabular-nums text-foreground">
                                {formatMs(probeResult.ping.jitterMs)}
                              </span>
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="truncate text-muted-foreground">
                          {formatPingDetail(probeResult.ping.detail, probeResult.ping.status, t)}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <span className="w-16 text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {formatMs(probeResult.ping.avgMs)}
                      </span>
                      <div className="flex min-w-[4.75rem] justify-end">
                        <Badge
                          variant={statusBadgeVariant(probeResult.ping.status)}
                          className={statusBadgeTone(probeResult.ping.status)}
                        >
                          {t(STATUS_LABEL_KEYS[probeResult.ping.status])}
                        </Badge>
                      </div>
                    </div>
                  </div>
                )}

                {probeResult.http && (
                  <div className="flex flex-col gap-1.5 px-3 py-2.5 @min-[36rem]:grid @min-[36rem]:h-11 @min-[36rem]:grid-cols-[6rem_minmax(0,1fr)_auto] @min-[36rem]:items-center @min-[36rem]:gap-3 @min-[36rem]:py-0">
                    <span className="shrink-0 text-xs font-medium text-foreground">
                      {t('settings.network.probe.check.http')}
                    </span>
                    <div className="flex min-w-0 items-center gap-2 overflow-hidden text-xs">
                      <span className="min-w-0 truncate font-mono text-foreground">
                        {probeResult.http.finalUrl}
                      </span>
                      <span aria-hidden="true" className="shrink-0 text-border">·</span>
                      <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                        {probeResult.http.statusCode != null
                          ? (probeResult.http.isTls
                            ? t('settings.network.probe.http.tlsVerified')
                            : t('settings.network.probe.http.plainHttp'))
                          : localizeCommonNetworkDetail(probeResult.http.detail, probeResult.http.status, t)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <span className="w-16 text-right font-mono text-xs tabular-nums text-muted-foreground">
                        {formatMs(probeResult.http.latencyMs)}
                      </span>
                      <div className="flex min-w-[4.75rem] justify-end">
                        <Badge
                          variant={statusBadgeVariant(probeResult.http.status)}
                          className={statusBadgeTone(probeResult.http.status)}
                        >
                          {probeResult.http.statusCode
                            ? `HTTP ${probeResult.http.statusCode}`
                            : t(STATUS_LABEL_KEYS[probeResult.http.status])}
                        </Badge>
                      </div>
                    </div>
                  </div>
                )}

                {probeResult.traceroute && (() => {
                  const hops = probeResult.traceroute.hops;
                  const hasReachableHop = hops.some((h) => h.address !== '*');
                  const tableVisible = hops.length > 0 && (hasReachableHop || showEmptyTraceroute);
                  return (
                    <div>
                      <div className="flex flex-col gap-1.5 px-3 py-2.5 @min-[36rem]:grid @min-[36rem]:h-11 @min-[36rem]:grid-cols-[6rem_minmax(0,1fr)_auto] @min-[36rem]:items-center @min-[36rem]:gap-3 @min-[36rem]:py-0">
                        <span className="shrink-0 text-xs font-medium text-foreground">
                          {t('settings.network.probe.check.traceroute')}
                        </span>
                        <div className="min-w-0 truncate text-xs text-muted-foreground">
                          {hops.length === 0
                            ? formatTracerouteDetail(probeResult.traceroute.detail, probeResult.traceroute.status, t)
                            : hasReachableHop
                              ? t('settings.network.probe.traceroute.summary', { count: hops.length })
                              : t('settings.network.probe.traceroute.allTimeout', { count: hops.length })}
                        </div>
                        <div className="flex shrink-0 items-center justify-end gap-2">
                          {hops.length > 0 && !hasReachableHop && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              onClick={() => setShowEmptyTraceroute((prev) => !prev)}
                              className="text-muted-foreground"
                            >
                              {showEmptyTraceroute
                                ? t('settings.network.probe.traceroute.hideHops')
                                : t('settings.network.probe.traceroute.showHops')}
                            </Button>
                          )}
                          <span className="w-16 text-right font-mono text-xs tabular-nums text-muted-foreground">
                            {formatMs(probeResult.traceroute.latencyMs)}
                          </span>
                          <div className="flex min-w-[4.75rem] justify-end">
                            <Badge
                              variant={statusBadgeVariant(probeResult.traceroute.status)}
                              className={statusBadgeTone(probeResult.traceroute.status)}
                            >
                              {t(STATUS_LABEL_KEYS[probeResult.traceroute.status])}
                            </Badge>
                          </div>
                        </div>
                      </div>

                      {tableVisible && (
                        <div className="border-t border-border/50 bg-muted/20 px-3 py-2">
                          <div className="overflow-x-auto">
                            <table className="w-full border-collapse text-left text-xs">
                              <thead>
                                <tr className="border-b border-border/50 text-muted-foreground">
                                  <th className="py-1 pr-3 font-medium">{t('settings.network.probe.traceroute.hop')}</th>
                                  <th className="py-1 pr-3 font-medium">{t('settings.network.probe.traceroute.address')}</th>
                                  <th className="py-1 pr-3 font-medium">RTT 1</th>
                                  <th className="py-1 pr-3 font-medium">RTT 2</th>
                                  <th className="py-1 font-medium">RTT 3</th>
                                </tr>
                              </thead>
                              <tbody className="font-mono tabular-nums">
                                {hops.map((hop, idx) => (
                                  <tr key={`${hop.hop}-${idx}`} className={idx > 0 ? 'border-t border-border/40' : undefined}>
                                    <td className="py-1 pr-3 text-muted-foreground">{hop.hop}</td>
                                    <td className="py-1 pr-3 text-foreground">{hop.address}</td>
                                    {[0, 1, 2].map((slot) => {
                                      const val = hop.rttsMs[slot];
                                      return (
                                        <td key={slot} className="py-1 pr-3 text-muted-foreground last:pr-0">
                                          {val == null ? '*' : formatMs(val)}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
        </div>
      </SettingsGroup>
    </div>
  );
};
