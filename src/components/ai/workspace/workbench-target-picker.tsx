import { useMemo } from 'react';
import { useI18n } from '@/hooks/useI18n';
import { useProfileStore } from '@/stores/profileStore';
import { useTerminalStore } from '@/stores/terminalStore';

export interface WorkbenchTargetReference {
  readonly kind: 'terminal' | 'profile';
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

export interface TargetReferenceMatch<T extends { readonly label: string }> {
  readonly target: T;
  readonly start: number;
  readonly end: number;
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

const ASCII_WORD_CHAR = /[A-Za-z0-9_]/u;

function hasTargetBoundary(text: string, start: number, end: number, label: string): boolean {
  if (start > 0 && ASCII_WORD_CHAR.test(label[0]) && ASCII_WORD_CHAR.test(text[start - 1])) {
    return false;
  }
  if (
    end < text.length
    && ASCII_WORD_CHAR.test(label[label.length - 1])
    && ASCII_WORD_CHAR.test(text[end])
  ) {
    return false;
  }
  return true;
}

function deduplicateTargetsByLabel<T extends { readonly label: string }>(
  targets: readonly T[],
): readonly T[] {
  const latestByLabel = new Map<string, T>();
  for (const target of targets) {
    if (!target.label) continue;
    latestByLabel.set(target.label, target);
  }
  return [...latestByLabel.values()].sort((left, right) => right.label.length - left.label.length);
}

/** Find the earliest inline match of any tracked host/terminal target reference. */
export function findTargetReferenceMatch<T extends { readonly label: string }>(
  text: string,
  targets: readonly T[],
  skipOffset?: (offset: number) => boolean,
  fromIndex = 0,
): TargetReferenceMatch<T> | null {
  const ordered = deduplicateTargetsByLabel(targets);
  if (ordered.length === 0) return null;

  let best: TargetReferenceMatch<T> | null = null;
  for (const target of ordered) {
    let cursor = fromIndex;
    while (cursor <= text.length - target.label.length) {
      const start = text.indexOf(target.label, cursor);
      if (start < 0) break;
      const end = start + target.label.length;
      if (
        hasTargetBoundary(text, start, end, target.label)
        && !skipOffset?.(start)
      ) {
        if (
          !best
          || start < best.start
          || (start === best.start && target.label.length > best.target.label.length)
        ) {
          best = { target, start, end };
        }
        break;
      }
      cursor = start + 1;
    }
  }
  return best;
}

/**
 * Expand inline host/terminal labels back into structured mentions at their
 * exact positions in the user prompt when submitting.
 */
export function expandWorkbenchTargetMentions(
  text: string,
  targets: readonly WorkbenchTargetReference[],
  kindLabel: (kind: WorkbenchTargetReference['kind']) => string,
): string {
  const ordered = deduplicateTargetsByLabel(targets);
  if (ordered.length === 0 || !text) return text;

  let result = '';
  let cursor = 0;
  while (cursor < text.length) {
    const match = findTargetReferenceMatch(text, ordered, undefined, cursor);
    if (!match) {
      result += text.slice(cursor);
      break;
    }
    result += text.slice(cursor, match.start);
    result += formatWorkbenchTargetMention(match.target, kindLabel(match.target.kind));
    cursor = match.end;
  }
  return result;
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
