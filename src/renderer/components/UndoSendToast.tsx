import { modalOpen } from "../commands";
import { useEffect, useRef, useState, useCallback } from "react";
import { useAppStore, type UndoSendItem } from "../store";

// Map of item ID → cancel function, so the parent (or keyboard shortcut) can
// trigger a clean undo on any queued item without race conditions.
const cancelHandlers = new Map<string, () => void>();

function UndoSendToastItem({ item }: { item: UndoSendItem }) {
  const removeUndoSend = useAppStore((s) => s.removeUndoSend);
  const [seconds, setSeconds] = useState(() =>
    Math.ceil((item.scheduledAt + item.delayMs - Date.now()) / 1000),
  );
  const pending = useRef(false);
  const handleUndo = useCallback(async () => {
    if (pending.current) return;
    const state = useAppStore.getState();
    if (state.composeState?.isOpen && !state.composeState.restoredDraft?.skipAutoFocus) {
      state.setNotice("Close the current draft before undoing a send.");
      return;
    }
    pending.current = true;
    try {
      const result = await window.api.outbox.undo(item.id);
      if (!result.success || !result.data) {
        state.setNotice("Could not undo. Check Outbox or Sent.");
        return;
      }
      const ctx = item.composeContext;
      if (ctx) {
        const store = useAppStore.getState();
        if (store.isInlineReplyOpen) store.setInlineReplyOpen(false);
        reconcileDelivery(item.id);
        if (store.currentAccountId && store.currentAccountId !== item.sendOptions.accountId)
          store.setCurrentAccountId(item.sendOptions.accountId);
        if (ctx.threadId) {
          store.setSelectedThreadId(ctx.threadId);
        }
        if (ctx.replyToEmailId) {
          store.setSelectedEmailId(ctx.replyToEmailId);
        }
        store.setViewMode("full");
        const missingTarget =
          ctx.mode !== "new" &&
          !useAppStore.getState().emails.some((e) => e.id === ctx.replyToEmailId);
        store.openCompose(
          missingTarget ? "new" : ctx.mode,
          missingTarget ? undefined : ctx.replyToEmailId,
          {
            delivery: {
              ...item.sendOptions,
              attachments: result.data.attachments,
              prepared: missingTarget,
            },
            bodyHtml: missingTarget ? (item.sendOptions.bodyHtml ?? ctx.bodyHtml) : ctx.bodyHtml,
            bodyText: ctx.bodyText,
            to: ctx.to,
            cc: ctx.cc,
            bcc: ctx.bcc,
            subject: ctx.subject,
          },
        );
      }
    } catch {
      state.setNotice("Could not undo. Check Outbox.");
    } finally {
      pending.current = false;
    }
  }, [item]);

  // Register cancel handler so parent / keyboard shortcut can trigger undo
  useEffect(() => {
    cancelHandlers.set(item.id, handleUndo);
    return () => {
      cancelHandlers.delete(item.id);
    };
  }, [item.id, handleUndo]);

  useEffect(() => {
    const tick = () => {
      const left = item.scheduledAt + item.delayMs - Date.now();
      if (left <= 0) removeUndoSend(item.id);
      else setSeconds(Math.ceil(left / 1000));
    };
    const timer = setInterval(tick, 200);
    return () => clearInterval(timer);
  }, [item, removeUndoSend]);
  return (
    <div
      role="status"
      className="flex items-center gap-6 rounded-xl bg-gray-900 px-4 py-3 text-sm text-white shadow-lg dark:bg-gray-700"
    >
      <span className="max-w-60 truncate">
        Queued · {item.sendOptions.subject || item.recipients}
      </span>
      <button
        className="font-medium text-blue-300 tabular-nums"
        title="Undo send (⌘Z)"
        onClick={handleUndo}
      >
        Undo · {seconds}s
      </button>
    </div>
  );
}

export function reconcileDelivery(id: string, gmailId?: string) {
  const old = "pending-" + id;
  useAppStore.setState((s) => ({
    undoSendQueue: s.undoSendQueue.filter((item) => item.id !== id),
    emails: s.emails.flatMap((e) =>
      e.id !== old
        ? [e]
        : gmailId && !s.emails.some((real) => real.id === gmailId && real.accountId === e.accountId)
          ? [{ ...e, id: gmailId }]
          : [],
    ),
    ...(s.focusedThreadEmailId === old ? { focusedThreadEmailId: gmailId ?? null } : {}),
    ...(s.inlineReplyToEmailId === old ? { inlineReplyToEmailId: gmailId ?? null } : {}),
  }));
}

export function UndoSendToast() {
  const undoSendQueue = useAppStore((s) => s.undoSendQueue);

  // Cmd+Z / Ctrl+Z undoes the most recent pending send
  useEffect(() => {
    if (undoSendQueue.length === 0) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        useAppStore.getState().showSettings ||
        modalOpen() ||
        e.defaultPrevented ||
        (e.target instanceof HTMLElement &&
          (e.target.isContentEditable || e.target.closest("input,textarea,[role=dialog]")))
      )
        return;
      if (e.key === "z" && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        const queue = useAppStore.getState().undoSendQueue;
        if (queue.length === 0) return;

        const lastItem = queue[queue.length - 1];
        const cancel = cancelHandlers.get(lastItem.id);
        if (cancel) {
          e.preventDefault();
          e.stopImmediatePropagation();
          cancel();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [undoSendQueue.length]);

  if (undoSendQueue.length === 0) return null;

  return (
    <>
      {undoSendQueue.map((item) => (
        <UndoSendToastItem key={item.id} item={item} />
      ))}
    </>
  );
}
