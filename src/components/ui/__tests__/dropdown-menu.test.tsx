import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CopyIcon } from 'lucide-react';
import { ContextMenuItem } from '../context-menu';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem,
  DropdownMenuTrigger, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuCheckboxItem, DropdownMenuShortcut,
  DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
} from '../dropdown-menu';

describe('menu text alignment', () => {
  it('shares compact typography and spacing with context menu rows', () => {
    render(<DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuItem>Default</DropdownMenuItem>
          <DropdownMenuItem size="sm">Compact</DropdownMenuItem>
          <ContextMenuItem>Context</ContextMenuItem>
          <DropdownMenuItem size="sm" variant="destructive">Delete</DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>);
    for (const name of ['Compact', 'Context', 'Delete']) {
      expect(screen.getByRole('menuitem', { name })).toHaveClass('text-xs', 'leading-4', 'px-2.5', 'py-1.5');
    }
    expect(screen.getByRole('menuitem', { name: 'Default' })).toHaveClass('text-sm');
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveAttribute('data-variant', 'destructive');
  });

  it('adjusts text once while preserving icons, composed content and accessible names', () => {
    render(<DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuItem><CopyIcon />Copy<DropdownMenuShortcut aria-hidden>⌘C</DropdownMenuShortcut></DropdownMenuItem>
          <DropdownMenuItem><CopyIcon /><span className="relative top-px">Existing</span></DropdownMenuItem>
          <DropdownMenuItem><span className="flex flex-col"><span>Title</span><span>Description</span></span></DropdownMenuItem>
          <DropdownMenuCheckboxItem checked><CopyIcon />Checked</DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup value="one">
            <DropdownMenuRadioItem value="one"><CopyIcon />One</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>);
    for (const name of ['Copy', 'Checked', 'One']) {
      const label = screen.getByText(name);
      expect(label).toHaveAttribute('data-slot', 'menu-item-label');
      expect(label).toHaveClass('relative', 'top-px');
    }
    expect(screen.getByRole('menuitem', { name: 'Copy' }).querySelector('svg')).not.toHaveClass('top-px');
    expect(screen.getByText('⌘C')).toHaveClass('top-px');
    expect(screen.getByText('Existing').parentElement).toHaveAttribute('role', 'menuitem');
    expect(screen.getByText('Title').parentElement).not.toHaveClass('top-px');
  });

  it('mutes submenu trigger chevrons and offsets submenu popups clear of parent padding', async () => {
    render(<DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuSub defaultOpen>
          <DropdownMenuSubTrigger>Tab Bar Position</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem>Left</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>);

    const trigger = screen.getByRole('menuitem', { name: 'Tab Bar Position' });
    const chevron = trigger.querySelector('svg');
    expect(chevron).toHaveClass('ml-auto', 'text-muted-foreground/60');
    expect(trigger.className).not.toContain('focus:**:text-accent-foreground');

    const submenu = await screen.findByRole('menu', { name: 'Tab Bar Position' });
    const positioner = submenu.parentElement;
    expect(positioner).toHaveAttribute('data-side', 'right');
    expect(positioner?.style.transform).toContain('8px');
  });

  it('disables implicit all-property transitions on menu popups while keeping open/close duration', async () => {
    render(<DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuSub defaultOpen>
          <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem>Nested</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>);

    const menus = await screen.findAllByRole('menu');
    expect(menus).toHaveLength(2);
    for (const menu of menus) {
      expect(menu).toHaveClass('transition-none', 'duration-100', 'outline-none');
    }
  });
});
