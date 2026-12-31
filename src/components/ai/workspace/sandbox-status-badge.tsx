import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CheckIcon, CopyIcon, FolderOpenIcon, ShieldCheckIcon } from 'lucide-react';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { elideMiddle, measureTextWidth } from '@/lib/elide-middle';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import {
  invokeGetProfileSandbox,
  invokeRevealPath,
  invokeSandboxWorkspaceInfo,
  isTauriRuntime,
  type SandboxWorkspaceSourceInfo,
} from '@/lib/ipc/tauri';
import {
  effectiveSandboxNetworkPolicy,
  EMPTY_SANDBOX_DOMAINS,
  hasSandboxPtyPolicyDrifted,
  useSessionSandboxDomainsStore,
} from '@/lib/terminal/sandbox-terminal';
import { useAiPanelStore } from '@/stores/aiPanelStore';
import { useAiSettingsStore } from '@/stores/aiSettingsStore';
import { useAppStore } from '@/stores/appStore';
import { useAgentWorkspaceStore } from '@/stores/agentWorkspaceStore';
import type { LocalSandboxPtyBinding, SandboxMode, SandboxPolicy } from '@/types';
import type { AgentSessionTarget } from '@/types/agent-session';

interface SandboxStatusBadgeProps {
  readonly sessionId?: string | null;
  readonly target?: AgentSessionTarget | null;
  readonly remoteSandboxMode?: SandboxMode | null;
  readonly boundSandbox?: LocalSandboxPtyBinding | null;
  readonly onOpenSandboxTerminal?: () => void;
  readonly openSandboxTerminalDisabled?: boolean;
}

export function formatSandboxWorkspacePath(path: string, isLocalManaged: boolean): string {
  if (!isLocalManaged) return path;
  const macMatch = path.match(/(?:^|[\\/])sandboxes[\\/]([0-9a-f]{12,})[\\/](workspace(?:[\\/].*)?)$/i);
  if (macMatch) {
    return `sandbox/${macMatch[1].slice(0, 8)}…/${macMatch[2]}`;
  }
  const winMatch = path.match(
    /(?:^|[\\/])sandboxes[\\/]([0-9a-f]{12,})(?:[\\/](.*))?$/i,
  );
  if (winMatch) {
    return winMatch[2]
      ? `sandbox/${winMatch[1].slice(0, 8)}…/${winMatch[2]}`
      : `sandbox/${winMatch[1].slice(0, 8)}…`;
  }
  return path;
}

export function elideSandboxPathMiddle(
  text: string,
  maxWidth: number,
  measure: (candidate: string) => number,
): string {
  if (maxWidth <= 0 || measure(text) <= maxWidth) return text;
  const ellipsisIdx = text.indexOf('…');
  if (ellipsisIdx >= 0 && !text.slice(ellipsisIdx + 1).includes('…')) {
    const leftChars = Array.from(text.slice(0, ellipsisIdx));
    const right = text.slice(ellipsisIdx + 1);
    const minWithRight = `…${right}`;
    if (measure(minWithRight) <= maxWidth) {
      let lo = 0;
      let hi = leftChars.length;
      let best = minWithRight;
      while (lo <= hi) {
        const keep = Math.floor((lo + hi) / 2);
        const candidate = `${leftChars.slice(0, keep).join('')}…${right}`;
        if (measure(candidate) <= maxWidth) {
          best = candidate;
          lo = keep + 1;
        } else {
          hi = keep - 1;
        }
      }
      return best;
    }
    return elideMiddle(text.replace(/…/g, ''), maxWidth, measure);
  }
  return elideMiddle(text, maxWidth, measure);
}

interface MiddleEllipsisPathProps {
  readonly text: string;
  readonly tooltip: string;
}

