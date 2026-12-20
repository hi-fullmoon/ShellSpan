import { useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  BanIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleDashedIcon,
  InfoIcon,
  LoaderCircleIcon,
  XCircleIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { CompactDialogBody, CompactDialogContent, CompactDialogFooter, CompactDialogHeader } from '@/components/ui/compact-dialog';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { CopyButton, CopyFeedbackLabel } from '@/components/ui/copy-button';
import { Dialog, DialogTrigger } from '@/components/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useConnectSession } from '@/hooks/useConnectSession';
import { useCopyFeedback } from '@/hooks/useCopyFeedback';
import { useI18n } from '@/hooks/useI18n';
import { writeClipboardText } from '@/lib/clipboard';
import {
  invokeCancelConnectionPreflight,
  invokeCreateProfileSandboxWorkspace,
  invokeDeployProfileSandbox,
  invokeGetProfileSandbox,
  invokeSaveProfileSandbox,
  invokeStageProfileSandboxDeployScript,
  invokeTestProfileSandbox,
  invokeTrustHost,
} from '@/lib/ipc/tauri';
import { createOperationId } from '@/lib/operation-id';
import { cn } from '@/lib/utils';
import { useProfileStore } from '@/stores/profileStore';
import type {
  ConnectionPreflightStepStatus,
  ProfileSandbox,
  RemoteSandboxNetworkMode,
  SandboxDeployResult,
  SandboxMode,
  SandboxPolicy,
  SandboxTestResult,
} from '@/types';

const SSH_STEP_LABEL_KEYS = {
  dns: 'connection.preflight.step.dns',
  tcp: 'connection.preflight.step.tcp',
  jumpHostKey: 'connection.preflight.step.jumpHostKey',
  jumpAuthentication: 'connection.preflight.step.jumpAuthentication',
  jumpTunnel: 'connection.preflight.step.jumpTunnel',
  hostKey: 'connection.preflight.step.hostKey',
  authentication: 'connection.preflight.step.authentication',
} as const;

function CompactStepIcon({ status }: { status: ConnectionPreflightStepStatus }) {
  if (status === 'passed') {
    return <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
  }
  if (status === 'warning') {
    return <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />;
  }
  if (status === 'failed') {
    return <XCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />;
  }
  return <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
}

function compactStatusBadgeClass(status: ConnectionPreflightStepStatus): string | undefined {
  if (status === 'passed') return BADGE_TONES.emerald;
  if (status === 'warning') return BADGE_TONES.amber;
  if (status === 'failed') return undefined;
  return BADGE_TONES.neutral;
}

function TextCopyButton({ text, label, errorLabel, size = 'sm' }: {
  readonly text: string;
  readonly label: string;
  readonly errorLabel: string;
  readonly size?: React.ComponentProps<typeof Button>['size'];
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopyFeedback(errorLabel);
  const activeLabel = copied ? t('common.copied') : label;
  return (
    <Button
      type="button"
      variant="outline"
      size={size}
      aria-label={activeLabel}
      onClick={() => { void copy(text); }}
    >
      <CopyFeedbackLabel copied={copied} label={label} className="text-center" />
    </Button>
  );
}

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

function initialWorkspaceForMode(mode: Mode, strictL3: boolean): string {
  if (mode === 'workspaceWrite' && !strictL3) return '';
  return defaultWorkspaceForMode(mode, strictL3);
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
  const [stagingScript, setStagingScript] = useState(false);
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [createWorkspaceConfirmOpen, setCreateWorkspaceConfirmOpen] = useState(false);
  const [trusting, setTrusting] = useState(false);
  const [report, setReport] = useState<SandboxTestResult>();
  const [testError, setTestError] = useState(false);

  const activeTest = useRef<string | null>(null);
  const activeDeploy = useRef<string | null>(null);
  const activeStageScript = useRef<string | null>(null);
  const stageScriptCancelled = useRef(false);
  const activeCreateWorkspace = useRef<string | null>(null);
  const createWorkspaceCancelled = useRef(false);
  const activeTrust = useRef<symbol | null>(null);
  const reportAnchorRef = useRef<HTMLDivElement | null>(null);
  const workspaceInputRef = useRef<HTMLInputElement | null>(null);
  const focusReportOnConfirmClose = useRef(false);
  const workspaceAutoFilled = useRef(false);
  const id = useId();

  const selectedPath = workspace.trim();
  const isClientReadOnly = mode === 'clientReadOnly';
  const isGuardedOps = mode === 'guardedOps';
  const isSandboxMode = mode === 'workspaceWrite' || mode === 'readOnly';
  const effectiveStrictL3 = mode === 'readOnly' || (mode === 'workspaceWrite' && strictL3);
  const sshUsername = (saved?.username ?? profile?.username ?? '').trim();
  const isRootAccount = sshUsername.toLowerCase() === 'root';
  const safeNonRootUsername = !isRootAccount && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(sshUsername)
    ? sshUsername
    : null;
  const suggestedLightweightHome = safeNonRootUsername
    ? `/home/${safeNonRootUsername}`
    : isRootAccount
      ? '/root'
      : null;
  const lightweightPresets = suggestedLightweightHome
    ? [suggestedLightweightHome, `${suggestedLightweightHome}/workspace`]
    : [];
  const l3BlockedByRoot = effectiveStrictL3 && isRootAccount;

  const parsedDomains = parseCommaSeparatedDomains(customDomainsText);
  const networkDomainError = isSandboxMode && !effectiveStrictL3 && networkMode === 'allowlist'
    ? parsedDomains.invalidDomain
    : null;
  const networkAllowlistEmpty = isSandboxMode
    && !effectiveStrictL3
    && networkMode === 'allowlist'
    && !includeDevRegistries
    && parsedDomains.domains.length === 0
    && !networkDomainError;

  const workspaceValid = mode === 'off' || isGuardedOps
    ? true
    : isClientReadOnly
      ? isSafeAbsoluteRemotePath(selectedPath)
      : effectiveStrictL3
        ? isStrictL3Workspace(selectedPath)
        : isSafeAbsoluteRemotePath(selectedPath) && selectedPath !== '/';

  const valid = workspaceValid && !networkDomainError && !networkAllowlistEmpty && !l3BlockedByRoot;
  const workspaceEmpty = mode !== 'off' && !isGuardedOps && selectedPath.length === 0;
  const showWorkspaceError = mode !== 'off' && !isGuardedOps && selectedPath.length > 0 && !workspaceValid;
  const runningAsyncOp = testing || deploying || stagingScript || creatingWorkspace;
  const busy = saving || loading || runningAsyncOp || trusting;
  const ready = Boolean(saved) && !busy;
  const reportFailed = Boolean(report && !report.passed && !report.cancelled);
  const canSave = ready && valid && !reportFailed;
  const saveDisabledHint = reportFailed
    ? t('connection.sandbox.saveBlockedByFailedTest')
    : workspaceEmpty
      ? t('connection.sandbox.workspaceRequiredHint')
      : undefined;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    setSaved(undefined);
    setReport(undefined);
    setDeployResult(undefined);
    setDeployConfirmOpen(false);
    setCreateWorkspaceConfirmOpen(false);
    setLoadFailed(false);
    setTestError(false);
    setTesting(false);
    setDeploying(false);
    setStagingScript(false);
    setCreatingWorkspace(false);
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
      const stageOp = activeStageScript.current;
      activeStageScript.current = null;
      if (stageOp) {
        stageScriptCancelled.current = true;
        void invokeCancelConnectionPreflight(stageOp).catch(() => {});
      }
      const createOp = activeCreateWorkspace.current;
      activeCreateWorkspace.current = null;
      if (createOp) void invokeCancelConnectionPreflight(createOp).catch(() => {});
    };
  }, [open, profileId]);

  useEffect(() => {
    if (!testing && !deploying && !stagingScript && !creatingWorkspace && !deployResult && !report && !testError) return;
    const scrollToReport = () => {
      const target = reportAnchorRef.current;
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const rafId = window.requestAnimationFrame(scrollToReport);
      return () => window.cancelAnimationFrame(rafId);
    }
    scrollToReport();
  }, [testing, deploying, stagingScript, creatingWorkspace, deployResult, report, testError]);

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
      return { mode: 'guardedOps', workspace: '' };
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
      const nextWorkspace = initialWorkspaceForMode(nextMode, nextStrict);
      setWorkspace(nextWorkspace);
      workspaceAutoFilled.current = nextWorkspace.length > 0;
      if (nextWorkspace === '' && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => workspaceInputRef.current?.focus());
      }
    }
  };

  const focusWorkspaceInput = (selectText = false) => {
    const focusInput = () => {
      const input = workspaceInputRef.current;
      if (!input) return;
      if (typeof input.scrollIntoView === 'function') {
        input.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      input.focus();
      if (selectText && typeof input.select === 'function') {
        input.select();
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(focusInput);
    } else {
      focusInput();
    }
  };

  const handleStrictL3Toggle = (checked: boolean) => {
    setStrictL3(checked);
    if (!checked && mode === 'readOnly') {
      setMode('workspaceWrite');
    }
    clearReport();
    if (!checked && isStrictL3Workspace(workspace.trim())) {
      if (suggestedLightweightHome) {
        setWorkspace(suggestedLightweightHome);
        workspaceAutoFilled.current = true;
      } else if (workspaceAutoFilled.current) {
        setWorkspace('');
        workspaceAutoFilled.current = false;
      }
      focusWorkspaceInput();
      return;
    }
    if (workspace.trim() === '' || workspaceAutoFilled.current) {
      const nextWorkspace = initialWorkspaceForMode('workspaceWrite', checked);
      setWorkspace(nextWorkspace);
      workspaceAutoFilled.current = nextWorkspace.length > 0;
    }
  };

  const switchToSuggestedMode = (nextMode: 'clientReadOnly' | 'guardedOps') => {
    setMode(nextMode);
    setStrictL3(false);
    clearReport();
    const nextWorkspace = initialWorkspaceForMode(nextMode, false);
    setWorkspace(nextWorkspace);
    workspaceAutoFilled.current = nextWorkspace.length > 0;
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

  async function createWorkspace() {
    const policy = buildPolicy();
    if (!saved || !ready || activeCreateWorkspace.current || !policy || effectiveStrictL3 || !isSandboxMode || !valid) return;
    const operation = createOperationId('sandbox-workspace');
    activeCreateWorkspace.current = operation;
    createWorkspaceCancelled.current = false;
    setCreatingWorkspace(true);
    setTestError(false);
    try {
      const result = await invokeCreateProfileSandboxWorkspace(
        profileId,
        saved.binding,
        policy,
        operation,
      );
      if (activeCreateWorkspace.current !== operation) return;
      setReport(result);
      if (result.passed) {
        toast.success(t('connection.sandbox.workspaceCreated'));
      }
    } catch (error) {
      if (activeCreateWorkspace.current === operation && !createWorkspaceCancelled.current) {
        toast.error(t(String(error).includes('SANDBOX_POLICY_CHANGED') ? 'connection.sandbox.changed' : 'connection.sandbox.createWorkspaceFailed'));
      }
    } finally {
      if (activeCreateWorkspace.current === operation) {
        activeCreateWorkspace.current = null;
        createWorkspaceCancelled.current = false;
        setCreatingWorkspace(false);
      }
    }
  }

  async function copyAndOpenTerminal(
    text: string,
    successKey: 'connection.sandbox.copiedInstallOpeningTerminal',
  ) {
    if (!profile) return;
    try {
      await writeClipboardText(text);
    } catch {
      toast.error(t('connection.sandbox.copyFailed'));
      return;
    }
    toast.success(t(successKey));
    setOpen(false);
    void connect(profile);
  }

  async function stageScriptAndOpenTerminal() {
    const policy = buildPolicy();
    if (!profile || !saved || !ready || activeStageScript.current || !policy || !effectiveStrictL3 || !valid) return;
    const operation = createOperationId('sandbox-stage-script');
    activeStageScript.current = operation;
    stageScriptCancelled.current = false;
    setStagingScript(true);
    try {
      const staged = await invokeStageProfileSandboxDeployScript(
        profileId,
        saved.binding,
        policy,
        operation,
      );
      if (activeStageScript.current !== operation) return;
      let copied = true;
      try {
        await writeClipboardText(staged.command);
      } catch {
        copied = false;
      }
      if (copied) {
        if (staged.fallbackCommand) {
          toast.success(
            t('connection.sandbox.stagedScriptOpeningTerminalWithFallback', {
              path: staged.remotePath,
              command: staged.command,
              fallback: staged.fallbackCommand,
            }),
            { duration: 12000 },
          );
        } else {
          toast.success(
            t('connection.sandbox.stagedScriptOpeningTerminal', {
              path: staged.remotePath,
              command: staged.command,
            }),
          );
        }
      } else if (staged.fallbackCommand) {
        toast.info(
          t('connection.sandbox.stagedScriptCopyFailedOpeningTerminalWithFallback', {
            path: staged.remotePath,
            command: staged.command,
            fallback: staged.fallbackCommand,
          }),
          { duration: 12000 },
        );
      } else {
        toast.info(
          t('connection.sandbox.stagedScriptCopyFailedOpeningTerminal', {
            path: staged.remotePath,
            command: staged.command,
          }),
        );
      }
      activeStageScript.current = null;
      stageScriptCancelled.current = false;
      setStagingScript(false);
      setOpen(false);
      void connect(profile);
    } catch (error) {
      if (activeStageScript.current === operation && !stageScriptCancelled.current) {
        toast.error(t(String(error).includes('SANDBOX_POLICY_CHANGED')
          ? 'connection.sandbox.changed'
          : 'connection.sandbox.stageScriptFailed'));
      }
    } finally {
      if (activeStageScript.current === operation) {
        activeStageScript.current = null;
        stageScriptCancelled.current = false;
        setStagingScript(false);
      }
    }
  }

  async function save() {
    if (!saved || !canSave || activeTrust.current) return;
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

  const sandboxStarted = report?.steps.find(([step]) => step === 'sandboxStart')?.[1];
  const workspaceReadFailed = report?.steps.some(
    ([step, status]) => step === 'workspaceRead' && status === 'failed',
  );
  const workspaceWriteFailed = report?.steps.some(
    ([step, status]) => step === 'workspaceWrite' && status === 'failed',
  );
  const workspaceWriteOnlyFailed = Boolean(
    mode !== 'readOnly' && !workspaceReadFailed && workspaceWriteFailed,
  );
  const workspaceFailed = Boolean(
    workspaceReadFailed || (mode !== 'readOnly' && workspaceWriteFailed),
  );
  const reportKey = report?.cancelled ? 'cancelled' : report?.passed ? 'passed'
    : report?.packageMissing ? 'missing' : sandboxStarted === 'failed' ? 'startFailed'
      : workspaceWriteOnlyFailed ? 'workspaceNotWritable'
        : workspaceFailed ? 'workspaceUnavailable'
          : sandboxStarted === 'passed' ? 'policyFailed' : 'unavailable';

  return (
    <>
      <Dialog open={open} disablePointerDismissal onOpenChange={(next) => { if (!saving && !runningAsyncOp && !trusting) setOpen(next); }}>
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
        <CompactDialogContent className="max-h-[min(640px,calc(100dvh-2rem))] max-w-lg" showCloseButton={false}>
          <CompactDialogHeader
            title={t('connection.sandbox.title')}
            description={t('connection.sandbox.description')}
          />
          <CompactDialogBody className="flex-1" aria-busy={loading || runningAsyncOp || trusting}>
            {loading && <p role="status" className="text-sm text-muted-foreground">{t('connection.sandbox.loading')}</p>}
            {loadFailed && <Alert variant="destructiveSubtle" size="sm"><AlertDescription>{t('connection.sandbox.loadFailed')}</AlertDescription></Alert>}
            {saved && <FieldGroup className="gap-3.5">
              <Field className="gap-1.5">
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
                    const modeLabelKey = option.value === 'workspaceWrite' && mode === 'readOnly'
                      ? 'connection.sandbox.mode.readOnly' as const
                      : (`connection.sandbox.mode.${option.value}` as const);
                    const modeDescKey = option.value === 'workspaceWrite'
                      ? mode === 'readOnly'
                        ? 'connection.sandbox.modeDesc.readOnly' as const
                        : effectiveStrictL3
                          ? 'connection.sandbox.modeDesc.workspaceWriteL3' as const
                          : 'connection.sandbox.modeDesc.workspaceWrite' as const
                      : (`connection.sandbox.modeDesc.${option.value}` as const);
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
                            {selected ? (
                              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                            ) : (
                              <span
                                aria-hidden="true"
                                className="size-3.5 shrink-0 rounded-full border border-muted-foreground/40"
                              />
                            )}
                            <span className="truncate">{t(modeLabelKey)}</span>
                          </span>
                          <Badge variant="secondary" size="sm" className={badgeTone}>
                            {t(`connection.sandbox.modeTag.${badgeKey}`)}
                          </Badge>
                        </div>
                        <span className="pl-4.5 text-[11px] leading-snug text-muted-foreground">
                          {t(modeDescKey)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </Field>

              {mode === 'off' && saved.policy !== null && (
                <p
                  role="note"
                  data-testid="connection-sandbox-pending-disable"
                  className="flex items-start gap-1 text-xs leading-relaxed text-muted-foreground"
                >
                  <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                  <span>{t('connection.sandbox.pendingDisableHint')}</span>
                </p>
              )}

              {isGuardedOps && (
                <p
                  role="note"
                  data-testid="connection-sandbox-guarded-ops-note"
                  className="flex items-start gap-1 text-xs leading-relaxed text-muted-foreground"
                >
                  <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                  <span>{t('connection.sandbox.guardedOpsNote')}</span>
                </p>
              )}

              {(isClientReadOnly || isSandboxMode) && (
                <Field className="gap-1.5">
                  <div className="flex items-center gap-1">
                    <FieldLabel htmlFor={`${id}-workspace`}>
                      {t(isClientReadOnly ? 'connection.sandbox.workspaceReadOnly' : 'connection.sandbox.workspace')}
                    </FieldLabel>
                    <span aria-hidden="true" className="text-xs leading-none text-destructive">*</span>
                  </div>
                  <Input
                    ref={workspaceInputRef}
                    id={`${id}-workspace`}
                    required
                    aria-describedby={showWorkspaceError ? `${id}-workspace-hint ${id}-workspace-error` : `${id}-workspace-hint`}
                    aria-invalid={showWorkspaceError || undefined}
                    className="h-8 font-mono text-xs"
                    placeholder={
                      isClientReadOnly
                        ? defaultWorkspaceForMode(mode, false)
                        : effectiveStrictL3
                          ? defaultWorkspaceForMode(mode, true)
                          : suggestedLightweightHome
                            ? t('connection.sandbox.workspacePlaceholderLightweightWithHome', {
                                path: `${suggestedLightweightHome}/project`,
                              })
                            : t('connection.sandbox.workspacePlaceholderLightweight')
                    }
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
                  {mode === 'workspaceWrite' && !effectiveStrictL3 && lightweightPresets.length > 0 && (
                    <div
                      className="flex flex-wrap items-center gap-1.5 pt-0.5"
                      data-testid="connection-sandbox-lightweight-presets"
                    >
                      <span className="text-[11px] text-muted-foreground">{t('connection.sandbox.quickPaths')}</span>
                      {lightweightPresets.map((preset) => (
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
                  {workspaceEmpty ? (
                    <p
                      id={`${id}-workspace-hint`}
                      data-testid="connection-sandbox-workspace-required"
                      className="flex items-start gap-1 text-xs leading-normal text-amber-700 dark:text-amber-400"
                    >
                      <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                      <span>{t('connection.sandbox.workspaceRequiredHint')}</span>
                    </p>
                  ) : (
                    <FieldDescription id={`${id}-workspace-hint`}>
                      {t(
                        isClientReadOnly
                          ? 'connection.sandbox.workspaceHintClientReadOnly'
                          : effectiveStrictL3
                            ? 'connection.sandbox.workspaceHint'
                            : 'connection.sandbox.workspaceHintLightweight',
                      )}
                    </FieldDescription>
                  )}
                  {showWorkspaceError && (
                    <div className="flex flex-col gap-1.5">
                      <p id={`${id}-workspace-error`} role="alert" className="text-xs text-destructive">
                        {t(
                          isClientReadOnly
                            ? 'connection.sandbox.workspaceInvalidClientReadOnly'
                            : effectiveStrictL3
                              ? 'connection.sandbox.workspaceInvalid'
                              : 'connection.sandbox.workspaceInvalidLightweight',
                        )}
                      </p>
                      {effectiveStrictL3 && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={!ready}
                          className="self-start"
                          data-testid="connection-sandbox-use-default-l3-workspace"
                          onClick={() => {
                            setWorkspace(DEFAULT_STRICT_L3_WORKSPACE);
                            workspaceAutoFilled.current = true;
                            clearReport();
                          }}
                        >
                          {t('connection.sandbox.useDefaultL3Workspace')}
                        </Button>
                      )}
                    </div>
                  )}
                </Field>
              )}

              {isSandboxMode && (
                <Field className="gap-1.5" data-testid="connection-sandbox-network-section">
                  <div className="flex items-center justify-between gap-2">
                    <FieldLabel id={`${id}-network-label`}>{t('connection.sandbox.networkLabel')}</FieldLabel>
                    {effectiveStrictL3 && (
                      <span
                        data-testid="connection-sandbox-network-locked-hint"
                        className="text-[11px] text-muted-foreground"
                      >
                        {t('connection.sandbox.networkLockedByL3')}
                      </span>
                    )}
                  </div>
                  <div
                    role="radiogroup"
                    aria-labelledby={`${id}-network-label`}
                    className="grid grid-cols-2 gap-2"
                  >
                    {(['blocked', 'allowlist'] as const).map((option) => {
                      const effectiveNetworkMode = effectiveStrictL3 ? 'blocked' : networkMode;
                      const active = effectiveNetworkMode === option;
                      const optionDisabled = !ready || effectiveStrictL3;
                      return (
                        <button
                          key={option}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={optionDisabled}
                          data-sandbox-network-option={option}
                          onClick={() => {
                            setNetworkMode(option);
                            clearReport();
                          }}
                          className={cn(
                            'flex h-8 w-full items-center gap-1 rounded-lg border px-3 text-left text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
                            active
                              ? 'border-primary bg-primary/5 text-foreground'
                              : 'border-border bg-card text-foreground hover:bg-muted/50',
                            optionDisabled && 'pointer-events-none opacity-60',
                          )}
                        >
                          {active ? (
                            <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-primary" />
                          ) : (
                            <span
                              aria-hidden="true"
                              className="size-3.5 shrink-0 rounded-full border border-muted-foreground/40"
                            />
                          )}
                          <span className="truncate">
                            {t(option === 'blocked' ? 'connection.sandbox.networkBlocked' : 'connection.sandbox.networkAllowlist')}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  {!effectiveStrictL3 && networkMode === 'allowlist' && (
                    <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-3">
                      <label className="flex cursor-pointer items-center justify-between gap-2 text-xs text-foreground">
                        <span>{t('connection.sandbox.networkIncludeDev')}</span>
                        <Checkbox
                          checked={includeDevRegistries}
                          disabled={!ready}
                          onCheckedChange={(checked) => {
                            setIncludeDevRegistries(checked === true);
                            clearReport();
                          }}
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
                          className="h-8 font-mono text-xs"
                          onChange={(event) => {
                            setCustomDomainsText(event.target.value);
                            clearReport();
                          }}
                        />
                        <p className="text-[11px] text-muted-foreground">
                          {t('connection.sandbox.networkCustomHint')}
                        </p>
                        {networkDomainError && (
                          <p role="alert" className="text-xs text-destructive">
                            {t('connection.sandbox.networkCustomInvalid', { domain: networkDomainError })}
                          </p>
                        )}
                        {networkAllowlistEmpty && (
                          <p
                            role="alert"
                            data-testid="connection-sandbox-network-empty-error"
                            className="text-xs text-destructive"
                          >
                            {t('connection.sandbox.networkAllowlistEmpty')}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </Field>
              )}

              {isSandboxMode && (
                <details
                  open={advancedOpen}
                  onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
                  className="group rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs"
                  data-testid="connection-sandbox-advanced"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none font-medium text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <span className="flex min-w-0 items-center gap-1">
                      <ChevronRightIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
                      />
                      <span className="truncate">{t('connection.sandbox.advancedSummary')}</span>
                    </span>
                    {isRootAccount && !effectiveStrictL3 && (
                      <Badge variant="secondary" size="sm" className={BADGE_TONES.neutral}>
                        {t('connection.sandbox.strictL3NonRootOnlyTag')}
                      </Badge>
                    )}
                  </summary>
                  <div className="mt-2.5 flex flex-col gap-2.5">
                    <label
                      className={cn(
                        'flex items-start gap-2 text-xs text-foreground',
                        isRootAccount && !effectiveStrictL3 ? 'cursor-not-allowed opacity-70' : 'cursor-pointer',
                      )}
                    >
                      <Checkbox
                        data-testid="connection-sandbox-strict-l3"
                        checked={effectiveStrictL3}
                        disabled={!ready || (isRootAccount && !effectiveStrictL3)}
                        onCheckedChange={(checked) => handleStrictL3Toggle(checked === true)}
                      />
                      <span className="leading-snug">{t('connection.sandbox.strictL3Label')}</span>
                    </label>
                    {isRootAccount && !effectiveStrictL3 && (
                      <p
                        role="note"
                        data-testid="connection-sandbox-l3-root-note"
                        className="flex items-start gap-1 text-[11px] leading-relaxed text-muted-foreground"
                      >
                        <InfoIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                        <span>{t('connection.sandbox.strictL3RootDisabledHint')}</span>
                      </p>
                    )}
                    {l3BlockedByRoot && (
                      <Alert variant="warning" size="sm" role="alert" data-testid="connection-sandbox-l3-root-warning">
                        <AlertTriangleIcon aria-hidden="true" />
                        <AlertDescription className="flex flex-col gap-2">
                          <span>{t('connection.sandbox.strictL3RootBlockedHint')}</span>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={!ready}
                              data-testid="connection-sandbox-switch-lightweight-root"
                              onClick={() => handleStrictL3Toggle(false)}
                            >
                              {t('connection.sandbox.switchToLightweight')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={!ready}
                              data-testid="connection-sandbox-switch-guarded-root"
                              onClick={() => switchToSuggestedMode('guardedOps')}
                            >
                              {t('connection.sandbox.switchToGuardedOps')}
                            </Button>
                          </div>
                        </AlertDescription>
                      </Alert>
                    )}
                    {effectiveStrictL3 && !l3BlockedByRoot && !report && !testing && !deploying && (
                      <p
                        role="note"
                        data-testid="connection-sandbox-l3-guide"
                        className="text-[11px] leading-relaxed text-muted-foreground"
                      >
                        {t('connection.sandbox.l3SetupGuide')}
                      </p>
                    )}
                  </div>
                </details>
              )}
            </FieldGroup>}

            <div
              ref={reportAnchorRef}
              tabIndex={-1}
              data-testid="connection-sandbox-report-anchor"
              className="flex flex-col gap-3 scroll-mt-3 outline-none empty:hidden"
            >
              {testing && (
                <div
                  role="status"
                  className="flex items-center gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
                >
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary" />
                  <span>{t('connection.sandbox.testing')}</span>
                </div>
              )}
              {deploying && (
                <div
                  role="status"
                  className="flex items-center gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
                >
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary" />
                  <span>{t('connection.sandbox.deploying')}</span>
                </div>
              )}
              {stagingScript && (
                <div
                  role="status"
                  className="flex items-center gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
                >
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary" />
                  <span>{t('connection.sandbox.stagingScript')}</span>
                </div>
              )}
              {creatingWorkspace && (
                <div
                  role="status"
                  className="flex items-center gap-1 rounded-lg border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground"
                >
                  <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-spin text-primary" />
                  <span>{t('connection.sandbox.creatingWorkspace')}</span>
                </div>
              )}
              {testError && <Alert variant="destructiveSubtle" size="sm"><AlertDescription>{t('connection.sandbox.testFailed')}</AlertDescription></Alert>}
            {deployResult && (() => {
              const isFinishedCheckSteps =
                !deployResult.cancelled
                && !deployResult.succeeded
                && !deployResult.rootRequired
                && deployResult.exitCode === 0;
              const deployMessageKey = deployResult.cancelled
                ? 'connection.sandbox.deployCancelled'
                : deployResult.succeeded
                  ? 'connection.sandbox.deploySuccess'
                  : deployResult.rootRequired
                    ? 'connection.sandbox.deployRootRequired'
                    : isFinishedCheckSteps
                      ? 'connection.sandbox.deployFinishedCheckSteps'
                      : 'connection.sandbox.deployFailed';
              const deployVariant = deployResult.cancelled || deployResult.succeeded
                ? 'default'
                : isFinishedCheckSteps
                  ? 'warning'
                  : 'destructiveSubtle';
              const deployOutput = deployResult.output.trimEnd();

              return (
                <Alert
                  variant={deployVariant}
                  size="sm"
                  data-testid="connection-sandbox-deploy-result"
                  className={cn(
                    'min-w-0 gap-0 overflow-hidden p-0',
                    deployResult.succeeded && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
                    deployResult.cancelled && 'bg-muted/40 text-muted-foreground',
                  )}
                >
                  <div className="flex min-w-0 items-start gap-1 px-3 py-2.5">
                    {deployResult.succeeded ? (
                      <CheckCircle2Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    ) : deployResult.cancelled ? (
                      <BanIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    ) : isFinishedCheckSteps ? (
                      <AlertTriangleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    ) : (
                      <XCircleIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    )}
                    <AlertDescription
                      className={cn(
                        'min-w-0 flex-1 leading-4.5',
                        deployResult.succeeded || deployResult.cancelled || isFinishedCheckSteps
                          ? 'text-current'
                          : 'text-foreground',
                      )}
                    >
                      <span>{t(deployMessageKey)}</span>
                      {deployResult.rootRequired && (profile || report?.deployScript) && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {profile && report?.deployScript ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={!ready || !effectiveStrictL3 || !valid}
                              data-testid="connection-sandbox-deploy-open-terminal"
                              onClick={() => {
                                void stageScriptAndOpenTerminal();
                              }}
                            >
                              {t('connection.sandbox.stageScriptAndOpenTerminal')}
                            </Button>
                          ) : profile ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              disabled={!ready}
                              data-testid="connection-sandbox-deploy-open-terminal"
                              onClick={() => {
                                setOpen(false);
                                void connect(profile);
                              }}
                            >
                              {t('connection.sandbox.openTerminal')}
                            </Button>
                          ) : null}
                          {report?.deployScript && (
                            <TextCopyButton
                              key={`alert-${report.deployScript}`}
                              text={report.deployScript}
                              size="xs"
                              label={t('connection.sandbox.copyDeployScript')}
                              errorLabel={t('connection.sandbox.copyFailed')}
                            />
                          )}
                        </div>
                      )}
                    </AlertDescription>
                  </div>
                  {!deployResult.rootRequired && deployOutput.trim().length > 0 && (
                    <details className="group min-w-0 border-t border-border/60 bg-card text-foreground">
                      <summary className="flex cursor-pointer list-none items-center gap-1 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors select-none hover:bg-muted/30 hover:text-foreground [&::-webkit-details-marker]:hidden">
                        <ChevronRightIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
                        />
                        <span className="truncate">{t('connection.sandbox.deployOutputSummary')}</span>
                      </summary>
                      <pre className="max-h-40 min-w-0 overflow-auto border-t border-border/60 bg-muted/30 font-mono text-[11px] leading-4 whitespace-pre text-foreground">
                        <code className="block w-max min-w-full px-3 py-2">{deployOutput}</code>
                      </pre>
                    </details>
                  )}
                </Alert>
              );
            })()}
            {report && (() => {
              const sshSteps = report.ssh.steps;
              const sshPassedCount = sshSteps.filter((step) => step.status === 'passed').length;
              const sshAllPassed = sshSteps.length > 0 && sshPassedCount === sshSteps.length;
              const sandboxPassedCount = report.steps.filter(([, status]) => status === 'passed').length;
              const totalSteps = sshSteps.length + report.steps.length;
              const totalPassed = sshPassedCount + sandboxPassedCount;
              const startFailureReason = sandboxStarted === 'failed' && !report.cancelled
                ? (report.failureReason ?? 'sandboxLaunchFailed')
                : null;
              const isUnfixableByDeployScript =
                startFailureReason === 'userNamespaceUnavailable'
                || startFailureReason === 'rootAccountUnsupported';
              const isManualHostPrereq =
                startFailureReason === 'rootfsIncomplete'
                || startFailureReason === 'workspaceNotDedicatedMount'
                || startFailureReason === 'workspaceMountOptionsInvalid';
              const showDeployScriptSection = Boolean(
                report.deployScript && !isUnfixableByDeployScript,
              );
              const showWorkspaceRemediation = Boolean(
                isSandboxMode && !effectiveStrictL3 && workspaceFailed && !report.cancelled,
              );
              const showStartFailureRemediation = Boolean(
                isSandboxMode && sandboxStarted === 'failed' && !report.cancelled && !report.packageMissing,
              );
              const hasRemediation = Boolean(
                startFailureReason
                || report.packageMissing
                || showDeployScriptSection
                || showWorkspaceRemediation
                || showStartFailureRemediation,
              );

              return (
                <div
                  className="overflow-hidden rounded-lg border border-border bg-card"
                  data-testid="connection-sandbox-report"
                >
                  {/* Unified status summary header */}
                  <div
                    role="status"
                    className={cn(
                      'flex items-center justify-between gap-2 px-3 py-2.5 text-xs font-medium',
                      report.passed
                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                        : report.cancelled
                          ? 'bg-muted/50 text-muted-foreground'
                          : 'bg-destructive/10 text-destructive',
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      {report.passed ? (
                        <CheckCircle2Icon aria-hidden="true" className="size-4 shrink-0" />
                      ) : report.cancelled ? (
                        <BanIcon aria-hidden="true" className="size-4 shrink-0" />
                      ) : (
                        <XCircleIcon aria-hidden="true" className="size-4 shrink-0" />
                      )}
                      <span className="truncate">{t(`connection.sandbox.report.${reportKey}`)}</span>
                    </span>
                    {totalSteps > 0 && (
                      <Badge
                        variant={report.passed ? 'secondary' : report.cancelled ? 'secondary' : 'destructive'}
                        size="sm"
                        className={cn(
                          'shrink-0 tabular-nums',
                          report.passed ? BADGE_TONES.emerald : report.cancelled ? BADGE_TONES.neutral : undefined,
                        )}
                      >
                        {t('connection.sandbox.reportProgress', { passed: totalPassed, total: totalSteps })}
                      </Badge>
                    )}
                  </div>

                  {/* Primary diagnosis & remediation surfaced above detailed steps */}
                  {hasRemediation && (
                    <div className="flex flex-col gap-2.5 border-t border-border bg-muted/20 p-3 text-xs">
                      {startFailureReason && (
                        <p
                          data-testid="connection-sandbox-failure-reason"
                          className="leading-relaxed font-medium text-foreground"
                        >
                          {t(`connection.sandbox.failureReason.${startFailureReason}`)}
                        </p>
                      )}
                      {report.packageMissing && (
                        <div className="flex flex-col gap-2">
                          {report.installCommand ? (
                            <>
                              <p className="text-muted-foreground">{t('connection.sandbox.installHint')}</p>
                              <code className="rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-[11px] break-all text-foreground">
                                {report.installCommand}
                              </code>
                              <div className="flex flex-wrap items-center gap-2">
                                <CopyButton
                                  key={report.installCommand}
                                  text={report.installCommand}
                                  variant="outline"
                                  size="sm"
                                  label={t('connection.sandbox.copyInstall')}
                                  errorLabel={t('connection.sandbox.copyFailed')}
                                />
                                {profile && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={!ready}
                                    data-testid="connection-sandbox-install-open-terminal"
                                    onClick={() => {
                                      void copyAndOpenTerminal(
                                        report.installCommand!,
                                        'connection.sandbox.copiedInstallOpeningTerminal',
                                      );
                                    }}
                                  >
                                    {t('connection.sandbox.copyInstallAndOpenTerminal')}
                                  </Button>
                                )}
                              </div>
                            </>
                          ) : (
                            <p className="text-muted-foreground">{t('connection.sandbox.unknownDistro')}</p>
                          )}
                        </div>
                      )}
                      {showWorkspaceRemediation && (
                        <div className="flex flex-col gap-2" data-testid="connection-sandbox-workspace-remediation">
                          <p className="text-muted-foreground">
                            {workspaceWriteOnlyFailed
                              ? (
                                  safeNonRootUsername
                                    ? t('connection.sandbox.workspaceNotWritableHintWithUser', {
                                        workspace: selectedPath,
                                        username: safeNonRootUsername,
                                      })
                                    : t('connection.sandbox.workspaceNotWritableHint', {
                                        workspace: selectedPath,
                                      })
                                )
                              : t('connection.sandbox.workspaceMissingHint')}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            {workspaceReadFailed && (
                              <Button
                                type="button"
                                variant="default"
                                size="sm"
                                disabled={!ready || !valid}
                                data-testid="connection-sandbox-create-workspace"
                                onClick={() => setCreateWorkspaceConfirmOpen(true)}
                              >
                                {t('connection.sandbox.createWorkspaceNow')}
                              </Button>
                            )}
                            {workspaceWriteOnlyFailed && suggestedLightweightHome && selectedPath !== suggestedLightweightHome && (
                              <Button
                                type="button"
                                variant="default"
                                size="sm"
                                disabled={!ready}
                                data-testid="connection-sandbox-use-home-workspace"
                                onClick={() => {
                                  setWorkspace(suggestedLightweightHome);
                                  workspaceAutoFilled.current = false;
                                  clearReport();
                                  focusWorkspaceInput();
                                }}
                              >
                                {t('connection.sandbox.useHomeWorkspace', { path: suggestedLightweightHome })}
                              </Button>
                            )}
                            {workspaceWriteOnlyFailed && (
                              <Button
                                type="button"
                                variant={suggestedLightweightHome && selectedPath !== suggestedLightweightHome ? 'outline' : 'default'}
                                size="sm"
                                disabled={!ready}
                                data-testid="connection-sandbox-edit-workspace"
                                onClick={() => focusWorkspaceInput(true)}
                              >
                                {t('connection.sandbox.editWorkspacePath')}
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={!ready}
                              data-testid="connection-sandbox-switch-readonly"
                              onClick={() => switchToSuggestedMode('clientReadOnly')}
                            >
                              {t('connection.sandbox.switchToClientReadOnly')}
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={!ready}
                              data-testid="connection-sandbox-switch-guarded"
                              onClick={() => switchToSuggestedMode('guardedOps')}
                            >
                              {t('connection.sandbox.switchToGuardedOps')}
                            </Button>
                          </div>
                        </div>
                      )}
                      {showStartFailureRemediation && (
                        <div className="flex flex-col gap-2" data-testid="connection-sandbox-start-remediation">
                          <p className="text-muted-foreground">
                            {t(
                              effectiveStrictL3
                                ? 'connection.sandbox.l3StartFailedRemediationHint'
                                : 'connection.sandbox.lightweightStartFailedRemediationHint',
                            )}
                          </p>
                          <div className="flex flex-wrap items-center gap-2">
                            {effectiveStrictL3 ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!ready}
                                data-testid="connection-sandbox-switch-lightweight-remediation"
                                onClick={() => handleStrictL3Toggle(false)}
                              >
                                {t('connection.sandbox.switchToLightweight')}
                              </Button>
                            ) : (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!ready}
                                data-testid="connection-sandbox-switch-readonly-remediation"
                                onClick={() => switchToSuggestedMode('clientReadOnly')}
                              >
                                {t('connection.sandbox.switchToClientReadOnly')}
                              </Button>
                            )}
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={!ready}
                              data-testid="connection-sandbox-switch-guarded-remediation"
                              onClick={() => switchToSuggestedMode('guardedOps')}
                            >
                              {t('connection.sandbox.switchToGuardedOps')}
                            </Button>
                          </div>
                        </div>
                      )}
                      {showDeployScriptSection && report.deployScript && (() => {
                        const executorAndBwrapReady = report.steps.some(
                          ([step, status]) => step === 'executorProtocol' && status === 'passed',
                        ) && report.steps.some(
                          ([step, status]) => step === 'bubblewrap' && status === 'passed',
                        );
                        const manualPrereqOnly = executorAndBwrapReady && isManualHostPrereq;
                        const deployScript = report.deployScript;
                        return (
                          <div className="flex flex-col gap-2" data-testid="connection-sandbox-deploy-section">
                            <p className="text-muted-foreground">
                              {t(
                                manualPrereqOnly
                                  ? 'connection.sandbox.deployScriptHintManualPrereq'
                                  : executorAndBwrapReady
                                    ? 'connection.sandbox.deployScriptHintInstalled'
                                    : 'connection.sandbox.deployScriptHint',
                              )}
                            </p>
                            <details className="group overflow-hidden rounded-md border border-border bg-background">
                              <summary className="flex cursor-pointer list-none items-center gap-1 p-2 text-xs font-medium text-foreground transition-colors select-none hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
                                <ChevronRightIcon
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
                                />
                                <span className="truncate">{t('connection.sandbox.deployScriptSummary')}</span>
                              </summary>
                              <pre className="max-h-44 overflow-auto px-2 pb-2 whitespace-pre-wrap break-all font-mono text-[11px] leading-4 text-foreground">
                                {deployScript}
                              </pre>
                            </details>
                            {!deployResult?.rootRequired && (
                              <div className="flex flex-wrap items-center gap-2">
                                {!manualPrereqOnly && (
                                  <Button
                                    type="button"
                                    variant={executorAndBwrapReady && startFailureReason !== 'executorOutdated' ? 'outline' : 'default'}
                                    size="sm"
                                    disabled={!ready || !effectiveStrictL3 || !valid}
                                    data-testid="connection-sandbox-deploy-now"
                                    onClick={() => setDeployConfirmOpen(true)}
                                  >
                                    {t(
                                      executorAndBwrapReady
                                        ? 'connection.sandbox.redeployNow'
                                        : 'connection.sandbox.deployNow',
                                    )}
                                  </Button>
                                )}
                                {profile && (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    disabled={!ready || !effectiveStrictL3 || !valid}
                                    data-testid="connection-sandbox-script-open-terminal"
                                    onClick={() => {
                                      void stageScriptAndOpenTerminal();
                                    }}
                                  >
                                    {t('connection.sandbox.stageScriptAndOpenTerminal')}
                                  </Button>
                                )}
                                <TextCopyButton
                                  key={deployScript}
                                  text={deployScript}
                                  label={t('connection.sandbox.copyDeployScript')}
                                  errorLabel={t('connection.sandbox.copyFailed')}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  )}

                  {/* Unified compact step checklist */}
                  {(sshSteps.length > 0 || report.steps.length > 0) && (
                    <div className="divide-y divide-border/60 border-t border-border">
                      {sshAllPassed ? (
                        <details className="group">
                          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs transition-colors hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
                            <span className="flex min-w-0 items-center gap-1 text-foreground">
                              <CheckCircle2Icon aria-hidden="true" className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                              <span className="truncate">
                                {t('connection.sandbox.reportSshSummary', {
                                  passed: sshPassedCount,
                                  total: sshSteps.length,
                                })}
                              </span>
                              <ChevronRightIcon
                                aria-hidden="true"
                                className="size-3 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
                              />
                            </span>
                            <Badge variant="secondary" size="sm" className={BADGE_TONES.emerald}>
                              {t('connection.preflight.status.passed')}
                            </Badge>
                          </summary>
                          <ol className="divide-y divide-border/40 border-t border-border/50 bg-muted/20">
                            {sshSteps.map((step) => (
                              <li key={step.id} className="flex items-center justify-between gap-2 px-3 py-1.5 pl-7 text-[11px] text-muted-foreground">
                                <span className="flex min-w-0 items-center gap-1">
                                  <span className="shrink-0 font-medium text-foreground/80">
                                    {t(SSH_STEP_LABEL_KEYS[step.id])}
                                  </span>
                                  {step.host && (
                                    <span className="truncate font-mono opacity-80">
                                      {step.host}:{step.port}
                                    </span>
                                  )}
                                </span>
                                <Badge variant="secondary" size="sm" className={compactStatusBadgeClass(step.status)}>
                                  {t(`connection.preflight.status.${step.status}`)}
                                </Badge>
                              </li>
                            ))}
                          </ol>
                        </details>
                      ) : (
                        sshSteps.map((step) => {
                          const canTrust = step.trustable && step.host && step.port !== undefined;
                          return (
                            <div
                              key={step.id}
                              className={cn(
                                'flex flex-col gap-1.5 px-3 py-2 text-xs',
                                step.status === 'failed' && 'bg-destructive/5',
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="flex min-w-0 items-center gap-1 font-medium text-foreground">
                                  <CompactStepIcon status={step.status} />
                                  <span className="truncate">{t(SSH_STEP_LABEL_KEYS[step.id])}</span>
                                </span>
                                <Badge
                                  variant={step.status === 'failed' ? 'destructive' : 'secondary'}
                                  size="sm"
                                  className={compactStatusBadgeClass(step.status)}
                                >
                                  {t(`connection.preflight.status.${step.status}`)}
                                </Badge>
                              </div>
                              {step.detail && (
                                <p className="pl-4.5 text-[11px] text-muted-foreground">{step.detail}</p>
                              )}
                              {step.fingerprint && (
                                <p className="break-all pl-4.5 font-mono text-[11px] text-muted-foreground">
                                  {step.fingerprint}
                                </p>
                              )}
                              {canTrust && (
                                <div className="pl-4.5 pt-0.5">
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    disabled={!ready}
                                    onClick={() => void trust(step.host!, step.port!, step.fingerprint)}
                                  >
                                    {t('connection.preflight.trust')}
                                  </Button>
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}

                      {report.steps.map(([step, status]) => (
                        <div
                          key={step}
                          className={cn(
                            'flex flex-col gap-1 px-3 py-2 text-xs',
                            status === 'failed' && 'bg-destructive/5',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1 text-foreground">
                              <CompactStepIcon status={status} />
                              <span className="truncate">{t(`connection.sandbox.step.${step}`)}</span>
                              {step === 'executorProtocol' && report.protocolVersion != null && (
                                <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                                  v{report.protocolVersion}
                                </code>
                              )}
                            </span>
                            <Badge
                              variant={status === 'failed' ? 'destructive' : 'secondary'}
                              size="sm"
                              className={compactStatusBadgeClass(status)}
                            >
                              {t(`connection.preflight.status.${status}`)}
                            </Badge>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}
            </div>
          </CompactDialogBody>
          <CompactDialogFooter className="flex-row items-center justify-between sm:justify-between">
            <div>
              {mode !== 'off' && !runningAsyncOp && (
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
              {runningAsyncOp ? <Button variant="outline" size="sm" onClick={() => {
                if (activeStageScript.current) stageScriptCancelled.current = true;
                if (activeCreateWorkspace.current) createWorkspaceCancelled.current = true;
                const op = activeTest.current ?? activeDeploy.current ?? activeStageScript.current ?? activeCreateWorkspace.current;
                if (op) void invokeCancelConnectionPreflight(op).catch(() => {});
              }}>{t('common.cancel')}</Button> : <>
                <Button variant="outline" size="sm" disabled={saving || trusting} onClick={() => setOpen(false)}>{t('common.close')}</Button>
                {(isClientReadOnly || isSandboxMode) && (
                  <Tooltip disabled={!workspaceEmpty}>
                    <TooltipTrigger render={<span className="inline-flex" tabIndex={workspaceEmpty ? 0 : undefined} />}>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!ready || !valid}
                        data-testid="connection-sandbox-test-btn"
                        onClick={() => void test()}
                      >
                        {t(
                          report
                            ? 'connection.sandbox.retest'
                            : isClientReadOnly
                              ? 'connection.sandbox.testClientReadOnly'
                              : 'connection.sandbox.test',
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent role="tooltip">{t('connection.sandbox.workspaceRequiredHint')}</TooltipContent>
                  </Tooltip>
                )}
                <Tooltip disabled={!saveDisabledHint}>
                  <TooltipTrigger render={<span className="inline-flex" tabIndex={saveDisabledHint ? 0 : undefined} />}>
                    <Button
                      size="sm"
                      disabled={!canSave}
                      onClick={() => void save()}
                    >
                      {t('common.save')}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent role="tooltip">{saveDisabledHint}</TooltipContent>
                </Tooltip>
              </>}
            </div>
          </CompactDialogFooter>
        </CompactDialogContent>
        <ConfirmationDialog
          open={deployConfirmOpen}
          onOpenChange={setDeployConfirmOpen}
          title={t('connection.sandbox.deployConfirmTitle')}
          description={t('connection.sandbox.deployConfirmDescription')}
          confirmLabel={t('connection.sandbox.deployConfirmAction')}
          confirmVariant="warning"
          finalFocus={() => {
            if (!focusReportOnConfirmClose.current) return true;
            focusReportOnConfirmClose.current = false;
            return reportAnchorRef.current ?? false;
          }}
          onConfirm={() => {
            focusReportOnConfirmClose.current = true;
            setDeployConfirmOpen(false);
            void deploy();
          }}
        />
        <ConfirmationDialog
          open={createWorkspaceConfirmOpen}
          onOpenChange={setCreateWorkspaceConfirmOpen}
          title={t('connection.sandbox.createWorkspaceConfirmTitle')}
          description={t('connection.sandbox.createWorkspaceConfirmDescription', { workspace: selectedPath })}
          confirmLabel={t('connection.sandbox.createWorkspaceConfirmAction')}
          confirmVariant="warning"
          finalFocus={() => {
            if (!focusReportOnConfirmClose.current) return true;
            focusReportOnConfirmClose.current = false;
            return reportAnchorRef.current ?? false;
          }}
          onConfirm={() => {
            focusReportOnConfirmClose.current = true;
            setCreateWorkspaceConfirmOpen(false);
            void createWorkspace();
          }}
        />
      </Dialog>
    </>
  );
}
