import { useReminders } from "../hooks/useReminders";
import { useAppStore, type AppState, type EmailThread, type Account } from "./index";
import { isWorkView, matchesWork } from "../utils/inbox-views";
import { memoizeLast } from "../utils/memoize-last";
import { threadMatchesSplit as threadMatchesSplitShared } from "../utils/split-conditions";
import { isRoutedToOther, type DashboardEmail, type InboxSplit } from "../../shared/types";
function isSentEmail(
  email: DashboardEmail,
  currentUserEmail?: string,
  userEmailByAccount?: Map<string, string>,
): boolean {
  // Check labelIds first (most reliable).
  if (email.labelIds?.includes("SENT")) {
    return true;
  }

  // Fall back to comparing the from-field against the user's address.
  // Prefer the per-account map (correct in both single-account and unified
  // "All Inboxes" mode); fall back to the explicit currentUserEmail for
  // single-account callers that don't pass a map.
  const userEmail =
    (email.accountId ? userEmailByAccount?.get(email.accountId) : undefined) ?? currentUserEmail;
  if (!userEmail) return false;

  const fromLower = email.from.toLowerCase();
  const userEmailLower = userEmail.toLowerCase();
  // Extract email from "Name <email>" format if present
  const emailMatch = fromLower.match(/<([^>]+)>/) || [null, fromLower];
  const fromEmail = emailMatch[1] || fromLower;
  return fromEmail.trim() === userEmailLower.trim();
}

// Helper to group emails by thread.
// `currentUserEmail` is the single-account "Me" address; in unified mode it's
// undefined and the per-account map below handles "Me" detection per email.
// `userEmailByAccount` maps accountId → user email so sent-detection works
// for emails from any account in the input (used by unified inbox).
export function groupByThread(
  emails: DashboardEmail[],
  currentUserEmail?: string,
  userEmailByAccount?: Map<string, string>,
): EmailThread[] {
  return groupThreads(emails, currentUserEmail, userEmailByAccount);
}

interface CachedThread {
  input: DashboardEmail[];
  thread: EmailThread;
}

// Each consumer owns a cache of only its current threads. Changed messages
// rebuild their conversation; removed conversations are released on the next call.
function createThreadGrouper() {
  let previous = new Map<string, CachedThread>();
  let previousUser: string | undefined;
  let previousUsers: Map<string, string> | undefined;
  return (
    emails: DashboardEmail[],
    currentUserEmail?: string,
    userEmailByAccount?: Map<string, string>,
  ) => {
    if (previousUser !== currentUserEmail || previousUsers !== userEmailByAccount) previous.clear();
    previousUser = currentUserEmail;
    previousUsers = userEmailByAccount;
    const next = new Map<string, CachedThread>();
    const threads = groupThreads(emails, currentUserEmail, userEmailByAccount, { previous, next });
    previous = next;
    return threads;
  };
}

const emailTimestamp = new WeakMap<DashboardEmail, { date: string; ts: number }>();
function getEmailTimestamp(email: DashboardEmail): number {
  const cached = emailTimestamp.get(email);
  if (cached?.date === email.date) return cached.ts;
  const parsed = Date.parse(email.date);
  const ts = Number.isFinite(parsed) ? parsed : 0;
  emailTimestamp.set(email, { date: email.date, ts });
  return ts;
}

