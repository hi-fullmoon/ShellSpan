//! Versioned, secret-free connection documents. Publication is a single swap after commit.
use super::{
    catalog::{self, ModelDefinition},
    config::{AiProviderConfig, AiProviderKind},
};
use crate::{
    db::Database,
    keychain::{CredentialManager, AI_KEY_SERVICE},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    sync::{Arc, Mutex},
};

pub(crate) const ROUTES_KEY: &str = "llm.routes.v1";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ModelSelection {
    pub route_id: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum RouteAuth {
    None,
    Keychain { reference: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RouteTimeouts {
    pub request_headers_ms: u64,
    pub first_byte_ms: u64,
    pub stream_idle_ms: u64,
}
impl Default for RouteTimeouts {
    fn default() -> Self {
        Self {
            request_headers_ms: 30_000,
            first_byte_ms: 30_000,
            stream_idle_ms: 300_000,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProviderRoute {
    pub id: String,
    pub revision: u64,
    pub display_name: String,
    pub adapter_id: String,
    pub base_url: String,
    pub auth: RouteAuth,
    pub replay_domain_id: String,
    pub preset_id: String,
    #[serde(default)]
    pub models: Option<BTreeMap<String, ModelDefinition>>,
    #[serde(default)]
    pub model_overrides: Option<BTreeMap<String, ModelDefinition>>,
    #[serde(default)]
    pub defaults: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_selection: Option<ModelSelection>,
    pub retry_policy: crate::agent_runtime::RetryPolicy,
    pub timeouts: RouteTimeouts,
}
impl ProviderRoute {
    pub fn kind(&self) -> Result<AiProviderKind, String> {
        match self.adapter_id.as_str() {
            "responses" => Ok(AiProviderKind::OpenAi),
            "chat-completions" => Ok(AiProviderKind::OpenAiCompatible),
            "ollama" => Ok(AiProviderKind::Ollama),
            "anthropic-messages" => Ok(AiProviderKind::AnthropicMessages),
            _ => Err("UNKNOWN_ADAPTER".into()),
        }
    }
    pub fn model_catalog(&self) -> Result<BTreeMap<String, ModelDefinition>, String> {
        if self.models.is_some() && self.model_overrides.is_some() {
            return Err(
                "INVALID_OVERRIDE: models and modelOverrides are mutually exclusive".into(),
            );
        }
        let mut models = match &self.models {
            Some(models) => models.clone(),
            None => catalog::preset_models(&self.preset_id, self.kind()?)?,
        };
        if let Some(overrides) = &self.model_overrides {
            for (id, definition) in overrides {
                if !models.contains_key(id) {
                    return Err(format!("INVALID_OVERRIDE: {id}"));
                }
                models.insert(id.clone(), definition.clone());
            }
        }
        if models.is_empty() {
            return Err("UNKNOWN_MODEL: empty route catalog".into());
        }
        for (id, definition) in &models {
            catalog::validate_definition(id, definition, self.kind()?)?;
        }
        Ok(models)
    }
    pub fn provider(&self, selection: &ModelSelection) -> Result<AiProviderConfig, String> {
        if selection.route_id != self.id {
            return Err("UNKNOWN_ROUTE".into());
        }
        let kind = self.kind()?;
        let mut models = self.model_catalog()?;
        let definition = models.remove(&selection.model_id).ok_or("UNKNOWN_MODEL")?;
        let provider = AiProviderConfig {
            model_definition: Some(definition),
            // Retry recovery is an application policy, not a route or model setting.
            // Keep the route field wire-compatible, but always use the runtime default.
            retry_policy: None,
            // Preserve the route's capability profile. OpenAI-compatible presets
            // share an adapter, but their built-in model catalogs and compatibility
            // behavior are profile-specific (for example, kimi/k3 is not
            // generic/k3).
            profile: self.preset_id.clone(),
            id: self.id.clone(),
            kind,
            base_url: self.base_url.clone(),
            model: selection.model_id.clone(),
            reasoning_effort: selection.reasoning_effort.clone(),
            requires_api_key: !matches!(self.auth, RouteAuth::None),
            api_key: None,
        };
        super::config::validate_provider_config(&provider, true)?;
        Ok(provider)
    }
    fn validate(&self) -> Result<(), String> {
        super::config::validate_provider_id(&self.id)?;
        self.retry_policy.validate()?;
        if self.display_name.trim().is_empty() || self.replay_domain_id.is_empty() {
            return Err("INVALID_ROUTE".into());
        }
        if [
            self.timeouts.first_byte_ms,
            self.timeouts.request_headers_ms,
            self.timeouts.stream_idle_ms,
        ]
        .iter()
        .any(|v| *v == 0 || *v > 3_600_000)
        {
            return Err("INVALID_TIMEOUT".into());
        }
        if let RouteAuth::Keychain { reference } = &self.auth {
            if reference.is_empty() {
                return Err("MISSING_CREDENTIAL".into());
            }
        }
        if self.kind()? == AiProviderKind::AnthropicMessages
            && !matches!(self.auth, RouteAuth::Keychain { .. })
        {
            return Err("MISSING_CREDENTIAL".into());
        }
        for id in self.model_catalog()?.keys() {
            self.provider(&ModelSelection {
                route_id: self.id.clone(),
                model_id: id.clone(),
                reasoning_effort: None,
            })?;
        }
        if let Some(selection) = &self.defaults {
            self.provider(selection)?;
        }
        if let Some(fallback) = &self.fallback_selection {
            if fallback.route_id == self.id {
                return Err("INVALID_FALLBACK: route cannot fall back to itself".into());
            }
            if fallback.route_id.trim().is_empty() || fallback.model_id.trim().is_empty() {
                return Err("INVALID_FALLBACK: fallback route and model are required".into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RouteSnapshot {
    pub schema_version: u32,
    pub revision: u64,
    pub routes: Vec<ProviderRoute>,
    pub default_selection: Option<ModelSelection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utility_selection: Option<ModelSelection>,
}
impl RouteSnapshot {
    fn initial() -> Self {
        Self {
            schema_version: 1,
            revision: 1,
            routes: Vec::new(),
            default_selection: None,
            utility_selection: None,
        }
    }

    pub fn route(&self, id: &str) -> Result<&ProviderRoute, String> {
        self.routes
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(|| format!("UNKNOWN_ROUTE: {id}"))
    }
    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err("UNSUPPORTED_ROUTE_VERSION".into());
        }
        let mut ids = HashSet::new();
        for route in &self.routes {
            if !ids.insert(&route.id) {
                return Err("DUPLICATE_ROUTE".into());
            }
            route.validate()?;
        }
        // A deleted default remains visible as an invalid selection; never silently replace it.
        Ok(())
    }
}

#[derive(Clone)]
pub(crate) struct RouteStore {
    current: Arc<Mutex<Arc<RouteSnapshot>>>,
    database: Database,
    credentials: CredentialManager,
}
impl RouteStore {
    pub(crate) fn database(&self) -> Database {
        self.database.clone()
    }
    pub fn open(database: Database, credentials: CredentialManager) -> Result<Self, String> {
        let preferences = database.load_preferences()?;
        let snapshot = match preferences.iter().find(|(k, _)| k == ROUTES_KEY) {
            Some((_, value)) => {
                serde_json::from_str(value).map_err(|e| format!("INVALID_ROUTE_DOCUMENT: {e}"))?
            }
            None => {
                let snapshot = RouteSnapshot::initial();
                database.commit_llm_routes(
                    None,
                    &serde_json::to_string(&snapshot).map_err(|e| e.to_string())?,
                )?;
                snapshot
            }
        };
        snapshot.validate()?;
        let store = Self {
            current: Arc::new(Mutex::new(Arc::new(snapshot))),
            database,
            credentials,
        };
        store.recover_credentials()?;
        Ok(store)
    }
    pub fn snapshot(&self) -> Result<Arc<RouteSnapshot>, String> {
        self.current
            .lock()
            .map(|v| v.clone())
            .map_err(|_| "ROUTE_STORE_UNAVAILABLE".into())
    }
    #[cfg(test)]
    pub fn save(
        &self,
        routes: Vec<ProviderRoute>,
        default_selection: Option<ModelSelection>,
        expected_revision: u64,
        secrets: BTreeMap<String, String>,
    ) -> Result<Arc<RouteSnapshot>, String> {
        let preserved_utility = self.snapshot()?.utility_selection.clone();
        self.save_with_utility(
            routes,
            default_selection,
            preserved_utility,
            expected_revision,
            secrets,
        )
    }

    pub fn save_with_utility(
        &self,
        routes: Vec<ProviderRoute>,
        default_selection: Option<ModelSelection>,
        utility_selection: Option<ModelSelection>,
        expected_revision: u64,
        secrets: BTreeMap<String, String>,
    ) -> Result<Arc<RouteSnapshot>, String> {
        let mut current = self.current.lock().map_err(|_| "ROUTE_STORE_UNAVAILABLE")?;
        if current.revision != expected_revision {
            return Err("REVISION_CONFLICT".into());
        }
        let mut candidate = RouteSnapshot {
            schema_version: 1,
            revision: expected_revision
                .checked_add(1)
                .ok_or("REVISION_EXHAUSTED")?,
            routes,
            default_selection,
            utility_selection,
        };
        for id in secrets.keys() {
            if !candidate.routes.iter().any(|r| &r.id == id) {
                return Err("UNKNOWN_ROUTE".into());
            }
        }
        let mut staged = Vec::new();
        for route in &mut candidate.routes {
            let old = current.routes.iter().find(|r| r.id == route.id);
            // The client cannot substitute another route's credential reference.
            if let Some(old) = old {
                if route.auth != old.auth
                    && !matches!(route.auth, RouteAuth::None)
                    && !secrets.contains_key(&route.id)
                {
                    return Err("INVALID_CREDENTIAL_REFERENCE".into());
                }
            } else if !matches!(route.auth, RouteAuth::None) && !secrets.contains_key(&route.id) {
                return Err("MISSING_CREDENTIAL".into());
            }
            let route_changed = old.is_none_or(|old| {
                old.display_name != route.display_name
                    || old.base_url != route.base_url
                    || old.adapter_id != route.adapter_id
                    || old.auth != route.auth
                    || old.preset_id != route.preset_id
                    || old.models != route.models
                    || old.model_overrides != route.model_overrides
                    || old.defaults != route.defaults
                    || old.fallback_selection != route.fallback_selection
                    || old.retry_policy != route.retry_policy
                    || old.timeouts != route.timeouts
            });
            let identity_changed = old.is_none_or(|old| {
                old.base_url != route.base_url
                    || old.adapter_id != route.adapter_id
                    || old.auth != route.auth
                    || old.preset_id != route.preset_id
                    || old.models != route.models
                    || old.model_overrides != route.model_overrides
            });
            route.revision = old.map_or(1, |old| {
                if route_changed || secrets.contains_key(&route.id) {
                    old.revision.saturating_add(1)
                } else {
                    old.revision
                }
            });
            route.replay_domain_id = if identity_changed || secrets.contains_key(&route.id) {
                uuid::Uuid::new_v4().to_string()
            } else {
                old.unwrap().replay_domain_id.clone()
            };
            if let Some(secret) = secrets.get(&route.id) {
                if secret.trim().is_empty() {
                    return Err("MISSING_CREDENTIAL".into());
                }
                let reference = format!("llm-{}", uuid::Uuid::new_v4());
                route.auth = RouteAuth::Keychain {
                    reference: reference.clone(),
                };
                staged.push((reference, secret));
            }
        }
        candidate.validate()?;
        if let Some(selection) = &candidate.default_selection {
            candidate.route(&selection.route_id)?.provider(selection)?;
        }
        if let Some(selection) = &candidate.utility_selection {
            candidate.route(&selection.route_id)?.provider(selection)?;
        }
        for route in &candidate.routes {
            if let Some(fallback) = &route.fallback_selection {
                candidate.route(&fallback.route_id)?.provider(fallback)?;
            }
        }
        let raw = serde_json::to_string(&candidate).map_err(|e| e.to_string())?;
        // Journal before touching keychain: a crash leaves a diagnosable pending reference.
        for (reference, _) in &staged {
            self.database.save_preferences(&[(
                format!("llm.pendingCredential.{reference}"),
                "pending".into(),
            )])?;
        }
        for (reference, secret) in &staged {
            if let Err(error) = self
                .credentials
                .set_credential(AI_KEY_SERVICE, reference, secret)
            {
                for (written, _) in &staged {
                    let _ = self.credentials.delete_credential(AI_KEY_SERVICE, written);
                }
                let keys = staged
                    .iter()
                    .map(|(r, _)| format!("llm.pendingCredential.{r}"))
                    .collect::<Vec<_>>();
                let _ = self.database.delete_preferences(&keys);
                return Err(error);
            }
        }
        if let Err(error) = self
            .database
            .commit_llm_routes(Some(expected_revision), &raw)
        {
            for (reference, _) in &staged {
                let _ = self
                    .credentials
                    .delete_credential(AI_KEY_SERVICE, reference);
            }
            return Err(error);
        }
        let obsolete_refs = {
            let next_refs: std::collections::HashSet<&str> = candidate
                .routes
                .iter()
                .filter_map(|route| match &route.auth {
                    RouteAuth::Keychain { reference } => Some(reference.as_str()),
                    RouteAuth::None => None,
                })
                .collect();
            current
                .routes
                .iter()
                .filter_map(|route| match &route.auth {
                    RouteAuth::Keychain { reference }
                        if !next_refs.contains(reference.as_str()) =>
                    {
                        Some(reference.clone())
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        *current = Arc::new(candidate);
        // Commit and Arc publication are the success boundary. Journal cleanup
        // and superseded credential scheduling are recoverable maintenance;
        // reporting failure here would lie to the caller after the new revision
        // is already durable and visible. Superseded references remain intact
        // in Keychain for in-flight frozen routes and are reaped on next startup
        // by `recover_credentials()`.
        let keys = staged
            .iter()
            .map(|(r, _)| format!("llm.pendingCredential.{r}"))
            .collect::<Vec<_>>();
        let _ = self.database.delete_preferences(&keys);
        if !obsolete_refs.is_empty() {
            let superseded = obsolete_refs
                .into_iter()
                .map(|reference| {
                    (
                        format!("llm.pendingCredential.{reference}"),
                        "superseded".into(),
                    )
                })
                .collect::<Vec<_>>();
            let _ = self.database.save_preferences(&superseded);
        }
        Ok(current.clone())
    }
    fn reconcile_inherited_routes_against_catalog(
        &self,
        target_overrides: &catalog::CatalogOverridesDocument,
    ) -> Result<(), String> {
        let mut current = self.current.lock().map_err(|_| "ROUTE_STORE_UNAVAILABLE")?;
        let mut candidate = (**current).clone();
        let mut snapshot_changed = false;

        let mut target_by_route: BTreeMap<String, BTreeMap<String, ModelDefinition>> =
            BTreeMap::new();
        for route in &mut candidate.routes {
            if route.models.is_some() {
                continue;
            }
            let kind = route.kind()?;
            let Ok(mut target_models) = catalog::bundled_preset_models(&route.preset_id, kind)
            else {
                continue;
            };
            if let Some(override_preset) = target_overrides.presets.get(&route.preset_id) {
                for (id, def) in &override_preset.models {
                    target_models.insert(id.clone(), def.clone());
                }
            }
            let target_default_model = target_overrides
                .presets
                .get(&route.preset_id)
                .and_then(|o| o.default_model.as_deref())
                .or_else(|| catalog::bundled_preset_default_model(&route.preset_id));
            let mut route_changed = false;
            let mut identity_changed = false;

            if let Some(overrides) = route.model_overrides.as_mut() {
                let before = overrides.len();
                overrides.retain(|id, _| target_models.contains_key(id));
                if overrides.len() != before {
                    route_changed = true;
                    identity_changed = true;
                }
                if overrides.is_empty() {
                    route.model_overrides = None;
                }
            }

            if let Some(defaults) = route.defaults.as_mut() {
                let effective = route
                    .model_overrides
                    .as_ref()
                    .and_then(|o| o.get(&defaults.model_id))
                    .or_else(|| target_models.get(&defaults.model_id));
                match effective {
                    None => {
                        if let Some(default_model) = target_default_model {
                            defaults.model_id = default_model.to_string();
                            defaults.reasoning_effort = None;
                        } else {
                            route.defaults = None;
                        }
                        route_changed = true;
                    }
                    Some(def) => {
                        if let Some(effort) = defaults.reasoning_effort.as_deref() {
                            if !def.reasoning.iter().any(|o| o.id == effort) {
                                defaults.reasoning_effort = None;
                                route_changed = true;
                            }
                        }
                    }
                }
            }

            if route_changed {
                route.revision = route.revision.saturating_add(1);
                if identity_changed {
                    route.replay_domain_id = uuid::Uuid::new_v4().to_string();
                }
                snapshot_changed = true;
            }
            target_by_route.insert(route.id.clone(), target_models);
        }

        let route_defaults: BTreeMap<String, Option<ModelSelection>> = candidate
            .routes
            .iter()
            .map(|route| (route.id.clone(), route.defaults.clone()))
            .collect();
        let route_overrides: BTreeMap<String, Option<BTreeMap<String, ModelDefinition>>> =
            candidate
                .routes
                .iter()
                .map(|route| (route.id.clone(), route.model_overrides.clone()))
                .collect();

        let reconcile_selection =
            |selection: &mut Option<ModelSelection>, fallback_to_route_default: bool| -> bool {
                let Some(sel) = selection.as_mut() else {
                    return false;
                };
                let Some(target_models) = target_by_route.get(&sel.route_id) else {
                    return false;
                };
                let effective = route_overrides
                    .get(&sel.route_id)
                    .and_then(|o| o.as_ref())
                    .and_then(|o| o.get(&sel.model_id))
                    .or_else(|| target_models.get(&sel.model_id));
                match effective {
                    None => {
                        *selection = if fallback_to_route_default {
                            route_defaults.get(&sel.route_id).cloned().flatten()
                        } else {
                            None
                        };
                        true
                    }
                    Some(def) => {
                        if let Some(effort) = sel.reasoning_effort.as_deref() {
                            if !def.reasoning.iter().any(|o| o.id == effort) {
                                sel.reasoning_effort = None;
                                return true;
                            }
                        }
                        false
                    }
                }
            };

        if reconcile_selection(&mut candidate.default_selection, true) {
            snapshot_changed = true;
        }
        if reconcile_selection(&mut candidate.utility_selection, false) {
            snapshot_changed = true;
        }
        for route in &mut candidate.routes {
            if reconcile_selection(&mut route.fallback_selection, false) {
                route.revision = route.revision.saturating_add(1);
                snapshot_changed = true;
            }
        }

        if snapshot_changed {
            let previous_revision = candidate.revision;
            candidate.revision = candidate
                .revision
                .checked_add(1)
                .ok_or("REVISION_EXHAUSTED")?;
            candidate.validate()?;
            let raw = serde_json::to_string(&candidate).map_err(|e| e.to_string())?;
            self.database
                .commit_llm_routes(Some(previous_revision), &raw)?;
            *current = Arc::new(candidate);
        }
        Ok(())
    }

    /// Resets runtime catalog overrides while reconciling any inherited routes
    /// or selections that referenced override-only models, so persisted routes
    /// remain valid both immediately and on next app startup.
    pub fn reset_catalog_overrides(&self) -> Result<catalog::CatalogDefaultsSnapshot, String> {
        let empty = catalog::CatalogOverridesDocument::default();
        self.reconcile_inherited_routes_against_catalog(&empty)?;
        catalog::reset_runtime_overrides(&self.database)
    }

    /// Reloads `~/.shellspan/models.json`, reconciling inherited routes if any
    /// override-only model was removed. Invalid files preserve the previous
    /// active overrides and surface the parse/validation error in the snapshot.
    pub fn reload_catalog_overrides(&self) -> Result<catalog::CatalogDefaultsSnapshot, String> {
        match catalog::preview_reload_from_disk() {
            Ok(Some((file, resolved))) => {
                self.reconcile_inherited_routes_against_catalog(&resolved)?;
                catalog::commit_reloaded_runtime_overrides(file, resolved)
            }
            Ok(None) => Ok(catalog::catalog_defaults_snapshot()),
            Err(error) => catalog::record_reload_error(error),
        }
    }

    /// Updates a single model's non-secret capacity/capability parameters on an
    /// existing route (writing to `model_overrides` on inherited routes or
    /// updating `models[model_id]` on explicit routes) without touching
    /// credentials or endpoints.
    pub fn update_route_model_patch(
        &self,
        route_id: &str,
        model_id: &str,
        patch: &catalog::ModelOverridePatch,
    ) -> Result<(ModelDefinition, ModelDefinition), String> {
        let mut current = self.current.lock().map_err(|_| "ROUTE_STORE_UNAVAILABLE")?;
        let mut candidate = (**current).clone();
        let previous_revision = candidate.revision;
        let route = candidate
            .routes
            .iter_mut()
            .find(|r| r.id == route_id)
            .ok_or_else(|| format!("UNKNOWN_ROUTE: {route_id}"))?;
        let kind = route.kind()?;
        let catalog_map = route.model_catalog()?;
        let before = catalog_map
            .get(model_id)
            .cloned()
            .ok_or_else(|| format!("UNKNOWN_MODEL: {model_id}"))?;
        let updated = catalog::apply_patch_to_existing_definition(
            &route.preset_id,
            kind,
            model_id,
            before.clone(),
            patch,
        )?;
        if let Some(explicit) = route.models.as_mut() {
            explicit.insert(model_id.to_string(), updated.clone());
        } else {
            let preset_baseline = catalog::preset_models(&route.preset_id, kind)
                .ok()
                .and_then(|mut map| map.remove(model_id));
            if preset_baseline.as_ref() == Some(&updated) {
                if let Some(overrides) = route.model_overrides.as_mut() {
                    overrides.remove(model_id);
                    if overrides.is_empty() {
                        route.model_overrides = None;
                    }
                }
            } else {
                route
                    .model_overrides
                    .get_or_insert_with(BTreeMap::new)
                    .insert(model_id.to_string(), updated.clone());
            }
        }
        route.revision = route.revision.saturating_add(1);
        candidate.revision = candidate
            .revision
            .checked_add(1)
            .ok_or("REVISION_EXHAUSTED")?;
        candidate.validate()?;
        let raw = serde_json::to_string(&candidate).map_err(|e| e.to_string())?;
        self.database
            .commit_llm_routes(Some(previous_revision), &raw)?;
        *current = Arc::new(candidate);
        Ok((before, updated))
    }

    /// Updates a route's default model selection and optionally promotes it to
    /// the global default selection without modifying credentials or endpoints.
    pub fn set_default_model_selection(
        &self,
        route_id: &str,
        model_id: &str,
        reasoning_effort: Option<String>,
        update_global_default: bool,
    ) -> Result<ModelSelection, String> {
        let mut current = self.current.lock().map_err(|_| "ROUTE_STORE_UNAVAILABLE")?;
        let mut candidate = (**current).clone();
        let previous_revision = candidate.revision;
        let selection = ModelSelection {
            route_id: route_id.to_string(),
            model_id: model_id.to_string(),
            reasoning_effort,
        };
        let route = candidate
            .routes
            .iter_mut()
            .find(|r| r.id == route_id)
            .ok_or_else(|| format!("UNKNOWN_ROUTE: {route_id}"))?;
        route.provider(&selection)?;
        route.defaults = Some(selection.clone());
        route.revision = route.revision.saturating_add(1);
        if update_global_default {
            candidate.default_selection = Some(selection.clone());
        }
        candidate.revision = candidate
            .revision
            .checked_add(1)
            .ok_or("REVISION_EXHAUSTED")?;
        candidate.validate()?;
        let raw = serde_json::to_string(&candidate).map_err(|e| e.to_string())?;
        self.database
            .commit_llm_routes(Some(previous_revision), &raw)?;
        *current = Arc::new(candidate);
        Ok(selection)
    }

    pub fn credential(&self, route: &ProviderRoute) -> Result<Option<String>, String> {
        match &route.auth {
            RouteAuth::None => Ok(None),
            RouteAuth::Keychain { reference } => self
                .credentials
                .get_credential(AI_KEY_SERVICE, reference)?
                .filter(|v| !v.trim().is_empty())
                .map(Some)
                .ok_or_else(|| "MISSING_CREDENTIAL".into()),
        }
    }
    pub fn recover_credentials(&self) -> Result<Vec<String>, String> {
        let current = self.current.lock().map_err(|_| "ROUTE_STORE_UNAVAILABLE")?;
        let mut diagnostics = Vec::new();
        for (key, _) in self.database.load_preferences()? {
            if let Some(reference) = key.strip_prefix("llm.pendingCredential.") {
                let referenced = current.routes.iter().any(
                    |r| matches!(&r.auth, RouteAuth::Keychain { reference: r } if r == reference),
                );
                if !referenced {
                    self.credentials
                        .delete_credential(AI_KEY_SERVICE, reference)?;
                }
                diagnostics.push(format!(
                    "{reference}: {}",
                    if referenced {
                        "committed"
                    } else {
                        "unreferenced credential removed"
                    }
                ));
                self.database.delete_preferences(&[key])?;
            }
        }
        Ok(diagnostics)
    }
}

pub(crate) fn adapter_id(kind: AiProviderKind) -> &'static str {
    match kind {
        AiProviderKind::OpenAi => "responses",
        AiProviderKind::OpenAiCompatible => "chat-completions",
        AiProviderKind::Ollama => "ollama",
        AiProviderKind::AnthropicMessages => "anthropic-messages",
    }
}

#[cfg(test)]
mod tests {
    include!("tests/routes.rs");
}
