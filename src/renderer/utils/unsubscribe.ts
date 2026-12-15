import { z } from "zod";
import type { DashboardEmail } from "../../shared/types";
import { useAppStore } from "../store";

/** Newest http(s) link whose href or text mentions "unsubscribe", searching the newest body first. */
export function detectUnsubscribeUrl(bodies: string[]): string | null {
  for (let i = bodies.length - 1; i >= 0; i--) {
    const linkRegex = /<a\s[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match;
    while ((match = linkRegex.exec(bodies[i])) !== null) {
      const href = match[1];
      const text = match[2].replace(/<[^>]*>/g, "");
      if (/unsubscribe/i.test(href) || /unsubscribe/i.test(text)) {
        if (href.startsWith("http://") || href.startsWith("https://")) {
          return href;
        }
      }
    }
  }
  return null;
}

const UnsubscribeResponseSchema = z.object({
  success: z.boolean(),
  data: z
    .discriminatedUnion("method", [
      z.object({ method: z.literal("one-click") }),
      z.object({ method: z.literal("browser"), url: z.string() }),
      z.object({ method: z.literal("none") }),
      z.object({ method: z.literal("unverified") }),
    ])
    .optional(),
  error: z.string().optional(),
});

/**
 * One-key unsubscribe for a thread: the newest received message's
 * List-Unsubscribe header first (handled in main), then an unsubscribe link
 * from the body. Main refuses unverified senders before either, so the body
 * link is only used for a sender Gmail verified. Reports the outcome through
 * the notice/error toasts.
 */
export async function unsubscribeFromThread(threadEmails: DashboardEmail[]): Promise<void> {
  const { setNotice, setError } = useAppStore.getState();
  const received = threadEmails.filter((e) => !e.labelIds?.includes("SENT"));
  const target = received.at(-1);
  if (!target?.accountId) {
    setError("Nothing to unsubscribe from in this thread.");
    return;
  }

  setNotice("Unsubscribing…");
  const response = UnsubscribeResponseSchema.parse(
    await window.api.emails.unsubscribe(target.accountId, target.id),
  );
  if (!response.success || !response.data) {
    setNotice(null);
    setError(`Unsubscribe failed: ${response.error ?? "unknown error"}`);
    return;
  }

  const sender = target.from.replace(/\s*<[^>]+>/, "").replace(/"/g, "") || target.from;
  switch (response.data.method) {
    case "one-click":
      setNotice(`Unsubscribed from ${sender}.`);
      return;
    case "unverified":
      setNotice(null);
      setError(
        `Didn't unsubscribe: Gmail couldn't verify ${sender}. Unsubscribing could confirm your address to a spammer.`,
      );
      return;
    case "browser":
      setNotice(`Opened ${sender}'s unsubscribe page in your browser.`);
      return;
    case "none": {
      const bodyLink = detectUnsubscribeUrl(threadEmails.map((e) => e.body ?? "").filter(Boolean));
      if (bodyLink) {
        window.open(bodyLink, "_blank");
        setNotice(`Opened ${sender}'s unsubscribe page in your browser.`);
      } else {
        setNotice(null);
        setError(`No unsubscribe option found for ${sender}.`);
      }
    }
  }
}