function groupThreads(
  emails: DashboardEmail[],
  currentUserEmail?: string,
  userEmailByAccount?: Map<string, string>,
  cache?: { previous: Map<string, CachedThread>; next: Map<string, CachedThread> },
): EmailThread[] {
  const threadMap = new Map<string, DashboardEmail[]>();

  // Group emails by threadId
  for (const email of emails) {
    const existing = threadMap.get(email.threadId) || [];
    existing.push(email);
    threadMap.set(email.threadId, existing);
  }

  // Convert to threads, sorted by date within each thread
  const threads: EmailThread[] = [];
  for (const [threadId, threadEmails] of threadMap) {
    const cached = cache?.previous.get(threadId);
    if (
      cached &&
      cached.input.length === threadEmails.length &&
      threadEmails.every((email, index) => email === cached.input[index])
    ) {
      threads.push(cached.thread);
      cache!.next.set(threadId, cached);
      continue;
    }
    const input = cache ? threadEmails.slice() : undefined;
    // Sort emails within thread by date (oldest first for conversation view)
    threadEmails.sort((a, b) => getEmailTimestamp(a) - getEmailTimestamp(b));

    const latestEmail = threadEmails[threadEmails.length - 1];

    // Find the latest RECEIVED email (not sent by user) for inbox sorting
    const receivedEmails = threadEmails.filter(
      (e) => !isSentEmail(e, currentUserEmail, userEmailByAccount),
    );
    const latestReceivedEmail =
      receivedEmails.length > 0 ? receivedEmails[receivedEmails.length - 1] : latestEmail; // Fallback to latest if all are sent

    // Determine if the user was the last to reply
    const userReplied = isSentEmail(latestEmail, currentUserEmail, userEmailByAccount);

    // Find the best sender to display - last person who isn't the current user.
    // Handles edge cases where latestReceivedEmail falls back to the user's own email
    // (e.g., thread with only sent emails, or emails missing SENT label).
    let displaySender: string;
    if (!isSentEmail(latestReceivedEmail, currentUserEmail, userEmailByAccount)) {
      displaySender = latestReceivedEmail.from;
    } else {
      // latestReceivedEmail is from user - find any non-self email
      const nonSelfEmail = [...threadEmails]
        .reverse()
        .find((e) => !isSentEmail(e, currentUserEmail, userEmailByAccount));
      if (nonSelfEmail) {
        displaySender = nonSelfEmail.from;
      } else {
        // All emails are from user - show the recipient instead
        displaySender = latestEmail.to;
      }
    }

    // Use the latest RECEIVED email's analysis/draft status for the thread
    // This ensures sent replies don't reset the thread's analyzed status
    // For drafts, check all emails in the thread — the agent may draft on
    // an email that isn't the latestReceivedEmail.
    const threadDraft = latestReceivedEmail.draft ?? threadEmails.find((e) => e.draft)?.draft;

    threads.push({
      threadId,
      emails: threadEmails,
      latestEmail,
      latestReceivedEmail,
      latestReceivedDate: getEmailTimestamp(latestReceivedEmail),
      // Use oldest email's subject. Strip Re: if the oldest email is a reply
      // (has inReplyTo, or subject starts with Re: for pre-backfill data).
      // Fwd: is never stripped — a forward IS the original from the recipient's view.
      subject:
        threadEmails[0].inReplyTo || /^Re:\s/i.test(threadEmails[0].subject)
          ? threadEmails[0].subject.replace(/^(Re:\s*)+/i, "")
          : threadEmails[0].subject,
      hasMultipleEmails: threadEmails.length > 1,
      isUnread: threadEmails.some((e) => e.labelIds?.includes("UNREAD")),
      analysis: latestReceivedEmail.analysis,
      draft: threadDraft,
      userReplied,
      displaySender,
    });
    if (cache && input) cache.next.set(threadId, { input, thread: threads[threads.length - 1] });
  }

  // Sort threads by latest RECEIVED email date (most recent first)
  // This ensures sent replies don't bump threads to the top
  threads.sort((a, b) => b.latestReceivedDate - a.latestReceivedDate);

  return threads;
}

// Grace period (ms) before a recently-replied thread moves to "skipped".
// Keeps the thread in place so the user can naturally move to the next email.
const REPLY_GRACE_PERIOD_MS = 3 * 60 * 1000; // 3 minutes

// Selector for threaded and filtered emails
export function useThreadedEmails() {
  return useAppStore((state) =>
    selectThreadedEmails(
      state.emails,
      state.currentAccountId,
      state.accounts,
      state.snoozedThreadIds,
      state.recentlyRepliedThreadIds,
    ),
  );
}

const selectAccountEmails = memoizeLast(
  (accounts: AppState["accounts"]) =>
    new Map(accounts.map((account) => [account.id, account.email])),
);
const EMPTY_EMAILS: DashboardEmail[] = [];

// Retain only the current partition of the inbox. Unchanged accounts keep
// their array identity even when sync updates another account's messages.
let previousInboxPartitions = new Map<string | null, DashboardEmail[]>();
const partitionInbox = memoizeLast((emails: DashboardEmail[]) => {
  const partitions = new Map<string | null, DashboardEmail[]>([[null, []]]);
  for (const email of emails) {
    if (email.labelIds && !email.labelIds.includes("INBOX") && !email.labelIds.includes("SENT"))
      continue;
    partitions.get(null)!.push(email);
    if (email.accountId) {
      let accountEmails = partitions.get(email.accountId);
      if (!accountEmails) {
        accountEmails = [];
        partitions.set(email.accountId, accountEmails);
      }
      accountEmails.push(email);
    }
  }
  for (const [accountId, next] of partitions) {
    const previous = previousInboxPartitions.get(accountId);
    if (
      previous &&
      previous.length === next.length &&
      next.every((email, i) => email === previous[i])
    ) {
      partitions.set(accountId, previous);
    }
  }
  previousInboxPartitions = partitions;
  return partitions;
});

