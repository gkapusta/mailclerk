/**
 * Unit tests for llm-service — the central wrapper for one-shot LLM calls.
 * These exercise the OpenRouter path (Anthropic-compatible Messages API).
 *
 * Tests cover: happy path, retry logic, cost recording, timeout,
 * error recording, and query functions (getUsageStats, getCallHistory).
 *
 * Strategy: Use _setClientForTesting() to inject a mock client, and
 * setAnthropicServiceDb() with an in-memory SQLite database for cost tracking.
 */
import { test, expect } from "@playwright/test";
import { createRequire } from "module";
import type BetterSqlite3 from "better-sqlite3";
import Anthropic from "@anthropic-ai/sdk";
import {
  createMessage,
  _setClientForTesting,
  setAnthropicServiceDb,
  getUsageStats,
  getCallHistory,
  type LlmCallRecord,
} from "../../src/main/services/llm-service";

const require = createRequire(import.meta.url);

// --- Database setup ---

type DB = BetterSqlite3.Database;
let DatabaseCtor: (new (filename: string | Buffer, options?: BetterSqlite3.Options) => DB) | null =
  null;
let nativeModuleError: string | null = null;
try {
  DatabaseCtor = require("better-sqlite3");
  const testDb = new DatabaseCtor!(":memory:");
  testDb.close();
} catch (e: unknown) {
  const err = e as Error;
  if (
    err.message?.includes("NODE_MODULE_VERSION") ||
    err.message?.includes("did not self-register")
  ) {
    nativeModuleError = err.message.split("\n")[0];
  } else {
    throw e;
  }
}

// --- Mock Anthropic client ---

interface MockCall {
  params: Record<string, unknown>;
  options?: Record<string, unknown>;
}

function createMockClient(
  behavior: "success" | "rate-limit-then-success" | "server-error-then-success" | "always-fail",
  failCount: number = 1,
) {
  const calls: MockCall[] = [];
  let callIndex = 0;

  const client = {
    messages: {
      create: async (params: Record<string, unknown>, options?: Record<string, unknown>) => {
        calls.push({ params, options });
        callIndex++;

        if (behavior === "success") {
          return makeSuccessResponse(params.model as string);
        }

        if (behavior === "rate-limit-then-success") {
          if (callIndex <= failCount) {
            throw new Anthropic.RateLimitError(
              429,
              { type: "error", error: { type: "rate_limit_error", message: "Rate limited" } },
              "Rate limited",
              new Headers(),
            );
          }
          return makeSuccessResponse(params.model as string);
        }

        if (behavior === "server-error-then-success") {
          if (callIndex <= failCount) {
            throw new Anthropic.InternalServerError(
              500,
              { type: "error", error: { type: "server_error", message: "Server error" } },
              "Server error",
              new Headers(),
            );
          }
          return makeSuccessResponse(params.model as string);
        }

        if (behavior === "always-fail") {
          throw new Anthropic.BadRequestError(
            400,
            { type: "error", error: { type: "invalid_request_error", message: "Bad request" } },
            "Bad request",
            new Headers(),
          );
        }

        throw new Error("Unknown behavior");
      },
    },
  };

  return { client, calls };
}

function makeSuccessResponse(model: string = "claude-sonnet-4-20250514") {
  return {
    id: "msg_test_123",
    type: "message" as const,
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "Hello, world!" }],
    model,
    stop_reason: "end_turn" as const,
    stop_sequence: null,
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 10,
      // OpenRouter reports the charged amount in USD
      cost: 0.0011,
    },
  };
}

function makeTestParams(model: string = "claude-sonnet-4-20250514") {
  return {
    model,
    max_tokens: 256,
    messages: [{ role: "user" as const, content: "Hello" }],
  };
}

// --- Tests ---

