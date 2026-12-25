import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPatch } from 'diff';
import {
  BookPlusIcon,
  InfoIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { BADGE_TONES, Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { PanelEmptyState } from '@/components/ui/empty-state';
import { Field, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { InputGroup, InputGroupTextarea } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { ScrollArea, ScrollAreaContent } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useI18n } from '@/hooks/useI18n';
import { useToast } from '@/hooks/useToast';
import { MarkdownContent } from '../assistant-message-content';
import { AiContentTitle } from './ai-content-title';
import { AiSubmissionButtonLabel } from './ai-submission-button-label';
import { AI_CONTENT_CODE_CLASS } from './ai-style-classes';
import { AiDiffModelView, parseUnifiedDiffModel } from './ai-tool-presentation';
import {
  skillProposalKey,
  type AgentSkillProposalView,
  type InspectSkillTargetInput,
  type ResolveSkillProposalInput,
  type SkillProposalScope,
  type SkillTargetInspection,
} from '@/types/agent-skill';
import { cn } from '@/lib/utils';

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const CLAMP_CLASSES = {
  2: 'line-clamp-2',
  3: 'line-clamp-3',
  4: 'line-clamp-4',
} as const;

type ClampLines = keyof typeof CLAMP_CLASSES;

function useClampedOverflow(
  ref: RefObject<HTMLElement | null>,
  maxLines: ClampLines,
  content: string,
): boolean {
  const [overflow, setOverflow] = useState(false);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) {
      setOverflow(false);
      return;
    }
    let disposed = false;
    const measure = () => {
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight);
      if (Number.isFinite(lineHeight) && lineHeight > 0) {
        setOverflow(element.scrollHeight > lineHeight * maxLines + 1);
      } else {
        setOverflow(element.scrollHeight > element.clientHeight + 1);
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    void document.fonts?.ready.then(() => {
      if (!disposed) measure();
    });
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [content, maxLines, ref]);

  return overflow;
}

function ExpandableProposalText({
  text,
  maxLines,
  slot,
  expandTarget,
}: {
  readonly text: string;
  readonly maxLines: 2 | 3;
  readonly slot: string;
  readonly expandTarget: 'summary' | 'description';
}): React.ReactNode {
  const { t } = useI18n();
  const id = useId();
  const ref = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const overflow = useClampedOverflow(ref, maxLines, text);
  const isExpanded = expanded && overflow;

  return (
    <div className="flex min-w-0 flex-col items-start">
      <p
        ref={ref}
        id={id}
        data-slot={slot}
        className={cn(
          'w-full min-w-0 break-words [overflow-wrap:anywhere] text-sm',
          isExpanded ? 'block' : CLAMP_CLASSES[maxLines],
        )}
      >
        {text}
      </p>
      {overflow && (
        <Button
          type="button"
          variant="link"
          size="xs"
          data-expand-target={expandTarget}
          className="mt-1 p-0 underline"
          aria-expanded={isExpanded}
          aria-controls={id}
          onClick={() => setExpanded((value) => !value)}
        >
          {t(isExpanded ? 'ai.workspace.skillProposal.collapse' : 'ai.workspace.skillProposal.expand')}
        </Button>
      )}
    </div>
  );
}

function ExpandableProposalPreview({
  instructions,
}: {
  readonly instructions: string;
}): React.ReactNode {
  const { t } = useI18n();
  const id = useId();
  const ref = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const overflow = useClampedOverflow(ref, 4, instructions);
  const isExpanded = expanded && overflow;

  return (
    <div className="flex min-w-0 flex-col items-start">
      <div
        className="ai-skill-proposal-preview w-full min-w-0 overflow-hidden"
        data-slot="ai-skill-proposal-preview"
      >
        <pre className={cn(AI_CONTENT_CODE_CLASS, 'whitespace-pre-wrap [overflow-wrap:anywhere]')}>
          <code ref={ref} id={id} className={isExpanded ? 'block' : CLAMP_CLASSES[4]}>
            {instructions}
          </code>
        </pre>
      </div>
      {overflow && (
        <Button
          type="button"
          variant="link"
          size="xs"
          data-expand-target="instructions"
          className="mt-1 p-0 underline"
          aria-expanded={isExpanded}
          aria-controls={id}
          onClick={() => setExpanded((value) => !value)}
        >
          {t(isExpanded ? 'ai.workspace.skillProposal.collapse' : 'ai.workspace.skillProposal.expand')}
        </Button>
      )}
    </div>
  );
}

export interface AiSkillProposalPanelProps {
  readonly proposalView: AgentSkillProposalView;
  readonly onResolve?: (input: ResolveSkillProposalInput) => Promise<void>;
  readonly onInspectTarget?: (input: InspectSkillTargetInput) => Promise<SkillTargetInspection>;
}

function buildRenderedPreview(
  name: string,
  description: string,
  instructions: string,
  userInvocable: boolean,
  disableModelInvocation: boolean,
): string {
  const normalizedDescription = description.trim().replace(/\s+/g, ' ');
  const body = instructions.replace(/^[\r\n]+/, '');
  return `---\nname: ${name}\ndescription: ${JSON.stringify(normalizedDescription)}\nuser-invocable: ${userInvocable}\ndisable-model-invocation: ${disableModelInvocation}\n---\n\n${body}${body.endsWith('\n') ? '' : '\n'}`;
}

function validateLocalDraft(name: string, description: string, instructions: string): readonly string[] {
  const errors: string[] = [];
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > 64 || !SKILL_NAME_PATTERN.test(trimmedName)) {
    errors.push('invalidName');
  }
  const trimmedDescription = description.trim();
  if (!trimmedDescription) errors.push('emptyDescription');
  else if (trimmedDescription.length > 500) errors.push('descriptionTooLong');
  if (!instructions.trim()) errors.push('emptyInstructions');
  return errors;
}

