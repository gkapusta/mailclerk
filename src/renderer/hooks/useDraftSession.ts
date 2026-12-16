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
// A reopened editor can make changes before its debounce reaches SQLite.
const pendingDeliveries = new Map<string, () => void>();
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
function draftWriter(initial: RestoredDraft | null | undefined, report: (message: string) => void) {
  let id = initial?.localDraftId;
  let updatedAt = initial?.localDraftUpdatedAt;
  let externalRevision = updatedAt;
  let superseded = false;
  let submitting = false;
  const retire = () => {
    superseded = true;
  };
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
      await (superseded ? undefined : task());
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
    if (superseded) return;
    if (id && !submitting) pendingDeliveries.get(id)?.();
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
    const removed = await check<boolean>(window.api.compose.deleteLocalDraft(id, updatedAt));
    if (!superseded) {
      const store = useAppStore.getState();
      if (removed !== false) store.removeLocalDraft(id);
      else store.setNotice("A newer version was kept in Drafts.");
    }
    id = undefined;
    updatedAt = undefined;
  }

  async function persist(data: Snapshot, closing: boolean) {
    const startedAt = externalRevision;
    const saved = id
      ? await check<LocalDraft | null>(
          window.api.compose.updateLocalDraft(id, data, submitting ? updatedAt : undefined),
        )
      : null;
    // Jev may have updated this draft during attachment I/O. The editor
    // has already adopted that revision and will checkpoint the merged fields.
    if (superseded || startedAt !== externalRevision) return null;
    // If a rejected send conflicts with another revision, keep both on close.
    const conflict = !saved && id && submitting;
    if (conflict && !closing) return null;
    const draft = saved ?? (await check<LocalDraft>(window.api.compose.saveLocalDraft(data)));
    if (conflict)
      useAppStore
        .getState()
        .setNotice("Draft changed elsewhere. Your edits were saved separately.");
    id = draft.id;
    updatedAt = draft.updatedAt;
    return draft;
  }

  return {
    acceptRevision(draft: LocalDraft) {
      if (
        id !== draft.id ||
        superseded ||
        (updatedAt !== undefined && draft.updatedAt <= updatedAt)
      )
        return;
      updatedAt = draft.updatedAt;
      externalRevision = draft.updatedAt;
    },
    get externalRevision() {
      return externalRevision;
    },
    beginDelivery() {
      submitting = true;
      const key = id;
      if (key) {
        pendingDeliveries.get(key)?.();
        pendingDeliveries.set(key, retire);
      }
      return (finished: boolean) => {
        if (key && pendingDeliveries.get(key) === retire) pendingDeliveries.delete(key);
        // Keep the revision guard for cleanup queued behind an in-flight write.
        if (!finished) submitting = false;
      };
    },
    save(data: Snapshot, closing: boolean, commit?: Commit) {
      enqueue(async () => {
        const saved = await persist(data, closing);
        if (!closing || !saved || superseded) return;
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

// A late threading header or resolved sender alias is not a new edit.
function sameContent(previous: Snapshot, data: Snapshot) {
  return (
    previous.accountId === data.accountId &&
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
  );
}

// While editing, checkpoint in SQLite without publishing every keystroke to
// Gmail or replacing an AI suggestion. On close, promote to the thread if
// appropriate. A crash leaves a complete editable copy in Drafts.
export function useDraftSession(
  form: Form,
  accountId: string,
  initial?: RestoredDraft | null,
  inline?: {
    onEdit: (hasEdits: boolean) => void;
    commit?: Commit;
    clear: (delivered?: boolean) => void;
    forward: boolean;
  },
) {
  const [status, setStatus] = useState("");
  const [writer] = useState(() => draftWriter(initial, setStatus));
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
    if (previous && !dirty.current && sameContent(previous, data)) return;
    dirty.current = true;
    const empty = isEmpty(data);
    latest.current?.onEdit(!empty || form.hasCustomRecipients || !!data.remindAt);
    if (empty) {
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
    const submitted = last.current;
    const submittedRevision = writer.externalRevision;
    const endDelivery = writer.beginDelivery();
    try {
      // Both form actions return a falsy value on rejection or failed validation.
      const accepted = await submit();
      if (accepted && !finished.current) {
        if (
          submittedRevision !== writer.externalRevision ||
          (submitted && last.current && !sameContent(submitted, last.current))
        ) {
          if (!mounted.current) close.current();
          useAppStore
            .getState()
            .setNotice("Message queued. Your later edits are still in the draft.");
          return;
        }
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
      endDelivery(finished.current);
    }
  }
  return { status, finish, deliver, acceptRevision: writer.acceptRevision };
}
