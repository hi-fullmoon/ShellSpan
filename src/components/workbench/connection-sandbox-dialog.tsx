import { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2Icon, InfoIcon, RocketIcon, TerminalIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { CompactDialogBody, CompactDialogContent, CompactDialogFooter, CompactDialogHeader } from '@/components/ui/compact-dialog';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogTrigger } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { useConnectSession } from '@/hooks/useConnectSession';
import { useI18n } from '@/hooks/useI18n';
import {
  invokeCancelConnectionPreflight,
  invokeDeployProfileSandbox,
  invokeGetProfileSandbox,
  invokeSaveProfileSandbox,
  invokeTestProfileSandbox,
  invokeTrustHost,
} from '@/lib/ipc/tauri';
import { createOperationId } from '@/lib/operation-id';
import { cn } from '@/lib/utils';
import { useProfileStore } from '@/stores/profileStore';
import type {
  ProfileSandbox,
  RemoteSandboxNetworkMode,
  SandboxDeployResult,
  SandboxMode,
  SandboxPolicy,
  SandboxTestResult,
} from '@/types';
import { PreflightStepRow } from './connection-preflight-dialog';

type Mode = SandboxMode | 'off';
type CardMode = 'clientReadOnly' | 'guardedOps' | 'workspaceWrite';

const DEFAULT_STRICT_L3_WORKSPACE = '/srv/shellspan-workspaces/default';
const DEFAULT_LIGHTWEIGHT_WORKSPACE = '/opt/apps/project';
const DEFAULT_CLIENT_READ_ONLY_WORKSPACE = '/var/log';
const CLIENT_READ_ONLY_PRESETS = ['/', '/var/log', '/etc/nginx', '/srv'] as const;

const SANDBOX_CARD_OPTIONS: ReadonlyArray<{
  readonly value: CardMode;
  readonly badgeKey: 'noServerSetup' | 'guardedOps' | 'bubblewrap';
}> = [
  { value: 'clientReadOnly', badgeKey: 'noServerSetup' },
  { value: 'guardedOps', badgeKey: 'guardedOps' },
  { value: 'workspaceWrite', badgeKey: 'bubblewrap' },
];

const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

export function parseCommaSeparatedDomains(raw: string): {
  domains: string[];
  invalidDomain: string | null;
} {
  const seen = new Set<string>();
  const domains: string[] = [];
  for (const piece of raw.split(/[,，]/)) {
    const trimmed = piece.trim();
    if (!trimmed) continue;
    const normalized = normalizeSingleDomain(trimmed);
    if (!normalized) {
      return { domains: [], invalidDomain: trimmed };
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      domains.push(normalized);
    }
  }
  return { domains, invalidDomain: null };
}

function normalizeSingleDomain(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('https://')) value = value.slice('https://'.length);
  else if (value.startsWith('http://')) value = value.slice('http://'.length);
  value = value.replace(/\.+$/, '');
  if (!value || value.length > 253 || /[\\/\s:@]/.test(value)) return null;
  const wildcard = value.startsWith('*.');
  const base = wildcard ? value.slice(2) : value;
  if (!base || base.includes('*') || IPV4_PATTERN.test(base)) return null;
  const labels = base.split('.');
  if (labels.length < 2) return null;
  const validLabels = labels.every(
    (label) => label.length > 0
      && label.length <= 63
      && !label.startsWith('-')
      && !label.endsWith('-')
      && /^[a-z0-9-]+$/.test(label),
  );
  if (!validLabels) return null;
  return wildcard ? `*.${base}` : base;
}

function isSafeAbsoluteRemotePath(path: string): boolean {
  return path.startsWith('/')
    && path.length <= 512
    && !path.includes('\\')
    && !/[\u0000-\u001f\u007f]/.test(path)
    && (path === '/'
      || (!path.endsWith('/')
        && !path.split('/').slice(1).some((part) => part === '' || part === '.' || part === '..')));
}

function isStrictL3Workspace(path: string): boolean {
  return /^\/srv\/shellspan-workspaces\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(path);
}

function defaultWorkspaceForMode(mode: Mode, strictL3: boolean): string {
  if (mode === 'clientReadOnly') return DEFAULT_CLIENT_READ_ONLY_WORKSPACE;
  if (mode === 'guardedOps') return '';
  if (mode === 'readOnly' || strictL3) return DEFAULT_STRICT_L3_WORKSPACE;
  return DEFAULT_LIGHTWEIGHT_WORKSPACE;
}