test.describe("AnthropicService", () => {
  // Skip all tests if native module is unavailable
  test.skip(!!nativeModuleError, `Skipping: ${nativeModuleError}`);

  let testDb: DB;

  test.beforeEach(() => {
    // Fresh in-memory DB for each test
    testDb = new DatabaseCtor!(":memory:");
    setAnthropicServiceDb(testDb);
  });

  test.afterEach(() => {
    _setClientForTesting(null);
    testDb?.close();
  });

  test("createMessage wraps SDK call and returns response", async () => {
    const { client } = createMockClient("success");
    _setClientForTesting(client);

    const result = await createMessage(makeTestParams(), {
      caller: "test",
      provider: "openrouter",
    });

    expect(result.id).toBe("msg_test_123");
    expect(result.content[0]).toEqual({ type: "text", text: "Hello, world!" });
    expect(result.usage.input_tokens).toBe(100);
  });

  test("retries on rate limit error and eventually succeeds", async () => {
    const { client, calls } = createMockClient("rate-limit-then-success", 2);
    _setClientForTesting(client);

    const result = await createMessage(makeTestParams(), {
      caller: "test-retry",
      provider: "openrouter",
    });

    expect(result.id).toBe("msg_test_123");
    // Should have made 3 calls: 2 failures + 1 success
    expect(calls.length).toBe(3);
  });

  test("retries on internal server error (up to 3x)", async () => {
    const { client, calls } = createMockClient("server-error-then-success", 2);
    _setClientForTesting(client);

    const result = await createMessage(makeTestParams(), {
      caller: "test-server-retry",
      provider: "openrouter",
    });

    expect(result.id).toBe("msg_test_123");
    expect(calls.length).toBe(3);
  });

  test("does not retry on non-retryable API errors (fails immediately)", async () => {
    const { client, calls } = createMockClient("always-fail");
    _setClientForTesting(client);

    await expect(
      createMessage(makeTestParams(), { caller: "test-no-retry", provider: "openrouter" }),
    ).rejects.toThrow("Bad request");

    // Should have made exactly 1 call — no retries
    expect(calls.length).toBe(1);
  });

  test("records successful call to llm_calls table with correct values", async () => {
    const { client } = createMockClient("success");
    _setClientForTesting(client);

    await createMessage(makeTestParams(), {
      caller: "test-cost",
      provider: "openrouter",
      emailId: "email-123",
      accountId: "acct-456",
    });

    const row = testDb.prepare("SELECT * FROM llm_calls LIMIT 1").get() as LlmCallRecord;

    expect(row).toBeTruthy();
    expect(row.model).toBe("claude-sonnet-4-20250514");
    expect(row.caller).toBe("test-cost");
    expect(row.email_id).toBe("email-123");
    expect(row.account_id).toBe("acct-456");
    expect(row.input_tokens).toBe(100);
    expect(row.output_tokens).toBe(50);
    expect(row.cache_read_tokens).toBe(20);
    expect(row.cache_create_tokens).toBe(10);
    expect(row.success).toBe(1);
    expect(row.error_message).toBeNull();
    expect(row.duration_ms).toBeGreaterThanOrEqual(0);
  });

  test("records the cost OpenRouter reports", async () => {
    const { client } = createMockClient("success");
    _setClientForTesting(client);

    await createMessage(makeTestParams(), { caller: "test-cost-math", provider: "openrouter" });

    const row = testDb.prepare("SELECT cost_cents, provider FROM llm_calls LIMIT 1").get() as {
      cost_cents: number;
      provider: string;
    };
    expect(row.cost_cents).toBeCloseTo(0.11, 6);
    expect(row.provider).toBe("openrouter");
  });

  test("webSearch adds OpenRouter's web search server tool", async () => {
    const { client, calls } = createMockClient("success");
    _setClientForTesting(client);

    await createMessage(makeTestParams(), {
      caller: "test-search",
      provider: "openrouter",
      webSearch: true,
    });

    const tools = calls[0].params.tools as Array<{ type: string }>;
    expect(tools.map((t) => t.type)).toEqual(["openrouter:web_search"]);
  });

  test("timeout via AbortController aborts the request", async () => {
    // Create a client that takes too long
    const client = {
      messages: {
        create: async (_params: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
          // Wait for abort signal or a long time
          return new Promise((_resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Should have been aborted")), 10000);
            options?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new DOMException("The operation was aborted", "AbortError"));
            });
          });
        },
      },
    };
    _setClientForTesting(client);

    await expect(
      createMessage(makeTestParams(), {
        caller: "test-timeout",
        provider: "openrouter",
        timeoutMs: 50,
      }),
    ).rejects.toThrow(/abort/i);
  });

  test("records failed call with error_message", async () => {
    const { client } = createMockClient("always-fail");
    _setClientForTesting(client);

    await expect(
      createMessage(makeTestParams(), { caller: "test-error-record", provider: "openrouter" }),
    ).rejects.toThrow();

    const row = testDb.prepare("SELECT * FROM llm_calls LIMIT 1").get() as LlmCallRecord;

    expect(row).toBeTruthy();
    expect(row.success).toBe(0);
    expect(row.error_message).toContain("Bad request");
    expect(row.input_tokens).toBe(0);
    expect(row.output_tokens).toBe(0);
  });

  test("getUsageStats returns correct aggregation", async () => {
    const { client } = createMockClient("success");
    _setClientForTesting(client);

    // Make a few calls
    await createMessage(makeTestParams(), { caller: "analyzer", provider: "openrouter" });
    await createMessage(makeTestParams(), { caller: "analyzer", provider: "openrouter" });
    await createMessage(makeTestParams(), { caller: "drafter", provider: "openrouter" });

    const stats = getUsageStats();

    expect(stats.today.totalCalls).toBe(3);
    expect(stats.today.totalCostCents).toBeGreaterThan(0);
    expect(stats.thisWeek.totalCalls).toBe(3);
    expect(stats.thisMonth.totalCalls).toBe(3);

    // byCaller should have 2 entries
    expect(stats.byCaller).toHaveLength(2);
    const analyzerEntry = stats.byCaller.find((e) => e.caller === "analyzer");
    expect(analyzerEntry?.calls).toBe(2);
    const drafterEntry = stats.byCaller.find((e) => e.caller === "drafter");
    expect(drafterEntry?.calls).toBe(1);
  });

  test("getCallHistory returns records in descending order", async () => {
    const { client } = createMockClient("success");
    _setClientForTesting(client);

    await createMessage(makeTestParams(), { caller: "first", provider: "openrouter" });
    await createMessage(makeTestParams(), { caller: "second", provider: "openrouter" });
    await createMessage(makeTestParams(), { caller: "third", provider: "openrouter" });

    const history = getCallHistory(10);

    expect(history).toHaveLength(3);
    // Most recent first
    expect(history[0].caller).toBe("third");
    expect(history[1].caller).toBe("second");
    expect(history[2].caller).toBe("first");
  });

  test("getUsageStats returns zeroes when no calls recorded", () => {
    const stats = getUsageStats();

    expect(stats.today.totalCalls).toBe(0);
    expect(stats.today.totalCostCents).toBe(0);
    expect(stats.byModel).toHaveLength(0);
    expect(stats.byCaller).toHaveLength(0);
  });

  test("getCallHistory returns empty array when no calls recorded", () => {
    const history = getCallHistory();
    expect(history).toHaveLength(0);
  });
});
