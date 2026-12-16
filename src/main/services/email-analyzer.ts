import { z } from "zod";
import { createMessage, countOutcome } from "./llm-service";
import {
  AnalysisResultSchema,
  ANALYSIS_JSON_FORMAT,
  DEFAULT_ANALYSIS_PROMPT,
  type AnalysisResult,
  type Classification,
  type Email,
  type LabelDefinition,
  type LlmProvider,
} from "../../shared/types";
import { stripQuotedContent } from "./strip-quoted-content";
import { stripJsonFences } from "../../shared/strip-json-fences";
import { UNTRUSTED_DATA_INSTRUCTION, wrapUntrustedEmail } from "../../shared/prompt-safety";
import { createLogger } from "./logger";
import {
  extractAddress,
  headerContainsAddress,
  triageWithJev,
  type JevSettings,
  type TriageAnswers,
} from "./jev-classifier";

const log = createLogger("analyzer");
// Lazy-imported to avoid pulling in ../db → electron at module load time,
// which breaks unit tests running under plain Node (not Electron).
let _buildAnalysisMemoryContext: // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  typeof import("./memory-context").buildAnalysisMemoryContext | null = null;
async function getBuildAnalysisMemoryContext() {
  if (!_buildAnalysisMemoryContext) {
    const mod = await import("./memory-context");
    _buildAnalysisMemoryContext = mod.buildAnalysisMemoryContext;
  }
  return _buildAnalysisMemoryContext;
}

