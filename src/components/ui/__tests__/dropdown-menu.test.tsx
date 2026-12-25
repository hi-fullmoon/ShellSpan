import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { BookmarkIcon, CopyIcon } from 'lucide-react';
import { ContextMenuItem } from '../context-menu';
import { TooltipProvider } from '../tooltip';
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

  it('wraps plain text in menu-item-label without vertical offset while preserving icons and composed content', () => {
    render(<DropdownMenu defaultOpen>
      <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuItem><CopyIcon />Copy<DropdownMenuShortcut aria-hidden>⌘C</DropdownMenuShortcut></DropdownMenuItem>
          <DropdownMenuItem><CopyIcon /><span>Existing</span></DropdownMenuItem>
          <DropdownMenuItem><span className="flex flex-col"><span>Title</span><span>Description</span></span></DropdownMenuItem>
          <DropdownMenuCheckboxItem checked><CopyIcon />Checked</DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup value="one">
            <DropdownMenuRadioItem value="one"><CopyIcon />One</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger><BookmarkIcon />Bookmarks</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Add</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>);
    for (const name of ['Copy', 'Checked', 'One', 'Bookmarks']) {
      const label = screen.getByText(name);
      expect(label).toHaveAttribute('data-slot', 'menu-item-label');
      expect(label).not.toHaveClass('top-px');
    }
    expect(screen.getByRole('menuitem', { name: 'Copy' }).querySelector('svg')).not.toHaveClass('top-px');
    expect(screen.getByText('⌘C')).not.toHaveClass('top-px');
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
    expect(chevron).toHaveAttribute('stroke-width', '1.5');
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
      expect(menu).toHaveClass('transition-none', 'duration-100', 'outline-none', 'data-closed:fill-mode-forwards');
    }
  });

  it('shows a tooltip with full text only when a menu item truncates with ellipsis', async () => {
    const truncatedPath = '/root/nginx-backup-2026-12-08-archive';
    const contextPath = '/home/DZFP_571_3522228-b138-45d6baae884f';
    const shortPath = '/var/log';

    render(
      <TooltipProvider delay={0}>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuGroup>
              <DropdownMenuItem size="sm">
                <BookmarkIcon aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-mono">{truncatedPath}</span>
                <DropdownMenuShortcut>⌘1</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem size="sm">
                <BookmarkIcon aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-mono">{shortPath}</span>
              </DropdownMenuItem>
              <ContextMenuItem>
                <span className="truncate">{contextPath}</span>
              </ContextMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>,
    );

    const truncatedItem = screen.getByRole('menuitem', { name: new RegExp(truncatedPath) });
    const truncatedLabel = screen.getByText(truncatedPath);
    const shortItem = screen.getByRole('menuitem', { name: shortPath });
    const shortLabel = screen.getByText(shortPath);
    const contextItem = screen.getByRole('menuitem', { name: contextPath });
    const contextLabel = screen.getByText(contextPath);

    expect(truncatedItem).toHaveAttribute('data-slot', 'dropdown-menu-item');
    expect(contextItem).toHaveAttribute('data-slot', 'dropdown-menu-item');

    Object.defineProperty(truncatedLabel, 'clientWidth', { configurable: true, value: 120 });
    Object.defineProperty(truncatedLabel, 'scrollWidth', { configurable: true, value: 260 });
    Object.defineProperty(shortLabel, 'clientWidth', { configurable: true, value: 120 });
    Object.defineProperty(shortLabel, 'scrollWidth', { configurable: true, value: 80 });
    Object.defineProperty(contextLabel, 'clientWidth', { configurable: true, value: 120 });
    Object.defineProperty(contextLabel, 'scrollWidth', { configurable: true, value: 300 });

    fireEvent.mouseEnter(shortItem);
    fireEvent.mouseMove(shortItem);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
    fireEvent.mouseLeave(shortItem);

    fireEvent.mouseEnter(truncatedItem);
    fireEvent.mouseMove(truncatedItem);
    const tooltip = await screen.findByText(truncatedPath, { selector: '[data-slot="tooltip-content"]' });
    expect(tooltip).toHaveTextContent(truncatedPath);
    expect(tooltip).not.toHaveTextContent('⌘1');
    expect(tooltip).toHaveAttribute('data-side', 'right');
    fireEvent.mouseLeave(truncatedItem);

    fireEvent.mouseEnter(contextItem);
    fireEvent.mouseMove(contextItem);
    const contextTooltip = await screen.findByText(contextPath, {
      selector: '[data-slot="tooltip-content"]',
    });
    expect(contextTooltip).toHaveTextContent(contextPath);
    expect(contextTooltip).toHaveAttribute('data-side', 'right');
  });

  it('keeps overflow tooltips on the left inside left-opening submenus', async () => {
    const truncatedPath = '/Users/zhengbiwen/Desktop/untitled-folder-long-name';

    render(
      <TooltipProvider delay={0}>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuSub defaultOpen>
              <DropdownMenuSubTrigger>Bookmarks</DropdownMenuSubTrigger>
              <DropdownMenuSubContent side="left">
                <DropdownMenuItem size="sm">
                  <span className="min-w-0 flex-1 truncate">{truncatedPath}</span>
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>
      </TooltipProvider>,
    );

    const subItem = await screen.findByRole('menuitem', { name: truncatedPath });
    const subLabel = screen.getByText(truncatedPath);
    Object.defineProperty(subLabel, 'clientWidth', { configurable: true, value: 120 });
    Object.defineProperty(subLabel, 'scrollWidth', { configurable: true, value: 260 });

    fireEvent.mouseEnter(subItem);
    fireEvent.mouseMove(subItem);
    const tooltip = await screen.findByText(truncatedPath, { selector: '[data-slot="tooltip-content"]' });
    expect(tooltip).toHaveAttribute('data-side', 'left');
  });
});
