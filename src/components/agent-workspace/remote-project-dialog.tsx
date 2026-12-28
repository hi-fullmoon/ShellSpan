import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CornerDownLeftIcon,
  FolderIcon,
  FolderOpenIcon,
  RotateCwIcon,
  ServerIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@/components/ui/combobox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { classifyError, getErrorMessage, getLocalizedErrorMessage } from '@/lib/error';
import {
  buildRemoteConnectionRequest,
  invokeListRemoteDirectory,
  invokeSupersedeRemoteDirectoryRequest,
  isTauriRuntime,
  parseRemoteFsError,
} from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import { useProfileStore } from '@/stores/profileStore';
import type { RemoteProjectInput } from '@/stores/workbenchWorkspaceStore';
import type { ConnectionProfile } from '@/types';

export interface RemoteProjectDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialProfileId?: string | null;
  readonly initialPath?: string | null;
  readonly mode?: 'add' | 'rebind';
  readonly onConfirm: (input: RemoteProjectInput) => void;
}

interface HostOption {
  readonly profile: ConnectionProfile;
  readonly label: string;
  readonly endpoint: string;
  readonly searchText: string;
}

interface TreeRow {
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly parentPath: string | null;
  readonly expanded: boolean;
  readonly loading: boolean;
  readonly error: string | null;
}

const REQUEST_KEY = 'agent-workspace-remote-project-dialog';
const DIRECTORY_REQUEST_SUPERSEDED_MESSAGE = 'remote directory request superseded';
const DIRECTORY_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function normalizeRemotePathInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/u, '');
}

function parentRemotePath(path: string): string | null {
  const normalized = normalizeRemotePathInput(path);
  if (normalized === '/') return null;
  const idx = normalized.lastIndexOf('/');
  if (idx <= 0) return '/';
  return normalized.slice(0, idx);
}

function joinRemotePath(parent: string, name: string): string {
  const base = normalizeRemotePathInput(parent);
  return base === '/' ? `/${name}` : `${base}/${name}`;
}

function ancestorRemotePaths(path: string): string[] {
  const normalized = normalizeRemotePathInput(path);
  const parts = normalized.split('/').filter(Boolean);
  const result = ['/'];
  let current = '';
  for (const part of parts) {
    current = `${current}/${part}`;
    result.push(current);
  }
  return result;
}

function isValidRemoteAbsolutePath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('\\') || /[\x00-\x1f\x7f]/u.test(trimmed)) {
    return false;
  }
  const normalized = normalizeRemotePathInput(trimmed);
  if (normalized === '/') return true;
  return !normalized
    .split('/')
    .slice(1)
    .some((part) => part === '' || part === '.' || part === '..');
}

function isSupersededRemoteDirError(error: unknown): boolean {
  const parsed = parseRemoteFsError(error);
  return parsed?.type === 'Other'
    && parsed.payload.message === DIRECTORY_REQUEST_SUPERSEDED_MESSAGE;
}

function formatRemoteDirError(
  error: unknown,
  targetPath: string,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const parsed = parseRemoteFsError(error);
  if (parsed) {
    if (parsed.type === 'HostKeyUnknown') {
      return t('dialog.hostKeyUnknown.message', {
        host: parsed.payload.host,
        port: String(parsed.payload.port),
      });
    }
    if (parsed.type === 'HostKeyMismatch') {
      return t('dialog.hostKeyMismatch.message', {
        host: parsed.payload.host,
        port: String(parsed.payload.port),
      });
    }
  }

  const raw = getErrorMessage(error);
  const localized = getLocalizedErrorMessage(error);
  if (localized !== raw) {
    return localized;
  }

  const normalized = raw.toLowerCase();
  if (normalized.includes('not a directory')) {
    return t('sftp.nav.error.notDirectory', { path: targetPath });
  }

  const classification = classifyError(error);
  if (
    classification.category === 'not-found'
    || normalized.includes('cannot find the file specified')
    || normalized.includes('cannot find the path specified')
  ) {
    return t('sftp.nav.error.notFound', { path: targetPath });
  }
  if (classification.category === 'permission') {
    return t('sftp.nav.error.permissionDenied', { path: targetPath });
  }
  if (classification.category !== 'unknown') {
    return t(classification.messageKey);
  }
  return t('sftp.nav.error.openFailed', { path: targetPath });
}

