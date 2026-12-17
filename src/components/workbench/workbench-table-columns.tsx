import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext,
  type CollisionDetection,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent,
  type DroppableContainer,
  type Modifier,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS, type Transform } from '@dnd-kit/utilities';
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon } from 'lucide-react';
import { TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useI18n } from '@/hooks/useI18n';
import { onLocalStateHydrated, readLocalState, saveLocalState } from '@/lib/preferences/local-state';
import { TrackpadSafePointerSensor } from '@/lib/trackpad-safe-pointer-sensor';
import { cn } from '@/lib/utils';
import {
  WORKBENCH_TABLE_HEADER_CLASS,
  WORKBENCH_TABLE_HEADER_ROW_CLASS,
  WORKBENCH_TABLE_HEAD_CLASS,
  type WorkbenchTableSort,
} from './workbench-view-mode';

export const WORKBENCH_TABLE_COLUMN_MIN_WIDTH = 80;
const WORKBENCH_TABLE_WEIGHT_MIN = 1;
const WORKBENCH_TABLE_WEIGHT_MAX = 1000;
const KEYBOARD_RESIZE_STEP_PX = 16;
const KEYBOARD_RESIZE_LARGE_STEP_PX = 40;
const RESIZE_OVERLAY_ACTIVATION_PX = 2;

export interface WorkbenchTableColumnDef<TId extends string = string> {
  id: TId;
  /** Default relative width weight. Must be positive. */
  defaultWeight: number;
  /** Minimum column width in pixels when resizing (defaults to 80px). */
  minWidth?: number;
  /** Responsive visibility className applied to both header and body cells. */
  responsiveClassName?: string;
}

export interface WorkbenchTableColumnLayout<TId extends string = string> {
  order: TId[];
  weights: Record<TId, number>;
}

export interface HorizontalDragBounds {
  left: number;
  right: number;
}

export function clampHorizontalDragTransform(
  transform: Transform,
  draggingNodeRect: { left: number; right: number; width: number } | null,
  bounds: HorizontalDragBounds | null,
): Transform {
  if (!draggingNodeRect || !bounds || bounds.right <= bounds.left) {
    return {
      ...transform,
      y: 0,
    };
  }

  const minX = bounds.left - draggingNodeRect.left;
  const maxX = bounds.right - draggingNodeRect.right;
  const clampedX =
    minX > maxX
      ? 0
      : Math.min(maxX, Math.max(minX, transform.x));

  return {
    ...transform,
    x: clampedX,
    y: 0,
  };
}

export const horizontalHeaderCollisionDetection: CollisionDetection = ({
  droppableContainers,
  droppableRects,
  pointerCoordinates,
  collisionRect,
}) => {
  const targetX =
    pointerCoordinates?.x ??
    (collisionRect ? collisionRect.left + collisionRect.width / 2 : null);
  if (targetX === null) {
    return [];
  }

  const candidates: Array<{
    id: UniqueIdentifier;
    droppableContainer: DroppableContainer;
    edgeDistance: number;
    centerDistance: number;
  }> = [];

  for (const droppableContainer of droppableContainers) {
    const rect = droppableRects.get(droppableContainer.id);
    if (!rect) {
      continue;
    }
    const edgeDistance =
      targetX < rect.left
        ? rect.left - targetX
        : targetX > rect.right
          ? targetX - rect.right
          : 0;
    const centerDistance = Math.abs(targetX - (rect.left + rect.width / 2));
    candidates.push({
      id: droppableContainer.id,
      droppableContainer,
      edgeDistance,
      centerDistance,
    });
  }

  candidates.sort((a, b) =>
    a.edgeDistance !== b.edgeDistance
      ? a.edgeDistance - b.edgeDistance
      : a.centerDistance - b.centerDistance,
  );

  return candidates.map(({ id, droppableContainer, edgeDistance, centerDistance }) => ({
    id,
    data: {
      droppableContainer,
      value: edgeDistance > 0 ? edgeDistance : centerDistance,
    },
  }));
};

function clampWeight(value: number): number {
  return Number(Math.min(WORKBENCH_TABLE_WEIGHT_MAX, Math.max(WORKBENCH_TABLE_WEIGHT_MIN, value)).toFixed(4));
}

export function defaultWorkbenchTableColumnLayout<TId extends string>(
  definitions: readonly WorkbenchTableColumnDef<TId>[],
): WorkbenchTableColumnLayout<TId> {
  const weights = {} as Record<TId, number>;
  const order: TId[] = [];
  for (const def of definitions) {
    order.push(def.id);
    weights[def.id] = clampWeight(def.defaultWeight);
  }
  return { order, weights };
}

