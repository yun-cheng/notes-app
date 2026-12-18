# Feed-Linked Spaces & Personal News Feed Guide

Turn any regular (non-encrypted) Space in `notes-app` into a clean, chronological, ad-free personal news or social feed — for example, an **Instagram** Space, **Threads** Space, **X** Space, **Facebook** Space, or **Tech News** Space.

Because imported posts land as native entries, they automatically work with `notes-app`'s existing capabilities: **whole-space translation** (Gemma 4 / on-device), **entry reminders**, **convert to Todo**, **full-text search**, **pinning**, **forwarding**, and **shared Space comments**.

---

## 1. What Is Built Today (v1 + v2)

- **Pull mode (RSS 2.0 / Atom 1.0 / JSON Feed 1.x + Auto-Discovery + OPML + Native Taiwan PTT Boards):**
  - Open **Space → Settings → Feed sources → RSS / Site URL** to subscribe a Space to up to 25 feeds.
  - **Native Taiwan PTT (批踢踢) Boards (Zero-Login + Real-Time BBS Bridge):** Open **Space → Settings → Feed sources → PTT Board (批踢踢)** to pick from popular boards (`Gossiping`, `Stock`, `Soft_Job`, `Tech_Job`, `C_Chat`, `Lifeismoney`, `MobileComm`, `NBA`, `Baseball`, `Beauty`, `Japan_Travel`, `home-sale`) or enter any board name/URL, with push-score threshold (`All`, `≥ 10 推`, `≥ 30 推`, `≥ 50 推`, `爆`), `[公告]` filtering, **per-board title tag (`[情報]`, `[標的]`, `[新聞]`, etc.), keyword, and author filters** (editable anytime), automatic `Cookie: over18=1` handling, full article body & image extraction, **live PTT 推/噓/→ comment viewer** (`All` / `推` / `噓` / `原PO` filters, comment search & `#50` floor jump, tap-userId `只看某人`, inline Imgur/`meee.com.tw`/HTTPS image previews + YouTube chips, and `🧵 同標題串` `Re:` thread navigation) across Web, Android, and Apple, plus 1-click **AI 整理推文** via Gemma 4 and a Newsroom **PTT 熱門 / 爆文精選** digest. For zero-lag BBS streaming (eliminating `www.ptt.cc` delay), pair with [`bridges/ptt_bbs_bridge.py`](../bridges/ptt_bbs_bridge.py) (`PyPtt` over `wss://ws.ptt.cc/bbs`) via `POST /api/feeds/push` — live push scores update in place and BBS comment snapshots surface with a **`BBS 即時`** badge.
  - **Feed URL Auto-Discovery:** paste a regular blog or site URL (e.g. `https://example.com`) and the server probes `<link rel="alternate">` candidates automatically.
  - **OPML Import & Export:** import subscriptions from Feedly / Inoreader / NetNewsWire `.opml` files with per-feed selection and folder labels, or export a Space's RSS feeds as standard OPML 2.0.
  - Works natively with blogs, Substacks, YouTube channels, Reddit subreddits, Bluesky profiles, Mastodon, and self-hosted **[DIYgod/RSSHub](https://github.com/DIYgod/RSSHub)** / **[RSS-Bridge](https://github.com/RSS-Bridge/rss-bridge)** routes for Instagram, Threads, X, and Facebook.
  - Supports conditional `ETag` / `304 Not Modified` polling, SSRF protection, duplicate-URL guards, exponential error backoff, and a CPU-budgeted 5-minute Worker cron.
- **Push mode (`POST /api/feeds/push`) + Chrome/Edge MV3 Browser Extension (`extension/`):**
  - Open **Space → Settings → Feed sources → Push bridge token** to generate a scoped SHA-256-hashed bearer token (rotatable anytime).
  - **Manifest V3 Browser Extension ([`extension/`](../extension/README.md)):** load unpacked in Chrome/Edge to sync posts from already-logged-in **Instagram, Threads, X, and Facebook** tabs via 1-click sync, optional passive auto-capture while scrolling, and right-click **"Save link/post to Notes"**.
  - External open-source bridges (see [`bridges/README.md`](../bridges/README.md)) can push up to 40 normalized posts per request with atomic server-side deduplication by `externalId`:
    - [`bridges/docker-compose.rsshub.yml`](../bridges/docker-compose.rsshub.yml) — self-hosted RSSHub + Redis
    - [`bridges/instagram_home_bridge.py`](../bridges/instagram_home_bridge.py) — local Instagram Home Feed via `subzeroid/instagrapi`
    - [`bridges/x_home_bridge.py`](../bridges/x_home_bridge.py) — local X Following timeline via `d60/twikit`
    - [`bridges/ptt_bbs_bridge.py`](../bridges/ptt_bbs_bridge.py) — real-time Taiwan PTT BBS bridge via `PyPtt` (`wss://ws.ptt.cc/bbs`) with live push-score updates & `BBS 即時` comment snapshots
- **Feedly / Tapestry / Reeder Reader Upgrades:**
  - **Unified "All Feeds" View (`/journal?feeds=1`):** accessible under **More → Feeds**, with quick platform filter chips (`All`, `Instagram`, `Threads`, `X`, `Facebook`, `PTT`, `RSS`, etc.).
  - **Per-Space Auto-Prune Retention:** auto-delete untouched feed posts after 7 / 14 / 30 / 90 days while keeping anything pinned, converted to a todo, tagged, reacted, archived, commented, reminded, shared, edited, or with photos saved to Drive forever.
  - **Tapestry Soft-Mute Mufflers:** per-Space muted keywords and authors collapse matching posts into a 1-line stub with **Peek** / **Hide** (preserving keyboard navigation, selection, and context menus without triggering auto-translation).
  - **Reeder Calm Mode:** optional per-Space toggle suppressing automatic unread counts and unread dividers on high-volume feed Spaces while still honoring explicit manual "Mark as unread".
  - **1-Click & Automatic "Save photo(s) to Drive":** archives expiring external CDN preview photos into permanent Drive attachments on the entry manually, or **automatically whenever you Pin, Save to note, or Save/Move a post to another Space**.
  - **Inline Full-Article Reader & Reading-Time Badges:** 1-click **Read article** (`f`) expands truncated RSS/link posts inline via `POST /api/clip-url` with XSS-safe Markdown rendering, mixed English/CJK reading-time pills (`2 min read`), and 1-click **Save to note** (preserving Drive photos and making the full text searchable & offline-ready).
  - **Fast Newsroom Triage:** keyboard navigation (`j`/`k` next/prev, `Enter` open note, `f` full article, `s` pin & archive, `r` **Remind**, `l`/`d` 👍/👎, `v`/`o` original, `?` shortcut bar), 1-click **Save to space…** promote picker, and **Mark read** (`Mark all as read`, `Mark older than 24h`, `Mark older than 7 days`).
- **Native feed card presentation:**
  - Platform badge (`Instagram`, `Threads`, `X`, `Facebook`, `YouTube`, `Reddit`, `Bluesky`, `Mastodon`, `PTT`, `RSS`), `@author` handle, clickable **Open ↗** link, and responsive lazy-loaded media grid with expired-image fallback.
  - Automatically paused and blocked on end-to-end encrypted Spaces; feed management and ingestion are restricted to Space owners and admins.

---

## 2. Good Feedly Features to Keep & Build Next

Feedly has spent over a decade perfecting high-volume personal reading. Below are the best Feedly capabilities worth keeping in mind as we evolve Feed-Linked Spaces, organized by priority and how each fits `notes-app`.

### High Value (Next Milestones)

| Feature | What Feedly does well | How it fits `notes-app` |
| --- | --- | --- |
| **OPML Import & Export** | One-click migration of dozens of subscriptions grouped into folders | Import an OPML file creating/matching one Space per folder; export all connected Space feeds as standard `.opml` |
| **Feed Auto-Discovery** | Paste a normal site URL (e.g. `https://example.com`) and find its feed automatically | Parse `<link rel="alternate" type="application/rss+xml\|atom+xml\|feed+json">` on **Add feed** so users never hunt for XML URLs |
| **Auto-Prune / Retention** | Old unread feed items naturally age out instead of bloating storage | Per-Space retention setting (e.g. auto-delete unpinned, uncommented, unreminded feed posts after 7 / 14 / 30 days) while keeping anything the user acted on forever |
| **Mute Filters** | Hide noisy keywords, hashtags, reposts, or specific authors without unfollowing | Per-Space or account mute rules evaluated during ingest (`server/spaceFeeds.ts`) so unwanted posts never clutter the stream |
| **Archive Expiring Media to Drive** | Keep saved posts intact even when upstream links/images die | 1-click **"Save photos to Drive"** (or automatic on Pin / Forward / Save to Space) using existing `POST /api/fetch-image` + Google Drive attachments — essential for short-lived Instagram/Facebook/Threads CDN URLs |
| **Mark All / Mark Older as Read** | Fast "inbox zero" triage across busy feeds | Header action + keyboard shortcuts (`j`/`k` next/prev, `m` mark read, `v` open original, `s` star/pin) |

### Medium Value (Reader Polish & Smart Triage)

| Feature | What Feedly does well | How it fits `notes-app` |
| --- | --- | --- |
| **Unified "All Feeds" View** | Single chronological timeline across all followed sources | Dedicated filter or view merging all feed-linked Spaces, with quick platform (`Instagram`, `Threads`, `X`, `RSS`) and `Unread only` chips |
| **Full-Article Reader View** | Expand truncated RSS summaries into full readable text without leaving the app | 1-click **"Load full article"** button inside `EntrySheet` / bubble menu backed by existing `POST /api/clip-url` (`server/unfurl.ts`) |
| **View Density Modes** | Switch between **Title-Only** (fast scanning), **Magazine** (thumbnail + snippet), and **Cards** (visual grid) | Add compact feed density options alongside existing Space layouts (`List`, `Photos`, `Links`) |
| **Cross-Source Deduplication** | Collapse the same news link or repost appearing across multiple feeds | Normalize canonical URLs on ingest and group or skip duplicate stories within a configurable window |
| **Priority Authors & Topics** | Like Feedly Leo's "Prioritize": highlight must-read people or topics | Per-Space priority rules that badge or boost matching posts at the top of unread triage |

### Nice to Have (AI & Power User)

| Feature | What Feedly does well | How it fits `notes-app` |
| --- | --- | --- |
| **AI Daily Digest** | Morning briefing summarizing key unread posts instead of scrolling everything | Opt-in scheduled summary via Workers AI (strictly disabled on encrypted Spaces) with direct `[[card]]` links back to the underlying posts |
| **Logged-In Browser Extension** | Capture posts from walled gardens (especially Facebook Home Feed) directly from an already-logged-in tab | Thin Manifest V3 extension that pushes normalized posts (and optionally image blobs) straight to `POST /api/feeds/push` |
| **Newsletter Email-to-Feed** | Dedicated email address for Substack/email newsletters | Inbound Cloudflare Email Routing worker forwarding newsletters into a chosen Space via the same normalized feed pipeline |
| **Highlights & Save to Space** | Highlight key quotes while reading and file them into permanent research boards | Highlight-to-quote (already supported for replies) extended to save quotes + archived photos directly into a target notebook Space |

---

## 3. Ideas from Other Best-in-Class Readers

Complementary ideas from modern social, RSS, and read-it-later apps to consider alongside the Feedly features above:

| Source App | Standout Feature | How it fits `notes-app` |
| --- | --- | --- |
| **Folo** *(Follow / RSSHub)* | **Content-aware view modes** (*Social*, *Pictures*, *Videos*, *Articles*) & **Curated Lists / Bundles** | Pair visual Instagram/photo feeds with our existing **Photos** Space layout; allow importing/sharing a bundle of feeds in one click |
| **Iconfactory Tapestry** | **Mufflers (soft-mute)** | Collapse posts matching a muted keyword or noisy author into a 1-line expandable stub (*"Muted: spoilers — tap to peek"*) instead of hard-deleting them |
| **Iconfactory Tapestry** | **Synced reading position** | Sync the exact post where you stopped scrolling across web, iOS, and Android instead of forcing manual mark-as-read clicks |
| **Iconfactory Tapestry** | **Cross-platform custom views** | Mix specific accounts from Instagram + Threads + X + RSS into a single "Close Friends" or topic view without duplicating subscriptions |
| **Readwise Reader** | **Inbox / Later / Archive triage** | Keep noisy feeds in an ephemeral inbox and 1-tap promote keeper posts into a permanent Space or **Read Later** queue |
| **Readwise Reader** | **YouTube transcripts with clickable timestamps** & **1-tap AI Takeaways** | Reuse our existing clickable voice-transcript UI for YouTube feed items, plus optional inline 3-bullet summaries / Q&A |
| **Inoreader** | **Simple `If → Then` rules** | e.g. *"If a post mentions `release` or comes from `@author` → auto-tag `#important`, pin, create a reminder, or send a push notification"* |
| **Inoreader** | **Webpage change monitoring** | Watch a page that has no RSS feed (e.g. a changelog or release page) and post an entry whenever it changes |
| **Reeder (New)** | **Calm Mode (optional no unread badge)** | Hide intimidating `99+` unread counts on high-volume feed Spaces and rely solely on a synced "where you left off" marker |
| **Matter / Pocket** | **Listen queue (TTS) & reading-time badges** | Queue long articles/threads for audio playback alongside our continuous voice player, and show `2 min` / `12 min` badges to help decide read-now vs. **Remind…** |

---

## 4. AI Personal Newsroom (Built — Phases 1, 2 & 3)

Rather than browsing feeds chronologically, **More → Feeds** (`/journal?feeds=1`) is an AI-digested, labeled, clustered, steerable personal newsroom powered by Gemma 4 on Cloudflare Workers AI (strictly disabled on E2EE Spaces, with daily quota metering):

### Inspiration from Existing AI News & Feed Apps

| App / Site | Standout Ideas Kept | What `notes-app` Adds on Top |
| --- | --- | --- |
| **Particle News** | Cross-source event clustering, multi-perspective *"Opposite Sides"* / contrarian takes, entity extraction, and interactive Q&A on stories | Works on your *own* Instagram/Threads/X/Facebook + RSS feeds instead of only mainstream news publishers |
| **Feedly + Leo** | User-trained AI prioritization with plain-English interest prompts, noise filtering, deduplication, and topic trend tracking | Transparent user-owned weights + personal social feeds + native Notes/Todos/Reminders |
| **Folo (formerly Follow)** | Unified RSS + social (RSSHub) + newsletters with AI timeline summaries, auto-tagging, visual wall, and translation | Personalized `For You` ranking, story clustering, implicit feedback learning, and trend velocity |
| **Kagi News** | Calm, anti-doomscroll 5-minute structured daily briefing instead of an endless chronological firehose | Personalized to *your* feeds & taste profile with scheduled Morning Briefing + optional Web Push |
| **Summate / Meco** | Hands-off daily digest briefings condensing scattered subscriptions into skimmable summaries | Interactive per-label trend lenses (`24h` / `7d` / `30d`) + live drill-down into source posts |
| **Artifact** *(RIP)* | Implicit + explicit taste learning, clickbait/low-signal downranking, and fast per-topic controls | Runs privately over your own subscriptions with full "Why am I seeing this?" transparency |
| **Readwise Reader** | Deep AI Q&A (*Ghostreader*) and synthesis over saved items synced to permanent notes | Combines high-volume daily feed triage + AI Q&A + permanent Spaces/Todos/Drive in one app |

### Built Capabilities (Phases 1–3)
1. **Phase 1 — AI Auto-Labeling, Story Clustering & Steerable `For You` Ranking:**
   - Batched Gemma 4 enrichment (`feed_card_ai` keyed per `(card_id, lang)`): 2–4 normalized topic labels, 1-line TL;DR, story cluster key, content kind (`news`, `deep-dive`, `opinion`, `launch`, `visual`, `personal`, `promo`), 1–5 signal quality score, and entities.
   - Steerable Taste Profile (`feed_taste_profiles`): plain-English interest prompt + per-label/author/kind overrides + serendipity slider + implicit learning from pins, opens, and **👍 More / 👎 Less** feedback.
   - **`For You`** view with clickable topic label pills, collapsible multi-source Story Clusters, and a transparent `★` *"Why this rank"* breakdown.
2. **Phase 2 — Multi-Lens Briefings, Trend Radar & "Ask My Feed":**
   - Cached AI summaries across **Last 24h**, **Last 7 days**, **Overall (30d)**, and **Per-Label Deep Dives** plus a Particle-style **different angle / contrarian take**, alongside **Trend Radar** velocity badges (`↑ spiking`, `NEW`, `cooling`).
   - **"Ask My Feed"** grounded Q&A (supporting English & CJK retrieval) with verified clickable jump links to original cards.
3. **Phase 3 — Hands-Free Auto-Digest, Scheduled Morning Briefing, Reading Moods & Taste Check-Ins:**
   - **Background Auto-Digest:** opt-in toggle to automatically enrich incoming feed posts on `POST /api/feeds/push` and during the 5-minute Worker cron (stopping at 80/100 daily calls so 20 stay reserved for interactive actions).
   - **Scheduled Morning Briefing + Web Push:** pick a local hour (`0–23`) to automatically generate and cache your 24h Morning Briefing once per local day, with optional Web Push deep-linking straight to `/journal?feeds=1&mode=briefing` and an in-feed *"Morning Briefing ready"* callout.
   - **Reading Moods & Taste Check-Ins:** **Visual Wall** (responsive photo gallery supporting both external previews and Drive-archived photos), **Explore** (fresh perspectives outside already-boosted topics while still respecting muted topics), and **Taste Check-In** cards suggesting permanent overrides from strong learned signals (with a cross-device 7-day snooze).
