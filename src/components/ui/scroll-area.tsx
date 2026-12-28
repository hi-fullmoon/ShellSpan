import * as React from 'react';
import { ScrollArea as ScrollAreaPrimitive } from '@base-ui/react/scroll-area';

import { cn } from '@/lib/utils';

type ScrollbarSize = 'default' | 'thin';

const ScrollAreaHorizontalContext = React.createContext(false);

interface ScrollAreaProps extends ScrollAreaPrimitive.Root.Props {
  viewportRef?: React.Ref<HTMLDivElement>;
  viewportRender?: ScrollAreaPrimitive.Viewport.Props['render'];
  viewportClassName?: string;
  horizontal?: boolean;
  vertical?: boolean;
  size?: ScrollbarSize;
  onWheel?: React.WheelEventHandler<HTMLDivElement>;
}

function ScrollArea({
  className,
  children,
  viewportRef,
  viewportRender,
  viewportClassName,
  horizontal = false,
  vertical = true,
  size = 'default',
  onWheel,
  ...props
}: ScrollAreaProps) {
  return (
    <ScrollAreaPrimitive.Root
      data-slot="scroll-area"
      className={cn(
        'group/scroll-area relative isolate min-h-0 [@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:opacity-100 [@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:duration-200 [@media(hover:hover)]:hover:[&>[data-slot=scroll-area-scrollbar]]:delay-0 [@media(hover:hover)]:has-[>[data-slot=scroll-area-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:opacity-100 [@media(hover:hover)]:has-[>[data-slot=scroll-area-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:duration-200 [@media(hover:hover)]:has-[>[data-slot=scroll-area-viewport]:focus-visible]:[&>[data-slot=scroll-area-scrollbar]]:delay-0',
        className,
      )}
      {...props}
    >
      <ScrollAreaHorizontalContext.Provider value={horizontal}>
        <ScrollAreaPrimitive.Viewport
          ref={viewportRef}
          render={viewportRender}
          data-slot="scroll-area-viewport"
          onWheel={onWheel}
          className={cn('size-full rounded-[inherit] transition-[color,box-shadow] outline-none', viewportClassName)}
        >
          {children}
        </ScrollAreaPrimitive.Viewport>
      </ScrollAreaHorizontalContext.Provider>
      {vertical && <ScrollBar size={size} />}
      {horizontal && <ScrollBar orientation="horizontal" size={size} />}
      <ScrollAreaPrimitive.Corner className="bg-transparent" />
    </ScrollAreaPrimitive.Root>
  );
}

function ScrollAreaContent({ style, ...props }: ScrollAreaPrimitive.Content.Props) {
  const horizontal = React.useContext(ScrollAreaHorizontalContext);
  const resolvedStyle = horizontal ? style : { minWidth: 0, ...style };
  return <ScrollAreaPrimitive.Content {...props} style={resolvedStyle} data-slot="scroll-area-content" />;
}

interface ScrollBarProps extends ScrollAreaPrimitive.Scrollbar.Props {
  size?: ScrollbarSize;
}

function ScrollBar({ className, orientation = 'vertical', size = 'default', ...props }: ScrollBarProps) {
  const isHorizontal = orientation === 'horizontal';
  const isThin = size === 'thin';

  return (
    <ScrollAreaPrimitive.Scrollbar
      data-slot="scroll-area-scrollbar"
      data-orientation={orientation}
      orientation={orientation}
      className={cn(
        'z-20 flex touch-none select-none transition-opacity delay-[350ms] duration-300 ease-out [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:data-hovering:opacity-100 [@media(hover:hover)]:data-hovering:delay-0 [@media(hover:hover)]:data-hovering:duration-200 [@media(hover:hover)]:data-scrolling:opacity-100 [@media(hover:hover)]:data-scrolling:delay-0 [@media(hover:hover)]:data-scrolling:duration-200 [@media(hover:hover)]:hover:opacity-100 [@media(hover:hover)]:hover:delay-0 [@media(hover:hover)]:hover:duration-200 [@media(hover:hover)]:active:opacity-100 [@media(hover:hover)]:active:delay-0 [@media(hover:hover)]:active:duration-200 motion-reduce:transition-none',
        isHorizontal ? cn('w-full flex-row', isThin ? 'h-1' : 'h-2.5') : cn('h-full flex-col', isThin ? 'w-1' : 'w-2.5'),
        isThin ? 'bg-transparent' : 'p-0.5',
        className,
      )}
      {...props}
    >
      <ScrollAreaPrimitive.Thumb
        data-slot="scroll-area-thumb"
        className="relative rounded-full bg-app-scrollbar-thumb transition-colors duration-150 ease-out hover:bg-app-scrollbar-thumb-hover active:bg-app-scrollbar-thumb-active motion-reduce:transition-none"
      />
    </ScrollAreaPrimitive.Scrollbar>
  );
}

export { ScrollArea, ScrollAreaContent, ScrollBar };
