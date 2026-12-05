use crate::remote_fs::RemoteIdentityKind;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// Ids that could not be resolved (missing getent/python on the server, or an
// id with no name) are cached as unresolved for this long. Without this the
// lookup exec would re-run on every single directory listing.
const UNRESOLVED_TTL: Duration = Duration::from_secs(300);
// Resolved uid/gid names are refreshed periodically so long-running sessions
// pick up renamed accounts and bound cache residency.
const RESOLVED_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_IDENTITY_CACHE_ENTRIES: usize = 10_000;

#[derive(Clone)]
enum CachedIdentity {
    Resolved { name: String, cached_at: Instant },
    Unresolved(Instant),
}

impl CachedIdentity {
    fn is_expired(&self, now: Instant) -> bool {
        match self {
            Self::Resolved { cached_at, .. } => {
                now.saturating_duration_since(*cached_at) >= RESOLVED_TTL
            }
            Self::Unresolved(at) => now.saturating_duration_since(*at) >= UNRESOLVED_TTL,
        }
    }

    fn timestamp(&self) -> Instant {
        match self {
            Self::Resolved { cached_at, .. } => *cached_at,
            Self::Unresolved(at) => *at,
        }
    }
}

#[derive(Default, Clone)]
pub(crate) struct RemoteIdentityCache {
    #[allow(clippy::type_complexity)]
    entries: Arc<Mutex<HashMap<String, HashMap<(u32, RemoteIdentityKind), CachedIdentity>>>>,
}

impl RemoteIdentityCache {
    pub(crate) fn insert(&self, scope: &str, id: u32, kind: RemoteIdentityKind, name: String) {
        self.insert_at(
            scope,
            id,
            kind,
            CachedIdentity::Resolved {
                name,
                cached_at: Instant::now(),
            },
        );
    }

    pub(crate) fn insert_unresolved(&self, scope: &str, id: u32, kind: RemoteIdentityKind) {
        self.insert_unresolved_at(scope, id, kind, Instant::now());
    }

    fn insert_unresolved_at(&self, scope: &str, id: u32, kind: RemoteIdentityKind, at: Instant) {
        self.insert_at(scope, id, kind, CachedIdentity::Unresolved(at));
    }

    fn insert_at(&self, scope: &str, id: u32, kind: RemoteIdentityKind, value: CachedIdentity) {
        let mut scopes = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let already_present = scopes
            .get(scope)
            .is_some_and(|entries| entries.contains_key(&(id, kind)));
        if !already_present {
            let total: usize = scopes.values().map(HashMap::len).sum();
            if total >= MAX_IDENTITY_CACHE_ENTRIES {
                let now = Instant::now();
                scopes.retain(|_, map| {
                    map.retain(|_, entry| !entry.is_expired(now));
                    !map.is_empty()
                });
                let remaining: usize = scopes.values().map(HashMap::len).sum();
                if remaining >= MAX_IDENTITY_CACHE_ENTRIES {
                    if scopes.len() > 1 {
                        // Evict the oldest scope bucket when multiple scopes share the cache.
                        if let Some(oldest_scope) = scopes
                            .iter()
                            .min_by_key(|(_, map)| {
                                map.values()
                                    .map(CachedIdentity::timestamp)
                                    .min()
                                    .unwrap_or(now)
                            })
                            .map(|(scope_key, _)| scope_key.clone())
                        {
                            scopes.remove(&oldest_scope);
                        }
                    } else if let Some(only_map) = scopes.values_mut().next() {
                        // Evict the oldest quarter of entries in a single-host cache
                        // instead of wiping the entire host's cached identities.
                        let evict_count = (only_map.len() / 4).max(1);
                        let mut by_age: Vec<((u32, RemoteIdentityKind), Instant)> = only_map
                            .iter()
                            .map(|(key, entry)| (*key, entry.timestamp()))
                            .collect();
                        by_age.sort_unstable_by_key(|(_, timestamp)| *timestamp);
                        for (key, _) in by_age.into_iter().take(evict_count) {
                            only_map.remove(&key);
                        }
                    }
                }
            }
        }
        scopes
            .entry(scope.to_string())
            .or_default()
            .insert((id, kind), value);
    }

