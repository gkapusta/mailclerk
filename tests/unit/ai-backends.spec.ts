/**
 * Unit tests for the OpenRouter / subscription / Jev backend layer:
 *  - v4 config migration away from the removed backends
 *  - Jev's threshold decision and the analyzer's Jev → LLM escalation
 *  - prompt flattening for the CLI-backed subscription calls
 */
import { test, expect } from "@playwright/test";
import { migrateConfigToV4 } from "../../src/main/ipc/config-migrations";
import {
  decide,
  headerContainsAddress,
  _setJevClientForTesting,
  type JevSettings,
} from "../../src/main/services/jev-classifier";
import { EmailAnalyzer } from "../../src/main/services/email-analyzer";
import { _setClientForTesting, setOpenRouterApiKey } from "../../src/main/services/llm-service";
import { flattenMessages } from "../../src/main/services/subscription-llm";
import {
  MockAnthropic,
  getCapturedRequests,
  mockAnthropicResponse,
  resetAnthropicMock,
} from "../mocks/anthropic-api-mock";
import { ConfigSchema, type Config, type Email } from "../../src/shared/types";

const JEV: JevSettings = { model: "typesafe/jev-1.13", yesThreshold: 0.85, noThreshold: 0.15 };

test.describe("migrateConfigToV4", () => {
  test("drops removed backends and keeps valid routing", () => {
    // Shape of a config saved by upstream Exo.
    const legacy = {
      ...ConfigSchema.parse({}),
      anthropicApiKey: "sk-ant-x",
      ollamaCloud: { apiKey: "o", defaultModel: "glm-5.2:cloud" },
      hostler: { enabled: true, apiKey: "h", harness: "opencode" },
      backgroundAgentProvider: "hostler",
      featureProviders: { analysis: "ollama-cloud", drafts: "claude-subscription" },
      senderLookupProvider: "anthropic",
      configVersion: 3,
    } as unknown as Config;

    const migrated = migrateConfigToV4(legacy);

    expect(migrated).not.toHaveProperty("anthropicApiKey");
    expect(migrated).not.toHaveProperty("ollamaCloud");
    expect(migrated).not.toHaveProperty("hostler");
    expect(migrated).not.toHaveProperty("backgroundAgentProvider");
    expect(migrated.featureProviders).toEqual({ drafts: "claude-subscription" });
    expect(migrated.senderLookupProvider).toBe("llm");
    expect(migrated.configVersion).toBe(4);
    // The result is a valid config for this fork.
    expect(ConfigSchema.safeParse(migrated).success).toBe(true);
  });

  test("keeps Exa sender lookup", () => {
    const migrated = migrateConfigToV4({
      ...ConfigSchema.parse({}),
      senderLookupProvider: "exa",
      exaApiKey: "exa-1",
    });
    expect(migrated.senderLookupProvider).toBe("exa");
    expect(migrated.exaApiKey).toBe("exa-1");
  });
});

test.describe("Jev decision rule", () => {
  test("thresholds are inclusive and the middle band is unsure", () => {
    expect(decide(0.85, JEV, "m").outcome).toBe("yes");
    expect(decide(0.15, JEV, "m").outcome).toBe("no");
    expect(decide(0.5, JEV, "m").outcome).toBe("unsure");
    expect(decide(0.84, JEV, "m").outcome).toBe("unsure");
  });

  test("headerContainsAddress matches addresses, not substrings", () => {
    expect(headerContainsAddress('"Pat Doe" <Pat@Example.com>, bob@x.io', "pat@example.com")).toBe(
      true,
    );
    expect(headerContainsAddress("notpat@example.com", "pat@example.com")).toBe(false);
    expect(headerContainsAddress(undefined, "pat@example.com")).toBe(false);
  });
});

function makeEmail(overrides: Partial<Email> = {}): Email {
  return {
    id: "msg-1",
    threadId: "thread-1",
    from: "Alice <alice@example.com>",
    to: "user@example.com",
    subject: "Review",
    body: "Can you review this document by Friday?",
    date: "2026-09-24T10:00:00Z",
    ...overrides,
  };
}

