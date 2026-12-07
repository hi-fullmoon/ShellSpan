import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Kbd } from '../kbd';
import { Switch } from '../switch';

describe('Kbd and Switch contrast regressions', () => {
  it('keeps Kbd readable on popover-colored TooltipContent surfaces', () => {
    render(<Kbd>⌘K</Kbd>);

    const kbd = screen.getByText('⌘K');
    expect(kbd).toHaveClass('in-data-[slot=tooltip-content]:bg-muted', 'in-data-[slot=tooltip-content]:text-foreground');
    expect(kbd).not.toHaveClass('in-data-[slot=tooltip-content]:text-background');
  });

  it('renders an elevated dark-mode unchecked Switch track for visibility', () => {
    render(<Switch aria-label="Enable option" />);

    const toggle = screen.getByRole('switch', { name: 'Enable option' });
    expect(toggle).toHaveClass('dark:data-unchecked:bg-foreground/20');
    expect(toggle).not.toHaveClass('dark:data-unchecked:bg-input/80');
  });
});
