import { useMemo } from 'react';
import { ServerIcon, SquareTerminalIcon, XIcon } from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/hooks/useI18n';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';

export interface WorkbenchTargetReference {
  readonly kind: 'terminal' | 'profile';
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export function workbenchTargetKey(ref: WorkbenchTargetReference): string {
  return `${ref.kind}:${ref.id}`;
}

export function formatWorkbenchTargetMention(
  ref: WorkbenchTargetReference,
  kindLabel: string,
): string {
  const idKey = ref.kind === 'terminal' ? 'terminalSessionId' : 'profileId';
  return `@[${kindLabel}: ${ref.label} (${idKey}=${ref.id})]`;
}

export function useWorkbenchTargetReferences(enabled: boolean): readonly WorkbenchTargetReference[] {
  const { t } = useI18n();
  const terminals = useTerminalStore((state) => (enabled ? state.sessions : null));
  const profiles = useProfileStore((state) => (enabled ? state.profiles : null));

  return useMemo<readonly WorkbenchTargetReference[]>(() => {
    if (!enabled || !terminals || !profiles) return [];
    const items: WorkbenchTargetReference[] = [];
    for (const session of terminals) {
      if (session.status !== 'connected') continue;
      items.push({
        kind: 'terminal',
        id: session.sessionId,
        label: session.title,
        detail: session.host === 'local' && session.port === 0
          ? t('ai.workspace.localTarget')
          : `${session.username}@${session.host}:${session.port}`,
      });
    }
    for (const profile of profiles) {
      items.push({
        kind: 'profile',
        id: profile.id,
        label: profile.name || profile.host,
        detail: `${profile.username}@${profile.host}:${profile.port}`,
      });
    }
    return items;
  }, [enabled, profiles, t, terminals]);
}

export interface WorkbenchTargetChipsProps {
  readonly targets: readonly WorkbenchTargetReference[];
  readonly disabled?: boolean;
  readonly onRemove: (target: WorkbenchTargetReference) => void;
}

/**
 * Compact embedded context chips inside the composer card (0px when empty).
 * Hosts and terminals picked via `@` or `+` appear here instead of cluttering the prompt text.
 */
export function WorkbenchTargetChips({
  targets,
  disabled = false,
  onRemove,
}: WorkbenchTargetChipsProps): React.ReactNode {
  const { t } = useI18n();
  if (targets.length === 0) return null;

  return (
    <div
      role="list"
      aria-label={t('ai.workbench.targets.chipRailLabel')}
      data-slot="workbench-target-chips"
      className="flex min-w-0 flex-wrap items-center gap-1.5 pt-2"
    >
      {targets.map((target) => (
        <Tooltip key={workbenchTargetKey(target)}>
          <TooltipTrigger
            render={(
              <span
                role="listitem"
                data-slot="workbench-target-chip"
                data-target-kind={target.kind}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-xs text-foreground"
              />
            )}
          >
            {target.kind === 'terminal' ? (
              <SquareTerminalIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <ServerIcon className="size-3 shrink-0 text-primary" aria-hidden="true" />
            )}
            <span className="min-w-0 max-w-40 truncate font-medium">{target.label}</span>
            <button
              type="button"
              disabled={disabled}
              aria-label={t('ai.workbench.targets.removeChip', { label: target.label })}
              onClick={() => onRemove(target)}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            >
              <XIcon className="size-3" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top" align="start">
            {target.detail}
          </TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}