export function normalizeWorkbenchTableColumnLayout<TId extends string>(
  raw: unknown,
  definitions: readonly WorkbenchTableColumnDef<TId>[],
): WorkbenchTableColumnLayout<TId> {
  const fallback = defaultWorkbenchTableColumnLayout(definitions);
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }

  const candidate = raw as { order?: unknown; weights?: unknown };
  const validIds = new Set<TId>(definitions.map((def) => def.id));
  const seen = new Set<TId>();
  const order: TId[] = [];

  if (Array.isArray(candidate.order)) {
    for (const item of candidate.order) {
      if (typeof item === 'string' && validIds.has(item as TId) && !seen.has(item as TId)) {
        seen.add(item as TId);
        order.push(item as TId);
      }
    }
  }
  for (const def of definitions) {
    if (!seen.has(def.id)) {
      order.push(def.id);
    }
  }

  const weights = { ...fallback.weights };
  if (candidate.weights && typeof candidate.weights === 'object' && !Array.isArray(candidate.weights)) {
    const rawWeights = candidate.weights as Record<string, unknown>;
    for (const def of definitions) {
      const value = rawWeights[def.id];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        weights[def.id] = clampWeight(value);
      }
    }
  }

  return { order, weights };
}

export function readWorkbenchTableColumnLayout<TId extends string>(
  storageKey: string,
  definitions: readonly WorkbenchTableColumnDef<TId>[],
): WorkbenchTableColumnLayout<TId> {
  try {
    const saved = readLocalState(storageKey);
    if (!saved) {
      return defaultWorkbenchTableColumnLayout(definitions);
    }
    return normalizeWorkbenchTableColumnLayout(JSON.parse(saved), definitions);
  } catch {
    return defaultWorkbenchTableColumnLayout(definitions);
  }
}

export function saveWorkbenchTableColumnLayout<TId extends string>(
  storageKey: string,
  layout: WorkbenchTableColumnLayout<TId>,
): void {
  try {
    saveLocalState(storageKey, JSON.stringify(layout));
  } catch {
    // Table interaction remains usable when local preference storage is unavailable.
  }
}

export function reorderWorkbenchTableColumns<TId extends string>(
  order: readonly TId[],
  activeId: TId,
  overId: TId,
): TId[] {
  if (activeId === overId) return [...order];
  const oldIndex = order.indexOf(activeId);
  const newIndex = order.indexOf(overId);
  if (oldIndex < 0 || newIndex < 0 || oldIndex === newIndex) {
    return [...order];
  }
  return arrayMove([...order], oldIndex, newIndex);
}

export function resizeAdjacentWorkbenchTableColumns<TId extends string>(
  weights: Readonly<Record<TId, number>>,
  leftId: TId,
  rightId: TId,
  leftStartPx: number,
  rightStartPx: number,
  deltaPx: number,
  leftMinPx = WORKBENCH_TABLE_COLUMN_MIN_WIDTH,
  rightMinPx = WORKBENCH_TABLE_COLUMN_MIN_WIDTH,
): Record<TId, number> {
  const leftWeight = weights[leftId];
  const rightWeight = weights[rightId];
  const totalWeight = leftWeight + rightWeight;
  const totalPx = leftStartPx + rightStartPx;

  if (!Number.isFinite(totalWeight) || totalWeight <= 0 || !Number.isFinite(totalPx) || totalPx <= 0) {
    return { ...weights };
  }

  let effectiveLeftMin = Math.max(1, leftMinPx);
  let effectiveRightMin = Math.max(1, rightMinPx);
  if (effectiveLeftMin + effectiveRightMin > totalPx) {
    const scale = totalPx / (effectiveLeftMin + effectiveRightMin);
    effectiveLeftMin *= scale;
    effectiveRightMin *= scale;
  }

  const maxLeftPx = Math.max(effectiveLeftMin, totalPx - effectiveRightMin);
  const nextLeftPx = Math.min(maxLeftPx, Math.max(effectiveLeftMin, leftStartPx + deltaPx));
  const nextRightPx = Math.max(effectiveRightMin, totalPx - nextLeftPx);
  const nextTotalPx = nextLeftPx + nextRightPx;

  const nextLeftWeight = Number(((nextLeftPx / nextTotalPx) * totalWeight).toFixed(4));
  const nextRightWeight = Number(Math.max(0.0001, totalWeight - nextLeftWeight).toFixed(4));

  return {
    ...weights,
    [leftId]: nextLeftWeight,
    [rightId]: nextRightWeight,
  };
}

