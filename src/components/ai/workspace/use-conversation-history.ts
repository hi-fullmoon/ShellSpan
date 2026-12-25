import { useCallback, useMemo, useState } from 'react';
import type { AiConversationNode } from '@/lib/ai/conversation-node';
import type { AiScrollAnchor } from '@/lib/ai/panel-route';
import {
  advancingConversationHistoryIndex,
  alignHistoryEndToTurnBoundary,
  alignHistoryStartToTurnBoundary,
  initialConversationHistoryIndex,
} from '@/lib/ai/conversation-history';

export interface ConversationHistoryOptions {
  readonly alignToTurn?: boolean;
  readonly maxWindowNodes?: number;
}

interface PendingExternalAnchor {
  readonly key: string;
  readonly allowTrimTail: boolean;
}

export function useConversationHistory(
  allNodes: readonly AiConversationNode[],
  pageSize: number,
  initialAnchor?: AiScrollAnchor,
  onAnchorChange?: (anchor: AiScrollAnchor) => void,
  onLoadOlder?: () => void,
  turnAnchorKey?: string,
  options?: ConversationHistoryOptions,
) {
  const alignToTurn = options?.alignToTurn === true;
  const maxWindowNodes = options?.maxWindowNodes;

  const [history, setHistory] = useState(() => {
    const start = initialConversationHistoryIndex(allNodes, pageSize, initialAnchor, alignToTurn);
    return {
      firstKey: start > 0 ? allNodes[start].key : null,
      endKey: null as string | null,
      following: !initialAnchor || initialAnchor.atBottom === true,
      expanded: false,
      turnAnchorKey,
      pendingAnchor: null as PendingExternalAnchor | null,
    };
  });
  const turnChanged = history.turnAnchorKey !== turnAnchorKey;
  // Do not trim leading history on the same commit that appends a new turn anchor:
  // dropping a multi-row turnProcess could shrink the rendered row count and skip
  // the scroller primitive's append-based top alignment.
  const effectiveFollowing = turnChanged && turnAnchorKey !== undefined ? false : history.following;
  const effectiveEndKey = turnChanged && turnAnchorKey !== undefined ? null : history.endKey;
  let effectiveFirstKey = history.firstKey;
  let derivedEndKey = effectiveEndKey;
  let nextPendingAnchor = history.pendingAnchor;
  if (
    history.pendingAnchor
    && effectiveFirstKey === null
    && maxWindowNodes !== undefined
    && allNodes.length > 0
  ) {
    const anchor = history.pendingAnchor;
    const anchorIndex = allNodes.findIndex((node) => node.key === anchor.key);
    if (anchorIndex > 0) {
      nextPendingAnchor = null;
      const rawNextStart = Math.max(0, anchorIndex - pageSize);
      const nextStart = alignToTurn && rawNextStart > 0
        ? alignHistoryStartToTurnBoundary(allNodes, rawNextStart)
        : rawNextStart;
      effectiveFirstKey = nextStart > 0 ? allNodes[nextStart].key : null;
      if (anchor.allowTrimTail && maxWindowNodes >= pageSize * 2) {
        const currentEnd = derivedEndKey === null
          ? allNodes.length
          : (() => {
              const idx = allNodes.findIndex((node) => node.key === derivedEndKey);
              return idx < 0 || idx <= nextStart ? allNodes.length : idx;
            })();
        if (currentEnd - nextStart > maxWindowNodes) {
          const targetEnd = nextStart + maxWindowNodes;
          const nextEnd = alignToTurn
            ? alignHistoryEndToTurnBoundary(allNodes, targetEnd, nextStart + pageSize)
            : targetEnd;
          derivedEndKey = nextEnd < allNodes.length ? allNodes[nextEnd].key : null;
        }
      }
    } else if (anchorIndex < 0) {
      nextPendingAnchor = null;
    }
  }
  const startIndex = advancingConversationHistoryIndex(
    allNodes, effectiveFirstKey, pageSize, effectiveFollowing && !history.expanded && derivedEndKey === null, alignToTurn,
  );
  const resolvedEndIndex = derivedEndKey === null
    ? allNodes.length
    : (() => {
        const index = allNodes.findIndex((node) => node.key === derivedEndKey);
        return index < 0 || index <= startIndex ? allNodes.length : index;
      })();
  const endIndex = Math.max(startIndex, Math.min(allNodes.length, resolvedEndIndex));
  const firstKey = startIndex > 0 ? allNodes[startIndex].key : null;
  const endKey = endIndex < allNodes.length ? allNodes[endIndex].key : null;
  // Persist the derived boundary before rows commit. Detaching must not remount
  // the prefix just removed by a live append.
  if (
    history.firstKey !== firstKey
    || history.endKey !== endKey
    || history.following !== effectiveFollowing
    || history.turnAnchorKey !== turnAnchorKey
    || history.pendingAnchor !== nextPendingAnchor
  ) {
    setHistory({
      ...history,
      firstKey,
      endKey,
      following: effectiveFollowing,
      turnAnchorKey,
      pendingAnchor: nextPendingAnchor,
    });
  }
  const saveAnchor = useCallback((anchor: AiScrollAnchor) => {
    const following = anchor.atBottom === true && endKey === null;
    setHistory((current) => {
      const expanded = current.expanded && following;
      return current.following === following && current.expanded === expanded
        ? current : { ...current, following, expanded };
    });
    onAnchorChange?.(anchor);
  }, [endKey, onAnchorChange]);
  const resumeFollowing = useCallback(() => {
    setHistory((current) => current.following && !current.expanded && current.endKey === null && current.pendingAnchor === null
      ? current : { ...current, endKey: null, pendingAnchor: null, following: true, expanded: false });
  }, []);
  const nodes = useMemo(
    () => (startIndex > 0 || endIndex < allNodes.length ? allNodes.slice(startIndex, endIndex) : allNodes),
    [allNodes, endIndex, startIndex],
  );
  const revealOlder = useCallback((trimOptions?: { readonly allowTrimTail?: boolean }) => {
    const rawNextStart = Math.max(0, startIndex - pageSize);
    const nextStart = alignToTurn && rawNextStart > 0
      ? alignHistoryStartToTurnBoundary(allNodes, rawNextStart)
      : rawNextStart;
    let nextEnd = endIndex;
    if (
      trimOptions?.allowTrimTail
      && maxWindowNodes !== undefined
      && maxWindowNodes >= pageSize * 2
      && nextEnd - nextStart > maxWindowNodes
    ) {
      const targetEnd = nextStart + maxWindowNodes;
      nextEnd = alignToTurn
        ? alignHistoryEndToTurnBoundary(allNodes, targetEnd, nextStart + pageSize)
        : targetEnd;
    }
    const pendingAnchor = startIndex === 0 && allNodes.length > 0 && maxWindowNodes !== undefined
      ? { key: allNodes[0].key, allowTrimTail: Boolean(trimOptions?.allowTrimTail) }
      : null;
    setHistory((current) => ({
      ...current,
      firstKey: nextStart === 0 ? null : allNodes[nextStart].key,
      endKey: nextEnd < allNodes.length ? allNodes[nextEnd].key : null,
      following: false,
      expanded: true,
      pendingAnchor,
    }));
    if (startIndex === 0) onLoadOlder?.();
  }, [alignToTurn, allNodes, endIndex, maxWindowNodes, onLoadOlder, pageSize, startIndex]);

  const revealNewer = useCallback((trimOptions?: { readonly allowTrimHead?: boolean }) => {
    if (endIndex >= allNodes.length) return;
    const nextEnd = Math.min(allNodes.length, endIndex + pageSize);
    let nextStart = startIndex;
    if (
      trimOptions?.allowTrimHead
      && maxWindowNodes !== undefined
      && maxWindowNodes >= pageSize * 2
      && nextEnd - nextStart > maxWindowNodes
    ) {
      const targetStart = Math.max(0, nextEnd - maxWindowNodes);
      nextStart = alignToTurn
        ? alignHistoryStartToTurnBoundary(allNodes, targetStart)
        : targetStart;
    }
    setHistory((current) => ({
      ...current,
      firstKey: nextStart === 0 ? null : allNodes[nextStart].key,
      endKey: nextEnd < allNodes.length ? allNodes[nextEnd].key : null,
      expanded: true,
    }));
  }, [alignToTurn, allNodes, endIndex, maxWindowNodes, pageSize, startIndex]);

  const jumpToNode = useCallback((nodeKey: string): boolean => {
    const targetIndex = allNodes.findIndex((node) => node.key === nodeKey);
    if (targetIndex < 0) return false;
    if (targetIndex >= startIndex && targetIndex < endIndex) return false;
    const rawStart = Math.max(0, targetIndex - 4);
    const nextStart = alignToTurn && rawStart > 0
      ? alignHistoryStartToTurnBoundary(allNodes, rawStart)
      : rawStart;
    let nextEnd = allNodes.length;
    if (maxWindowNodes !== undefined && allNodes.length - nextStart > maxWindowNodes) {
      const targetEnd = Math.min(allNodes.length, nextStart + maxWindowNodes);
      const minEnd = Math.min(allNodes.length, Math.max(targetIndex + 1, nextStart + pageSize));
      const alignedEnd = alignToTurn
        ? alignHistoryEndToTurnBoundary(allNodes, targetEnd, minEnd)
        : targetEnd;
      nextEnd = alignedEnd > targetIndex ? alignedEnd : minEnd;
    }
    setHistory((current) => ({
      ...current,
      firstKey: nextStart === 0 ? null : allNodes[nextStart].key,
      endKey: nextEnd < allNodes.length ? allNodes[nextEnd].key : null,
      following: false,
      expanded: true,
      pendingAnchor: null,
    }));
    return true;
  }, [alignToTurn, allNodes, endIndex, maxWindowNodes, pageSize, startIndex]);

  const hasNewer = endIndex < allNodes.length;
  return { nodes, startIndex, endIndex, hasNewer, saveAnchor, revealOlder, revealNewer, resumeFollowing, jumpToNode };
}
