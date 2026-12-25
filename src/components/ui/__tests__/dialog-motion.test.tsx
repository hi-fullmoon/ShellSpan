import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer';
import {
  CompactDialogBody,
  CompactDialogContent,
  CompactDialogFooter,
  CompactDialogHeader,
} from '@/components/ui/compact-dialog';
import { Popover, PopoverContent } from '@/components/ui/popover';
import { Combobox, ComboboxContent, ComboboxItem, ComboboxList } from '@/components/ui/combobox';
import { Select, SelectContent, SelectItem } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipProvider } from '@/components/ui/tooltip';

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
    expect(overlay).toHaveClass('transition-none', 'duration-150', 'data-closed:fill-mode-forwards');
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
    expect(overlay).toHaveClass('transition-none', 'duration-150', 'data-closed:fill-mode-forwards');
  });
});

describe('Dialog footer spacing', () => {
  it('avoids stacking extra footer top padding on standard Dialog and AlertDialog', () => {
    render(
      <>
        <Dialog open>
          <DialogContent showCloseButton={false}>
            <DialogTitle>Dialog</DialogTitle>
            <DialogFooter>Actions</DialogFooter>
          </DialogContent>
        </Dialog>
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Alert</AlertDialogTitle>
            </AlertDialogHeader>
            <AlertDialogFooter>Actions</AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>,
    );

    expect(document.querySelector('[data-slot="dialog-footer"]')).not.toHaveClass('pt-2');
    expect(document.querySelector('[data-slot="alert-dialog-footer"]')).not.toHaveClass('pt-2');
  });

  it('tightens CompactDialog body-to-footer gap to 12px while preserving footerless body padding', () => {
    render(
      <Dialog open>
        <CompactDialogContent showCloseButton={false}>
          <CompactDialogHeader title="Permissions" />
          <CompactDialogBody>Body</CompactDialogBody>
          <CompactDialogFooter>Footer</CompactDialogFooter>
        </CompactDialogContent>
      </Dialog>,
    );

    const body = document.querySelector('[data-slot="compact-dialog-body"]');
    const footer = document.querySelector('[data-slot="dialog-footer"]');
    expect(body).toHaveClass('px-4', 'py-3', 'has-[+[data-slot=dialog-footer]]:pb-1');
    expect(footer).toHaveClass('px-4', 'pb-4', 'pt-2');
  });
});

describe('Overlay popups transition isolation', () => {
  it('disables implicit all-property transitions and holds exit end state on floating popups', () => {
    render(
      <TooltipProvider>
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
        <Select open defaultValue="a">
          <SelectContent alignItemWithTrigger={false}>
            <SelectItem value="a">Option A</SelectItem>
          </SelectContent>
        </Select>
        <Tooltip open>
          <TooltipContent>Tooltip body</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="popover-content"]')).toHaveClass(
      'transition-none',
      'duration-100',
      'data-closed:fill-mode-forwards',
    );
    expect(document.querySelector('[data-slot="combobox-content"]')).toHaveClass(
      'transition-none',
      'duration-100',
      'outline-none',
      'data-closed:fill-mode-forwards',
    );
    expect(document.querySelector('[data-slot="select-content"]')).toHaveClass(
      'transition-none',
      'duration-100',
      'data-closed:fill-mode-forwards',
    );
    expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveClass(
      'data-closed:fill-mode-forwards',
    );
  });
});

