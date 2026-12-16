import { z } from "zod";

// Attachment metadata (extracted from Gmail MIME parts)
const AttachmentMetaSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  size: z.number(),
  attachmentId: z.string().optional(), // Gmail attachment ID for downloading
});

export type AttachmentMeta = z.infer<typeof AttachmentMetaSchema>;

// Email from Gmail API
export const EmailSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  subject: z.string(),
  from: z.string(),
  to: z.string(),
  cc: z.string().optional(),
  bcc: z.string().optional(),
  date: z.string(),
  body: z.string(),
  snippet: z.string().optional(),
  labelIds: z.array(z.string()).optional(),
  attachments: z.array(AttachmentMetaSchema).optional(),
  messageIdHeader: z.string().optional(), // RFC 5322 Message-ID header
  inReplyTo: z.string().optional(), // RFC 5322 In-Reply-To header
  replyTo: z.string().optional(), // RFC 5322 Reply-To header: where replies go instead of From
});

export type Email = z.infer<typeof EmailSchema>;

// Email search result (lighter weight)
export const EmailSearchResultSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  snippet: z.string(),
});

export type EmailSearchResult = z.infer<typeof EmailSearchResultSchema>;

// Auto labels (app-only, Superhuman-style). Each label is an independent
// yes/no question to Jev; an email can carry several or none. The description
// is the criterion Jev and the fallback LLM judge against — Jev reads it
// literally, so it should state concrete conditions.
export const LABEL_COLORS = [
  "blue",
  "amber",
  "purple",
  "gray",
  "teal",
  "green",
  "indigo",
  "rose",
  "orange",
  "cyan",
] as const;
export const LabelColorSchema = z.enum(LABEL_COLORS);
export type LabelColor = z.infer<typeof LabelColorSchema>;

// How a label affects the Important / Other split. "important" wins over
// "other" when an email carries both (e.g. Action Required + Receipt).
export const LabelRoutingSchema = z.enum(["important", "other", "none"]);
export type LabelRouting = z.infer<typeof LabelRoutingSchema>;

export const LABEL_ROUTING_LABELS: Record<LabelRouting, string> = {
  important: "Keep in Important",
  other: "Move to Other",
  none: "No effect",
};

export const LabelDefinitionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  routing: LabelRoutingSchema,
  color: LabelColorSchema,
});
export type LabelDefinition = z.infer<typeof LabelDefinitionSchema>;

// Ids match the earlier fixed categories so existing label tabs keep working.
export const DEFAULT_LABELS: LabelDefinition[] = [
  {
    id: "action_required",
    name: "Action Required",
    description:
      "The user must do a task beyond replying: approve, sign, pay, review a document, send an invite",
    routing: "important",
    color: "amber",
  },
  {
    id: "waiting_on",
    name: "Waiting On",
    description:
      "The user sent the latest message or asked for something, and is waiting for someone else",
    routing: "important",
    color: "purple",
  },
  {
    id: "fyi",
    name: "FYI",
    description:
      "Informational only: announcements, status updates, automated notifications (CI, alerts, shipping, security, social), CC'd threads",
    routing: "other",
    color: "gray",
  },
  {
    id: "newsletter",
    name: "Newsletter",
    description:
      "Bulk content or marketing sent to many recipients, usually with an unsubscribe link",
    routing: "other",
    color: "teal",
  },
  {
    id: "receipt",
    name: "Receipt",
    description: "Receipts, invoices, order confirmations, payment and subscription notices",
    routing: "other",
    color: "green",
  },
  {
    id: "calendar",
    name: "Calendar",
    description: "Calendar invitations, updates, cancellations and meeting-scheduling notices",
    routing: "other",
    color: "indigo",
  },
  {
    id: "cold_outreach",
    name: "Cold Outreach",
    description:
      "Unsolicited sales, recruiting or partnership pitches from someone the user has no relationship with",
    routing: "other",
    color: "rose",
  },
];

export const ClassificationSchema = z.object({
  originalReplySource: z.enum(["jev", "llm"]).optional(),
  originalReplyDecision: z.boolean().optional(),
  jevReplyProbability: z.number().min(0).max(1).optional(),
  replySource: z.enum(["jev", "llm", "user"]).optional(),
  expectsReply: z.boolean().optional(),
  shouldDraft: z.boolean().optional(),
  confident: z.boolean().optional(),

  evidence: z.string().optional(),
  route: z.enum(["important", "other"]).optional(),
  /** Ids of the labels that apply (may be empty). */
  labels: z.array(z.string()),
  /** Jev's p(yes) per label id; absent when an LLM or the user decided. */
  probabilities: z.record(z.string(), z.number()).optional(),
  decidedBy: z.enum(["jev", "llm", "user"]),
});
export type Classification = z.infer<typeof ClassificationSchema>;

