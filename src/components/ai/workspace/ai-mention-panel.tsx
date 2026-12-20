import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { PanelEmptyState } from '@/components/ui/empty-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useI18n } from '@/hooks/useI18n';
import { cn } from '@/lib/utils';
import type { ComposerHistoryProps } from './ai-composer-add-menu';
import type { AiSessionSummary } from '@/lib/ai/session-adapter';
import { AiComposerMenuRow } from './ai-composer-menu-content';
import type { WorkbenchTargetReference } from './workbench-target-picker';

export interface MentionContext extends Omit<ComposerHistoryProps, 'onReadSession'> {
  readonly agent: boolean;
  readonly onUpload: () => void;
  readonly onSession?: (summary: AiSessionSummary) => void;
  readonly workbenchTargets?: readonly WorkbenchTargetReference[];
  readonly onSelectTarget?: (target: WorkbenchTargetReference) => void;
  readonly onMountFolder?: () => void;
  readonly workbenchFolderMounted?: boolean;
}
export interface MentionOption {
  readonly key: string;
  readonly label: string;
  readonly accessibleLabel?: string;
  readonly detail?: string;
  readonly inlineDetail?: boolean;
  readonly searchText?: string;
  readonly icon: ReactNode;
  readonly choose: () => void;
  readonly enterDirectory?: () => void;
}
export interface MentionGroup {
  readonly label: string;
  readonly options: readonly MentionOption[];
  readonly notice?: ReactNode;
  readonly showEmptyLabel?: boolean;
  readonly hideLabel?: boolean;
}

const LOADING_SKELETON_WIDTHS = ['w-2/5', 'w-3/5', 'w-1/2', 'w-2/5'] as const;

export function AiMentionPanel({ id, groups, index, onIndexChange, empty, emptyLabel, header, label, loadingSkeleton = false }: {
  readonly id: string; readonly groups: readonly MentionGroup[]; readonly index: number;
  readonly onIndexChange: (index: number) => void;
  readonly empty: boolean;
  readonly emptyLabel?: string;
  readonly header?: ReactNode;
  readonly label?: string;
  readonly loadingSkeleton?: boolean;
}) {
  const { t } = useI18n();
  let offset = 0;
  return <div data-mention-completion="" className="flex h-full min-h-0 flex-1 flex-col text-muted-foreground">
    {header && <div className="shrink-0 px-3.5 pt-3 pb-1 text-xs text-muted-foreground">{header}</div>}
    <div id={id} role="listbox" aria-label={label ?? t('ai.workspace.mentions.title')} className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn('flex min-h-full flex-col gap-1 p-2', empty && 'justify-center')}>
      {groups.map(group => group.options.length === 0 && !group.showEmptyLabel
        ? group.notice && <div key={group.label} role="status" className="px-1.5 py-1 text-xs text-muted-foreground">{group.notice}</div>
        : <div key={group.label} role="group" aria-label={group.label}>
        {!group.hideLabel && <p className="px-1.5 py-0.5 text-xs font-medium">{group.label}</p>}
        {group.options.map(option => {
          const position = offset++;
          return <Button key={option.key} id={`${id}-${position}`} type="button" role="option" tabIndex={-1}
            aria-label={option.accessibleLabel ?? option.label} aria-description={option.detail} aria-selected={position === index}
            variant="ghost" size="sm"
            className={cn(
              'h-auto min-h-7 w-full min-w-0 justify-start gap-1 px-1.5 py-1 text-sm leading-5 font-normal',
              position === index && 'bg-accent text-accent-foreground',
            )}
            onMouseEnter={() => onIndexChange(position)}
            onMouseDown={event => event.preventDefault()} onClick={option.choose}>
            <AiComposerMenuRow option={option} />
          </Button>;
        })}
        {group.notice && <div role="status" className="px-1.5 py-1 text-xs text-muted-foreground">{group.notice}</div>}
      </div>)}
      {loadingSkeleton && <div aria-hidden="true" data-slot="ai-mention-loading-skeleton" className="flex flex-col gap-1 px-1.5 py-1">
        {LOADING_SKELETON_WIDTHS.map((width, skeletonIndex) => (
          <div key={skeletonIndex} className="flex h-7 items-center gap-1">
            <Skeleton className="size-3.5 shrink-0 rounded-sm" />
            <Skeleton className={cn('h-3.5 rounded-sm', width)} />
          </div>
        ))}
      </div>}
      {empty && <PanelEmptyState title={emptyLabel ?? t('ai.workspace.addMenu.noMatch')} size="sm" />}
      </div>
    </div>
  </div>;
}