    /// Returns the names found in the cache plus the ids that still need a
    /// remote lookup. Ids cached as unresolved (within the TTL) appear in
    /// neither: they are treated as known to have no name.
    pub(crate) fn resolve_names(
        &self,
        scope: &str,
        ids: &[u32],
        kind: RemoteIdentityKind,
    ) -> (HashMap<u32, String>, Vec<u32>) {
        let scopes = self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entries) = scopes.get(scope) else {
            return (HashMap::new(), ids.to_vec());
        };
        let now = Instant::now();
        let mut found = HashMap::new();
        let mut missing = Vec::new();
        for id in ids {
            match entries.get(&(*id, kind)) {
                Some(CachedIdentity::Resolved { name, cached_at })
                    if now.saturating_duration_since(*cached_at) < RESOLVED_TTL =>
                {
                    found.insert(*id, name.clone());
                }
                Some(CachedIdentity::Unresolved(at))
                    if now.saturating_duration_since(*at) < UNRESOLVED_TTL => {}
                _ => missing.push(*id),
            }
        }
        (found, missing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_returns_cached_user_name() {
        let cache = RemoteIdentityCache::default();
        cache.insert(
            "host1:22:alice",
            1000,
            RemoteIdentityKind::User,
            "alice".to_string(),
        );

        let (found, missing) =
            cache.resolve_names("host1:22:alice", &[1000], RemoteIdentityKind::User);

        assert_eq!(found.get(&1000), Some(&"alice".to_string()));
        assert!(missing.is_empty());
    }

    #[test]
    fn cache_reports_missing_ids() {
        let cache = RemoteIdentityCache::default();

        let (found, missing) =
            cache.resolve_names("host1:22:alice", &[1000], RemoteIdentityKind::User);

        assert!(found.is_empty());
        assert_eq!(missing, vec![1000]);
    }

    #[test]
    fn cache_isolated_by_scope_and_kind() {
        let cache = RemoteIdentityCache::default();
        cache.insert(
            "host1:22:alice",
            1000,
            RemoteIdentityKind::User,
            "alice".to_string(),
        );

        let (found_other_host, _) =
            cache.resolve_names("host2:22:alice", &[1000], RemoteIdentityKind::User);
        let (found_other_user, _) =
            cache.resolve_names("host1:22:bob", &[1000], RemoteIdentityKind::User);
        let (found_group, _) =
            cache.resolve_names("host1:22:alice", &[1000], RemoteIdentityKind::Group);

        assert!(found_other_host.is_empty());
        assert!(found_other_user.is_empty());
        assert!(found_group.is_empty());
    }

    #[test]
    fn unresolved_ids_are_not_looked_up_again() {
        let cache = RemoteIdentityCache::default();
        cache.insert_unresolved("host1:22:alice", 1000, RemoteIdentityKind::User);

        let (found, missing) =
            cache.resolve_names("host1:22:alice", &[1000], RemoteIdentityKind::User);

        assert!(found.is_empty());
        assert!(missing.is_empty());
    }

    #[test]
    fn unresolved_entries_expire_after_ttl() {
        let cache = RemoteIdentityCache::default();
        cache.insert_unresolved_at(
            "host1:22:alice",
            1000,
            RemoteIdentityKind::User,
            Instant::now() - UNRESOLVED_TTL - Duration::from_secs(1),
        );

        let (found, missing) =
            cache.resolve_names("host1:22:alice", &[1000], RemoteIdentityKind::User);

        assert!(found.is_empty());
        assert_eq!(missing, vec![1000]);
    }

    #[test]
    fn resolved_insert_overwrites_unresolved_entry() {
        let cache = RemoteIdentityCache::default();
        cache.insert_unresolved("host1:22:alice", 1000, RemoteIdentityKind::User);
        cache.insert(
            "host1:22:alice",
            1000,
            RemoteIdentityKind::User,
            "alice".to_string(),
        );

        let (found, missing) =
            cache.resolve_names("host1:22:alice", &[1000], RemoteIdentityKind::User);

        assert_eq!(found.get(&1000), Some(&"alice".to_string()));
        assert!(missing.is_empty());
    }

    #[test]
    fn single_scope_eviction_keeps_recent_entries_instead_of_wiping_all() {
        let cache = RemoteIdentityCache::default();
        let base = Instant::now();
        for id in 0..MAX_IDENTITY_CACHE_ENTRIES as u32 {
            cache.insert_at(
                "host1:22:alice",
                id,
                RemoteIdentityKind::User,
                CachedIdentity::Resolved {
                    name: format!("user-{id}"),
                    cached_at: base,
                },
            );
        }

        // Updating an existing key at capacity must not evict other entries.
        cache.insert(
            "host1:22:alice",
            0,
            RemoteIdentityKind::User,
            "root".to_string(),
        );
        {
            let scopes = cache.entries.lock().unwrap();
            assert_eq!(
                scopes.get("host1:22:alice").map(HashMap::len),
                Some(MAX_IDENTITY_CACHE_ENTRIES)
            );
        }

        // Inserting a brand-new key at capacity trims only a fraction of the
        // single-host scope instead of wiping all entries.
        cache.insert(
            "host1:22:alice",
            MAX_IDENTITY_CACHE_ENTRIES as u32 + 1,
            RemoteIdentityKind::User,
            "newest".to_string(),
        );
        let len_after = cache
            .entries
            .lock()
            .unwrap()
            .get("host1:22:alice")
            .map(HashMap::len)
            .unwrap_or(0);
        assert!(len_after > MAX_IDENTITY_CACHE_ENTRIES / 2);
        assert!(len_after < MAX_IDENTITY_CACHE_ENTRIES);
    }
}
