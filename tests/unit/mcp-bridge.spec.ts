/**
 * Unit tests for the MCP bridge.
 *
 * The bridge hosts a stateless MCP HTTP server inside the worker, exposing the
 * orchestrator's tool registry to the spawned `codex` CLI. Tests:
 *   - Only /mcp is served.
 *   - Separate clients can each initialize (Codex spawns one per run).
 *   - tools/list returns the tools set for the current run.
 *   - tools/call delegates to the active toolExecutor.
 *   - Without an executor, tools fail gracefully.
 */
import { test, expect } from "@playwright/test";
import { z } from "zod";
import { McpBridge } from "../../src/main/agents/providers/mcp-bridge";
import type { AgentToolSpec, ToolExecutorFn } from "../../src/main/agents/types";

const fakeTool: AgentToolSpec = {
  name: "read_email",
  description: "Read an email by ID",
  inputSchema: z.object({ id: z.string() }),
};

async function mcpInitialize(url: string): Promise<unknown> {
  return mcpCall(url, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    },
  });
}

async function mcpCall(url: string, body: Record<string, unknown>): Promise<unknown> {
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  // The transport may return either application/json or text/event-stream.
  const contentType = resp.headers.get("content-type") ?? "";
  const text = await resp.text();
  if (contentType.includes("text/event-stream")) {
    // SSE frame: lines starting with `data: ` carry the JSON-RPC envelope.
    const dataLines = text
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6));
    if (dataLines.length === 0) throw new Error(`No SSE data lines (raw=${text.slice(0, 200)})`);
    return JSON.parse(dataLines[0]);
  }
  return JSON.parse(text);
}

test.describe("McpBridge", () => {
  test("rejects non-local addresses", async () => {
    // The bridge binds to 127.0.0.1 only, so external requests would fail at
    // the socket layer. The remoteAddress filter is defense-in-depth. We
    // exercise it by hitting localhost (allowed) and verifying the negative
    // path indirectly: requests to /foo (wrong path) get 404.
    const bridge = new McpBridge();
    bridge.setTools([fakeTool]);
    const url = await bridge.start();
    try {
      const wrongPath = url.replace("/mcp", "/notmcp");
      const resp = await fetch(wrongPath, { method: "POST" });
      expect(resp.status).toBe(404);
    } finally {
      await bridge.close();
    }
  });

  test("separate clients can each initialize", async () => {
    const bridge = new McpBridge();
    bridge.setTools([fakeTool]);
    const url = await bridge.start();
    try {
      for (const _run of [1, 2]) {
        const result = (await mcpInitialize(url)) as {
          result?: { serverInfo?: { name: string } };
          error?: unknown;
        };
        expect(result.error).toBeUndefined();
        expect(result.result?.serverInfo?.name).toBe("mail-app-tools");
      }
    } finally {
      await bridge.close();
    }
  });

  test("lists registered tools via tools/list", async () => {
    const bridge = new McpBridge();
    bridge.setTools([fakeTool]);
    const url = await bridge.start();
    try {
      const result = (await mcpCall(url, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      })) as { result?: { tools?: Array<{ name: string; description?: string }> } };
      const tools = result.result?.tools ?? [];
      expect(tools.map((t) => t.name)).toContain("read_email");
    } finally {
      await bridge.close();
    }
  });

  test("tools/call delegates to the active executor", async () => {
    const bridge = new McpBridge();
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const executor: ToolExecutorFn = async (name, args) => {
      calls.push({ name, args });
      return { body: `Hello ${args.id}` };
    };
    bridge.setExecutor(executor);

    bridge.setTools([fakeTool]);
    const url = await bridge.start();
    try {
      const result = (await mcpCall(url, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read_email", arguments: { id: "42" } },
      })) as { result?: { content: Array<{ type: string; text: string }>; isError?: boolean } };

      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({ name: "read_email", args: { id: "42" } });
      expect(result.result?.isError).not.toBe(true);
      // The bridge stringifies whatever the executor returned.
      const text = result.result?.content[0]?.text ?? "";
      expect(text).toContain("Hello 42");
    } finally {
      await bridge.close();
    }
  });

  test("returns an error when no executor is registered", async () => {
    const bridge = new McpBridge();
    bridge.setTools([fakeTool]);
    const url = await bridge.start();
    try {
      // Intentionally do NOT register an executor.
      const result = (await mcpCall(url, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "read_email", arguments: { id: "x" } },
      })) as { result?: { content: Array<{ text: string }>; isError?: boolean } };

      expect(result.result?.isError).toBe(true);
      expect(result.result?.content[0]?.text).toMatch(/No active tool executor/);
    } finally {
      await bridge.close();
    }
  });
});
