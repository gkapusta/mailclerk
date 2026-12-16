import { EmailAnalyzer } from "./email-analyzer";
import {
  getEmail,
  getEmailsByThread,
  getInboxEmails,
  saveAnalysis,
  setClassification,
  getAccounts,
  updateDraftAgentTaskId,
  loadCompletedAgentDraftEmailIds,
} from "../db";
import {
  getConfig,
  getFeatureModelConfig,
  getBackgroundAgentProviderId,
  getTriageOptions,
} from "../ipc/settings.ipc";
import { getExtensionHost } from "../extensions";
import { agentCoordinator } from "../agents/agent-coordinator";
import { buildAutoDraftTaskId } from "../agents/task-id";
import type { AgentContext } from "../agents/types";
import { DEFAULT_AGENT_DRAFTER_PROMPT } from "../../shared/types";
import type { Email, DashboardEmail } from "../../shared/types";
import { createLogger } from "./logger";
import { notifyIfImportant } from "./new-mail-notifier";
import { getThreadSummaryLine } from "./thread-summarizer";

const log = createLogger("prefetch");

// Lazy import to avoid circular dependency
let notifyEmailAnalyzed: ((emailId: string) => void) | null = null;
async function getNotifyFn(): Promise<(emailId: string) => void> {
  if (!notifyEmailAnalyzed) {
    const { notifyEmailAnalyzed: notify } = await import("../ipc/prefetch.ipc");
    notifyEmailAnalyzed = notify;
  }
  return notifyEmailAnalyzed;
}

type PrefetchStatus = "idle" | "running" | "error";

const SUMMARY_WARM_LIMIT = 15;
function eligibleDraft(email: DashboardEmail, config = getConfig()) {
  const c = email.analysis?.classification;
  if (
    config.autoDraft?.enabled === false ||
    !email.analysis?.needsReply ||
    c?.shouldDraft === false ||
    c?.route === "other"
  )
    return false;
  if (c?.labels.some((l) => ["cold_outreach", "newsletter"].includes(l))) return false;
  return (
    config.draftScope === "eligible" ||
    c?.replySource === "user" ||
    (c?.shouldDraft === true && c.confident === true)
  );
}

// The background drafter may research an email and decide no reply is worth
// writing (the EA suffix even tells it to). That is wrong when the user asked
// for the draft, so the explicit path appends this.
const REQUIRED_DRAFT_DIRECTIVE = `

The user has explicitly asked for a reply draft to this email, so writing one is not optional: always finish by calling generate_draft. If your research raises concerns (a weak fit, a pitch they have declined before, a doubtful sender, scheduling the executive assistant is handling), do not skip the draft. Write the reply the user would plausibly send (a polite decline is a valid reply) and pass your concerns to generate_draft in its instructions so the draft reflects them.`;

interface PrefetchTask {
  emailId: string;
  type: "analysis" | "classify" | "summary" | "sender-profile" | "agent-draft";
  priority: number; // Lower = higher priority
}

interface AgentDraftItem {
  emailId: string;
  subject: string;
  from: string;
  status: "queued" | "running" | "completed" | "failed";
  startedAt?: number;
  completedAt?: number;
}

export interface PrefetchProgress {
  status: PrefetchStatus;
  queueLength: number;
  currentTask?: {
    emailId: string;
    type: PrefetchTask["type"];
  };
  processed: {
    analysis: number;
    senderProfile: number;
    draft: number;
    extensionEnrichment: number;
  };
  agentDrafts?: {
    queued: number;
    running: number;
    completed: number;
    failed: number;
    items: AgentDraftItem[];
  };
}

/**
 * Background service for pre-fetching sender profiles and auto-generating drafts.
 * Prioritizes priority (needs-reply) emails over other emails.
 */
class PrefetchService {
  private isRunning = false;
  private queue: PrefetchTask[] = [];
  private status: PrefetchStatus = "idle";
  private currentTask?: PrefetchTask;
  private analyzer: EmailAnalyzer | null = null;

  // Track what's been processed to avoid duplicate work
  private processedAnalysis = new Set<string>();
  private processedClassify = new Set<string>();
  // Keyed by the thread's newest email id: a new message warms a new summary.
  private processedSummary = new Set<string>();
  private processedSenderProfiles = new Set<string>();
  private processedDrafts = new Set<string>();
  private seededFromDb = false;
  private processedExtensionEnrichments = new Set<string>();

  // Track pending sender lookups to deduplicate (senderEmail -> [emailIds])
  private pendingSenderLookups = new Map<string, string[]>();

  // Agent draft pool: rate-limited to avoid memory blowup from too many concurrent agents
  private static readonly MAX_CONCURRENT_AGENT_DRAFTS = 3;
  private agentDraftBacklog: PrefetchTask[] = [];
  private activeAgentDraftCount = 0;
  private agentDraftItems = new Map<string, AgentDraftItem>(); // emailId -> status
  private activeAgentTaskIds = new Map<string, string>(); // emailId -> taskId (to detect superseded tasks)
  private forceQueuedDrafts = new Set<string>(); // emailIds that bypass analysis.needsReply check
  private completedAgentDraftLog: AgentDraftItem[] = []; // ring buffer, last 50

  // Startup cache: populated by sync:get-emails to avoid duplicate getInboxEmails() call
  // at startup. Consumed once by processAllPending(), then closed to prevent non-startup
  // sync:get-emails calls (account switch, manual refresh) from re-populating with partial data.
  private cachedInboxEmails: DashboardEmail[] | null = null;
  private startupCacheOpen = true;

  // Progress tracking
  private processedCounts = {
    analysis: 0,
    senderProfile: 0,
    draft: 0,
    extensionEnrichment: 0,
  };
  private progressListeners: Array<(progress: PrefetchProgress) => void> = [];

  // Throttle progress updates to avoid flooding renderer with IPC
  private lastProgressEmit = 0;
  private progressEmitPending = false;
  private static readonly PROGRESS_THROTTLE_MS = 1000; // At most once per second

  private buildEAPromptSuffix(eaConfig: {
    enabled: boolean;
    email?: string;
    name?: string;
  }): string {
    if (!eaConfig.enabled || !eaConfig.email) return "";
    const eaName = eaConfig.name || "the executive assistant";
    return `\n\nExecutive Assistant Context:
The user has an executive assistant${eaConfig.name ? ` named ${eaConfig.name}` : ""} (${eaConfig.email}) who handles scheduling on their behalf.

When you see emails in a thread where ${eaName} is coordinating scheduling with a third party, assess from the email content whether ${eaName} is handling the conversation. If ${eaName} is actively managing the back-and-forth (e.g., proposing times, confirming details) and the email does not require the user's personal input beyond scheduling, do NOT generate a draft. Only draft a reply if the email content directly addresses the user or requires their personal decision or expertise.`;
  }

