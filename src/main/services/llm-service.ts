/**
 * LLM Service — Central wrapper for all one-shot LLM calls.
 *
 * Every call names its backend (see LlmProvider):
 *  - openrouter: OpenRouter's Anthropic-compatible Messages API, through the
 *    Anthropic SDK with a different base URL. Params and responses are the
 *    Anthropic wire format, so callers are backend-agnostic.
 *  - claude-subscription / codex-subscription: the user's own CLI logins,
 *    adapted to the same Message shape in subscription-llm.ts.
 *
 * Three responsibilities:
 * 1. WRAP — one entry point (createMessage) for all backends
 * 2. RETRY — Exponential backoff on transient OpenRouter errors
 * 3. RECORD — Every call logged to llm_calls table for cost tracking
 *
 * REDACTION: Never records email body/subject. Only IDs and metadata.
 */
import Anthropic from "@anthropic-ai/sdk";
import type {
  MessageCreateParamsNonStreaming,
  Message,
  ToolUnion,
} from "@anthropic-ai/sdk/resources/messages";
import { z } from "zod";
import { OPENROUTER_BASE_URL, type LlmProvider } from "../../shared/types";
import { callClaudeSubscription, callCodexSubscription } from "./subscription-llm";
import { createLogger } from "./logger";
import { randomUUID } from "crypto";

const log = createLogger("llm");

interface RetryConfig {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

const RETRY_CONFIGS: Record<string, RetryConfig> = {
  rate_limit: { maxRetries: 5, initialDelayMs: 1000, maxDelayMs: 30000 },
  server_error: { maxRetries: 3, initialDelayMs: 2000, maxDelayMs: 30000 },
  connection: { maxRetries: 3, initialDelayMs: 1000, maxDelayMs: 10000 },
};

export interface LlmCallRecord {
  id: string;
  created_at: string;
  model: string;
  caller: string;
  email_id: string | null;
  account_id: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_create_tokens: number;
  cost_cents: number;
  duration_ms: number;
  success: number;
  error_message: string | null;
}

type Outcome = "jev" | "fallback" | "correction" | "summaryShown" | "draftEdited" | "draftAccepted";
export function countOutcome(event: Outcome) {
  try {
    _db
      ?.prepare(
        "INSERT INTO ai_outcomes(day,event,count) VALUES(date('now'),?,1) ON CONFLICT(day,event) DO UPDATE SET count=count+1",
      )
      .run(event);
  } catch {
    /* Local counters must never stop mail delivery or classification. */
  }
}
export interface UsageStats {
  outcomes?: Record<string, number>;
  medianJevMs?: number;

