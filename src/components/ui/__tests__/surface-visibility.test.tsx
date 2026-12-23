import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@/components/ui/combobox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SurfaceVisibilityProvider } from '@/components/ui/surface-visibility';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';

afterEach(cleanup);

describe('SurfaceVisibilityProvider floating dismissal', () => {
  it('immediately unmounts and closes uncontrolled and controlled popovers when a keep-alive surface hides', async () => {
    const user = userEvent.setup();
    const onControlledChange = vi.fn();

    function Host({ visible }: { readonly visible: boolean }) {
      const [controlledOpen, setControlledOpen] = useState(false);
      return (
        <div hidden={!visible}>
          <SurfaceVisibilityProvider visible={visible}>
            <Popover>
              <PopoverTrigger render={<button type="button">Open uncontrolled</button>} />
              <PopoverContent>Uncontrolled body</PopoverContent>
            </Popover>
            <Popover
              open={controlledOpen}
              onOpenChange={(next) => {
                onControlledChange(next);
                setControlledOpen(next);
              }}
            >
              <PopoverTrigger render={<button type="button">Open controlled</button>} />
              <PopoverContent>Controlled body</PopoverContent>
            </Popover>
          </SurfaceVisibilityProvider>
        </div>
      );
    }

    const { rerender } = render(<Host visible />);

    await user.click(screen.getByRole('button', { name: 'Open uncontrolled' }));
    expect(await screen.findByText('Uncontrolled body')).toBeInTheDocument();

    // Hiding while controlled popover is closed must not invoke its onOpenChange(false).
    rerender(<Host visible={false} />);
    expect(screen.queryByText('Uncontrolled body')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(onControlledChange).not.toHaveBeenCalled();

    // Returning keeps the uncontrolled popover closed and lets it reopen cleanly.
    rerender(<Host visible />);
    expect(screen.queryByText('Uncontrolled body')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open controlled' }));
    expect(await screen.findByText('Controlled body')).toBeInTheDocument();
    expect(onControlledChange).toHaveBeenLastCalledWith(true);

    rerender(<Host visible={false} />);
    expect(screen.queryByText('Controlled body')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="popover-content"]')).toBeNull();
    expect(onControlledChange).toHaveBeenLastCalledWith(false);

    rerender(<Host visible />);
    expect(screen.queryByText('Controlled body')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Open controlled' }));
    expect(await screen.findByText('Controlled body')).toBeInTheDocument();
  });

  it('composes nested SurfaceVisibilityProvider visibility and closes dropdown, select, combobox, and tooltip', async () => {
    const user = userEvent.setup();
    const selectItems = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
    ];

    function Host({
      outerVisible,
      innerVisible,
    }: {
      readonly outerVisible: boolean;
      readonly innerVisible: boolean;
    }) {
      return (
        <TooltipProvider delay={0}>
          <SurfaceVisibilityProvider visible={outerVisible}>
            <SurfaceVisibilityProvider visible={innerVisible}>
              <DropdownMenu>
                <DropdownMenuTrigger render={<button type="button">Open menu</button>} />
                <DropdownMenuContent>
                  <DropdownMenuItem>Menu item</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Select items={selectItems} defaultValue="a">
                <SelectTrigger aria-label="Choose letter">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="a">Alpha</SelectItem>
                  <SelectItem value="b">Beta</SelectItem>
                </SelectContent>
              </Select>

              <Combobox items={['One', 'Two']}>
                <ComboboxInput aria-label="Pick number" />
                <ComboboxContent>
                  <ComboboxList>
                    <ComboboxItem value="One">One</ComboboxItem>
                    <ComboboxItem value="Two">Two</ComboboxItem>
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>

              <Tooltip>
                <TooltipTrigger render={<button type="button">Tip trigger</button>} />
                <TooltipContent>Tooltip copy</TooltipContent>
              </Tooltip>
            </SurfaceVisibilityProvider>
          </SurfaceVisibilityProvider>
        </TooltipProvider>
      );
    }

    const { rerender } = render(<Host outerVisible innerVisible />);

    // DropdownMenu
    await user.click(screen.getByRole('button', { name: 'Open menu' }));
    expect(await screen.findByText('Menu item')).toBeInTheDocument();
    rerender(<Host outerVisible={false} innerVisible />);
    expect(screen.queryByText('Menu item')).not.toBeInTheDocument();
    rerender(<Host outerVisible innerVisible />);
    expect(screen.queryByText('Menu item')).not.toBeInTheDocument();

    // Select
    const selectTrigger = screen.getByRole('combobox', { name: 'Choose letter' });
    await user.click(selectTrigger);
    expect(await screen.findByRole('listbox')).toBeInTheDocument();
    expect(selectTrigger).toHaveAttribute('aria-expanded', 'true');
    rerender(<Host outerVisible innerVisible={false} />);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="select-content"]')).toBeNull();
    rerender(<Host outerVisible innerVisible />);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(selectTrigger).toHaveAttribute('aria-expanded', 'false');

    // Combobox
    const comboInput = screen.getByRole('combobox', { name: 'Pick number' });
    await user.click(comboInput);
    expect(await screen.findByText('Two')).toBeInTheDocument();
    rerender(<Host outerVisible={false} innerVisible />);
    expect(screen.queryByText('Two')).not.toBeInTheDocument();
    rerender(<Host outerVisible innerVisible />);
    expect(screen.queryByText('Two')).not.toBeInTheDocument();

    // Tooltip
    act(() => {
      fireEvent.focus(screen.getByRole('button', { name: 'Tip trigger' }));
    });
    expect(await screen.findByText('Tooltip copy')).toBeInTheDocument();
    rerender(<Host outerVisible innerVisible={false} />);
    expect(screen.queryByText('Tooltip copy')).not.toBeInTheDocument();
  });
});
