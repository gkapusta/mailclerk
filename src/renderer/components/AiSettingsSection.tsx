import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_CLASSIFIER_CONFIG,
  DEFAULT_FEATURE_PROVIDERS,
  DEFAULT_MODEL_CONFIG,
  LLM_PROVIDERS,
  LLM_PROVIDER_LABELS,
  MODEL_TIERS,
  MODEL_TIER_LABELS,
  OPENROUTER_TIER_MODELS,
  DEFAULT_OPENROUTER_FEATURE_MODELS,
  LlmProviderSchema,
  ModelTierSchema,
  SenderLookupProviderSchema,
  type AiBackendStatus,
  type ClassifierConfig,
  type Config,
  type LlmProvider,
  type ModelConfig,
  type SenderLookupProvider,
} from "../../shared/types";

type Feature = keyof ModelConfig;

const FEATURES: { key: Feature; label: string; description: string }[] = [
  {
    key: "analysis",
    label: "Email Analysis",
    description: "Needs-reply when Jev is unsure; labels when Jev is off",
  },
  { key: "drafts", label: "Draft Generation", description: "Writing reply drafts" },
  { key: "refinement", label: "Draft Refinement", description: "Improving drafts from feedback" },
  { key: "calendaring", label: "Scheduling Detection", description: "Calendar-related emails" },
  { key: "senderLookup", label: "Sender Lookup", description: "Web search for sender info" },
  {
    key: "styleInference",
    label: "Writing Style",
    description: "Learning your style from sent mail and draft edits",
  },
  {
    key: "agentDrafter",
    label: "Agent Drafter",
    description: "Background auto-drafts and “Regenerate draft”",
  },
  { key: "agentChat", label: "Agent Chat", description: "Interactive agent sidebar (⌘J)" },
  { key: "summary", label: "Thread Summary", description: "One-line summary atop each thread" },
];

/** Staged form state; saved in one settings:set call. */
interface AiForm {
  openrouterApiKey: string;
  featureProviders: Record<Feature, LlmProvider>;
  featureModels: Partial<Record<Feature, string>>;
  modelConfig: ModelConfig;
  classifier: ClassifierConfig;
  senderLookupProvider: SenderLookupProvider;
  exaApiKey: string;
}

function formFromConfig(config: Config): AiForm {
  return {
    openrouterApiKey: config.openrouterApiKey ?? "",
    featureProviders: { ...DEFAULT_FEATURE_PROVIDERS, ...config.featureProviders },
    featureModels: { ...config.featureModels },
    modelConfig: { ...DEFAULT_MODEL_CONFIG, ...config.modelConfig },
    classifier: { ...DEFAULT_CLASSIFIER_CONFIG, ...config.classifier },
    senderLookupProvider: config.senderLookupProvider ?? "llm",
    exaApiKey: config.exaApiKey ?? "",
  };
}

const inputClass =
  "px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-500 rounded-lg bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:ring-2 focus:ring-blue-500 focus:border-transparent";
const cardClass =
  "bg-white dark:bg-gray-800 p-4 rounded-lg border border-gray-200 dark:border-gray-600 mb-6";

