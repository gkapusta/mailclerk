# MailClerk

A keyboard-driven, AI-native Gmail client for macOS. It sorts your inbox, drafts the replies that need writing, and stays out of the way.

MailClerk is a fork of [Exo](https://github.com/ankitvgupta/mail-app) by Ankit Gupta. It keeps Exo's Electron + React + TypeScript core and changes where the AI runs, how the inbox is triaged, and how much the app does.

## How it differs from Exo

- **Bring your own AI.** Every AI feature runs on one of three backends, chosen per feature in Settings → AI:
  - [OpenRouter](https://openrouter.ai) with your API key
  - your local **Claude Code** login (Claude subscription)
  - your local **Codex** login (ChatGPT plan)

  There is no Anthropic API key setting.
- **Triage with Jev.** TypeSafe's Jev classifier (via OpenRouter) decides which emails need a reply. Unsure cases go to your analysis model.
- **Auto labels, Important and Other.** Labels are described in plain language and applied automatically. A label can move mail to Other; everything else stays in Important. Labels live in the app, not in Gmail, and nothing is archived automatically.
- **Smaller.** Removed: analytics, auto-updates, demo mode, Archive Ready, Block sender, the multi-agent sidebar, Superhuman import, the "Sent by Exo" signature, and Windows-specific code.

## Features

- **Reply drafts** written in the background for mail that needs an answer, using thread context and your writing style. Refine a draft with feedback ("shorter", "more formal").
- **⌘J agent** for anything about the open email: draft, look something up, forward with context.
- **One-key unsubscribe** (⌘U), one-line **thread summaries**, and **remind me if no reply**.
- **Keyboard first:** j/k navigation, e to archive, ⌘K command palette, Shift-click range select.
- **Multiple Gmail accounts** with background sync through the Gmail History API.
- **Search** over local full-text search plus Gmail results, ranked by field and recency.
- **Privacy:** links open only in your browser, invisible remote tracking pixels are removed, and the hovered link's URL is always shown.
- **Dock badge and notifications** for new Important mail.
- Scheduled send, undo send, snooze, signatures, attachments, executive-assistant CC on scheduling threads.

## Getting started

There are no prebuilt releases yet. Build from source on macOS:

```bash
npm install
npm run dev
```

Requires Node.js 22.12 or newer. On first launch the setup wizard asks for a Google Cloud OAuth client for the Gmail API and explains how to create one. Then pick an AI backend in Settings → AI.

Development commands:

```bash
npm run typecheck     # TypeScript (node + web configs)
npm run lint          # ESLint
npm run format:check  # Prettier
npm run build         # Production build
```

App data lives in `~/Library/Application Support/MailClerk/`. Dev runs use `.dev-data/` in the repo. Architecture notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [CLAUDE.md](CLAUDE.md).

## License

[Business Source License 1.1](LICENSE), inherited from Exo. You may use and modify MailClerk, including inside a company, but not sell it or offer it as a hosted service. See the license for the exact terms.
