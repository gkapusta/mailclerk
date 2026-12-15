import { shell } from "electron";
import { extractAddress } from "../../shared/reply-recipients";
import type { GmailClient } from "./gmail-client";
import { createLogger } from "./logger";

const log = createLogger("unsubscribe");

export type UnsubscribeResult =
  | { method: "one-click" }
  | { method: "browser"; url: string }
  | { method: "none" }
  | { method: "unverified" };

/**
 * True when Gmail's own DMARC check passed for the From domain, i.e. the
 * sender proved it owns the domain it claims. Only the topmost
 * Authentication-Results header counts, and only when Gmail (mx.google.com)
 * wrote it: a sender can include a forged one further down.
 */
export function isVerifiedSender(authResults: string | null, from: string | null): boolean {
  if (!authResults || !from) return false;
  // Drop RFC 8601 comments such as "(p=REJECT sp=REJECT dis=NONE)".
  const [authserv, ...results] = authResults
    .replace(/\([^()]*\)/g, "")
    .split(";")
    .map((part) => part.trim());
  if (authserv.split(/\s+/)[0].toLowerCase() !== "mx.google.com") return false;

  const dmarc = results.find((r) => /^dmarc\s*=/i.test(r));
  const verdict = dmarc?.match(/^dmarc\s*=\s*(\w+)/i)?.[1].toLowerCase();
  const checkedDomain = dmarc?.match(/header\.from\s*=\s*(\S+)/i)?.[1].toLowerCase();
  const fromDomain = extractAddress(from).split("@").pop()?.toLowerCase();
  return verdict === "pass" && checkedDomain !== undefined && checkedDomain === fromDomain;
}

/**
 * `List-Unsubscribe: <mailto:...>, <https://...>` → parsed URLs, in header
 * order. Entries that aren't valid URLs are dropped.
 */
function parseListUnsubscribe(header: string): URL[] {
  return [...header.matchAll(/<([^>]+)>/g)].flatMap((m) => {
    try {
      return [new URL(m[1].trim())];
    } catch {
      return [];
    }
  });
}

/**
 * Unsubscribe using the sender's List-Unsubscribe header: RFC 8058 one-click
 * POST (silent), else the https link in the browser. Never emails a mailto
 * address. Returns "unverified" before trying anything when the sender fails
 * the check, since acting on a spammer's unsubscribe confirms the address is
 * live. Returns "none" when a verified message has no usable header, so the
 * caller can fall back to a link from the body.
 */
export async function unsubscribe(
  client: GmailClient,
  messageId: string,
): Promise<UnsubscribeResult> {
  const { listUnsubscribe, listUnsubscribePost, from, authenticationResults } =
    await client.getUnsubscribeHeaders(messageId);
  if (!isVerifiedSender(authenticationResults, from)) return { method: "unverified" };
  if (!listUnsubscribe) return { method: "none" };

  const https = parseListUnsubscribe(listUnsubscribe).find((u) => u.protocol === "https:");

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

  if (https) {
    await shell.openExternal(https.toString());
    return { method: "browser", url: https.toString() };
  }

  return { method: "none" };
}