// Extended system prompt with examples to enable prompt caching (requires 1024+ tokens).
const ANALYSIS_SYSTEM_PROMPT = `You are an email triage assistant. Your job is to decide whether an email needs a written reply from the user. Tasks the user can complete without writing back (paying a bill, signing in a portal, updating a document) do NOT need a reply — they are tracked separately.

The user's email address may be provided. If given, use it to understand the user's role in the conversation:
- If the "From" address matches the user's email, the user SENT this email. It almost never needs a reply from the user.
- If the user asked a question or made a request and someone replied with an answer, that does NOT need a reply unless the answer explicitly asks a follow-up question or requests action from the user.
- Focus on whether someone is asking something OF the user, not whether someone is responding TO the user's question.

INSTRUCTIONS:
Analyze the email and decide if it requires a reply. Respond with ONLY valid JSON (no markdown, no code blocks).

OUTPUT FORMAT:
{
  "needs_reply": true or false,
  "reason": "brief explanation"
}

OTHER (needs_reply = false):
- Newsletters, marketing emails, promotions, and advertising
- Automated notifications (GitHub, CI/CD, build status, receipts, bills, payment reminders, shipping updates, alerts)
- Tasks with no written answer expected (pay, sign, update a document, click a link)
- Received calendar invites and event notifications (handled by calendar app)
- Unsolicited pitches, even when the sender asks for a call. Preserve warm introductions and active conversations.
- CC-only messages unless the user is explicitly asked to respond
- FYI-only messages with no question or action required
- Transactional emails (order confirmations, password resets, subscription confirmations)
- Social media notifications (LinkedIn, Twitter, Facebook, etc.)
- Mailing list digests and group announcements
- Read receipts and delivery confirmations
- Out-of-office auto-replies
- Spam or suspicious emails
- Replies that simply answer a question the user previously asked, without requesting further action

PRIORITY (needs_reply = true):
- Direct questions addressed to the user
- Requests requiring the user's response or decision
- Meeting coordination needing the user's input
- Business or personal emails expecting a reply
- Follow-ups on previous conversations
- Introductions that warrant a response
- Time-sensitive matters requiring acknowledgement

EXAMPLES:

Example 1 - Newsletter (other):
Email Subject: "Weekly Tech Digest: Top 10 AI Stories This Week"
Email Body: "Welcome to your weekly tech newsletter! This week in AI: 1. OpenAI announces new model capabilities 2. Google releases Gemini updates 3. Microsoft expands Copilot features..."
Output: {"needs_reply": false, "reason": "Newsletter/marketing content - automated digest"}

Example 2 - Direct question (priority):
Email Subject: "Q3 Budget Proposal Review"
Email Body: "Hi, I've attached the Q3 budget proposal for your review. Could you please take a look at sections 3 and 4 specifically, as they relate to your department's allocations? I need your feedback by Friday so we can finalize before the board meeting next week. Let me know if you have any questions or concerns."
Output: {"needs_reply": true, "reason": "Direct request for document review with specific deadline"}

Example 3 - GitHub notification (other):
Email Subject: "[company/repo] Pull request #123: Fix authentication bug was merged"
Email Body: "Merged #123 into main. Fix authentication bug - Resolved race condition in OAuth flow - Added retry logic for token refresh - Updated tests for edge cases. View on GitHub..."
Output: {"needs_reply": false, "reason": "Automated GitHub notification for merged PR"}

Example 4 - Meeting request (priority):
Email Subject: "Sync on project timeline?"
Email Body: "Hey! I was reviewing our project roadmap and noticed we're a bit behind on the API integration milestone. Would you be available for a quick 30-min call tomorrow or Wednesday to discuss? I want to make sure we're aligned on priorities and can adjust timelines if needed. Let me know what works for you!"
Output: {"needs_reply": true, "reason": "Meeting coordination request to discuss project timeline"}

Example 5 - CC'd email (other):
Email To: john@company.com, CC: user@company.com
Email Subject: "Client request for proposal deadline"
Email Body: "John, the client has moved up the proposal deadline to next Monday. Please prioritize this and let me know if you need additional resources. I've CC'd the team for visibility."
Output: {"needs_reply": false, "reason": "CC'd for visibility only - action directed at John"}

Example 6 - Urgent escalation (priority):
Email Subject: "URGENT: Production database issue"
Email Body: "Hi - we're seeing intermittent 500 errors on the production API. Initial investigation shows the primary database is hitting connection limits. I need your approval to scale up the database instance (will increase monthly costs by ~$200). Please respond ASAP as this is impacting customers."
Output: {"needs_reply": true, "reason": "Urgent production issue requiring immediate approval decision"}

Example 7 - Shipping notification (other):
Email Subject: "Your Amazon order has shipped!"
Email Body: "Great news! Your order #123-4567890-1234567 is on its way. Track your package: [link]. Estimated delivery: January 30, 2025. Items in this shipment: USB-C Cable (2 pack), Wireless Mouse..."
Output: {"needs_reply": false, "reason": "Automated shipping notification from e-commerce"}

Example 8 - Personal introduction (priority):
Email Subject: "Introduction from Jared Friedman"
Email Body: "Hi! I hope this email finds you well. Jared Friedman mentioned that you're working on some interesting AI-powered productivity tools, and I'd love to learn more about your work. I'm currently leading product at a startup in the same space, and it seems like there could be some interesting synergies. Would you be open to a brief call sometime next week? No rush on this - just wanted to reach out and introduce myself."
Output: {"needs_reply": true, "reason": "Personal introduction from mutual connection requesting networking call"}

Example 9 - LinkedIn notification (other):
Email Subject: "John Smith viewed your profile"
Email Body: "John Smith, Senior Engineer at Tech Corp, viewed your profile. See who else viewed your profile this week. Connect with John? [Accept] [Ignore]"
Output: {"needs_reply": false, "reason": "Automated LinkedIn notification - not a direct message"}

Example 10 - Internal announcement (other):
Email Subject: "[All Hands] Q4 Company Update"
Email Body: "Team, I wanted to share some exciting updates from Q4. We hit 150% of our revenue target, onboarded 3 new enterprise clients, and shipped 12 major features. Thanks to everyone for their hard work. Looking forward to an even better Q1! - CEO"
Output: {"needs_reply": false, "reason": "Company-wide announcement - FYI only, no response expected"}

Example 11 - Recruiter outreach (no reply):
Email Subject: "Exciting opportunity at [Company]"
Email Body: "Hi, I came across your profile and was impressed by your background. We're hiring for a senior role that I think would be a great fit. The position offers competitive compensation, equity, and great benefits. Would you be open to a quick call to discuss? Even if you're not actively looking, I'd love to connect."
Output: {"needs_reply": false, "reason": "Unsolicited recruiter pitch with no existing relationship"}

Example 12 - Signature required (action, no reply):
Email Subject: "Need your sign-off on vendor contract"
Email Body: "Hi, Legal has approved the contract with Acme Corp. We need your signature by EOD today to lock in the current pricing (they're raising rates next month). I've attached the final version with all the negotiated terms. The key changes from our discussion: 2-year term with option to extend, net-30 payment terms, and the custom SLA we requested. Please review and let me know if you have any concerns."
Output: {"needs_reply": false, "reason": "Signature needed today, no written response requested"}

Example 13 - Payment reminder (other):
Email Subject: "Your invoice is due in 3 days"
Email Body: "This is a reminder that invoice #4471 for 129.00 PLN is due on 25 September. You can pay online in your account. This message was sent automatically — please do not reply."
Output: {"needs_reply": false, "reason": "Automated payment reminder - a task, but no written reply expected"}

Now analyze the following email:`;

