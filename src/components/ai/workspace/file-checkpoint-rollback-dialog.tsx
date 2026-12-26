import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  FileCodeIcon,
  FileCogIcon,
  FileDiffIcon,
  FileTextIcon,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { PanelEmptyState, PanelLoadingState } from '@/components/ui/empty-state';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { aiErrorMessage } from '@/lib/ai/error-message';
import { formatDisplayLocalPath, stripWindowsVerbatimPath } from '@/lib/path-utils';
import {
  invokeListFileCheckpoints,
  invokePreviewFileCheckpoint,
  invokeRestoreFileCheckpoint,
  invokeRestoreFileCheckpointsBatch,
  type AgentFileCheckpoint,
  type FileCheckpointDiffPreview,
} from '@/lib/ipc/tauri';
import { cn } from '@/lib/utils';
import { AiHeaderIconButton } from './ai-header-icon-button';
import {
  AiDiffModelView,
  parseUnifiedDiffModel,
  type AiUnifiedDiffSummary,
} from './ai-tool-presentation';

export interface FileCheckpointOpenRequest {
  readonly nonce: number;
  readonly focusPaths?: readonly string[];
}

interface FileCheckpointRollbackDialogProps {
  readonly sessionId: string;
  readonly refreshSignal?: string | number;
  readonly refreshEnabled?: boolean;
  readonly openRequest?: FileCheckpointOpenRequest | null;
  readonly onCheckpointsCountChange?: (count: number) => void;
}

const CHECKPOINT_DIFF_INITIAL_ROWS = 200;

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'go', 'java', 'kt',
  'c', 'cc', 'cpp', 'h', 'hpp', 'sh', 'bash', 'zsh', 'css', 'scss', 'less',
  'html', 'vue', 'svelte', 'sql', 'rb', 'php', 'swift',
]);

const CONFIG_EXTENSIONS = new Set([
  'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'xml', 'lock',
]);

