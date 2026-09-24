/**
 * Triage decisions on Jev (TypeSafe's System One model) through OpenRouter.
 *
 * Jev returns calibrated probabilities instead of text, so each decision is a
 * single yes/no ("noul") question and the caller acts on it by threshold:
 * p ≥ yesThreshold → yes, p ≤ noThreshold → no, anything between is "unsure"
 * and goes to the configured LLM (confidence-gated routing).
 *
 * Following TypeSafe's guidance for jev-1.13 (literal reading, indirection,
 * distracting state): facts code can compute exactly — who sent the message,
 * whether the user is only CC'd — are computed here and passed as named
 * fields, and the state carries only what the question needs.
 */
import { TypeSafeClient, type NoulQuestion, type EntryType } from "@typesafe-ai/sdk";
import { z } from "zod";
import { OPENROUTER_BASE_URL, type ClassifierConfig } from "../../shared/types";
import { getOpenRouterApiKey, recordExternalCall } from "./llm-service";
import { createLogger } from "./logger";

const log = createLogger("jev");

export type JevDecision =
  | { outcome: "yes"; p: number; model: string }
  | { outcome: "no"; p: number; model: string }
  | { outcome: "unsure"; p: number; model: string };

export interface JevSettings {
  model: string;
  yesThreshold: number;
  noThreshold: number;
}

/** Jev settings when the classifier should run, or null when triage goes straight to the LLM. */
export function jevSettingsFrom(config: ClassifierConfig): JevSettings | null {
  if (config.engine !== "jev" || !getOpenRouterApiKey()) return null;
  return {
    model: config.jevModel,
    yesThreshold: config.yesThreshold,
    noThreshold: config.noThreshold,
  };
}

/** The slice of TypeSafeClient this module uses; tests inject a fake. */
type SystemOneClient = Pick<TypeSafeClient, "systemOne">;

let _client: { key: string; client: SystemOneClient } | null = null;
let _testClient: SystemOneClient | null = null;

/** Replace the Jev client for testing. Pass null to reset. */
export function _setJevClientForTesting(client: SystemOneClient | null): void {
  _testClient = client;
}

function getClient(apiKey: string): SystemOneClient {
  if (_testClient) return _testClient;
  if (_client?.key !== apiKey) {
    _client = {
      key: apiKey,
      client: new TypeSafeClient({ apiKey, baseURL: OPENROUTER_BASE_URL, timeout: 15_000 }),
    };
  }
  return _client.client;
}

// OpenRouter adds the charged amount (USD) to `usage`; the SDK passes it through untyped.
const UsageWithCostSchema = z.object({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cost: z.number().optional(),
});

export function decide(p: number, settings: JevSettings, model: string): JevDecision {
  if (p >= settings.yesThreshold) return { outcome: "yes", p, model };
  if (p <= settings.noThreshold) return { outcome: "no", p, model };
  return { outcome: "unsure", p, model };
}

/** Ask one yes/no question about `state`. Throws on transport/API errors. */
export async function askJev(args: {
  settings: JevSettings;
  state: EntryType;
  question: NoulQuestion;
  caller: string;
  emailId?: string;
  accountId?: string;
}): Promise<JevDecision> {
  const apiKey = getOpenRouterApiKey();
  if (!apiKey) throw new Error("OpenRouter API key not configured");

  const start = Date.now();
  try {
    const result = await getClient(apiKey).systemOne({
      model: args.settings.model,
      state: args.state,
      questions: { answer: args.question },
    });
    const usage = UsageWithCostSchema.parse(result.usage);
    recordExternalCall({
      model: result.model,
      caller: args.caller,
      provider: "openrouter",
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      costCents: (usage.cost ?? 0) * 100,
      durationMs: Date.now() - start,
      success: true,
      emailId: args.emailId,
      accountId: args.accountId,
    });
    return decide(result.answers.answer.noul, args.settings, result.model);
  } catch (error) {
    recordExternalCall({
      model: args.settings.model,
      caller: args.caller,
      provider: "openrouter",
      inputTokens: 0,
      outputTokens: 0,
      costCents: 0,
      durationMs: Date.now() - start,
      success: false,
      errorMessage: error instanceof Error ? error.message : String(error),
      emailId: args.emailId,
      accountId: args.accountId,
    });
    log.warn({ err: error, caller: args.caller }, "Jev call failed");
    throw error;
  }
}

/** Plain email address from a "Name <addr>" header value, lowercased. */
export function extractAddress(header: string): string {
  const match = header.match(/<([^>]+)>/) ?? header.match(/([^\s<,]+@[^\s>,]+)/);
  return (match ? match[1] : header).trim().toLowerCase();
}

export function headerContainsAddress(header: string | undefined, address: string): boolean {
  if (!header) return false;
  return header
    .split(",")
    .map((part) => extractAddress(part))
    .includes(address.toLowerCase());
}

export const NEEDS_REPLY_QUESTION: NoulQuestion = {
  type: "noul",
  instructions:
    "Does `message` ask the user (the person at `user_email`) to reply, answer a question, make a decision, or do a task?",
  criteria: {
    true: [
      "A question addressed to the user",
      "A request for the user's decision, approval, input, or response",
      "Meeting or scheduling coordination that needs the user's input",
      "A task assigned to the user, including work outside email (update a document, send an invite)",
      "A personal or business message where the sender expects the user to write back",
      "An introduction that warrants a response",
    ],
    false: [
      "Newsletters, marketing, promotions, or mailing list digests",
      "Automated notifications: CI, GitHub, alerts, receipts, shipping, password resets, calendar invites",
      "FYI or announcements with nothing asked of the user",
      "A reply that only answers a question the user asked earlier",
      "Out-of-office or other auto-replies",
      "Messages where `sent_by_user` is true",
    ],
  },
};

export const ARCHIVE_READY_QUESTION: NoulQuestion = {
  type: "noul",
  instructions:
    "Is the conversation in `thread` finished, with nothing left for the user (the person at `user_email`) to answer, do, or wait for?",
  criteria: {
    true: [
      "The user sent the last message and did not ask anything or wait on anyone",
      "The last message is a thanks, acknowledgment, or confirmation",
      "A notification, newsletter, or automated email with no action needed",
      "A meeting or event was confirmed and nothing else is being coordinated",
      "An FYI or announcement",
    ],
    false: [
      "Someone asked the user a question that has not been answered",
      "There is a pending task or deadline for the user",
      "The user is waiting for a response they need",
      "An ongoing back-and-forth or a pending decision",
    ],
  },
};

/**
 * Attach a user-customized prompt as extra rules. Jev reads instructions
 * literally, so the custom text goes in its own named field rather than being
 * merged into the question.
 */
export function withCustomRules(question: NoulQuestion, customRules: string | null): NoulQuestion {
  if (!customRules) return question;
  return {
    ...question,
    instructions: {
      question: question.instructions ?? null,
      user_rules: customRules,
      note: "Apply `user_rules` when they conflict with the criteria.",
    },
  };
}
