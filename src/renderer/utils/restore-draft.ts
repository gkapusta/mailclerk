import { draftBodyToHtml } from "../../shared/draft-utils";
import type { DashboardEmail, LocalDraft } from "../../shared/types";
import type { RestoredDraft } from "../store";

export function restoreInlineDraft(draft: NonNullable<DashboardEmail["draft"]>): RestoredDraft {
  return {
    ...draft.rich,
    bodyHtml: draft.rich?.bodyHtml ?? draftBodyToHtml(draft.body),
    bodyText: draft.body,
    to: draft.rich?.to ?? draft.to,
    cc: draft.rich?.cc ?? draft.cc,
    bcc: draft.rich?.bcc ?? draft.bcc,
  };
}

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
    localDraftUpdatedAt: draft.updatedAt,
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