export interface ConnectionSandboxDialogProps {
  profileId: string;
  disabled?: boolean;
  triggerLabel?: string;
  triggerAriaLabel?: string;
  triggerClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  renderTrigger?: boolean;
  onSaved?: (policy: SandboxPolicy | null) => void;
}

export function ConnectionSandboxDialog({
  profileId,
  disabled = false,
  triggerLabel,
  triggerAriaLabel,
  triggerClassName = 'self-start',
  open: controlledOpen,
  onOpenChange,
  renderTrigger = true,
  onSaved,
}: ConnectionSandboxDialogProps) {
  const { t } = useI18n();
  const { connect } = useConnectSession();
  const profile = useProfileStore((state) => state.profiles.find((item) => item.id === profileId));
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const [saved, setSaved] = useState<ProfileSandbox>();
  const [mode, setMode] = useState<Mode>('off');
  const [workspace, setWorkspace] = useState('');
  const [strictL3, setStrictL3] = useState(false);
  const [networkMode, setNetworkMode] = useState<RemoteSandboxNetworkMode>('blocked');
  const [includeDevRegistries, setIncludeDevRegistries] = useState(true);
  const [customDomainsText, setCustomDomainsText] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [loadFailed, setLoadFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [deployConfirmOpen, setDeployConfirmOpen] = useState(false);
  const [deployResult, setDeployResult] = useState<SandboxDeployResult>();
  const [trusting, setTrusting] = useState(false);
  const [report, setReport] = useState<SandboxTestResult>();
  const [testError, setTestError] = useState(false);

  const activeTest = useRef<string | null>(null);
  const activeDeploy = useRef<string | null>(null);
  const activeTrust = useRef<symbol | null>(null);
  const workspaceAutoFilled = useRef(false);
  const id = useId();

  const selectedPath = workspace.trim();
  const isClientReadOnly = mode === 'clientReadOnly';
  const isGuardedOps = mode === 'guardedOps';
  const isSandboxMode = mode === 'workspaceWrite' || mode === 'readOnly';
  const effectiveStrictL3 = mode === 'readOnly' || (mode === 'workspaceWrite' && strictL3);

  const parsedDomains = parseCommaSeparatedDomains(customDomainsText);
  const networkDomainError = isSandboxMode && !effectiveStrictL3 && networkMode === 'allowlist'
    ? parsedDomains.invalidDomain
    : null;

  const workspaceValid = mode === 'off'
    ? true
    : isGuardedOps
      ? selectedPath.length === 0 || isSafeAbsoluteRemotePath(selectedPath)
      : isClientReadOnly
        ? isSafeAbsoluteRemotePath(selectedPath)
        : effectiveStrictL3
          ? isStrictL3Workspace(selectedPath)
          : isSafeAbsoluteRemotePath(selectedPath) && selectedPath !== '/';

  const valid = workspaceValid && !networkDomainError;
  const showWorkspaceError = mode !== 'off' && !isGuardedOps && selectedPath.length > 0 && !workspaceValid;
  const busy = saving || loading || testing || deploying || trusting;
  const ready = Boolean(saved) && !busy;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    setSaved(undefined);
    setReport(undefined);
    setDeployResult(undefined);
    setDeployConfirmOpen(false);
    setLoadFailed(false);
    setTestError(false);
    setTesting(false);
    setDeploying(false);
    setTrusting(false);
    workspaceAutoFilled.current = false;
    void invokeGetProfileSandbox(profileId).then((value) => {
      if (!live) return;
      setSaved(value);
      const policy = value.policy;
      const loadedMode: Mode = policy?.mode ?? 'off';
      const loadedStrictL3 = loadedMode === 'readOnly'
        || (loadedMode === 'workspaceWrite' && (policy?.strictL3 ?? true));
      setMode(loadedMode);
      setWorkspace(policy?.workspace ?? '');
      setStrictL3(loadedStrictL3);
      setAdvancedOpen(loadedStrictL3);
      setNetworkMode(policy?.network?.mode ?? 'blocked');
      setIncludeDevRegistries(policy?.network?.includeDevRegistries ?? true);
      setCustomDomainsText((policy?.network?.customDomains ?? []).join(', '));
    }, () => { if (live) setLoadFailed(true); }).finally(() => { if (live) setLoading(false); });
    return () => {
      live = false;
      activeTrust.current = null;
      const testOp = activeTest.current;
      activeTest.current = null;
      if (testOp) void invokeCancelConnectionPreflight(testOp).catch(() => {});
      const deployOp = activeDeploy.current;
      activeDeploy.current = null;
      if (deployOp) void invokeCancelConnectionPreflight(deployOp).catch(() => {});
    };
  }, [open, profileId]);

  const clearReport = () => {
    setReport(undefined);
    setDeployResult(undefined);
    setTestError(false);
  };

  const buildPolicy = (): SandboxPolicy | null => {
    if (mode === 'off') return null;
    if (mode === 'clientReadOnly') {
      return { mode: 'clientReadOnly', workspace: selectedPath };
    }
    if (mode === 'guardedOps') {
      return { mode: 'guardedOps', workspace: selectedPath };
    }
    if (effectiveStrictL3) {
      return {
        mode: mode === 'readOnly' ? 'readOnly' : 'workspaceWrite',
        workspace: selectedPath,
        strictL3: true,
      };
    }
    return {
      mode: 'workspaceWrite',
      workspace: selectedPath,
      strictL3: false,
      network: networkMode === 'allowlist'
        ? {
            mode: 'allowlist',
            includeDevRegistries,
            customDomains: parsedDomains.domains,
          }
        : {
            mode: 'blocked',
            includeDevRegistries,
            customDomains: parsedDomains.domains,
          },
    };
  };

  const handleModeChange = (nextMode: Mode) => {
    const nextStrict = nextMode === 'readOnly'
      ? true
      : nextMode === 'workspaceWrite'
        ? strictL3
        : false;
    setMode(nextMode);
    if (nextMode !== 'workspaceWrite' && nextMode !== 'readOnly') {
      setStrictL3(false);
    }
    clearReport();
    if (nextMode === 'off') return;
    if (nextMode === 'guardedOps') {
      if (workspaceAutoFilled.current) setWorkspace('');
      return;
    }
    if (workspace.trim() === '' || workspaceAutoFilled.current) {
      setWorkspace(defaultWorkspaceForMode(nextMode, nextStrict));
      workspaceAutoFilled.current = true;
    }
  };

  const handleStrictL3Toggle = (checked: boolean) => {
    setStrictL3(checked);
    if (!checked && mode === 'readOnly') {
      setMode('workspaceWrite');
    }
    clearReport();
    if (workspace.trim() === '' || workspaceAutoFilled.current) {
      setWorkspace(defaultWorkspaceForMode('workspaceWrite', checked));
      workspaceAutoFilled.current = true;
    }
  };

  async function test() {
    const policy = buildPolicy();
    if (!saved || !ready || activeTest.current || !policy || !valid) return;
    const operation = createOperationId('sandbox-preflight');
    activeTest.current = operation;
    setTesting(true);
    clearReport();
    try {
      const result = await invokeTestProfileSandbox(profileId, saved.binding, policy, operation);
      if (activeTest.current === operation) setReport(result);
    } catch {
      if (activeTest.current === operation) setTestError(true);
    } finally {
      if (activeTest.current === operation) {
        activeTest.current = null;
        setTesting(false);
      }
    }
  }

  async function deploy() {
    const policy = buildPolicy();
    if (!saved || !ready || activeDeploy.current || !policy || !effectiveStrictL3 || !valid) return;
    const operation = createOperationId('sandbox-deploy');
    activeDeploy.current = operation;
    setDeploying(true);
    setDeployResult(undefined);
    try {
      const result = await invokeDeployProfileSandbox(
        profileId,
        saved.binding,
        policy,
        operation,
      );
      if (activeDeploy.current !== operation) return;
      setDeployResult(result);
      if (result.report) {
        setReport(result.report);
      }
      if (result.cancelled) {
        toast.info(t('connection.sandbox.deployCancelled'));
      } else if (result.succeeded) {
        toast.success(t('connection.sandbox.deploySuccess'));
      } else if (result.rootRequired) {
        toast.error(t('connection.sandbox.deployRootRequired'));
      } else if (result.exitCode === 0) {
        toast.info(t('connection.sandbox.deployFinishedCheckSteps'));
      } else {
        toast.error(t('connection.sandbox.deployFailed'));
      }
    } catch (error) {
      if (activeDeploy.current === operation) {
        toast.error(t(String(error).includes('SANDBOX_POLICY_CHANGED') ? 'connection.sandbox.changed' : 'connection.sandbox.deployFailed'));
      }
    } finally {
      if (activeDeploy.current === operation) {
        activeDeploy.current = null;
        setDeploying(false);
      }
    }
  }

  async function save() {
    if (!saved || !ready || activeTrust.current || !valid) return;
    setSaving(true);
    try {
      const nextPolicy = buildPolicy();
      await invokeSaveProfileSandbox(profileId, saved.binding, nextPolicy);
      useProfileStore.getState().setProfileSandboxMode(profileId, nextPolicy?.mode);
      onSaved?.(nextPolicy);
      toast.success(t('connection.sandbox.saved'));
      setOpen(false);
    } catch (error) {
      toast.error(t(String(error).includes('SANDBOX_POLICY_CHANGED') ? 'connection.sandbox.changed' : 'connection.sandbox.saveFailed'));
    } finally { setSaving(false); }
  }

  async function trust(host: string, port: number, fingerprint?: string) {
    if (!fingerprint || !ready || activeTrust.current) return;
    const operation = Symbol();
    activeTrust.current = operation;
    setTrusting(true);
    try {
      await invokeTrustHost(host, port, fingerprint);
      if (activeTrust.current === operation) await test();
    } catch {
      if (activeTrust.current === operation) toast.error(t('connection.sandbox.trustFailed'));
    } finally {
      if (activeTrust.current === operation) {
        activeTrust.current = null;
        setTrusting(false);
      }
    }
  }

  const headerDescriptionKey = mode === 'off'
    ? 'connection.sandbox.descriptionOff'
    : isClientReadOnly
      ? 'connection.sandbox.descriptionClientReadOnly'
      : isGuardedOps
        ? 'connection.sandbox.descriptionGuardedOps'
        : 'connection.sandbox.description';

  const sandboxStarted = report?.steps.find(([step]) => step === 'sandboxStart')?.[1];
  const reportKey = report?.cancelled ? 'cancelled' : report?.passed ? 'passed'
    : report?.packageMissing ? 'missing' : sandboxStarted === 'failed' ? 'startFailed'
      : sandboxStarted === 'passed' ? 'policyFailed' : 'unavailable';

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => { if (!saving && !testing && !deploying) setOpen(next); }}>
        {renderTrigger && (
          <DialogTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                aria-label={triggerAriaLabel}
                className={triggerClassName}
              />
            }
          >
            {triggerLabel ?? t('connection.sandbox.manage')}
          </DialogTrigger>
        )}
        <CompactDialogContent className="h-[min(640px,calc(100dvh-2rem))] max-w-lg" showCloseButton={false}>
          <CompactDialogHeader
            title={t('connection.sandbox.title')}
            description={t(headerDescriptionKey)}
          />
          <CompactDialogBody className="flex-1" aria-busy={loading || testing || deploying || trusting}>
            {loading && <p role="status" className="text-sm text-muted-foreground">{t('connection.sandbox.loading')}</p>}
            {loadFailed && <Alert variant="destructive"><AlertDescription>{t('connection.sandbox.loadFailed')}</AlertDescription></Alert>}
            {saved && <FieldGroup className="gap-3">
              <Field>
                <FieldLabel id={`${id}-mode-label`}>{t('connection.sandbox.mode')}</FieldLabel>
                <div
                  role="radiogroup"
                  aria-labelledby={`${id}-mode-label`}
                  className="grid grid-cols-1 gap-2"
                >
                  {SANDBOX_CARD_OPTIONS.map((option) => {
                    const selected = option.value === 'workspaceWrite'
                      ? isSandboxMode
                      : mode === option.value;
                    const badgeKey = option.value === 'workspaceWrite' && effectiveStrictL3
                      ? 'l3'
                      : option.badgeKey;
                    const badgeTone = badgeKey === 'noServerSetup' || badgeKey === 'guardedOps'
                      ? BADGE_TONES.emerald
                      : BADGE_TONES.sky;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={!ready}
                        data-sandbox-mode-option={option.value}
                        onClick={() => handleModeChange(option.value)}
                        className={cn(
                          'flex w-full flex-col gap-0.5 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          selected
                            ? 'border-primary bg-primary/5 text-foreground'
                            : 'border-border bg-card text-foreground hover:bg-muted/50',
                          !ready && 'pointer-events-none opacity-60',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1 text-xs font-medium">
                            {selected && (
                              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                            )}
                            <span className="truncate">{t(`connection.sandbox.mode.${option.value}`)}</span>
                          </span>
                          <Badge variant="secondary" size="sm" className={badgeTone}>
                            {t(`connection.sandbox.modeTag.${badgeKey}`)}
                          </Badge>
                        </div>
                        <span className="text-[11px] leading-snug text-muted-foreground">
                          {t(`connection.sandbox.modeDesc.${option.value}`)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </Field>

              {isGuardedOps && (
                <Alert variant="info" size="sm" role="note" data-testid="connection-sandbox-guarded-ops-note">
                  <InfoIcon aria-hidden="true" />
                  <AlertDescription>{t('connection.sandbox.guardedOpsNote')}</AlertDescription>
                </Alert>
              )}

              {(isClientReadOnly || isSandboxMode) && (
                <Field>
                  <FieldLabel htmlFor={`${id}-workspace`}>
                    {t(isClientReadOnly ? 'connection.sandbox.workspaceReadOnly' : 'connection.sandbox.workspace')}
                  </FieldLabel>
                  <Input
                    id={`${id}-workspace`}
                    aria-describedby={showWorkspaceError ? `${id}-workspace-hint ${id}-workspace-error` : `${id}-workspace-hint`}
                    aria-invalid={showWorkspaceError || undefined}
                    placeholder={defaultWorkspaceForMode(mode, effectiveStrictL3)}
                    value={workspace}
                    disabled={!ready}
                    autoComplete="off"
                    onChange={(event) => {
                      workspaceAutoFilled.current = false;
                      setWorkspace(event.target.value);
                      clearReport();
                    }}
                  />
                  {isClientReadOnly && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      <span className="text-[11px] text-muted-foreground">{t('connection.sandbox.quickPaths')}</span>
                      {CLIENT_READ_ONLY_PRESETS.map((preset) => (
                        <Button
                          key={preset}
                          type="button"
                          size="xs"
                          variant={selectedPath === preset ? 'secondary' : 'outline'}
                          disabled={!ready}
                          className="h-6 px-2 font-mono text-[11px]"
                          onClick={() => {
                            workspaceAutoFilled.current = false;
                            setWorkspace(preset);
                            clearReport();
                          }}
                        >
                          {preset}
                        </Button>
                      ))}
                    </div>
                  )}
                  <FieldDescription id={`${id}-workspace-hint`}>
                    {t(
                      isClientReadOnly
                        ? 'connection.sandbox.workspaceHintClientReadOnly'
                        : effectiveStrictL3
                          ? 'connection.sandbox.workspaceHint'
                          : 'connection.sandbox.workspaceHintLightweight',
                    )}
                  </FieldDescription>
                  {showWorkspaceError && (
                    <p id={`${id}-workspace-error`} role="alert" className="text-xs text-destructive">
                      {t(
                        isClientReadOnly
                          ? 'connection.sandbox.workspaceInvalidClientReadOnly'
                          : effectiveStrictL3
                            ? 'connection.sandbox.workspaceInvalid'
                            : 'connection.sandbox.workspaceInvalidLightweight',
                      )}
                    </p>
                  )}
                </Field>
              )}

              {isSandboxMode && !effectiveStrictL3 && (
                <div className="flex flex-col gap-2" data-testid="connection-sandbox-network-section">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">{t('connection.sandbox.networkLabel')}</span>
                    <div
                      role="radiogroup"
                      aria-label={t('connection.sandbox.networkLabel')}
                      className="inline-flex rounded-md border border-border bg-muted/40 p-0.5"
                    >
                      {(['blocked', 'allowlist'] as const).map((option) => {
                        const active = networkMode === option;
                        return (
                          <button
                            key={option}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            disabled={!ready}
                            data-sandbox-network-option={option}
                            onClick={() => setNetworkMode(option)}
                            className={cn(
                              'rounded px-2.5 py-1 text-xs font-medium transition-colors',
                              active
                                ? 'bg-background text-foreground shadow-xs'
                                : 'text-muted-foreground hover:text-foreground',
                            )}
                          >
                            {t(option === 'blocked' ? 'connection.sandbox.networkBlocked' : 'connection.sandbox.networkAllowlist')}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {networkMode === 'allowlist' && (
                    <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
                      <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                        <span>{t('connection.sandbox.networkIncludeDev')}</span>
                        <Checkbox
                          checked={includeDevRegistries}
                          disabled={!ready}
                          onCheckedChange={(checked) => setIncludeDevRegistries(checked === true)}
                        />
                      </label>
                      <div className="flex flex-col gap-1">
                        <Input
                          id={`${id}-custom-domains`}
                          aria-label={t('connection.sandbox.networkAllowlist')}
                          aria-invalid={Boolean(networkDomainError) || undefined}
                          placeholder={t('connection.sandbox.networkCustomPlaceholder')}
                          value={customDomainsText}
                          disabled={!ready}
                          autoComplete="off"
                          className="font-mono text-xs"
                          onChange={(event) => setCustomDomainsText(event.target.value)}
                        />
                        <p className="text-[11px] text-muted-foreground">
                          {t('connection.sandbox.networkCustomHint')}
                        </p>
                        {networkDomainError && (
                          <p role="alert" className="text-xs text-destructive">
                            {t('connection.sandbox.networkCustomInvalid', { domain: networkDomainError })}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {isSandboxMode && (
                <details
                  open={advancedOpen || Boolean(report) || Boolean(deployResult)}
                  onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
                  className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs"
                  data-testid="connection-sandbox-advanced"
                >
                  <summary className="cursor-pointer select-none font-medium text-muted-foreground hover:text-foreground">
                    {t('connection.sandbox.advancedSummary')}
                  </summary>
                  <div className="mt-2.5 flex flex-col gap-2.5">
                    <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                      <Checkbox
                        data-testid="connection-sandbox-strict-l3"
                        checked={effectiveStrictL3}
                        disabled={!ready}
                        onCheckedChange={(checked) => handleStrictL3Toggle(checked === true)}
                      />
                      <span className="leading-snug">{t('connection.sandbox.strictL3Label')}</span>
                    </label>
                    {effectiveStrictL3 && !report && !testing && !deploying && (
                      <Alert variant="info" size="sm" role="note" data-testid="connection-sandbox-l3-guide">
                        <InfoIcon aria-hidden="true" />
                        <AlertDescription>{t('connection.sandbox.l3SetupGuide')}</AlertDescription>
                      </Alert>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!ready || !valid}
                        onClick={() => void test()}
                      >
                        {t('connection.sandbox.test')}
                      </Button>
                    </div>
                  </div>
                </details>
              )}
            </FieldGroup>}

            {testing && <p role="status" className="text-sm text-muted-foreground">{t('connection.sandbox.testing')}</p>}
            {deploying && <p role="status" className="text-sm text-muted-foreground">{t('connection.sandbox.deploying')}</p>}
            {testError && <Alert variant="destructive"><AlertDescription>{t('connection.sandbox.testFailed')}</AlertDescription></Alert>}
            {deployResult && (
              <Alert variant={deployResult.succeeded ? 'default' : 'destructive'} data-testid="connection-sandbox-deploy-result">
                <AlertDescription className="flex flex-col gap-2">
                  <p>
                    {t(
                      deployResult.cancelled
                        ? 'connection.sandbox.deployCancelled'
                        : deployResult.succeeded
                          ? 'connection.sandbox.deploySuccess'
                          : deployResult.rootRequired
                            ? 'connection.sandbox.deployRootRequired'
                            : deployResult.exitCode === 0
                              ? 'connection.sandbox.deployFinishedCheckSteps'
                              : 'connection.sandbox.deployFailed',
                    )}
                  </p>
                  {deployResult.output.trim().length > 0 && (
                    <details className="rounded border bg-muted/40 p-2">
                      <summary className="cursor-pointer text-xs font-medium text-foreground">
                        {t('connection.sandbox.deployOutputSummary')}
                      </summary>
                      <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-foreground">
                        {deployResult.output}
                      </pre>
                    </details>
                  )}
                </AlertDescription>
              </Alert>
            )}
            {report && <>
              <Alert variant={report.passed || report.cancelled ? 'default' : 'destructive'}>
                <AlertTitle>{t(`connection.sandbox.report.${reportKey}`)}</AlertTitle>
                {report.packageMissing && <AlertDescription className="flex flex-col gap-2">
                  {report.installCommand ? <>
                    <p>{t('connection.sandbox.installHint')}</p>
                    <code className="break-all">{report.installCommand}</code>
                    <CopyButton key={report.installCommand} text={report.installCommand} variant="outline" size="sm" className="self-start"
                      label={t('connection.sandbox.copyInstall')} errorLabel={t('connection.sandbox.copyFailed')} />
                  </> : <p>{t('connection.sandbox.unknownDistro')}</p>}
                </AlertDescription>}
                {report.deployScript && (
                  <AlertDescription className="mt-2 flex flex-col gap-2">
                    <p>{t('connection.sandbox.deployScriptHint')}</p>
                    <details className="rounded border bg-muted/40 p-2">
                      <summary className="cursor-pointer text-xs font-medium text-foreground">
                        {t('connection.sandbox.deployScriptSummary')}
                      </summary>
                      <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-foreground">
                        {report.deployScript}
                      </pre>
                    </details>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="default"
                        size="sm"
                        className="gap-1"
                        disabled={!ready || !effectiveStrictL3 || !valid}
                        data-testid="connection-sandbox-deploy-now"
                        onClick={() => setDeployConfirmOpen(true)}
                      >
                        <RocketIcon aria-hidden="true" className="size-3.5" />
                        <span>{t('connection.sandbox.deployNow')}</span>
                      </Button>
                      <CopyButton
                        key={report.deployScript}
                        text={report.deployScript}
                        variant="outline"
                        size="sm"
                        label={t('connection.sandbox.copyDeployScript')}
                        errorLabel={t('connection.sandbox.copyFailed')}
                      />
                      {profile && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="gap-1"
                          onClick={() => {
                            setOpen(false);
                            void connect(profile);
                          }}
                        >
                          <TerminalIcon aria-hidden="true" className="size-3.5" />
                          <span>{t('connection.sandbox.openTerminal')}</span>
                        </Button>
                      )}
                    </div>
                  </AlertDescription>
                )}
              </Alert>
              <ol className="flex flex-col gap-2">
                {report.ssh.steps.map((step) => <PreflightStepRow key={step.id} step={step} trustDisabled={!ready} onTrust={(host, port, fingerprint) => void trust(host, port, fingerprint)} />)}
                {report.steps.map(([step, status]) => <li key={step} className="flex flex-wrap items-center gap-2 text-sm">
                  {t(`connection.sandbox.step.${step}`)}
                  {step === 'executorProtocol' && report.protocolVersion != null && <code>v{report.protocolVersion}</code>}
                  <Badge
                    variant={status === 'failed' ? 'destructive' : 'secondary'}
                    className={status === 'passed'
                      ? BADGE_TONES.emerald
                      : status === 'warning'
                        ? BADGE_TONES.amber
                        : status === 'failed'
                          ? undefined
                          : BADGE_TONES.neutral}
                  >
                    {t(`connection.preflight.status.${status}`)}
                  </Badge>
                </li>)}
              </ol>
            </>}
          </CompactDialogBody>
          <CompactDialogFooter className="justify-between">
            <div>
              {mode !== 'off' && !testing && !deploying && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!ready}
                  className="px-2 text-muted-foreground hover:text-foreground"
                  data-testid="connection-sandbox-disable-btn"
                  onClick={() => handleModeChange('off')}
                >
                  {t('connection.sandbox.disableProtection')}
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {testing || deploying ? <Button variant="outline" size="sm" onClick={() => {
                const op = activeTest.current ?? activeDeploy.current;
                if (op) void invokeCancelConnectionPreflight(op).catch(() => {});
              }}>{t('common.cancel')}</Button> : <>
                <Button variant="outline" size="sm" disabled={saving} onClick={() => setOpen(false)}>{t('common.close')}</Button>
                {isClientReadOnly && (
                  <Button variant="outline" size="sm" disabled={!ready || !valid} onClick={() => void test()}>
                    {t('connection.sandbox.testClientReadOnly')}
                  </Button>
                )}
                <Button size="sm" disabled={!ready || !valid} onClick={() => void save()}>{t('common.save')}</Button>
              </>}
            </div>
          </CompactDialogFooter>
        </CompactDialogContent>
      </Dialog>
      <ConfirmationDialog
        open={deployConfirmOpen}
        onOpenChange={setDeployConfirmOpen}
        title={t('connection.sandbox.deployConfirmTitle')}
        description={t('connection.sandbox.deployConfirmDescription')}
        confirmLabel={t('connection.sandbox.deployConfirmAction')}
        confirmVariant="warning"
        onConfirm={() => {
          setDeployConfirmOpen(false);
          void deploy();
        }}
      />
    </>
  );
}
