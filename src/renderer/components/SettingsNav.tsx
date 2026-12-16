import { useState } from "react";
import { useAppStore, type SettingsTab } from "../store";
const groups: { name: string; items: [SettingsTab, string, string][] }[] = [
  {
    name: "Mail",
    items: [
      [
        "general",
        "General",
        "theme light dark appearance density keyboard shortcuts undo send archive",
      ],
      ["accounts", "Accounts", "gmail email"],
      ["calendar", "Calendar", "meetings"],
      ["splits", "Inbox views", "splits filters"],
      ["labels", "Labels", "important other routing categories"],
      ["signatures", "Signatures", "compose"],
      ["snippets", "Snippets", "templates"],
    ],
  },
  {
    name: "AI",
    items: [
      [
        "ai",
        "AI preferences",
        "Jev models providers OpenRouter Codex Claude classification triage drafts background sender lookup summaries privacy sync gmail",
      ],
      ["style", "Writing style", "voice tone"],
      ["memories", "Memories", "corrections learning"],
      ["assistant", "Assistant", "ea scheduling"],
      ["usage", "Usage & cost", "costs latency billing"],
    ],
  },
  {
    name: "Advanced",
    items: [
      ["prompts", "Prompts", "instructions rules"],
      ["agents", "Agent tools", "mcp browser cli"],
      ["extensions", "Extensions", "plugins"],
      ["queue", "Background queue", "tasks processing"],
    ],
  },
];
export function SettingsNav({
  active,
  change,
}: {
  active: SettingsTab;
  change: (tab: SettingsTab) => void;
}) {
  const [query, setQuery] = useState("");
  const running = useAppStore((s) => s.prefetchProgress.queueLength);
  const sections = groups
    .map((g) => ({
      ...g,
      items: g.items.filter((i) =>
        [g.name, ...i].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
      ),
    }))
    .filter((g) => g.items.length);
  return (
    <nav
      aria-label="Settings"
      className="w-52 shrink-0 border-r border-gray-200 bg-white p-3 overflow-y-auto dark:border-gray-700 dark:bg-gray-800"
    >
      <input
        type="search"
        aria-label="Search settings"
        value={query}
        placeholder="Search settings"
        className="w-full rounded-lg bg-gray-100 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-white"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && sections.length) change(sections[0].items[0][0]);
          if (e.key === "Escape" && query) {
            e.preventDefault();
            setQuery("");
          }
        }}
      />
      {!sections.length && <p className="p-3 text-gray-500 text-sm">No matching settings</p>}
      {sections.map((g) => (
        <div key={g.name}>
          <h2 className="px-3 mt-4 mb-1 text-[11px] uppercase tracking-wide text-gray-500 dark:text-gray-400 font-semibold">
            {g.name}
          </h2>
          {g.items.map(([id, label]) => (
            <button
              key={id}
              aria-current={active === id ? "page" : undefined}
              onClick={() => change(id)}
              className={
                "block w-full text-left px-3 py-1.5 rounded-md text-[13px] " +
                (active === id
                  ? "bg-blue-50 text-blue-700 dark:bg-blue-900/50 dark:text-blue-200 font-semibold"
                  : "text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700")
              }
            >
              {label}
              {id === "queue" && running > 0 ? " · " + running : ""}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}
