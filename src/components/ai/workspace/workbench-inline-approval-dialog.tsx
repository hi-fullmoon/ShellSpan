import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleAlertIcon, InfoIcon } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { useI18n } from '@/hooks/useI18n';
import { aiErrorMessage } from '@/lib/ai/error-message';
import type { ApprovalDecision } from '@/lib/ai/approval-decision';
import type { AiPendingApproval } from '@/lib/ai/session-adapter';
import { sharedAgentSessionAdapter } from '@/lib/ai/submission-memory';
import {
  invokeApproveAgentRuntimeTool,
  invokeGetPendingAgentRuntimeApprovalArguments,
  invokeRejectAgentRuntimeTool,
} from '@/lib/ipc/tauri';
import { AiApprovalSeat } from './ai-approval-panel';

export interface WorkbenchInlineApprovalDialogProps {
  readonly open: boolean;
  readonly sessionId: string | null;
  readonly sessionTitle: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly onOpenTerminalSession: (sessionId: string) => void;
  /** Optional overrides for tests. */
  readonly loadPendingApproval?: (sessionId: string) => Promise<AiPendingApproval | null>;
  readonly approveTool?: (
    approval: AiPendingApproval,
    options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean },
  ) => Promise<void>;
  readonly rejectTool?: (approval: AiPendingApproval, reason?: string) => Promise<void>;
}

export function WorkbenchInlineApprovalDialog({
  open,
  sessionId,
  sessionTitle,
  onOpenChange,
  onOpenTerminalSession,
  loadPendingApproval,
  approveTool,
  rejectTool,
}: WorkbenchInlineApprovalDialogProps): React.ReactNode {
  const { t } = useI18n();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [approval, setApproval] = useState<AiPendingApproval | null>(null);
  const [decision, setDecision] = useState<ApprovalDecision | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const requestEpochRef = useRef(0);

  useEffect(() => {
    requestEpochRef.current += 1;
    if (!open || !sessionId) {
      setLoading(false);
      setLoadError(null);
      setApproval(null);
      setDecision(null);
      setActionError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setApproval(null);
    setDecision(null);
    setActionError(null);

    const fetchApproval = async (): Promise<AiPendingApproval | null> => {
      if (loadPendingApproval) return loadPendingApproval(sessionId);
      const view = await sharedAgentSessionAdapter().open(sessionId);
      const pending = view.pendingApproval;
      if (!pending) return null;
      try {
        const hydratedArgs = await invokeGetPendingAgentRuntimeApprovalArguments({
          sessionId: pending.sessionId,
          turnId: pending.turnId,
          stepId: pending.stepId,
          requestId: pending.requestId,
          callId: pending.callId,
          approvalId: pending.approvalId,
        });
        return hydratedArgs !== null ? { ...pending, arguments: hydratedArgs } : pending;
      } catch {
        return pending;
      }
    };

    void fetchApproval().then(
      (pending) => {
        if (cancelled) return;
        setApproval(pending);
        setLoading(false);
      },
      (error: unknown) => {
        if (cancelled) return;
        const message = error instanceof Error ? error.message : String(error);
        setLoadError(aiErrorMessage(message, t));
        setLoading(false);
      },
    );

    return () => {
      cancelled = true;
      requestEpochRef.current += 1;
    };
  }, [loadPendingApproval, open, sessionId, t]);

  const handleApprove = useCallback((options?: { readonly allowForSession?: boolean; readonly allowForHost?: boolean }) => {
    if (!approval || decision !== null) return;
    const epoch = requestEpochRef.current;
    setDecision('approve');
    setActionError(null);
    const run = approveTool
      ? approveTool(approval, options)
      : invokeApproveAgentRuntimeTool({
          sessionId: approval.sessionId,
          turnId: approval.turnId,
          stepId: approval.stepId,
          requestId: approval.requestId,
          callId: approval.callId,
          approvalId: approval.approvalId,
          allowForSession: options?.allowForSession,
          allowForHost: options?.allowForHost,
        }).then(() => undefined);
    void run.then(
      () => {
        if (requestEpochRef.current !== epoch) return;
        setDecision(null);
        onOpenChange(false);
      },
      (error: unknown) => {
        if (requestEpochRef.current !== epoch) return;
        const message = error instanceof Error ? error.message : String(error);
        setDecision(null);
        setActionError(aiErrorMessage(message, t));
      },
    );
  }, [approval, approveTool, decision, onOpenChange, t]);

  const handleReject = useCallback((reason?: string) => {
    if (!approval || decision !== null) return;
    const epoch = requestEpochRef.current;
    setDecision('reject');
    setActionError(null);
    const run = rejectTool
      ? rejectTool(approval, reason)
      : invokeRejectAgentRuntimeTool({
          sessionId: approval.sessionId,
          turnId: approval.turnId,
          stepId: approval.stepId,
          requestId: approval.requestId,
          callId: approval.callId,
          approvalId: approval.approvalId,
          reason,
        }).then(() => undefined);
    void run.then(
      () => {
        if (requestEpochRef.current !== epoch) return;
        setDecision(null);
        onOpenChange(false);
      },
      (error: unknown) => {
        if (requestEpochRef.current !== epoch) return;
        const message = error instanceof Error ? error.message : String(error);
        setDecision(null);
        setActionError(aiErrorMessage(message, t));
      },
    );
  }, [approval, decision, onOpenChange, rejectTool, t]);

  return (
    <Dialog open={open} disablePointerDismissal onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[80vh] w-[540px] max-w-[calc(100vw-2rem)] flex-col gap-4 overflow-hidden">
        <DialogHeader className="shrink-0">
          <DialogTitle>{t('ai.workbench.orchestration.inlineApprovalTitle')}</DialogTitle>
          <DialogDescription>
            {t('ai.workbench.orchestration.inlineApprovalDescription', { title: sessionTitle })}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1">
          <div className="flex min-w-0 flex-col gap-3 pr-1">
            {loading && (
              <div role="status" className="flex items-center justify-center py-6 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <Spinner aria-hidden="true" />
                  <span>{t('ai.workbench.orchestration.inlineApprovalLoading')}</span>
                </span>
              </div>
            )}
            {!loading && loadError && (
              <Alert variant="destructiveSubtle" surface="soft" size="sm">
                <CircleAlertIcon aria-hidden="true" />
                <AlertDescription>{loadError}</AlertDescription>
              </Alert>
            )}
            {!loading && !loadError && !approval && (
              <Alert variant="info" surface="soft" size="sm">
                <InfoIcon aria-hidden="true" />
                <AlertDescription>
                  {t('ai.workbench.orchestration.inlineApprovalNoLongerPending')}
                </AlertDescription>
              </Alert>
            )}
            {!loading && approval && (
              <AiApprovalSeat
                approval={approval}
                decision={decision}
                error={actionError}
                onApprove={handleApprove}
                onReject={handleReject}
              />
            )}
          </div>
        </ScrollArea>

        <DialogFooter className="shrink-0">
          {sessionId && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onOpenChange(false);
                onOpenTerminalSession(sessionId);
              }}
            >
              {t('ai.workbench.orchestration.open')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
          >
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
