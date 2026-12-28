import type { RemoteDirectoryListing } from '@/types';
import { registerMemoryPressureHandler } from '@/lib/host/memory-pressure';

// Short-lived cache of remote directory listings so back/forward navigation
// and revisiting a folder render instantly; the caller always revalidates
// against the server unless explicitly skipped inside a short freshness window.
const TTL_MS = 60_000;
const MAX_KEYS = 100;
const MAX_TOTAL_ENTRIES = 100_000;

export interface CachedDirectoryListingResult {
  listing: RemoteDirectoryListing;
  ageMs: number;
}

interface CachedListing {
  scope: string;
  listing: RemoteDirectoryListing;
  cachedAt: number;
}

const cache = new Map<string, CachedListing>();
let totalCachedEntries = 0;

function deleteCacheEntry(key: string): void {
  const existing = cache.get(key);
  if (!existing) return;
  totalCachedEntries = Math.max(0, totalCachedEntries - existing.listing.entries.length);
  cache.delete(key);
}

function cacheKey(scope: string, path: string): string {
  return JSON.stringify([scope, path]);
}

export function getCachedDirectoryListingEntry(
  scope: string,
  path: string,
): CachedDirectoryListingResult | undefined {
  const key = cacheKey(scope, path);
  const cached = cache.get(key);
  if (!cached) return undefined;
  const ageMs = Date.now() - cached.cachedAt;
  if (ageMs > TTL_MS) {
    deleteCacheEntry(key);
    return undefined;
  }
  return { listing: cached.listing, ageMs };
}

export function getCachedDirectoryListing(
  scope: string,
  path: string,
): RemoteDirectoryListing | undefined {
  return getCachedDirectoryListingEntry(scope, path)?.listing;
}

export function setCachedDirectoryListing(
  scope: string,
  path: string,
  listing: RemoteDirectoryListing,
): void {
  const now = Date.now();
  for (const [existingKey, cached] of cache) {
    if (now - cached.cachedAt > TTL_MS) {
      deleteCacheEntry(existingKey);
    }
  }
  const key = cacheKey(scope, path);
  // Refresh insertion order so the oldest key is evicted first.
  deleteCacheEntry(key);
  cache.set(key, { scope, listing, cachedAt: now });
  totalCachedEntries += listing.entries.length;
  while (
    cache.size > 1
    && (cache.size > MAX_KEYS || totalCachedEntries > MAX_TOTAL_ENTRIES)
  ) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    deleteCacheEntry(oldest.value);
  }
}

// Drops every cached listing belonging to one exact pane/remote identity.
// Mutating operations call this so the post-mutation reload never flashes the
// pre-mutation entries or affects another host attached to the same pane.
export function invalidateDirectoryListingCache(scope: string): void {
  for (const [key, cached] of cache) {
    if (cached.scope === scope) {
      deleteCacheEntry(key);
    }
  }
}

function scopeMatchesRouteKey(scope: string, routeKey: string): boolean {
  if (scope === routeKey) return true;
  try {
    const parsed: unknown = JSON.parse(scope);
    return Array.isArray(parsed) && parsed[2] === routeKey;
  } catch {
    return false;
  }
}

export function invalidateDirectoryListingCacheByRouteKey(routeKey: string): void {
  for (const [key, cached] of cache) {
    if (scopeMatchesRouteKey(cached.scope, routeKey)) {
      deleteCacheEntry(key);
    }
  }
}

function scopeMatchesConnectionId(scope: string, connectionId: string, side?: 'local' | 'remote'): boolean {
  try {
    const parsed: unknown = JSON.parse(scope);
    if (!Array.isArray(parsed) || parsed[0] !== connectionId) return false;
    return side === undefined || parsed[1] === side;
  } catch {
    return false;
  }
}

export function invalidateDirectoryListingCacheByConnectionId(
  connectionId: string,
  side?: 'local' | 'remote',
): void {
  for (const [key, cached] of cache) {
    if (scopeMatchesConnectionId(cached.scope, connectionId, side)) {
      deleteCacheEntry(key);
    }
  }
}

export interface DirectoryListingCacheStats {
  readonly cachedDirectories: number;
  readonly totalCachedEntries: number;
}

export function getDirectoryListingCacheStats(): DirectoryListingCacheStats {
  return {
    cachedDirectories: cache.size,
    totalCachedEntries,
  };
}

// Test isolation: the cache is module-level, so without an explicit reset
// one test's listing would leak into the next test sharing a connection id.
export function clearDirectoryListingCache(): void {
  cache.clear();
  totalCachedEntries = 0;
}

registerMemoryPressureHandler('sftp', () => {
  const cleared = cache.size;
  clearDirectoryListingCache();
  return cleared;
});