  private getAnalyzer(): EmailAnalyzer {
    if (!this.analyzer) {
      const config = getConfig();
      const { model, provider } = getFeatureModelConfig("analysis");
      this.analyzer = new EmailAnalyzer(model, config.analysisPrompt, provider, getTriageOptions());
    }
    return this.analyzer;
  }

  /**
   * Cache inbox emails from sync:get-emails to avoid duplicate getInboxEmails() call
   * at startup. Called per-account; results are accumulated across accounts.
   */
  addCachedInboxEmails(emails: DashboardEmail[]): void {
    if (!this.startupCacheOpen) return;
    if (!this.cachedInboxEmails) {
      this.cachedInboxEmails = [];
    }
    // Use concat instead of push(...spread) to avoid stack overflow on large inboxes
    this.cachedInboxEmails = this.cachedInboxEmails.concat(emails);
  }

  /** Close the startup cache window without consuming. Called when processAllPending is skipped. */
  closeStartupCache(): void {
    this.cachedInboxEmails = null;
    this.startupCacheOpen = false;
  }

  /**
   * Queue emails for prefetching
   * This is the main entry point - call this when new emails arrive
   */
  async queueEmails(emailIds: string[]): Promise<void> {
    log.info(`[Prefetch] Queueing ${emailIds.length} emails for prefetch`);

    const config = getConfig();
    for (const emailId of emailIds) {
      // First, queue analysis if not already analyzed
      const email = getEmail(emailId);
      if (!email) continue;

      // Skip sent emails - they don't need reply analysis
      if (email.labelIds?.includes("SENT")) continue;

      if (config.backgroundAnalysis && !email.analysis && !this.processedAnalysis.has(emailId)) {
        this.queue.push({
          emailId,
          type: "analysis",
          priority: 0, // Analysis first
        });
      }
      if (config.summaryMode === "long" && !this.processedSummary.has(emailId)) {
        this.queue.push({ emailId, type: "summary", priority: 6 });
      }
    }

    // Start processing if not already running
    this.processQueue();
  }

  /**
   * Queue sender profile prefetch for specific emails.
   * Only prefetches for priority (needs-reply) emails.
   */
  queueSenderProfiles(emails: DashboardEmail[]): void {
    if (!getConfig().enableSenderLookup) return;
    for (const email of emails) {
      if (!email.analysis?.needsReply) continue;

      const senderEmail = this.extractSenderEmail(email.from);
      if (this.processedSenderProfiles.has(senderEmail)) continue;

      this.queue.push({
        emailId: email.id,
        type: "sender-profile",
        priority: 10,
      });
    }

    this.processQueue();
  }

