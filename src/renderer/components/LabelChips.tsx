import type { Classification, LabelColor, LabelDefinition } from "../../shared/types";
import { useAppStore } from "../store";

export const LABEL_CHIP_CLASSES: Record<LabelColor, string> = {
  blue: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300",
  amber: "bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300",
  purple: "bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300",
  gray: "bg-gray-100 dark:bg-gray-700/60 text-gray-600 dark:text-gray-300",
  teal: "bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300",
  green: "bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300",
  indigo: "bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300",
  rose: "bg-rose-100 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300",
  orange: "bg-orange-100 dark:bg-orange-900/30 text-orange-800 dark:text-orange-300",
  cyan: "bg-cyan-100 dark:bg-cyan-900/30 text-cyan-700 dark:text-cyan-300",
};

/** Applied labels in definition order; unknown ids (deleted labels) are skipped. */
export function appliedLabels(
  classification: Classification,
  definitions: readonly LabelDefinition[],
): LabelDefinition[] {
  return definitions.filter((d) => classification.labels.includes(d.id));
}

function describe(label: LabelDefinition, classification: Classification): string {
  const p = classification.probabilities?.[label.id];
  const who =
    classification.decidedBy === "user"
      ? "set by you"
      : classification.decidedBy === "jev"
        ? `Jev ${p === undefined ? "" : `${Math.round(p * 100)}%`}`
        : "fallback model";
  const effect =
    label.routing === "important"
      ? " · keeps in Important"
      : label.routing === "other"
        ? " · moves to Other"
        : "";
  return `${label.name} — ${who}${effect}`;
}

export function LabelChips({
  classification,
  className = "",
  inverted = false,
  max = 3,
}: {
  classification: Classification;
  className?: string;
  /** For selected rows with a dark highlight. */
  inverted?: boolean;
  max?: number;
}) {
  const definitions = useAppStore((s) => s.labelDefinitions);
  const labels = appliedLabels(classification, definitions);
  if (labels.length === 0) return null;
  const shown = labels.slice(0, max);
  const hidden = labels.length - shown.length;
  return (
    <>
      {shown.map((label) => (
        <span
          key={label.id}
          title={describe(label, classification)}
          className={`rounded flex-shrink-0 font-medium whitespace-nowrap ${
            inverted ? "bg-white/20 text-white" : LABEL_CHIP_CLASSES[label.color]
          } ${className}`}
        >
          {label.name}
        </span>
      ))}
      {hidden > 0 && (
        <span
          title={labels
            .slice(max)
            .map((l) => l.name)
            .join(", ")}
          className={`rounded flex-shrink-0 text-gray-500 dark:text-gray-400 ${className}`}
        >
          +{hidden}
        </span>
      )}
    </>
  );
}
