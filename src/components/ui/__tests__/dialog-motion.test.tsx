import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { Combobox, ComboboxContent, ComboboxItem, ComboboxList } from '@/components/ui/combobox';

vi.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));

describe('DialogContent motion', () => {
  it('uses opacity-only animation by default', () => {
    render(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Title</DialogTitle>
        </DialogContent>
      </Dialog>,
    );

    const content = document.querySelector('[data-slot="dialog-content"]');
    const overlay = document.querySelector('[data-slot="dialog-overlay"]');
    expect(content).toHaveClass(
      'transition-none',
      'data-open:animate-[dialog-fade-in_150ms_ease-out]',
      'data-closed:animate-[dialog-fade-out_150ms_ease-in]',
      'p-4',
    );
    expect(overlay).toHaveClass('transition-none', 'duration-150');
    expect(content).not.toHaveClass('data-open:animate-in', 'data-closed:animate-out');
  });
});

describe('AlertDialogContent padding', () => {
  it('uses the shared 16px content inset', () => {
    render(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Title</AlertDialogTitle>
            <AlertDialogDescription>Description</AlertDialogDescription>
          </AlertDialogHeader>
        </AlertDialogContent>
      </AlertDialog>,
    );

    const content = document.querySelector('[data-slot="alert-dialog-content"]');
    const overlay = document.querySelector('[data-slot="alert-dialog-overlay"]');
    expect(content).toHaveClass('p-4', 'transition-none', 'duration-150');
    expect(overlay).toHaveClass('transition-none', 'duration-150');
  });
});

describe('Overlay popups transition isolation', () => {
  it('disables implicit all-property transitions on popover and combobox popups', () => {
    render(
      <>
        <Popover open>
          <PopoverContent>Popover body</PopoverContent>
        </Popover>
        <Combobox open>
          <ComboboxContent>
            <ComboboxList>
              <ComboboxItem value="a">Item A</ComboboxItem>
            </ComboboxList>
          </ComboboxContent>
        </Combobox>
      </>,
    );

    expect(document.querySelector('[data-slot="popover-content"]')).toHaveClass('transition-none', 'duration-100');
    expect(document.querySelector('[data-slot="combobox-content"]')).toHaveClass('transition-none', 'duration-100', 'outline-none');
  });
});
