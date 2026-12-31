import { describe, expect, it } from "vitest";

import { PRESET_PROVIDERS, type Provider } from "../../../shared/config-types";
import {
  compileDshModelExecutionProfile,
  dshProviderCredentialRef,
  type DshProfileCompilerError,
} from "./profile-compiler";

function preset(id: string): Provider {
  const provider = PRESET_PROVIDERS.find((candidate) => candidate.id === id);
  if (!provider) throw new Error(`Missing Provider fixture ${id}`);
  return structuredClone(provider);
}

describe("DSH ModelExecutionProfile compiler", () => {
  it("uses each Token Dance model's supported transport without changing the saved Provider", () => {
    const provider = preset("tokendance");
    const saved = JSON.stringify(provider);
    for (const [modelId, api, baseUrl] of [
      ["deepseek-v4-pro-0813", "anthropic-messages", "https://tokendance.space/gateway"],
      ["qwen3.8-max-0902", "openai-responses", "https://tokendance.space/gateway/v1"],
      ["kimi-k3", "openai-completions", "https://tokendance.space/gateway/v1"],
    ] as const) {
      expect(compileDshModelExecutionProfile({ provider, modelId })).toMatchObject({ api, modelId, baseUrl });
    }
    expect(JSON.stringify(provider)).toBe(saved);
    expect(() => compileDshModelExecutionProfile({ provider, modelId: "missing-protocol" })).toThrow("no known supported conversation protocol");
  });

  it("compiles every configured model on the official DeepSeek native route", () => {
    for (const modelId of ["deepseek-v4-pro", "deepseek-flash"]) {
      const profile = compileDshModelExecutionProfile({
        provider: preset("deepseek"),
        modelId,
      });
      expect(profile).toMatchObject({
        providerRouteId: "deepseek-official",
        api: "anthropic-messages",
        provider: "deepseek",
        modelId,
        baseUrl: "https://api.deepseek.com/anthropic",
        credentialRef: "MYAGENTS_PROVIDER_DEEPSEEK_API_KEY",
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        inputModalities: modelId === "deepseek-flash" ? ["text", "image"] : ["text"],
        reasoning: true,
        effort: "high",
      });
      expect(profile.revision).toMatch(/^myagents-dsh-profile-v1:[a-f0-9]{64}$/);
      expect(profile).not.toHaveProperty("compatibility");
      if (modelId === "deepseek-flash") {
        expect(profile.systemPromptUpdate).toBe("in-history");
        expect(profile.toolUpdate).toBe("addition-only");
      } else {
        expect(profile).not.toHaveProperty("systemPromptUpdate");
        expect(profile).not.toHaveProperty("toolUpdate");
      }
      expect(Object.isFrozen(profile)).toBe(true);
    }
  });

  it("declares in-history only for an explicitly selected official deepseek-flash model", () => {
    const provider = preset("deepseek");
    provider.models = [{ model: "deepseek-flash", modelName: "Flash", modelSeries: "deepseek", inputModalities: ["text"] }];
    const before = JSON.stringify(provider);
    expect(compileDshModelExecutionProfile({ provider, modelId: "deepseek-flash" }))
      .toMatchObject({ modelId: "deepseek-flash", systemPromptUpdate: "in-history", inputModalities: ["text"] });
    expect(JSON.stringify(provider)).toBe(before);
    provider.config.baseUrl = "https://gateway.example.test/anthropic";
    expect(compileDshModelExecutionProfile({ provider, modelId: "deepseek-flash" }))
      .not.toHaveProperty("systemPromptUpdate");
    provider.models.push({ model: "unknown-model", modelName: "Unknown", modelSeries: "deepseek" });
    expect(compileDshModelExecutionProfile({ provider, modelId: "unknown-model" }))
      .toMatchObject({ modelId: "unknown-model", inputModalities: ["text"] });
  });

  it("compiles ordinary API Providers by their declared API family", () => {
    const anthropic = compileDshModelExecutionProfile({
      provider: preset("zhipu"),
      modelId: "glm-5.3",
    });
    expect(anthropic).toMatchObject({
      api: "anthropic-messages",
      providerRouteId: "myagents-zhipu-anthropic-messages",
      baseUrl: "https://open.bigmodel.cn/api/anthropic",
      compatibility: { version: 1, family: "anthropic-messages" },
    });

    const chat = compileDshModelExecutionProfile({
      provider: preset("zhipu-ai"),
      modelId: "glm-5.3",
    });
    expect(chat).toMatchObject({
      api: "openai-completions",
      providerRouteId: "myagents-zhipu-ai-openai-completions",
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      compatibility: { version: 1, family: "openai-completions" },
    });

    const responses = preset("zhipu-ai");
    responses.id = "custom-responses";
    responses.upstreamFormat = "responses";
    responses.config.baseUrl = "https://responses.example.test/v1/";
    const responseProfile = compileDshModelExecutionProfile({
      provider: responses,
      modelId: "glm-5.3",
    });
    expect(responseProfile).toMatchObject({
      api: "openai-responses",
      providerRouteId: "myagents-custom-responses-openai-responses",
      baseUrl: "https://responses.example.test/v1",
      compatibility: { version: 1, family: "openai-responses" },
    });
  });

  it("uses current Product endpoint and model capacity without a compatibility cell", () => {
    const provider = preset("moonshot");
    provider.id = "custom-moonshot";
    provider.config.baseUrl = "https://gateway.example.test/anthropic";
    provider.models = [{
      model: "future-model",
      modelName: "Future",
      modelSeries: "future",
    }];
    const profile = compileDshModelExecutionProfile({ provider, modelId: "future-model" });
    expect(profile).toMatchObject({
      provider: "custom-moonshot",
      modelId: "future-model",
      baseUrl: "https://gateway.example.test/anthropic",
      contextWindow: 200_000,
      maxTokens: 8_192,
      inputModalities: ["text"],
    });

    provider.models[0].contextLength = 300_000;
    provider.models[0].maxOutputTokens = 16_384;
    const changed = compileDshModelExecutionProfile({ provider, modelId: "future-model" });
    expect(changed).toMatchObject({ contextWindow: 300_000, maxTokens: 16_384 });
    expect(changed.revision).not.toBe(profile.revision);
  });

  it("maps supported OpenAI wire overrides instead of rejecting them", () => {
    const provider = preset("zhipu-ai");
    provider.maxOutputTokensParamName = "max_completion_tokens";
    const profile = compileDshModelExecutionProfile({ provider, modelId: "glm-5.3" });
    expect(profile.compatibility?.wireCompat).toEqual({
      maxTokensField: "max_completion_tokens",
    });
  });

  it("compiles Grok OAuth using OpenAI Responses", () => {
    expect(compileDshModelExecutionProfile({
      provider: preset("xai-sub"), modelId: "grok-4.5",
    })).toMatchObject({ api: "openai-responses", provider: "xai-sub" });
  });

  it("produces stable revisions without copying credential material", () => {
    const provider = preset("zhipu");
    provider.apiKey = "secret-canary-do-not-copy";
    const first = compileDshModelExecutionProfile({ provider, modelId: "glm-5.3" });
    const second = compileDshModelExecutionProfile({ provider, modelId: "glm-5.3" });
    expect(first.revision).toBe(second.revision);
    expect(JSON.stringify(first)).not.toContain("secret-canary-do-not-copy");
    expect(first.credentialRef).toBe(dshProviderCredentialRef("zhipu"));
  });

  it("rejects only invalid ownership, availability, endpoint, or capacity", () => {
    const subscription = preset("anthropic-sub");
    expect(() => compileDshModelExecutionProfile({
      provider: subscription,
      modelId: subscription.primaryModel,
    })).toThrowError(expect.objectContaining({
      code: "provider-execution-owner-unsupported",
    } satisfies Partial<DshProfileCompilerError>));
    expect(() => compileDshModelExecutionProfile({
      provider: preset("anthropic-api"), modelId: "claude-sonnet-5",
    })).toThrowError(expect.objectContaining({ code: "provider-execution-owner-unsupported" }));

    const unavailable = preset("zhipu");
    expect(() => compileDshModelExecutionProfile({
      provider: unavailable,
      modelId: "not-configured",
    })).toThrowError(expect.objectContaining({ code: "model-unavailable" }));

    const disabled = preset("zhipu");
    disabled.enabled = false;
    expect(() => compileDshModelExecutionProfile({
      provider: disabled,
      modelId: disabled.primaryModel,
    })).toThrowError(expect.objectContaining({ code: "provider-disabled" }));

    const invalidEndpoint = preset("zhipu-ai");
    invalidEndpoint.config.baseUrl = "not-a-url";
    expect(() => compileDshModelExecutionProfile({
      provider: invalidEndpoint,
      modelId: invalidEndpoint.primaryModel,
    })).toThrowError(expect.objectContaining({ code: "provider-endpoint-invalid" }));

    const invalidCapacity = preset("zhipu-ai");
    invalidCapacity.models[0].contextLength = -1;
    expect(() => compileDshModelExecutionProfile({
      provider: invalidCapacity,
      modelId: invalidCapacity.models[0].model,
    })).toThrowError(expect.objectContaining({ code: "model-capabilities-invalid" }));
  });

  it("only opts custom Chat Completions into the selected wire effort", () => {
    const provider: Provider = {
      ...preset("deepseek"), isBuiltin: false, id: "custom-gateway", apiProtocol: "openai",
      config: { baseUrl: "https://gateway.example.test/v1" }, maxOutputTokensParamName: "max_tokens",
    };
    const modelId = provider.primaryModel;
    const compile = (reasoningEffort: "default" | "max" | "high" | "off") =>
      compileDshModelExecutionProfile({ provider, modelId, reasoningEffort });
    const baseline = compile("default");
    expect(baseline).toEqual(compileDshModelExecutionProfile({ provider, modelId }));
    expect(baseline.reasoningEffortMap).toBeUndefined();
    expect(baseline.compatibility?.wireCompat).toEqual({ maxTokensField: "max_tokens" });
    const max = compile("max");
    expect(max).toMatchObject({
      api: "openai-completions", reasoning: true, effort: "max", reasoningEffortMap: { max: "max" },
      compatibility: { wireCompat: { maxTokensField: "max_tokens", supportsReasoningEffort: true, thinkingFormat: "openai" } },
    });
    expect(max.revision).not.toBe(baseline.revision);
    expect(max.providerRouteId).toBe(baseline.providerRouteId);
    expect(max.compatibility?.wireCompat?.supportsDeveloperRole).toBe(false);
    expect(compile("high").providerRouteId).toBe(max.providerRouteId);
    expect(compile("off").reasoning).toBe(false);
    expect(compile("off").effort).toBeUndefined();
    provider.models = provider.models.map(model => ({
      ...model, supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
    }));
    expect(compile("max")).toEqual(compile("default"));
    expect(compile("high").effort).toBe("high");
    provider.upstreamFormat = "responses";
    expect(compile("high")).toEqual(compile("default"));
  });

  it("uses the model default when an optional reasoning effort is unsupported", () => {
    const high = compileDshModelExecutionProfile({
      provider: preset("deepseek"),
      modelId: "deepseek-v4-pro",
      reasoningEffort: "max",
    });
    expect(high).toMatchObject({ reasoning: true, effort: "max" });

    const fallback = compileDshModelExecutionProfile({
      provider: preset("zhipu-ai"),
      modelId: "glm-5.3",
      reasoningEffort: "high",
    });
    expect(fallback).toEqual(compileDshModelExecutionProfile({
      provider: preset("zhipu-ai"), modelId: "glm-5.3",
    }));
    expect(fallback.effort).toBeUndefined();
  });
});

