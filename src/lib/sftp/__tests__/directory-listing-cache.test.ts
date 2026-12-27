import { afterEach, describe, expect, it } from 'vitest';
import type { RemoteDirectoryListing, RemoteFileEntry } from '@/types';
import {
  clearDirectoryListingCache,
  getCachedDirectoryListing,
  getCachedDirectoryListingEntry,
  setCachedDirectoryListing,
} from '../directory-listing-cache';

function makeListing(path: string, count: number): RemoteDirectoryListing {
  const entries: RemoteFileEntry[] = Array.from({ length: count }, (_, idx) => ({
    path: `${path}/file-${idx}.txt`,
    name: `file-${idx}.txt`,
    kind: 'file',
    size: 16,
  }));
  return { path, entries };
}

afterEach(() => {
  clearDirectoryListingCache();
});

describe('directory listing cache', () => {
  it('returns cached listing with freshness age', () => {
    const listing = makeListing('/srv/app', 3);
    setCachedDirectoryListing('scope-a', '/srv/app', listing);

    const hit = getCachedDirectoryListingEntry('scope-a', '/srv/app');
    expect(hit).toBeDefined();
    expect(hit!.listing).toBe(listing);
    expect(hit!.ageMs).toBeGreaterThanOrEqual(0);
    expect(hit!.ageMs).toBeLessThan(5_000);
  });

  it('evicts oldest cached directories once total entries exceed the global budget', () => {
    setCachedDirectoryListing('scope-a', '/dir-1', makeListing('/dir-1', 60_000));
    setCachedDirectoryListing('scope-a', '/dir-2', makeListing('/dir-2', 60_000));

    expect(getCachedDirectoryListing('scope-a', '/dir-1')).toBeUndefined();
    expect(getCachedDirectoryListing('scope-a', '/dir-2')?.entries).toHaveLength(60_000);
  });
});
