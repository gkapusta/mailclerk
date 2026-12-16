import type { Snapshot } from "./useDraftSession";
import { useRef, useState, useCallback, useEffect, useMemo } from "react";
import { useAppStore, type RestoredDraft } from "../store";
import { useSignature } from "./useSignature";
import { formatAlias } from "../utils/alias-formatting";
import type { ComposeAttachmentItem } from "../components/AttachmentList";
import type {
  ReplyInfo,
  SendMessageResult,
  IpcResponse,
  ContactSuggestion,
  SendAsAlias,
} from "../../shared/types";

/** Extract bare email from a potentially formatted "Name <email>" address. */
function extractBareEmail(addr: string): string {
  const match = addr.match(/<([^>]+)>$/);
  return match ? match[1] : addr;
}

/** Build a name map from an array of potentially formatted addresses. */
function buildNameMapFromAddresses(addresses: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const addr of addresses) {
    const match = addr.match(/^(.+?)\s*<([^>]+)>$/);
    if (match) {
      map.set(match[2].toLowerCase(), match[1].trim());
    }
  }
  return map;
}

// Shared send options shape (subset of the IPC API)
export interface ComposeSendOptions {
  accountId: string;
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: Array<{
    filename: string;
    mimeType: string;
    path?: string;
    content?: string;
    size: number;
  }>;
  /** Map of lowercase email → display name, used to format MIME addresses as "Name <email>" */
  recipientNames?: Record<string, string>;
  /** True when this is a forward, so reply-specific side effects are skipped */
  isForward?: boolean;
  /** "Remind me if no reply" time (ms) */
  remindAt?: number;
}

export interface UseComposeFormOptions {
  composeMode?: "reply" | "reply-all" | "forward";
  initialPending?: RestoredDraft["pendingRecipients"];
  restoredDelivery?: RestoredDraft["delivery"];
  accountId: string;
  initialTo?: string[];
  initialCc?: string[];
  initialBcc?: string[];
  initialSubject?: string;
  initialBodyHtml?: string;
  initialBodyText?: string;
  /** For replies/forwards: provides subject, threading headers, quoted body */
  replyInfo?: ReplyInfo | null;
  /** Whether this is a forward (strips threading headers from send) */
  isForward?: boolean;
  /** Original message for choosing a send-as identity. */
  replyToEmailId?: string;
  /** Source for auto-loading forwarded attachments */
  forwardAttachmentSource?: Snapshot["pendingForward"];
}

