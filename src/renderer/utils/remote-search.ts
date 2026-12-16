import { useAppStore } from "../store";
import type { DashboardEmail, IpcResponse } from "../../shared/types";
import { createSearchResponseGuard } from "./search-response-guard";

export async function searchAccounts(
  query: string,
  ids: string[],
  limit: number,
  tokens?: Record<string, string | undefined>,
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
    failed: Object.fromEntries(pages.filter((p) => p.failed).map((p) => [p.id, tokens?.[p.id]])),
  };
}
// A failed account keeps its own cursor, including undefined for page one.
// Loading more never retries that account or discards pages already fetched.
export async function loadRemotePage(mode: boolean | "retry" = false) {
  const state = useAppStore.getState();
  const query = state.activeSearchQuery;
  const tokens =
    mode === "retry" ? state.failedSearchPages : mode ? state.remoteSearchNextPageToken : undefined;
  if (!query || !state.isOnline || state.remoteSearchLoadingMore || (mode && !tokens)) return;
  const ids = tokens
    ? Object.keys(tokens)
    : state.currentAccountId
      ? [state.currentAccountId]
      : state.accounts.map((a) => a.id);
  const current = createSearchResponseGuard();
  if (mode) state.setRemoteSearchLoadingMore(true);
  else state.setRemoteSearching();
  try {
    const { emails, next, failed } = await searchAccounts(query, ids, 50, tokens ?? undefined);
    if (!current()) return;
    if (mode) state.appendRemoteSearchResults(emails);
    else state.setRemoteSearchResults(emails);
    const pages = { ...(mode === "retry" ? state.remoteSearchNextPageToken : {}), ...next };
    const failedSearchPages = { ...(mode === true ? state.failedSearchPages : {}), ...failed };
    const unavailable = Object.keys(failedSearchPages).map(
      (id) => state.accounts.find((a) => a.id === id)?.email ?? "an account",
    );
    useAppStore.setState({
      remoteSearchNextPageToken: Object.keys(pages).length ? pages : null,
      failedSearchPages,
      remoteSearchError: unavailable.length ? "Couldn’t search " + unavailable.join(", ") : null,
      remoteSearchStatus: unavailable.length ? "error" : "complete",
    });
  } finally {
    if (current()) state.setRemoteSearchLoadingMore(false);
  }
}