function createInboxThreadSelector() {
  const group = createThreadGrouper();
  return memoizeLast(
    (emails: DashboardEmail[], userEmail: string | undefined, users: Map<string, string>) =>
      group(emails, userEmail, users).filter((thread) =>
        thread.emails.some((email) => !email.labelIds || email.labelIds.includes("INBOX")),
      ),
  );
}
const inboxSelectors = new Map<string | null, ReturnType<typeof createInboxThreadSelector>>();

function selectInboxThreads(
  emails: DashboardEmail[],
  accountId: string | null,
  accounts: Account[],
) {
  const partitions = partitionInbox(emails);
  // Account removal / clearing the inbox must also release cached bodies.
  for (const key of inboxSelectors.keys()) {
    if (!partitions.get(key)?.length) inboxSelectors.delete(key);
  }
  let select = inboxSelectors.get(accountId);
  if (!select) {
    select = createInboxThreadSelector();
    inboxSelectors.set(accountId, select);
  }
  const users = selectAccountEmails(accounts);
  return select(
    partitions.get(accountId) ?? EMPTY_EMAILS,
    accountId ? users.get(accountId) : undefined,
    users,
  );
}

// Unread Important threads across all accounts, for the dock badge. Same rule
// as the Important tab count in SplitTabs.
const countImportantUnread = memoizeLast(
  (
    threads: EmailThread[],
    snoozedThreadIds: AppState["snoozedThreadIds"],
    recentlyUnsnoozedThreadIds: AppState["recentlyUnsnoozedThreadIds"],
    splits: AppState["splits"],
    labelDefinitions: AppState["labelDefinitions"],
  ) => {
    const exclusiveSplits = splits.filter((s) => s.exclusive);
    return threads.filter(
      (t) =>
        t.isUnread &&
        !snoozedThreadIds.has(t.threadId) &&
        (recentlyUnsnoozedThreadIds.has(t.threadId) ||
          !exclusiveSplits.some((s) => threadMatchesSplit(t, s))) &&
        !isRoutedToOther(
          t.analysis?.classification,
          labelDefinitions,
          t.analysis?.needsReply === true && !t.userReplied,
        ),
    ).length;
  },
);

export function selectImportantUnreadCount(state: AppState): number {
  return countImportantUnread(
    selectInboxThreads(state.emails, null, state.accounts),
    state.snoozedThreadIds,
    state.recentlyUnsnoozedThreadIds,
    state.splits,
    state.labelDefinitions,
  );
}

// Multiple mounted consumers (list, tabs, keyboard navigation, detail) need
// identical threads. A component-local useMemo repeated the full grouping
// for each consumer on every email update. Retain only the current inputs.
export const selectThreadedEmails = memoizeLast(
  (
    emails: AppState["emails"],
    currentAccountId: AppState["currentAccountId"],
    accounts: AppState["accounts"],
    snoozedThreadIds: AppState["snoozedThreadIds"],
    recentlyRepliedThreadIds: AppState["recentlyRepliedThreadIds"],
  ) =>
    categorizeThreads(
      selectInboxThreads(emails, currentAccountId, accounts),
      snoozedThreadIds,
      recentlyRepliedThreadIds,
    ),
);

const categorizeThreads = memoizeLast(
  (
    allThreads: EmailThread[],
    snoozedThreadIds: AppState["snoozedThreadIds"],
    recentlyRepliedThreadIds: AppState["recentlyRepliedThreadIds"],
  ) => {
    // Separate snoozed threads from active threads
    const activeThreads = allThreads.filter((t) => !snoozedThreadIds.has(t.threadId));
    const snoozed = allThreads.filter((t) => snoozedThreadIds.has(t.threadId));

    // Check if a thread is within the reply grace period — if so, treat userReplied
    // as false for categorization so the thread doesn't immediately jump to "skipped".
    const now = Date.now();
    const isInGracePeriod = (threadId: string): boolean => {
      const repliedAt = recentlyRepliedThreadIds.get(threadId);
      if (repliedAt === undefined) return false;
      return now - repliedAt < REPLY_GRACE_PERIOD_MS;
    };

    // For categorization, override userReplied for threads in the grace period
    const effectiveUserReplied = (t: EmailThread): boolean =>
      t.userReplied && !isInGracePeriod(t.threadId);

    // Categorize active threads (not snoozed)
    // Threads where the user already replied (or sent) go straight to "skipped" —
    // they stay there until a new received email arrives.
    // Exception: threads within the reply grace period keep their current position.
    const needsReply = activeThreads.filter(
      (t) => t.analysis?.needsReply && t.draft?.status !== "created" && !effectiveUserReplied(t),
    );
    const done = activeThreads.filter(
      (t) => t.analysis?.needsReply && t.draft?.status === "created" && !effectiveUserReplied(t),
    );
    const skipped = activeThreads.filter(
      (t) => (t.analysis && !t.analysis.needsReply) || effectiveUserReplied(t),
    );
    const unanalyzed = activeThreads.filter((t) => !t.analysis && !effectiveUserReplied(t));

    // Ordered threads: unanalyzed → needs reply → done → skipped.
    // Within needsReply, preserve the chronological order produced by groupByThread.
    const threads = [...unanalyzed, ...needsReply, ...done, ...skipped];

    return {
      threads,
      chronologicalThreads: activeThreads, // sorted by latestReceivedDate desc (from groupByThread)
      needsReply,
      done,
      skipped,
      skippedCount: skipped.length,
      unanalyzed,
      snoozed,
      snoozedCount: snoozed.length,
    };
  },
);

