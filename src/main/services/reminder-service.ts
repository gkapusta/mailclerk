import {
  deleteFollowUpReminders,
  getDueFollowUpReminders,
  getFollowUpReminders,
  markFollowUpReminderFired,
  pruneFiredFollowUpReminders,
  setFollowUpReminder,
} from "../db";
import type { FollowUpReminder } from "../../shared/types";
import type { GmailClient } from "./gmail-client";
import { createLogger } from "./logger";

const log = createLogger("reminders");

const CHECK_INTERVAL_MS = 60_000;

type Deps = {
  getClient: (accountId: string) => GmailClient | null;
  /** Save messages locally and push them to the renderer. */
  ingestMessages: (accountId: string, messageIds: string[]) => Promise<void>;
  /** Tell the renderer the reminder list changed. */
  notifyChanged: () => void;
};

/**
 * "Remind me if no reply". A due reminder asks Gmail for the thread: if
 * anyone other than the user wrote since the reminder was set, it's dropped;
 * otherwise the thread goes back to the Gmail inbox and the reminder is
 * marked fired (the renderer shows a "No reply" badge). Only runs while the
 * app is open; reminders that came due while it was closed fire on the first
 * check after start.
 */
class ReminderService {
  private deps: Deps | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private processing = false;

  start(deps: Deps): void {
    if (this.timer) return;
    this.deps = deps;
    // No immediate check: Gmail clients connect during sync:init, after startup.
    this.timer = setInterval(() => this.processDue(), CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  set(accountId: string, threadId: string, remindAt: number): void {
    setFollowUpReminder(accountId, threadId, remindAt);
    log.info(`[Reminders] Set for thread ${threadId} at ${new Date(remindAt).toISOString()}`);
    this.deps?.notifyChanged();
  }

  cancel(accountId: string, threadId: string): void {
    if (deleteFollowUpReminders(accountId, [threadId]) > 0) this.deps?.notifyChanged();
  }

  list(): FollowUpReminder[] {
    pruneFiredFollowUpReminders();
    return getFollowUpReminders();
  }

  /** A reply arrived in these threads: their reminders are done. */
  clearForReplies(accountId: string, threadIds: string[]): void {
    if (deleteFollowUpReminders(accountId, threadIds) > 0) {
      log.info(`[Reminders] Cleared by incoming replies in ${threadIds.length} thread(s)`);
      this.deps?.notifyChanged();
    }
  }

  private async processDue(): Promise<void> {
    if (this.processing || !this.deps) return;
    this.processing = true;
    try {
      for (const reminder of getDueFollowUpReminders(Date.now())) {
        try {
          await this.fire(reminder, this.deps);
        } catch (err) {
          // Left unfired; retried on the next check.
          log.error(
            { err, thread_id: reminder.threadId },
            "[Reminders] Failed to process reminder",
          );
        }
      }
    } finally {
      this.processing = false;
    }
  }

  private async fire(reminder: FollowUpReminder, deps: Deps): Promise<void> {
    const client = deps.getClient(reminder.accountId);
    if (!client) return; // Account not connected yet; retry next check.

    const messages = (await client.getThreadMessageMeta(reminder.threadId)).filter(
      (m) => !m.labelIds.includes("DRAFT"),
    );
    const replied = messages.some(
      (m) => m.internalDate > reminder.createdAt && !m.labelIds.includes("SENT"),
    );
    if (replied) {
      deleteFollowUpReminders(reminder.accountId, [reminder.threadId]);
      log.info(`[Reminders] Thread ${reminder.threadId} got a reply; reminder dropped`);
      deps.notifyChanged();
      return;
    }

    await client.moveThreadToInbox(reminder.threadId);
    await deps.ingestMessages(
      reminder.accountId,
      messages.map((m) => m.id),
    );
    markFollowUpReminderFired(reminder.accountId, reminder.threadId);
    log.info(`[Reminders] No reply in thread ${reminder.threadId}; moved back to inbox`);
    deps.notifyChanged();
  }
}

export const reminderService = new ReminderService();
