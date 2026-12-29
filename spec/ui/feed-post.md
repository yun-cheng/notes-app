---
status: draft
code:
  - src/ui/EntrySheet.tsx
  - src/ui/FeedReaderBody.tsx
  - src/ui/PttComments.tsx
  - src/ui/DcardComments.tsx
  - src/ui/ShortMediaLinkCard.tsx
  - src/ui/DcardQuotedPostCard.tsx
  - src/ui/FeedYouTubeEmbed.tsx
  - src/ui/FeedPhotoLightbox.tsx
  - src/ui/FeedAvatar.tsx
  - src/domain/pttReflow.ts
  - src/domain/pttStyle.ts
  - src/domain/shortMediaLink.ts
  - src/domain/linkAddress.ts
features:
  - features/feed-ai-summaries
  - features/feed-likes-and-bookmarks
screens:
  - feed-post-detail
---
# Feed post

## Purpose

One post from a feed, with its photos, videos and the source's comments. Read-only. It's a full page, not a dialog, and
opening it marks the post read.

## Layout

**Bar at the top, always in view:** Back, the space's name, then Summarize, Refetch and Original (icon and label), then ⋯.

**One column**, 640px at most, on a card. **Desktop:** the sidebar stays, and works. In order:

1. Avatar: Dcard's persona photo, else an initial on blue (male) or pink (female), a silhouette if anonymous, else an initial on
   a colour from the name. Author › source › category; Sensitive; age and last sync.
2. Title.
3. AI summary of the post.
4. Dcard's verification bar, when needed.
5. The text, with photos, videos and link cards in their places.
6. Photos that had no place in the text, then those saved to Drive.
7. Dcard: posts it quotes, #tags, then likes, comments, saves and views.
8. Like and Save.
9. PTT: Related posts. Then Comments. Other sources have no comments.

**Phone:** no sidebar, and the page covers any bottom bar. Under 640px there's no card, edge to edge, and the three buttons at
the top are icons only.

**Photos** fill the column, 620px high at most. Stickers are small (160px at most), at the left, with no frame.

**Comments** are tight rows: 24px avatar, thin lines between. Dcard's replies sit under their comment with a line down the side.

## Wording

- Top: "Back", "Summarize" / "Summarizing…", "Refetch" / "Refetching…", "Original", "More options".
- ⋯: "Save to Space…", "Original line breaks" (PTT), "Pin" / "Unpin", "Remind…", "Less like this"; "Copy", "Copy original link", "Share"; "Move to
  Trash".
- Setting a reminder says when it is; where notifications are off, it adds "Notifications are off in this browser." with **Turn on**
  (the apps: "on this device").
- Comments: "Comments (24)", "Sort" (Dcard), "Filter", "Search comments", "Summarize", "Refresh".
  - PTT: "All comments", "Upvoted (↑)", "Downvoted (↓)", "Author (OP)".
  - Dcard: "All comments", "Popular", "Author (OP)"; sorted by "Dcard default", "Oldest (B1…)", "Newest", "Most liked". Groups:
    "Pinned by OP", "Popular comments", "All comments".
- A comment's menu: "Highlight comments by X" / "Clear highlight (X)", "Only comments by X" / "Show all authors", "Block X" /
  "Unblock X".
- "OP", "This comment is blocked", "Show" / "Hide", "Show all 120 comments (40 more)", "View 3 more replies", "Hide replies", "This reply is blocked".
- "Related posts (2/5)", "Current". A quoted post: "In Space" or "Dcard ↗".
- Short-media card: "Load preview", "Checking lurl.cc & trying date password…", "Enter password (e.g. 1221)", "Unlock" /
  "Unlock all (3)", "Unlocked · 1221", "Expired", "This lurl.cc link has expired or been removed."
- "Refetched post · 24 comments", "Synced post · 24 comments".

## Behavior

- **PTT's title:** a leading [category] moves up beside the board; Re: and Fw: stay. The author is the id only. Dcard's title
  stays exactly as written.
- **PTT's text** keeps its colours. Lines the BBS cut at its margin are joined again, never across lists, headings,
  tables, links, photos or drawings, nor from a quote into the text around it; inside a quote they're joined too. The rules are
  `pttReflow.ts` and its tests. Original line breaks turns it off for this post.
