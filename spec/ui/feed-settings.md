---
status: final
code:
  - src/ui/pages/vaults.tsx
  - src/ui/FeedSourcesSection.tsx
  - src/ui/FeedAlgorithmSection.tsx
  - src/ui/feedAutoSummarizePrefs.ts
  - src/domain/feedSourcesCatalog.ts
  - server/spaceFeeds.ts
features:
  - features/feed-ai-summaries
screens:
  - feed-algorithm
---
# Feed settings

## Purpose

Where a Feed Space's posts come from, how it reads and how it ranks them; and one page in the app's settings with the same
ranking and AI choices for every Feed Space.

- The space's settings, from its ⋯ menu, with the pages Sources & sync, Reader and Feed algorithm.
- Settings → Feeds, also from the gear in More → Feeds.

## Layout

**Desktop:** one centred column, 720px at most, with a back arrow in a bar that stays. **Phone:** the same things in the same
order. Rows, tabs, pills and chips wrap; nothing scrolls sideways.

- **The space's settings** are cards of rows, each an icon, title, short summary and arrow: Feeds (Sources & sync, Reader,
  Feed algorithm); Space (General, People & sharing); Privacy & device (Privacy & AI, Just for you).
- **Sources & sync:** Feed sources; Dcard boards & extension (once Dcard is set up); Refetch & clear; Fetch log.
- **Reader:** Default view, then Reader preferences.
- **Feed algorithm:** a sentence on what it applies to, and AI used today; summary language and a row of pills for each board;
  the interest prompt, serendipity and morning briefing, with Save and Reset; reading pace; weight chips for boards, kinds,
  labels and authors.

## Wording

- No sources: "None connected", "Follow RSS feeds, blogs, or boards in this space.", "+ Add feed source".
- Add: "RSS / Web", "PTT Board", "Dcard", "Advanced / Import"; "Add & sync" or "Create bridge".
- A source: "Paused", "Sensitive", "Every 30m" or "Push bridge", "Not synced yet" / "Just now" / "5m ago", "12 imported".
- Its buttons: "Sync", "Filters" (PTT), "Pause" / "Resume", "Remove" then "Confirm remove"; a bridge has "Rotate token" then
  "Replace old token".
- Its pills: "Mark sensitive" / "Sensitive", "Auto-digest", "Post on open", "Comments on open" (PTT and Dcard only).
- A new token: "Tech — save this token now (shown once)", "Copy token", "Copy URL", "Done".
- "Refetch & update posts"; "Clear feed posts…", then "Clear imported feed posts in this space?", "Keep pinned and saved
  posts", "Clear posts", "Clear & refetch now", "Cancel".
- Fetch log: "All", "Boards", "Posts", "Comments"; "Refresh", "Clear"; "OK", "Rate limited", "Verify", "Error", "Skipped".
- Reader: "Default view" ("For You (Adaptive)", "Latest"); "Auto-prune old feed posts" ("Keep forever", "After 7 days", 14,
  30, 90); "Calm mode", "Hide unread counts and unread dividers on this space"; "Soft-mute keywords (comma-separated)",
  "Soft-mute authors (comma-separated)", "Save mufflers".
- "What do you want to read? (plain-English interest prompt)"; "Serendipity / Exploration (15%)"; "Scheduled Morning Briefing
  (local time)", "Send push notification when ready"; "Save algorithm preferences"; "Reset learned signals".

## Behavior

**For everyone in the space, changed by its owner and admins.** Space choices save on the device first; anything about
a source needs the server.

**They're one settings object, saved whole.** Send every field back, also ones you don't know, with `feed.enabled` true: a
partial one erases the space's description, icon, muted lists and boards.

- **Sources:** 25 at most. Checked every 15 minutes, 30 (the default), hour or 6 hours, picked when adding; the server checks
  busy ones more often and quiet or failing ones less. A new one syncs at once.
- **PTT:** fewest pushes All (the default), 10, 30, 50 or 100; skip [公告], on by default; tags, keywords and authors. Filters
  changes them later.
- **Bridge:** its token shows once. A new one replaces it.
- **Mark sensitive:** at once. Hides that board's posts for everyone in the space until they choose to see them.
- **Dcard:** 8 boards at most; 10, 20 (the default) or 30 posts each; auto-sync and loading popular posts ahead are off by
  default. These have their own button, "Save Dcard settings". Getting posts needs the Chrome extension on a computer.
- **Clear** removes feed posts only, never your own notes. Posts that are pinned, or that anyone in the space saved, are
  kept unless that's turned off; ones commented on or tagged go. At most 400 at a time.
- **Default view, auto-prune and Calm mode** save as they're changed. Muted words and authors have a button: 50 of each.
  A muted post becomes a one-line stub that can still be opened.
- **Auto-prune** starts at 14 days for a new Feed Space. It keeps posts that anyone saved, and those pinned, commented on, reacted
  to, tagged, archived, shared, saved to Drive, made a todo or given a reminder.

**For yourself, by any member.** Needs the server.

- **AI pills:** at once, off by default, undone if saving fails. The same choice shows on Sources & sync and both Feed
  algorithm pages. A row for all boards appears from 2 boards. What they do is in the feature's file.
- **Weight chips:** at once. Each press goes Normal, +2, −2, Normal. Without one, what was learned shows as "auto +0.4".
- **Saved together by the button:** prompt (800 characters), serendipity (0–50%, 15 by default), briefing hour (off by
  default) and its notification; on the app's page, the default language too.
- **At most 40 boards** can be chosen for each kind of AI summary; all of them is no choice, so it has no limit. A press that
  finds no room says "Only 40 boards can be chosen. Turn some off first." The row for all of them covers every board, though
  only 32 are listed. Turning a space's off leaves other spaces' on.
- **Reset learned signals** clears what was learned. The prompt and your own weights stay.
- **A space's page** lists only its own boards, labels and authors.

## States

- **Loading:** "Loading feeds…", "Loading fetch history…". **Failed:** the message and "Retry"; "+ Add feed source" still works.
- **A source that failed to sync** shows its last error in red on its row.
- **Not an admin:** only Feed algorithm shows under Feeds, and the space's language can't be changed.
- **Encrypted space:** no Reader; Sources & sync only explains why; no AI.
- **Cloud translation off:** the AI pills, language and briefing go, with a line saying why. The prompt, serendipity
  and weights stay.
- **A PIN or hidden Feed Space is locked:** the app's page leaves out its boards, and any topic or author, learned or
  boosted, that isn't also in an unlocked space.
- **View-only:** Feed algorithm shows only "Turn off view-only mode to change feed algorithm preferences."

## Deliberate choices

- Pills and chips save at once while the rest has a button, and saving the form never undoes a pill.
- The AI pills are on two pages, and always agree.
- A space's page never shows another space's boards. Turning one off from "all" keeps the other spaces' boards on.
- Weights stay when cloud AI is off: ranking works without it.
- Loading popular Dcard posts ahead is off by default, because Dcard blocks people who load too much.
- A space with only PTT or Dcard starts in 繁體中文 even on an English device: summaries of Chinese posts came out in English.
- Todo archiving, auto-delete and room rules aren't shown for a Feed Space.

## Platform differences

- The Chrome extension runs only in a computer's browser, so native apps leave out linking it.
- Native apps use their platform's own form rows and pickers, with the same words and order.
