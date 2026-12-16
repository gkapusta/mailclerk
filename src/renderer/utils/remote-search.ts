import { useAppStore } from "../store";
import type { DashboardEmail, IpcResponse } from "../../shared/types";
import { createSearchResponseGuard } from "./search-response-guard";

export async function searchAccounts(
  query: string,
  ids: string[],
  limit: number,
  tokens?: Record<string, string>,
) {
  const pages = await Promise.all(
    ids.map(async (id) => {
      try {
        const response: IpcResponse<{ emails: DashboardEmail[]; nextPageToken?: string }> =
          await window.api.emails.searchRemote(query, id, limit, tokens?.[id]);
        if (response.success)
          return {
            id,
            emails: response.data.emails.map((email) => ({
              ...email,
              accountId: email.accountId ?? id,
            })),
            next: response.data.nextPageToken,
          };
      } catch {
        /* Keep results from the other accounts. */
      }
      return { id, emails: [], failed: true };
    }),
  );
  const emails = pages
    .flatMap((p) => p.emails)
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const next = Object.fromEntries(pages.flatMap((p) => (p.next ? [[p.id, p.next]] : [])));
  return {
    emails,
    next: Object.keys(next).length ? next : null,
    failed: pages.filter((p) => p.failed).length,
  };
}
export async function loadRemotePage(more = false) {
  const state = useAppStore.getState(),
    query = state.activeSearchQuery,
    tokens = more ? state.remoteSearchNextPageToken : null;
  if (
    !query ||
    !state.isOnline ||
    state.remoteSearchLoadingMore ||
    (more && (!tokens || state.remoteSearchStatus !== "complete"))
  )
    return;
  const ids = tokens
    ? Object.keys(tokens)
    : state.currentAccountId
      ? [state.currentAccountId]
      : state.accounts.map((a) => a.id);
  const current = createSearchResponseGuard();
  if (more) state.setRemoteSearchLoadingMore(true);
  else state.setRemoteSearching();
  try {
    const { emails, next, failed } = await searchAccounts(query, ids, 50, tokens ?? undefined);
    if (!current()) return;
    if (more) state.appendRemoteSearchResults(emails);
    else state.setRemoteSearchResults(emails);
    state.setRemoteSearchNextPageToken(next);
    if (failed)
      state.setRemoteSearchError(
        "Could not search " + failed + " account(s). Retry to refresh results.",
      );
  } catch {
    if (current()) state.setRemoteSearchError("Gmail search failed. Try again.");
  } finally {
    if (current()) state.setRemoteSearchLoadingMore(false);
  }
}
