---
status: draft
code:
  - src/ui/feedInteractions.ts
  - src/ui/useFeedVote.ts
  - src/ui/useFeedSignals.ts
  - src/domain/feedAdaptive.ts
  - src/domain/feedDigest.ts
  - server/feedDigest.ts
appears:
  - ui/feed-list
  - ui/feed-post
---
# Likes and bookmarks on feed posts

## Purpose

Like teaches For You what to show. Save keeps your own list of posts to come back to. Both are only yours, in a shared space too.

## Rules

- **Three states:** Like, none, Less. "More like this" is the same as Like. Picking the one that's on clears it; picking the other
  switches straight to it.
- **In a PIN or hidden space** both work, but a vote only moves the post itself, and reading there isn't counted: For You learns
  nothing from it.
- **Save is separate:** a post can be both. Saving doesn't change what For You learns.
- **Where:** a feed post that has synced and isn't archived, deleted or a template, in a space that allows AI summaries (the same
  rule), and not view-only. AI itself needn't be set up. Elsewhere the buttons aren't there.
- **Dcard's numbers** beside Like and Save are Dcard's own, and don't change with yours.
- **Three things that sound alike:**
  - Save: yours, no copy, the post stays where it is.
  - Save to Space: a note of its own in another space, which can be edited.
  - Pin: for everyone in the space.
- **Auto-prune,** and Clear feed posts unless told to, never remove a post that someone in the space has saved. A Like doesn't
  keep it. So whoever clears a shared space can tell from what's left that somebody saved it.
- **On the ranking:** the post itself gets +18 for Like, −38 for Less. Its topics, author, kind and board are learned from, and
  clearing takes that back.
- **Less** lowers a post without hiding it, except in Explore.

## Flow

1. The button changes at once, and the request goes out.
2. Once the server has it: "Liked · boosts similar topics & author", "Dialed down similar topics & author", "Saved post",
   "Removed from saved". In Latest and in an open post, taking one back says "Removed like" or
   "No longer shown less"; For You says nothing. In a PIN or hidden space the first two are "Liked" and "Shown less".
3. The same state shows everywhere the post does.
4. The list doesn't move. The new taste counts from the next refresh.
5. **If it fails,** the button goes back to what the server last confirmed, with the reason. It isn't kept to send later.
6. **Pressed quickly:** one request at a time for each post, in order, votes apart from saves. Only the last press decides what shows.
7. **Finding them:** the Saved chip, which shows once a post is saved. It has read posts too,
   the latest saved first.

## Where it appears

- **Like and Save:** For You, High Signal, Explore and Visual Wall posts, Latest's cards, and under an open post.
- **More / Less like this:** a post's menu in all of those. An open post's ⋯ has Less only, since Like is under the post.
- **The Saved chip:** the feed list's filter bar.
- **Why it ranks there** (★ score): "Liked (+18)", "Downvoted (-38)", among the four strongest reasons.
- **Feed settings:** nothing of its own. Reset learned signals clears what was learned, and keeps votes and saves; taking back
  a vote from before it changes nothing that's learned.
- **MCP:** `rate_feed_item` votes, where the AI may write; `get_feed_digest` says how a post was voted. None can save or list saved.

Server: `POST /api/feeds/feedback` (`vote_up`, `vote_down`, `vote_clear`, `save`, `unsave`); `GET /api/feeds/digest` returns them.
Encrypting a space deletes its votes and saves. Scoring, with shared tests: `spec/feeds-vectors.json`.

## Deliberate choices

- Saving isn't liking: it never counts as a vote.
- What For You learned is the account's, and its topics and authors can show in any space. So nothing is learned where a PIN or
  hiding should keep them from showing.
- A vote never moves the list, so you don't lose your place.
- Under an open post there are only Like and Save, to keep it calm.
- After an error the button shows what the server has, not what was on screen before.
- Votes and saves on sensitive boards still load, so none seem to vanish.

## Platform differences

- None.
