import type { LocalDraft } from "../../shared/types";
import type { RestoredDraft } from "../store";
export function restoreLocalDraft(draft: LocalDraft): RestoredDraft {
  const {
    accountId,
    to,
    cc,
    bcc,
    subject,
    bodyHtml,
    bodyText,
    attachments,
    threadId,
    inReplyTo,
    references,
    fromAddress,
    isForward,
    prepared,
  } = draft;
  return {
    localDraftId: draft.id,
    pendingRecipients: draft.pendingRecipients,
    pendingForward: draft.pendingForward,
    to,
    cc,
    bcc,
    subject,
    bodyHtml,
    bodyText: bodyText ?? "",
    delivery: {
      accountId,
      quotedBody: draft.quotedBody,
      archiveThreadId: draft.archiveThreadId,
      remindAt: draft.remindAt,
      recipientNames: draft.recipientNames,
      to,
      cc,
      bcc,
      subject,
      attachments,
      threadId,
      inReplyTo,
      references,
      from: fromAddress,
      isForward,
      prepared,
    },
  };
}
