import React, { useState, useMemo, useEffect, useRef } from "react";
import { useAppStore } from "../store";
import {
  emailBodyCache,
  isHtmlContent,
  hasRichBackground,
  stripLargeDataUris,
} from "../services/email-body-cache";
import { splitAddressList, extractFirstName } from "../utils/address-parsing";
import { splitQuotedContent } from "../services/quote-elision";
import { EmailAttachmentList } from "./AttachmentList";
import type { DashboardEmail, AttachmentMeta } from "../../shared/types";

function EmailBodyRenderer({
  emailId,
  body,
  useLightMode,
}: {
  emailId: string;
  body: string;
  useLightMode: boolean;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [iframeHeight, setIframeHeight] = useState(200);

  // Use the LRU cache to avoid re-running DOMPurify on every email switch.
  // On cache hit this is a Map lookup; on miss it sanitizes and caches the result.
  const cached = useMemo(
    () => emailBodyCache.getOrCompute(emailId, body, useLightMode),
    [emailId, body, useLightMode],
  );
  const isHtml = cached.isHtml;
  const htmlContent = cached.isHtml ? cached.htmlContent : null;

  // Decode HTML entities for the plain text fallback. Also detects entity-encoded
  // HTML bodies (e.g. `&lt;html&gt;...`) that slipped past the initial isHtmlContent
  // check — the decoded result will contain real `<html>` tags.
  const decodedBody = useMemo(() => {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = body;
    return textarea.value;
  }, [body]);

  // Re-sanitize entity-decoded content that turns out to be HTML.
  // This handles the case where the body arrives entity-encoded (e.g. from
  // a Gmail API text/plain fallback that contains HTML source), so
  // isHtmlContent(body) returns false but isHtmlContent(decodedBody) is true.
  const recoveredHtml = useMemo(() => {
    if (isHtml || !decodedBody || !isHtmlContent(decodedBody)) return null;
    return emailBodyCache.getOrCompute(`${emailId}:recovered`, decodedBody, useLightMode);
  }, [isHtml, decodedBody, emailId, useLightMode]);

  const shouldRenderIframe =
    (isHtml && htmlContent) || (recoveredHtml?.isHtml && recoveredHtml.htmlContent);
  const iframeSrcDoc = isHtml ? htmlContent : recoveredHtml?.htmlContent;

  useEffect(() => {
    if (!iframeRef.current || !shouldRenderIframe || !iframeSrcDoc) return;

    const iframe = iframeRef.current;
    let attachedDoc: Document | null = null;

    const adjustHeight = () => {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc && doc.body) {
          const height = doc.body.scrollHeight;
          setIframeHeight(height + 20);
        }
      } catch {
        // Cross-origin issues - use default height
      }
    };

    // Forward keyboard events from the iframe to the parent window.
    // When an iframe has focus, keydown events fire inside it and never reach
    // the parent — breaking shortcuts like Escape and Enter.  Since the iframe
    // uses srcdoc (same-origin), we can attach a listener to its document
    // directly and dispatch a synthetic KeyboardEvent on the parent window.
    const iframeKeydownHandler = (e: KeyboardEvent) => {
      // Let modifier combos (Cmd+C, Cmd+V, etc.) work natively in the iframe
      if (e.metaKey || e.ctrlKey) {
        // Keep editing and system shortcuts inside the frame.
        if (!["k", ",", "f", "j", "u", "z", "l"].includes(e.key.toLowerCase())) return;
      }
      const allowed = window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: e.key,
          code: e.code,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      );
      if (!allowed) e.preventDefault();
    };

    const attachKeyboardForwarding = () => {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (!doc) return;
        // Remove previous listener if re-attaching (e.g. iframe reload)
        if (attachedDoc) {
          attachedDoc.removeEventListener("keydown", iframeKeydownHandler);
        }
        attachedDoc = doc;
        doc.addEventListener("keydown", iframeKeydownHandler);
      } catch {
        // Cross-origin iframe — can't attach listener, shortcuts won't work
      }
    };

    // srcDoc iframes can load synchronously before this effect runs,
    // so attach immediately if the iframe is already loaded.
    if (iframe.contentDocument?.readyState === "complete") {
      adjustHeight();
      attachKeyboardForwarding();
    }

    iframe.onload = () => {
      adjustHeight();
      attachKeyboardForwarding();
      setTimeout(adjustHeight, 300);
      setTimeout(adjustHeight, 1000);
    };

    return () => {
      if (attachedDoc) {
        attachedDoc.removeEventListener("keydown", iframeKeydownHandler);
      }
    };
  }, [iframeSrcDoc, shouldRenderIframe]);

  if (shouldRenderIframe && iframeSrcDoc) {
    return (
      <iframe
        ref={iframeRef}
        sandbox="allow-same-origin allow-popups"
        srcDoc={iframeSrcDoc}
        referrerPolicy="no-referrer"
        style={{
          width: "100%",
          height: `${iframeHeight}px`,
          border: "none",
          display: "block",
        }}
        title="Email content"
      />
    );
  }

  return (
    <div
      className={`whitespace-pre-wrap text-sm leading-relaxed ${useLightMode ? "text-gray-700" : "text-gray-300"}`}
    >
      {decodedBody}
    </div>
  );
}