export function resetAdjacentWorkbenchTableColumnWeights<TId extends string>(
  weights: Readonly<Record<TId, number>>,
  definitions: readonly WorkbenchTableColumnDef<TId>[],
  leftId: TId,
  rightId: TId,
): Record<TId, number> {
  const leftDef = definitions.find((def) => def.id === leftId);
  const rightDef = definitions.find((def) => def.id === rightId);
  if (!leftDef || !rightDef) {
    return { ...weights };
  }

  const combinedCurrent = weights[leftId] + weights[rightId];
  const combinedDefault = leftDef.defaultWeight + rightDef.defaultWeight;
  if (combinedCurrent <= 0 || combinedDefault <= 0) {
    return defaultWorkbenchTableColumnLayout(definitions).weights;
  }

  const expectedLeft = Number(((combinedCurrent * leftDef.defaultWeight) / combinedDefault).toFixed(4));
  const expectedRight = Number((combinedCurrent - expectedLeft).toFixed(4));

  // If this pair is already at its default ratio, double-clicking resets all columns to defaults.
  const alreadyAtPairDefault =
    Math.abs(weights[leftId] - expectedLeft) < 0.05 && Math.abs(weights[rightId] - expectedRight) < 0.05;
  if (alreadyAtPairDefault) {
    return defaultWorkbenchTableColumnLayout(definitions).weights;
  }

  return {
    ...weights,
    [leftId]: expectedLeft,
    [rightId]: expectedRight,
  };
}

export interface UseWorkbenchTableColumnsResult<TId extends string> {
  layout: WorkbenchTableColumnLayout<TId>;
  orderedColumns: WorkbenchTableColumnDef<TId>[];
  columnOrder: TId[];
  weights: Record<TId, number>;
  reorderColumns: (activeId: TId, overId: TId) => void;
  setWeights: (nextWeights: Record<TId, number>, commit?: boolean) => void;
  resetAdjacentWeights: (leftId: TId, rightId: TId) => void;
  resetLayout: () => void;
}

export function useWorkbenchTableColumns<TId extends string>(
  storageKey: string,
  definitions: readonly WorkbenchTableColumnDef<TId>[],
): UseWorkbenchTableColumnsResult<TId> {
  const definitionsRef = useRef(definitions);
  definitionsRef.current = definitions;

  const [layout, setLayout] = useState<WorkbenchTableColumnLayout<TId>>(() =>
    readWorkbenchTableColumnLayout(storageKey, definitions),
  );
  const hasEditedRef = useRef(false);

  useEffect(
    () =>
      onLocalStateHydrated(() => {
        if (!hasEditedRef.current) {
          setLayout(readWorkbenchTableColumnLayout(storageKey, definitionsRef.current));
        }
      }),
    [storageKey],
  );

  const definitionMap = useMemo(() => {
    const map = new Map<TId, WorkbenchTableColumnDef<TId>>();
    for (const def of definitions) {
      map.set(def.id, def);
    }
    return map;
  }, [definitions]);

  const orderedColumns = useMemo(
    () =>
      layout.order
        .map((id) => definitionMap.get(id))
        .filter((def): def is WorkbenchTableColumnDef<TId> => Boolean(def)),
    [definitionMap, layout.order],
  );

  const reorderColumns = useCallback(
    (activeId: TId, overId: TId) => {
      hasEditedRef.current = true;
      setLayout((current) => {
        const nextOrder = reorderWorkbenchTableColumns(current.order, activeId, overId);
        if (nextOrder.every((id, index) => id === current.order[index])) {
          return current;
        }
        const nextLayout: WorkbenchTableColumnLayout<TId> = {
          order: nextOrder,
          weights: current.weights,
        };
        saveWorkbenchTableColumnLayout(storageKey, nextLayout);
        return nextLayout;
      });
    },
    [storageKey],
  );

  const setWeights = useCallback(
    (nextWeights: Record<TId, number>, commit = false) => {
      hasEditedRef.current = true;
      setLayout((current) => {
        const nextLayout: WorkbenchTableColumnLayout<TId> = {
          order: current.order,
          weights: nextWeights,
        };
        if (commit) {
          saveWorkbenchTableColumnLayout(storageKey, nextLayout);
        }
        return nextLayout;
      });
    },
    [storageKey],
  );

  const resetAdjacentWeights = useCallback(
    (leftId: TId, rightId: TId) => {
      hasEditedRef.current = true;
      setLayout((current) => {
        const nextWeights = resetAdjacentWorkbenchTableColumnWeights(
          current.weights,
          definitionsRef.current,
          leftId,
          rightId,
        );
        const nextLayout: WorkbenchTableColumnLayout<TId> = {
          order: current.order,
          weights: nextWeights,
        };
        saveWorkbenchTableColumnLayout(storageKey, nextLayout);
        return nextLayout;
      });
    },
    [storageKey],
  );

  const resetLayout = useCallback(() => {
    hasEditedRef.current = true;
    const nextLayout = defaultWorkbenchTableColumnLayout(definitionsRef.current);
    setLayout(nextLayout);
    saveWorkbenchTableColumnLayout(storageKey, nextLayout);
  }, [storageKey]);

  return {
    layout,
    orderedColumns,
    columnOrder: layout.order,
    weights: layout.weights,
    reorderColumns,
    setWeights,
    resetAdjacentWeights,
    resetLayout,
  };
}

