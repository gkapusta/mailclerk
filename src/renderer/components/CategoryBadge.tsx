import {
  EMAIL_CATEGORY_LABELS,
  EMAIL_TAGS,
  URGENCY_LEVELS,
  type Classification,
  type EmailCategory,
} from "../../shared/types";

export const CATEGORY_BADGE_CLASSES: Record<EmailCategory, string> = {
  needs_reply: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300",
  action_required: "bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300",
  waiting_on: "bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300",
  fyi: "bg-gray-100 dark:bg-gray-700/60 text-gray-600 dark:text-gray-300",
  newsletter: "bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300",
  receipt: "bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300",
  calendar: "bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300",
  cold_outreach: "bg-rose-100 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300",
};

/** Human-readable explanation of who picked the category and how sure it was. */
export function describeClassification(c: Classification): string {
  const who =
    c.decidedBy === "user"
      ? "Set by you"
      : c.decidedBy === "jev"
        ? `Jev (${Math.round((c.confidence ?? 0) * 100)}% confidence)`
        : "Fallback model (Jev was unsure or off)";
  const urgency = c.urgency === null ? null : URGENCY_LEVELS[Math.round(c.urgency)];
  const tags = EMAIL_TAGS.filter((t) => c.tags.includes(t.id)).map((t) => t.label);
  return [who, urgency && `Urgency: ${urgency}`, tags.length > 0 && `Tags: ${tags.join(", ")}`]
    .filter(Boolean)
    .join(" · ");
}

export function CategoryBadge({
  classification,
  className = "",
  inverted = false,
}: {
  classification: Classification;
  className?: string;
  /** For selected rows with a dark highlight. */
  inverted?: boolean;
}) {
  return (
    <span
      title={describeClassification(classification)}
      className={`rounded flex-shrink-0 font-medium whitespace-nowrap ${
        inverted ? "bg-white/20 text-white" : CATEGORY_BADGE_CLASSES[classification.category]
      } ${className}`}
    >
      {EMAIL_CATEGORY_LABELS[classification.category]}
      {classification.decidedBy === "llm" ? " ?" : ""}
    </span>
  );
}
