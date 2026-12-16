import type { ComposeAttachment } from "../../shared/types";
import { replaceEqualDeep } from "@tanstack/react-query";
import { shareEmail, updateEmails, reconcileAccountEmails } from "../utils/email-updates";

import { create } from "zustand";
import { clearPendingLabelUpdates } from "../hooks-bridge";
import { applyOptimisticReads, addOptimisticReads } from "../optimistic-reads";
import type {
  DashboardEmail,
  ComposeMode,
  OutboxStats,
  InboxSplit,
  Snippet,
  ThemePreference,
  InboxDensity,
  SnoozedEmail,
  ScheduledMessageStats,
  SendMessageOptions,
  LocalDraft,
  LabelDefinition,
} from "../../shared/types";
import { DEFAULT_LABELS } from "../../shared/types";

import type {
  AgentProviderConfig,
  AgentTaskInfo,
  AgentProviderRun,
  ScopedAgentEvent,
  AgentContext,
} from "../../shared/agent-types";

export type SettingsTab =
  | "ai"
  | "general"
  | "accounts"
  | "calendar"
  | "splits"
  | "signatures"
  | "prompts"
  | "style"
  | "assistant"
  | "memories"
  | "queue"
  | "agents"
  | "extensions"
  | "snippets"
  | "labels"
  | "usage";

// Draft content for undo-send restoration or local draft editing
export type RestoredDraft = {
  pendingForward?: LocalDraft["pendingForward"];
  pendingRecipients?: LocalDraft["pendingRecipients"];
  recipientNames?: Record<string, string>;
  remindAt?: number;
  attachments?: ComposeAttachment[];
  from?: string;
  delivery?: UndoSendItem["sendOptions"] & { prepared?: boolean; quotedBody?: string };
  bodyHtml: string;
  bodyText: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  localDraftId?: string; // Set when editing a local_draft (compose_new_email)
  /** When true, skip auto-focusing the compose editor (e.g. auto-opened pre-existing drafts). */
  skipAutoFocus?: boolean;
};

// Compose state
type ComposeState = {
  isOpen: boolean;
  mode: ComposeMode;
  replyToEmailId?: string;
  restoredDraft?: RestoredDraft;
} | null;

// Thread representation - a group of emails with the same threadId.
//
// KEEP IN SYNC: EmailRow's memo comparator (src/renderer/components/EmailRow.tsx)
// does field-level equality on this type to skip re-renders when only the
// thread *object identity* changed (groupByThread rebuilds these on every
// emails mutation). If you add a field here that EmailRow renders, add the
// same field to the comparator — otherwise rows will silently go stale.
export type EmailThread = {
  threadId: string;
  emails: DashboardEmail[];
  latestEmail: DashboardEmail;
  latestReceivedEmail: DashboardEmail;
  latestReceivedDate: number; // Timestamp of latest received (not sent) email, for inbox sorting
  subject: string;
  hasMultipleEmails: boolean;
  // Aggregated status
  isUnread: boolean;
  analysis?: DashboardEmail["analysis"];
  draft?: DashboardEmail["draft"];
  // True when the latest email in the thread is from the user (user already replied)
  userReplied: boolean;
  // Best sender to display (handles edge cases where latestReceivedEmail is from user)
  displaySender: string;
};

// Account representation
export type Account = {
  id: string;
  email: string;
  displayName?: string;
  isPrimary: boolean;
  isConnected: boolean;
};

// Sync status per account
export type SyncStatus = "idle" | "syncing" | "error";

// Agent draft queue item
type AgentDraftItem = {
  emailId: string;
  subject: string;
  from: string;
  priority: string;
  status: "queued" | "running" | "completed" | "failed";
  startedAt?: number;
  completedAt?: number;
};

