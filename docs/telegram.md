# Chat features: notes-app compared with Telegram

Because shared vaults double as chat rooms, this document uses **Telegram** as the standard to track which chat
features `notes-app` currently supports, which work differently, and which are not built yet.

- ✅ Supported (matches Telegram's capability or covers the same need)
- ⚠️ Partial or different (the note explains the gap or difference)
- ❌ Not supported yet
- ➖ Different paradigm / likely out of scope for a notes-first app

_Last updated 2026-12-12._

---

## 1. Core messaging & stream

| Telegram feature | Status | How `notes-app` handles it today |
|---|---|---|
| Chronological message bubbles with sticky day headers | ✅ | Journal stream opens at the newest entry with sticky day badges, jump-to-bottom button, and scroll-position memory. |
| Left/right alignment, sender avatar & name, grouped bursts | ✅ | Active in shared vaults (`members > 1`) in written order: own entries align right with outgoing tint and flipped tail; others align left with avatar & name grouped within 5 minutes. Solo vaults stay left-aligned. |
| Saved Messages (chat with yourself) | ✅ | Every personal vault (`Personal`, `Diary`, etc.) already works as a dedicated Saved Messages stream. |
| Reply / Quote a message & jump to original | ✅ | Reply from entry menu or bubble reply button; shows reply banner above composer; tapping the quoted header scrolls to and highlights the original (works offline and in E2EE vaults). |
| Quote a specific highlighted snippet of a message | ✅ | Highlight text in any bubble and choose **Reply to selection** (`EntryMenu` → `TextMenu`); saves `replyTo.quote` (plus `preview` fallback) and displays the quoted passage in the composer banner and reply header (web; native apps fall back to `preview`). |
| Edit sent messages | ✅ | Double-click / tap opens the entry to edit, plus full version history and restore (stronger than Telegram's plain "edited" badge). |
| Delete messages | ✅ | Move to Trash (with 30-day restore and undo) removes an entry for all vault members; in linked Telegram chats, Move to Trash (single, multi-select, sheet, or Delete key) also deletes eligible messages on Telegram after the 5-second Undo window (with **Undo** and **Keep in Telegram** actions in the toast, plus **Remove here only** in the context menu). |
| Multi-select & batch actions | ✅ | Pick multiple entries (circles, Shift-click, box-drag, long-press) to copy, cut, move, tag, stack, archive, or trash together. |
| Forward messages to another chat | ✅ | **Forward to…** in the single-entry and multi-select menus copies one or more entries into any writable unlocked space with `forwardedFrom` attribution and vault-scoped attachment copies (E2EE/Drive safe), with **Open** + **Undo** toast actions; `Vaults…` still lets you move or live-share (`Also in`). |
| Pin messages to the top of a chat | ✅ | Any entry can be pinned/unpinned from its menu (`pinnedAt` in the card payload, offline & E2EE safe). A slim banner at the top of the vault jumps smoothly to and highlights the pinned entry, cycles through multiple pins, and opens a full pinned-messages list. |
| Mention members (`@name`) with autocomplete & `@` badge | ✅ | In shared spaces, typing `@` suggests space members (including anonymous aliases) alongside `@today`/`@tomorrow`/`@3pm` todo due words; mentions render as colored inline pills (highlighted when you’re tagged) and trigger “Replies to me” push notifications. |
| Hashtags (`#tag`) | ✅ | First-class `#tag` creation, autocomplete, tag groups, colors, and vault-scoped tags. |
| Unread messages divider line & jump to first unread | ✅ | Opening an unfiltered shared or visited Telegram chat space inserts an `"N unread messages"` separator above the first unread message from others, scrolls to it on open, and clears it once you reply or revisit (web). |
| Mark chat as unread manually | ✅ | Right-click (or hold on touch) any unlocked space in the sidebar and choose **Mark as unread** / **Mark as read**; synced privately across your own devices via `drafts` (`kind: 'seen'`, never shared with other members). |
| Copy direct link to a specific message | ✅ | **Copy link** in every entry's right-click menu and open sheet toolbar copies its direct `/journal/<id>` link for people who have access to that space, alongside `Share…` for public read-only links and `[[card]]` internal links. |
| Scheduled messages & entry reminders | ✅ | Right-click / long-press Send to **Schedule message…** or **Send & set reminder…**, set personal or space-wide reminders on any entry, turn sent entries into scheduled entries (**Schedule for later…**), and manage both in unified **Type → Reminders** (with full filters) or global **More → Reminders** across Web, Android, macOS, and iOS. |
| "Send silently" (without notification sound) | ❌ | Not supported yet (planned in `docs/chat.md`). |
| Disappearing / self-destructing messages | ❌ | Not supported (Trash auto-purges after 30 days, not timed expiry on live messages). |

---

## 2. Rich text, media & attachments

| Telegram feature | Status | How `notes-app` handles it today |
|---|---|---|
| Rich formatting & code blocks | ✅ | Bold, italic, strikethrough, headings, lists, checklists, quotes, inline code, and syntax-highlighted code blocks with copy button. |
| Spoiler / hidden text (`||words||`) | ✅ | Renders as drifting dots until tapped to reveal/hide. |
| Photos & photo galleries | ✅ | Whole uncropped photo rows under bubbles, zoomable full-screen viewer, plus a shared `Photos` media view filtered by vault. |
| Videos (large files) | ✅ | Up to 1 GB resumable uploads (to Google Drive), hover preview, full-screen playback, and video filter in `Photos`. |
| Files & documents | ✅ | Up to 25 MB attachments with file chips, inline preview/download, and a `Files` media view filtered by vault. |
| Link previews | ✅ | Rich cards, compact one-liners, or off (device default + per-entry override), plus a `Links` view filtered by vault. |
| Voice messages & transcription | ✅ | Waveform player, 1×/1.5×/2× speed, continuous playback across messages, top playback bar, loudness leveling, and Whisper transcription with clickable sentences. |
| Share current location | ✅ | Static location pin from the `+` menu or entry bar, opening in Apple/Google Maps. |
| Live location sharing (real-time tracking) | ❌ | Only static location snapshots are supported. |
| Video messages (circular video notes) | 🟡 | Shown as circles that play silent and looped on screen when brought in from Telegram (since 2026-12-10); none recorded in the app yet. |
| Polls & quizzes | ❌ | Checklists work for shared lists, but there are no native voting polls with vote counts/anonymity. |
| Stickers, GIFs & custom animated emoji | 🟡 | Brought in from Telegram (since 2026-12-10) and sendable via the composer's unified Emoji & Stickers tray (since 2026-12-11): **Emoji** tab (recent emoji, 9 category tabs, on-demand pill search, multi-tap cursor insert, plus inline `:shortcode` autocomplete in the composer) and **Stickers** tab (Favorites, deduplicated own Recent stickers, icon-only custom collection tabs with drag/arrow reordering and chat-bubble quick-add, on-demand search with mood chips, clean Organize sheet, cross-device sync, photo-to-sticker maker in Settings → Stickers, plus installed Telegram sticker packs in linked Telegram chats — and optionally in all spaces via the **Use Telegram stickers in all spaces** toggle in Settings → Stickers). No GIF picker yet, and Telegram's own animated emoji aren't copied. |
| Contact cards | ❌ | Not supported. |

---

## 3. Reactions, threads & comments

| Telegram feature | Status | How `notes-app` handles it today |
|---|---|---|
| Emoji reactions with counts & picker | ✅ | Quick common reactions + full searchable emoji picker under every bubble. Stored in card payload so reactions work offline and in E2EE vaults. (Caveat: viewers can't react, and simultaneous edits are last-write-wins.) |
| Message threads / comments | ✅ | Any shared entry has an open/resolved comment thread (including encrypted comments in E2EE vaults) with open-comment counts on the bubble. |
| Forum topics inside a group | ⚠️ | Vault-scoped tags and Stacks group related entries inside a room, though without Telegram's dedicated topics-as-subchats layout. |

---

## 4. Real-time sync, presence & notifications

| Telegram feature | Status | How `notes-app` handles it today |
|---|---|---|
| Live message delivery | ✅ | Server-Sent Events stream (`/api/sync/events`) delivers new messages and comments live while active in the foreground (<10ms within the same Worker isolate, ≤1s across isolates, works on Cloudflare Workers Free & Paid without Durable Objects). |
| Push notifications for new messages / replies | ✅ | Server sends Web Push notifications (VAPID) for new shared-vault messages, replies, and comments even when the browser is closed (suppressing duplicates when that vault is focused; encrypted vaults send a privacy-preserving "New encrypted message"). Mac, iPhone, and Android fire local OS notifications on live/background sync and open the vault on tap. |
| Delivery & read receipts (`✓` / `✓✓`, "Seen by") | ✅ | In shared spaces, synced own messages show `✓` (Sent) and upgrade to `✓✓` (with `"Seen by …"` tooltip and context-menu row, using aliases for anonymous members) once read by another member, controlled by a reciprocal **Share read status** toggle in Settings → Privacy and security (default On). In linked Telegram chats (excluding Saved Messages), live `readOutboxMaxId` / `onHistoryRead` updates show `✓` (Sent) and `✓✓` (Read) in real time and mark incoming Telegram chats read on open (web & server). |
| Typing & recording indicators ("Sam is typing…") | ✅ | Throttled live `"Sam is typing…"` / `"Silver Fox is typing…"` indicator above the composer in shared spaces (6-second TTL, clears immediately on send/blur) and live Telegram typing / voice-recording / media-uploading indicators (both incoming and outgoing) in linked Telegram chats (web & server). |
| Online status / Last seen | ✅ | Green online dots on shared-space and linked-Telegram-chat avatars in the sidebar/header, `"Online"` / `"Last seen Xm ago"` in 1-on-1 headers (plus Telegram approximate statuses like `"Last seen recently"` / `"Bot"`), and `"N online · M members"` in group headers. Shared spaces obey a reciprocal **Share online status** toggle in Settings → Privacy and security (default On; web & server). |
| Per-chat mute / notification level | ✅ | Per-member per-vault notification settings (synced offline-first across all devices): **All messages / Replies to me / Off**, **temporary mute** (15m, 1h, 8h, 24h, 1w + Unmute), **throttle cooldown** (every message up to at most once per hour), and **scheduled quiet hours** (start–end supporting overnight windows like `22:00–08:00`, optional weekdays, local time zone). |

---

## 5. Chat list, organization & productivity

| Telegram feature | Status | How `notes-app` handles it today |
|---|---|---|
| Unread count badges per room | ✅ | Shared spaces, visited Telegram chats, and manually unread spaces show an accent unread badge in the sidebar/drawer, with per-account read state synced privately across your own devices via `drafts` (`kind: 'seen'`, no read receipts leaked to other members). |
| Chat list sorted by latest activity with last-message preview | ✅ | Vaults in the sidebar/drawer sort by recent activity and render a 2-line chat-style row with last-message preview (including sender prefix in shared rooms), compact relative timestamp, muted indicator, and unread count badge. |
| Cross-device synced drafts | ✅ | Unsent composer drafts (per view) and comment drafts sync across devices automatically (kept local-only for encrypted vaults). |
| In-chat & global search | ✅ | Live in-place search (`/`), date/range picker, media filters (`Photos`, `Links`, `Files`), and global `Cmd+K` search. |
| Translate messages in place | ✅ | In-bubble translation (Workers AI / on-device / Google) with "Show original" and "Save as a page". |
| Multi-account switching | ✅ | Stay signed in to multiple accounts and switch seamlessly on web, Mac, iPhone, and Android. |
| Offline-first composing & browsing | ✅ | Full offline support for reading, writing, replying, reacting, editing, and creating/updating vaults. |
| Chat folders (custom tabs of chats) | ✅ | Built-in `All`, `Shared`, and `Personal` tabs plus custom user-created folders grouping any vaults/rooms (create, edit, delete from `+`, synced offline-first across all devices). |
| Archive / pin chats in the chat list | 🟡 | Any vault/chat can be pinned to the top of the vault list per member (synced offline-first across all devices); archiving whole vaults isn't supported yet (individual entries can be archived). |

---

## 6. Rooms, members, permissions & privacy

| Telegram feature | Status | How `notes-app` handles it today |
|---|---|---|
| Group chats, broadcast channels & admin controls | ✅ | Shared vaults with `Owner` / `Admin` / `Editor` / `Viewer` roles and inline role switching in People. Owners and admins control room description, **Only admins can post** (broadcast channel mode), **Only admins can pin messages**, and **Slow mode** (10s–1h cooldown enforced on the server for non-admins); admins can also rename rooms and manage editors/viewers. |
| Room member header & room info | ✅ | Header shows the space's custom icon, 1-on-1 peer avatar, or cached Telegram chat photo, live `"Online"` / `"Last seen …"` / `"N online · M members"` status (linking to Space settings → People with member avatars in shared spaces), plus the room description when set. Users can also customize their own profile photo/emoji in Settings → Account and space icons in Space settings (web & server; anonymous members keep random colored alias badges). |
| Join room via invite link / QR code | ✅ | Owners and admins can create revocable invite links under Space settings → People (`Can edit` or `Can view and comment`, optional expiration, usage cap, and opt-in **Allow joining anonymously** on standard spaces); opening `/join/<token>` previews the space and lets signed-in users join (picking a persistent per-space alias when anonymous, while hiding real name/email/ID). |
| 1-on-1 Direct Messages | ⚠️ | Works by creating a 2-member vault, though there is no dedicated "New DM" flow or contact/username directory. |
| End-to-end encryption (E2EE) | ✅ | Stronger than Telegram: full **multi-device, multi-member E2EE shared vaults** (messages, comments, photos, videos, voice, and files) with PIN unlock, recovery key, and key-verification codes. |
| Passcode lock & auto-lock | ✅ | Per-vault PIN + biometrics, 5-minute idle auto-lock, lock-on-background, and optional hidden vaults. |
| Voice & video calls / screen sharing | ✅ | Live WebRTC P2P mesh voice, video, group calls, and screen sharing across **Web, iOS, macOS, and Android** (since 2026-12-12/13): incoming call rings via SSE + Web Push (plus APNs VoIP & FCM push-token server dispatch in `0055_device_push_tokens.sql`), Android background `CallForegroundService` + `CallStyle` notifications + Bluetooth/headset audio routing, iOS CallKit + `AVRoutePickerView` + synthesized Apple ringtones, **Invite to Call** guest links (`/call/:token`, no account needed — automatically posted into linked Telegram chats), host moderation (revoke invite link, remove guest), live connection quality bars + active-speaker glow + automatic ICE restart, 4-emoji DTLS-SRTP E2EE verification, floating PiP minimize, and structured `CallBubble` call-log cards (shared with imported/linked Telegram calls). |
| Bots & external automation | ⚠️ | MCP server connects Claude and other AI apps to read/write vaults (with per-vault access control); no Telegram-style bot API. |

---

## 7. Where `notes-app` already goes beyond Telegram

Keeping the hybrid identity clear — things a pure messenger doesn't have:
- **Todos, due dates, repeats, Calendar & Timeline** living directly in the same stream.
- **Kanban Board view** (by todo state or tag group) over any personal or shared vault.
- **Stacks** (grouping entries into an ordered deck you can expand and add to inline) and **multi-page cards**.
- **Templates** (reusable checklists/notes with `{date}` expansion).
- **Full version history & global Undo/Redo** across every edit.
- **Bidirectional `[[links]]` & backlinks** across notes.
- **Own-cloud storage** (attachments stored in your own Google Drive, sealed before upload in E2EE vaults).

---

## 8. Candidate next features (for review)

Grouped by impact and effort if we want to push the chat side closer to Telegram:

### High-impact, lightweight (fits current architecture cleanly)
1. ~~**Chat-style vault list**~~ — **Done:** Vaults in the sidebar/drawer show last message preview, sender, compact relative timestamp, muted indicator, and unread badge, sorted by recent activity, with built-in (`All` / `Shared` / `Personal`) and synced custom **Chat folders**.
2. ~~**Pinned messages in a vault**~~ — **Done:** Pin/unpin any entry from its menu, with a slim top banner that jumps to and highlights the pin, cycles through multiple pins, and lists all pinned messages.
3. ~~**Unread divider & "Mark as unread"**~~ — **Done (web & server):** Synced per-account read state (`drafts` `kind: 'seen'`), manual **Mark as unread** / **Mark as read** in the space menu, and an `"N unread messages"` stream separator that scrolls into view on open.
4. ~~**Member `@mentions`**~~ — **Done (web & server):** `@` autocomplete in shared spaces suggests members (and anonymous aliases) alongside todo due dates, renders colored mention chips, and notifies mentioned members.
5. ~~**Quick Forward (`Forward to…`)**~~ — **Done (web):** Forward single or multi-selected entries into any writable unlocked space as independent copies with `forwardedFrom` attribution and re-attached/sealed media.
6. **Room info popover** — click `2 members` in the header to see members, avatars, roles, and invite/leave right from the room without leaving the chat.
7. ~~**Sync read state across your own devices**~~ — **Done (web & server):** Per-account `seen` watermarks sync via `drafts` (`kind: 'seen'`, exempt from 30-day draft cleanup) without exposing read receipts to other members.
8. **Simple polls** — a lightweight poll block inside a card payload (one choice or multiple choice, votes keyed by account ID, works offline & in E2EE vaults).

### Medium effort (adds server/push plumbing)
9. ~~**Push notifications for new chat messages & replies**~~ — **Done:** Web Push + native OS notifications with per-vault mode, temporary silence, throttle, and scheduled quiet hours.
10. ~~**Invite links for vaults**~~ — **Done (web & server):** Shareable, revocable `/join/<token>` links with role (`editor`/`viewer`), optional expiry, and max-use cap under Space settings → People.
11. ~~**Quote a selected text snippet**~~ — **Done (web):** Highlight text in a bubble and choose **Reply to selection** (`CardReply.quote`).
12. ~~**Read receipts (`✓✓` / "Seen by")**~~ — **Done (web & server):** `✓` sent / `✓✓` read marks + `"Seen by …"` tooltip/menu in shared spaces, with a reciprocal **Share read status** toggle in Settings → Privacy and security (default On).

### Heavier / real-time infra (Durable Objects or WebSockets)
13. ~~**Instant push delivery (<100ms)** replacing 4-second polling.~~ — **Done:** Server-Sent Events (`/api/sync/events`) with instant in-isolate wakeups and 1s cross-isolate fallback.
14. ~~**Typing indicators & online status / last seen**~~ — **Done (web & server):** Live `"Sam is typing…"` bar, green online dots, `"Online"` / `"Last seen …"` / `"N online"` headers, and custom user/space avatars, with reciprocal **Share online status** privacy controls (default On).
15. **GIF / sticker picker** or **live location sharing**.
