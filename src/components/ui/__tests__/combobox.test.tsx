import { readFileSync } from 'node:fs';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@/components/ui/combobox';

const ITEMS = Array.from({ length: 16 }, (_, index) => ({
  id: `provider-${index + 1}`,
  name: `Provider ${index + 1}`,
}));

describe('Combobox', () => {
  it('keeps the popup list scrollbar visible instead of suppressing it with no-scrollbar', () => {
    render(
      <Combobox<(typeof ITEMS)[number]> open items={ITEMS} itemToStringLabel={(item) => item.name}>
        <ComboboxInput aria-label="Choose provider" placeholder="Search provider" />
        <ComboboxContent>
          <ComboboxEmpty>No matches</ComboboxEmpty>
          <ComboboxList>
            {(item: (typeof ITEMS)[number]) => (
              <ComboboxItem key={item.id} value={item}>
                {item.name}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>,
    );

    const list = document.querySelector<HTMLElement>('[data-slot="combobox-list"]');
    expect(list).not.toBeNull();
    expect(list).not.toHaveClass('no-scrollbar');
    expect(list).toHaveClass(
      'overflow-y-auto',
      'overflow-x-hidden',
      'overscroll-contain',
      'max-h-[min(18rem,var(--available-height,18rem))]',
    );
    expect(screen.getByRole('option', { name: 'Provider 1' })).toBeInTheDocument();

    const globalCss = readFileSync('src/styles/global.css', 'utf8');
    expect(globalCss).toMatch(/body \[data-slot='combobox-list'\]\s*\{\s*--app-native-scrollbar-thumb:\s*var\(--app-scrollbar-thumb\);/);
  });
});
