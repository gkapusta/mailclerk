import { decodeHtmlEntities } from "../utils/text";
import { useRef, useState } from "react";
import { useAppStore, useThreadedEmails, type EmailThread } from "../store";
import { useReminders } from "../hooks/useReminders";
import { matchesWork, workViews } from "../utils/inbox-views";
import { threadMatchesSplit } from "../utils/split-conditions";

export function Briefing() {
  const ref = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        id="open-briefing"
        title="Today's briefing (g b)"
        className="rounded-md px-2 py-1 text-[13px] font-medium text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
        onClick={() => {
          setOpen(true);
          ref.current?.showModal();
        }}
      >
        Briefing
      </button>
      <dialog
        id="briefing"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            const rect = e.currentTarget.getBoundingClientRect();
            if (
              e.clientX < rect.left ||
              e.clientX > rect.right ||
              e.clientY < rect.top ||
              e.clientY > rect.bottom
            )
              e.currentTarget.close();
          }
        }}
        ref={ref}
        aria-label="Daily briefing"
        onKeyDown={(e) => {
          if (!["j", "k", "ArrowDown", "ArrowUp"].includes(e.key)) return;
          const rows = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>("[data-brief-row]"),
          );
          if (!rows.length) return;
          e.preventDefault();
          const i = rows.findIndex((row) => row === document.activeElement);
          rows[
            Math.max(
              0,
              Math.min(rows.length - 1, i + (["j", "ArrowDown"].includes(e.key) ? 1 : -1)),
            )
          ].focus();
        }}
        className="m-auto p-0 w-[570px] max-h-[86vh] overflow-y-auto rounded-2xl bg-white text-gray-900 shadow-xl backdrop:bg-gray-950/30 dark:bg-gray-800 dark:text-gray-100"
        onClose={() => setOpen(false)}
      >
        {open && <BriefingContent close={() => ref.current?.close()} />}
      </dialog>
    </>
  );
}

function BriefingContent({ close }: { close: () => void }) {
  const { chronologicalThreads } = useThreadedEmails(),
    reminders = useReminders();
  const splits = useAppStore((s) => s.splits),
    returned = useAppStore((s) => s.recentlyUnsnoozedThreadIds);
  const available = chronologicalThreads.filter(
    (t) =>
      returned.has(t.threadId) ||
      !splits.some((s) => s.exclusive && threadMatchesSplit(t.latestEmail, s)),
  );
  function go(id: string, thread?: EmailThread) {
    const store = useAppStore.getState();
    close();
    store.clearActiveSearch();
    store.setViewMode("split");
    store.setCurrentSplitId(id);
    if (thread) {
      store.setSelectedEmailId(thread.latestEmail.id);
      store.setSelectedThreadId(thread.threadId);
      store.markThreadAsRead(thread.threadId);
      store.setViewMode("full");
    }
  }
  return (
    <div className="p-6">
      <header className="flex items-center justify-between mb-4">
        <h2 className="text-xl font-semibold">
          {new Date().toLocaleDateString(undefined, {
            weekday: "long",
            month: "long",
            day: "numeric",
          })}
        </h2>
        <button className="text-sm text-gray-500" onClick={close}>
          Close
        </button>
      </header>
      {workViews.map((v) => {
        const group = available.filter((t) => matchesWork(t, v.id, reminders));
        const primary = group.filter(
          (t) => workViews.find((w) => matchesWork(t, w.id, reminders))?.id === v.id,
        );
        return (
          <section key={v.id} className="border-t border-gray-100 py-3 dark:border-gray-700">
            <button
              className="font-semibold text-blue-600 dark:text-blue-400 mb-1 text-sm"
              onClick={() => go(v.id)}
            >
              {v.name} · {group.length}
            </button>
            {!group.length && <p className="text-sm text-gray-500">All clear</p>}
            {primary.slice(0, 3).map((t) => (
              <button
                data-brief-row
                key={t.threadId}
                className="block rounded-lg px-2 py-1.5 text-left text-sm hover:bg-gray-50 dark:hover:bg-gray-700 w-full"
                onClick={() => go(v.id, t)}
              >
                <p className="truncate font-medium">
                  {decodeHtmlEntities(t.subject || "(No subject)")}
                  {workViews
                    .filter((w) => w.id !== v.id && matchesWork(t, w.id, reminders))
                    .map((w) => (
                      <span key={w.id} className="ml-2 text-xs text-gray-500">
                        Also {w.name}
                      </span>
                    ))}
                </p>
                <p className="truncate text-xs text-gray-500 dark:text-gray-400">
                  {t.displaySender.split("<")[0]} ·{" "}
                  {decodeHtmlEntities(t.latestReceivedEmail.snippet ?? "")}
                </p>
              </button>
            ))}
            {group.length > Math.min(primary.length, 3) && (
              <button
                className="text-sm px-2 py-1 text-blue-600 dark:text-blue-400"
                onClick={() => go(v.id)}
              >
                View all {group.length} →
              </button>
            )}
          </section>
        );
      })}
    </div>
  );
}
