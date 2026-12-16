import { getDatabase } from "./index";
import type { SendMessageOptions } from "../../shared/types";

export type DeliveryOptions = Pick<
  SendMessageOptions,
  "isForward" | "remindAt" | "archiveThreadId" | "recipientNames"
> & { scheduledId?: string };
export type OutboxStatus = "pending" | "sending" | "sent" | "failed";
type OutboxType = "send" | "reply";

export type OutboxItem = {
  id: string;
  accountId: string;
  type: OutboxType;
  threadId?: string;
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyHtml: string;
  bodyText?: string;
  inReplyTo?: string;
  references?: string;
  dueAt?: number;
  delivery?: DeliveryOptions;
  attachments?: Array<{
    filename: string;
    mimeType: string;
    path?: string;
    content?: string;
    size?: number;
  }>;
  status: OutboxStatus;
  errorMessage?: string;
  retryCount: number;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
};

export type OutboxStats = {
  pending: number;
  sending: number;
  failed: number;
  total: number;
};

export function insertOutboxMessage(
  item: Omit<OutboxItem, "status" | "retryCount" | "updatedAt" | "sentAt" | "errorMessage">,
): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO outbox (
      id, account_id, type, thread_id, to_addresses, cc_addresses, bcc_addresses,
      subject, body_html, body_text, in_reply_to, references_header,
      attachments, from_address, delivery, due_at, status, retry_count, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)
  `);
  const now = Date.now();
  stmt.run(
    item.id,
    item.accountId,
    item.type,
    item.threadId || null,
    JSON.stringify(item.to),
    item.cc ? JSON.stringify(item.cc) : null,
    item.bcc ? JSON.stringify(item.bcc) : null,
    item.subject,
    item.bodyHtml,
    item.bodyText || null,
    item.inReplyTo || null,
    item.references || null,
    item.attachments ? JSON.stringify(item.attachments) : null,
    item.from || null,
    JSON.stringify(item.delivery ?? {}),
    item.dueAt ?? 0,
    item.createdAt,
    now,
  );
}

export function getOutboxStats(accountId?: string): OutboxStats {
  const db = getDatabase();
  let query = `
    SELECT status, COUNT(*) as count
    FROM outbox
  `;
  if (accountId) {
    query += ` WHERE account_id = ?`;
  }
  query += ` GROUP BY status`;

  const stmt = db.prepare(query);
  const rows = accountId ? stmt.all(accountId) : stmt.all();

  const stats: OutboxStats = { pending: 0, sending: 0, failed: 0, total: 0 };
  for (const row of rows as { status: string; count: number }[]) {
    if (row.status === "pending") stats.pending = row.count;
    else if (row.status === "sending") stats.sending = row.count;
    else if (row.status === "failed") stats.failed = row.count;
    if (row.status !== "sent") stats.total += row.count;
  }
  return stats;
}

export function getPendingOutbox(accountId?: string, limit: number = 10): OutboxItem[] {
  const db = getDatabase();
  let query = `
    SELECT id, account_id as accountId, type, thread_id as threadId,
           to_addresses as toAddresses, cc_addresses as ccAddresses, bcc_addresses as bccAddresses,
           subject, body_html as bodyHtml, body_text as bodyText,
           in_reply_to as inReplyTo, references_header as referencesHeader, attachments,
           from_address as fromAddress, delivery, due_at as dueAt,
           status, error_message as errorMessage, retry_count as retryCount,
           created_at as createdAt, updated_at as updatedAt, sent_at as sentAt
    FROM outbox
    WHERE status = 'pending' AND due_at <= ?
  `;
  if (accountId) {
    query += ` AND account_id = ?`;
  }
  query += ` ORDER BY created_at ASC LIMIT ?`;

  const stmt = db.prepare(query);
  const rows = accountId ? stmt.all(Date.now(), accountId, limit) : stmt.all(Date.now(), limit);
  return (rows as Record<string, unknown>[]).map(rowToOutboxItem);
}

export function getOutboxItems(accountId?: string): OutboxItem[] {
  const db = getDatabase();
  let query = `
    SELECT id, account_id as accountId, type, thread_id as threadId,
           to_addresses as toAddresses, cc_addresses as ccAddresses, bcc_addresses as bccAddresses,
           subject, body_html as bodyHtml, body_text as bodyText,
           in_reply_to as inReplyTo, references_header as referencesHeader, attachments,
           from_address as fromAddress, delivery, due_at as dueAt,
           status, error_message as errorMessage, retry_count as retryCount,
           created_at as createdAt, updated_at as updatedAt, sent_at as sentAt
    FROM outbox
    WHERE status != 'sent'
  `;
  if (accountId) {
    query += ` AND account_id = ?`;
  }
  query += ` ORDER BY created_at DESC`;

  const stmt = db.prepare(query);
  const rows = accountId ? stmt.all(accountId) : stmt.all();
  return (rows as Record<string, unknown>[]).map(rowToOutboxItem);
}

export function getOutboxItem(id: string): OutboxItem | null {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT id, account_id as accountId, type, thread_id as threadId,
           to_addresses as toAddresses, cc_addresses as ccAddresses, bcc_addresses as bccAddresses,
           subject, body_html as bodyHtml, body_text as bodyText,
           in_reply_to as inReplyTo, references_header as referencesHeader, attachments,
           from_address as fromAddress, delivery, due_at as dueAt,
           status, error_message as errorMessage, retry_count as retryCount,
           created_at as createdAt, updated_at as updatedAt, sent_at as sentAt
    FROM outbox
    WHERE id = ?
  `);
  const row = stmt.get(id) as Record<string, unknown> | undefined;
  return row ? rowToOutboxItem(row) : null;
}

