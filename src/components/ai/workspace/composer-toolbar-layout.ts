const COMPACT_STAGES = ['full', 'model', 'sandbox', 'surface', 'permission'] as const;

type CompactStage = (typeof COMPACT_STAGES)[number];

/** Measure the current controls in their natural layout before choosing a compact stage. */
export function observeComposerToolbar(toolbar: HTMLElement): () => void {
  let frame = 0;
  let disposed = false;
  let lastAvailable: number | null = null;
  let lastLayoutKey: string | null = null;
  const stageWidthsByLayout = new Map<string, Array<number | undefined>>();

  const invalidateCache = () => {
    stageWidthsByLayout.clear();
    lastAvailable = null;
    lastLayoutKey = null;
  };

  const update = () => {
    const clientWidth = toolbar.clientWidth;
    if (clientWidth === 0) {
      if (!toolbar.dataset.compact) toolbar.dataset.compact = 'full';
      return;
    }

    const style = getComputedStyle(toolbar);
    const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
    const paddingRight = Number.parseFloat(style.paddingRight) || 0;
    const columnGap = Number.parseFloat(style.columnGap) || 0;
    const available = clientWidth - paddingLeft - paddingRight;
    const layoutKey = `${paddingLeft}|${paddingRight}|${columnGap}`;

    if (lastAvailable === available && lastLayoutKey === layoutKey && stageWidthsByLayout.has(layoutKey)) {
      return;
    }
    lastAvailable = available;
    lastLayoutKey = layoutKey;

    let stageWidths = stageWidthsByLayout.get(layoutKey);
    if (!stageWidths) {
      stageWidths = new Array<number | undefined>(COMPACT_STAGES.length);
      stageWidthsByLayout.set(layoutKey, stageWidths);
    }

    let groups: HTMLElement[] | null = null;
    let measuring = false;
    let chosen: CompactStage = 'permission';

    for (let index = 0; index < COMPACT_STAGES.length; index += 1) {
      const stage = COMPACT_STAGES[index];
      if (index === COMPACT_STAGES.length - 1) {
        chosen = stage;
        break;
      }

      let required = stageWidths[index];
      if (required === undefined) {
        if (!measuring) {
          toolbar.dataset.measuring = '';
          measuring = true;
        }
        if (!groups) {
          groups = Array.from(toolbar.children).filter(
            (node): node is HTMLElement => node instanceof HTMLElement,
          );
        }
        toolbar.dataset.compact = stage;
        required = groups.reduce((sum, group) => sum + group.getBoundingClientRect().width, 0)
          + Math.max(0, groups.length - 1) * columnGap;
        stageWidths[index] = required;
      }

      if (required <= available + 0.5) {
        chosen = stage;
        break;
      }
    }

    if (measuring) {
      delete toolbar.dataset.measuring;
    }
    if (toolbar.dataset.compact !== chosen) {
      toolbar.dataset.compact = chosen;
    }
  };

  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  };

  const scheduleAfterMutation = () => {
    invalidateCache();
    schedule();
  };

  const resize = new ResizeObserver(schedule);
  resize.observe(toolbar);
  const mutations = new MutationObserver(scheduleAfterMutation);
  mutations.observe(toolbar, { childList: true, characterData: true, subtree: true });
  void document.fonts?.ready.then(() => {
    if (!disposed) scheduleAfterMutation();
  });
  update();

  return () => {
    disposed = true;
    cancelAnimationFrame(frame);
    resize.disconnect();
    mutations.disconnect();
  };
}
