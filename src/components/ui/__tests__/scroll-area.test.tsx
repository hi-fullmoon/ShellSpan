import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { ScrollArea, ScrollAreaContent } from '../scroll-area';

vi.mock('@base-ui/react/scroll-area', () => {
  type PrimitiveProps = ComponentProps<'div'> & { orientation?: string };
  const Primitive = ({ orientation: _orientation, ...props }: PrimitiveProps) => (
    <div {...props} />
  );

  return {
    ScrollArea: {
      Root: Primitive,
      Viewport: Primitive,
      Content: Primitive,
      Scrollbar: Primitive,
      Thumb: Primitive,
      Corner: Primitive,
    },
  };
});

describe('ScrollArea', () => {
  it('uses the shared inset rounded scrollbar style', () => {
    const { container } = render(
      <ScrollArea viewportClassName="scroll-pt-8">
        <div>Content</div>
      </ScrollArea>,
    );

    const root = container.querySelector('[data-slot="scroll-area"]');
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]');
    const scrollbar = container.querySelector('[data-slot="scroll-area-scrollbar"]');
    const thumb = container.querySelector('[data-slot="scroll-area-thumb"]');
    expect(root).toHaveClass(
      'isolate',
      '[@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:opacity-100',
      '[@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:duration-200',
      '[@media(hover:hover)]:has-[>[data-slot=scroll-area-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:opacity-100',
    );
    expect(viewport).toHaveClass('scroll-pt-8');
    expect(scrollbar).toHaveClass(
      'z-20',
      'w-2.5',
      'p-0.5',
      'transition-opacity',
      'delay-[350ms]',
      'duration-300',
      'ease-out',
      '[@media(hover:hover)]:opacity-0',
      '[@media(hover:hover)]:data-hovering:opacity-100',
      '[@media(hover:hover)]:data-scrolling:opacity-100',
    );
    expect(thumb).toHaveClass(
      'rounded-full',
      'bg-app-scrollbar-thumb',
      'transition-colors',
      'duration-150',
      'ease-out',
      'hover:bg-app-scrollbar-thumb-hover',
      'active:bg-app-scrollbar-thumb-active',
      'motion-reduce:transition-none',
    );
    expect(thumb).not.toHaveClass('flex-1');
  });

  it('supports a thin hover-reveal scrollbar variant', () => {
    const { container } = render(
      <ScrollArea size="thin" horizontal>
        <div>Content</div>
      </ScrollArea>,
    );

    const scrollbar = container.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]');
    const thumb = container.querySelector('[data-slot="scroll-area-thumb"]');
    expect(scrollbar).toHaveClass('h-1', 'bg-transparent', 'transition-opacity', 'duration-300', '[@media(hover:hover)]:opacity-0');
    expect(thumb).toHaveClass(
      'bg-app-scrollbar-thumb',
      'hover:bg-app-scrollbar-thumb-hover',
      'active:bg-app-scrollbar-thumb-active',
    );
  });

  it('defaults ScrollAreaContent minWidth to 0 for vertical-only scroll areas and preserves fit-content for horizontal ones', () => {
    const { container, rerender } = render(
      <ScrollArea>
        <ScrollAreaContent className="flex flex-col gap-3">
          <div>Content</div>
        </ScrollAreaContent>
      </ScrollArea>,
    );

    const verticalContent = container.querySelector('[data-slot="scroll-area-content"]') as HTMLElement;
    expect(verticalContent).toHaveClass('flex', 'flex-col', 'gap-3');
    expect(verticalContent.style.minWidth).toBe('0px');

    rerender(
      <ScrollArea horizontal>
        <ScrollAreaContent className="flex flex-col gap-3">
          <div>Content</div>
        </ScrollAreaContent>
      </ScrollArea>,
    );

    const horizontalContent = container.querySelector('[data-slot="scroll-area-content"]') as HTMLElement;
    expect(horizontalContent.style.minWidth).toBe('');
  });
});
