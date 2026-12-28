import React from 'react';
import { AlertTriangleIcon, FileKeyIcon, ServerIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { Dialog } from '@/components/ui/dialog';
import { Badge } from '@/components/ui/badge';
import { useI18n } from '@/hooks/useI18n';
import type { ConnectionImportPreview } from '@/lib/connections/connection-import';
import { getWorkbenchTagToneClass } from './workbench-view-mode';

interface ConnectionImportDialogProps {
  open: boolean;
  candidates: ConnectionImportPreview[];
  importing: boolean;
  onClose: () => void;
  onAfterClose?: () => void;
  onImport: (ids: string[]) => Promise<void>;
}

export const ConnectionImportDialog: React.FC<ConnectionImportDialogProps> = ({
  open,
  candidates,
  importing,
  onClose,
  onAfterClose,
  onImport,
}) => {
  const { t } = useI18n();
  const [selected, setSelected] = React.useState<Set<string>>(new Set());

  React.useEffect(() => {
    if (open) {
      setSelected(new Set(candidates.filter((candidate) => !candidate.conflict).map((candidate) => candidate.id)));
      return undefined;
    }
    if (!onAfterClose || candidates.length === 0) return undefined;
    const timer = window.setTimeout(onAfterClose, 300);
    return () => window.clearTimeout(timer);
  }, [candidates, onAfterClose, open]);

  return (
    <Dialog
      open={open}
      disablePointerDismissal
      onOpenChange={(next) => { if (!next && !importing) onClose(); }}
      onOpenChangeComplete={(next) => { if (!next) onAfterClose?.(); }}
    >
      <CompactDialogContent className="max-w-2xl" showCloseButton={!importing}>
        <CompactDialogHeader
          title={t('workbench.connections.importPreviewTitle')}
          description={t('workbench.connections.importPreviewDescription')}
        />
        <CompactDialogBody className="max-h-[60vh] overflow-y-auto">
          {candidates.map((candidate) => {
            const checked = selected.has(candidate.id);
            return (
              <label
                key={candidate.id}
                className="flex cursor-default items-start gap-3 rounded-lg border border-border px-3 py-2 hover:bg-accent"
              >
                <Checkbox
                  checked={checked}
                  disabled={importing}
                  onCheckedChange={(next) => setSelected((current) => {
                    const updated = new Set(current);
                    if (next) updated.add(candidate.id);
                    else updated.delete(candidate.id);
                    return updated;
                  })}
                  aria-label={candidate.name}
                />
                <ServerIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{candidate.name}</span>
                    <Badge variant="secondary" className={getWorkbenchTagToneClass(candidate.source)}>
                      {candidate.source}
                    </Badge>
                    {candidate.transportMode === 'systemOpenSsh' && (
                      <Badge variant="outline">
                        {t('workbench.connections.importRecommendedSystemOpenSsh')}
                      </Badge>
                    )}
                    {candidate.conflict && (
                      <Badge variant="destructive">{t('workbench.connections.importConflict')}</Badge>
                    )}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {candidate.username}@{candidate.host}:{candidate.port}
                  </span>
                  {candidate.identityFile && (
                    <span className="mt-1 flex items-center gap-1 truncate text-xs text-muted-foreground">
                      <FileKeyIcon className="size-3" />
                      {candidate.identityFile}
                    </span>
                  )}
                  {candidate.compatibilityReasons?.map((reason) => (
                    <span key={reason} className="mt-1 block text-xs text-muted-foreground">
                      {t(`workbench.connections.importReason.${reason}` as Parameters<typeof t>[0])}
                    </span>
                  ))}
                  {candidate.warnings.map((warning) => (
                    <span key={warning} className="mt-1 flex items-center gap-1 text-xs text-app-warning">
                      <AlertTriangleIcon className="size-3" />
                      {t(`workbench.connections.importWarning.${warning}` as Parameters<typeof t>[0])}
                    </span>
                  ))}
                </span>
              </label>
            );
          })}
        </CompactDialogBody>
        <CompactDialogFooter>
          <Button variant="outline" size="sm" disabled={importing} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            disabled={importing || selected.size === 0}
            onClick={() => void onImport([...selected])}
          >
            {importing
              ? t('workbench.connections.importing')
              : t('workbench.connections.importSelected', { count: selected.size })}
          </Button>
        </CompactDialogFooter>
      </CompactDialogContent>
    </Dialog>
  );
};
