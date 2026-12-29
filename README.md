# notes-app

**One local-first app for notes, todos, photos, and encrypted group chat** — built as an installable Web PWA alongside native apps for **macOS, iOS, iPadOS, and Android**, synced through Cloudflare Workers and D1.

> **Live app:** https://notes-app.yuncheng-dev.workers.dev  
> _`notes-app` is a working name._

---

## Highlights

### Spaces, Notes & Todos
- **One stream per space:** Organize personal notebooks, a private **Diary**, **Quick notes**, and shared spaces in customizable sidebar folders. Every space can choose its default layout: **List**, **Board**, **Calendar**, **Timeline**, **Photos**, **Map**, **Links**, or **Files**.
- **Fast inline syntax:** Type `[] ` or `TODO ` to create tasks; `@today`, `@fri`, `@3pm`, `@weekly` for due dates, times, and repeats; `#tag` for scoped or grouped tags (e.g., `Priority: High/Medium/Low`); `||spoiler||` for hidden text; ` ```lang ` for syntax-highlighted code; and `[[links]]` for bidirectional backlinks.
- **Rich organization:** Kanban boards (by todo state or tag group), drag-to-reorder **Stacks**, multi-page cards, reusable **Templates** (`{date}` expansion), full-text search (`Cmd+K` / `/`), multi-select batch actions, local **Undo/Redo** (`Cmd+Z`), and cross-device **Version History**.
- **Own your data:** Offline-first local storage, JSON backups, Markdown export/import (Obsidian, Bear), Google Takeout / iCloud Photos import, and live Notion sync.
- **Dedicated Feed Spaces & adaptive personal reader:** Follow RSS/Atom, Reddit, YouTube, Taiwan PTT (zero-login multi-board or real-time BBS bridge), Taiwan Dcard (Chrome extension v0.3 with zero-copy-paste auto-pairing, app-managed boards & background schedule, click-to-sync posts & B1/B2 comments, school/job/nickname identities, ❤️ likes & 🔖 saved counts, refetch/clear feeds, or self-hosted RSSHub), and social Push bridges inside dedicated read-only Feed Spaces with grouped Space Settings (`Sources & sync`, `Reader`, `Feed algorithm`, `General`, `People & sharing`, `Privacy & AI`, `Just for you`) that open directly into **For You** (or **Latest** / **Briefing & Trends** / **Visual Wall**) with feed-native source & time filters, read-only Reader Sheets (`Save to Space…`, Pin, Remind, Mute author), board-normalized velocity + BGE-M3 semantic/keyword/bandit ranking, unfollowed-board discovery, AI topic digests, and automatic 14-day pruning of untouched posts.

### Shared Spaces, Live Chat & Telegram
- **Full chat experience in shared spaces:** Real-time SSE sync, left/right chat bubbles, replies & highlighted-snippet quotes, quick forwarding, emoji reactions, pinned messages, comment threads, `@mentions`, unread dividers, **Mark as unread**, and revocable invite links (including opt-in **anonymous alias** joining).
- **Presence & calls:** `✓` / `✓✓` read receipts ("Seen by…"), online/last-seen status, live typing indicators, custom profile & space avatars, reciprocal privacy controls, Web Push & OS notifications (per-space mute, cooldown, quiet hours), plus **WebRTC voice, video, group calls, and screen sharing** (with guest call links).
- **Live two-way Telegram sync:** Connect your own Telegram account directly from the device (no backend proxy) to sync chats, media, replies, edits, reactions, deletions, stickers, read receipts, online status, and typing indicators — alongside a unified Emoji & Stickers picker and photo-to-sticker maker.

### Photos, Voice & Files
- **Photo library in your own Google Drive:** Full un-cropped photo/video galleries, HEIC/HEIF & camera RAW previews, Live Photos / Motion Photos, non-destructive photo editor, Memories, automatic **Photo Stacks**, and an interactive **Map** view.
- **Smart photo search:** Opt-in Workers AI scene/object/OCR & multilingual semantic search (strictly disabled on encrypted spaces) plus 100% **on-device People face clustering** (works offline and in encrypted spaces).
- **Voice notes & files:** Record voice messages with live loudness meters, continuous playback, and Whisper transcription (clickable synced sentences); upload videos up to 1 GB (resumable) and files up to 25 MB.

### Privacy & End-to-End Encryption
- **PIN locks & hidden spaces:** Lock any space behind a PIN (with auto-lock timers and biometrics) or hide it completely until unlocked.
- **Multi-device, multi-member E2EE:** Encrypt spaces end-to-end with Argon2id + AES-GCM (including sealed Google Drive photos, videos, voice notes, files, and comments). Share encrypted spaces via ECDH key exchange verified by a short code — unsealed keys never touch the server.

### AI Integration (MCP)
- Connect Claude and other MCP-compatible AI apps with account-wide defaults and strict per-space read/write boundaries. Private/encrypted spaces are never exposed to AI, and AI edits appear transparently in History.

---

## Platforms & Stack

| Platform | Location | Stack |
| --- | --- | --- |
| **Web PWA** | [`src/`](src/) | React 19, TypeScript, Vite, TipTap, Dexie (IndexedDB), WebRTC |
| **Backend API** | [`server/`](server/), [`migrations/`](migrations/) | Cloudflare Workers, Hono, Cloudflare D1, Workers AI, Web Push (VAPID), MCP |
| **macOS / iOS / iPadOS** | [`apple/`](apple/) | Native SwiftUI (`Notes/` + `NotesKit/` shared core) |
| **Android** | [`android/`](android/) | Native Kotlin & Jetpack Compose (`app/` + `core/` shared JVM module) |

---

## Quick Start

Requires **Node.js 22+**.

```bash
# 1. Install dependencies, apply local D1 migrations, and build static assets
npm install
npm run db:migrate:local
npm run build

