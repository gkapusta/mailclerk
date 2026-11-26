import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ThreadItem } from "@openai/codex-sdk";
import type {
  AgentEvent,
  AgentFrameworkConfig,
  AgentProvider,
  AgentProviderConfig,
  AgentRunParams,
  AgentRunResult,
} from "../types";
import { parseCodexModel } from "../../../shared/types";
import { buildCodexEnv, resolveCodexExecutable } from "../../services/ai-runtime-env";
import { createLogger } from "../../services/logger";
import { buildSystemPrompt } from "./claude-agent-provider";
import { McpBridge } from "./mcp-bridge";

const log = createLogger("codex-agent");

const MCP_SERVER_NAME = "mail-app-tools";

/**
 * Codex Agent Provider — runs the Codex CLI on the user's ChatGPT login.
 *
 * The app's email tools reach Codex through McpBridge, a local HTTP MCP
 * server in this worker. Codex runs read-only in a scratch directory with no
 * approval prompts: everything it can change goes through those tools, which
 * enforce the app's own permission gate.
 */
export class CodexAgentProvider implements AgentProvider {
  readonly config: AgentProviderConfig = {
    id: "codex",
    name: "Codex Agent",
    description: "OpenAI Codex on your ChatGPT subscription",
  };

  private frameworkConfig: AgentFrameworkConfig;
  private bridge = new McpBridge();
  private activeRuns = new Map<string, AbortController>();
  private scratchDir: string | null = null;

  constructor(frameworkConfig: AgentFrameworkConfig) {
    this.frameworkConfig = frameworkConfig;
  }

  async *run(params: AgentRunParams): AsyncGenerator<AgentEvent, AgentRunResult, void> {
    const { taskId, prompt, context, tools, toolExecutor, signal, routes, recordSessionStart } =
      params;
    const route = (routes ?? this.frameworkConfig.routes).codex;
    const { effort } = parseCodexModel(route.model);

    yield { type: "state", state: "running" };
    recordSessionStart({
      harness: "codex",
      provider: route.provider,
      model: route.model,
      accountId: context.accountId,
      emailId: context.currentEmailId,
    });

    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    this.activeRuns.set(taskId, abortController);

    this.bridge.setTools(tools);
    this.bridge.setExecutor(toolExecutor);
    const mcpUrl = await this.bridge.start();

    const codexPath = resolveCodexExecutable();
    // The agent worker is bundled as CommonJS and the Codex SDK is ESM-only:
    // a static import compiles to require() and crashes the whole worker.
    const { Codex } = await import("@openai/codex-sdk");
    const codex = new Codex({
      env: buildCodexEnv(),
      ...(codexPath ? { codexPathOverride: codexPath } : {}),
      config: {
        mcp_servers: {
          [MCP_SERVER_NAME]: {
            url: mcpUrl,
            // Codex asks before every MCP call, and with approvalPolicy "never"
            // an ask is a refusal. Approval belongs to the app: the executor
            // behind the bridge runs the orchestrator's permission gate.
            default_tools_approval_mode: "approve",
          },
        },
      },
    });
    const thread = codex.startThread({
      workingDirectory: this.getScratchDir(),
      skipGitRepoCheck: true,
      sandboxMode: "read-only",
      approvalPolicy: "never",
      modelReasoningEffort: effort,
      webSearchMode: "live",
    });

    const cliTools = this.frameworkConfig.cliTools ?? [];
    const systemPrompt = buildSystemPrompt(context, tools, context.memoryContext, cliTools);
    const fullPrompt = `<instructions>\n${systemPrompt}\n</instructions>\n\n${prompt}`;

    // agent_message items stream as growing snapshots; emit only the new suffix.
    const emittedTextLength = new Map<string, number>();
    // The final answer, reported as the run summary like the Claude provider does.
    let lastMessage = "";

    try {
      const { events } = await thread.runStreamed(fullPrompt, { signal: abortController.signal });
      for await (const event of events) {
        switch (event.type) {
          case "item.started":
          case "item.updated":
          case "item.completed": {
            if (event.type === "item.completed" && event.item.type === "agent_message") {
              lastMessage = event.item.text;
            }
            yield* this.mapItem(event.type, event.item, emittedTextLength);
            break;
          }
          case "turn.completed":
            if (lastMessage) yield { type: "done", summary: lastMessage };
            break;
          case "turn.failed":
            yield { type: "error", message: event.error.message };
            return { state: "failed" };
          case "error":
            yield { type: "error", message: event.message };
            return { state: "failed" };
          default:
            break;
        }
      }
      return { state: "completed" };
    } catch (err) {
      if (abortController.signal.aborted) {
        yield { type: "state", state: "cancelled" };
        return { state: "cancelled" };
      }
      const message = err instanceof Error ? err.message : String(err);
      log.error({ err }, "[CodexAgent] run failed");
      yield { type: "error", message };
      return { state: "failed" };
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.activeRuns.delete(taskId);
      this.bridge.setExecutor(null);
    }
  }

  private *mapItem(
    phase: "item.started" | "item.updated" | "item.completed",
    item: ThreadItem,
    emittedTextLength: Map<string, number>,
  ): Generator<AgentEvent> {
    switch (item.type) {
      case "agent_message": {
        const already = emittedTextLength.get(item.id);
        if (item.text.length > (already ?? 0)) {
          // Separate consecutive messages (e.g. a preamble before a tool call
          // and the final answer) the way distinct paragraphs would be.
          const separator = already === undefined && emittedTextLength.size > 0 ? "\n\n" : "";
          yield { type: "text_delta", text: separator + item.text.slice(already ?? 0) };
          emittedTextLength.set(item.id, item.text.length);
        }
        return;
      }
      case "mcp_tool_call": {
        if (phase === "item.started") {
          yield {
            type: "tool_call_start",
            toolName: item.tool,
            toolCallId: item.id,
            input: item.arguments,
          };
        } else if (phase === "item.completed") {
          yield {
            type: "tool_call_end",
            toolCallId: item.id,
            result: item.error ? { error: item.error.message } : item.result?.content,
          };
        }
        return;
      }
      case "error":
        yield { type: "error", message: item.message };
        return;
      default:
        // Reasoning, web searches and todo lists are Codex-internal.
        return;
    }
  }

  cancel(taskId: string): void {
    this.activeRuns.get(taskId)?.abort();
    this.activeRuns.delete(taskId);
  }

  async isAvailable(): Promise<boolean> {
    // Login state is checked in Settings → AI; a logged-out CLI fails the run
    // with its own clear message.
    return true;
  }

  updateConfig(config: Partial<AgentFrameworkConfig>): void {
    this.frameworkConfig = { ...this.frameworkConfig, ...config };
  }

  private getScratchDir(): string {
    if (!this.scratchDir) this.scratchDir = mkdtempSync(path.join(tmpdir(), "mailclerk-codex-"));
    return this.scratchDir;
  }
}
