/**
 * Unit tests for shared type schemas (Zod validation) and utility functions.
 * Tests the domain model schemas and model/backend resolution.
 */
import { test, expect } from "@playwright/test";
import {
  EmailSchema,
  AnalysisResultSchema,
  DraftResultSchema,
  ConfigSchema,
  ModelConfigSchema,
  EAConfigSchema,
  CliToolConfigSchema,
  resolveModelId,
  parseCodexModel,
  agentRuntimeForProvider,
  ClassifierConfigSchema,
  OPENROUTER_TIER_MODELS,
  DEFAULT_MODEL_CONFIG,
  DEFAULT_ANALYSIS_PROMPT,
  DEFAULT_DRAFT_PROMPT,
  type ModelTier,
} from "../../src/shared/types";

// ============================================================
// EmailSchema validation
// ============================================================

test.describe("EmailSchema", () => {
  test("validates a complete email", () => {
    const email = {
      id: "msg-001",
      threadId: "thread-001",
      subject: "Test Subject",
      from: "sender@example.com",
      to: "recipient@example.com",
      date: "2025-01-06T15:45:00Z",
      body: "<div>Hello</div>",
    };
    const result = EmailSchema.safeParse(email);
    expect(result.success).toBe(true);
  });

  test("validates email with optional fields", () => {
    const email = {
      id: "msg-002",
      threadId: "thread-002",
      subject: "With optionals",
      from: "sender@example.com",
      to: "recipient@example.com",
      date: "2025-01-06T15:45:00Z",
      body: "plain text body",
      cc: "cc@example.com",
      bcc: "bcc@example.com",
      snippet: "plain text body",
      labelIds: ["INBOX", "UNREAD"],
      attachments: [{ id: "att-1", filename: "doc.pdf", mimeType: "application/pdf", size: 1024 }],
      messageIdHeader: "<msg-002@mail.gmail.com>",
    };
    const result = EmailSchema.safeParse(email);
    expect(result.success).toBe(true);
  });

  test("rejects email missing required fields", () => {
    const email = {
      id: "msg-003",
      // missing threadId, subject, from, to, date, body
    };
    const result = EmailSchema.safeParse(email);
    expect(result.success).toBe(false);
  });

  test("rejects email with wrong type for id", () => {
    const email = {
      id: 123, // should be string
      threadId: "thread-001",
      subject: "Test",
      from: "a@b.com",
      to: "c@d.com",
      date: "2025-01-06",
      body: "hi",
    };
    const result = EmailSchema.safeParse(email);
    expect(result.success).toBe(false);
  });
});

// ============================================================
// AnalysisResultSchema validation
// ============================================================

test.describe("AnalysisResultSchema", () => {
  test("validates needs_reply=true with reason", () => {
    const result = AnalysisResultSchema.safeParse({
      needs_reply: true,
      reason: "Direct question",
    });
    expect(result.success).toBe(true);
  });

  test("validates needs_reply=false with reason", () => {
    const result = AnalysisResultSchema.safeParse({
      needs_reply: false,
      reason: "Newsletter",
    });
    expect(result.success).toBe(true);
  });

  test("strips legacy priority field for backwards compat", () => {
    // Issue #143: priority is no longer part of the schema. Zod v3 strips
    // unknown keys by default for z.object(), so legacy callers that still
    // send "priority" won't break — the field is silently dropped.
    const result = AnalysisResultSchema.safeParse({
      needs_reply: true,
      reason: "Direct question",
      priority: "high",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ needs_reply: true, reason: "Direct question" });
    }
  });

  test("rejects missing needs_reply", () => {
    const result = AnalysisResultSchema.safeParse({
      reason: "test",
    });
    expect(result.success).toBe(false);
  });
});

// ============================================================
// DraftResultSchema validation
// ============================================================

test.describe("DraftResultSchema", () => {
  test("validates successful draft", () => {
    const result = DraftResultSchema.safeParse({
      emailId: "msg-001",
      threadId: "thread-001",
      subject: "Re: Test",
      draftBody: "Thanks for your email.",
      draftId: "draft-001",
      created: true,
    });
    expect(result.success).toBe(true);
  });

  test("validates failed draft with error", () => {
    const result = DraftResultSchema.safeParse({
      emailId: "msg-001",
      threadId: "thread-001",
      subject: "Re: Test",
      draftBody: "draft body",
      created: false,
      error: "API error",
    });
    expect(result.success).toBe(true);
  });
});

