import { snapshotAttachments } from "../services/outbox-service";
import { ipcMain, BrowserWindow } from "electron";
import { randomUUID } from "crypto";
import { archiveThread, getEmailSyncService } from "./sync.ipc";
import {
  getEmail,
  getAccounts,
  saveLocalDraft,
  getLocalDraft,
  getLocalDrafts,
  getLocalDraftRevision,
  deleteLocalDraft,
  updateLocalDraftGmailId,
  getEmailsByThread,
  updateEmailLabelIds,
  getSendAsAliases,
  getSendAsAliasFetchedAt,
  upsertSendAsAliases,
} from "../db";
import type { OutboxItem } from "../db";
import type { GmailClient } from "../services/gmail-client";
import { getConfig } from "./settings.ipc";
import { reminderService } from "../services/reminder-service";
import { outboxService } from "../services/outbox-service";

import { learnFromDraftEdit } from "../services/draft-edit-learner";
import type {
  IpcResponse,
  LocalDraft,
  GmailDraft,
  ComposeMode,
  ReplyInfo,
  SendMessageOptions,
  SendMessageResult,
  SendAsAlias,
} from "../../shared/types";
import { extractThreadNames } from "../utils/address-formatting";
import { computeReplyRecipients } from "../../shared/reply-recipients";
import { createLogger } from "../services/logger";

const log = createLogger("compose-ipc");

/**
 * Escape HTML entities for safe display
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Extract reply info from an email for composing a reply.
 * userEmail is the current account's email so we can exclude the user from recipients.
 * The email body is HTML, so we need to properly quote it.
 */
