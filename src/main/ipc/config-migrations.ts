import { LlmProviderSchema, type Config, type LlmProvider } from "../../shared/types";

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
