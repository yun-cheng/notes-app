---
status: draft
code:
  - src/ui/FeedNewsroom.tsx
  - src/ui/pages/journal.tsx
  - src/ui/bubbles.tsx
  - src/ui/EntryMenu.tsx
  - src/ui/DcardTopicFeedSection.tsx
  - src/ui/feedQuickFilter.ts
  - src/ui/feedReadState.ts
  - src/ui/feedSpaceSession.ts
  - src/domain/feedDisplay.ts
  - src/domain/feedFilters.ts
  - src/domain/feedPasses.ts
  - src/ui/feedPasses.ts
features:
  - features/feed-ai-summaries
  - features/feed-likes-and-bookmarks
screens:
  - feed-space
---
# Feed list

## Purpose

The posts of one Feed Space, or of all of them (More → Feeds). Read-only: no writing box, layout switch or call button.
**For You** ranks posts by taste; **Latest** lists them by date. A Feed Space opens in its own default view (For You unless
set to Latest); all feeds open in For You.

## Layout

**Bar at the top, always in view.** First row: the space's icon if it has a picture or emoji, title and number of posts; Refresh feed, Search, Lock (PIN
spaces) and ⋯, or a settings gear for all feeds (not in view-only). Second row: the filter chips, with the sort button at the right.

**For You:** one column, 640px at most. Posts share one rounded surface with thin lines between. A post, in order:

1. A round avatar at the left, 36px, or 32px on a phone. Beside it: author › source › category, age, ✓ if read, pin, Sensitive, kind; at the far
   right ★ score and ⋯.
2. The AI summary, if there is one.
3. The whole title, then up to 5 lines of preview with its line breaks. No preview if it says the same as the summary.
4. Photos: one full width, two side by side, more in a grid.
5. Up to 3 Dcard tags, then AI topics.
6. Like, Comments, Save, and Dcard's views.

Posts on the same story within 7 days share one card, the best first, with a button for the rest.

**Latest:** the same column, but separate cards under day headings that stay in view. A card has no avatar, score, summary or
⋯. It has ↗ to the original, a 2-line title, a 5-line preview, photos, tags, up to 3 link cards (never for the post's own photos; an address with a card isn't in the
preview too, unless there are words with it), then Like, PTT's push score, Comments, Save,
views and time.

**At the bottom right:** Refresh feed and Scroll to top, round.

**Phone** (under 860px): a back arrow; the chips are one row that scrolls sideways; each chip's menu and ⋯ open as a sheet from
the bottom. Under 640px, For You runs edge to edge.

## Wording

Chips, in order. A chip shows its name until something other than its default is picked.

| Chip | Choices, the default first | Shown |
|---|---|---|
| For You | For You, Latest, Briefing & Trends, High Signal, Visual Wall, Explore | always |
| Source (one space) | All sources, then each with its count | 2 or more |
| Platform (all feeds) | All platforms, then each | 2 or more |
| Gender (an icon) | All genders, Male (藍頭), Female (粉頭), Other / Unspecified | Dcard posts |
| Unread | Unread, Read, All posts | always |
| Time | All time, Last 1h, 3h, 6h, 12h, 24h, Last 3 days, Last 7 days | one space |
| Topic | All topics, then up to 30 | AI topics exist |
| "Stock › 新聞 ×", "#tag ×" | press to clear | picked on a post |
| Pinned | on or off, off | one space, if there are any |
| Saved | on or off, off | there are any |
| Sensitive | on or off, off | a board is marked sensitive, and none is picked |
| Clear all | | a filter is on; it leaves the view and sort alone |

- Sort, in Latest of one space: "Newest", "Hot", "Oldest". With Unread set to Read, in every view but the briefing, it's "Read
  time" or "Rank" instead; with Saved on, "Saved time" or "Rank". The time is the default, the latest first.
- ⋯: "Sync feeds" (admins), "About this space" (shared, phone), "Translate space", "Archive" (if any), "Trash", "Lock now",
  "Space settings".
- "Story cluster · 3 posts (PTT, Dcard)", "Show 2 more takes on “…”", "Explore · serendipity pick".
- "Muted (keyword) · author" with "Peek", then "Hide". "Feed refreshed", "Refreshed feed · cleared 5 read".
- Ages: "now", "5m", "3h", "2d", then "Mar 4", or "Mar 4, 2025" in another year.

## Behavior

- **Opening:** a press anywhere on a post that isn't a button. Selecting its text doesn't open it. Comments opens the post at
  its comments. A photo opens the photo viewer.
- **Source, category and tag on a post** filter the list; the same one again clears it. A category belongs to its own
  board. In all feeds, a source filters by its platform.
