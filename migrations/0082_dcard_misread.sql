-- Dcard posts stored with a million likes: the browser extension read "42m", how long ago, as millions, and the likes as
-- the comments (server/spaceFeeds.ts now turns such counts away). Both go, and come back right when the post is next seen.
-- Each post is a change of its own, so every device hears of it.
UPDATE seq_counter SET value = value + (
  SELECT count(*) FROM cards
  WHERE deleted = 0 AND payload LIKE '%"dcardLikeCount":1000000%' AND json_valid(payload)
    AND json_extract(payload, '$.feed.dcardLikeCount') = 1000000
) WHERE id = 1;

UPDATE cards SET
  payload = json_remove(cards.payload, '$.feed.dcardLikeCount', '$.feed.dcardCommentCount'),
  updated_at = cards.updated_at + 1,
  seq = (SELECT value FROM seq_counter WHERE id = 1) - misread.place
FROM (
  SELECT id, row_number() OVER (ORDER BY id) - 1 AS place FROM cards
  WHERE deleted = 0 AND payload LIKE '%"dcardLikeCount":1000000%' AND json_valid(payload)
    AND json_extract(payload, '$.feed.dcardLikeCount') = 1000000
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