export function useComposeForm({
  accountId,
  initialTo = [],
  initialCc = [],
  initialBcc = [],
  initialSubject = "",
  initialBodyHtml = "",
  initialBodyText = "",
  replyInfo,
  isForward = false,
  replyToEmailId,
  forwardAttachmentSource,
  initialPending,
  composeMode,
  restoredDelivery,
}: UseComposeFormOptions) {
  // --- Address state ---
  // initialTo may contain formatted addresses ("Name <email>") from draft
  // restoration. Extract bare emails for form state and display names for nameMap.
  const [to, setTo] = useState<string[]>(() => initialTo.map(extractBareEmail));
  const [cc, setCc] = useState<string[]>(() => initialCc.map(extractBareEmail));
  const [bcc, setBcc] = useState<string[]>(() => initialBcc.map(extractBareEmail));
  const [pendingRecipients, setPending] = useState(initialPending);
  const onPending = useCallback((field: string, value: string) => {
    setPending((old) =>
      (old?.[field as "to" | "cc" | "bcc"] ?? "") === value ? old : { ...old, [field]: value },
    );
  }, []);
  const [showCcBcc, setShowCcBcc] = useState(
    !!initialPending?.cc || !!initialPending?.bcc || initialCc.length > 0 || initialBcc.length > 0,
  );

  // Reset addresses before rendering any children or checkpointing a changed mode.
  const [previousMode, setPreviousMode] = useState(composeMode);
  if (previousMode !== composeMode && replyInfo) {
    setPreviousMode(composeMode);
    setTo(replyInfo.to.map(extractBareEmail));
    const copied = composeMode === "reply-all" ? replyInfo.cc.map(extractBareEmail) : [];
    setCc(copied);
    setBcc([]);
    setPending(undefined);
    setShowCcBcc(copied.length > 0);
  }

  // Auto-expand CC/BCC if they get populated (e.g., async draft restoration)
  useEffect(() => {
    if ((cc.length > 0 || bcc.length > 0) && !showCcBcc) {
      setShowCcBcc(true);
    }
  }, [cc.length, bcc.length]); // intentionally omit showCcBcc to avoid re-triggering after manual toggle

  // --- Content state ---
  // For replies, subject comes from replyInfo and is not editable.
  // For new compose, subject is mutable via setSubject.
  const [subject, setSubject] = useState(replyInfo?.subject ?? initialSubject);
  const [bodyHtml, setBodyHtml] = useState(initialBodyHtml);
  const [bodyText, setBodyText] = useState(initialBodyText);

  // --- Name mapping (email → display name from autocomplete selections) ---
  // Pre-populate from formatted addresses in initialTo/initialCc/initialBcc
  const [nameMap, setNameMap] = useState(
    () =>
      new Map([
        ...Object.entries(restoredDelivery?.recipientNames ?? {}),
        ...buildNameMapFromAddresses([...initialTo, ...initialCc, ...initialBcc]),
      ]),
  );
  const handleSuggestionSelected = useCallback((suggestion: ContactSuggestion) => {
    if (suggestion.name) {
      setNameMap((prev) => new Map(prev).set(suggestion.email.toLowerCase(), suggestion.name));
    }
  }, []);

  // --- Send-as aliases ---
  const [sendAsAliases, setSendAsAliases] = useState<SendAsAlias[]>([]);
  // Tracks the user's explicit selection; undefined means "use derived default"
  const [fromOverride, setFromOverride] = useState<string | undefined>(undefined);

  // Account display name acts as the fallback for aliases without their own
  // (common for Workspace primaries, where the name lives on the OAuth profile).
  // Subscribed so derivedFrom and FromSelector dropdown labels stay current.
  const accountDisplayName = useAppStore(
    (state) => state.accounts.find((a) => a.id === accountId)?.displayName,
  );

  // Fetch aliases on mount (and when account changes)
  useEffect(() => {
    setFromOverride(restoredDelivery?.accountId === accountId ? restoredDelivery.from : undefined);
    setSendAsAliases([]);
    let cancelled = false;

    if (typeof window.api.compose.getSendAsAliases !== "function") return;

    (window.api.compose.getSendAsAliases(accountId) as Promise<IpcResponse<SendAsAlias[]>>)
      .then((result) => {
        if (cancelled) return;
        if (result.success && result.data.length > 0) {
          setSendAsAliases(result.data);
        }
      })
      .catch(() => {
        // Silently fail — compose still works without aliases
      });
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  // Subscribe to the reply email reactively so derivedFrom updates if emails load async
  const replyEmail = useAppStore((s) =>
    replyToEmailId
      ? (s.emails.find((e) => e.id === replyToEmailId) ??
        s.sentEmails.find((e) => e.id === replyToEmailId))
      : undefined,
  );

  // Derive the default "from" address from aliases without storing in state.
  // Smart reply default: pick the alias that the original email was sent to.
  const derivedFrom = useMemo(() => {
    if (sendAsAliases.length === 0) return undefined;

    if (replyInfo) {
      const replyRecipients = [...(replyInfo.to || []), ...(replyInfo.cc || [])].map((addr) =>
        extractBareEmail(addr).toLowerCase(),
      );

      const originalRecipients = replyEmail
        ? [
            ...(replyEmail.to || "").split(",").map((s) => s.trim()),
            ...(replyEmail.cc || "").split(",").map((s) => s.trim()),
          ].map((addr) => extractBareEmail(addr).toLowerCase())
        : [];

      const allRecipients = [...replyRecipients, ...originalRecipients];
      const matchingAlias = sendAsAliases.find((a) =>
        allRecipients.includes(a.email.toLowerCase()),
      );
      if (matchingAlias) return formatAlias(matchingAlias, accountDisplayName);
    }

    const defaultAlias = sendAsAliases.find((a) => a.isDefault);
    if (defaultAlias) return formatAlias(defaultAlias, accountDisplayName);

    return formatAlias(sendAsAliases[0], accountDisplayName);
  }, [sendAsAliases, replyInfo, replyEmail, accountDisplayName]);

  // Effective "from": user's explicit pick wins, otherwise use derived default
  const from = fromOverride ?? derivedFrom;
  const setFrom = setFromOverride;

  // Reply-all only excludes the account's primary address, so replying from a
  // send-as alias would CC yourself. Strip the chosen From from CC; other
  // aliases stay since they may be intentional recipients.
  useEffect(() => {
    if (!from) return;
    const fromBare = extractBareEmail(from).toLowerCase();
    setCc((prev) => {
      const filtered = prev.filter((addr) => extractBareEmail(addr).toLowerCase() !== fromBare);
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [from]);

  // --- Send state ---
  const [isSending, setIsSending] = useState(false);
  const [isScheduling, setIsScheduling] = useState(false);
  const [remindAt, setRemindAt] = useState<number | null>(restoredDelivery?.remindAt ?? null);
  const [error, setError] = useState<string | null>(null);

  // --- Attachments ---
  const [composeAttachments, setComposeAttachments] = useState<ComposeAttachmentItem[]>(
    () =>
      restoredDelivery?.attachments?.map((file, i) => ({
        ...file,
        id: "restore-" + i,
        size: file.size ?? 0,
      })) ?? [],
  );
  const [pendingForward, setPendingForward] = useState(forwardAttachmentSource);
  const [forwardError, setForwardError] = useState(false);
  const confirmForward = !!pendingForward?.needsConfirmation;
  const loadingForwardAttachments = !!pendingForward && !confirmForward && !forwardError;

  useEffect(() => {
    if (!pendingForward || pendingForward.needsConfirmation || forwardError) return;
    let cancelled = false;
    window.api.attachments
      .getForForward(pendingForward.emailId, pendingForward.accountId)
      .then(
        (result: IpcResponse<Array<{ filename: string; mimeType: string; content: string }>>) => {
          if (cancelled) return;
          if (!result.success || !result.data || result.data.length !== pendingForward.count)
            throw Error("Forward failed");
          const forwarded = result.data.map((att, i) => ({
            id: `fwd-${i}-${att.filename}`,
            filename: att.filename,
            mimeType: att.mimeType,
            size: Math.ceil((att.content.length * 3) / 4),
            content: att.content,
          }));
          setComposeAttachments((prev) => [...forwarded, ...prev]);
          setPendingForward(null);
        },
      )
      .catch(() => {
        if (!cancelled) setForwardError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [pendingForward, forwardError]);

  const addLocalFiles = useCallback(
    (files: Array<{ filename: string; content: string; mimeType: string; size: number }>) => {
      if (files.length === 0) return;
      const newAttachments: ComposeAttachmentItem[] = files.map((f) => ({
        id: `local-${Date.now()}-${f.filename}`,
        filename: f.filename,
        mimeType: f.mimeType,
        size: f.size,
        content: f.content,
      }));
      setComposeAttachments((prev) => [...prev, ...newAttachments]);
    },
    [],
  );

  const handlePickFiles = useCallback(async () => {
    try {
      const result = await window.api.attachments.pickFiles();
      if (result.success) addLocalFiles(result.data);
      else setError(result.error);
    } catch {
      setError("Could not read the selected files.");
    }
  }, [addLocalFiles]);

  const handleDropFiles = useCallback(
    async (files: File[]) => {
      try {
        const result = await window.api.attachments.describeDroppedFiles(files);
        if (result.success) addLocalFiles(result.data);
        else setError(result.error);
      } catch {
        setError("Could not read the dropped files.");
      }
    },
    [addLocalFiles],
  );

  const handleRemoveAttachment = useCallback((id: string) => {
    setComposeAttachments((prev) => prev.filter((a) => a.id !== id));
  }, []);

  // --- Signature ---
  const { activeSignatureId, setActiveSignatureId, availableSignatures, signatureHtml } =
    useSignature(accountId);

  // --- Drag-and-drop between address fields ---
  const handleRecipientDrop = useCallback(
    (targetField: string, email: string, sourceField: string) => {
      const setters: Record<string, React.Dispatch<React.SetStateAction<string[]>>> = {
        to: setTo,
        cc: setCc,
        bcc: setBcc,
      };
      setters[sourceField]?.((prev) => prev.filter((e) => e !== email));
      setters[targetField]?.((prev) => {
        if (prev.some((e) => e.toLowerCase() === email.toLowerCase())) return prev;
        return [...prev, email];
      });
    },
    [],
  );

  const handleRecipientDragStart = useCallback(() => {
    setShowCcBcc(true);
  }, []);

  // --- @mention → add to Cc ---
  const handleMentionAddToCc = useCallback((email: string, name?: string) => {
    setCc((prev) => {
      if (prev.some((e) => e.toLowerCase() === email.toLowerCase())) return prev;
      return [...prev, email];
    });
    const trimmedName = name?.trim();
    if (trimmedName) {
      setNameMap((prev) => {
        const key = email.toLowerCase();
        if (prev.get(key) === trimmedName) return prev;
        return new Map(prev).set(key, trimmedName);
      });
    }
    setShowCcBcc(true);
  }, []);

  // --- Editor onChange ---
  const handleEditorChange = useCallback((html: string, text: string) => {
    setBodyHtml(html);
    setBodyText(text);
  }, []);

  // --- Build send options ---
  const buildSendOptions = useCallback((): ComposeSendOptions => {
    const bodyWithSignature =
      signatureHtml && !restoredDelivery?.prepared ? `${bodyHtml}${signatureHtml}` : bodyHtml;
    const fullBodyHtml =
      bodyWithSignature + (replyInfo?.quotedBody ?? restoredDelivery?.quotedBody ?? "");

    const sendAttachments =
      composeAttachments.length > 0
        ? composeAttachments.map((a) => ({
            filename: a.filename,
            mimeType: a.mimeType,
            path: a.path,
            content: a.content,
            size: a.size,
          }))
        : undefined;

    // Convert nameMap to a plain object for IPC serialization
    const recipientNames = nameMap.size > 0 ? Object.fromEntries(nameMap) : undefined;

    return {
      accountId,
      from,
      to,
      cc: cc.length > 0 ? cc : undefined,
      bcc: bcc.length > 0 ? bcc : undefined,
      subject,
      bodyHtml: fullBodyHtml,
      bodyText,
      threadId: replyInfo?.threadId ?? restoredDelivery?.threadId,
      inReplyTo: replyInfo?.inReplyTo ?? restoredDelivery?.inReplyTo,
      references: replyInfo?.references ?? restoredDelivery?.references,
      attachments: sendAttachments,
      recipientNames,
      isForward: isForward || restoredDelivery?.isForward || undefined,
      remindAt: remindAt ?? undefined,
    };
  }, [
    accountId,
    from,
    to,
    cc,
    bcc,
    subject,
    bodyHtml,
    bodyText,
    signatureHtml,
    restoredDelivery,
    replyInfo,
    isForward,
    composeAttachments,
    nameMap,
    remindAt,
  ]);

  // --- Send ---
  const submitting = useRef(false);
  const send = useCallback(
    async (archiveOnce = false) => {
      if (
        submitting.current ||
        pendingForward ||
        (!bodyText.trim() &&
          !subject.trim() &&
          !composeAttachments.length &&
          !/<img\b/i.test(bodyHtml)) ||
        (!to.length && !cc.length && !bcc.length)
      )
        return null;
      submitting.current = true;
      setIsSending(true);
      setError(null);
      try {
        const { undoSendDelaySeconds, addUndoSend, sendAndArchive } = useAppStore.getState();
        const delayMs = undoSendDelaySeconds * 1000;
        const sendOptions = {
          ...buildSendOptions(),
          delayMs,
          archiveThreadId:
            (archiveOnce || sendAndArchive || restoredDelivery?.archiveThreadId) &&
            !isForward &&
            !restoredDelivery?.isForward
              ? (replyInfo?.threadId ?? restoredDelivery?.threadId)
              : undefined,
        };
        const response: IpcResponse<SendMessageResult> = await window.api.compose.send(sendOptions);
        if (!response.success) {
          setError(response.error || "Could not queue message");
          return null;
        }
        const { id, dueAt } = response.data;
        if (delayMs > 0)
          addUndoSend({
            id,
            sendOptions,
            recipients: to.join(", "),
            scheduledAt: (dueAt ?? Date.now() + delayMs) - delayMs,
            delayMs,
          });
        return response;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not queue message");
        return null;
      } finally {
        submitting.current = false;
        setIsSending(false);
      }
    },
    [
      pendingForward,
      bodyText,
      subject,
      to,
      cc,
      bcc,
      bodyHtml,
      buildSendOptions,
      isForward,
      replyInfo,
      restoredDelivery,
    ],
  );

  // --- Schedule send ---
  const scheduleSend = useCallback(
    async (scheduledAt: number): Promise<boolean> => {
      const hasAnyRecipient = to.length > 0 || cc.length > 0 || bcc.length > 0;
      // Scheduling before forwarded attachments finish loading would drop them.
      if (
        submitting.current ||
        pendingForward ||
        isScheduling ||
        (!bodyText.trim() &&
          !subject.trim() &&
          !composeAttachments.length &&
          !/<img\b/i.test(bodyHtml)) ||
        !hasAnyRecipient
      )
        return false;

      submitting.current = true;
      setIsScheduling(true);
      setError(null);

      try {
        const sendOptions = buildSendOptions();
        const response = await window.api.scheduledSend.create({
          ...sendOptions,
          archiveThreadId:
            (useAppStore.getState().sendAndArchive || restoredDelivery?.archiveThreadId) &&
            !sendOptions.isForward
              ? sendOptions.threadId
              : undefined,
          scheduledAt,
        });

        if (response.success) {
          return true;
        } else {
          setError(response.error || "Failed to schedule");
          return false;
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to schedule");
        return false;
      } finally {
        submitting.current = false;
        setIsScheduling(false);
      }
    },
    [
      isForward,
      replyInfo,
      pendingForward,
      isScheduling,
      bodyText,
      subject,
      to,
      cc,
      bcc,
      buildSendOptions,
    ],
  );

  // --- Computed ---
  const hasAnyRecipient = to.length > 0 || cc.length > 0 || bcc.length > 0;
  const hasContent =
    !!bodyText.trim() ||
    !!subject.trim() ||
    composeAttachments.length > 0 ||
    /<img\b/i.test(bodyHtml);
  const canSend = hasAnyRecipient && hasContent && !pendingForward && !isScheduling;

  // --- Form state snapshot ---
  const getFormState = useCallback(
    (): Snapshot => ({
      accountId,
      prepared: restoredDelivery?.prepared,
      threadId: replyInfo?.threadId ?? restoredDelivery?.threadId,
      inReplyTo: replyInfo?.inReplyTo ?? restoredDelivery?.inReplyTo,
      references: replyInfo?.references ?? restoredDelivery?.references,
      isForward: isForward || !!restoredDelivery?.isForward,
      isReply:
        !!(replyInfo?.threadId ?? restoredDelivery?.threadId) &&
        !isForward &&
        !restoredDelivery?.isForward,
      archiveThreadId: restoredDelivery?.archiveThreadId,
      recipientNames: nameMap.size ? Object.fromEntries(nameMap) : undefined,
      remindAt: remindAt ?? undefined,
      quotedBody: replyInfo?.quotedBody ?? restoredDelivery?.quotedBody,
      pendingRecipients,
      attachments: composeAttachments,
      pendingForward,
      fromAddress: from,
      to,
      cc,
      bcc,
      subject,
      bodyHtml,
      bodyText,
    }),
    [
      to,
      cc,
      bcc,
      subject,
      bodyHtml,
      bodyText,
      composeAttachments,
      pendingForward,
      from,
      pendingRecipients,
      accountId,
      replyInfo,
      isForward,
      remindAt,
      nameMap,
      restoredDelivery?.prepared,
      restoredDelivery?.threadId,
      restoredDelivery?.inReplyTo,
      restoredDelivery?.references,
      restoredDelivery?.isForward,
      restoredDelivery?.archiveThreadId,
      restoredDelivery?.quotedBody,
    ],
  );

  return {
    pendingRecipients,
    onPending,
    hasCustomRecipients:
      !!replyInfo &&
      (bcc.length > 0 ||
        to.join(",") !== replyInfo.to.map(extractBareEmail).join(",") ||
        cc.join(",") !== replyInfo.cc.map(extractBareEmail).join(",")),
    // Address state
    to,
    setTo,
    cc,
    setCc,
    bcc,
    setBcc,
    showCcBcc,
    setShowCcBcc,
    nameMap,
    handleSuggestionSelected,
    handleRecipientDrop,
    handleRecipientDragStart,
    handleMentionAddToCc,

    // Send-as aliases
    sendAsAliases,
    from,
    setFrom,
    accountDisplayName,

    // Content state
    subject,
    setSubject,
    bodyHtml,
    bodyText,
    handleEditorChange,

    // Send state
    isSending,
    isScheduling,
    remindAt,
    setRemindAt,
    error,
    setError,
    send,
    scheduleSend,
    canSend,
    buildSendOptions,

    // Attachments
    composeAttachments,
    loadingForwardAttachments,
    forwardError,
    confirmForward,
    restoreForwardFiles: () =>
      setPendingForward((source) => source && { ...source, needsConfirmation: false }),
    retryForward: () => setForwardError(false),
    omitForwardFiles: () => {
      setPendingForward(null);
      setForwardError(false);
    },
    handlePickFiles,
    handleDropFiles,
    handleRemoveAttachment,

    // Signature
    activeSignatureId,
    setActiveSignatureId,
    availableSignatures,

    // Utilities
    getFormState,
  };
}
