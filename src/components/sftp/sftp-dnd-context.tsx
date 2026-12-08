import React from 'react';
import {
  DndContext,
  type CollisionDetection,
  type DragEndEvent,
  DragOverlay,
  type Modifier,
  pointerWithin,
  rectIntersection,
  useDndContext,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { getEventCoordinates } from '@dnd-kit/utilities';
import { FileIcon, FolderIcon, LinkIcon } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { TrackpadSafePointerSensor } from '@/lib/trackpad-safe-pointer-sensor';
import { cn } from '@/lib/utils';
import type { FileEntry } from './utils';

export interface SftpDndPayload {
  side: 'local' | 'remote';
  entries: FileEntry[];
}

export interface SftpDndDropData {
  side: 'local' | 'remote';
  targetPath?: string;
}

export interface SftpDndContextProps {
  children: React.ReactNode;
  onDragEnd: (source: SftpDndPayload, targetSide: 'local' | 'remote', targetPath?: string) => void;
}

const isPointerInsideListViewport = (
  node: HTMLElement | null | undefined,
  pointerCoordinates: { x: number; y: number } | null | undefined,
): boolean => {
  if (!node || !pointerCoordinates) return true;
  const listbox = node.closest('[role="listbox"]');
  if (!listbox) return true;
  const rect = listbox.getBoundingClientRect();
  return (
    pointerCoordinates.x >= rect.left
    && pointerCoordinates.x <= rect.right
    && pointerCoordinates.y >= rect.top
    && pointerCoordinates.y <= rect.bottom
  );
};

export const prioritizeDirectoryDropCollision: CollisionDetection = (args) => {
  const rawHits = args.pointerCoordinates ? pointerWithin(args) : rectIntersection(args);
  const hits = rawHits.filter((hit) => {
    const droppable = args.droppableContainers.find((container) => container.id === hit.id);
    const data = droppable?.data.current as SftpDndDropData | undefined;
    if (!data?.targetPath) return true;
    return isPointerInsideListViewport(droppable?.node.current, args.pointerCoordinates);
  });
  if (hits.length <= 1) return hits;
  const activePayload = args.active.data.current as SftpDndPayload | undefined;
  const directoryHit = hits.find((hit) => {
    const droppable = args.droppableContainers.find((container) => container.id === hit.id);
    const data = droppable?.data.current as SftpDndDropData | undefined;
    return Boolean(data?.targetPath && activePayload && data.side !== activePayload.side);
  });
  return directoryHit ? [directoryHit] : hits;
};

const DRAG_PREVIEW_CURSOR_OFFSET = 12;

const offsetDragPreviewFromCursor: Modifier = ({
  activatorEvent,
  activeNodeRect,
  transform,
}) => {
  const pointer = activatorEvent
    ? getEventCoordinates(activatorEvent)
    : null;

  if (!pointer || !activeNodeRect) return transform;

  return {
    ...transform,
    x:
      transform.x +
      pointer.x -
      activeNodeRect.left +
      DRAG_PREVIEW_CURSOR_OFFSET,
    y:
      transform.y +
      pointer.y -
      activeNodeRect.top +
      DRAG_PREVIEW_CURSOR_OFFSET,
  };
};

const dragPreviewModifiers = [offsetDragPreviewFromCursor];

const SftpDragPreview: React.FC<{
  payload: SftpDndPayload;
  visible: boolean;
}> = ({ payload, visible }) => {
  const entry = payload.entries[0];
  if (!entry) return null;

  const Icon =
    entry.kind === 'directory'
      ? FolderIcon
      : entry.kind === 'symlink'
        ? LinkIcon
        : FileIcon;

  return (
    <div
      className={cn(
        'relative flex size-24 cursor-grabbing flex-col items-center justify-center gap-2 rounded-xl border border-app-border bg-app-surface p-2 text-app-text shadow-[var(--shadow-dialog)]',
        !visible && 'invisible',
      )}
    >
      {payload.entries.length > 1 && (
        <Badge className="absolute right-1.5 top-1.5 px-1.5">
          {payload.entries.length}
        </Badge>
      )}
      <Icon
        aria-hidden="true"
        className={cn(
          'size-8 shrink-0',
          entry.kind === 'directory' || entry.kind === 'symlink'
            ? 'text-app-primary'
            : 'text-app-text-soft',
        )}
      />
      <span className="w-full truncate text-center text-xs font-medium">
        {entry.name}
      </span>
    </div>
  );
};

const SftpDragOverlay: React.FC = () => {
  const { active } = useDndContext();
  const payload = active?.data.current as SftpDndPayload | undefined;
  const [measuredActiveId, setMeasuredActiveId] = React.useState<
    string | number | null
  >(null);

  React.useEffect(() => {
    if (!active) {
      setMeasuredActiveId(null);
      return;
    }

    const animationFrame = window.requestAnimationFrame(() => {
      setMeasuredActiveId(active.id);
    });

    return () => window.cancelAnimationFrame(animationFrame);
  }, [active]);

  return (
    <DragOverlay dropAnimation={null} modifiers={dragPreviewModifiers}>
      {payload ? (
        <SftpDragPreview
          payload={payload}
          visible={measuredActiveId === active?.id}
        />
      ) : null}
    </DragOverlay>
  );
};

export const SftpDndContext: React.FC<SftpDndContextProps> = ({
  children,
  onDragEnd,
}) => {
  const sensors = useSensors(
    useSensor(TrackpadSafePointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
  );

  const handleDragEnd = (event: DragEndEvent): void => {
    const payload = event.active.data.current as SftpDndPayload | undefined;
    const targetData = event.over?.data.current as SftpDndDropData | undefined;
    if (payload && targetData?.side && payload.side !== targetData.side) {
      onDragEnd(payload, targetData.side, targetData.targetPath);
    }
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={prioritizeDirectoryDropCollision}
      // Cross-pane drags carry the pointer over the source list's edge, which
      // would make autoScroll scroll the source list horizontally as a side
      // effect. Keep lists still while dragging.
      autoScroll={false}
      onDragEnd={handleDragEnd}
    >
      {children}
      <SftpDragOverlay />
    </DndContext>
  );
};
