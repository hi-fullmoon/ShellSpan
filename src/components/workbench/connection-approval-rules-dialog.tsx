import { useCallback, useEffect, useState } from 'react';
import { Trash2Icon } from 'lucide-react';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog';
import { Dialog, DialogTrigger } from '@/components/ui/dialog';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { approvalToolShortLabel } from '@/lib/ai/approval-presentation';
import {
  invokeClearProfileApprovalRules,
  invokeDeleteProfileApprovalRule,
  invokeListProfileApprovalRules,
  invokeProfileApprovalRuleSummary,
} from '@/lib/ipc/tauri';
import type { ProfileApprovalRule, ProfileApprovalRuleSummary } from '@/types/agent-memory';

export const AGENT_APPROVAL_RULES_UPDATED_EVENT = 'shellspan:agent-approval-rules-updated';

export function notifyAgentApprovalRulesUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AGENT_APPROVAL_RULES_UPDATED_EVENT));
  }
}

export interface ConnectionApprovalRulesDialogProps {
  profileId: string;
  disabled?: boolean;
  triggerLabel: string;
  triggerAriaLabel: string;
  triggerClassName?: string;
  onChanged?: (summary: ProfileApprovalRuleSummary) => void;
}

export function ConnectionApprovalRulesDialog({
  profileId,
  disabled = false,
  triggerLabel,
  triggerAriaLabel,
  triggerClassName,
  onChanged,
}: ConnectionApprovalRulesDialogProps) {
  const { t } = useI18n();
  const { error: showError, success: showSuccess } = useToast();
  const [open, setOpen] = useState(false);
  const [rules, setRules] = useState<ProfileApprovalRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(async (notifyParent = false) => {
    setLoading(true);
    try {
      const list = await invokeListProfileApprovalRules(profileId);
      setRules(list);
      if (notifyParent && onChanged) {
        const summary = await invokeProfileApprovalRuleSummary(profileId);
        onChanged(summary);
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [onChanged, profileId, showError]);

  useEffect(() => {
    if (!open) return;
    void refresh(false);
  }, [open, refresh]);

  const handleDelete = async (rule: ProfileApprovalRule) => {
    if (busyId) return;
    setBusyId(rule.id);
    try {
      await invokeDeleteProfileApprovalRule(rule.id);
      notifyAgentApprovalRulesUpdated();
      await refresh(true);
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    if (clearing) return;
    setClearing(true);
    try {
      await invokeClearProfileApprovalRules(profileId);
      setClearConfirmOpen(false);
      notifyAgentApprovalRulesUpdated();
      await refresh(true);
      showSuccess(t('connection.approvalRules.cleared'));
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen} disablePointerDismissal>
        <DialogTrigger
          render={(
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              aria-label={triggerAriaLabel}
              className={triggerClassName}
            >
              {triggerLabel}
            </Button>
          )}
        />

        <CompactDialogContent className="flex h-[min(520px,calc(100vh-5rem))] max-h-[min(520px,calc(100vh-5rem))] flex-col sm:max-w-xl">
          <CompactDialogHeader
            title={t('connection.approvalRules.dialogTitle')}
            description={t('connection.approvalRules.dialogDescription')}
          />

          <CompactDialogBody className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-hidden px-0">
            <ScrollArea size="default" className="min-h-0 min-w-0 flex-1">
              <ScrollAreaContent className="flex min-h-full w-full min-w-0 select-text flex-col gap-2 px-4 pb-1">
                {rules.map((rule) => {
                  const displayLabel = rule.ruleKind === 'tool'
                    ? (approvalToolShortLabel(rule.ruleKey, t) ?? rule.ruleKey)
                    : `${rule.ruleKey} *`;
                  return (
                    <div
                      key={rule.id}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-app-border bg-card px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="max-w-full min-w-0 truncate font-mono text-xs text-foreground">
                            {displayLabel}
                          </code>
                          <Badge
                            variant="secondary"
                            size="sm"
                            className={rule.ruleKind === 'commandPrefix' ? BADGE_TONES.sky : BADGE_TONES.neutral}
                          >
                            {rule.ruleKind === 'commandPrefix'
                              ? t('connection.approvalRules.kind.commandPrefix')
                              : t('connection.approvalRules.kind.tool')}
                          </Badge>
                        </div>
                        <span className="text-[11px] text-muted-foreground">
                          {t('connection.approvalRules.stats', {
                            autoHits: rule.autoHits,
                            manualApprovals: rule.manualApprovals,
                          })}
                        </span>
                      </div>
                      <Tooltip>
                        <TooltipTrigger
                          render={(
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={t('common.delete')}
                              disabled={busyId === rule.id}
                              onClick={() => { void handleDelete(rule); }}
                            >
                              <Trash2Icon className="size-3.5" aria-hidden="true" />
                            </Button>
                          )}
                        />
                        <TooltipContent>{t('common.delete')}</TooltipContent>
                      </Tooltip>
                    </div>
                  );
                })}

                {!loading && rules.length === 0 && (
                  <div className="my-auto flex flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-app-border bg-muted/30 px-4 py-8 text-center text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">{t('connection.approvalRules.emptyTitle')}</p>
                    <p>{t('connection.approvalRules.emptyDescription')}</p>
                  </div>
                )}
              </ScrollAreaContent>
            </ScrollArea>
          </CompactDialogBody>

          <CompactDialogFooter className="flex shrink-0 items-center justify-between gap-2 sm:justify-between">
            <div className="mr-auto">
              {rules.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructiveSoft"
                  disabled={clearing}
                  onClick={() => setClearConfirmOpen(true)}
                >
                  {t('connection.approvalRules.clearAll')}
                </Button>
              )}
            </div>
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>
              {t('common.close')}
            </Button>
          </CompactDialogFooter>
        </CompactDialogContent>
      </Dialog>

      <ConfirmationDialog
        open={clearConfirmOpen}
        onOpenChange={setClearConfirmOpen}
        title={t('connection.approvalRules.clearConfirmTitle')}
        description={t('connection.approvalRules.clearConfirmDescription')}
        confirmLabel={t('connection.approvalRules.clearAll')}
        confirmVariant="destructive"
        confirmPending={clearing}
        onConfirm={() => { void handleClearAll(); }}
      />
    </>
  );
}
