/**
 * Backend selection for evals, from env:
 *   EVAL_PROVIDER    openrouter (default) | claude-subscription | codex-subscription
 *   OPENROUTER_API_KEY  required for openrouter and for Jev
 *   EVAL_CLASSIFIER  llm (default) | jev — triage analyzers ask Jev first
 */
import {
  DEFAULT_CLASSIFIER_CONFIG,
  DEFAULT_MODEL_CONFIG,
  LlmProviderSchema,
  resolveModelId,
  type LlmProvider,
  type ModelConfig,
} from "../../src/shared/types";
import { setOpenRouterApiKey } from "../../src/main/services/llm-service";
import { jevSettingsFrom, type JevSettings } from "../../src/main/services/jev-classifier";

setOpenRouterApiKey(process.env.OPENROUTER_API_KEY);

export function evalProvider(): LlmProvider {
  return LlmProviderSchema.parse(process.env.EVAL_PROVIDER ?? "openrouter");
}

export function evalModelConfig(feature: keyof ModelConfig): { provider: LlmProvider; model: string } {
  const provider = evalProvider();
  return { provider, model: resolveModelId(provider, DEFAULT_MODEL_CONFIG[feature]) };
}

export function evalJev(): JevSettings | null {
  if (process.env.EVAL_CLASSIFIER !== "jev") return null;
  const settings = jevSettingsFrom(DEFAULT_CLASSIFIER_CONFIG);
  if (!settings) throw new Error("EVAL_CLASSIFIER=jev needs OPENROUTER_API_KEY");
  return settings;
}

/** Exit with a clear message when the selected backend has no credentials. */
export function assertEvalCredentials(): void {
  if (evalProvider() === "openrouter" && !process.env.OPENROUTER_API_KEY) {
    console.error(
      "OPENROUTER_API_KEY is required (or set EVAL_PROVIDER=claude-subscription). Local-only.",
    );
    process.exit(1);
  }
}