/** Fake Jev returning a fixed p(yes); records the request it received. */
function fakeJev(p: number | Error) {
  const requests: unknown[] = [];
  const client = {
    systemOne: async (request: unknown) => {
      requests.push(request);
      if (p instanceof Error) throw p;
      return {
        model: "typesafe/jev-1.13-20260917",
        answers: { answer: { type: "noul", noul: p } },
        usage: { input_tokens: 300, output_tokens: 20, cost: 0.0000126 },
      };
    },
  };
  // The fake implements only systemOne's runtime contract, not its generic signature.
  _setJevClientForTesting(client as unknown as Parameters<typeof _setJevClientForTesting>[0]);
  return requests;
}

test.describe("EmailAnalyzer with Jev", () => {
  test.beforeEach(() => {
    resetAnthropicMock();
    _setClientForTesting(new MockAnthropic());
    setOpenRouterApiKey("sk-or-test");
  });

  test.afterEach(() => {
    _setJevClientForTesting(null);
    _setClientForTesting(null);
    setOpenRouterApiKey(undefined);
  });

  test("a confident Jev answer is final and skips the LLM", async () => {
    const requests = fakeJev(0.97);
    const analyzer = new EmailAnalyzer("anthropic/claude-sonnet-5", undefined, "openrouter", JEV);

    const result = await analyzer.analyze(makeEmail(), "user@example.com");

    expect(result.needs_reply).toBe(true);
    expect(result.reason).toContain("Jev");
    expect(getCapturedRequests()).toHaveLength(0);
    // Facts computed in code, not left to the model
    const state = (requests[0] as { state: Record<string, unknown> }).state;
    expect(state.sent_by_user).toBe(false);
    expect(state.user_only_cc).toBe(false);
  });

  test("an unsure Jev answer escalates to the LLM and says so", async () => {
    fakeJev(0.5);
    mockAnthropicResponse({ text: '{"needs_reply": true, "reason": "Asks for a review"}' });
    const analyzer = new EmailAnalyzer("anthropic/claude-sonnet-5", undefined, "openrouter", JEV);

    const result = await analyzer.analyze(makeEmail(), "user@example.com");

    expect(getCapturedRequests()).toHaveLength(1);
    expect(result.needs_reply).toBe(true);
    expect(result.reason).toBe("Asks for a review [Jev unsure: 50% needs reply]");
  });

  test("a Jev failure falls back to the LLM", async () => {
    fakeJev(new Error("529 overloaded"));
    mockAnthropicResponse({ text: '{"needs_reply": false, "reason": "Newsletter"}' });
    const analyzer = new EmailAnalyzer("anthropic/claude-sonnet-5", undefined, "openrouter", JEV);

    const result = await analyzer.analyze(makeEmail(), "user@example.com");

    expect(result).toEqual({ needs_reply: false, reason: "Newsletter [Jev unavailable]" });
  });

  test("marks messages the user sent", async () => {
    const requests = fakeJev(0.02);
    const analyzer = new EmailAnalyzer("anthropic/claude-sonnet-5", undefined, "openrouter", JEV);

    const result = await analyzer.analyze(
      makeEmail({ from: "Me <User@Example.com>", to: "alice@example.com" }),
      "user@example.com",
    );

    expect(result.needs_reply).toBe(false);
    const state = (requests[0] as { state: Record<string, unknown> }).state;
    expect(state.sent_by_user).toBe(true);
  });
});

test.describe("flattenMessages", () => {
  test("a single user message passes through unchanged", () => {
    expect(flattenMessages([{ role: "user", content: "Hello" }])).toBe("Hello");
  });

  test("multi-turn requests become a transcript ending on the user turn", () => {
    const prompt = flattenMessages([
      { role: "user", content: "Draft a reply" },
      { role: "assistant", content: [{ type: "text", text: "Here is a draft" }] },
      { role: "user", content: "Make it shorter" },
    ]);
    expect(prompt).toContain("<assistant_turn>\nHere is a draft\n</assistant_turn>");
    expect(prompt.trimEnd().endsWith("<user_turn>\nMake it shorter\n</user_turn>")).toBe(true);
  });
});