export function updateOutboxStatus(
  id: string,
  status: OutboxStatus,
  errorMessage?: string,
  incrementRetry: boolean = false,
): void {
  const db = getDatabase();
  const now = Date.now();

  if (status === "sent") {
    db.prepare(
      `
      UPDATE outbox SET attachments=NULL, body_html='', body_text=NULL, delivery=NULL, status = ?, sent_at = ?, updated_at = ?, error_message = NULL
      WHERE id = ?
    `,
    ).run(status, now, now, id);
  } else if (incrementRetry) {
    db.prepare(
      `
      UPDATE outbox SET status = ?, error_message = ?, retry_count = retry_count + 1, updated_at = ?
      WHERE id = ?
    `,
    ).run(status, errorMessage || null, now, id);
  } else {
    db.prepare(
      `
      UPDATE outbox SET status = ?, error_message = ?, updated_at = ?
      WHERE id = ?
    `,
    ).run(status, errorMessage || null, now, id);
  }
}

export function deleteOutboxItem(id: string): void {
  const db = getDatabase();
  db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
}

function rowToOutboxItem(row: Record<string, unknown>): OutboxItem {
  // SQLite returns NULL for missing/optional columns; coerce to undefined at the boundary.
  return {
    id: row.id as string,
    delivery: row.delivery ? JSON.parse(String(row.delivery)) : undefined,
    accountId: row.accountId as string,
    type: row.type as OutboxType,
    dueAt: Number(row.dueAt),
    threadId: (row.threadId as string | null) ?? undefined,
    from: (row.fromAddress as string | null) ?? undefined,
    to: JSON.parse(row.toAddresses as string) as string[],
    cc: row.ccAddresses ? (JSON.parse(row.ccAddresses as string) as string[]) : undefined,
    bcc: row.bccAddresses ? (JSON.parse(row.bccAddresses as string) as string[]) : undefined,
    subject: row.subject as string,
    bodyHtml: row.bodyHtml as string,
    bodyText: (row.bodyText as string | null) ?? undefined,
    inReplyTo: (row.inReplyTo as string | null) ?? undefined,
    references: (row.referencesHeader as string | null) ?? undefined,
    attachments: row.attachments ? JSON.parse(row.attachments as string) : undefined,
    status: row.status as OutboxStatus,
    errorMessage: (row.errorMessage as string | null) ?? undefined,
    retryCount: row.retryCount as number,
    createdAt: row.createdAt as number,
    updatedAt: row.updatedAt as number,
    sentAt: (row.sentAt as number | null) ?? undefined,
  };
}

export type ScheduledMessageStatus = "scheduled" | "sending" | "sent" | "failed" | "cancelled";

export type ScheduledMessageRow = {
  id: string;
  accountId: string;
  type: "send" | "reply";
  threadId?: string;
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyHtml: string;
  bodyText?: string;
  inReplyTo?: string;
  references?: string;
  delivery?: DeliveryOptions;
  attachments?: SendMessageOptions["attachments"];
  scheduledAt: number;
  status: ScheduledMessageStatus;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
};

