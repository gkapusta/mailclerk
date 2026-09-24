/**
 * One-shot completions on the user's own subscriptions, returned in the
 * Anthropic `Message` shape so createMessage() callers don't care which
 * backend ran.
 *
 * Both backends are CLIs driven through their SDKs (a process spawn per call),
 * so they cost a few seconds of latency but nothing per token. They take a
 * flattened prompt rather than structured messages: neither SDK accepts a
 * prior assistant turn as input, so multi-turn requests are rendered as a
 * transcript.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { query, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { Codex } from "@openai/codex-sdk";
import type {
  Message,
  MessageCreateParamsNonStreaming,
} from "@anthropic-ai/sdk/resources/messages";
import { parseCodexModel } from "../../shared/types";
import {
  buildClaudeCodeEnv,
  buildCodexEnv,
  resolveClaudeCodeExecutable,
  resolveCodexExecutable,
} from "./ai-runtime-env";

export interface SubscriptionCallOptions {
  signal?: AbortSignal;
  /** Let the model search the web before answering (sender lookup). */
  webSearch?: boolean;
}

export interface SubscriptionResult {
  message: Message;
  /** What the call would have cost at API prices, as reported by the CLI. Informational only. */
  reportedCostUsd: number | null;
}

/** Flatten Anthropic-style system param (string | TextBlockParam[]) to plain text. */
export function flattenSystemPrompt(system: MessageCreateParamsNonStreaming["system"]): string {
  if (!system) return "";
  if (typeof system === "string") return system;
  return system
    .map((block) => block.text)
    .filter(Boolean)
    .join("\n\n");
}

function flattenContent(
  content: MessageCreateParamsNonStreaming["messages"][number]["content"],
): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Render messages as a single prompt. A lone user message passes through
 * unchanged; anything longer becomes a labelled transcript ending with the
 * final user turn, which is what the model is asked to answer.
 */
export function flattenMessages(messages: MessageCreateParamsNonStreaming["messages"]): string {
  if (messages.length === 1 && messages[0].role === "user") {
    return flattenContent(messages[0].content);
  }
  const turns = messages.map(
    (m) => `<${m.role}_turn>\n${flattenContent(m.content)}\n</${m.role}_turn>`,
  );
  return `Continue this conversation. Reply to the final user turn only.\n\n${turns.join("\n\n")}`;
}

export function synthesizeMessage(args: {
  text: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}): Message {
  return {
    id: `sub-${randomUUID()}`,
    type: "message",
    role: "assistant",
    model: args.model,
    container: null,
    content: [{ type: "text", text: args.text, citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    stop_details: null,
    usage: {
      input_tokens: args.inputTokens,
      output_tokens: args.outputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: args.cacheReadTokens,
      cache_creation: null,
      server_tool_use: null,
      service_tier: null,
      inference_geo: null,
    },
  };
}

// Each call is a CLI process (hundreds of MB for Claude Code). Callers like the
// prefetch queue run up to 10 analyses at once, so cap concurrent spawns.
const MAX_CONCURRENT_CLI_CALLS = 3;
let activeCliCalls = 0;
const waitingCliCalls: Array<() => void> = [];

async function withCliSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeCliCalls >= MAX_CONCURRENT_CLI_CALLS) {
    await new Promise<void>((resolve) => waitingCliCalls.push(resolve));
  }
  activeCliCalls++;
  try {
    return await fn();
  } finally {
    activeCliCalls--;
    waitingCliCalls.shift()?.();
  }
}

// A scratch cwd so neither CLI ever reads project files or CLAUDE.md/AGENTS.md
// from wherever the app was launched.
let _scratchDir: string | null = null;
function scratchDir(): string {
  if (!_scratchDir) _scratchDir = mkdtempSync(path.join(tmpdir(), "exo-llm-"));
  return _scratchDir;
}

export function callClaudeSubscription(
  params: MessageCreateParamsNonStreaming,
  options: SubscriptionCallOptions,
): Promise<SubscriptionResult> {
  return withCliSlot(() => runClaudeSubscription(params, options));
}

async function runClaudeSubscription(
  params: MessageCreateParamsNonStreaming,
  options: SubscriptionCallOptions,
): Promise<SubscriptionResult> {
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const tools = options.webSearch ? ["WebSearch"] : [];
  const claudeCodeExecutable = resolveClaudeCodeExecutable();

  try {
    let result: SDKResultMessage | null = null;
    for await (const msg of query({
      prompt: flattenMessages(params.messages),
      options: {
        model: params.model,
        systemPrompt: flattenSystemPrompt(params.system),
        tools,
        allowedTools: tools,
        // Web search needs a tool round-trip before the answer.
        maxTurns: options.webSearch ? 8 : 1,
        permissionMode: "dontAsk",
        settingSources: [],
        persistSession: false,
        cwd: scratchDir(),
        env: buildClaudeCodeEnv({ kind: "claude-subscription" }),
        abortController,
        ...(claudeCodeExecutable ? { pathToClaudeCodeExecutable: claudeCodeExecutable } : {}),
      },
    })) {
      if (msg.type === "result") result = msg;
    }

    if (!result) throw new Error("Claude subscription call ended without a result");
    if (result.subtype !== "success") {
      throw new Error(
        `Claude subscription call failed (${result.subtype}): ${result.errors.join("; ")}`,
      );
    }
    if (result.is_error) throw new Error(`Claude subscription call failed: ${result.result}`);

    return {
      message: synthesizeMessage({
        text: result.result,
        model: params.model,
        inputTokens: result.usage.input_tokens,
        outputTokens: result.usage.output_tokens,
        cacheReadTokens: result.usage.cache_read_input_tokens,
      }),
      reportedCostUsd: result.total_cost_usd,
    };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export function callCodexSubscription(
  params: MessageCreateParamsNonStreaming,
  options: SubscriptionCallOptions,
): Promise<SubscriptionResult> {
  return withCliSlot(() => runCodexSubscription(params, options));
}

async function runCodexSubscription(
  params: MessageCreateParamsNonStreaming,
  options: SubscriptionCallOptions,
): Promise<SubscriptionResult> {
  const { effort } = parseCodexModel(params.model);
  const codexPath = resolveCodexExecutable();
  const codex = new Codex({
    env: buildCodexEnv(),
    ...(codexPath ? { codexPathOverride: codexPath } : {}),
  });
  const thread = codex.startThread({
    workingDirectory: scratchDir(),
    skipGitRepoCheck: true,
    sandboxMode: "read-only",
    approvalPolicy: "never",
    modelReasoningEffort: effort,
    webSearchMode: options.webSearch ? "live" : "disabled",
  });

  // Codex has no separate system prompt input for exec turns; the instructions
  // go first so they frame the request the same way a system prompt would.
  const system = flattenSystemPrompt(params.system);
  const userPrompt = flattenMessages(params.messages);
  const prompt = system
    ? `<instructions>\n${system}\n</instructions>\n\n${userPrompt}`
    : userPrompt;

  const turn = await thread.run(prompt, { signal: options.signal });
  return {
    message: synthesizeMessage({
      text: turn.finalResponse,
      model: params.model,
      inputTokens: turn.usage?.input_tokens ?? 0,
      outputTokens: turn.usage?.output_tokens ?? 0,
      cacheReadTokens: turn.usage?.cached_input_tokens ?? 0,
    }),
    reportedCostUsd: null,
  };
}