// ===== Package Tracking Detection =====

/**
 * Renders an address list (From, To, Cc, Bcc) with Superhuman-style name display.
 * Default: shows just names. Double-click toggles to show full name + email.
 * If only a bare email is available, shows the email always.
 */
function AddressField({
  header,
  useWhiteCard,
  forceExpanded,
  nameMap,
}: {
  header: string;
  useWhiteCard: boolean;
  forceExpanded?: boolean;
  nameMap?: Map<string, string>;
}) {
  const [expanded, setExpanded] = useState(false);

  const parsed = useMemo(() => {
    return splitAddressList(header).map((part) => {
      const trimmed = part.trim();
      const nameMatch = trimmed.match(/^([^<]+)<([^>]+)>/);
      if (nameMatch) {
        const name = nameMatch[1].trim().replace(/"/g, "");
        const email = nameMatch[2].trim();
        return { name: name || null, email, raw: trimmed };
      }
      // Bare email address — try to resolve name from thread context
      const bareEmail = trimmed;
      const resolvedName = nameMap?.get(bareEmail.toLowerCase()) ?? null;
      return { name: resolvedName, email: bareEmail, raw: trimmed };
    });
  }, [header, nameMap]);

  // All bare emails — no toggle needed
  const allBare = parsed.every((p) => !p.name);
  const showExpanded = forceExpanded || expanded;

  if (forceExpanded) {
    // Always show "Name <email>" with bold name, no toggle
    return (
      <span
        className={`select-all ${useWhiteCard ? "text-gray-700" : "text-gray-700 dark:text-gray-300"}`}
      >
        {parsed.map((p, i) => (
          <React.Fragment key={`${p.email}-${i}`}>
            {i > 0 && ", "}
            {p.name ? (
              <>
                <span className="font-medium">{p.name}</span> &lt;{p.email}&gt;
              </>
            ) : (
              p.email
            )}
          </React.Fragment>
        ))}
      </span>
    );
  }

  const display = parsed
    .map((p) => {
      if (!p.name) return p.email;
      return showExpanded ? `${p.name} <${p.email}>` : p.name;
    })
    .join(", ");

  const toggle = allBare ? undefined : () => setExpanded((v) => !v);

  return (
    <span
      className={`select-all ${!allBare ? "cursor-pointer" : ""} ${
        useWhiteCard ? "text-gray-700" : "text-gray-700 dark:text-gray-300"
      }`}
      role={allBare ? undefined : "button"}
      tabIndex={allBare ? undefined : 0}
      onDoubleClick={toggle}
      onKeyDown={
        allBare
          ? undefined
          : (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                toggle!();
              }
            }
      }
      title={
        allBare
          ? undefined
          : showExpanded
            ? "Double-click to show names only"
            : "Double-click to show email addresses"
      }
    >
      {display}
      {!allBare && !showExpanded && (
        <svg
          className={`inline-block ml-1 w-3 h-3 opacity-0 group-hover/addr:opacity-60 transition-opacity ${
            useWhiteCard ? "text-gray-400" : "text-gray-400 dark:text-gray-500"
          }`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      )}
    </span>
  );
}

/** Split an RFC 2822 address list, respecting commas inside quotes, angle brackets, and comments */
/** Build a map of email address → display name from all headers in a thread */
export function buildNameMap(threadEmails: DashboardEmail[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of threadEmails) {
    // Extract from all address headers (from, to, cc, bcc)
    for (const header of [e.from, e.to, e.cc || "", e.bcc || ""]) {
      for (const part of splitAddressList(header)) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const nameMatch = trimmed.match(/^([^<]+)<([^>]+)>/);
        if (nameMatch) {
          const name = nameMatch[1].trim().replace(/"/g, "");
          const addr = nameMatch[2].trim().toLowerCase();
          if (name && !map.has(addr)) map.set(addr, name);
        }
      }
    }
  }
  return map;
}

const firstName = extractFirstName;

function parseRecipientFirstNames(
  header: string,
  currentUserEmail?: string,
  nameMap?: Map<string, string>,
): string[] {
  if (!header) return [];
  return splitAddressList(header).map((r) => {
    const nameMatch = r.match(/^([^<]+)</);
    const emailMatch = r.match(/<([^>]+)>/)?.[1] || r.trim();
    if (currentUserEmail && emailMatch.toLowerCase() === currentUserEmail.toLowerCase())
      return "Me";
    if (nameMatch) {
      const extracted = firstName(nameMatch[1].trim().replace(/"/g, ""));
      if (!extracted.includes("@")) return extracted;
      // Name part is actually an email address — fall through to nameMap lookup
    }
    if (nameMap) {
      const resolved = nameMap.get(emailMatch.toLowerCase());
      if (resolved) return firstName(resolved);
    }
    return emailMatch;
  });
}

/** Join names with commas and & for the last one, with overflow */
function joinNames(names: string[], maxVisible = 6): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} & ${names[1]}`;
  if (names.length <= maxVisible)
    return names.slice(0, -1).join(", ") + ` & ${names[names.length - 1]}`;
  const remaining = names.length - maxVisible;
  return (
    names.slice(0, maxVisible).join(", ") +
    ` & ${remaining} ${remaining === 1 ? "other" : "others"}`
  );
}

/** Build full Superhuman-style header: "Sarah to Mike & Jake" or "Me to Sarah. Bcc: Me" */
function formatMessageHeader(
  email: DashboardEmail,
  currentUserEmail?: string,
  nameMap?: Map<string, string>,
): string {
  const senderMatch = email.from.match(/^([^<]+)/);
  const senderEmail = email.from.match(/<([^>]+)>/)?.[1] || email.from.trim();
  const isFromMe = currentUserEmail && senderEmail.toLowerCase() === currentUserEmail.toLowerCase();
  const senderFirst = isFromMe
    ? "Me"
    : senderMatch
      ? firstName(senderMatch[1].trim().replace(/"/g, ""))
      : email.from;

  const toNames = parseRecipientFirstNames(email.to, currentUserEmail, nameMap);
  const ccNames = email.cc ? parseRecipientFirstNames(email.cc, currentUserEmail, nameMap) : [];
  const all = [...toNames, ...ccNames];

  // Check if current user is in BCC
  const bccNames = email.bcc ? parseRecipientFirstNames(email.bcc, currentUserEmail, nameMap) : [];
  const meInBcc = bccNames.includes("Me");
  // Non-"Me" bcc recipients (you typically only see your own BCC)
  const otherBcc = bccNames.filter((n) => n !== "Me");

  let result = senderFirst;
  if (all.length > 0) result += ` to ${joinNames(all)}`;

  // Append Bcc segment
  const bccParts = [...otherBcc, ...(meInBcc ? ["Me"] : [])];
  if (bccParts.length > 0) result += `. Bcc: ${joinNames(bccParts)}`;

  return result;
}

// Superhuman-style thread message
export function ThreadMessage({
  email,
  isExpanded,
  isFocused,
  onToggle,
  onReply,
  onReplyAll,
  onForward,
  currentUserEmail,
  accountId,
  threadEmails,
  onPreviewAttachment,
}: {
  email: DashboardEmail;
  isExpanded: boolean;
  isFocused: boolean;
  onToggle: () => void;
  onReply: () => void;
  onReplyAll: () => void;
  onForward: () => void;
  currentUserEmail?: string;
  accountId?: string;
  threadEmails: DashboardEmail[];
  onPreviewAttachment?: (attachment: AttachmentMeta, data: string) => void;
}) {
  // Build name lookup from thread context (resolves bare emails to display names)
  const nameMap = useMemo(() => buildNameMap(threadEmails), [threadEmails]);

  // Extract sender info
  const senderMatch = email.from.match(/^([^<]+)/);
  const senderName = senderMatch ? senderMatch[1].trim().replace(/"/g, "") : email.from;
  const senderEmail = email.from.match(/<([^>]+)>/)?.[1] || email.from;

  // Check if this is from current user
  const isFromMe = currentUserEmail && senderEmail.toLowerCase() === currentUserEmail.toLowerCase();

  // Format date
  const formatDate = (dateStr: string) => {
    try {
      const date = new Date(dateStr);
      return date.toLocaleDateString(undefined, {
        month: "numeric",
        day: "numeric",
        year: "numeric",
      });
    } catch {
      return dateStr;
    }
  };

  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const isDark = resolvedTheme === "dark";

  // Strip large inline data: URIs (multi-MB base64 images) ONCE so all
  // downstream processing (DOMParser, DOMPurify, iframe) operates on a
  // lightweight body. The original email.body stays intact in the store/DB.
  // null = body not yet loaded (prefetch pending); string = ready to render
  // null = body not yet loaded (list queries use '' as body placeholder);
  // '' or undefined both mean "not loaded yet — show loading indicator"
  const lightBody = useMemo(() => {
    if (!email.body) return null;
    return stripLargeDataUris(email.body, !isDark);
  }, [email.body, isDark]);

  // Get snippet for collapsed view (decode HTML entities from Gmail API)
  const decodeEntities = (text: string): string => {
    const textarea = document.createElement("textarea");
    textarea.innerHTML = text;
    return textarea.value;
  };
  const snippet = decodeEntities(
    email.snippet ||
      (lightBody ?? "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .substring(0, 150),
  );

  const [showHeaderDetails, setShowHeaderDetails] = useState(false);
  const [showQuotedBody, setShowQuotedBody] = useState(false);

  // Strip trailing quoted/forwarded text so only new content shows by default.
  const { newContent, hasQuotedContent } = useMemo(
    () => splitQuotedContent(lightBody ?? ""),
    [lightBody],
  );

  const handleHeaderClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowHeaderDetails(!showHeaderDetails);
  };
  // Rich HTML emails (with bgcolor/background-color) get a white card in dark mode.
  // Plain text and simple HTML get a dark card with light text.
  const isRich = lightBody !== null && isHtmlContent(lightBody) && hasRichBackground(lightBody);
  const useWhiteCard = isDark && isRich;
  // Iframe/text uses light-mode colors unless we're in dark mode with a non-rich email
  const useDarkContent = isDark && !isRich;

  if (!isExpanded) {
    // Collapsed row - single line like Superhuman
    return (
      <button
        onClick={onToggle}
        className="w-full flex items-center gap-4 py-3 px-2 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors text-left border-b border-gray-100 dark:border-gray-700/50"
      >
        {/* Sender */}
        <div className="w-28 flex-shrink-0">
          <span className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate block">
            {isFromMe ? "Me" : senderName}
          </span>
        </div>

        {/* Preview */}
        <div className="flex-1 min-w-0">
          <span className="text-sm text-gray-500 dark:text-gray-400 truncate block">{snippet}</span>
        </div>

        {/* Date */}
        <div className="flex-shrink-0">
          <span className="text-sm text-gray-400 dark:text-gray-500">{formatDate(email.date)}</span>
        </div>
      </button>
    );
  }

  // Expanded view - full email content
  // White card for rich HTML emails in dark mode, dark card otherwise
  return (
    <div
      className={`group/msg ${
        useWhiteCard
          ? `bg-white rounded-lg${isFocused ? " ring-1 ring-blue-300 dark:ring-blue-500" : ""}`
          : `relative before:absolute before:left-[-6px] before:top-0 before:bottom-0 before:rounded-full bg-gray-50/50 dark:bg-gray-800/30 ${
              isFocused
                ? "before:w-1 before:bg-blue-600 before:dark:bg-blue-400"
                : "before:w-0.5 before:bg-blue-500 before:dark:bg-blue-400"
            }`
      }`}
    >
      {/* Header */}
      <div
        className={`w-full flex items-center gap-2 py-3 px-2 transition-colors text-left ${
          useWhiteCard ? "hover:bg-gray-100/50" : "hover:bg-gray-100/50 dark:hover:bg-gray-700/30"
        }`}
      >
        <button
          type="button"
          aria-expanded={showHeaderDetails}
          onClick={handleHeaderClick}
          className={`min-w-0 truncate text-sm font-medium cursor-pointer ${useWhiteCard ? "text-gray-900" : "text-gray-900 dark:text-gray-100"}`}
        >
          {formatMessageHeader(email, currentUserEmail, nameMap)}
        </button>
        <svg
          onClick={handleHeaderClick}
          className={`flex-shrink-0 w-3 h-3 transition-transform cursor-pointer ${showHeaderDetails ? "rotate-180" : ""} ${useWhiteCard ? "text-gray-400" : "text-gray-400 dark:text-gray-500"}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
        <button
          type="button"
          aria-label="Collapse message"
          onClick={onToggle}
          className={`flex-shrink-0 ml-auto text-sm ${useWhiteCard ? "text-gray-400" : "text-gray-400 dark:text-gray-500"}`}
        >
          {email.id.startsWith("pending-") ? "Queued" : formatDate(email.date)}
        </button>
        {/* Reply/Forward action buttons - top right, visible on hover */}
        {isExpanded && !email.id.startsWith("pending-") && (
          <span className="flex-shrink-0 flex items-center gap-0.5 ml-2 opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100 transition-opacity">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onReply();
              }}
              className={`p-1 rounded transition-colors ${
                useWhiteCard
                  ? "text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                  : "text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700/50"
              }`}
              title="Reply"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M3 10h10a8 8 0 018 8v2M3 10l6 6M3 10l6-6"
                />
              </svg>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onReplyAll();
              }}
              className={`p-1 rounded transition-colors ${
                useWhiteCard
                  ? "text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                  : "text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700/50"
              }`}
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
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onForward();
              }}
              className={`p-1 rounded transition-colors ${
                useWhiteCard
                  ? "text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                  : "text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700/50"
              }`}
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
          </span>
        )}
      </div>

      {/* Expandable sender details */}
      {showHeaderDetails && (
        <div
          className={`mx-2 mt-1 p-2 rounded border text-xs space-y-1 ${
            useWhiteCard
              ? "bg-gray-50 border-gray-200"
              : "bg-gray-100/50 dark:bg-gray-700/40 border-gray-200 dark:border-gray-600"
          }`}
        >
          <div className="flex group/addr">
            <span
              className={`w-12 flex-shrink-0 ${useWhiteCard ? "text-gray-500" : "text-gray-500 dark:text-gray-400"}`}
            >
              From:
            </span>
            <AddressField
              header={email.from}
              useWhiteCard={useWhiteCard}
              forceExpanded
              nameMap={nameMap}
            />
          </div>
          <div className="flex group/addr">
            <span
              className={`w-12 flex-shrink-0 ${useWhiteCard ? "text-gray-500" : "text-gray-500 dark:text-gray-400"}`}
            >
              To:
            </span>
            <AddressField
              header={email.to}
              useWhiteCard={useWhiteCard}
              forceExpanded
              nameMap={nameMap}
            />
          </div>
          {email.cc && (
            <div className="flex group/addr">
              <span
                className={`w-12 flex-shrink-0 ${useWhiteCard ? "text-gray-500" : "text-gray-500 dark:text-gray-400"}`}
              >
                Cc:
              </span>
              <AddressField
                header={email.cc}
                useWhiteCard={useWhiteCard}
                forceExpanded
                nameMap={nameMap}
              />
            </div>
          )}
          {email.bcc && (
            <div className="flex group/addr">
              <span
                className={`w-12 flex-shrink-0 ${useWhiteCard ? "text-gray-500" : "text-gray-500 dark:text-gray-400"}`}
              >
                Bcc:
              </span>
              <AddressField
                header={email.bcc}
                useWhiteCard={useWhiteCard}
                forceExpanded
                nameMap={nameMap}
              />
            </div>
          )}
          <div className="flex">
            <span
              className={`w-12 flex-shrink-0 ${useWhiteCard ? "text-gray-500" : "text-gray-500 dark:text-gray-400"}`}
            >
              Date:
            </span>
            <span
              className={`select-all ${useWhiteCard ? "text-gray-700" : "text-gray-700 dark:text-gray-300"}`}
            >
              {email.date}
            </span>
          </div>
        </div>
      )}

      {/* Email body - no inner scroll. */}
      <div className="px-2 pb-4">
        {lightBody === null ? (
          <div className="animate-pulse text-gray-400 dark:text-gray-500 text-sm py-4 px-2">
            Loading…
          </div>
        ) : (
          <>
            {/* Cache key uses `:trimmed` suffix so stripped and full body are cached separately.
                The LRU cache keys on emailId — since the same email has two body variants,
                the suffix prevents one from overwriting the other on toggle. */}
            <EmailBodyRenderer
              emailId={hasQuotedContent && !showQuotedBody ? `${email.id}:trimmed` : email.id}
              body={hasQuotedContent && !showQuotedBody ? newContent : lightBody}
              useLightMode={!useDarkContent}
            />
          </>
        )}
        {hasQuotedContent && (
          <button
            onClick={() => setShowQuotedBody(!showQuotedBody)}
            className="px-2 py-0.5 mt-1 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700/50 rounded text-sm transition-colors"
            title={showQuotedBody ? "Hide quoted text" : "Show quoted text"}
          >
            ···
          </button>
        )}
        {/* Attachments */}
        {email.attachments && email.attachments.length > 0 && accountId && onPreviewAttachment && (
          <EmailAttachmentList
            attachments={email.attachments}
            emailId={email.id}
            accountId={accountId}
            onPreview={onPreviewAttachment}
          />
        )}
      </div>
    </div>
  );
}