describe('Nested dialog overlay pointer blocking', () => {
  it('renders a z-50 nested backdrop between parent and child dialogs and disables pointer events on the parent', async () => {
    function NestedDialogs({ disablePointerDismissal = false }: { disablePointerDismissal?: boolean }) {
      const [parentOpen, setParentOpen] = useState(true);
      const [childOpen, setChildOpen] = useState(true);
      return (
        <Dialog open={parentOpen} onOpenChange={setParentOpen}>
          <DialogContent showCloseButton={false}>
            <DialogTitle>Parent Dialog</DialogTitle>
            <Dialog
              open={childOpen}
              disablePointerDismissal={disablePointerDismissal}
              onOpenChange={setChildOpen}
            >
              <DialogContent showCloseButton={false}>
                <DialogTitle>Child Dialog</DialogTitle>
              </DialogContent>
            </Dialog>
          </DialogContent>
        </Dialog>
      );
    }

    const { unmount } = render(<NestedDialogs />);

    const overlays = document.querySelectorAll<HTMLElement>('[data-slot="dialog-overlay"]');
    expect(overlays).toHaveLength(2);
    expect(overlays[0]).not.toHaveAttribute('data-nested');
    expect(overlays[1]).toHaveAttribute('data-nested', '');
    expect(overlays[1]).toHaveClass('fixed', 'inset-0', 'z-50', 'bg-transparent');

    const parentContent = document.querySelector<HTMLElement>(
      '[data-slot="dialog-content"][data-nested-dialog-open]',
    );
    const childContent = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="dialog-content"]'),
    ).find((node) => node !== parentContent);
    expect(parentContent).toHaveClass('data-[nested-dialog-open]:pointer-events-none');
    expect(childContent).toBeDefined();

    // DOM order ensures the nested z-50 backdrop sits above the parent dialog and below the child dialog.
    expect(parentContent!.compareDocumentPosition(overlays[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(overlays[1].compareDocumentPosition(childContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Clicking the nested backdrop closes only the dismissible nested dialog.
    fireEvent.pointerDown(overlays[1]);
    fireEvent.mouseDown(overlays[1]);
    fireEvent.click(overlays[1]);
    await waitFor(() => {
      expect(screen.queryByText('Child Dialog')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Parent Dialog')).toBeInTheDocument();

    unmount();

    // With disablePointerDismissal, clicking the nested backdrop keeps both dialogs open.
    render(<NestedDialogs disablePointerDismissal />);
    const lockedNestedOverlay = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"][data-nested]',
    );
    expect(lockedNestedOverlay).not.toBeNull();
    fireEvent.pointerDown(lockedNestedOverlay!);
    fireEvent.mouseDown(lockedNestedOverlay!);
    fireEvent.click(lockedNestedOverlay!);
    expect(screen.getByText('Child Dialog')).toBeInTheDocument();
    expect(screen.getByText('Parent Dialog')).toBeInTheDocument();
  });

  it('renders nested z-50 overlays for Drawer and AlertDialog stacked inside Dialog', () => {
    render(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Outer Dialog</DialogTitle>
          <Drawer open>
            <DrawerContent showCloseButton={false}>
              <DrawerTitle>Nested Drawer</DrawerTitle>
              <AlertDialog open>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Nested Alert</AlertDialogTitle>
                    <AlertDialogDescription>Confirm</AlertDialogDescription>
                  </AlertDialogHeader>
                </AlertDialogContent>
              </AlertDialog>
            </DrawerContent>
          </Drawer>
        </DialogContent>
      </Dialog>,
    );

    const dialogContent = document.querySelector<HTMLElement>('[data-slot="dialog-content"][data-nested-dialog-open]');
    const drawerOverlay = document.querySelector<HTMLElement>('[data-slot="drawer-overlay"][data-nested]');
    const drawerContent = document.querySelector<HTMLElement>('[data-slot="drawer-content"][data-nested-dialog-open]');
    const alertOverlay = document.querySelector<HTMLElement>('[data-slot="alert-dialog-overlay"][data-nested]');
    const alertContent = document.querySelector<HTMLElement>('[data-slot="alert-dialog-content"]');

    expect(dialogContent).toHaveClass('data-[nested-dialog-open]:pointer-events-none', 'bg-clip-padding');
    expect(drawerContent).toHaveClass('data-[nested-dialog-open]:pointer-events-none', 'bg-clip-padding');
    expect(alertContent).toHaveClass('bg-clip-padding');
    expect(drawerOverlay).toHaveClass('fixed', 'inset-0', 'z-50', 'bg-transparent');
    expect(alertOverlay).toHaveClass('fixed', 'inset-0', 'z-50', 'bg-transparent');

    expect(dialogContent!.compareDocumentPosition(drawerOverlay!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(drawerOverlay!.compareDocumentPosition(drawerContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(drawerContent!.compareDocumentPosition(alertOverlay!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(alertOverlay!.compareDocumentPosition(alertContent!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('treats sibling AlertDialog inside an open Dialog as nested without double-dimming', () => {
    render(
      <Dialog open>
        <DialogContent showCloseButton={false}>
          <DialogTitle>Records Dialog</DialogTitle>
        </DialogContent>
        <AlertDialog open>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete Record</AlertDialogTitle>
              <AlertDialogDescription>Confirm delete</AlertDialogDescription>
            </AlertDialogHeader>
          </AlertDialogContent>
        </AlertDialog>
      </Dialog>,
    );

    const parentContent = document.querySelector<HTMLElement>(
      '[data-slot="dialog-content"][data-nested-dialog-open]',
    );
    const alertOverlay = document.querySelector<HTMLElement>('[data-slot="alert-dialog-overlay"]');
    expect(parentContent).toHaveClass('data-[nested-dialog-open]:pointer-events-none');
    expect(alertOverlay).toHaveAttribute('data-nested', '');
    expect(alertOverlay).toHaveClass('fixed', 'inset-0', 'z-50', 'bg-transparent');
    expect(alertOverlay).not.toHaveClass('bg-black/30');
  });

  it('keeps a visible backdrop when a Dialog opens inside a closed keepMounted Drawer', () => {
    render(
      <Drawer open={false}>
        <DrawerContent keepMounted showCloseButton={false}>
          <DrawerTitle>Hidden Drawer</DrawerTitle>
          <Dialog open>
            <DialogContent showCloseButton={false}>
              <DialogTitle>Standalone Modal</DialogTitle>
            </DialogContent>
          </Dialog>
        </DrawerContent>
      </Drawer>,
    );

    const dialogOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]');
    expect(dialogOverlay).not.toHaveAttribute('data-nested');
    expect(dialogOverlay).toHaveClass('fixed', 'inset-0', 'z-50', 'bg-black/30', 'backdrop-blur-sm');
  });
});
