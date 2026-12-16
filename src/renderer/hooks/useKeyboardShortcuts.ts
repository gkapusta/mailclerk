import { actOnThread } from "../utils/thread-actions";
import { restoreLocalDraft } from "../utils/restore-draft";
import { replyCommands, sidebarCommand, modalOpen } from "../commands";
import { isWorkView } from "../utils/inbox-views";
import { useEffect, useRef } from "react";
import { useAppStore, useSplitFilteredThreads } from "../store";
import { batchArchive, batchTrash, batchMarkUnread, batchToggleStar } from "./useBatchActions";
import { unsubscribeFromThread } from "../utils/unsubscribe";
import { markNavigationActive } from "./useSyncBuffer";
import { mergeAndThreadSearchResults } from "../utils/searchResults";
import { draftMatchesSplit } from "../utils/split-conditions";

declare global {
  interface Window {
    api: {
      emails: {
        archive: (emailId: string, accountId: string) => Promise<unknown>;
        archiveThread: (threadId: string, accountId: string) => Promise<unknown>;
        trash: (emailId: string, accountId: string) => Promise<unknown>;
        setStarred: (emailId: string, accountId: string, starred: boolean) => Promise<unknown>;
        setRead: (emailId: string, accountId: string, read: boolean) => Promise<unknown>;
      };
      compose: {
        deleteLocalDraft: (draftId: string) => Promise<unknown>;
      };
      sync: {
        now: (accountId: string) => Promise<void>;
      };
    };
  }
}

/** Custom event for navigating between messages within a thread (n/p keys). */
type ThreadNavDirection = "next" | "prev";
export const THREAD_NAV_EVENT = "gmail-thread-nav";

type KeyboardMode = "normal" | "compose" | "search";

// Check if user is typing in an input field
function isInputFocused(): boolean {
  const active = document.activeElement;
  if (!active) return false;
  const tagName = active.tagName.toLowerCase();
  return (
    tagName === "input" ||
    tagName === "textarea" ||
    tagName === "select" ||
    active.getAttribute("contenteditable") === "true" ||
    active.classList.contains("ProseMirror")
  );
}

// Read current keyboard mode directly from store (no closure dependency)
function getKeyboardMode(): KeyboardMode {
  const {
    composeState,
    isInlineReplyOpen,
    isSearchOpen,
    isCommandPaletteOpen,
    isAgentPaletteOpen,
  } = useAppStore.getState();
  if (composeState?.isOpen || isInlineReplyOpen) return "compose";
  if (isSearchOpen || isCommandPaletteOpen || isAgentPaletteOpen) return "search";
  return "normal";
}

interface UseKeyboardShortcutsOptions {
  onToggleShortcutHelp?: () => void;
}

