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
import {
  TypeSafeClient,
  type ChoiceQuestion,
  type EntryType,
  type NoulQuestion,
  type Questions,
  type ScoreQuestion,
} from "@typesafe-ai/sdk";
import { z } from "zod";
import {
  EMAIL_CATEGORIES,
  EMAIL_TAGS,
  EmailCategorySchema,
  OPENROUTER_BASE_URL,
  type ClassifierConfig,
  type EmailCategory,
  type EmailTag,
} from "../../shared/types";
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
  categoryConfidence: number;
}

/** Jev settings when the classifier should run, or null when triage goes straight to the LLM. */
export function jevSettingsFrom(config: ClassifierConfig): JevSettings | null {
  if (config.engine !== "jev" || !getOpenRouterApiKey()) return null;
  return {
    model: config.jevModel,
    yesThreshold: config.yesThreshold,
    noThreshold: config.noThreshold,
    categoryConfidence: config.categoryConfidence,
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

const NoulAnswerSchema = z.object({ type: z.literal("noul"), noul: z.number() });
const ChoiceAnswerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number(),
  probabilities: z.record(z.string(), z.number()),
});
const ScoreAnswerSchema = z.object({ type: z.literal("score"), score: z.number() });

/**
 * One System One call with any number of questions (Jev reads the state once
 * and answers them in parallel). Returns raw answers keyed like `questions`.
 * Throws on transport/API errors; records the call either way.
 */
async function runJev(args: {
  settings: JevSettings;
  state: EntryType;
  questions: Questions;
  caller: string;
  emailId?: string;
  accountId?: string;
}): Promise<{ model: string; answers: Record<string, unknown> }> {
  const apiKey = getOpenRouterApiKey();
  if (!apiKey) throw new Error("OpenRouter API key not configured");

  const start = Date.now();
  try {
    const result = await getClient(apiKey).systemOne({
      model: args.settings.model,
      state: args.state,
      questions: args.questions,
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
    return { model: result.model, answers: result.answers };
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

/** Ask one yes/no question about `state`. Throws on transport/API errors. */
export async function askJev(args: {
  settings: JevSettings;
  state: EntryType;
  question: NoulQuestion;
  caller: string;
  emailId?: string;
  accountId?: string;
}): Promise<JevDecision> {
  const { model, answers } = await runJev({ ...args, questions: { answer: args.question } });
  return decide(NoulAnswerSchema.parse(answers.answer).noul, args.settings, model);
}

export interface TriageAnswers {
  needsReply: JevDecision;
  category: {
    choice: EmailCategory;
    confidence: number;
    probabilities: Partial<Record<EmailCategory, number>>;
    /** Categories ordered by probability, highest first. */
    ranked: EmailCategory[];
  };
  urgency: number;
  tags: EmailTag[];
}

const CATEGORY_QUESTION: ChoiceQuestion = {
  type: "choice",
  instructions:
    "Which category best describes `message` from the point of view of the user at `user_email`?",
  criteria: Object.fromEntries(EMAIL_CATEGORIES.map((c) => [c.id, c.description])),
};

const URGENCY_QUESTION: ScoreQuestion = {
  type: "score",
  instructions: "How urgent is `message` for the user at `user_email`?",
  criteria: [
    "Low: can wait a week or more, or needs nothing from the user",
    "Normal: should be handled in the next few days",
    "High: should be handled today",
    "Urgent: needs the user right now; something is blocked or time-critical",
  ],
};

/** Tags are low-stakes hints, so a plain majority is enough. */
const TAG_THRESHOLD = 0.5;

/**
 * Full triage in one Jev call: needs-reply (noul), category (choice),
 * urgency (score) and each tag (noul). A customized analysis prompt applies to
 * the needs-reply and category questions.
 */
export async function triageWithJev(args: {
  settings: JevSettings;
  state: EntryType;
  customRules: string | null;
  caller: string;
  emailId?: string;
  accountId?: string;
}): Promise<TriageAnswers> {
  const questions: Questions = {
    needs_reply: withCustomRules(NEEDS_REPLY_QUESTION, args.customRules),
    category: withCustomRules(CATEGORY_QUESTION, args.customRules),
    urgency: URGENCY_QUESTION,
    ...Object.fromEntries(
      EMAIL_TAGS.map((t) => [
        `tag_${t.id}`,
        { type: "noul", instructions: t.question } satisfies NoulQuestion,
      ]),
    ),
  };
  const { model, answers } = await runJev({ ...args, questions });

  const category = ChoiceAnswerSchema.parse(answers.category);
  const probabilities: Partial<Record<EmailCategory, number>> = {};
  for (const [id, p] of Object.entries(category.probabilities)) {
    const parsed = EmailCategorySchema.safeParse(id);
    if (parsed.success) probabilities[parsed.data] = p;
  }
  const ranked = (Object.keys(probabilities) as EmailCategory[]).sort(
    (a, b) => (probabilities[b] ?? 0) - (probabilities[a] ?? 0),
  );

  return {
    needsReply: decide(NoulAnswerSchema.parse(answers.needs_reply).noul, args.settings, model),
    category: {
      choice: EmailCategorySchema.parse(category.choice),
      confidence: category.confidence,
      probabilities,
      ranked,
    },
    urgency: ScoreAnswerSchema.parse(answers.urgency).score,
    tags: EMAIL_TAGS.filter(
      (t) => NoulAnswerSchema.parse(answers[`tag_${t.id}`]).noul >= TAG_THRESHOLD,
    ).map((t) => t.id),
  };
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
export function withCustomRules<Q extends NoulQuestion | ChoiceQuestion>(
  question: Q,
  customRules: string | null,
): Q {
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