function extractReplyInfo(
  email: ReturnType<typeof getEmail>,
  mode: ComposeMode,
  userEmail?: string,
): ReplyInfo | null {
  if (!email) return null;

  const { to, cc } = computeReplyRecipients(email, mode, userEmail ? [userEmail] : []);

  // Build subject
  let subject = email.subject;
  if (mode === "forward") {
    if (!subject.toLowerCase().startsWith("fwd:")) {
      subject = `Fwd: ${subject}`;
    }
  } else {
    if (!subject.toLowerCase().startsWith("re:")) {
      subject = `Re: ${subject}`;
    }
  }

  // Build quoted body as proper HTML following Gmail's format:
  // - Reply: Uses <div class="gmail_quote"> wrapper with attribution line outside blockquote
  // - Forward: Uses <div class="gmail_quote"> without blockquote (no visual indentation)
  // See: https://github.com/nylas/nylas-mail/issues/1746
  const dateStr = new Date(email.date).toLocaleString("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const escapedFrom = escapeHtml(email.from);
  const escapedSubject = escapeHtml(email.subject);
  const escapedTo = escapeHtml(email.to);

  // Store original body for display (preserves all HTML)
  const originalBody = email.body ?? "";

  let quotedBody: string;
  let attribution: string;

  if (mode === "forward") {
    // Forward: Gmail uses a div wrapper without blockquote (no visual indentation)
    let attachmentLine = "";
    if (email.attachments?.length) {
      const names = email.attachments.map((a) => escapeHtml(a.filename)).join(", ");
      attachmentLine = `<br>Attachments: ${names}`;
    }
    attribution = `---------- Forwarded message ---------<br>From: <strong>${escapedFrom}</strong><br>Date: ${dateStr}<br>Subject: ${escapedSubject}<br>To: ${escapedTo}${attachmentLine}`;
    quotedBody = `<br><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${attribution}</div><br><br>${email.body ?? ""}</div>`;
  } else {
    // Reply: Gmail uses blockquote inside a gmail_quote wrapper for visual indentation
    // The attribution line comes before the blockquote, not inside it
    attribution = `On ${dateStr}, ${escapedFrom} wrote:`;
    quotedBody = `<br><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${attribution}</div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${email.body ?? ""}</blockquote></div>`;
  }

  return {
    to,
    cc,
    subject,
    threadId: email.threadId,
    inReplyTo: email.id, // Will be replaced with actual Message-ID header
    references: email.id, // Will be replaced with actual References chain
    quotedBody,
    originalBody,
    attribution,
    // Include attachment metadata when forwarding so they can be re-attached
    ...(mode === "forward" &&
      email.attachments?.length && {
        forwardedAttachments: email.attachments,
      }),
  };
}

/**
 * Mark all messages in a thread as read after sending a reply.
 * Uses Gmail's threads.modify API (single call for the whole thread),
 * then updates local DB to match. Fire-and-forget — errors are logged
 * but don't affect the send result.
 */
async function markThreadAsReadAfterSend(
  client: { markThreadAsRead(threadId: string): Promise<void> },
  threadId: string,
  accountId: string,
): Promise<void> {
  try {
    await client.markThreadAsRead(threadId);

    // Update local DB to remove UNREAD label from all thread messages
    const threadEmails = getEmailsByThread(threadId, accountId);
    for (const email of threadEmails) {
      const labels = email.labelIds || [];
      if (labels.includes("UNREAD")) {
        updateEmailLabelIds(
          email.id,
          labels.filter((l) => l !== "UNREAD"),
        );
      }
    }
  } catch (error) {
    // Non-critical — the send succeeded, read status will sync eventually
    log.error({ err: error }, "[Compose] Failed to mark thread as read after send");
  }
}

/** Notify renderer that draft-edit learning produced results */
function notifyDraftEditLearned(payload: {
  promoted: Array<{ id: string; content: string; scope: string; scopeValue: string | null }>;
  draftMemoriesCreated: number;
  draftMemoryIds: string[];
}): void {
  const windows = BrowserWindow.getAllWindows();
  const win = windows.length > 0 ? windows[0] : null;
  if (!win) return;
  win.webContents.send("draft-edit:learned", payload);
}

export function registerComposeIpc(): void {
  // Send a new message
  ipcMain.handle(
    "compose:send",
    async (
      _,
      options: SendMessageOptions & { accountId: string },
    ): Promise<IpcResponse<SendMessageResult>> => {
      // Augment recipientNames from thread context so MIME addresses include display names.
      // Build a new options object to avoid mutating the IPC argument.
      if (options.threadId) {
        const threadEmails = getEmailsByThread(options.threadId, options.accountId);
        const threadNames = extractThreadNames(threadEmails);
        // Merge: renderer-provided names take priority over thread-derived names
        options = { ...options, recipientNames: { ...threadNames, ...options.recipientNames } };
      }

      try {
        return { success: true, data: await outboxService.queue(options) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Could not save outgoing mail",
        };
      }
    },
  );

  // All post-send work is downstream of a confirmed Gmail ID, including after restart.
  outboxService.on(
    "sent",
    (result: { threadId: string }, item: OutboxItem, client: GmailClient) => {
      if (item.delivery?.remindAt && result.threadId) {
        try {
          reminderService.set(item.accountId, result.threadId, item.delivery.remindAt);
        } catch (err) {
          log.warn({ err }, "Could not set reminder");
        }
      }
      if (!item.threadId || item.delivery?.isForward) return;
      const { threadId, accountId } = item;
      void markThreadAsReadAfterSend(client, threadId, accountId);
      if (item.delivery?.archiveThreadId === threadId)
        void archiveThread(accountId, threadId).catch((err) => log.warn({ err }, "Archive failed"));
      void learnFromDraftEdit({
        learn: getConfig().learnFromEdits,
        threadId,
        accountId,
        sentBodyHtml: item.bodyHtml,
        sentBodyText: item.bodyText,
      })
        .then((data) => {
          if (data && (data.promoted.length || data.draftMemoriesCreated))
            notifyDraftEditLearned(data);
        })
        .catch((err) => log.warn({ err }, "Draft learning failed"));
    },
  );

  // Save a draft locally
  ipcMain.handle(
    "compose:save-local-draft",
    async (
      _,
      draft: Omit<LocalDraft, "id" | "createdAt" | "updatedAt">,
    ): Promise<IpcResponse<LocalDraft>> => {
      try {
        const now = Date.now();
        const fullDraft: LocalDraft = {
          ...draft,
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };

        fullDraft.attachments = await snapshotAttachments(fullDraft.attachments);
        saveLocalDraft(fullDraft);
        return { success: true, data: fullDraft };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to save draft",
        };
      }
    },
  );

  // Update an existing local draft
  ipcMain.handle(
    "compose:update-local-draft",
    async (
      _,
      {
        draftId,
        updates,
        expectedUpdatedAt,
      }: { draftId: string; updates: Partial<LocalDraft>; expectedUpdatedAt?: number },
    ): Promise<IpcResponse<LocalDraft | null>> => {
      try {
        // A send may begin while an autosave is reading attachments. Check the
        // revision again before writing so that save can't replace a later edit.
        const revision = expectedUpdatedAt ?? getLocalDraftRevision(draftId);
        const attachments = await snapshotAttachments(updates.attachments);
        const existing = getLocalDraft(draftId);
        if (!existing || existing.updatedAt !== revision) {
          return { success: true, data: null };
        }
        const updated: LocalDraft = {
          ...existing,
          ...updates,
          attachments: "attachments" in updates ? attachments : existing.attachments,
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: Math.max(Date.now(), existing.updatedAt + 1),
        };
        saveLocalDraft(updated);
        return { success: true, data: updated };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to update draft",
        };
      }
    },
  );

  // Get a local draft
  ipcMain.handle(
    "compose:get-local-draft",
    async (_, { draftId }: { draftId: string }): Promise<IpcResponse<LocalDraft | null>> => {
      try {
        const draft = getLocalDraft(draftId);
        return { success: true, data: draft };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get draft",
        };
      }
    },
  );

  // List local drafts
  ipcMain.handle(
    "compose:list-local-drafts",
    async (_, { accountId }: { accountId?: string }): Promise<IpcResponse<LocalDraft[]>> => {
      try {
        const drafts = getLocalDrafts(accountId);
        return { success: true, data: drafts };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to list drafts",
        };
      }
    },
  );

  // Delete a local draft
  ipcMain.handle(
    "compose:delete-local-draft",
    async (
      _,
      { draftId, expectedUpdatedAt }: { draftId: string; expectedUpdatedAt?: number },
    ): Promise<IpcResponse<boolean>> => {
      try {
        return { success: true, data: deleteLocalDraft(draftId, expectedUpdatedAt) };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to delete draft",
        };
      }
    },
  );

  // Save draft to Gmail
  ipcMain.handle(
    "compose:save-gmail-draft",
    async (
      _,
      { localDraftId, accountId }: { localDraftId: string; accountId: string },
    ): Promise<IpcResponse<{ gmailDraftId: string }>> => {
      try {
        const draft = getLocalDraft(localDraftId);
        if (draft?.pendingForward) {
          return { success: false, error: "Resolve forwarded attachments before syncing." };
        }
        if (!draft) {
          return { success: false, error: "Local draft not found" };
        }

        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const result = await client.createFullDraft({
          to: draft.to,
          cc: draft.cc,
          bcc: draft.bcc,
          subject: draft.subject,
          bodyHtml: draft.bodyHtml,
          bodyText: draft.bodyText,
          threadId: draft.threadId,
          inReplyTo: draft.inReplyTo,
          references: draft.references,
          attachments: draft.attachments,
          from: draft.fromAddress,
        });

        // Update local draft with Gmail ID
        updateLocalDraftGmailId(localDraftId, result.id);

        return { success: true, data: { gmailDraftId: result.id } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to save Gmail draft",
        };
      }
    },
  );

  // Send an existing Gmail draft
  ipcMain.handle(
    "compose:send-gmail-draft",
    async (
      _,
      { gmailDraftId, accountId }: { gmailDraftId: string; accountId: string },
    ): Promise<IpcResponse<{ id: string; threadId: string }>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const result = await client.sendDraft(gmailDraftId);

        // Mark thread as read after sending a draft reply
        if (result.threadId) {
          markThreadAsReadAfterSend(client, result.threadId, accountId);
        }

        return { success: true, data: result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to send draft",
        };
      }
    },
  );

  // List Gmail drafts
  ipcMain.handle(
    "compose:list-gmail-drafts",
    async (
      _,
      { accountId, maxResults }: { accountId: string; maxResults?: number },
    ): Promise<IpcResponse<GmailDraft[]>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const drafts = await client.listDrafts(maxResults);
        return { success: true, data: drafts };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to list Gmail drafts",
        };
      }
    },
  );

  // Get a Gmail draft
  ipcMain.handle(
    "compose:get-gmail-draft",
    async (
      _,
      { gmailDraftId, accountId }: { gmailDraftId: string; accountId: string },
    ): Promise<IpcResponse<GmailDraft | null>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        const draft = await client.getDraft(gmailDraftId);
        return { success: true, data: draft };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get Gmail draft",
        };
      }
    },
  );

  // Delete a Gmail draft
  ipcMain.handle(
    "compose:delete-gmail-draft",
    async (
      _,
      { gmailDraftId, accountId }: { gmailDraftId: string; accountId: string },
    ): Promise<IpcResponse<void>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        await client.deleteDraft(gmailDraftId);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to delete Gmail draft",
        };
      }
    },
  );

  // Get reply info for an email
  ipcMain.handle(
    "compose:get-reply-info",
    async (
      _,
      { emailId, mode, accountId }: { emailId: string; mode: ComposeMode; accountId: string },
    ): Promise<IpcResponse<ReplyInfo | null>> => {
      try {
        const email = getEmail(emailId);
        if (!email) {
          return { success: false, error: "Email not found" };
        }

        const account = getAccounts().find((a) => a.id === accountId);
        const replyInfo = extractReplyInfo(email, mode, account?.email);

        // Try to get actual Message-ID and References headers from Gmail
        if (replyInfo) {
          const syncService = getEmailSyncService();
          const client = syncService.getClientForAccount(accountId);
          if (client) {
            try {
              const headers = await client.getMessageHeaders(emailId);
              if (headers) {
                replyInfo.inReplyTo = headers.messageId;
                replyInfo.references = headers.references
                  ? `${headers.references} ${headers.messageId}`
                  : headers.messageId;
              }
            } catch {
              // Fall back to email ID if headers fetch fails
            }
          }
        }

        return { success: true, data: replyInfo };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to get reply info",
        };
      }
    },
  );

  // Email actions (archive, trash, star, read)
  ipcMain.handle(
    "compose:archive",
    async (
      _,
      { messageId, accountId }: { messageId: string; accountId: string },
    ): Promise<IpcResponse<void>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        await client.archiveMessage(messageId);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to archive message",
        };
      }
    },
  );

  ipcMain.handle(
    "compose:trash",
    async (
      _,
      { messageId, accountId }: { messageId: string; accountId: string },
    ): Promise<IpcResponse<void>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        await client.trashMessage(messageId);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to trash message",
        };
      }
    },
  );

  ipcMain.handle(
    "compose:star",
    async (
      _,
      { messageId, accountId, starred }: { messageId: string; accountId: string; starred: boolean },
    ): Promise<IpcResponse<void>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        await client.setStarred(messageId, starred);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to star message",
        };
      }
    },
  );

  ipcMain.handle(
    "compose:mark-read",
    async (
      _,
      { messageId, accountId, read }: { messageId: string; accountId: string; read: boolean },
    ): Promise<IpcResponse<void>> => {
      try {
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          return { success: false, error: `No client for account ${accountId}` };
        }

        await client.setRead(messageId, read);
        return { success: true, data: undefined };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to mark message as read",
        };
      }
    },
  );

  // Fetch send-as aliases for an account (cached with 1h TTL)
  const SEND_AS_CACHE_TTL_MS = 60 * 60 * 1000;
  ipcMain.handle(
    "compose:get-send-as-aliases",
    async (_, { accountId }: { accountId: string }): Promise<IpcResponse<SendAsAlias[]>> => {
      try {
        // Check cache freshness
        const fetchedAt = getSendAsAliasFetchedAt(accountId);
        if (fetchedAt && Date.now() - fetchedAt < SEND_AS_CACHE_TTL_MS) {
          return { success: true, data: getSendAsAliases(accountId) };
        }

        // Fetch fresh from Gmail API
        const syncService = getEmailSyncService();
        const client = syncService.getClientForAccount(accountId);
        if (!client) {
          // Offline or no client — return cached if available
          const cached = getSendAsAliases(accountId);
          return { success: true, data: cached };
        }

        const aliases = await client.fetchSendAsAliases();
        upsertSendAsAliases(accountId, aliases);
        return { success: true, data: aliases };
      } catch (error) {
        // Fall back to cache on API error
        const cached = getSendAsAliases(accountId);
        if (cached.length > 0) {
          return { success: true, data: cached };
        }
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to fetch send-as aliases",
        };
      }
    },
  );
}
