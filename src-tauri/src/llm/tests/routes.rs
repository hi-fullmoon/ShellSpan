    use super::*;
    #[test]
    fn missing_route_document_starts_with_an_empty_current_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        db.save_preferences(&[(
            "ai.providers".into(),
            r#"[{"id":"obsolete-provider"}]"#.into(),
        )])
        .unwrap();
        let store = RouteStore::open(db.clone(), CredentialManager::in_memory_for_tests()).unwrap();
        assert_eq!(*store.snapshot().unwrap(), RouteSnapshot::initial());
        let preferences = db.load_preferences().unwrap();
        assert!(preferences.iter().any(|(key, _)| key == ROUTES_KEY));
        assert!(!preferences
            .iter()
            .any(|(key, _)| key == "llm.legacyBackup.v1"));
    }

    #[test]
    fn validates_mutual_exclusion_duplicate_and_unknown_adapter() {
        let mut route = ProviderRoute {
            id: "r".into(),
            revision: 1,
            display_name: "R".into(),
            adapter_id: "bad".into(),
            base_url: "https://example.com".into(),
            auth: RouteAuth::None,
            replay_domain_id: "domain".into(),
            preset_id: "generic".into(),
            models: None,
            model_overrides: None,
            defaults: None,
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        };
        assert_eq!(route.validate().unwrap_err(), "UNKNOWN_ADAPTER");
        route.adapter_id = "chat-completions".into();
        let definition = catalog::fixture_definition(AiProviderKind::OpenAiCompatible, 8192);
        route.models = Some(BTreeMap::from([("x".into(), definition.clone())]));
        route.model_overrides = Some(BTreeMap::from([("x".into(), definition)]));
        assert!(route.validate().unwrap_err().contains("mutually exclusive"));
    }

    #[test]
    fn anthropic_routes_require_versioned_keychain_credentials() {
        let definition = catalog::fixture_definition(AiProviderKind::AnthropicMessages, 8192);
        let mut route = ProviderRoute {
            id: "anthropic".into(),
            revision: 1,
            display_name: "Anthropic".into(),
            adapter_id: "anthropic-messages".into(),
            base_url: "https://api.anthropic.com".into(),
            auth: RouteAuth::None,
            replay_domain_id: "domain".into(),
            preset_id: "anthropic".into(),
            models: Some(BTreeMap::from([("fixture-model".into(), definition)])),
            model_overrides: None,
            defaults: None,
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        };
        assert_eq!(route.validate().unwrap_err(), "MISSING_CREDENTIAL");
        route.auth = RouteAuth::Keychain {
            reference: "pending".into(),
        };
        route.validate().unwrap();
        assert_eq!(route.kind().unwrap(), AiProviderKind::AnthropicMessages);
    }
    #[test]
    fn database_compare_and_swap_allows_only_one_stale_writer() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        let empty = RouteSnapshot {
            schema_version: 1,
            revision: 1,
            routes: vec![],
            default_selection: None,
            utility_selection: None,
        };
        let raw = serde_json::to_string(&empty).unwrap();
        db.commit_llm_routes(None, &raw).unwrap();
        let mut next = empty;
        next.revision = 2;
        let next = serde_json::to_string(&next).unwrap();
        db.commit_llm_routes(Some(1), &next).unwrap();
        assert_eq!(
            db.commit_llm_routes(Some(1), &next).unwrap_err(),
            "REVISION_CONFLICT"
        );
    }

    fn keyed_route(id: &str) -> ProviderRoute {
        let definition = catalog::fixture_definition(AiProviderKind::OpenAiCompatible, 8192);
        ProviderRoute {
            id: id.into(),
            revision: 1,
            display_name: "Versioned key route".into(),
            adapter_id: "chat-completions".into(),
            base_url: "https://example.com".into(),
            auth: RouteAuth::Keychain {
                reference: "pending".into(),
            },
            replay_domain_id: "pending".into(),
            preset_id: "generic".into(),
            models: Some(BTreeMap::from([("fixture-model".into(), definition)])),
            model_overrides: None,
            defaults: Some(ModelSelection {
                route_id: id.into(),
                model_id: "fixture-model".into(),
                reasoning_effort: None,
            }),
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        }
    }

    #[test]
    fn route_retry_overrides_do_not_escape_into_model_configuration() {
        let mut route = keyed_route("route");
        route.retry_policy = crate::agent_runtime::RetryPolicy {
            max_attempts: 1,
            initial_delay_ms: 0,
            max_delay_ms: 0,
            max_server_delay_ms: 0,
            jitter_ratio: 0.0,
        };

        let provider = route.provider(route.defaults.as_ref().unwrap()).unwrap();
        assert_eq!(provider.retry_policy, None);
    }

    #[test]
    fn route_provider_preserves_openai_compatible_preset_profile() {
        let route = ProviderRoute {
            id: "kimi".into(),
            revision: 1,
            display_name: "Kimi Code".into(),
            adapter_id: "chat-completions".into(),
            base_url: "https://api.kimi.com/coding".into(),
            auth: RouteAuth::Keychain {
                reference: "fixture".into(),
            },
            replay_domain_id: "domain".into(),
            preset_id: "kimi".into(),
            models: None,
            model_overrides: None,
            defaults: Some(ModelSelection {
                route_id: "kimi".into(),
                model_id: "k3.1-pro".into(),
                reasoning_effort: None,
            }),
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        };

        let provider = route.provider(route.defaults.as_ref().unwrap()).unwrap();
        assert_eq!(provider.profile, "kimi");
        assert_eq!(catalog::resolve(&provider).unwrap().profile, "kimi");
    }

    #[test]
    fn reset_catalog_overrides_reconciles_inherited_routes_before_clearing_overrides() {
        let _test_guard = catalog::RUNTIME_OVERRIDES_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        struct OverrideCleanupGuard(Database);
        impl Drop for OverrideCleanupGuard {
            fn drop(&mut self) {
                let _ = catalog::reset_runtime_overrides(&self.0);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let layout = crate::storage_layout::StorageLayout::new(dir.path());
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        catalog::hydrate_runtime_overrides(Some(&layout), &db);
        let _cleanup = OverrideCleanupGuard(db.clone());
        let credentials = CredentialManager::in_memory_for_tests();
        let store = RouteStore::open(db.clone(), credentials.clone()).unwrap();

        let applied = catalog::apply_runtime_override_input(
            &db,
            catalog::CatalogOverrideApplyInput {
                profile: "volcengine".into(),
                default_model: Some("doubao-seed-override-test".into()),
                models: vec![catalog::CatalogOverrideModelInput {
                    id: "doubao-seed-override-test".into(),
                    display_name: Some("Doubao Override Test".into()),
                    context_window: Some(262_144),
                    max_output_tokens: Some(32_768),
                    request_output_tokens: None,
                    tool_calling: Some(catalog::Support::Supported),
                    image_input: Some(catalog::Support::Supported),
                }],
            },
        )
        .expect("apply runtime override");
        assert!(applied.has_overrides);
        assert_eq!(
            applied.defaults.get("volcengine").map(String::as_str),
            Some("doubao-seed-override-test")
        );

        let override_model_def =
            catalog::preset_models("volcengine", AiProviderKind::OpenAiCompatible)
                .unwrap()
                .remove("doubao-seed-override-test")
                .expect("override model present in preset_models");
        let mut route = ProviderRoute {
            id: "volc".into(),
            revision: 1,
            display_name: "Volcengine".into(),
            adapter_id: "chat-completions".into(),
            base_url: "https://ark.cn-beijing.volces.com/api/v3".into(),
            auth: RouteAuth::Keychain {
                reference: "pending".into(),
            },
            replay_domain_id: "domain".into(),
            preset_id: "volcengine".into(),
            models: None,
            model_overrides: Some(BTreeMap::from([(
                "doubao-seed-override-test".into(),
                override_model_def,
            )])),
            defaults: Some(ModelSelection {
                route_id: "volc".into(),
                model_id: "doubao-seed-override-test".into(),
                reasoning_effort: None,
            }),
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        };
        let saved = store
            .save_with_utility(
                vec![route.clone()],
                Some(ModelSelection {
                    route_id: "volc".into(),
                    model_id: "doubao-seed-override-test".into(),
                    reasoning_effort: None,
                }),
                Some(ModelSelection {
                    route_id: "volc".into(),
                    model_id: "doubao-seed-override-test".into(),
                    reasoning_effort: None,
                }),
                1,
                BTreeMap::from([("volc".into(), "secret-key".into())]),
            )
            .expect("save inherited route referencing override model");
        assert_eq!(saved.revision, 2);

        let reset = store
            .reset_catalog_overrides()
            .expect("reset catalog overrides must reconcile routes");
        assert!(!reset.has_overrides);
        let bundled_default = catalog::bundled_preset_default_model("volcengine").unwrap();
        assert_eq!(
            reset.defaults.get("volcengine").map(String::as_str),
            Some(bundled_default)
        );

        let after = store.snapshot().unwrap();
        assert_eq!(after.revision, 3);
        route = after.route("volc").unwrap().clone();
        assert!(route.model_overrides.is_none());
        assert_eq!(
            route.defaults.as_ref().map(|d| d.model_id.as_str()),
            Some(bundled_default)
        );
        assert_eq!(
            after
                .default_selection
                .as_ref()
                .map(|d| d.model_id.as_str()),
            Some(bundled_default)
        );
        assert!(after.utility_selection.is_none());

        // Simulating app restart: RouteStore::open must validate cleanly with empty overrides.
        catalog::hydrate_runtime_overrides(Some(&layout), &db);
        let reopened = RouteStore::open(db, credentials).expect("reopen after reset must succeed");
        assert_eq!(
            reopened
                .snapshot()
                .unwrap()
                .route("volc")
                .unwrap()
                .defaults
                .as_ref()
                .map(|d| d.model_id.as_str()),
            Some(bundled_default)
        );
    }

    #[test]
    fn secret_rotation_versions_references_and_preserves_the_frozen_route() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let store = RouteStore::open(db, credentials).unwrap();
        let first = store
            .save(
                vec![keyed_route("route")],
                None,
                1,
                BTreeMap::from([("route".into(), "old-secret".into())]),
            )
            .unwrap();
        let frozen = first.route("route").unwrap().clone();
        let old_reference = match &frozen.auth {
            RouteAuth::Keychain { reference } => reference.clone(),
            _ => panic!(),
        };
        let second = store
            .save(
                first.routes.clone(),
                first.default_selection.clone(),
                first.revision,
                BTreeMap::from([("route".into(), "new-secret".into())]),
            )
            .unwrap();
        let current = second.route("route").unwrap();
        let new_reference = match &current.auth {
            RouteAuth::Keychain { reference } => reference,
            _ => panic!(),
        };
        assert_ne!(&old_reference, new_reference);
        assert_eq!(
            store.credential(&frozen).unwrap().as_deref(),
            Some("old-secret")
        );
        assert_eq!(
            store.credential(current).unwrap().as_deref(),
            Some("new-secret")
        );
    }

    #[test]
    fn replay_domain_ignores_display_timeouts_but_rotates_for_protocol_identity() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let store = RouteStore::open(db, credentials).unwrap();
        let first = store
            .save(
                vec![keyed_route("route")],
                None,
                1,
                BTreeMap::from([("route".into(), "secret".into())]),
            )
            .unwrap();
        let first_domain = first.route("route").unwrap().replay_domain_id.clone();
        let mut cosmetic = first.routes.clone();
        cosmetic[0].display_name = "Renamed".into();
        cosmetic[0].timeouts.stream_idle_ms += 1;
        let second = store
            .save(cosmetic, None, first.revision, BTreeMap::new())
            .unwrap();
        assert_eq!(
            second.route("route").unwrap().replay_domain_id,
            first_domain
        );
        let mut protocol_change = second.routes.clone();
        protocol_change[0].preset_id = "qwen".into();
        let third = store
            .save(protocol_change, None, second.revision, BTreeMap::new())
            .unwrap();
        assert_ne!(third.route("route").unwrap().replay_domain_id, first_domain);
    }

    #[test]
    fn missing_versioned_credential_fails_closed_and_recovery_removes_orphans() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let store = RouteStore::open(db.clone(), credentials.clone()).unwrap();
        let snapshot = store
            .save(
                vec![keyed_route("route")],
                None,
                1,
                BTreeMap::from([("route".into(), "secret".into())]),
            )
            .unwrap();
        let route = snapshot.route("route").unwrap();
        let reference = match &route.auth {
            RouteAuth::Keychain { reference } => reference.clone(),
            _ => panic!(),
        };
        credentials
            .delete_credential(AI_KEY_SERVICE, &reference)
            .unwrap();
        assert_eq!(store.credential(route).unwrap_err(), "MISSING_CREDENTIAL");
        credentials
            .set_credential(AI_KEY_SERVICE, "orphan", "orphan-secret")
            .unwrap();
        db.save_preferences(&[("llm.pendingCredential.orphan".into(), "pending".into())])
            .unwrap();
        drop(store);
        let reopened = RouteStore::open(db.clone(), credentials.clone()).unwrap();
        assert!(reopened.snapshot().is_ok());
        assert_eq!(
            credentials
                .get_credential(AI_KEY_SERVICE, "orphan")
                .unwrap(),
            None
        );
        assert!(!db
            .load_preferences()
            .unwrap()
            .iter()
            .any(|(key, _)| key == "llm.pendingCredential.orphan"));
    }

    #[test]
    fn keychain_to_none_is_explicit_and_does_not_change_the_frozen_route() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let store = RouteStore::open(db, credentials).unwrap();
        let keyed = store
            .save(
                vec![keyed_route("route")],
                None,
                1,
                BTreeMap::from([("route".into(), "secret".into())]),
            )
            .unwrap();
        let frozen = keyed.route("route").unwrap().clone();
        let mut updated = frozen.clone();
        updated.auth = RouteAuth::None;
        let anonymous = store
            .save(vec![updated], None, keyed.revision, BTreeMap::new())
            .unwrap();
        assert_eq!(
            store.credential(anonymous.route("route").unwrap()).unwrap(),
            None
        );
        assert_eq!(
            store.credential(&frozen).unwrap().as_deref(),
            Some("secret")
        );
    }

    #[test]
    fn utility_selection_and_fallback_selection_validate_and_persist() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("db.sqlite")).unwrap();
        let credentials = CredentialManager::in_memory_for_tests();
        let store = RouteStore::open(db.clone(), credentials.clone()).unwrap();

        let mut primary = keyed_route("primary");
        let backup = keyed_route("backup");
        // Self-loop fallback must be rejected.
        primary.fallback_selection = Some(ModelSelection {
            route_id: "primary".into(),
            model_id: "fixture-model".into(),
            reasoning_effort: None,
        });
        assert!(primary.validate().unwrap_err().contains("INVALID_FALLBACK"));

        // Cross-route fallback + utility selection persist cleanly.
        primary.fallback_selection = Some(ModelSelection {
            route_id: "backup".into(),
            model_id: "fixture-model".into(),
            reasoning_effort: None,
        });
        let utility = ModelSelection {
            route_id: "backup".into(),
            model_id: "fixture-model".into(),
            reasoning_effort: None,
        };
        let saved = store
            .save_with_utility(
                vec![primary, backup],
                Some(ModelSelection {
                    route_id: "primary".into(),
                    model_id: "fixture-model".into(),
                    reasoning_effort: None,
                }),
                Some(utility.clone()),
                1,
                BTreeMap::from([
                    ("primary".into(), "secret-1".into()),
                    ("backup".into(), "secret-2".into()),
                ]),
            )
            .unwrap();
        assert_eq!(saved.utility_selection.as_ref(), Some(&utility));
        assert_eq!(
            saved.route("primary").unwrap().fallback_selection.as_ref(),
            Some(&utility)
        );
        let reopened = RouteStore::open(db, credentials).unwrap();
        assert_eq!(
            reopened.snapshot().unwrap().utility_selection,
            Some(utility)
        );
    }
