import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { type z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AgentToolSpec, ToolExecutorFn } from "../types";
import { createLogger } from "../../services/logger";

const log = createLogger("mcp-bridge");

/**
 * In-worker MCP HTTP server that exposes the orchestrator's tool registry to
 * an external agent CLI (Codex). Claude's Agent SDK has an in-process MCP
 * bridge; Codex only speaks MCP to a server it connects to, so we stand up a
 * real (but local) HTTP MCP server inside the worker process.
 *
 * Stateless mode: every POST gets a fresh McpServer + transport. Codex spawns
 * a new CLI process per run, and each one initializes its own MCP session; a
 * single stateful transport would reject the second initialize.
 *
 * Each tool call delegates to whichever `ToolExecutorFn` the provider has
 * registered for the active run (single-flight: one agent run at a time,
 * matching how the app uses agents).
 *
 * Only 127.0.0.1 / ::1 requests are accepted; the listener binds explicitly to
 * 127.0.0.1 so external clients cannot reach the bridge.
 */
export class McpBridge {
  private tools: AgentToolSpec[] = [];
  private http: HttpServer | null = null;
  private url: string | null = null;
  private toolExecutor: ToolExecutorFn | null = null;

  /** Register the executor that subsequent tool calls should delegate to. */
  setExecutor(fn: ToolExecutorFn | null): void {
    this.toolExecutor = fn;
  }

  getUrl(): string {
    if (!this.url) throw new Error("MCP bridge not started");
    return this.url;
  }

  isRunning(): boolean {
    return this.url !== null;
  }

  /** Tools served from the next request on. Set per run, like the executor. */
  setTools(tools: AgentToolSpec[]): void {
    this.tools = tools;
  }

  /** Start listening. Idempotent; tools and executor are set separately per run. */
  async start(): Promise<string> {
    if (this.url) return this.url;

    const http = createServer((req, res) => {
      // Reject anything not from localhost. The listener already binds to
      // 127.0.0.1 so this is defense-in-depth.
      const addr = req.socket.remoteAddress ?? "";
      if (addr !== "127.0.0.1" && addr !== "::1" && addr !== "::ffff:127.0.0.1") {
        res.statusCode = 403;
        res.end();
        return;
      }
      // Only /mcp — keep the surface narrow.
      const url = req.url ?? "";
      const pathname = url.split("?")[0];
      if (pathname !== "/mcp") {
        res.statusCode = 404;
        res.end();
        return;
      }

      // Buffer body so we can hand it to handleRequest pre-parsed; the
      // transport's signature expects a parsed JSON-RPC payload for POSTs.
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        let body: unknown = undefined;
        if (bodyStr) {
          try {
            body = JSON.parse(bodyStr);
          } catch {
            // Leave undefined; transport will handle the bad request.
          }
        }
        this.handle(req, res, body).catch((err: unknown) => {
          log.error({ err }, "MCP request handler failed");
          if (!res.headersSent) {
            res.statusCode = 500;
            res.end();
          }
        });
      });
      req.on("error", (err) => {
        log.error({ err }, "MCP request stream error");
      });
    });

    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(0, "127.0.0.1", () => {
        http.off("error", reject);
        resolve();
      });
    });

    const sockAddr = http.address();
    if (!sockAddr || typeof sockAddr === "string") {
      throw new Error("Failed to get MCP bridge socket address");
    }
    this.http = http;
    this.url = `http://127.0.0.1:${sockAddr.port}/mcp`;
    log.info(`MCP bridge listening at ${this.url}`);
    return this.url;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const server = this.buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private buildServer(): McpServer {
    const mcp = new McpServer({ name: "mail-app-tools", version: "1.0.0" });

    for (const spec of this.tools) {
      // AgentToolSpec inputSchema is always a Zod object; McpServer wants the shape.
      const zodObject = spec.inputSchema as z.ZodObject<z.ZodRawShape>;
      const zodShape = zodObject.shape;

      mcp.registerTool(
        spec.name,
        {
          description: spec.description,
          inputSchema: zodShape,
        },
        async (args: unknown) => {
          const exec = this.toolExecutor;
          if (!exec) {
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: `No active tool executor; tool "${spec.name}" cannot run.`,
                },
              ],
            };
          }
          try {
            const result = await exec(spec.name, args as Record<string, unknown>);
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(result),
                },
              ],
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: `Error executing ${spec.name}: ${message}`,
                },
              ],
            };
          }
        },
      );
    }

    return mcp;
  }

  async close(): Promise<void> {
    if (this.http) {
      const http = this.http;
      await new Promise<void>((resolve) => http.close(() => resolve()));
      this.http = null;
    }
    this.url = null;
    this.toolExecutor = null;
  }
}