export function AiSkillProposalSeat({
  proposal,
  onResolve,
  onInspectTarget,
}: {
  readonly proposal?: AgentSkillProposalView | null;
  readonly onResolve?: (input: ResolveSkillProposalInput) => Promise<void>;
  readonly onInspectTarget?: (input: InspectSkillTargetInput) => Promise<SkillTargetInspection>;
}): React.ReactNode {
  if (!proposal) return null;
  return (
    <AiSkillProposalPanel
      key={skillProposalKey(proposal.identity)}
      proposalView={proposal}
      onResolve={onResolve}
      onInspectTarget={onInspectTarget}
    />
  );
}

export function AiSkillProposalPanel({
  proposalView,
  onResolve,
  onInspectTarget,
}: AiSkillProposalPanelProps): React.ReactNode {
  const { t } = useI18n();
  const toast = useToast();
  const { identity, proposal } = proposalView;

  const [scope, setScope] = useState<SkillProposalScope>(proposal.scope);
  const [name, setName] = useState(proposal.name);
  const [description, setDescription] = useState(proposal.description);
  const [instructions, setInstructions] = useState(proposal.instructions);
  const [userInvocable, setUserInvocable] = useState(proposal.userInvocable);
  const [disableModelInvocation, setDisableModelInvocation] = useState(proposal.disableModelInvocation);

  const [inspection, setInspection] = useState<SkillTargetInspection>({
    scope: proposal.scope,
    workspaceAllowed: proposal.workspaceAllowed,
    exists: Boolean(proposal.existingFileHash),
    existingContent: proposal.existingContent ?? null,
    existingFileHash: proposal.existingFileHash ?? null,
    overwritesBuiltin: proposal.overwritesBuiltin,
    shadowedByWorkspace: proposal.shadowedByWorkspace,
  });

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editorTab, setEditorTab] = useState<'edit' | 'diff' | 'preview'>(
    proposal.existingContent ? 'diff' : 'edit',
  );
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [revisionNote, setRevisionNote] = useState('');
  const revisionInputRef = useRef<HTMLTextAreaElement>(null);
  const [busyAction, setBusyAction] = useState<'save' | 'requestRevision' | 'cancel' | null>(null);
  const busyActionRef = useRef(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inspectSeqRef = useRef(0);

  const scopeItems = useMemo(
    () => [
      { value: 'user' as const, label: t('ai.workspace.skillProposal.scope.user') },
      { value: 'workspace' as const, label: t('ai.workspace.skillProposal.scope.workspace') },
    ],
    [t],
  );

  useEffect(() => {
    if (editorTab === 'diff' && !inspection.existingContent) {
      setEditorTab('edit');
    }
  }, [editorTab, inspection.existingContent]);

  // Re-inspect target file whenever scope or valid name diverges from initial proposal.
  useEffect(() => {
    const seq = ++inspectSeqRef.current;
    let stale = false;
    const trimmed = name.trim();
    if (!onInspectTarget || !SKILL_NAME_PATTERN.test(trimmed)) {
      return () => {
        stale = true;
        inspectSeqRef.current += 1;
      };
    }
    if (scope === proposal.scope && trimmed === proposal.name) {
      setInspection({
        scope: proposal.scope,
        workspaceAllowed: proposal.workspaceAllowed,
        exists: Boolean(proposal.existingFileHash),
        existingContent: proposal.existingContent ?? null,
        existingFileHash: proposal.existingFileHash ?? null,
        overwritesBuiltin: proposal.overwritesBuiltin,
        shadowedByWorkspace: proposal.shadowedByWorkspace,
      });
      return () => {
        stale = true;
        inspectSeqRef.current += 1;
      };
    }
    const timer = window.setTimeout(() => {
      void onInspectTarget({ sessionId: identity.sessionId, scope, name: trimmed })
        .then((result) => {
          if (!stale && inspectSeqRef.current === seq) setInspection(result);
        })
        .catch(() => {
          if (!stale && inspectSeqRef.current === seq) {
            setInspection({
              scope,
              workspaceAllowed: proposal.workspaceAllowed,
              exists: false,
              existingContent: null,
              existingFileHash: null,
              overwritesBuiltin: false,
              shadowedByWorkspace: false,
            });
          }
        });
    }, 150);
    return () => {
      stale = true;
      inspectSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [
    identity.sessionId,
    name,
    onInspectTarget,
    proposal.existingContent,
    proposal.existingFileHash,
    proposal.name,
    proposal.overwritesBuiltin,
    proposal.scope,
    proposal.shadowedByWorkspace,
    proposal.workspaceAllowed,
    scope,
  ]);

  useEffect(() => {
    if (!revisionOpen) return;
    const frame = window.requestAnimationFrame(() => {
      const input = revisionInputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange(end, end);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [revisionOpen]);

  const isUneditedInitial =
    scope === proposal.scope
    && name === proposal.name
    && description === proposal.description
    && instructions === proposal.instructions
    && userInvocable === proposal.userInvocable
    && disableModelInvocation === proposal.disableModelInvocation;

  const localErrors = useMemo(
    () => validateLocalDraft(name, description, instructions),
    [description, instructions, name],
  );
  const serverBlockingIssues = isUneditedInitial ? proposal.validationIssues : [];
  const hasBlockingIssues = localErrors.length > 0 || serverBlockingIssues.length > 0;
  const isUpdate = proposal.mode === 'update' || inspection.exists;

  const renderedAfter = useMemo(
    () => buildRenderedPreview(name.trim() || proposal.name, description, instructions, userInvocable, disableModelInvocation),
    [description, disableModelInvocation, instructions, name, proposal.name, userInvocable],
  );
  const parsedDiff = useMemo(() => {
    if (!inspection.existingContent) return null;
    const before = inspection.existingContent.replace(/\r\n/g, '\n');
    const patch = createPatch('SKILL.md', before, renderedAfter, '', '', { context: Number.MAX_SAFE_INTEGER });
    return parseUnifiedDiffModel('SKILL.md', patch);
  }, [inspection.existingContent, renderedAfter]);

  const trimmedInstructions = useMemo(() => instructions.trim(), [instructions]);

  const handleSave = async (): Promise<void> => {
    if (!onResolve || busyAction || busyActionRef.current || hasBlockingIssues) return;
    busyActionRef.current = true;
    setBusyAction('save');
    setSubmitError(null);
    try {
      await onResolve({
        identity,
        clientOperationId: `skill-proposal-save-${crypto.randomUUID()}`,
        action: 'save',
        scope,
        name: name.trim(),
        description,
        instructions,
        userInvocable,
        disableModelInvocation,
        expectedBaseHash: inspection.existingFileHash ?? null,
      });
      setDialogOpen(false);
      toast.success(t('ai.workspace.skillProposal.savedToast', { name: name.trim() }));
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  };

  const handleRequestRevision = async (): Promise<void> => {
    const trimmed = revisionNote.trim();
    if (!onResolve || busyAction || busyActionRef.current || !trimmed) return;
    busyActionRef.current = true;
    setBusyAction('requestRevision');
    setSubmitError(null);
    try {
      await onResolve({
        identity,
        clientOperationId: `skill-proposal-revise-${crypto.randomUUID()}`,
        action: 'requestRevision',
        note: trimmed,
      });
      setRevisionOpen(false);
      setDialogOpen(false);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  };

  const handleCancel = async (): Promise<void> => {
    if (!onResolve || busyAction || busyActionRef.current) return;
    busyActionRef.current = true;
    setBusyAction('cancel');
    setSubmitError(null);
    try {
      await onResolve({
        identity,
        clientOperationId: `skill-proposal-cancel-${crypto.randomUUID()}`,
        action: 'cancel',
      });
      setDialogOpen(false);
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : String(error));
    } finally {
      busyActionRef.current = false;
      setBusyAction(null);
    }
  };

  const scopeBadgeLabel = scope === 'workspace'
    ? t('ai.workspace.skillProposal.scopeBadge.workspace')
    : t('ai.workspace.skillProposal.scopeBadge.user');

  return (
    <>
      <Card
        size="sm"
        data-slot="ai-skill-proposal-card"
        className="ai-skill-proposal-panel grid min-h-0 max-h-[min(560px,60dvh)] w-full min-w-0 shrink-0 grid-rows-[auto_minmax(0,1fr)_auto] gap-0 py-0"
      >
        <CardHeader className="ai-skill-proposal-panel-header shrink-0 gap-2 px-4 py-3">
          <div className="flex min-w-0 items-start gap-1">
            <span className="flex h-[22px] w-6 shrink-0 items-center justify-center text-primary" aria-hidden="true">
              <BookPlusIcon className="size-4" />
            </span>
            <div className="flex min-w-0 flex-col gap-1">
              <CardTitle className="ai-skill-proposal-panel-title">
                <AiContentTitle>
                  {isUpdate
                    ? t('ai.workspace.skillProposal.titleUpdate')
                    : t('ai.workspace.skillProposal.titleCreate')}
                </AiContentTitle>
              </CardTitle>
              <CardDescription className="flex min-w-0 flex-wrap items-center gap-1">
                <code className="min-w-0 font-mono break-all">/{name.trim() || proposal.name}</code>
                <Badge variant="secondary" size="sm" className={cn('shrink-0', BADGE_TONES.sky)}>
                  {scopeBadgeLabel}
                </Badge>
              </CardDescription>
            </div>
          </div>
          <CardAction>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setEditorTab(inspection.existingContent ? 'diff' : 'edit');
                setDialogOpen(true);
              }}
              disabled={busyAction !== null}
            >
              {inspection.existingContent
                ? t('ai.workspace.skillProposal.reviewDiff')
                : t('ai.workspace.skillProposal.reviewEdit')}
            </Button>
          </CardAction>
        </CardHeader>

        <ScrollArea className="flex min-h-0 min-w-0 flex-col" viewportRender={<div className="h-auto min-h-0 flex-1" />}>
          <ScrollAreaContent style={{ minWidth: 0 }}>
            <CardContent className="flex min-w-0 flex-col gap-3 px-4 pb-2">
              {proposal.summary && (
                <ExpandableProposalText
                  text={proposal.summary}
                  maxLines={2}
                  slot="ai-skill-proposal-summary"
                  expandTarget="summary"
                />
              )}

              <div className="flex min-w-0 flex-col gap-1">
                <p className="text-xs font-medium text-muted-foreground">
                  {t('ai.workspace.skillProposal.field.description')}
                </p>
                <ExpandableProposalText
                  text={description}
                  maxLines={3}
                  slot="ai-skill-proposal-description"
                  expandTarget="description"
                />
              </div>

              {trimmedInstructions && (
                <div className="flex min-w-0 flex-col gap-1">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('ai.workspace.skillProposal.field.instructions')}
                  </p>
                  <ExpandableProposalPreview instructions={trimmedInstructions} />
                </div>
              )}

              {proposal.scopeDowngradeReason && (
                <Alert variant="info" size="sm">
                  <InfoIcon aria-hidden="true" />
                  <AlertDescription>{t('ai.workspace.skillProposal.notice.scopeDowngraded')}</AlertDescription>
                </Alert>
              )}

              {inspection.overwritesBuiltin && (
                <Alert variant="warning" size="sm">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>{t('ai.workspace.skillProposal.notice.overwritesBuiltin')}</AlertDescription>
                </Alert>
              )}

              {inspection.shadowedByWorkspace && (
                <Alert variant="warning" size="sm">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>{t('ai.workspace.skillProposal.notice.shadowedByWorkspace')}</AlertDescription>
                </Alert>
              )}

              {serverBlockingIssues.length > 0 && (
                <Alert variant="destructiveSubtle" size="sm">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>
                    {serverBlockingIssues.length === 1 ? (
                      serverBlockingIssues[0]?.message
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {serverBlockingIssues.map((issue, idx) => (
                          <li key={`${issue.code}-${idx}`}>{issue.message}</li>
                        ))}
                      </ul>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {submitError && (
                <Alert variant="destructiveSubtle" size="sm" role="alert">
                  <TriangleAlertIcon aria-hidden="true" />
                  <AlertDescription>{submitError}</AlertDescription>
                </Alert>
              )}
            </CardContent>
          </ScrollAreaContent>
        </ScrollArea>

        <CardFooter
          className={cn(
            'ai-skill-proposal-panel-footer shrink-0 px-4 pb-3',
            revisionOpen ? 'flex-col items-stretch gap-2 pt-1' : 'flex-wrap justify-end gap-2 pt-2',
          )}
        >
          {revisionOpen ? (
            <>
              <Field className="gap-0" data-slot="ai-skill-proposal-revision">
                <FieldLabel
                  htmlFor={`skill-proposal-revision-${identity.proposalId}`}
                  className="sr-only"
                >
                  {t('ai.workspace.skillProposal.revisionLabel')}
                </FieldLabel>
                <InputGroup
                  variant="transparent"
                  className="ai-panel-note-input ai-skill-proposal-revision-input h-auto min-h-0 items-start"
                  onClick={(event) => {
                    if (event.target === event.currentTarget) {
                      revisionInputRef.current?.focus();
                    }
                  }}
                >
                  <InputGroupTextarea
                    ref={revisionInputRef}
                    id={`skill-proposal-revision-${identity.proposalId}`}
                    className="ai-panel-note-textarea ai-skill-proposal-revision-textarea min-h-[54px] max-h-28 w-full flex-1 resize-none overflow-y-auto px-3 py-2 [field-sizing:content]"
                    value={revisionNote}
                    onChange={(event) => {
                      setRevisionNote(event.target.value);
                      setSubmitError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                      if (event.key === 'Escape' && busyAction === null) {
                        event.preventDefault();
                        event.stopPropagation();
                        setRevisionOpen(false);
                        return;
                      }
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        if (busyAction === null && revisionNote.trim()) {
                          void handleRequestRevision();
                        }
                      }
                    }}
                    placeholder={t('ai.workspace.skillProposal.revisionPlaceholder')}
                    rows={2}
                    disabled={busyAction !== null}
                  />
                </InputGroup>
              </Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="ai-panel-note-hint @max-[380px]/ai-workspace:hidden">
                  {t('ai.workspace.skillProposal.revisionHint')}
                </span>
                <div className="ml-auto flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setRevisionOpen(false)}
                    disabled={busyAction !== null}
                  >
                    {t('common.back')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => void handleRequestRevision()}
                    disabled={!onResolve || busyAction !== null || !revisionNote.trim()}
                  >
                    <AiSubmissionButtonLabel
                      label={t('ai.workspace.skillProposal.sendRevision')}
                      busy={busyAction === 'requestRevision'}
                      busyLabel={t('ai.workspace.question.submitting')}
                    />
                  </Button>
                </div>
              </div>
            </>
          ) : (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleCancel()}
                disabled={!onResolve || busyAction !== null}
              >
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setRevisionOpen(true)}
                disabled={!onResolve || busyAction !== null}
              >
                {t('ai.workspace.skillProposal.requestRevision')}
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void handleSave()}
                disabled={!onResolve || busyAction !== null || hasBlockingIssues}
              >
                <AiSubmissionButtonLabel
                  label={
                    isUpdate
                      ? t('ai.workspace.skillProposal.saveUpdate')
                      : t('ai.workspace.skillProposal.saveCreate')
                  }
                  busy={busyAction === 'save'}
                  busyLabel={t('ai.workspace.skillProposal.saving')}
                />
              </Button>
            </>
          )}
        </CardFooter>
      </Card>

      <Dialog open={dialogOpen} disablePointerDismissal onOpenChange={setDialogOpen}>
        <DialogContent
          className="ai-skill-proposal-dialog flex h-[min(86vh,760px)] max-w-2xl flex-col gap-0 overflow-hidden p-0"
          data-slot="ai-skill-proposal-dialog"
        >
          <DialogHeader className="shrink-0 pl-4 pr-10 pt-4 pb-3">
            <DialogTitle>
              {isUpdate
                ? t('ai.workspace.skillProposal.dialogTitleUpdate')
                : t('ai.workspace.skillProposal.dialogTitleCreate')}
            </DialogTitle>
            <DialogDescription>
              {scope === 'workspace'
                ? t('ai.workspace.skillProposal.dialogDescWorkspace')
                : t('ai.workspace.skillProposal.dialogDescUser')}
            </DialogDescription>
          </DialogHeader>

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="min-h-0 flex-1">
              <div className="flex min-h-full flex-col gap-3 px-4 py-1" data-slot="ai-skill-proposal-dialog-body">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`skill-proposal-scope-${identity.proposalId}`}>
                      {t('ai.workspace.skillProposal.field.scope')}
                    </Label>
                    <Select
                      items={scopeItems}
                      value={scope}
                      onValueChange={(value) => {
                        if (value === 'user' || value === 'workspace') {
                          setScope(value);
                          setSubmitError(null);
                        }
                      }}
                    >
                      <SelectTrigger
                        id={`skill-proposal-scope-${identity.proposalId}`}
                        size="sm"
                        className="w-full"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="user">
                          {t('ai.workspace.skillProposal.scope.user')}
                        </SelectItem>
                        <SelectItem value="workspace" disabled={!proposal.workspaceAllowed}>
                          {t('ai.workspace.skillProposal.scope.workspace')}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={`skill-proposal-name-${identity.proposalId}`}>
                      {t('ai.workspace.skillProposal.field.name')}
                    </Label>
                    <Input
                      id={`skill-proposal-name-${identity.proposalId}`}
                      className="h-8 font-mono text-sm"
                      value={name}
                      onChange={(event) => {
                        setName(event.target.value);
                        setSubmitError(null);
                      }}
                      aria-invalid={localErrors.includes('invalidName') || undefined}
                      placeholder="deploy-orders-api"
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={`skill-proposal-desc-${identity.proposalId}`}>
                      {t('ai.workspace.skillProposal.field.description')}
                    </Label>
                    <span className="text-xs text-muted-foreground">
                      {description.trim().length}/500
                    </span>
                  </div>
                  <Textarea
                    id={`skill-proposal-desc-${identity.proposalId}`}
                    className="resize-none"
                    rows={2}
                    value={description}
                    onChange={(event) => {
                      setDescription(event.target.value);
                      setSubmitError(null);
                    }}
                    aria-invalid={
                      localErrors.includes('emptyDescription')
                      || localErrors.includes('descriptionTooLong')
                        ? true
                        : undefined
                    }
                  />
                </div>

                <div className="flex flex-wrap items-center gap-4">
                  <label className="flex cursor-pointer items-center gap-1.5 text-sm">
                    <Checkbox
                      checked={disableModelInvocation}
                      onCheckedChange={(checked) => setDisableModelInvocation(Boolean(checked))}
                    />
                    <span>{t('ai.workspace.skillProposal.field.manualOnly')}</span>
                  </label>
                  <label className="flex cursor-pointer items-center gap-1.5 text-sm">
                    <Checkbox
                      checked={userInvocable}
                      onCheckedChange={(checked) => setUserInvocable(Boolean(checked))}
                    />
                    <span>{t('ai.workspace.skillProposal.field.userInvocable')}</span>
                  </label>
                </div>

                {localErrors.includes('invalidName') && (
                  <Alert variant="destructiveSubtle" surface="plain" size="sm">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>{t('ai.workspace.skillProposal.error.invalidName')}</AlertDescription>
                  </Alert>
                )}

                {serverBlockingIssues.length > 0 && (
                  <Alert variant="destructiveSubtle" surface="plain" size="sm">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>
                      {serverBlockingIssues.length === 1 ? (
                        serverBlockingIssues[0]?.message
                      ) : (
                        <ul className="flex flex-col gap-1">
                          {serverBlockingIssues.map((issue, idx) => (
                            <li key={`dialog-${issue.code}-${idx}`}>{issue.message}</li>
                          ))}
                        </ul>
                      )}
                    </AlertDescription>
                  </Alert>
                )}

                {submitError && (
                  <Alert variant="destructiveSubtle" surface="plain" size="sm" role="alert">
                    <TriangleAlertIcon aria-hidden="true" />
                    <AlertDescription>{submitError}</AlertDescription>
                  </Alert>
                )}

                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`skill-proposal-body-${identity.proposalId}`}>
                    {t('ai.workspace.skillProposal.field.instructions')}
                  </Label>
                  <ToggleGroup
                    value={[editorTab]}
                    onValueChange={(next) => {
                      const picked = next[0];
                      if (picked === 'edit' || picked === 'diff' || picked === 'preview') {
                        setEditorTab(picked);
                      }
                    }}
                    spacing={0.5}
                    variant="surface"
                    className="h-7 shrink-0 rounded-lg"
                  >
                    <ToggleGroupItem value="edit" className="h-6 rounded-md px-2.5 text-xs">
                      {t('ai.workspace.skillProposal.tab.edit')}
                    </ToggleGroupItem>
                    {inspection.existingContent && (
                      <ToggleGroupItem value="diff" className="h-6 rounded-md px-2.5 text-xs">
                        {t('ai.workspace.skillProposal.tab.diff')}
                      </ToggleGroupItem>
                    )}
                    <ToggleGroupItem value="preview" className="h-6 rounded-md px-2.5 text-xs">
                      {t('ai.workspace.skillProposal.tab.preview')}
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>

                {editorTab === 'edit' && (
                  <Textarea
                    id={`skill-proposal-body-${identity.proposalId}`}
                    className="min-h-48 flex-1 basis-0 resize-none font-mono text-sm leading-6"
                    value={instructions}
                    onChange={(event) => {
                      setInstructions(event.target.value);
                      setSubmitError(null);
                    }}
                    aria-invalid={localErrors.includes('emptyInstructions') || undefined}
                  />
                )}

                {editorTab === 'diff' && parsedDiff && (
                  <div
                    data-slot="ai-skill-proposal-diff"
                    className="flex min-h-48 flex-1 basis-0 flex-col overflow-hidden rounded-md border bg-card"
                  >
                    {parsedDiff.addedCount > 0 || parsedDiff.removedCount > 0 ? (
                      <AiDiffModelView model={parsedDiff.model} foldContext scrollable />
                    ) : (
                      <PanelEmptyState size="sm" title={t('ai.workspace.skillProposal.diffNoChanges')} />
                    )}
                  </div>
                )}

                {editorTab === 'preview' && (
                  <div
                    data-slot="ai-skill-proposal-preview-pane"
                    className="min-h-48 flex-1 basis-0 overflow-auto rounded-md border bg-muted/20 p-3 text-sm"
                  >
                    <MarkdownContent
                      copyLabel={t('common.copy')}
                      copiedLabel={t('common.copied')}
                      showCodeBlockActions={false}
                    >
                      {instructions}
                    </MarkdownContent>
                  </div>
                )}
              </div>
            </ScrollArea>
          </div>

          <DialogFooter className="shrink-0 px-4 py-3">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setDialogOpen(false)}
              disabled={busyAction !== null}
            >
              {t('common.close')}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void handleSave()}
              disabled={!onResolve || busyAction !== null || hasBlockingIssues}
            >
              <AiSubmissionButtonLabel
                label={
                  isUpdate
                    ? t('ai.workspace.skillProposal.saveUpdate')
                    : t('ai.workspace.skillProposal.saveCreate')
                }
                busy={busyAction === 'save'}
                busyLabel={t('ai.workspace.skillProposal.saving')}
              />
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
