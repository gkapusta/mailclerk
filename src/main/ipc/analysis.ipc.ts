import { extractAddress } from "../services/jev-classifier";
import { countOutcome } from "../services/llm-service";
import { z } from "zod";
import { ipcMain, BrowserWindow } from "electron";
import { EmailAnalyzer } from "../services/email-analyzer";
import {
  getEmail,
  setClassification,
  saveAnalysis,
  getInboxEmails,
  getAccounts,
  setLabelsOverride,
  clearInboxLabels,
} from "../db";
import { prefetchService } from "../services/prefetch-service";
import { getThreadSummaryLine } from "../services/thread-summarizer";
import { draftLabel, type LabelDraft } from "../services/label-drafter";
import { setSenderRule, getConfig, getFeatureModelConfig, getTriageOptions } from "./settings.ipc";
import {
  type Classification,
  type IpcResponse,
  LabelDefinitionSchema,
  type DashboardEmail,
  type Email,
} from "../../shared/types";
import {
  learnFromPriorityOverrideWithReason,
  learnFromPriorityOverrideInferred,
} from "../services/analysis-edit-learner";
import { stripQuotedContent } from "../services/strip-quoted-content";
import { createLogger } from "../services/logger";

const log = createLogger("analysis-ipc");

// Per-account learning queue to prevent race conditions on concurrent overrides
const learningQueues = new Map<string, Promise<void>>();

function enqueueLearn(accountId: string, fn: () => Promise<unknown>): void {
  const prev = learningQueues.get(accountId) ?? Promise.resolve();
  const next: Promise<void> = prev.then(async () => {
    await fn().catch((err) => log.error({ err: err }, "[Analysis] Learning failed"));
  });
  learningQueues.set(accountId, next);
  // Clean up completed promises to prevent memory leak
  next.then(() => {
    if (learningQueues.get(accountId) === next) {
      learningQueues.delete(accountId);
    }
  });
}

let analyzer: EmailAnalyzer | null = null;

function getAnalyzer(): EmailAnalyzer {
  if (!analyzer) {
    const config = getConfig();
    const { model, provider } = getFeatureModelConfig("analysis");
    analyzer = new EmailAnalyzer(model, config.analysisPrompt, provider, getTriageOptions());
  }
  return analyzer;
}

export function resetAnalyzer(): void {
  analyzer = null;
}

function getUserEmail(accountId?: string): string | undefined {
  const accounts = getAccounts();
  if (accountId) {
    return accounts.find((a) => a.id === accountId)?.email;
  }
  return accounts.find((a) => a.isPrimary)?.email ?? accounts[0]?.email;
}

const DraftLabelRequestSchema = z.object({
  request: z.string().trim().min(1),
  current: LabelDefinitionSchema.pick({ name: true, description: true, routing: true }).optional(),
  otherLabels: z.array(LabelDefinitionSchema.pick({ name: true, description: true })),
});