export interface WorkbenchInteractiveColumnHeaderItem<
  TId extends string,
  TSortColumn extends string = never,
> {
  id: TId;
  label: string;
  sortColumn?: TSortColumn;
  responsiveClassName?: string;
  minWidth?: number;
}

interface WorkbenchInteractiveTableHeaderProps<
  TId extends string,
  TSortColumn extends string = never,
> {
  columns: readonly WorkbenchInteractiveColumnHeaderItem<TId, TSortColumn>[];
  weights: Readonly<Record<TId, number>>;
  sort?: WorkbenchTableSort<TSortColumn> | null;
  onSort?: (column: TSortColumn) => void;
  onReorder: (activeId: TId, overId: TId) => void;
  onWeightsChange: (nextWeights: Record<TId, number>, commit?: boolean) => void;
  onResetAdjacentWeights: (leftId: TId, rightId: TId) => void;
  actionLabel: string;
  actionWidth?: 'default' | 'compact';
  actionHeaderClassName?: string;
}

interface InteractiveColumnHeadProps<TId extends string, TSortColumn extends string> {
  column: WorkbenchInteractiveColumnHeaderItem<TId, TSortColumn>;
  widthStyle: string;
  isVisible: boolean;
  canDrag: boolean;
  isAnyDragging: boolean;
  isAnyResizing: boolean;
  isThisResizing: boolean;
  nextVisibleColumnId: TId | null;
  sort?: WorkbenchTableSort<TSortColumn> | null;
  onSort?: (column: TSortColumn) => void;
  shouldSuppressSortClick: () => boolean;
  onKeyboardMove: (id: TId, direction: -1 | 1) => void;
  onStartResize: (leftId: TId, rightId: TId, event: React.PointerEvent<HTMLDivElement>) => void;
  onDoubleClickResize: (leftId: TId, rightId: TId) => void;
  onKeyboardResize: (leftId: TId, rightId: TId, deltaPx: number) => void;
}