  today: { totalCostCents: number; totalCalls: number };
  thisWeek: { totalCostCents: number; totalCalls: number };
  thisMonth: { totalCostCents: number; totalCalls: number };
  byModel: Array<{ model: string; costCents: number; calls: number }>;
  byCaller: Array<{ caller: string; costCents: number; calls: number }>;
}

export interface CreateOptions {
  /** Which service is making this call, for cost attribution */
  caller: string;
  /** Backend that runs the call. Resolve it with getFeatureModelConfig(). */
  provider: LlmProvider;
  /** Optional email ID for tracing */
  emailId?: string;
  /** Optional account ID for attribution */
  accountId?: string;
  /** Timeout in milliseconds (default: none) */
  timeoutMs?: number;
  /**
   * Let the model search the web. Each backend uses its own search: OpenRouter's
   * `openrouter:web_search` server tool, Claude Code's WebSearch, Codex's live search.
   */
  webSearch?: boolean;
}

// --- OpenRouter client ---
let _openrouterApiKey: string | null = null;
let _openrouterClient: Anthropic | null = null;

/** Set the OpenRouter API key. Call at startup and whenever settings change it. */
export function setOpenRouterApiKey(apiKey: string | undefined): void {
  _openrouterApiKey = apiKey || null;
  _openrouterClient = null;
}

export function getOpenRouterApiKey(): string | null {
  return _openrouterApiKey;
}

function getOpenRouterClient(): Anthropic {
  if (_openrouterClient) return _openrouterClient;
  if (!_openrouterApiKey) {
    throw new Error("OpenRouter API key not configured. Add it in Settings → AI.");
  }
  // apiKey: null stops the SDK from falling back to process.env.ANTHROPIC_API_KEY,
  // which it would otherwise send alongside our Bearer token.
  _openrouterClient = new Anthropic({
    baseURL: OPENROUTER_BASE_URL,
    authToken: _openrouterApiKey,
    apiKey: null,
  });
  return _openrouterClient;
}

// OpenRouter's server-side web search. Works for every model it routes to (native
// search where the provider has it, Exa otherwise). Not part of the Anthropic
// SDK's tool union, hence the one assertion: the SDK only serializes it.
const OPENROUTER_WEB_SEARCH_TOOL = {
  type: "openrouter:web_search",
  parameters: { max_results: 5 },
} as unknown as ToolUnion;

// OpenRouter adds the charged amount (USD) to `usage`.
const OpenRouterUsageCostSchema = z.object({ cost: z.number() });

// Database handle — set via setDatabase() during app init
type DatabaseInstance = {
  prepare: (sql: string) => {
    run: (...args: unknown[]) => void;
    get: (...args: unknown[]) => unknown;
    all: (...args: unknown[]) => unknown[];
  };
  exec: (sql: string) => void;
  transaction: <T>(fn: () => T) => () => T;
};

let _db: DatabaseInstance | null = null;
let _insertStmt: ReturnType<DatabaseInstance["prepare"]> | null = null;

/**
 * Set the database handle for recording LLM calls.
 * Must be called after initDatabase() during app startup.
 */
export function setAnthropicServiceDb(db: DatabaseInstance): void {
  _db = db;
  // Ensure llm_calls table exists
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_outcomes(day TEXT NOT NULL,event TEXT NOT NULL,count INTEGER NOT NULL,PRIMARY KEY(day,event));
    DELETE FROM ai_outcomes WHERE day < date('now','-30 days');
    CREATE TABLE IF NOT EXISTS llm_calls (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      model TEXT NOT NULL,
      caller TEXT NOT NULL,
      email_id TEXT,
      account_id TEXT,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER DEFAULT 0,
      cache_create_tokens INTEGER DEFAULT 0,
      cost_cents REAL NOT NULL,
      duration_ms INTEGER NOT NULL,
      success INTEGER NOT NULL DEFAULT 1,
      error_message TEXT,
      provider TEXT DEFAULT 'anthropic'
    );
    CREATE INDEX IF NOT EXISTS idx_llm_calls_created ON llm_calls(created_at);
    CREATE INDEX IF NOT EXISTS idx_llm_calls_caller ON llm_calls(caller);
  `);
  _insertStmt = db.prepare(`
    INSERT INTO llm_calls (id, model, caller, email_id, account_id,
      input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
      cost_cents, duration_ms, success, error_message, provider)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
}

function recordCall(
  model: string,
  caller: string,
  emailId: string | null,
  accountId: string | null,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheCreateTokens: number,
  durationMs: number,
  success: boolean,
  errorMessage: string | null,
  provider: LlmProvider,
  costCents: number,
): void {
  if (!_insertStmt) {
    log.warn("LLM service: database not initialized, skipping call recording");
    return;
  }

  try {
    _insertStmt.run(
      randomUUID(),
      model,
      caller,
      emailId,
      accountId,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreateTokens,
      costCents,
      durationMs,
      success ? 1 : 0,
      errorMessage,
      provider,
    );
  } catch (err) {
    // Recording failure must never break the LLM call
    log.error({ err }, "Failed to record LLM call to database");
  }
}

/**
 * Record the start of an agent session: a single zero-token, zero-cost row
 * stamping which harness was selected and which LLM backend it routes to.
 * Agent turns run inside the spawned CLI and bypass createMessage(), so this
 * is the only per-session trace in llm_calls.
 *
 * Caller convention: `agent-session-start:<harnessId>`.
 */
export function recordAgentSessionStart(args: {
  harness: string;
  provider: LlmProvider;
  model: string;
  accountId?: string;
  emailId?: string;
}): void {
  recordCall(
    args.model,
    `agent-session-start:${args.harness}`,
    args.emailId ?? null,
    args.accountId ?? null,
    0,
    0,
    0,
    0,
    0,
    true,
    null,
    args.provider,
    0,
  );
}

/** Record a call made outside createMessage() (e.g. Jev's System One API). */
export function recordExternalCall(args: {
  model: string;
  caller: string;
  provider: LlmProvider;
  inputTokens: number;
  outputTokens: number;
  costCents: number;
  durationMs: number;
  success: boolean;
  errorMessage?: string;
  emailId?: string;
  accountId?: string;
}): void {
  recordCall(
    args.model,
    args.caller,
    args.emailId ?? null,
    args.accountId ?? null,
    args.inputTokens,
    args.outputTokens,
    0,
    0,
    args.durationMs,
    args.success,
    args.errorMessage ?? null,
    args.provider,
    args.costCents,
  );
}

function asyncSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRetryCategory(error: unknown): string | null {
  if (error instanceof Anthropic.RateLimitError) return "rate_limit";
  if (error instanceof Anthropic.InternalServerError) return "server_error";
  if (error instanceof Anthropic.APIConnectionError) return "connection";
  // 529 overloaded arrives as a plain APIError
  if (error instanceof Anthropic.APIError && error.status === 529) return "server_error";
  // Subscription CLIs retry internally; a failure there is final.
  return null;
}

interface BackendResult {
  message: Message;
  costCents: number;
}

const THINKING_HEADROOM_TOKENS = 8000;

async function callBackend(
  params: MessageCreateParamsNonStreaming,
  options: CreateOptions,
  signal: AbortSignal | undefined,
): Promise<BackendResult> {
  switch (options.provider) {
    case "openrouter": {
      // Claude 5 models think adaptively, and thinking counts against
      // max_tokens: a harder prompt with a small cap comes back as thinking
      // only, with no text. Callers size max_tokens for the answer, so add
      // room for thinking (only tokens actually generated are billed).
      // Disabling thinking isn't an option: Opus 5.5 rejects it.
      const budgeted = { ...params, max_tokens: params.max_tokens + THINKING_HEADROOM_TOKENS };
      const withSearch = options.webSearch
        ? { ...budgeted, tools: [...(budgeted.tools ?? []), OPENROUTER_WEB_SEARCH_TOOL] }
        : budgeted;
      const message = await getOpenRouterClient().messages.create(withSearch, { signal });
      const cost = OpenRouterUsageCostSchema.safeParse(message.usage);
      return { message, costCents: cost.success ? cost.data.cost * 100 : 0 };
    }
    case "claude-subscription": {
      const { message } = await callClaudeSubscription(params, {
        signal,
        webSearch: options.webSearch,
      });
      return { message, costCents: 0 };
    }
    case "codex-subscription": {
      const { message } = await callCodexSubscription(params, {
        signal,
        webSearch: options.webSearch,
      });
      return { message, costCents: 0 };
    }
  }
}

/**
 * Create a message on the given backend with retry and cost tracking.
 */
export async function createMessage(
  params: MessageCreateParamsNonStreaming,
  options: CreateOptions,
): Promise<Message> {
  const { caller, emailId, accountId, timeoutMs, provider } = options;
  const model = params.model;
  const startTime = Date.now();
  let lastError: unknown = null;
  let totalAttempts = 0;

  // Determine max retries across all categories
  const maxPossibleRetries = Math.max(...Object.values(RETRY_CONFIGS).map((c) => c.maxRetries));

  for (let attempt = 0; attempt <= maxPossibleRetries; attempt++) {
    totalAttempts = attempt + 1;

    // Per-attempt timeout so retries get fresh abort controllers
    let abortController: AbortController | undefined;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs) {
      abortController = new AbortController();
      timeoutHandle = setTimeout(() => abortController!.abort(), timeoutMs);
    }

    try {
      const { message: response, costCents } = await callBackend(
        params,
        options,
        abortController?.signal,
      );

      const usage = response.usage;
      recordCall(
        model,
        caller,
        emailId || null,
        accountId || null,
        usage.input_tokens || 0,
        usage.output_tokens || 0,
        usage.cache_read_input_tokens || 0,
        usage.cache_creation_input_tokens || 0,
        Date.now() - startTime,
        true,
        null,
        provider,
        costCents,
      );

      if (totalAttempts > 1) {
        log.info({ caller, model, attempts: totalAttempts }, "LLM call succeeded after retries");
      }

      return response;
    } catch (error) {
      lastError = error;
      const category = getRetryCategory(error);

      if (!category) {
        // Non-retryable error — fail immediately
        break;
      }

      const config = RETRY_CONFIGS[category];
      if (attempt >= config.maxRetries) {
        // Exhausted retries for this category
        break;
      }

      // Calculate delay with exponential backoff + jitter
      const baseDelay = Math.min(config.initialDelayMs * Math.pow(2, attempt), config.maxDelayMs);
      const jitter = baseDelay * 0.1 * Math.random();
      const delay = baseDelay + jitter;

      log.warn(
        {
          caller,
          model,
          attempt: attempt + 1,
          maxRetries: config.maxRetries,
          category,
          delayMs: Math.round(delay),
        },
        "LLM call failed, retrying",
      );

      // Non-blocking sleep
      await asyncSleep(delay);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  // All retries exhausted — record failure and throw
  const errMsg = lastError instanceof Error ? lastError.message : String(lastError);
  recordCall(
    model,
    caller,
    emailId || null,
    accountId || null,
    0,
    0,
    0,
    0,
    Date.now() - startTime,
    false,
    errMsg,
    provider,
    0,
  );

  throw lastError;
}

/**
 * Get usage statistics for cost visibility.
 */
export function getUsageStats(): UsageStats {
  if (!_db) {
    return {
      today: { totalCostCents: 0, totalCalls: 0 },
      thisWeek: { totalCostCents: 0, totalCalls: 0 },
      thisMonth: { totalCostCents: 0, totalCalls: 0 },
      byModel: [],
      byCaller: [],
    };
  }

  const today = _db
    .prepare(
      "SELECT COALESCE(SUM(cost_cents), 0) as cost, COUNT(*) as calls FROM llm_calls WHERE date(created_at) = date('now')",
    )
    .get() as { cost: number; calls: number };

  const thisWeek = _db
    .prepare(
      "SELECT COALESCE(SUM(cost_cents), 0) as cost, COUNT(*) as calls FROM llm_calls WHERE created_at >= datetime('now', '-7 days')",
    )
    .get() as { cost: number; calls: number };

  const thisMonth = _db
    .prepare(
      "SELECT COALESCE(SUM(cost_cents), 0) as cost, COUNT(*) as calls FROM llm_calls WHERE created_at >= datetime('now', '-30 days')",
    )
    .get() as { cost: number; calls: number };

  const byModel = _db
    .prepare(
      "SELECT model, COALESCE(SUM(cost_cents), 0) as costCents, COUNT(*) as calls FROM llm_calls WHERE created_at >= datetime('now', '-30 days') GROUP BY model ORDER BY costCents DESC",
    )
    .all() as Array<{ model: string; costCents: number; calls: number }>;

  const byCaller = _db
    .prepare(
      "SELECT caller, COALESCE(SUM(cost_cents), 0) as costCents, COUNT(*) as calls FROM llm_calls WHERE created_at >= datetime('now', '-30 days') GROUP BY caller ORDER BY costCents DESC",
    )
    .all() as Array<{ caller: string; costCents: number; calls: number }>;

  const counts = _db
    .prepare(
      "SELECT event,sum(count) as n FROM ai_outcomes WHERE day>=date('now','-29 days') GROUP BY event",
    )
    .all() as { event: string; n: number }[];
  // Count each message once, even if a correction was later reversed.
  const quality = _db
    .prepare(
      `
    WITH decisions AS (
      SELECT coalesce(json_extract(classification,'$.originalReplySource'),json_extract(classification,'$.replySource')) source,
        coalesce(json_extract(classification,'$.originalReplyDecision'),needs_reply) prediction, needs_reply actual
      FROM analyses WHERE analyzed_at >= ? AND json_valid(classification)
    )
    SELECT source, count(*) total, sum(prediction != actual) corrected, sum(prediction=0 AND actual=1) missed
    FROM decisions WHERE source IN ('jev','llm') GROUP BY source
  `,
    )
    .all(Date.now() - 30 * 86400000) as {
    source: string;
    total: number;
    corrected: number;
    missed: number;
  }[];
  for (const row of quality)
    for (const field of ["total", "corrected", "missed"] as const)
      counts.push({ event: row.source + field, n: row[field] });
  const median = _db
    .prepare(
      `WITH times AS (SELECT duration_ms,ROW_NUMBER() OVER(ORDER BY duration_ms) i, COUNT(*) OVER() n FROM llm_calls WHERE caller='email-analyzer-jev' AND success=1 AND created_at>=datetime('now','-30 days')) SELECT AVG(duration_ms) AS ms FROM times WHERE i IN ((n+1)/2,(n+2)/2)`,
    )
    .get() as { ms: number | null };
  return {
    medianJevMs: median.ms ?? undefined,
    outcomes: Object.fromEntries(counts.map((c) => [c.event, c.n])),
    today: { totalCostCents: today.cost, totalCalls: today.calls },
    thisWeek: { totalCostCents: thisWeek.cost, totalCalls: thisWeek.calls },
    thisMonth: { totalCostCents: thisMonth.cost, totalCalls: thisMonth.calls },
    byModel,
    byCaller,
  };
}

/**
 * Get recent call history for debugging.
 */
export function getCallHistory(limit: number = 50): LlmCallRecord[] {
  if (!_db) return [];

  return _db
    .prepare("SELECT * FROM llm_calls ORDER BY created_at DESC LIMIT ?")
    .all(limit) as LlmCallRecord[];
}
