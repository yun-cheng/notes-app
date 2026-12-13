# Architecture

How `notes-app` is structured across the web client, Cloudflare Worker API, and native Apple/Android apps.

## Repository Layout

```text
src/
  domain/     Card types and pure logic: links, backlinks, todo views, search, Markdown, backups, imports
  storage/    CardStore interface, IndexedDB and in-memory stores, CardRepository, write-ahead journal
  state/      React context that loads cards and maintains the derived CardIndex
  sync/       Offline-first sync engine, SSE live events, HTTP transport, and shared API protocol
  photos/     Media pipeline: client-side resize, IndexedDB queue, resumable Drive uploads, vision & face scan
  telegram/   Client-side Telegram live sync (messages, media write-back, stickers, presence, read receipts)
  auth/       Google sign-in, multi-account switcher, and account gate
  crypto/     Vault keys (Argon2id, AES-GCM, recovery keys), ECDH member key exchange, sealed attachments
  ui/         App shell, shared components, pages, TipTap editor, WebRTC calls, and chat stream
server/       Hono API on Cloudflare Workers + D1: auth, sync, live SSE, spaces, presence, calls, Drive proxy, MCP
migrations/   Cloudflare D1 SQL migrations
apple/        Native SwiftUI app for Mac, iPhone, and iPad (`Notes/` UI + `NotesKit/` shared core)
android/      Native Kotlin + Jetpack Compose app (`core/` shared JVM logic + `app/` Compose UI)
e2e/          Playwright browser E2E suites (against local Wrangler + Vite)
e2e-prod/     Production PWA offline E2E suite
scripts/      Demo seeder, VAPID/signing/Telegram key helpers, performance benchmarks, screenshot capture
```

## Core Design Invariants

### Data & Storage
- **UI always goes through `CardRepository`.** Components never talk to IndexedDB directly, so the storage backend can evolve independently of the UI.
- **Stored records are opaque.** Only `id`, `vault_id`, `updated_at`, `deleted`, and `seq` are plaintext columns on the server. Everything else lives in a single payload string produced by `PayloadCodec`: JSON in open spaces, authenticated ciphertext in encrypted spaces.
- **Writes are serialized.** `CardRepository` queues mutations one at a time so overlapping saves never clobber each other.
- **Edits are write-ahead journaled.** Every local write is persisted synchronously to `localStorage` before IndexedDB commit, cleared once committed, and replayed on next launch — closing a tab mid-save loses nothing.
- **Derived state stays on the device.** Backlinks, full-text search indexes, tag groups, and calendar/board views are derived from cards in `buildIndex` and are never stored or synced.
- **Dates are local calendar days.** Todo due/start dates are stored as `YYYY-MM-DD` strings rather than UTC timestamps so dates never drift across time zones.

### Sync & Multi-Account
- **Sync never blocks writing.** Edits commit locally first and push in the background. Incoming remote changes share the write queue and never overwrite unpushed local edits — even edits typed while a conflicting push is in flight.
- **Strict account & space isolation.** Each signed-in account has its own local database, and the server checks `vault_access` membership on every request. When a card is moved into a space you don't belong to, the server records the move (`card_moves`) so your devices drop it on the next sync.
- **Live updates without Durable Objects.** Active clients hold a lightweight Server-Sent Events stream (`/api/sync/events`, backed by in-isolate wakeups + `users.live_mark` polling across isolates) that delivers new messages, comments, and WebRTC call signals in real time on Cloudflare Workers Free or Paid plans.

### Privacy & End-to-End Encryption
- **Locked spaces stop at `buildIndex`.** Lists, search, backlinks, exports, and on-device People clustering all read through `buildIndex`, preventing locked cards from leaking into any view by accident. Links resolve titles via `linkTitle`.
- **Private encrypted spaces seal data before storage.** `PayloadCodec` wraps a per-space keyring: cards in encrypted spaces are encrypted on the device before touching IndexedDB or the server, and cards whose key is locked decode to an un-editable sealed stand-in.
- **Attachments in encrypted spaces are sealed end-to-end.** Each photo, video, voice note, or file gets its own random key sealed with the space key in a header (hiding filename, MIME type, and dimensions), followed by encrypted 1 MiB chunks (`src/crypto/attachmentSeal.ts`). Local storage, the server, and Google Drive store only opaque ciphertext. Toggling encryption on or off re-uploads copies under new IDs and cleans up old ones (`src/photos/reseal.ts`).
- **Shared encrypted space keys never reach the server unsealed.** Joining a shared E2EE space generates a P-256 key pair on the member's device (private half wrapped under their own PIN). After comparing a verification code, the owner's device seals the space key to the member's public key using ECDH + HKDF + AES-GCM bound to the space ID (`src/crypto/vaultKeys.ts`, `server/members.ts`). Comments in encrypted spaces are sealed with the same key.
- **Resumable encryption migration.** Enabling encryption records a local in-progress flag before notifying the server so an interrupted tab close or offline period finishes re-encrypting cards and purging plaintext server versions the next time the space is opened (`src/state/encrypting.ts`).

### History & Undo
- **Server version history vs. local Undo.** Every server push that modifies a card appends/extends a version record (keeping the same opaque payload, plus author, device/AI app source, and trash state) accessible via `GET /api/versions`.
- **Local Undo/Redo log.** `CardRepository` records before/after diffs per action in local storage. Undo and redo write changed fields back only when the card still holds the expected state, avoiding clobbering later edits.
- **Unified History view (`/history`).** Merges the local undo log with synced versions from other devices, collaborators, and AI apps (`useSyncedChanges`), supports reverting remote changes via `repo.takeBack`, and scopes `Cmd+Z` to the active filter.

### AI (MCP) & Bug Reports
- **AI apps share the locked-space boundary.** The MCP server builds its index with every space closed to AI marked locked, and writes flow through the exact same push pipeline as devices — so AI edits sync cleanly and appear in History.
- **Privacy-safe bug reports.** Diagnostic trails (`src/state/trail.ts`, `Reports.kt`, `Reports.swift`) keep only recent page paths, button labels, failed requests, and errors in memory — stripping search terms, quoted text, invite tokens, and full IDs — and send them only when a user submits a report. An AI app's OAuth scope accesses either notes or reports, never both (`src/domain/aiScope.ts`).
