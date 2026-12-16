import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { readFile } from "fs/promises";
import { networkMonitor } from "./network-monitor";
import {
  getDatabase,
  insertOutboxMessage,
  getOutboxStats,
  getPendingOutbox,
  getOutboxItems,
  getOutboxItem,
  updateOutboxStatus,
  deleteOutboxItem,
  nextDeliveryAt,
  recoverDeliveries,
  updateScheduledMessageStatus,
  type OutboxItem,
} from "../db";
import type { SendMessageOptions } from "../../shared/types";
import type { GmailClient } from "./gmail-client";
import { createLogger } from "./logger";
import { isNetworkError } from "./network-errors";
const log = createLogger("outbox");

// Snapshot bytes at acceptance. A later edit, rename or removal must never change the message.
export async function snapshotAttachments(files: SendMessageOptions["attachments"]) {
  if (!files?.length) return undefined;
  return Promise.all(
    files.map(async ({ path, content, ...file }) => {
      if (path) content = (await readFile(path)).toString("base64");
      if (content === undefined) throw new Error(`Missing attachment: ${file.filename}`);
      return { ...file, content };
    }),
  );
}

type ClientResolver = (accountId: string) => GmailClient | null;
export class OutboxService extends EventEmitter {
  private resolve?: ClientResolver;
  private running = false;
  private stopped = false;
  private recovered = false;
  private reconnect?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setTimeout>;
  setClientResolver(resolve: ClientResolver) {
    this.resolve = resolve;
  }
  getStats(accountId?: string) {
    return getOutboxStats(accountId);
  }
  getItems(accountId?: string) {
    return getOutboxItems(accountId);
  }
  getItem(id: string) {
    return getOutboxItem(id);
  }
  private changed() {
    this.emit("statsChanged", this.getStats());
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.reconnect);
  }
  private wake(minDelay = 0) {
    clearTimeout(this.timer);
    if (this.stopped || !networkMonitor.isOnline) return;
    const due = nextDeliveryAt();
    if (due !== null)
      this.timer = setTimeout(
        () => void this.processQueue(),
        Math.max(minDelay, due - Date.now(), 0),
      );
  }
  async queue(options: SendMessageOptions & { accountId: string }) {
    const attachments = await snapshotAttachments(options.attachments);
    const id = randomUUID(),
      createdAt = Date.now();
    const dueAt = createdAt + Math.min(30000, Math.max(0, options.delayMs || 0));
    const { isForward, remindAt, archiveThreadId, recipientNames } = options;
    insertOutboxMessage({
      ...options,
      id,
      type: options.threadId ? "reply" : "send",
      bodyHtml: options.bodyHtml ?? "",
      attachments,
      delivery: { isForward, remindAt, archiveThreadId, recipientNames },
      createdAt,
      dueAt,
    });
    this.wake(100);
    this.changed();
    return { id, dueAt, threadId: options.threadId ?? "", queued: true };
  }
  remove(id: string) {
    const item = getOutboxItem(id);
    if (!item || !["pending", "failed"].includes(item.status)) return false;
    getDatabase().transaction(() => {
      if (item.delivery?.scheduledId) updateScheduledMessageStatus(item.id, "cancelled");
      deleteOutboxItem(id);
    })();
    if (item.delivery?.scheduledId) this.emit("cancelled", { id }, item);
    this.changed();
    this.wake();
    return true;
  }
  async retry(id: string) {
    const item = getOutboxItem(id);
    if (item?.status !== "failed") return false;
    // Explicit retry still reconciles the previous attempt before transmitting.
    updateOutboxStatus(id, "pending", "User requested retry");
    this.changed();
    this.wake();
    return true;
  }
  async processQueue() {
    if (this.running || this.stopped || !networkMonitor.isOnline) return;
    this.running = true;
    try {
      if (!this.recovered) {
        recoverDeliveries();
        this.recovered = true;
        this.changed();
      }
      for (const row of getPendingOutbox(undefined, 10)) {
        if (this.stopped || !networkMonitor.isOnline) break;
        // An undo can cancel another row while the preceding send is in flight.
        const item = getOutboxItem(row.id);
        if (!item || item.status !== "pending") continue;
        const client = this.resolve?.(item.accountId);
        if (!client) {
          this.fail(item, "Reconnect the sending account and retry.");
          this.emit("authRequired", { accountId: item.accountId, itemId: item.id });
          continue;
        }
        await this.deliver(item, client);
      }
    } catch (error) {
      log.error({ err: error }, "Outbox processing failed");
    } finally {
      this.running = false;
      this.wake(250);
    }
  }
  private fail(item: OutboxItem, error: string) {
    updateOutboxStatus(item.id, "failed", error, true);
    if (item.delivery?.scheduledId) updateScheduledMessageStatus(item.id, "failed", error);
    this.emit("failed", { id: item.id, error, permanent: true }, item);
    this.changed();
  }
  private async deliver(item: OutboxItem, client: GmailClient) {
    const messageId = `<${item.id}@mailclerk.local>`;
    updateOutboxStatus(item.id, "sending");
    this.changed();
    let result: { id: string; threadId: string };
    try {
      // Only a matching Message-ID in this account's Sent folder confirms delivery.
      const prior = item.errorMessage
        ? (await client.searchEmails(`in:sent rfc822msgid:${messageId.slice(1, -1)}`, 1)).results[0]
        : undefined;
      if (this.stopped) return;
      if (!prior && item.errorMessage && item.errorMessage !== "User requested retry") {
        this.fail(item, "Delivery unconfirmed. Check Sent before retrying.");
        return;
      }
      result = prior ?? (await client.sendMessage({ ...item, ...item.delivery, messageId }));
    } catch (error) {
      if (this.stopped) return;
      if (isNetworkError(error)) {
        updateOutboxStatus(item.id, "pending", "Check delivery");
        networkMonitor.setOffline();
        this.changed();
        clearTimeout(this.reconnect);
        this.reconnect = setTimeout(() => networkMonitor.checkStatus(), 15000);
        return;
      }
      this.fail(item, error instanceof Error ? error.message : "Send failed");
      return;
    }
    if (this.stopped) return;
    if (!result.id) {
      this.fail(item, "Delivery unconfirmed. Check Sent before retrying.");
      return;
    }
    getDatabase().transaction(() => {
      updateOutboxStatus(item.id, "sent");
      if (item.delivery?.scheduledId) updateScheduledMessageStatus(item.id, "sent");
    })();
    this.emit(
      "sent",
      { id: item.id, gmailId: result.id, threadId: result.threadId, accountId: item.accountId },
      item,
      client,
    );
    this.changed();
  }
}
export const outboxService = new OutboxService();