// ============================================================
// ModelConfig and resolveModelId
// ============================================================

test.describe("ModelConfig", () => {
  test("validates default model config", () => {
    const result = ModelConfigSchema.safeParse(DEFAULT_MODEL_CONFIG);
    expect(result.success).toBe(true);
  });

  test("applies defaults for missing fields", () => {
    const result = ModelConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.analysis).toBe("sonnet");
      expect(result.data.senderLookup).toBe("haiku");
      expect(result.data.agentChat).toBe("opus");
    }
  });

  test("rejects invalid tier", () => {
    const result = ModelConfigSchema.safeParse({
      analysis: "gpt-4", // not a valid tier
    });
    expect(result.success).toBe(false);
  });
});

test.describe("resolveModelId", () => {
  test("OpenRouter resolves tiers to OpenRouter slugs", () => {
    const tiers: ModelTier[] = ["haiku", "sonnet", "opus"];
    for (const tier of tiers) {
      expect(resolveModelId("openrouter", tier)).toBe(OPENROUTER_TIER_MODELS[tier]);
      expect(resolveModelId("openrouter", tier)).toMatch(/^[a-z-]+\/[a-z0-9.-]+$/);
    }
  });

  test("OpenRouter per-feature override wins over the tier", () => {
    expect(resolveModelId("openrouter", "haiku", "google/gemini-3.5-flash")).toBe(
      "google/gemini-3.5-flash",
    );
    // Empty override falls back to the tier
    expect(resolveModelId("openrouter", "haiku", "")).toBe(OPENROUTER_TIER_MODELS.haiku);
  });

  test("Claude subscription uses tier aliases and ignores OpenRouter overrides", () => {
    expect(resolveModelId("claude-subscription", "opus", "google/gemini-3.5-flash")).toBe("opus");
  });

  test("Codex subscription encodes reasoning effort, round-tripping through parseCodexModel", () => {
    expect(parseCodexModel(resolveModelId("codex-subscription", "haiku"))).toEqual({
      effort: "low",
    });
    expect(parseCodexModel(resolveModelId("codex-subscription", "opus"))).toEqual({
      effort: "high",
    });
    expect(() => parseCodexModel("anthropic/claude-sonnet-5")).toThrow();
  });

  test("only Codex runs on the Codex agent runtime", () => {
    expect(agentRuntimeForProvider("codex-subscription")).toBe("codex");
    expect(agentRuntimeForProvider("claude-subscription")).toBe("claude");
    expect(agentRuntimeForProvider("openrouter")).toBe("claude");
  });
});

test.describe("ClassifierConfigSchema", () => {
  test("defaults to Jev with a symmetric unsure band", () => {
    const cfg = ClassifierConfigSchema.parse({});
    expect(cfg.engine).toBe("jev");
    expect(cfg.jevModel).toBe("typesafe/jev-1.13");
    expect(cfg.yesThreshold).toBeGreaterThan(0.5);
    expect(cfg.noThreshold).toBeLessThan(0.5);
  });

  test("rejects thresholds on the wrong side of 0.5", () => {
    expect(ClassifierConfigSchema.safeParse({ yesThreshold: 0.4 }).success).toBe(false);
    expect(ClassifierConfigSchema.safeParse({ noThreshold: 0.6 }).success).toBe(false);
  });
});

// ============================================================
// EAConfig validation
// ============================================================

test.describe("EAConfigSchema", () => {
  test("validates enabled EA config", () => {
    const result = EAConfigSchema.safeParse({
      enabled: true,
      name: "Jane Doe",
      email: "jane@example.com",
    });
    expect(result.success).toBe(true);
  });

  test("validates disabled EA config", () => {
    const result = EAConfigSchema.safeParse({
      enabled: false,
    });
    expect(result.success).toBe(true);
  });
});

// ============================================================
// ConfigSchema validation
// ============================================================