/**
 * Whether an email belongs in Other: some applied label moves it there and
 * nothing keeps it in Important. Needing a reply always keeps it in Important.
 */
export function isRoutedToOther(
  classification: Classification | undefined,
  labels: readonly LabelDefinition[],
  needsReply = false,
): boolean {
  if (classification?.route) return classification.route === "other";
  if (needsReply || !classification || classification.labels.length === 0) return false;
  const applied = labels.filter((l) => classification.labels.includes(l.id));
  if (applied.some((l) => l.routing === "important")) return false;
  return applied.some((l) => l.routing === "other");
}

export const AnalysisResultSchema = z.object({
  needs_reply: z.boolean(),
  reason: z.string(),
  classification: ClassificationSchema.optional(),
});

export type AnalysisResult = z.infer<typeof AnalysisResultSchema>;

// Draft creation result
export const DraftResultSchema = z.object({
  emailId: z.string(),
  threadId: z.string(),
  subject: z.string(),
  draftBody: z.string(),
  draftId: z.string().optional(),
  created: z.boolean(),
  error: z.string().optional(),
});

export type DraftResult = z.infer<typeof DraftResultSchema>;

// Default prompts
// The user-editable analysis prompt contains only the behavioral rules.
// The JSON output format is appended automatically by EmailAnalyzer.
export const LEGACY_ANALYSIS_PROMPT = `Analyze this email and decide if it requires a reply from me.

NEEDS REPLY — the sender expects me to write back:
- Direct questions addressed to me
- Requests for my response, decision or approval by reply
- Meeting coordination needing my input
- Business/personal emails expecting a reply

NO REPLY NEEDED:
- Tasks I can do without writing back (pay a bill, sign in a portal, update a doc) — the Action Required label covers these
- Newsletters, marketing, promotions
- Automated notifications (GitHub, CI/CD, receipts, bills, payment reminders, shipping, alerts)
- Calendar invites (handled by calendar app)
- CC'd emails where I'm not the primary recipient
- FYI-only messages with no question or action
- Transactional emails (order confirmations, password resets, etc.)
- Social media notifications
- Mailing list digests`;

export const DEFAULT_ANALYSIS_PROMPT = LEGACY_ANALYSIS_PROMPT.replace(
  "the sender expects me to write back",
  "a written response from me is useful",
).replace(
  "- Newsletters, marketing, promotions",
  "- Unsolicited sales and recruiting pitches unless invited. Keep warm introductions.\n- Newsletters, marketing, promotions",
);

// JSON format suffix appended automatically — never shown to the user
export const ANALYSIS_JSON_FORMAT = `

RESPOND WITH ONLY VALID JSON (no markdown, no code blocks):
{
  "needs_reply": true or false,
  "reason": "brief explanation"
}`;

// The user-editable draft prompt contains only the behavioral guidelines.
// The output format instruction is appended automatically by DraftGenerator.
export const DEFAULT_DRAFT_PROMPT = `Draft a reply to this email. Guidelines:
- Be casual and warm — not formal or corporate. Match my natural voice.
- Default to very short replies. Most of my emails are under 20 words.
  - One-word/phrase acks are fine: "done!", "great!", "sounds good!", "yeah sounds good"
  - Typical reply is 1-3 short sentences. Only go longer (4+ sentences) for substantive topics that genuinely require it.
- Skip greetings most of the time. When one fits, use "hey [name]" or "hi [name]" — never "dear" or "hello".
- Use my natural vocabulary: great, yeah, cool, sounds good, happy to, sure, nice, super, awesome, definitely, probably, lmk.
- Use exclamation marks naturally — I use them often to convey warmth, not emphasis.
- Use contractions freely (I'm, don't, won't, I'd, it's, that's, let's, etc.).
- Occasional casual abbreviations are fine: fyi, btw, bc, idk, np.
- I mostly capitalize normally (including "I"), but sometimes start messages lowercase especially for very casual/short replies.
- For introductions: use the pattern "[name] - meet [name], [context]. [name] - meet [name], [context]. I'll let you take it from here."

If the email requires a decision or action that I must take personally (like reviewing a document, approving something, or making a choice between options), note "[REVIEW NEEDED: brief reason]" at the very start of the draft.`;

