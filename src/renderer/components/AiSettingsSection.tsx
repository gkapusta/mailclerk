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
const profiles: [string, Feature[]][] = [
  ["Triage", ["analysis"]],
  ["Summaries & research", ["summary", "senderLookup"]],
  ["Writing", ["drafts", "refinement", "calendaring", "agentDrafter"]],
  ["Style & chat", ["styleInference", "agentChat"]],
];
interface AiForm {
  syncDraftsToGmail: boolean;
  backgroundAnalysis: boolean;
  draftScope: Config["draftScope"] | "off";
  summaryMode: Config["summaryMode"];
  learnFromEdits: boolean;
  enableSenderLookup: boolean;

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
    syncDraftsToGmail: config.syncDraftsToGmail ?? false,
    backgroundAnalysis: config.backgroundAnalysis ?? true,
    draftScope: config.autoDraft?.enabled === false ? "off" : (config.draftScope ?? "important"),
    summaryMode: config.summaryMode ?? "long",
    learnFromEdits: config.learnFromEdits ?? true,
    enableSenderLookup: config.enableSenderLookup ?? false,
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
  const [savingPreference, setSavingPreference] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [loggingIn, setLoggingIn] = useState<"claude" | "codex" | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);

  const {
    data: status,
    refetch: refetchStatus,
    isFetching: statusLoading,
  } = useQuery({
    queryKey: ["ai-backend-status"],
    retry: false,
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

  const update = (patch: Partial<AiForm>) => {
    setSaveState("idle");
    setForm((f) => ({ ...f, ...patch }));
    setDirty(true);
  };
  async function preference(patch: Partial<AiForm>) {
    const changes = patch.draftScope
      ? {
          autoDraft: { ...config.autoDraft, enabled: patch.draftScope !== "off" },
          draftScope: patch.draftScope === "off" ? config.draftScope : patch.draftScope,
        }
      : patch;
    setSavingPreference(true);
    try {
      const response = await window.api.settings.set(changes);
      if (!response.success) throw Error();
      setForm((f) => ({ ...f, ...patch }));
      setSaveState("idle");
      void queryClient.invalidateQueries({ queryKey: ["general-config"] });
    } catch {
      setSaveState("Could not save your preference. Try again.");
    } finally {
      setSavingPreference(false);
    }
  }
  const providers = new Set(Object.values(form.featureProviders));
  const [customize, setCustomize] = useState(false);
  function setGroup(keys: Feature[], value: string, provider: boolean) {
    const patch = {
      featureProviders: { ...form.featureProviders },
      modelConfig: { ...form.modelConfig },
      featureModels: { ...form.featureModels },
    };
    for (const key of keys) {
      if (provider) patch.featureProviders[key] = LlmProviderSchema.parse(value);
      else {
        patch.modelConfig[key] = ModelTierSchema.parse(value);
        delete patch.featureModels[key];
      }
    }
    update(patch);
  }

  const save = async () => {
    const { yesThreshold, noThreshold, labelThreshold, jevModel } = form.classifier;
    if (
      form.classifier.engine === "jev" &&
      (!jevModel.trim() ||
        !(
          yesThreshold >= 0.5 &&
          yesThreshold <= 1 &&
          noThreshold >= 0 &&
          noThreshold <= 0.5 &&
          noThreshold < yesThreshold &&
          labelThreshold >= 0.05 &&
          labelThreshold <= 0.95
        ))
    ) {
      setSaveState("Check the Jev model and thresholds in Advanced.");
      return;
    }
    setSaveState("saving");
    const key = form.openrouterApiKey.trim();
    if (!key && Object.values(form.featureProviders).includes("openrouter")) {
      setSaveState("Connect OpenRouter or change the features using it.");
      return;
    }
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
    setDirty(false);
    setSaveState("saved");
    setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 2000);
    queryClient.invalidateQueries({ queryKey: ["general-config"] });
    refetchStatus();
  };

  const login = async (backend: "claude" | "codex") => {
    setLoggingIn(backend);
    setLoginError(null);
    const result = (await window.api.settings
      .loginAiBackend(backend)
      .catch(() => ({ success: false, error: "Unable to start sign-in. Please try again." }))) as {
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
      <h2 className="text-xl font-semibold mb-4">AI preferences</h2>
      <div className={cardClass}>
        <h3 className="font-semibold mb-3">What runs in the background</h3>
        <fieldset
          disabled={savingPreference || saveState === "saving"}
          className="space-y-3 text-sm"
        >
          {(
            [
              ["backgroundAnalysis", "Sort new mail and identify replies"],
              ["syncDraftsToGmail", "Sync AI drafts to Gmail for use in other clients"],
              ["learnFromEdits", "Learn from sent edits and corrections"],
              ["enableSenderLookup", "Research senders of actionable mail on the web"],
            ] as const
          ).map(([field, label]) => (
            <label key={field} className="flex gap-2 items-center">
              <input
                type="checkbox"
                checked={form[field]}
                onChange={(e) => void preference({ [field]: e.target.checked })}
              />
              {label}
            </label>
          ))}
          <label className="flex items-center justify-between">
            Prepare reply drafts
            <select
              className={inputClass}
              value={form.draftScope}
              onChange={(e) =>
                void preference({ draftScope: e.target.value as AiForm["draftScope"] })
              }
            >
              <option value="off">Only when asked</option>
              <option value="important">High confidence only</option>
              <option value="eligible">All eligible replies</option>
            </select>
          </label>
          <label className="flex items-center justify-between">
            Thread summaries
            <select
              className={inputClass}
              value={form.summaryMode}
              onChange={(e) =>
                void preference({ summaryMode: e.target.value as AiForm["summaryMode"] })
              }
            >
              <option value="long">Long conversations</option>
              <option value="manual">Only when asked</option>
              <option value="off">Off</option>
            </select>
          </label>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Drafts wait for your review. Selected cloud providers receive relevant message content,
            preferences and thread context. Jev also receives recent sender history via OpenRouter.
            Web research can share sender details with search services.
          </p>
        </fieldset>
      </div>
      <div className={cardClass}>
        <label className="flex items-center justify-between font-semibold">
          Default provider
          <select
            className={inputClass}
            value={providers.size === 1 ? form.featureProviders.analysis : ""}
            onChange={(e) =>
              setGroup(
                FEATURES.map((f) => f.key),
                e.target.value,
                true,
              )
            }
          >
            <option disabled value="">
              Mixed providers
            </option>
            {LLM_PROVIDERS.map((p) => (
              <option key={p} value={p}>
                {LLM_PROVIDER_LABELS[p]}
              </option>
            ))}
          </select>
        </label>
        <p className="text-xs text-gray-500 dark:text-gray-400 my-2">
          Changing this updates every feature below. Jev uses its own connection.
        </p>
        <button
          className="text-sm text-blue-600 dark:text-blue-400"
          onClick={() => setCustomize(!customize)}
          aria-expanded={customize}
        >
          Customize by task {customize ? "−" : "+"}
        </button>
        {customize &&
          profiles.map(([label, keys]) => {
            const mixed = keys.some(
              (k) => form.featureProviders[k] !== form.featureProviders[keys[0]],
            );
            const sizes = keys.some(
              (k) => form.modelConfig[k] !== form.modelConfig[keys[0]] || !!form.featureModels[k],
            );
            return (
              <div key={label} className="flex items-center gap-2 mt-3 text-sm">
                <span className="flex-1">{label}</span>
                <select
                  aria-label={label + " provider"}
                  className={inputClass}
                  value={mixed ? "" : form.featureProviders[keys[0]]}
                  onChange={(e) => setGroup(keys, e.target.value, true)}
                >
                  <option value="" disabled>
                    Mixed
                  </option>
                  {LLM_PROVIDERS.map((p) => (
                    <option key={p} value={p}>
                      {LLM_PROVIDER_LABELS[p]}
                    </option>
                  ))}
                </select>
                <select
                  aria-label={label + " size"}
                  className={inputClass}
                  value={sizes ? "" : form.modelConfig[keys[0]]}
                  onChange={(e) => setGroup(keys, e.target.value, false)}
                >
                  <option value="" disabled>
                    Custom
                  </option>
                  {MODEL_TIERS.map((t) => (
                    <option key={t} value={t}>
                      {MODEL_TIER_LABELS[t]}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
      </div>
      {/* Backends */}
      <div className={cardClass}>
        <div className="mb-3 flex items-start justify-between">
          <div>
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">Connections</h3>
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
              {status
                ? status.claude.detail
                : statusLoading
                  ? "Checking…"
                  : "Status unavailable. Try Recheck."}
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
              {status
                ? status.codex.detail
                : statusLoading
                  ? "Checking…"
                  : "Status unavailable. Try Recheck."}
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

      <details className="mb-4">
        <summary className="cursor-pointer text-sm mb-2">
          Advanced classification · {form.classifier.engine === "jev" ? "Automatic" : "Model only"}
        </summary>
        <div className={cardClass}>
          <div className="mb-3">
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">Triage Classifier</h3>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              Jev handles clear decisions and labels in one request. Uncertain replies go to your
              triage model. Without an OpenRouter key, the model handles everything.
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
                <option value="jev">Automatic · Jev first</option>
                <option value="llm">LLM only</option>
              </select>
            </div>
            {form.classifier.engine === "jev" && (
              <>
                <details className="space-y-3">
                  <summary className="cursor-pointer text-sm">
                    Advanced thresholds and model
                  </summary>
                  <button
                    className="text-sm text-blue-500"
                    onClick={() =>
                      update({ classifier: { ...DEFAULT_CLASSIFIER_CONFIG, engine: "jev" } })
                    }
                  >
                    Restore Jev defaults
                  </button>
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
                </details>
                {jevNeedsKey && (
                  <p className="text-xs text-amber-600 dark:text-amber-400">
                    Jev needs an OpenRouter key. Without one, triage uses the LLM only.
                  </p>
                )}
              </>
            )}
          </div>
        </div>
      </details>
      <details className="mb-4">
        <summary className="mb-2 cursor-pointer text-sm">Advanced feature overrides</summary>
        <div className={cardClass}>
          <div className="mb-3">
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">Feature overrides</h3>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              Backend and size per feature. On OpenRouter you can name any model slug instead of a
              size (e.g. <code>google/gemini-3.5-flash</code>). Agent features on Codex run the
              Codex agent.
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
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                        {label}
                      </p>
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
                          update({
                            featureModels: { ...form.featureModels, [key]: e.target.value },
                          })
                        }
                        placeholder={
                          (form.modelConfig[key] === DEFAULT_MODEL_CONFIG[key]
                            ? DEFAULT_OPENROUTER_FEATURE_MODELS[key]
                            : undefined) ?? OPENROUTER_TIER_MODELS[form.modelConfig[key]]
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
      </details>
      {form.enableSenderLookup && (
        <div className={cardClass}>
          <div className="mb-3">
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">Sender Lookup Search</h3>
            <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
              “Model web search” lets the Sender Lookup backend search on its own. Exa searches
              first and the model only extracts the profile.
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
      )}
      <div
        role="status"
        hidden={!dirty && saveState === "idle"}
        className="[&[hidden]]:!hidden sticky bottom-0 flex items-center justify-end gap-3 py-2 bg-gray-50 dark:bg-gray-900"
      >
        <button
          type="button"
          onClick={() =>
            void save().catch(() => setSaveState("Could not save. Check your connection."))
          }
          disabled={saveState === "saving" || savingPreference || !dirty}
          className="px-4 py-2 text-sm font-medium text-white bg-blue-600 dark:bg-blue-500 rounded-lg hover:bg-blue-700 dark:hover:bg-blue-600 disabled:opacity-50"
        >
          {saveState === "saving" ? "Saving…" : "Save provider changes"}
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
