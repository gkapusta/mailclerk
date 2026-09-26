import { ipcMain } from "electron";
import { GmailClient } from "../services/gmail-client";
import { saveEmail, getEmailIds, getInboxEmails, getEmail, saveAccount, getAccounts } from "../db";
import { getAiBackendStatus } from "../services/ai-backend-status";
import { getConfig } from "./settings.ipc";
import type { IpcResponse, DashboardEmail } from "../../shared/types";
import { createLogger } from "../services/logger";

const log = createLogger("gmail-ipc");

const gmailClients = new Map<string, GmailClient>();

// Track the client used during initial OAuth so it can be cancelled
let pendingOAuthClient: GmailClient | null = null;

function resolveTargetAccountId(accountId?: string): string {
  const trimmedAccountId = accountId?.trim();
  const accounts = getAccounts();

  if (trimmedAccountId && accounts.some((account) => account.id === trimmedAccountId)) {
    return trimmedAccountId;
  }

  const fallbackAccount = accounts.find((account) => account.isPrimary) ?? accounts[0];
  const fallbackId = fallbackAccount?.id ?? "default";

  if (trimmedAccountId) {
    log.warn(
      `[Gmail] Requested account "${trimmedAccountId}" not found, falling back to "${fallbackId}"`,
    );
  }

  return fallbackId;
}

export async function getClient(accountId = "default"): Promise<GmailClient> {
  const existing = gmailClients.get(accountId);
  if (existing) {
    return existing;
  }

  const client = new GmailClient(accountId);
  await client.connect();
  gmailClients.set(accountId, client);
  return client;
}

export function registerGmailIpc(): void {
  // Check authentication status
  ipcMain.handle(
    "gmail:check-auth",
    async (): Promise<
      IpcResponse<{
        hasCredentials: boolean;
        hasTokens: boolean;
        hasLlmProvider: boolean;
      }>
    > => {
      try {
        const client = new GmailClient();
        // Any one working backend is enough to use the app; Settings → AI
        // shows which features need which.
        const status = await getAiBackendStatus(getConfig().openrouterApiKey);
        return {
          success: true,
          data: {
            hasCredentials: client.hasCredentials(),
            hasTokens: client.hasTokens(),
            hasLlmProvider:
              status.openrouter.configured || status.claude.loggedIn || status.codex.loggedIn,
          },
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Save credentials
  ipcMain.handle(
    "gmail:save-credentials",
    async (
      _,
      { clientId, clientSecret }: { clientId: string; clientSecret: string },
    ): Promise<IpcResponse<void>> => {
      try {
        const client = new GmailClient();
        await client.saveCredentials(clientId, clientSecret);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Start OAuth flow
  ipcMain.handle("gmail:start-oauth", async (): Promise<IpcResponse<void>> => {
    try {
      // Reset clients to force re-auth
      gmailClients.clear();

      // Create the client manually so we can track it for cancellation
      const client = new GmailClient("default");
      pendingOAuthClient = client;
      await client.connect();
      gmailClients.set("default", client);
      pendingOAuthClient = null;

      // Get the user's profile to save the account
      const profile = await client.getProfile();
      const accountId = client.getAccountId();

      // Save the account to the database if not already saved
      const existingAccounts = getAccounts();
      const alreadyExists = existingAccounts.some(
        (a) => a.id === accountId || a.email === profile.emailAddress,
      );

      if (!alreadyExists) {
        const displayName = await client.fetchDisplayName();
        const isPrimary = existingAccounts.length === 0;
        saveAccount(accountId, profile.emailAddress, displayName ?? undefined, isPrimary);
        log.info(`[OAuth] Saved new account: ${profile.emailAddress} (${accountId})`);
      }

      return { success: true, data: undefined };
    } catch (error) {
      pendingOAuthClient = null;
      return {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  });

  // Cancel an in-progress initial OAuth flow
  ipcMain.handle("gmail:cancel-oauth", async (): Promise<void> => {
    if (pendingOAuthClient) {
      pendingOAuthClient.abortOAuth();
      pendingOAuthClient = null;
    }
  });

  // Fetch inbox emails
  ipcMain.handle(
    "gmail:fetch-unread",
    async (
      _,
      { maxResults, accountId }: { maxResults?: number; accountId?: string },
    ): Promise<IpcResponse<DashboardEmail[]>> => {
      try {
        const resolvedAccountId = resolveTargetAccountId(accountId);
        const client = await getClient(resolvedAccountId);

        // Search for all emails in inbox (most recent first)
        const { results: searchResults } = await client.searchEmails("in:inbox", maxResults || 100);

        // Get existing email IDs from DB (fast - just IDs, not full emails)
        const existingIds = getEmailIds(resolvedAccountId);

        // Fetch full email content for new emails only
        let newEmailCount = 0;
        for (const result of searchResults) {
          if (!existingIds.has(result.id)) {
            const email = await client.readEmail(result.id);
            if (email) {
              saveEmail(email, resolvedAccountId);
              newEmailCount++;
            }
          }
        }

        if (newEmailCount > 0) {
          log.info(`[Gmail] Fetched ${newEmailCount} new emails`);
        }

        // Get ALL inbox emails from DB (not just the ones from this API call)
        // Return ALL inbox emails from DB (not just the ones from this API call)
        // Analysis is handled by the prefetch service via processAllPending()
        return { success: true, data: getInboxEmails(resolvedAccountId) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Get single email
  ipcMain.handle(
    "gmail:get-email",
    async (_, { emailId }: { emailId: string }): Promise<IpcResponse<DashboardEmail>> => {
      try {
        const email = getEmail(emailId);
        if (!email) {
          return { success: false, error: "Email not found" };
        }
        return { success: true, data: email };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Create draft in Gmail
  ipcMain.handle(
    "gmail:create-draft",
    async (
      _,
      {
        emailId,
        body,
        cc,
        bcc,
        accountId,
      }: { emailId: string; body: string; cc?: string[]; bcc?: string[]; accountId?: string },
    ): Promise<IpcResponse<{ draftId: string }>> => {
      try {
        const resolvedAccountId = resolveTargetAccountId(accountId);
        const client = await getClient(resolvedAccountId);
        const email = getEmail(emailId);

        if (!email) {
          return { success: false, error: "Email not found" };
        }

        const fromMatch = email.from.match(/<([^>]+)>/);
        const replyTo = fromMatch ? fromMatch[1] : email.from;

        // Format subject
        const subject = email.subject.startsWith("Re:") ? email.subject : `Re: ${email.subject}`;

        const result = await client.createDraft({
          to: replyTo,
          subject,
          body,
          threadId: email.threadId,
          cc,
          bcc,
        });

        // Update draft in database
        const { updateDraftStatus } = await import("../db");
        updateDraftStatus(emailId, "created", result.id);

        return { success: true, data: { draftId: result.id } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );
}
