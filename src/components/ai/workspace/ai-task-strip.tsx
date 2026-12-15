import { useId, useState } from 'react';
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  CircleDashedIcon,
  ListTodoIcon,
  LoaderCircleIcon,
  OctagonAlertIcon,
  PauseCircleIcon,
} from 'lucide-react';

import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { useI18n } from '@/hooks/useI18n';
import type { AgentSessionPlanStep } from '@/types/agent-session';
import { cn } from '@/lib/utils';
import { AiContentTitle } from './ai-content-title';
import { AI_EXPANDED_TITLE_CLASS } from './ai-style-classes';

export interface AiTaskStripProps {
  readonly steps: readonly AgentSessionPlanStep[];
  readonly active?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
}

type TaskDisplayStatus = AgentSessionPlanStep['status'] | 'paused';

const TASK_STATUS_ORDER = ['completed', 'inProgress', 'paused', 'pending', 'blocked', 'failed'] as const;

function TaskStatusIcon({ status }: { readonly status: TaskDisplayStatus }): React.ReactNode {
  switch (status) {
    case 'completed':
      return <CheckCircle2Icon data-status="completed" />;
    case 'inProgress':
      return <LoaderCircleIcon data-status="inProgress" />;
    case 'paused':
      return <PauseCircleIcon data-status="paused" />;
    case 'blocked':
    case 'failed':
      return <OctagonAlertIcon data-status={status} />;
    case 'pending':
      return <CircleDashedIcon data-status="pending" />;
  }
}

/** Collapsible projection of real Agent Runtime plan steps. */
export function AiTaskStrip({
  steps,
  active = true,
  open: controlledOpen,
  onOpenChange,
}: AiTaskStripProps): React.ReactNode {
  const { t } = useI18n();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const handleOpenChange = (next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const progressId = useId();
  if (steps.length === 0) return null;
  const displayStatus = (step: AgentSessionPlanStep): TaskDisplayStatus => (
    step.status === 'inProgress' && !active ? 'paused' : step.status
  );
  const progress = TASK_STATUS_ORDER.flatMap((status) => {
    const count = steps.filter((step) => displayStatus(step) === status).length;
    return count > 0 ? [t(`ai.workspace.tasks.${status}`, { count })] : [];
  }).join(' · ');

  return (
    <Collapsible
      open={open}
      onOpenChange={handleOpenChange}
      className="ai-task-strip w-full min-w-0 shrink-0 overflow-hidden box-border"
      data-slot="ai-task-strip"
    >
      <CollapsibleTrigger
        className="ai-task-strip-trigger flex min-h-8 w-full min-w-0 cursor-default items-center gap-1 px-3 py-1 [&>:last-child]:ml-auto"
        aria-label={t('ai.workspace.tasks.toggle', { count: steps.length })}
        aria-describedby={progressId}
      >
        <ListTodoIcon aria-hidden="true" data-icon="inline-start" />
        <span className="ai-task-strip-title shrink-0">{t('ai.workspace.tasks.title')}</span>
        <span id={progressId} className={cn('ai-task-strip-progress min-w-0 flex-auto line-clamp-2 whitespace-pre-wrap [overflow-wrap:anywhere]', open && AI_EXPANDED_TITLE_CLASS)}>
          {progress}
        </span>
        {open
          ? <ChevronDownIcon aria-hidden="true" data-icon="inline-end" />
          : <ChevronUpIcon aria-hidden="true" data-icon="inline-end" />}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul
          className={cn(
            'ai-task-strip-list m-0 flex max-h-65 list-none flex-col overflow-y-auto px-3 pt-1 pb-2',
            steps.some((step) => Boolean(step.detail?.trim())) ? 'gap-2.5' : 'gap-2',
          )}
          tabIndex={0}
        >
          {steps.map((step) => {
            const status = displayStatus(step);
            const detail = step.detail?.trim();
            return (
              <li
                className={cn(
                  'relative flex min-h-5 min-w-0 shrink-0 gap-1',
                  detail ? 'items-start' : 'items-center',
                )}
                key={step.id}
                data-status={status}
              >
                <span className={cn('ai-task-strip-status grid size-4 shrink-0 place-items-center', detail && 'mt-0.5')} aria-hidden="true">
                  <TaskStatusIcon status={status} />
                </span>
                <span className="sr-only">{t(`ai.workspace.tasks.status.${status}`)}: </span>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <AiContentTitle
                    className={cn(
                      'w-full',
                      status === 'inProgress'
                        ? 'font-medium text-foreground'
                        : status === 'completed'
                          ? 'text-muted-foreground'
                          : 'text-foreground/90',
                    )}
                  >
                    {step.title}
                  </AiContentTitle>
                  {detail && (
                    <p
                      data-slot="ai-task-step-detail"
                      className="m-0 text-xs leading-[1.45] text-muted-foreground/85 whitespace-pre-wrap [overflow-wrap:anywhere]"
                    >
                      {detail}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}
