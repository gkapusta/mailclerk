import { createMessage } from "./llm-service";
import { getFeatureModelConfig } from "../ipc/settings.ipc";
import { getEmailsByThread, getThreadSummary, saveThreadSummary, stripHtmlForSearch } from "../db";
import { UNTRUSTED_DATA_INSTRUCTION, wrapUntrustedEmail } from "../../shared/prompt-safety";
import { createLogger } from "./logger";

const log = createLogger("thread-summary");

const SYSTEM_PROMPT = `You summarize email threads for a busy reader scanning their inbox.

Write ONE line of at most 20 words: what the thread is about and where it stands now (what is being asked, decided, or waited on). No preamble, no quotes, no trailing period needed. Write in the thread's language.`;

// The newest messages carry the current state; older ones only add context.
const MAX_MESSAGES = 6;
const MAX_CHARS_PER_MESSAGE = 3000;

const inFlight = new Map<string, Promise<string | null>>();

/**
 * One-line summary of a thread, cached until the thread's newest email
 * changes. Returns null for a thread with no local emails.
 */
export function getThreadSummaryLine(accountId: string, threadId: string): Promise<string | null> {
  const key = `${accountId}:${threadId}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const promise = summarize(accountId, threadId).finally(() => inFlight.delete(key));
  inFlight.set(key, promise);
  return promise;
}

async function summarize(accountId: string, threadId: string): Promise<string | null> {
  const emails = getEmailsByThread(threadId, accountId);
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
