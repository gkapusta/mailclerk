import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_LABELS,
  LABEL_COLORS,
  LabelColorSchema,
  LabelRoutingSchema,
  LABEL_ROUTING_LABELS,
  type Config,
  type LabelDefinition,
} from "../../shared/types";
import { useAppStore } from "../store";
import { LABEL_CHIP_CLASSES } from "./LabelChips";

const inputClass =
  "px-2 py-1 text-sm border border-gray-300 dark:border-gray-500 rounded bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100 focus:ring-2 focus:ring-blue-500 focus:border-transparent";

/** Stable id for a new label: readable slug plus a short random suffix. */
function newLabelId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 24);
  return `${slug || "label"}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Auto labels editor. Each label is one yes/no question to Jev (name +
 * description); each label keeps mail in Important, moves it to Other, or only tags it.
 */
export function LabelsSettings({ config }: { config: Config }) {
  const queryClient = useQueryClient();
  const setLabelDefinitions = useAppStore((s) => s.setLabelDefinitions);
  // Hydrated once; refetches must not overwrite unsaved edits.
  const [labels, setLabels] = useState<LabelDefinition[]>(() => config.labels ?? DEFAULT_LABELS);
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const update = (id: string, patch: Partial<LabelDefinition>) =>
    setLabels((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));

  const add = () =>
    setLabels((ls) => [
      ...ls,
      {
        id: newLabelId("new label"),
        name: "",
        description: "",
        routing: "none",
        color: LABEL_COLORS[ls.length % LABEL_COLORS.length],
      },
    ]);

  const valid = labels.every((l) => l.name.trim() && l.description.trim());

  const save = async (relabel: boolean) => {
    if (!valid) {
      setStatus("Every label needs a name and a description.");
      return;
    }
    setSaving(true);
    try {
      const cleaned = labels.map((l) => ({
        ...l,
        name: l.name.trim(),
        description: l.description.trim(),
      }));
      const result = (await window.api.settings.set({ labels: cleaned })) as {
        success: boolean;
        error?: string;
      };
      if (!result.success) {
        setStatus(result.error ?? "Could not save labels.");
        return;
      }
      setLabels(cleaned);
      setLabelDefinitions(cleaned);
      queryClient.invalidateQueries({ queryKey: ["general-config"] });
      if (relabel) {
        const r = (await window.api.analysis.relabelInbox()) as {
          success: boolean;
          data?: { cleared: number };
        };
        setStatus(
          r.success
            ? `Saved. Re-labeling ${r.data?.cleared ?? 0} inbox emails in the background.`
            : "Saved, but re-labeling failed to start.",
        );
      } else {
        setStatus("Saved. New emails use these labels.");
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white dark:bg-gray-800 p-4 rounded-lg border border-gray-200 dark:border-gray-600 mb-6">
      <div className="mb-3">
        <h3 className="font-semibold text-gray-900 dark:text-gray-100">Auto Labels</h3>
        <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
          Each label is its own yes/no question to Jev. An email can carry several labels or none.
          Write the description as a concrete condition (“from…”, “about…”, “asks the user to…”):
          Jev reads it literally. “Move to Other” takes mail out of Important unless another label
          on it says “Keep in Important”, or it needs your reply.
        </p>
      </div>

      <div className="space-y-3">
        {labels.map((label) => (
          <div
            key={label.id}
            className="p-3 rounded border border-gray-100 dark:border-gray-700 space-y-2"
          >
            <div className="flex items-center gap-2">
              <select
                aria-label={`Color for ${label.name || "new label"}`}
                value={label.color}
                onChange={(e) => {
                  const color = LabelColorSchema.safeParse(e.target.value);
                  if (color.success) update(label.id, { color: color.data });
                }}
                className={`text-xs rounded px-1 py-1 border-0 ${LABEL_CHIP_CLASSES[label.color]}`}
              >
                {LABEL_COLORS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
              <input
                aria-label="Label name"
                value={label.name}
                onChange={(e) => update(label.id, { name: e.target.value })}
                placeholder="Name, e.g. Investors"
                className={`w-44 ${inputClass}`}
              />
              <select
                aria-label={`Effect of ${label.name || "new label"}`}
                value={label.routing}
                onChange={(e) => {
                  const routing = LabelRoutingSchema.safeParse(e.target.value);
                  if (routing.success) update(label.id, { routing: routing.data });
                }}
                className={`ml-2 text-xs ${inputClass}`}
              >
                {LabelRoutingSchema.options.map((r) => (
                  <option key={r} value={r}>
                    {LABEL_ROUTING_LABELS[r]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setLabels((ls) => ls.filter((l) => l.id !== label.id))}
                aria-label={`Delete ${label.name || "label"}`}
                className="ml-auto text-xs text-red-500 hover:text-red-700"
              >
                Delete
              </button>
            </div>
            <textarea
              aria-label="Label description"
              value={label.description}
              onChange={(e) => update(label.id, { description: e.target.value })}
              placeholder="Matches when… e.g. emails from current or prospective investors, or about fundraising or board matters"
              rows={2}
              className={`w-full resize-none ${inputClass}`}
            />
          </div>
        ))}
      </div>

      <div className="flex items-center gap-2 mt-3">
        <button
          type="button"
          onClick={add}
          className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded hover:bg-gray-100 dark:hover:bg-gray-700"
        >
          + Add label
        </button>
        <button
          type="button"
          onClick={() => setLabels(DEFAULT_LABELS)}
          className="px-3 py-1.5 text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
        >
          Reset to defaults
        </button>
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => save(false)}
            disabled={saving}
            className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 rounded hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-50"
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => save(true)}
            disabled={saving}
            title="Clears labels on inbox emails (including your corrections) and labels them again"
            className="px-3 py-1.5 text-sm text-white bg-blue-600 dark:bg-blue-500 rounded hover:bg-blue-700 dark:hover:bg-blue-600 disabled:opacity-50"
          >
            Save &amp; re-label inbox
          </button>
        </div>
      </div>
      {status && <p className="text-xs text-gray-600 dark:text-gray-400 mt-2">{status}</p>}
    </div>
  );
}
