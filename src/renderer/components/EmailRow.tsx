import { decodeHtmlEntities } from "../utils/text";
import { toggleReply } from "../utils/triage";
import { batchArchive, batchMarkUnread } from "../hooks/useBatchActions";
import { useAppStore } from "../store";
import { memo, useSyncExternalStore } from "react";
import { LabelChips } from "./LabelChips";
import type { InboxDensity, SnoozedEmail } from "../../shared/types";
import type { EmailThread } from "../store";
import { formatSnoozeTime } from "./SnoozeMenu";
import { reminderKey, useReminders } from "../hooks/useReminders";

interface EmailRowProps {
  thread: EmailThread;
  isSelected: boolean;
  isChecked: boolean;
  isMultiSelectActive: boolean;
  density: InboxDensity;
  onClick: (e: React.MouseEvent) => void;
  /** shiftKey: extend the selection as a range from the last box clicked. */
  onCheckboxChange: (shiftKey: boolean) => void;
  snoozeInfo?: SnoozedEmail;
  returnTime?: number; // Unsnooze return time — shown instead of last message time
}

// Density-specific style maps
const densityStyles = {
  default: {
    row: "h-10 px-4 gap-2 text-sm",
    senderWidth: "w-[clamp(120px,16vw,196px)]",
    priorityBadge: "text-[10px] px-1.5 py-0.5",
    time: "w-14 text-xs",
    threadBadge: "text-[10px] w-5 h-5",
    unreadDot: "w-1.5 h-1.5",
  },
  compact: {
    row: "h-8 px-3 gap-1.5 text-[13px]",
    senderWidth: "w-[clamp(114px,15vw,184px)]",
    priorityBadge: "text-[9px] px-1 py-px",
    time: "w-14 text-[11px]",
    threadBadge: "text-[9px] w-4 h-4",
    unreadDot: "w-1.5 h-1.5",
  },
} as const;

const rowDateFormatter = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

// Format relative date compactly
function formatRelativeDate(dateStr: string): string {
  const date = new Date(dateStr);
  if (!Number.isFinite(date.getTime())) return "";
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  return rowDateFormatter.format(date);
}

function formatSnoozeCountdown(snoozeUntil: number): string {
  const diffMs = snoozeUntil - Date.now();
  if (diffMs <= 0) return "now";
  const diffMins = Math.ceil(diffMs / 60000);
  const diffHours = Math.ceil(diffMs / 3600000);
  const diffDays = Math.ceil(diffMs / 86400000);

  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  return rowDateFormatter.format(snoozeUntil);
}

// Extract sender name from email address
function extractSenderName(from: string): string {
  const match = from.match(/^([^<]+)/);
  return match ? match[1].trim() : from;
}

// Get the row's status pill. Returns null when no pill should render.
//
// Needs-reply is independent of labels (it drives auto-drafting), so it gets
// its own pill in every tab: "Reply" until answered, "Done" once a draft was sent.
function getPriorityLabel(thread: EmailThread): { text: string; className: string } | null {
  if (thread.analysis?.needsReply && !thread.userReplied) {
    return {
      text: "Reply",
      className: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300",
    };
  }

  if (thread.analysis?.classification?.labels.includes("action_required"))
    return {
      text: "Act",
      className: "bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300",
    };
  return null;
}

const listeners = new Set<() => void>();
let clock: ReturnType<typeof setInterval>;
function tick() {
  listeners.forEach((f) => f());
}
function subscribe(f: () => void) {
  if (!listeners.size) {
    clock = setInterval(tick, 15000);
    window.addEventListener("focus", tick);
  }
  listeners.add(f);
  return () => {
    listeners.delete(f);
    if (!listeners.size) {
      clearInterval(clock);
      window.removeEventListener("focus", tick);
    }
  };
}
const minute = () => Math.floor(Date.now() / 60000);
function RowTime({ date, until }: { date: string; until?: number }) {
  useSyncExternalStore(subscribe, minute);
  return (
    <time dateTime={date} title={new Date(date).toLocaleString()}>
      {until ? formatSnoozeCountdown(until) : formatRelativeDate(date)}
    </time>
  );
}

// A "Remind me if no reply" reminder brought this thread back.
const NO_REPLY_LABEL = {
  text: "No reply",
  className: "bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300",
};