export function useKeyboardShortcuts(options: UseKeyboardShortcutsOptions = {}) {
  // Store onToggleShortcutHelp in a ref so the handler always has the latest
  const onToggleShortcutHelpRef = useRef(options.onToggleShortcutHelp);
  onToggleShortcutHelpRef.current = options.onToggleShortcutHelp;

  // Threads from hook (derived state for navigation order).
  // Uses split-filtered threads so j/k only navigates the current view.
  // Stored in a ref so the keydown handler always reads the latest value
  // without needing to re-register the event listener.
  const { threads } = useSplitFilteredThreads();
  const threadsRef = useRef(threads);
  threadsRef.current = threads;

  // Track "g" prefix for two-key shortcuts (g i, g s, g d, g t)
  const gPrefixRef = useRef(false);
  const gPrefixTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Open find bar and ensure the input is focused — handles the case where
  // the bar is already open but input lost focus (standard Cmd+F UX).
  // The 100ms delay ensures the FindBar component has mounted (React render +
  // commit) before we query the DOM for the input element.
  function openAndFocusFindBar() {
    useAppStore.getState().openFindBar();
    setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>('[data-testid="find-bar-input"]');
      if (input) {
        input.focus();
        input.select();
      }
    }, 100);
  }

  // Single event listener registered once. All state is read fresh from the
  // Zustand store via getState() at keypress time, eliminating stale closures.
  useEffect(() => {
    // True when the mouse moved after the last j/k navigation: 'x' then acts on
    // the hovered row instead of the keyboard cursor.
    let pointerMovedLast = false;

    const handler = (e: KeyboardEvent) => {
      // Read ALL state fresh from the store at keypress time.
      // This is the critical fix: getState() always returns current state,
      // bypassing React's render cycle and avoiding stale closure bugs.
      const state = useAppStore.getState();
      const {
        selectedEmailId,
        selectedThreadId,
        focusedThreadEmailId,
        showSettings,
        viewMode,
        activeSearchQuery,
        activeSearchResults,
        remoteSearchResults,
        emails,
        accounts,
        currentAccountId,
        currentSplitId,
        keyboardBindings,
      } = state;

      const isGmail = keyboardBindings === "gmail";

      // Store actions are stable references — safe to read from getState()
      const {
        setSelectedEmailId,
        setSelectedThreadId,
        openCompose,
        openSearch,
        closeSearch,
        setShowSettings,

        updateEmail,
        setViewMode,
        addEmails,

        clearActiveSearch,
        addUndoAction,
        markThreadAsRead,
      } = state;

      if (e.defaultPrevented || e.isComposing || state.showSnoozeMenu) return;
      if ((e.metaKey || e.ctrlKey) && !showSettings && !document.querySelector("dialog[open]")) {
        if (e.key === "k" || e.key === "j") {
          e.preventDefault();
          if (e.key === "k") state.openCommandPalette();
          else state.setAgentPaletteOpen(true);
          return;
        }
        if (e.key === "l" && !modalOpen()) {
          const refine = document.querySelector<HTMLInputElement>("[data-refine]");
          if (refine) {
            e.preventDefault();
            refine.focus();
            return;
          }
        }
      }
      if (modalOpen()) return;
      if (showSettings) {
        if (e.key === "Escape") {
          e.preventDefault();
          setShowSettings(false);
        }
        return;
      }
      if (
        e.key === "Enter" &&
        e.target instanceof HTMLElement &&
        e.target.closest("button,select,a")
      )
        return;
      const mode = getKeyboardMode();
      const currentThreads = threadsRef.current;
      // In drafts view, scope all thread operations to visible draft threads
      const visibleThreads =
        state.currentSplitId === "__drafts__"
          ? currentThreads.filter((t) => t.draft && t.draft.body)
          : currentThreads;

      // Always allow Escape to close modals or go back in view modes
      if (e.key === "Escape") {
        // Find bar handles its own Escape via a capture-phase window listener.
        // Bail out here to avoid double-action (e.g. closing find bar AND
        // switching view mode) when a synthetic event from an iframe hits window.
        if (state.isFindBarOpen) return;

        // Overlays take priority — always dismissable regardless of compose mode.
        // Without this, compose mode's early return blocks the agent/command palette
        // from closing when compose is also open (e.g. Cmd+J on an open draft).
        if (state.isAgentPaletteOpen) {
          e.preventDefault();
          state.setAgentPaletteOpen(false);
          // Restore focus to compose editor so next Escape properly closes compose
          if (state.composeState?.isOpen) {
            setTimeout(() => document.querySelector<HTMLElement>(".ProseMirror")?.focus(), 0);
          }
          return;
        }
        if (state.isCommandPaletteOpen) {
          e.preventDefault();
          state.closeCommandPalette();
          if (state.composeState?.isOpen) {
            setTimeout(() => document.querySelector<HTMLElement>(".ProseMirror")?.focus(), 0);
          }
          return;
        }
        if (mode === "compose") {
          // New compose: always let the compose component handle Esc (it saves the draft)
          // Reply/forward compose (InlineReply): only defer when input is focused
          // so the first Esc blurs the editor, and the second Esc (unfocused) reaches
          // this handler to navigate back.
          const isNewCompose = state.composeState?.mode === "new";
          if (isNewCompose || isInputFocused()) {
            return;
          }
        }
        if (mode === "search") {
          e.preventDefault();
          closeSearch();
          return;
        }
        // Clear multi-select before other escape actions
        if (state.selectedThreadIds.size > 0) {
          e.preventDefault();
          state.clearSelectedThreads();
          return;
        }
        if (viewMode === "full") {
          // Preserve selectedThreadId/selectedEmailId so the row the user was
          // just viewing stays highlighted in the list and j/k resume from there.
          // focusedThreadEmailId is full-view-only (which message inside a thread
          // is focused), so it's still correct to clear that.
          e.preventDefault();
          useAppStore.setState({
            viewMode: "split",
            focusedThreadEmailId: null,
          });
          return;
        }
        if (activeSearchQuery) {
          e.preventDefault();
          clearActiveSearch();
          return;
        }
        if (selectedEmailId) {
          e.preventDefault();
          setSelectedEmailId(null);
          setSelectedThreadId(null);
          return;
        }
        if (state.selectedDraftId) {
          e.preventDefault();
          state.setSelectedDraftId(null);
          return;
        }
      }

      // Cmd+F (macOS) / Ctrl+F (Linux) for find-in-page
      // Don't intercept Ctrl+F on macOS — it's Emacs cursor-forward in text inputs
      const isMac = navigator.platform.startsWith("Mac");
      if (e.key === "f" && (isMac ? e.metaKey : e.ctrlKey)) {
        e.preventDefault();
        openAndFocusFindBar();
        return;
      }

      // An unfocused inline suggestion must leave thread navigation available.
      if (mode === "compose" && (isInputFocused() || state.composeState?.mode === "new")) {
        return;
      }

      // In search mode, let the search component handle keys
      if (mode === "search") {
        return;
      }

      // Skip if user is typing in an input or the find bar is open
      // (findInPage steals focus to the match, so isInputFocused() may be false
      // even while the user is actively using the find bar)
      if (isInputFocused() || state.isFindBarOpen) {
        return;
      }

      // Cmd+, for settings
      if (e.key === "," && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setShowSettings(true);
        return;
      }

      // Cmd+A: select all threads (only when not viewing search results)
      // In drafts view, only select threads with AI drafts (matching the visible list)
      if ((e.metaKey || e.ctrlKey) && e.key === "a" && !activeSearchQuery) {
        e.preventDefault();
        state.selectAllThreads(visibleThreads.map((t) => t.threadId));
        return;
      }

      // Cmd+U: one-key unsubscribe from the open thread's mailing list
      if ((e.metaKey || e.ctrlKey) && e.key === "u" && selectedThreadId) {
        e.preventDefault();
        unsubscribeFromThread(state.emails.filter((m) => m.threadId === selectedThreadId)).catch(
          (err: unknown) =>
            state.setError(
              `Unsubscribe failed: ${err instanceof Error ? err.message : String(err)}`,
            ),
        );
        return;
      }

      // Let standard modifier shortcuts (Cmd+C, Cmd+V, Cmd+X, etc.) pass through.
      // Cmd/Ctrl always bail — these are OS-level shortcuts.
      if (e.metaKey || e.ctrlKey) {
        return;
      }
      // Alt-only combos bail too (prevent Alt+c from triggering compose, etc.),
      // but Alt+Shift is allowed through for international keyboard character input.
      if (e.altKey && !e.shiftKey) {
        return;
      }

      // Handle "g" prefix for go-to shortcuts
      if (gPrefixRef.current) {
        gPrefixRef.current = false;
        if (gPrefixTimeoutRef.current) {
          clearTimeout(gPrefixTimeoutRef.current);
          gPrefixTimeoutRef.current = null;
        }

        if (e.key === "i") {
          // g i → go to inbox (Important view)
          e.preventDefault();
          state.setCurrentSplitId("__important__");
          // Clear selection — threads ref is stale until next render,
          // so selecting from it would pick from the wrong list.
          setSelectedThreadId(null);
          setSelectedEmailId(null);
          setViewMode("split");
          return;
        }

        if (e.key === "g") {
          // g g → go to top of current list (Vim-style)
          e.preventDefault();
          if (visibleThreads.length > 0) {
            setSelectedThreadId(visibleThreads[0].threadId);
            setSelectedEmailId(visibleThreads[0].latestEmail.id);
          }
          return;
        }

        {
          if (e.key === "b") {
            e.preventDefault();
            document.getElementById("open-briefing")?.click();
            return;
          }
          if (e.key === "d") {
            // g d → go to drafts (Gmail)
            e.preventDefault();
            state.setCurrentSplitId("__drafts__");
            setSelectedThreadId(null);
            setSelectedEmailId(null);
            setViewMode("split");
            return;
          }

          if (e.key === "t") {
            // g t → go to sent (Gmail)
            e.preventDefault();
            state.setCurrentSplitId("__sent__");
            setSelectedThreadId(null);
            setSelectedEmailId(null);
            setViewMode("split");
            return;
          }

          if (e.key === "s" || e.key === "h") {
            // g s → go to snoozed. In Gmail this goes to Starred, but this app
            // doesn't have a dedicated Starred view — Snoozed is the closest match.
            e.preventDefault();
            state.setCurrentSplitId("__snoozed__");
            setSelectedThreadId(null);
            setSelectedEmailId(null);
            setViewMode("split");
            return;
          }
        }

        return;
      }

      // Check for "g" prefix (Cmd/Ctrl always filtered; Alt-only without Shift filtered above)
      if (e.key === "g" && !e.shiftKey) {
        e.preventDefault();
        gPrefixRef.current = true;
        gPrefixTimeoutRef.current = setTimeout(() => {
          gPrefixRef.current = false;
        }, 1000);
        return;
      }

      // --- Helper: navigate list up/down (handles drafts + threads) ---
      const { localDrafts, selectedDraftId } = state;
      const { setSelectedDraftId } = state;

      const navigateList = (direction: "up" | "down") => {
        // Build combined nav list matching visual render order
        const items: (
          | { type: "draft"; draftId: string }
          | { type: "thread"; threadId: string; emailId: string }
        )[] = [];

        // Add drafts if we're in inbox view or drafts view
        const accountDrafts = localDrafts.filter(
          (d) => !currentAccountId || d.accountId === currentAccountId,
        );
        const isDraftsView = currentSplitId === "__drafts__";

        const isSnoozedView = currentSplitId === "__snoozed__";
        const isSentView = currentSplitId === "__sent__";
        if (isDraftsView || (accountDrafts.length > 0 && !isSentView)) {
          let draftsForNav: typeof accountDrafts;
          if (isSnoozedView) {
            draftsForNav = accountDrafts.filter(
              (d) => d.threadId && state.snoozedThreads.has(d.threadId),
            );
          } else {
            // Match EmailList filtering: custom splits filter by conditions, "Other" hides all
            const currentSplit = currentSplitId
              ? state.splits.find((s) => s.id === currentSplitId)
              : undefined;
            if (currentSplit) {
              draftsForNav = accountDrafts.filter((d) => draftMatchesSplit(d, currentSplit));
            } else if (isWorkView(currentSplitId) || currentSplitId === "__other__") {
              draftsForNav = [];
            } else {
              draftsForNav = accountDrafts;
            }
          }
          for (const d of draftsForNav) {
            items.push({ type: "draft", draftId: d.id });
          }
        }

        for (const t of visibleThreads) {
          items.push({ type: "thread", threadId: t.threadId, emailId: t.latestEmail.id });
        }

        if (items.length === 0) return;

        // Find current index
        const currentIndex = items.findIndex((item) => {
          if (item.type === "draft") return item.draftId === selectedDraftId;
          if (item.type === "thread") return item.threadId === selectedThreadId;
          return false;
        });

        let newIndex: number;
        if (direction === "down") {
          newIndex = currentIndex < 0 ? 0 : Math.min(currentIndex + 1, items.length - 1);
        } else {
          newIndex = currentIndex < 0 ? 0 : Math.max(currentIndex - 1, 0);
        }

        const item = items[newIndex];
        if (!item) return;

        if (item.type === "draft") {
          setSelectedDraftId(item.draftId);
          setSelectedEmailId(null);
          setSelectedThreadId(null);
        } else {
          setSelectedDraftId(null);
          if (viewMode === "full") markThreadAsRead(item.threadId);
          setSelectedThreadId(item.threadId);
          setSelectedEmailId(item.emailId);
        }
      };

      // --- Helper: merge+dedup+thread search results (same order as rendered list) ---
      const currentUserEmail = accounts.find(
        (a: { id: string }) => a.id === currentAccountId,
      )?.email;
      const getSearchThreads = () =>
        mergeAndThreadSearchResults(activeSearchResults, remoteSearchResults, currentUserEmail);

      // --- Helper: navigate search results up/down (by thread) ---
      const navigateSearchResults = (direction: "up" | "down") => {
        const threads = getSearchThreads();
        if (threads.length === 0) return;
        const currentIndex = threads.findIndex((t) => t.threadId === selectedThreadId);
        let newIndex: number;
        if (direction === "down") {
          newIndex = currentIndex < 0 ? 0 : Math.min(currentIndex + 1, threads.length - 1);
        } else {
          newIndex = currentIndex < 0 ? 0 : Math.max(currentIndex - 1, 0);
        }
        const thread = threads[newIndex];
        if (thread) {
          addEmails(thread.emails);
          if (viewMode === "full") markThreadAsRead(thread.threadId);
          setSelectedEmailId(thread.latestEmail.id);
          setSelectedThreadId(thread.threadId);
        }
      };

      // --- Helper: mark selected thread as unread ---
      const markSelectedUnread = () => {
        if (!selectedThreadId) return;

        const threadEmails = emails.filter((item) => item.threadId === selectedThreadId);
        if (threadEmails.length === 0) return;

        const threadAccountId = threadEmails[0]?.accountId ?? currentAccountId;
        if (!threadAccountId) return;

        const latestEmail = threadEmails.reduce((a, b) =>
          new Date(a.date).getTime() >= new Date(b.date).getTime() ? a : b,
        );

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

        if (viewMode === "full") {
          setViewMode("split");
        }
      };

      // --- Multi-select state ---
      const {
        selectedThreadIds,
        toggleThreadSelected,
        clearSelectedThreads: _clearSelectedThreads,
        selectAllThreads: _selectAllThreads,
      } = state;
      const isMultiSelect = selectedThreadIds.size > 0;

      // --- 'x': toggle a thread in multi-select ---
      // The row under the mouse wins when the mouse moved after the last j/k,
      // so threads can be picked while skimming with the mouse without opening
      // each one. Otherwise the keyboard cursor's thread.
      const hoveredRow = pointerMovedLast
        ? document.querySelector<HTMLElement>("[data-thread-id]:hover")
        : null;
      const xTarget = hoveredRow?.dataset.threadId ?? selectedThreadId;
      if (e.key === "x" && xTarget) {
        e.preventDefault();
        toggleThreadSelected(xTarget);
        return;
      }

      // --- Shift+J/K/Arrow: extend selection up/down ---
      if (
        e.shiftKey &&
        (e.key === "J" || e.key === "K" || e.key === "ArrowDown" || e.key === "ArrowUp") &&
        !activeSearchQuery
      ) {
        e.preventDefault();
        markNavigationActive();
        pointerMovedLast = false;
        if (visibleThreads.length === 0) return;
        const currentIndex = visibleThreads.findIndex((t) => t.threadId === selectedThreadId);
        if (currentIndex < 0) return;

        const direction = e.key === "J" || e.key === "ArrowDown" ? 1 : -1;
        const nextIndex = currentIndex + direction;
        if (nextIndex < 0 || nextIndex >= visibleThreads.length) return;

        const currentThread = visibleThreads[currentIndex];
        const nextThread = visibleThreads[nextIndex];

        // If no selection yet, select the current thread first as the anchor
        if (selectedThreadIds.size === 0) {
          toggleThreadSelected(currentThread.threadId);
        }

        // Toggle the next thread and move highlight to it
        if (!selectedThreadIds.has(nextThread.threadId)) {
          toggleThreadSelected(nextThread.threadId);
        } else if (selectedThreadIds.has(currentThread.threadId) && selectedThreadIds.size > 1) {
          // Moving back into already-selected territory: deselect current to shrink
          toggleThreadSelected(currentThread.threadId);
        }

        setSelectedThreadId(nextThread.threadId);
        setSelectedEmailId(nextThread.latestEmail.id);
        return;
      }

      // Cycle exactly the rendered sections, including pinned and conditional views.
      const ALL_SENTINEL = "__all__";
      const getOrderedSplitIds = () =>
        Array.from(
          document.querySelectorAll<HTMLElement>("[data-inbox-view]"),
          (el) => el.dataset.inboxView!,
        );

      // --- Helper: navigate to next/prev split tab ---
      const cycleSplit = (direction: "next" | "prev") => {
        const ids = getOrderedSplitIds();
        if (!ids.length) return;
        const currentIdx = ids.indexOf(currentSplitId ?? ALL_SENTINEL);
        const step = direction === "next" ? 1 : -1;
        const nextIdx = (currentIdx + step + ids.length) % ids.length;
        const nextId = ids[nextIdx];
        state.setCurrentSplitId(nextId === ALL_SENTINEL ? null : nextId);
      };

      // Normal mode shortcuts (single-key, no modifiers)
      switch (e.key) {
        // Navigation
        case "j":
        case "ArrowDown":
          // Skip Shift+Arrow — arrow keys don't change e.key when shift is held
          // (unlike j→J), so without this guard Shift+ArrowDown would navigate
          // instead of being a no-op like Shift+J in the switch.
          if (e.shiftKey && e.key.startsWith("Arrow")) break;
          e.preventDefault();
          // Defer any pending sync-driven store updates while navigating
          markNavigationActive();
          pointerMovedLast = false;
          if (activeSearchQuery) {
            navigateSearchResults("down");
          } else {
            navigateList("down");
          }
          break;

        case "k":
        case "ArrowUp":
          if (e.shiftKey && e.key.startsWith("Arrow")) break;
          e.preventDefault();
          markNavigationActive();
          pointerMovedLast = false;
          if (activeSearchQuery) {
            navigateSearchResults("up");
          } else {
            navigateList("up");
          }
          break;

        // n/p: next/prev message within a thread (Gmail only)
        case "n":
          if (isGmail && viewMode === "full" && selectedThreadId) {
            e.preventDefault();
            window.dispatchEvent(
              new CustomEvent(THREAD_NAV_EVENT, { detail: "next" as ThreadNavDirection }),
            );
          }
          break;

        case "p":
          if (isGmail && viewMode === "full" && selectedThreadId) {
            e.preventDefault();
            window.dispatchEvent(
              new CustomEvent(THREAD_NAV_EVENT, { detail: "prev" as ThreadNavDirection }),
            );
          }
          break;

        case "Tab":
          if (
            !isGmail &&
            viewMode === "split" &&
            !activeSearchQuery &&
            !e.altKey &&
            !(e.target instanceof Element && e.target.closest("button,a,select,[tabindex='0']"))
          ) {
            e.preventDefault();
            cycleSplit(e.shiftKey ? "prev" : "next");
          }
          break;
        // ` / ~ : cycle through inbox split tabs (Gmail only)
        case "`":
          if (isGmail) {
            e.preventDefault();
            cycleSplit("next");
          }
          break;
        case "~":
          if (isGmail) {
            e.preventDefault();
            cycleSplit("prev");
          }
          break;

        case "o":
          // "o" is Gmail's open conversation key (Gmail only, same as Enter)
          if (!isGmail) break;
        // falls through to Enter handler

        case "Enter":
          if (activeSearchQuery && viewMode !== "full" && selectedThreadId) {
            const threads = getSearchThreads();
            const thread = threads.find((t) => t.threadId === selectedThreadId);
            if (thread) {
              e.preventDefault();
              addEmails(thread.emails);
              markThreadAsRead(thread.threadId);
              setViewMode("full");
            }
          } else if (selectedDraftId) {
            // Open a selected local draft in compose view
            const draft = localDrafts.find((d) => d.id === selectedDraftId);
            if (draft) {
              e.preventDefault();
              openCompose("new", undefined, restoreLocalDraft(draft));
              setViewMode("full");
            }
          } else if (viewMode === "full" && selectedEmailId) {
            e.preventDefault();
            // If the inline reply editor is already open (e.g. auto-opened draft),
            // focus it instead of opening a new compose that would discard the draft.
            if (state.isInlineReplyOpen || state.composeState?.isOpen) {
              const editor = document.querySelector<HTMLElement>(".ProseMirror");
              editor?.focus();
            } else {
              openCompose("reply-all", focusedThreadEmailId ?? selectedEmailId);
            }
          } else if (selectedThreadId && visibleThreads.length > 0) {
            const thread = visibleThreads.find((t) => t.threadId === selectedThreadId);
            if (thread) {
              e.preventDefault();
              markThreadAsRead(thread.threadId);
              setSelectedEmailId(thread.latestEmail.id);
              setViewMode("full");
            }
          }
          break;

        // Compose actions
        case "c":
          e.preventDefault();
          openCompose("new");
          setViewMode("full");
          break;

        case replyCommands.single.key:
        case "R": {
          // In full view, prefer the focused email within the thread
          const replyTarget = (viewMode === "full" && focusedThreadEmailId) || selectedEmailId;
          if (replyTarget) {
            e.preventDefault();
            openCompose("reply", replyTarget);
          }
          break;
        }

        // Reply all is explicit in both profiles.
        case replyCommands.all.key:
        case "A": {
          if (e.key === "a" && !e.shiftKey) {
            const replyAllTarget = (viewMode === "full" && focusedThreadEmailId) || selectedEmailId;
            if (replyAllTarget) {
              e.preventDefault();
              openCompose("reply-all", replyAllTarget);
            }
          }
          break;
        }

        case "f": {
          const forwardTarget = (viewMode === "full" && focusedThreadEmailId) || selectedEmailId;
          if (forwardTarget) {
            e.preventDefault();
            openCompose("forward", forwardTarget);
          }
          break;
        }

        // Email actions — batch-aware
        case "y":
          // "y" archives in Gmail mode only
          if (!isGmail) break;
        // falls through to "e" handler

        case "e":
          if (isMultiSelect) {
            e.preventDefault();
            batchArchive();
          } else if (selectedEmailId) {
            e.preventDefault();
            actOnThread("archive", visibleThreads);
          }
          break;

        case "#":
        case "3":
          // "#" from Shift+3 — some platforms report e.key as "3" with shiftKey
          if (e.key === "3" && !e.shiftKey) break;
          if (selectedDraftId) {
            e.preventDefault();
            state.removeLocalDraft(selectedDraftId);
            window.api.compose.deleteLocalDraft(selectedDraftId);
            setSelectedDraftId(null);
          } else if (isMultiSelect) {
            e.preventDefault();
            batchTrash();
          } else if (selectedEmailId) {
            e.preventDefault();
            actOnThread("trash", visibleThreads);
          }
          break;

        // Mark as unread — batch-aware
        case "U":
          // Shift+U: Gmail only (lowercase u works in both)
          if (!isGmail) break;
        // falls through to "u" handler

        case "u":
          if (isMultiSelect) {
            e.preventDefault();
            batchMarkUnread();
          } else if (selectedThreadId) {
            e.preventDefault();
            markSelectedUnread();
          }
          break;

        // Shift+I: mark as read and return to list (Gmail only)
        case "I":
          if (isGmail && e.shiftKey) {
            if (selectedThreadId) {
              e.preventDefault();
              markThreadAsRead(selectedThreadId);
              if (viewMode === "full") {
                setViewMode("split");
              }
            }
          }
          break;

        // Star — batch-aware
        case "s":
          if (isMultiSelect) {
            e.preventDefault();
            batchToggleStar();
          } else if (selectedThreadId) {
            e.preventDefault();
            const threadEmails = emails.filter((item) => item.threadId === selectedThreadId);
            if (threadEmails.length === 0) break;
            const threadAccountId = threadEmails[0]?.accountId ?? currentAccountId;
            if (!threadAccountId) break;
            const latestEmail = threadEmails.reduce((a, b) =>
              new Date(a.date).getTime() >= new Date(b.date).getTime() ? a : b,
            );
            const currentLabels = latestEmail.labelIds || ["INBOX"];
            const isStarred = currentLabels.includes("STARRED");
            if (isStarred) {
              // Unstar: remove STARRED from all starred emails in thread
              const starredEmails = threadEmails.filter((item) =>
                item.labelIds?.includes("STARRED"),
              );
              const previousLabels: Record<string, string[]> = {};
              for (const email of starredEmails) {
                const labels = email.labelIds || ["INBOX"];
                previousLabels[email.id] = [...labels];
                state.updateEmail(email.id, {
                  labelIds: labels.filter((l: string) => l !== "STARRED"),
                });
              }
              addUndoAction({
                id: `unstar-${selectedThreadId}-${Date.now()}`,
                type: "unstar",
                threadCount: 1,
                accountId: threadAccountId,
                emails: starredEmails,
                scheduledAt: Date.now(),
                delayMs: 5000,
                previousLabels,
              });
            } else {
              // Star: add STARRED to latest email
              const previousLabels: Record<string, string[]> = {
                [latestEmail.id]: [...currentLabels],
              };
              state.updateEmail(latestEmail.id, { labelIds: [...currentLabels, "STARRED"] });
              addUndoAction({
                id: `star-${selectedThreadId}-${Date.now()}`,
                type: "star",
                threadCount: 1,
                accountId: threadAccountId,
                emails: [latestEmail],
                scheduledAt: Date.now(),
                delayMs: 5000,
                previousLabels,
              });
            }
          }
          break;

        // Snooze (batch-aware: opens snooze menu which handles batch via selectedThreadIds)
        case "h":
          if (isMultiSelect || selectedEmailId) {
            e.preventDefault();
            state.setShowSnoozeMenu(!state.showSnoozeMenu);
          }
          break;

        // Search (exclude Shift+/ which is "?" for help)
        case "/":
          if (!e.shiftKey) {
            e.preventDefault();
            openSearch();
          }
          break;

        // (Cmd+, for settings is handled above, before the switch)

        // Shift+G for bottom
        case "G":
          if (e.shiftKey && visibleThreads.length > 0) {
            e.preventDefault();
            const lastThread = visibleThreads[visibleThreads.length - 1];
            setSelectedThreadId(lastThread.threadId);
            setSelectedEmailId(lastThread.latestEmail.id);
          }
          break;

        // Switch sidebar tab
        case sidebarCommand.key:
          e.preventDefault();
          useAppStore.setState({ sidebarHidden: !state.sidebarHidden });
          break;
        case "b":
          e.preventDefault();
          if (state.sidebarHidden) useAppStore.setState({ sidebarHidden: false });
          else state.cycleSidebarTab();
          break;

        // z: undo last action
        case "z":
          if (!e.shiftKey) {
            e.preventDefault();
            // Trigger the same undo mechanism as Cmd+Z in UndoActionToast
            window.dispatchEvent(
              new KeyboardEvent("keydown", {
                key: "z",
                metaKey: true,
                bubbles: true,
              }),
            );
          }
          break;

        // Shift+N: force refresh/sync current account (Gmail only). In
        // unified mode (currentAccountId === null) sync every account.
        case "N":
          if (isGmail && e.shiftKey) {
            e.preventDefault();
            const syncTargets = currentAccountId ? [currentAccountId] : accounts.map((a) => a.id);
            for (const aid of syncTargets) {
              window.api.sync.now(aid).catch(console.error);
            }
          }
          break;

        // Help
        case "?":
          e.preventDefault();
          onToggleShortcutHelpRef.current?.();
          break;
      }

      // Cmd+K, Cmd+J, Cmd+,, and Cmd+A are handled above, before the switch
    };

    // Chromium fires synthetic mousemoves with zero movement when content
    // scrolls under a still pointer (e.g. j/k scrolling the list); only real
    // pointer motion counts.
    const onMouseMove = (e: MouseEvent) => {
      if (e.movementX !== 0 || e.movementY !== 0) pointerMovedLast = true;
    };

    window.addEventListener("keydown", handler);
    window.addEventListener("mousemove", onMouseMove);
    return () => {
      window.removeEventListener("keydown", handler);
      window.removeEventListener("mousemove", onMouseMove);
      if (gPrefixTimeoutRef.current) {
        clearTimeout(gPrefixTimeoutRef.current);
      }
    };
  }, []);

  // Listen for Cmd+F routed from main process (Electron's default menu
  // captures Cmd+F before the renderer sees it, so the main process
  // intercepts it via before-input-event and sends find:open instead).
  useEffect(() => {
    window.api.find.onOpen(() => {
      openAndFocusFindBar();
    });
    return () => {
      window.api.find.removeOpenListener();
    };
  }, []);

  // Return current mode for components that need it
  return { mode: getKeyboardMode() };
}

