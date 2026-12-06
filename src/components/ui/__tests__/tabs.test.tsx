import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../tabs';
import { Switch } from '../switch';
import { Toggle } from '../toggle';

describe('Tabs', () => {
  it('keeps the line-variant underline inside the trigger so scroll containers cannot clip it', () => {
    render(
      <Tabs defaultValue="one">
        <TabsList variant="line">
          <TabsTrigger value="one">One</TabsTrigger>
          <TabsTrigger value="two">Two</TabsTrigger>
        </TabsList>
        <TabsContent value="one">first</TabsContent>
        <TabsContent value="two">second</TabsContent>
      </Tabs>,
    );
    const active = screen.getByRole('tab', { name: 'One', selected: true });
    const inactive = screen.getByRole('tab', { name: 'Two', selected: false });
    for (const trigger of [active, inactive]) {
      expect(trigger).toHaveClass(
        'group-data-horizontal/tabs:after:bottom-0',
        'group-data-horizontal/tabs:after:inset-x-2.5',
        'after:rounded-full',
      );
      expect(trigger.className).not.toContain('after:bottom-[-5px]');
      expect(trigger).not.toHaveClass('transition-all');
    }
  });

  it('excludes outline from transitions on focusable tabs, switches, and toggles', () => {
    render(
      <>
        <Tabs defaultValue="one">
          <TabsList>
            <TabsTrigger value="one">One</TabsTrigger>
          </TabsList>
        </Tabs>
        <Switch aria-label="Enable option" />
        <Toggle aria-label="Toggle option">Toggle</Toggle>
      </>,
    );

    for (const control of [
      screen.getByRole('tab', { name: 'One' }),
      screen.getByRole('switch', { name: 'Enable option' }),
      screen.getByRole('button', { name: 'Toggle option' }),
    ]) {
      expect(control).not.toHaveClass('transition-all');
      expect(control.className).toMatch(/transition-\[/);
    }
  });
});
