import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CompactPromptDialog } from '@/components/ui/compact-dialog';
import { PromptDialog } from '@/components/ui/dialog';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('PromptDialog & CompactPromptDialog backdrop dismissal', () => {
  it('ignores backdrop clicks in CompactPromptDialog while still allowing Escape', () => {
    const onClose = vi.fn();
    render(
      <CompactPromptDialog
        open
        onClose={onClose}
        onConfirm={vi.fn()}
        title="Rename tab"
        label="Tab title"
        confirmText="Save"
        cancelText="Cancel"
        defaultValue="Prod"
      />,
    );

    const footerButtons = Array.from(document.body.querySelectorAll('[data-slot="dialog-footer"] button'));
    expect(footerButtons).toHaveLength(2);
    for (const button of footerButtons) {
      expect(button.className).toContain('h-8');
    }

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ignores backdrop clicks in PromptDialog while still allowing Escape', () => {
    const onClose = vi.fn();
    render(
      <PromptDialog
        open
        onClose={onClose}
        onConfirm={vi.fn()}
        title="Rename"
        label="Name"
        confirmText="Save"
        cancelText="Cancel"
        defaultValue="draft"
      />,
    );

    const footerButtons = Array.from(document.body.querySelectorAll('[data-slot="dialog-footer"] button'));
    expect(footerButtons).toHaveLength(2);
    for (const button of footerButtons) {
      expect(button.className).toContain('h-8');
    }

    const overlay = document.body.querySelector('[data-slot="dialog-overlay"]');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!);
    fireEvent.mouseDown(overlay!);
    fireEvent.click(overlay!);
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
