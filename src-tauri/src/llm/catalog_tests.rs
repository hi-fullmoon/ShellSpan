use super::{catalog::*, config::*};
use serde_json::{json, Value};

fn provider(model: &str) -> AiProviderConfig {
    serde_json::from_value(json!({"id":"route","kind":"openAiCompatible","profile":"qwen","baseUrl":"https://proxy.example/v1","model":model,"requiresApiKey":false})).unwrap()
}

#[test]
fn ipc_fixtures_are_exact_rust_resolutions_without_credentials() {
    let catalog: Value =
        serde_json::from_str(include_str!("../../../protocol/llm/catalog.json")).unwrap();
    let fixtures: Vec<Value> = serde_json::from_str(include_str!(
        "../../../protocol/llm/fixtures/resolved-models.json"
    ))
    .unwrap();
    let catalog_models = catalog["presets"]
        .as_object()
        .unwrap()
        .iter()
        .flat_map(|(profile, preset)| {
            preset["models"]
                .as_object()
                .unwrap()
                .keys()
                .map(move |model| (profile.clone(), model.clone()))
        })
        .collect::<std::collections::BTreeSet<_>>();
    let fixture_models = fixtures
        .iter()
        .map(|fixture| {
            (
                fixture["provider"]["profile"].as_str().unwrap().to_owned(),
                fixture["provider"]["model"].as_str().unwrap().to_owned(),
            )
        })
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(fixture_models, catalog_models);

    for fixture in fixtures {
        let mut config: AiProviderConfig =
            serde_json::from_value(fixture["provider"].clone()).unwrap();
        config.api_key = Some("never-in-the-dto".into());
        let actual = serde_json::to_value(resolve(&config).unwrap()).unwrap();
        assert_eq!(actual, fixture["resolved"]);
        assert!(!actual.to_string().contains("never-in-the-dto"));
        assert!(actual.get("apiKey").is_none());
        assert!(actual.get("baseUrl").is_none());
    }
}

#[test]
fn reasoning_wire_value_distinguishes_missing_null_and_provider_spelling() {
    let missing: ReasoningOption =
        serde_json::from_value(json!({"id":"low","displayName":"Low"})).unwrap();
    let omitted: ReasoningOption =
        serde_json::from_value(json!({"id":"off","displayName":"Off","wireValue":null})).unwrap();
    let mapped: ReasoningOption =
        serde_json::from_value(json!({"id":"max","displayName":"Max","wireValue":"high"})).unwrap();
    assert_eq!(missing.wire_value, None);
    assert_eq!(omitted.wire_value, Some(None));
    assert_eq!(mapped.wire_value, Some(Some(Value::String("high".into()))));
    assert_eq!(
        serde_json::to_value(&omitted).unwrap()["wireValue"],
        Value::Null
    );

    let mut p = provider("private-reasoning");
    let mut definition = fixture_definition(p.kind, 32768);
    definition.compat.reasoning_encoding = ReasoningEncoding::Effort;
    definition.reasoning = vec![missing, omitted, mapped];
    p.model_definition = Some(definition);
    let model = resolve(&p).unwrap();

    let mut body = json!({});
    apply_reasoning(&mut body, &model, Some("off".into()));
    assert!(body.get("reasoning_effort").is_none());
    apply_reasoning(&mut body, &model, Some("max".into()));
    assert_eq!(body["reasoning_effort"], "high");
    apply_reasoning(&mut body, &model, Some("low".into()));
    assert_eq!(body["reasoning_effort"], "low");
}

#[test]
fn exact_ids_unknown_models_and_user_overrides() {
    assert!(resolve(&provider("qwen4-max")).unwrap().vision.is_some());
    for id in [
        "QWEN4-MAX",
        "qwen4-max-new",
        " qwen4-max",
        "qwen4-ctx-8192",
        "unlisted",
    ] {
        assert!(resolve(&provider(id))
            .unwrap_err()
            .contains("UNKNOWN_MODEL"));
    }
    let mut p = provider("Qwen/Private-Model:Case");
    let mut d = fixture_definition(p.kind, 32768);
    d.display_name = Some("Private model".into());
    d.max_output_tokens = 16384;
    d.tool_calling = Support::Unknown;
    d.image_input = Support::Unknown;
    p.model_definition = Some(d);
    let model = resolve(&p).unwrap();
    assert_eq!(model.model_id, "Qwen/Private-Model:Case");
    assert_eq!(model.display_name.as_deref(), Some("Private model"));
    assert_eq!(model.source, "userDeclaration");
    assert_eq!(model.max_output_tokens, 16384);
    assert_eq!(model.tool_calling, Support::Unknown);
    p.model = "qwen4-max".into();
    assert_eq!(resolve(&p).unwrap().image_input, Support::Unknown);
    assert!(resolve(&p).unwrap().vision.is_none());
    p.model_definition.as_mut().unwrap().display_name = Some("   ".into());
    assert!(resolve(&p).unwrap_err().contains("display name"));
}