function CheckpointFileIcon({ path }: { readonly path: string }) {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  if (CODE_EXTENSIONS.has(ext)) {
    return <FileCodeIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (CONFIG_EXTENSIONS.has(ext)) {
    return <FileCogIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  return <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

function displayCheckpointPath(
  targetPath: string,
  targetKind?: AgentFileCheckpoint['targetKind'],
): string {
  if (targetKind === 'local') {
    return formatDisplayLocalPath(targetPath);
  }
  return stripWindowsVerbatimPath(targetPath);
}

function normalizeCheckpointPath(path: string): string {
  return formatDisplayLocalPath(path).replace(/\\/g, '/').replace(/^\.\//, '');
}

function splitCheckpointPath(
  targetPath: string,
  targetKind?: AgentFileCheckpoint['targetKind'],
): { readonly fileName: string; readonly dirPath: string } {
  const displayPath = displayCheckpointPath(targetPath, targetKind);
  const isPosixAbsolute = displayPath.startsWith('/') && !displayPath.startsWith('//');
  const slashIndex = isPosixAbsolute
    ? displayPath.lastIndexOf('/')
    : Math.max(displayPath.lastIndexOf('/'), displayPath.lastIndexOf('\\'));
  if (slashIndex < 0) {
    return { fileName: displayPath, dirPath: '' };
  }
  const fileName = displayPath.slice(slashIndex + 1) || displayPath;
  if (slashIndex === 0) {
    return { fileName, dirPath: displayPath.slice(0, 1) };
  }
  const rawDir = displayPath.slice(0, slashIndex);
  const dirPath = /^[A-Za-z]:$/.test(rawDir) ? `${rawDir}/` : rawDir;
  return { fileName, dirPath };
}

function formatCheckpointTime(unixMs: number, locale?: string): string {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '';
  try {
    return new Date(unixMs).toLocaleTimeString(locale || undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function findMatchingCheckpointId(
  items: readonly AgentFileCheckpoint[],
  focusPaths?: readonly string[],
): string | null {
  if (!focusPaths?.length) return null;
  const normalizedFocus = focusPaths.map(normalizeCheckpointPath).filter(Boolean);
  for (const focus of normalizedFocus) {
    const exact = items.find((item) => normalizeCheckpointPath(item.targetPath) === focus);
    if (exact) return exact.checkpointId;
  }
  for (const focus of normalizedFocus) {
    const suffix = items.find((item) => {
      const candidate = normalizeCheckpointPath(item.targetPath);
      return candidate.endsWith(`/${focus}`) || focus.endsWith(`/${candidate}`);
    });
    if (suffix) return suffix.checkpointId;
  }
  return null;
}

interface SingleConfirmState {
  readonly checkpoint: AgentFileCheckpoint;
  readonly conflict: boolean;
}

interface BatchConfirmState {
  readonly checkpointIds: readonly string[];
  readonly conflictOverwrite: boolean;
}

export function FileCheckpointRollbackDialog({
  sessionId,
  refreshSignal,
  refreshEnabled = true,
  openRequest = null,
  onCheckpointsCountChange,
}: FileCheckpointRollbackDialogProps): React.ReactElement | null {
  const { t, locale } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const onCheckpointsCountChangeRef = useRef(onCheckpointsCountChange);
  onCheckpointsCountChangeRef.current = onCheckpointsCountChange;
  const { error: showError, success: showSuccess } = useToast();
  const [open, setOpen] = useState(false);
  const [checkpoints, setCheckpoints] = useState<readonly AgentFileCheckpoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
  const [preview, setPreview] = useState<FileCheckpointDiffPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [singleConfirm, setSingleConfirm] = useState<SingleConfirmState | null>(null);
  const [batchConfirm, setBatchConfirm] = useState<BatchConfirmState | null>(null);
  const listRequestSeqRef = useRef(0);
  const previewRequestSeqRef = useRef(0);
  const previewCacheRef = useRef<Map<string, FileCheckpointDiffPreview>>(new Map());
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;

  useEffect(() => {
    previewCacheRef.current.clear();
  }, [sessionId]);

  const loadPreview = useCallback(async (
    checkpointId: string,
    options?: { readonly force?: boolean },
  ) => {
    const seq = ++previewRequestSeqRef.current;
    setActiveId(checkpointId);
    if (!options?.force) {
      const cached = previewCacheRef.current.get(checkpointId);
      if (cached) {
        setPreview(cached);
        setPreviewLoading(false);
        return;
      }
    }
    setPreviewLoading(true);
    try {
      const next = await invokePreviewFileCheckpoint(sessionId, checkpointId);
      if (seq !== previewRequestSeqRef.current) return;
      const cache = previewCacheRef.current;
      cache.delete(checkpointId);
      cache.set(checkpointId, next);
      while (cache.size > 16) {
        const oldest = cache.keys().next();
        if (oldest.done) break;
        cache.delete(oldest.value);
      }
      setPreview(next);
    } catch (error) {
      if (seq !== previewRequestSeqRef.current) return;
      previewCacheRef.current.delete(checkpointId);
      setPreview(null);
      const raw = error instanceof Error ? error.message : String(error);
      const translated = aiErrorMessage(raw, tRef.current);
      showError(translated !== raw ? translated : tRef.current('ai.checkpointRollback.previewFailed'));
    } finally {
      if (seq === previewRequestSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  }, [sessionId, showError]);

  const loadList = useCallback(async (
    showFailureToast: boolean,
    focusPaths?: readonly string[],
  ): Promise<string | null> => {
    const seq = ++listRequestSeqRef.current;
    setLoading(true);
    try {
      const raw = await invokeListFileCheckpoints(sessionId);
      if (seq !== listRequestSeqRef.current) return activeIdRef.current;
      const items = Array.isArray(raw) ? raw : [];
      setCheckpoints(items);
      onCheckpointsCountChangeRef.current?.(items.length);
      const validIds = new Set(items.map((item) => item.checkpointId));
      setSelectedIds((prev) => prev.filter((id) => validIds.has(id)));
      if (items.length === 0) {
        setActiveId(null);
        setPreview(null);
        return null;
      }
      const matchedId = findMatchingCheckpointId(items, focusPaths);
      const current = activeIdRef.current;
      const nextActiveId = matchedId
        ?? (current && items.some((item) => item.checkpointId === current)
          ? current
          : items[0].checkpointId);
      setActiveId(nextActiveId);
      return nextActiveId;
    } catch {
      if (seq === listRequestSeqRef.current && showFailureToast) {
        showError(tRef.current('ai.checkpointRollback.loadFailed'));
      }
      return activeIdRef.current;
    } finally {
      if (seq === listRequestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [sessionId, showError]);

  useEffect(() => {
    if (!refreshEnabled) return;
    void loadList(false);
  }, [loadList, refreshSignal, refreshEnabled]);

  const lastHandledOpenNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!openRequest || openRequest.nonce === 0 || openRequest.nonce === lastHandledOpenNonceRef.current) {
      return;
    }
    lastHandledOpenNonceRef.current = openRequest.nonce;
    previewCacheRef.current.clear();
    setPreview(null);
    setOpen(true);
    const matchedLocal = findMatchingCheckpointId(checkpoints, openRequest.focusPaths);
    if (matchedLocal) setActiveId(matchedLocal);
    void loadList(true, openRequest.focusPaths);
  }, [checkpoints, loadList, openRequest]);

  useEffect(() => {
    if (!open || !activeId) return;
    void loadPreview(activeId);
  }, [open, activeId, loadPreview]);

  const clearClosedPreview = useCallback(() => {
    previewCacheRef.current.clear();
    setPreview(null);
  }, []);

  useEffect(() => {
    if (open) return undefined;
    const timer = window.setTimeout(clearClosedPreview, 300);
    return () => window.clearTimeout(timer);
  }, [clearClosedPreview, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    previewRequestSeqRef.current += 1;
    if (nextOpen) {
      previewCacheRef.current.clear();
      setPreview(null);
      void loadList(true);
    }
  };

  const handleRefresh = useCallback(async () => {
    previewCacheRef.current.clear();
    const previousActiveId = activeIdRef.current;
    const nextActiveId = await loadList(true);
    if (nextActiveId && nextActiveId === previousActiveId) {
      await loadPreview(nextActiveId, { force: true });
    }
  }, [loadList, loadPreview]);

  const activeCheckpoint = checkpoints.find((item) => item.checkpointId === activeId) ?? null;
  const activePreview = preview && preview.checkpointId === activeId ? preview : null;
  const unrestoredIds = checkpoints.filter((item) => !item.restoredAtUnixMs).map((item) => item.checkpointId);
  const allUnrestoredSelected = unrestoredIds.length > 0 && unrestoredIds.every((id) => selectedIds.includes(id));

  const parsedDiff = useMemo<AiUnifiedDiffSummary | null>(() => {
    if (!activePreview || activePreview.unchanged || activePreview.isBinary) return null;
    return parseUnifiedDiffModel(
      displayCheckpointPath(activePreview.targetPath, activePreview.targetKind),
      activePreview.unifiedDiff,
    );
  }, [activePreview]);

  const staleDiff = useMemo<AiUnifiedDiffSummary | null>(() => {
    if (!previewLoading || !preview || preview.unchanged || preview.isBinary) {
      return null;
    }
    return parseUnifiedDiffModel(
      displayCheckpointPath(preview.targetPath, preview.targetKind),
      preview.unifiedDiff,
    );
  }, [preview, previewLoading]);

  const toggleSelection = (checkpointId: string, checked: boolean) => {
    setSelectedIds((prev) => (
      checked
        ? prev.includes(checkpointId) ? prev : [...prev, checkpointId]
        : prev.filter((id) => id !== checkpointId)
    ));
  };

  const handleToggleSelectAll = () => {
    if (allUnrestoredSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(unrestoredIds);
    }
  };

  const handleConfirmSingleRestore = async () => {
    if (!singleConfirm || restoring) return;
    const { checkpoint: target, conflict } = singleConfirm;
    setSingleConfirm(null);
    setRestoring(true);
    try {
      const result = await invokeRestoreFileCheckpoint(sessionId, target.checkpointId, conflict);
      const targetDisplayPath = displayCheckpointPath(target.targetPath, target.targetKind);
      if (result.action === 'restored') {
        showSuccess(t('ai.checkpointRollback.restoreSuccess', { path: targetDisplayPath }));
      } else if (result.action === 'trashed') {
        showSuccess(t('ai.checkpointRollback.trashSuccess', { path: targetDisplayPath }));
      } else if (result.action === 'removed') {
        showSuccess(t('ai.checkpointRollback.removeSuccess', { path: targetDisplayPath }));
      } else {
        showSuccess(t('ai.checkpointRollback.unchangedNotice', { path: targetDisplayPath }));
      }
      previewCacheRef.current.clear();
      await loadList(false);
      await loadPreview(target.checkpointId, { force: true });
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const normalizedRaw = raw.trim().replace(/^Error:\s*/, '');
      if (normalizedRaw.startsWith('CHECKPOINT_MANUAL_EDIT_CONFLICT') && !conflict) {
        setSingleConfirm({ checkpoint: target, conflict: true });
        return;
      }
      const translated = aiErrorMessage(raw, t);
      showError(translated !== raw ? translated : t('ai.checkpointRollback.restoreFailed'));
    } finally {
      setRestoring(false);
    }
  };

  const handleConfirmBatchRestore = async () => {
    if (!batchConfirm || restoring) return;
    const { checkpointIds, conflictOverwrite } = batchConfirm;
    setBatchConfirm(null);
    setRestoring(true);
    try {
      const result = await invokeRestoreFileCheckpointsBatch(sessionId, checkpointIds, conflictOverwrite);
      const unresolvedConflictCount = conflictOverwrite ? result.conflicts.length : 0;
      const totalFailedCount = result.failed.length + unresolvedConflictCount;
      if (result.restored.length > 0 && totalFailedCount === 0 && result.conflicts.length === 0) {
        showSuccess(t('ai.checkpointRollback.batchSuccess', { count: result.restored.length }));
        setSelectedIds([]);
      } else if (result.restored.length > 0 && totalFailedCount > 0) {
        showError(t('ai.checkpointRollback.batchPartial', {
          restored: result.restored.length,
          failed: totalFailedCount,
        }));
      } else if (result.failed.length > 0) {
        showError(t('ai.checkpointRollback.restoreFailed'));
      } else if (unresolvedConflictCount > 0) {
        showError(t('ai.error.checkpointManualEditConflict'));
      } else if (result.restored.length > 0 && result.conflicts.length > 0) {
        showSuccess(t('ai.checkpointRollback.batchSuccess', { count: result.restored.length }));
      }
      previewCacheRef.current.clear();
      const nextActiveId = await loadList(false);
      if (nextActiveId) {
        await loadPreview(nextActiveId, { force: true });
      }
      if (result.conflicts.length > 0 && !conflictOverwrite) {
        setSelectedIds(result.conflicts);
        setBatchConfirm({ checkpointIds: result.conflicts, conflictOverwrite: true });
      }
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const translated = aiErrorMessage(raw, t);
      showError(translated !== raw ? translated : t('ai.checkpointRollback.restoreFailed'));
    } finally {
      setRestoring(false);
    }
  };

  if (!open && checkpoints.length === 0) return null;

  const singleConfirmPath = singleConfirm
    ? displayCheckpointPath(singleConfirm.checkpoint.targetPath, singleConfirm.checkpoint.targetKind)
    : '';
  const singleConfirmDescription = singleConfirm
    ? singleConfirm.conflict
      ? singleConfirm.checkpoint.originalSha256
        ? t('ai.checkpointRollback.confirmConflictRestore', { path: singleConfirmPath })
        : singleConfirm.checkpoint.targetKind === 'remote'
          ? t('ai.checkpointRollback.confirmConflictRemoveRemote', { path: singleConfirmPath })
          : t('ai.checkpointRollback.confirmConflictTrashLocal', { path: singleConfirmPath })
      : singleConfirm.checkpoint.originalSha256
        ? t('ai.checkpointRollback.confirmRestore', { path: singleConfirmPath })
        : singleConfirm.checkpoint.targetKind === 'remote'
          ? t('ai.checkpointRollback.confirmRemoveRemote', { path: singleConfirmPath })
          : t('ai.checkpointRollback.confirmTrashLocal', { path: singleConfirmPath })
    : '';

  const batchConflictPaths = batchConfirm?.conflictOverwrite
    ? batchConfirm.checkpointIds
        .map((id) => {
          const item = checkpoints.find((entry) => entry.checkpointId === id);
          return item ? displayCheckpointPath(item.targetPath, item.targetKind) : id;
        })
        .join(', ')
    : '';

  const activePathParts = activeCheckpoint
    ? splitCheckpointPath(activeCheckpoint.targetPath, activeCheckpoint.targetKind)
    : null;
  const triggerLabel = t('ai.checkpointRollback.buttonWithCount', { count: checkpoints.length });

  return (
    <>
      {checkpoints.length > 0 && (
        <Tooltip disabled={open}>
          <TooltipTrigger
            render={(
              <AiHeaderIconButton
                type="button"
                badgeCount={checkpoints.length}
                badgeTone="neutral"
                aria-label={triggerLabel}
                data-testid="file-checkpoint-rollback-trigger"
                onClick={() => handleOpenChange(true)}
              />
            )}
          >
            <FileDiffIcon aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>{triggerLabel}</TooltipContent>
        </Tooltip>
      )}
      <Dialog
        open={open}
        disablePointerDismissal
        onOpenChange={handleOpenChange}
        onOpenChangeComplete={(nextOpen) => {
          if (!nextOpen) clearClosedPreview();
        }}
      >
        <DialogContent
          data-slot="file-checkpoint-rollback-dialog"
          className="ai-checkpoint-rollback-dialog @container flex h-[min(86vh,820px)] w-[min(74rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden border-border/60 bg-card p-0 [&_[data-slot=dialog-close]]:size-8 sm:rounded-2xl"
        >
          <DialogHeader className="shrink-0 gap-1 border-b-[0.5px] border-border/50 px-5 py-3.5 pr-12 text-left">
            <DialogTitle className="text-sm font-semibold text-foreground">
              {t('ai.checkpointRollback.title')}
            </DialogTitle>
            <DialogDescription className="text-xs leading-relaxed">
              {t('ai.checkpointRollback.description')}
            </DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(160px,36%)_minmax(0,1fr)] @min-[44rem]:grid-cols-[20.5rem_minmax(0,1fr)] @min-[44rem]:grid-rows-1">
            <aside className="flex min-h-0 min-w-0 flex-col border-b-[0.5px] border-border/50 bg-muted/20 @min-[44rem]:border-r-[0.5px] @min-[44rem]:border-b-0">
              <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-border/50 pl-5 pr-3">
                <span className="truncate text-xs font-medium tabular-nums text-muted-foreground">
                  {selectedIds.length > 0
                    ? t('ai.checkpointRollback.selectedCount', {
                        selected: selectedIds.length,
                        total: checkpoints.length,
                      })
                    : t('ai.checkpointRollback.listCount', { count: checkpoints.length })}
                </span>
                {unrestoredIds.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="shrink-0"
                    disabled={loading || restoring}
                    onClick={handleToggleSelectAll}
                  >
                    {t(allUnrestoredSelected ? 'ai.checkpointRollback.clearSelection' : 'ai.checkpointRollback.selectAll')}
                  </Button>
                )}
              </div>
              <ScrollArea className="min-h-0 flex-1">
                <div className="flex min-h-full flex-col gap-1 px-2.5 py-2 group-data-[has-overflow-y]/scroll-area:pr-4">
                  {loading && checkpoints.length === 0 ? (
                    <p className="p-3 text-center text-xs text-muted-foreground">
                      {t('ai.checkpointRollback.loading')}
                    </p>
                  ) : checkpoints.length === 0 ? (
                    <PanelEmptyState size="sm" title={t('ai.checkpointRollback.empty')} />
                  ) : checkpoints.map((item) => {
                    const selected = item.checkpointId === activeId;
                    const checked = selectedIds.includes(item.checkpointId);
                    const displayPath = displayCheckpointPath(item.targetPath, item.targetKind);
                    const { fileName, dirPath } = splitCheckpointPath(item.targetPath, item.targetKind);
                    const timeLabel = formatCheckpointTime(item.createdAtUnixMs, locale);
                    const isModified = Boolean(item.originalSha256);
                    const isRestored = Boolean(item.restoredAtUnixMs);

                    return (
                      <div
                        key={item.checkpointId}
                        data-active={selected || undefined}
                        className={cn(
                          'flex items-start gap-2.5 rounded-lg px-2.5 py-2 transition-colors',
                          selected
                            ? 'bg-app-tab-active text-app-tab-accent'
                            : 'hover:bg-accent',
                          isRestored && !selected && 'opacity-70',
                        )}
                      >
                        <Checkbox
                          aria-label={displayPath}
                          checked={checked}
                          disabled={restoring}
                          className="mt-0.5 shrink-0"
                          onCheckedChange={(next) => toggleSelection(item.checkpointId, Boolean(next))}
                        />
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setActiveId(item.checkpointId)}
                          className="flex min-w-0 flex-1 flex-col gap-1 rounded-xs text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                        >
                          <span className="flex min-w-0 items-center justify-between gap-2">
                            <span className="flex min-w-0 items-center gap-1">
                              <CheckpointFileIcon path={item.targetPath} />
                              <span
                                className={cn(
                                  'min-w-0 truncate text-[13px] leading-5',
                                  selected ? 'font-semibold text-foreground' : 'font-medium text-foreground/90',
                                )}
                              >
                                {fileName}
                              </span>
                            </span>
                            {timeLabel && (
                              <span className="shrink-0 font-mono text-[11px] leading-5 tabular-nums text-muted-foreground">
                                {timeLabel}
                              </span>
                            )}
                          </span>
                          <span className="flex min-w-0 items-center justify-between gap-2">
                            <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-4 text-muted-foreground">
                              {dirPath || '\u00a0'}
                            </span>
                            <span className="flex shrink-0 items-center gap-1.5 text-[11px] leading-4">
                              {isRestored && (
                                <span className="rounded bg-background/80 px-1.5 py-0.5 text-[10px] leading-none font-medium text-muted-foreground">
                                  {t('ai.checkpointRollback.badgeRestored')}
                                </span>
                              )}
                              <span
                                className={cn(
                                  'inline-flex items-center gap-1 font-medium',
                                  isModified ? 'text-app-warning' : 'text-app-success',
                                )}
                              >
                                <span
                                  aria-hidden="true"
                                  className={cn(
                                    'size-1.5 shrink-0 rounded-full',
                                    isModified ? 'bg-app-warning' : 'bg-app-success',
                                  )}
                                />
                                {t(isModified ? 'ai.checkpointRollback.badgeModified' : 'ai.checkpointRollback.badgeCreated')}
                              </span>
                            </span>
                          </span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            </aside>

            <div className="flex min-h-0 min-w-0 flex-col bg-card">
              {activeCheckpoint && activePathParts && (
                <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b-[0.5px] border-border/50 bg-card px-4">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className={cn('flex items-center gap-1', activePathParts.dirPath ? 'max-w-[60%] shrink-0' : 'min-w-0')}>
                      <CheckpointFileIcon path={activeCheckpoint.targetPath} />
                      <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
                        {activePathParts.fileName}
                      </span>
                    </span>
                    {activePathParts.dirPath && (
                      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                        {activePathParts.dirPath}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {!previewLoading && parsedDiff && (parsedDiff.addedCount > 0 || parsedDiff.removedCount > 0) && (
                      <span
                        className="ai-turn-changes-counts inline-flex shrink-0 items-center gap-1.5 font-mono text-xs font-medium tabular-nums"
                        data-testid="file-checkpoint-diff-stats"
                      >
                        {parsedDiff.addedCount > 0 && (
                          <span data-diff-count="added">+{parsedDiff.addedCount}</span>
                        )}
                        {parsedDiff.removedCount > 0 && (
                          <span data-diff-count="removed">-{parsedDiff.removedCount}</span>
                        )}
                      </span>
                    )}
                    {!previewLoading && activePreview?.modifiedAfterAgent && !activePreview.unchanged && (
                      <Badge variant="destructive" size="sm">
                        {t('ai.checkpointRollback.badgeConflict')}
                      </Badge>
                    )}
                    <Badge
                      variant="secondary"
                      size="sm"
                      className={activeCheckpoint.targetKind === 'remote' ? BADGE_TONES.violet : BADGE_TONES.teal}
                    >
                      {t(activeCheckpoint.targetKind === 'remote'
                        ? 'ai.checkpointRollback.targetRemote'
                        : 'ai.checkpointRollback.targetLocal')}
                    </Badge>
                  </div>
                </div>
              )}

              <div
                className="relative flex min-h-0 flex-1 flex-col"
                aria-busy={previewLoading || undefined}
              >
                {previewLoading ? (
                  preview && staleDiff ? (
                    <>
                      <div className="pointer-events-none flex min-h-0 flex-1 flex-col select-none opacity-45 transition-opacity duration-150">
                        <AiDiffModelView
                          key={`stale:${preview.checkpointId}`}
                          model={staleDiff.model}
                          foldContext
                          scrollable
                          maxInitialRows={CHECKPOINT_DIFF_INITIAL_ROWS}
                        />
                      </div>
                      <div
                        data-testid="file-checkpoint-preview-loading-overlay"
                        role="status"
                        aria-live="polite"
                        className="absolute inset-0 z-10 flex items-center justify-center bg-card/55 px-4 backdrop-blur-[1px] motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
                      >
                        <div className="inline-flex max-w-full items-center gap-1 rounded-lg border border-border/60 bg-card/95 px-3 py-1.5 text-xs font-medium text-muted-foreground shadow-[var(--shadow-card)]">
                          <Spinner className="size-3.5 text-muted-foreground" aria-hidden="true" />
                          <span>{t('ai.checkpointRollback.previewLoading')}</span>
                        </div>
                      </div>
                    </>
                  ) : (
                    <PanelLoadingState label={t('ai.checkpointRollback.previewLoading')} />
                  )
                ) : !activePreview ? (
                  <PanelEmptyState
                    size="sm"
                    title={t(checkpoints.length === 0 ? 'ai.checkpointRollback.empty' : 'ai.checkpointRollback.selectPrompt')}
                  />
                ) : activePreview.unchanged ? (
                  <PanelEmptyState size="sm" title={t('ai.checkpointRollback.unchanged')} />
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col">
                    {activePreview.modifiedAfterAgent && (
                      <Alert
                        variant="destructiveSubtle"
                        size="sm"
                        data-testid="file-checkpoint-conflict-alert"
                        className="shrink-0 rounded-none border-0 border-b-[0.5px] border-border/60 bg-card px-4 py-1.5"
                      >
                        <AlertTriangleIcon aria-hidden="true" />
                        <AlertDescription>
                          {t('ai.checkpointRollback.conflictBanner')}
                        </AlertDescription>
                      </Alert>
                    )}
                    {activePreview.isBinary ? (
                      <PanelEmptyState size="sm" title={t('ai.checkpointRollback.binaryPreview')} />
                    ) : (
                      <>
                        {activePreview.truncated && (
                          <div className="shrink-0 border-b-[0.5px] border-border/50 bg-muted/20 px-4 py-1.5 text-xs text-muted-foreground">
                            {t('ai.checkpointRollback.truncatedDiff')}
                          </div>
                        )}
                        {parsedDiff && (
                          <AiDiffModelView
                            key={activePreview.checkpointId}
                            model={parsedDiff.model}
                            foldContext
                            scrollable
                            maxInitialRows={CHECKPOINT_DIFF_INITIAL_ROWS}
                            testId="file-checkpoint-diff-viewer"
                          />
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row items-center justify-between gap-2 px-5 pb-4 pt-3 sm:justify-between">
            <Button
              type="button"
              variant="soft"
              size="sm"
              disabled={loading || restoring}
              onClick={() => void handleRefresh()}
            >
              {t('ai.checkpointRollback.refresh')}
            </Button>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant={
                  selectedIds.length > 0
                    ? activePreview?.modifiedAfterAgent ? 'destructiveSoft' : 'soft'
                    : activePreview?.modifiedAfterAgent ? 'destructive' : 'default'
                }
                size="sm"
                className="rounded-lg"
                disabled={!activeCheckpoint || restoring || previewLoading || Boolean(activePreview?.unchanged)}
                onClick={() => {
                  if (activeCheckpoint) {
                    setSingleConfirm({
                      checkpoint: activeCheckpoint,
                      conflict: Boolean(activePreview?.modifiedAfterAgent),
                    });
                  }
                }}
              >
                {t(restoring ? 'ai.checkpointRollback.restoring' : 'ai.checkpointRollback.restore')}
              </Button>
              {selectedIds.length > 0 && (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  className="rounded-lg"
                  disabled={restoring}
                  data-testid="file-checkpoint-batch-restore"
                  onClick={() => setBatchConfirm({ checkpointIds: selectedIds, conflictOverwrite: false })}
                >
                  {t('ai.checkpointRollback.batchRestore', { count: selectedIds.length })}
                </Button>
              )}
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmationDialog
        textOnlyActions
        open={Boolean(singleConfirm)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setSingleConfirm(null);
        }}
        title={t('ai.checkpointRollback.confirmTitle')}
        description={singleConfirmDescription}
        confirmLabel={t(singleConfirm?.conflict ? 'ai.checkpointRollback.confirmConflictOverwrite' : 'ai.checkpointRollback.restore')}
        confirmVariant={
          singleConfirm && (singleConfirm.conflict || (!singleConfirm.checkpoint.originalSha256 && singleConfirm.checkpoint.targetKind === 'remote'))
            ? 'destructive'
            : 'warning'
        }
        onConfirm={() => void handleConfirmSingleRestore()}
      />
      <ConfirmationDialog
        textOnlyActions
        open={Boolean(batchConfirm)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setBatchConfirm(null);
        }}
        title={t(
          batchConfirm?.conflictOverwrite
            ? 'ai.checkpointRollback.batchConflictConfirmTitle'
            : 'ai.checkpointRollback.batchConfirmTitle',
          { count: batchConfirm?.checkpointIds.length ?? 0 },
        )}
        description={
          batchConfirm?.conflictOverwrite
            ? t('ai.checkpointRollback.batchConflictConfirmDescription', { paths: batchConflictPaths })
            : t('ai.checkpointRollback.batchConfirmDescription')
        }
        confirmLabel={t(
          batchConfirm?.conflictOverwrite
            ? 'ai.checkpointRollback.confirmConflictOverwrite'
            : 'ai.checkpointRollback.restore',
        )}
        confirmVariant={batchConfirm?.conflictOverwrite ? 'destructive' : 'warning'}
        onConfirm={() => void handleConfirmBatchRestore()}
      />
    </>
  );
}
