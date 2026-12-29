# Performance

How fast each app is with a real person's amount of notes, measured, so it needn't be measured again to know: what
was tried, how, the numbers before and after each fix, and what's still slow. Measure again after a change that could
move these numbers, and update this file with the new ones and the date.

_Last measured 2026-12-27 (server D1; web bundle & warm reload 2026-12-11; Photos 2026-12-08; the rest 2026-12-03)._

## The data

The demo account (`npm run demo`) with its years of history (`scripts/demoHistory.ts`): 10,197 cards for Demo, of
which 8,999 show in the journal, 1,970 photos and 87 videos in 935 entries, 814 links, 332 files, 307 archived, 193 in
the Trash, over twelve years, in eight vaults.

## How to measure

**Web**, with `npm run dev` and the demo seeded. Scripts in `scripts/perf/` drive a headless Chromium (the one
Playwright keeps in `~/Library/Caches/ms-playwright`) over the DevTools protocol, each in its own browser profile under
`scripts/perf/.profile*` (ignored by git), signing in through `/demo` when it needs to:

| Script | Measures |
|---|---|
| `node scripts/perf/pages.mjs [page]` | Each page: ms until it stops changing, its elements, and a CPU profile by function |
| `node scripts/perf/interact.mjs [step]` | Rail jumps, scrolling, typing in the journal box and in search |
| `node scripts/perf/first-sync.mjs` | A first sign-in from an empty browser until the whole demo has synced |
| `node scripts/perf/edit.mjs` | Ticking a todo: ms from the click to the bubble showing it, six times |
| `node scripts/perf/photo-shift.mjs` | Photos in a browser that has never seen them: whether a tile moves as it loads |
| `node scripts/perf/production.mjs [--warm]` | The production build (`npm run build`, then `npx vite preview --port 5192`): first sync, or a launch with the cards there, and ticking a todo |

The dev server runs React's development build, several times slower than production: compare like with like.

**iPhone** (Simulator, iPhone 17 Pro, Debug build): CPU time used in the first eight seconds after opening a page, and
how long a first sync takes to store every card:

```bash
U=DE9E5672-FBF7-4AA8-BFBE-4F5B1ADADE0A; pid=$(xcrun simctl launch $U dev.notesapp.notes.dev -server http://localhost:5191 -page photos | awk '{print $2}'); for t in 1 2 3 4 5 6 7 8; do sleep 1; ps -o time= -p $pid; done
```

For a first sync, stop the app, take `notes-u-demo.sqlite*` out of its data folder (`xcrun simctl get_app_container $U
dev.notesapp.notes.dev data`, then `Library/Application Support/Notes`), launch it, and count `cards` with `sqlite3`
every half second.

**Mac** (Debug build): the same CPU count after `open -n "Notes Dev.app" --args -server http://localhost:5191 -page
photos`. The app's sandbox folder can't be read from the shell, so a first sync is measured on the iPhone instead.

