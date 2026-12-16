export const replyCommands = {
  all: { key: "a", label: "Reply all", mode: "reply-all" },
  single: { key: "r", label: "Reply to sender", mode: "reply" },
} as const;
export const sidebarCommand = { key: "B", label: "Show or hide sidebar" };
export function modalOpen() {
  return !!document.querySelector('[aria-modal="true"]:not(dialog),dialog[open]');
}
