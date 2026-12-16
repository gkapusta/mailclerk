import { useLayoutEffect, useRef, useState } from "react";
import type { IpcResponse, LocalDraft } from "../../shared/types";
import { useAppStore, type RestoredDraft } from "../store";
import type { useComposeForm } from "./useComposeForm";

export type Snapshot = Omit<LocalDraft, "id" | "createdAt" | "updatedAt">;
export type Commit = (draft: Snapshot) => Promise<void>;
type Form = ReturnType<typeof useComposeForm>;

async function check<T>(response: Promise<unknown>) {
  const result = (await response) as IpcResponse<T>;
  if (!result.success) throw Error(result.error);
  return result.data;
}

const pendingWrites = new Set<() => Promise<void>>();
const failureMessage = "Draft not saved. Retrying automatically. Check your attachments.";
let closing = false;
window.addEventListener("beforeunload", (event) => {
  if (!pendingWrites.size) return;
  event.preventDefault();
  event.returnValue = false;
  if (closing) return;
  closing = true;
  void Promise.all([...pendingWrites].map((flush) => flush())).then(() => {
    closing = false;
    const saved = !pendingWrites.size;
    if (!saved)
      useAppStore.getState().setNotice("A draft is still saving. Please try closing again.");
    window.api.drafts.closeAfterFlush(saved);
  });
});

// One writer per composition. An in-flight attachment read must finish before
// a later edit or discard. Keep only the newest waiting revision.
function draftWriter(id: string | undefined, report: (message: string) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let running: Promise<void> | undefined;
  let pending: (() => Promise<void>) | undefined;
  let attempts = 0;

  async function flush(): Promise<void> {
    if (running) return running;
    if (!pending) return;
    running = drain();
    await running;
  }
  async function drain(): Promise<void> {
    if (!pending) return;
    clearTimeout(timer);
    const task = pending;
    const current = revision;
    try {
      report("Saving…");
      await task();
      if (current === revision) {
        pending = undefined;
        pendingWrites.delete(flush);
        const store = useAppStore.getState();
        if (!pendingWrites.size && store.notice === failureMessage) store.setNotice(null);
        report("Saved");
      }
    } catch {
      if (current === revision) {
        report("Save failed · retrying");
        if (!attempts++) useAppStore.getState().setNotice(failureMessage);
        timer = setTimeout(flush, Math.min(30000, 1000 * 2 ** attempts));
      }
    } finally {
      running = undefined;
      if (current !== revision) await flush();
    }
  }

  function enqueue(task: () => Promise<void>, immediate = false) {
    clearTimeout(timer);
    revision++;
    attempts = 0;
    pending = task;
    pendingWrites.add(flush);
    if (immediate) void flush();
    else timer = setTimeout(flush, 650);
  }

  async function remove() {
    if (!id) return;
    await check(window.api.compose.deleteLocalDraft(id));
    useAppStore.getState().removeLocalDraft(id);
    id = undefined;
  }

  async function persist(data: Snapshot) {
    const saved = await check<LocalDraft>(
      id ? window.api.compose.updateLocalDraft(id, data) : window.api.compose.saveLocalDraft(data),
    );
    id = saved.id;
    return saved;
  }

  return {
    save(data: Snapshot, closing: boolean, commit?: Commit) {
      enqueue(async () => {
        const saved = await persist(data);
        if (!closing) return;
        const store = useAppStore.getState();
        if (commit) {
          try {
            await commit(saved);
          } catch {
            // The thread may have disappeared while closing. The checkpoint
            // is already safe. Never overwrite another editor's newer copy.
            store.addLocalDraft(saved);
            store.setNotice("Reply saved separately in Drafts.");
            return;
          }
          await remove();
        } else store.addLocalDraft(saved);
      }, closing);
    },
    discard() {
      enqueue(remove, true);
    },
  };
}

// While editing, checkpoint in SQLite without publishing every keystroke to
// Gmail or replacing an AI suggestion. On close, promote to the thread if
// appropriate. A crash leaves a complete editable copy in Drafts.
export function useDraftSession(
  form: Form,
  accountId: string,
  initial?: RestoredDraft | null,
  inline?: {
    onEdit: (snapshot: Snapshot) => void;
    commit?: Commit;
    clear: (delivered?: boolean) => void;
    forward: boolean;
  },
) {
  const [status, setStatus] = useState("");
  const [writer] = useState(() => draftWriter(initial?.localDraftId, setStatus));
  const finished = useRef(false);
  const delivering = useRef(false);
  const mounted = useRef(true);
  const last = useRef<Snapshot>();
  const dirty = useRef(false);
  function isEmpty(data: Snapshot) {
    if (
      Object.values(data.pendingRecipients ?? {}).some(Boolean) ||
      data.bodyText?.trim() ||
      data.attachments?.length ||
      /<img\b/i.test(data.bodyHtml)
    )
      return false;
    const addressed = data.to.length || data.cc?.length || data.bcc?.length;
    return latest.current
      ? !latest.current.forward || !addressed
      : !addressed && !data.subject.trim();
  }
  const latest = useRef(inline);
  latest.current = inline;
  useLayoutEffect(() => {
    if (finished.current) return;
    const data = form.getFormState();
    const previous = last.current;
    last.current = data;
    if (!previous && (initial || latest.current || isEmpty(data))) return;
    if (
      previous &&
      !dirty.current &&
      previous.accountId === accountId &&
      previous.bodyHtml === data.bodyHtml &&
      previous.bodyText === data.bodyText &&
      previous.subject === data.subject &&
      previous.remindAt === data.remindAt &&
      previous.attachments === data.attachments &&
      previous.pendingForward === data.pendingForward &&
      previous.pendingRecipients === data.pendingRecipients &&
      previous.to === data.to &&
      previous.cc === data.cc &&
      previous.bcc === data.bcc &&
      (!previous.fromAddress || previous.fromAddress === data.fromAddress)
    )
      return;
    dirty.current = true;
    latest.current?.onEdit(data);
    if (isEmpty(data)) {
      if (previous || initial?.localDraftId) writer.discard();
      return;
    }
    writer.save(data, false);
  }, [form.getFormState, accountId, form.remindAt]);

  function finish(discard = false) {
    if (finished.current) return;
    finished.current = true;
    const data = last.current;
    if (discard) {
      writer.discard();
      return;
    }
    if (!data || !dirty.current) return;
    const config = latest.current;
    if (isEmpty(data)) {
      writer.discard();
      if (config && (initial?.bodyText || initial?.attachments?.length)) config.clear();
      return;
    }
    writer.save(data, true, config?.commit);
  }
  const close = useRef(finish);
  close.current = finish;
  useLayoutEffect(() => {
    mounted.current = true;
    finished.current = false;
    return () => {
      mounted.current = false;
      // Keep the checkpoint private until the outbox accepts or rejects the send.
      if (!delivering.current) close.current();
    };
  }, [writer]);

  async function deliver<T>(submit: () => Promise<T>) {
    if (finished.current || delivering.current) return;
    delivering.current = true;
    try {
      // Both form actions return a falsy value on rejection or failed validation.
      const accepted = await submit();
      if (accepted && !finished.current) {
        close.current(true);
        if (mounted.current) return accepted;
        // Don't close the user's next editor or change their current selection.
        latest.current?.clear(true);
      }
    } finally {
      delivering.current = false;
      if (!mounted.current && !finished.current) {
        close.current();
        useAppStore.getState().setNotice("Couldn’t queue message. Check Drafts and try again.");
      }
    }
  }
  return { status, finish, deliver };
}
