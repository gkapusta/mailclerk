import { createMessage } from "./llm-service";
import { getConfig, getFeatureModelConfig } from "../ipc/settings.ipc";
import { getEmailsByThread, getThreadSummary, saveThreadSummary, stripHtmlForSearch } from "../db";
import { UNTRUSTED_DATA_INSTRUCTION, wrapUntrustedEmail } from "../../shared/prompt-safety";
import { createLogger } from "./logger";

const log = createLogger("thread-summary");

const SYSTEM_PROMPT = `You summarize email threads for a busy reader scanning their inbox.

Write ONE line of at most 20 words: lead with who owes the next action and an explicit deadline when present. Otherwise state the decision or what is pending. Never invent dates or commitments. No preamble, no quotes, no trailing period needed. Write in the thread's language.`;

// The newest messages carry the current state; older ones only add context.
const MAX_MESSAGES = 6;
const MAX_CHARS_PER_MESSAGE = 3000;

const inFlight = new Map<string, Promise<string | null>>();

/**
 * One-line summary of a thread, cached until the thread's newest email
 * changes. Returns null for a thread with no local emails.
 */
export function getThreadSummaryLine(
  accountId: string,
  threadId: string,
  trigger: "background" | "open" | "explicit" = "background",
): Promise<string | null> {
  const mode = getConfig().summaryMode;
  if (mode === "off" || (mode === "manual" && trigger !== "explicit")) return Promise.resolve(null);
  const emails = getEmailsByThread(threadId, accountId);
  const latest = emails.at(-1);
  if (!latest) return Promise.resolve(null);
  if (
    trigger !== "explicit" &&
    (latest.analysis?.classification?.labels.some((l) =>
      ["newsletter", "receipt", "cold_outreach"].includes(l),
    ) ||
      (emails.length < 3 && stripHtmlForSearch(latest.body ?? "").length < 1200))
  )
    return Promise.resolve(null);
  const key = accountId + ":" + threadId + ":" + latest.id;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const promise = summarize(accountId, threadId, emails).finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

async function summarize(
  accountId: string,
  threadId: string,
  emails: ReturnType<typeof getEmailsByThread>,
): Promise<string | null> {
  const latest = emails.at(-1);
  if (!latest) return null;

  const cached = getThreadSummary(accountId, threadId);
  if (cached?.latestEmailId === latest.id) return cached.summary;

  const transcript = emails
    .slice(-MAX_MESSAGES)
    .map((e) => {
      const body = stripHtmlForSearch(e.body ?? "").slice(0, MAX_CHARS_PER_MESSAGE);
      return `From: ${e.from}\nDate: ${e.date}\n\n${body}`;
    })
    .join("\n\n---\n\n");

  const { provider, model } = getFeatureModelConfig("summary");
  const response = await createMessage(
    {
      model,
      max_tokens: 100,
      system: [{ type: "text", text: `${SYSTEM_PROMPT}\n\n${UNTRUSTED_DATA_INSTRUCTION}` }],
      messages: [
        {
          role: "user",
          content: `Subject: ${latest.subject}\n\n${wrapUntrustedEmail(transcript)}`,
        },
      ],
    },
    { caller: "thread-summary", emailId: latest.id, accountId, provider },
  );

  const text = response.content.find((block) => block.type === "text");
  const summary = text?.type === "text" ? text.text.trim().split("\n")[0] : "";
  if (!summary) {
    log.warn({ thread_id: threadId }, "[Summary] Empty summary");
    return null;
  }
  saveThreadSummary(accountId, threadId, latest.id, summary);
  return summary;
}