# 2. Terminal 1 — start local Cloudflare Worker API (port 8788)
npm run dev:api

# 3. Terminal 2 — start Vite web dev server (port 5191)
npm run dev
```

### Try the Local Demo (No Sign-In Needed)

Seed a rich sample account (including ~10,000 entries over 12 years, shared spaces with a second user **Sam**, PIN-locked/encrypted spaces with PIN `1234`, photos, files, and voice notes):

```bash
npm run demo
```

Open **http://localhost:5191/demo** (or **http://localhost:5191/demo/sam** for the collaborator view).

---

## Common Commands

| Command | Description |
| --- | --- |
| `npm run dev` | Start Vite web dev server (`http://localhost:5191`, proxies `/api` to `:8788`) |
| `npm run dev:api` | Run local Cloudflare Worker API + D1 (`http://localhost:8788`) |
| `npm run demo` | Seed or reset the local demo account and sample media |
| `npm run typecheck` | Run TypeScript type checking |
| `npm test` | Run Vitest unit & headless server integration tests |
| `npm run check` | Run full CI verification (`npm test && npm run build`) |
| `npm run e2e` | Run Playwright E2E browser suites (`e2e/`) against local servers |
| `npm run build` | Build production web & PWA bundle to `dist/` |
| `npm run preview` | Serve production build locally with active service worker |
| `npm run deploy` | Build, apply remote D1 migrations, and deploy to Cloudflare Workers |

---

## Documentation

| Document | What's inside |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Repository layout, local-first storage, sync, E2EE crypto, history/undo, and MCP isolation |
| [docs/setup-and-deploy.md](docs/setup-and-deploy.md) | Local dev (`tmux`), demo seed details, Google/Drive/Telegram/Notion/VAPID secrets, and Cloudflare deploys |
| [docs/recovery.md](docs/recovery.md) | When something goes wrong: pausing a bad version, undoing a web, Android or Mac release, taking the database back (7 days at most), and photos deleted from Drive |
| [docs/native-apps.md](docs/native-apps.md) | Building, testing, signing, and releasing the Apple (SwiftUI) and Android (Compose) apps + Mac CI runner |
| [docs/telegram.md](docs/telegram.md) | Chat feature parity matrix against Telegram and live Telegram integration details |
| [docs/chat.md](docs/chat.md) | Chat & collaboration roadmap (Telegram, Discord, Slack, Signal, WhatsApp, Line) |
| [docs/journaling.md](docs/journaling.md) | Personal journaling & Day One–inspired roadmap (On This Day, streaks, prompts, backdating, weather, PDF book) |
| [docs/calls-and-meetings.md](docs/calls-and-meetings.md) | Voice/video call and meeting roadmap (Discord Voice, Google Meet, Zoom, Loom, Granola) |
| [docs/feeds.md](docs/feeds.md) | Feed-Linked Spaces (RSS/RSSHub pull, Push bridges) and Feedly-inspired reader roadmap |
| [docs/photo-ai.md](docs/photo-ai.md) | Cross-platform specification for Photo AI search (vision/OCR/embeddings) and on-device People clustering |
| [PARITY.md](PARITY.md) | Behavior-by-behavior feature parity across Web, macOS, iOS, and Android |
| [PLAN.md](PLAN.md) | Product decisions, milestones, and living engineering changelog |
| [PERFORMANCE.md](PERFORMANCE.md) | Large-library (10,000+ card) performance benchmarks and measurement scripts |
| [AGENTS.md](AGENTS.md) | Working rules and conventions for coding agents contributing to this repo |