function MiddleEllipsisPath({ text, tooltip }: MiddleEllipsisPathProps): React.ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [measurement, setMeasurement] = useState<{ width: number; font: string } | null>(null);
  const [fontRevision, setFontRevision] = useState(0);

  const updateMeasurement = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const width = container.clientWidth;
    if (width <= 0) {
      setMeasurement((prev) => (prev === null ? prev : null));
      return;
    }
    const style = window.getComputedStyle(textRef.current ?? container);
    const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    if (measureTextWidth('a', font) === null) return;
    setMeasurement((prev) =>
      prev && prev.width === width && prev.font === font ? prev : { width, font },
    );
  }, []);

  useLayoutEffect(() => {
    updateMeasurement();
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateMeasurement);
    observer.observe(element);
    return () => observer.disconnect();
  }, [updateMeasurement]);

  useEffect(() => {
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (!fonts || fonts.status === 'loaded') return;
    let cancelled = false;
    void fonts.ready.then(() => {
      if (cancelled) return;
      updateMeasurement();
      setFontRevision((value) => value + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [updateMeasurement]);

  const displayedText = useMemo(() => {
    void fontRevision;
    if (!measurement || measurement.width <= 1) return text;
    const measure = (candidate: string): number => measureTextWidth(candidate, measurement.font) ?? Infinity;
    return elideSandboxPathMiddle(text, measurement.width - 1, measure);
  }, [fontRevision, measurement, text]);

  return (
    <div ref={containerRef} className="flex min-w-0 flex-1 justify-end">
      <Tooltip>
        <TooltipTrigger
          render={(
            <span
              ref={textRef}
              className="min-w-0 max-w-full truncate text-right font-mono text-[11px] leading-4 text-foreground"
            />
          )}
        >
          {displayedText}
        </TooltipTrigger>
        <TooltipContent side="top" className="font-mono text-[11px]">
          {tooltip}
        </TooltipContent>
      </Tooltip>
    </div>
  );
}

export function SandboxStatusBadge({
  sessionId,
  target,
  remoteSandboxMode,
  boundSandbox,
  onOpenSandboxTerminal,
  openSandboxTerminalDisabled = false,
}: SandboxStatusBadgeProps): React.ReactElement | null {
  const { t } = useI18n();
  const { error: showError } = useToast();
  const networkMode = useAiSettingsStore((state) => state.agentSandboxNetworkMode);
  const networkAllowlist = useAiSettingsStore((state) => state.agentSandboxNetworkAllowlist);
  const sessionSandboxDomains = useSessionSandboxDomainsStore((state) => (
    sessionId ? (state.domainsBySession[sessionId] ?? EMPTY_SANDBOX_DOMAINS) : EMPTY_SANDBOX_DOMAINS
  ));
  const activeSection = useAppStore((state) => state.activeSection);
  const agentWorkspaceEnabled = useAgentWorkspaceStore((state) => state.enabled);
  const terminalPanelOpen = useAiPanelStore((state) => state.panelOpenBySection.terminal);
  const workbenchPanelOpen = useAiPanelStore((state) => state.panelOpenBySection.workbench);
  const surfaceKey = `${activeSection}:${agentWorkspaceEnabled}:${terminalPanelOpen}:${workbenchPanelOpen}`;
  const [loadedRemotePolicy, setLoadedRemotePolicy] = useState<SandboxPolicy | null>(null);
  const [workspaceInfo, setWorkspaceInfo] = useState<SandboxWorkspaceSourceInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [prevSurfaceKey, setPrevSurfaceKey] = useState(surfaceKey);
  const [copiedPath, setCopiedPath] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  if (prevSurfaceKey !== surfaceKey) {
    setPrevSurfaceKey(surfaceKey);
    if (open) setOpen(false);
  }

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
  }, []);

  const localKind = target?.localSandboxRequired ?? null;
  const isRemoteSandbox = target?.kind === 'remote' && target.remoteSandboxRequired === true;
  const remoteProfileId = isRemoteSandbox ? (target?.profileId ?? null) : null;

  useEffect(() => {
    if (!remoteProfileId || !isTauriRuntime()) {
      setLoadedRemotePolicy(null);
      return;
    }
    let cancelled = false;
    void invokeGetProfileSandbox(remoteProfileId)
      .then((result) => {
        if (!cancelled) setLoadedRemotePolicy(result.policy ?? null);
      })
      .catch(() => {
        if (!cancelled) setLoadedRemotePolicy(null);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteProfileId, remoteSandboxMode]);

  useEffect(() => {
    setWorkspaceInfo(null);
  }, [sessionId]);

  useEffect(() => {
    if (!open || !localKind || !sessionId || !isTauriRuntime()) return;
    let cancelled = false;
    void invokeSandboxWorkspaceInfo(sessionId)
      .then((info) => {
        if (!cancelled) setWorkspaceInfo(info);
      })
      .catch(() => {
        if (!cancelled) setWorkspaceInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [localKind, open, sessionId]);

  if (!target) return null;
  if (!localKind && !isRemoteSandbox) return null;

  const effectiveRemoteMode = remoteSandboxMode !== undefined
    ? remoteSandboxMode
    : (loadedRemotePolicy?.mode ?? null);
  const isRemoteLightweight = effectiveRemoteMode === 'workspaceWrite'
    && loadedRemotePolicy?.strictL3 === false;
  const remoteAllowlistEnabled = isRemoteLightweight
    && loadedRemotePolicy?.network?.mode === 'allowlist';
  const remoteCustomCount = loadedRemotePolicy?.network?.customDomains?.length ?? 0;

  const backendLabel = localKind === 'macNono'
    ? t('ai.sandboxStatus.backend.macNono')
    : localKind === 'windowsAppContainer'
      ? t('ai.sandboxStatus.backend.windowsAppContainer')
      : effectiveRemoteMode === 'clientReadOnly'
        ? t('ai.sandboxStatus.backend.remoteClientReadOnly')
        : effectiveRemoteMode === 'guardedOps'
          ? t('ai.sandboxStatus.backend.remoteGuardedOps')
          : effectiveRemoteMode === 'readOnly'
            ? t('ai.sandboxStatus.backend.remoteBubblewrapReadOnly')
            : isRemoteLightweight
              ? t('ai.sandboxStatus.backend.remoteBubblewrapLightweight')
              : effectiveRemoteMode === 'workspaceWrite'
                ? t('ai.sandboxStatus.backend.remoteBubblewrapWrite')
                : t('ai.sandboxStatus.backend.remote');

  const liveLocalEffective = effectiveSandboxNetworkPolicy(
    networkMode,
    networkAllowlist,
    sessionSandboxDomains,
  );
  const effectiveLocalNetworkMode = localKind === 'macNono'
    ? (boundSandbox?.networkMode ?? liveLocalEffective.mode)
    : 'blocked';
  const effectiveLocalAllowlistCount = localKind === 'macNono'
    ? (boundSandbox?.allowedDomains?.length ?? liveLocalEffective.rules.length)
    : 0;
  const boundPolicyDrifted = Boolean(
    localKind === 'macNono'
    && boundSandbox
    && hasSandboxPtyPolicyDrifted(boundSandbox, networkMode, networkAllowlist, sessionSandboxDomains),
  );

  const networkLabel = localKind === 'macNono' && effectiveLocalNetworkMode === 'devRegistries'
    ? t('ai.sandboxStatus.networkDevRegistries')
    : localKind === 'macNono' && effectiveLocalNetworkMode === 'customAllowlist' && effectiveLocalAllowlistCount > 0
      ? t('ai.sandboxStatus.networkCustomAllowlist', { count: effectiveLocalAllowlistCount })
      : !localKind && remoteAllowlistEnabled && remoteCustomCount > 0
        ? t('ai.sandboxStatus.networkCustomAllowlist', { count: remoteCustomCount })
        : !localKind && remoteAllowlistEnabled && loadedRemotePolicy?.network?.includeDevRegistries
          ? t('ai.sandboxStatus.networkDevRegistries')
          : !localKind && effectiveRemoteMode === 'clientReadOnly'
            ? t('ai.sandboxStatus.networkClientReadOnly')
            : !localKind && effectiveRemoteMode === 'guardedOps'
              ? t('ai.sandboxStatus.networkGuardedOps')
              : t('ai.sandboxStatus.networkBlocked');

  const boundaryHint = localKind
    ? t('ai.sandboxStatus.localBoundaryHint')
    : effectiveRemoteMode === 'clientReadOnly'
      ? t('ai.sandboxStatus.remoteClientReadOnlyHint')
      : effectiveRemoteMode === 'guardedOps'
        ? t('ai.sandboxStatus.remoteGuardedOpsHint')
        : t('ai.sandboxStatus.remoteBoundaryHint');

  const workspacePath = localKind ? (target.cwd ?? target.localRoot ?? '') : (target.rootPath ?? '');
  const displayWorkspacePath = formatSandboxWorkspacePath(workspacePath, Boolean(localKind));

  const handleCopyWorkspacePath = (): void => {
    if (!workspacePath || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(workspacePath).then(() => {
      setCopiedPath(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedPath(false);
        copyTimerRef.current = null;
      }, 1500);
    }).catch(() => undefined);
  };

  const handleRevealWorkspacePath = (): void => {
    if (!workspacePath || !localKind || !isTauriRuntime()) return;
    void invokeRevealPath(workspacePath).catch(() => {
      showError(t('ai.sandboxStatus.revealFailed'));
    });
  };

  return (
    <Popover key={surfaceKey} open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className="inline-flex shrink-0 items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={t('ai.sandboxStatus.triggerAria', { backend: backendLabel })}
            data-slot="ai-sandbox-status-trigger"
          />
        }
      >
        <Badge variant="secondary" size="sm" className={cn('shrink-0 gap-1', BADGE_TONES.emerald)}>
          <ShieldCheckIcon className="size-3 shrink-0" />
          <span className="hidden truncate @min-[360px]/ai-workspace:inline">{t('ai.sandboxStatus.badge')}</span>
        </Badge>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        className="w-76 max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0 text-xs"
      >
        <TooltipProvider>
          <PopoverHeader className="flex-row items-center gap-1 px-3 py-2">
            <PopoverTitle className="flex min-w-0 items-center gap-1 text-xs font-medium leading-4 text-foreground">
              <ShieldCheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <span className="truncate">{t('ai.sandboxStatus.title')}</span>
            </PopoverTitle>
          </PopoverHeader>

          <Separator className="opacity-70" />

          <div className="flex flex-col gap-2.5 px-3 py-2.5">
            <dl className="flex flex-col gap-1.5 text-xs">
              <div className="flex items-baseline justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t('ai.sandboxStatus.backendLabel')}</dt>
                <dd className="min-w-0 text-right font-medium text-foreground">{backendLabel}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t('ai.sandboxStatus.networkLabel')}</dt>
                <dd className="min-w-0 text-right leading-snug text-foreground">{networkLabel}</dd>
              </div>
              {localKind && workspaceInfo && (
                <div className="flex items-baseline justify-between gap-3" data-testid="sandbox-status-source">
                  <dt className="shrink-0 text-muted-foreground">{t('ai.sandboxStatus.sourceLabel')}</dt>
                  {workspaceInfo.sourceRoot ? (
                    <dd className="flex min-w-0 flex-1 justify-end">
                      <MiddleEllipsisPath
                        text={workspaceInfo.sourceRoot}
                        tooltip={workspaceInfo.sourceRoot}
                      />
                    </dd>
                  ) : (
                    <dd className="min-w-0 text-right leading-snug text-foreground">
                      {t('ai.sandboxStatus.blankWorkspace')}
                    </dd>
                  )}
                </div>
              )}
              {workspacePath && (
                <div
                  className="flex items-center justify-between gap-3"
                  data-slot="sandbox-status-workspace"
                >
                  <dt className="shrink-0 text-muted-foreground">
                    {t('ai.sandboxStatus.workspaceLabel')}
                  </dt>
                  <dd className="flex min-w-0 flex-1 items-center justify-end gap-0.5">
                    <MiddleEllipsisPath
                      text={displayWorkspacePath}
                      tooltip={workspacePath}
                    />
                    <span className="-my-1 -mr-1.5 flex shrink-0 items-center gap-0.5">
                      {localKind && isTauriRuntime() && (
                        <Tooltip>
                          <TooltipTrigger
                            render={(
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                className="text-muted-foreground hover:text-foreground"
                                aria-label={t('ai.sandboxStatus.revealWorkspace')}
                                onClick={handleRevealWorkspacePath}
                              />
                            )}
                          >
                            <FolderOpenIcon aria-hidden="true" />
                          </TooltipTrigger>
                          <TooltipContent side="top">
                            {t('ai.sandboxStatus.revealWorkspace')}
                          </TooltipContent>
                        </Tooltip>
                      )}
                      <Tooltip>
                        <TooltipTrigger
                          render={(
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="text-muted-foreground hover:text-foreground"
                              aria-label={t(copiedPath ? 'ai.sandboxStatus.workspacePathCopied' : 'ai.sandboxStatus.copyWorkspacePath')}
                              onClick={handleCopyWorkspacePath}
                            />
                          )}
                        >
                          {copiedPath ? (
                            <CheckIcon aria-hidden="true" className="text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <CopyIcon aria-hidden="true" />
                          )}
                        </TooltipTrigger>
                        <TooltipContent side="top">
                          {t(copiedPath ? 'ai.sandboxStatus.workspacePathCopied' : 'ai.sandboxStatus.copyWorkspacePath')}
                        </TooltipContent>
                      </Tooltip>
                    </span>
                  </dd>
                </div>
              )}
            </dl>

            <div className="flex flex-col gap-1.5">
              <p className="text-[11px] leading-snug text-muted-foreground">
                {boundaryHint}
              </p>
              {boundPolicyDrifted && (
                <p
                  className="rounded-md border border-amber-500/25 bg-amber-500/10 px-2 py-1 text-[11px] leading-snug text-amber-700 dark:text-amber-300"
                  data-testid="sandbox-status-drift-hint"
                >
                  {t('ai.sandboxStatus.policyDriftHint')}
                </p>
              )}
            </div>

            {onOpenSandboxTerminal && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="w-full"
                disabled={openSandboxTerminalDisabled}
                onClick={() => {
                  setOpen(false);
                  onOpenSandboxTerminal();
                }}
              >
                {t('ai.sandboxStatus.openSandboxTerminal')}
              </Button>
            )}
          </div>
        </TooltipProvider>
      </PopoverContent>
    </Popover>
  );
}
