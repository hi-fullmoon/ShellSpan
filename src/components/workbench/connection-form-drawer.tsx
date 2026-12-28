import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  EyeIcon,
  EyeOffIcon,
  FolderOpenIcon,
  KeyRound,
  Network,
  Server,
  TagsIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { useKeychainStore } from '@/stores/keychainStore';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerFooter } from '@/components/ui/drawer';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { FieldDescription, FieldGroup } from '@/components/ui/field';
import { FormRow } from './shared';
import { ConnectionAgentSecurityPanel } from './connection-agent-security-panel';
import {
  buildRemoteConnectionRequest,
  invokeCancelConnectionPreflight,
  invokeDeployRemoteHelper,
  invokeGetRemoteHelperStatus,
  invokeGetSystemOpenSshStatus,
  invokePickPrivateKeyFile,
  invokePreflightConnection,
  invokeReadTextFile,
  invokeTrustHost,
  invokeUninstallRemoteHelper,
} from '@/lib/ipc/tauri';
import { createLogger } from '@/lib/logger';
import { createOperationId } from '@/lib/operation-id';
import type {
  AuthMethod,
  ConnectionPreflightRequest,
  ConnectionPreflightResult,
  ConnectionProfile,
  JumpHostConfig,
  RemoteHelperMode,
  RemoteHelperStatus,
  SshTransportMode,
  SystemOpenSshStatus,
} from '@/types';
import { ConnectionPreflightDialog } from './connection-preflight-dialog';
import { useAppStore } from '@/stores/appStore';
import { useTerminalStore } from '@/stores/terminalStore';

const logger = createLogger('connectionForm');

interface JumpHostFormState extends JumpHostConfig {
  privateKeyPath: string;
}

export type ConnectionFormInitialValues = Partial<
  Pick<FormState, 'name' | 'host' | 'port' | 'username' | 'group' | 'tags' | 'notes' | 'agentNotes'>
>;

export type ConnectionFormDrawerTab = 'general' | 'agentSecurity';

export interface ConnectionFormDrawerProps {
  open: boolean;
  onClose: () => void;
  onAfterClose?: () => void;
  onSubmit: (profile: Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>) => void | Promise<void>;
  onConnect: (
    profile: Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>,
    connectionAttemptId?: string,
  ) => void | Promise<void>;
  initial?: ConnectionProfile;
  /** Partial secret-free pre-fill values (e.g. from known-hosts or Agent proposals). */
  initialValues?: ConnectionFormInitialValues;
  /** Initial tab when editing an existing connection profile. */
  initialTab?: ConnectionFormDrawerTab;
}

interface FormState {
  name: string;
  host: string;
  port: string;
  username: string;
  transportMode: SshTransportMode;
  opensshAlias: string;
  remoteHelperMode: RemoteHelperMode;
  persistentSession: boolean;
  authMethod: AuthMethod;
  password: string;
  keychainKeyId: string;
  privateKeyPath: string;
  passphrase: string;
  group: string;
  tags: string;
  favorite: boolean;
  notes: string;
  agentNotes: string;
  useJumpHost: boolean;
  jumpHost: JumpHostFormState;
}

const EMPTY_FORM: FormState = {
  name: '',
  host: '',
  port: '22',
  username: '',
  transportMode: 'builtin',
  opensshAlias: '',
  remoteHelperMode: 'off',
  persistentSession: false,
  authMethod: 'password',
  password: '',
  keychainKeyId: '',
  privateKeyPath: '',
  passphrase: '',
  group: '',
  tags: '',
  favorite: false,
  notes: '',
  agentNotes: '',
  useJumpHost: false,
  jumpHost: {
    host: '',
    port: 22,
    username: '',
    authMethod: 'password',
    password: '',
    keychainKeyId: '',
    privateKeyPath: '',
    passphrase: '',
  },
};

function profileToForm(profile: ConnectionProfile): FormState {
  return {
    name: profile.name,
    host: profile.host,
    port: String(profile.port),
    username: profile.username,
    transportMode: profile.transportMode ?? 'builtin',
    opensshAlias: profile.opensshAlias ?? '',
    remoteHelperMode: profile.remoteHelperMode ?? 'off',
    persistentSession: Boolean(profile.persistentSession),
    authMethod: profile.authMethod,
    password: profile.password ?? '',
    keychainKeyId: profile.keychainKeyId ?? '',
    privateKeyPath: '',
    passphrase: profile.passphrase ?? '',
    group: profile.group ?? '',
    tags: (profile.tags ?? []).join(', '),
    favorite: Boolean(profile.favorite),
    notes: profile.notes ?? '',
    agentNotes: profile.agentNotes ?? '',
    useJumpHost: !!profile.jumpHost,
    jumpHost: profile.jumpHost ? { ...profile.jumpHost, privateKeyPath: '' } : EMPTY_FORM.jumpHost,
  };
}

const SENSITIVE_AGENT_NOTES_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|(?:\bsk-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|bearer)\s*[:=]\s*\S+)/i;

function looksLikeSensitiveAgentNotes(value: string): boolean {
  return value.trim().length > 0 && SENSITIVE_AGENT_NOTES_PATTERN.test(value);
}

function keyLabelFromPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return 'Imported key';
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || 'Imported key';
}

function hasConnectionBindingChanges(form: FormState, saved: FormState): boolean {
  if (
    form.host.trim() !== saved.host.trim()
    || form.port.trim() !== saved.port.trim()
    || form.username.trim() !== saved.username.trim()
    || form.transportMode !== saved.transportMode
    || form.opensshAlias.trim() !== saved.opensshAlias.trim()
    || form.authMethod !== saved.authMethod
    || form.password !== saved.password
    || form.keychainKeyId.trim() !== saved.keychainKeyId.trim()
    || form.privateKeyPath.trim() !== ''
    || form.passphrase !== saved.passphrase
    || form.useJumpHost !== saved.useJumpHost
  ) {
    return true;
  }
  if (!form.useJumpHost) return false;
  return (
    form.jumpHost.host.trim() !== saved.jumpHost.host.trim()
    || Number(form.jumpHost.port) !== Number(saved.jumpHost.port)
    || form.jumpHost.username.trim() !== saved.jumpHost.username.trim()
    || form.jumpHost.authMethod !== saved.jumpHost.authMethod
    || (form.jumpHost.password ?? '') !== (saved.jumpHost.password ?? '')
    || (form.jumpHost.keychainKeyId ?? '').trim() !== (saved.jumpHost.keychainKeyId ?? '').trim()
    || (form.jumpHost.privateKeyPath ?? '').trim() !== ''
    || (form.jumpHost.passphrase ?? '') !== (saved.jumpHost.passphrase ?? '')
  );
}