/** What the analyzer needs for triage beyond the LLM: Jev (optional) and the label set. */
export interface TriageOptions {
  /** Null skips Jev: the LLM decides needs-reply and labels alone. */
  senderRoutes?: Record<string, "important" | "other">;
  jev: JevSettings | null;
  labels: LabelDefinition[];
}

export class EmailAnalyzer {
  private model: string;
  private customPrompt: string | null;
  private provider: LlmProvider;
  private triage: TriageOptions;

  constructor(
    model: string,
    prompt: string | undefined,
    provider: LlmProvider,
    triage: TriageOptions = { jev: null, labels: [] },
  ) {
    this.model = model;
    // Only use custom prompt if it differs from default
    this.customPrompt = prompt && prompt !== DEFAULT_ANALYSIS_PROMPT ? prompt : null;
    this.provider = provider;
    this.triage = triage;
  }

  async analyze(email: Email, userEmail?: string, accountId?: string): Promise<AnalysisResult> {
    const { answers, jevNote } = await this.askJev(email, userEmail, accountId);

    const decision = answers?.needsReply;
    const decided = !!decision && decision.outcome !== "unsure";
    const llm = decided ? null : await this.analyzeWithLlm(email, userEmail, accountId, !answers);
    const needsReply = {
      needs_reply: llm?.needs_reply ?? decision?.outcome === "yes",
      reason: llm ? llm.reason + jevNote : "",
    };
    if (this.triage.jev) countOutcome(decided ? "jev" : "fallback");
    const classification = llm?.classification ?? (await this.labelsFrom(email, answers));
    if (!classification) return needsReply;
    const labels = classification.labels;
    const route = this.triage.senderRoutes?.[accountId + ":" + extractAddress(email.from)];
    const copied =
      !!userEmail &&
      !headerContainsAddress(email.to, userEmail) &&
      headerContainsAddress(email.cc, userEmail);
    const cold = labels.includes("cold_outreach");
    const automatic = labels.some((id) => ["newsletter", "cold_outreach"].includes(id));
    if (automatic && !this.customPrompt && route !== "important") needsReply.needs_reply = false;
    const reply = needsReply.needs_reply;
    const action = labels.includes("action_required");
    if (reply || action || labels.includes("waiting_on"))
      classification.labels = labels.filter((l) => l !== "fyi");
    const evidence = cold
      ? "Unsolicited outreach"
      : labels.includes("newsletter")
        ? "Bulk mailing"
        : copied
          ? "You were copied"
          : action
            ? "A task was requested"
            : answers?.expectsReply
              ? "The sender asks for a response"
              : "No direct request detected";
    if (decided || (automatic && !reply))
      needsReply.reason =
        evidence + (reply ? " · A written reply looks useful" : " · No written reply suggested");
    return {
      ...needsReply,
      classification: {
        ...classification,
        route,
        jevReplyProbability: decision?.p,
        replySource: decided ? "jev" : "llm",
        expectsReply: answers?.expectsReply ?? llm?.expects_reply,
        shouldDraft:
          reply &&
          !automatic &&
          !copied &&
          route !== "other" &&
          (llm?.should_draft ?? answers?.shouldDraft ?? false),
        confident: decided || llm?.confident === true,
        evidence: decided ? evidence : needsReply.reason,
      },
    };
  }

  /**
   * Labels only, for emails analyzed before labels existed or after the label
   * set changed. Leaves needs-reply alone so relabeling can't flip it (and
   * re-trigger auto-drafts).
   */
  async classifyOnly(
    email: Email,
    userEmail?: string,
    accountId?: string,
  ): Promise<Classification | undefined> {
    const { answers } = await this.askJev(email, userEmail, accountId);
    const classification = await this.labelsFrom(email, answers);
    if (!classification) return;
    const labels = classification.labels;
    return {
      ...classification,
      route: this.triage.senderRoutes?.[accountId + ":" + extractAddress(email.from)],
      labels: labels.some((id) => id === "action_required" || id === "waiting_on")
        ? labels.filter((id) => id !== "fyi")
        : labels,
    };
  }

