import React, { useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { saveLocalState } from '@/lib/preferences/local-state';
import {
  WorkbenchInteractiveTableHeader,
  clampHorizontalDragTransform,
  defaultWorkbenchTableColumnLayout,
  horizontalHeaderCollisionDetection,
  normalizeWorkbenchTableColumnLayout,
  readWorkbenchTableColumnLayout,
  reorderWorkbenchTableColumns,
  resetAdjacentWorkbenchTableColumnWeights,
  resizeAdjacentWorkbenchTableColumns,
  saveWorkbenchTableColumnLayout,
  useWorkbenchTableColumns,
  type WorkbenchInteractiveColumnHeaderItem,
  type WorkbenchTableColumnDef,
} from '../workbench-table-columns';
import { nextWorkbenchTableSort, type WorkbenchTableSort } from '../workbench-view-mode';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, string | number>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
    ready: true,
    locale: 'en-US',
    setLocale: () => {},
  }),
}));

type TestColumnId = 'name' | 'address' | 'notes';
type TestSortColumn = 'name' | 'address';

const TEST_STORAGE_KEY = 'shellspan.workbench.tableColumns.test';
const TEST_COLUMNS: readonly WorkbenchTableColumnDef<TestColumnId>[] = [
  { id: 'name', defaultWeight: 40, minWidth: 120 },
  { id: 'address', defaultWeight: 35, minWidth: 100 },
  { id: 'notes', defaultWeight: 25, minWidth: 80 },
];

const TestTable: React.FC<{ onSortSpy?: (column: TestSortColumn) => void }> = ({ onSortSpy }) => {
  const [sort, setSort] = useState<WorkbenchTableSort<TestSortColumn> | null>(null);
  const {
    orderedColumns,
    columnOrder,
    weights,
    reorderColumns,
    setWeights,
    resetAdjacentWeights,
  } = useWorkbenchTableColumns(TEST_STORAGE_KEY, TEST_COLUMNS);

  const headerColumns = useMemo<WorkbenchInteractiveColumnHeaderItem<TestColumnId, TestSortColumn>[]>(
    () =>
      orderedColumns.map((column) => ({
        ...column,
        label: column.id.toUpperCase(),
        sortColumn: column.id === 'notes' ? undefined : column.id,
      })),
    [orderedColumns],
  );

  return (
    <Table aria-label="Test table" className="table-fixed">
      <WorkbenchInteractiveTableHeader
        columns={headerColumns}
        weights={weights}
        sort={sort}
        onSort={(column) => {
          onSortSpy?.(column);
          setSort((current) => nextWorkbenchTableSort(current, column));
        }}
        onReorder={reorderColumns}
        onWeightsChange={setWeights}
        onResetAdjacentWeights={resetAdjacentWeights}
        actionLabel="ACTIONS"
      />
      <TableBody>
        <TableRow>
          {columnOrder.map((id) => (
            <TableCell key={id} data-cell-id={id}>
              cell-{id}
            </TableCell>
          ))}
          <TableCell data-cell-id="actions">actions</TableCell>
        </TableRow>
      </TableBody>
    </Table>
  );
};