- **Photos, YouTube, quoted posts, short-media and ordinary links** show where they are in the text, instead of the address, once
  each. An ordinary link becomes its preview card where a line ends with it; with words after it, or words for its label, it
  stays a link in the sentence. Written again on its own it goes, whatever a share button added to the address. 4 cards at
  most, then addresses. A card is 68px high waiting, loaded, or with only the site and path, for a page that says nothing or
  asks to sign in. Settings can make them one line, or off, which leaves the addresses.
- **Photos:** http:// is tried as https://, then through our server (not in encrypted spaces, or with Cloud translation off), then shown as a link. A press opens
  the viewer over all the post's photos; one in a comment, only that comment's.
- **YouTube:** its picture first. The player loads only when pressed.
- **Short-media links** (lurl.cc, myppt.cc and others) load by themselves, one at a time, trying passwords that opened another
  link in the post, then the day of the post (or comment), today and yesterday as MMDD (Taipei time), 4 tries at most. myppt.cc videos open outside. Links that delete a file are never opened.
- **Refetch:** PTT, anyone who can write; other feeds, admins; Dcard, admins with the Chrome extension.
- **PTT comments** are asked for on opening, and reused for 3 minutes. One person's → lines in a row, each within
  a minute of the last, 2 minutes and 12 lines in all, join the comment before them. IP addresses are removed. 80 show first.
- **Dcard comments** come with the post: pinned, then popular, then B1 on, none twice. 40 show first, with 2 replies each.
- **Filter and search** show from 6 comments. Search takes numbers: "#12", "12F" or "12樓" on PTT, "B5" or "B5-2" on Dcard.
- **Pressing a comment's author** highlights all of theirs, without hiding others or moving the page.
- **Blocking** is for the space's admins. A blocked comment is one line, which can be shown. It's the same list as Muted authors
  in the settings, so that person's posts are muted too, for everyone in the space.
- **Back** closes what's on top first (menu, viewer), then the post, back to the same place in the list. From a related or
  quoted post it goes to the one before; from a link opened directly, to the space's feed (a phone's own Back goes to the list of spaces).
- **Selected text** has its own menu: Copy, New note from selection, "Search Google for “…”", "Translate with Google". The last two
  open outside the app.

## States

- **Loading:** the post shows at once. "Loading comments…" with placeholder rows; Dcard, "Loading post first, then comments…".
- **Offline:** the post and Dcard's comments show, and PTT's if loaded since the app started; asking for more says
  "The server could not be reached", with "Retry", above the comments that were there.
- **No comments:** "No comments yet." (PTT), "No matching comments." (filtered). Dcard: "No synced comments
  yet.", or, when it says there are some, "This post has 24 comments." and how to get them.
- **Dcard wants a check:** a bar above the text says why, with "Open Dcard to verify ↗" and "Retry". It tries again when you
  come back to the app.
- **Dcard had too many requests:** the same bar says for how long syncing is paused, with "Open on Dcard ↗" and no "Retry". It
  shows on a post that hasn't loaded, and goes once it has: one opened on Dcard loads by itself, paused or not. On one that
  has loaded, it shows only when you ask for the post again and Dcard refuses.
- **Encrypted spaces and view-only:** nothing about a link leaves the app, short-media links
  too: its card shows only the site and path, and opens outside.
- **Encrypted, Cloud translation off, or view-only:** no AI, Like or Save.
- **Dark:** PTT's text colours have their own dark set, in `styles.css` (`ptt`); on a coloured background they stay the same.

## Deliberate choices

- Pin, Remind and Save to Space are only in ⋯; Like and Save are the only buttons under the post. Open original is only at the
  top.
- Opening a post never asks Dcard's comments API directly: that makes Cloudflare block the reader. Only the extension tries by
  itself, the post first.
- Pressing an author highlights instead of filtering, so the page doesn't jump.
- Blocked comments stay as a line instead of silently going.
- A Dcard school name can't be pressed or blocked: many people share it. So OP can be highlighted there, but never blocked.
- PTT lines are joined in the post, but not in the list's preview.
- A 推 or 噓 line always starts a new comment: each is a vote. Only → lines join the one before.
- A link is never both in the text and as a card at the end: that read as the post saying it twice.
- Leftover photos stay in one column, so nothing jumps while the rest of a post loads.

## Platform differences

- Refetching a Dcard post needs the Chrome extension, so the native apps don't offer it.
- Mac, iPhone and Android open photos in their own viewer, with the same photos in the same order.
- iPhone: the post is a sheet over the list, which pulling down closes too.
- Mac, iPhone and Android: selected text has the system's own menu, with its search and translation, and no New note from
  selection.