#[test]
fn built_in_models_inherit_preset_compat_and_apply_local_differences() {
    let effort_model = resolve(&provider("qwen4-max")).unwrap();
    assert_eq!(
        effort_model.compat.protocol,
        AiProviderKind::OpenAiCompatible
    );
    assert_eq!(
        effort_model.compat.reasoning_encoding,
        ReasoningEncoding::Effort
    );
    assert!(effort_model.compat.replay_reasoning_content);

    let toggle_model = resolve(&provider("qwen3.8-max")).unwrap();
    assert_eq!(toggle_model.compat.protocol, effort_model.compat.protocol);
    assert_eq!(
        toggle_model.compat.reasoning_encoding,
        ReasoningEncoding::EnableThinking
    );
    assert_eq!(
        toggle_model.compat.replay_reasoning_content,
        effort_model.compat.replay_reasoning_content
    );
}

#[test]
fn minimax_m4_uses_the_documented_agent_output_and_vision_budgets() {
    let mut p = provider("MiniMax-M4");
    p.profile = "minimax".into();

    let resolved = resolve(&p).unwrap();

    assert_eq!(resolved.context_window, 1_000_000);
    assert_eq!(resolved.max_output_tokens, 131_072);
    assert_eq!(resolved.image_input, Support::Supported);
    let vision = resolved
        .vision
        .as_ref()
        .expect("MiniMax M4 native multimodality");
    assert_eq!(vision.max_request_images, 20);
    assert_eq!(vision.max_request_image_bytes, 10 * 1024 * 1024);
    assert_eq!(vision.reserved_tokens_per_image, 4096);
}