test.describe("ConfigSchema", () => {
  test("validates empty config (all defaults)", () => {
    const result = ConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.maxEmails).toBe(50);
      expect(result.data.dryRun).toBe(false);
      expect(result.data.theme).toBe("system");
      expect(result.data.undoSendDelay).toBe(5);
      expect(result.data.inboxDensity).toBe("compact");
    }
  });

  test("validates full config", () => {
    const result = ConfigSchema.safeParse({
      maxEmails: 100,
      model: "claude-sonnet-4-20250514",
      dryRun: true,
      openrouterApiKey: "sk-or-test-key",
      featureProviders: { analysis: "openrouter", drafts: "claude-subscription" },
      theme: "dark",
      undoSendDelay: 10,
      inboxDensity: "default",
      enableSenderLookup: false,
      modelConfig: {
        analysis: "haiku",
        drafts: "opus",
      },
    });
    expect(result.success).toBe(true);
  });

  test("rejects a removed backend in featureProviders", () => {
    const result = ConfigSchema.safeParse({ featureProviders: { analysis: "ollama-cloud" } });
    expect(result.success).toBe(false);
  });

  test("rejects invalid theme", () => {
    const result = ConfigSchema.safeParse({
      theme: "midnight", // not a valid enum
    });
    expect(result.success).toBe(false);
  });

  test("rejects undoSendDelay out of range", () => {
    const result = ConfigSchema.safeParse({
      undoSendDelay: 60, // max is 30
    });
    expect(result.success).toBe(false);
  });

  test("rejects negative undoSendDelay", () => {
    const result = ConfigSchema.safeParse({
      undoSendDelay: -1,
    });
    expect(result.success).toBe(false);
  });
});

// ============================================================
// CliToolConfigSchema validation
// ============================================================

test.describe("CliToolConfigSchema", () => {
  test("validates a tool with command and instructions", () => {
    const result = CliToolConfigSchema.safeParse({
      command: "curl",
      instructions: "Use to fetch URLs",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.command).toBe("curl");
      expect(result.data.instructions).toBe("Use to fetch URLs");
    }
  });

  test("validates a tool with command only (instructions defaults to empty)", () => {
    const result = CliToolConfigSchema.safeParse({ command: "jq" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.command).toBe("jq");
      expect(result.data.instructions).toBe("");
    }
  });

  test("rejects empty command string", () => {
    const result = CliToolConfigSchema.safeParse({ command: "" });
    expect(result.success).toBe(false);
  });

  test("rejects missing command", () => {
    const result = CliToolConfigSchema.safeParse({ instructions: "some text" });
    expect(result.success).toBe(false);
  });
});

// ============================================================
// ConfigSchema — cliTools field
// ============================================================

test.describe("ConfigSchema cliTools", () => {
  test("validates config with cliTools array", () => {
    const result = ConfigSchema.safeParse({
      cliTools: [
        { command: "curl", instructions: "Fetch URLs" },
        { command: "jq", instructions: "" },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cliTools).toHaveLength(2);
      expect(result.data.cliTools![0].command).toBe("curl");
    }
  });

  test("validates config without cliTools (optional)", () => {
    const result = ConfigSchema.safeParse({});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cliTools).toBeUndefined();
    }
  });

  test("validates config with empty cliTools array", () => {
    const result = ConfigSchema.safeParse({ cliTools: [] });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.cliTools).toHaveLength(0);
    }
  });

  test("rejects cliTools with invalid tool entry", () => {
    const result = ConfigSchema.safeParse({
      cliTools: [{ command: "" }], // empty command violates min(1)
    });
    expect(result.success).toBe(false);
  });
});

// ============================================================
// Default prompts exist and are non-empty
// ============================================================

test.describe("default prompts", () => {
  test("DEFAULT_ANALYSIS_PROMPT is non-empty", () => {
    expect(DEFAULT_ANALYSIS_PROMPT.length).toBeGreaterThan(50);
  });

  test("DEFAULT_DRAFT_PROMPT is non-empty", () => {
    expect(DEFAULT_DRAFT_PROMPT.length).toBeGreaterThan(50);
  });
});
