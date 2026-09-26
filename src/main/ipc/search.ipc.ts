import { ipcMain } from "electron";
import {
  searchEmails,
  getSearchSuggestions,
  getContactSuggestions,
  rebuildSearchIndex,
  type SearchResult,
  type SearchOptions,
} from "../db";
import type { IpcResponse, ContactSuggestion } from "../../shared/types";

export function registerSearchIpc(): void {
  // Search emails using FTS5
  ipcMain.handle(
    "search:query",
    async (
      _,
      { query, options }: { query: string; options?: SearchOptions },
    ): Promise<IpcResponse<SearchResult[]>> => {
      try {
        const results = searchEmails(query, options);
        return { success: true, data: results };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Search failed",
        };
      }
    },
  );

  // Get search suggestions
  ipcMain.handle(
    "search:suggestions",
    async (
      _,
      { query, limit }: { query: string; limit?: number },
    ): Promise<IpcResponse<string[]>> => {
      try {
        const suggestions = getSearchSuggestions(query, limit);
        return { success: true, data: suggestions };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get suggestions",
        };
      }
    },
  );

  // Contact suggestions for email autocomplete
  ipcMain.handle(
    "contacts:suggest",
    async (
      _,
      { query, limit }: { query: string; limit?: number },
    ): Promise<IpcResponse<ContactSuggestion[]>> => {
      try {
        const suggestions = getContactSuggestions(query, limit);
        return { success: true, data: suggestions };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get contact suggestions",
        };
      }
    },
  );

  // Rebuild search index (admin operation)
  ipcMain.handle("search:rebuild-index", async (): Promise<IpcResponse<void>> => {
    try {
      rebuildSearchIndex();
      return { success: true, data: undefined };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to rebuild index",
      };
    }
  });
}
