import { setSenderRoute, toggleReply } from "../utils/triage";
import { useState, useEffect, useRef } from "react";
import type { Classification, DashboardEmail } from "../../shared/types";
import { useAppStore } from "../store";
import { LabelChips, LABEL_CHIP_CLASSES } from "./LabelChips";

/** Label chips with a checklist; each toggle is saved as the user's correction. */
function LabelPicker({ email }: { email: DashboardEmail }) {
  const updateEmail = useAppStore((s) => s.updateEmail);
  const definitions = useAppStore((s) => s.labelDefinitions);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => {
      if (e.target instanceof HTMLElement && !e.target.closest("[data-label-picker]"))
        setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  const analysis = email.analysis;
  if (!analysis) return null;
  const classification: Classification = analysis.classification ?? {
    labels: [],
    decidedBy: "user",
  };

  const toggle = async (labelId: string) => {
    const has = classification.labels.includes(labelId);
    const next = has
      ? classification.labels.filter((id) => id !== labelId)
      : [...classification.labels, labelId];
    const result = (await window.api.analysis.setLabels(email.id, next)) as {
      success: boolean;
      data?: Classification;
    };
    if (result.success && result.data) {
      updateEmail(email.id, { analysis: { ...analysis, classification: result.data } });
    } else useAppStore.getState().setError("Could not save your labels");
  };

  return (
    <span data-label-picker className="relative inline-flex items-center gap-1">
      <LabelChips classification={classification} className="text-xs px-2 py-0.5" max={5} />
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label="Edit labels"
        className="text-xs text-gray-400 hover:text-blue-500 dark:hover:text-blue-400"
      >
        {classification.labels.length === 0 ? "+ Label" : "Edit"}
      </button>
      {open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Edit labels"
          className="absolute left-0 top-full mt-1 z-20 w-56 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg py-1"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          }}
        >
          {definitions.map((label, index) => (
            <label
              key={label.id}
              className="flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700"
            >
              <input
                autoFocus={index === 0}
                type="checkbox"
                checked={classification.labels.includes(label.id)}
                onChange={() => toggle(label.id)}
                className="rounded"
              />
              <span className={`rounded px-1.5 py-0.5 ${LABEL_CHIP_CLASSES[label.color]}`}>
                {label.name}
              </span>
            </label>
          ))}
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="w-full text-right px-3 pt-1 text-xs text-gray-400 hover:text-gray-600"
          >
            Done
          </button>
        </div>
      )}
    </span>
  );
}

// Needs-reply override (drives auto-drafting; independent of labels).
const OPTIONS = [
  { value: "priority" as const, label: "Needs reply", needsReply: true },
  { value: "other" as const, label: "No reply", needsReply: false },
];

type OptionValue = (typeof OPTIONS)[number]["value"];

function currentValue(analysis: { needsReply: boolean }): OptionValue {
  return analysis.needsReply ? "priority" : "other";
}

