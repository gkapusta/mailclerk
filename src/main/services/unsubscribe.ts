import { shell } from "electron";
import type { GmailClient } from "./gmail-client";
import { createLogger } from "./logger";

const log = createLogger("unsubscribe");

export type UnsubscribeResult =
  | { method: "one-click" }
  | { method: "email"; to: string }
  | { method: "browser"; url: string }
  | { method: "none" };

/**
 * `List-Unsubscribe: <mailto:...>, <https://...>` → parsed URLs, in header
 * order. Entries that aren't valid URLs are dropped.
 */
export function parseListUnsubscribe(header: string): URL[] {
  return [...header.matchAll(/<([^>]+)>/g)].flatMap((m) => {
    try {
      return [new URL(m[1].trim())];
    } catch {
      return [];
    }
  });
}

/**
 * Unsubscribe using the sender's List-Unsubscribe header, strongest method
 * first: RFC 8058 one-click POST (silent), then a mailto (sent from the
 * user's account), then opening the https link in the browser. Returns
 * "none" when the message has no usable header, so the caller can fall back
 * to a link from the body.
 */
export async function unsubscribe(
  client: GmailClient,
  messageId: string,
): Promise<UnsubscribeResult> {
  const { listUnsubscribe, listUnsubscribePost } =
    await client.getListUnsubscribeHeaders(messageId);
  if (!listUnsubscribe) return { method: "none" };

  const urls = parseListUnsubscribe(listUnsubscribe);
  const https = urls.find((u) => u.protocol === "https:");
  const mailto = urls.find((u) => u.protocol === "mailto:");

  if (https && listUnsubscribePost && /List-Unsubscribe=One-Click/i.test(listUnsubscribePost)) {
    try {
      const response = await fetch(https, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return { method: "one-click" };
      log.warn(`[Unsubscribe] One-click POST returned ${response.status} for ${messageId}`);
    } catch (err) {
      log.warn({ err }, `[Unsubscribe] One-click POST failed for ${messageId}`);
    }
  }

  if (mailto && mailto.pathname) {
    const to = decodeURIComponent(mailto.pathname);
    await client.sendMessage({
      to: [to],
      subject: mailto.searchParams.get("subject") || "Unsubscribe",
      bodyText: mailto.searchParams.get("body") || "Unsubscribe",
    });
    return { method: "email", to };
  }

  if (https) {
    await shell.openExternal(https.toString());
    return { method: "browser", url: https.toString() };
  }

  return { method: "none" };
}