export const ConnectionFormDrawer: React.FC<ConnectionFormDrawerProps> = ({
  open,
  onClose,
  onAfterClose,
  onSubmit,
  onConnect,
  initial,
  initialValues,
  initialTab = 'general',
}) => {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const { keys, initialized, hydrate, addKey } = useKeychainStore();
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [savedFormSnapshot, setSavedFormSnapshot] = useState<FormState | null>(null);
  const [activeTab, setActiveTab] = useState<ConnectionFormDrawerTab>('general');
  const [securityRefreshKey, setSecurityRefreshKey] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [preflightOpen, setPreflightOpen] = useState(false);
  const [preflightChecking, setPreflightChecking] = useState(false);
  const [preflightOperationId, setPreflightOperationId] = useState<string>();
  const [preflightResult, setPreflightResult] = useState<ConnectionPreflightResult>();
  const [preflightError, setPreflightError] = useState<string>();
  const [systemOpenSshStatus, setSystemOpenSshStatus] = useState<SystemOpenSshStatus | null>(null);
  const [remoteHelperStatus, setRemoteHelperStatus] = useState<RemoteHelperStatus | null>(null);
  const [remoteHelperBusy, setRemoteHelperBusy] = useState<'check' | 'deploy' | 'uninstall' | null>(null);
  const [remoteHelperConfirmOpen, setRemoteHelperConfirmOpen] = useState(false);
  const [remoteHelperConfirmAction, setRemoteHelperConfirmAction] = useState<'deploy' | 'uninstall'>('deploy');
  const submissionInFlightRef = useRef(false);
  const preflightOperationIdRef = useRef<string | undefined>(undefined);
  const preflightRunRef = useRef(0);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      if (initial) {
        const nextForm = profileToForm(initial);
        setForm(nextForm);
        setSavedFormSnapshot(nextForm);
        setActiveTab(initialTab);
      } else if (initialValues) {
        setForm({ ...EMPTY_FORM, ...initialValues });
        setSavedFormSnapshot(null);
        setActiveTab('general');
      } else {
        setForm(EMPTY_FORM);
        setSavedFormSnapshot(null);
        setActiveTab('general');
      }
      setErrors({});
      setPreflightOpen(false);
      setPreflightChecking(false);
      setPreflightOperationId(undefined);
      setPreflightResult(undefined);
      setPreflightError(undefined);
      setRemoteHelperStatus(null);
      setRemoteHelperBusy(null);
      setRemoteHelperConfirmOpen(false);
      preflightOperationIdRef.current = undefined;
      preflightRunRef.current += 1;
    }
  }, [initial, initialTab, initialValues, open]);

  useEffect(() => {
    if (!open || form.transportMode !== 'systemOpenSsh') return undefined;
    let active = true;
    invokeGetSystemOpenSshStatus()
      .then((status) => {
        if (active) setSystemOpenSshStatus(status);
      })
      .catch(() => {
        if (active) setSystemOpenSshStatus(null);
      });
    return () => {
      active = false;
    };
  }, [form.transportMode, open]);

  const clearClosedFormState = useCallback(() => {
    setForm((prev) => (prev === EMPTY_FORM ? prev : EMPTY_FORM));
    setSavedFormSnapshot((prev) => (prev === null ? prev : null));
    setErrors((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    onAfterClose?.();
  }, [onAfterClose]);

  const hasPendingClosedCleanup = !open && (
    form !== EMPTY_FORM
    || savedFormSnapshot !== null
    || Object.keys(errors).length > 0
    || initial !== undefined
    || initialValues !== undefined
  );

  useEffect(() => {
    if (!hasPendingClosedCleanup) return undefined;
    const timer = window.setTimeout(clearClosedFormState, 300);
    return () => window.clearTimeout(timer);
  }, [clearClosedFormState, hasPendingClosedCleanup]);

  useEffect(() => {
    if (open && !initialized) {
      void hydrate();
    }
  }, [open, initialized, hydrate]);

  const updateField = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm((prev) => ({ ...prev, [key]: value }));
    if (errors[key]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };

  const updateJumpHost = <K extends keyof JumpHostFormState>(key: K, value: JumpHostFormState[K]): void => {
    setForm((prev) => ({
      ...prev,
      jumpHost: { ...prev.jumpHost, [key]: value },
    }));
  };

  const pickPrivateKey = async (target: 'main' | 'jump' = 'main'): Promise<void> => {
    const path = await invokePickPrivateKeyFile();
    if (!path) return;
    if (target === 'main') {
      setForm((prev) => ({
        ...prev,
        privateKeyPath: path,
      }));
    } else {
      setForm((prev) => ({
        ...prev,
        jumpHost: {
          ...prev.jumpHost,
          privateKeyPath: path,
        },
      }));
    }
  };

  const keyFileKeys = useMemo(() => keys.filter((k) => k.kind === 'keyFile'), [keys]);

  const validate = (): boolean => {
    const nextErrors: Record<string, string> = {};
    if (!form.name.trim()) {
      nextErrors.name = t('connection.form.validation.nameRequired');
    }
    const isSystemOpenSsh = form.transportMode === 'systemOpenSsh';
    const trimmedAlias = form.opensshAlias.trim();
    if (isSystemOpenSsh && trimmedAlias) {
      if (
        trimmedAlias.startsWith('-')
        || /[\s*?![\u0000-\u001f\u007f]/.test(trimmedAlias)
      ) {
        nextErrors.opensshAlias = t('connection.form.validation.opensshAliasInvalid');
      }
    }

    if (!form.host.trim() && !(isSystemOpenSsh && trimmedAlias)) {
      nextErrors.host = t('connection.form.validation.hostRequired');
    }
    if (!form.port.trim() || Number.isNaN(Number(form.port))) {
      nextErrors.port = t('connection.form.validation.portRequired');
    }
    if (!form.username.trim() && !(isSystemOpenSsh && trimmedAlias)) {
      nextErrors.username = t('connection.form.validation.usernameRequired');
    }

    if (!isSystemOpenSsh) {
      if (form.authMethod === 'password') {
        if (!form.password.trim()) {
          nextErrors.password = t('connection.form.validation.passwordRequired');
        }
      } else if (form.authMethod === 'key') {
        const hasSelectedKey = form.keychainKeyId.trim() && keyFileKeys.some((k) => k.id === form.keychainKeyId.trim());
        if (!hasSelectedKey && !form.privateKeyPath.trim()) {
          nextErrors.keychainKeyId = form.keychainKeyId.trim()
            ? t('connection.form.validation.keyNotFound')
            : t('connection.form.validation.keyRequired');
        }
      }
    }

    if (form.useJumpHost && !(isSystemOpenSsh && trimmedAlias)) {
      if (!form.jumpHost.host.trim()) {
        nextErrors.jumpHostHost = t('connection.form.validation.jumpHostHostRequired');
      }
      if (!form.jumpHost.username.trim()) {
        nextErrors.jumpHostUsername = t('connection.form.validation.jumpHostUsernameRequired');
      }
      if (form.jumpHost.authMethod === 'password' && !form.jumpHost.password?.trim()) {
        nextErrors.jumpHostPassword = t('connection.form.validation.passwordRequired');
      }
      if (form.jumpHost.authMethod === 'key') {
        const hasJumpKey = form.jumpHost.keychainKeyId?.trim() && keyFileKeys.some((k) => k.id === form.jumpHost.keychainKeyId!.trim());
        if (!hasJumpKey && !form.jumpHost.privateKeyPath?.trim()) {
          nextErrors.jumpHostKeychainKeyId = form.jumpHost.keychainKeyId?.trim()
            ? t('connection.form.validation.keyNotFound')
            : t('connection.form.validation.keyRequired');
        }
      }
    }

    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      setActiveTab('general');
      const controlIds: Record<string, string> = {
        name: 'connection-name',
        opensshAlias: 'connection-openssh-alias',
        host: 'connection-host',
        port: 'connection-port',
        username: 'connection-username',
        password: 'connection-password',
        keychainKeyId: 'connection-keychain-key',
        jumpHostHost: 'jump-host',
        jumpHostUsername: 'jump-username',
        jumpHostPassword: 'jump-password',
        jumpHostKeychainKeyId: 'jump-keychain-key',
      };
      window.requestAnimationFrame(() => {
        document.getElementById(controlIds[firstError] ?? '')?.focus();
      });
    }
    return Object.keys(nextErrors).length === 0;
  };

  const resolveKeyFromPath = async (path: string, target: 'main' | 'jump'): Promise<string> => {
    const content = await invokeReadTextFile(path);
    const key = await addKey({
      label: keyLabelFromPath(path),
      kind: 'keyFile',
      privateKey: content,
    });
    // Link the imported key in the form so a retried submit reuses it
    // instead of importing a duplicate into the keychain.
    if (target === 'main') {
      setForm((prev) => ({ ...prev, privateKeyPath: '', keychainKeyId: key.id }));
    } else {
      setForm((prev) => ({
        ...prev,
        jumpHost: { ...prev.jumpHost, privateKeyPath: '', keychainKeyId: key.id },
      }));
    }
    return key.id;
  };

  const buildValues = async (): Promise<Omit<ConnectionProfile, 'id' | 'createdAt' | 'updatedAt'>> => {
    let keychainKeyId: string | undefined;
    if (form.authMethod === 'key') {
      if (form.privateKeyPath.trim()) {
        keychainKeyId = await resolveKeyFromPath(form.privateKeyPath.trim(), 'main');
      } else if (form.keychainKeyId.trim()) {
        const trimmedId = form.keychainKeyId.trim();
        if (keys.some((k) => k.kind === 'keyFile' && k.id === trimmedId)) {
          keychainKeyId = trimmedId;
        }
      }
    }

    const trimmedAlias = form.transportMode === 'systemOpenSsh'
      ? form.opensshAlias.trim() || undefined
      : undefined;
    let jumpHost: JumpHostConfig | undefined;
    if (form.useJumpHost && !trimmedAlias) {
      let jumpKeychainKeyId: string | undefined;
      if (form.jumpHost.authMethod === 'key') {
        if (form.jumpHost.privateKeyPath?.trim()) {
          jumpKeychainKeyId = await resolveKeyFromPath(form.jumpHost.privateKeyPath.trim(), 'jump');
        } else if (form.jumpHost.keychainKeyId?.trim()) {
          const trimmedJumpId = form.jumpHost.keychainKeyId.trim();
          if (keys.some((k) => k.kind === 'keyFile' && k.id === trimmedJumpId)) {
            jumpKeychainKeyId = trimmedJumpId;
          }
        }
      }
      const { privateKeyPath: _jumpPrivateKeyPath, ...jumpHostRest } = form.jumpHost;
      jumpHost = {
        ...jumpHostRest,
        password: form.jumpHost.authMethod === 'password' ? form.jumpHost.password?.trim() || undefined : undefined,
        keychainKeyId: form.jumpHost.authMethod === 'key' ? jumpKeychainKeyId : undefined,
        passphrase: form.jumpHost.authMethod === 'key' ? form.jumpHost.passphrase?.trim() || undefined : undefined,
      };
    }

    return {
      name: form.name.trim(),
      host: form.host.trim() || trimmedAlias || '',
      port: Number(form.port) || 22,
      username: form.username.trim(),
      transportMode: form.transportMode,
      ...(trimmedAlias ? { opensshAlias: trimmedAlias } : {}),
      remoteHelperMode: form.remoteHelperMode,
      ...(form.persistentSession ? { persistentSession: true } : {}),
      authMethod: form.transportMode === 'systemOpenSsh' ? 'auto' : form.authMethod,
      password:
        form.transportMode === 'systemOpenSsh'
          ? undefined
          : form.authMethod === 'password'
            ? form.password.trim() || undefined
            : form.authMethod === 'auto'
              ? initial?.password
              : undefined,
      keychainKeyId: form.transportMode === 'systemOpenSsh' ? undefined : keychainKeyId,
      passphrase: form.transportMode === 'systemOpenSsh'
        ? undefined
        : form.authMethod === 'key'
          ? form.passphrase.trim() || undefined
          : undefined,
      jumpHost,
      group: form.group.trim() || undefined,
      tags: [...new Set(form.tags.split(',').map((tag) => tag.trim()).filter(Boolean))],
      favorite: form.favorite,
      notes: form.notes.trim() || undefined,
      agentNotes: form.agentNotes.trim() || undefined,
      ...(initial?.syncSource ? { syncSource: initial.syncSource } : {}),
    };
  };

  const buildPreflightRequest = async (operationId: string): Promise<ConnectionPreflightRequest> => {
    const privateKeyData = form.authMethod === 'key' && form.privateKeyPath.trim()
      ? await invokeReadTextFile(form.privateKeyPath.trim())
      : undefined;
    const trimmedAlias = form.transportMode === 'systemOpenSsh'
      ? form.opensshAlias.trim() || undefined
      : undefined;
    let jumpHost: JumpHostConfig | undefined;
    if (form.useJumpHost && !trimmedAlias) {
      const jumpPrivateKeyData = form.jumpHost.authMethod === 'key' && form.jumpHost.privateKeyPath.trim()
        ? await invokeReadTextFile(form.jumpHost.privateKeyPath.trim())
        : undefined;
      jumpHost = {
        host: form.jumpHost.host.trim(),
        port: form.jumpHost.port,
        username: form.jumpHost.username.trim(),
        authMethod: form.jumpHost.authMethod,
        password: form.jumpHost.authMethod === 'password' ? form.jumpHost.password?.trim() || undefined : undefined,
        keychainKeyId: form.jumpHost.authMethod === 'key' && !jumpPrivateKeyData
          ? form.jumpHost.keychainKeyId?.trim() || undefined
          : undefined,
        privateKeyData: jumpPrivateKeyData,
        passphrase: form.jumpHost.authMethod === 'key' ? form.jumpHost.passphrase?.trim() || undefined : undefined,
      };
    }

    return {
      operationId,
      host: form.host.trim() || trimmedAlias || '',
      port: Number(form.port) || 22,
      username: form.username.trim(),
      transportMode: form.transportMode,
      ...(trimmedAlias ? { opensshAlias: trimmedAlias } : {}),
      remoteHelperMode: form.remoteHelperMode,
      ...(form.persistentSession ? { persistentSession: true } : {}),
      authMethod: form.transportMode === 'systemOpenSsh' ? 'auto' : form.authMethod,
      password: form.transportMode === 'systemOpenSsh'
        ? undefined
        : form.authMethod === 'password'
          ? form.password.trim() || undefined
          : undefined,
      keychainKeyId: form.transportMode === 'systemOpenSsh'
        ? undefined
        : form.authMethod === 'key' && !privateKeyData
          ? form.keychainKeyId.trim() || undefined
          : undefined,
      privateKeyData: form.transportMode === 'systemOpenSsh' ? undefined : privateKeyData,
      passphrase: form.transportMode === 'systemOpenSsh'
        ? undefined
        : form.authMethod === 'key'
          ? form.passphrase.trim() || undefined
          : undefined,
      ...(initial?.syncSource?.identityFiles?.length
        ? { identityFiles: [...initial.syncSource.identityFiles] }
        : {}),
      jumpHost,
    };
  };

  const executePreflight = async (preserveResult: boolean): Promise<void> => {
    const run = preflightRunRef.current + 1;
    preflightRunRef.current = run;
    const operationId = createOperationId('connection-preflight');
    preflightOperationIdRef.current = operationId;
    setPreflightOperationId(operationId);
    setPreflightOpen(true);
    setPreflightChecking(true);
    if (!preserveResult) {
      setPreflightResult(undefined);
    }
    setPreflightError(undefined);
    try {
      const request = await buildPreflightRequest(operationId);
      const result = await invokePreflightConnection(request);
      if (preflightRunRef.current === run) setPreflightResult(result);
    } catch (error) {
      logger.error(`connection preflight failed operation_id=${operationId}`, error);
      if (preflightRunRef.current === run) {
        setPreflightResult(undefined);
        setPreflightError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (preflightRunRef.current === run) {
        setPreflightChecking(false);
        preflightOperationIdRef.current = undefined;
      }
    }
  };

  const runPreflight = async (preserveResult = false): Promise<void> => {
    if (preflightChecking || !validate()) return;
    await executePreflight(preserveResult);
  };

  const cancelPreflight = (): void => {
    const operationId = preflightOperationIdRef.current;
    if (operationId) {
      void invokeCancelConnectionPreflight(operationId).catch((error) => {
        logger.error(`failed to cancel connection preflight operation_id=${operationId}`, error);
      });
    }
  };

  const closePreflight = (): void => {
    cancelPreflight();
    preflightRunRef.current += 1;
    preflightOperationIdRef.current = undefined;
    setPreflightChecking(false);
    setPreflightOpen(false);
  };

  const trustPreflightHost = async (
    host: string,
    port: number,
    fingerprint?: string,
  ): Promise<void> => {
    if (preflightChecking || !validate()) return;
    const run = preflightRunRef.current + 1;
    preflightRunRef.current = run;
    setPreflightChecking(true);
    setPreflightError(undefined);
    try {
      await invokeTrustHost(host, port, fingerprint ?? '');
      if (preflightRunRef.current !== run) return;
      await executePreflight(true);
    } catch (error) {
      logger.error(`failed to trust preflight host host=${host} port=${port}`, error);
      if (preflightRunRef.current === run) {
        setPreflightChecking(false);
        setPreflightError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const submit = async (
    action: ConnectionFormDrawerProps['onSubmit'] | ConnectionFormDrawerProps['onConnect'],
    connectAfterSave = false,
    keepOpen = false,
  ): Promise<void> => {
    if (submissionInFlightRef.current || !validate()) return;

    const connectionAttemptId = connectAfterSave
      ? useTerminalStore.getState().beginConnectionAttempt({
          title: form.name.trim() || form.host.trim(),
          host: form.host.trim(),
          port: Number(form.port),
          username: form.username.trim(),
          profileId: initial?.id,
        })
      : undefined;
    if (connectionAttemptId) {
      onClose();
      useAppStore.getState().setActiveSection('terminal');
    }
    submissionInFlightRef.current = true;
    setIsSubmitting(true);
    try {
      const values = await buildValues();
      if (connectionAttemptId) {
        await (action as ConnectionFormDrawerProps['onConnect'])(
          values,
          connectionAttemptId,
        );
      } else {
        await action(values);
      }
      if (!connectionAttemptId) {
        if (keepOpen) {
          const nextSnapshot: FormState = {
            ...form,
            host: values.host,
            port: String(values.port),
            username: values.username,
            authMethod: values.authMethod,
            password: values.password ?? '',
            keychainKeyId: values.keychainKeyId ?? '',
            privateKeyPath: '',
            passphrase: values.passphrase ?? '',
            useJumpHost: Boolean(values.jumpHost),
            jumpHost: values.jumpHost ? { ...values.jumpHost, privateKeyPath: '' } : EMPTY_FORM.jumpHost,
          };
          setForm(nextSnapshot);
          setSavedFormSnapshot(nextSnapshot);
          setSecurityRefreshKey((value) => value + 1);
        } else {
          onClose();
        }
      }
    } catch (error) {
      logger.error('failed to submit connection form', error);
      showError(t('connection.form.submitFailed'));
    } finally {
      if (connectionAttemptId) {
        useTerminalStore.getState().endConnectionAttempt(connectionAttemptId);
      }
      submissionInFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleSaveOnly = (): void => {
    void submit(onSubmit);
  };

  const handleSaveAndStay = (): void => {
    void submit(onSubmit, false, true);
  };

  const handleConnect = (): void => {
    void submit(onConnect, true);
  };

  const hasUnsavedConnectionChanges = useMemo(
    () => Boolean(initial && savedFormSnapshot && hasConnectionBindingChanges(form, savedFormSnapshot)),
    [form, initial, savedFormSnapshot],
  );
  const showingAgentSecurityTab = Boolean(initial && activeTab === 'agentSecurity');

  const handleHostBlur = (): void => {
    if (!initial && !form.name.trim() && form.host.trim()) {
      updateField('name', form.host.trim());
    }
  };

  const handleAuthMethodChange = (value: AuthMethod, target: 'main' | 'jump' = 'main'): void => {
    if (target === 'main') {
      setForm((prev) => ({
        ...prev,
        authMethod: value,
      }));
    } else {
      setForm((prev) => ({
        ...prev,
        jumpHost: {
          ...prev.jumpHost,
          authMethod: value,
        },
      }));
    }
  };

  return (
    <>
    <Drawer
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen && !open) clearClosedFormState();
      }}
    >
      <DrawerContent
        className="w-100 gap-0 p-0"
        initialFocus={initialTab === 'general' ? nameInputRef : undefined}
      >
        <DrawerHeader className={cn('shrink-0 pt-4 pr-12 pl-4', initial ? 'pb-3' : 'border-b border-app-border pb-4')}>
          <DrawerTitle>{initial ? t('connection.form.title.edit') : t('connection.form.title.new')}</DrawerTitle>
          <p className="text-xs text-muted-foreground">{t('connection.form.subtitle')}</p>
        </DrawerHeader>

        {initial && (
          <div className="shrink-0 border-b border-app-border px-4 pb-3">
            <Tabs
              value={activeTab}
              onValueChange={(value) => {
                if (value === 'general' || value === 'agentSecurity') {
                  setActiveTab(value);
                }
              }}
            >
              <TabsList className="grid w-full grid-cols-2 items-stretch bg-foreground/[0.04] dark:bg-black/15">
                <TabsTrigger
                  value="general"
                  className="h-full py-0 data-active:bg-card dark:data-active:border-border dark:data-active:bg-card"
                >
                  {t('connection.form.tab.general')}
                </TabsTrigger>
                <TabsTrigger
                  value="agentSecurity"
                  className="h-full py-0 data-active:bg-card dark:data-active:border-border dark:data-active:bg-card"
                >
                  {t('connection.form.tab.agentSecurity')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        )}

        <ScrollArea className="min-h-0 flex-1">
          <div className="flex flex-col gap-5 px-4 py-4">
            {showingAgentSecurityTab && initial ? (
              <ConnectionAgentSecurityPanel
                key={`${initial.id}-${securityRefreshKey}`}
                profileId={initial.id}
                username={savedFormSnapshot?.username ?? initial.username}
                transportMode={savedFormSnapshot?.transportMode ?? initial.transportMode}
                initialSandboxMode={initial.sandboxMode}
                hasUnsavedConnectionChanges={hasUnsavedConnectionChanges}
                savingConnection={isSubmitting}
                onSaveConnection={handleSaveAndStay}
              />
            ) : (
              <>
            <FormSection icon={Server} title={t('connection.form.section.general')}>
              <FormRow controlId="connection-name" label={t('common.name')} error={errors.name}>
                <Input ref={nameInputRef} id="connection-name" aria-invalid={Boolean(errors.name)} aria-describedby={errors.name ? 'connection-name-error' : undefined} value={form.name} onChange={(e) => updateField('name', e.target.value)} placeholder="My Server" autoComplete="off" autoCapitalize="none" />
              </FormRow>
              <div className="grid grid-cols-3 gap-2">
                <FormRow controlId="connection-host" className="col-span-2" label={t('common.host')} error={errors.host}>
                  <Input id="connection-host" aria-invalid={Boolean(errors.host)} aria-describedby={errors.host ? 'connection-host-error' : undefined} value={form.host} onChange={(e) => updateField('host', e.target.value)} onBlur={handleHostBlur} placeholder="192.168.1.1" autoComplete="off" autoCapitalize="none" />
                </FormRow>
                <FormRow controlId="connection-port" label={t('common.port')} error={errors.port}>
                  <Input id="connection-port" aria-invalid={Boolean(errors.port)} aria-describedby={errors.port ? 'connection-port-error' : undefined} value={form.port} onChange={(e) => updateField('port', e.target.value)} type="number" placeholder="22" autoComplete="off" autoCapitalize="none" />
                </FormRow>
              </div>
              <FormRow controlId="connection-username" label={t('common.username')} error={errors.username}>
                <Input id="connection-username" aria-invalid={Boolean(errors.username)} aria-describedby={errors.username ? 'connection-username-error' : undefined} value={form.username} onChange={(e) => updateField('username', e.target.value)} placeholder="root" autoComplete="off" autoCapitalize="none" />
              </FormRow>
            </FormSection>

            <FormSection icon={TerminalIcon} title={t('connection.form.section.transport')}>
              <ToggleGroup
                value={[form.transportMode]}
                onValueChange={(next) => {
                  const selected = next[0] as SshTransportMode | undefined;
                  if (!selected) return;
                  setForm((prev) => ({
                    ...prev,
                    transportMode: selected,
                    opensshAlias: selected === 'systemOpenSsh' && !prev.opensshAlias && initial?.syncSource?.alias
                      ? initial.syncSource.alias
                      : prev.opensshAlias,
                  }));
                }}
                variant="surface"
                spacing={0.5}
                className="grid h-8 w-full grid-cols-2 rounded-lg data-[variant=surface]:bg-foreground/[0.06] dark:data-[variant=surface]:bg-muted/50"
                aria-label={t('connection.form.transportMode')}
              >
                <ToggleGroupItem value="builtin" className="h-7 w-full rounded-md text-xs">
                  {t('connection.form.transport.builtin')}
                </ToggleGroupItem>
                <ToggleGroupItem value="systemOpenSsh" className="h-7 w-full rounded-md text-xs">
                  {t('connection.form.transport.systemOpenSsh')}
                </ToggleGroupItem>
              </ToggleGroup>
              <FieldDescription>
                {form.transportMode === 'systemOpenSsh'
                  ? t('connection.form.transport.systemOpenSshHint')
                  : t('connection.form.transport.builtinHint')}
              </FieldDescription>
              {form.transportMode === 'systemOpenSsh' && (
                <>
                  <FormRow
                    controlId="connection-openssh-alias"
                    label={t('connection.form.transport.opensshAlias')}
                    error={errors.opensshAlias}
                  >
                    <Input
                      id="connection-openssh-alias"
                      aria-invalid={Boolean(errors.opensshAlias)}
                      aria-describedby={errors.opensshAlias ? 'connection-openssh-alias-error' : undefined}
                      value={form.opensshAlias}
                      onChange={(e) => updateField('opensshAlias', e.target.value)}
                      placeholder={t('connection.form.transport.opensshAliasPlaceholder')}
                      autoComplete="off"
                      autoCapitalize="none"
                    />
                    <FieldDescription>{t('connection.form.transport.opensshAliasHint')}</FieldDescription>
                  </FormRow>
                  {systemOpenSshStatus && (
                    systemOpenSshStatus.available ? (
                      <Alert surface="soft" size="sm">
                        <AlertDescription className="wrap-anywhere">
                          {t('connection.form.transport.statusAvailable', {
                            path: systemOpenSshStatus.binaryPath ?? 'ssh',
                            multiplexing: systemOpenSshStatus.supportsControlMaster
                              ? t('connection.form.transport.controlMasterSupported')
                              : t('connection.form.transport.controlMasterUnsupported'),
                          })}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <Alert variant="destructiveSubtle" surface="soft" size="sm">
                        <TriangleAlertIcon aria-hidden="true" />
                        <AlertDescription>{t('connection.form.transport.statusUnavailable')}</AlertDescription>
                      </Alert>
                    )
                  )}
                </>
              )}
              <div className="flex items-center justify-between gap-3 rounded-lg border border-app-border px-3.5 py-3">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-app-text">
                    {t('connection.form.transport.persistentSession')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {t('connection.form.transport.persistentSessionHint')}
                  </span>
                </div>
                <Switch
                  id="connection-persistent-session"
                  checked={form.persistentSession}
                  onCheckedChange={(checked) => updateField('persistentSession', checked)}
                  aria-label={t('connection.form.transport.persistentSession')}
                />
              </div>
              <div className={cn('flex flex-col rounded-lg border border-app-border transition-colors', form.remoteHelperMode === 'enabled' && 'bg-muted/30')}>
                <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium text-app-text">
                      {t('connection.form.transport.remoteHelper')}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {t('connection.form.transport.remoteHelperHint')}
                    </span>
                  </div>
                  <Switch
                    id="connection-remote-helper"
                    checked={form.remoteHelperMode === 'enabled'}
                    onCheckedChange={(checked) => {
                      updateField('remoteHelperMode', checked ? 'enabled' : 'off');
                      if (!checked) setRemoteHelperStatus(null);
                    }}
                    aria-label={t('connection.form.transport.remoteHelper')}
                  />
                </div>
                {form.remoteHelperMode === 'enabled' && initial && (
                  <div className="flex flex-col gap-2 border-t border-app-border px-3.5 py-2.5">
                    {remoteHelperStatus && (
                      remoteHelperStatus.state === 'ready' ? (
                        <Alert surface="soft" size="sm">
                          <AlertDescription className="wrap-anywhere">
                            {t('connection.form.transport.remoteHelperStatusReady', {
                              version: remoteHelperStatus.version ?? '0.1.0',
                              arch: remoteHelperStatus.arch ?? 'linux',
                              path: remoteHelperStatus.remotePath ?? '~/.cache/shellspan-helper',
                            })}
                          </AlertDescription>
                        </Alert>
                      ) : remoteHelperStatus.state === 'unsupported' || remoteHelperStatus.state === 'error' ? (
                        <Alert variant="destructiveSubtle" surface="soft" size="sm">
                          <TriangleAlertIcon aria-hidden="true" />
                          <AlertDescription className="wrap-anywhere">
                            {t(
                              remoteHelperStatus.state === 'unsupported'
                                ? 'connection.form.transport.remoteHelperStatusUnsupported'
                                : 'connection.form.transport.remoteHelperStatusError',
                              { reason: remoteHelperStatus.message ?? '' },
                            )}
                          </AlertDescription>
                        </Alert>
                      ) : (
                        <FieldDescription>
                          {t('connection.form.transport.remoteHelperStatusNotInstalled')}
                        </FieldDescription>
                      )
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={remoteHelperBusy !== null}
                        onClick={() => {
                          if (!initial) return;
                          setRemoteHelperBusy('check');
                          const trimmedAlias = form.transportMode === 'systemOpenSsh'
                            ? form.opensshAlias.trim() || undefined
                            : undefined;
                          const req = buildRemoteConnectionRequest({
                            ...initial,
                            host: form.host.trim() || trimmedAlias || initial.host,
                            port: Number(form.port) || initial.port,
                            username: form.username.trim() || initial.username,
                            authMethod: form.transportMode === 'systemOpenSsh' ? 'auto' : form.authMethod,
                            keychainKeyId: form.transportMode === 'systemOpenSsh'
                              ? undefined
                              : form.keychainKeyId.trim() || undefined,
                            passphrase: form.transportMode === 'systemOpenSsh'
                              ? undefined
                              : form.passphrase.trim() || undefined,
                            jumpHost: form.useJumpHost && !trimmedAlias ? form.jumpHost : undefined,
                            transportMode: form.transportMode,
                            opensshAlias: trimmedAlias,
                            remoteHelperMode: 'enabled',
                            password: form.transportMode === 'systemOpenSsh'
                              ? undefined
                              : form.password.trim() || initial.password,
                          });
                          void invokeGetRemoteHelperStatus(req)
                            .then((status) => setRemoteHelperStatus(status))
                            .catch((error) => {
                              showError(error instanceof Error ? error.message : String(error));
                            })
                            .finally(() => setRemoteHelperBusy(null));
                        }}
                      >
                        {remoteHelperBusy === 'check' && <Spinner className="size-3.5" />}
                        {t('connection.form.transport.remoteHelperCheck')}
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={remoteHelperBusy !== null}
                        onClick={() => {
                          setRemoteHelperConfirmAction('deploy');
                          setRemoteHelperConfirmOpen(true);
                        }}
                      >
                        {remoteHelperBusy === 'deploy' && <Spinner className="size-3.5" />}
                        {t(
                          remoteHelperStatus?.state === 'ready'
                            ? 'connection.form.transport.remoteHelperRedeploy'
                            : 'connection.form.transport.remoteHelperDeploy',
                        )}
                      </Button>
                      {remoteHelperStatus?.state === 'ready' && (
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={remoteHelperBusy !== null}
                          onClick={() => {
                            setRemoteHelperConfirmAction('uninstall');
                            setRemoteHelperConfirmOpen(true);
                          }}
                        >
                          {remoteHelperBusy === 'uninstall' && <Spinner className="size-3.5" />}
                          {t('connection.form.transport.remoteHelperUninstall')}
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </FormSection>

            {form.transportMode === 'systemOpenSsh' ? (
              <FormSection icon={KeyRound} title={t('connection.form.section.auth')}>
                <FieldDescription>{t('connection.form.transport.authDelegatedHint')}</FieldDescription>
              </FormSection>
            ) : (
            <FormSection icon={KeyRound} title={t('connection.form.section.auth')}>
              <AuthMethodToggle value={form.authMethod} onChange={(value) => handleAuthMethodChange(value, 'main')} />
              {form.authMethod === 'password' && (
                <FormRow controlId="connection-password" label={t('common.password')} error={errors.password}>
                  <PasswordInput id="connection-password" ariaInvalid={Boolean(errors.password)} describedBy={errors.password ? 'connection-password-error' : undefined} value={form.password} onChange={(value) => updateField('password', value)} placeholder={t('common.password')} />
                </FormRow>
              )}
              {form.authMethod === 'key' && (
                <>
                  <KeyAuthInput
                    idPrefix="connection"
                    keychainKeyId={form.keychainKeyId}
                    privateKeyPath={form.privateKeyPath}
                    keys={keyFileKeys}
                    errors={{
                      keychainKeyId: errors.keychainKeyId,
                      privateKeyPath: errors.privateKeyPath,
                    }}
                    onKeychainKeyIdChange={(value) => setForm((prev) => ({ ...prev, keychainKeyId: value }))}
                    onPrivateKeyPathChange={(value) => setForm((prev) => ({ ...prev, privateKeyPath: value }))}
                    onBrowse={() => pickPrivateKey('main')}
                  />
                  <FormRow controlId="connection-passphrase" label={t('common.passphrase')}>
                    <PasswordInput id="connection-passphrase" value={form.passphrase} onChange={(value) => updateField('passphrase', value)} placeholder={t('common.passphrase')} />
                  </FormRow>
                </>
              )}
              {(form.authMethod === 'auto' || form.authMethod === 'agent' || form.authMethod === 'keyboardInteractive') && (
                <FieldDescription>{t(`connection.form.auth.${form.authMethod}Hint`)}</FieldDescription>
              )}
            </FormSection>
            )}

            <FormSection icon={TagsIcon} title={t('connection.form.section.organization')}>
              <div className="grid grid-cols-2 gap-2">
                <FormRow controlId="connection-group" label={t('connection.form.group')}>
                  <Input
                    id="connection-group"
                    value={form.group}
                    onChange={(event) => updateField('group', event.target.value)}
                    placeholder={t('connection.form.groupPlaceholder')}
                    autoComplete="off"
                  />
                </FormRow>
                <FormRow controlId="connection-tags" label={t('connection.form.tags')}>
                  <Input
                    id="connection-tags"
                    value={form.tags}
                    onChange={(event) => updateField('tags', event.target.value)}
                    placeholder={t('connection.form.tagsPlaceholder')}
                    autoComplete="off"
                  />
                </FormRow>
              </div>
              <FormRow controlId="connection-notes" label={t('connection.form.notes')}>
                <Textarea
                  id="connection-notes"
                  value={form.notes}
                  onChange={(event) => updateField('notes', event.target.value)}
                  placeholder={t('connection.form.notesPlaceholder')}
                  className="min-h-20 resize-y"
                />
              </FormRow>
              <FormRow controlId="connection-agent-notes" label={t('connection.form.agentNotes')}>
                <Textarea
                  id="connection-agent-notes"
                  value={form.agentNotes}
                  onChange={(event) => updateField('agentNotes', event.target.value)}
                  placeholder={t('connection.form.agentNotesPlaceholder')}
                  maxLength={4000}
                  className="min-h-20 resize-y"
                />
                {looksLikeSensitiveAgentNotes(form.agentNotes) ? (
                  <Alert variant="destructiveSubtle" surface="soft" size="sm">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>{t('connection.form.agentNotesSensitiveWarning')}</AlertDescription>
                  </Alert>
                ) : (
                  <div className="flex items-start justify-between gap-2">
                    <FieldDescription className="min-w-0 flex-1">
                      {t('connection.form.agentNotesHint')}
                    </FieldDescription>
                    {form.agentNotes.length > 0 && (
                      <span className="shrink-0 text-[11px] leading-5 tabular-nums text-muted-foreground">
                        {form.agentNotes.length} / 4000
                      </span>
                    )}
                  </div>
                )}
              </FormRow>
              <div className="flex items-center justify-between rounded-lg border border-app-border px-3.5 py-3">
                <div className="flex flex-col gap-0.5">
                  <span className="text-sm font-medium text-app-text">{t('connection.form.favorite')}</span>
                  <span className="text-xs text-muted-foreground">{t('connection.form.favoriteHint')}</span>
                </div>
                <Switch
                  id="connection-favorite"
                  checked={form.favorite}
                  onCheckedChange={(checked) => updateField('favorite', checked)}
                  aria-label={t('connection.form.favorite')}
                />
              </div>
            </FormSection>

            <FormSection icon={Network} title={t('connection.form.jumpHost')}>
              {form.transportMode === 'systemOpenSsh' && Boolean(form.opensshAlias.trim()) ? (
                <FieldDescription>{t('connection.form.transport.jumpHostDelegatedHint')}</FieldDescription>
              ) : (
                <div className={cn('flex flex-col rounded-lg border border-app-border transition-colors', form.useJumpHost && 'bg-muted/50')}>
                  <div className="flex items-center justify-between gap-3 px-3.5 py-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm font-medium text-app-text">{t('connection.form.useJumpHost')}</span>
                      <span className="text-xs text-muted-foreground">{t('connection.form.jumpHostHint')}</span>
                    </div>
                    <Switch id="use-jump-host" aria-label={t('connection.form.useJumpHost')} checked={form.useJumpHost} onCheckedChange={(checked) => updateField('useJumpHost', checked)} />
                  </div>
                  {form.useJumpHost && (
                    <div className="flex flex-col gap-2.5 border-t border-app-border px-3.5 py-3">
                      <div className="grid grid-cols-3 gap-3">
                        <FormRow controlId="jump-host" className="col-span-2" label={t('common.host')} error={errors.jumpHostHost}>
                          <Input id="jump-host" aria-invalid={Boolean(errors.jumpHostHost)} aria-describedby={errors.jumpHostHost ? 'jump-host-error' : undefined} value={form.jumpHost.host} onChange={(e) => updateJumpHost('host', e.target.value)} placeholder="192.168.1.1" autoComplete="off" autoCapitalize="none" />
                        </FormRow>
                        <FormRow controlId="jump-port" label={t('common.port')}>
                          <Input id="jump-port" value={form.jumpHost.port} onChange={(e) => updateJumpHost('port', Number(e.target.value))} type="number" placeholder="22" autoComplete="off" autoCapitalize="none" />
                        </FormRow>
                      </div>
                      <FormRow controlId="jump-username" label={t('common.username')} error={errors.jumpHostUsername}>
                        <Input id="jump-username" aria-invalid={Boolean(errors.jumpHostUsername)} aria-describedby={errors.jumpHostUsername ? 'jump-username-error' : undefined} value={form.jumpHost.username} onChange={(e) => updateJumpHost('username', e.target.value)} placeholder="root" autoComplete="off" autoCapitalize="none" />
                      </FormRow>
                      <AuthMethodToggle value={form.jumpHost.authMethod} onChange={(value) => handleAuthMethodChange(value, 'jump')} />
                      {form.jumpHost.authMethod === 'password' && (
                        <FormRow controlId="jump-password" label={t('common.password')} error={errors.jumpHostPassword}>
                          <PasswordInput id="jump-password" ariaInvalid={Boolean(errors.jumpHostPassword)} describedBy={errors.jumpHostPassword ? 'jump-password-error' : undefined} value={form.jumpHost.password ?? ''} onChange={(value) => updateJumpHost('password', value)} placeholder={t('common.password')} />
                        </FormRow>
                      )}
                      {form.jumpHost.authMethod === 'key' && (
                        <>
                          <KeyAuthInput
                            idPrefix="jump"
                            keychainKeyId={form.jumpHost.keychainKeyId ?? ''}
                            privateKeyPath={form.jumpHost.privateKeyPath ?? ''}
                            keys={keyFileKeys}
                            errors={{
                              keychainKeyId: errors.jumpHostKeychainKeyId,
                              privateKeyPath: errors.jumpHostPrivateKeyPath,
                            }}
                            onKeychainKeyIdChange={(value) => updateJumpHost('keychainKeyId', value)}
                            onPrivateKeyPathChange={(value) => updateJumpHost('privateKeyPath', value)}
                            onBrowse={() => pickPrivateKey('jump')}
                          />
                          <FormRow controlId="jump-passphrase" label={t('common.passphrase')}>
                            <PasswordInput
                              id="jump-passphrase"
                              value={form.jumpHost.passphrase ?? ''}
                              onChange={(value) => updateJumpHost('passphrase', value)}
                              placeholder={t('common.passphrase')}
                            />
                          </FormRow>
                        </>
                      )}
                      {(form.jumpHost.authMethod === 'auto' || form.jumpHost.authMethod === 'agent' || form.jumpHost.authMethod === 'keyboardInteractive') && (
                        <FieldDescription>{t(`connection.form.auth.${form.jumpHost.authMethod}Hint`)}</FieldDescription>
                      )}
                    </div>
                  )}
                </div>
              )}
            </FormSection>
              </>
            )}
          </div>
        </ScrollArea>

        {showingAgentSecurityTab ? (
          <DrawerFooter className="shrink-0 flex-row items-center justify-between gap-2 px-4 py-4">
            <span className="text-xs text-muted-foreground">
              {t('connection.security.independentSaveHint')}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {hasUnsavedConnectionChanges && (
                <Button size="sm" onClick={handleSaveAndStay} disabled={isSubmitting}>
                  {t('common.save')}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={onClose} disabled={isSubmitting}>
                {t('common.close')}
              </Button>
            </div>
          </DrawerFooter>
        ) : (
        <DrawerFooter className="grid shrink-0 grid-cols-3 gap-2 px-4 py-4">
          <Button variant="outline" size="sm" onClick={() => void runPreflight()} disabled={isSubmitting || preflightChecking}>
            {t('connection.preflight.action')}
          </Button>
          {initial ? (
            <>
              <Button variant="outline" size="sm" onClick={handleConnect} disabled={isSubmitting}>
                {t('connection.form.saveAndConnect')}
              </Button>
              <Button size="sm" onClick={handleSaveOnly} disabled={isSubmitting}>
                {t('common.save')}
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" size="sm" onClick={handleSaveOnly} disabled={isSubmitting}>
                {t('common.save')}
              </Button>
              <Button size="sm" onClick={handleConnect} disabled={isSubmitting}>
                {t('connection.form.saveAndConnect')}
              </Button>
            </>
          )}
        </DrawerFooter>
        )}
      </DrawerContent>
    </Drawer>
      <ConnectionPreflightDialog
        open={preflightOpen}
        checking={preflightChecking}
        useJumpHost={form.useJumpHost}
        operationId={preflightOperationId}
        targetEndpoint={
          form.host.trim()
            ? { host: form.host.trim(), port: Number(form.port) || 22 }
            : undefined
        }
        jumpEndpoint={
          form.useJumpHost && form.jumpHost.host.trim()
            ? { host: form.jumpHost.host.trim(), port: Number(form.jumpHost.port) || 22 }
            : undefined
        }
        result={preflightResult}
        error={preflightError}
        onClose={closePreflight}
        onCancel={cancelPreflight}
        onRetry={() => void runPreflight(true)}
        onTrust={(host, port, fingerprint) =>
          void trustPreflightHost(host, port, fingerprint)
        }
      />
      <AlertDialog
        open={remoteHelperConfirmOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && remoteHelperBusy === null) {
            setRemoteHelperConfirmOpen(false);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {remoteHelperConfirmAction === 'uninstall'
                ? t('connection.form.transport.remoteHelperUninstallTitle')
                : t('connection.form.transport.remoteHelperDeployTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {remoteHelperConfirmAction === 'uninstall'
                ? t('connection.form.transport.remoteHelperUninstallDescription')
                : t('connection.form.transport.remoteHelperDeployDescription')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm" disabled={remoteHelperBusy !== null}>
              {t('common.cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              variant={remoteHelperConfirmAction === 'uninstall' ? 'destructive' : 'default'}
              disabled={remoteHelperBusy !== null}
              onClick={(event) => {
                event.preventDefault();
                if (!initial) return;
                const action = remoteHelperConfirmAction;
                setRemoteHelperBusy(action);
                const trimmedAlias = form.transportMode === 'systemOpenSsh'
                  ? form.opensshAlias.trim() || undefined
                  : undefined;
                const req = buildRemoteConnectionRequest({
                  ...initial,
                  host: form.host.trim() || trimmedAlias || initial.host,
                  port: Number(form.port) || initial.port,
                  username: form.username.trim() || initial.username,
                  authMethod: form.transportMode === 'systemOpenSsh' ? 'auto' : form.authMethod,
                  keychainKeyId: form.transportMode === 'systemOpenSsh'
                    ? undefined
                    : form.keychainKeyId.trim() || undefined,
                  passphrase: form.transportMode === 'systemOpenSsh'
                    ? undefined
                    : form.passphrase.trim() || undefined,
                  jumpHost: form.useJumpHost && !trimmedAlias ? form.jumpHost : undefined,
                  transportMode: form.transportMode,
                  opensshAlias: trimmedAlias,
                  remoteHelperMode: 'enabled',
                  password: form.transportMode === 'systemOpenSsh'
                    ? undefined
                    : form.password.trim() || initial.password,
                });
                const task = action === 'uninstall'
                  ? invokeUninstallRemoteHelper(req)
                  : invokeDeployRemoteHelper(req);
                void task
                  .then((status) => {
                    setRemoteHelperStatus(status);
                    setRemoteHelperConfirmOpen(false);
                    showSuccess(
                      t(
                        action === 'uninstall'
                          ? 'connection.form.transport.remoteHelperUninstallSuccess'
                          : 'connection.form.transport.remoteHelperDeploySuccess',
                      ),
                    );
                  })
                  .catch((error) => {
                    showError(error instanceof Error ? error.message : String(error));
                  })
                  .finally(() => setRemoteHelperBusy(null));
              }}
            >
              {remoteHelperBusy !== null && <Spinner className="size-3.5" />}
              {remoteHelperConfirmAction === 'uninstall'
                ? t('connection.form.transport.remoteHelperUninstallConfirm')
                : t('connection.form.transport.remoteHelperDeployConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

interface PasswordInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaInvalid?: boolean;
  describedBy?: string;
}

const PasswordInput: React.FC<PasswordInputProps> = ({
  id,
  value,
  onChange,
  placeholder,
  ariaInvalid,
  describedBy,
}) => {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);

  return (
    <InputGroup className="h-9">
      <InputGroupInput
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoComplete="new-password"
        autoCapitalize="none"
        aria-invalid={ariaInvalid}
        aria-describedby={describedBy}
      />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          type="button"
          size="icon-sm"
          aria-label={visible ? t('common.hidePassword') : t('common.showPassword')}
          aria-pressed={visible}
          onClick={() => setVisible((current) => !current)}
        >
          {visible ? <EyeOffIcon data-icon="inline-start" /> : <EyeIcon data-icon="inline-start" />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
};

interface FormSectionProps {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  children: React.ReactNode;
}

const FormSection: React.FC<FormSectionProps> = ({ icon: Icon, title, children }) => {
  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center gap-1">
        <Icon className="size-3.5 text-muted-foreground" />
        <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{title}</span>
      </div>
      <FieldGroup className="gap-2.5">{children}</FieldGroup>
    </section>
  );
};

interface AuthMethodToggleProps {
  value: AuthMethod;
  onChange: (value: AuthMethod) => void;
}

const AuthMethodToggle: React.FC<AuthMethodToggleProps> = ({ value, onChange }) => {
  const { t } = useI18n();
  return (
    <ToggleGroup
      value={[value]}
      onValueChange={(next) => {
        const selected = next[0] as AuthMethod | undefined;
        if (selected) onChange(selected);
      }}
      variant="surface"
      spacing={0.5}
      className="grid h-8 w-full grid-cols-3 rounded-lg data-[variant=surface]:bg-foreground/[0.06] dark:data-[variant=surface]:bg-muted/50"
      aria-label={t('common.authMethod')}
    >
      <ToggleGroupItem value="auto" className="h-7 w-full rounded-md text-xs">
        {t('connection.form.auth.auto')}
      </ToggleGroupItem>
      <ToggleGroupItem value="password" className="h-7 w-full rounded-md text-xs">
        {t('connection.form.auth.password')}
      </ToggleGroupItem>
      <ToggleGroupItem value="key" className="h-7 w-full rounded-md text-xs">
        {t('connection.form.auth.key')}
      </ToggleGroupItem>
    </ToggleGroup>
  );
};

interface KeyAuthInputProps {
  idPrefix: 'connection' | 'jump';
  keychainKeyId: string;
  privateKeyPath: string;
  keys: { id: string; label: string }[];
  errors: {
    keychainKeyId?: string;
    privateKeyPath?: string;
  };
  onKeychainKeyIdChange: (value: string) => void;
  onPrivateKeyPathChange: (value: string) => void;
  onBrowse: () => void;
}

const KeyAuthInput: React.FC<KeyAuthInputProps> = ({
  idPrefix,
  keychainKeyId,
  privateKeyPath,
  keys,
  errors,
  onKeychainKeyIdChange,
  onPrivateKeyPathChange,
  onBrowse,
}) => {
  const { t } = useI18n();
  const isKeyMissing = keychainKeyId !== '' && !keys.some((k) => k.id === keychainKeyId);
  const isEmpty = keys.length === 0 && !isKeyMissing;
  const keyItems = keys.map((key) => ({ value: key.id, label: key.label }));
  const displayError = isKeyMissing ? t('connection.form.validation.keyNotFound') : errors.keychainKeyId;
  const keyControlId = `${idPrefix}-keychain-key`;
  const pathControlId = `${idPrefix}-private-key`;
  const keyPlaceholder = isKeyMissing
    ? t('connection.form.validation.keyNotFound')
    : isEmpty
      ? t('connection.form.noKeychainKeys')
      : t('connection.form.selectKeychainKey');

  return (
    <div className="flex flex-col gap-2.5">
      <FormRow controlId={keyControlId} label={t('common.keychainKey')} error={displayError}>
        <Select
          items={keyItems}
          value={(!isKeyMissing && keychainKeyId) || null}
          disabled={isEmpty}
          onValueChange={(next) => onKeychainKeyIdChange(next ?? '')}
        >
          <SelectTrigger
            id={keyControlId}
            className={cn(
              'rounded-md',
              isEmpty && 'bg-muted/50 disabled:opacity-65 data-placeholder:text-muted-foreground dark:bg-muted/30',
            )}
            aria-invalid={Boolean(displayError)}
            aria-describedby={displayError ? `${keyControlId}-error` : undefined}
          >
            <SelectValue placeholder={keyPlaceholder} />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {keyItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </FormRow>

      <FormRow controlId={pathControlId} label={t('common.privateKey')} error={errors.privateKeyPath}>
        <div className="flex flex-col gap-1.5">
          <InputGroup className="h-9">
            <InputGroupInput id={pathControlId} aria-invalid={Boolean(errors.privateKeyPath)} aria-describedby={errors.privateKeyPath ? `${pathControlId}-error` : undefined} value={privateKeyPath} onChange={(e) => onPrivateKeyPathChange(e.target.value)} placeholder="/path/to/key" className="min-w-0" autoComplete="off" autoCapitalize="none" />
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-sm" aria-label={t('connection.form.browse')} onClick={onBrowse}>
                <FolderOpenIcon aria-hidden="true" data-icon="inline-start" />
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
          <span className="text-xs text-muted-foreground/70">{t('connection.form.privateKeyHint')}</span>
        </div>
      </FormRow>
    </div>
  );
};
