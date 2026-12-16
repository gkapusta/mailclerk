import { randomUUID } from "node:crypto";
import { getDatabase, saveLocalDraft, type OutboxItem, type ScheduledMessageRow } from "../db";
import type { LocalDraft } from "../../shared/types";

// Keep the original queued message recoverable if saving the editable copy fails.
export function recoverDraft(row: OutboxItem | ScheduledMessageRow, release: () => void) {
  const now = Date.now();
  const draft: LocalDraft = {
    id: randomUUID(),
    accountId: row.accountId,
    fromAddress: row.from,
    to: row.to,
    cc: row.cc,
    bcc: row.bcc,
    subject: row.subject,
    bodyHtml: row.bodyHtml,
    bodyText: row.bodyText,
    attachments: row.attachments,
    threadId: row.threadId,
    inReplyTo: row.inReplyTo,
    references: row.references,
    isReply: row.type === "reply" && !row.delivery?.isForward,
    isForward: !!row.delivery?.isForward,
    prepared: true,
    archiveThreadId: row.delivery?.archiveThreadId,
    remindAt: row.delivery?.remindAt,
    recipientNames: row.delivery?.recipientNames,
    createdAt: now,
    updatedAt: now,
  };
  getDatabase().transaction(() => {
    saveLocalDraft(draft);
    release();
  })();
  return draft;
}