// Output format suffix appended automatically — never shown to the user
export const DRAFT_FORMAT_SUFFIX = `

Output ONLY the email body text - no subject line, no "Dear X" if not needed, no signature (I have one set up). Just the reply content. Do NOT include any signature — the app appends one automatically.

FORMATTING: Write plain text paragraphs separated by blank lines. Do NOT use HTML tags of any kind (<p>, <br>, <div>, <b>, <i>, <ul>, <ol>, etc.). For bold, wrap text in double asterisks like **bold text**. For italic, wrap text in single asterisks like *italic text*. For bullet lists, use lines starting with "- ". For numbered lists, use "1. ", "2. ", etc. The email client converts plain text structure to rich formatting automatically.`;

export const DEFAULT_CALENDARING_PROMPT = `Analyze if this email involves scheduling or calendar coordination.

RESPOND WITH ONLY VALID JSON:
{
  "hasSchedulingContext": true or false,
  "action": "defer_to_ea" or "suggest_times" or "none",
  "reason": "brief explanation"
}

Scheduling indicators:
- Requests for meetings, calls, appointments
- Questions about availability
- Scheduling language ("let's find a time", "when are you free")

IMPORTANT: Default to "defer_to_ea" for ANY scheduling unless:
- Simple yes/no to an already-proposed time
- Sender explicitly asked for direct availability`;

export const DEFAULT_STYLE_PROMPT = `I write informally, especially in replies. Short sentences, lowercase greetings, minimal sign-offs.
Don't mimic the examples exactly — use them to calibrate tone and formality for this person.`;

export const DEFAULT_EA_DEFERRAL_TEMPLATE = `I've copied my assistant {{EA_NAME}} ({{EA_EMAIL}}) who can help coordinate scheduling. They have access to my calendar and will find a time that works for everyone.`;

// Default prompt for agent-mode auto-drafting. The agent has access to tools like
// getEmail, searchEmails, getEmailsByThread, getSenderProfile, and generateDraft.
export const DEFAULT_AGENT_DRAFTER_PROMPT = `You are an email drafting assistant. Research the sender and conversation context, then generate a well-informed reply draft.

Steps:
1. Read the email thread to understand the full conversation context
2. Look up the sender's profile to understand who they are
3. Search for prior email conversations with this sender if it would help provide better context
4. Call generateDraft with any additional context you gathered as instructions

Pass relevant research findings to generateDraft in the instructions parameter — for example, who the sender is, their role, and any important history. Keep research proportional to the email's complexity: a simple question doesn't need extensive background research.`;

// EA (Executive Assistant) configuration
const EAConfigSchema = z.object({
  enabled: z.boolean(),
  email: z.string().optional(),
  name: z.string().optional(),
});

export type EAConfig = z.infer<typeof EAConfigSchema>;

// Calendaring analysis result
const CalendaringResultSchema = z.object({
  hasSchedulingContext: z.boolean(),
  action: z.enum(["defer_to_ea", "suggest_times", "none"]),
  reason: z.string(),
  eaDeferralLanguage: z.string().optional(),
});

export type CalendaringResult = z.infer<typeof CalendaringResultSchema>;

// Generated draft response (includes CC and calendaring info)
export const GeneratedDraftResponseSchema = z.object({
  body: z.string(),
  subject: z.string().optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  calendaringResult: CalendaringResultSchema.optional(),
});

export type GeneratedDraftResponse = z.infer<typeof GeneratedDraftResponseSchema>;

// Auto-draft configuration
const AutoDraftConfigSchema = z.object({
  enabled: z.boolean(),
});

// Theme preference
export type ThemePreference = "light" | "dark" | "system";

// Inbox density levels
export type InboxDensity = "default" | "compact";

// Email signature
const SignatureSchema = z.object({
  id: z.string(),
  name: z.string(),
  bodyHtml: z.string(),
  isDefault: z.boolean(),
  accountId: z.string().optional(),
});

export type Signature = z.infer<typeof SignatureSchema>;