describe('DSH explicit conversation updates', () => {
  it.each([
    ['anthropic:messages', 'anthropic-messages', 'in-history', 'supportsMidConvoToolChanges'],
    ['openai:chat-completions', 'openai-completions', 'addition-only', 'supportsMidConvoToolAdditions'],
    ['openai:responses', 'openai-responses', 'additional-tools', 'supportsAdditionalTools'],
    ['openai:responses', 'openai-responses', 'tool-search', 'supportsToolSearch'],
  ] as const)('maps only the selected %s model declaration using %s/%s', (protocol, family, tools, wireFlag) => {
    const provider = preset('tokendance');
    const model = provider.models[0];
    model.supportedProtocols = [protocol];
    model.conversationUpdates = { [protocol]: { systemPrompt: 'in-history', tools } };
    const original = JSON.stringify(provider);
    const profile = compileDshModelExecutionProfile({ provider, modelId: model.model });
    expect(profile.api).toBe(family);
    expect(profile.compatibility?.wireCompat).toMatchObject({ supportsMidConvoSystemMessages: true, [wireFlag]: true });
    const otherFlags = ['supportsMidConvoToolChanges', 'supportsMidConvoToolAdditions', 'supportsAdditionalTools', 'supportsToolSearch']
      .filter(flag => flag !== wireFlag);
    for (const flag of otherFlags) expect(profile.compatibility?.wireCompat).not.toHaveProperty(flag);
    expect(JSON.stringify(provider)).toBe(original);
    expect(Object.isFrozen(profile.compatibility?.wireCompat)).toBe(true);
    model.conversationUpdates = {};
    const undeclared = compileDshModelExecutionProfile({ provider, modelId: model.model });
    expect(undeclared.compatibility?.wireCompat ?? {}).not.toHaveProperty('supportsMidConvoSystemMessages');
    expect(undeclared.revision).not.toBe(profile.revision);
  });

  it('does not inherit another transport or another model capability', () => {
    const provider = preset('zhipu-ai');
    provider.models[0].conversationUpdates = { 'anthropic:messages': { systemPrompt: 'in-history', tools: 'in-history' } };
    const selected = provider.models[0].model;
    provider.models.push({ model: 'separate', modelName: 'Other', modelSeries: 'test',
      conversationUpdates: { 'openai:chat-completions': { systemPrompt: 'in-history', tools: 'addition-only' } } });
    expect(compileDshModelExecutionProfile({ provider, modelId: selected }).compatibility?.wireCompat ?? {})
      .not.toHaveProperty('supportsMidConvoSystemMessages');
  });

  it.each([
    { systemPrompt: 'in-history', tools: 'in-history' },
    { tools: 'addition-only' },
    { systemPrompt: 'prefix-only' },
    { systemPrompt: 'in-history', unknown: true },
  ])('rejects unsupported or incomplete chat declaration %j', declaration => {
    const provider = preset('zhipu-ai');
    provider.models[0].conversationUpdates = { 'openai:chat-completions': declaration } as never;
    expect(() => compileDshModelExecutionProfile({ provider, modelId: provider.models[0].model }))
      .toThrowError(expect.objectContaining({ code: 'model-capabilities-invalid' }));
  });
});
