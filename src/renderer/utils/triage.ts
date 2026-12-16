import type { DashboardEmail } from "../../shared/types";
import { useAppStore } from "../store";
export async function setSenderRoute(email: DashboardEmail, route: "important" | "other" | "") {
  try {
    const response = await window.api.analysis.routeSender(email.id, route);
    if (!response.success) throw Error(response.error);
    for (const row of response.data as DashboardEmail[]) {
      if (row.analysis) useAppStore.getState().updateEmail(row.id, { analysis: row.analysis });
    }
    useAppStore
      .getState()
      .setNotice(
        route
          ? "Sender will go to " + (route === "other" ? "Other" : "Important")
          : "Automatic routing restored",
      );
  } catch (err) {
    useAppStore
      .getState()
      .setError(err instanceof Error ? err.message : "Unable to update routing");
  }
}
export async function toggleReply(email: DashboardEmail) {
  if (!email.analysis) return;
  try {
    const needsReply = !email.analysis.needsReply;
    const r = await window.api.analysis.overridePriority(email.id, needsReply);
    if (!r.success) throw Error(r.error);
    useAppStore.getState().updateEmail(email.id, {
      analysis: {
        ...email.analysis,
        needsReply,
        reason: "Set by you",
        classification: {
          labels: [],
          decidedBy: "user",
          ...email.analysis.classification,
          replySource: "user",
          shouldDraft: needsReply,
        },
      },
    });
  } catch (err) {
    useAppStore
      .getState()
      .setError(err instanceof Error ? err.message : "Could not update reply status");
  }
}
