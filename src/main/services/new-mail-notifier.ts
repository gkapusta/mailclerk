import { BrowserWindow, Notification } from "electron";
import { isRoutedToOther, type AnalysisResult, type DashboardEmail } from "../../shared/types";
import { getTriageOptions } from "../ipc/settings.ipc";
import { createLogger } from "./logger";

const log = createLogger("notifications");

// Mail dated before launch is the backlog the first sync pulls down, not news.
const startedAt = Date.now();
// Re-analysis of the same message must not announce it twice.
const announced = new Set<string>();

/**
 * Desktop notification for new mail that lands in Important. Called once the
 * analysis verdict exists, since Important vs Other is decided by it. Runs in
 * main so it keeps working with the window closed. Clicking a notification
 * activates the app, which reopens the window if needed.
 */
export function notifyIfImportant(email: DashboardEmail, result: AnalysisResult): void {
  const labels = email.labelIds ?? [];
  if (!labels.includes("INBOX") || !labels.includes("UNREAD") || labels.includes("SENT")) return;
  if (!(Date.parse(email.date) >= startedAt)) return;
  if (isRoutedToOther(result.classification, getTriageOptions().labels, result.needs_reply)) return;
  if (announced.has(email.id)) return;
  announced.add(email.id);

  if (BrowserWindow.getFocusedWindow() || !Notification.isSupported()) return;
  new Notification({
    title: senderName(email.from),
    body: email.subject || "(no subject)",
  }).show();
  log.info({ email_id: email.id }, "[Notifications] Posted");
}

/** The display name in a From header, falling back to the raw address. */
function senderName(from: string): string {
  const named = from.match(/^\s*"?([^"<]+?)"?\s*</);
  return named ? named[1].trim() : from.trim();
}