// Available shortcuts for help display — varies by binding preset
export function getKeyboardShortcuts(bindings: "superhuman" | "gmail") {
  const isGmail = bindings === "gmail";
  return {
    navigation: [
      { key: "j / ↓", description: "Move down" },
      { key: "k / ↑", description: "Move up" },
      { key: isGmail ? "o / Enter" : "Enter", description: "Open conversation" },
      { key: sidebarCommand.key, description: sidebarCommand.label },
      { key: "Escape", description: "Back / Deselect" },
      ...(isGmail
        ? [
            { key: "n", description: "Next message in thread" },
            { key: "p", description: "Previous message in thread" },
          ]
        : []),
      { key: "g i", description: "Go to inbox" },
      { key: "g g", description: "Go to top" },
      { key: "G", description: "Go to bottom" },
      { key: "g b", description: "Open daily briefing" },
      { key: "g d", description: "Go to drafts" },
      { key: "g t", description: "Go to sent" },
      { key: "g s", description: "Go to snoozed (starred in Gmail)" },
      { key: isGmail ? "` / ~" : "Tab / ⇧Tab", description: "Next / previous section" },
    ],
    actions: [
      { key: isGmail ? "e / y" : "e", description: "Archive" },
      { key: "#", description: "Delete" },
      { key: "u", description: "Mark unread" },
      { key: "⌘U", description: "Unsubscribe" },
      ...(isGmail ? [{ key: "Shift+I", description: "Mark as read" }] : []),
      { key: "s", description: "Star / unstar" },
      { key: "h", description: "Snooze" },
      { key: "z", description: "Undo last action" },
      ...(isGmail ? [{ key: "Shift+N", description: "Refresh" }] : []),
      { key: "x", description: "Select / deselect thread" },
      { key: "Shift+J/K", description: "Extend selection down/up" },
      { key: "Cmd+A", description: "Select all threads" },
    ],
    compose: [
      { key: "c", description: "Compose new email" },
      { key: replyCommands.all.key, description: replyCommands.all.label },
      { key: replyCommands.single.key, description: replyCommands.single.label },
      { key: "f", description: "Forward" },
      { key: "⌘⇧Enter", description: "Send and archive" },
      { key: "⌘L", description: "Refine draft" },
    ],
    search: [
      { key: "/", description: "Open search" },
      { key: "Cmd+F", description: "Find in page" },
      { key: "Cmd+K", description: "Command palette" },
      { key: "Cmd+J", description: "Agent action palette" },
    ],
    other: [
      { key: "b", description: "Switch sidebar tab" },
      { key: "Cmd+,", description: "Settings" },
      { key: "?", description: "Show shortcuts" },
    ],
  };
}
