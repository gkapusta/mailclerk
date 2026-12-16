const acct = {
  id: "a",
  accountId: "a",
  email: "alex@example.org",
  isPrimary: true,
  isConnected: true,
};
const messages = [
  [
    "Katherine Patel",
    "Re: Pricing for the April rollout",
    "Can you confirm the figures before the team meeting on Thursday?",
    ["action_required"],
    true,
  ],
  [
    "Diego Torres",
    "Lunch next week?",
    "Is Thursday good for you? I know this great spot on the corner.",
    [],
    true,
  ],
  [
    "Mira Alvarez",
    "Design review • product launch",
    "Sharing the latest timeline for our December launch. Please review today.",
    ["action_required", "calendar"],
  ],
  [
    "Alex Morgan",
    "Proposal for the studio",
    "I've sent over the new budget breakdown.",
    ["waiting_on"],
  ],
  ["Andrew Lee", "Quarterly review", "Here's my first pass on the Q4 report.", []],
  [
    "Acme Projects",
    "[Studio/web] Improve workspace access and navigation on mobile (#152)",
    "Your review has been requested on this pull request.",
    ["action_required", "fyi"],
  ],
  [
    "Chris Barnes",
    "Re: final illustrations",
    "I’ve uploaded the new versions in the shared folder.",
    [],
  ],
  ["Ella Novak", "Product planning meeting", "Would love your thoughts.", ["action_required"]],
  [
    "Dominique Miller",
    "Billing details",
    "Please take a look at the invoices attached.",
    ["action_required", "receipt"],
  ],
  ["Ada Fisher", "An introduction", "You should meet our new VP of product.", []],
  ["Team Calendar", "Accepted: team dinner", "The invitation was accepted.", ["calendar"]],
  ["The Daily", "Your morning briefing", "In today's issue...", ["newsletter", "fyi"]],
].map(([from, subject, snippet, labels, needsReply], i) => ({
  id: String(i + 1),
  threadId: "t" + i,
  subject,
  from: from + " <sender" + i + "@example.com>",
  to: acct.email,
  accountId: "a",
  date: new Date(Date.now() - (i + 1) * 3200000).toISOString(),
  snippet,
  body: "<p>Hi Alex,</p><p>" + snippet + "</p><p>Best,<br>" + from + "</p>",
  labelIds: i % 3 === 0 ? ["INBOX"] : ["INBOX", "UNREAD"],
  analysis: {
    needsReply: !!needsReply,
    reason: snippet,
    analyzedAt: Date.now(),
    classification: {
      labels,
      decidedBy: "jev",
      replySource: "jev",
      confident: true,
      jevReplyProbability: needsReply ? 0.93 : 0.07,
    },
  },
  draft:
    i === 0
      ? {
          body: "<p>I can confirm the figures on Wednesday afternoon.</p>",
          status: "pending",
          createdAt: Date.now(),
        }
      : undefined,
}));
const map = {
  "gmail.checkAuth": { hasCredentials: true, hasTokens: true, hasLlmProvider: true },
  "sync.init": [acct],
  "accounts.list": [acct],
  "sync.getEmails": messages,
  "sync.getSentEmails": [],
  "settings.get": {
    lastSelectedAccountId: "a",
    inboxDensity: "compact",
    undoSendDelay: 5,
    keyboardBindings: "superhuman",
    summaryMode: "manual",
    featureProviders: {},
    modelConfig: {},
  },
  "reminders.list": [],
  "splits.getAll": ["Need reply", "Act", "Github Watch"].map((name, i) => ({
    name,
    id: "s" + i,
    order: i,
    accountId: "a",
    conditions: [
      {
        type: i === 0 ? "needs_reply" : "auto_label",
        value: i === 1 ? "action_required" : "github",
      },
    ],
    conditionLogic: "and",
  })),
  "theme.get": { preference: "light", resolved: "light" },
  "compose.listLocalDrafts": [],
  "snippets.getAll": [],
  "extensions.getPanels": [
    {
      extensionId: "web-search",
      id: "sender-profile",
      title: "Sender",
      scope: "sender",
      priority: 100,
    },
  ],
  "extensions.getEnrichments": [],
  "extensions.enrichEmail": [],
};
const themeListeners = new Set();
const success = (data) => Promise.resolve({ success: true, data });
function search(query, accountId, limit = 20) {
  const terms = query.toLowerCase().trim().split(/\s+/);
  return messages
    .filter(
      (m) =>
        (!accountId || accountId === m.accountId) &&
        terms.every((term) => {
          const [field, ...value] = term.split(":");
          if (value.length && ["from", "to", "subject"].includes(field))
            return m[field].toLowerCase().includes(value.join(":"));
          return [m.from, m.to, m.subject, m.snippet].join(" ").toLowerCase().includes(term);
        }),
    )
    .slice(0, limit);
}
window.api = new Proxy(
  {},
  {
    get: (_, mod) =>
      new Proxy(
        {},
        {
          get:
            (_, f) =>
            (...args) => {
              const k = mod + "." + f;
              if (k === "theme.onChange") {
                themeListeners.add(args[0]);
                return () => themeListeners.delete(args[0]);
              }
              if (k === "theme.removeAllListeners") return themeListeners.clear();
              if (k === "theme.set") {
                const preference = args[0];
                const resolved =
                  preference === "system"
                    ? matchMedia("(prefers-color-scheme: dark)").matches
                      ? "dark"
                      : "light"
                    : preference;
                map["theme.get"] = { preference, resolved };
                themeListeners.forEach((listener) => listener(map["theme.get"]));
                return success(map["theme.get"]);
              }
              if (k === "search.query")
                return success(search(args[0], args[1]?.accountId, args[1]?.limit));
              if (k === "emails.search") return success(search(...args));
              if (k === "emails.searchRemote") return success({ emails: search(...args) });
              const drafts = map["compose.listLocalDrafts"];
              if (k === "compose.saveLocalDraft" || k === "compose.updateLocalDraft") {
                const now = Date.now();
                const data =
                  args.length === 1
                    ? { id: crypto.randomUUID(), createdAt: now, ...args[0] }
                    : drafts.find((d) => d.id === args[0]);
                if (!data) return Promise.resolve({ success: false, error: "Draft missing" });
                if (args.length === 1) drafts.push(data);
                Object.assign(data, args[1], { updatedAt: now });
                return success({ ...data });
              }
              if (k === "compose.deleteLocalDraft") {
                map["compose.listLocalDrafts"] = drafts.filter((d) => d.id !== args[0]);
                return success();
              }
              if (k === "drafts.save" || k === "analysis.overridePriority") return success();
              if (k === "analysis.routeSender")
                return success(
                  messages
                    .filter((m) => m.id === args[0])
                    .map((m) => ({
                      ...m,
                      analysis: {
                        ...m.analysis,
                        classification: { ...m.analysis.classification, route: args[1] },
                      },
                    })),
                );
              if (f.startsWith("on") || f.startsWith("remove")) return () => {};

              if (k === "emails.getThread")
                return Promise.resolve({
                  success: true,
                  data: messages.filter((m) => m.threadId === args[0]),
                });
              if (k === "settings.set") {
                Object.assign(map["settings.get"], args[0]);
                return Promise.resolve({ success: true });
              }
              if (k === "analysis.threadSummary")
                return Promise.resolve({
                  success: true,
                  data: args[2] ? "Confirm the figures by Thursday." : null,
                });
              if (k === "defaultMailApp.getPending") return Promise.resolve(null);
              return Promise.resolve(
                k in map
                  ? { success: true, data: map[k] }
                  : { success: false, error: "Unavailable in preview" },
              );
            },
        },
      ),
  },
);
window.addEventListener("error", (e) => {
  document.body.append(e.message);
});
