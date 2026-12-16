import { useAppStore, type EmailThread } from "../store";
import { mergeAndThreadSearchResults } from "./searchResults";

export function actOnThread(action: "archive" | "trash" | "advance", threads: EmailThread[]) {
  const s = useAppStore.getState();
  const id = s.selectedThreadId;
  if (!id) return;
  const list = s.activeSearchQuery
    ? mergeAndThreadSearchResults(
        s.activeSearchResults,
        s.remoteSearchResults,
        s.accounts.find((a) => a.id === s.currentAccountId)?.email,
      )
    : s.currentSplitId === "__drafts__"
      ? threads.filter((t) => t.draft?.body)
      : threads;
  const i = list.findIndex((t) => t.threadId === id);
  const target =
    list[i]?.latestEmail ??
    s.emails.find((e) => e.id === s.selectedEmailId) ??
    s.sentEmails.find((e) => e.id === s.selectedEmailId);
  if (!target) return;
  const emails = Array.from(
    new Map(
      [...(list[i]?.emails ?? []), ...s.sentEmails, ...s.emails]
        .filter((e) => e.threadId === id && e.accountId === target.accountId)
        .map((e) => [e.id, e]),
    ).values(),
  );
  const accountId = emails[0]?.accountId;
  if (!accountId || !emails.length) return;
  const next = i < 0 ? undefined : (list[i + 1] ?? list[i - 1]);
  const ids = emails.map((e) => e.id);
  if (s.activeSearchQuery && next) s.addEmails(next.emails);
  if (action !== "advance" && s.activeSearchQuery)
    for (const emailId of ids) s.removeSearchResult(emailId);
  if (action !== "advance") {
    s.addUndoAction(
      {
        id: action + "-" + id + "-" + Date.now(),
        type: action,
        threadCount: 1,
        accountId,
        emails,
        scheduledAt: Date.now(),
        delayMs: 5000,
      },
      { threadId: next?.threadId ?? null, emailId: next?.latestEmail.id ?? null },
    );
  } else {
    useAppStore.setState({
      selectedEmailId: next?.latestEmail.id ?? null,
      selectedThreadId: next?.threadId ?? null,
    });
  }
  if (!next || s.activeSearchQuery) s.setViewMode("split");
  else if (s.viewMode === "full") s.markThreadAsRead(next.threadId);
}