/** Analysis bar: needs-reply override (with optional memory reason) and label editing. */
export function AnalysisPrioritySection({
  email,
  onAnalysisUpdated,
}: {
  email: DashboardEmail;
  onAnalysisUpdated: (newNeedsReply: boolean) => void;
}) {
  const analysis = email.analysis!;
  const current = currentValue(analysis);

  const [isEditing, setIsEditing] = useState(false);
  const [selectedValue, setSelectedValue] = useState<OptionValue>(current);
  const [reason, setReason] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  // Reset state when email changes
  useEffect(() => {
    setIsEditing(false);
    setSelectedValue(currentValue(analysis));
    setReason("");
  }, [email.id]);

  const handleSave = async () => {
    const option = OPTIONS.find((o) => o.value === selectedValue);
    if (!option || selectedValue === current) {
      setIsEditing(false);
      return;
    }

    setIsSaving(true);
    try {
      const response = await window.api.analysis.overridePriority(
        email.id,
        option.needsReply,
        reason.trim() || undefined,
      );
      if (!response.success) throw Error(response.error);
      onAnalysisUpdated(option.needsReply);
      setIsEditing(false);
      setReason("");
    } catch (err) {
      useAppStore
        .getState()
        .setError(err instanceof Error ? err.message : "Could not change triage");
    } finally {
      setIsSaving(false);
    }
  };

  if (!isEditing) {
    return (
      <div className="px-6 py-2 border-b border-gray-100 dark:border-gray-700/50 bg-gray-50 dark:bg-gray-800/50">
        <div className="flex items-center gap-2 text-xs flex-wrap">
          <span
            className={`font-medium ${
              analysis.needsReply
                ? "text-blue-600 dark:text-blue-400"
                : "text-gray-500 dark:text-gray-400"
            }`}
          >
            {analysis.needsReply ? "Needs reply" : "No reply"}
          </span>
          <LabelPicker email={email} />
          <span className="text-gray-500 dark:text-gray-400">
            {analysis.classification?.replySource === "user"
              ? "You"
              : analysis.classification?.replySource === "jev"
                ? "Jev"
                : analysis.classification?.replySource === "llm"
                  ? "Model"
                  : ""}
          </span>
          <button
            type="button"
            className="text-left text-gray-600 dark:text-gray-300 flex-1 min-w-32 truncate hover:underline"
            title="Why this classification?"
            onClick={() => useAppStore.setState({ explanationEmailId: email.id })}
          >
            {analysis.reason || "Why this classification?"}
          </button>
          <SenderRoute email={email} />
          <button
            onClick={() => setIsEditing(true)}
            className="text-xs text-gray-400 hover:text-blue-500 dark:hover:text-blue-400 transition-colors"
          >
            Change
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="px-6 py-2 border-b border-gray-100 dark:border-gray-700/50 bg-gray-50 dark:bg-gray-800/50">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2 text-sm">
          <span className="text-gray-500 dark:text-gray-400 text-xs font-medium">
            Classification:
          </span>
          <div className="flex gap-1">
            {OPTIONS.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setSelectedValue(opt.value)}
                className={`px-2.5 py-1 rounded text-xs font-medium transition-colors ${
                  selectedValue === opt.value
                    ? opt.value === "priority"
                      ? "bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300"
                      : "bg-gray-200 dark:bg-gray-600 text-gray-700 dark:text-gray-200"
                    : "bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-600"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        {selectedValue !== current && (
          <>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSave();
                if (e.key === "Escape") {
                  e.stopPropagation();
                  e.preventDefault();
                  setIsEditing(false);
                  setSelectedValue(current);
                  setReason("");
                }
              }}
              placeholder="Reason (optional) — helps improve future classification"
              className="w-full px-3 py-1.5 text-xs rounded border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-700 dark:text-gray-200 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-400"
              autoFocus
            />
            <div className="flex items-center gap-2 justify-end">
              <button
                onClick={() => {
                  setIsEditing(false);
                  setSelectedValue(current);
                  setReason("");
                }}
                className="px-3 py-1 text-xs text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
              >
                Cancel
              </button>
              <button
                onClick={handleSave}
                disabled={isSaving}
                className="px-3 py-1 text-xs font-medium rounded bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50"
              >
                {isSaving ? "Saving..." : "Save"}
              </button>
            </div>
          </>
        )}
        {selectedValue === current && (
          <div className="flex justify-end">
            <button
              onClick={() => setIsEditing(false)}
              className="px-3 py-1 text-xs text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function SenderRoute({ email }: { email: DashboardEmail }) {
  const route = email.analysis?.classification?.route;
  return (
    <select
      aria-label="Always route this sender"
      className="appearance-auto rounded-md border-gray-200 dark:border-gray-600 bg-none bg-transparent py-1 px-2 text-xs text-gray-600 dark:text-gray-300"
      value={route ?? ""}
      onChange={(e) => void setSenderRoute(email, e.target.value as "important" | "other" | "")}
    >
      <option value="">Automatic routing</option>
      <option value="important">Always Important</option>
      <option value="other">Always Other</option>
    </select>
  );
}

// Both the command palette and message header inspect the same stored decision.
// The probability belongs to Jev's binary question, even when a model took over.
export function ClassificationExplanation() {
  const id = useAppStore((s) => s.explanationEmailId);
  const email = useAppStore((s) =>
    id ? (s.emails.find((e) => e.id === id) ?? s.sentEmails.find((e) => e.id === id)) : undefined,
  );
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (email?.analysis && !ref.current?.open) ref.current?.showModal();
  }, [email]);
  if (!email?.analysis) return null;
  const { classification, needsReply, reason } = email.analysis;
  const source = classification?.replySource;
  const probability = classification?.jevReplyProbability;
  const confidence = source !== "user" && classification?.confident;
  return (
    <dialog
      ref={ref}
      aria-labelledby="why-heading"
      onClose={() => useAppStore.setState({ explanationEmailId: null })}
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
      className="w-[26rem] rounded-xl shadow-xl backdrop:bg-black/30 bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 p-0"
    >
      <div className="p-5">
        <div className="flex items-center justify-between gap-4">
          <h2 id="why-heading" className="font-semibold">
            {needsReply ? "Needs reply" : "No reply needed"}
          </h2>
          <button
            className="text-sm text-gray-500 dark:text-gray-400"
            onClick={() => ref.current?.close()}
          >
            Close
          </button>
        </div>
        <p className="text-xs mt-1 text-gray-500 dark:text-gray-400">
          {source === "user"
            ? "Your correction"
            : source === "jev"
              ? "Jev"
              : source === "llm"
                ? "Language model"
                : "MailClerk"}
          {confidence && " · High confidence"}
        </p>
        <p className="text-sm leading-relaxed mt-4">
          {reason || classification?.evidence || "No explanation recorded."}
        </p>
        {source !== "user" && probability != null && (
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
            Jev estimated a {Math.round(probability * 100)}% chance a reply was needed.
          </p>
        )}
        <div className="mt-5 pt-4 border-t border-gray-200 dark:border-gray-700 flex items-center justify-between gap-2">
          <button
            className="text-sm font-medium text-blue-600 dark:text-blue-400"
            onClick={() => void toggleReply(email)}
          >
            {needsReply ? "Mark as no reply needed" : "Mark as needs reply"}
          </button>
          <SenderRoute email={email} />
        </div>
      </div>
    </dialog>
  );
}