export function registerAnalysisIpc(): void {
  // Turn a plain-language label idea into a Jev-ready label definition
  ipcMain.handle(
    "analysis:draft-label",
    async (_, raw: unknown): Promise<IpcResponse<LabelDraft>> => {
      const parsed = DraftLabelRequestSchema.safeParse(raw);
      if (!parsed.success) return { success: false, error: "Describe the label first." };
      try {
        const draft = await draftLabel({
          ...parsed.data,
          userEmails: getAccounts().map((a) => a.email),
        });
        return { success: true, data: draft };
      } catch (error) {
        log.error({ err: error }, "[LabelDrafter] Failed to draft label");
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to draft label",
        };
      }
    },
  );

  // One-line thread summary (cached until the thread's newest email changes)
  ipcMain.handle(
    "analysis:thread-summary",
    async (
      _,
      {
        accountId,
        threadId,
        explicit,
      }: { accountId: string; threadId: string; explicit?: boolean },
    ): Promise<IpcResponse<string | null>> => {
      try {
        const data = await getThreadSummaryLine(
          accountId,
          threadId,
          explicit ? "explicit" : "open",
        );
        if (data) countOutcome("summaryShown");
        return { success: true, data };
      } catch (error) {
        log.error({ err: error, thread_id: threadId }, "[Summary] Failed to summarize thread");
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to summarize thread",
        };
      }
    },
  );

  // Analyze a single email
  ipcMain.handle(
    "analysis:analyze",
    async (_, { emailId }: { emailId: string }): Promise<IpcResponse<DashboardEmail>> => {
      try {
        const email = getEmail(emailId);
        if (!email) {
          return { success: false, error: "Email not found" };
        }

        const analyzerInstance = getAnalyzer();
        const userEmail = getUserEmail(email.accountId);
        const emailForAnalysis: Email = {
          id: email.id,
          threadId: email.threadId,
          subject: email.subject,
          from: email.from,
          to: email.to,
          cc: email.cc,
          date: email.date,
          body: email.body ?? "",
          snippet: email.snippet,
        };

        const result = await analyzerInstance.analyze(emailForAnalysis, userEmail, email.accountId);

        // Save analysis to database
        saveAnalysis(emailId, result.needs_reply, result.reason, result.classification);

        // Return updated email with analysis
        const updatedEmail = getEmail(emailId);
        if (!updatedEmail) {
          return { success: false, error: "Failed to retrieve updated email" };
        }

        return { success: true, data: updatedEmail };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Analyze multiple emails
  ipcMain.handle(
    "analysis:analyze-batch",
    async (_, { emailIds }: { emailIds: string[] }): Promise<IpcResponse<DashboardEmail[]>> => {
      try {
        const analyzerInstance = getAnalyzer();
        const results: DashboardEmail[] = [];

        for (const emailId of emailIds) {
          const email = getEmail(emailId);
          if (!email) continue;

          // Skip if already analyzed
          if (email.analysis) {
            results.push(email);
            continue;
          }

          const userEmail = getUserEmail(email.accountId);
          const emailForAnalysis: Email = {
            id: email.id,
            threadId: email.threadId,
            subject: email.subject,
            from: email.from,
            to: email.to,
            cc: email.cc,
            date: email.date,
            body: email.body ?? "",
            snippet: email.snippet,
          };

          try {
            const result = await analyzerInstance.analyze(
              emailForAnalysis,
              userEmail,
              email.accountId,
            );
            saveAnalysis(emailId, result.needs_reply, result.reason, result.classification);

            const updatedEmail = getEmail(emailId);
            if (updatedEmail) {
              results.push(updatedEmail);
            }
          } catch (analyzeError) {
            log.error({ err: analyzeError }, `Failed to analyze email ${emailId}`);
            // Continue with other emails
          }
        }

        // Return only inbox emails to keep memory usage low
        return { success: true, data: getInboxEmails() };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  // Override an email's needs-reply classification and learn from the correction.
  // (Historical name "override-priority" kept for backwards compat — emails are now
  // simply Priority/Other, no high/medium/low.)
  ipcMain.handle(
    "analysis:override-priority",
    async (
      _,
      {
        emailId,
        newNeedsReply,
        reason,
      }: {
        emailId: string;
        newNeedsReply: boolean;
        reason?: string;
      },
    ): Promise<IpcResponse<{ analysisUpdated: boolean }>> => {
      try {
        const email = getEmail(emailId);
        if (!email) {
          return { success: false, error: "Email not found" };
        }

        // Capture original analysis before overwriting
        const originalAnalysis = email.analysis;
        const originalNeedsReply = originalAnalysis?.needsReply ?? false;

        // Update the analysis in DB
        saveAnalysis(emailId, newNeedsReply, reason?.trim() || "Set by you", {
          labels: [],
          decidedBy: "user",
          ...originalAnalysis?.classification,
          ...(originalAnalysis?.classification?.replySource &&
          originalAnalysis.classification.replySource !== "user"
            ? {
                originalReplySource: originalAnalysis.classification.replySource,
                originalReplyDecision: originalNeedsReply,
              }
            : {}),
          replySource: "user",
          shouldDraft: newNeedsReply,
          evidence: reason?.trim() || "Set by you",
        });

        log.info(
          `[Analysis] Needs-reply overridden for ${emailId}: ${originalNeedsReply} → ${newNeedsReply}`,
        );

        countOutcome("correction");
        if (newNeedsReply && !email.draft && getConfig().autoDraft?.enabled !== false) {
          prefetchService.forceQueueAgentDraft(emailId);
        }
        // Learn from the override in the background (don't block the UI)
        const accountId = email.accountId ?? "default";
        const senderMatch = email.from.match(/<([^>]+)>/) ?? email.from.match(/([^\s<]+@[^\s>]+)/);
        const senderEmail = senderMatch ? senderMatch[1].toLowerCase() : email.from.toLowerCase();
        const senderDomain = senderEmail.includes("@") ? senderEmail.split("@")[1] : "";

        // Truncate body for the learner
        const bodySnippet = stripQuotedContent(email.body ?? "").slice(0, 500);

        const sendLearnedEvent = (payload: {
          promoted: Array<{
            id: string;
            content: string;
            scope: string;
            scopeValue: string | null;
          }>;
          draftMemoriesCreated: number;
        }) => {
          const win = BrowserWindow.getAllWindows()[0];
          if (win) win.webContents.send("analysis-override:learned", payload);
        };

        if (!getConfig().learnFromEdits) return { success: true, data: { analysisUpdated: true } };
        if (reason && reason.trim()) {
          // Explicit reason → save directly as promoted memory
          enqueueLearn(accountId, async () => {
            const { memory, saved } = await learnFromPriorityOverrideWithReason({
              accountId,
              senderEmail,
              senderDomain,
              reason: reason.trim(),
              emailId,
            });
            if (saved) {
              sendLearnedEvent({
                promoted: [
                  {
                    id: memory.id,
                    content: memory.content,
                    scope: memory.scope,
                    scopeValue: memory.scopeValue ?? null,
                  },
                ],
                draftMemoriesCreated: 0,
              });
            }
          });
        } else {
          // No reason → infer patterns via Claude
          enqueueLearn(accountId, async () => {
            const result = await learnFromPriorityOverrideInferred({
              emailId,
              accountId,
              senderEmail,
              senderDomain,
              subject: email.subject,
              bodySnippet,
              originalNeedsReply,
              newNeedsReply,
            });
            if (result.promoted.length > 0 || result.draftMemoriesCreated > 0) {
              sendLearnedEvent(result);
            }
          });
        }

        return { success: true, data: { analysisUpdated: true } };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    },
  );

  ipcMain.handle("analysis:route-sender", (_, id: string, value: unknown) => {
    const email = getEmail(id),
      parsed = z.enum(["important", "other", ""]).safeParse(value);
    if (!email?.accountId || !parsed.success)
      return { success: false, error: "Invalid sender or routing choice" };
    const address = extractAddress(email.from);
    if (!address.includes("@")) return { success: false, error: "Sender address unavailable" };
    const route = parsed.data;
    setSenderRule(email.accountId + ":" + address, route);
    const rows = [
      email,
      ...getInboxEmails().filter(
        (e) => e.id !== id && e.accountId === email.accountId && extractAddress(e.from) === address,
      ),
    ];
    const data = rows.flatMap((e) => {
      if (!e.analysis) return [];
      const classification: Classification = {
        labels: [],
        decidedBy: "user",
        ...e.analysis.classification,
        route: route || undefined,
      };
      setClassification(e.id, classification);
      return [{ id: e.id, analysis: { ...e.analysis, classification } }];
    });
    countOutcome("correction");
    return { success: true, data };
  });
  // The user's label choice. Stored as decidedBy "user"; the classifier
  // reads recent choices for the same sender back as sender_history.
  ipcMain.handle(
    "analysis:set-labels",
    async (
      _,
      { emailId, labels }: { emailId: string; labels: unknown },
    ): Promise<IpcResponse<Classification>> => {
      const parsed = z.array(z.string()).safeParse(labels);
      if (!parsed.success) return { success: false, error: "Invalid labels" };
      const classification = setLabelsOverride(emailId, parsed.data);
      if (!classification) return { success: false, error: "Email has not been analyzed yet" };
      log.info(`[Analysis] Labels set by user for ${emailId}: ${parsed.data.join(", ")}`);
      countOutcome("correction");
      return { success: true, data: classification };
    },
  );

  // Re-label the inbox after the label set changed (user corrections included).
  ipcMain.handle("analysis:relabel-inbox", async (): Promise<IpcResponse<{ cleared: number }>> => {
    const cleared = clearInboxLabels();
    log.info(`[Analysis] Cleared labels on ${cleared} inbox emails for re-labeling`);
    prefetchService.requeueClassification();
    return { success: true, data: { cleared } };
  });
}