export function RemoteProjectDialog({
  open,
  onOpenChange,
  initialProfileId = null,
  initialPath = null,
  mode = 'add',
  onConfirm,
}: RemoteProjectDialogProps): React.ReactNode {
  const { t } = useI18n();
  const profiles = useProfileStore((state) => state.profiles);
  const requestIdRef = useRef(0);
  const generationRef = useRef(0);
  const activeRequestsRef = useRef<Map<string, number>>(new Map());
  const wasOpenRef = useRef(false);
  const treeContainerRef = useRef<HTMLDivElement>(null);

  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [pathInput, setPathInput] = useState<string>('/');
  const [pathError, setPathError] = useState<string | null>(null);
  const [selectedTreePath, setSelectedTreePath] = useState<string>('/');
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(() => new Set(['/']));
  const [childrenByPath, setChildrenByPath] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [loadingPaths, setLoadingPaths] = useState<ReadonlySet<string>>(() => new Set());
  const [errorByPath, setErrorByPath] = useState<Readonly<Record<string, string>>>({});
  const [manualRefreshing, setManualRefreshing] = useState(false);

  const hostOptions = useMemo<readonly HostOption[]>(
    () => profiles.map((profile) => {
      const displayName = profile.name?.trim();
      const endpoint = `${profile.username}@${profile.host}:${profile.port}`;
      const label = displayName && displayName.length > 0 ? displayName : endpoint;
      const searchText = [displayName, profile.host, profile.username, String(profile.port), profile.group]
        .filter(Boolean)
        .join(' ');
      return { profile, label, endpoint, searchText };
    }),
    [profiles],
  );

  const selectedHostOption = useMemo(
    () => hostOptions.find((option) => option.profile.id === selectedProfileId) ?? null,
    [hostOptions, selectedProfileId],
  );

  const selectedProfile = selectedHostOption?.profile ?? null;

  const cancelPendingRequests = useCallback(() => {
    generationRef.current += 1;
    if (activeRequestsRef.current.size > 0 && isTauriRuntime()) {
      for (const [requestKey, activeId] of activeRequestsRef.current) {
        void invokeSupersedeRemoteDirectoryRequest(requestKey, activeId + 1).catch(() => {});
      }
    }
    activeRequestsRef.current.clear();
  }, []);

  const loadDirectory = useCallback(async (
    profile: ConnectionProfile,
    rawPath: string,
    generation: number,
  ): Promise<{ readonly ok: boolean; readonly error?: string }> => {
    if (!isTauriRuntime()) return { ok: false };
    const targetPath = normalizeRemotePathInput(rawPath);
    if (!isValidRemoteAbsolutePath(targetPath)) return { ok: false };

    const requestKey = `${REQUEST_KEY}:${targetPath}`;
    const requestId = requestIdRef.current + 2;
    requestIdRef.current = requestId;
    activeRequestsRef.current.set(requestKey, requestId);

    setLoadingPaths((prev) => {
      const next = new Set(prev);
      next.add(targetPath);
      return next;
    });
    setErrorByPath((prev) => {
      if (!(targetPath in prev)) return prev;
      const next = { ...prev };
      delete next[targetPath];
      return next;
    });

    try {
      const authenticatedProfile = await useProfileStore.getState().ensurePassword(profile);
      if (generationRef.current !== generation) return { ok: false };
      const listing = await invokeListRemoteDirectory({
        ...buildRemoteConnectionRequest(authenticatedProfile),
        path: targetPath,
        requestKey,
        requestId,
      });
      if (generationRef.current !== generation) return { ok: false };
      const nextDirs = listing.entries
        .filter((entry) => entry.kind === 'directory' && entry.name !== '.' && entry.name !== '..')
        .map((entry) => entry.name)
        .sort((a, b) => DIRECTORY_COLLATOR.compare(a, b));
      setChildrenByPath((prev) => ({ ...prev, [targetPath]: nextDirs }));
      return { ok: true };
    } catch (error: unknown) {
      if (generationRef.current !== generation || isSupersededRemoteDirError(error)) {
        return { ok: false };
      }
      const message = formatRemoteDirError(error, targetPath, t);
      setErrorByPath((prev) => ({ ...prev, [targetPath]: message }));
      return { ok: false, error: message };
    } finally {
      if (activeRequestsRef.current.get(requestKey) === requestId) {
        activeRequestsRef.current.delete(requestKey);
      }
      if (generationRef.current === generation) {
        setLoadingPaths((prev) => {
          if (!prev.has(targetPath)) return prev;
          const next = new Set(prev);
          next.delete(targetPath);
          return next;
        });
      }
    }
  }, [t]);

  const resetAndLoadHost = useCallback((profile: ConnectionProfile | null, targetPath: string) => {
    cancelPendingRequests();
    const generation = generationRef.current;
    const normalized = isValidRemoteAbsolutePath(targetPath)
      ? normalizeRemotePathInput(targetPath)
      : '/';
    setChildrenByPath({});
    setErrorByPath({});
    setLoadingPaths(new Set());
    setExpandedPaths(new Set(ancestorRemotePaths(normalized)));
    setSelectedTreePath(normalized);
    if (!profile || !isTauriRuntime()) return;
    const ancestors = ancestorRemotePaths(normalized);
    void (async () => {
      for (const dir of ancestors) {
        if (generationRef.current !== generation) return;
        const result = await loadDirectory(profile, dir, generation);
        if (!result.ok) return;
      }
    })();
  }, [cancelPendingRequests, loadDirectory]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      cancelPendingRequests();
      setManualRefreshing(false);
      return;
    }
    if (!justOpened) return;
    const currentProfiles = useProfileStore.getState().profiles;
    const fallbackProfile = (initialProfileId
      ? currentProfiles.find((p) => p.id === initialProfileId)
      : undefined) ?? currentProfiles[0] ?? null;
    const nextPath = initialPath?.trim() || '/';
    setSelectedProfileId(fallbackProfile?.id ?? '');
    setPathInput(nextPath);
    setPathError(null);
    resetAndLoadHost(fallbackProfile, nextPath);
  }, [cancelPendingRequests, initialPath, initialProfileId, open, resetAndLoadHost]);

  useEffect(() => {
    if (!open || !selectedProfileId) return;
    if (profiles.some((profile) => profile.id === selectedProfileId)) return;
    const fallback = profiles[0] ?? null;
    setSelectedProfileId(fallback?.id ?? '');
    resetAndLoadHost(fallback, pathInput);
  }, [open, pathInput, profiles, resetAndLoadHost, selectedProfileId]);

  useEffect(() => () => {
    cancelPendingRequests();
  }, [cancelPendingRequests]);

  const handleSelectHost = useCallback((option: HostOption | null) => {
    if (!option) {
      cancelPendingRequests();
      setSelectedProfileId('');
      setChildrenByPath({});
      setErrorByPath({});
      setLoadingPaths(new Set());
      return;
    }
    if (option.profile.id === selectedProfileId) return;
    setSelectedProfileId(option.profile.id);
    setPathError(null);
    setPathInput('/');
    resetAndLoadHost(option.profile, '/');
  }, [cancelPendingRequests, resetAndLoadHost, selectedProfileId]);

  const handleToggleExpand = useCallback((path: string) => {
    const normalized = normalizeRemotePathInput(path);
    const isExpanded = expandedPaths.has(normalized);
    if (isExpanded) {
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        next.delete(normalized);
        return next;
      });
      return;
    }
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      next.add(normalized);
      return next;
    });
    if (selectedProfile && !(normalized in childrenByPath) && !loadingPaths.has(normalized)) {
      void loadDirectory(selectedProfile, normalized, generationRef.current);
    }
  }, [childrenByPath, expandedPaths, loadDirectory, loadingPaths, selectedProfile]);

  const handleSelectTreeNode = useCallback((path: string) => {
    const normalized = normalizeRemotePathInput(path);
    setSelectedTreePath(normalized);
    setPathInput(normalized);
    setPathError(null);
  }, []);

  const handleJumpToPath = useCallback(async () => {
    if (!selectedProfile) return;
    if (!isValidRemoteAbsolutePath(pathInput)) {
      setPathError(t('agentWorkspace.remoteProject.invalidPath'));
      return;
    }
    const normalized = normalizeRemotePathInput(pathInput);
    setPathError(null);
    setPathInput(normalized);
    const ancestors = ancestorRemotePaths(normalized);
    const generation = generationRef.current;
    for (const dir of ancestors) {
      if (generationRef.current !== generation) return;
      if (dir in childrenByPath && dir !== normalized) continue;
      const result = await loadDirectory(selectedProfile, dir, generation);
      if (!result.ok) {
        if (result.error && generationRef.current === generation) {
          setPathError(result.error);
        }
        return;
      }
    }
    if (generationRef.current !== generation) return;
    setSelectedTreePath(normalized);
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      for (const dir of ancestors) next.add(dir);
      return next;
    });
  }, [childrenByPath, loadDirectory, pathInput, selectedProfile, t]);

  const handleRefresh = useCallback(async () => {
    if (!selectedProfile || !isTauriRuntime() || manualRefreshing) return;
    const target = isValidRemoteAbsolutePath(selectedTreePath)
      ? normalizeRemotePathInput(selectedTreePath)
      : '/';
    const generation = generationRef.current;
    setManualRefreshing(true);
    try {
      if (!('/' in childrenByPath)) {
        const ancestors = ancestorRemotePaths(target);
        setExpandedPaths((prev) => {
          const next = new Set(prev);
          for (const dir of ancestors) next.add(dir);
          return next;
        });
        for (const dir of ancestors) {
          if (generationRef.current !== generation) return;
          const result = await loadDirectory(selectedProfile, dir, generation);
          if (!result.ok) return;
        }
        return;
      }
      await loadDirectory(selectedProfile, target, generation);
      if (generationRef.current !== generation) return;
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        next.add(target);
        return next;
      });
    } finally {
      setManualRefreshing(false);
    }
  }, [childrenByPath, loadDirectory, manualRefreshing, selectedProfile, selectedTreePath]);

  const visibleRows = useMemo<readonly TreeRow[]>(() => {
    const rows: TreeRow[] = [];
    const visit = (path: string, name: string, depth: number, parentPath: string | null) => {
      const expanded = expandedPaths.has(path);
      const loading = loadingPaths.has(path);
      const error = errorByPath[path] ?? null;
      rows.push({ path, name, depth, parentPath, expanded, loading, error });
      if (!expanded) return;
      const children = childrenByPath[path];
      if (!children) return;
      for (const childName of children) {
        visit(joinRemotePath(path, childName), childName, depth + 1, path);
      }
    };
    visit('/', '/', 0, null);
    return rows;
  }, [childrenByPath, errorByPath, expandedPaths, loadingPaths]);

  const handleConfirm = useCallback(() => {
    if (!selectedProfile) return;
    if (!isValidRemoteAbsolutePath(pathInput)) {
      setPathError(t('agentWorkspace.remoteProject.invalidPath'));
      return;
    }
    const normalized = normalizeRemotePathInput(pathInput);
    const alias = selectedProfile.name?.trim();
    onConfirm({
      profileId: selectedProfile.id,
      path: normalized,
      host: selectedProfile.host,
      port: selectedProfile.port,
      username: selectedProfile.username,
      ...(alias ? { alias } : {}),
    });
    onOpenChange(false);
  }, [onConfirm, onOpenChange, pathInput, selectedProfile, t]);

  const handleTreeKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (visibleRows.length === 0) return;
    const currentIndex = visibleRows.findIndex((row) => row.path === selectedTreePath);
    const activeRow = currentIndex >= 0 ? visibleRows[currentIndex] : visibleRows[0];
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const nextRow = visibleRows[Math.min(visibleRows.length - 1, currentIndex + 1)];
      if (nextRow) handleSelectTreeNode(nextRow.path);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prevRow = visibleRows[Math.max(0, currentIndex - 1)];
      if (prevRow) handleSelectTreeNode(prevRow.path);
    } else if (event.key === 'ArrowRight' && activeRow) {
      event.preventDefault();
      if (!activeRow.expanded) {
        handleToggleExpand(activeRow.path);
      } else {
        const nextRow = visibleRows[currentIndex + 1];
        if (nextRow && nextRow.parentPath === activeRow.path) {
          handleSelectTreeNode(nextRow.path);
        }
      }
    } else if (event.key === 'ArrowLeft' && activeRow) {
      event.preventDefault();
      if (activeRow.expanded && activeRow.path !== '/') {
        handleToggleExpand(activeRow.path);
      } else if (activeRow.parentPath) {
        handleSelectTreeNode(activeRow.parentPath);
      } else {
        const fallbackParent = parentRemotePath(activeRow.path);
        if (fallbackParent) handleSelectTreeNode(fallbackParent);
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      handleConfirm();
    }
  }, [handleConfirm, handleSelectTreeNode, handleToggleExpand, selectedTreePath, visibleRows]);

  const rootError = errorByPath['/'] ?? null;
  const rootLoading = loadingPaths.has('/');
  const rootLoaded = '/' in childrenByPath;

  const footerPreview = selectedHostOption
    ? `${selectedHostOption.label}:${isValidRemoteAbsolutePath(pathInput) ? normalizeRemotePathInput(pathInput) : pathInput.trim() || '/'}`
    : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange} disablePointerDismissal>
      <DialogContent className="flex h-[min(560px,84vh)] flex-col gap-3.5 bg-app-surface sm:max-w-[560px]">
        <DialogHeader className="shrink-0">
          <DialogTitle>
            {mode === 'rebind'
              ? t('agentWorkspace.remoteProject.rebindTitle')
              : t('agentWorkspace.remoteProject.addTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'rebind'
              ? t('agentWorkspace.remoteProject.rebindDescription')
              : t('agentWorkspace.remoteProject.addDescription')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-1 -mx-1">
          {/* Searchable SSH Host Picker */}
          <Field className="shrink-0">
            <FieldLabel htmlFor="remote-project-host-combobox">
              {t('agentWorkspace.remoteProject.hostLabel')}
            </FieldLabel>
            <Combobox
              items={hostOptions}
              value={selectedHostOption}
              isItemEqualToValue={(a, b) => a.profile.id === b.profile.id}
              itemToStringLabel={(option) => option.label}
              itemToStringValue={(option) => option.searchText}
              filter={(option, query) => {
                const needle = query.trim().toLowerCase();
                if (!needle) return true;
                return option.searchText.toLowerCase().includes(needle);
              }}
              onValueChange={handleSelectHost}
              disabled={profiles.length === 0}
            >
              <ComboboxInput
                id="remote-project-host-combobox"
                className="w-full"
                placeholder={
                  profiles.length === 0
                    ? t('agentWorkspace.remoteProject.noHostsPlaceholder')
                    : t('agentWorkspace.remoteProject.hostPlaceholder')
                }
                showClear={Boolean(selectedHostOption)}
                disabled={profiles.length === 0}
              />
              <ComboboxContent>
                <ComboboxEmpty>{t('agentWorkspace.remoteProject.hostNoResults')}</ComboboxEmpty>
                <ComboboxList>
                  {(option: HostOption) => (
                    <ComboboxItem
                      key={option.profile.id}
                      value={option}
                      className="py-1.5"
                    >
                      <ServerIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-xs font-medium text-foreground">{option.label}</span>
                        <span className="truncate font-mono text-[11px] text-muted-foreground">{option.endpoint}</span>
                      </div>
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
          </Field>

          {/* Path Input (strict h-8 parity via InputGroup) */}
          <Field className="shrink-0" data-invalid={pathError ? 'true' : undefined}>
            <FieldLabel htmlFor="remote-project-path-input">
              {t('agentWorkspace.remoteProject.pathLabel')}
            </FieldLabel>
            <InputGroup className="w-full">
              <InputGroupInput
                id="remote-project-path-input"
                value={pathInput}
                onChange={(event) => {
                  setPathInput(event.target.value);
                  if (pathError) setPathError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleJumpToPath();
                  }
                }}
                placeholder="/srv/app"
                aria-invalid={Boolean(pathError)}
                className="font-mono text-xs text-foreground"
              />
              <InputGroupAddon align="inline-end" className="gap-0.5">
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <InputGroupButton
                        size="icon-xs"
                        variant="ghost"
                        disabled={!selectedProfile || !isTauriRuntime()}
                        aria-label={t('agentWorkspace.remoteProject.goToPath')}
                        onClick={() => void handleJumpToPath()}
                      />
                    )}
                  >
                    <CornerDownLeftIcon className="size-3.5" aria-hidden="true" />
                  </TooltipTrigger>
                  <TooltipContent>{t('agentWorkspace.remoteProject.goToPath')}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger
                    render={(
                      <InputGroupButton
                        size="icon-xs"
                        variant="ghost"
                        disabled={!selectedProfile || manualRefreshing || !isTauriRuntime()}
                        aria-label={t('agentWorkspace.remoteProject.refreshDir')}
                        onClick={() => void handleRefresh()}
                      />
                    )}
                  >
                    <RotateCwIcon
                      className={cn('size-3.5', manualRefreshing && 'animate-spin')}
                      aria-hidden="true"
                    />
                  </TooltipTrigger>
                  <TooltipContent>{t('agentWorkspace.remoteProject.refreshDir')}</TooltipContent>
                </Tooltip>
              </InputGroupAddon>
            </InputGroup>
            {pathError && <FieldError className="wrap-anywhere">{pathError}</FieldError>}
          </Field>

          {/* Fixed-height Directory Tree (zero layout shift across all states) */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border/70 bg-muted/15">
            <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-2.5 text-xs text-muted-foreground">
              <span className="min-w-0 truncate font-medium">
                {t('agentWorkspace.remoteProject.treeLabel')}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                {loadingPaths.size > 0 && <Spinner className="size-3" aria-hidden="true" />}
              </span>
            </div>

            {profiles.length === 0 ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground">
                <p>{t('agentWorkspace.remoteProject.noHostsHint')}</p>
              </div>
            ) : !selectedProfile ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground">
                <p>{t('agentWorkspace.remoteProject.hostPlaceholder')}</p>
              </div>
            ) : rootLoading && !rootLoaded ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs text-muted-foreground">
                <Spinner className="size-4" aria-hidden="true" />
                <span>{t('agentWorkspace.remoteProject.loadingDir')}</span>
              </div>
            ) : rootError && !rootLoaded ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center text-xs">
                <p className="max-w-sm text-destructive wrap-anywhere">{rootError}</p>
                <p className="max-w-sm text-muted-foreground">
                  {t('agentWorkspace.remoteProject.loadFailedKeepInput')}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleRefresh()}
                >
                  {t('agentWorkspace.remoteProject.retry')}
                </Button>
              </div>
            ) : (
              <ScrollArea className="min-h-0 flex-1">
                <ScrollAreaContent
                  ref={treeContainerRef}
                  role="tree"
                  aria-label={t('agentWorkspace.remoteProject.treeLabel')}
                  tabIndex={0}
                  onKeyDown={handleTreeKeyDown}
                  className="flex flex-col gap-0.5 p-1.5 outline-none group-data-[has-overflow-y]/scroll-area:pr-3"
                >
                  {visibleRows.map((row) => {
                    const isSelected = row.path === selectedTreePath;
                    const childList = childrenByPath[row.path];
                    const isEmptyExpanded = row.expanded && !row.loading && !row.error && childList && childList.length === 0;
                    return (
                      <div key={row.path} className="flex flex-col">
                        <div
                          role="treeitem"
                          aria-expanded={row.expanded}
                          aria-selected={isSelected}
                          onClick={() => {
                            handleSelectTreeNode(row.path);
                            treeContainerRef.current?.focus();
                          }}
                          onDoubleClick={() => handleToggleExpand(row.path)}
                          style={{ paddingLeft: `${6 + row.depth * 16}px` }}
                          className={cn(
                            'flex h-7 w-full min-w-0 cursor-default items-center gap-1 rounded-md pr-2 text-xs transition-colors select-none',
                            isSelected
                              ? 'bg-app-tab-active text-app-tab-accent'
                              : 'text-foreground hover:bg-accent',
                          )}
                        >
                          <button
                            type="button"
                            tabIndex={-1}
                            aria-label={t(
                              row.expanded
                                ? 'agentWorkspace.remoteProject.collapseDir'
                                : 'agentWorkspace.remoteProject.expandDir',
                              { name: row.name },
                            )}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleToggleExpand(row.path);
                            }}
                            className="flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground"
                          >
                            {row.loading ? (
                              <Spinner className="size-3" aria-hidden="true" />
                            ) : row.expanded ? (
                              <ChevronDownIcon className="size-3" aria-hidden="true" />
                            ) : (
                              <ChevronRightIcon className="size-3" aria-hidden="true" />
                            )}
                          </button>
                          {row.expanded ? (
                            <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          ) : (
                            <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          )}
                          <span className="min-w-0 flex-1 truncate font-mono">{row.name}</span>
                        </div>
                        {row.error && row.expanded && (
                          <div
                            style={{ paddingLeft: `${26 + row.depth * 16}px` }}
                            className="py-1 pr-2 text-xs text-destructive wrap-anywhere"
                          >
                            {row.error}
                          </div>
                        )}
                        {isEmptyExpanded && (
                          <div
                            style={{ paddingLeft: `${26 + row.depth * 16}px` }}
                            className="py-1 pr-2 text-xs text-muted-foreground"
                          >
                            {t('agentWorkspace.remoteProject.emptyDir')}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </ScrollAreaContent>
              </ScrollArea>
            )}
          </div>
        </div>

        <DialogFooter className="shrink-0 items-center sm:justify-between">
          <span className="hidden min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground sm:block">
            {footerPreview}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!selectedProfile}
              onClick={handleConfirm}
            >
              {mode === 'rebind'
                ? t('agentWorkspace.remoteProject.rebindConfirm')
                : t('agentWorkspace.remoteProject.addConfirm')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