  private async askJev(
    email: Email,
    userEmail: string | undefined,
    accountId: string | undefined,
  ): Promise<{ answers: TriageAnswers | null; jevNote: string }> {
    if (!this.triage.jev) return { answers: null, jevNote: "" };
    try {
      return {
        answers: await this.triageWithJev(this.triage.jev, email, userEmail, accountId),
        jevNote: "",
      };
    } catch {
      // Jev unavailable: the LLM decides alone. runJev already logged and recorded it.
      return { answers: null, jevNote: " [Jev unavailable]" };
    }
  }

  /**
   * Labels are final from Jev (p ≥ labelThreshold); without Jev one LLM call
   * picks them. Failure leaves the email unlabeled so the next prefetch pass
   * retries it.
   */
  private async labelsFrom(
    email: Email,
    answers: TriageAnswers | null,
  ): Promise<Classification | undefined> {
    const { jev, labels } = this.triage;
    if (labels.length === 0) return { labels: [], decidedBy: answers ? "jev" : "llm" };
    if (answers && jev) {
      return {
        labels: labels
          .filter((l) => (answers.labelProbabilities[l.id] ?? 0) >= jev.labelThreshold)
          .map((l) => l.id),
        probabilities: answers.labelProbabilities,
        decidedBy: "jev",
      };
    }
    try {
      return { labels: await this.pickLabelsWithLlm(email), decidedBy: "llm" };
    } catch (err) {
      log.warn({ err, emailId: email.id }, "Label fallback failed");
      return undefined;
    }
  }

  private async pickLabelsWithLlm(email: Email): Promise<string[]> {
    const { labels } = this.triage;
    const response = await createMessage(
      {
        model: this.model,
        max_tokens: 200,
        system: `You tag emails with labels. An email can have several labels or none.

LABELS:
${labels.map((l) => `- ${l.id}: ${l.name} — ${l.description}`).join("\n")}

Respond with ONLY a JSON array of the ids that apply, e.g. ["${labels[0].id}"] or [].`,
        messages: [
          {
            role: "user",
            content: `${UNTRUSTED_DATA_INSTRUCTION}

${wrapUntrustedEmail(`From: ${email.from}\nTo: ${email.to}\nCc: ${email.cc ?? ""}\nSubject: ${email.subject}\n\n${this.formatEmailForAnalysis(email)}`)}`,
          },
        ],
      },
      { caller: "email-analyzer-labels", emailId: email.id, provider: this.provider },
    );
    const block = response.content.find((b) => b.type === "text");
    const text = block?.type === "text" ? block.text : "";
    const parsed = z.array(z.string()).safeParse(JSON.parse(stripJsonFences(text)));
    if (!parsed.success) throw new Error(`Unrecognized labels from LLM: ${text.slice(0, 60)}`);
    const known = new Set(labels.map((l) => l.id));
    return parsed.data.filter((id) => known.has(id));
  }

  private async triageWithJev(
    settings: JevSettings,
    email: Email,
    userEmail: string | undefined,
    accountId: string | undefined,
  ): Promise<TriageAnswers> {
    const senderEmail = extractAddress(email.from);
    let previous: string[] = [];
    let senderNotes = "";
    let senderHistory: Array<{ subject: string; labels: string[]; setByUser: boolean }> = [];
    if (accountId) {
      const buildCtx = await getBuildAnalysisMemoryContext();
      senderNotes = buildCtx(senderEmail, accountId).trim();
      const { getSenderLabelHistory, getEmailsByThread } = await import("../db");
      previous = getEmailsByThread(email.threadId, accountId)
        .filter((m) => Date.parse(m.date) < Date.parse(email.date))
        .slice(-2)
        .map((m) => m.from + " — " + stripQuotedContent(m.body ?? "").slice(0, 350));
      senderHistory = getSenderLabelHistory(senderEmail, accountId, email.id);
    }
    const nameOf = new Map(this.triage.labels.map((l) => [l.id, l.name]));
    const user = userEmail?.toLowerCase();
    return triageWithJev({
      settings,
      labels: this.triage.labels,
      caller: "email-analyzer-jev",
      emailId: email.id,
      accountId,
      customRules: this.customPrompt,
      state: {
        previous_messages: previous,
        user_email: user ?? null,
        sent_by_user: user ? senderEmail === user : false,
        user_only_cc: user
          ? !headerContainsAddress(email.to, user) && headerContainsAddress(email.cc, user)
          : false,
        message: {
          from: email.from,
          subject: email.subject,
          body: this.formatEmailForAnalysis(email),
        },
        ...(senderNotes ? { user_preferences: senderNotes } : {}),
        // Labels on this sender's recent emails; entries set_by_user are the
        // user's own corrections and should weigh most.
        ...(senderHistory.length
          ? {
              sender_history: senderHistory.map((h) => ({
                subject: h.subject,
                labels: h.labels.flatMap((id) => nameOf.get(id) ?? []),
                set_by_user: h.setByUser,
              })),
            }
          : {}),
      },
    });
  }

