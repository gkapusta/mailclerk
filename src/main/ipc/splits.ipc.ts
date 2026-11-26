import { ipcMain } from "electron";
import Store from "electron-store";
import { randomUUID } from "crypto";
import { type InboxSplit, type IpcResponse, InboxSplitSchema } from "../../shared/types";
import { getDataDir } from "../data-dir";

type SplitsStore = {
  splits: InboxSplit[];
};

let _store: Store<SplitsStore> | null = null;
function getStore(): Store<SplitsStore> {
  if (!_store) {
    _store = new Store<SplitsStore>({
      // Pre-rename Exo name kept: changing it would orphan the existing store file.
      name: "exo-splits",
      cwd: getDataDir(),
      defaults: {
        splits: [],
      },
    });
  }
  return _store;
}

function getSplits(): InboxSplit[] {
  const stored = getStore().get("splits");
  // Categories turned into auto labels (same ids), except Needs Reply, which
  // became the needs-reply signal. Rewrite stored conditions once.
  let migrated = false;
  const splits = stored.map((split) => ({
    ...split,
    conditions: split.conditions.map((c) => {
      const type: string = c.type;
      if ((type === "category" || type === "auto_label") && c.value === "needs_reply") {
        migrated = true;
        return { ...c, type: "needs_reply" as const, value: "yes" };
      }
      if (type !== "category") return c;
      migrated = true;
      return { ...c, type: "auto_label" as const };
    }),
  }));
  if (migrated) saveSplits(splits);
  return splits;
}

function saveSplits(splits: InboxSplit[]): void {
  getStore().set("splits", splits);
}

export function registerSplitsIpc(): void {
  // Get all splits
  ipcMain.handle("splits:get-all", async (): Promise<IpcResponse<InboxSplit[]>> => {
    try {
      const splits = getSplits();
      return { success: true, data: splits };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  // Save all splits (replaces existing)
  ipcMain.handle("splits:save", async (_, splits: InboxSplit[]): Promise<IpcResponse<void>> => {
    try {
      // Validate each split
      for (const split of splits) {
        InboxSplitSchema.parse(split);
      }
      saveSplits(splits);
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  // Create a new split
  ipcMain.handle(
    "splits:create",
    async (_, split: Omit<InboxSplit, "id">): Promise<IpcResponse<InboxSplit>> => {
      try {
        const newSplit: InboxSplit = {
          ...split,
          id: randomUUID(),
        };
        InboxSplitSchema.parse(newSplit);

        const splits = getSplits();
        splits.push(newSplit);
        saveSplits(splits);

        return { success: true, data: newSplit };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Update an existing split
  ipcMain.handle(
    "splits:update",
    async (
      _,
      { id, updates }: { id: string; updates: Partial<Omit<InboxSplit, "id">> },
    ): Promise<IpcResponse<InboxSplit>> => {
      try {
        const splits = getSplits();
        const index = splits.findIndex((s) => s.id === id);

        if (index === -1) {
          return { success: false, error: `Split with id ${id} not found` };
        }

        const updatedSplit: InboxSplit = {
          ...splits[index],
          ...updates,
        };
        InboxSplitSchema.parse(updatedSplit);

        splits[index] = updatedSplit;
        saveSplits(splits);

        return { success: true, data: updatedSplit };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Delete a split
  ipcMain.handle("splits:delete", async (_, { id }: { id: string }): Promise<IpcResponse<void>> => {
    try {
      const splits = getSplits();
      const newSplits = splits.filter((s) => s.id !== id);

      if (newSplits.length === splits.length) {
        return { success: false, error: `Split with id ${id} not found` };
      }

      saveSplits(newSplits);
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });
}
