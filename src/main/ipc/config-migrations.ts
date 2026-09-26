import {
  DEFAULT_ANALYSIS_PROMPT,
  LlmProviderSchema,
  type Config,
  type LlmProvider,
} from "../../shared/types";

/** Keys of backends this fork removed. */
const REMOVED_KEYS = [
  "anthropicApiKey",
  "ollamaCloud",
  "opencode",
  "hostler",
  "openclaw",
  "backgroundAgentProvider",
] as const;

/**
 * v4: this fork replaced Anthropic API / Ollama / Hostler / OpenCode /
 * OpenClaw with OpenRouter + Claude/Codex subscriptions. Drops the removed
 * keys and any feature routed to a backend that no longer exists (those
 * features fall back to DEFAULT_FEATURE_PROVIDERS). Pure, so it is testable
 * without electron-store.
 */
export function migrateConfigToV4(config: Config): Config {
  const legacy: Record<string, unknown> = { ...config };
  for (const key of REMOVED_KEYS) delete legacy[key];

  const featureProviders: Record<string, LlmProvider> = {};
  for (const [feature, provider] of Object.entries(config.featureProviders ?? {})) {
    const parsed = LlmProviderSchema.safeParse(provider);
    if (parsed.success) featureProviders[feature] = parsed.data;
  }

  return {
    // The removed keys are gone from Config's type; the stored object may still carry them.
    ...(legacy as Config),
    featureProviders,
    senderLookupProvider: config.senderLookupProvider === "exa" ? "exa" : "llm",
    configVersion: 4,
  };
}

/** The default analysis prompt before v5, which counted any task as "needs reply". */
const V4_DEFAULT_ANALYSIS_PROMPT = `Analyze this email and decide if it requires a reply from me.

NEEDS REPLY (Priority):
- Direct questions addressed to me
- Requests requiring my response or decision
- Meeting coordination needing my input
- Business/personal emails expecting a reply
- Action items assigned to me
- Anything that requires me to do external work (update a doc, send an invite, etc.)

OTHER (no reply needed):
- Newsletters, marketing, promotions
- Automated notifications (GitHub, CI/CD, receipts, shipping, alerts)
- Calendar invites (handled by calendar app)
- CC'd emails where I'm not the primary recipient
- FYI-only messages with no question or action
- Transactional emails (order confirmations, password resets, etc.)
- Social media notifications
- Mailing list digests`;

/**
 * v5: needs-reply now means "the sender expects a written reply"; tasks are the
 * Action Required label. A stored copy of the old default prompt would read as
 * a customization (and be sent to Jev as extra rules), so replace it.
 */
export function migrateConfigToV5(config: Config): Config {
  return {
    ...config,
    analysisPrompt:
      config.analysisPrompt === V4_DEFAULT_ANALYSIS_PROMPT
        ? DEFAULT_ANALYSIS_PROMPT
        : config.analysisPrompt,
    configVersion: 5,
  };
}
