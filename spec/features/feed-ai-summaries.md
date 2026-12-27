---
status: final
code:
  - src/ui/FeedPostAiSummary.tsx
  - src/ui/FeedCommentSummary.tsx
  - src/ui/FeedNewsroom.tsx
  - src/ui/feedDigestCache.ts
  - src/ui/feedAutoSummarizePrefs.ts
  - src/domain/feedDigest.ts
  - src/domain/privacyTiers.ts
  - server/feedDigest.ts
appears:
  - ui/feed-list
  - ui/feed-post
  - ui/feed-settings
---
# AI summaries of feeds

## Purpose

Get through many posts quickly: one line for each, more on demand, a summary of the comments, and briefings over many posts.

## Rules

- **Which spaces:** every one that isn't end-to-end encrypted, with Cloud translation on. A PIN or hiding doesn't matter, but a
  space that asks its members for a PIN has none for one who hasn't set it. Elsewhere the app shows no AI and sends nothing.
  View-only makes nothing new: the list still shows summaries that are there, and an open post shows none.
- **Which posts:** never an archived, view-once, expired or deleted one, or a template.
- **A post's summary** is one line, a longer version, up to 4 topics, a kind and a quality from 1 to 5. Everyone in the space
  with the same summary language sees the same one.
- **100 AI calls a day** for each person, over everything here. Work in the background stops at 80. A kept result costs nothing,
  and a failed call is given back.
- **By itself, all off by default,** each for chosen boards or all of them:
  - Auto-digest: new posts, in the background.
  - Post on open: when the text has 120 characters or more.
  - Comments on open: PTT and Dcard, from 5 comments.
- **Language of a post's summary,** the first that applies: the space's own; the post's, if the space says to match it; the
  account's default; the post's; the device's (English in the background). A post's own is known only when it's Chinese,
  Japanese or Korean; PTT and Dcard count as Traditional Chinese. One in the wrong language is never shown.
- **While a space is locked,** nothing made from it shows: no summaries in all feeds, no briefing or answer that may be about it,
  and in the app's settings none of its boards, topics or authors. Its summaries leave memory when it locks, and a PIN or hidden
  space's are never written to the device.
- **Over all feeds,** the briefing and Ask My Feed include the PIN and hidden spaces that are unlocked. One made with them is kept
  apart, goes as one of them locks, and is asked for again. The morning briefing never has them.
- **For this, an app sends** which PIN, hidden and other people's Feed Spaces are unlocked now (`private=` on the digest,
  `privateSpaces` for the briefing and Ask), or leaves it out if it doesn't hide all of the above.
- **When a space is encrypted, or Cloud translation is turned off,** each device drops the summaries it kept of it, on screen
  too, once it hears of it.
- **Sensitive boards** are never summarized in the background, or used in briefings. One post's
  works, asked for or by itself with Post on open.

## Flow

1. **In the list** a post with a summary shows its line in full. A press opens the longer version in place, and another closes it.
   Without a longer one: "Generate fuller summary". There, "Summarize comments" gives the same summary as the post's page;
   for a Dcard post not opened yet it's "Open post to load comments".
2. **Opening the post** shows the summary above the text. If there's none and Post on open covers the board, it's made then. For
   Dcard, once the whole text has come. Summarize at the top shows only while there's no summary.
3. **The summary's box** has the line, the longer version, topics, "Cached" if it cost nothing, and Refresh to make a new one.
4. **If the post's text changes,** the old summary goes.
5. **Comments:** Summarize gives a short summary, up to 6 points, a "Different angle" and today's use.
6. **If it fails:** the reason with Retry, or, with a summary already there, that summary with the reason under it. Made by itself,
   it's tried once each time the post is opened. At the limit: "Daily AI digest limit reached (100/day)".
7. **Briefing & Trends:** "Last 24h", "Last 7 days" (first) or "Overall (30d)", and a topic if picked. Ask My Feed answers with links to posts.
8. **Morning briefing:** at the hour picked, once a day, with a notification if wanted. For You in all feeds shows a banner to it.

## Where it appears

- **Feed list:** the summary, and its comments', on For You, High Signal and Explore posts, and as Visual Wall's caption; topics, kind and score; the Topic chip; Briefing & Trends;
  the morning banner. Latest has no summaries.
- **Feed post:** Summarize at the top, the summary's box, Summarize in the comments.
- **Feed settings:** the language, the three choices for each board, the briefing, and today's use. The choices are on Sources & sync
  too.
- **Space settings → Privacy & AI:** Cloud translation, which allows all of it.
- **MCP** reads what's there and never makes any: `get_feed_digest`, `get_feed_taste`, `update_feed_taste`, the
  `notes://feeds/digest` resource and the `feed_digest` prompt. No comment summaries.

Server: `GET /api/feeds/digest`, `POST /api/feeds/digest/enrich`, `/feeds/briefing`, `/feeds/ask`, `/feeds/ptt/comments/summarize`,
`/feeds/dcard/comments/summarize`; `PUT /api/feeds/taste`. Language rules, with tests: `src/domain/feedDigest.ts`.

## Deliberate choices

- A PIN keeps a space off the screen, not from our server. Only encryption does that, so only encryption stops AI, as with
  cloud translation.
- The morning briefing is made, and notifies, when nobody knows which spaces are unlocked, so it never uses a PIN or hidden one.
- There's no AI button over the whole list: summaries come from each board's settings or from a post.
- 20 calls a day are held back for what you ask for yourself.
- What you say you like isn't sent for a post's summary, since everyone in the space sees the same one.
- The line in the list is never cut short, and doesn't turn bold when opened. Opening it
  marks the post read, since for many posts it's all one reads; the post stays where it is.
- Short posts aren't summarized by themselves, to save calls.
- Nothing is fetched ahead when the app starts: that used up the database's daily limit.

## Platform differences

- None.
