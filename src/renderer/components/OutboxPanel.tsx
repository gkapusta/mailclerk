import { restoreLocalDraft } from "../utils/restore-draft";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../store";
import { reconcileDelivery } from "./UndoSendToast";
type Row = {
  id: string;
  accountId: string;
  subject: string;
  to: string[];
  status: "failed" | "sending" | "pending";
  errorMessage?: string;
};
export function OutboxPanel() {
  const stats = useAppStore((s) => s.outboxStats),
    accounts = useAppStore((s) => s.accounts);
  const ref = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let current = true;
    window.api.outbox
      .getItems()
      .then((res: { success: boolean; data?: Row[] }) => {
        if (current && res.data) setRows(res.data);
        else if (current) setError("Cannot load Outbox");
      })
      .catch(() => setError("Cannot load Outbox"));
    return () => {
      current = false;
    };
  }, [open, stats]);
  const [confirm, setConfirm] = useState<{ row: Row; action: "retry" | "discard" | "edit" } | null>(
    null,
  );
  async function act(row: Row, action: "retry" | "discard" | "edit") {
    setConfirm(null);
    const retry = action === "retry";
    if (action === "edit") {
      if (useAppStore.getState().composeState?.mode === "new") {
        setError("Save your current message before opening a different draft.");
        return;
      }
      try {
        const draft = await window.api.outbox.edit(row.id);
        const state = useAppStore.getState();
        state.addLocalDraft(draft);
        reconcileDelivery(row.id);
        ref.current?.close();
        state.setSelectedDraftId(draft.id);
        state.openCompose("new", undefined, restoreLocalDraft(draft));
      } catch {
        setError("Could not save this message in Drafts. Check Outbox.");
      }
      return;
    }
    try {
      const res = await (retry
        ? window.api.outbox.retry(row.id)
        : window.api.outbox.remove(row.id));
      if (!res.success || !res.data) throw Error();
      if (!retry) reconcileDelivery(row.id);
      setError("");
    } catch {
      setError("The message changed or could not be updated. Check Sent.");
    }
  }
  return (
    <>
      <button
        onClick={() => {
          setOpen(true);
          ref.current?.showModal();
        }}
        className={stats.failed ? "text-sm text-red-600" : "text-sm text-blue-600"}
      >
        Outbox · {stats.failed ? stats.failed + " failed" : stats.pending + stats.sending}
      </button>
      <dialog
        ref={ref}
        aria-label="Outbox"
        aria-modal="true"
        role="dialog"
        className="m-auto w-[440px] rounded-xl bg-white p-5 text-sm text-gray-800 shadow-xl backdrop:bg-black/30 dark:bg-gray-800 dark:text-gray-100"
        onClose={() => {
          setOpen(false);
          setConfirm(null);
        }}
      >
        <div className="flex items-center justify-between mb-3">
          <strong>Outbox</strong>
          <button onClick={() => ref.current?.close()}>Close</button>
        </div>
        {error && <p role="alert">{error}</p>}
        {rows.map((row) => (
          <div key={row.id} className="border-t border-gray-200 py-3 dark:border-gray-700">
            <p className="truncate font-medium">{row.subject || "(No subject)"}</p>
            <p className="truncate text-xs">
              {accounts.find((a) => a.id === row.accountId)?.email} → {row.to.join(", ")}
            </p>
            <div className="mt-2 flex gap-3">
              <span className="flex-1">
                {row.status === "failed"
                  ? row.errorMessage
                  : row.status === "pending"
                    ? "Queued"
                    : "Sending…"}
              </span>
              {row.status === "failed" && (
                <button
                  className="text-blue-500"
                  onClick={() => setConfirm({ row, action: "retry" })}
                >
                  Retry
                </button>
              )}
              {row.status === "failed" && (
                <button
                  className="text-blue-500"
                  onClick={() => setConfirm({ row, action: "edit" })}
                >
                  Edit as draft
                </button>
              )}
              {row.status !== "sending" && (
                <button
                  className="text-red-500"
                  onClick={() => setConfirm({ row, action: "discard" })}
                >
                  Remove
                </button>
              )}
            </div>
            {confirm?.row.id === row.id && (
              <div className="p-3 mt-2 rounded-lg bg-gray-100 dark:bg-gray-700">
                <p>
                  {confirm.action === "retry"
                    ? "Check Sent first. Retrying an unconfirmed delivery could send a duplicate."
                    : confirm.action === "edit"
                      ? "Move this message to Drafts? Check Sent before sending again."
                      : "Permanently remove this message from Outbox?"}
                </p>
                <button className="mt-2 mr-4" onClick={() => setConfirm(null)}>
                  Cancel
                </button>
                <button
                  className="text-blue-600 dark:text-blue-300"
                  onClick={() => act(row, confirm.action)}
                >
                  {confirm.action === "retry"
                    ? "Retry send"
                    : confirm.action === "edit"
                      ? "Move to Drafts"
                      : "Discard"}
                </button>
              </div>
            )}
          </div>
        ))}
      </dialog>
    </>
  );
}
