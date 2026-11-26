import { ipcMain } from "electron";
import Store from "electron-store";
import { randomUUID } from "crypto";
import { type Snippet, type IpcResponse, SnippetSchema } from "../../shared/types";
import { getDataDir } from "../data-dir";

type SnippetsStore = {
  snippets: Snippet[];
};

let _store: Store<SnippetsStore> | null = null;
function getStore(): Store<SnippetsStore> {
  if (!_store) {
    _store = new Store<SnippetsStore>({
      // Pre-rename Exo name kept: changing it would orphan the existing store file.
      name: "exo-snippets",
      cwd: getDataDir(),
      defaults: {
        snippets: [],
      },
    });
  }
  return _store;
}

function getSnippets(): Snippet[] {
  return getStore().get("snippets");
}

function saveSnippets(snippets: Snippet[]): void {
  getStore().set("snippets", snippets);
}

export function registerSnippetsIpc(): void {
  // Get all snippets
  ipcMain.handle("snippets:get-all", async (): Promise<IpcResponse<Snippet[]>> => {
    try {
      const snippets = getSnippets();
      return { success: true, data: snippets };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  // Save all snippets (replaces existing)
  ipcMain.handle("snippets:save", async (_, snippets: Snippet[]): Promise<IpcResponse<void>> => {
    try {
      for (const snippet of snippets) {
        SnippetSchema.parse(snippet);
      }
      saveSnippets(snippets);
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  // Create a new snippet
  ipcMain.handle(
    "snippets:create",
    async (
      _,
      snippet: Omit<Snippet, "id" | "createdAt" | "updatedAt">,
    ): Promise<IpcResponse<Snippet>> => {
      try {
        const now = Date.now();
        const newSnippet: Snippet = {
          ...snippet,
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        SnippetSchema.parse(newSnippet);

        const snippets = getSnippets();
        snippets.push(newSnippet);
        saveSnippets(snippets);

        return { success: true, data: newSnippet };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Update an existing snippet
  ipcMain.handle(
    "snippets:update",
    async (
      _,
      { id, updates }: { id: string; updates: Partial<Omit<Snippet, "id" | "updatedAt">> },
    ): Promise<IpcResponse<Snippet>> => {
      try {
        const snippets = getSnippets();
        const index = snippets.findIndex((s) => s.id === id);

        if (index === -1) {
          return { success: false, error: `Snippet with id ${id} not found` };
        }

        const updatedSnippet: Snippet = {
          ...snippets[index],
          ...updates,
          updatedAt: Date.now(),
        };
        SnippetSchema.parse(updatedSnippet);

        snippets[index] = updatedSnippet;
        saveSnippets(snippets);

        return { success: true, data: updatedSnippet };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Delete a snippet
  ipcMain.handle(
    "snippets:delete",
    async (_, { id }: { id: string }): Promise<IpcResponse<void>> => {
      try {
        const snippets = getSnippets();
        const newSnippets = snippets.filter((s) => s.id !== id);

        if (newSnippets.length === snippets.length) {
          return { success: false, error: `Snippet with id ${id} not found` };
        }

        saveSnippets(newSnippets);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );
}