// Local thin wrapper around the shared threadMatchesSplit util so the rest
// of this file can keep passing EmailThread objects around without exposing
// the split-conditions module to that type (which would create an import
// cycle).
function threadMatchesSplit(thread: EmailThread, split: InboxSplit): boolean {
  return threadMatchesSplitShared(thread.latestEmail, split);
}

// Selector for split-filtered threaded emails
// Applies the current split filter on top of useThreadedEmails results
export function useSplitFilteredThreads() {
  const baseResult = useThreadedEmails();
  const reminders = useReminders();
  const allSplits = useAppStore((state) => state.splits);
  const currentAccountId = useAppStore((state) => state.currentAccountId);
  const accounts = useAppStore((state) => state.accounts);
  const currentSplitId = useAppStore((state) => state.currentSplitId);
  const recentlyUnsnoozedThreadIds = useAppStore((state) => state.recentlyUnsnoozedThreadIds);
  const unsnoozedReturnTimes = useAppStore((state) => state.unsnoozedReturnTimes);
  const sentEmails = useAppStore((state) => state.sentEmails);
  const labelDefinitions = useAppStore((state) => state.labelDefinitions);

  return selectSplitFilteredThreads(
    baseResult,
    allSplits,
    currentAccountId,
    accounts,
    currentSplitId,
    recentlyUnsnoozedThreadIds,
    unsnoozedReturnTimes,
    sentEmails,
    labelDefinitions,
    reminders,
  );
}

