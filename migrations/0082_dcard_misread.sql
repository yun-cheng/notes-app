-- Dcard posts whose counts the browser extension misread (server/spaceFeeds.ts, extension/extractors.js). It took the first
-- number it met for the likes: how long ago, "42m", as millions, cut to one million, or the person's name, "1111". What it
-- kept as the comments was the likes. Both go, and come back right when the post is next seen. A person named by a number
-- had the letter in their picture for a name: the number is theirs.
-- Each post is a change of its own, so every device hears of it.
UPDATE seq_counter SET value = value + (
  SELECT count(*) FROM cards
  WHERE deleted = 0 AND payload LIKE '%"dcardLikeCount":%' AND json_valid(payload) AND (
    json_extract(payload, '$.feed.dcardLikeCount') = 1000000
    OR (json_extract(payload, '$.feed.dcardLikeCount') >= 60 AND length(json_extract(payload, '$.feed.author')) = 1
      AND json_extract(payload, '$.feed.dcardCommentCount') <= 2 AND json_extract(payload, '$.feed.dcardCollectionCount') IS NULL)
  )
) WHERE id = 1;

UPDATE cards SET
  payload = CASE WHEN misread.likes < 1000000
    THEN json_set(json_remove(cards.payload, '$.feed.dcardLikeCount', '$.feed.dcardCommentCount'), '$.feed.author', CAST(misread.likes AS TEXT))
    ELSE json_remove(cards.payload, '$.feed.dcardLikeCount', '$.feed.dcardCommentCount') END,
  updated_at = cards.updated_at + 1,
  seq = (SELECT value FROM seq_counter WHERE id = 1) - misread.place
FROM (
  SELECT id, row_number() OVER (ORDER BY id) - 1 AS place, json_extract(payload, '$.feed.dcardLikeCount') AS likes FROM cards
  WHERE deleted = 0 AND payload LIKE '%"dcardLikeCount":%' AND json_valid(payload) AND (
    json_extract(payload, '$.feed.dcardLikeCount') = 1000000
    OR (json_extract(payload, '$.feed.dcardLikeCount') >= 60 AND length(json_extract(payload, '$.feed.author')) = 1
      AND json_extract(payload, '$.feed.dcardCommentCount') <= 2 AND json_extract(payload, '$.feed.dcardCollectionCount') IS NULL)
  )
) AS misread
WHERE cards.id = misread.id;

-- Dcard's badge for a first post under a job title, "成為 工程師 的第一篇內容", kept with the author's name: only the title,
-- between the two, is theirs.
UPDATE seq_counter SET value = value + (
  SELECT count(*) FROM cards
  WHERE deleted = 0 AND payload LIKE '%的第一篇內容%' AND json_valid(payload)
    AND json_extract(payload, '$.feed.platform') = 'dcard'
    AND json_extract(payload, '$.feed.author') LIKE '成為_%的第一篇內容%'
) WHERE id = 1;

UPDATE cards SET
  payload = json_set(cards.payload, '$.feed.author', badge.title),
  updated_at = cards.updated_at + 1,
  seq = (SELECT value FROM seq_counter WHERE id = 1) - badge.place
FROM (
  SELECT id, row_number() OVER (ORDER BY id) - 1 AS place,
    trim(substr(json_extract(payload, '$.feed.author'), 3, instr(json_extract(payload, '$.feed.author'), '的第一篇內容') - 3)) AS title
  FROM cards
  WHERE deleted = 0 AND payload LIKE '%的第一篇內容%' AND json_valid(payload)
    AND json_extract(payload, '$.feed.platform') = 'dcard'
    AND json_extract(payload, '$.feed.author') LIKE '成為_%的第一篇內容%'
) AS badge
WHERE cards.id = badge.id;
