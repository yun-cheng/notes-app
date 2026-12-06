-- Semantic photo search (2026-12-07): quantized 1024-dim Int8 BGE-M3 text embedding (base64, ~1.36 KB per photo)
-- computed from photo_vision summary + labels + OCR on non-encrypted spaces so fuzzy / cross-lingual natural-language
-- search works with cosine similarity locally on the device.
ALTER TABLE photo_vision ADD COLUMN embedding TEXT;