// Memoized so that j/k navigation only re-renders the two rows whose
// isSelected changed, not every row in the list.  The custom comparator
// skips onClick/onCheckboxChange (always new arrow functions from the parent).
export const EmailRow = memo(
  function EmailRow({
    thread,
    isSelected,
    isChecked,
    isMultiSelectActive,
    density,
    onClick,
    onCheckboxChange,
    snoozeInfo,
    returnTime,
  }: EmailRowProps) {
    const senderName = extractSenderName(thread.displaySender);
    const rawSnippet = thread.latestEmail.snippet || "";
    const snippet = decodeHtmlEntities(rawSnippet);
    const reminders = useReminders();
    const accountId = thread.latestEmail.accountId;
    const noReplyReminder =
      accountId && reminders.get(reminderKey(accountId, thread.threadId))?.firedAt != null;
    const priorityLabel = noReplyReminder ? NO_REPLY_LABEL : getPriorityLabel(thread);
    // Fallback to "default" if stored density is unrecognized (e.g. removed "comfortable")
    const ds = densityStyles[density] ?? densityStyles.default;

    const isUnread = thread.isUnread;
    const isRecentlyUnsnoozed = returnTime !== undefined;
    // Unsnoozed emails appear bold like unread emails (without marking unread in Gmail)
    const isVisuallyUnread = isUnread || isRecentlyUnsnoozed;

    const classification = thread.analysis?.classification;
    const labels = classification?.labels
      .filter((l) => !["action_required", "fyi"].includes(l))
      .slice(0, 1);
    function act(action: "snooze" | "unread" | "archive") {
      const state = useAppStore.getState();
      if (state.selectedThreadIds.size) return;
      if (action === "snooze") {
        state.setSelectedThreadId(thread.threadId);
        state.setSelectedEmailId(thread.latestEmail.id);
        state.setShowSnoozeMenu(true);
        return;
      }
      state.setThreadsSelected([thread.threadId]);
      if (action === "archive") batchArchive();
      else batchMarkUnread();
    }
    const showChecked = isChecked || isMultiSelectActive;
    const inSent = useAppStore((s) => s.currentSplitId === "__sent__");

    return (
      <div
        data-thread-id={thread.threadId}
        data-selected={isSelected ? "true" : undefined}
        className={`
        relative w-full ${ds.row} flex items-center text-left
        border-b border-gray-100 dark:border-gray-700/50 group
        ${
          isSelected && !isChecked
            ? "bg-blue-50 shadow-[inset_3px_0_0_#3975e9] dark:bg-blue-900/40"
            : isChecked
              ? "bg-indigo-100 dark:bg-indigo-900/40 text-gray-900 dark:text-gray-100"
              : "hover:bg-gray-50 dark:hover:bg-gray-700/50 text-gray-900 dark:text-gray-100"
        }
      `}
      >
        {/* Checkbox / Unread indicator area */}
        <div className="w-5 flex-shrink-0 flex items-center justify-center">
          <input
            type="checkbox"
            aria-label={"Select " + thread.subject}
            checked={isChecked}
            // Handled on click, not change: a change event carries no modifier
            // keys, so Shift-click range selection is only visible here.
            readOnly
            onClick={(e) => {
              e.stopPropagation();
              onCheckboxChange(e.shiftKey);
            }}
            className={
              "w-3.5 h-3.5 rounded cursor-pointer " +
              (showChecked
                ? ""
                : "absolute opacity-0 group-hover:opacity-100 focus:opacity-100 peer")
            }
            data-testid="thread-checkbox"
          />
          {!showChecked && (
            <div className="w-2 flex items-center justify-center group-hover:hidden peer-focus:hidden pointer-events-none">
              {isRecentlyUnsnoozed ? (
                <div className={`${ds.unreadDot} rounded-full bg-purple-500`} />
              ) : isUnread ? (
                <div className={`${ds.unreadDot} rounded-full bg-blue-500`} />
              ) : null}
            </div>
          )}
        </div>

        {/* Clickable area for opening the thread */}
        <button
          aria-current={isSelected ? "true" : undefined}
          onClick={onClick}
          title={thread.subject}
          className="flex-1 flex items-center gap-2 min-w-0 h-full text-left"
        >
          {/* Sender name */}
          <div
            className={`${ds.senderWidth} truncate font-medium flex-shrink-0 ${
              isVisuallyUnread
                ? "text-gray-900 dark:text-gray-100"
                : "text-gray-600 dark:text-gray-400"
            }`}
          >
            {isUnread && <span className="sr-only">Unread, </span>}
            {senderName}
          </div>

          {/* Subject + Snippet (combined to use available space) */}
          <div
            className={`flex-1 min-w-0 flex items-center ${density === "compact" ? "gap-1.5" : "gap-2"}`}
          >
            <span
              className={`truncate flex-shrink-0 max-w-[85%] ${
                isVisuallyUnread
                  ? "font-semibold text-gray-900 dark:text-gray-100"
                  : "text-gray-700 dark:text-gray-300"
              }`}
            >
              {decodeHtmlEntities(thread.subject)}
            </span>
            <span aria-hidden="true" className="flex-shrink text-gray-300 dark:text-gray-600">
              —
            </span>
            {thread.draft ? (
              <>
                <span className="flex-shrink-0 text-green-700 dark:text-green-400">
                  <svg
                    className="w-3 h-3 inline-block mr-0.5 -mt-px"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                    />
                  </svg>
                  {thread.draft.status === "edited" ? "Draft" : "AI draft"}
                </span>
                <span className="truncate min-w-0 text-gray-500 dark:text-gray-400">
                  {(thread.draft.body ?? "")
                    .replace(/<[^>]*>/g, "")
                    .replace(/\n/g, " ")
                    .substring(0, 100)}
                </span>
              </>
            ) : (
              <span className="truncate min-w-0 text-gray-500 dark:text-gray-400">{snippet}</span>
            )}
          </div>

          {priorityLabel && (
            <span
              title={thread.analysis?.reason}
              className={
                ds.priorityBadge + " rounded shrink-0 font-medium " + priorityLabel.className
              }
            >
              {priorityLabel.text}
            </span>
          )}
          {!priorityLabel && classification && labels?.length === 1 && (
            <LabelChips
              classification={{ ...classification, labels }}
              className={ds.priorityBadge}
              max={1}
            />
          )}
          {/* Snooze indicator */}
          {snoozeInfo && (
            <span
              className={`flex items-center gap-0.5 flex-shrink-0 text-amber-700 dark:text-amber-400`}
              title={`Snoozed until ${formatSnoozeTime(snoozeInfo.snoozeUntil)}`}
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </span>
          )}

          {/* Time */}
          <span
            className={`${ds.time} text-right flex-shrink-0 tabular-nums ${
              snoozeInfo ? "text-amber-700 dark:text-amber-400" : "text-gray-500 dark:text-gray-400"
            }`}
          >
            <RowTime
              date={
                returnTime ? new Date(returnTime).toISOString() : thread.latestReceivedEmail.date
              }
              until={snoozeInfo?.snoozeUntil}
            />
          </span>

          {/* Thread count badge */}
          {thread.hasMultipleEmails ? (
            <span
              className={`
          ${ds.threadBadge} rounded-full flex items-center justify-center flex-shrink-0
          bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300
        `}
            >
              {thread.emails.length}
            </span>
          ) : (
            <span className={ds.threadBadge + " shrink-0"} />
          )}
        </button>
        {!inSent && !showChecked && !snoozeInfo && (
          <div className="absolute right-2 invisible group-hover:visible group-focus-within:visible flex items-center gap-1 rounded-md bg-white shadow-sm border border-gray-200 dark:bg-gray-800 dark:border-gray-600">
            {thread.analysis && (
              <button
                className="px-2 py-1 text-[11px] hover:text-blue-600 dark:hover:text-blue-400"
                title={thread.analysis.reason}
                onClick={() => void toggleReply(thread.latestReceivedEmail)}
              >
                {thread.analysis.needsReply ? "No reply" : "Needs reply"}
              </button>
            )}
            {(["archive", "snooze", "unread"] as const).map((a) => (
              <button
                key={a}
                className="px-2 py-1 text-[11px] capitalize hover:text-blue-600 dark:hover:text-blue-400"
                onClick={() => act(a)}
              >
                {a}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  },
  (prev, next) => {
    if (
      prev.isSelected !== next.isSelected ||
      prev.isChecked !== next.isChecked ||
      prev.isMultiSelectActive !== next.isMultiSelectActive ||
      prev.density !== next.density ||
      prev.snoozeInfo !== next.snoozeInfo ||
      prev.returnTime !== next.returnTime
    ) {
      return false;
    }
    if (prev.thread === next.thread) return true;
    // Thread object identity changes on every store mutation that touches
    // `emails` because groupByThread rebuilds the objects. Comparing the
    // rendered fields directly lets us skip re-rendering visible rows on
    // every unrelated state update — the dominant cost of switching to an
    // account with a large inbox (e.g. ~20 rows × ~50 EmailList renders ×
    // ~10ms each ≈ 9s blocking the renderer).
    //
    // KEEP IN SYNC: if you add a field to `EmailThread` (src/renderer/store)
    // that the EmailRow JSX below reads, add the same field to this
    // comparator — otherwise rows will silently render stale data. The same
    // applies if EmailRow's JSX starts rendering a previously-ignored field.
    const pt = prev.thread;
    const nt = next.thread;
    return (
      pt.threadId === nt.threadId &&
      pt.isUnread === nt.isUnread &&
      pt.userReplied === nt.userReplied &&
      pt.displaySender === nt.displaySender &&
      pt.subject === nt.subject &&
      pt.latestReceivedDate === nt.latestReceivedDate &&
      pt.hasMultipleEmails === nt.hasMultipleEmails &&
      // Thread-count badge reads `thread.emails.length` directly — a thread
      // going 2→3 emails wouldn't change `hasMultipleEmails`, so we'd skip
      // the render and the badge would lie.
      pt.emails.length === nt.emails.length &&
      pt.latestEmail.id === nt.latestEmail.id &&
      pt.latestEmail.snippet === nt.latestEmail.snippet &&
      pt.latestReceivedEmail.id === nt.latestReceivedEmail.id &&
      pt.latestReceivedEmail.date === nt.latestReceivedEmail.date &&
      pt.analysis === nt.analysis &&
      pt.draft === nt.draft
    );
  },
  // onClick / onCheckboxChange intentionally omitted — they are stable in behavior
  // but are new arrow function references on each parent render.
);
