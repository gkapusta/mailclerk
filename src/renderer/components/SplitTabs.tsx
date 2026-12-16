import { useReminders } from "../hooks/useReminders";
import { useEffect, useRef, useState } from "react";
import { matchesWork, workViews, customViews } from "../utils/inbox-views";
import { useMemo, memo } from "react";
import { useAppStore, useThreadedEmails, type EmailThread } from "../store";
import { threadMatchesSplit as threadMatchesSplitShared } from "../utils/split-conditions";
import { isRoutedToOther, type InboxSplit } from "../../shared/types";

// Thin wrapper around the shared util so the rest of the file can pass
// EmailThread objects directly. The shared util takes the latestEmail to
// avoid an import cycle with the store's EmailThread type.
function threadMatchesSplit(thread: EmailThread, split: InboxSplit): boolean {
  return threadMatchesSplitShared(thread.latestEmail, split);
}

// memo: SplitTabs takes no props, so parent-triggered renders are wasted
// work. EmailList is the parent; under bursts (sync events, prefetch
// progress) it re-renders frequently, and SplitTabs's counts useMemo
// recomputes a regex test per (700 threads × N splits) on each render.
export const SplitTabs = memo(SplitTabsImpl);
function SplitTabsImpl() {
  const reminders = useReminders();
  const allSplits = useAppStore((state) => state.splits);
  const currentAccountId = useAppStore((state) => state.currentAccountId);
  const currentSplitId = useAppStore((state) => state.currentSplitId);
  const setCurrentSplitId = useAppStore((state) => state.setCurrentSplitId);
  const recentlyUnsnoozedThreadIds = useAppStore((state) => state.recentlyUnsnoozedThreadIds);
  const localDrafts = useAppStore((state) => state.localDrafts);
  const { threads, snoozedCount } = useThreadedEmails();
  const labelDefinitions = useAppStore((state) => state.labelDefinitions);

  // Filter splits for current account. In unified mode (currentAccountId
  // === null) include every account's splits — threadMatchesSplit enforces
  // per-account scoping so they don't cross-pollinate.
  const splits = useMemo(
    () =>
      currentAccountId === null
        ? allSplits
        : allSplits.filter((s) => s.accountId === currentAccountId),
    [allSplits, currentAccountId],
  );

  // Shared predicate: threads NOT matching any exclusive split (unless recently unsnoozed)
  const isNonExclusive = useMemo(() => {
    const exclusiveSplits = splits.filter((s) => s.exclusive);
    return (t: EmailThread) =>
      recentlyUnsnoozedThreadIds.has(t.threadId) ||
      !exclusiveSplits.some((s) => threadMatchesSplit(t, s));
  }, [splits, recentlyUnsnoozedThreadIds]);

  // Count both local drafts (compose sessions) and AI-generated drafts (on emails)
  const emailDraftsCount = useMemo(
    () => threads.filter((t) => t.draft && t.draft.body).length,
    [threads],
  );
  const localDraftsCount = useMemo(
    () => localDrafts.filter((d) => !currentAccountId || d.accountId === currentAccountId).length,
    [localDrafts, currentAccountId],
  );
  const draftsCount = emailDraftsCount + localDraftsCount;

  // Calculate thread counts for each split
  const counts = useMemo(() => {
    const map = new Map<string | null, number>();

    const inboxThreads = threads.filter(isNonExclusive);
    map.set(null, inboxThreads.length); // "All" tab
    // Important / Other: routed by labels with "Move to Other"
    const otherCount = inboxThreads.filter((t) =>
      isRoutedToOther(
        t.analysis?.classification,
        labelDefinitions,
        t.analysis?.needsReply === true && !t.userReplied,
      ),
    ).length;
    map.set("__important__", inboxThreads.length - otherCount);
    map.set("__other__", otherCount);

    for (const v of workViews)
      map.set(v.id, inboxThreads.filter((t) => matchesWork(t, v.id, reminders)).length);
    for (const split of splits) {
      const matchingThreads = threads.filter((t) => threadMatchesSplit(t, split));
      map.set(split.id, matchingThreads.length);
    }

    return map;
  }, [threads, splits, isNonExclusive, labelDefinitions, reminders]);

  const bar = useRef<HTMLElement>(null);
  const [pins, setPins] = useState<string[]>(() => {
    try {
      const p = JSON.parse(localStorage.getItem("mailclerk.pins") ?? "[]");
      return Array.isArray(p) ? p : [];
    } catch {
      return [];
    }
  });
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    bar.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [currentSplitId, pins]);
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu]);
  const accounts = useAppStore((s) => s.accounts);
  const custom = customViews(splits, currentAccountId);
  const views = [
    { id: "__important__", name: "Important" },
    ...workViews,
    { id: "__other__", name: "Other" },
    { id: "__all__", name: "All" },
    ...custom.map((s) => ({
      id: s.id,
      name:
        s.name +
        (custom.some((o) => o.id !== s.id && o.name === s.name)
          ? " · " + accounts.find((a) => a.id === s.accountId)?.email
          : ""),
    })),
    ...(draftsCount || currentSplitId === "__drafts__"
      ? [{ id: "__drafts__", name: "Drafts" }]
      : []),
    ...(snoozedCount || currentSplitId === "__snoozed__"
      ? [{ id: "__snoozed__", name: "Snoozed" }]
      : []),
    { id: "__sent__", name: "Sent" },
  ].sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id)));
  const active = currentSplitId ?? "__all__";
  function go(id: string) {
    setCurrentSplitId(id === "__all__" ? null : id);
    setMenu(false);
  }
  function count(id: string) {
    return id === "__snoozed__"
      ? snoozedCount
      : id === "__drafts__"
        ? draftsCount
        : counts.get(id === "__all__" ? null : id);
  }
  return (
    <div className="flex items-center min-w-0 flex-1">
      <nav
        ref={bar}
        aria-label="Mailboxes"
        className="flex items-center overflow-x-auto gap-0.5 [scrollbar-width:none]"
      >
        {views.map(({ id, name }) => (
          <button
            type="button"
            key={id}
            data-inbox-view={id}
            aria-current={id === active ? "page" : undefined}
            onClick={() => go(id)}
            className={
              "rounded-md whitespace-nowrap px-2.5 py-1.5 text-[13px] font-medium " +
              (id === active
                ? "bg-blue-50 text-blue-700 dark:bg-blue-400/15 dark:text-blue-300"
                : "text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700")
            }
          >
            {name}
            {count(id) !== undefined && (
              <span className="ml-1.5 text-[11px] tabular-nums opacity-75">{count(id)}</span>
            )}
          </button>
        ))}
      </nav>
      <div ref={menuRef} className="relative ml-auto">
        <button
          className="px-2 text-gray-500"
          aria-expanded={menu}
          aria-label="All views and pins"
          title="All views and pins"
          onClick={() => setMenu(!menu)}
        >
          •••
        </button>
        {menu && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Inbox views"
            onKeyDown={(e) => {
              if (e.key === "Escape") setMenu(false);
            }}
            className="absolute z-30 right-0 top-full max-h-[65vh] overflow-auto rounded-xl border border-gray-200 dark:border-gray-600 shadow-xl bg-white dark:bg-gray-800 p-2 w-64 text-sm"
          >
            {views.map(({ id, name }, i) => (
              <div
                key={id}
                className="flex items-center hover:bg-gray-100 dark:hover:bg-gray-700 rounded"
              >
                <button
                  autoFocus={!i}
                  className="text-left truncate flex-1 p-2"
                  onClick={() => go(id)}
                >
                  {name} {count(id)}
                </button>
                <button
                  aria-pressed={pins.includes(id)}
                  className="text-xs text-blue-500 p-2"
                  onClick={() => {
                    const next = pins.includes(id) ? pins.filter((p) => p !== id) : [...pins, id];
                    setPins(next);
                    localStorage.setItem("mailclerk.pins", JSON.stringify(next));
                  }}
                >
                  {pins.includes(id) ? "Unpin" : "Pin"}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
