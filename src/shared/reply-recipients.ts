/**
 * Who a reply goes to. Shared by the main process (compose:get-reply-info, AI
 * drafts, Gmail draft sync) and the renderer (instant inline reply) so every
 * path picks the same recipients.
 */
import type { ComposeMode } from "./types";
import { splitAddressList } from "./utils/address-parsing";

/** Bare address from `Name <addr>`, `<addr>` or `addr`. */
export function extractAddress(field: string): string {
  const match = field.match(/<([^>]+)>/);
  return (match ? match[1] : field).trim();
}

function parseAddressList(header: string | undefined): string[] {
  if (!header) return [];
  return splitAddressList(header).map(extractAddress).filter(Boolean);
}

export interface ReplyRecipientSource {
  from: string;
  to: string;
  cc?: string;
  replyTo?: string;
  labelIds?: readonly string[];
}

/**
 * Reply-To wins over From (RFC 5322 3.6.2). Mailing lists and Google Groups
 * rewrite From to the list address and put the real sender in Reply-To, so
 * replying to From bounces or goes to the list instead of the person.
 */
export function replyTargets(email: ReplyRecipientSource): string[] {
  const replyTo = parseAddressList(email.replyTo);
  return replyTo.length > 0 ? replyTo : [extractAddress(email.from)];
}

/**
 * To/CC for a reply. `selfAddresses` are the addresses the user sends as, so
 * reply-all never CCs the user.
 */
export function computeReplyRecipients(
  email: ReplyRecipientSource,
  mode: ComposeMode,
  selfAddresses: readonly string[] = [],
): { to: string[]; cc: string[] } {
  if (mode === "forward") return { to: [], cc: [] };

  // Continuing a conversation from Sent should reach the original recipient,
  // even when we sent as an alias. Never surface blind recipients.
  const sent = email.labelIds?.includes("SENT");
  const self = new Set(selfAddresses.map((a) => a.toLowerCase()));
  if (sent) self.add(extractAddress(email.from).toLowerCase());
  const to = sent
    ? [...parseAddressList(email.to), ...parseAddressList(email.cc)]
        .filter((address) => !self.has(address.toLowerCase()))
        .slice(0, 1)
    : replyTargets(email);
  if (mode !== "reply-all") return { to, cc: [] };

  // Everyone on the original To/CC minus the reply targets (already in To) and
  // the user. A list address in the original To stays, as in Gmail.
  const exclude = new Set([...to, ...self].map((a) => a.toLowerCase()));
  const cc: string[] = [];
  for (const addr of [...parseAddressList(email.to), ...parseAddressList(email.cc)]) {
    const lower = addr.toLowerCase();
    if (exclude.has(lower)) continue;
    exclude.add(lower);
    cc.push(addr);
  }
  return { to, cc };
}