  /**
   * Process all pending emails - analyze, then prefetch profiles and drafts
   * Only processes INBOX emails to save compute - archived/sent emails don't need AI processing.
   * Sender profiles and drafts are only generated based on config settings.
   */
  async processAllPending(): Promise<void> {
    const _t0 = performance.now();
    log.info(`[PERF] processAllPending START`);

    // Seed processedDrafts from persisted completions (agent_conversation_mirror)
    // so we don't re-run agent drafts that already succeeded in a previous session.
    // Only seed once (startup) — subsequent calls (e.g. rerun-all) should not re-seed.
    if (!this.seededFromDb) {
      const persistedCompletions = loadCompletedAgentDraftEmailIds();
      for (const emailId of persistedCompletions) {
        this.processedDrafts.add(emailId);
      }
      this.seededFromDb = true;
    }

    const tConfig = performance.now();
    const config = getConfig();
    log.info(
      `[PERF] processAllPending getConfig took ${(performance.now() - tConfig).toFixed(1)}ms`,
    );

    // Use cached inbox emails from sync:get-emails if available (startup path),
    // otherwise fall back to DB query (non-startup callers like prompt change, rerun drafts).
    const tGetEmails = performance.now();
    const usedCache = this.cachedInboxEmails !== null;
    const inboxEmails = this.cachedInboxEmails ?? getInboxEmails();
    this.cachedInboxEmails = null;
    this.startupCacheOpen = false; // close window so non-startup sync:get-emails won't re-populate
    log.info(
      `[PERF] processAllPending getInboxEmails took ${(performance.now() - tGetEmails).toFixed(1)}ms, returned ${inboxEmails.length} emails (cache=${usedCache})`,
    );

    const unanalyzed = config.backgroundAnalysis ? inboxEmails.filter((e) => !e.analysis) : [];

    // Queue analysis for unanalyzed emails
    if (unanalyzed.length > 0) {
      log.info(`[Prefetch] Processing ${unanalyzed.length} unanalyzed inbox emails`);
      await this.queueEmails(unanalyzed.map((e) => e.id));
    } else {
      log.info("[Prefetch] No unanalyzed inbox emails to process");
    }

    // Backfill categories for emails analyzed before categories existed (or
    // whose category fallback failed). Runs after new analyses, before profiles.
    const uncategorized = inboxEmails.filter(
      (e) => e.analysis && !e.analysis.classification && !this.processedClassify.has(e.id),
    );
    if (config.backgroundAnalysis && uncategorized.length > 0) {
      log.info(`[Prefetch] Queueing ${uncategorized.length} inbox emails for categorization`);
      for (const e of uncategorized) {
        this.queue.push({ emailId: e.id, type: "classify", priority: 5 });
      }
      this.processQueue();
    }

    // Warm thread summaries for the most recent inbox threads so opening one
    // is instant; older threads are summarized on demand when opened.
    const latestByThread = new Map<string, DashboardEmail>();
    for (const e of inboxEmails) {
      const key = e.accountId + ":" + e.threadId;
      const current = latestByThread.get(key);
      if (!current || Date.parse(e.date) > Date.parse(current.date)) latestByThread.set(key, e);
    }
    const summaryTargets = [...latestByThread.values()]
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
      .slice(0, SUMMARY_WARM_LIMIT)
      .filter((e) => config.summaryMode === "long" && !this.processedSummary.has(e.id));
    for (const e of summaryTargets) {
      this.queue.push({ emailId: e.id, type: "summary", priority: 6 });
    }
    if (summaryTargets.length > 0) this.processQueue();

    // Queue sender-profiles for analyzed inbox emails — priority (needs-reply)
    // emails first, other emails after. Deduplicate by sender email to avoid
    // redundant API calls. Onboarding-skipped emails (analysed needs_reply=false
    // with reason "Pre-existing email before app setup") are bulk-marked old
    // emails and still benefit from a sender profile when the user opens them,
    // but we deprioritise them behind real inbox traffic.
    if (config.enableSenderLookup ?? false) {
      const needsSenderProfile = inboxEmails.filter((e) => {
        if (!e.analysis?.needsReply || e.analysis.classification?.shouldDraft === false)
          return false;
        const senderEmail = this.extractSenderEmail(e.from);
        if (this.processedSenderProfiles.has(senderEmail)) return false;
        return true;
      });

      if (needsSenderProfile.length > 0) {
        let queuedCount = 0;
        let deduplicatedCount = 0;

        for (const email of needsSenderProfile) {
          const senderEmail = this.extractSenderEmail(email.from);

          // Priority (needs-reply) emails are looked up before other emails.
          const queuePriority = email.analysis?.needsReply ? 10 : 30;

          // Check if already queued for this sender
          if (this.pendingSenderLookups.has(senderEmail)) {
            // Already queued - just add this email to the waiting list
            this.pendingSenderLookups.get(senderEmail)!.push(email.id);
            deduplicatedCount++;
            continue;
          }

          // New sender - queue it and track which emails are waiting
          this.pendingSenderLookups.set(senderEmail, [email.id]);
          this.queue.push({
            emailId: email.id,
            type: "sender-profile",
            priority: queuePriority,
          });
          queuedCount++;
        }

        log.info(
          `[Prefetch] Queueing ${queuedCount} unique sender-profile lookups (deduplicated ${deduplicatedCount} from ${needsSenderProfile.length} emails)`,
        );
        this.processQueue();
      }
    }

    // Queue agent-mode drafts, at most one per thread. Respects autoDraft config.
    // A thread's needs-reply verdict is its newest received message's (the one
    // the Reply pill reads), so that message is both the gate and the draft
    // target. Drafting against an older needs-reply message would answer a stale
    // point in the conversation. An unanalyzed newest message is handled by
    // processAnalysis once it is analyzed.
    const autoDraft = config.autoDraft;
    const skipAgentDrafts = autoDraft?.enabled === false;
    if (skipAgentDrafts) {
      log.info("[Prefetch] Auto-drafting disabled in config — skipping agent drafts");
    }
    const newestReceivedPerThread = new Map<string, DashboardEmail>();
    for (const e of inboxEmails) {
      if (e.labelIds?.includes("SENT")) continue;
      const key = e.accountId + ":" + e.threadId;
      const current = newestReceivedPerThread.get(key);
      if (!current || Date.parse(e.date) > Date.parse(current.date)) {
        newestReceivedPerThread.set(key, e);
      }
    }
    const candidateEmails = skipAgentDrafts
      ? []
      : [...newestReceivedPerThread.values()].filter(
          (e) =>
            eligibleDraft(e, config) &&
            !this.processedDrafts.has(e.id) &&
            !this.queue.some((t) => t.type === "agent-draft" && t.emailId === e.id) &&
            !this.agentDraftItems.has(e.id) &&
            !this.agentDraftBacklog.some((t) => t.emailId === e.id),
        );
    // Also skip threads that already have a draft on any email (completed or in-progress)
    const threadsWithDrafts = new Set(inboxEmails.filter((e) => e.draft).map((e) => e.threadId));
    // Include threads with in-progress agent drafts
    for (const emailId of this.agentDraftItems.keys()) {
      const e = getEmail(emailId);
      if (e?.threadId) threadsWithDrafts.add(e.threadId);
    }
    for (const task of this.agentDraftBacklog) {
      const e = getEmail(task.emailId);
      if (e?.threadId) threadsWithDrafts.add(e.threadId);
    }
    // Also scan the main queue for agent-draft items — covers the window between
    // being queued and being moved to agentDraftBacklog by processQueue()
    for (const task of this.queue) {
      if (task.type === "agent-draft") {
        const e = getEmail(task.emailId);
        if (e?.threadId) threadsWithDrafts.add(e.threadId);
      }
    }
    const needsDraft = candidateEmails.filter((e) => !threadsWithDrafts.has(e.threadId));
    if (needsDraft.length > 0) {
      for (const email of needsDraft) {
        this.queue.push({
          emailId: email.id,
          type: "agent-draft",
          priority: 5,
        });
      }
      log.info(
        `[Prefetch] Queueing ${needsDraft.length} agent drafts (${candidateEmails.length} candidate threads)`,
      );
      this.processQueue();
    }
  }