function StatusDot({ ok }: { ok: boolean }) {
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full ${ok ? "bg-green-500" : "bg-gray-300 dark:bg-gray-600"}`}
    />
  );
}

export function AiSettingsSection({ config }: { config: Config }) {
  const queryClient = useQueryClient();
  // Hydrated once from the config the panel loaded; refetches must not
  // overwrite unsaved edits.
  const [form, setForm] = useState<AiForm>(() => formFromConfig(config));
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | string>("idle");
  const [loggingIn, setLoggingIn] = useState<"claude" | "codex" | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);

  const {
    data: status,
    refetch: refetchStatus,
    isFetching: statusLoading,
  } = useQuery({
    queryKey: ["ai-backend-status"],
    queryFn: async () => {
      const result = (await window.api.settings.getAiBackendStatus()) as {
        success: boolean;
        data?: AiBackendStatus;
        error?: string;
      };
      if (!result.success || !result.data) throw new Error(result.error ?? "Status check failed");
      return result.data;
    },
  });

  const update = (patch: Partial<AiForm>) => setForm((f) => ({ ...f, ...patch }));

  const save = async () => {
    setSaveState("saving");
    const key = form.openrouterApiKey.trim();
    if (key && key !== (config.openrouterApiKey ?? "")) {
      const check = (await window.api.settings.validateOpenRouterKey(key)) as {
        success: boolean;
        error?: string;
      };
      if (!check.success) {
        setSaveState(check.error ?? "Invalid OpenRouter key");
        return;
      }
    }
    const result = (await window.api.settings.set({
      openrouterApiKey: key || undefined,
      featureProviders: form.featureProviders,
      featureModels: Object.fromEntries(
        Object.entries(form.featureModels).filter(([, v]) => v && v.trim()),
      ),
      modelConfig: form.modelConfig,
      classifier: form.classifier,
      senderLookupProvider: form.senderLookupProvider,
      exaApiKey: form.exaApiKey || undefined,
    })) as { success: boolean; error?: string };
    if (!result.success) {
      setSaveState(result.error ?? "Could not save settings.");
      return;
    }
    setSaveState("saved");
    setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 2000);
    queryClient.invalidateQueries({ queryKey: ["general-config"] });
    refetchStatus();
  };

  const login = async (backend: "claude" | "codex") => {
    setLoggingIn(backend);
    setLoginError(null);
    const result = (await window.api.settings.loginAiBackend(backend)) as {
      success: boolean;
      error?: string;
    };
    setLoggingIn(null);
    if (!result.success) setLoginError(result.error ?? "Login failed");
    refetchStatus();
  };

  const backendReady = (p: LlmProvider): boolean | undefined => {
    if (!status) return undefined;
    if (p === "openrouter") return status.openrouter.configured || Boolean(form.openrouterApiKey);
    if (p === "claude-subscription") return status.claude.loggedIn;
    return status.codex.loggedIn;
  };

  const jevNeedsKey = form.classifier.engine === "jev" && !form.openrouterApiKey.trim();

  return (
    <>
      {/* Backends */}
      <div className={cardClass}>
        <div className="mb-3 flex items-start justify-between">
          <div>
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">AI Backends</h3>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              Subscriptions use the logins of the <code>claude</code> and <code>codex</code> CLIs on
              this Mac. OpenRouter is billed per token to your OpenRouter account and also powers
              Jev.
            </p>
          </div>
          <button
            type="button"
            onClick={() => refetchStatus()}
            className="text-xs text-blue-600 dark:text-blue-400 hover:underline shrink-0 ml-4"
          >
            {statusLoading ? "Checking…" : "Recheck"}
          </button>
        </div>
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <StatusDot ok={Boolean(status?.openrouter.configured)} />
            <label
              htmlFor="openrouter-key"
              className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300"
            >
              OpenRouter API key
            </label>
            <input
              id="openrouter-key"
              type="password"
              value={form.openrouterApiKey}
              onChange={(e) => update({ openrouterApiKey: e.target.value })}
              placeholder="sk-or-…"
              className={`flex-1 ${inputClass}`}
            />
          </div>
          <div className="flex items-center gap-3 text-sm">
            <StatusDot ok={Boolean(status?.claude.loggedIn)} />
            <span className="font-medium w-44 text-gray-700 dark:text-gray-300">
              Claude subscription
            </span>
            <span className="text-gray-600 dark:text-gray-400" data-testid="claude-status">
              {status ? status.claude.detail : "Checking…"}
            </span>
            {status && !status.claude.loggedIn && (
              <button
                type="button"
                onClick={() => login("claude")}
                disabled={loggingIn !== null}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50"
              >
                {loggingIn === "claude" ? "Waiting for browser…" : "Log in"}
              </button>
            )}
          </div>
          <div className="flex items-center gap-3 text-sm">
            <StatusDot ok={Boolean(status?.codex.loggedIn)} />
            <span className="font-medium w-44 text-gray-700 dark:text-gray-300">
              Codex subscription
            </span>
            <span className="text-gray-600 dark:text-gray-400" data-testid="codex-status">
              {status ? status.codex.detail : "Checking…"}
            </span>
            {status && !status.codex.loggedIn && (
              <button
                type="button"
                onClick={() => login("codex")}
                disabled={loggingIn !== null}
                className="text-xs text-blue-600 dark:text-blue-400 hover:underline disabled:opacity-50"
              >
                {loggingIn === "codex" ? "Waiting for browser…" : "Log in"}
              </button>
            )}
          </div>
          {loginError && <p className="text-xs text-red-600 dark:text-red-400">{loginError}</p>}
        </div>
      </div>

      {/* Classifier */}
      <div className={cardClass}>
        <div className="mb-3">
          <h3 className="font-semibold text-gray-900 dark:text-gray-100">Triage Classifier</h3>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
            Jev (TypeSafe, via OpenRouter) answers “needs a reply?” and every auto label in one ~100
            ms call with calibrated probabilities. An uncertain needs-reply answer goes to the Email
            Analysis model below; labels use the threshold.
          </p>
        </div>
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <label
              htmlFor="classifier-engine"
              className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300"
            >
              Engine
            </label>
            <select
              id="classifier-engine"
              value={form.classifier.engine}
              onChange={(e) =>
                update({
                  classifier: {
                    ...form.classifier,
                    engine: e.target.value === "llm" ? "llm" : "jev",
                  },
                })
              }
              className={inputClass}
            >
              <option value="jev">Jev first, LLM when unsure</option>
              <option value="llm">LLM only</option>
            </select>
          </div>
          {form.classifier.engine === "jev" && (
            <>
              <div className="flex items-center gap-3">
                <label
                  htmlFor="jev-model"
                  className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300"
                >
                  Jev model
                </label>
                <input
                  id="jev-model"
                  value={form.classifier.jevModel}
                  onChange={(e) =>
                    update({ classifier: { ...form.classifier, jevModel: e.target.value } })
                  }
                  className={`w-64 ${inputClass}`}
                />
              </div>
              <div className="flex items-center gap-3">
                <span className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300">
                  Decide without LLM when
                </span>
                <span className="text-sm text-gray-600 dark:text-gray-400">p ≥</span>
                <input
                  type="number"
                  aria-label="Yes threshold"
                  min={0.5}
                  max={1}
                  step={0.01}
                  value={form.classifier.yesThreshold}
                  onChange={(e) =>
                    update({
                      classifier: { ...form.classifier, yesThreshold: Number(e.target.value) },
                    })
                  }
                  className={`w-20 ${inputClass}`}
                />
                <span className="text-sm text-gray-600 dark:text-gray-400">or p ≤</span>
                <input
                  type="number"
                  aria-label="No threshold"
                  min={0}
                  max={0.5}
                  step={0.01}
                  value={form.classifier.noThreshold}
                  onChange={(e) =>
                    update({
                      classifier: { ...form.classifier, noThreshold: Number(e.target.value) },
                    })
                  }
                  className={`w-20 ${inputClass}`}
                />
              </div>
              <div className="flex items-center gap-3">
                <label
                  htmlFor="label-threshold"
                  className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300"
                >
                  Label threshold
                </label>
                <input
                  id="label-threshold"
                  type="number"
                  min={0.05}
                  max={0.95}
                  step={0.05}
                  value={form.classifier.labelThreshold}
                  onChange={(e) =>
                    update({
                      classifier: {
                        ...form.classifier,
                        labelThreshold: Number(e.target.value),
                      },
                    })
                  }
                  className={`w-20 ${inputClass}`}
                />
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  A label applies when Jev&apos;s probability reaches this
                </span>
              </div>
              {jevNeedsKey && (
                <p className="text-xs text-amber-600 dark:text-amber-400">
                  Jev needs an OpenRouter key. Without one, triage uses the LLM only.
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {/* Per-feature routing */}
      <div className={cardClass}>
        <div className="mb-3">
          <h3 className="font-semibold text-gray-900 dark:text-gray-100">AI Features</h3>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
            Backend and size per feature. On OpenRouter you can name any model slug instead of a
            size (e.g. <code>google/gemini-3.5-flash</code>). Agent features on Codex run the Codex
            agent.
          </p>
        </div>
        <div className="space-y-1">
          {FEATURES.map(({ key, label, description }) => {
            const provider = form.featureProviders[key];
            const ready = backendReady(provider);
            return (
              <div
                key={key}
                className="py-2 border-b border-gray-100 dark:border-gray-700 last:border-0"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{label}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">{description}</p>
                  </div>
                  <select
                    aria-label={`Backend for ${label}`}
                    value={provider}
                    onChange={(e) => {
                      const parsed = LlmProviderSchema.safeParse(e.target.value);
                      if (parsed.success) {
                        update({
                          featureProviders: { ...form.featureProviders, [key]: parsed.data },
                        });
                      }
                    }}
                    className={inputClass}
                  >
                    {LLM_PROVIDERS.map((p) => (
                      <option key={p} value={p}>
                        {LLM_PROVIDER_LABELS[p]}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={`Size for ${label}`}
                    value={form.modelConfig[key]}
                    onChange={(e) => {
                      const parsed = ModelTierSchema.safeParse(e.target.value);
                      if (parsed.success) {
                        update({ modelConfig: { ...form.modelConfig, [key]: parsed.data } });
                      }
                    }}
                    className={inputClass}
                  >
                    {MODEL_TIERS.map((tier) => (
                      <option key={tier} value={tier}>
                        {MODEL_TIER_LABELS[tier]}
                      </option>
                    ))}
                  </select>
                  {provider === "openrouter" && (
                    <input
                      aria-label={`OpenRouter model for ${label}`}
                      value={form.featureModels[key] ?? ""}
                      onChange={(e) =>
                        update({ featureModels: { ...form.featureModels, [key]: e.target.value } })
                      }
                      placeholder={
                        DEFAULT_OPENROUTER_FEATURE_MODELS[key] ??
                        OPENROUTER_TIER_MODELS[form.modelConfig[key]]
                      }
                      className={`w-56 ${inputClass}`}
                    />
                  )}
                </div>
                {ready === false && (
                  <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">
                    {provider === "openrouter"
                      ? "Add an OpenRouter key above."
                      : provider === "claude-subscription"
                        ? "Log in with `claude` in a terminal."
                        : "Log in with `codex login` in a terminal."}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Sender lookup search */}
      <div className={cardClass}>
        <div className="mb-3">
          <h3 className="font-semibold text-gray-900 dark:text-gray-100">Sender Lookup Search</h3>
          <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
            “Model web search” lets the Sender Lookup backend search on its own. Exa searches first
            and the model only extracts the profile.
          </p>
        </div>
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <label
              htmlFor="sender-lookup-provider"
              className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300"
            >
              Search
            </label>
            <select
              id="sender-lookup-provider"
              value={form.senderLookupProvider}
              onChange={(e) => {
                const parsed = SenderLookupProviderSchema.safeParse(e.target.value);
                if (parsed.success) update({ senderLookupProvider: parsed.data });
              }}
              className={inputClass}
            >
              <option value="llm">Model web search</option>
              <option value="exa">Exa</option>
            </select>
          </div>
          {form.senderLookupProvider === "exa" && (
            <div className="flex items-center gap-3">
              <label
                htmlFor="exa-api-key"
                className="text-sm font-medium w-44 text-gray-700 dark:text-gray-300"
              >
                Exa API key
              </label>
              <input
                id="exa-api-key"
                type="password"
                value={form.exaApiKey}
                onChange={(e) => update({ exaApiKey: e.target.value })}
                placeholder="Get one at dashboard.exa.ai"
                className={`flex-1 ${inputClass}`}
              />
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3 mb-6">
        <button
          type="button"
          onClick={save}
          disabled={saveState === "saving"}
          className="px-4 py-2 text-sm font-medium text-white bg-blue-600 dark:bg-blue-500 rounded-lg hover:bg-blue-700 dark:hover:bg-blue-600 disabled:opacity-50"
        >
          {saveState === "saving" ? "Saving…" : "Save AI settings"}
        </button>
        {saveState === "saved" && (
          <span className="text-sm text-green-600 dark:text-green-400">Saved</span>
        )}
        {saveState !== "idle" && saveState !== "saving" && saveState !== "saved" && (
          <span className="text-sm text-red-600 dark:text-red-400">{saveState}</span>
        )}
      </div>
    </>
  );
}
