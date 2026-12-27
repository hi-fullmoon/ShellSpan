import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GroupImperativeHandle, Layout } from 'react-resizable-panels';
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@/components/ui/resizable';
import { cn } from '@/lib/utils';

export interface SplitPaneProps {
  left: React.ReactNode;
  right: React.ReactNode;
  minWidth?: number;
  direction?: 'horizontal' | 'vertical';
  defaultSplit?: number;
  split?: number;
  onSplitChange?: (split: number) => void;
  onResizingChange?: (resizing: boolean) => void;
  className?: string;
  dividerStyle?: 'default' | 'subtle';
  id?: string;
}

const clampSplit = (split: number): number => Math.min(0.99, Math.max(0.01, split));

export function splitPaneDividerClassName(direction: 'horizontal' | 'vertical', dividerStyle: 'default' | 'subtle'): string {
  return cn(
    'group z-20 bg-transparent shadow-none after:pointer-events-none after:bg-transparent after:transition-colors after:duration-150 after:delay-0 data-[separator=hover]:after:bg-app-resize-divider-active data-[separator=hover]:after:delay-200 data-[separator=active]:after:bg-app-resize-divider-active data-[separator=active]:after:delay-0',
    direction === 'vertical' && '-mt-px',
    dividerStyle === 'subtle' ? 'bg-app-border/15' : 'bg-app-resize-divider',
  );
}

export const SplitPane: React.FC<SplitPaneProps> = ({
  left,
  right,
  minWidth = 240,
  direction = 'horizontal',
  defaultSplit = 0.5,
  split: controlledSplit,
  onSplitChange,
  onResizingChange,
  className,
  dividerStyle = 'default',
  id,
}) => {
  const reactId = React.useId().replace(/:/g, '');
  const groupId = id ?? `split-pane-${reactId}`;
  const firstPanelId = `${groupId}-first`;
  const secondPanelId = `${groupId}-second`;
  const groupRef = useRef<GroupImperativeHandle | null>(null);
  const [internalSplit, setInternalSplit] = useState(() => clampSplit(defaultSplit));
  const effectiveSplit = clampSplit(controlledSplit ?? internalSplit);
  const effectiveSplitRef = useRef(effectiveSplit);
  effectiveSplitRef.current = effectiveSplit;
  const resizingRef = useRef(false);
  const onResizingChangeRef = useRef(onResizingChange);
  onResizingChangeRef.current = onResizingChange;
  const endResizeListenersRef = useRef<(() => void) | null>(null);

  const stopResizing = useCallback(() => {
    endResizeListenersRef.current?.();
    endResizeListenersRef.current = null;
    if (!resizingRef.current) return;
    resizingRef.current = false;
    onResizingChangeRef.current?.(false);
  }, []);

  const startResizing = useCallback(() => {
    if (!onResizingChangeRef.current || resizingRef.current) return;
    resizingRef.current = true;
    onResizingChangeRef.current(true);
    const finish = (): void => {
      stopResizing();
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', finish);
    endResizeListenersRef.current = () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', finish);
    };
  }, [stopResizing]);

  useEffect(() => () => {
    stopResizing();
  }, [stopResizing]);

  const defaultLayout = useMemo<Layout>(() => ({
    [firstPanelId]: effectiveSplit * 100,
    [secondPanelId]: (1 - effectiveSplit) * 100,
  }), [effectiveSplit, firstPanelId, secondPanelId]);

  const handleLayoutChanged = useCallback((layout: Layout, meta: { isUserInteraction: boolean }) => {
    if (resizingRef.current) {
      stopResizing();
    }
    if (!meta.isUserInteraction) return;
    const firstSize = layout[firstPanelId];
    if (typeof firstSize !== 'number') return;
    const next = clampSplit(firstSize / 100);
    if (controlledSplit === undefined) setInternalSplit(next);
    onSplitChange?.(next);
  }, [controlledSplit, firstPanelId, onSplitChange, stopResizing]);

  // The resizable primitive owns live drag state. This effect only synchronizes
  // a genuinely controlled value changed by the parent.
  useEffect(() => {
    if (controlledSplit === undefined) return;
    const currentLayout = groupRef.current?.getLayout();
    const currentFirstSize = currentLayout?.[firstPanelId];
    const targetFirstSize = effectiveSplitRef.current * 100;
    if (typeof currentFirstSize === 'number' && Math.abs(currentFirstSize - targetFirstSize) < 0.05) {
      return;
    }
    groupRef.current?.setLayout({
      [firstPanelId]: targetFirstSize,
      [secondPanelId]: 100 - targetFirstSize,
    });
  }, [controlledSplit, firstPanelId, secondPanelId]);

  return (
    <ResizablePanelGroup
      id={groupId}
      groupRef={groupRef}
      orientation={direction}
      defaultLayout={defaultLayout}
      onLayoutChanged={handleLayoutChanged}
      resizeTargetMinimumSize={{ fine: 4, coarse: 4 }}
      data-direction={direction}
      className={cn('isolate overflow-hidden', className)}
    >
      <ResizablePanel
        id={firstPanelId}
        minSize={minWidth}
        className="min-h-0 min-w-0 overflow-hidden"
      >
        {left}
      </ResizablePanel>
      {/* Terminal panes use z-10 status/inactive masks; the divider's 4px
          indicator crosses the 1px gutter and must paint above those masks.
          A horizontal divider overlaps the preceding pane by 1px so it does
          not push the following pane's tab strip down by a visible pixel. */}
      <ResizableHandle
        id={`${groupId}-divider`}
        data-slot="split-pane-divider"
        className={splitPaneDividerClassName(direction, dividerStyle)}
        onPointerDown={(event) => {
          if (event.button === 0) startResizing();
        }}
      />
      <ResizablePanel
        id={secondPanelId}
        minSize={minWidth}
        className="min-h-0 min-w-0 overflow-hidden"
      >
        {right}
      </ResizablePanel>
    </ResizablePanelGroup>
  );
};