export function insertScheduledMessage(
  item: Omit<ScheduledMessageRow, "status" | "updatedAt" | "sentAt" | "errorMessage">,
): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO scheduled_messages (
      id, account_id, type, thread_id, to_addresses, cc_addresses, bcc_addresses,
      subject, body_html, body_text, in_reply_to, references_header,
      attachments, from_address, delivery, scheduled_at, status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)
  `);
  const now = Date.now();
  stmt.run(
    item.id,
    item.accountId,
    item.type,
    item.threadId || null,
    JSON.stringify(item.to),
    item.cc ? JSON.stringify(item.cc) : null,
    item.bcc ? JSON.stringify(item.bcc) : null,
    item.subject,
    item.bodyHtml,
    item.bodyText || null,
    item.inReplyTo || null,
    item.references || null,
    item.attachments?.length ? JSON.stringify(item.attachments) : null,
    item.from || null,
    JSON.stringify(item.delivery ?? {}),
    item.scheduledAt,
    item.createdAt,
    now,
  );
}

export function getDueScheduledMessages(limit: number = 10): ScheduledMessageRow[] {
  const db = getDatabase();
  const now = Date.now();
  const stmt = db.prepare(`
    SELECT id, account_id as accountId, type, thread_id as threadId,
           to_addresses as toAddresses, cc_addresses as ccAddresses, bcc_addresses as bccAddresses,
           subject, body_html as bodyHtml, body_text as bodyText,
           in_reply_to as inReplyTo, references_header as referencesHeader,
           attachments, from_address as fromAddress, delivery,
           scheduled_at as scheduledAt, status, error_message as errorMessage,
           created_at as createdAt, updated_at as updatedAt, sent_at as sentAt
    FROM scheduled_messages
    WHERE status = 'scheduled' AND scheduled_at <= ?
    ORDER BY scheduled_at ASC
    LIMIT ?
  `);
  const rows = stmt.all(now, limit) as Record<string, unknown>[];
  return rows.map(rowToScheduledMessage);
}

export function getScheduledMessages(accountId?: string): ScheduledMessageRow[] {
  const db = getDatabase();
  let query = `
    SELECT id, account_id as accountId, type, thread_id as threadId,
           to_addresses as toAddresses, cc_addresses as ccAddresses, bcc_addresses as bccAddresses,
           subject, body_html as bodyHtml, body_text as bodyText,
           in_reply_to as inReplyTo, references_header as referencesHeader,
           attachments, from_address as fromAddress, delivery,
           scheduled_at as scheduledAt, status, error_message as errorMessage,
           created_at as createdAt, updated_at as updatedAt, sent_at as sentAt
    FROM scheduled_messages
    WHERE status = 'scheduled'
  `;
  if (accountId) {
    query += ` AND account_id = ?`;
  }
  query += ` ORDER BY scheduled_at ASC`;

  const stmt = db.prepare(query);
  const rows = accountId ? stmt.all(accountId) : stmt.all();
  return (rows as Record<string, unknown>[]).map(rowToScheduledMessage);
}

export function getScheduledMessage(id: string): ScheduledMessageRow | null {
  const db = getDatabase();
  const stmt = db.prepare(`
    SELECT id, account_id as accountId, type, thread_id as threadId,
           to_addresses as toAddresses, cc_addresses as ccAddresses, bcc_addresses as bccAddresses,
           subject, body_html as bodyHtml, body_text as bodyText,
           in_reply_to as inReplyTo, references_header as referencesHeader,
           attachments, from_address as fromAddress, delivery,
           scheduled_at as scheduledAt, status, error_message as errorMessage,
           created_at as createdAt, updated_at as updatedAt, sent_at as sentAt
    FROM scheduled_messages
    WHERE id = ?
  `);
  const row = stmt.get(id) as Record<string, unknown> | undefined;
  return row ? rowToScheduledMessage(row) : null;
}

export function updateScheduledMessageStatus(
  id: string,
  status: ScheduledMessageStatus,
  errorMessage?: string,
): void {
  const db = getDatabase();
  const now = Date.now();

  if (status === "sent") {
    db.prepare(
      `
      UPDATE scheduled_messages SET attachments=NULL,body_html='',body_text=NULL,delivery=NULL,status = ?, sent_at = ?, updated_at = ?, error_message = NULL
      WHERE id = ?
    `,
    ).run(status, now, now, id);
  } else {
    db.prepare(
      `
      UPDATE scheduled_messages SET status = ?, error_message = ?, updated_at = ?
      WHERE id = ?
    `,
    ).run(status, errorMessage || null, now, id);
  }
}

export function updateScheduledMessageTime(id: string, scheduledAt: number): void {
  const db = getDatabase();
  db.prepare(
    `
    UPDATE scheduled_messages SET scheduled_at = ?, updated_at = ?
    WHERE id = ? AND status = 'scheduled'
  `,
  ).run(scheduledAt, Date.now(), id);
}

export function deleteScheduledMessage(id: string): void {
  const db = getDatabase();
  db.prepare("DELETE FROM scheduled_messages WHERE id = ?").run(id);
}

export function getScheduledMessageStats(accountId?: string): { scheduled: number; total: number } {
  const db = getDatabase();
  let query = `
    SELECT status, COUNT(*) as count
    FROM scheduled_messages
    WHERE status IN ('scheduled', 'sending')
  `;
  if (accountId) {
    query += ` AND account_id = ?`;
  }
  query += ` GROUP BY status`;

  const stmt = db.prepare(query);
  const rows = accountId ? stmt.all(accountId) : stmt.all();

  let scheduled = 0;
  let total = 0;
  for (const row of rows as { status: string; count: number }[]) {
    if (row.status === "scheduled") scheduled = row.count;
    total += row.count;
  }
  return { scheduled, total };
}

function rowToScheduledMessage(row: Record<string, unknown>): ScheduledMessageRow {
  // SQLite returns NULL for missing/optional columns; coerce to undefined at the boundary.
  return {
    id: row.id as string,
    delivery: row.delivery ? JSON.parse(String(row.delivery)) : undefined,
    accountId: row.accountId as string,
    type: row.type as "send" | "reply",
    threadId: (row.threadId as string | null) ?? undefined,
    from: (row.fromAddress as string | null) ?? undefined,
    to: JSON.parse(row.toAddresses as string) as string[],
    cc: row.ccAddresses ? (JSON.parse(row.ccAddresses as string) as string[]) : undefined,
    bcc: row.bccAddresses ? (JSON.parse(row.bccAddresses as string) as string[]) : undefined,
    subject: row.subject as string,
    bodyHtml: row.bodyHtml as string,
    bodyText: (row.bodyText as string | null) ?? undefined,
    inReplyTo: (row.inReplyTo as string | null) ?? undefined,
    references: (row.referencesHeader as string | null) ?? undefined,
    attachments: row.attachments
      ? (JSON.parse(row.attachments as string) as SendMessageOptions["attachments"])
      : undefined,
    scheduledAt: row.scheduledAt as number,
    status: row.status as ScheduledMessageStatus,
    errorMessage: (row.errorMessage as string | null) ?? undefined,
    createdAt: row.createdAt as number,
    updatedAt: row.updatedAt as number,
    sentAt: (row.sentAt as number | null) ?? undefined,
  };
}

export function nextDeliveryAt(): number | null {
  const row = getDatabase()
    .prepare("SELECT MIN(due_at) AS due FROM outbox WHERE status='pending'")
    .get() as { due: number | null };
  return row.due;
}

export function recoverDeliveries() {
  // A crash between Gmail accepting a send and the local commit requires reconciliation.
  const db = getDatabase();
  db.prepare(
    "UPDATE outbox SET status='pending', error_message='Check delivery' WHERE status='sending'",
  ).run();
  // Older builds sent scheduled mail directly, without a stable Message-ID.
  // Never resend an interrupted legacy delivery automatically.
  db.prepare(
    "UPDATE scheduled_messages SET status='failed',error_message='Check Sent before retrying' WHERE status='sending' AND NOT EXISTS (SELECT 1 FROM outbox WHERE outbox.id=scheduled_messages.id)",
  ).run();
}

export function transferScheduled(item: ScheduledMessageRow) {
  const db = getDatabase();
  return db.transaction(() => {
    const claimed = db
      .prepare(
        "UPDATE scheduled_messages SET status='sending' WHERE id=? AND status='scheduled' AND scheduled_at<=?",
      )
      .run(item.id, Date.now());
    if (!claimed.changes) return false;
    insertOutboxMessage({
      ...item,
      delivery: { ...item.delivery, scheduledId: item.id },
      dueAt: Date.now(),
    });
    db.prepare(
      "UPDATE scheduled_messages SET attachments=NULL,body_html='',body_text=NULL,delivery=NULL WHERE id=?",
    ).run(item.id);
    return true;
  })();
}
