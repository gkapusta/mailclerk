import { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useAppStore } from "../store";
import DOMPurify from "dompurify";
import { extractFirstName } from "../utils/address-parsing";
import { ComposeEditor } from "./ComposeEditor";
import { AddressInput } from "./AddressInput";
import { ComposeAttachmentList } from "./AttachmentList";
import type { ReplyInfo, IpcResponse, AttachmentMeta, MemoryScope } from "../../shared/types";
import type { RestoredDraft } from "../store";
import { useComposeForm } from "../hooks/useComposeForm";
import { useDraftSession, type Commit } from "../hooks/useDraftSession";
import { ComposeToolbar } from "./ComposeToolbar";
import { FromSelector } from "./FromSelector";
import { CrossAccountFromSelector } from "./CrossAccountFromSelector";
import { draftBodyToHtml } from "../../shared/draft-utils";
import { useFileDropZone, FileDropOverlay } from "./FileDropZone";

function ForwardAttachmentsStatus({ form }: { form: ReturnType<typeof useComposeForm> }) {
  if (form.confirmForward) {
    return (
      <div
        role="group"
        aria-label="Original attachments"
        className="mt-2 text-sm text-gray-700 dark:text-gray-200"
      >
        This draft has no files. Include the original attachments?
        <div className="mt-1 flex flex-wrap gap-3 text-blue-600 dark:text-blue-400">
          <button type="button" className="underline" onClick={form.restoreForwardFiles}>
            Restore attachments
          </button>
          <button type="button" className="underline" onClick={form.omitForwardFiles}>
            Continue without them
          </button>
        </div>
      </div>
    );
  }
  if (form.loadingForwardAttachments)
    return (
      <p role="status" className="text-xs text-gray-500 mt-1">
        Loading forwarded attachments…
      </p>
    );
  if (!form.forwardError) return null;
  return (
    <div role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
      Couldn’t load the original attachments.
      <button type="button" className="ml-2 underline" onClick={form.retryForward}>
        Retry
      </button>
      <button type="button" className="ml-2 underline" onClick={form.omitForwardFiles}>
        Remove original attachments
      </button>
    </div>
  );
}

function recipientsReady(root: HTMLElement | null, setError: (error: string) => void) {
  const unfinished = Array.from(
    root?.querySelectorAll<HTMLInputElement>("input[data-recipient]") ?? [],
  ).find((el) => el.value.trim());
  if (!unfinished) return true;
  unfinished.focus();
  setError("Finish entering the recipient first.");
  return false;
}

// Tiptap consumes Escape even with no suggestion open. Capture it only in
// the editor itself and leave address completion and nested controls alone.
function useComposerKeys(
  root: React.RefObject<HTMLDivElement>,
  send: (archive: boolean) => Promise<void>,
  close?: () => void,
) {
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    function keys(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || !(e.target instanceof HTMLElement)) return;
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        e.stopPropagation();
        void send(e.shiftKey);
        return;
      }
      if (
        e.key !== "Escape" ||
        e.target.matches('[data-autocomplete="open"]') ||
        e.target.closest("[role=dialog]") ||
        document.querySelector("[data-tippy-root] [data-state=visible]")
      )
        return;
      if (!e.target.closest(".ProseMirror, input, textarea, select") && !close) return;
      e.preventDefault();
      e.stopPropagation();
      if (close) close();
      else e.target.blur();
    }
    container.addEventListener("keydown", keys, true);
    return () => container.removeEventListener("keydown", keys, true);
  }, [root, send, close]);
}

const firstName = extractFirstName;
// Sent message info for optimistic updates
export interface SentMessageInfo {
  id: string;
  archive?: boolean;
  threadId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  snippet: string;
  attachments?: AttachmentMeta[];
}