const selectSplitFilteredThreads = memoizeLast(
  (
    baseResult: ReturnType<typeof selectThreadedEmails>,
    allSplits: AppState["splits"],
    currentAccountId: AppState["currentAccountId"],
    accounts: AppState["accounts"],
    currentSplitId: AppState["currentSplitId"],
    recentlyUnsnoozedThreadIds: AppState["recentlyUnsnoozedThreadIds"],
    unsnoozedReturnTimes: AppState["unsnoozedReturnTimes"],
    sentEmails: AppState["sentEmails"],
    labelDefinitions: AppState["labelDefinitions"],
    reminders: ReturnType<typeof useReminders>,
  ) => {
    // Filter splits for current account. In unified mode (null) we consider
    // every account's splits — threadMatchesSplit enforces the per-account
    // scope so an exclusive split from one account won't hide threads from
    // another.
    const splits =
      currentAccountId === null
        ? allSplits
        : allSplits.filter((s) => s.accountId === currentAccountId);

    // Helper to filter out threads matching exclusive splits (unless recently unsnoozed)
    const exclusiveSplits = splits.filter((s) => s.exclusive);
    const excludeExclusive = (threads: EmailThread[]) => {
      if (exclusiveSplits.length === 0) return threads;
      return threads.filter(
        (t) =>
          recentlyUnsnoozedThreadIds.has(t.threadId) ||
          !exclusiveSplits.some((s) => threadMatchesSplit(t, s)),
      );
    };

    // Handle snoozed virtual split — show snoozed threads as the main list
    if (currentSplitId === "__snoozed__") {
      return {
        threads: baseResult.snoozed,
        needsReply: [],
        done: [],
        skipped: [],
        skippedCount: 0,
        unanalyzed: [],
        snoozed: [],
        snoozedCount: 0,
      };
    }

    // Handle sent virtual split — show sent emails grouped by thread
    if (currentSplitId === "__sent__") {
      const currentAccount = accounts.find((a) => a.id === currentAccountId);
      const currentUserEmail = currentAccount?.email;
      const sentAccountEmails = currentAccountId
        ? sentEmails.filter((e) => e.accountId === currentAccountId)
        : sentEmails;
      // Same per-account "Me" map as useThreadedEmails so sent detection
      // works for emails without a SENT label in unified mode.
      const userEmailByAccount = new Map(accounts.map((a) => [a.id, a.email] as const));
      const sentThreads = groupByThread(
        sentAccountEmails,
        currentUserEmail,
        userEmailByAccount,
      ).sort(
        (a, b) => new Date(b.latestEmail.date).getTime() - new Date(a.latestEmail.date).getTime(),
      );

      return {
        threads: sentThreads,
        needsReply: [],
        done: [],
        skipped: [],
        skippedCount: 0,
        unanalyzed: [],
        snoozed: baseResult.snoozed,
        snoozedCount: baseResult.snoozedCount,
      };
    }

    // "All" tab (null): chronological order, no priority grouping.
    // Unsnoozed threads sort by their return time instead of received date.
    if (!currentSplitId) {
      let chronoThreads = excludeExclusive(baseResult.chronologicalThreads);

      // Re-sort with unsnoozed return times overriding the received date
      if (unsnoozedReturnTimes.size > 0) {
        chronoThreads = [...chronoThreads].sort((a, b) => {
          const aTime = unsnoozedReturnTimes.get(a.threadId) ?? a.latestReceivedDate;
          const bTime = unsnoozedReturnTimes.get(b.threadId) ?? b.latestReceivedDate;
          return bTime - aTime;
        });
      }

      const skipped = excludeExclusive(baseResult.skipped);
      return {
        threads: chronoThreads,
        needsReply: excludeExclusive(baseResult.needsReply),
        done: excludeExclusive(baseResult.done),
        skipped,
        skippedCount: skipped.length,
        unanalyzed: excludeExclusive(baseResult.unanalyzed),
        snoozed: baseResult.snoozed,
        snoozedCount: baseResult.snoozedCount,
      };
    }

    // "Important" / "Other" (Superhuman-style): a thread goes to Other when
    // any of its labels has "Move to Other"; everything else — including
    // unlabeled and not-yet-analyzed threads — stays in Important.
    if (
      currentSplitId &&
      (isWorkView(currentSplitId) ||
        currentSplitId === "__important__" ||
        currentSplitId === "__other__")
    ) {
      const wantOther = currentSplitId === "__other__";
      const inView = (t: EmailThread) =>
        isWorkView(currentSplitId)
          ? matchesWork(t, currentSplitId, reminders)
          : isRoutedToOther(
              t.analysis?.classification,
              labelDefinitions,
              t.analysis?.needsReply === true && !t.userReplied,
            ) === wantOther;
      const filterView = (threads: EmailThread[]) => excludeExclusive(threads).filter(inView);

      let viewThreads = filterView(baseResult.chronologicalThreads);
      if (unsnoozedReturnTimes.size > 0) {
        viewThreads = [...viewThreads].sort((a, b) => {
          const aTime = unsnoozedReturnTimes.get(a.threadId) ?? a.latestReceivedDate;
          const bTime = unsnoozedReturnTimes.get(b.threadId) ?? b.latestReceivedDate;
          return bTime - aTime;
        });
      }

      const skipped = filterView(baseResult.skipped);
      return {
        threads: viewThreads,
        needsReply: filterView(baseResult.needsReply),
        done: filterView(baseResult.done),
        skipped,
        skippedCount: skipped.length,
        unanalyzed: filterView(baseResult.unanalyzed),
        snoozed: baseResult.snoozed,
        snoozedCount: baseResult.snoozedCount,
      };
    }

    const currentSplit = splits.find((s) => s.id === currentSplitId);
    if (!currentSplit) {
      return baseResult;
    }

    // Apply split filter to each category
    const filterBySplit = (threads: EmailThread[]) =>
      threads.filter((t) => threadMatchesSplit(t, currentSplit));

    const threads = filterBySplit(baseResult.threads);
    const needsReply = filterBySplit(baseResult.needsReply);
    const done = filterBySplit(baseResult.done);
    const skipped = filterBySplit(baseResult.skipped);
    const unanalyzed = filterBySplit(baseResult.unanalyzed);

    return {
      threads,
      needsReply,
      done,
      skipped,
      skippedCount: skipped.length,
      unanalyzed,
      snoozed: baseResult.snoozed,
      snoozedCount: baseResult.snoozedCount,
    };
  },
);