function InteractiveColumnHead<TId extends string, TSortColumn extends string>({
  column,
  widthStyle,
  isVisible,
  canDrag,
  isAnyDragging,
  isAnyResizing,
  isThisResizing,
  nextVisibleColumnId,
  sort,
  onSort,
  shouldSuppressSortClick,
  onKeyboardMove,
  onStartResize,
  onDoubleClickResize,
  onKeyboardResize,
}: InteractiveColumnHeadProps<TId, TSortColumn>) {
  const { t } = useI18n();
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: column.id,
    disabled: !isVisible
      ? { draggable: true, droppable: true }
      : !canDrag || isAnyResizing,
  });

  const isSortable = Boolean(column.sortColumn && onSort);
  const isActiveSort = Boolean(isSortable && sort?.column === column.sortColumn);
  const ariaSort = isSortable
    ? isActiveSort
      ? sort?.direction === 'asc'
        ? 'ascending'
        : 'descending'
      : 'none'
    : undefined;
  const SortIcon = !isActiveSort
    ? ArrowUpDownIcon
    : sort?.direction === 'asc'
      ? ArrowUpIcon
      : ArrowDownIcon;

  const translateStyle = CSS.Translate.toString(transform);

  const handleHeaderKeyDown = (event: React.KeyboardEvent<HTMLTableCellElement>): void => {
    if (!canDrag || !event.altKey) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onKeyboardMove(column.id, -1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onKeyboardMove(column.id, 1);
    }
  };

  return (
    <TableHead
      ref={setNodeRef}
      aria-sort={ariaSort}
      data-workbench-column-id={column.id}
      data-dragging={isDragging ? 'true' : undefined}
      data-resizing={isThisResizing ? 'true' : undefined}
      style={{
        width: widthStyle,
        transform: translateStyle,
        transition: isAnyResizing ? undefined : transition,
      }}
      {...(canDrag ? { ...attributes, ...listeners } : {})}
      onKeyDown={handleHeaderKeyDown}
      role="columnheader"
      tabIndex={undefined}
      aria-roledescription={undefined}
      className={cn(
        WORKBENCH_TABLE_HEAD_CLASS,
        'group/head relative select-none',
        isAnyResizing
          ? 'cursor-col-resize'
          : canDrag &&
            (isDragging
              ? 'z-30 cursor-grabbing bg-[color-mix(in_srgb,var(--foreground)_3%,color-mix(in_srgb,var(--muted)_75%,var(--background)))] dark:bg-[color-mix(in_srgb,var(--foreground)_3%,color-mix(in_srgb,var(--muted)_80%,var(--background)))]'
              : isAnyDragging
                ? 'cursor-grabbing border-b-transparent'
                : 'cursor-grab hover:bg-accent/60 has-[[data-slot=workbench-column-resizer]:hover]:bg-transparent'),
        column.responsiveClassName,
      )}
    >
      <div
        className={cn(
          'flex min-w-0 items-center overflow-hidden',
          (isAnyDragging || isAnyResizing) && 'pointer-events-none',
        )}
      >
        {isSortable && column.sortColumn && onSort ? (
          <button
            type="button"
            onClick={() => {
              if (shouldSuppressSortClick()) return;
              onSort(column.sortColumn as TSortColumn);
            }}
            aria-label={t('workbench.connections.table.sortBy', { column: column.label })}
            className={cn(
              'group/sort inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-sm font-semibold transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none',
              isActiveSort ? 'text-foreground' : 'text-muted-foreground',
            )}
          >
            <span className="truncate">{column.label}</span>
            <SortIcon
              aria-hidden
              className={cn(
                'size-3 shrink-0 transition-opacity',
                isActiveSort
                  ? 'opacity-90'
                  : 'opacity-0 group-hover/sort:opacity-60 group-focus-visible/sort:opacity-60',
              )}
            />
          </button>
        ) : (
          <span className="truncate">{column.label}</span>
        )}
      </div>
      {nextVisibleColumnId && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('workbench.table.resizeColumn', { column: column.label })}
          aria-description={t('workbench.table.resizeColumnHint')}
          tabIndex={0}
          data-slot="workbench-column-resizer"
          data-column-id={column.id}
          onPointerDown={(event) => onStartResize(column.id, nextVisibleColumnId, event)}
          onDoubleClick={(event) => {
            event.stopPropagation();
            onDoubleClickResize(column.id, nextVisibleColumnId);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault();
              event.stopPropagation();
              const step = event.shiftKey ? KEYBOARD_RESIZE_LARGE_STEP_PX : KEYBOARD_RESIZE_STEP_PX;
              onKeyboardResize(column.id, nextVisibleColumnId, event.key === 'ArrowLeft' ? -step : step);
            } else if (event.key === 'Enter' || event.key === 'Home' || event.key === '0') {
              event.preventDefault();
              event.stopPropagation();
              onDoubleClickResize(column.id, nextVisibleColumnId);
            }
          }}
          className={cn(
            'group/resizer absolute top-0 -right-1.5 z-20 flex h-full w-3 cursor-col-resize touch-none items-center justify-center select-none outline-none',
            'focus-visible:[&>span]:h-5 focus-visible:[&>span]:w-0.5 focus-visible:[&>span]:bg-primary focus-visible:[&>span]:opacity-100',
            (isAnyDragging || (isAnyResizing && !isThisResizing)) && 'pointer-events-none opacity-0',
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              'h-3.5 w-px rounded-full transition-[background-color,height,width,opacity]',
              isThisResizing
                ? 'h-5 w-0.5 bg-primary opacity-100'
                : 'bg-app-border/75 opacity-0 group-hover/head:opacity-100 group-hover/resizer:h-4 group-hover/resizer:w-0.5 group-hover/resizer:bg-primary/75 group-hover/resizer:opacity-100',
            )}
          />
        </div>
      )}
    </TableHead>
  );
}

export function WorkbenchInteractiveTableHeader<
  TId extends string,
  TSortColumn extends string = never,
