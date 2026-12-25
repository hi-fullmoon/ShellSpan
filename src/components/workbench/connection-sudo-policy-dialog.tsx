import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ChevronRightIcon,
  CircleAlertIcon,
  InfoIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react';
import { toast } from 'sonner';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { Dialog, DialogTrigger } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/empty-state';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { invokeGetProfileSudoPolicy, invokeSaveProfileSudoPolicy } from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import type { ProfileSudoPolicy, SudoOperation } from '@/types';

type OperationDraft = SudoOperation & { key: string; idCustomized: boolean };
const MAX_OPERATIONS = 32;
const SUDO_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const RUNNER_USER_PATTERN = /^[a-z0-9_-]{1,32}$/;
const HOST_KEY_SHA256_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;
const PRIVILEGE_PROGRAMS = new Set(['sudo', 'sudoedit', 'su', 'doas', 'pkexec', 'runuser']);
const SHELL_META_PATTERN = /[|;&`$<>()\r\n]/;

interface SudoPreset {
  readonly baseId: string;
  readonly labelKey:
    | 'connection.sudo.preset.nginxTest'
    | 'connection.sudo.preset.nginxReload'
    | 'connection.sudo.preset.serviceStatus';
  readonly command: string;
}

const SUDO_PRESETS: readonly SudoPreset[] = [
  {
    baseId: 'check-nginx',
    labelKey: 'connection.sudo.preset.nginxTest',
    command: '/usr/sbin/nginx -t',
  },
  {
    baseId: 'reload-nginx',
    labelKey: 'connection.sudo.preset.nginxReload',
    command: '/usr/sbin/nginx -s reload',
  },
  {
    baseId: 'check-service',
    labelKey: 'connection.sudo.preset.serviceStatus',
    command: '/usr/bin/systemctl status nginx',
  },
];

function slugifyIdCandidate(text: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '');
  return cleaned.slice(0, 58);
}

function deriveOperationId(label: string, command: string, takenIds: Set<string>): string {
  const fromLabel = slugifyIdCandidate(label);
  let base = fromLabel;
  if (!base && command.trim().startsWith('/')) {
    const parts = command.trim().split(/\s+/);
    const exe = parts[0]?.split('/').filter(Boolean).pop() ?? '';
    const sub = parts[1] && !parts[1].startsWith('-') ? parts[1] : '';
    base = slugifyIdCandidate([exe, sub].filter(Boolean).join('-'));
  }
  if (!base) base = 'op';
  if (!takenIds.has(base)) return base;
  for (let suffix = 2; suffix < 999; suffix += 1) {
    const candidate = `${base.slice(0, 58)}-${suffix}`;
    if (!takenIds.has(candidate)) return candidate;
  }
  return base;
}

function validateCommandClient(command: string): 'empty' | 'notAbsolute' | 'privilegeProgram' | 'shellSyntax' | null {
  const trimmed = command.trim();
  if (!trimmed) return 'empty';
  if (trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return 'shellSyntax';
  if (SHELL_META_PATTERN.test(trimmed)) return 'shellSyntax';
  const executable = trimmed.split(/\s+/)[0] ?? '';
  if (
    !executable.startsWith('/')
    || executable === '/'
    || executable.slice(1).split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    return 'notAbsolute';
  }
  const binary = executable.split('/').pop() ?? '';
  if (PRIVILEGE_PROGRAMS.has(binary)) return 'privilegeProgram';
  return null;
}

export interface SudoPolicySummary {
  operationCount: number;
  runnerEnabled: boolean;
  managedByOtherProfile?: string | null;
}

export interface ConnectionSudoPolicyDialogProps {
  profileId: string;
  disabled?: boolean;
  triggerLabel?: string;
  triggerAriaLabel?: string;
  triggerClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  renderTrigger?: boolean;
  onSaved?: (summary: SudoPolicySummary) => void;
}

export function ConnectionSudoPolicyDialog({
  profileId,
  disabled = false,
  triggerLabel,
  triggerAriaLabel,
  triggerClassName = 'self-start',
  open: controlledOpen,
  onOpenChange,
  renderTrigger = true,
  onSaved,
}: ConnectionSudoPolicyDialogProps) {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!isControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [policy, setPolicy] = useState<ProfileSudoPolicy | null>(null);
  const [draft, setDraft] = useState<OperationDraft[]>([]);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [runnerEnabled, setRunnerEnabled] = useState(false);
  const [runner, setRunner] = useState({ port: '', username: '', hostKeySha256: '' });
  const [submitted, setSubmitted] = useState(false);
  const [loadingFailed, setLoadingFailed] = useState(false);
  const [loadVersion, setLoadVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const nextKey = useRef(0);
  const focusAfterRender = useRef<string | null>(null);
  const id = useId();

  useEffect(() => {
    if (!open) return;
    let active = true;
    setPolicy(null);
    setSubmitted(false);
    setLoadingFailed(false);
    setExpandedKeys(new Set());
    void invokeGetProfileSudoPolicy(profileId).then((value) => {
      if (!active) return;
      setPolicy(value);
      setRunnerEnabled(value.runner !== null);
      setRunner({
        port: value.runner ? String(value.runner.port) : '',
        username: value.runner?.username ?? '',
        hostKeySha256: value.runner?.hostKeySha256 ?? '',
      });
      setDraft(
        value.operations.map((operation) => ({
          ...operation,
          key: `saved-${operation.id}`,
          idCustomized: true,
        })),
      );
      setExpandedKeys(new Set());
    }, () => {
      if (active) setLoadingFailed(true);
    });
    return () => { active = false; };
  }, [open, profileId, loadVersion]);

  useEffect(() => {
    if (!open || saving || !focusAfterRender.current) return;
    const target = document.getElementById(focusAfterRender.current);
    if (target) {
      target.focus();
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest' });
      }
      focusAfterRender.current = null;
    }
  }, [open, saving, draft, expandedKeys, runnerEnabled]);

  const isRootProfile = policy?.username.trim().toLowerCase() === 'root';

  const operationErrors = useMemo(() => {
    const idCounts = new Map<string, number>();
    for (const item of draft) {
      const normalized = item.id.trim();
      if (normalized) idCounts.set(normalized, (idCounts.get(normalized) ?? 0) + 1);
    }
    return draft.map((item) => {
      const idVal = item.id.trim();
      const labelVal = item.label.trim();
      const idError = !idVal
        ? 'empty'
        : !SUDO_ID_PATTERN.test(idVal)
          ? 'format'
          : (idCounts.get(idVal) ?? 0) > 1
            ? 'duplicate'
            : null;
      const labelError = !labelVal || labelVal.length > 120 ? 'invalid' : null;
      const commandError = validateCommandClient(item.command);
      return { idError, labelError, commandError };
    });
  }, [draft]);

  const runnerErrors = useMemo(() => {
    if (!runnerEnabled || !policy) return { port: null, username: null, hostKeySha256: null };
    const portNum = Number(runner.port);
    const portError = !runner.port.trim() || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535
      ? 'range'
      : portNum === policy.port
        ? 'samePort'
        : null;
    const userVal = runner.username.trim();
    const usernameError = !userVal || !RUNNER_USER_PATTERN.test(userVal)
      ? 'format'
      : userVal === 'root'
        ? 'root'
        : userVal === policy.username
          ? 'sameUser'
          : null;
    const keyVal = runner.hostKeySha256.trim();
    const keyError = !keyVal || !HOST_KEY_SHA256_PATTERN.test(keyVal) ? 'format' : null;
    return { port: portError, username: usernameError, hostKeySha256: keyError };
  }, [policy, runner, runnerEnabled]);

  const update = (key: string, field: keyof SudoOperation, value: string) => {
    setDraft((items) => {
      const takenIds = new Set(items.filter((item) => item.key !== key).map((item) => item.id.trim()).filter(Boolean));
      return items.map((item) => {
        if (item.key !== key) return item;
        if (field === 'id') {
          return { ...item, id: value, idCustomized: value.trim().length > 0 };
        }
        const nextItem = { ...item, [field]: value };
        if (!item.idCustomized) {
          nextItem.id = deriveOperationId(nextItem.label, nextItem.command, takenIds);
        }
        return nextItem;
      });
    });
  };

  const toggleExpanded = (key: string, nextOpen: boolean) => {
    setExpandedKeys((current) => {
      const next = new Set(current);
      if (nextOpen) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const hasExpandedOperations = draft.some((item) => expandedKeys.has(item.key));

  const toggleAllExpanded = () => {
    if (hasExpandedOperations) {
      setExpandedKeys(new Set());
    } else {
      setExpandedKeys(new Set(draft.map((item) => item.key)));
    }
  };

  const removeOperation = (key: string) => {
    setDraft((items) => items.filter((item) => item.key !== key));
    setExpandedKeys((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  const addBlankOperation = () => {
    if (isRootProfile || draft.length >= MAX_OPERATIONS) return;
    const key = `new-${nextKey.current++}`;
    focusAfterRender.current = `${id}-${key}-label`;
    setDraft((items) => [...items, { key, id: '', label: '', command: '', idCustomized: false }]);
    setExpandedKeys((current) => new Set(current).add(key));
  };

  const addPreset = (preset: SudoPreset) => {
    if (isRootProfile || draft.length >= MAX_OPERATIONS) return;
    const key = `new-${nextKey.current++}`;
    const takenIds = new Set(draft.map((item) => item.id.trim()).filter(Boolean));
    const uniqueId = deriveOperationId(preset.baseId, preset.command, takenIds);
    focusAfterRender.current = `${id}-${key}-command`;
    setDraft((items) => [
      ...items,
      {
        key,
        id: uniqueId,
        label: t(preset.labelKey),
        command: preset.command,
        idCustomized: false,
      },
    ]);
    setExpandedKeys((current) => new Set(current).add(key));
  };

  const save = async () => {
    if (!policy || saving) return;
    if (isRootProfile && draft.length > 0) return;
    setSubmitted(true);

    const badIndices: number[] = [];
    operationErrors.forEach((err, index) => {
      if (err.labelError !== null || err.commandError !== null || err.idError !== null) {
        badIndices.push(index);
      }
    });
    if (badIndices.length > 0) {
      const firstBadOpIndex = badIndices[0];
      const err = operationErrors[firstBadOpIndex];
      const row = draft[firstBadOpIndex];
      setExpandedKeys((current) => {
        const next = new Set(current);
        for (const index of badIndices) {
          const item = draft[index];
          if (item) next.add(item.key);
        }
        return next;
      });
      if (row) {
        const field = err.labelError ? 'label' : err.commandError ? 'command' : 'id';
        const targetId = `${id}-${row.key}-${field}`;
        const existing = expandedKeys.has(row.key) ? document.getElementById(targetId) : null;
        if (existing) {
          existing.focus();
          if (typeof existing.scrollIntoView === 'function') {
            existing.scrollIntoView({ block: 'nearest' });
          }
        } else {
          focusAfterRender.current = targetId;
        }
      }
      return;
    }

    if (runnerEnabled) {
      if (isRootProfile) return;
      if (runnerErrors.port) {
        document.getElementById(`${id}-runner-port`)?.focus();
        return;
      }
      if (runnerErrors.username) {
        document.getElementById(`${id}-runner-user`)?.focus();
        return;
      }
      if (runnerErrors.hostKeySha256) {
        document.getElementById(`${id}-runner-key`)?.focus();
        return;
      }
    }

    setSaving(true);
    try {
      await invokeSaveProfileSudoPolicy(profileId, {
        profileBinding: policy.profileBinding,
        revision: policy.revision,
        runner: runnerEnabled ? {
          port: Number(runner.port),
          username: runner.username.trim(),
          hostKeySha256: runner.hostKeySha256.trim(),
        } : null,
        operations: draft.map(({ id: opId, label, command }) => ({
          id: opId.trim(),
          label: label.trim(),
          command: command.trim(),
        })),
      });
      onSaved?.({
        operationCount: draft.length,
        runnerEnabled,
        managedByOtherProfile: policy.managedByOtherProfile ?? null,
      });
      toast.success(t('connection.sudo.saved'));
      setOpen(false);
    } catch (error) {
      const message = String(error);
      const invalid = /^AGENT_SUDO_INVALID_OPERATION:(\d+):(id|label|command)$/.exec(message);
      if (invalid) {
        const row = draft[Number(invalid[1]) - 1];
        const field = invalid[2];
        toast.error(t(
          field === 'id' ? 'connection.sudo.invalidId'
            : field === 'label' ? 'connection.sudo.invalidLabel' : 'connection.sudo.invalidCommand',
          { index: invalid[1] },
        ));
        if (row) {
          setExpandedKeys((current) => new Set(current).add(row.key));
          focusAfterRender.current = `${id}-${row.key}-${field}`;
        }
      } else {
        toast.error(t(message === 'AGENT_SUDO_POLICY_CHANGED' ? 'connection.sudo.changed'
          : message === 'AGENT_SUDO_ROOT_UNSUPPORTED' ? 'connection.sudo.rootProfileUnsupported'
          : message === 'AGENT_SUDO_INVALID_RUNNER' ? 'connection.sudo.runnerInvalid'
          : message === 'AGENT_SUDO_RUNNER_REQUIRES_DISCONNECT' ? 'connection.sudo.runnerDisconnect'
          : 'connection.sudo.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  };

  const enableRunnerFromBanner = () => {
    if (isRootProfile || saving) return;
    focusAfterRender.current = `${id}-runner-port`;
    setRunnerEnabled(true);
  };

  const clearAllOperations = () => {
    if (saving) return;
    setDraft([]);
    setExpandedKeys(new Set());
    if (isRootProfile) {
      setRunnerEnabled(false);
    }
  };

  const host = policy?.host.includes(':') ? `[${policy.host}]` : policy?.host;

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={(next) => { if (!saving) setOpen(next); }}>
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
          {triggerLabel ?? t('connection.sudo.manage')}
        </DialogTrigger>
      )}
      <CompactDialogContent className="max-h-[min(640px,calc(100dvh-2rem))] max-w-xl" showCloseButton={false}>
        <CompactDialogHeader
          title={t('connection.sudo.manage')}
          description={policy
            ? t('connection.sudo.target', { account: `${policy.username}@${host}:${policy.port}` })
            : t('connection.sudo.description')}
        />
        <CompactDialogBody className="flex-1">
          {loadingFailed ? (
            <Alert variant="destructiveSubtle" surface="plain">
              <CircleAlertIcon aria-hidden="true" />
              <AlertDescription className="flex flex-col gap-2">
                {t('connection.sudo.loadFailed')}
                <Button size="sm" variant="soft" className="self-start" onClick={() => setLoadVersion((value) => value + 1)}>
                  {t('common.retry')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : !policy ? (
            <div role="status" className="flex items-center gap-1 text-sm text-muted-foreground">
              <Spinner aria-hidden="true" />
              {t('common.loading')}
            </div>
          ) : (
            <form id={id} noValidate className="@container/sudo-dialog flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void save(); }}>
              {policy.managedByOtherProfile && !(runnerEnabled && draft.length > 0) && (
                <Alert variant="warning" surface="plain" size="sm" role="alert" data-testid="connection-sudo-other-profile-alert">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>
                    {t('connection.security.sudoOtherProfileHint', { profile: policy.managedByOtherProfile })}
                  </AlertDescription>
                </Alert>
              )}

              {isRootProfile && draft.length > 0 ? (
                <Alert
                  variant="warning"
                  surface="plain"
                  size="sm"
                  role="alert"
                  data-testid="connection-sudo-root-operations-alert"
                  className="flex flex-col gap-1.5 text-foreground"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
                    <div className="flex min-w-0 items-center gap-1">
                      <TriangleAlertIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-app-warning"
                      />
                      <AlertTitle className="text-xs leading-4 font-medium text-foreground">
                        {t('connection.sudo.rootOperationsBlockedTitle')}
                      </AlertTitle>
                    </div>
                    <Button
                      type="button"
                      size="xs"
                      variant="soft"
                      className="shrink-0 bg-app-warning/15 text-app-warning hover:bg-app-warning/25 active:bg-app-warning/30"
                      disabled={saving}
                      onClick={clearAllOperations}
                    >
                      {t('connection.sudo.clearAll')}
                    </Button>
                  </div>
                  <AlertDescription className="pl-[18px] text-xs leading-5 text-muted-foreground">
                    {t('connection.sudo.rootOperationsBlocked')}
                  </AlertDescription>
                </Alert>
              ) : isRootProfile ? (
                <Alert
                  variant="info"
                  surface="plain"
                  size="sm"
                  role="note"
                  data-testid="connection-sudo-root-notice"
                >
                  <InfoIcon aria-hidden="true" />
                  <AlertDescription>{t('connection.sudo.rootProfileUnsupported')}</AlertDescription>
                </Alert>
              ) : !runnerEnabled && draft.length > 0 && (
                <Alert
                  variant="warning"
                  surface="plain"
                  size="sm"
                  role="alert"
                  data-testid="connection-sudo-runner-draft-notice"
                  className="flex flex-col gap-1.5 text-foreground"
                >
                  <div className="flex min-w-0 items-center gap-1">
                    <TriangleAlertIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-app-warning"
                    />
                    <AlertTitle className="text-xs leading-4 font-medium text-foreground">
                      {t('connection.sudo.runnerDraftBlockedTitle')}
                    </AlertTitle>
                  </div>
                  <AlertDescription className="pl-[18px] text-xs leading-5 text-muted-foreground">
                    {t('connection.sudo.runnerDraftHint')}
                  </AlertDescription>
                  <div className="flex flex-wrap items-center gap-1.5 pl-[18px] pt-0.5">
                    <Button
                      type="button"
                      size="xs"
                      variant="soft"
                      className="bg-app-warning/15 text-app-warning hover:bg-app-warning/25 active:bg-app-warning/30"
                      disabled={saving}
                      onClick={enableRunnerFromBanner}
                    >
                      {t('connection.sudo.enableRunner')}
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="soft"
                      disabled={saving}
                      onClick={clearAllOperations}
                    >
                      {t('connection.sudo.clearAll')}
                    </Button>
                  </div>
                </Alert>
              )}

              <Card size="sm" radius="compact" variant="outline" data-testid="connection-sudo-runner-card">
                <CardHeader className="gap-x-3">
                  <CardTitle>
                    <label htmlFor={`${id}-runner`} className="cursor-pointer">
                      {t('connection.sudo.runnerEnabled')}
                    </label>
                  </CardTitle>
                  <CardDescription className="text-xs leading-5">{t('connection.sudo.runnerHint')}</CardDescription>
                  <CardAction>
                    <Switch
                      id={`${id}-runner`}
                      aria-label={t('connection.sudo.runnerEnabled')}
                      checked={runnerEnabled}
                      disabled={saving || (isRootProfile && !runnerEnabled)}
                      onCheckedChange={setRunnerEnabled}
                    />
                  </CardAction>
                </CardHeader>
                {runnerEnabled && (
                  <CardContent>
                    <FieldGroup className="gap-2">
                      <div className="grid grid-cols-1 gap-2 @min-[24rem]/sudo-dialog:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                        <Field>
                          <FieldLabel htmlFor={`${id}-runner-port`}>{t('connection.sudo.runnerPort')}</FieldLabel>
                          <Input
                            id={`${id}-runner-port`}
                            type="number"
                            min={1}
                            max={65535}
                            disabled={saving}
                            aria-invalid={(submitted || runner.port.length > 0) && runnerErrors.port !== null ? true : undefined}
                            placeholder={t('connection.sudo.runnerPortPlaceholder')}
                            value={runner.port}
                            onChange={(event) => setRunner({ ...runner, port: event.target.value })}
                          />
                          {(submitted || runner.port.length > 0) && runnerErrors.port && (
                            <p role="alert" className="text-xs text-destructive">
                              {runnerErrors.port === 'samePort'
                                ? t('connection.sudo.inline.runnerSamePort', { port: policy.port })
                                : t('connection.sudo.inline.runnerPortInvalid')}
                            </p>
                          )}
                        </Field>
                        <Field>
                          <FieldLabel htmlFor={`${id}-runner-user`}>{t('connection.sudo.runnerUser')}</FieldLabel>
                          <Input
                            id={`${id}-runner-user`}
                            autoComplete="off"
                            disabled={saving}
                            maxLength={32}
                            aria-invalid={(submitted || runner.username.length > 0) && runnerErrors.username !== null ? true : undefined}
                            placeholder={t('connection.sudo.runnerUserPlaceholder')}
                            value={runner.username}
                            onChange={(event) => setRunner({ ...runner, username: event.target.value })}
                          />
                          {(submitted || runner.username.length > 0) && runnerErrors.username && (
                            <p role="alert" className="text-xs text-destructive">
                              {runnerErrors.username === 'root'
                                ? t('connection.sudo.inline.runnerUserRoot')
                                : runnerErrors.username === 'sameUser'
                                  ? t('connection.sudo.inline.runnerSameUser', { username: policy.username })
                                  : t('connection.sudo.inline.runnerUserInvalid')}
                            </p>
                          )}
                        </Field>
                      </div>
                      <Field>
                        <FieldLabel htmlFor={`${id}-runner-key`}>{t('connection.sudo.runnerKey')}</FieldLabel>
                        <Input
                          id={`${id}-runner-key`}
                          autoComplete="off"
                          spellCheck={false}
                          className="font-mono text-xs"
                          disabled={saving}
                          maxLength={50}
                          aria-invalid={(submitted || runner.hostKeySha256.length > 0) && runnerErrors.hostKeySha256 !== null ? true : undefined}
                          placeholder={t('connection.sudo.runnerKeyPlaceholder')}
                          value={runner.hostKeySha256}
                          onChange={(event) => setRunner({ ...runner, hostKeySha256: event.target.value })}
                        />
                        {(submitted || runner.hostKeySha256.length > 0) && runnerErrors.hostKeySha256 && (
                          <p role="alert" className="text-xs text-destructive">
                            {t('connection.sudo.inline.runnerKeyInvalid')}
                          </p>
                        )}
                      </Field>
                    </FieldGroup>
                  </CardContent>
                )}
              </Card>

              <Card size="sm" radius="compact" variant="outline" data-testid="connection-sudo-operations-card">
                <CardHeader className="gap-x-3 gap-y-1.5 has-data-[slot=card-action]:grid-cols-1 @min-[24rem]/sudo-dialog:gap-y-1 @min-[24rem]/sudo-dialog:has-data-[slot=card-action]:grid-cols-[1fr_auto]">
                  <CardTitle className="flex items-center gap-1.5 self-center">
                    <span>{t('connection.sudo.operationsHeading')}</span>
                    {draft.length > 0 && (
                      <Badge variant="secondary" size="sm" className="tabular-nums">
                        {draft.length}
                      </Badge>
                    )}
                  </CardTitle>
                  <CardDescription className="col-span-full text-xs leading-5">{t('connection.sudo.description')}</CardDescription>
                  <CardAction className="col-start-1 row-span-1 row-start-3 flex flex-wrap items-center gap-1.5 justify-self-start @min-[24rem]/sudo-dialog:col-start-2 @min-[24rem]/sudo-dialog:row-start-1 @min-[24rem]/sudo-dialog:self-center @min-[24rem]/sudo-dialog:justify-self-end">
                    {draft.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="rounded-lg text-muted-foreground hover:text-foreground"
                        disabled={saving}
                        onClick={toggleAllExpanded}
                      >
                        {t(hasExpandedOperations ? 'connection.sudo.collapseAll' : 'connection.sudo.expandAll')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="soft"
                      size="sm"
                      disabled={saving || isRootProfile || draft.length >= MAX_OPERATIONS}
                      onClick={addBlankOperation}
                    >
                      {t('connection.sudo.add')}
                    </Button>
                  </CardAction>
                </CardHeader>

                <CardContent className="flex flex-col gap-2.5">
                  {runnerEnabled && draft.length === 0 && (
                    <Alert variant="warning" surface="plain" size="sm" role="alert" data-testid="connection-sudo-runner-empty-alert">
                      <TriangleAlertIcon aria-hidden="true" />
                      <AlertDescription>{t('connection.sudo.runnerEmptyWarning')}</AlertDescription>
                    </Alert>
                  )}

                  {draft.length === 0 ? (
                    <div className="flex flex-col gap-2.5 rounded-lg border border-dashed border-app-border px-3 py-3">
                      <p className="text-xs text-muted-foreground">{t('connection.sudo.empty')}</p>
                      {!isRootProfile && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                            <SparklesIcon aria-hidden="true" className="size-3" />
                            <span>{t('connection.sudo.presetsLabel')}</span>
                          </span>
                          {SUDO_PRESETS.map((preset) => (
                            <Button
                              key={preset.baseId}
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={saving}
                              onClick={() => addPreset(preset)}
                            >
                              {t(preset.labelKey)}
                            </Button>
                          ))}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div
                      className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background/40"
                      data-testid="connection-sudo-operations-list"
                    >
                      {draft.map((operation, index) => {
                        const isOpen = expandedKeys.has(operation.key);
                        const err = operationErrors[index];
                        const showLabelError = (submitted || operation.label.length > 0) && err?.labelError !== null;
                        const showCommandError = (submitted || operation.command.length > 0) && err?.commandError !== null;
                        const showIdError = (submitted || operation.id.length > 0) && err?.idError !== null;
                        const hasVisibleError = showLabelError || showCommandError || showIdError;
                        const displayLabel = operation.label.trim() || t('connection.sudo.operation', { index: index + 1 });
                        const displayId = operation.id.trim();
                        const displayCommand = operation.command.trim();

                        const commandErrorKey = err?.commandError === 'notAbsolute'
                          ? 'connection.sudo.inline.commandAbsolute'
                          : err?.commandError === 'privilegeProgram'
                            ? 'connection.sudo.inline.commandNoSudo'
                            : err?.commandError === 'shellSyntax'
                              ? 'connection.sudo.inline.commandNoShell'
                              : 'connection.sudo.inline.commandRequired';

                        const idErrorKey = err?.idError === 'duplicate'
                          ? 'connection.sudo.inline.idDuplicate'
                          : 'connection.sudo.inline.idFormat';

                        return (
                          <Collapsible
                            key={operation.key}
                            open={isOpen}
                            onOpenChange={(nextOpen) => toggleExpanded(operation.key, nextOpen)}
                            className="@container/sudo-op"
                            data-testid={`connection-sudo-operation-${index}`}
                          >
                            <div
                              className={cn(
                                'flex items-start gap-1 pr-2 transition-colors',
                                isOpen ? 'bg-muted/30' : 'hover:bg-muted/30',
                              )}
                              data-testid={`connection-sudo-operation-header-${index}`}
                            >
                              <CollapsibleTrigger
                                type="button"
                                className="grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-1 gap-y-0.5 py-2 pr-1 pl-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                              >
                                <ChevronRightIcon
                                  aria-hidden="true"
                                  className={cn(
                                    'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
                                    isOpen && 'rotate-90',
                                  )}
                                />
                                <div className="flex h-6 min-w-0 items-center gap-1.5">
                                  <span
                                    className={cn(
                                      'truncate text-xs leading-4 font-medium',
                                      operation.label.trim() ? 'text-foreground' : 'text-muted-foreground',
                                    )}
                                  >
                                    {displayLabel}
                                  </span>
                                  {displayId && (
                                    <Badge
                                      variant="secondary"
                                      size="sm"
                                      className="max-w-36 shrink-0 truncate font-mono font-normal text-muted-foreground"
                                    >
                                      {displayId}
                                    </Badge>
                                  )}
                                  {!isOpen && hasVisibleError && (
                                    <Badge variant="destructive" size="sm">
                                      {t('connection.sudo.needsAttention')}
                                    </Badge>
                                  )}
                                </div>
                                {!isOpen && (
                                  <code
                                    className={cn(
                                      'col-start-2 block truncate pb-0.5 font-mono text-[11px] leading-4',
                                      displayCommand ? 'text-muted-foreground' : 'italic text-muted-foreground/70',
                                    )}
                                  >
                                    {displayCommand || t('connection.sudo.commandEmpty')}
                                  </code>
                                )}
                              </CollapsibleTrigger>
                              <div className="flex shrink-0 items-center py-2">
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <Button
                                        size="icon-xs"
                                        type="button"
                                        variant="ghost"
                                        className="shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                        disabled={saving}
                                        aria-label={t('connection.sudo.removeOperation', { index: index + 1 })}
                                        onClick={() => removeOperation(operation.key)}
                                      />
                                    }
                                  >
                                    <Trash2Icon aria-hidden="true" />
                                  </TooltipTrigger>
                                  <TooltipContent>{t('connection.sudo.remove')}</TooltipContent>
                                </Tooltip>
                              </div>
                            </div>

                            <CollapsibleContent className="border-t border-border/60 bg-background/50 px-3 py-2.5">
                              <FieldGroup className="grid grid-cols-1 gap-2.5 @min-[26rem]/sudo-op:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
                                <Field data-invalid={showLabelError || undefined} data-disabled={saving || undefined}>
                                  <FieldLabel htmlFor={`${id}-${operation.key}-label`}>
                                    {t('connection.sudo.field.label')}
                                  </FieldLabel>
                                  <Input
                                    id={`${id}-${operation.key}-label`}
                                    value={operation.label}
                                    onChange={(event) => update(operation.key, 'label', event.target.value)}
                                    placeholder={t('connection.sudo.field.labelPlaceholder')}
                                    aria-invalid={showLabelError || undefined}
                                    disabled={saving}
                                    autoComplete="off"
                                    maxLength={120}
                                  />
                                  <FieldError>
                                    {showLabelError ? t('connection.sudo.inline.labelRequired') : null}
                                  </FieldError>
                                </Field>

                                <Field data-invalid={showIdError || undefined} data-disabled={saving || undefined}>
                                  <div className="flex items-center gap-1">
                                    <FieldLabel htmlFor={`${id}-${operation.key}-id`}>
                                      {t('connection.sudo.field.id')}
                                    </FieldLabel>
                                    <Tooltip>
                                      <TooltipTrigger
                                        render={
                                          <button
                                            type="button"
                                            className="inline-flex items-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                            aria-label={t('connection.sudo.field.idHint')}
                                          />
                                        }
                                      >
                                        <InfoIcon aria-hidden="true" className="size-3" />
                                      </TooltipTrigger>
                                      <TooltipContent>{t('connection.sudo.field.idHint')}</TooltipContent>
                                    </Tooltip>
                                  </div>
                                  <Input
                                    id={`${id}-${operation.key}-id`}
                                    value={operation.id}
                                    onChange={(event) => update(operation.key, 'id', event.target.value)}
                                    placeholder={t('connection.sudo.field.idPlaceholder')}
                                    aria-invalid={showIdError || undefined}
                                    className="font-mono text-xs"
                                    disabled={saving}
                                    autoComplete="off"
                                    spellCheck={false}
                                    maxLength={64}
                                  />
                                  <FieldError>
                                    {showIdError ? t(idErrorKey) : null}
                                  </FieldError>
                                </Field>

                                <Field
                                  className="col-span-full"
                                  data-invalid={showCommandError || undefined}
                                  data-disabled={saving || undefined}
                                >
                                  <FieldLabel htmlFor={`${id}-${operation.key}-command`}>
                                    {t('connection.sudo.field.command')}
                                  </FieldLabel>
                                  <Input
                                    id={`${id}-${operation.key}-command`}
                                    value={operation.command}
                                    onChange={(event) => update(operation.key, 'command', event.target.value)}
                                    placeholder={t('connection.sudo.field.commandPlaceholder')}
                                    aria-invalid={showCommandError || undefined}
                                    className="font-mono text-xs"
                                    disabled={saving}
                                    autoComplete="off"
                                    spellCheck={false}
                                    maxLength={2048}
                                  />
                                  <FieldError>
                                    {showCommandError ? t(commandErrorKey) : null}
                                  </FieldError>
                                </Field>
                              </FieldGroup>
                            </CollapsibleContent>
                          </Collapsible>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            </form>
          )}
        </CompactDialogBody>
        <CompactDialogFooter>
          <Button variant="outline" size="sm" disabled={saving} onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
          <Button
            type="submit"
            form={id}
            size="sm"
            disabled={
              !policy
              || saving
              || (isRootProfile && draft.length > 0)
              || (isRootProfile && policy.operations.length === 0 && policy.runner === null)
            }
          >
            {saving && <Spinner data-icon="inline-start" aria-hidden="true" />}
            {t('common.save')}
          </Button>
        </CompactDialogFooter>
      </CompactDialogContent>
    </Dialog>
  );
}
