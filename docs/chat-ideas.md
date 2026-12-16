# Chat & Collaboration — Ideas & Roadmap (Telegram, Discord, Slack, Signal, Line)

See [`docs/telegram.md`](telegram.md) for the core Telegram parity matrix and what is already shipped (live SSE sync, replies/quotes, forwarding, reactions, pins, unread dividers, `@mentions`, read receipts, typing/online presence, scheduled messages, entry reminders, whole-space translation, and live two-way Telegram bridge).

This doc collects the next wave of standout chat & collaboration ideas from **Telegram, Discord, Slack, Signal, WhatsApp, and Line** for future prioritization.

---

## 1. Telegram-Inspired Ideas

| Feature | Why it's great | How it fits `notes-app` |
| --- | --- | --- |
| **Silent Send (`Send without sound`)** | Message someone late at night without buzzing their phone | One extra option right inside the right-click / long-press **Send** menu alongside *Schedule message…* and *Send & set reminder…* |
| **Interactive Polls & Quizzes** | Fast group decisions without 20 reply messages | Lightweight poll block stored inside a card payload (single/multi-choice, anonymous or public votes, close poll) — works offline and in E2EE Spaces |
| **Topics / Sub-Threads Mode** | Split one busy Space (e.g. "Japan Trip" or "Home Renovation") into tidy sub-topics without creating 10 sidebar Spaces | Optional **Topics** toggle on a Space, reusing tag/thread grouping with per-topic unread badges |
| **Live Location Sharing** | Share your moving position for 15 min / 1 hr / 8 hr when meeting up | Feeds straight into `notes-app`'s existing **Map** view on the Space |
| **Disappearing / Auto-Delete Messages** | Keep casual or sensitive Spaces clean automatically (24h / 7d / 30d) | Per-Space auto-delete timer for unpinned messages, complementing PIN locks and E2EE |
| **Round Video Notes** | Faster and warmer than typing, more expressive than voice-only | Circular inline auto-playing video bubble recorded from the composer |
| **Shareable Space Folders** | Onboard someone to a whole group of Spaces with one link | Generate an invite bundle link for a sidebar folder (e.g. "Family" or "Project Alpha") |

---

## 2. Discord-Inspired Ideas

| Feature | Why it's great | How it fits `notes-app` |
| --- | --- | --- |
| **Dedicated Side Threads (with Auto-Archive)** | Keep deep side discussions out of the main Space stream while staying discoverable | Evolve existing **Comments** into full first-class threads with thread list, unread badges, and `@mention` notifications |
| **Custom Space Emoji & Sticker Packs** | Team/family inside jokes and custom reaction icons | Let Space admins upload custom emoji/stickers stored in Drive, available in the reaction bar and `:name:` autocomplete |
| **Granular Roles & Collapsible Sidebar Categories** | Organize 20+ Spaces cleanly and delegate permissions (`@Mod`, `@Family`, `@Guest`) | Extend Space roles + collapsible folder groups in the sidebar |
| **Incoming Space Webhooks & Slash Commands** | Post CI alerts, home-automation events, or quick `/poll` / `/remind` / `/clip` commands | Builds directly on the bearer-token ingest pattern introduced in `server/spaceFeeds.ts` |
| **Keyboard-First Quick Switcher (`Cmd+K`)** | Jump straight to the next unread Space, mention, or active voice lounge in 2 keystrokes | Extend `CommandPalette` with unread-first sorting and quick actions (`#space`, `@person`, `!unread`) |
| **Rich Embeds & Code/Diff Blocks** | Clean developer collaboration in project Spaces | Expand syntax-highlighted code blocks with filename tabs, copy-line links, and collapsible long logs |

---

## 3. Slack-Inspired Ideas

| Feature | Why it's great | How it fits `notes-app` |
| --- | --- | --- |
| **Custom User Status** | Set `🏖️ On vacation`, `🎧 Deep focus`, or `🚗 Commuting` with auto-expiry | Shown subtly beside your avatar in shared Spaces and member lists |
| **Space Bookmarks Bar** | Keep essential links, checklists, and pinned references 1 click away at the top of a Space | Compact horizontal strip under the Space header (separate from chat pins) |
| **Pinned Space Canvas (Living Doc)** | Every chat room needs one shared evergreen doc (trip itinerary, house Wi-Fi, team handbook) | Pin a special collaborative card as the Space's **Canvas** tab right alongside `List` / `Board` / `Photos` |
| **AI "Catch Me Up" Summary** | Summarize 50+ unread messages in a busy Space into 4 bullet points with jumps to key messages | Opt-in button on the unread divider (strictly disabled on encrypted Spaces) |
| **Later / Saved Items Inbox** | One unified queue of messages you bookmarked across all Spaces | Pairs cleanly with our existing `/reminders` view (bookmarks + reminders in one triage flow) |

---

## 4. WhatsApp / Signal / Line-Inspired Ideas

| Source | Feature | How it fits `notes-app` |
| --- | --- | --- |
| **WhatsApp / Line** | **Event & RSVP Cards** | Create an event inside a Space with date/time, **Map** location, **Going / Maybe / Can't go** buttons, and automatic attendee reminders |
| **Signal** | **Safety Number & Key-Change Alerts** | Insert an explicit service line in an E2EE Space whenever a member's device/identity key changes, with 1-click re-verification |
| **WhatsApp / Signal** | **View-Once Photos & Videos** | Ephemeral media bubble viewable once, never cached to the Space photo gallery |
| **Line** | **Collaborative Trip Albums & Quick Bill Split** | Group photos from a shared trip into named albums (building on our **Photos** layout) and split shared expenses right inside a trip Space |
| **WhatsApp** | **Voice Note Speed & Waveform Scrubbing** | `1x / 1.5x / 2x` toggle + pause/resume while recording a voice note (extending our existing voice recorder & Whisper transcripts) |