**Android** (emulator `Medium_Phone_API_35`): measure the **bench** build, `./gradlew installBench
-Pserver=http://localhost:5191` (`Notes Bench`, a release build that isn't debuggable but can be profiled). A debug
build runs most code in the interpreter and is several times slower, so its numbers mislead. Sign it in with Use the
demo account on its sign-in screen (with `adb reverse tcp:5191 tcp:5191`). Time a launch with screenshots
(`adb exec-out screencap`) rather than `uiautomator dump`, which takes a second or two itself. Profile with the NDK's
simpleperf, `python3 $ANDROID_SDK/ndk/<version>/simpleperf/app_profiler.py -p dev.notesapp.notes.bench -r "-e
cpu-clock -f 1000 -g --duration 15"`; the bench build's names are shrunk, so look them up in
`android/app/build/outputs/mapping/bench/mapping.txt`.

## Results

### Web

| What | Before | After | Fix |
|---|---|---|---|
| Opening Photos | 3.05 s, 16,046 elements | 0.10 s, 673 elements | Draws only the tiles near the screen; dates written by a formatter made once (`formatDate`) |
| Opening Links | 0.28 s, 12,430 elements | 0.12 s, 2,608 | Draws 150 at a time, as the journal does (`useShownItems`) |
| Opening Files | 0.31 s, 17,505 elements | 0.19 s, 7,855 | The same |
| Search, typing "coffee beans" | slowest key 75 ms; 37,939 elements after | slowest key 35 ms | Index built once for each change to the cards; 100 results drawn at a time |
| First sync, dev server | 8.5 s | 2.7 s | Pulled pages put away 2,000 cards at a time (`PULL_BATCH`), so the page is drawn 5 times, not 50 |
| First sync, production build | | 3.5 s | |
| Reload, production build | 2.18–2.77 s (419 ms in `useFold`, 52 ms in `keepScrollbarRoom` on Linux Chrome) | 1.70 s across 10,550 cards (`dcl` 440 ms; `useFold` 0 ms, `keepScrollbarRoom` deferred) | Shared `ResizeObserver` in `useFold` (`bubbles.tsx`); measure `--scrollbar-room` once per session on next frame (`ScrollRail.tsx`); synchronous plaintext/sealed card decode fast path (`Keyring.decodeSync`, `CardsContext`) |
| Initial boot JS (`dist/index.html` entry + `modulepreload`) | 1,865.5 kB raw (598.5 kB gzip; single entry chunk) | 1,494.4 kB raw (491.9 kB gzip; −371.1 kB raw / −106.6 kB gzip) | Lazy-load `hash-wasm` Argon2id WASM (`vaultKeys.ts`), secondary routes, `CommandPalette`, `EntrySheet`, and heavy import/connect modals with zero ineffective dynamic imports |
| Ticking a todo, dev server | 125–213 ms | 88–175 ms | Cards kept in memory and each write put into them, rather than reading all 10,000 back (`DexieStore`) |
| Ticking a todo, dev server, bubbles drawn only when theirs changes | 93–111 ms | 58–93 ms | Bubbles memoized, reading the cards through `useCardsSelect` and `useServices`; the selection object kept; the rail's days kept when the same |
| Ticking a todo, production build | 69–107 ms | 19–23 ms (first tick 46 ms; dev 62–77 ms) | Optimistic in-memory update before IndexedDB commit (`DexieStore`); incremental `updateIndex` + pre-sorted `entriesByCreated` + cached `entryDay`; `FilterPanel`, `SortMenu`, and `PageOrNotHere` read via `useCardsSelect`; skip encrypted-vault scans when none are open |
| Moving 17 entries to the Trash, dev server | 3.6 s, one after another; Undo 3.2 s | 0.2 s, together; Undo 0.1 s | One write for them all (`setDeletedAll`, `updateAll`, `revert`), and the page told once (`subscribeCards`) |
| Photos tiles moving as they load | moved (laid out as squares) | none of 40 moved | Each photo's size kept in its block (`width`, `height`) |
| Opening a HEIC photo (900×1200), longest the page stood still | 12 ms | 5 ms | Decoded in a worker (`heic.worker.ts`); a phone's full-size photo, not measured, takes far longer |

Already fine, unchanged: the journal reloads in about 1.2 s on the dev server; Calendar, Timeline, Tags, History and
Vaults open in under 0.1 s; Trash, Archive and a tag's journal in 0.2–0.4 s (150 entries drawn); an open entry in 0.3 s;
a jump on the rail settles in under 0.2 s; typing in the journal box takes 17 ms a key.

### iPhone and Mac

| What | Before | After | Fix |
|---|---|---|---|
| iPhone first sync, storing all 10,322 cards | | 3.5 s | Pulled pages put away 2,000 cards at a time; each card parsed once until it changes |
| iPhone Photos, CPU in its first 8 s | 27 s | 2.7 s | Draws only the tiles near the screen |
| Mac Photos, CPU in its first 8 s | | 2.2 s | The same |
| iPhone scrolling Photos, main thread busy over two flicks (`sample <pid> 7 1`) | 38% of samples, half of them the page worked out again | 10%, almost none of it the page | Days, memories, stacks and layout kept until something they're made of changes (`PhotoShelf`). CPU in all is about the same (2.0 and 2.3 s for three flicks) |
| Other pages, CPU in their first 8 s | | iPhone 2.2–3.0 s, Mac 1.5–2.5 s | |
| An empty journal while loading | "Nothing yet" until the cards were read | blank until read | `loaded` |
| Mac scrolling the journal, main thread busy over 8 s of scrolling (`sample <pid> 8 1`) | 922 samples, 683 of them the rail working out its marks again each frame | 574, none of them the rail (about 300 of those were the measuring tool's accessibility reads) | The rail's marks kept until its days or height change (`RailMarks`) |
| iPhone launch, every card read and indexed (Debug build, Simulator) | | 1.4–1.7 s after the process starts, 0.9 s of it reading the cards | Fast enough that showing the newest first, as Android does, would save under a second: not done |

### Android (bench build unless said)

| What | Before | After | Fix |
|---|---|---|---|
| Photos page | crashed: one box 391,838 px tall | opens, about 3 s of CPU | Drawn in bands of at most 20,000 points, and only tiles near the screen |
| Scrolling Photos, six flicks (photos seen before) | main thread 1.8 s, 4.9 s of CPU in all; slowest 5% of frames over 200 ms | 0.57 s, 3.0 s in all; over 117 ms | Days, memories, stacks and layout kept until something they're made of changes; each entry read once for what it says of its photos |
| Main thread's share of a first sync (debug) | 56%, mostly the attachment sweep and parsing replies | 10% | Replies parsed and the sweep planned off the main thread |
| Launch with 10,000 cards, CPU | 5–6 s, 28% of it making regular expressions | 4 s | Patterns made once (`DateKey`, `TimeKey`, `Doc`) |
| Launch with 10,000 cards, until the journal shows | 7.0–8.3 s (one 12 s), timed by screenshots 0.4 s apart | 6.0–7.6 s | Cards read on every core at once when there are many (`allCards`) |
| Launch, until entries show, by Android's own count (`reportFullyDrawn`, "Fully drawn" in `adb logcat`) | 3.4–5.9 s fresh from install; 1.7–2.2 s warm | 2.6 s fresh from install; 1.4–2.0 s warm | Direct `Cursor` reads (`SqliteStore.readCards`); moved WorkManager, AndroidKeyStore token decrypt, SQLite open and link-preview cache decoding off the main thread; cached preview decodes for `allCards`; skipped redundant first `onResume` refresh; added app baseline profile (`src/main/baseline-prof.txt`) |
| Launch, until the first frame ("Displayed") | 2.3–4.1 s fresh; 1.3–1.5 s warm | 1.45 s fresh; 0.73–1.18 s warm | Same startup off-main-thread work + app baseline profile compiled at install |
| First-time search on 10,000 cards | > 3 s waiting on "Searching…" (20+ s on debug; ANR before backgrounding) | instant (< 0.5 s, results appear as typing finishes) | Replaced per-call `Regex` in `CardSearch.tokenize` (30,000+ compilations/build) with a zero-regex Unicode scanner, built a sorted inverted index in parallel across cores, and pre-warmed search in the background once `loaded = true` |
| Memory search takes, 8,507 entries (built on the JVM, as `:core:test` runs; heap after a collection) | 90 MB each, and a sync could leave several being built at once: a phone with a 256 MB limit ran out (2026-12-28) | 25 MB, one at a time, once a sync settles for 1.5 s; same results for 254 searches, 2.0 s for them all rather than 2.6 s; on the emulator with the demo's 10,000 entries, the whole app's heap peaks at 73 MB while it opens | Each word kept once in a sorted list, entries hold its place there rather than a set of words of their own (`CardSearch`); a build stops when a newer one starts (`warmSearch`) |
| First sync | | about 21 s of CPU (debug: 41 s, over a minute) | Pages put away 2,000 at a time; each card parsed once |
| An empty journal while loading | "Nothing yet" for several seconds | blank until read | `loaded` |

### Server (Cloudflare D1, free plan: 5 million rows read and 100,000 written a day)

Measured 2026-12-26 on the live database (7,376 cards, 4,884 feed posts in two feed spaces, 10 feeds, 3 people signed
in): daily totals from `wrangler d1 insights notes-app --remote --time-period <1h|6h|1d> --sort-by reads --json`, and
single queries run read-only with `wrangler d1 execute notes-app --remote --json`, whose `meta.rows_read` is D1's own
count. D1 never runs `ANALYZE`, so it plans with no `sqlite_stat1`: the no-stats plan in `server/queryPlan.test.ts`
is the one production runs (`expectWithoutStats` checks it, with `node:sqlite` standing in for D1's SQLite, so
measure on D1 too).

| What | Before | After | Fix |
|---|---|---|---|
| Whole database | about 4.9 million rows read by 17:00 UTC (a first reading, with `--limit 100` and Cloudflare's delay, said 4.36), most of it before #154 was live; the day's 5 million ran out about 19:55 | with #154 live, about 130,000 an hour while the digest worked through older posts, nearly all of it the two rows below | Feed AI digest and other crons (#154), deployed by hand 2026-12-26 |
| Checking which posts on a feed page may use shared AI summaries (`loadTrustedSharedAiCardOrigins`), 30 posts | 5,048 rows read (every saved feed post in the person's spaces) | 270 | Starts from the posts asked about (`json_each … CROSS JOIN space_feed_items`) so `idx_space_feed_items_card` is used. The same check for public posts (`filterEligiblePublicRssCardOrigins`) already read 210 and is unchanged |
| Learning from what was opened or skipped while scrolling a feed (`POST /feeds/feedback/batch`, up to 20 posts), and checking the posts a morning briefing cites | about 7,000 rows read a call (every card in the person's spaces; 27 calls were two thirds of all reads in two hours) | 125 for 20 posts, where the old lookup read 7,119 for the same rows (2026-12-27) | Starts from the posts given (`READABLE_FEED_CARDS_BY_ID`), as above |
| Summarizing given posts (`POST /feeds/digest/enrich` with `cardIds`: one post opened or Summarize tapped, or a push's new posts) | 20 posts: 2,611 in one space, 5,139 in all of them | 125 and 145 (2026-12-27) | `loadUserFeedCards` starts from `cardIds` when it's given them |
| Polling a feed whose posts were all seen before | one write per post seen, every poll: about 2% of the daily write limit per feed | one write per post a day | `last_seen_at` refreshed only when over a day old (`touchSeenFeedItems`); cleanup drops posts unseen for 180 days |
| Scheduled AI digest, finding posts to summarize, each run with new posts | about 5,700 rows (the past week's feed posts in both spaces) | about 1,500 (two days') | `AUTO_DIGEST_WINDOW_MS`: looks back two days, not seven |
| The same, 2026-12-27: 43% of the reads reported since midnight UTC | 3,174 rows read a run (two days' posts, in 12 spaces) | 24 with nothing new, 723 with 500 changes since the last run | Reads only what came after `last_auto_digest_seq` (`sinceSeq`, by `cards_vault_seq`), the marker that already said whether to run. With over 1,000 changes since, it searches by date as before |
| Trimming a space's fetch log to its newest 100 | about 100 rows read after every fetch, 10% of the reads reported since midnight UTC 2026-12-27 | once a day, each row read once | `removeOldFetchLogs` in the daily cleanup |
| Whole database, 2026-12-27, 00:00 to 05:12 UTC, before the two rows above | | about 38,000 an hour, or 920,000 a day: 25,000 as reported, scaled by the background runs Cloudflare's delayed report left out (239 of 375 were in it) | #158 and #167 |

## Still slow

- **Android: full background load of 10,000 cards** still takes a couple of seconds after the newest 300 entries appear
  (though `Displayed` is now 0.73–1.45 s and first search is instant once loaded).
- **Checked by hand after the bubbles' change (2026-11-26):** a tag renamed on another device shows under every bubble
  within 90 ms, as does a linked entry's new title; picking, Escape and a bubble's menu work.
- **Not yet measured:** ticking a todo or typing on the Mac, iPhone and Android; scrolling the journal for a long time
  on each.