// Inline reply/forward component
export function InlineReply({
  replyInfo,
  accountId,
  accountEmail,
  composeMode,
  replyToEmailId,
  onSend,
  onClear,
  onScheduled,
  onEdit,
  restoredDraft,
  draftEmailId,
  watchedDraftEmailId,
  onDiscardDraft,
  onCommit,
  nameMap: externalNameMap,
}: {
  replyInfo: ReplyInfo;
  accountId: string;
  accountEmail: string;
  composeMode: "reply" | "reply-all" | "forward";
  replyToEmailId: string;
  onSend: (sentInfo: SentMessageInfo) => void;
  onClear: (delivered?: boolean) => void;
  onScheduled: () => void;
  onEdit: (hasEdits: boolean) => void;
  restoredDraft?: RestoredDraft | null;
  /** Email ID that owns the AI-generated draft (for refine/revert). */
  draftEmailId?: string;
  /** Email ID to watch in the store for externally-saved drafts (e.g. agent regenerate).
   *  Unlike draftEmailId, this is set even when the draft has status="edited" so that
   *  the agent's update overrides the user's edits. */
  watchedDraftEmailId?: string;
  /** Callback to discard the AI draft entirely. */
  onDiscardDraft: () => void;
  onCommit?: Commit;
  /** Map of lowercase email → display name for rendering name chips */
  nameMap?: Map<string, string>;
}) {
  const isForward = composeMode === "forward";

  // In unified ("All Inboxes") mode, always surface the From field even when
  // the account has only one alias — confirms which account this reply is
  // going from so the user doesn't accidentally reply from the wrong account.
  const isUnifiedView = useAppStore((s) => s.currentAccountId === null);
  const fileDrop = useFileDropZone();

  const form = useComposeForm({
    accountId,
    composeMode,
    initialPending: restoredDraft?.pendingRecipients,
    restoredDelivery:
      restoredDraft?.delivery ??
      (restoredDraft?.attachments ||
      restoredDraft?.from ||
      restoredDraft?.recipientNames ||
      restoredDraft?.remindAt
        ? {
            accountId,
            to: restoredDraft.to ?? [],
            subject: replyInfo.subject,
            from: restoredDraft.from,
            attachments: restoredDraft.attachments,
            recipientNames: restoredDraft.recipientNames,
            remindAt: restoredDraft.remindAt,
          }
        : undefined),
    initialTo: restoredDraft?.to !== undefined ? restoredDraft.to : isForward ? [] : replyInfo.to,
    initialCc:
      restoredDraft?.cc !== undefined
        ? restoredDraft.cc
        : replyInfo.cc.length > 0
          ? replyInfo.cc
          : [],
    initialBcc: restoredDraft?.bcc !== undefined ? restoredDraft.bcc : [],
    initialSubject: restoredDraft?.subject ?? replyInfo.subject,
    initialBodyHtml: restoredDraft?.bodyHtml || "",
    initialBodyText: restoredDraft?.bodyText || "",
    replyInfo,
    isForward,
    replyToEmailId,
    // Older forwards didn't distinguish an omitted attachment from a failed download.
    forwardAttachmentSource:
      isForward && restoredDraft?.pendingForward !== undefined
        ? restoredDraft.pendingForward
        : isForward &&
            replyInfo.forwardedAttachments?.length &&
            !restoredDraft?.delivery?.prepared &&
            !restoredDraft?.delivery?.attachments?.length &&
            !restoredDraft?.attachments?.length
          ? {
              emailId: replyToEmailId,
              accountId,
              count: replyInfo.forwardedAttachments.length,
              needsConfirmation: !!restoredDraft,
            }
          : undefined,
  });

  const session = useDraftSession(form, accountId, restoredDraft, {
    commit: onCommit,
    clear: onClear,
    forward: isForward,
    onEdit,
  });
  // Merge external nameMap (from thread context) with autocomplete-derived nameMap
  const mergedNameMap = useMemo(() => {
    if (!externalNameMap) return form.nameMap;
    const merged = new Map(externalNameMap);
    for (const [k, v] of form.nameMap) merged.set(k, v);
    return merged;
  }, [externalNameMap, form.nameMap]);

  // Progressive disclosure: collapsed summary vs expanded address fields
  // Forward mode starts expanded since there are no initial recipients
  const [showAddressFields, setShowAddressFields] = useState(
    isForward || !!restoredDraft?.bcc?.length || !!restoredDraft?.pendingRecipients,
  );

  // When a chip drag starts, also reveal address fields
  const handleRecipientDragStart = useCallback(() => {
    form.handleRecipientDragStart();
    setShowAddressFields(true);
  }, [form.handleRecipientDragStart]);

  // When @mention adds to Cc, also reveal address fields
  const handleMentionAddToCc = useCallback(
    (email: string, name?: string) => {
      form.handleMentionAddToCc(email, name);
      setShowAddressFields(true);
    },
    [form.handleMentionAddToCc],
  );

  const containerRef = useRef<HTMLDivElement>(null);

  // AI draft refinement state
  const [refineCritique, setRefineCritique] = useState("");
  const [isRefining, setIsRefining] = useState(false);
  const [preRefineContent, setPreRefineContent] = useState<{
    bodyHtml: string;
    bodyText: string;
  } | null>(null);

  // "Save as memory" state — shown after a successful refinement
  const [showSaveMemory, setShowSaveMemory] = useState(false);
  const [memoryContent, setMemoryContent] = useState("");
  const [memoryScope, setMemoryScope] = useState<MemoryScope>("person");
  const [memoryScopeValue, setMemoryScopeValue] = useState<string | null>(null);
  const [isClassifyingMemory, setIsClassifyingMemory] = useState(false);
  const [isSavingMemory, setIsSavingMemory] = useState(false);
  const [memorySaved, setMemorySaved] = useState(false);

  // Derive sender email and domain from reply recipients (the person we're replying to)
  const senderEmail = replyInfo.to[0]
    ? (replyInfo.to[0].match(/<([^>]+)>/)?.[1] ?? replyInfo.to[0]).toLowerCase()
    : "";
  const senderDomain = senderEmail.includes("@") ? senderEmail.split("@")[1] : "";

  const memorySavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const classifyRequestRef = useRef(0);
  const memoryContentEditedRef = useRef(false);

  const handleSaveMemory = useCallback(async () => {
    if (!memoryContent.trim()) return;
    setIsSavingMemory(true);
    try {
      const scopeValue =
        memoryScopeValue ??
        (memoryScope === "person" ? senderEmail : memoryScope === "domain" ? senderDomain : null);
      const raw = await window.api.memory.save({
        accountId,
        scope: memoryScope,
        scopeValue,
        content: memoryContent.trim(),
        source: "refinement",
        sourceEmailId: draftEmailId ?? replyToEmailId,
      });
      if (raw.success) {
        if (memorySavedTimerRef.current) {
          clearTimeout(memorySavedTimerRef.current);
        }
        setMemorySaved(true);
        memorySavedTimerRef.current = setTimeout(() => {
          setShowSaveMemory(false);
          setMemorySaved(false);
        }, 1500);
      }
    } catch {
      // Silently fail — memory saving is non-critical
    } finally {
      setIsSavingMemory(false);
    }
  }, [
    memoryContent,
    memoryScope,
    memoryScopeValue,
    senderEmail,
    senderDomain,
    accountId,
    draftEmailId,
    replyToEmailId,
  ]);

  // Clean up memory-saved dismiss timer on unmount (InlineReply unmounts on thread switch)
  useEffect(() => {
    return () => {
      if (memorySavedTimerRef.current) {
        clearTimeout(memorySavedTimerRef.current);
      }
    };
  }, []);

  // Track the current editor content for refine (ComposeEditor's initialContent prop
  // is used to push new content into the editor, separate from bodyHtml which tracks
  // the latest editor value)
  const [editorInitialContent, setEditorInitialContent] = useState(restoredDraft?.bodyHtml || "");

  // Watch the store for externally-saved drafts on the watched email (e.g. the agent
  // regenerating via the right pane). When the draft's createdAt changes, push the new
  // content into the editor. Without this, the agent updates the DB + Gmail but the
  // inline reply keeps showing the previous body. Mirrors the watcher in ComposeNewEmail.
  //
  // A ref tracks the last-seen createdAt so we never accidentally fire on a
  // mount-time undefined→defined transition (e.g. watchedDraftEmailId resolves
  // after mount). Refs also keep the latest form callbacks reachable without
  // declaring every form method in the deps array; we intentionally only react
  // to createdAt changes (the signal that an external save happened).
  const externalDraft = useAppStore((s) =>
    watchedDraftEmailId ? s.emails.find((e) => e.id === watchedDraftEmailId)?.draft : undefined,
  );
  const externalDraftCreatedAt = externalDraft?.createdAt;
  const lastSeenDraftCreatedAtRef = useRef(externalDraftCreatedAt);
  useEffect(() => {
    if (!externalDraft?.body) return;
    if (externalDraftCreatedAt === lastSeenDraftCreatedAtRef.current) return;
    // First sight of a draft (lastSeen undefined): if the editor already shows this
    // body — initialized via restoredDraft on mount — just record createdAt and skip
    // the push so we don't clobber any in-progress edits with the same content.
    if (lastSeenDraftCreatedAtRef.current === undefined && form.bodyText === externalDraft.body) {
      lastSeenDraftCreatedAtRef.current = externalDraftCreatedAt;
      return;
    }
    lastSeenDraftCreatedAtRef.current = externalDraftCreatedAt;
    const newHtml = externalDraft.rich?.bodyHtml ?? draftBodyToHtml(externalDraft.body);
    setEditorInitialContent(newHtml);
    form.handleEditorChange(newHtml, externalDraft.body);
    // Clear any pre-refine snapshot — otherwise the "Revert" button would
    // silently replace the freshly regenerated body with the old pre-refine one.
    setPreRefineContent(null);
    if (externalDraft.composeMode && externalDraft.composeMode !== composeMode) return;
    if (externalDraft.to && JSON.stringify(externalDraft.to) !== JSON.stringify(form.to)) {
      form.setTo(externalDraft.to);
    }
    if (externalDraft.cc && JSON.stringify(externalDraft.cc) !== JSON.stringify(form.cc)) {
      form.setCc(externalDraft.cc);
    }
    if (externalDraft.bcc && JSON.stringify(externalDraft.bcc) !== JSON.stringify(form.bcc)) {
      form.setBcc(externalDraft.bcc);
    }
    // Deps intentionally limited to createdAt — the signal that an external save
    // happened. Other values (form, externalDraft) are read from
    // the latest render closure when the effect fires.
  }, [externalDraftCreatedAt]);

  const handleRefine = useCallback(
    async (quick?: string) => {
      const request = quick ?? refineCritique;
      if (!request.trim() || !draftEmailId || isRefining) return;
      setIsRefining(true);
      form.setError(null);
      try {
        const raw = await window.api.drafts.refine(draftEmailId, form.bodyText, request);
        const result = raw as Record<string, unknown>;
        if (!result || typeof result !== "object" || !("success" in result)) {
          form.setError("Unexpected response from draft refinement");
          return;
        }
        if (!result.success) {
          form.setError(String(result.error || "Failed to refine draft"));
          return;
        }
        const refinedText = result.data as string;
        if (typeof refinedText !== "string") {
          form.setError("Invalid refinement result");
          return;
        }
        // Save current content so user can revert (only on success)
        setPreRefineContent({ bodyHtml: form.bodyHtml, bodyText: form.bodyText });
        const refinedHtml = draftBodyToHtml(refinedText);
        setEditorInitialContent(refinedHtml);
        // Push new content into the form via handleEditorChange
        form.handleEditorChange(refinedHtml, refinedText);
        if (quick) return;
        // Offer to save the critique as a memory for future drafts
        const critiqueText = refineCritique;
        memoryContentEditedRef.current = false;
        setMemoryContent(critiqueText);
        setMemoryScope("person");
        setMemoryScopeValue(senderEmail);
        setShowSaveMemory(true);

        setMemorySaved(false);
        setRefineCritique("");
        // Asynchronously classify the scope using AI.
        // Use a request counter to discard stale results if the user refines again quickly.
        const requestId = ++classifyRequestRef.current;
        setIsClassifyingMemory(true);
        window.api.memory
          .classify({
            content: critiqueText,
            senderEmail,
            senderDomain,
          })
          .then(
            (
              result: IpcResponse<{
                scope: MemoryScope;
                scopeValue: string | null;
                content: string;
              }>,
            ) => {
              if (requestId !== classifyRequestRef.current) return; // stale
              if (result.success && result.data) {
                setMemoryScope(result.data.scope);
                setMemoryScopeValue(result.data.scopeValue);
                // Only overwrite content if the user hasn't edited it while classify was in flight
                if (!memoryContentEditedRef.current) {
                  setMemoryContent(result.data.content);
                }
              }
            },
          )
          .catch(() => {
            // Classification failed — keep defaults
          })
          .finally(() => {
            if (requestId === classifyRequestRef.current) {
              setIsClassifyingMemory(false);
            }
          });
      } catch (err) {
        form.setError(err instanceof Error ? err.message : "Failed to refine draft");
      } finally {
        setIsRefining(false);
      }
    },
    [
      refineCritique,
      draftEmailId,
      isRefining,
      form.bodyHtml,
      form.bodyText,
      form.setError,
      form.handleEditorChange,
      senderEmail,
      senderDomain,
    ],
  );

  const handleRevertRefine = useCallback(() => {
    if (!preRefineContent) return;
    setEditorInitialContent(preRefineContent.bodyHtml);
    form.handleEditorChange(preRefineContent.bodyHtml, preRefineContent.bodyText);
    setPreRefineContent(null);
  }, [preRefineContent, form.handleEditorChange]);

  // Send with optimistic update support
  const handleSend = useCallback(
    async (archiveOnce = false) => {
      if (Object.values(form.pendingRecipients ?? {}).some(Boolean)) {
        form.setError("Finish entering the recipient first.");
        return;
      }
      if (!recipientsReady(containerRef.current, form.setError)) return;
      if (!form.canSend || form.isSending) return;
      const response = await session.deliver(() => form.send(archiveOnce));
      if (response?.success && response.data) {
        onSend({
          id: "pending-" + response.data.id,
          archive: !isForward && (archiveOnce || useAppStore.getState().sendAndArchive),
          threadId: replyInfo.threadId,
          to: form.to,
          cc: form.cc.length > 0 ? form.cc : undefined,
          bcc: form.bcc.length > 0 ? form.bcc : undefined,
          subject: replyInfo.subject,
          body: form.buildSendOptions().bodyHtml,
          snippet: form.bodyText.substring(0, 150),
          attachments:
            form.composeAttachments.length > 0
              ? form.composeAttachments.map((a) => ({
                  id: a.id,
                  filename: a.filename,
                  mimeType: a.mimeType,
                  size: a.size,
                }))
              : undefined,
        });
      }
    },
    [form, replyInfo, onSend],
  );

  const handleScheduleSend = useCallback(
    async (scheduledAt: number) => {
      if (Object.values(form.pendingRecipients ?? {}).some(Boolean)) {
        form.setError("Finish entering the recipient first.");
        return;
      }
      if (!recipientsReady(containerRef.current, form.setError)) return;
      const success = await session.deliver(() => form.scheduleSend(scheduledAt));
      if (success) {
        onScheduled();
      }
    },
    [form.scheduleSend, onScheduled],
  );

  const [showQuotedContent, setShowQuotedContent] = useState(false);

  useComposerKeys(containerRef, handleSend);

  // Build summary text: "Draft to Thomas, Kelley & Jon"
  const summaryText = useMemo(() => {
    const allRecipients = [...form.to, ...form.cc];
    const names = allRecipients.map((email) => {
      if (mergedNameMap) {
        const name = mergedNameMap.get(email.toLowerCase());
        if (name) return firstName(name);
      }
      return email;
    });
    if (names.length === 0) return isForward ? "Forward" : "Reply";
    if (names.length === 1) return names[0];
    return `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
  }, [form.to, form.cc, mergedNameMap, isForward]);

  return (
    <div
      ref={containerRef}
      className="relative border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800"
      data-testid="inline-compose"
      onDragEnter={fileDrop.onDragEnter}
    >
      {fileDrop.isDraggingFiles && (
        <FileDropOverlay onDrop={form.handleDropFiles} onLeave={fileDrop.endDrag} />
      )}
      <div className="px-4 pt-2">
        <div className="flex items-center justify-between mb-1">
          {/* Level 1: Collapsed summary / Level 2: Header with controls */}
          {!showAddressFields ? (
            <button
              onClick={() => setShowAddressFields(true)}
              className="text-sm text-left hover:bg-gray-50 dark:hover:bg-gray-700/30 rounded px-1 py-0.5 -mx-1 transition-colors"
              title={[...form.to, ...form.cc, ...form.bcc].join(", ")}
              aria-label={"Edit recipients, " + [...form.to, ...form.cc, ...form.bcc].join(", ")}
              data-testid="inline-reply-summary"
            >
              <span className="text-green-600 dark:text-green-400 font-medium">
                {isForward ? "Forward" : composeMode === "reply-all" ? "Reply all" : "Reply"} ·{" "}
                {form.to.length + form.cc.length + form.bcc.length}
              </span>
              {(form.to.length > 0 || form.cc.length > 0) && (
                <span className="text-gray-700 dark:text-gray-300">
                  {" to "}
                  {summaryText}
                  {form.bcc.length > 0 ? " + " + form.bcc.length + " Bcc" : ""} ▾
                </span>
              )}
            </button>
          ) : (
            <span className="text-sm font-medium text-gray-900 dark:text-gray-100">
              {isForward ? "Forward" : composeMode === "reply-all" ? "Reply all" : "Reply"} ·{" "}
              {form.to.length + form.cc.length + form.bcc.length}
            </span>
          )}
          <div className="flex items-center gap-1">
            <span role="status" className="text-xs text-gray-500 dark:text-gray-400">
              {session.status}
            </span>
            {showAddressFields && (
              <>
                {!isForward && (
                  <button
                    onClick={() => setShowAddressFields(false)}
                    className="text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 p-1"
                    title="Collapse address fields"
                  >
                    <svg
                      className="w-3.5 h-3.5"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M5 15l7-7 7 7"
                      />
                    </svg>
                  </button>
                )}
                {!form.showCcBcc && (
                  <button
                    onClick={() => form.setShowCcBcc(true)}
                    className="text-xs text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 px-1"
                    data-testid="inline-reply-cc-bcc-toggle"
                  >
                    Cc / Bcc
                  </button>
                )}
              </>
            )}
            <button
              onClick={() => {
                session.finish(true);
                onDiscardDraft();
              }}
              className="text-gray-400 dark:text-gray-500 hover:text-red-500 dark:hover:text-red-400 p-1"
              data-testid="inline-compose-close"
              title="Discard draft"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                />
              </svg>
            </button>
          </div>
        </div>
        {showAddressFields && (
          <>
            <div className="flex items-center">
              <div className="flex-1 min-w-0">
                <AddressInput
                  key={composeMode}
                  label="To"
                  value={form.to}
                  onChange={form.setTo}
                  placeholder="recipient@example.com"
                  autoFocus={isForward}
                  nameMap={mergedNameMap}
                  onSuggestionSelected={form.handleSuggestionSelected}
                  fieldId="to"
                  pending={form.pendingRecipients?.to}
                  onPending={form.onPending}
                  onChipDrop={(email, sourceField) =>
                    form.handleRecipientDrop("to", email, sourceField)
                  }
                  onChipDragStart={handleRecipientDragStart}
                />
              </div>
              <button
                onClick={() => form.setShowCcBcc(!form.showCcBcc)}
                className="ml-2 flex-shrink-0 p-1 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                title={form.showCcBcc ? "Hide Cc/Bcc/From" : "Show Cc/Bcc/From"}
              >
                <svg
                  className={`w-4 h-4 transition-transform ${form.showCcBcc ? "rotate-180" : ""}`}
                  fill="none"
                  stroke="currentColor"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M19 9l-7 7-7-7"
                  />
                </svg>
              </button>
            </div>
            {form.showCcBcc && (
              <div>
                <AddressInput
                  key={composeMode}
                  label="Cc"
                  value={form.cc}
                  onChange={form.setCc}
                  placeholder="cc@example.com"
                  nameMap={mergedNameMap}
                  onSuggestionSelected={form.handleSuggestionSelected}
                  fieldId="cc"
                  pending={form.pendingRecipients?.cc}
                  onPending={form.onPending}
                  onChipDrop={(email, sourceField) =>
                    form.handleRecipientDrop("cc", email, sourceField)
                  }
                  onChipDragStart={handleRecipientDragStart}
                />
                <AddressInput
                  key={composeMode}
                  label="Bcc"
                  value={form.bcc}
                  onChange={form.setBcc}
                  placeholder="bcc@example.com"
                  nameMap={mergedNameMap}
                  onSuggestionSelected={form.handleSuggestionSelected}
                  fieldId="bcc"
                  pending={form.pendingRecipients?.bcc}
                  onPending={form.onPending}
                  onChipDrop={(email, sourceField) =>
                    form.handleRecipientDrop("bcc", email, sourceField)
                  }
                  onChipDragStart={handleRecipientDragStart}
                />
                <FromSelector
                  aliases={form.sendAsAliases}
                  selected={form.from}
                  onChange={form.setFrom}
                  fallbackDisplayName={form.accountDisplayName}
                  accountEmail={accountEmail}
                  alwaysShow={isUnifiedView}
                />
              </div>
            )}
          </>
        )}
      </div>
      <div className="px-4 py-2">
        <ComposeEditor
          accountId={accountId}
          initialContent={editorInitialContent}
          onChange={form.handleEditorChange}
          placeholder={isForward ? "Add a message..." : "Write your reply..."}
          autoFocus={!isForward && !restoredDraft?.skipAutoFocus}
          onAddToCc={handleMentionAddToCc}
          recipientEmail={form.to[0]}
        />
        {/* Attachments */}
        <ForwardAttachmentsStatus form={form} />
        <ComposeAttachmentList
          attachments={form.composeAttachments}
          onRemove={form.handleRemoveAttachment}
        />
        {form.error && <p className="text-sm text-red-600 dark:text-red-400 mt-2">{form.error}</p>}
        {/* Quoted original email — expandable via "..." button */}
        {replyInfo.quotedBody && (
          <div className="mt-1">
            <button
              onClick={() => setShowQuotedContent(!showQuotedContent)}
              className="px-2 py-0.5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700/50 rounded text-sm transition-colors"
              title={showQuotedContent ? "Hide original" : "Show original"}
            >
              ···
            </button>
            {showQuotedContent && (
              <div
                className="mt-1 pl-3 border-l-2 border-gray-200 dark:border-gray-600 text-sm text-gray-500 dark:text-gray-400 overflow-auto max-h-80"
                dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(replyInfo.quotedBody) }}
              />
            )}
          </div>
        )}
        {watchedDraftEmailId && (
          <div className="flex items-center flex-wrap gap-2 mt-2 text-xs">
            <span className="text-gray-500 dark:text-gray-400">
              {draftEmailId ? "AI draft · Review before sending" : "Edited draft"}
            </span>
            {draftEmailId &&
              ["Shorter", "Warmer", "More direct"].map((text) => (
                <button
                  type="button"
                  className="rounded-md px-2 py-1 bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200 hover:text-blue-600"
                  key={text}
                  disabled={isRefining}
                  onClick={() => handleRefine(text)}
                >
                  {text}
                </button>
              ))}
          </div>
        )}
        {/* AI Refine section */}
        {draftEmailId && (
          <div className="flex items-center gap-2 mt-2">
            <input
              type="text"
              value={refineCritique}
              onChange={(e) => setRefineCritique(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.metaKey &&
                  !e.ctrlKey &&
                  refineCritique.trim()
                ) {
                  e.preventDefault();
                  e.stopPropagation();
                  handleRefine();
                }
              }}
              data-refine
              title="Refine with AI (⌘L)"
              placeholder="Refine with AI... e.g. 'make it shorter' or 'more formal'"
              className="flex-1 px-3 py-1.5 border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100 rounded text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              disabled={isRefining}
            />
            <button
              onClick={() => handleRefine()}
              disabled={isRefining || !refineCritique.trim()}
              className="px-3 py-1.5 bg-purple-600 dark:bg-purple-500 text-white text-sm font-medium rounded hover:bg-purple-700 dark:hover:bg-purple-600 transition-colors disabled:opacity-50 flex items-center gap-1.5"
            >
              {isRefining ? (
                <>
                  <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24">
                    <circle
                      className="opacity-25"
                      cx="12"
                      cy="12"
                      r="10"
                      stroke="currentColor"
                      strokeWidth="4"
                    />
                    <path
                      className="opacity-75"
                      fill="currentColor"
                      d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                    />
                  </svg>
                  Refining...
                </>
              ) : (
                "Refine"
              )}
            </button>
            {preRefineContent && (
              <button
                onClick={handleRevertRefine}
                className="px-3 py-1.5 text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 border border-gray-300 dark:border-gray-600 rounded hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
              >
                Revert
              </button>
            )}
          </div>
        )}
        {/* Save as Memory prompt — shown after a successful refinement */}
        {showSaveMemory && (
          <div className="mt-2 p-2.5 bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800/40 rounded text-sm">
            {memorySaved ? (
              <span className="text-purple-700 dark:text-purple-300 font-medium">Memory saved</span>
            ) : (
              <>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-purple-700 dark:text-purple-300 font-medium">
                    Save as memory?
                  </span>
                  <button
                    onClick={() => {
                      if (memorySavedTimerRef.current) {
                        clearTimeout(memorySavedTimerRef.current);
                      }
                      setShowSaveMemory(false);
                    }}
                    className="text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 text-xs"
                  >
                    dismiss
                  </button>
                </div>
                <input
                  type="text"
                  value={memoryContent}
                  onChange={(e) => {
                    memoryContentEditedRef.current = true;
                    setMemoryContent(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      memoryContent.trim() &&
                      !isClassifyingMemory &&
                      !isSavingMemory
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                      handleSaveMemory();
                    }
                  }}
                  className="w-full px-2 py-1 mb-1.5 border border-purple-200 dark:border-purple-700 dark:bg-gray-700 dark:text-gray-100 rounded text-sm focus:ring-1 focus:ring-purple-400"
                  placeholder="Describe the preference to remember..."
                />
                <div className="flex items-center gap-2 flex-wrap">
                  {isClassifyingMemory ? (
                    <span className="text-xs text-purple-500 dark:text-purple-400 italic">
                      Classifying scope...
                    </span>
                  ) : (
                    <>
                      <span className="text-xs text-gray-500 dark:text-gray-400">Apply to:</span>
                      {senderEmail && (
                        <label className="flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300 cursor-pointer">
                          <input
                            type="radio"
                            name="memory-scope"
                            checked={memoryScope === "person"}
                            onChange={() => {
                              setMemoryScope("person");
                              setMemoryScopeValue(senderEmail);
                            }}
                            className="w-3 h-3"
                          />
                          {senderEmail}
                        </label>
                      )}
                      {senderDomain && (
                        <label className="flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300 cursor-pointer">
                          <input
                            type="radio"
                            name="memory-scope"
                            checked={memoryScope === "domain"}
                            onChange={() => {
                              setMemoryScope("domain");
                              setMemoryScopeValue(senderDomain);
                            }}
                            className="w-3 h-3"
                          />
                          @{senderDomain}
                        </label>
                      )}
                      <label className="flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300 cursor-pointer">
                        <input
                          type="radio"
                          name="memory-scope"
                          checked={memoryScope === "category"}
                          onChange={() => {
                            setMemoryScope("category");
                            setMemoryScopeValue(null);
                          }}
                          className="w-3 h-3"
                        />
                        Category
                        {memoryScope === "category" && memoryScopeValue
                          ? `: ${memoryScopeValue}`
                          : ""}
                      </label>
                      <label className="flex items-center gap-1 text-xs text-gray-600 dark:text-gray-300 cursor-pointer">
                        <input
                          type="radio"
                          name="memory-scope"
                          checked={memoryScope === "global"}
                          onChange={() => {
                            setMemoryScope("global");
                            setMemoryScopeValue(null);
                          }}
                          className="w-3 h-3"
                        />
                        Everyone
                      </label>
                    </>
                  )}
                  <button
                    onClick={handleSaveMemory}
                    disabled={!memoryContent.trim() || isSavingMemory || isClassifyingMemory}
                    className="ml-auto px-2 py-0.5 bg-purple-600 dark:bg-purple-500 text-white text-xs font-medium rounded hover:bg-purple-700 dark:hover:bg-purple-600 disabled:opacity-50 transition-colors"
                  >
                    {isSavingMemory ? "Saving..." : "Save"}
                  </button>
                </div>
              </>
            )}
          </div>
        )}
        <div className="mt-2">
          <ComposeToolbar
            onSend={() => void handleSend()}
            onScheduleSend={handleScheduleSend}
            onPickFiles={form.handlePickFiles}
            isSending={form.isSending}
            isScheduling={form.isScheduling}
            canSend={form.canSend}
            activeSignatureId={form.activeSignatureId}
            onSignatureChange={form.setActiveSignatureId}
            availableSignatures={form.availableSignatures}
            remindAt={form.remindAt}
            onRemindAtChange={form.setRemindAt}
          />
        </div>
      </div>
    </div>
  );
}

// New email compose component (for starting a new thread)
export function NewEmailCompose({
  accountId: initialAccountId,
  onSend,
  onCancel,
  onDiscard,
  initialDraft,
}: {
  accountId: string;
  /**
   * Called after a successful send. Receives the account the message was
   * actually sent from — may differ from the prop's initial accountId if the
   * user switched accounts via CrossAccountFromSelector in unified mode.
   */
  onSend: (sentFromAccountId: string) => void;
  onCancel: () => void;
  onDiscard?: () => void;
  initialDraft?: RestoredDraft | null;
}) {
  // Account this compose is currently routed through. Lifted into local state
  // so the user can re-route via CrossAccountFromSelector (unified inbox).
  // Form state (to/cc/bcc/subject/body) is preserved across account switches
  // because useComposeForm's useStates are keyed by component identity, not
  // by accountId.
  const [accountId, setComposeAccountId] = useState(initialAccountId);
  // Reset to the initial account whenever the parent picks a new one (e.g.
  // opening a new compose after closing one). Without this, switching to
  // unified after a single-account compose would carry stale state.
  useEffect(() => {
    setComposeAccountId(initialAccountId);
  }, [initialAccountId]);
  const accountsListForCross = useAppStore((s) => s.accounts);
  const fileDrop = useFileDropZone();

  const form = useComposeForm({
    accountId,
    initialPending: initialDraft?.pendingRecipients,
    restoredDelivery: initialDraft?.delivery,
    forwardAttachmentSource: initialDraft?.pendingForward,
    initialTo: initialDraft?.to ?? [],
    initialCc: initialDraft?.cc ?? [],
    initialBcc: initialDraft?.bcc ?? [],
    initialSubject: initialDraft?.subject || "",
    initialBodyHtml: initialDraft?.bodyHtml || "",
    initialBodyText: initialDraft?.bodyText || "",
  });

  const session = useDraftSession(form, accountId, initialDraft);
  // Watch for external updates to this draft (e.g. from the agent's update_draft tool).
  // When the store's copy changes, push new content into the editor.
  const localDraftId = initialDraft?.localDraftId;
  const storeDraft = useAppStore((s) =>
    localDraftId ? s.localDrafts.find((d) => d.id === localDraftId) : undefined,
  );
  const storeDraftUpdatedAt = storeDraft?.updatedAt;
  const lastAgentUpdateAt = useRef(initialDraft?.localDraftUpdatedAt);
  // Derive content: use agent-updated content when available, otherwise initial
  const editorContent = storeDraft?.bodyHtml ?? initialDraft?.bodyHtml ?? "";
  useLayoutEffect(() => {
    if (!storeDraft || storeDraftUpdatedAt === lastAgentUpdateAt.current) return;
    lastAgentUpdateAt.current = storeDraft.updatedAt;
    // The fields and the revision used by Send/Discard must change together.
    session.acceptRevision(storeDraft);
    if (storeDraft.bodyHtml) {
      // setContent causes ProseMirror to lose focus — restore it so Escape still works
      setTimeout(() => {
        containerRef.current?.querySelector<HTMLElement>(".ProseMirror")?.focus();
      }, 0);
    }
    if (storeDraft.subject && storeDraft.subject !== form.subject) {
      form.setSubject(storeDraft.subject);
    }
    if (storeDraft.to && JSON.stringify(storeDraft.to) !== JSON.stringify(form.to)) {
      form.setTo(storeDraft.to);
    }
    if (storeDraft.cc && JSON.stringify(storeDraft.cc) !== JSON.stringify(form.cc)) {
      form.setCc(storeDraft.cc);
    }
    if (storeDraft.bcc && JSON.stringify(storeDraft.bcc) !== JSON.stringify(form.bcc)) {
      form.setBcc(storeDraft.bcc);
    }
  }, [storeDraftUpdatedAt]);

  const containerRef = useRef<HTMLDivElement>(null);
  const ccInputRef = useRef<HTMLInputElement>(null);
  const bccInputRef = useRef<HTMLInputElement>(null);
  const subjectInputRef = useRef<HTMLInputElement>(null);

  const focusEditor = useCallback(() => {
    const editor = containerRef.current?.querySelector<HTMLElement>(".ProseMirror");
    editor?.focus();
  }, []);

  // Send handler — uses the hook but needs custom subject and simpler callback
  const handleSend = useCallback(
    async (archiveOnce = false) => {
      if (Object.values(form.pendingRecipients ?? {}).some(Boolean)) {
        form.setError("Finish entering the recipient first.");
        return;
      }
      if (!recipientsReady(containerRef.current, form.setError)) return;
      if (!form.canSend || form.isSending) return;

      const result = await session.deliver(() => form.send(archiveOnce));
      if (result?.success) {
        onSend(accountId);
      }
    },
    [form, onSend, accountId],
  );

  const handleScheduleSend = useCallback(
    async (scheduledAt: number) => {
      if (Object.values(form.pendingRecipients ?? {}).some(Boolean)) {
        form.setError("Finish entering the recipient first.");
        return;
      }
      if (!recipientsReady(containerRef.current, form.setError)) return;
      const success = await session.deliver(() => form.scheduleSend(scheduledAt));
      if (success) {
        onSend(accountId);
      }
    },
    [form.scheduleSend, onSend, accountId],
  );

  useComposerKeys(containerRef, handleSend, onCancel);

  return (
    <div
      ref={containerRef}
      className="relative flex-1 flex flex-col bg-white dark:bg-gray-800 overflow-hidden"
      onDragEnter={fileDrop.onDragEnter}
    >
      {fileDrop.isDraggingFiles && (
        <FileDropOverlay onDrop={form.handleDropFiles} onLeave={fileDrop.endDrag} />
      )}
      {/* Header */}
      <div className="w-full max-w-3xl mx-auto h-10 px-4 bg-white dark:bg-gray-800 border-b border-gray-100 dark:border-gray-700/50 flex items-center flex-shrink-0">
        <button
          type="button"
          className="text-sm text-blue-600 dark:text-blue-400 mr-5"
          title="Save and close (Esc)"
          onClick={() => onCancel()}
        >
          ‹ Back
        </button>
        <span className="text-gray-900 dark:text-gray-100 font-medium text-sm">New Message</span>
        <span role="status" className="ml-3 text-xs text-gray-500 dark:text-gray-400">
          {session.status}
        </span>
        <button
          onClick={() => {
            session.finish(true);
            (onDiscard ?? onCancel)();
          }}
          className="ml-auto p-1.5 text-gray-500 dark:text-gray-400 hover:text-red-600 dark:hover:text-red-400 rounded transition-colors"
          title="Discard draft"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
            />
          </svg>
        </button>
      </div>

      {/* Compose form */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-4">
          {/* To field with expand chevron for Cc/Bcc/From */}
          <div className="flex items-center">
            <div className="flex-1 min-w-0">
              <AddressInput
                label="To"
                value={form.to}
                onChange={form.setTo}
                placeholder="recipient@example.com"
                autoFocus
                nameMap={form.nameMap}
                onSuggestionSelected={form.handleSuggestionSelected}
                onTab={() => {
                  if (form.showCcBcc) ccInputRef.current?.focus();
                  else subjectInputRef.current?.focus();
                }}
                fieldId="to"
                pending={form.pendingRecipients?.to}
                onPending={form.onPending}
                onChipDrop={(email, sourceField) =>
                  form.handleRecipientDrop("to", email, sourceField)
                }
                onChipDragStart={form.handleRecipientDragStart}
              />
            </div>
            <button
              onClick={() => form.setShowCcBcc(!form.showCcBcc)}
              className="ml-2 flex-shrink-0 p-1 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
              data-testid="compose-cc-bcc-toggle"
              title={
                form.showCcBcc
                  ? accountsListForCross.length > 1
                    ? "Hide Cc/Bcc"
                    : "Hide Cc/Bcc/From"
                  : accountsListForCross.length > 1
                    ? "Show Cc/Bcc"
                    : "Show Cc/Bcc/From"
              }
            >
              <svg
                className={`w-4 h-4 transition-transform ${form.showCcBcc ? "rotate-180" : ""}`}
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M19 9l-7 7-7-7"
                />
              </svg>
            </button>
          </div>

          {/* From field — always visible in unified ("All Inboxes") mode so
              the user knows which account they're sending from without
              having to expand Cc/Bcc. In single-account mode, From stays
              inside the Cc/Bcc collapsible (only useful for switching
              between aliases of that single account). */}
          {accountsListForCross.length > 1 && (
            // Multi-account cross-account picker — picking a different-account
            // alias re-routes the compose form to that account via
            // setComposeAccountId; useComposeForm reacts to the new accountId
            // and re-fetches that account's aliases. Form body/recipients/
            // subject are preserved across the switch.
            <CrossAccountFromSelector
              accountId={accountId}
              selected={form.from}
              onChange={(nextAccountId, formatted) => {
                if (nextAccountId !== accountId) {
                  setComposeAccountId(nextAccountId);
                }
                form.setFrom(formatted);
              }}
            />
          )}

          {/* Collapsible Cc/Bcc fields (plus per-account From selector in
              single-account mode, where From hasn't already been rendered
              above). */}
          {form.showCcBcc && (
            <>
              <AddressInput
                label="Cc"
                value={form.cc}
                onChange={form.setCc}
                placeholder="cc@example.com"
                nameMap={form.nameMap}
                onSuggestionSelected={form.handleSuggestionSelected}
                inputRef={ccInputRef}
                onTab={() => bccInputRef.current?.focus()}
                fieldId="cc"
                pending={form.pendingRecipients?.cc}
                onPending={form.onPending}
                onChipDrop={(email, sourceField) =>
                  form.handleRecipientDrop("cc", email, sourceField)
                }
                onChipDragStart={form.handleRecipientDragStart}
              />
              <AddressInput
                label="Bcc"
                value={form.bcc}
                onChange={form.setBcc}
                placeholder="bcc@example.com"
                nameMap={form.nameMap}
                onSuggestionSelected={form.handleSuggestionSelected}
                inputRef={bccInputRef}
                onTab={() => subjectInputRef.current?.focus()}
                fieldId="bcc"
                pending={form.pendingRecipients?.bcc}
                onPending={form.onPending}
                onChipDrop={(email, sourceField) =>
                  form.handleRecipientDrop("bcc", email, sourceField)
                }
                onChipDragStart={form.handleRecipientDragStart}
              />
              {accountsListForCross.length <= 1 && (
                <FromSelector
                  aliases={form.sendAsAliases}
                  selected={form.from}
                  onChange={form.setFrom}
                  fallbackDisplayName={form.accountDisplayName}
                />
              )}
            </>
          )}

          <div className="flex items-baseline gap-2 py-1.5 border-b border-gray-200 dark:border-gray-700/50">
            <label className="w-10 text-sm text-gray-500 dark:text-gray-400 flex-shrink-0">
              Subject
            </label>
            <input
              ref={subjectInputRef}
              type="text"
              value={form.subject}
              onChange={(e) => form.setSubject(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Tab" && !e.shiftKey) {
                  e.preventDefault();
                  focusEditor();
                }
              }}
              placeholder="Subject"
              className="flex-1 outline-none border-none text-sm dark:text-gray-100 dark:placeholder-gray-400 bg-transparent"
              style={{ outline: "none", boxShadow: "none" }}
            />
          </div>

          {/* Body editor */}
          <div className="pt-3">
            <ComposeEditor
              accountId={accountId}
              className="[&_.ProseMirror]:min-h-[240px]"
              initialContent={editorContent}
              onChange={form.handleEditorChange}
              placeholder="Write your message..."
              onAddToCc={form.handleMentionAddToCc}
              recipientEmail={form.to[0]}
            />
          </div>

          {/* Attachments */}
          <ForwardAttachmentsStatus form={form} />
          <ComposeAttachmentList
            attachments={form.composeAttachments}
            onRemove={form.handleRemoveAttachment}
          />

          {form.error && <p className="text-sm text-red-600 dark:text-red-400">{form.error}</p>}

          {/* Action bar */}
          <div className="py-2 mt-2">
            <ComposeToolbar
              onSend={() => void handleSend()}
              onScheduleSend={handleScheduleSend}
              onPickFiles={form.handlePickFiles}
              isSending={form.isSending}
              isScheduling={form.isScheduling}
              canSend={form.canSend}
              activeSignatureId={form.activeSignatureId}
              onSignatureChange={form.setActiveSignatureId}
              availableSignatures={form.availableSignatures}
              remindAt={form.remindAt}
              onRemindAtChange={form.setRemindAt}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
