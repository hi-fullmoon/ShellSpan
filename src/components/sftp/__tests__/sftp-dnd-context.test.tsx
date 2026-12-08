import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useDndContext, useDraggable, useDroppable } from '@dnd-kit/core';
import {
  SftpDndContext,
  prioritizeDirectoryDropCollision,
  type SftpDndPayload,
} from '../sftp-dnd-context';
import type { FileEntry } from '../utils';

const sampleEntry: FileEntry = {
  name: 'notes.txt',
  path: '/tmp/notes.txt',
  kind: 'file',
  size: 128,
  modifiedAt: 1735689600,
};

const DraggableRow: React.FC = () => {
  const payload: SftpDndPayload = { side: 'local', entries: [sampleEntry] };
  const { attributes, listeners, setNodeRef } = useDraggable({
    id: 'local:/tmp/notes.txt',
    data: payload,
  });

  return (
    <button ref={setNodeRef} type="button" {...attributes} {...listeners}>
      {sampleEntry.name}
    </button>
  );
};

const DropTarget: React.FC = () => {
  const { setNodeRef } = useDroppable({
    id: 'remote-pane',
    data: { side: 'remote' },
  });

  return <div ref={setNodeRef} data-testid="remote-pane" />;
};

const DragStateProbe: React.FC = () => {
  const { active } = useDndContext();
  return <div data-testid="drag-state" data-active-id={active ? String(active.id) : ''} />;
};

describe('SftpDndContext', () => {
  it('ends a pending drag when WKWebView drops pointerup and a buttonless pointermove follows', async () => {
    const onDragEnd = vi.fn();
    render(
      <SftpDndContext onDragEnd={onDragEnd}>
        <DraggableRow />
        <DropTarget />
        <DragStateProbe />
      </SftpDndContext>,
    );

    const row = screen.getByRole('button', { name: 'notes.txt' });

    await act(async () => {
      fireEvent.pointerDown(row, {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 40,
        clientY: 120,
      });
      fireEvent.pointerMove(document, {
        pointerType: 'mouse',
        buttons: 0,
        clientX: 160,
        clientY: 20,
      });
    });

    expect(screen.getByTestId('drag-state')).toHaveAttribute('data-active-id', '');
    expect(screen.getAllByText('notes.txt')).toHaveLength(1);
    expect(onDragEnd).not.toHaveBeenCalled();
  });

  it('starts dragging normally when the primary button remains held past the activation distance', async () => {
    render(
      <SftpDndContext onDragEnd={vi.fn()}>
        <DraggableRow />
        <DropTarget />
        <DragStateProbe />
      </SftpDndContext>,
    );

    const row = screen.getByRole('button', { name: 'notes.txt' });

    await act(async () => {
      fireEvent.pointerDown(row, {
        button: 0,
        isPrimary: true,
        pointerType: 'mouse',
        clientX: 40,
        clientY: 120,
      });
      fireEvent.pointerMove(document, {
        pointerType: 'mouse',
        buttons: 1,
        clientX: 160,
        clientY: 20,
      });
    });

    expect(screen.getByTestId('drag-state')).toHaveAttribute('data-active-id', 'local:/tmp/notes.txt');

    await act(async () => {
      fireEvent.pointerUp(document, {
        button: 0,
        pointerType: 'mouse',
        clientX: 160,
        clientY: 20,
      });
    });

    expect(screen.getByTestId('drag-state')).toHaveAttribute('data-active-id', '');
  });

  it('ignores overscanned directory drop targets outside the listbox viewport and does not fall back to rectIntersection', () => {
    const listbox = document.createElement('div');
    listbox.setAttribute('role', 'listbox');
    listbox.getBoundingClientRect = () => ({
      left: 300, right: 600, top: 100, bottom: 400, width: 300, height: 300, x: 300, y: 100, toJSON: () => ({}),
    });
    const hiddenRow = document.createElement('div');
    listbox.appendChild(hiddenRow);

    const droppableRects = new Map([
      ['pane-remote', { left: 300, right: 600, top: 40, bottom: 400, width: 300, height: 360 }],
      ['dir-overscan', { left: 300, right: 600, top: 60, bottom: 96, width: 300, height: 36 }],
    ]);
    const droppableContainers = [
      { id: 'pane-remote', data: { current: { side: 'remote' } }, node: { current: document.createElement('div') } },
      { id: 'dir-overscan', data: { current: { side: 'remote', targetPath: '/srv/sub' } }, node: { current: hiddenRow } },
    ];
    const baseArgs = {
      active: { id: 'local-1', data: { current: { side: 'local', entries: [sampleEntry] } } },
      collisionRect: { left: 290, right: 500, top: 50, bottom: 90, width: 210, height: 40 },
      droppableRects,
      droppableContainers,
    } as unknown as Parameters<typeof prioritizeDirectoryDropCollision>[0];

    // Pointer on pane header (y=75, above listbox top=100): hidden overscan dir is ignored, pane wins.
    const headerHits = prioritizeDirectoryDropCollision({
      ...baseArgs,
      pointerCoordinates: { x: 400, y: 75 },
    });
    expect(headerHits.map((hit) => hit.id)).toEqual(['pane-remote']);

    // Pointer outside all droppables (tab bar y=10): returns [] instead of falling back to rectIntersection.
    const abortHits = prioritizeDirectoryDropCollision({
      ...baseArgs,
      pointerCoordinates: { x: 400, y: 10 },
    });
    expect(abortHits).toEqual([]);
  });
});
