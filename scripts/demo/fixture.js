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
    classification: { labels, decidedBy: "jev" },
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
              if (f.startsWith("on") || f.startsWith("remove")) return () => {};
              let k = mod + "." + f;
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
