import type { ComposeFormState } from "../hooks/useComposeForm";
import type { DraftContent } from "../../shared/types";
import { actOnThread } from "../utils/thread-actions";
import { ThreadMessage, buildNameMap } from "./ThreadMessage";
import { InlineReply, NewEmailCompose, type SentMessageInfo } from "./Composer";
import React, { useState, useMemo, useEffect, useLayoutEffect, useRef, useCallback } from "react";
import { useAppStore, useSplitFilteredThreads } from "../store";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { threadQueryOptions } from "../utils/thread-query";
import {
  emailBodyCache,
  isHtmlContent,
  hasRichBackground,
  stripLargeDataUris,
} from "../services/email-body-cache";
import { formatSnoozeTime } from "./SnoozeMenu";
import { AttachmentPreviewModal } from "./AttachmentList";
import type {
  Config,
  DashboardEmail,
  ReplyInfo,
  IpcResponse,
  ComposeMode,
  AttachmentMeta,
  LocalDraft,
} from "../../shared/types";
import type { RestoredDraft } from "../store";
import { THREAD_NAV_EVENT } from "../hooks/useKeyboardShortcuts";
import { draftBodyToHtml } from "../../shared/draft-utils";
import { computeReplyRecipients } from "../../shared/reply-recipients";
import { AnalysisPrioritySection } from "./AnalysisPrioritySection";
import { detectUnsubscribeUrl, unsubscribeFromThread } from "../utils/unsubscribe";
import { reminderKey, useReminders } from "../hooks/useReminders";

/**
 * Escape HTML entities for safe display in quoted content.
 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Compute ReplyInfo locally from a DashboardEmail without any IPC call.
 * This mirrors the logic from compose.ipc.ts extractReplyInfo but runs entirely
 * in the renderer process using data already in the store, so the reply pane
 * can open instantly. The inReplyTo/references fields use the email ID as a
 * placeholder — they get patched with proper Gmail Message-ID headers via
 * an async IPC call after the pane is already visible.
 */