#[test]
fn request_output_budget_preserves_user_context_and_model_capacity() {
    use super::adapter::ModelAdapterFactory;

    let mut config = provider("MiniMax-M4");
    config.profile = "minimax".into();
    let mut definition = resolve(&config).unwrap().definition;
    definition.context_window = 200_000;
    config.model_definition = Some(definition.clone());
    let request = super::types::ModelRequest {
        request_id: "output-budget-review".into(),
        surface_generation: 0,
        system_prompt: include_str!("../../../AGENTS.md").into(),
        messages: vec![super::types::ModelMessage::User {
            content: include_str!("../../../protocol/agent/runtime/context-budget.md").into(),
        }],
        tools: vec![],
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    let automatic = crate::agent_runtime::estimate_model_surface_budget(&config, &request).unwrap();
    assert_eq!(automatic.output_reserve_tokens, 16_384);
    assert_eq!(automatic.compaction_threshold_tokens, 147_573);
    definition.request_output_tokens = Some(131_072);
    config.model_definition = Some(definition.clone());
    let explicit = crate::agent_runtime::estimate_model_surface_budget(&config, &request).unwrap();
    assert_eq!(explicit.output_reserve_tokens, 131_072);
    assert_eq!(explicit.compaction_threshold_tokens, 50_088);
    definition.request_output_tokens = Some(16_384);
    config.model_definition = Some(definition.clone());
    let model = resolve(&config).unwrap();
    assert_eq!(model.context_window, 200_000);
    assert_eq!(model.max_output_tokens, 131_072);
    assert_eq!(model.output_token_budget(), 16_384);
    let budget = crate::agent_runtime::estimate_model_surface_budget(&config, &request).unwrap();
    assert_eq!(budget.output_reserve_tokens, 16_384);
    assert_eq!(budget.usable_input_tokens, 173_616);
    assert_eq!(budget.compaction_threshold_tokens, 147_573);
    assert_eq!(budget.compaction_target_tokens, 104_169);
    for (kind, pointer) in [
        (AiProviderKind::OpenAi, "/max_output_tokens"),
        (AiProviderKind::OpenAiCompatible, "/max_tokens"),
        (AiProviderKind::AnthropicMessages, "/max_tokens"),
        (AiProviderKind::Ollama, "/options/num_predict"),
    ] {
        let mut body = json!({});
        apply_output_token_limit(&mut body, kind, model.output_token_budget());
        assert_eq!(body.pointer(pointer).unwrap(), budget.output_reserve_tokens);
    }
    let prepared = super::runtime::PreparedModel {
        adapter: super::registry::HttpModelAdapterFactory
            .create(config.clone(), None)
            .unwrap(),
        route: super::routes::ProviderRoute {
            id: config.id.clone(),
            revision: 1,
            display_name: "MiniMax".into(),
            adapter_id: "chat-completions".into(),
            base_url: config.base_url.clone(),
            auth: super::routes::RouteAuth::None,
            replay_domain_id: "request-budget".into(),
            preset_id: config.profile.clone(),
            models: Some(std::collections::BTreeMap::from([(
                config.model.clone(),
                definition.clone(),
            )])),
            model_overrides: None,
            defaults: None,
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        },
        provider: config.clone(),
        images: None,
    }
    .prepare_request(request, "step", &tokio_util::sync::CancellationToken::new())
    .unwrap();
    let super::runtime::RequestSnapshot::Prepared {
        output_tokens,
        capabilities,
        ..
    } = prepared.snapshot;
    assert_eq!(output_tokens, budget.output_reserve_tokens);
    assert_eq!(capabilities.context_window, 200_000);
    assert_eq!(capabilities.max_output_tokens, 131_072);
    let encoded = serde_json::to_value(&definition).unwrap();
    assert_eq!(encoded["requestOutputTokens"], 16_384);
    assert_eq!(
        serde_json::from_value::<ModelDefinition>(encoded).unwrap(),
        definition
    );
    let summary = resolve(&compaction_provider(&config).unwrap()).unwrap();
    assert_eq!(summary.output_token_budget(), 2048);
    assert_eq!(
        config
            .model_definition
            .as_ref()
            .unwrap()
            .request_output_tokens,
        Some(16_384)
    );
    for invalid in [0, 131_073, u64::MAX] {
        definition.request_output_tokens = Some(invalid);
        config.model_definition = Some(definition.clone());
        assert!(resolve(&config).is_err());
    }
}

#[test]
fn minimax_flash_discovery_and_reasoning_match_the_official_contract() {
    let mut p = provider("MiniMax-M3.1-Flash");
    p.profile = "minimax".into();
    let discovered = super::discovery::catalog_models(&p).unwrap().unwrap();
    let candidates = serde_json::to_value(discovered).unwrap();
    assert!(candidates
        .as_array()
        .unwrap()
        .iter()
        .any(|m| m["id"] == p.model));
    let resolved = resolve(&p).unwrap();
    assert_eq!(resolved.context_window, 1_000_000);
    assert_eq!(resolved.max_output_tokens, 131_072);
    assert_eq!(resolved.tool_calling, Support::Supported);
    assert_eq!(resolved.image_input, Support::Supported);
    assert!(!resolved.compat.cumulative_stream);
    assert!(!resolved.compat.think_tag_fallback);
    assert_eq!(
        resolved.vision.as_ref().unwrap().max_request_image_bytes,
        10 * 1024 * 1024
    );
    let efforts: Vec<_> = resolved
        .reasoning
        .iter()
        .map(|option| option.id.as_str())
        .collect();
    assert_eq!(efforts, ["low", "medium", "high", "xhigh", "max"]);
    for effort in efforts {
        let mut body = json!({});
        apply_reasoning(&mut body, &resolved, Some(effort.into()));
        assert_eq!(body, json!({"reasoning_effort": effort}));
    }
    let mut body = json!({});
    apply_reasoning(&mut body, &resolved, None);
    assert_eq!(body, json!({}));
    for unsupported in ["off", "none", "on"] {
        p.reasoning_effort = Some(unsupported.into());
        assert!(resolve(&p).is_err());
    }
}

#[test]
fn custom_capacity_is_not_inferred_or_clamped_to_obsolete_hint_bounds() {
    let mut p = provider("custom-small");
    p.model_definition = Some(fixture_definition(p.kind, 4096));
    assert_eq!(resolve(&p).unwrap().context_window, 4096);
    p.model_definition.as_mut().unwrap().context_window = 4_000_000;
    assert_eq!(resolve(&p).unwrap().context_window, 4_000_000);
}

#[test]
fn request_budgets_follow_each_user_capacity_and_output_allowance() {
    let mut config = provider("MiniMax-M4");
    config.profile = "minimax".into();
    let definition = resolve(&config).unwrap().definition;
    let request = super::types::ModelRequest {
        request_id: "configured-capacity-review".into(),
        surface_generation: 0,
        system_prompt: include_str!("../../../AGENTS.md").into(),
        messages: vec![],
        tools: vec![],
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    for (context, output, safety, usable, threshold, target) in [
        (16_000, 8_192, 1_024, 6_784, 5_766, 4_070),
        (64_000, 8_192, 3_200, 52_608, 44_716, 31_564),
        (180_000, 8_192, 9_000, 162_808, 138_386, 97_684),
        (312_000, 32_768, 15_600, 263_632, 224_087, 158_179),
        (1_000_000, 65_536, 50_000, 884_464, 751_794, 530_678),
    ] {
        let mut configured = definition.clone();
        configured.context_window = context;
        configured.request_output_tokens = Some(output);
        config.model_definition = Some(configured);
        let budget =
            crate::agent_runtime::estimate_model_surface_budget(&config, &request).unwrap();
        assert_eq!(budget.context_window, context);
        assert_eq!(budget.output_reserve_tokens, output);
        assert_eq!(budget.safety_reserve_tokens, safety);
        assert_eq!(budget.usable_input_tokens, usable);
        assert_eq!(budget.compaction_threshold_tokens, threshold);
        assert_eq!(budget.compaction_target_tokens, target);
        assert_eq!(resolve(&config).unwrap().max_output_tokens, 131_072);
    }
}

#[test]
fn automatic_request_output_budgets_scale_without_changing_model_capacity() {
    let mut config = provider("MiniMax-M4");
    config.profile = "minimax".into();
    let original = resolve(&config).unwrap().definition;
    for (context, capacity, expected) in [
        (16_000, 131_072, 2_000),
        (64_000, 131_072, 8_000),
        (200_000, 131_072, 16_384),
        (1_000_000, 131_072, 16_384),
        (200_000, 4_096, 4_096),
    ] {
        let mut definition = original.clone();
        definition.context_window = context;
        definition.max_output_tokens = capacity;
        config.model_definition = Some(definition);
        let resolved = resolve(&config).unwrap();
        assert_eq!(resolved.output_token_budget(), expected);
        assert_eq!(resolved.max_output_tokens, capacity);
        assert_eq!(resolved.context_window, context);
        for (kind, pointer) in [
            (AiProviderKind::OpenAi, "/max_output_tokens"),
            (AiProviderKind::OpenAiCompatible, "/max_tokens"),
            (AiProviderKind::AnthropicMessages, "/max_tokens"),
            (AiProviderKind::Ollama, "/options/num_predict"),
        ] {
            let mut body = json!({});
            apply_output_token_limit(&mut body, kind, resolved.output_token_budget());
            assert_eq!(body.pointer(pointer).unwrap(), expected);
        }
    }
}

#[test]
fn minimax_capacity_override_must_leave_a_usable_input_budget() {
    let mut config = provider("MiniMax-M4");
    config.profile = "minimax".into();
    let mut definition = resolve(&config).unwrap().definition;
    definition.context_window = 128_000;
    let request = super::types::ModelRequest {
        request_id: "minimax-input-budget".into(),
        surface_generation: 0,
        system_prompt: include_str!("../../../AGENTS.md").into(),
        messages: vec![],
        tools: vec![],
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    for output in [128_000, 121_600, 121_599] {
        definition.max_output_tokens = output;
        definition.request_output_tokens = Some(output);
        config.model_definition = Some(definition.clone());
        // Capability resolution stays available so saved settings remain editable.
        assert_eq!(resolve(&config).unwrap().max_output_tokens, output);
        assert!(
            crate::agent_runtime::estimate_model_surface_budget(&config, &request)
                .unwrap_err()
                .starts_with("INVALID_MODEL_TOKEN_BUDGET:")
        );
    }
    definition.max_output_tokens = 8_192;
    definition.request_output_tokens = None;
    config.model_definition = Some(definition);
    let model = resolve(&config).unwrap();
    assert_eq!(
        model_input_token_budget(model.context_window, model.max_output_tokens).unwrap(),
        (6_400, 113_408)
    );
}

#[test]
fn smaller_context_requires_a_fitting_request_budget_without_changing_model_capacity() {
    let mut config = provider("MiniMax-M4");
    config.profile = "minimax".into();
    let mut definition = resolve(&config).unwrap().definition;
    definition.context_window = 64_000;
    let request = super::types::ModelRequest {
        request_id: "smaller-context-review".into(),
        surface_generation: 0,
        system_prompt: include_str!("../../../AGENTS.md").into(),
        messages: vec![],
        tools: vec![],
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    for output in [Some(131_072), Some(60_800)] {
        definition.request_output_tokens = output;
        config.model_definition = Some(definition.clone());
        assert_eq!(resolve(&config).unwrap().max_output_tokens, 131_072);
        assert!(
            crate::agent_runtime::estimate_model_surface_budget(&config, &request)
                .unwrap_err()
                .starts_with("INVALID_MODEL_TOKEN_BUDGET:")
        );
    }
    definition.request_output_tokens = Some(8_192);
    config.model_definition = Some(definition.clone());
    let budget = crate::agent_runtime::estimate_model_surface_budget(&config, &request).unwrap();
    assert!(budget.fits_hard_limit());
    assert_eq!(budget.usable_input_tokens, 52_608);
    let saved = serde_json::to_vec(&definition).unwrap();
    let restored: ModelDefinition = serde_json::from_slice(&saved).unwrap();
    assert_eq!(restored.context_window, 64_000);
    assert_eq!(restored.max_output_tokens, 131_072);
    assert_eq!(restored.output_token_budget(), 8_192);
}

#[test]
fn unknown_model_template_is_conservative_and_immediately_resolvable() {
    let mut p = provider("deepseek-preview");
    let definition = declaration_template(&p).unwrap();
    assert_eq!(definition.context_window, DEFAULT_CONTEXT_WINDOW);
    assert_eq!(definition.max_output_tokens, DEFAULT_MAX_OUTPUT_TOKENS);
    assert_eq!(definition.tool_calling, Support::Unknown);
    assert_eq!(definition.text_input, Support::Supported);
    assert_eq!(definition.image_input, Support::Unsupported);
    assert!(definition.reasoning.is_empty());

    p.model_definition = Some(definition);
    assert_eq!(resolve(&p).unwrap().source, "userDeclaration");
}

#[test]
fn deepseek_retired_names_are_not_routable_or_discoverable() {
    let mut p = provider("deepseek-v4-flash");
    p.profile = "deepseek".into();
    assert!(resolve(&p).unwrap_err().contains("UNKNOWN_MODEL"));

    p.model = "deepseek-v4-flash-vision-exp".into();
    assert!(resolve(&p).unwrap_err().contains("UNKNOWN_MODEL"));
    assert!(!preset_models("deepseek", p.kind)
        .unwrap()
        .contains_key("deepseek-v4-flash"));
}

#[test]
fn calibrated_2026_12_flagship_and_volcengine_models_resolve_expected_contracts() {
    for (profile, kind, model, min_context, min_output, image_input, expected_efforts) in [
        (
            "anthropic",
            AiProviderKind::AnthropicMessages,
            "claude-sonnet-5-5",
            1_000_000,
            128_000,
            Support::Supported,
            vec!["low", "medium", "high", "xhigh", "max"],
        ),
        (
            "openai",
            AiProviderKind::OpenAi,
            "gpt-6.2-sol",
            1_050_000,
            128_000,
            Support::Supported,
            vec!["none", "low", "medium", "high", "xhigh", "max"],
        ),
        (
            "minimax",
            AiProviderKind::OpenAiCompatible,
            "MiniMax-M4",
            1_000_000,
            131_072,
            Support::Supported,
            vec!["low", "medium", "high", "xhigh", "max"],
        ),
        (
            "kimi",
            AiProviderKind::OpenAiCompatible,
            "k3.1-pro",
            1_048_576,
            131_072,
            Support::Supported,
            vec!["low", "high", "max"],
        ),
        (
            "qwen",
            AiProviderKind::OpenAiCompatible,
            "qwen4-max",
            1_000_000,
            131_072,
            Support::Supported,
            vec!["off", "low", "high", "xhigh"],
        ),
        (
            "glm",
            AiProviderKind::OpenAiCompatible,
            "glm-5.4",
            1_000_000,
            128_000,
            Support::Supported,
            vec!["low", "high", "max"],
        ),
        (
            "volcengine",
            AiProviderKind::OpenAiCompatible,
            "doubao-seed-2-2-turbo-261215",
            262_144,
            32_768,
            Support::Supported,
            vec!["off", "on"],
        ),
        (
            "ollama",
            AiProviderKind::Ollama,
            "qwen3.8",
            131_072,
            16_384,
            Support::Supported,
            vec!["off", "on"],
        ),
    ] {
        let mut p = provider(model);
        p.profile = profile.into();
        p.kind = kind;
        let resolved = resolve(&p).unwrap();
        assert_eq!(resolved.context_window, min_context, "{profile}/{model}");
        assert_eq!(resolved.max_output_tokens, min_output, "{profile}/{model}");
        assert_eq!(resolved.image_input, image_input, "{profile}/{model}");
        let efforts: Vec<_> = resolved.reasoning.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(efforts, expected_efforts, "{profile}/{model}");
    }

    let mut volc = provider("doubao-seed-2-2-turbo-261215");
    volc.profile = "volcengine".into();
    for (base_url, expected_endpoint) in [
        (
            "https://ark.cn-beijing.volces.com/api/v3",
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
        ),
        (
            "https://ark.cn-beijing.volces.com/api/coding/v3",
            "https://ark.cn-beijing.volces.com/api/coding/v3/chat/completions",
        ),
        (
            "https://ark.cn-beijing.volces.com",
            "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
        ),
    ] {
        volc.base_url = base_url.into();
        let resolved = resolve(&volc).unwrap();
        assert_eq!(resolved.endpoint.as_str(), expected_endpoint);
    }
}

#[test]
fn runtime_catalog_override_input_merges_and_validates_cleanly() {
    let base = CatalogOverridesDocument::default();
    let updated = apply_override_input_to_doc(
        &base,
        CatalogOverrideApplyInput {
            profile: "volcengine".into(),
            default_model: Some("doubao-seed-2-3-pro".into()),
            models: vec![CatalogOverrideModelInput {
                id: "doubao-seed-2-3-pro".into(),
                display_name: Some("Doubao Seed 2.3 Pro".into()),
                context_window: Some(524_288),
                max_output_tokens: Some(65_536),
                request_output_tokens: Some(32_768),
                tool_calling: Some(Support::Supported),
                image_input: Some(Support::Supported),
            }],
        },
    )
    .expect("valid catalog override");
    validate_overrides(&updated).expect("validated override doc");
    let preset = updated.presets.get("volcengine").unwrap();
    assert_eq!(preset.default_model.as_deref(), Some("doubao-seed-2-3-pro"));
    let model = preset.models.get("doubao-seed-2-3-pro").unwrap();
    assert_eq!(model.context_window, 524_288);
    assert_eq!(model.max_output_tokens, 65_536);
    assert_eq!(model.request_output_tokens, Some(32_768));
    assert!(model.vision.is_some());

    // Sparse patch for an existing built-in model inherits maxOutputTokens and vision.
    let sparse = apply_override_input_to_doc(
        &base,
        CatalogOverrideApplyInput {
            profile: "minimax".into(),
            default_model: None,
            models: vec![CatalogOverrideModelInput {
                id: "MiniMax-M4".into(),
                display_name: None,
                context_window: Some(1_048_576),
                max_output_tokens: None,
                request_output_tokens: Some(32_768),
                tool_calling: None,
                image_input: None,
            }],
        },
    )
    .expect("sparse patch for built-in model");
    let minimax_m4 = &sparse.presets["minimax"].models["MiniMax-M4"];
    assert_eq!(minimax_m4.context_window, 1_048_576);
    assert_eq!(
        minimax_m4.max_output_tokens,
        bundled_model_definition("minimax", "MiniMax-M4")
            .unwrap()
            .max_output_tokens
    );
    assert_eq!(minimax_m4.request_output_tokens, Some(32_768));

    let bad = apply_override_input_to_doc(
        &base,
        CatalogOverrideApplyInput {
            profile: "openrouter".into(),
            default_model: Some("foo/bar".into()),
            models: vec![],
        },
    )
    .unwrap_err();
    assert!(bad.contains("UNSUPPORTED_OPTION"));

    // MiniMax vision override enforces the provider's 10 MiB image limit.
    let minimax = apply_override_input_to_doc(
        &base,
        CatalogOverrideApplyInput {
            profile: "minimax".into(),
            default_model: None,
            models: vec![CatalogOverrideModelInput {
                id: "MiniMax-M4.1-Vision".into(),
                display_name: None,
                context_window: Some(262_144),
                max_output_tokens: Some(32_768),
                request_output_tokens: None,
                tool_calling: Some(Support::Supported),
                image_input: Some(Support::Supported),
            }],
        },
    )
    .expect("valid minimax vision override");
    let minimax_vision = minimax.presets["minimax"].models["MiniMax-M4.1-Vision"]
        .vision
        .as_ref()
        .unwrap();
    assert_eq!(minimax_vision.max_request_image_bytes, 10 * 1024 * 1024);

    // Calibrating an existing vision model below 4096 tokens clamps reservedTokensPerImage.
    let clamped = apply_override_input_to_doc(
        &base,
        CatalogOverrideApplyInput {
            profile: "volcengine".into(),
            default_model: None,
            models: vec![CatalogOverrideModelInput {
                id: "doubao-seed-2-2-turbo-261215".into(),
                display_name: None,
                context_window: Some(2048),
                max_output_tokens: Some(1024),
                request_output_tokens: None,
                tool_calling: None,
                image_input: None,
            }],
        },
    )
    .expect("clamped vision budget should validate");
    assert_eq!(
        clamped.presets["volcengine"].models["doubao-seed-2-2-turbo-261215"]
            .vision
            .as_ref()
            .unwrap()
            .reserved_tokens_per_image,
        2048
    );

    // maxOutputTokens > contextWindow must be rejected directly by catalog layer.
    let invalid_budget = apply_override_input_to_doc(
        &base,
        CatalogOverrideApplyInput {
            profile: "openai".into(),
            default_model: None,
            models: vec![CatalogOverrideModelInput {
                id: "gpt-6.2-sol".into(),
                display_name: None,
                context_window: Some(8192),
                max_output_tokens: Some(16384),
                request_output_tokens: None,
                tool_calling: None,
                image_input: None,
            }],
        },
    )
    .unwrap_err();
    assert!(invalid_budget.contains("maxOutputTokens"));
}

#[test]
fn models_config_file_migrates_legacy_db_syncs_schema_and_fails_safe_on_bad_json() {
    let _guard = RUNTIME_OVERRIDES_TEST_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let layout = crate::storage_layout::StorageLayout::new(dir.path());
    let db = crate::db::Database::open(&dir.path().join("db.sqlite")).unwrap();

    // Seed legacy SQLite override document before hydrating with StorageLayout.
    // Use a test-only model ID so parallel catalog resolution tests never observe mutated bundled models.
    let legacy = apply_override_input_to_doc(
        &CatalogOverridesDocument::default(),
        CatalogOverrideApplyInput {
            profile: "minimax".into(),
            default_model: None,
            models: vec![CatalogOverrideModelInput {
                id: "MiniMax-M4-Migration-Test".into(),
                display_name: None,
                context_window: Some(1_048_576),
                max_output_tokens: Some(131_072),
                request_output_tokens: None,
                tool_calling: None,
                image_input: None,
            }],
        },
    )
    .unwrap();
    db.save_preferences(&[(
        CATALOG_OVERRIDES_KEY.into(),
        serde_json::to_string(&legacy).unwrap(),
    )])
    .unwrap();

    hydrate_runtime_overrides(Some(&layout), &db);
    assert!(layout.models_schema_path().exists());
    assert!(layout.models_config_path().exists());
    let migrated_raw = std::fs::read_to_string(layout.models_config_path()).unwrap();
    assert!(migrated_raw.contains("\"$schema\": \"./cache/models.schema.json\""));
    assert!(migrated_raw.contains("1048576"));
    // Sparse file should NOT embed protocol compat boilerplate.
    assert!(!migrated_raw.contains("reasoningEncoding"));
    let snap = catalog_defaults_snapshot();
    assert!(snap.has_overrides);
    assert_eq!(snap.override_model_count, 1);
    assert!(snap.load_error.is_none());

    // Writing invalid JSON on disk should preserve previous active overrides on reload and report error.
    std::fs::write(layout.models_config_path(), "{ invalid json").unwrap();
    let err = preview_reload_from_disk().unwrap_err();
    let err_snap = record_reload_error(err).unwrap();
    assert!(err_snap.load_error.is_some());
    assert!(err_snap.has_overrides);

    // Resetting restores empty valid config file and clears error.
    let reset = reset_runtime_overrides(&db).unwrap();
    assert!(!reset.has_overrides);
    assert!(reset.load_error.is_none());
    let reset_raw = std::fs::read_to_string(layout.models_config_path()).unwrap();
    assert!(reset_raw.contains("\"presets\": {}"));
    hydrate_runtime_overrides(None, &db);
}

#[test]
fn invalid_capacity_and_protocol_fail_while_string_reasoning_is_allowed() {
    let mut p = provider("custom");
    p.model_definition = Some(fixture_definition(p.kind, 32768));
    p.model_definition.as_mut().unwrap().max_output_tokens = 9_007_199_254_740_992;
    assert!(resolve(&p).is_err());
    p.model_definition.as_mut().unwrap().max_output_tokens = 16384;
    p.model_definition.as_mut().unwrap().compat.protocol = AiProviderKind::Ollama;
    assert!(resolve(&p).unwrap_err().contains("protocol"));
    p.model_definition.as_mut().unwrap().compat.protocol = p.kind;
    p.model_definition.as_mut().unwrap().reasoning[0].id = "ultra".into();
    assert_eq!(resolve(&p).unwrap().reasoning[0].id, "ultra");
    let mut raw = serde_json::to_value(fixture_definition(p.kind, 32768)).unwrap();
    raw["compat"]["arbitraryPatch"] = json!({"temperature": 42});
    assert!(serde_json::from_value::<ModelDefinition>(raw).is_err());
    assert!(serde_json::from_value::<AiProviderConfig>(json!({"id":"x","kind":"ollama","model":"qwen3","baseUrl":"http://localhost","requiresApiKey":false,"temperature":0})).is_err());
}

#[test]
fn budgets_use_exact_same_output_context_and_per_model_image_estimate() {
    let mut p = provider("qwen4-max");
    let mut definition = resolve(&p).unwrap().definition;
    definition.context_window = 128_000;
    definition.max_output_tokens = 64000;
    definition.request_output_tokens = Some(64000);
    definition
        .vision
        .as_mut()
        .unwrap()
        .reserved_tokens_per_image = 1234;
    p.model_definition = Some(definition);
    let request = super::types::ModelRequest {
        request_id: "budget".into(),
        surface_generation: 0,
        system_prompt: String::new(),
        tools: vec![],
        messages: vec![super::types::ModelMessage::UserImages {
            content: String::new(),
            images: vec![crate::agent_runtime::images::ImageRef {
                version: 1,
                sha256: "a".repeat(64),
                media_type: "image/png".into(),
                bytes: 1,
                width: 1,
                height: 1,
                name: "x.png".into(),
            }],
            data_urls: vec![],
        }],
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    let budget = crate::agent_runtime::estimate_model_surface_budget(&p, &request).unwrap();
    assert_eq!(budget.context_window, 128000);
    assert_eq!(budget.output_reserve_tokens, 64000);
    assert!(budget.message_tokens >= 1234 && budget.message_tokens < 1500);
}

#[tokio::test]
async fn unsupported_tool_capability_is_rejected_before_connecting() {
    use super::adapter::ModelAdapterFactory;
    let mut p = provider("private");
    p.base_url = "http://127.0.0.1:1".into(); // No server; a transport error would prove late rejection.
    p.model_definition = Some(fixture_definition(p.kind, 32768));
    p.model_definition.as_mut().unwrap().tool_calling = Support::Unsupported;
    let adapter = super::registry::HttpModelAdapterFactory
        .create(p, None)
        .unwrap();
    struct Sink;
    impl super::adapter::ModelStreamSink for Sink {
        fn emit(
            &self,
            _: super::types::StreamDelta,
        ) -> Result<(), super::errors::NormalizedModelError> {
            panic!("no stream before validation");
        }
    }
    let request = super::types::ModelRequest {
        request_id: "unsupported".into(),
        surface_generation: 0,
        system_prompt: String::new(),
        messages: vec![],
        tools: crate::agent_runtime::default_model_tools(),
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    let error = adapter
        .stream(
            request,
            tokio_util::sync::CancellationToken::new(),
            std::sync::Arc::new(Sink),
        )
        .await
        .unwrap_err();
    assert_eq!(
        error.kind,
        super::errors::NormalizedModelErrorKind::Terminal
    );
    assert!(error.message.contains("tool calling"));
    assert_eq!(error.code.as_deref(), Some("UNSUPPORTED_OPTION"));
}

#[test]
fn unknown_tool_capability_passes_transport_validation() {
    use super::adapter::ModelAdapterFactory;
    crate::ensure_rustls_provider();
    let mut p = provider("private");
    p.model_definition = Some(declaration_template(&p).unwrap());
    let config = super::transport::HttpConfig {
        client: reqwest::Client::new(),
        provider: p.clone(),
        api_key: None,
        timeouts: Default::default(),
        limiter: None,
    };
    let request = super::types::ModelRequest {
        request_id: "unknown-tools".into(),
        surface_generation: 0,
        system_prompt: String::new(),
        messages: vec![],
        tools: crate::agent_runtime::default_model_tools(),
        tool_choice: Default::default(),
        prompt_cache_key: None,
        ephemeral_tail_messages: 0,
    };
    assert!(!request.tools.is_empty());
    assert_eq!(
        config.validate(&request).unwrap().tool_calling,
        Support::Unknown
    );
    let prepared = super::runtime::PreparedModel {
        adapter: super::registry::HttpModelAdapterFactory
            .create(p.clone(), None)
            .unwrap(),
        route: super::routes::ProviderRoute {
            id: p.id.clone(),
            revision: 1,
            display_name: "Custom model".into(),
            adapter_id: "chat-completions".into(),
            base_url: p.base_url.clone(),
            auth: super::routes::RouteAuth::None,
            replay_domain_id: "custom".into(),
            preset_id: p.profile.clone(),
            models: Some(std::collections::BTreeMap::from([(
                p.model.clone(),
                p.model_definition.clone().unwrap(),
            )])),
            model_overrides: None,
            defaults: None,
            fallback_selection: None,
            retry_policy: Default::default(),
            timeouts: Default::default(),
        },
        provider: p,
        images: None,
    };
    assert!(prepared
        .prepare_request(request, "step", &tokio_util::sync::CancellationToken::new())
        .is_ok());
}
