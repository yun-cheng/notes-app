-- How often a person has scrolled past a feed post without opening it, for For You to lower it (src/domain/feedPasses.ts).
-- On the row that already holds what they did with the post, so the count follows them between devices.
--
-- `passes`: times scrolled past, at most once between two refreshes. `passed_at`: the latest, so one sent twice
-- counts once. `passed_comments`: how many comments the post had then, or null if its source doesn't say.

ALTER TABLE feed_feedback ADD COLUMN passes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_feedback ADD COLUMN passed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_feedback ADD COLUMN passed_comments INTEGER;