// Prefetch progress
export type PrefetchProgress = {
  status: "idle" | "running" | "error";
  queueLength: number;
  currentTask?: {
    emailId: string;
    type: "analysis" | "classify" | "sender-profile" | "agent-draft";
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
};

// Undo send queue item
export type UndoSendItem = {
  id: string;
  sendOptions: SendMessageOptions & { accountId: string };
  recipients: string; // Display string e.g. "john@example.com"
  scheduledAt: number; // Timestamp when added
  delayMs: number; // Delay before actual send
  archiveThreadId?: string; // If set, archive this thread after the actual send completes
};

// Undo archive/delete queue item
export type UndoActionItem = {
  id: string;
  type: "archive" | "trash" | "mark-unread" | "star" | "unstar" | "snooze";
  threadCount: number;
  accountId: string;
  emails: DashboardEmail[];
  scheduledAt: number;
  delayMs: number;
  // Preserve actual mailbox membership, including messages present in both lists.
  removedInbox?: DashboardEmail[];
  removedSent?: DashboardEmail[];
  // For label-based actions (mark-unread, star, unstar):
  // Previous labels per email ID for restoration on undo
  previousLabels?: Record<string, string[]>;
  // For snooze undo: thread IDs to unsnooze
  snoozedThreadIds?: string[];
};

export interface AppState {
  emails: DashboardEmail[];
  selectedEmailId: string | null;
  selectedThreadId: string | null;
  // Tracks which email within an open thread the user has focused on (clicked/expanded).
  // Keyboard shortcuts (r, R, f, Enter) act on this email when in full view mode.
  focusedThreadEmailId: string | null;
  expandedThreads: Set<string>;
  isLoading: boolean;
  isAnalyzing: boolean;
  error: string | null;
  // Transient success/info message (e.g. "Unsubscribed"), shown as a toast.
  notice: string | null;
  showSkipped: boolean;
  showSettings: boolean;
  settingsInitialTab: SettingsTab | undefined;

  // Multi-account state
  accounts: Account[];
  currentAccountId: string | null;
  syncStatuses: Map<string, SyncStatus>;

  // Prefetch state
  prefetchProgress: PrefetchProgress;

  // Background sync state (for all-mail sync)

  // Compose state
  composeState: ComposeState;

  // Inline reply state — tracks whether an inline reply form is active,
  // so the global keyboard handler can close it on Escape before navigating away.
  explanationEmailId: string | null;
  isInlineReplyOpen: boolean;
  // Which email the inline reply is targeting. Promoted to the store (from local
  // state) so UndoSendToast can atomically update it when replacing optimistic
  // email IDs, preventing the InlineReply from unmounting.
  inlineReplyToEmailId: string | null;

  // Command palette state
  isCommandPaletteOpen: boolean;

  // Search state
  isSearchOpen: boolean;
  activeSearchRequestId: number;
  activeSearchQuery: string | null;
  activeSearchResults: DashboardEmail[];
  remoteSearchResults: DashboardEmail[];
  remoteSearchStatus: "idle" | "searching" | "complete" | "error";
  remoteSearchError: string | null;
  failedSearchPages: Record<string, string | undefined>;
  remoteSearchNextPageToken: Record<string, string> | null;
  remoteSearchLoadingMore: boolean;

  // View mode state
  viewMode: "split" | "full";

  // Sidebar tab state — which sidebar panel group is active
  sidebarHidden: boolean;
  sidebarTab: "sender" | "email" | "agent";
  availableSidebarTabs: ("sender" | "email" | "agent")[];

  // Network/offline state
  isOnline: boolean;
  outboxStats: OutboxStats;

  // Scheduled send state
  scheduledMessageStats: ScheduledMessageStats;

  // Inbox splits state
  splits: InboxSplit[];
  // Auto label definitions (Settings → Labels); drive Important vs Other
  labelDefinitions: LabelDefinition[];
  currentSplitId: string | null;

  // Snippets state
  snippets: Snippet[];

  // Theme state
  themePreference: ThemePreference;
  resolvedTheme: "light" | "dark";

  // Inbox density state
  inboxDensity: InboxDensity;

  // Keyboard binding preset
  keyboardBindings: "superhuman" | "gmail";

  // Recently replied state — threads keep their position for a grace period after replying
  recentlyRepliedThreadIds: Map<string, number>; // threadId -> timestamp of reply

  // Snooze state
  snoozedThreadIds: Set<string>;
  snoozedThreads: Map<string, SnoozedEmail>; // threadId -> SnoozedEmail
  recentlyUnsnoozedThreadIds: Set<string>; // Threads that just unsnoozed — exempt from exclusive split filtering
  unsnoozedReturnTimes: Map<string, number>; // threadId -> snoozeUntil timestamp (for chronological sorting)
  showSnoozeMenu: boolean;

  // Undo send state
  undoSendDelaySeconds: number;
  undoSendQueue: UndoSendItem[];

  // Send & Archive — when true, the thread is archived after a successful send
  sendAndArchive: boolean;

  // Draft-edit learned notifications
  draftEditLearned: {
    promoted: Array<{ id: string; content: string; scope: string; scopeValue: string | null }>;
    draftMemoriesCreated: number;
    draftMemoryIds: string[];
  } | null;
  // Analysis override learned notifications
  analysisOverrideLearned: {
    promoted: Array<{ id: string; content: string; scope: string; scopeValue: string | null }>;
    draftMemoriesCreated: number;
  } | null;
  highlightMemoryIds: string[];

  // Undo archive/delete state
  undoActionQueue: UndoActionItem[];

  // Auth state — accounts/extensions needing re-authentication
  expiredAccountIds: Set<string>;
  extensionAuthRequired: Map<string, { displayName: string; message?: string }>;
  agentAuthRequired: Map<string, { displayName: string; message?: string }>;

  // Pending removals — email data saved for restoration if offline action fails
  pendingRemovals: Map<string, DashboardEmail[]>;

  // Multi-select state for batch actions
  selectedThreadIds: Set<string>;
  lastSelectedThreadId: string | null; // Anchor for shift-click range selection

  // Agent state
  isAgentPaletteOpen: boolean;
  selectedAgentIds: string[];
  defaultAgentIds: string[];
  availableProviders: AgentProviderConfig[];
  agentTasks: Record<string, AgentTaskInfo>; // keyed by emailId (or "__global__" for non-email tasks)
  agentTaskIdMap: Record<string, string>; // taskId -> emailId (or "__global__")
  globalAgentTaskKey: string | null; // non-null when a non-email agent task is active

  // Local drafts state (new emails composed by agent or user, not tied to threads)
  localDrafts: LocalDraft[];
  selectedDraftId: string | null;

  // Initial sync progress (for progress bar during first sync)
  syncProgress: Record<string, { fetched: number; total: number } | null>;

  // Sent emails state (separate from inbox emails for the Sent view)
  sentEmails: DashboardEmail[];

  setEmails: (emails: DashboardEmail[]) => void;
  // Atomically replace emails for a single account. Use this when refreshing
  // a per-account slice so concurrent refreshes for different accounts don't
  // race on a read-modify-write outside the store. See handleRefresh's
  // fan-out path in unified mode.
  replaceEmailsForAccount: (accountId: string, emails: DashboardEmail[]) => void;
  replaceSentEmailsForAccount: (accountId: string, emails: DashboardEmail[]) => void;
  addEmails: (emails: DashboardEmail[]) => void;
  removeEmails: (emailIds: string[]) => void;
  setSelectedEmailId: (id: string | null) => void;
  setSelectedThreadId: (id: string | null) => void;
  setFocusedThreadEmailId: (id: string | null) => void;
  toggleThreadExpanded: (threadId: string) => void;
  setLoading: (loading: boolean) => void;
  setAnalyzing: (analyzing: boolean) => void;
  setError: (error: string | null) => void;
  setNotice: (notice: string | null) => void;
  setShowSkipped: (show: boolean) => void;
  setShowSettings: (show: boolean, initialTab?: SettingsTab) => void;
  updateEmail: (id: string, updates: Partial<DashboardEmail>) => void;
  // Multi-account actions
  setAccounts: (accounts: Account[]) => void;
  addAccount: (account: Account) => void;
  removeAccount: (accountId: string) => void;
  setCurrentAccountId: (accountId: string | null) => void;
  setSyncStatus: (accountId: string, status: SyncStatus) => void;
  getSyncStatus: (accountId: string) => SyncStatus;

  // Prefetch actions
  setPrefetchProgress: (progress: PrefetchProgress) => void;

  // Background sync actions

  // Compose actions
  openCompose: (mode: ComposeMode, replyToEmailId?: string, restoredDraft?: RestoredDraft) => void;
  closeCompose: () => void;

  // Inline reply actions
  setInlineReplyOpen: (open: boolean) => void;
  setInlineReplyToEmailId: (id: string | null) => void;

  // Command palette actions
  openCommandPalette: () => void;
  closeCommandPalette: () => void;

  // Find-in-page
  isFindBarOpen: boolean;
  openFindBar: () => void;
  closeFindBar: () => void;

  // Search actions
  openSearch: () => void;
  closeSearch: () => void;
  setActiveSearch: (query: string, results: DashboardEmail[]) => void;
  setActiveSearchResults: (results: DashboardEmail[]) => void;
  clearActiveSearch: () => void;
  removeSearchResult: (emailId: string) => void;
  setRemoteSearchResults: (results: DashboardEmail[]) => void;
  setRemoteSearchError: (error: string) => void;
  setRemoteSearching: () => void;
  setRemoteSearchNextPageToken: (token: Record<string, string> | null) => void;
  appendRemoteSearchResults: (results: DashboardEmail[]) => void;
  setRemoteSearchLoadingMore: (loading: boolean) => void;

  // View mode actions
  setViewMode: (mode: "split" | "full") => void;

  // Sidebar tab actions
  setSidebarTab: (tab: "sender" | "email" | "agent") => void;
  cycleSidebarTab: () => void;
  setAvailableSidebarTabs: (tabs: ("sender" | "email" | "agent")[]) => void;

  // Network/offline actions
  setOnline: (online: boolean) => void;
  setOutboxStats: (stats: OutboxStats) => void;

  // Pending removal actions (for offline archive/trash restoration)
  savePendingRemoval: (emailId: string, emails: DashboardEmail[]) => void;
  restorePendingRemoval: (emailId: string) => void;
  clearPendingRemoval: (emailId: string) => void;

  // Multi-select actions
  toggleThreadSelected: (threadId: string) => void;
  setThreadsSelected: (threadIds: string[]) => void;
  clearSelectedThreads: () => void;
  selectAllThreads: (threadIds: string[]) => void;
  setLastSelectedThreadId: (threadId: string | null) => void;

  // Scheduled send actions
  setScheduledMessageStats: (stats: ScheduledMessageStats) => void;

  // Inbox splits actions
  setSplits: (splits: InboxSplit[]) => void;
  setLabelDefinitions: (labels: LabelDefinition[]) => void;
  setCurrentSplitId: (id: string | null) => void;

  // Snippets actions
  setSnippets: (snippets: Snippet[]) => void;

  // Theme actions
  setThemePreference: (preference: ThemePreference) => void;
  setResolvedTheme: (theme: "light" | "dark") => void;

  // Inbox density actions
  setInboxDensity: (density: InboxDensity) => void;
  setKeyboardBindings: (bindings: "superhuman" | "gmail") => void;

  // Recently replied actions
  addRecentlyRepliedThread: (threadId: string) => void;
  removeRecentlyRepliedThread: (threadId: string) => void;

  // Snooze actions
  addSnoozedThread: (snoozedEmail: SnoozedEmail) => void;
  removeSnoozedThread: (threadId: string) => void;
  setSnoozedThreads: (snoozedEmails: SnoozedEmail[]) => void;
  handleThreadUnsnoozed: (threadId: string, returnTime: number) => void;
  addRecentlyUnsnoozedThread: (threadId: string, returnTime?: number) => void;
  removeRecentlyUnsnoozedThread: (threadId: string) => void;
  setShowSnoozeMenu: (show: boolean) => void;

  // Draft-edit learned actions
  setDraftEditLearned: (data: {
    promoted: Array<{ id: string; content: string; scope: string; scopeValue: string | null }>;
    draftMemoriesCreated: number;
    draftMemoryIds: string[];
  }) => void;
  clearDraftEditLearned: () => void;
  // Analysis override learned actions
  setAnalysisOverrideLearned: (data: {
    promoted: Array<{ id: string; content: string; scope: string; scopeValue: string | null }>;
    draftMemoriesCreated: number;
  }) => void;
  clearAnalysisOverrideLearned: () => void;
  setHighlightMemoryIds: (ids: string[]) => void;

  // Undo send actions
  setUndoSendDelay: (seconds: number) => void;
  addUndoSend: (item: UndoSendItem) => void;
  removeUndoSend: (id: string) => void;

  // Send & Archive action
  setSendAndArchive: (enabled: boolean) => void;

  // Undo archive/delete actions
  addUndoAction: (
    item: UndoActionItem,
    advance?: { threadId: string | null; emailId: string | null },
  ) => void;
  removeUndoAction: (id: string) => void;

  // Auth actions
  addExpiredAccount: (accountId: string) => void;
  removeExpiredAccount: (accountId: string) => void;
  addExtensionAuthRequired: (extensionId: string, displayName: string, message?: string) => void;
  removeExtensionAuthRequired: (extensionId: string) => void;
  addAgentAuthRequired: (providerId: string, displayName: string, message?: string) => void;
  removeAgentAuthRequired: (providerId: string) => void;

  // Agent actions
  setAgentPaletteOpen: (open: boolean) => void;
  setSelectedAgentIds: (ids: string[]) => void;
  setDefaultAgentIds: (ids: string[]) => void;
  setAvailableProviders: (providers: AgentProviderConfig[]) => void;
  startAgentTask: (
    taskId: string,
    emailId: string,
    providerIds: string[],
    prompt: string,
    context: AgentContext,
  ) => void;
  followUpAgentTask: (emailId: string, prompt: string) => void;
  appendAgentEvent: (taskId: string, event: ScopedAgentEvent) => void;
  // Replay a full agent trace in a single store update (avoids O(n²) from N individual appendAgentEvent calls)
  replayAgentTrace: (
    taskId: string,
    emailId: string,
    providerIds: string[],
    prompt: string,
    context: AgentContext,
    events: ScopedAgentEvent[],
  ) => void;
  completeAgentTask: (taskId: string) => void;
  cancelAgentTask: (taskId: string) => void;
  updateAgentTaskId: (emailId: string, newTaskId: string) => void;
  getAgentTaskForEmail: (emailId: string) => AgentTaskInfo | undefined;
  setGlobalAgentTaskKey: (key: string | null) => void;

  // Local drafts actions
  setLocalDrafts: (drafts: LocalDraft[]) => void;
  addLocalDraft: (draft: LocalDraft) => void;
  removeLocalDraft: (draftId: string) => void;
  updateLocalDraft: (draftId: string, updates: Partial<LocalDraft>) => void;
  setSelectedDraftId: (id: string | null) => void;

  // Initial sync progress actions
  setSyncProgress: (accountId: string, progress: { fetched: number; total: number } | null) => void;

  // Sent emails actions
  setSentEmails: (emails: DashboardEmail[]) => void;
  addSentEmails: (emails: DashboardEmail[]) => void;

  // Mark-as-read action (imperative — call from Enter/click handlers directly)
  markThreadAsRead: (threadId: string) => void;
}

function clearedSearchState(
  requestId: number,
): Pick<
  AppState,
  | "activeSearchRequestId"
  | "activeSearchQuery"
  | "activeSearchResults"
  | "isSearchOpen"
  | "remoteSearchResults"
  | "remoteSearchStatus"
  | "remoteSearchError"
  | "failedSearchPages"
  | "remoteSearchNextPageToken"
  | "remoteSearchLoadingMore"
> {
  return {
    activeSearchRequestId: requestId + 1,
    activeSearchQuery: null,
    activeSearchResults: [],
    isSearchOpen: false,
    remoteSearchResults: [],
    remoteSearchStatus: "idle",
    remoteSearchError: null,
    remoteSearchNextPageToken: null,
    failedSearchPages: {},
    remoteSearchLoadingMore: false,
  };
}

function excludePendingTrash(emails: DashboardEmail[], queue: UndoActionItem[]) {
  const hidden = new Map<string, Set<string>>();
  for (const item of queue) {
    if (item.type !== "trash") continue;
    const ids = hidden.get(item.accountId) ?? new Set<string>();
    for (const email of item.emails) ids.add(email.id);
    hidden.set(item.accountId, ids);
  }
  return hidden.size
    ? emails.filter((e) => !e.accountId || !hidden.get(e.accountId)?.has(e.id))
    : emails;
}

export const useAppStore = create<AppState>((set, get) => ({
  emails: [],
  selectedEmailId: null,
  selectedThreadId: null,
  focusedThreadEmailId: null,
  expandedThreads: new Set(),
  isLoading: false,
  isAnalyzing: false,
  error: null,
  notice: null,
  showSkipped: false,
  showSettings: false,
  settingsInitialTab: undefined,

  // Multi-account state
  accounts: [],
  currentAccountId: null,
  syncStatuses: new Map(),

  // Prefetch state
  prefetchProgress: {
    status: "idle",
    queueLength: 0,
    processed: { analysis: 0, senderProfile: 0, draft: 0, extensionEnrichment: 0 },
  },

  // Background sync state (for all-mail sync)

  // Initial sync progress
  syncProgress: {},

  // Compose state
  composeState: null,

  // Inline reply state
  explanationEmailId: null,
  isInlineReplyOpen: false,
  inlineReplyToEmailId: null,

  // Command palette state
  isCommandPaletteOpen: false,

  // Find-in-page state
  isFindBarOpen: false,

  // Search state
  isSearchOpen: false,
  activeSearchQuery: null,
  activeSearchRequestId: 0,
  activeSearchResults: [],
  remoteSearchResults: [],
  remoteSearchStatus: "idle",
  remoteSearchError: null,
  remoteSearchNextPageToken: null,
  failedSearchPages: {},
  remoteSearchLoadingMore: false,

  // View mode state - split mode shows sidebar by default
  viewMode: "split",

  // Sidebar tab state
  sidebarHidden: false,
  sidebarTab: "sender",
  availableSidebarTabs: ["sender"],

  // Network/offline state
  isOnline: true,
  outboxStats: { pending: 0, sending: 0, failed: 0, total: 0 },

  // Scheduled send state
  scheduledMessageStats: { scheduled: 0, total: 0 },

  // Inbox splits state
  splits: [],
  labelDefinitions: DEFAULT_LABELS,
  currentSplitId: "__important__",

  // Snippets state
  snippets: [],

  // Theme state
  themePreference: "system",
  resolvedTheme: "light",

  // Inbox density state
  inboxDensity: "compact",

  // Keyboard binding preset
  keyboardBindings: "superhuman",

  // Recently replied state
  recentlyRepliedThreadIds: new Map(),

  // Snooze state
  snoozedThreadIds: new Set(),
  snoozedThreads: new Map(),
  recentlyUnsnoozedThreadIds: new Set(),
  unsnoozedReturnTimes: new Map(),
  showSnoozeMenu: false,

  // Draft-edit learned state
  draftEditLearned: null,
  analysisOverrideLearned: null,
  highlightMemoryIds: [],

  // Undo send state
  undoSendDelaySeconds: 5,
  undoSendQueue: [],

  // Send & Archive
  sendAndArchive: false,

  // Undo archive/delete state
  undoActionQueue: [],

  // Auth state
  expiredAccountIds: new Set(),
  extensionAuthRequired: new Map(),
  agentAuthRequired: new Map(),

  // Pending removals
  pendingRemovals: new Map(),

  // Multi-select state
  selectedThreadIds: new Set(),
  lastSelectedThreadId: null,

  // Agent state
  isAgentPaletteOpen: false,
  selectedAgentIds: [],
  defaultAgentIds: [],
  availableProviders: [],
  agentTasks: {},
  agentTaskIdMap: {},
  globalAgentTaskKey: null,

  // Local drafts
  localDrafts: [],
  selectedDraftId: null,

  // Sent emails
  sentEmails: [],

  setEmails: (emails) => {
    set((state) => {
      // Suppress emails pending in the undo action queue (archive/trash).
      // Any path that replaces the store (DB reload, fetch) could resurrect
      // emails the user just archived/trashed optimistically.
      const pendingIds = new Set<string>();
      for (const action of state.undoActionQueue) {
        if (action.type === "archive" || action.type === "trash") {
          for (const e of action.emails) pendingIds.add(e.id);
        }
      }
      // Also suppress from pendingRemovals (offline queue path)
      for (const arr of state.pendingRemovals.values()) {
        for (const e of arr) pendingIds.add(e.id);
      }
      const filtered = pendingIds.size > 0 ? emails.filter((e) => !pendingIds.has(e.id)) : emails;
      const previous = new Map(state.emails.map((email) => [email.id, email]));
      const patched = replaceEqualDeep(
        state.emails,
        applyOptimisticReads(filtered).map((email) => {
          const existing = previous.get(email.id);
          return existing ? shareEmail(existing, email) : email;
        }),
      );
      if (
        state.viewMode === "full" &&
        state.composeState?.mode !== "new" &&
        state.selectedEmailId &&
        state.emails.some((e) => e.id === state.selectedEmailId) &&
        !patched.some((e) => e.id === state.selectedEmailId)
      ) {
        return {
          emails: patched,
          viewMode: "split" as const,
          selectedEmailId: null,
          selectedThreadId: null,
        };
      }
      return patched === state.emails ? state : { emails: patched };
    });
  },
  replaceEmailsForAccount: (accountId, emails) => {
    // Atomic read-modify-write so concurrent calls (e.g. unified-mode refresh
    // fanning out across accounts) don't race. Keeps the same undo /
    // optimistic-read suppression that setEmails uses.
    set((state) => {
      const pendingIds = new Set<string>();
      for (const action of state.undoActionQueue) {
        if (action.type === "archive" || action.type === "trash") {
          for (const e of action.emails) pendingIds.add(e.id);
        }
      }
      for (const arr of state.pendingRemovals.values()) {
        for (const e of arr) pendingIds.add(e.id);
      }
      const incoming = pendingIds.size > 0 ? emails.filter((e) => !pendingIds.has(e.id)) : emails;
      const patched = reconcileAccountEmails(
        state.emails,
        accountId,
        applyOptimisticReads(incoming),
      );
      if (
        state.viewMode === "full" &&
        state.composeState?.mode !== "new" &&
        state.selectedEmailId &&
        state.emails.some((e) => e.id === state.selectedEmailId) &&
        !patched.some((e) => e.id === state.selectedEmailId)
      ) {
        return {
          emails: patched,
          viewMode: "split" as const,
          selectedEmailId: null,
          selectedThreadId: null,
        };
      }
      return patched === state.emails ? state : { emails: patched };
    });
  },
  replaceSentEmailsForAccount: (accountId, emails) =>
    set((state) => {
      const sentEmails = reconcileAccountEmails(
        state.sentEmails,
        accountId,
        excludePendingTrash(emails, state.undoActionQueue),
      );
      return sentEmails === state.sentEmails ? state : { sentEmails };
    }),
  addEmails: (newEmails) => {
    set((state) => {
      // Suppress emails pending in the undo action queue (archive/trash).
      // Without this, any path that adds emails (DB reload, sync) could
      // resurrect emails the user just archived/trashed optimistically.
      const pendingIds = new Set<string>();
      for (const action of state.undoActionQueue) {
        if (action.type === "archive" || action.type === "trash") {
          for (const e of action.emails) pendingIds.add(e.id);
        }
      }
      for (const arr of state.pendingRemovals.values()) {
        for (const e of arr) pendingIds.add(e.id);
      }
      const filteredNewEmails =
        pendingIds.size > 0 ? newEmails.filter((e) => !pendingIds.has(e.id)) : newEmails;
      const remaining = new Map(filteredNewEmails.map((email) => [email.id, email]));
      let result = state.emails;
      for (let i = 0; i < state.emails.length; i++) {
        const existing = state.emails[i];
        const email = remaining.get(existing.id);
        if (!email) continue;
        remaining.delete(existing.id);
        const next = shareEmail(existing, {
          ...existing,
          ...email,
          ...(existing.analysis && !email.analysis ? { analysis: existing.analysis } : {}),
          ...(existing.draft && !email.draft ? { draft: existing.draft } : {}),
        });
        if (next === existing) continue;
        if (result === state.emails) result = state.emails.slice();
        result[i] = next;
      }
      if (remaining.size > 0) result = [...result, ...remaining.values()];
      result = applyOptimisticReads(result);
      return result === state.emails ? state : { emails: result };
    });
  },
  removeEmails: (emailIds) =>
    set((state) => {
      const idsToRemove = new Set(emailIds);
      const emails = state.emails.filter((e) => !idsToRemove.has(e.id));
      // If removing the currently selected email while in full view, reset to
      // split so the user isn't stuck on a blank detail pane. The explicit
      // undo queue handles its own selection, but direct
      // removeEmails callers (e.g. UndoSendToast undo) may not.
      if (
        state.viewMode === "full" &&
        state.composeState?.mode !== "new" &&
        state.selectedEmailId &&
        idsToRemove.has(state.selectedEmailId)
      ) {
        return {
          emails,
          viewMode: "split" as const,
          selectedEmailId: null,
          selectedThreadId: null,
        };
      }
      return { emails };
    }),
  setSelectedEmailId: (id) => set({ selectedEmailId: id }),
  setSelectedThreadId: (id) =>
    set({
      selectedThreadId: id,
      ...(get().composeState?.mode === "new" ? { composeState: null } : {}),
    }),
  setFocusedThreadEmailId: (id) => set({ focusedThreadEmailId: id }),
  toggleThreadExpanded: (threadId) =>
    set((state) => {
      const newExpanded = new Set(state.expandedThreads);
      if (newExpanded.has(threadId)) {
        newExpanded.delete(threadId);
      } else {
        newExpanded.add(threadId);
      }
      return { expandedThreads: newExpanded };
    }),
  setLoading: (loading) => set({ isLoading: loading }),
  setAnalyzing: (analyzing) => set({ isAnalyzing: analyzing }),
  setError: (error) => set({ error }),
  setNotice: (notice) => set({ notice }),
  setShowSkipped: (show) => set({ showSkipped: show }),
  setShowSettings: (show, initialTab) =>
    set({
      showSettings: show,
      settingsInitialTab: show ? initialTab : undefined,
      highlightMemoryIds: show ? get().highlightMemoryIds : [],
    }),
  updateEmail: (id, updates) =>
    set((state) => {
      const changes = new Map([[id, updates]]);
      const emails = updateEmails(state.emails, changes);
      const sentEmails = updateEmails(state.sentEmails, changes);
      return emails === state.emails && sentEmails === state.sentEmails
        ? state
        : { emails, sentEmails };
    }),
  // Multi-account actions
  setAccounts: (accounts) =>
    set((state) => {
      // Only choose a default on the first account load. Once accounts exist,
      // null is the user's All Inboxes selection and must survive metadata refreshes.
      const currentAccountId =
        state.accounts.length === 0 && state.currentAccountId === null
          ? (accounts.find((a) => a.isPrimary)?.id ?? accounts[0]?.id ?? null)
          : state.currentAccountId;
      const scopeChanged =
        currentAccountId !== state.currentAccountId ||
        (currentAccountId === null &&
          (accounts.length !== state.accounts.length ||
            accounts.some((account) => !state.accounts.some((a) => a.id === account.id))));
      return {
        ...(scopeChanged ? clearedSearchState(state.activeSearchRequestId) : {}),
        accounts,
        currentAccountId,
      };
    }),
  addAccount: (account) =>
    set((state) => {
      const exists = state.accounts.some((a) => a.id === account.id);
      if (exists) return state;
      return {
        ...(state.currentAccountId === null ? clearedSearchState(state.activeSearchRequestId) : {}),
        accounts: [...state.accounts, account],
      };
    }),
  removeAccount: (accountId) =>
    set((state) => {
      const newAccounts = state.accounts.filter((a) => a.id !== accountId);
      const newSyncStatuses = new Map(state.syncStatuses);
      newSyncStatuses.delete(accountId);
      // If removing current account, switch to primary or first
      let newCurrentId = state.currentAccountId;
      if (state.currentAccountId === accountId) {
        newCurrentId = newAccounts.find((a) => a.isPrimary)?.id || newAccounts[0]?.id || null;
      }
      // Drop in-memory emails/sent emails/local drafts for the removed
      // account. The DB cleanup in main happens in removeAccount(accountId),
      // but state.emails / state.sentEmails / state.localDrafts are the
      // source of truth for what the UI renders, so without this the removed
      // account's threads keep rendering until the app restarts.
      const remainingEmails: DashboardEmail[] = [];
      const remainingSentEmails: DashboardEmail[] = [];
      const removedEmailIds = new Set<string>();
      const removedThreadIds = new Set<string>();
      // Walk both emails and sentEmails: a sent-only thread (outgoing
      // message with no reply yet) only exists in sentEmails, so building
      // the removed id sets from state.emails alone would leave its
      // selection pointers stale.
      for (const e of state.emails) {
        if (e.accountId === accountId) {
          removedEmailIds.add(e.id);
          if (e.threadId) removedThreadIds.add(e.threadId);
        } else {
          remainingEmails.push(e);
        }
      }
      for (const e of state.sentEmails) {
        if (e.accountId === accountId) {
          removedEmailIds.add(e.id);
          if (e.threadId) removedThreadIds.add(e.threadId);
        } else {
          remainingSentEmails.push(e);
        }
      }
      const remainingLocalDrafts: LocalDraft[] = [];
      const removedDraftIds = new Set<string>();
      for (const d of state.localDrafts) {
        if (d.accountId === accountId) {
          removedDraftIds.add(d.id);
        } else {
          remainingLocalDrafts.push(d);
        }
      }
      // Clear selection slices that pointed at the removed account's emails/
      // threads/drafts. In unified mode currentAccountId stays null after
      // removal, so the setCurrentAccountId selection-reset path never fires
      // and the right pane would otherwise render a ghost thread or draft.
      const newSelectedThreadIds = new Set<string>();
      for (const tid of state.selectedThreadIds) {
        if (!removedThreadIds.has(tid)) newSelectedThreadIds.add(tid);
      }
      // lastSelectedThreadId is the shift-click range anchor. If the anchor
      // belonged to the removed account, a subsequent shift-click would
      // anchor against a thread that no longer exists.
      const newLastSelectedThreadId =
        state.lastSelectedThreadId && removedThreadIds.has(state.lastSelectedThreadId)
          ? null
          : state.lastSelectedThreadId;
      // Drain pending undo queues for the removed account. UndoActionToast's
      // error-recovery path on a failed batch IPC calls addEmails(failedEmails),
      // which would re-insert this account's emails after the DB is gone.
      // Drop both queues' entries so timers fire on a no-op and the toast
      // never tries to restore them.
      const newUndoActionQueue = state.undoActionQueue.filter((i) => i.accountId !== accountId);
      const newUndoSendQueue = state.undoSendQueue.filter(
        (i) => i.sendOptions.accountId !== accountId,
      );
      return {
        ...(state.currentAccountId === accountId || state.currentAccountId === null
          ? clearedSearchState(state.activeSearchRequestId)
          : {}),
        accounts: newAccounts,
        currentAccountId: newCurrentId,
        syncStatuses: newSyncStatuses,
        emails: remainingEmails,
        sentEmails: remainingSentEmails,
        localDrafts: remainingLocalDrafts,
        selectedEmailId:
          state.selectedEmailId && removedEmailIds.has(state.selectedEmailId)
            ? null
            : state.selectedEmailId,
        selectedThreadId:
          state.selectedThreadId && removedThreadIds.has(state.selectedThreadId)
            ? null
            : state.selectedThreadId,
        focusedThreadEmailId:
          state.focusedThreadEmailId && removedEmailIds.has(state.focusedThreadEmailId)
            ? null
            : state.focusedThreadEmailId,
        selectedThreadIds: newSelectedThreadIds,
        lastSelectedThreadId: newLastSelectedThreadId,
        selectedDraftId:
          state.selectedDraftId && removedDraftIds.has(state.selectedDraftId)
            ? null
            : state.selectedDraftId,
        undoActionQueue: newUndoActionQueue,
        undoSendQueue: newUndoSendQueue,
      };
    }),
  setCurrentAccountId: (accountId) => {
    // Reset account-scoped and conditionally-rendered splits. Only preserve
    // virtual splits that are always visible regardless of account data.
    // Default to __important__ when resetting.
    const ALWAYS_VISIBLE_SPLITS = new Set([
      "__important__",
      "__other__",
      "__sent__",
      "__reply__",
      "__act__",
      "__waiting__",
      "__drafts__",
      "__snoozed__",
    ]);
    const { currentSplitId } = get();
    const nextSplitId =
      currentSplitId !== null && !ALWAYS_VISIBLE_SPLITS.has(currentSplitId)
        ? "__important__"
        : currentSplitId;
    // Reset ALL per-thread selection state, not just selectedEmailId. Leaving
    // selectedThreadId / focusedThreadEmailId / selectedThreadIds pointing at
    // a thread from the previous account causes stale highlight, stale
    // scroll-to-selected attempts, and (in full view) wedges the right pane
    // until the next user action. The multi-select set across accounts is
    // also meaningless — every batch action is scoped per-account.
    set({
      ...(get().currentAccountId !== accountId
        ? clearedSearchState(get().activeSearchRequestId)
        : {}),
      currentAccountId: accountId,
      viewMode: "split",
      composeState: null,
      selectedEmailId: null,
      selectedThreadId: null,
      focusedThreadEmailId: null,
      selectedThreadIds: new Set<string>(),
      selectedDraftId: null,
      globalAgentTaskKey: null,
      currentSplitId: nextSplitId,
    });
    // Persist so unified-vs-account selection survives app restart. Same path
    // as inboxDensity/keyboardBindings. Fire-and-forget; UI already updated.
    void window.api.settings.set({ lastSelectedAccountId: accountId });
  },
  setSyncStatus: (accountId, status) =>
    set((state) => {
      // Skip no-op transitions. The main process flips syncing/idle for
      // every periodic sync tick + every sync.now call across every
      // account, so over a long session this fires hundreds of times per
      // minute. Without this guard, each emit replaces the syncStatuses
      // Map reference and notifies every subscriber.
      if (state.syncStatuses.get(accountId) === status) return state;
      const newStatuses = new Map(state.syncStatuses);
      newStatuses.set(accountId, status);
      return { syncStatuses: newStatuses };
    }),
  getSyncStatus: (accountId) => get().syncStatuses.get(accountId) || "idle",

  // Prefetch actions
  setPrefetchProgress: (progress) => set({ prefetchProgress: progress }),

  // Initial sync progress actions
  setSyncProgress: (accountId, progress) =>
    set((state) => ({
      syncProgress: { ...state.syncProgress, [accountId]: progress },
    })),

  // Compose actions
  openCompose: (mode, replyToEmailId, restoredDraft) => {
    const s = get();
    const target = replyToEmailId
      ? (s.emails.find((e) => e.id === replyToEmailId) ??
        s.sentEmails.find((e) => e.id === replyToEmailId))
      : undefined;
    if (mode !== "new" && !target) {
      s.setNotice("Open the conversation to reply.");
      return;
    }
    if (target && s.viewMode === "split") s.markThreadAsRead(target.threadId);
    set({
      viewMode: "full",
      ...(target && s.selectedThreadId !== target.threadId
        ? { selectedThreadId: target.threadId, selectedEmailId: target.id }
        : {}),
      composeState: { isOpen: true, mode, replyToEmailId, restoredDraft },
    });
  },
  closeCompose: () => set({ composeState: null }),

  // Inline reply actions
  setInlineReplyOpen: (open) => set({ isInlineReplyOpen: open }),
  setInlineReplyToEmailId: (id) => set({ inlineReplyToEmailId: id }),

  // Command palette actions
  openCommandPalette: () =>
    set({ isCommandPaletteOpen: true, isSearchOpen: false, isAgentPaletteOpen: false }),
  closeCommandPalette: () => set({ isCommandPaletteOpen: false }),

  // Find-in-page actions
  openFindBar: () => set({ isFindBarOpen: true }),
  closeFindBar: () => set({ isFindBarOpen: false }),

  // Search actions
  openSearch: () =>
    set({ isSearchOpen: true, isCommandPaletteOpen: false, isAgentPaletteOpen: false }),
  closeSearch: () => set({ isSearchOpen: false }),
  setActiveSearch: (query, results) =>
    set((state) => ({
      activeSearchRequestId: state.activeSearchRequestId + 1,
      selectedThreadIds: new Set<string>(),
      lastSelectedThreadId: null,
      selectedThreadId: null,
      selectedEmailId: null,
      selectedDraftId: null,
      focusedThreadEmailId: null,
      viewMode: "split",
      composeState: null,
      activeSearchQuery: query,
      activeSearchResults: results,
      isSearchOpen: false,
      remoteSearchResults: [],
      remoteSearchStatus: "searching",
      remoteSearchError: null,
      remoteSearchNextPageToken: null,
      failedSearchPages: {},
      remoteSearchLoadingMore: false,
    })),
  setActiveSearchResults: (results) => set({ activeSearchResults: results }),
  clearActiveSearch: () => set((state) => clearedSearchState(state.activeSearchRequestId)),
  removeSearchResult: (emailId) =>
    set((state) => ({
      activeSearchResults: state.activeSearchResults.filter((e) => e.id !== emailId),
      remoteSearchResults: state.remoteSearchResults.filter((e) => e.id !== emailId),
    })),
  setRemoteSearchResults: (results) =>
    set((state) => {
      // Deduplicate against local results
      const localIds = new Set(state.activeSearchResults.map((e) => e.id));
      const uniqueRemote = results.filter((e) => !localIds.has(e.id));
      return {
        remoteSearchResults: uniqueRemote,
        remoteSearchStatus: "complete",
        remoteSearchError: null,
      };
    }),
  setRemoteSearchError: (error) =>
    set({
      remoteSearchStatus: "error",
      remoteSearchError: error,
    }),
  setRemoteSearching: () =>
    set({
      remoteSearchStatus: "searching",
      remoteSearchResults: [],
      remoteSearchError: null,
      remoteSearchNextPageToken: null,
      failedSearchPages: {},
      remoteSearchLoadingMore: false,
    }),
  setRemoteSearchNextPageToken: (token) => set({ remoteSearchNextPageToken: token }),
  appendRemoteSearchResults: (results) =>
    set((state) => {
      // Deduplicate against existing local + remote results
      const existingIds = new Set([
        ...state.activeSearchResults.map((e) => e.id),
        ...state.remoteSearchResults.map((e) => e.id),
      ]);
      const uniqueNew = results.filter((e) => !existingIds.has(e.id));
      return {
        remoteSearchResults: [...state.remoteSearchResults, ...uniqueNew],
      };
    }),
  setRemoteSearchLoadingMore: (loading) => set({ remoteSearchLoadingMore: loading }),

  // View mode actions
  setViewMode: (mode) =>
    set({
      viewMode: mode,
      ...(mode === "split"
        ? { composeState: null, isInlineReplyOpen: false, inlineReplyToEmailId: null }
        : {}),
    }),

  // Sidebar tab actions
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  cycleSidebarTab: () =>
    set((state) => {
      const tabs = state.availableSidebarTabs;
      if (tabs.length <= 1) return state;
      const currentIndex = tabs.indexOf(state.sidebarTab);
      const nextIndex = (currentIndex + 1) % tabs.length;
      return { sidebarTab: tabs[nextIndex] };
    }),
  setAvailableSidebarTabs: (tabs) => set({ availableSidebarTabs: tabs }),

  // Network/offline actions
  setOnline: (online) => set({ isOnline: online }),
  setOutboxStats: (stats) => set({ outboxStats: stats }),

  // Pending removal actions
  savePendingRemoval: (emailId, emails) =>
    set((state) => {
      const next = new Map(state.pendingRemovals);
      next.set(emailId, emails);
      return { pendingRemovals: next };
    }),
  restorePendingRemoval: (emailId) =>
    set((state) => {
      const saved = state.pendingRemovals.get(emailId);
      if (!saved || saved.length === 0) return {};
      const next = new Map(state.pendingRemovals);
      next.delete(emailId);
      const existingIds = new Set(state.emails.map((e) => e.id));
      const toRestore = saved.filter((e) => !existingIds.has(e.id));
      return { pendingRemovals: next, emails: [...state.emails, ...toRestore] };
    }),
  clearPendingRemoval: (emailId) =>
    set((state) => {
      if (!state.pendingRemovals.has(emailId)) return {};
      const next = new Map(state.pendingRemovals);
      next.delete(emailId);
      return { pendingRemovals: next };
    }),

  // Multi-select actions
  toggleThreadSelected: (threadId) =>
    set((state) => {
      const next = new Set(state.selectedThreadIds);
      if (next.has(threadId)) {
        next.delete(threadId);
      } else {
        next.add(threadId);
      }
      return { selectedThreadIds: next, lastSelectedThreadId: threadId };
    }),
  setThreadsSelected: (threadIds) =>
    set(() => ({
      selectedThreadIds: new Set(threadIds),
      lastSelectedThreadId: threadIds.length > 0 ? threadIds[threadIds.length - 1] : null,
    })),
  clearSelectedThreads: () => set({ selectedThreadIds: new Set(), lastSelectedThreadId: null }),
  selectAllThreads: (threadIds) =>
    set(() => ({
      selectedThreadIds: new Set(threadIds),
      lastSelectedThreadId: threadIds.length > 0 ? threadIds[threadIds.length - 1] : null,
    })),
  setLastSelectedThreadId: (threadId) => set({ lastSelectedThreadId: threadId }),

  // Scheduled send actions
  setScheduledMessageStats: (stats) => set({ scheduledMessageStats: stats }),

  // Inbox splits actions
  setSplits: (splits) => set({ splits }),
  setLabelDefinitions: (labelDefinitions) => set({ labelDefinitions }),
  setCurrentSplitId: (id) =>
    set((s) =>
      s.currentSplitId === id && !s.activeSearchQuery
        ? s
        : {
            ...clearedSearchState(s.activeSearchRequestId),
            currentSplitId: id,
            viewMode: "split",
            composeState: null,
            selectedThreadId: null,
            selectedEmailId: null,
            focusedThreadEmailId: null,
            selectedDraftId: null,
            lastSelectedThreadId: null,
            selectedThreadIds: new Set<string>(),
          },
    ),

  // Snippets actions
  setSnippets: (snippets) => set({ snippets }),

  // Theme actions
  setThemePreference: (preference) => set({ themePreference: preference }),
  setResolvedTheme: (theme) => set({ resolvedTheme: theme }),

  // Inbox density actions
  setInboxDensity: (density) => set({ inboxDensity: density }),
  setKeyboardBindings: (bindings) => set({ keyboardBindings: bindings }),

  // Recently replied actions
  addRecentlyRepliedThread: (threadId) =>
    set((state) => {
      const newMap = new Map(state.recentlyRepliedThreadIds);
      newMap.set(threadId, Date.now());
      return { recentlyRepliedThreadIds: newMap };
    }),
  removeRecentlyRepliedThread: (threadId) =>
    set((state) => {
      if (!state.recentlyRepliedThreadIds.has(threadId)) return state;
      const newMap = new Map(state.recentlyRepliedThreadIds);
      newMap.delete(threadId);
      return { recentlyRepliedThreadIds: newMap };
    }),

  // Snooze actions
  addSnoozedThread: (snoozedEmail) =>
    set((state) => {
      const newIds = new Set(state.snoozedThreadIds);
      newIds.add(snoozedEmail.threadId);
      const newMap = new Map(state.snoozedThreads);
      newMap.set(snoozedEmail.threadId, snoozedEmail);
      return { snoozedThreadIds: newIds, snoozedThreads: newMap };
    }),
  removeSnoozedThread: (threadId) =>
    set((state) => {
      const newIds = new Set(state.snoozedThreadIds);
      newIds.delete(threadId);
      const newMap = new Map(state.snoozedThreads);
      newMap.delete(threadId);
      return { snoozedThreadIds: newIds, snoozedThreads: newMap };
    }),
  setSnoozedThreads: (snoozedEmails) =>
    set((state) => {
      const newIds = new Set<string>();
      const newMap = new Map<string, SnoozedEmail>();
      for (const se of snoozedEmails) {
        newIds.add(se.threadId);
        newMap.set(se.threadId, se);
      }
      // Avoid creating new Set reference if contents are identical — prevents
      // useThreadedEmails memo invalidation on EmailList remount.
      const oldIds = state.snoozedThreadIds;
      const sameIds = oldIds.size === newIds.size && [...newIds].every((id) => oldIds.has(id));
      return {
        snoozedThreadIds: sameIds ? oldIds : newIds,
        snoozedThreads: newMap,
      };
    }),
  // Atomic remove-from-snoozed + add-to-recently-unsnoozed in a single set() call
  // to prevent race conditions where separate set() calls could be interleaved
  handleThreadUnsnoozed: (threadId, returnTime) =>
    set((state) => {
      const newSnoozedIds = new Set(state.snoozedThreadIds);
      newSnoozedIds.delete(threadId);
      const newSnoozedMap = new Map(state.snoozedThreads);
      newSnoozedMap.delete(threadId);
      const newRecentIds = new Set(state.recentlyUnsnoozedThreadIds);
      newRecentIds.add(threadId);
      const newReturnTimes = new Map(state.unsnoozedReturnTimes);
      newReturnTimes.set(threadId, returnTime);
      return {
        snoozedThreadIds: newSnoozedIds,
        snoozedThreads: newSnoozedMap,
        recentlyUnsnoozedThreadIds: newRecentIds,
        unsnoozedReturnTimes: newReturnTimes,
      };
    }),
  addRecentlyUnsnoozedThread: (threadId, returnTime) =>
    set((state) => {
      const newIds = new Set(state.recentlyUnsnoozedThreadIds);
      newIds.add(threadId);
      const newTimes = new Map(state.unsnoozedReturnTimes);
      if (returnTime !== undefined) {
        newTimes.set(threadId, returnTime);
      }
      return { recentlyUnsnoozedThreadIds: newIds, unsnoozedReturnTimes: newTimes };
    }),
  removeRecentlyUnsnoozedThread: (threadId) =>
    set((state) => {
      if (!state.recentlyUnsnoozedThreadIds.has(threadId)) return state;
      const newIds = new Set(state.recentlyUnsnoozedThreadIds);
      newIds.delete(threadId);
      const newTimes = new Map(state.unsnoozedReturnTimes);
      newTimes.delete(threadId);
      return { recentlyUnsnoozedThreadIds: newIds, unsnoozedReturnTimes: newTimes };
    }),
  setShowSnoozeMenu: (show) => set({ showSnoozeMenu: show }),

  // Draft-edit learned actions
  setDraftEditLearned: (data) => set({ draftEditLearned: data }),
  clearDraftEditLearned: () => set({ draftEditLearned: null }),
  // Analysis override learned actions
  setAnalysisOverrideLearned: (data) => set({ analysisOverrideLearned: data }),
  clearAnalysisOverrideLearned: () => set({ analysisOverrideLearned: null }),
  setHighlightMemoryIds: (ids) => set({ highlightMemoryIds: ids }),

  // Undo send actions
  setUndoSendDelay: (seconds) => set({ undoSendDelaySeconds: seconds }),
  setSendAndArchive: (enabled) => set({ sendAndArchive: enabled }),
  addUndoSend: (item) => set((state) => ({ undoSendQueue: [...state.undoSendQueue, item] })),
  removeUndoSend: (id) =>
    set((state) => ({ undoSendQueue: state.undoSendQueue.filter((i) => i.id !== id) })),

  // Undo archive/delete actions — merges rapid-fire operations of the same
  // type into a single undo action so one toast shows "N threads archived"
  // instead of stacking separate toasts. The timer resets on each merge so
  // you get 5s after the last action. Different types (e.g. archive then
  // trash) or different accounts remain separate items.
  addUndoAction: (action, advance) =>
    set((state) => {
      const item = { ...action };
      const changes: Partial<AppState> = {};
      if (item.type === "trash" || item.type === "archive") {
        const ids = new Set(item.emails.map((e) => e.id));
        const affected = (e: DashboardEmail) => e.accountId === item.accountId && ids.has(e.id);
        item.removedInbox = state.emails.filter(affected);
        changes.emails = state.emails.filter((e) => !affected(e));
        if (item.type === "trash") {
          item.removedSent = state.sentEmails.filter(affected);
          changes.sentEmails = state.sentEmails.filter((e) => !affected(e));
        }
        if (advance) {
          changes.selectedThreadId = advance.threadId;
          changes.selectedEmailId = advance.emailId;
        } else if (
          state.viewMode === "full" &&
          state.composeState?.mode !== "new" &&
          state.selectedEmailId &&
          ids.has(state.selectedEmailId)
        ) {
          changes.viewMode = "split";
          changes.selectedThreadId = null;
          changes.selectedEmailId = null;
        }
      }
      const existing = state.undoActionQueue.find(
        (i) =>
          i.type === item.type &&
          i.accountId === item.accountId &&
          // Don't merge into an item whose timer has already elapsed —
          // it is executing or about to execute; treat the new press as a fresh action.
          i.scheduledAt + i.delayMs > Date.now(),
      );
      if (existing) {
        const merged: UndoActionItem = {
          ...existing,
          emails: [...existing.emails, ...item.emails],
          removedInbox: [...(existing.removedInbox ?? []), ...(item.removedInbox ?? [])],
          removedSent: [...(existing.removedSent ?? []), ...(item.removedSent ?? [])],
          threadCount: existing.threadCount + item.threadCount,
          scheduledAt: Date.now(),
          previousLabels:
            existing.previousLabels || item.previousLabels
              ? { ...(existing.previousLabels || {}), ...(item.previousLabels || {}) }
              : undefined,
          snoozedThreadIds:
            existing.snoozedThreadIds || item.snoozedThreadIds
              ? [...(existing.snoozedThreadIds || []), ...(item.snoozedThreadIds || [])]
              : undefined,
        };
        return {
          ...changes,
          undoActionQueue: state.undoActionQueue.map((i) => (i.id === existing.id ? merged : i)),
        };
      }
      return { ...changes, undoActionQueue: [...state.undoActionQueue, item] };
    }),
  removeUndoAction: (id) =>
    set((state) => ({ undoActionQueue: state.undoActionQueue.filter((i) => i.id !== id) })),

  // Auth actions
  addExpiredAccount: (accountId) =>
    set((state) => {
      const newSet = new Set(state.expiredAccountIds);
      newSet.add(accountId);
      return { expiredAccountIds: newSet };
    }),
  removeExpiredAccount: (accountId) =>
    set((state) => {
      const newSet = new Set(state.expiredAccountIds);
      newSet.delete(accountId);
      return { expiredAccountIds: newSet };
    }),
  addExtensionAuthRequired: (extensionId, displayName, message) =>
    set((state) => {
      const newMap = new Map(state.extensionAuthRequired);
      newMap.set(extensionId, { displayName, message });
      return { extensionAuthRequired: newMap };
    }),
  removeExtensionAuthRequired: (extensionId) =>
    set((state) => {
      const newMap = new Map(state.extensionAuthRequired);
      newMap.delete(extensionId);
      return { extensionAuthRequired: newMap };
    }),
  addAgentAuthRequired: (providerId, displayName, message) =>
    set((state) => {
      const newMap = new Map(state.agentAuthRequired);
      newMap.set(providerId, { displayName, message });
      return { agentAuthRequired: newMap };
    }),
  removeAgentAuthRequired: (providerId) =>
    set((state) => {
      const newMap = new Map(state.agentAuthRequired);
      newMap.delete(providerId);
      return { agentAuthRequired: newMap };
    }),

  // Agent actions
  setAgentPaletteOpen: (open) =>
    set({
      isAgentPaletteOpen: open,
      ...(open ? { isSearchOpen: false, isCommandPaletteOpen: false } : {}),
    }),
  setSelectedAgentIds: (ids) => set({ selectedAgentIds: ids }),
  setDefaultAgentIds: (ids) => set({ defaultAgentIds: ids }),
  setAvailableProviders: (providers) => set({ availableProviders: providers }),

  startAgentTask: (taskId, emailId, providerIds, prompt, context) => {
    const runs: Record<string, AgentProviderRun> = {};
    for (const id of providerIds) {
      runs[id] = { status: "running", events: [] };
    }
    set((state) => {
      // Clean up old taskId mapping for this email to prevent stale event routing
      const newMap = { ...state.agentTaskIdMap };
      const oldTask = state.agentTasks[emailId];
      if (oldTask) {
        delete newMap[oldTask.taskId];
      }
      newMap[taskId] = emailId;
      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { taskId, emailId, providerIds, prompt, context, status: "running", runs },
        },
        agentTaskIdMap: newMap,
        sidebarTab: "agent" as const,
      };
    });
  },

  followUpAgentTask: (emailId, prompt) =>
    set((state) => {
      const task = state.agentTasks[emailId];
      if (!task) return {};

      // Extract providerConversationIds from runs and persist in context
      // so they survive across follow-up cycles
      const providerConversationIds: Record<string, string> = {
        ...task.context.providerConversationIds,
      };

      const updatedRuns = { ...task.runs };
      for (const [id, run] of Object.entries(updatedRuns)) {
        if (run.providerConversationId) {
          providerConversationIds[id] = run.providerConversationId;
        }
        updatedRuns[id] = {
          ...run,
          status: "running",
          events: [...run.events, { type: "user_message" as const, text: prompt, providerId: id }],
        };
      }

      const updatedContext = {
        ...task.context,
        providerConversationIds,
      };

      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { ...task, status: "running", context: updatedContext, runs: updatedRuns },
        },
      };
    }),

  appendAgentEvent: (taskId, event) =>
    set((state) => {
      const emailId = state.agentTaskIdMap[taskId];
      if (!emailId) return {};

      const task = state.agentTasks[emailId];
      if (!task) return {};

      const providerId = event.providerId ?? task.providerIds[0];
      if (!providerId) return {};

      const run = task.runs[providerId];
      if (!run) return {};

      const updatedRun: AgentProviderRun = { ...run, events: [...run.events, event] };

      // Capture remote conversation ID for follow-ups
      if (event.providerConversationId) {
        updatedRun.providerConversationId = event.providerConversationId;
      }

      // Nested sub-agent events (nestedRunId set) are appended to the events
      // array for rendering inside the parent tool call card, but must NOT
      // change the parent run's status — the sub-agent completing doesn't
      // mean the orchestrating agent (e.g. Claude) is done.
      if (!event.nestedRunId) {
        if (event.type === "confirmation_required") {
          updatedRun.pendingConfirmation = {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            description: event.description,
            input: event.input,
          };
          updatedRun.status = "pending_approval";
        } else if (event.type === "state") {
          updatedRun.status = event.state;
          if (event.state !== "pending_approval") {
            updatedRun.pendingConfirmation = undefined;
          }
        } else if (event.type === "error") {
          updatedRun.status = "failed";
        } else if (event.type === "done") {
          updatedRun.status = "completed";
        }
      }

      const updatedRuns = { ...task.runs, [providerId]: updatedRun };

      // Derive overall task status from all runs
      const allRuns = Object.values(updatedRuns);
      let taskStatus = task.status;
      if (allRuns.every((r) => r.status === "completed")) {
        taskStatus = "completed";
      } else if (allRuns.some((r) => r.status === "failed")) {
        taskStatus = "failed";
      } else if (allRuns.some((r) => r.status === "pending_approval")) {
        taskStatus = "pending_approval";
      }

      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { ...task, runs: updatedRuns, status: taskStatus },
        },
      };
    }),

  replayAgentTrace: (taskId, emailId, providerIds, prompt, context, events) =>
    set((state) => {
      // Build runs with all events in one pass (avoids N separate appendAgentEvent calls)
      const runs: Record<string, AgentProviderRun> = {};
      for (const id of providerIds) {
        runs[id] = { status: "running", events: [] };
      }

      // Truncate large string values in events to prevent storing 100MB+ of
      // email body data. The full data lives in the DB; this is just for display.
      const MAX_STR_LEN = 5_000;
      const truncateValue = (val: unknown): unknown => {
        if (typeof val === "string") {
          return val.length > MAX_STR_LEN ? val.slice(0, MAX_STR_LEN) + "\n…[truncated]" : val;
        }
        if (Array.isArray(val)) return val.map(truncateValue);
        if (val && typeof val === "object") {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(val)) {
            out[k] = truncateValue(v);
          }
          return out;
        }
        return val;
      };

      for (const rawEvent of events) {
        // Shallow-clone and truncate large payloads in tool_call_start/end events
        let event = rawEvent;
        if (rawEvent.type === "tool_call_start" && rawEvent.input) {
          event = { ...rawEvent, input: truncateValue(rawEvent.input) };
        } else if (rawEvent.type === "tool_call_end" && rawEvent.result !== undefined) {
          event = { ...rawEvent, result: truncateValue(rawEvent.result) };
        }
        const providerId = event.providerId ?? providerIds[0];
        if (!providerId || !runs[providerId]) continue;
        const run = runs[providerId];
        run.events.push(event);

        if (event.providerConversationId) {
          run.providerConversationId = event.providerConversationId;
        }

        if (!event.nestedRunId) {
          if (event.type === "confirmation_required") {
            run.pendingConfirmation = {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              description: event.description,
              input: event.input,
            };
            run.status = "pending_approval";
          } else if (event.type === "state") {
            run.status = event.state;
            if (event.state !== "pending_approval") {
              run.pendingConfirmation = undefined;
            }
          } else if (event.type === "error") {
            run.status = "failed";
          } else if (event.type === "done") {
            run.status = "completed";
          }
        }
      }

      // Derive overall task status
      const allRuns = Object.values(runs);
      let taskStatus: AgentTaskInfo["status"] = "running";
      if (allRuns.every((r) => r.status === "completed")) {
        taskStatus = "completed";
      } else if (allRuns.some((r) => r.status === "failed")) {
        taskStatus = "failed";
      } else if (allRuns.some((r) => r.status === "pending_approval")) {
        taskStatus = "pending_approval";
      }

      // Clean up old taskId mapping
      const newMap = { ...state.agentTaskIdMap };
      const oldTask = state.agentTasks[emailId];
      if (oldTask) {
        delete newMap[oldTask.taskId];
      }
      newMap[taskId] = emailId;

      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { taskId, emailId, providerIds, prompt, context, status: taskStatus, runs },
        },
        agentTaskIdMap: newMap,
        sidebarTab: "agent" as const,
      };
    }),

  completeAgentTask: (taskId) =>
    set((state) => {
      const emailId = state.agentTaskIdMap[taskId];
      if (!emailId) return {};

      const task = state.agentTasks[emailId];
      if (!task || task.status === "completed") return {};

      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { ...task, status: "completed" },
        },
        // Keep globalAgentTaskKey so the user can return to the completed task
        // from the inbox view (Esc back to no-email-selected state).
      };
    }),

  cancelAgentTask: (taskId) =>
    set((state) => {
      const emailId = state.agentTaskIdMap[taskId];
      if (!emailId) return {};

      const task = state.agentTasks[emailId];
      if (!task || task.status === "cancelled" || task.status === "completed") return {};

      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { ...task, status: "cancelled" },
        },
        // Keep globalAgentTaskKey so the user can return to the cancelled task
      };
    }),

  updateAgentTaskId: (emailId, newTaskId) =>
    set((state) => {
      const task = state.agentTasks[emailId];
      if (!task) return {};
      // Remove old mapping, add new one
      const { [task.taskId]: _, ...restMap } = state.agentTaskIdMap;
      return {
        agentTasks: {
          ...state.agentTasks,
          [emailId]: { ...task, taskId: newTaskId },
        },
        agentTaskIdMap: { ...restMap, [newTaskId]: emailId },
      };
    }),

  getAgentTaskForEmail: (emailId) => get().agentTasks[emailId],
  setGlobalAgentTaskKey: (key) => set({ globalAgentTaskKey: key }),

  // Local drafts actions
  setLocalDrafts: (drafts) => set({ localDrafts: drafts }),
  addLocalDraft: (draft) =>
    set((state) => ({
      localDrafts: [draft, ...state.localDrafts.filter((d) => d.id !== draft.id)],
    })),
  removeLocalDraft: (draftId) =>
    set((state) => ({ localDrafts: state.localDrafts.filter((d) => d.id !== draftId) })),
  updateLocalDraft: (draftId, updates) =>
    set((state) => ({
      localDrafts: state.localDrafts.map((d) => (d.id === draftId ? { ...d, ...updates } : d)),
    })),
  setSelectedDraftId: (id) => set({ selectedDraftId: id }),

  // Sent emails actions
  setSentEmails: (emails) =>
    set((state) => ({ sentEmails: excludePendingTrash(emails, state.undoActionQueue) })),
  addSentEmails: (newEmails) =>
    set((state) => {
      const existingIds = new Set(state.sentEmails.map((e) => e.id));
      const uniqueNew = excludePendingTrash(newEmails, state.undoActionQueue).filter(
        (e) => !existingIds.has(e.id),
      );
      if (uniqueNew.length === 0) return state;
      return { sentEmails: [...uniqueNew, ...state.sentEmails] };
    }),

  markThreadAsRead: (threadId) => {
    const state = get();
    const threadEmails = state.emails.filter((e) => e.threadId === threadId);
    const unreadEmails = threadEmails.filter((e) => e.labelIds?.includes("UNREAD"));
    if (unreadEmails.length === 0) return;

    // Derive the target account from the thread itself, not from the global
    // currentAccountId. In unified ("All Inboxes") mode currentAccountId is
    // null, so the previous early-return broke the most fundamental
    // interaction (opening an email in unified mode wouldn't mark it read on
    // Gmail). The thread's emails always carry their owning accountId.
    const accountId = state.currentAccountId ?? threadEmails[0]?.accountId;
    if (!accountId) return;

    const unreadIds = new Set(unreadEmails.map((e) => e.id));

    // Register these IDs as optimistically read. This guard persists across
    // ANY store mutation (setEmails, addEmails, sync buffer flush) so stale
    // data from the DB or sync events can never revert the mark-as-read.
    addOptimisticReads(unreadIds);

    // Also clear any already-buffered stale label updates in the sync buffer.
    clearPendingLabelUpdates(unreadIds);

    // Optimistic store update — synchronous, before any rendering
    set((s) => ({
      emails: s.emails.map((email) =>
        unreadIds.has(email.id)
          ? { ...email, labelIds: (email.labelIds || ["INBOX"]).filter((l) => l !== "UNREAD") }
          : email,
      ),
      sentEmails: s.sentEmails.map((email) =>
        unreadIds.has(email.id)
          ? { ...email, labelIds: (email.labelIds || ["INBOX"]).filter((l) => l !== "UNREAD") }
          : email,
      ),
    }));

    // Fire-and-forget Gmail API calls. Route each per its own account so a
    // unified-view thread on account B uses B's credentials, not whatever
    // happened to be selected globally.
    for (const email of unreadEmails) {
      const emailAccountId = email.accountId ?? accountId;
      window.api.emails.setRead(email.id, emailAccountId, true).catch((err: Error) => {
        console.error("Failed to mark email as read:", err);
      });
    }
  },
}));

// Expose store for E2E tests
if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__ZUSTAND_STORE__ = useAppStore;
}

export * from "./threads";
