-- Multi-line / fuller post summary alongside the 1-line TL;DR for progressive disclosure in the feed list & post detail.
ALTER TABLE feed_card_ai ADD COLUMN detail_summary TEXT NOT NULL DEFAULT '';
ALTER TABLE feed_url_ai ADD COLUMN detail_summary TEXT NOT NULL DEFAULT '';
