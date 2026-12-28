export type MemoryBreadcrumbKind =
  | 'view.switch'
  | 'agent.enter'
  | 'agent.leave'
  | 'agent.session_open'
  | 'agent.session_hibernate'
  | 'agent.turn_finish'
  | 'terminal.open'
  | 'terminal.close'
  | 'terminal.output_burst'
  | 'sftp.list_dir'
  | 'sftp.preview_open'
  | 'sftp.preview_close'
  | 'editor.open'
  | 'editor.close'
  | 'memory.pressure_relief';

export type MemoryBreadcrumbMetaValue = string | number | boolean;

export interface MemoryBreadcrumb {
  readonly ts: number;
  readonly kind: MemoryBreadcrumbKind;
  readonly footprintBytes?: number;
  readonly rssBytes?: number;
  readonly meta?: Readonly<Record<string, MemoryBreadcrumbMetaValue>>;
}

export const MEMORY_BREADCRUMB_LIMIT = 200;

const breadcrumbs: MemoryBreadcrumb[] = [];

let latestMemoryReader: (() => { readonly footprintBytes?: number; readonly rssBytes?: number }) | null = null;

/** Registers a lightweight reader so breadcrumbs automatically stamp the latest memory watermark. */
export function registerMemoryWatermarkReader(
  reader: (() => { readonly footprintBytes?: number; readonly rssBytes?: number }) | null,
): void {
  latestMemoryReader = reader;
}

/**
 * Records a sanitized structural user/lifecycle action into the bounded ring buffer.
 * Callers must pass only non-sensitive metadata (counts, sizes, enums — never raw paths,
 * hostnames, commands, or message contents).
 */
export function recordMemoryBreadcrumb(
  kind: MemoryBreadcrumbKind,
  meta?: Readonly<Record<string, MemoryBreadcrumbMetaValue>>,
  now = Date.now(),
): MemoryBreadcrumb {
  const watermark = latestMemoryReader?.();
  const entry: MemoryBreadcrumb = {
    ts: now,
    kind,
    ...(watermark?.footprintBytes !== undefined ? { footprintBytes: watermark.footprintBytes } : {}),
    ...(watermark?.rssBytes !== undefined ? { rssBytes: watermark.rssBytes } : {}),
    ...(meta && Object.keys(meta).length > 0 ? { meta: { ...meta } } : {}),
  };
  breadcrumbs.push(entry);
  if (breadcrumbs.length > MEMORY_BREADCRUMB_LIMIT) {
    breadcrumbs.splice(0, breadcrumbs.length - MEMORY_BREADCRUMB_LIMIT);
  }
  return entry;
}

export function getMemoryBreadcrumbs(sinceTs?: number): readonly MemoryBreadcrumb[] {
  if (sinceTs === undefined) return [...breadcrumbs];
  return breadcrumbs.filter((item) => item.ts >= sinceTs);
}

export function clearMemoryBreadcrumbs(): void {
  breadcrumbs.length = 0;
}