>({
  columns,
  weights,
  sort,
  onSort,
  onReorder,
  onWeightsChange,
  onResetAdjacentWeights,
  actionLabel,
  actionWidth = 'default',
  actionHeaderClassName,
}: WorkbenchInteractiveTableHeaderProps<TId, TSortColumn>) {
  const headerRowRef = useRef<HTMLTableRowElement>(null);
  const actionHeadRef = useRef<HTMLTableCellElement>(null);
  const [visibleColumnIds, setVisibleColumnIds] = useState<TId[]>(() => columns.map((col) => col.id));
  const [containerWidthPx, setContainerWidthPx] = useState<number>(0);
  const [rootFontSizePx, setRootFontSizePx] = useState<number>(16);
  const [draggingColumnId, setDraggingColumnId] = useState<TId | null>(null);
  const [resizingColumnId, setResizingColumnId] = useState<TId | null>(null);
  const [isResizeOverlayActive, setIsResizeOverlayActive] = useState(false);
  const suppressSortClickRef = useRef(false);
  const suppressTimerRef = useRef<number | undefined>(undefined);
  const activeResizeCleanupRef = useRef<(() => void) | null>(null);
  const dragCursorCleanupRef = useRef<(() => void) | null>(null);

  const columnIds = useMemo(() => columns.map((col) => col.id), [columns]);
  const columnMap = useMemo(() => {
    const map = new Map<TId, WorkbenchInteractiveColumnHeaderItem<TId, TSortColumn>>();
    for (const col of columns) {
      map.set(col.id, col);
    }
    return map;
  }, [columns]);

  const measureLayout = useCallback(() => {
    const row = headerRowRef.current;
    if (!row) return;
    const container = row.closest<HTMLElement>('[data-slot="table-container"]') ?? row;
    const nextContainerWidth = Math.round(container.getBoundingClientRect().width);
    if (nextContainerWidth > 0) {
      setContainerWidthPx((prev) => (prev === nextContainerWidth ? prev : nextContainerWidth));
    }
    const nextRootFontSize = Number.parseFloat(window.getComputedStyle(document.documentElement).fontSize);
    if (Number.isFinite(nextRootFontSize) && nextRootFontSize > 0) {
      setRootFontSizePx((prev) => (prev === nextRootFontSize ? prev : nextRootFontSize));
    }
    const cells = Array.from(row.querySelectorAll<HTMLTableCellElement>('th[data-workbench-column-id]'));
    const nextVisible = cells
      .filter((cell) => window.getComputedStyle(cell).display !== 'none')
      .map((cell) => cell.dataset.workbenchColumnId as TId)
      .filter((id) => Boolean(id) && columnMap.has(id));
    if (nextVisible.length === 0) return;
    setVisibleColumnIds((prev) =>
      prev.length === nextVisible.length && prev.every((id, index) => id === nextVisible[index])
        ? prev
        : nextVisible,
    );
  }, [columnMap]);

  useLayoutEffect(() => {
    measureLayout();
    const row = headerRowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return;
    const container = row.closest<HTMLElement>('[data-slot="table-container"]') ?? row;
    const observer = new ResizeObserver(measureLayout);
    observer.observe(container);
    return () => observer.disconnect();
  }, [columnIds, measureLayout]);

  useEffect(
    () => () => {
      activeResizeCleanupRef.current?.();
      dragCursorCleanupRef.current?.();
      if (suppressTimerRef.current !== undefined) {
        window.clearTimeout(suppressTimerRef.current);
      }
    },
    [],
  );

  const effectiveVisibleIds = useMemo(() => {
    const visibleSet = new Set(visibleColumnIds);
    const orderedVisible = columnIds.filter((id) => visibleSet.has(id));
    return orderedVisible.length > 0 ? orderedVisible : columnIds;
  }, [columnIds, visibleColumnIds]);

  const visibleWeightSum = useMemo(() => {
    const sum = effectiveVisibleIds.reduce((total, id) => total + (weights[id] ?? 0), 0);
    return sum > 0 ? sum : effectiveVisibleIds.length || 1;
  }, [effectiveVisibleIds, weights]);

  const sensors = useSensors(
    useSensor(TrackpadSafePointerSensor, {
      activationConstraint: { distance: 6 },
    }),
  );

  const clearSuppressSortSoon = useCallback(() => {
    if (suppressTimerRef.current !== undefined) {
      window.clearTimeout(suppressTimerRef.current);
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressSortClickRef.current = false;
      suppressTimerRef.current = undefined;
    }, 0);
  }, []);

  const clearDragVisualState = useCallback(() => {
    dragCursorCleanupRef.current?.();
    dragCursorCleanupRef.current = null;
    setDraggingColumnId(null);
  }, []);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    suppressSortClickRef.current = true;
    setDraggingColumnId(event.active.id as TId);
    dragCursorCleanupRef.current?.();
    if (typeof document !== 'undefined') {
      const activeElement = document.activeElement;
      if (activeElement instanceof HTMLElement && headerRowRef.current?.contains(activeElement)) {
        activeElement.blur();
      }
      const previousCursor = document.body.style.cursor;
      document.body.style.cursor = 'grabbing';
      dragCursorCleanupRef.current = () => {
        document.body.style.cursor = previousCursor;
      };
    }
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      clearDragVisualState();
      if (over && active.id !== over.id) {
        onReorder(active.id as TId, over.id as TId);
      }
      clearSuppressSortSoon();
    },
    [clearDragVisualState, clearSuppressSortSoon, onReorder],
  );

  const handleDragCancel = useCallback(
    (_event: DragCancelEvent) => {
      clearDragVisualState();
      clearSuppressSortSoon();
    },
    [clearDragVisualState, clearSuppressSortSoon],
  );

  const restrictToSortableColumns = useCallback<Modifier>(({ transform, draggingNodeRect }) => {
    const row = headerRowRef.current;
    if (!row || !draggingNodeRect) {
      return { ...transform, y: 0 };
    }
    const rowRect = row.getBoundingClientRect();
    const actionRect = actionHeadRef.current?.getBoundingClientRect();
    const right =
      actionRect && actionRect.width > 0 && actionRect.left > rowRect.left
        ? actionRect.left
        : rowRect.right;
    const bounds = right > rowRect.left ? { left: rowRect.left, right } : null;
    return clampHorizontalDragTransform(transform, draggingNodeRect, bounds);
  }, []);

  const dragModifiers = useMemo(() => [restrictToSortableColumns], [restrictToSortableColumns]);

  const shouldSuppressSortClick = useCallback(() => suppressSortClickRef.current, []);

  const handleKeyboardMove = useCallback(
    (id: TId, direction: -1 | 1) => {
      const currentIndex = effectiveVisibleIds.indexOf(id);
      if (currentIndex < 0) return;
      const targetIndex = currentIndex + direction;
      if (targetIndex < 0 || targetIndex >= effectiveVisibleIds.length) return;
      onReorder(id, effectiveVisibleIds[targetIndex]);
    },
    [effectiveVisibleIds, onReorder],
  );

  const measurePairPixels = useCallback(
    (leftId: TId, rightId: TId, baseWeights: Readonly<Record<TId, number>>): [number, number] => {
      const row = headerRowRef.current;
      const leftCell = row?.querySelector<HTMLTableCellElement>(`th[data-workbench-column-id="${leftId}"]`);
      const rightCell = row?.querySelector<HTMLTableCellElement>(`th[data-workbench-column-id="${rightId}"]`);
      const leftWidth = leftCell?.getBoundingClientRect().width ?? 0;
      const rightWidth = rightCell?.getBoundingClientRect().width ?? 0;
      if (leftWidth > 0 && rightWidth > 0) {
        return [leftWidth, rightWidth];
      }
      return [Math.max(1, baseWeights[leftId] * 10), Math.max(1, baseWeights[rightId] * 10)];
    },
    [],
  );

  const handleStartResize = useCallback(
    (leftId: TId, rightId: TId, event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      activeResizeCleanupRef.current?.();

      const startX = event.clientX;
      const startY = event.clientY;
      const resizerEl = event.currentTarget;
      const pointerId = event.pointerId;
      const startWeights = { ...weights };
      const [leftStartPx, rightStartPx] = measurePairPixels(leftId, rightId, startWeights);
      const leftMinPx = columnMap.get(leftId)?.minWidth ?? WORKBENCH_TABLE_COLUMN_MIN_WIDTH;
      const rightMinPx = columnMap.get(rightId)?.minWidth ?? WORKBENCH_TABLE_COLUMN_MIN_WIDTH;
      let latestWeights = startWeights;
      let overlayActivated = false;
      let finished = false;

      if (typeof resizerEl.setPointerCapture === 'function') {
        try {
          resizerEl.setPointerCapture(pointerId);
        } catch {
          // Synthetic events in tests may not carry an active pointerId.
        }
      }

      setResizingColumnId(leftId);
      setIsResizeOverlayActive(false);
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerType === 'mouse' && (moveEvent.buttons & 1) === 0) {
          finishResize();
          return;
        }
        const deltaX = moveEvent.clientX - startX;
        const deltaY = moveEvent.clientY - startY;
        if (!overlayActivated && Math.hypot(deltaX, deltaY) >= RESIZE_OVERLAY_ACTIVATION_PX) {
          overlayActivated = true;
          setIsResizeOverlayActive(true);
        }
        latestWeights = resizeAdjacentWorkbenchTableColumns(
          startWeights,
          leftId,
          rightId,
          leftStartPx,
          rightStartPx,
          deltaX,
          leftMinPx,
          rightMinPx,
        );
        onWeightsChange(latestWeights, false);
      };

      const finishResize = (endEvent?: PointerEvent) => {
        if (finished) return;
        finished = true;
        if (endEvent) {
          const deltaX = endEvent.clientX - startX;
          latestWeights = resizeAdjacentWorkbenchTableColumns(
            startWeights,
            leftId,
            rightId,
            leftStartPx,
            rightStartPx,
            deltaX,
            leftMinPx,
            rightMinPx,
          );
        }
        cleanup();
        onWeightsChange(latestWeights, true);
      };

      const handlePointerCancel = () => finishResize();
      const handleWindowBlur = () => finishResize();

      const cleanup = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', finishResize);
        window.removeEventListener('pointercancel', handlePointerCancel);
        window.removeEventListener('blur', handleWindowBlur);
        if (
          typeof resizerEl.hasPointerCapture === 'function' &&
          resizerEl.hasPointerCapture(pointerId)
        ) {
          try {
            resizerEl.releasePointerCapture(pointerId);
          } catch {
            // Ignore if pointer capture was already released by the browser.
          }
        }
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        setResizingColumnId(null);
        setIsResizeOverlayActive(false);
        activeResizeCleanupRef.current = null;
      };

      activeResizeCleanupRef.current = cleanup;
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', finishResize);
      window.addEventListener('pointercancel', handlePointerCancel);
      window.addEventListener('blur', handleWindowBlur);
    },
    [columnMap, measurePairPixels, onWeightsChange, weights],
  );

  const handleKeyboardResize = useCallback(
    (leftId: TId, rightId: TId, deltaPx: number) => {
      const [leftStartPx, rightStartPx] = measurePairPixels(leftId, rightId, weights);
      const leftMinPx = columnMap.get(leftId)?.minWidth ?? WORKBENCH_TABLE_COLUMN_MIN_WIDTH;
      const rightMinPx = columnMap.get(rightId)?.minWidth ?? WORKBENCH_TABLE_COLUMN_MIN_WIDTH;
      const nextWeights = resizeAdjacentWorkbenchTableColumns(
        weights,
        leftId,
        rightId,
        leftStartPx,
        rightStartPx,
        deltaPx,
        leftMinPx,
        rightMinPx,
      );
      onWeightsChange(nextWeights, true);
    },
    [columnMap, measurePairPixels, onWeightsChange, weights],
  );

  const resolvedActionPx = rootFontSizePx * (actionWidth === 'compact' ? 5.25 : 7.25);
  const dataSharePercent =
    containerWidthPx > resolvedActionPx
      ? ((containerWidthPx - resolvedActionPx) / containerWidthPx) * 100
      : 100;
  const actionWidthClass = actionWidth === 'compact' ? 'w-[5.25rem]' : 'w-[7.25rem]';
  const canDrag = effectiveVisibleIds.length > 1;

  return (
    <TableHeader className={WORKBENCH_TABLE_HEADER_CLASS}>
      <DndContext
        sensors={sensors}
        collisionDetection={horizontalHeaderCollisionDetection}
        modifiers={dragModifiers}
        autoScroll={false}
        accessibility={{ container: typeof document !== 'undefined' ? document.body : undefined }}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={handleDragCancel}
      >
        <SortableContext items={effectiveVisibleIds} strategy={horizontalListSortingStrategy}>
          <TableRow
            ref={headerRowRef}
            className={cn(
              WORKBENCH_TABLE_HEADER_ROW_CLASS,
              draggingColumnId !== null &&
                'bg-[linear-gradient(to_top,color-mix(in_srgb,var(--app-border)_60%,transparent)_1px,transparent_1px)]',
            )}
          >
            {columns.map((column) => {
              const weight = weights[column.id] ?? 1;
              const ratio = weight / visibleWeightSum;
              const widthStyle = `${(ratio * dataSharePercent).toFixed(4)}%`;
              const visibleIndex = effectiveVisibleIds.indexOf(column.id);
              const isVisible = visibleIndex >= 0;
              const nextVisibleColumnId =
                visibleIndex >= 0 && visibleIndex < effectiveVisibleIds.length - 1
                  ? effectiveVisibleIds[visibleIndex + 1]
                  : null;

              return (
                <InteractiveColumnHead
                  key={column.id}
                  column={column}
                  widthStyle={widthStyle}
                  isVisible={isVisible}
                  canDrag={canDrag}
                  isAnyDragging={draggingColumnId !== null}
                  isAnyResizing={resizingColumnId !== null}
                  isThisResizing={resizingColumnId === column.id}
                  nextVisibleColumnId={nextVisibleColumnId}
                  sort={sort}
                  onSort={onSort}
                  shouldSuppressSortClick={shouldSuppressSortClick}
                  onKeyboardMove={handleKeyboardMove}
                  onStartResize={handleStartResize}
                  onDoubleClickResize={onResetAdjacentWeights}
                  onKeyboardResize={handleKeyboardResize}
                />
              );
            })}
            <TableHead
              ref={actionHeadRef}
              className={cn(
                WORKBENCH_TABLE_HEAD_CLASS,
                actionWidthClass,
                'text-right',
                resizingColumnId !== null && 'cursor-col-resize',
                draggingColumnId !== null && 'border-b-transparent',
                actionHeaderClassName,
              )}
            >
              {actionLabel}
            </TableHead>
          </TableRow>
        </SortableContext>
      </DndContext>
      {isResizeOverlayActive &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            aria-hidden="true"
            data-slot="workbench-column-resize-overlay"
            className="fixed inset-0 z-[1800] cursor-col-resize select-none"
          />,
          document.body,
        )}
    </TableHeader>
  );
}