  private async analyzeWithLlm(
    email: Email,
    userEmail?: string,
    accountId?: string,
    includeLabels = false,
  ) {
    const emailContent = this.formatEmailForAnalysis(email);

    // Always append JSON format suffix to ensure structured output,
    // whether using the default system prompt or a custom user prompt.
    const systemPrompt = this.customPrompt
      ? this.customPrompt + ANALYSIS_JSON_FORMAT
      : ANALYSIS_SYSTEM_PROMPT;

    const userIdentityLine = userEmail ? `Your email address: ${userEmail}\n\n` : "";

    // Inject analysis memories into the user message (not system) to preserve prompt caching.
    // The system prompt is static and cached; per-sender memories vary per email.
    const senderMatch = email.from.match(/<([^>]+)>/) ?? email.from.match(/([^\s<]+@[^\s>]+)/);
    const senderEmail = senderMatch ? senderMatch[1].toLowerCase() : email.from.toLowerCase();
    let analysisMemoryContext = "";
    if (accountId) {
      const buildCtx = await getBuildAnalysisMemoryContext();
      analysisMemoryContext = buildCtx(senderEmail, accountId);
    }

    // Prompt caching enabled via cache_control (requires 1024+ tokens in system)
    const response = await createMessage(
      {
        model: this.model,
        max_tokens: 256,
        system: [
          {
            type: "text",
            text:
              systemPrompt +
              "\nAlso return boolean fields expects_reply (the sender wants an answer), should_draft (a suggested reply would help without guessing private facts or making decisions), and confident (clear responsibility and intent)." +
              (includeLabels
                ? " Return labels as a JSON array of matching IDs in the same object. Available labels: " +
                  JSON.stringify(
                    this.triage.labels.map(({ id, description }) => ({ id, description })),
                  )
                : ""),
            cache_control: { type: "ephemeral" },
          },
        ],
        messages: [
          {
            role: "user",
            content: `${UNTRUSTED_DATA_INSTRUCTION}

${userIdentityLine}${wrapUntrustedEmail(`From: ${email.from}\nTo: ${email.to}\nCc: ${email.cc ?? ""}\nSubject: ${email.subject}\nDate: ${email.date}\n\n${emailContent}`)}${analysisMemoryContext}`,
          },
        ],
      },
      { caller: "email-analyzer", emailId: email.id, accountId, provider: this.provider },
    );

    // Log cache performance
    const usage = response.usage as unknown as Record<string, number>;
    log.info(
      `[Analyzer] Usage: input=${usage.input_tokens}, output=${usage.output_tokens}, cache_read=${usage.cache_read_input_tokens || 0}, cache_create=${usage.cache_creation_input_tokens || 0}`,
    );

    const textBlock = response.content.find((block) => block.type === "text");
    if (!textBlock || textBlock.type !== "text") {
      throw new Error("No text response from Claude");
    }

    try {
      const parsed = JSON.parse(stripJsonFences(textBlock.text));
      const result = AnalysisResultSchema.extend({
        expects_reply: z.boolean().optional(),
        should_draft: z.boolean().optional(),
        confident: z.boolean().optional(),
        labels: z.array(z.string()).optional(),
      }).parse(parsed);
      const known = new Set(this.triage.labels.map((l) => l.id));
      return {
        ...result,
        classification:
          includeLabels && result.labels
            ? { labels: result.labels.filter((id) => known.has(id)), decidedBy: "llm" as const }
            : undefined,
      };
    } catch (_error) {
      throw new Error("Unrecognized triage response. This message is still unclassified.");
    }
  }

  private formatEmailForAnalysis(email: Email): string {
    // Strip quoted content from previous messages in the thread —
    // only the new content of this message matters for analysis.
    let body = stripQuotedContent(email.body);

    // Truncate very long emails to avoid token limits
    const maxBodyLength = 4000;
    if (body.length > maxBodyLength) {
      body = body.substring(0, maxBodyLength) + "\n[... email truncated ...]";
    }

    return body;
  }
}
