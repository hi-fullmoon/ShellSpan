import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useDndContext, useDraggable, useDroppable } from '@dnd-kit/core';
import { SftpDndContext, type SftpDndPayload } from '../sftp-dnd-context';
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
});
