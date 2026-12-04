import React, { useMemo, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { saveLocalState } from '@/lib/preferences/local-state';
import {
  WorkbenchInteractiveTableHeader,
  defaultWorkbenchTableColumnLayout,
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
});