function computeLocalReplyInfo(
  email: DashboardEmail,
  mode: ComposeMode,
  userEmail?: string,
): ReplyInfo {
  const { to, cc } = computeReplyRecipients(email, mode, userEmail ? [userEmail] : []);

  let subject = email.subject;
  if (mode === "forward") {
    if (!subject.toLowerCase().startsWith("fwd:")) {
      subject = `Fwd: ${subject}`;
    }
  } else {
    if (!subject.toLowerCase().startsWith("re:")) {
      subject = `Re: ${subject}`;
    }
  }

  const dateStr = new Date(email.date).toLocaleString("en-US", {
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const escapedFrom = escapeHtml(email.from);
  const escapedSubject = escapeHtml(email.subject);
  const escapedTo = escapeHtml(email.to);

  const originalBody = email.body ?? "";

  let quotedBody: string;
  let attribution: string;

  if (mode === "forward") {
    let attachmentLine = "";
    if (email.attachments?.length) {
      const names = email.attachments.map((a) => escapeHtml(a.filename)).join(", ");
      attachmentLine = `<br>Attachments: ${names}`;
    }
    attribution = `---------- Forwarded message ---------<br>From: <strong>${escapedFrom}</strong><br>Date: ${dateStr}<br>Subject: ${escapedSubject}<br>To: ${escapedTo}${attachmentLine}`;
    quotedBody = `<br><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${attribution}</div><br><br>${originalBody}</div>`;
  } else {
    attribution = `On ${dateStr}, ${escapedFrom} wrote:`;
    quotedBody = `<br><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">${attribution}</div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">${originalBody}</blockquote></div>`;
  }

  return {
    to,
    cc,
    subject,
    threadId: email.threadId,
    inReplyTo: email.id,
    references: email.id,
    quotedBody,
    originalBody,
    attribution,
    ...(mode === "forward" &&
      email.attachments?.length && {
        forwardedAttachments: email.attachments,
      }),
  };
}

// isHtmlContent and hasRichBackground are imported from email-body-cache.ts
// isPlainTextInHtml is internal to the cache (only needed for sanitization)

/**
 * Renders email body content - for expanded view, no max height.
 * useLightMode: when true, renders with dark text on transparent bg (for white card containers).
 * When false, renders with light text on dark bg (for dark card containers).
 */
interface TrackingInfo {
  carrier: string;
  trackingNumber: string;
  url: string;
}

function detectTrackingNumbers(bodies: string[]): TrackingInfo[] {
  const combined = bodies.map((b) => b.replace(/<[^>]*>/g, " ")).join(" ");
  const results: TrackingInfo[] = [];
  const seen = new Set<string>();

  const addMatch = (carrier: string, num: string, url: string) => {
    if (!seen.has(num)) {
      seen.add(num);
      results.push({ carrier, trackingNumber: num, url });
    }
  };

  // UPS: 1Z + 16 alphanumeric (very distinctive)
  for (const m of combined.matchAll(/\b1Z[A-Z0-9]{16}\b/gi)) {
    addMatch(
      "UPS",
      m[0].toUpperCase(),
      `https://www.ups.com/track?tracknum=${encodeURIComponent(m[0])}`,
    );
  }

  // USPS: distinctive prefixes + 18 digits
  for (const m of combined.matchAll(/\b(?:9400|9205|9270|9261|9202|9407|9303)\d{18}\b/g)) {
    addMatch("USPS", m[0], `https://tools.usps.com/go/TrackConfirmAction?tLabels=${m[0]}`);
  }

  // USPS international: 2 letters + 9 digits + US
  for (const m of combined.matchAll(/\b[A-Z]{2}\d{9}US\b/g)) {
    addMatch("USPS", m[0], `https://tools.usps.com/go/TrackConfirmAction?tLabels=${m[0]}`);
  }

  // FedEx: distinctive prefixes (96 + 20 digits, 61 + 18 digits)
  for (const m of combined.matchAll(/\b(?:96\d{20}|61\d{18})\b/g)) {
    addMatch("FedEx", m[0], `https://www.fedex.com/fedextrack/?trknbr=${m[0]}`);
  }

  // FedEx: 12 or 15 digit numbers only when "FedEx" appears in the email
  if (/fedex/i.test(combined)) {
    for (const m of combined.matchAll(/(?<!\d)\d{12}(?!\d)/g)) {
      addMatch("FedEx", m[0], `https://www.fedex.com/fedextrack/?trknbr=${m[0]}`);
    }
    for (const m of combined.matchAll(/(?<!\d)\d{15}(?!\d)/g)) {
      addMatch("FedEx", m[0], `https://www.fedex.com/fedextrack/?trknbr=${m[0]}`);
    }
  }

  // DHL: 10 digit numbers only when "DHL" appears in the email
  if (/\bDHL\b/i.test(combined)) {
    for (const m of combined.matchAll(/(?<!\d)\d{10}(?!\d)/g)) {
      addMatch(
        "DHL",
        m[0],
        `https://www.dhl.com/us-en/home/tracking/tracking-express.html?submit=1&tracking-id=${m[0]}`,
      );
    }
  }

  // Amazon Logistics: TBA + 12-15 digits
  for (const m of combined.matchAll(/\bTBA\d{12,15}\b/g)) {
    addMatch("Amazon", m[0], `https://www.amazon.com/progress-tracker/package?trackingId=${m[0]}`);
  }

  return results;
}

const ThreadSummaryResponseSchema = z.object({
  success: z.boolean(),
  data: z.string().nullable().optional(),
});

interface EmailDetailProps {
  isFullView?: boolean;
}

class EmailDetailErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    console.error(
      "[EmailDetail] Render crash caught by error boundary:",
      error.message,
      errorInfo.componentStack,
    );
    // Clear selection state so the user can recover by clicking another email
    useAppStore.setState({
      isInlineReplyOpen: false,
      inlineReplyToEmailId: null,
    });
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex-1 flex items-center justify-center bg-gray-50 dark:bg-gray-800/50">
          <div className="text-center">
            <p className="text-gray-500 dark:text-gray-400 mb-2">
              Something went wrong displaying this email.
            </p>
            <button
              className="text-sm text-blue-500 hover:text-blue-600 dark:text-blue-400"
              onClick={() => this.setState({ hasError: false })}
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function EmailDetail({ isFullView = false }: EmailDetailProps) {
  const composingNew = useAppStore((s) => s.composeState?.mode === "new");
  const selectedEmailId = useAppStore((s) => s.selectedEmailId);
  return (
    <EmailDetailErrorBoundary key={composingNew ? "__compose__" : (selectedEmailId ?? "__none__")}>
      <EmailDetailInner isFullView={isFullView} />
    </EmailDetailErrorBoundary>
  );
}

function EmailDetailInner({ isFullView = false }: EmailDetailProps) {
  const emails = useAppStore((s) => s.emails);
  const selectedEmailId = useAppStore((s) => s.selectedEmailId);
  const selectedThreadId = useAppStore((s) => s.selectedThreadId);
  const accounts = useAppStore((s) => s.accounts);
  const currentAccountId = useAppStore((s) => s.currentAccountId);
  const composeState = useAppStore((s) => s.composeState);
  const {
    setSelectedEmailId,
    setSelectedThreadId: _setSelectedThreadId,
    updateEmail,
    addEmails,
    removeEmailsAndAdvance,
    markThreadAsRead,
    setViewMode,
    closeCompose,
    openCompose,
    removeLocalDraft,
    addLocalDraft,
  } = useAppStore.getState();

  const addRecentlyRepliedThread = useAppStore((s) => s.addRecentlyRepliedThread);
  const addUndoAction = useAppStore((s) => s.addUndoAction);
  const snoozedThreads = useAppStore((s) => s.snoozedThreads);
  const removeSnoozedThread = useAppStore((s) => s.removeSnoozedThread);
  const showSnoozeMenu = useAppStore((s) => s.showSnoozeMenu);
  const setShowSnoozeMenu = useAppStore((s) => s.setShowSnoozeMenu);
  const isInlineReplyOpen = useAppStore((s) => s.isInlineReplyOpen);
  const setInlineReplyOpen = useAppStore((s) => s.setInlineReplyOpen);
  const focusedThreadEmailId = useAppStore((s) => s.focusedThreadEmailId);
  const setFocusedThreadEmailId = useAppStore((s) => s.setFocusedThreadEmailId);

  const { threads: currentThreads } = useSplitFilteredThreads();

  // Use a ref so thread-switch expansion updates are synchronous (no re-render).
  // The counter state is only bumped by user-driven toggles.
  const expandedMessagesRef = useRef<Set<string>>(new Set());
  const prevExpandedThreadIdRef = useRef<string | undefined>(undefined);
  const [, setExpandedVersion] = useState(0);
  const [inlineReplyInfo, setInlineReplyInfo] = useState<ReplyInfo | null>(null);
  const [inlineComposeMode, setInlineComposeMode] = useState<
    "reply" | "reply-all" | "forward" | null
  >(null);
  const inlineReplyToEmailId = useAppStore((s) => s.inlineReplyToEmailId);
  const setInlineReplyToEmailId = useAppStore((s) => s.setInlineReplyToEmailId);
  const [isLoadingReplyInfo, setIsLoadingReplyInfo] = useState(false);
  const [restoredDraft, setRestoredDraft] = useState<RestoredDraft | null>(null);
  // Track inline reply content so we can save as draft on close
  const inlineReplyContentRef = useRef<
    (DraftContent & { bodyText: string; emailId?: string }) | null
  >(null);
  const replyOwner = useRef<DashboardEmail | undefined>(undefined);
  const initialRecipients = useRef<Pick<DraftContent, "to" | "cc" | "bcc">>({});
  const initialReply = useRef<RestoredDraft | null>(null);
  // Ref to current compose mode so savePendingDraft can persist it without re-creating
  const inlineComposeModeRef = useRef<"reply" | "reply-all" | "forward" | null>(null);

  // Attachment preview modal state
  const [previewAttachment, setPreviewAttachment] = useState<{
    attachment: AttachmentMeta;
    data: string;
  } | null>(null);

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pendingScrollTargetRef = useRef<string | null>(null);
  const postSendScrollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Anchor ref: tracks the expanded email's position in scrollable content so we can
  // compensate when new messages are inserted above (e.g. fullThreadEmails loading).
  const scrollAnchorRef = useRef<{ emailId: string; scrollOffset: number } | null>(null);

  // Clear post-send scroll timeout on unmount
  useEffect(() => {
    return () => {
      if (postSendScrollTimeoutRef.current) {
        clearTimeout(postSendScrollTimeoutRef.current);
      }
    };
  }, []);

  // Guard: clear inline reply state when thread context is unavailable.
  // Prevents infinite re-render loops (React error #185) when the app enters
  // an inconsistent state with isInlineReplyOpen=true but no selected thread
  // (e.g. during startup sync when selectedEmailId is set before selectedThreadId).
  useEffect(() => {
    if (isInlineReplyOpen && !selectedThreadId) {
      setInlineReplyOpen(false);
      setInlineReplyToEmailId(null);
    }
  }, [isInlineReplyOpen, selectedThreadId, setInlineReplyOpen, setInlineReplyToEmailId]);

  const storeEmail = emails.find((e) => e.id === selectedEmailId);

  // Fallback: fetch from DB when email isn't in the store (e.g. search result from archived/sent mail)
  const [fetchedEmail, setFetchedEmail] = useState<DashboardEmail | null>(null);
  const isFetchingFallbackEmailRef = useRef(false);
  useEffect(() => {
    if (storeEmail || !selectedEmailId) {
      isFetchingFallbackEmailRef.current = false;
      setFetchedEmail(null);
      return;
    }
    isFetchingFallbackEmailRef.current = true;
    let cancelled = false;
    (
      window as {
        api: {
          gmail: { getEmail: (id: string) => Promise<{ success: boolean; data?: DashboardEmail }> };
        };
      }
    ).api.gmail
      .getEmail(selectedEmailId)
      .then((result) => {
        if (!cancelled && result.success && result.data) {
          setFetchedEmail(result.data as DashboardEmail);
          // Also add to store so thread view and other features work
          addEmails([result.data as DashboardEmail]);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) console.error("Failed to fetch email for detail view:", err);
      })
      .finally(() => {
        if (!cancelled) isFetchingFallbackEmailRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, [selectedEmailId, storeEmail, addEmails]);

  const selectedEmail = storeEmail ?? (fetchedEmail?.id === selectedEmailId ? fetchedEmail : null);

  // The account that owns the currently-open thread. In single-account mode
  // this equals currentAccountId; in unified ("All Inboxes") mode currentAccountId
  // is null and we derive it from the selected email. All thread-scoped IPCs
  // (fetch, send, archive, snooze, reply-info) below use threadAccountId so
  // actions always route to the right account regardless of which view is
  // active.
  const threadAccountId: string | null = currentAccountId ?? selectedEmail?.accountId ?? null;

  // Get current user email for "Me" detection — based on the open thread's
  // account so unified view correctly identifies the user across accounts.
  const currentAccount = accounts.find((a) => a.id === threadAccountId);
  const currentUserEmail = currentAccount?.email;

  // Account used to default a brand-new compose (no thread context). In unified
  // mode falls back to the primary or first account; the user can override via
  // FromSelector inside the compose form.
  const newComposeAccountId: string | null =
    composeState?.restoredDraft?.delivery?.accountId ??
    currentAccountId ??
    accounts.find((a) => a.isPrimary)?.id ??
    accounts[0]?.id ??
    null;

  const threadMountTimeRef = useRef(performance.now());
  const { data: threadData, refetch: refetchThread } = useQuery({
    ...threadQueryOptions(selectedEmail?.threadId ?? "", threadAccountId ?? ""),
    enabled: !!selectedEmail && !!threadAccountId,
  });
  const fullThreadEmails = threadData?.emails;
  const validatingCachedThreadRef = useRef<DashboardEmail[] | null>(null);

  useEffect(() => {
    if (!threadData || !fullThreadEmails) return;
    const current = new Map(useAppStore.getState().emails.map((email) => [email.id, email]));
    // An absent cached member may have been archived/deleted since prefetch.
    // Verify membership and labels before importing it; otherwise reopening a
    // search result can resurrect the rest of an archived thread in the inbox.
    if (
      threadData.requestedAt <= threadMountTimeRef.current &&
      fullThreadEmails.some((email) => !current.has(email.id))
    ) {
      if (validatingCachedThreadRef.current !== fullThreadEmails) {
        validatingCachedThreadRef.current = fullThreadEmails;
        void refetchThread();
      }
      return;
    }
    // Cached thread bodies must not roll back newer sync/optimistic metadata.
    addEmails(
      fullThreadEmails.map((email) => {
        const existing = current.get(email.id);
        return existing ? { ...email, ...existing, body: email.body || existing.body } : email;
      }),
    );
  }, [threadData, fullThreadEmails, refetchThread, addEmails]);

  // Mark-as-read is handled imperatively in the Enter/click handlers
  // (store.markThreadAsRead) — not here — so it fires instantly before render.

  // Get all emails in the same thread, sorted chronologically (oldest first)
  // Merge store emails with full thread emails from Gmail
  const threadEmails = useMemo(() => {
    if (!selectedEmail) return [];

    // Start with emails from the store
    const storeEmails = emails.filter(
      (e) => e.threadId === selectedEmail.threadId && e.accountId === selectedEmail.accountId,
    );

    // Merge with full thread emails. Store versions have analysis/draft info,
    // but may have empty bodies (bulk queries exclude body for performance).
    // Backfill body from fullThreadEmails when the store version lacks it.
    const fullThreadMap = new Map((fullThreadEmails ?? []).map((e) => [e.id, e]));
    const mergedEmails = storeEmails.map((e) => {
      const full = fullThreadMap.get(e.id);
      return full && !e.body ? { ...e, body: full.body } : e;
    });

    // The effect above imports verified missing members. Until then, cached
    // bodies can hydrate existing messages but cannot restore removed rows.

    return mergedEmails.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  }, [emails, selectedEmail, fullThreadEmails]);

  // Name map for resolving emails → display names across the thread
  const nameMap = useMemo(() => buildNameMap(threadEmails), [threadEmails]);

  // The latest email is the one we're typically replying to
  const latestEmail = threadEmails.length > 0 ? threadEmails[threadEmails.length - 1] : null;

  // The latest RECEIVED email (not sent by user) — used for analysis display
  // so that the user's own sent reply doesn't override the thread's analysis.
  const latestReceivedEmail = useMemo(() => {
    if (!currentUserEmail) return latestEmail;
    const received = threadEmails.filter((e) => {
      const sender = e.from.match(/<(.+?)>/)?.[1] ?? e.from;
      return sender.toLowerCase() !== currentUserEmail.toLowerCase();
    });
    return received.length > 0 ? received[received.length - 1] : latestEmail;
  }, [threadEmails, currentUserEmail, latestEmail]);

  // The email that has an AI-generated draft attached — may differ from latestEmail
  // when the agent drafted on an earlier received email and a sent reply is now the latest.
  const draftEmail = useMemo(() => threadEmails.find((e) => e.draft) ?? null, [threadEmails]);

  // Synchronously update the expansion ref when the thread changes — no setState,
  // no re-render, no discarded render. The ref is already correct for THIS render.
  if (latestEmail?.threadId !== prevExpandedThreadIdRef.current) {
    prevExpandedThreadIdRef.current = latestEmail?.threadId;
    if (threadEmails.length > 0) {
      const firstUnreadIdx = threadEmails.findIndex((e) => e.labelIds?.includes("UNREAD"));
      const isContiguousUnreadToEnd =
        firstUnreadIdx !== -1 &&
        threadEmails.slice(firstUnreadIdx).every((e) => e.labelIds?.includes("UNREAD"));
      const target = isContiguousUnreadToEnd
        ? threadEmails[firstUnreadIdx]
        : threadEmails[threadEmails.length - 1];
      expandedMessagesRef.current = new Set([target.id]);
    } else {
      expandedMessagesRef.current = new Set();
    }
  }

  // Ensure focusedThreadEmailId is always expanded. When UndoSendToast replaces
  // a pending email ID with the real Gmail ID, it updates focusedThreadEmailId
  // in the store but can't update expandedMessagesRef (a local ref). This
  // synchronous render-phase check patches the ref so the email doesn't collapse.
  if (
    focusedThreadEmailId &&
    !expandedMessagesRef.current.has(focusedThreadEmailId) &&
    threadEmails.some((e) => e.id === focusedThreadEmailId)
  ) {
    const newSet = new Set(expandedMessagesRef.current);
    // Remove stale IDs no longer in the thread (e.g. the old pending-* ID)
    for (const id of newSet) {
      if (!threadEmails.some((e) => e.id === id)) {
        newSet.delete(id);
      }
    }
    newSet.add(focusedThreadEmailId);
    expandedMessagesRef.current = newSet;
  }

  // Listen for n/p keyboard navigation within the thread (dispatched by useKeyboardShortcuts)
  useEffect(() => {
    const handler = (e: Event) => {
      const direction = (e as CustomEvent<string>).detail;
      if (threadEmails.length <= 1) return;

      const currentIdx = focusedThreadEmailId
        ? threadEmails.findIndex((em) => em.id === focusedThreadEmailId)
        : -1;

      let nextIdx: number;
      if (direction === "next") {
        nextIdx = currentIdx < 0 ? 0 : Math.min(currentIdx + 1, threadEmails.length - 1);
      } else {
        nextIdx = currentIdx < 0 ? threadEmails.length - 1 : Math.max(currentIdx - 1, 0);
      }

      const targetEmail = threadEmails[nextIdx];
      if (!targetEmail) return;

      // Expand the target message and update focus
      const newSet = new Set(expandedMessagesRef.current);
      newSet.add(targetEmail.id);
      expandedMessagesRef.current = newSet;
      setFocusedThreadEmailId(targetEmail.id);
      setExpandedVersion((v) => v + 1);

      // Scroll the message into view
      setTimeout(() => {
        const el = document.querySelector(`[data-email-id="${targetEmail.id}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 50);
    };

    window.addEventListener(THREAD_NAV_EVENT, handler);
    return () => window.removeEventListener(THREAD_NAV_EVENT, handler);
  }, [threadEmails, focusedThreadEmailId, setFocusedThreadEmailId]);

  useEffect(() => {
    inlineComposeModeRef.current = inlineComposeMode;
  }, [inlineComposeMode]);

  // The reply target is the latest RECEIVED email (not sent by us).
  // After sending a reply, latestEmail becomes the sent message, but
  // Reply/Forward buttons should still target the last received email
  // so that getReplyInfo can find it in the DB.
  const replyTargetEmailId = useMemo(() => {
    if (!latestEmail) return null;
    const received = threadEmails.filter((e) => !e.labelIds?.includes("SENT"));
    return received.length > 0 ? received[received.length - 1].id : latestEmail.id;
  }, [threadEmails, latestEmail]);

  // Detect tracking numbers and unsubscribe links across thread emails
  const trackingNumbers = useMemo(() => {
    return detectTrackingNumbers(threadEmails.map((e) => e.body ?? "").filter(Boolean));
  }, [threadEmails]);

  const unsubscribeUrl = useMemo(() => {
    return detectUnsubscribeUrl(threadEmails.map((e) => e.body ?? "").filter(Boolean));
  }, [threadEmails]);

  // Keyed by the newest email, so a new message fetches a fresh summary.
  const { data: summaryMode } = useQuery({
    queryKey: ["general-config"],
    queryFn: async () => {
      const r = await window.api.settings.get();
      if (!r.success) throw Error(r.error);
      return r.data as Config;
    },
    select: (c) => c.summaryMode,
  });
  const [summaryRequest, requestSummary] = useState<string>();
  const explicit = !!latestEmail && summaryRequest === latestEmail.id;
  const {
    data: threadSummary,
    isFetching: loadingSummary,
    isError: summaryError,
    refetch: retrySummary,
  } = useQuery({
    queryKey: [
      "thread-summary",
      threadAccountId,
      latestEmail?.threadId,
      latestEmail?.id,
      explicit,
      summaryMode,
    ],
    queryFn: async () => {
      if (!threadAccountId || !latestEmail) return null;
      const response = ThreadSummaryResponseSchema.parse(
        await window.api.analysis.threadSummary(threadAccountId, latestEmail.threadId, explicit),
      );
      if (!response.success || (explicit && !response.data))
        throw Error("Could not summarize this thread");
      return response.data ?? null;
    },
    enabled: Boolean(
      threadAccountId &&
      latestEmail &&
      summaryMode &&
      summaryMode !== "off" &&
      (summaryMode === "long" || explicit),
    ),
    retry: false,
    staleTime: Infinity,
  });

  const reminders = useReminders();
  const reminder =
    threadAccountId && latestEmail
      ? reminders.get(reminderKey(threadAccountId, latestEmail.threadId))
      : undefined;

  const untouchedSuggestion = useCallback(() => {
    const content = inlineReplyContentRef.current;
    const restoredDraft = initialReply.current;
    return !!(
      content &&
      restoredDraft?.skipAutoFocus &&
      content.bodyText === restoredDraft.bodyText &&
      content.bodyHtml === restoredDraft.bodyHtml &&
      !content.attachments?.length &&
      !restoredDraft.attachments?.length &&
      JSON.stringify(content.to) === JSON.stringify(initialRecipients.current?.to) &&
      JSON.stringify(content.cc) === JSON.stringify(initialRecipients.current?.cc) &&
      JSON.stringify(content.bcc) === JSON.stringify(initialRecipients.current?.bcc)
    );
  }, []);

  // Save any in-progress reply content as a draft for the current thread.
  // Called when switching threads or when the component unmounts.
  const savePendingDraft = useCallback(() => {
    const content = inlineReplyContentRef.current;
    const email =
      useAppStore.getState().emails.find((e) => e.id === content?.emailId) ?? replyOwner.current;
    const mode = inlineComposeModeRef.current;
    if (untouchedSuggestion()) {
      inlineReplyContentRef.current = null;
      return;
    }
    if (
      content &&
      email &&
      (content.bodyText.trim() || content.attachments?.length || /<img\b/i.test(content.bodyHtml))
    ) {
      const { emailId, bodyText, ...rich } = content;
      const body = bodyText || " ";
      updateEmail(email.id, {
        draft: {
          ...email.draft,
          body,
          rich,
          status: "edited",
          createdAt: email.draft?.createdAt ?? Date.now(),
          composeMode: mode ?? undefined,
          to: content.to,
          cc: content.cc,
          bcc: content.bcc,
        },
      });
      const failed = () =>
        useAppStore
          .getState()
          .setNotice("Draft could not be saved to disk. Reopen this thread to recover your edits.");
      void window.api.drafts
        .save(
          emailId ?? email.id,
          body,
          mode ?? undefined,
          content.to,
          content.cc,
          content.bcc,
          rich,
        )
        .then((r: IpcResponse<void>) => {
          if (!r.success) failed();
        })
        .catch(failed);
    }
    inlineReplyContentRef.current = null;
  }, [updateEmail, untouchedSuggestion]);

  // Track whether auto-open has fired for the current thread visit
  const autoOpenedThreadRef = useRef<string | null>(null);

  // Reset scroll and inline reply state when switching threads.
  // Expansion is handled synchronously during render (above) to avoid flicker.
  // This layout effect handles scroll position and reply state cleanup.
  useLayoutEffect(() => {
    // Clear stale focus from previous thread immediately
    setFocusedThreadEmailId(null);
    // Cancel any pending post-send scroll from the previous thread
    if (postSendScrollTimeoutRef.current) {
      clearTimeout(postSendScrollTimeoutRef.current);
      postSendScrollTimeoutRef.current = null;
    }
    if (!threadEmails.length) return;

    // Reset scroll position before paint so the previous thread's scroll offset
    // doesn't briefly show content at the wrong position.
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }

    // Set scroll target to the expanded email (same logic as the render-phase expansion above).
    const firstUnreadIdx = threadEmails.findIndex((e) => e.labelIds?.includes("UNREAD"));
    const isContiguousUnreadToEnd =
      firstUnreadIdx !== -1 &&
      threadEmails.slice(firstUnreadIdx).every((e) => e.labelIds?.includes("UNREAD"));
    const target = isContiguousUnreadToEnd
      ? threadEmails[firstUnreadIdx]
      : threadEmails[threadEmails.length - 1];
    setFocusedThreadEmailId(target.id);
    pendingScrollTargetRef.current = target.id;

    // Clear inline reply and errors when switching threads
    setInlineReplyInfo(null);
    setInlineComposeMode(null);
    setInlineReplyToEmailId(null);
    setRestoredDraft(null);
    setInlineReplyOpen(false);
    // Allow auto-open to fire again when returning to this thread
    autoOpenedThreadRef.current = null;
  }, [latestEmail?.threadId, setInlineReplyOpen]);

  // Precompute sanitized HTML for the next few threads so archive-and-advance
  // is instant. Uses requestIdleCallback to avoid blocking the current render.
  useEffect(() => {
    if (!selectedThreadId || currentThreads.length === 0) return;

    const currentIndex = currentThreads.findIndex((t) => t.threadId === selectedThreadId);
    if (currentIndex === -1) return;

    const isDark = useAppStore.getState().resolvedTheme === "dark";
    const cancels: Array<() => void> = [];

    for (let i = 1; i <= 3; i++) {
      const nextThread = currentThreads[currentIndex + i];
      if (!nextThread) break;

      const targetEmail = nextThread.latestEmail;
      const strippedBody = targetEmail.body ? stripLargeDataUris(targetEmail.body, !isDark) : "";
      const isRich = isHtmlContent(strippedBody) && hasRichBackground(strippedBody);
      const useLightMode = !isDark || isRich;

      cancels.push(emailBodyCache.precompute(targetEmail.id, strippedBody, useLightMode));
    }

    return () => {
      cancels.forEach((fn) => fn());
    };
    // Only re-run when the selected thread changes, not on every currentThreads
    // recalculation. currentThreads is intentionally omitted: if the list changes
    // without a thread switch (e.g. new email arrives), the worst case is a cache
    // miss on the next advance — the correct HTML is computed synchronously then.
  }, [selectedThreadId]);

  // Save draft when leaving a thread (thread switch or unmount/deselect)
  useEffect(() => {
    return () => {
      savePendingDraft();
    };
  }, [latestEmail?.threadId, savePendingDraft]);

  // Auto-open the inline reply editor when the selected thread has a draft.
  // This makes viewing a draft feel identical to having composed it yourself —
  // no intermediate preview, just the editor pre-filled with draft content.
  // Uses a ref to ensure we only auto-open once per thread visit (so closing
  // the editor manually doesn't cause it to re-open).
  useEffect(() => {
    if (!draftEmail?.draft?.body || !replyTargetEmailId) return;
    // Don't auto-open without a valid thread context — avoids render loops
    // when selectedEmailId is set but selectedThreadId hasn't been set yet.
    if (!selectedThreadId) return;
    // Don't re-open if already auto-opened for this thread
    if (autoOpenedThreadRef.current === draftEmail.threadId) return;
    // Don't re-open if the editor is already active for this thread
    if (inlineReplyInfo || composeState?.isOpen) return;
    autoOpenedThreadRef.current = draftEmail.threadId ?? null;
    const bodyHtml = draftEmail.draft.rich?.bodyHtml ?? draftBodyToHtml(draftEmail.draft.body);
    // Restore the compose mode that was active when the draft was saved
    const mode = draftEmail.draft.composeMode ?? "reply-all";
    openCompose(mode, draftEmail.id, {
      ...draftEmail.draft.rich,
      bodyHtml,
      bodyText: draftEmail.draft.body,
      to: draftEmail.draft.rich?.to ?? draftEmail.draft.to,
      cc: draftEmail.draft.rich?.cc ?? draftEmail.draft.cc,
      bcc: draftEmail.draft.rich?.bcc ?? draftEmail.draft.bcc,
      skipAutoFocus: true,
    });
  }, [
    draftEmail?.threadId,
    draftEmail?.draft?.body,
    replyTargetEmailId,
    inlineReplyInfo,
    composeState?.isOpen,
    openCompose,
    selectedThreadId,
  ]);

  // Scroll to the target email before the browser paints.
  // Runs after the expansion layout effect triggers a sync re-render with the expanded content in the DOM.
  useLayoutEffect(() => {
    const targetId = pendingScrollTargetRef.current;
    if (!targetId) return;
    if (!expandedMessagesRef.current.has(targetId)) return; // wait for expansion re-render

    pendingScrollTargetRef.current = null;
    const container = scrollContainerRef.current;
    const el = container?.querySelector(`[data-email-id="${targetId}"]`);
    if (el && container) {
      el.scrollIntoView({ behavior: "instant", block: "start" });
      // Record anchor so we can preserve position when the full thread loads
      const elRect = el.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      scrollAnchorRef.current = {
        emailId: targetId,
        scrollOffset: elRect.top - containerRect.top + container.scrollTop,
      };
    }
  }, [latestEmail?.threadId]);

  // Preserve scroll position when threadEmails changes (e.g. fullThreadEmails loads and inserts
  // new messages above the email being read). Adjusts scrollTop so the anchored email doesn't move.
  useLayoutEffect(() => {
    const anchor = scrollAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container) return;

    const el = container.querySelector(`[data-email-id="${anchor.emailId}"]`);
    if (!el) return;

    const elRect = el.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const currentOffset = elRect.top - containerRect.top + container.scrollTop;
    const diff = currentOffset - anchor.scrollOffset;
    if (diff !== 0) {
      container.scrollTop += diff;
    }
    scrollAnchorRef.current = { emailId: anchor.emailId, scrollOffset: currentOffset };
  }, [threadEmails]);

  // Handle inline reply/forward in full view mode.
  // Computes reply info locally from the email data already in the store so the
  // reply pane opens instantly. The Gmail Message-ID/References headers (needed
  // for proper email threading) are fetched asynchronously and patched in before
  // send time — they don't affect the visible UI.
  const composeRequestIdRef = useRef(0);
  useEffect(() => {
    if (
      isFullView &&
      composeState?.isOpen &&
      composeState.replyToEmailId &&
      threadAccountId &&
      selectedThreadId
    ) {
      const mode = composeState.mode;
      if (mode === "reply" || mode === "reply-all" || mode === "forward") {
        const requestId = ++composeRequestIdRef.current;
        // Read fresh values from the store snapshot rather than closures so they
        // don't need to be in the dependency array (this effect is event-driven
        // by composeState, not reactive to email/account changes).
        const storeState = useAppStore.getState();
        const storeEmails = storeState.emails;
        const acct = storeState.accounts.find((a) => a.id === threadAccountId);
        const userEmail = acct?.email;
        const replyEmail = storeEmails.find((e) => e.id === composeState.replyToEmailId);

        if (inlineReplyInfo && !composeState.restoredDraft) {
          if (inlineComposeMode === mode && inlineReplyToEmailId === composeState.replyToEmailId) {
            closeCompose();
            document.querySelector<HTMLElement>(".ProseMirror")?.focus();
            return;
          }
          // Preserve edits while switching between Reply and Reply all. A forward
          // has different content and must never inherit the reply's addresses.
          const editing = inlineReplyContentRef.current;
          if (
            editing &&
            !untouchedSuggestion() &&
            (editing.bodyText.trim() ||
              editing.attachments?.length ||
              /<img\b/i.test(editing.bodyHtml))
          ) {
            if (
              mode === "forward" ||
              inlineComposeMode === "forward" ||
              inlineReplyToEmailId !== composeState.replyToEmailId
            ) {
              closeCompose();
              useAppStore
                .getState()
                .setNotice("Close this draft before composing a different message.");
              return;
            }
          }
        }
        // Capture restored draft before closeCompose clears composeState.
        // If no explicit restoredDraft, check if the email already has a saved draft to restore.
        let restored = composeState.restoredDraft ?? null;
        if (!restored && replyEmail?.draft?.body) {
          restored = {
            bodyHtml: replyEmail.draft.rich?.bodyHtml ?? draftBodyToHtml(replyEmail.draft.body),
            bodyText: replyEmail.draft.body,
            to: replyEmail.draft.to,
            cc: replyEmail.draft.cc,
            bcc: replyEmail.draft.bcc,
            ...replyEmail.draft.rich,
          };
        }
        // An explicit reply-to-sender must never inherit a reply-all CC list.
        if (restored && !composeState.restoredDraft && mode === "reply") {
          restored = { ...restored, to: undefined, cc: [], bcc: [] };
        }
        if (
          !composeState.restoredDraft &&
          mode === "forward" &&
          replyEmail?.draft?.composeMode !== "forward"
        )
          restored = null;
        const editing = inlineReplyContentRef.current;
        if (
          !composeState.restoredDraft &&
          inlineReplyInfo &&
          editing &&
          inlineReplyToEmailId === composeState.replyToEmailId &&
          mode !== "forward" &&
          inlineComposeMode !== "forward"
        ) {
          restored = {
            bodyHtml: editing.bodyHtml,
            bodyText: editing.bodyText,
            attachments: editing.attachments,
            from: editing.from,
          };
        }
        initialReply.current = restored;
        initialRecipients.current = {};
        replyOwner.current = replyEmail;
        setRestoredDraft(restored);
        setInlineComposeMode(mode);
        setInlineReplyToEmailId(composeState.replyToEmailId);

        // Compute reply info locally from the email already in the store —
        // no IPC round-trip needed. The reply pane opens instantly.
        if (replyEmail && replyEmail.body) {
          const localReplyInfo = computeLocalReplyInfo(replyEmail, mode, userEmail);
          setInlineReplyInfo(localReplyInfo);
          setInlineReplyOpen(true);
          setIsLoadingReplyInfo(false);
          closeCompose();

          // Fetch proper Message-ID/References headers in the background.
          // These only matter at send time for Gmail threading — the UI is
          // already fully interactive without them.
          window.api.compose
            .getReplyInfo(composeState.replyToEmailId, mode, threadAccountId)
            .then((response: IpcResponse<ReplyInfo | null>) => {
              if (requestId !== composeRequestIdRef.current) return;
              if (response.success && response.data) {
                setInlineReplyInfo((prev) =>
                  prev
                    ? {
                        ...prev,
                        inReplyTo: response.data!.inReplyTo,
                        references: response.data!.references,
                      }
                    : prev,
                );
              }
            })
            .catch(() => {
              // Non-critical — the email ID fallback for inReplyTo/references
              // still works for threading, just less reliably.
            });
        } else {
          // Email not in store (edge case: search result or archived email).
          // Fall back to the IPC call.
          setIsLoadingReplyInfo(true);
          window.api.compose
            .getReplyInfo(composeState.replyToEmailId, mode, threadAccountId)
            .then((response: IpcResponse<ReplyInfo | null>) => {
              if (requestId !== composeRequestIdRef.current) return;
              if (!response.success || !response.data) {
                setInlineComposeMode(null);
                setInlineReplyToEmailId(null);
                return;
              }
              setInlineReplyInfo(response.data);
              setInlineReplyOpen(true);
            })
            .finally(() => {
              if (requestId !== composeRequestIdRef.current) return;
              setIsLoadingReplyInfo(false);
              closeCompose();
            });
        }
      }
    }
  }, [
    isFullView,
    composeState,
    threadAccountId,
    closeCompose,
    setInlineReplyOpen,
    selectedThreadId,
  ]);

  // Safety net: if we're in full view with no valid email and no compose open,
  // fall back to split view so the email list becomes visible. This catches edge
  // cases like background sync removing the viewed email, or race conditions
  // between archive/trash and viewMode updates. Deferred via rAF to avoid
  // false positives from transient state during multi-step store updates
  // (e.g. undo-send calls removeEmails + setViewMode + openCompose separately).
  const composeIsOpen = composeState?.isOpen ?? false;
  useEffect(() => {
    if (isFullView && !selectedEmail && !composeIsOpen) {
      const id = requestAnimationFrame(() => {
        // Don't reset while a DB fallback fetch is in progress — the email
        // may not be in the store yet but will arrive shortly (e.g. navigating
        // to a search result or archived email).
        if (isFetchingFallbackEmailRef.current) return;
        const s = useAppStore.getState();
        if (s.viewMode === "full" && !s.composeState?.isOpen) {
          // Check both: selectedEmailId is null, OR the email no longer
          // exists in the store. The latter catches cases where an email was
          // removed (by sync, setEmails, removeEmails, etc.) but
          // selectedEmailId wasn't cleared.
          const emailGone = !s.selectedEmailId || !s.emails.some((e) => e.id === s.selectedEmailId);
          if (emailGone) {
            useAppStore.setState({
              viewMode: "split",
              selectedEmailId: null,
              selectedThreadId: null,
            });
          }
        }
      });
      return () => cancelAnimationFrame(id);
    }
  }, [isFullView, selectedEmail, composeIsOpen]);

  const handleInlineReplySent = (sentInfo: SentMessageInfo) => {
    // Add the sent email to the store optimistically.
    // Always use the current thread's threadId so forwards appear in the
    // thread view alongside the original email, just like replies do.
    if (threadAccountId && currentUserEmail) {
      const sentEmail: DashboardEmail = {
        id: sentInfo.id,
        threadId: selectedEmail?.threadId ?? sentInfo.threadId,
        accountId: threadAccountId,
        from: currentUserEmail,
        to: sentInfo.to.join(", "),
        cc: sentInfo.cc?.join(", "),
        bcc: sentInfo.bcc?.join(", "),
        subject: sentInfo.subject,
        snippet: sentInfo.snippet,
        body: sentInfo.body,
        date: new Date().toISOString(),
        isUnread: false,
        labelIds: ["SENT"],
        ...(sentInfo.attachments?.length ? { attachments: sentInfo.attachments } : {}),
      };
      addEmails([sentEmail]);
      // Keep this thread in its current position for a grace period so the user
      // can naturally move to the next email without the list jumping.
      addRecentlyRepliedThread(sentEmail.threadId);

      // Focus, expand, and scroll to the just-sent email so the user sees it immediately
      expandedMessagesRef.current = new Set([...expandedMessagesRef.current, sentInfo.id]);
      setExpandedVersion((v) => v + 1);
      setFocusedThreadEmailId(sentInfo.id);
      // Scroll after React commits the re-render with the new email in the DOM.
      // We can't use pendingScrollTargetRef here because the scroll useLayoutEffect's
      // dependency (latestEmail?.threadId) doesn't change within the same thread.
      const scrollToId = sentInfo.id;
      if (postSendScrollTimeoutRef.current) clearTimeout(postSendScrollTimeoutRef.current);
      postSendScrollTimeoutRef.current = setTimeout(() => {
        postSendScrollTimeoutRef.current = null;
        const el = scrollContainerRef.current?.querySelector(`[data-email-id="${scrollToId}"]`);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }, 0);
    }

    // A forward must not clear an unrelated reply waiting in the same thread.
    if (
      draftEmail &&
      (inlineComposeMode !== "forward" || draftEmail.draft?.composeMode === "forward")
    ) {
      updateEmail(draftEmail.id, { draft: undefined });
    }

    inlineReplyContentRef.current = null;
    setInlineReplyInfo(null);
    setInlineComposeMode(null);
    setInlineReplyToEmailId(null);
    setRestoredDraft(null);
    setInlineReplyOpen(false);
    if (sentInfo.archive) actOnThread("advance", currentThreads);
  };

  const handleInlineReplyCancel = useCallback(() => {
    savePendingDraft();
    setInlineReplyInfo(null);
    setInlineComposeMode(null);
    setInlineReplyToEmailId(null);
    setRestoredDraft(null);
    setInlineReplyOpen(false);
  }, [savePendingDraft, setInlineReplyOpen]);

  // React to external close of inline reply (e.g. keyboard shortcut sets isInlineReplyOpen to false)
  useEffect(() => {
    if (!isInlineReplyOpen && inlineReplyInfo) {
      handleInlineReplyCancel();
    }
  }, [isInlineReplyOpen, inlineReplyInfo, handleInlineReplyCancel]);

  const handleDiscardDraft = useCallback(() => {
    if (draftEmail) {
      updateEmail(draftEmail.id, { draft: undefined });
      window.api.drafts.save(draftEmail.id, "");
    }
    // Clear inline reply content ref so cancel handler won't re-save the draft
    inlineReplyContentRef.current = null;
    // Close the inline reply if it's open
    setInlineReplyInfo(null);
    setInlineComposeMode(null);
    setInlineReplyToEmailId(null);
    setRestoredDraft(null);
    setInlineReplyOpen(false);
  }, [draftEmail, updateEmail, setInlineReplyOpen]);

  const handleNewEmailSent = () => {
    // If this was a local draft, remove it now that it's been sent
    const localDraftId = composeState?.restoredDraft?.localDraftId;
    if (localDraftId) {
      removeLocalDraft(localDraftId);
      window.api.compose.deleteLocalDraft(localDraftId);
    }
    closeCompose();
    setViewMode("split");
  };

  const handleNewEmailCancel = async (formState: ComposeFormState, accountId: string) => {
    const { to, cc, bcc, subject, bodyHtml, bodyText, attachments } = formState;
    const existingId = composeState?.restoredDraft?.localDraftId;
    if (
      to.length ||
      cc.length ||
      bcc.length ||
      subject.trim() ||
      bodyText.trim() ||
      attachments?.length ||
      /<img\b/i.test(bodyHtml)
    ) {
      try {
        const data = {
          ...formState,
          accountId,
          prepared: composeState?.restoredDraft?.delivery?.prepared,
        };
        const response: IpcResponse<LocalDraft> = await (existingId
          ? window.api.compose.updateLocalDraft(existingId, data)
          : window.api.compose.saveLocalDraft({ ...data, isReply: false, isForward: false }));
        if (!response.success || !response.data) throw Error("Could not save draft");
        if (existingId) useAppStore.getState().updateLocalDraft(existingId, response.data);
        else addLocalDraft(response.data);
      } catch {
        useAppStore
          .getState()
          .setNotice("Could not save draft. Check your attachments and try again.");
        return;
      }
    }
    closeCompose();
    setViewMode("split");
  };

  const handleNewEmailDiscard = () => {
    const localDraftId = composeState?.restoredDraft?.localDraftId;
    if (localDraftId) {
      removeLocalDraft(localDraftId);
      window.api.compose.deleteLocalDraft(localDraftId);
    }
    closeCompose();
    setViewMode("split");
  };

  // Show new email compose view when in "new" compose mode
  if (composeState?.isOpen && composeState.mode === "new" && newComposeAccountId) {
    return (
      <NewEmailCompose
        accountId={newComposeAccountId}
        onSend={handleNewEmailSent}
        onCancel={handleNewEmailCancel}
        onDiscard={handleNewEmailDiscard}
        initialDraft={composeState.restoredDraft}
      />
    );
  }

  if (!selectedEmail || !latestEmail) {
    return (
      <div className="flex-1 flex items-center justify-center bg-gray-50 dark:bg-gray-800/50">
        <p className="text-gray-400 dark:text-gray-500">Select an email to view</p>
      </div>
    );
  }

  const toggleMessage = (emailId: string) => {
    const set = expandedMessagesRef.current;
    const wasExpanded = set.has(emailId);
    const newSet = new Set(set);
    if (newSet.has(emailId)) {
      newSet.delete(emailId);
    } else {
      newSet.add(emailId);
    }
    expandedMessagesRef.current = newSet;
    setExpandedVersion((v) => v + 1);
    if (!wasExpanded) {
      setFocusedThreadEmailId(emailId);
    } else if (focusedThreadEmailId === emailId) {
      setFocusedThreadEmailId(null);
    }
  };

  // Decode HTML entities (Gmail API returns subjects with entities like &#39;)
  const decodeHtmlEntities = (text: string): string => {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = text;
    return textarea.value;
  };
  const oldestEmail = threadEmails[0] || latestEmail;
  // Strip Re: if the oldest email is a reply (has inReplyTo, or subject starts
  // with Re: for pre-backfill data). Fwd: is never stripped — a forward IS
  // the original from the recipient's perspective.
  const cleanSubject = decodeHtmlEntities(
    oldestEmail.inReplyTo || /^Re:\s/i.test(oldestEmail.subject)
      ? oldestEmail.subject.replace(/^(Re:\s*)+/i, "")
      : oldestEmail.subject,
  );

  const handleBackToSplit = () => {
    useAppStore.setState({
      viewMode: "split",
      selectedEmailId: null,
      selectedThreadId: null,
      focusedThreadEmailId: null,
    });
  };

  const isStarred = threadEmails.some((e) => e.labelIds?.includes("STARRED"));

  const handleArchive = () => {
    if (!threadAccountId || !selectedThreadId) return;
    const emailIds = threadEmails.map((e) => e.id);

    // Find next thread before removing
    const currentIndex = currentThreads.findIndex((t) => t.threadId === selectedThreadId);
    const remainingThreads = currentThreads.filter((t) => t.threadId !== selectedThreadId);

    // Atomically remove from UI and advance to next thread in one render
    if (remainingThreads.length > 0) {
      const nextIndex = Math.min(Math.max(currentIndex, 0), remainingThreads.length - 1);
      const nextThread = remainingThreads[nextIndex];
      if (nextThread) markThreadAsRead(nextThread.threadId);
      removeEmailsAndAdvance(
        emailIds,
        nextThread?.threadId ?? null,
        nextThread?.latestEmail.id ?? null,
      );
    } else {
      removeEmailsAndAdvance(emailIds, null, null);
      if (isFullView) setViewMode("split");
    }

    // Queue the action with undo support (actual IPC call happens after delay)
    addUndoAction({
      id: `archive-${selectedThreadId}-${Date.now()}`,
      type: "archive",
      threadCount: 1,
      accountId: threadAccountId,
      emails: [...threadEmails],
      scheduledAt: Date.now(),
      delayMs: 5000,
    });
  };

  const handleTrash = () => {
    if (!threadAccountId || !selectedThreadId) return;
    const emailIds = threadEmails.map((e) => e.id);

    // Find next thread before removing (same auto-advance as archive)
    const currentIndex = currentThreads.findIndex((t) => t.threadId === selectedThreadId);
    const remainingThreads = currentThreads.filter((t) => t.threadId !== selectedThreadId);

    // Atomically remove from UI and advance to next thread in one render
    if (remainingThreads.length > 0) {
      const nextIndex = Math.min(Math.max(currentIndex, 0), remainingThreads.length - 1);
      const nextThread = remainingThreads[nextIndex];
      if (nextThread) markThreadAsRead(nextThread.threadId);
      removeEmailsAndAdvance(
        emailIds,
        nextThread?.threadId ?? null,
        nextThread?.latestEmail.id ?? null,
      );
    } else {
      removeEmailsAndAdvance(emailIds, null, null);
      if (isFullView) setViewMode("split");
    }

    // Queue the action with undo support
    addUndoAction({
      id: `trash-${selectedThreadId}-${Date.now()}`,
      type: "trash",
      threadCount: 1,
      accountId: threadAccountId,
      emails: [...threadEmails],
      scheduledAt: Date.now(),
      delayMs: 5000,
    });
  };

  const handleMarkUnread = () => {
    if (!threadAccountId || !latestEmail) return;
    const currentLabels = latestEmail.labelIds || ["INBOX"];

    // Optimistic update + undo — only if email was actually modified
    if (!currentLabels.includes("UNREAD")) {
      const previousLabels: Record<string, string[]> = { [latestEmail.id]: [...currentLabels] };
      updateEmail(latestEmail.id, { labelIds: [...currentLabels, "UNREAD"] });
      addUndoAction({
        id: `mark-unread-${selectedThreadId}-${Date.now()}`,
        type: "mark-unread",
        threadCount: 1,
        accountId: threadAccountId,
        emails: [latestEmail],
        scheduledAt: Date.now(),
        delayMs: 5000,
        previousLabels,
      });
    }
    setSelectedEmailId(null);
    if (isFullView) setViewMode("split");
  };

  const handleToggleStar = () => {
    if (!threadAccountId || !latestEmail) return;
    const newStarred = !isStarred;
    const changedEmails: typeof threadEmails = [];
    const previousLabels: Record<string, string[]> = {};

    if (newStarred) {
      // Star the latest email
      const currentLabels = latestEmail.labelIds || ["INBOX"];
      if (!currentLabels.includes("STARRED")) {
        previousLabels[latestEmail.id] = [...currentLabels];
        updateEmail(latestEmail.id, { labelIds: [...currentLabels, "STARRED"] });
        changedEmails.push(latestEmail);
      }
    } else {
      // Unstar all starred emails in the thread
      const starredEmails = threadEmails.filter((e) => e.labelIds?.includes("STARRED"));
      for (const email of starredEmails) {
        const currentLabels = email.labelIds || [];
        previousLabels[email.id] = [...currentLabels];
        const newLabels = currentLabels.filter((l: string) => l !== "STARRED");
        updateEmail(email.id, { labelIds: newLabels });
        changedEmails.push(email);
      }
    }

    if (changedEmails.length > 0) {
      addUndoAction({
        id: `${newStarred ? "star" : "unstar"}-${selectedThreadId}-${Date.now()}`,
        type: newStarred ? "star" : "unstar",
        threadCount: 1,
        accountId: threadAccountId,
        emails: changedEmails,
        scheduledAt: Date.now(),
        delayMs: 5000,
        previousLabels,
      });
    }
  };

  return (
    <div className="flex-1 flex flex-col bg-white dark:bg-gray-800 overflow-hidden">
      {/* Back button for full view */}
      {isFullView && (
        <div className="h-10 px-4 bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 flex items-center flex-shrink-0">
          <button
            onClick={handleBackToSplit}
            className="flex items-center gap-1 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300 transition-colors text-sm"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 19l-7-7 7-7"
              />
            </svg>
            Back
          </button>
        </div>
      )}

      {/* Single scroll container for entire thread */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
        {/* Thread header */}
        <div className="px-6 pt-6 pb-4 border-b border-gray-100 dark:border-gray-700/50">
          <div className="flex items-start justify-between">
            <div className="flex-1 min-w-0">
              <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100 leading-tight">
                {cleanSubject}
              </h1>
              {threadEmails.length > 1 && (
                <p className="text-sm text-gray-400 dark:text-gray-500 mt-1">
                  {threadEmails.length} messages
                </p>
              )}
            </div>
            <div className="flex items-center ml-4 flex-shrink-0">
              <div className="flex items-center">
                <button
                  onClick={handleArchive}
                  className="p-1.5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                  title="Archive"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M5 8h14M5 8a2 2 0 01-2-2V4a2 2 0 012-2h14a2 2 0 012 2v2a2 2 0 01-2 2M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"
                    />
                  </svg>
                </button>
                <button
                  onClick={handleTrash}
                  className="p-1.5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                  title="Delete"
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
                <button
                  onClick={handleMarkUnread}
                  className="p-1.5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                  title="Mark as unread"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M21.75 6.75v10.5a2.25 2.25 0 01-2.25 2.25h-15a2.25 2.25 0 01-2.25-2.25V6.75m19.5 0A2.25 2.25 0 0019.5 4.5h-15a2.25 2.25 0 00-2.25 2.25m19.5 0v.243a2.25 2.25 0 01-1.07 1.916l-7.5 4.615a2.25 2.25 0 01-2.36 0L3.32 8.91a2.25 2.25 0 01-1.07-1.916V6.75"
                    />
                  </svg>
                </button>
                <button
                  onClick={handleToggleStar}
                  className={`p-1.5 rounded transition-colors hover:bg-gray-100 dark:hover:bg-gray-700 ${
                    isStarred
                      ? "text-yellow-400 hover:text-yellow-500"
                      : "text-gray-400 dark:text-gray-500 hover:text-yellow-400"
                  }`}
                  title={isStarred ? "Unstar" : "Star"}
                >
                  <svg
                    className="w-4 h-4"
                    fill={isStarred ? "currentColor" : "none"}
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.563.563 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z"
                    />
                  </svg>
                </button>
                {/* Snooze button */}
                <button
                  onClick={() => setShowSnoozeMenu(!showSnoozeMenu)}
                  className={`p-1.5 rounded transition-colors ${
                    snoozedThreads.has(latestEmail.threadId)
                      ? "text-amber-500 dark:text-amber-400 hover:text-amber-600 dark:hover:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                      : "text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700"
                  }`}
                  title={snoozedThreads.has(latestEmail.threadId) ? "Snoozed" : "Snooze (h)"}
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                    />
                  </svg>
                </button>
              </div>
              <div className="w-px h-4 bg-gray-200 dark:bg-gray-600 mx-1" />
              <div className="flex items-center">
                <button
                  onClick={() =>
                    openCompose(
                      "reply-all",
                      focusedThreadEmailId ?? replyTargetEmailId ?? latestEmail.id,
                    )
                  }
                  className="p-1.5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                  title="Reply All"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M7 17l-5-5 5-5M12 17l-5-5 5-5M22 18v-2a4 4 0 00-4-4H7"
                    />
                  </svg>
                </button>
                <button
                  onClick={() =>
                    openCompose(
                      "forward",
                      focusedThreadEmailId ?? replyTargetEmailId ?? latestEmail.id,
                    )
                  }
                  className="p-1.5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded transition-colors"
                  title="Forward"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M14 5l7 7m0 0l-7 7m7-7H3"
                    />
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Analysis section with Priority/Other override — uses latestReceivedEmail
             so the user's own sent reply doesn't override the thread's analysis */}
        {latestReceivedEmail?.analysis && (
          <AnalysisPrioritySection
            email={latestReceivedEmail}
            onAnalysisUpdated={(newNeedsReply) => {
              updateEmail(latestReceivedEmail.id, {
                analysis: {
                  ...latestReceivedEmail.analysis!,
                  needsReply: newNeedsReply,
                  reason: "Set by you",
                  classification: {
                    labels: [],
                    decidedBy: "user",
                    ...latestReceivedEmail.analysis?.classification,
                    replySource: "user",
                    shouldDraft: newNeedsReply,
                  },
                },
              });
            }}
          />
        )}
        {!threadSummary && summaryMode && summaryMode !== "off" && (
          <button
            className="self-start px-6 py-1 text-xs text-blue-600 dark:text-blue-400"
            disabled={loadingSummary}
            onClick={() => (explicit ? retrySummary() : requestSummary(latestEmail?.id))}
          >
            {loadingSummary
              ? "Summarizing…"
              : summaryError
                ? "Summary unavailable · Retry"
                : "Summarize thread"}
          </button>
        )}
        {/* One-line AI summary */}
        {threadSummary && (
          <div className="px-6 py-2 border-b border-gray-100 dark:border-gray-700/50 flex items-start gap-2 text-sm text-gray-600 dark:text-gray-300">
            <span className="text-purple-500 dark:text-purple-400 flex-shrink-0" aria-hidden>
              ✦
            </span>
            <span>{threadSummary}</span>
          </div>
        )}

        {/* "Remind me if no reply" banner */}
        {reminder && threadAccountId && (
          <div className="px-6 py-2.5 border-b border-amber-200 dark:border-amber-800/50 bg-amber-50 dark:bg-amber-900/20 flex items-center justify-between">
            <span className="text-sm text-amber-700 dark:text-amber-300">
              {reminder.firedAt
                ? `No reply yet: reminder set ${formatSnoozeTime(reminder.createdAt)}`
                : `Reminder if no reply by ${formatSnoozeTime(reminder.remindAt)}`}
            </span>
            <button
              onClick={() => window.api.reminders.cancel(threadAccountId, latestEmail.threadId)}
              className="text-xs text-amber-600 dark:text-amber-400 hover:text-amber-800 dark:hover:text-amber-200 font-medium"
            >
              {reminder.firedAt ? "Dismiss" : "Cancel reminder"}
            </button>
          </div>
        )}

        {/* Snooze banner */}
        {snoozedThreads.has(latestEmail.threadId) &&
          threadAccountId &&
          (() => {
            const snoozeInfo = snoozedThreads.get(latestEmail.threadId);
            return snoozeInfo ? (
              <div className="px-6 py-2.5 border-b border-amber-200 dark:border-amber-800/50 bg-amber-50 dark:bg-amber-900/20 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <svg
                    className="w-4 h-4 text-amber-500 dark:text-amber-400"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={1.5}
                      d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                    />
                  </svg>
                  <span className="text-sm text-amber-700 dark:text-amber-300">
                    Snoozed until {formatSnoozeTime(snoozeInfo.snoozeUntil)}
                  </span>
                </div>
                <button
                  onClick={async () => {
                    await window.api.snooze.unsnooze(latestEmail.threadId, threadAccountId);
                    removeSnoozedThread(latestEmail.threadId);
                  }}
                  className="text-xs text-amber-600 dark:text-amber-400 hover:text-amber-800 dark:hover:text-amber-200 font-medium"
                >
                  Unsnooze
                </button>
              </div>
            ) : null;
          })()}

        {/* Action buttons (Track Package, Unsubscribe) */}
        {(trackingNumbers.length > 0 || unsubscribeUrl) && (
          <div className="px-6 py-2.5 border-b border-gray-100 flex items-center gap-2 flex-wrap">
            {trackingNumbers.map((t, i) => (
              <button
                key={i}
                onClick={() => window.open(t.url, "_blank")}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 dark:bg-blue-950 dark:hover:bg-blue-900 dark:text-blue-300 rounded-full transition-colors"
                title={`Track ${t.carrier} package ${t.trackingNumber}`}
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4"
                  />
                </svg>
                Track {t.carrier} Package
              </button>
            ))}
            {unsubscribeUrl && (
              <button
                onClick={() => unsubscribeFromThread(threadEmails)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-200 rounded-full transition-colors"
                title="Unsubscribe from this mailing list (⌘U)"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2}
                    d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"
                  />
                </svg>
                Unsubscribe
              </button>
            )}
          </div>
        )}

        {/* Thread messages - single scroll, no nested scrolls */}
        <div className="px-6">
          {threadEmails.map((email) => (
            <div key={email.id} data-email-id={email.id}>
              <ThreadMessage
                email={email}
                isExpanded={expandedMessagesRef.current.has(email.id)}
                isFocused={focusedThreadEmailId === email.id}
                onToggle={() => toggleMessage(email.id)}
                onReply={() => openCompose("reply", email.id)}
                onReplyAll={() => openCompose("reply-all", email.id)}
                onForward={() => openCompose("forward", email.id)}
                currentUserEmail={currentUserEmail}
                accountId={threadAccountId ?? undefined}
                threadEmails={threadEmails}
                onPreviewAttachment={(attachment, data) =>
                  setPreviewAttachment({ attachment, data })
                }
              />
              {/* Loading indicator for inline reply — stays inside map for positioning */}
              {inlineReplyToEmailId === email.id && isLoadingReplyInfo && (
                <div className="py-4 text-sm text-gray-500 dark:text-gray-400">Loading...</div>
              )}
              {/* Inline reply/forward — rendered inside the map right below the email being replied to.
                  When undo-send replaces an optimistic email ID, UndoSendToast atomically updates
                  inlineReplyToEmailId in the store so this condition keeps matching. */}
              {inlineReplyToEmailId === email.id &&
                inlineReplyInfo &&
                threadAccountId &&
                currentUserEmail &&
                inlineComposeMode && (
                  <InlineReply
                    key={`${inlineComposeMode}-${inlineReplyToEmailId}`}
                    replyInfo={inlineReplyInfo}
                    accountId={threadAccountId}
                    accountEmail={currentUserEmail}
                    composeMode={inlineComposeMode}
                    replyToEmailId={inlineReplyToEmailId}
                    onScheduled={handleDiscardDraft}
                    onSend={handleInlineReplySent}
                    onCancel={handleInlineReplyCancel}
                    onContentChange={(content) => {
                      inlineReplyContentRef.current = {
                        ...inlineReplyContentRef.current,
                        ...content,
                        emailId: inlineReplyToEmailId,
                      };
                    }}
                    onToChange={(to) => {
                      initialRecipients.current.to ??= to;
                      if (inlineReplyContentRef.current) {
                        inlineReplyContentRef.current.to = to;
                      } else {
                        inlineReplyContentRef.current = { bodyHtml: "", bodyText: "", to };
                      }
                    }}
                    onCcChange={(cc) => {
                      initialRecipients.current.cc ??= cc;
                      if (inlineReplyContentRef.current) {
                        inlineReplyContentRef.current.cc = cc;
                      } else {
                        inlineReplyContentRef.current = { bodyHtml: "", bodyText: "", cc };
                      }
                    }}
                    onBccChange={(bcc) => {
                      initialRecipients.current.bcc ??= bcc;
                      if (inlineReplyContentRef.current) {
                        inlineReplyContentRef.current.bcc = bcc;
                      } else {
                        inlineReplyContentRef.current = { bodyHtml: "", bodyText: "", bcc };
                      }
                    }}
                    restoredDraft={restoredDraft}
                    draftEmailId={
                      draftEmail?.draft && draftEmail.draft.status !== "edited"
                        ? draftEmail.id
                        : undefined
                    }
                    watchedDraftEmailId={draftEmail?.id}
                    onDiscardDraft={handleDiscardDraft}
                    nameMap={nameMap}
                  />
                )}
            </div>
          ))}
        </div>
      </div>

      {/* Attachment preview modal */}
      {previewAttachment && (
        <AttachmentPreviewModal
          attachment={previewAttachment.attachment}
          data={previewAttachment.data}
          onClose={() => setPreviewAttachment(null)}
        />
      )}
    </div>
  );
}
