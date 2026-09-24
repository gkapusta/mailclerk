import { createMessage } from "./llm-service";
import { stripJsonFences } from "../../shared/strip-json-fences";
import {
  ARCHIVE_READY_JSON_FORMAT,
  ArchiveReadyResultSchema,
  DEFAULT_ARCHIVE_READY_PROMPT,
  type ArchiveReadyResult,
  type DashboardEmail,
  type LlmProvider,
} from "../../shared/types";
import { stripQuotedContent } from "./strip-quoted-content";
import { UNTRUSTED_DATA_INSTRUCTION, wrapUntrustedEmail } from "../../shared/prompt-safety";
import { createLogger } from "./logger";
import {
  askJev,
  withCustomRules,
  ARCHIVE_READY_QUESTION,
  type JevSettings,
} from "./jev-classifier";

const log = createLogger("archive-ready");

export class ArchiveReadyAnalyzer {
  private model: string;
  private customPrompt: string | null;
  private provider: LlmProvider;
  private jev: JevSettings | null;

  /** @param jev When set, Jev decides first and only unsure cases reach the LLM. */
  constructor(
    model: string,
    prompt: string | undefined,
    provider: LlmProvider,
    jev: JevSettings | null = null,
  ) {
    this.model = model;
    this.customPrompt = prompt && prompt !== DEFAULT_ARCHIVE_READY_PROMPT ? prompt : null;
    this.provider = provider;
    this.jev = jev;
  }

  async analyzeThread(
    threadEmails: DashboardEmail[],
    userEmail?: string,
  ): Promise<ArchiveReadyResult> {
    let escalationNote = "";
    if (this.jev) {
      try {
        const decision = await askJev({
          settings: this.jev,
          caller: "archive-ready-jev",
          question: withCustomRules(ARCHIVE_READY_QUESTION, this.customPrompt),
          state: this.threadState(threadEmails, userEmail),
        });
        const pct = Math.round(decision.p * 100);
        if (decision.outcome === "yes") {
          return { archive_ready: true, reason: `Jev: conversation is done (${pct}% likely)` };
        }
        if (decision.outcome === "no") {
          return { archive_ready: false, reason: `Jev: still open (${100 - pct}% likely)` };
        }
        escalationNote = ` [Jev unsure: ${pct}% done]`;
      } catch {
        escalationNote = " [Jev unavailable]";
      }
    }
    const result = await this.analyzeThreadWithLlm(threadEmails, userEmail);
    return escalationNote ? { ...result, reason: result.reason + escalationNote } : result;
  }

  /** Same slice of the thread the LLM sees (last two messages), as structured state. */
  private threadState(emails: DashboardEmail[], userEmail?: string) {
    const sorted = [...emails].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );
    return {
      user_email: userEmail?.toLowerCase() ?? null,
      thread: {
        subject: sorted[0]?.subject || "(no subject)",
        message_count: sorted.length,
        last_messages: sorted.slice(-2).map((email) => ({
          sent_by_user: userEmail ? this.isFromUser(email, userEmail) : false,
          from: email.from,
          body: stripQuotedContent(email.snippet || email.body || "").slice(0, 1500),
        })),
      },
    };
  }

  private async analyzeThreadWithLlm(
    threadEmails: DashboardEmail[],
    userEmail?: string,
  ): Promise<ArchiveReadyResult> {
    const threadContent = this.formatThreadForAnalysis(threadEmails, userEmail);

    // Always append JSON format suffix to ensure structured output
    const systemPrompt = this.customPrompt
      ? this.customPrompt + ARCHIVE_READY_JSON_FORMAT
      : DEFAULT_ARCHIVE_READY_PROMPT + ARCHIVE_READY_JSON_FORMAT;

    const response = await createMessage(
      {
        model: this.model,
        max_tokens: 256,
        system: [
          {
            type: "text",
            text: systemPrompt,
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [
          {
            role: "user",
            content: threadContent,
          },
        ],
      },
      { caller: "archive-ready-analyzer", provider: this.provider },
    );

    // Log cache performance
    const usage = response.usage as unknown as Record<string, number>;
    log.info(
      `[ArchiveReady] Usage: input=${usage.input_tokens}, output=${usage.output_tokens}, cache_read=${usage.cache_read_input_tokens || 0}, cache_create=${usage.cache_creation_input_tokens || 0}`,
    );

    const textBlock = response.content.find((block) => block.type === "text");
    if (!textBlock || textBlock.type !== "text") {
      throw new Error("No text response from Claude");
    }

    try {
      const parsed = JSON.parse(stripJsonFences(textBlock.text));
      return ArchiveReadyResultSchema.parse(parsed);
    } catch (_error) {
      log.error({ responseText: textBlock.text }, "Failed to parse archive-ready response");
      return {
        archive_ready: false,
        reason: "Failed to parse analysis - keeping in inbox for safety",
      };
    }
  }

  private formatThreadForAnalysis(emails: DashboardEmail[], userEmail?: string): string {
    // Sort by date ascending (conversation order)
    const sorted = [...emails].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );

    // Only the last 1-2 emails matter for archive-ready determination —
    // earlier messages just add token noise without improving accuracy.
    const recentEmails = sorted.slice(-2);

    const parts: string[] = [];
    parts.push(`Number of messages in thread: ${sorted.length}`);
    if (userEmail) {
      parts.push(`User's email: ${userEmail}`);
    }
    parts.push("");

    parts.push(UNTRUSTED_DATA_INSTRUCTION);
    parts.push("");
    parts.push(wrapUntrustedEmail(`Thread subject: ${sorted[0]?.subject || "(no subject)"}`));
    parts.push("");

    for (const email of recentEmails) {
      const isFromUser = userEmail && this.isFromUser(email, userEmail);
      parts.push(`--- Message ${isFromUser ? "(FROM USER)" : "(RECEIVED)"} ---`);

      // Include analysis if available (trusted system-generated data, outside tags)
      if (email.analysis) {
        parts.push(
          `Analysis: ${email.analysis.needsReply ? "Needs reply" : "No reply needed"} - ${email.analysis.reason}`,
        );
      }
      if (email.draft) {
        parts.push(`Draft status: ${email.draft.status}`);
      }

      // Strip quoted content and truncate body
      let body = stripQuotedContent(email.snippet || email.body || "");
      const maxLen = 1500;
      if (body.length > maxLen) {
        body = body.substring(0, maxLen) + "\n[... truncated ...]";
      }
      parts.push(
        wrapUntrustedEmail(
          `From: ${email.from}\nTo: ${email.to}\nDate: ${email.date}\nBody: ${body}`,
        ),
      );
      parts.push("");
    }

    return parts.join("\n");
  }

  private isFromUser(email: DashboardEmail, userEmail: string): boolean {
    if (email.labelIds?.includes("SENT")) return true;
    const fromLower = email.from.toLowerCase();
    const userLower = userEmail.toLowerCase();
    const match = fromLower.match(/<([^>]+)>/);
    const fromEmail = match ? match[1] : fromLower;
    return fromEmail.trim() === userLower.trim();
  }
}