// Custom MCP server configuration — supports stdio, http, and sse transports.
// Shape mirrors the Claude Agent SDK's McpServerConfig union type.
const McpStdioConfigSchema = z.object({
  type: z.literal("stdio").optional(), // default transport when omitted
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const McpHttpConfigSchema = z.object({
  type: z.literal("http"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
});

const McpSseConfigSchema = z.object({
  type: z.literal("sse"),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
});

const McpServerConfigSchema = z
  .discriminatedUnion("type", [
    McpHttpConfigSchema,
    McpSseConfigSchema,
    // stdio has type as optional, so it can't be in the discriminated union directly.
    // We handle it as a fallback below.
  ])
  .or(McpStdioConfigSchema);

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

const CliToolConfigSchema = z.object({
  command: z.string().min(1),
  instructions: z.string().default(""),
});
export type CliToolConfig = z.infer<typeof CliToolConfigSchema>;

// AI model tiers — user-facing names, resolved to a concrete model per backend
export const MODEL_TIERS = ["haiku", "sonnet", "opus"] as const;
export const ModelTierSchema = z.enum(["haiku", "sonnet", "opus"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

// Display labels for the UI
export const MODEL_TIER_LABELS: Record<ModelTier, string> = {
  haiku: "Fast",
  sonnet: "Balanced",
  opus: "Most capable",
};

// Per-feature model configuration
const ModelConfigSchema = z.object({
  analysis: ModelTierSchema.default("sonnet"),
  drafts: ModelTierSchema.default("sonnet"),
  refinement: ModelTierSchema.default("sonnet"),
  calendaring: ModelTierSchema.default("sonnet"),
  senderLookup: ModelTierSchema.default("haiku"),
  agentDrafter: ModelTierSchema.default("sonnet"),
  agentChat: ModelTierSchema.default("opus"),
  // styleInference defaults to opus because the task (analyzing 100 sent
  // emails to extract a writing style) benefits from a more capable model
  // and runs rarely (once per recipient profile build, then cached).
  styleInference: ModelTierSchema.default("opus"),
  // One-line thread summaries: many small calls, so fast and cheap.
  summary: ModelTierSchema.default("haiku"),
});

export type ModelConfig = z.infer<typeof ModelConfigSchema>;

export const DEFAULT_MODEL_CONFIG: ModelConfig = {
  analysis: "sonnet",
  drafts: "sonnet",
  refinement: "sonnet",
  calendaring: "sonnet",
  senderLookup: "haiku",
  agentDrafter: "sonnet",
  agentChat: "opus",
  styleInference: "opus",
  summary: "haiku",
};

// AI backends. Every AI feature runs on exactly one of these.
//  - openrouter: OpenRouter API key; Anthropic-compatible Messages API
//  - claude-subscription: the local Claude Code login (Agent SDK, no API key)
//  - codex-subscription: the local Codex login (Codex SDK, ChatGPT plan)
export const LLM_PROVIDERS = ["openrouter", "claude-subscription", "codex-subscription"] as const;
export const LlmProviderSchema = z.enum(LLM_PROVIDERS);
export type LlmProvider = z.infer<typeof LlmProviderSchema>;

export const LLM_PROVIDER_LABELS: Record<LlmProvider, string> = {
  openrouter: "OpenRouter",
  "claude-subscription": "Claude subscription",
  "codex-subscription": "Codex subscription",
};

/** Base URL for both OpenRouter's Anthropic-compatible Messages API and its System One API. */
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api";

// OpenRouter slugs per tier. Verified against GET /api/v1/models (2026-09).
export const OPENROUTER_TIER_MODELS: Record<ModelTier, string> = {
  haiku: "anthropic/claude-haiku-4.5",
  sonnet: "anthropic/claude-sonnet-5",
  opus: "anthropic/claude-opus-5.5",
};

// Claude Code accepts tier aliases and resolves them to the newest model the
// subscription can use, so we don't pin ids that would go stale.
/**
 * OpenRouter model a feature uses unless the user overrides it. Summaries are
 * many tiny calls: Gemini Flash-Lite answers in ~0.5s for a tenth of Haiku's price.
 */
export const DEFAULT_OPENROUTER_FEATURE_MODELS: Partial<Record<keyof ModelConfig, string>> = {
  summary: "google/gemini-2.5-flash-lite",
};

const CLAUDE_SUBSCRIPTION_TIER_MODELS: Record<ModelTier, string> = {
  haiku: "haiku",
  sonnet: "sonnet",
  opus: "opus",
};

// Codex keeps whatever model the user's plan/config selects; tiers only vary
// reasoning effort. The effort is encoded in the model string so the rest of
// the app can keep treating "model" as one opaque string per feature.
const CODEX_TIER_EFFORT: Record<ModelTier, "low" | "medium" | "high"> = {
  haiku: "low",
  sonnet: "medium",
  opus: "high",
};

/** Model string used for a Codex call. Parsed back by parseCodexModel(). */
export function codexModelForTier(tier: ModelTier): string {
  return `codex:${CODEX_TIER_EFFORT[tier]}`;
}

export function parseCodexModel(model: string): { effort: "low" | "medium" | "high" } {
  const effort = model.startsWith("codex:") ? model.slice("codex:".length) : "";
  if (effort === "low" || effort === "medium" || effort === "high") return { effort };
  throw new Error(`Not a Codex model string: ${model}`);
}

/** Resolve the concrete model string for a tier on a given backend. */
export function resolveModelId(
  provider: LlmProvider,
  tier: ModelTier,
  openrouterOverride?: string,
): string {
  switch (provider) {
    case "openrouter":
      return openrouterOverride || OPENROUTER_TIER_MODELS[tier];
    case "claude-subscription":
      return CLAUDE_SUBSCRIPTION_TIER_MODELS[tier];
    case "codex-subscription":
      return codexModelForTier(tier);
  }
}

/**
 * Default backend per feature on a fresh install. Subscriptions carry the
 * generative work (flat cost); sender lookup defaults to OpenRouter because
 * it needs web search on every high-priority sender and a CLI spawn per
 * lookup is slow. Analysis goes to Jev first (see classifier)
 * and only reach this backend when Jev is unsure.
 */
export const DEFAULT_FEATURE_PROVIDERS: Record<keyof ModelConfig, LlmProvider> = {
  analysis: "openrouter",
  drafts: "claude-subscription",
  refinement: "claude-subscription",
  calendaring: "claude-subscription",
  senderLookup: "openrouter",
  agentDrafter: "claude-subscription",
  agentChat: "claude-subscription",
  styleInference: "claude-subscription",
  // A CLI spawn per summary would be slow; OpenRouter answers in about a second.
  summary: "openrouter",
};

// Search backends for sender lookup. "llm" uses the senderLookup feature's
// backend with its native web search; "exa" hits Exa's /search endpoint and
// then sends the results to the senderLookup LLM for extraction only.
const SENDER_LOOKUP_PROVIDERS = ["llm", "exa"] as const;
export const SenderLookupProviderSchema = z.enum(SENDER_LOOKUP_PROVIDERS);
export type SenderLookupProvider = z.infer<typeof SenderLookupProviderSchema>;

/** Jev model slug on OpenRouter. */
const DEFAULT_JEV_MODEL = "typesafe/jev-1.13";

/**
 * Triage classifier. With engine "jev", every email is first asked to Jev;
 * answers with p(yes) >= yesThreshold or <= noThreshold are final, anything
 * in between escalates to the analysis LLM backend.
 */
const ClassifierConfigSchema = z.object({
  engine: z.enum(["jev", "llm"]).default("jev"),
  jevModel: z.string().default(DEFAULT_JEV_MODEL),
  yesThreshold: z.number().min(0.5).max(1).default(0.85),
  // 0.30, not lower: from Sep to Dec 2026 the LLM said "no reply" to 99% of the
  // emails Jev scored between 0.15 and 0.30, so escalating them only cost time.
  noThreshold: z.number().min(0).max(0.5).default(0.3),
  // A label applies when Jev's calibrated p(yes) reaches this. Labels don't
  // escalate: with several labels per email, an "unsure" band would send
  // nearly every email to the LLM.
  labelThreshold: z.number().min(0.05).max(0.95).default(0.5),
});
export type ClassifierConfig = z.infer<typeof ClassifierConfigSchema>;

export const DEFAULT_CLASSIFIER_CONFIG: ClassifierConfig = ClassifierConfigSchema.parse({});

// Config schema
export const ConfigSchema = z.object({
  maxEmails: z.number().default(50),
  // Legacy field — no longer drives any AI calls. All features now use modelConfig
  // via getModelIdForFeature(). Kept in the schema so existing config files parse without error.
  model: z.string().default("claude-sonnet-4-20250514"),
  modelConfig: ModelConfigSchema.optional(),
  dryRun: z.boolean().default(false),
  // Single credential for every OpenRouter-backed feature, including Jev.
  openrouterApiKey: z.string().optional(),
  analysisPrompt: z.string().default(DEFAULT_ANALYSIS_PROMPT),
  draftPrompt: z.string().default(DEFAULT_DRAFT_PROMPT),
  ea: EAConfigSchema.optional(),
  calendaringPrompt: z.string().optional(),
  autoDraft: AutoDraftConfigSchema.optional(),
  agentDrafterPrompt: z.string().optional(),
  senderRoutes: z.record(z.string(), z.enum(["important", "other"])).optional(),
  learnFromEdits: z.boolean().default(true),
  backgroundAnalysis: z.boolean().default(true),
  summaryMode: z.enum(["long", "manual", "off"]).default("long"),
  draftScope: z.enum(["important", "eligible"]).default("important"),
  enableSenderLookup: z.boolean().default(false),
  // Search backend for sender lookup. "llm" lets the senderLookup feature's
  // backend search the web itself; "exa" searches via Exa and has the LLM
  // only extract the profile from the results.
  senderLookupProvider: SenderLookupProviderSchema.default("llm"),
  // Exa API key. Only consulted when senderLookupProvider === "exa".
  exaApiKey: z.string().optional(),
  syncDraftsToGmail: z.boolean().default(false),
  theme: z.enum(["light", "dark", "system"]).default("system"),
  inboxDensity: z.enum(["default", "compact"]).default("compact"),
  undoSendDelay: z.number().min(0).max(30).default(5), // seconds; 0 = disabled
  sendAndArchive: z.boolean().default(false),
  signatures: z.array(SignatureSchema).optional(),
  stylePrompt: z.string().optional(),
  agentBrowser: z
    .object({
      enabled: z.boolean().default(false),
      chromeDebugPort: z.number().default(9222),
      chromeProfilePath: z.string().optional(),
    })
    .optional(),
  mcpServers: z.record(z.string(), McpServerConfigSchema).optional(),
  cliTools: z.array(CliToolConfigSchema).optional(),
  extraPathDirs: z.array(z.string()).optional(),
  keyboardBindings: z.enum(["superhuman", "gmail"]).default("superhuman"),
  // Persists the last-selected inbox view across restarts.
  //   string id  → that specific account
  //   null       → unified "All Inboxes" view
  //   undefined  → first run; renderer falls back to primary account
  lastSelectedAccountId: z.string().nullable().optional(),
  featureProviders: z.record(z.string(), LlmProviderSchema).optional(),
  // Per-feature OpenRouter model slug overriding the tier default (e.g.
  // "google/gemini-3.5-flash"). Only consulted when the feature runs on
  // OpenRouter — subscription backends pick models by tier.
  featureModels: z.record(z.string(), z.string()).optional(),
  classifier: ClassifierConfigSchema.optional(),
  labels: z.array(LabelDefinitionSchema).optional(),
  configVersion: z.number().optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

/**
 * The agent runtime a backend runs on: OpenRouter and the Claude subscription
 * both drive the Claude Agent SDK (differing only in env), Codex has its own.
 */
export type AgentRuntimeId = "claude" | "codex";

/** Runtime assumed for agent events that carry no provider id (older traces). */
export const DEFAULT_AGENT_RUNTIME: AgentRuntimeId = "claude";

export function agentRuntimeForProvider(provider: LlmProvider): AgentRuntimeId {
  return provider === "codex-subscription" ? "codex" : "claude";
}

/** Backend + model one agent run uses. */
interface AgentRoute {
  provider: LlmProvider;
  model: string;
}

/** A route per agent runtime; each provider reads its own entry. */
export type AgentRoutes = Record<AgentRuntimeId, AgentRoute>;

/** Login / key state of each backend, shown in Settings → AI. */
export interface AiBackendStatus {
  openrouter: { configured: boolean };
  claude: { loggedIn: boolean; detail: string };
  codex: { loggedIn: boolean; detail: string };
}

// Dashboard-specific types

// Email with analysis and draft status for the UI
export type DashboardEmail = {
  id: string;
  threadId: string;
  accountId?: string;
  subject: string;
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  date: string;
  body?: string;
  snippet?: string;
  labelIds?: string[]; // Gmail labels like "SENT", "INBOX", etc.
  isUnread?: boolean;
  attachments?: AttachmentMeta[];
  messageId?: string; // RFC 5322 Message-ID header
  inReplyTo?: string; // RFC 5322 In-Reply-To header
  replyTo?: string; // RFC 5322 Reply-To header
  analysis?: {
    needsReply: boolean;
    reason: string;
    analyzedAt: number;
    classification?: Classification;
  };
  draft?: {
    body: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    gmailDraftId?: string;
    status: "pending" | "created" | "edited";
    createdAt: number;
    rich?: DraftContent;
    composeMode?: "reply" | "reply-all" | "forward";
    calendaringResult?: CalendaringResult;
    agentTaskId?: string; // Links to agent_conversation_mirror for trace retrieval
  };
};

// Sent email for style learning
export type SentEmail = {
  id: string;
  toAddress: string;
  subject: string;
  body: string;
  date: string;
};

// ==============================================
// Compose & Send Types
// ==============================================

// Gmail draft from the API
export const GmailDraftSchema = z.object({
  id: z.string(),
  messageId: z.string(),
  threadId: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string(),
  body: z.string(),
  snippet: z.string().optional(),
});

export type GmailDraft = z.infer<typeof GmailDraftSchema>;

// Attachment for composing/sending (file path or buffer)
export type ComposeAttachment = {
  filename: string;
  mimeType: string;
  path?: string; // local file path
  content?: string; // base64-encoded content (for forwarded attachments)
  size?: number;
};

// Gmail send-as alias (cached from Gmail settings)
export type SendAsAlias = {
  email: string;
  displayName?: string;
  isDefault: boolean;
  replyToAddress?: string;
};

// Options for composing a message (used internally)
export type ComposeMessageOptions = {
  /** Stable identity for a single delivery, including retries. */
  messageId?: string;
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText?: string;
  bodyHtml?: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: ComposeAttachment[];
  /** Map of lowercase email → display name, used to format MIME addresses as "Name <email>" */
  recipientNames?: Record<string, string>;
  /** True when this is a forward, so reply-specific side effects (mark-as-read, reanalysis) are skipped */
  isForward?: boolean;
  /** "Remind me if no reply": bring the thread back to the inbox at this time (ms) unless someone replies */
  remindAt?: number;
};

// Options for sending a message (IPC)
export type SendMessageOptions = ComposeMessageOptions & {
  delayMs?: number;
  archiveThreadId?: string;
};

// "Remind me if no reply" for a thread. firedAt is set once the thread was
// moved back to the inbox because nobody replied.
export const FollowUpReminderSchema = z.object({
  accountId: z.string(),
  threadId: z.string(),
  remindAt: z.number(),
  createdAt: z.number(),
  firedAt: z.number().nullable(),
});
export type FollowUpReminder = z.infer<typeof FollowUpReminderSchema>;

// Result from sending a message
export type SendMessageResult = {
  id: string;
  threadId: string;
  dueAt?: number;
  queued?: boolean;
};

export type PendingRecipients = Partial<Record<"to" | "cc" | "bcc", string>>;
// A source means the original files are still required. Null records completion
// or an explicit removal, even when the saved attachment list is empty.
const PendingForwardSchema = z
  .object({
    emailId: z.string(),
    accountId: z.string(),
    count: z.number().int().positive(),
    needsConfirmation: z.boolean().optional(),
  })
  .nullable()
  .optional();
export type DraftContent = {
  pendingForward?: z.infer<typeof PendingForwardSchema>;
  recipientNames?: Record<string, string>;
  remindAt?: number;
  pendingRecipients?: PendingRecipients;
  bodyHtml: string;
  attachments?: ComposeAttachment[];
  from?: string;
  subject?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
};

// Local draft stored in SQLite
export const LocalDraftSchema = z.object({
  pendingForward: PendingForwardSchema,
  id: z.string(),
  accountId: z.string(),
  attachments: z
    .array(
      z.object({
        filename: z.string(),
        mimeType: z.string(),
        content: z.string().optional(),
        path: z.string().optional(),
        size: z.number().optional(),
      }),
    )
    .optional(),
  references: z.string().optional(),
  prepared: z.boolean().optional(),
  pendingRecipients: z
    .object({ to: z.string().optional(), cc: z.string().optional(), bcc: z.string().optional() })
    .optional(),
  remindAt: z.number().optional(),
  archiveThreadId: z.string().optional(),
  quotedBody: z.string().optional(),
  recipientNames: z.record(z.string(), z.string()).optional(),
  gmailDraftId: z.string().optional(),
  threadId: z.string().optional(),
  inReplyTo: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string(),
  bodyHtml: z.string(),
  bodyText: z.string().optional(),
  fromAddress: z.string().optional(),
  isReply: z.boolean().default(false),
  isForward: z.boolean().default(false),
  createdAt: z.number(),
  updatedAt: z.number(),
  syncedAt: z.number().optional(),
});

export type LocalDraft = z.infer<typeof LocalDraftSchema>;

// Compose mode for the UI
export type ComposeMode = "new" | "reply" | "reply-all" | "forward";

// Reply info extracted from an email
export type ReplyInfo = {
  to: string[];
  cc: string[];
  subject: string;
  threadId: string;
  inReplyTo: string;
  references: string;
  quotedBody: string; // Full Gmail-format quoted HTML for sending
  originalBody: string; // Raw original email HTML for display in compose
  attribution: string; // "On [date], [person] wrote:" or forward header
  forwardedAttachments?: AttachmentMeta[]; // Original attachments when forwarding
};

// Correspondent profile for style learning (per-recipient formality)
export type CorrespondentProfile = {
  email: string;
  accountId: string;
  displayName: string | null;
  emailCount: number;
  avgWordCount: number;
  dominantGreeting: string; // "hey" | "hi" | "hello" | "dear" | "none"
  dominantSignoff: string; // "thanks" | "best" | "cheers" | "regards" | "none"
  formalityScore: number; // 0.0 → 1.0
  lastComputedAt: number;
};

// Agent memory (persistent preference for draft generation)
const MemoryScopeSchema = z.enum(["global", "person", "domain", "category"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

const MemorySourceSchema = z.enum(["manual", "refinement", "draft-edit", "priority-override"]);
export type MemorySource = z.infer<typeof MemorySourceSchema>;

const MemoryTypeSchema = z.enum(["drafting", "analysis"]);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const MemorySchema = z.object({
  id: z.string(),
  accountId: z.string(),
  scope: MemoryScopeSchema,
  scopeValue: z.string().nullable(),
  content: z.string(),
  source: MemorySourceSchema,
  sourceEmailId: z.string().nullable().optional(),
  enabled: z.boolean(),
  memoryType: MemoryTypeSchema.default("drafting"),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type Memory = z.infer<typeof MemorySchema>;

// Draft memory (low-confidence observation, promoted to Memory after repeated confirmation)
export const DraftMemorySchema = z.object({
  id: z.string(),
  accountId: z.string(),
  scope: MemoryScopeSchema,
  scopeValue: z.string().nullable(),
  content: z.string(),
  voteCount: z.number(),
  sourceEmailIds: z.array(z.string()),
  // Context about where this observation came from (for understanding scope)
  senderEmail: z.string().nullable(),
  senderDomain: z.string().nullable(),
  subject: z.string().nullable(),
  emailContext: z.string().nullable(), // Brief description of what the email was about
  memoryType: MemoryTypeSchema.default("drafting"),
  createdAt: z.number(),
  lastVotedAt: z.number(),
});
export type DraftMemory = z.infer<typeof DraftMemorySchema>;

// Contact suggestion for email autocomplete
export type ContactSuggestion = {
  email: string;
  name: string;
  frequency: number;
};

// ==============================================
// Snippets (reusable text blocks for composing)
export const SnippetSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  name: z.string().min(1),
  body: z.string(), // HTML content
  shortcut: z.string().optional(), // trigger text (e.g. "thanks")
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type Snippet = z.infer<typeof SnippetSchema>;

// Inbox Splits (filtered inbox sections)
// ==============================================

// Condition types:
// - "from": matches sender email/name (supports wildcards like *@company.com)
// - "to": matches recipient email/name (supports wildcards)
// - "subject": matches subject line (supports wildcards)
// - "label": matches Gmail label ID exactly
// - "auto_label": matches an auto label id (e.g. "newsletter")
// - "needs_reply": matches emails showing the Reply pill (value unused)
export const SplitConditionSchema = z.object({
  type: z.enum(["from", "to", "subject", "label", "has_attachment", "auto_label", "needs_reply"]),
  value: z.string(),
  negate: z.boolean().optional(),
});

export type SplitCondition = z.infer<typeof SplitConditionSchema>;

export const InboxSplitSchema = z.object({
  id: z.string(),
  accountId: z.string(), // Splits are per-account
  name: z.string(),
  icon: z.string().optional(),
  conditions: z.array(SplitConditionSchema),
  conditionLogic: z.enum(["and", "or"]),
  order: z.number(),
  exclusive: z.boolean().optional(), // If true, matching emails are hidden from "All" inbox
});

export type InboxSplit = z.infer<typeof InboxSplitSchema>;

// IPC response wrapper
export type IpcResponse<T> =
  | { success: true; data: T }
  | { success: false; error: string; cancelled?: boolean };

// ============================================
// Onboarding Types
// ============================================

export interface OnboardingSyncResult {
  accountId: string;
  email: string;
  totalSynced: number;
  /** Total emails in Gmail's INBOX label (may be larger than totalSynced) */
  totalInboxCount: number;
  oldMarked: number;
  recentCount: number;
  recentEmailIds: string[];
}

// ============================================
// Outbox Types (for offline sending)
// ============================================

export type OutboxStats = {
  pending: number;
  sending: number;
  failed: number;
  total: number;
};

// ============================================
// Snooze Types
// ============================================

export type SnoozedEmail = {
  id: string;
  emailId: string;
  threadId: string;
  accountId: string;
  snoozeUntil: number; // Unix timestamp (ms)
  snoozedAt: number; // Unix timestamp (ms)
};

// ==============================================
// Scheduled Send Types
// ==============================================

type ScheduledMessageStatus = "scheduled" | "sending" | "sent" | "failed" | "cancelled";

export type ScheduledMessage = {
  id: string;
  accountId: string;
  type: "send" | "reply";
  threadId?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyHtml: string;
  bodyText?: string;
  inReplyTo?: string;
  references?: string;
  scheduledAt: number; // Unix timestamp in ms
  status: ScheduledMessageStatus;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
  sentAt?: number;
};

export type ScheduledMessageStats = {
  scheduled: number;
  total: number;
};