  private async processQueue(): Promise<void> {
    if (process.env.MAILCLERK_DISABLE_PREFETCH === "true") {
      // Real-Gmail tests (Layer 9) set this so the sync pipeline isn't
      // entangled with PrefetchService LLM calls. AI features are tested
      // separately via eval suites.
      log.info(`[PERF] processQueue SKIPPED (MAILCLERK_DISABLE_PREFETCH=true)`);
      this.queue.length = 0;
      return;
    }
    if (this.isRunning) {
      log.info(`[PERF] processQueue SKIPPED (already running)`);
      return;
    }

    const t0 = performance.now();
    log.info(`[PERF] processQueue START, queue length=${this.queue.length}`);

    this.isRunning = true;
    this.status = "running";
    this.emitProgress();

    // agent-draft tasks are drained via scheduleAgentDraft (which has its own
    // concurrency control) before reaching the CONCURRENCY lookup below, so the
    // "agent-draft" entry here is never used at runtime — it exists only to
    // satisfy the Record<PrefetchTask["type"], number> type requirement.
    const CONCURRENCY: Record<PrefetchTask["type"], number> = {
      analysis: 10,
      classify: 10,
      summary: 5,
      // Sender-profile tasks make Claude API calls then do synchronous DB
      // reads/writes on resolution. With 10 concurrent tasks resolving near-
      // simultaneously, the sync DB bursts pile up and block the main thread
      // for seconds (observed 7.8s event-loop lag). Cap at 3 so at most 3
      // bursts of sync work can land back-to-back.
      "sender-profile": 3,
      "agent-draft": 1,
    };

    try {
      let taskCount = 0;

      // Sort once up front instead of every iteration. Re-sorting 500+ items
      // on each loop pass (O(n log n) × iterations) was a major CPU hotspot
      // during initial sync. We re-sort only when new items arrive mid-run
      // (tracked via lastSortedLength) to avoid priority inversion.
      let lastSortedLength = this.queue.length;
      this.queue.sort((a, b) => a.priority - b.priority);

      while (this.queue.length > 0) {
        // Yield to event loop before each batch to let IPC handlers run
        await new Promise((resolve) => setImmediate(resolve));

        // Re-sort if new items were enqueued since last sort
        if (this.queue.length > lastSortedLength) {
          this.queue.sort((a, b) => a.priority - b.priority);
        }

        // Agent-draft tasks get moved to a separate rate-limited pool
        // so they don't block the main queue or blow up memory
        if (this.queue[0]?.type === "agent-draft") {
          const agentDraftTasks = this.queue.filter((t) => t.type === "agent-draft");
          this.queue = this.queue.filter((t) => t.type !== "agent-draft");
          for (const task of agentDraftTasks) {
            this.scheduleAgentDraft(task);
          }
          lastSortedLength = this.queue.length;
          continue;
        }

        // Take up to MAX_CONCURRENT tasks of the same type
        const batch: PrefetchTask[] = [];
        const firstTask = this.queue[0];
        const batchType = firstTask.type;

        // Collect up to the type-specific concurrency limit
        const maxForType = CONCURRENCY[batchType];
        let i = 0;
        while (i < this.queue.length && batch.length < maxForType) {
          if (this.queue[i].type === batchType) {
            batch.push(this.queue.splice(i, 1)[0]);
          } else {
            i++;
          }
        }

        // Update baseline AFTER extraction so additions during the next
        // async batch are detectable for re-sort
        lastSortedLength = this.queue.length;

        this.currentTask = batch[0]; // Show first task as current
        this.emitProgress();

        // Process batch in parallel, yielding after each task's DB write
        // to prevent synchronous write bursts from blocking the main thread
        const tBatch = performance.now();
        await Promise.all(
          batch.map(async (task) => {
            try {
              const tTask = performance.now();
              await this.processTask(task);
              const taskTime = performance.now() - tTask;
              // Yield after each task so DB writes don't pile up back-to-back
              await new Promise((resolve) => setImmediate(resolve));
              if (taskTime > 100) {
                log.info(
                  `[PERF] processTask ${task.type}:${task.emailId.slice(0, 8)} took ${taskTime.toFixed(1)}ms`,
                );
              }
            } catch (error) {
              log.error({ err: error }, `[Prefetch] Error processing task`);
            }
          }),
        );

        const batchTime = performance.now() - tBatch;
        if (batch.length > 1) {
          log.info(`[PERF] Parallel batch of ${batch.length} tasks took ${batchTime.toFixed(1)}ms`);
        }

        this.currentTask = undefined;
        this.emitProgress();

        taskCount += batch.length;
        if (taskCount % 10 === 0 || taskCount === batch.length) {
          log.info(
            `[PERF] processQueue progress: ${taskCount} tasks done, ${this.queue.length} remaining, elapsed ${(performance.now() - t0).toFixed(0)}ms`,
          );
        }

        // Brief delay between batches to avoid rate limiting and CPU spikes.
        // Always delay when there's more work, not just for multi-item batches —
        // single-item analysis tasks in a tight loop can still saturate the CPU.
        if (this.queue.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    } finally {
      this.isRunning = false;
      this.status = "idle";
      this.currentTask = undefined;
      this.emitProgress();
      log.info(`[PERF] processQueue END total ${(performance.now() - t0).toFixed(1)}ms`);

      // If items were added while we were finishing (e.g., clear() + processAllPending()
      // happened during our run), restart to pick them up.
      // Only check this.queue — agentDraftBacklog is drained independently by
      // drainAgentDraftBacklog() and would cause infinite recursion here.
      if (this.queue.length > 0) {
        this.processQueue();
      }
    }
  }

  private async processTask(task: PrefetchTask): Promise<void> {
    switch (task.type) {
      case "analysis":
        await this.processAnalysis(task.emailId);
        break;
      case "classify":
        await this.processClassify(task.emailId);
        break;
      case "summary":
        await this.processSummary(task.emailId);
        break;
      case "sender-profile":
        await this.processSenderProfile(task.emailId);
        break;
      case "agent-draft":
        await this.processAgentDraft(task.emailId);
        break;
    }
  }

  private async processSummary(emailId: string): Promise<void> {
    this.processedSummary.add(emailId);
    const email = getEmail(emailId);
    if (!email?.accountId) return;
    await getThreadSummaryLine(email.accountId, email.threadId);
  }

  /** Re-run labeling for inbox emails whose labels were cleared (label set changed). */
  requeueClassification(): void {
    this.processedClassify.clear();
    this.processAllPending().catch((err) => log.error({ err }, "[Prefetch] Relabel failed"));
  }

  private async processClassify(emailId: string): Promise<void> {
    if (!getConfig().backgroundAnalysis || this.processedClassify.has(emailId)) return;
    this.processedClassify.add(emailId);
    const email = getEmail(emailId);
    if (!email?.analysis || email.analysis.classification) return;

    const accounts = getAccounts();
    const account = email.accountId
      ? accounts.find((a) => a.id === email.accountId)
      : (accounts.find((a) => a.isPrimary) ?? accounts[0]);
    const classification = await this.getAnalyzer().classifyOnly(
      {
        id: email.id,
        threadId: email.threadId,
        subject: email.subject,
        from: email.from,
        to: email.to,
        cc: email.cc,
        date: email.date,
        body: email.body ?? "",
        snippet: email.snippet,
      },
      account?.email,
      email.accountId,
    );
    if (!classification) return;
    if (getEmail(emailId)?.analysis?.classification) return;
    if (email.analysis.needsReply)
      classification.labels = classification.labels.filter((l) => l !== "fyi");
    setClassification(emailId, classification);
    const notify = await getNotifyFn();
    notify(emailId);
  }

  private async processAnalysis(emailId: string): Promise<void> {
    if (!getConfig().backgroundAnalysis || this.processedAnalysis.has(emailId)) return;

    const email = getEmail(emailId);
    if (!email) {
      this.processedAnalysis.add(emailId);
      return;
    }

    // If already analyzed (e.g. by autoAnalyzeEmails), still queue sender-profile
    if (email.analysis) {
      this.processedAnalysis.add(emailId);
      const config = getConfig();
      if (config.enableSenderLookup && email.analysis.needsReply) {
        const queuePriority = email.analysis.needsReply ? 10 : 30;
        log.info(
          `[Prefetch] Email ${emailId} already analyzed, queueing sender-profile (priority=${queuePriority})`,
        );
        this.queue.push({
          emailId,
          type: "sender-profile",
          priority: queuePriority,
        });
      }
      return;
    }

    log.info(`[Prefetch] Analyzing email ${emailId}`);

    try {
      const analyzer = this.getAnalyzer();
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

      // Look up user email for the account so the analyzer knows who "the user" is
      const accounts = getAccounts();
      const account = email.accountId
        ? accounts.find((a) => a.id === email.accountId)
        : (accounts.find((a) => a.isPrimary) ?? accounts[0]);
      const userEmail = account?.email;

      const result = await analyzer.analyze(emailForAnalysis, userEmail, email.accountId);
      // A user correction or manual analysis may have completed during the model call.
      if (getEmail(emailId)?.analysis || !getConfig().backgroundAnalysis) return;
      saveAnalysis(emailId, result.needs_reply, result.reason, result.classification);
      this.processedAnalysis.add(emailId);
      this.processedCounts.analysis++;

      log.info(`[Prefetch] Analyzed ${emailId}: needs_reply=${result.needs_reply}`);

      // Notify renderer that this email was analyzed
      const notify = await getNotifyFn();
      notify(emailId);
      notifyIfImportant(email, result);

      // Queue follow-up tasks based on analysis result
      const config = getConfig();

      // Queue sender profile for the email. Priority (needs-reply) emails run
      // before other emails; deduplicate by sender to avoid redundant API calls.
      if (
        config.enableSenderLookup &&
        result.needs_reply &&
        result.classification?.shouldDraft !== false
      ) {
        const senderEmail = this.extractSenderEmail(email.from);

        if (!this.processedSenderProfiles.has(senderEmail)) {
          const queuePriority = result.needs_reply ? 10 : 30;

          if (this.pendingSenderLookups.has(senderEmail)) {
            // Already queued - just add this email to the waiting list
            this.pendingSenderLookups.get(senderEmail)!.push(emailId);
            log.info(
              `[Prefetch] Email ${emailId} added to pending lookup for sender ${senderEmail}`,
            );
          } else {
            // New sender - queue it
            this.pendingSenderLookups.set(senderEmail, [emailId]);
            log.info(
              `[Prefetch] Queueing sender-profile for ${emailId} (sender=${senderEmail}, priority=${queuePriority})`,
            );
            this.queue.push({
              emailId,
              type: "sender-profile",
              priority: queuePriority,
            });
          }
        }
      }

      if (result.needs_reply && (!email.labelIds || email.labelIds.includes("INBOX"))) {
        // Queue agent-mode draft only for inbox emails (skip archived/trashed).
        // Treat NULL labelIds as inbox.
        // Respect autoDraft config: skip if disabled.
        // Deduplicate by thread: only queue the most recent email per thread,
        // since the agent drafting system operates on the whole thread.
        const autoDraftConfig = config.autoDraft;
        const autoDraftAllowed =
          autoDraftConfig?.enabled !== false && eligibleDraft(getEmail(emailId) ?? email);
        if (
          autoDraftAllowed &&
          !this.processedDrafts.has(emailId) &&
          !this.isThreadAlreadyQueuedForDraft(email.threadId) &&
          this.threadAwaitsDraft(email)
        ) {
          this.queue.push({
            emailId,
            type: "agent-draft",
            priority: 5,
          });
        }
      }
    } catch (error) {
      log.error({ err: error }, `[Prefetch] Failed to analyze ${emailId}`);
    }
  }

  private async processSenderProfile(emailId: string): Promise<void> {
    if (!getConfig().enableSenderLookup || !getEmail(emailId)?.analysis?.needsReply) return;
    // All sender lookups are now handled by the extension system
    // This just triggers the extension enrichment which does the actual lookup
    await this.processExtensionEnrichment(emailId);
    this.processedCounts.senderProfile++;
  }

  /**
   * Process extension enrichment for an email
   * This populates the extension_enrichments table used by the sidebar panels
   * Called from background queue - this is where new lookups are triggered
   *
   * Architecture:
   * 1. Queue deduplicates by sender (one task per unique sender)
   * 2. First email triggers actual API lookups via extensionHost
   * 3. After lookup, we call extensionHost for all other waiting emails
   * 4. Those calls are cache hits - each extension handles its own caching
   */
  private async processExtensionEnrichment(emailId: string): Promise<void> {
    if (this.processedExtensionEnrichments.has(emailId)) return;

    const email = getEmail(emailId);
    if (!email) return;

    const senderEmail = this.extractSenderEmail(email.from);

    // Skip if we already processed this sender (another concurrent task handled it)
    if (this.processedSenderProfiles.has(senderEmail)) {
      log.info(`[Prefetch] Skipping ${senderEmail} - already processed by another task`);
      this.processedExtensionEnrichments.add(emailId);
      return;
    }

    log.info(
      `[Prefetch] Running extension enrichment for sender ${senderEmail} (email ${emailId})`,
    );

    try {
      const extensionHost = getExtensionHost();
      // Get thread emails from DB - only the specific thread, scoped to account
      const threadEmails = getEmailsByThread(email.threadId, email.accountId);

      // Background mode: allow new lookups (this is the only place that should trigger API calls)
      await extensionHost.enrichEmail(email, threadEmails, { allowNewLookups: true });

      this.processedSenderProfiles.add(senderEmail);
      this.processedExtensionEnrichments.add(emailId);
      this.processedCounts.extensionEnrichment++;

      // Now trigger enrichment for all other emails waiting for this sender
      // These will be cache hits - each extension handles its own caching.
      // Yield between each to avoid blocking the event loop with back-to-back
      // sync DB reads (getEmail + getEmailsByThread + enrichment cache checks).
      const waitingEmails = this.pendingSenderLookups.get(senderEmail) || [];
      if (waitingEmails.length > 1) {
        let cachedCount = 0;
        for (const waitingEmailId of waitingEmails) {
          if (
            waitingEmailId !== emailId &&
            !this.processedExtensionEnrichments.has(waitingEmailId)
          ) {
            // Yield with a brief delay so IPC handlers, UI updates, and
            // incremental GC can run. setImmediate alone isn't enough — the
            // rapid object allocation from cache-hit processing causes major
            // GC pauses (~1s) when V8 defers collection too long.
            await new Promise((resolve) => setTimeout(resolve, 5));
            const waitingEmail = getEmail(waitingEmailId);
            if (waitingEmail) {
              // allowNewLookups: false means these are cache hits — threadEmails
              // are only used by provider.enrich() which won't be called.
              // Pass empty array to avoid loading full email bodies into memory.
              await extensionHost.enrichEmail(waitingEmail, [], {
                allowNewLookups: false,
              });
              this.processedExtensionEnrichments.add(waitingEmailId);
              cachedCount++;
            }
          }
        }
        log.info(
          `[Prefetch] Enrichment complete for ${senderEmail} (1 lookup + ${cachedCount} cache hits)`,
        );
      } else {
        log.info(`[Prefetch] Enrichment complete for ${senderEmail}`);
      }

      // Clean up pending lookups for this sender
      this.pendingSenderLookups.delete(senderEmail);
    } catch (error) {
      log.error({ err: error }, `[Prefetch] Failed to run extension enrichment for ${senderEmail}`);
      // Clean up pending lookups even on failure
      this.pendingSenderLookups.delete(senderEmail);
    }
  }

  /**
   * Schedule an agent-draft task through the rate-limited pool.
   * Unlike other task types, agent drafts hold conversation state in the worker
   * for the entire duration of the agent run, so we cap concurrency to avoid
   * memory exhaustion.
   */
  private scheduleAgentDraft(task: PrefetchTask): void {
    const email = getEmail(task.emailId);
    if (!email) return;

    // Track in visible queue
    this.agentDraftItems.set(task.emailId, {
      emailId: task.emailId,
      subject: email.subject || "(no subject)",
      from: email.from || "",
      status: "queued",
    });

    this.agentDraftBacklog.push(task);
    this.drainAgentDraftBacklog();
    this.emitProgress();
  }

  /**
   * Start queued agent drafts up to the concurrency limit.
   * Called after scheduling new tasks and after a running task finishes.
   */
  private drainAgentDraftBacklog(): void {
    // Sort backlog by priority
    this.agentDraftBacklog.sort((a, b) => a.priority - b.priority);

    while (
      this.agentDraftBacklog.length > 0 &&
      this.activeAgentDraftCount < PrefetchService.MAX_CONCURRENT_AGENT_DRAFTS
    ) {
      const task = this.agentDraftBacklog.shift()!;
      this.activeAgentDraftCount++;

      // Update status
      const item = this.agentDraftItems.get(task.emailId);
      if (item) {
        item.status = "running";
        item.startedAt = Date.now();
      }
      this.emitProgress();

      this.processAgentDraft(task.emailId)
        .catch((error) => {
          log.error({ err: error }, `[Prefetch] Agent draft pool error for ${task.emailId}`);
        })
        .finally(() => {
          this.activeAgentDraftCount--;
          this.emitProgress();
          this.drainAgentDraftBacklog();
        });
    }
  }

  /**
   * Run an agent-mode draft for an email and await its completion.
   * The agent has access to tools like searchEmails, getSenderProfile, and generateDraft,
   * so it can research context before drafting.
   */
  private async processAgentDraft(emailId: string): Promise<void> {
    // Force-queued items bypass the processedDrafts guard — the DB seed on startup
    // could re-add a previously-completed email to processedDrafts during the window
    // between forceQueueAgentDraft() clearing it and the task actually running.
    if (this.processedDrafts.has(emailId) && !this.forceQueuedDrafts.has(emailId)) return;

    const email = getEmail(emailId);
    if (!email || email.draft) {
      this.processedDrafts.add(emailId);
      this.markAgentDraftDone(emailId, "completed");
      return;
    }

    // Skip emails no longer in the inbox (archived/trashed between queue and processing)
    // Treat emails with no labelIds (NULL in DB) as inbox — matches getInboxEmails query
    if (email.labelIds && !email.labelIds.includes("INBOX")) {
      this.processedDrafts.add(emailId);
      this.markAgentDraftDone(emailId, "completed");
      return;
    }

    // Skip if analysis says no reply needed — unless this was force-queued
    // (e.g., stale draft cleaned up due to third-party reply in the thread).
    const isForceQueued = this.forceQueuedDrafts.has(emailId);
    if (
      getConfig().autoDraft?.enabled === false ||
      email.analysis?.classification?.shouldDraft === false ||
      !this.threadAwaitsDraft(email) ||
      (!isForceQueued && !eligibleDraft(email))
    ) {
      this.processedDrafts.add(emailId);
      this.markAgentDraftDone(emailId, "completed");
      return;
    }
    if (isForceQueued) {
      this.forceQueuedDrafts.delete(emailId);
    }

    log.info(`[Prefetch] Starting agent draft for email ${emailId}`);

    const taskId = buildAutoDraftTaskId(emailId);

    try {
      const config = getConfig();
      let prompt = config.agentDrafterPrompt || DEFAULT_AGENT_DRAFTER_PROMPT;
      if (config.ea) {
        prompt += this.buildEAPromptSuffix(config.ea);
      }

      const accounts = getAccounts();
      if (accounts.length === 0) {
        log.warn(`[Prefetch] No accounts configured — skipping agent draft for ${emailId}`);
        this.processedDrafts.add(emailId);
        this.markAgentDraftDone(emailId, "failed");
        return;
      }
      const account = email.accountId
        ? accounts.find((a) => a.id === email.accountId)
        : (accounts.find((a) => a.isPrimary) ?? accounts[0]);
      const context: AgentContext = {
        accountId: account?.id || "",
        currentEmailId: emailId,
        currentThreadId: email.threadId,
        userEmail: account?.email || "",
        userName: account?.displayName,
        emailSubject: email.subject,
        emailFrom: email.from,
        emailBody: email.body ?? "",
      };

      // Track which taskId is active for this email so we can detect superseded tasks
      this.activeAgentTaskIds.set(emailId, taskId);

      const needsTools =
        (config.agentDrafterPrompt && config.agentDrafterPrompt !== DEFAULT_AGENT_DRAFTER_PROMPT) ||
        config.ea?.enabled ||
        email.attachments?.length ||
        email.analysis?.classification?.labels.some((l) =>
          ["calendar", "action_required"].includes(l),
        ) ||
        /calendar|availability|schedule|meeting|confirm a time/i.test(
          email.subject + " " + email.snippet,
        );
      if (!isForceQueued && !needsTools) {
        const { generateDraftForEmail } = await import("./draft-pipeline");
        await generateDraftForEmail({ emailId, accountId: email.accountId, background: true });
        (await getNotifyFn())(emailId);
        this.processedDrafts.add(emailId);
        this.processedCounts.draft++;
        this.markAgentDraftDone(emailId, "completed");
        this.activeAgentTaskIds.delete(emailId);
        return;
      }
      const providerId = getBackgroundAgentProviderId();
      log.info(`[Prefetch] Agent draft for ${emailId} using provider ${providerId}`);

      // Launch the agent and await its actual completion (not just startup)
      await agentCoordinator.runAgent(taskId, [providerId], prompt, context);
      await agentCoordinator.waitForCompletion(taskId);

      // Link the draft record to the agent task so the trace can be loaded later
      try {
        updateDraftAgentTaskId(emailId, taskId);
      } catch (err) {
        log.warn(
          { err: err },
          `[Prefetch] Failed to link agent task ${taskId} to draft for ${emailId}`,
        );
      }

      this.processedDrafts.add(emailId);
      this.processedCounts.draft++;
      this.markAgentDraftDone(emailId, "completed");
      this.activeAgentTaskIds.delete(emailId);

      log.info(`[Prefetch] Agent draft completed for ${emailId} (taskId=${taskId})`);
    } catch (error) {
      log.error({ err: error }, `[Prefetch] Failed agent draft for ${emailId}`);
      // Only mark as processed if this task hasn't been superseded by a rerun.
      // When drafts:rerun-agent cancels the old task, its catch block runs asynchronously
      // after removeFromProcessedDrafts() has already cleared the email for re-queuing.
      const superseded = this.activeAgentTaskIds.get(emailId) !== taskId;
      if (!superseded) {
        this.processedDrafts.add(emailId);
        this.activeAgentTaskIds.delete(emailId);
        this.markAgentDraftDone(emailId, "failed");
      }
    }
  }

  markAgentDraftDone(emailId: string, status: "completed" | "failed"): void {
    const item = this.agentDraftItems.get(emailId);
    if (item) {
      item.status = status;
      item.completedAt = Date.now();
      // Move to completed log (ring buffer, keep last 50)
      this.completedAgentDraftLog.push({ ...item });
      if (this.completedAgentDraftLog.length > 50) {
        this.completedAgentDraftLog.shift();
      }
      this.agentDraftItems.delete(emailId);
    }
  }

  private extractSenderEmail(from: string): string {
    const match = from.match(/<([^>]+)>/);
    return (match ? match[1] : from).toLowerCase();
  }

  /**
   * Add a progress listener
   */
  onProgress(callback: (progress: PrefetchProgress) => void): () => void {
    this.progressListeners.push(callback);
    // Return unsubscribe function
    return () => {
      const index = this.progressListeners.indexOf(callback);
      if (index >= 0) {
        this.progressListeners.splice(index, 1);
      }
    };
  }

  /**
   * Emit progress to all listeners (throttled to avoid flooding renderer)
   */
  private emitProgress(): void {
    const now = Date.now();

    // If we recently emitted, schedule a delayed emit instead
    if (now - this.lastProgressEmit < PrefetchService.PROGRESS_THROTTLE_MS) {
      if (!this.progressEmitPending) {
        this.progressEmitPending = true;
        const delay = PrefetchService.PROGRESS_THROTTLE_MS - (now - this.lastProgressEmit);
        setTimeout(() => {
          this.progressEmitPending = false;
          this.lastProgressEmit = Date.now();
          this.doEmitProgress();
        }, delay);
      }
      return;
    }

    this.lastProgressEmit = now;
    this.doEmitProgress();
  }

  /**
   * Actually emit progress to listeners
   */
  private doEmitProgress(): void {
    const progress = this.getProgress();
    for (const listener of this.progressListeners) {
      try {
        listener(progress);
      } catch (e) {
        log.error({ err: e }, "[Prefetch] Error in progress listener");
      }
    }
  }

  /**
   * Get current progress
   */
  getProgress(): PrefetchProgress {
    // Build agent draft queue items: active (running/queued) + recent completed
    const activeItems = [...this.agentDraftItems.values()];
    const backlogItems: AgentDraftItem[] = this.agentDraftBacklog
      .filter((t) => !this.agentDraftItems.has(t.emailId))
      .map((t) => {
        const email = getEmail(t.emailId);
        return {
          emailId: t.emailId,
          subject: email?.subject || "(no subject)",
          from: email?.from || "",
          status: "queued" as const,
        };
      });

    const queuedCount = this.agentDraftBacklog.length;
    const runningCount = this.activeAgentDraftCount;
    const completedCount = this.completedAgentDraftLog.filter(
      (i) => i.status === "completed",
    ).length;
    const failedCount = this.completedAgentDraftLog.filter((i) => i.status === "failed").length;

    return {
      status: this.status,
      queueLength: this.queue.length,
      currentTask: this.currentTask
        ? {
            emailId: this.currentTask.emailId,
            type: this.currentTask.type,
          }
        : undefined,
      processed: { ...this.processedCounts },
      agentDrafts: {
        queued: queuedCount,
        running: runningCount,
        completed: completedCount,
        failed: failedCount,
        items: [
          ...activeItems,
          ...backlogItems,
          ...this.completedAgentDraftLog.slice(-10).reverse(),
        ],
      },
    };
  }

  /**
   * Reset caches - call when config changes
   */
  reset(): void {
    this.analyzer = null;
    // Don't reset processed sets - those track what's been done this session
  }

  /**
   * Reset extension enrichment tracking so emails can be re-queued.
   * Call this after an extension completes authentication to re-process
   * all emails that were skipped due to missing credentials.
   */
  resetExtensionEnrichments(): void {
    log.info(
      `[Prefetch] Resetting extension enrichment tracking (was: ${this.processedExtensionEnrichments.size} emails, ${this.processedSenderProfiles.size} senders)`,
    );
    this.processedExtensionEnrichments.clear();
    this.processedSenderProfiles.clear();
    this.pendingSenderLookups.clear();
  }

  /**
   * Remove a single email from the processed-drafts set so it can be re-queued.
   */
  removeFromProcessedDrafts(emailId: string): void {
    this.processedDrafts.delete(emailId);
    // Clear active task tracking so the old task's catch block detects it was superseded
    this.activeAgentTaskIds.delete(emailId);
  }

  addToProcessedDrafts(emailId: string): void {
    this.processedDrafts.add(emailId);
  }

  /**
   * Check if any email from this thread already has an agent draft queued, running,
   * or in backlog. The agent drafting system operates on the whole thread, so we
   * only need one draft per thread.
   *
   * A finished run does not lock the thread: the agent may decide not to write
   * anything, and a later reply must still be able to get a draft. Threads that
   * do have a draft are excluded by threadAwaitsDraft.
   */
  private isThreadAlreadyQueuedForDraft(threadId: string): boolean {
    // Check active/queued items
    for (const [, item] of this.agentDraftItems) {
      const e = getEmail(item.emailId);
      if (e?.threadId === threadId) return true;
    }
    // Check backlog
    for (const task of this.agentDraftBacklog) {
      const e = getEmail(task.emailId);
      if (e?.threadId === threadId) return true;
    }
    // Check main queue
    for (const task of this.queue) {
      if (task.type === "agent-draft") {
        const e = getEmail(task.emailId);
        if (e?.threadId === threadId) return true;
      }
    }
    return false;
  }

  /**
   * Whether this email's thread still needs a draft written against it: the
   * thread has no draft yet, and the email is its newest received message (a
   * thread's draft belongs to that message; a later one's own analysis decides).
   */
  private threadAwaitsDraft(email: DashboardEmail): boolean {
    const date = Date.parse(email.date);
    return !getEmailsByThread(email.threadId, email.accountId).some(
      (e) => e.draft || Date.parse(e.date) > date,
    );
  }

  /**
   * Force-queue an agent draft for an email, bypassing the analysis needsReply gate.
   * Used when a stale draft is cleaned up due to a third-party reply — the user
   * clearly cares about this thread (they had a draft), so we should always re-draft.
   */
  forceQueueAgentDraft(emailId: string): void {
    // Clear processedDrafts since this is an explicit re-queue after draft cleanup.
    // Without this, a previously-processed email would be silently skipped.
    this.processedDrafts.delete(emailId);
    // Skip if already queued/running
    if (this.agentDraftItems.has(emailId)) return;
    if (this.queue.some((t) => t.type === "agent-draft" && t.emailId === emailId)) return;
    if (this.agentDraftBacklog.some((t) => t.emailId === emailId)) return;

    log.info(`[Prefetch] Force-queueing agent draft for ${emailId} (thread received new reply)`);
    this.forceQueuedDrafts.add(emailId);
    this.queue.push({
      emailId,
      type: "agent-draft",
      priority: 5, // High priority — user cares about this thread
    });
    this.processQueue();
  }

  /** Get the active agent taskId for an email (if one is currently running). */
  getActiveAgentTaskId(emailId: string): string | undefined {
    return this.activeAgentTaskIds.get(emailId);
  }

  /** Register a manually-triggered agent draft for dedup tracking. */
  trackManualAgentDraft(emailId: string, taskId: string): void {
    this.activeAgentTaskIds.set(emailId, taskId);
    this.agentDraftItems.set(emailId, {
      emailId,
      subject: "",
      from: "",
      status: "running",
      startedAt: Date.now(),
    });
  }

  /**
   * Build the agent context for drafting a reply to a specific email.
   * Used by the rerun IPC handler (Regenerate), where the user asked for the
   * draft, so the prompt requires one.
   */
  buildAgentDraftContext(
    emailId: string,
  ): { prompt: string; context: AgentContext; taskId: string } | null {
    const email = getEmail(emailId);
    if (!email) return null;

    const config = getConfig();
    let prompt = config.agentDrafterPrompt || DEFAULT_AGENT_DRAFTER_PROMPT;
    if (config.ea) {
      prompt += this.buildEAPromptSuffix(config.ea);
    }
    prompt += REQUIRED_DRAFT_DIRECTIVE;

    const accounts = getAccounts();
    if (accounts.length === 0) return null;
    const account = email.accountId
      ? accounts.find((a) => a.id === email.accountId)
      : (accounts.find((a) => a.isPrimary) ?? accounts[0]);

    const taskId = buildAutoDraftTaskId(emailId);
    const context: AgentContext = {
      accountId: account?.id || "",
      currentEmailId: emailId,
      currentThreadId: email.threadId,
      userEmail: account?.email || "",
      userName: account?.displayName,
      emailSubject: email.subject,
      emailFrom: email.from,
      emailBody: email.body,
    };

    return { prompt, context, taskId };
  }

  /**
   * Clear all state — call on logout or account switch.
   * Resets seededFromDb so the next processAllPending() re-seeds processedDrafts
   * from the DB (the new account's history).
   */
  clear(): void {
    this.clearForRerun();
    this.seededFromDb = false;
  }

  /**
   * Clear in-memory state for a rerun of the pipeline, but keep seededFromDb
   * as-is so the next processAllPending() does NOT re-seed from the DB.
   * Used by "rerun all drafts" and prompt-change flows where the caller has
   * already invalidated the relevant DB state (pending drafts + traces) and
   * wants the pipeline to re-run without the seed re-blocking everything.
   */
  clearForRerun(): void {
    this.reset();
    this.queue = [];
    this.cachedInboxEmails = null;
    this.startupCacheOpen = false;
    this.processedAnalysis.clear();
    this.processedClassify.clear();
    this.processedSenderProfiles.clear();
    this.processedDrafts.clear();
    this.processedExtensionEnrichments.clear();
    this.pendingSenderLookups.clear();
    this.agentDraftBacklog = [];
    this.agentDraftItems.clear();
    this.activeAgentTaskIds.clear();
    this.forceQueuedDrafts.clear();
    this.completedAgentDraftLog = [];
    // Note: activeAgentDraftCount is not reset — running agents finish naturally
    // and their finally() handlers correctly decrement the count
    this.processedCounts = {
      analysis: 0,
      senderProfile: 0,
      draft: 0,
      extensionEnrichment: 0,
    };
    this.emitProgress();
  }

  getStatus(): PrefetchStatus {
    return this.status;
  }

  getQueueLength(): number {
    return this.queue.length;
  }
}

// Singleton instance
export const prefetchService = new PrefetchService();
