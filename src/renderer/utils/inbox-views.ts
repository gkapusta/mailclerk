import type { EmailThread } from "../store";
import type { FollowUpReminder, InboxSplit } from "../../shared/types";
export const workViews = [
  { id: "__reply__", name: "Reply", label: "needs_reply" },
  { id: "__act__", name: "Act", label: "action_required" },
  { id: "__waiting__", name: "Waiting", label: "waiting_on" },
];
export const isWorkView = (id: string | null) => workViews.some((v) => v.id === id);
export function matchesWork(
  t: EmailThread,
  id: string,
  reminders: ReadonlyMap<string, FollowUpReminder>,
) {
  const labels = t.analysis?.classification?.labels ?? [];
  if (id === "__reply__") return !!t.analysis?.needsReply && !t.userReplied;
  if (id === "__act__") return labels.includes("action_required");
  return labels.includes("waiting_on") || reminders.has(t.latestEmail.accountId + ":" + t.threadId);
}
export function customViews(splits: InboxSplit[], account: string | null) {
  return splits
    .filter((s) => !account || s.accountId === account)
    .filter((s) => {
      const [c] = s.conditions;
      return (
        !account ||
        s.exclusive ||
        s.conditions.length !== 1 ||
        c.negate ||
        !(
          c.type === "needs_reply" ||
          (c.type === "auto_label" && ["action_required", "waiting_on"].includes(c.value))
        )
      );
    })
    .sort((a, b) => a.order - b.order);
}
