import { ipcMain } from "electron";
import { agentCoordinator } from "../agents/agent-coordinator";
import { authenticateProvider } from "../agents/private-providers-main";
import { getAgentRoutes } from "./settings.ipc";
import { getAgentTrace } from "../db";
import type { AgentContext } from "../agents/types";
import type { ScopedAgentEvent } from "../agents/types";
import type { IpcResponse } from "../../shared/types";

export function registerAgentIpc(): void {
  ipcMain.handle(
    "agent:run",
    async (
      _,
      {
        taskId,
        providerIds,
        prompt,
        context,
      }: {
        taskId: string;
        providerIds: string[];
        prompt: string;
        context: AgentContext;
      },
    ): Promise<IpcResponse<{ taskId: string }>> => {
      try {
        // Interactive agent tasks use the agentChat routes (backend + tier).
        await agentCoordinator.runAgent(
          taskId,
          providerIds,
          prompt,
          context,
          getAgentRoutes("agentChat"),
        );
        return { success: true, data: { taskId } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  ipcMain.handle(
    "agent:cancel",
    async (_, { taskId }: { taskId: string }): Promise<IpcResponse<void>> => {
      try {
        agentCoordinator.cancel(taskId);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  ipcMain.handle(
    "agent:confirm",
    async (
      _,
      { toolCallId, approved }: { toolCallId: string; approved: boolean },
    ): Promise<IpcResponse<void>> => {
      try {
        agentCoordinator.resolveConfirmation(toolCallId, approved);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  ipcMain.handle("agent:providers", async (): Promise<IpcResponse<void>> => {
    try {
      agentCoordinator.listProviders();
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  ipcMain.handle(
    "agent:authenticate",
    async (
      _,
      { providerId }: { providerId: string },
    ): Promise<IpcResponse<{ success: boolean }>> => {
      try {
        const success = await authenticateProvider(providerId);
        return { success: true, data: { success } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Load persisted agent trace events from DB (for viewing auto-draft traces after restart)
  ipcMain.handle(
    "agent:get-trace",
    async (
      _,
      { taskId }: { taskId: string },
    ): Promise<IpcResponse<{ events: ScopedAgentEvent[] }>> => {
      try {
        const mirror = getAgentTrace(taskId);
        if (!mirror) {
          return { success: true, data: { events: [] } };
        }
        const events = JSON.parse(mirror.messagesJson) as ScopedAgentEvent[];

        // Truncate large string values before sending over IPC.
        // Agent traces can be 100MB+ when tool inputs/outputs contain full email
        // bodies. IPC serialization of that data blocks both processes.
        const MAX_STR = 5_000;
        const truncateValue = (val: unknown): unknown => {
          if (typeof val === "string") {
            return val.length > MAX_STR ? val.slice(0, MAX_STR) + "\n…[truncated]" : val;
          }
          if (Array.isArray(val)) return val.map(truncateValue);
          if (val && typeof val === "object") {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(val)) {
              out[k] = truncateValue(v);
            }
            return out;
          }
          return val;
        };

        const trimmedEvents = events.map((evt) => {
          if (evt.type === "tool_call_start" && evt.input) {
            return { ...evt, input: truncateValue(evt.input) };
          }
          if (evt.type === "tool_call_end" && evt.result !== undefined) {
            return { ...evt, result: truncateValue(evt.result) };
          }
          return evt;
        });

        return { success: true, data: { events: trimmedEvents } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );
}