- **Read:** opening a post, its original or its AI summary marks it read, on all your devices within seconds.
- **Unread:** a post read now stays, dimmed, until a refresh, Clear all, a new pick of this chip, or coming back to the space.
  One read on another device goes as the app is opened, if you're at the top; after that it's only marked.
- **Order in For You:** highest score first, with a few picks from outside your taste, then frozen: opening, liking and syncing in the background never move a
  post. New ones go to the end. Refresh, Sync feeds, a new filter, Boost or Less under ★, and the taste check-in rank again.
- **Scrolled past, not opened:** a post that was on screen for 1.5 seconds in For You, High Signal or Explore and then left past the
  top goes lower in For You, from the next time it's ranked: once, below unseen ones like it (−12); twice, clearly lower (−35);
  three times or more, below nearly all that's unseen (−120), but never hidden. A post counts once between two refreshes, however
  often it's scrolled over. ★ always says so: "Scrolled past once", "Scrolled past twice", "Scrolled past 3 times or more". 20 or
  more new comments since, and half as many again as it had, take one time off. After 10 days it no longer counts. Opened, liked,
  saved and pinned posts don't go lower, and passed ones aren't among the picks from outside your taste. A story of several posts
  goes by the one shown. It follows the account to its other devices, where a feed opened before shows it from the next refresh;
  Reset learned signals clears it. The Mac, iPhone and Android apps neither count nor show it yet.
- **Scrolling, or opening a post, before a refresh is done** keeps the order on screen; the answer still on its way counts the next time.
- **Refresh feed** syncs with our server, drops read posts, ranks again and goes to the top. It doesn't ask the sources for
  posts: Sync feeds does.
- **The round buttons** show once scrolled 400px. Refresh also shows, with a dot, whenever read posts are waiting to go.
- **More posts** load before the end is reached: 36 at a time in For You, 150 in Latest.
- **Coming back** to a space restores its place, filters and sort, but not Sensitive, Topic or the search. This is only in memory, and
  is forgotten when any private space locks.
- **Sensitive** posts are hidden until its chip is on. Picking a sensitive source shows its posts.
- **Post menu:** ⋯ in For You; right-click in both. Open, Open original, Mark as read / unread, Save to Space…, Save photos to
  Drive, Pin, Remind…, More / Less like this, Translate and Select (Latest), Copy, Copy original link, Share…, Hide posts from (admins), Move to
  Trash. On selected text or a link, the menu for that instead.
- **★ score** opens why it ranks there, with Boost and Less.
- **The other views:** High Signal is posts of quality 4 or 5. Explore puts posts outside what you've boosted first, without
  votes counting, and leaves out promos, quality 1 or 2, posts marked Less, and anything turned down. Visual Wall is a grid of posts with photos or videos.
- **Muted posts** come last in For You and stay in place in Latest. The other views leave them out.
- **Above the posts,** when there's a reason: Dcard's check, the space's description and pinned posts; in For You, a taste
  check-in; there and in Explore, a board you might like.

## States

- **Loading:** posts on the device show at once, with no spinner; summaries and the final order follow.
- **Empty, For You:** "No feed posts yet. Add or sync a feed source in this space’s settings to start reading.", with
  "Manage feed sources" for admins. **Filtered to nothing:** "No feed posts match the current filters."
- **All read:** "You’re all caught up (12 read posts)." with "Show read posts".
- **Only sensitive ones left:** "3 posts from sensitive boards are hidden." with "Show sensitive".
- **Offline:** the list works, and Refresh says "Couldn't check for new posts. Showing what's on this device." **No cloud AI** (encrypted, or Cloud translation off): no summaries, Like or Save.
- **View-only:** no Like, Save, Sync feeds or round buttons.

## Deliberate choices

- The order never moves under the reader: opening or voting changes neither scores nor places, and a read post isn't pulled
  away mid-scroll. That goes for scrolling past too: it counts from the next refresh.
- Posts scrolled past go lower rather than away, so that a refresh starts with what hasn't been seen (the owner's idea, 2026-12-30).
  Only For You does this: Latest stays by date, and High Signal and Explore keep their own order for now.
- Scrolling past one post again and again counts against that post alone. Its board, author and topic learn from the first time only.
- Refresh and Sync are two actions.
- Saved shows read posts too, unless Read is picked, which shows only those.
- Titles don't change colour when pointed at, since the whole card opens.
- Comments never open inside the list. The post menu has no editing: posts are read-only.
- If summaries were already kept, a background load that fails says nothing. Otherwise the reason and Retry show above the posts.

## Platform differences

- Mac, iPhone and Android use their own menus and sheets for the chips, with the same choices, words and order.