describe('workbench table columns', () => {
  beforeEach(() => {
    saveLocalState(TEST_STORAGE_KEY, '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes persisted column layouts and safely handles unknown, duplicate, or invalid values', () => {
    const normalized = normalizeWorkbenchTableColumnLayout(
      {
        order: ['notes', 'unknown', 'notes', 'name'],
        weights: { name: 55, address: -10, notes: Number.NaN, extra: 99 },
      },
      TEST_COLUMNS,
    );

    expect(normalized.order).toEqual(['notes', 'name', 'address']);
    expect(normalized.weights).toEqual({
      name: 55,
      address: 35,
      notes: 25,
    });

    expect(normalizeWorkbenchTableColumnLayout(null, TEST_COLUMNS)).toEqual(
      defaultWorkbenchTableColumnLayout(TEST_COLUMNS),
    );
  });

  it('falls back to defaults when persisted JSON is malformed', () => {
    saveLocalState(TEST_STORAGE_KEY, '{bad-json');
    expect(readWorkbenchTableColumnLayout(TEST_STORAGE_KEY, TEST_COLUMNS)).toEqual(
      defaultWorkbenchTableColumnLayout(TEST_COLUMNS),
    );
  });

  it('reorders columns immutably and ignores invalid moves', () => {
    expect(reorderWorkbenchTableColumns(['name', 'address', 'notes'], 'notes', 'name')).toEqual([
      'notes',
      'name',
      'address',
    ]);
    expect(reorderWorkbenchTableColumns(['name', 'address', 'notes'], 'name', 'name')).toEqual([
      'name',
      'address',
      'notes',
    ]);
  });

  it('resizes adjacent columns while preserving total weight sum and min-width bounds', () => {
    const startWeights: Record<TestColumnId, number> = { name: 40, address: 35, notes: 25 };

    const widened = resizeAdjacentWorkbenchTableColumns<TestColumnId>(
      startWeights,
      'name',
      'address',
      400,
      350,
      100,
      120,
      100,
    );
    expect(widened.name).toBeCloseTo(50, 3);
    expect(widened.address).toBeCloseTo(25, 3);
    expect(widened.notes).toBe(25);
    expect(widened.name + widened.address).toBeCloseTo(75, 3);

    // Clamp against right column minWidth (100px out of 750px -> max left = 650px)
    const clampedRight = resizeAdjacentWorkbenchTableColumns(
      startWeights,
      'name',
      'address',
      400,
      350,
      500,
      120,
      100,
    );
    expect(clampedRight.name).toBeCloseTo(65, 3);
    expect(clampedRight.address).toBeCloseTo(10, 3);

    // Clamp against left column minWidth (120px out of 750px)
    const clampedLeft = resizeAdjacentWorkbenchTableColumns(
      startWeights,
      'name',
      'address',
      400,
      350,
      -500,
      120,
      100,
    );
    expect(clampedLeft.name).toBeCloseTo(12, 3);
    expect(clampedLeft.address).toBeCloseTo(63, 3);
  });

  it('resets adjacent pair ratio first, then all column weights on repeated reset', () => {
    const customWeights = { name: 60, address: 15, notes: 25 };
    const afterPairReset = resetAdjacentWorkbenchTableColumnWeights(
      customWeights,
      TEST_COLUMNS,
      'name',
      'address',
    );
    expect(afterPairReset.name).toBeCloseTo(40, 2);
    expect(afterPairReset.address).toBeCloseTo(35, 2);
    expect(afterPairReset.notes).toBe(25);

    const skewedAll = { name: 48, address: 42, notes: 10 };
    const afterFullReset = resetAdjacentWorkbenchTableColumnWeights(
      skewedAll,
      TEST_COLUMNS,
      'name',
      'address',
    );
    expect(afterFullReset).toEqual({ name: 40, address: 35, notes: 25 });
  });

  it('resizes via pointer drag, persists across remount, and resets on double-click', () => {
    const { unmount } = render(<TestTable />);
    const table = screen.getByRole('table', { name: 'Test table' });
    const resizers = within(table).getAllByRole('separator');
    // 3 data columns + 1 fixed Actions column -> 2 resize separators between data columns
    expect(resizers).toHaveLength(2);
    expect(resizers[0]).toHaveAttribute('data-column-id', 'name');
    expect(resizers[1]).toHaveAttribute('data-column-id', 'address');

    fireEvent.pointerDown(resizers[0], { button: 0, clientX: 200 });
    fireEvent.pointerMove(window, { clientX: 280 });
    fireEvent.pointerUp(window, { clientX: 280 });

    const persisted = readWorkbenchTableColumnLayout(TEST_STORAGE_KEY, TEST_COLUMNS);
    expect(persisted.weights.name).toBeGreaterThan(40);
    expect(persisted.weights.address).toBeLessThan(35);
    expect(persisted.weights.notes).toBe(25);

    // Remount restores persisted widths
    unmount();
    render(<TestTable />);
    const restoredTable = screen.getByRole('table', { name: 'Test table' });
    const nameHead = restoredTable.querySelector('th[data-workbench-column-id="name"]') as HTMLTableCellElement;
    expect(Number.parseFloat(nameHead.style.width)).toBeCloseTo(persisted.weights.name, 2);

    // Double-click resets adjacent pair back to defaults and persists
    const restoredResizer = within(restoredTable).getAllByRole('separator')[0];
    fireEvent.doubleClick(restoredResizer);
    const afterReset = readWorkbenchTableColumnLayout(TEST_STORAGE_KEY, TEST_COLUMNS);
    expect(afterReset.weights.name).toBeCloseTo(40, 2);
    expect(afterReset.weights.address).toBeCloseTo(35, 2);
  });

  it('supports keyboard reordering and resizing and persists both across remount', () => {
    const sortSpy = vi.fn();
    const { unmount } = render(<TestTable onSortSpy={sortSpy} />);
    const table = screen.getByRole('table', { name: 'Test table' });

    // Click still sorts
    const nameSortBtn = within(table).getByRole('button', {
      name: 'workbench.connections.table.sortBy:{"column":"NAME"}',
    });
    fireEvent.click(nameSortBtn);
    expect(sortSpy).toHaveBeenCalledWith('name');

    // Alt+ArrowRight reorders 'name' past 'address'
    const nameHead = table.querySelector('th[data-workbench-column-id="name"]') as HTMLTableCellElement;
    fireEvent.keyDown(nameHead, { key: 'ArrowRight', altKey: true });

    const headerIds = () =>
      Array.from(screen.getByRole('table').querySelectorAll('th[data-workbench-column-id]')).map((el) =>
        el.getAttribute('data-workbench-column-id'),
      );
    const bodyCellIds = () =>
      Array.from(screen.getByRole('table').querySelectorAll('tbody td')).map((el) =>
        el.getAttribute('data-cell-id'),
      );

    expect(headerIds()).toEqual(['address', 'name', 'notes']);
    expect(bodyCellIds()).toEqual(['address', 'name', 'notes', 'actions']);

    // Keyboard resize via ArrowRight on first separator
    const firstSeparator = within(table).getAllByRole('separator')[0];
    fireEvent.keyDown(firstSeparator, { key: 'ArrowRight', shiftKey: true });

    const saved = readWorkbenchTableColumnLayout(TEST_STORAGE_KEY, TEST_COLUMNS);
    expect(saved.order).toEqual(['address', 'name', 'notes']);
    expect(saved.weights.address).toBeGreaterThan(35);

    // Remount preserves both order and weights
    unmount();
    render(<TestTable />);
    expect(headerIds()).toEqual(['address', 'name', 'notes']);
    expect(bodyCellIds()).toEqual(['address', 'name', 'notes', 'actions']);
  });

  it('applies pre-saved persisted layout on initial render', () => {
    saveWorkbenchTableColumnLayout(TEST_STORAGE_KEY, {
      order: ['notes', 'address', 'name'],
      weights: { name: 20, address: 50, notes: 30 },
    });

    render(<TestTable />);
    const table = screen.getByRole('table', { name: 'Test table' });
    const headers = Array.from(table.querySelectorAll('th[data-workbench-column-id]'));
    expect(headers.map((el) => el.getAttribute('data-workbench-column-id'))).toEqual([
      'notes',
      'address',
      'name',
    ]);
    expect(Number.parseFloat((headers[0] as HTMLTableCellElement).style.width)).toBeCloseTo(30, 2);
    expect(Number.parseFloat((headers[1] as HTMLTableCellElement).style.width)).toBeCloseTo(50, 2);
    expect(Number.parseFloat((headers[2] as HTMLTableCellElement).style.width)).toBeCloseTo(20, 2);
  });

  it('clamps horizontal drag transforms within sortable column bounds and zeroes vertical movement', () => {
    const bounds = { left: 100, right: 900 };
    const middleCol = { left: 400, right: 600, width: 200 };

    // Attempting to drag past the fixed Actions column (right bound = 900) clamps to maxX = 300
    expect(
      clampHorizontalDragTransform({ x: 650, y: 45, scaleX: 1, scaleY: 1 }, middleCol, bounds),
    ).toEqual({ x: 300, y: 0, scaleX: 1, scaleY: 1 });

    // Attempting to drag past the left edge of the table (left bound = 100) clamps to minX = -300
    expect(
      clampHorizontalDragTransform({ x: -500, y: -25, scaleX: 1, scaleY: 1 }, middleCol, bounds),
    ).toEqual({ x: -300, y: 0, scaleX: 1, scaleY: 1 });

    // Movement within bounds passes through x untouched while locking y to 0
    expect(
      clampHorizontalDragTransform({ x: 120, y: 12, scaleX: 1, scaleY: 1 }, middleCol, bounds),
    ).toEqual({ x: 120, y: 0, scaleX: 1, scaleY: 1 });

    // Zero-width or missing bounds still lock y to 0 without clobbering x
    expect(
      clampHorizontalDragTransform({ x: 120, y: 12, scaleX: 1, scaleY: 1 }, middleCol, null),
    ).toEqual({ x: 120, y: 0, scaleX: 1, scaleY: 1 });
  });

  it('targets narrow edge columns accurately by horizontal pointer position even when dragging a wide column', () => {
    const makeContainer = (id: string) => ({ id }) as never;
    const containers = [makeContainer('name'), makeContainer('address'), makeContainer('notes')];
    const rects = new Map([
      ['name', { left: 0, right: 600, top: 0, bottom: 32, width: 600, height: 32 }],
      ['address', { left: 600, right: 912, top: 0, bottom: 32, width: 312, height: 32 }],
      ['notes', { left: 912, right: 1000, top: 0, bottom: 32, width: 88, height: 32 }],
    ]);

    // Dragging wide 'name' column with clamped collisionRect [400, 1000] (center 700)
    // while pointer moves over narrow 'notes' or even past the fixed Actions column (x = 1250)
    const overNotes = horizontalHeaderCollisionDetection({
      active: makeContainer('name'),
      collisionRect: { left: 400, right: 1000, top: 0, bottom: 32, width: 600, height: 32 },
      droppableRects: rects,
      droppableContainers: containers,
      pointerCoordinates: { x: 950, y: 180 },
    });
    expect(overNotes[0]?.id).toBe('notes');

    const pastActions = horizontalHeaderCollisionDetection({
      active: makeContainer('name'),
      collisionRect: { left: 400, right: 1000, top: 0, bottom: 32, width: 600, height: 32 },
      droppableRects: rects,
      droppableContainers: containers,
      pointerCoordinates: { x: 1250, y: 16 },
    });
    expect(pastActions[0]?.id).toBe('notes');

    // Pointer moved past the left edge targets the leftmost sortable column
    const pastLeft = horizontalHeaderCollisionDetection({
      active: makeContainer('notes'),
      collisionRect: { left: 0, right: 88, top: 0, bottom: 32, width: 88, height: 32 },
      droppableRects: rects,
      droppableContainers: containers,
      pointerCoordinates: { x: -120, y: 16 },
    });
    expect(pastLeft[0]?.id).toBe('name');
  });

  it('keeps dragged header clamped before the Actions column with hover-matched flat styling and reorders cleanly on pointer drop', async () => {
    render(<TestTable />);
    const table = screen.getByRole('table', { name: 'Test table' });
    const headerRow = table.querySelector('thead tr') as HTMLTableRowElement;
    const nameHead = table.querySelector('th[data-workbench-column-id="name"]') as HTMLTableCellElement;
    const addressHead = table.querySelector('th[data-workbench-column-id="address"]') as HTMLTableCellElement;
    const notesHead = table.querySelector('th[data-workbench-column-id="notes"]') as HTMLTableCellElement;
    const actionsHead = headerRow.lastElementChild as HTMLTableCellElement;

    const makeRect = (left: number, width: number): DOMRect =>
      ({
        left,
        right: left + width,
        top: 0,
        bottom: 32,
        width,
        height: 32,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    vi.spyOn(headerRow, 'getBoundingClientRect').mockReturnValue(makeRect(0, 1116));
    vi.spyOn(nameHead, 'getBoundingClientRect').mockReturnValue(makeRect(0, 400));
    vi.spyOn(addressHead, 'getBoundingClientRect').mockReturnValue(makeRect(400, 350));
    vi.spyOn(notesHead, 'getBoundingClientRect').mockReturnValue(makeRect(750, 250));
    vi.spyOn(actionsHead, 'getBoundingClientRect').mockReturnValue(makeRect(1000, 116));

    // Drag 'address' (400..750) far to the right, well past the Actions column (1000..1116)
    await act(async () => {
      fireEvent.pointerDown(addressHead, { button: 0, buttons: 1, clientX: 500, clientY: 16, pointerId: 1, pointerType: 'mouse', isPrimary: true });
      fireEvent.pointerMove(document, { buttons: 1, clientX: 520, clientY: 16, pointerId: 1, pointerType: 'mouse', isPrimary: true });
      fireEvent.pointerMove(document, { buttons: 1, clientX: 1400, clientY: 16, pointerId: 1, pointerType: 'mouse', isPrimary: true });
    });

    expect(addressHead).toHaveAttribute('data-dragging', 'true');
    // Clamped maxX = actions.left (1000) - address.right (750) = 250px (never enters Actions column)
    expect(addressHead.style.transform).toBe('translate3d(250px, 0px, 0)');
    // Dragged header matches flat hover appearance without inset ring, box shadow, or separate floating preview
    expect(addressHead.className).not.toMatch(/\bring-\d|\bshadow-/);
    expect(document.body.querySelector('[data-slot="workbench-column-drag-preview"]')).toBeNull();
    expect(document.body.style.cursor).toBe('grabbing');

    // Resizers are hidden while dragging a column header
    for (const resizer of within(table).getAllByRole('separator')) {
      expect(resizer.className).toContain('pointer-events-none');
    }

    await act(async () => {
      fireEvent.pointerUp(document, { button: 0, buttons: 0, clientX: 1400, clientY: 16, pointerId: 1, pointerType: 'mouse', isPrimary: true });
    });

    expect(document.body.style.cursor).toBe('');

    const headerIds = Array.from(table.querySelectorAll('th[data-workbench-column-id]')).map((el) =>
      el.getAttribute('data-workbench-column-id'),
    );
    const bodyCellIds = Array.from(table.querySelectorAll('tbody td')).map((el) =>
      el.getAttribute('data-cell-id'),
    );
    expect(headerIds).toEqual(['name', 'notes', 'address']);
    expect(bodyCellIds).toEqual(['name', 'notes', 'address', 'actions']);
  });

  it('locks col-resize cursor and suppresses header hover highlights and non-active resizers while resizing', () => {
    render(<TestTable />);
    const table = screen.getByRole('table', { name: 'Test table' });
    const headerRow = table.querySelector('thead tr') as HTMLTableRowElement;
    const nameHead = table.querySelector('th[data-workbench-column-id="name"]') as HTMLTableCellElement;
    const addressHead = table.querySelector('th[data-workbench-column-id="address"]') as HTMLTableCellElement;
    const notesHead = table.querySelector('th[data-workbench-column-id="notes"]') as HTMLTableCellElement;
    const actionsHead = headerRow.lastElementChild as HTMLTableCellElement;
    const [nameResizer, addressResizer] = within(table).getAllByRole('separator');

    // Idle state suppresses header hover highlight when hovering the resizer handle directly
    expect(nameHead.className).toContain('cursor-grab');
    expect(nameHead.className).toContain('hover:bg-accent/60');
    expect(nameHead.className).toContain('has-[[data-slot=workbench-column-resizer]:hover]:bg-transparent');

    // Start resizing 'name' column
    fireEvent.pointerDown(nameResizer, { button: 0, buttons: 1, clientX: 200, clientY: 16, pointerId: 1 });

    expect(nameHead).toHaveAttribute('data-resizing', 'true');
    expect(addressHead).not.toHaveAttribute('data-resizing');
    expect(document.body.style.cursor).toBe('col-resize');

    // All headers switch to col-resize without grab cursor or hover accent highlight
    for (const head of [nameHead, addressHead, notesHead]) {
      expect(head.className).toContain('cursor-col-resize');
      expect(head.className).not.toContain('cursor-grab');
      expect(head.className).not.toContain('hover:bg-accent/60');
      expect(head.firstElementChild?.className).toContain('pointer-events-none');
    }
    expect(actionsHead.className).toContain('cursor-col-resize');

    // Non-active resizers are hidden while active resizer remains visible
    expect(nameResizer.className).not.toContain('pointer-events-none');
    expect(addressResizer.className).toContain('pointer-events-none');
    expect(addressResizer.className).toContain('opacity-0');

    // Full-viewport overlay stays unmounted before drag movement so double-click is never intercepted
    expect(document.body.querySelector('[data-slot="workbench-column-resize-overlay"]')).toBeNull();

    // Drag movement activates full-viewport col-resize overlay
    fireEvent.pointerMove(window, { buttons: 1, clientX: 240, clientY: 16, pointerType: 'mouse' });
    const overlay = document.body.querySelector('[data-slot="workbench-column-resize-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.className).toContain('cursor-col-resize');
    expect(overlay?.className).toContain('fixed');
    expect(overlay?.className).toContain('inset-0');

    // Releasing pointer cleans up overlay, cursor, and header states
    fireEvent.pointerUp(window, { button: 0, buttons: 0, clientX: 240, clientY: 16, pointerType: 'mouse' });
    expect(document.body.querySelector('[data-slot="workbench-column-resize-overlay"]')).toBeNull();
    expect(document.body.style.cursor).toBe('');
    expect(nameHead).not.toHaveAttribute('data-resizing');
    expect(nameHead.className).toContain('cursor-grab');
    expect(nameHead.className).toContain('hover:bg-accent/60');
    expect(actionsHead.className).not.toContain('cursor-col-resize');
  });

  it('cleans up column resize overlay and cursor if mouse button release is missed or window blurs', () => {
    render(<TestTable />);
    const table = screen.getByRole('table', { name: 'Test table' });
    const [nameResizer] = within(table).getAllByRole('separator');

    // Missed pointerup on mouse move (buttons === 0)
    fireEvent.pointerDown(nameResizer, { button: 0, buttons: 1, clientX: 200, clientY: 16 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 230, clientY: 16, pointerType: 'mouse' });
    expect(document.body.querySelector('[data-slot="workbench-column-resize-overlay"]')).not.toBeNull();

    fireEvent.pointerMove(window, { buttons: 0, clientX: 240, clientY: 16, pointerType: 'mouse' });
    expect(document.body.querySelector('[data-slot="workbench-column-resize-overlay"]')).toBeNull();
    expect(document.body.style.cursor).toBe('');

    // Window blur mid-resize
    fireEvent.pointerDown(nameResizer, { button: 0, buttons: 1, clientX: 200, clientY: 16 });
    fireEvent.pointerMove(window, { buttons: 1, clientX: 230, clientY: 16, pointerType: 'mouse' });
    expect(document.body.querySelector('[data-slot="workbench-column-resize-overlay"]')).not.toBeNull();

    fireEvent.blur(window);
    expect(document.body.querySelector('[data-slot="workbench-column-resize-overlay"]')).toBeNull();
    expect(document.body.style.cursor).toBe('');
  });
});
