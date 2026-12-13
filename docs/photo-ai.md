# Photo AI: Search Inside Photos & On-Device People

Cross-platform specification for **Search inside photos** (things, scenes, text/OCR, and semantic embeddings) and **On-device People** (face clustering). The web app is the reference implementation; Mac (SwiftUI), iPhone/iPad (SwiftUI), and Android (Kotlin / Jetpack Compose) should match its behavior, API contracts, privacy boundaries, and UX when ported.

_Last updated 2026-12-07._

---

## 1. Core Privacy Rules (Non-Negotiable Across Every Platform)

1. **Encrypted spaces never touch server AI.**
   - Clients must never send photos from an end-to-end encrypted space (`vault.encryption != null`) to `/api/photo-vision/*`.
   - The server enforces this independently (`403` on `POST /api/photo-vision/:id`, `WHERE v.encryption IS NULL` on `GET /api/photo-vision`), and immediately executes `DELETE FROM photo_vision WHERE vault_id = ?` whenever an existing space is converted to encrypted (`server/vaults.ts`). An entry moved to another space takes what was read in its photos with it, or has it deleted when that space is private (since 2026-12-08, migration 0036 clears what was left behind).
2. **On-device People works everywhere — including encrypted spaces — and never leaks locked spaces.**
   - Face detection, face avatars, descriptors, and clustering run **100% locally on the device** and stay in local storage (`photoPeople`).
   - Whenever a private or encrypted space is locked, its faces and people counts must be excluded immediately from the People strip, Details panel, and search (`allowedVaults` filter).
3. **No surprise bandwidth or battery burn.**
   - On-device face models are loaded **strictly on demand** when the user starts a scan (never on app launch or bundled in the initial web PWA precache).
   - Server vision indexing runs **once per photo** on a downscaled copy (`<= 768 px` JPEG, ~40–100 KB) and is capped per account per UTC day (`200 photos/day`) so personal/family usage stays inside Cloudflare Workers AI's free daily allowance.

---

## 2. Stage 1 & 2A — Things, Scenes, Text (OCR) & Semantic Embeddings

### 2.1 Database Schema (D1)
Defined in [0032_photo_vision.sql](../migrations/0032_photo_vision.sql) and [0033_photo_embeddings.sql](../migrations/0033_photo_embeddings.sql):

- **`photo_vision`**
  - `photo_id TEXT PRIMARY KEY` — the photo attachment ID, or the **video attachment ID** when indexing a video's poster still (same key space as `photo_places`).
  - `vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE`
  - `summary TEXT NOT NULL` — 1-sentence scene description (max 300 chars).
  - `labels TEXT NOT NULL` — JSON string array of 5–16 concise searchable keywords (objects, setting, food, animals, activities, document types like `receipt`, `whiteboard`, `menu`, `screenshot`, `sign`).
  - `ocr TEXT NOT NULL` — verbatim visible text preserving line breaks and original script/language (max 2,000 chars; empty string if none).
  - `embedding TEXT` — base64-encoded Int8-quantized 1024-dim multilingual BGE-M3 vector (~1.36 KB per photo).
  - `updated_at INTEGER NOT NULL`
- **`vision_counts`**
  - `(user_id, day)` primary key (`day` = UTC `YYYY-MM-DD`), atomic counter capped at `DAILY_VISION_PHOTOS = 200`, old days purged by `server/cleanup.ts`.

### 2.2 Server Models & Endpoints ([server/photoVision.ts](../server/photoVision.ts))
- **Vision LLM:** `@cf/google/gemma-4-26b-a4b-it` (multimodal `messages` with `image_url` base64 data URI, `temperature: 0.1`, `max_tokens: 320`).
- **Multilingual Embedding Model:** `@cf/baai/bge-m3` (100+ languages, 1024-dim float vector over `[summary, labels, ocr]`).

| Endpoint | Purpose | Notes |
|---|---|---|
| `GET /api/photo-vision` | Fetch all readable vision rows for non-encrypted spaces | Returns `{ items: VisionRow[], count, version }`. Clients cache locally (IndexedDB / SQLite) and refresh after sync (throttled to ~60 s unless forced). With `?since=<ms>`, only rows changed from then on; `count` is how many there are in all, so a device asks for everything only when its own doesn't add up. With the `?version=` it was last given, `{ unchanged: true, version }` when there's nothing new, from a few rows of `photo_versions` instead of the whole index: every write to `photo_vision` or `photo_places` must say so (`PHOTOS_CHANGED`). `GET /api/photo-places` takes `version` the same way. |
| `POST /api/photo-vision/:id?vault=<vaultId>[&force=1]` | Analyze one photo (or video poster) | Body: raw JPEG/PNG/WebP bytes (`<= 1.5 MB`, client downscales to `<= 768 px` JPEG `q=0.78`). Returns cached row without spending quota unless `force=1` (backfills missing `embedding` automatically if null). Status codes: `200`, `400` bad ID/image, `403` encrypted space, `404` unwritable space, `413` too large, `429` daily cap reached, `501` Workers AI unbound, `502` parse failure. |
| `POST /api/photo-vision/embed` | Embed a natural-language search query | JSON body `{ "text": "seaside" }` (1–300 chars) → `{ "embedding": "<base64>" }`. Clients debounce (~260 ms) and cache query embeddings in memory (LRU ~80 entries). |
| `DELETE /api/photo-vision/:id` | Delete a vision entry | Requires write access to the photo's space. |

`VisionRow` JSON shape:
```json
{
  "photo_id": "demo-photo-station",
  "vault_id": "v-personal",
  "summary": "Train platform and overhead sign inside Kyoto Station in the evening.",
  "labels": ["train station", "platform", "sign", "Japan", "travel", "transit"],
  "ocr": "京都駅\nPlatform 2 · Shinkansen",
  "embedding": "<base64 Int8 bytes>",
  "updated_at": 1765065600000
}
```

### 2.3 Binary Embedding Format & Cosine Scoring (Exact Cross-Platform Math)
Every platform decodes and scores `embedding` identically (`src/domain/photoVision.ts`):

1. **Encoding (server):**
   - L2-normalize the float vector `v`.
   - Find `maxAbs = max(|v[i]|)` and scale by `127 / maxAbs` so full 8-bit precision is preserved across 1024 dimensions.
   - Quantize each component to signed 8-bit integer `q = clamp(round(v[i] * scale), -127, 127)` and store as two's-complement bytes, base64-encoded.
2. **Decoding (client — Swift / Kotlin / TS):**
   - Base64-decode to `Data` / `ByteArray` / `Uint8Array`.
   - Interpret each byte as a signed `Int8` (`b > 127 ? b - 256 : b`).
3. **Scoring (client):**
   - Cosine similarity is scale-invariant, so the server's `maxAbs` scale cancels out automatically:
     $$\text{score}(a, b) = \frac{\sum_i a_i b_i}{\sqrt{\sum_i a_i^2} \cdot \sqrt{\sum_i b_i^2}}$$
   - **Cutoff:** `SEMANTIC_MIN_SCORE = 0.56`. Matches `>= 0.56` are ranked descending by score.
   - Scoring 2,000 × 1024-dim `Int8` vectors takes `< 2 ms` in JS and `< 0.5 ms` in Swift (`vDSP` / Accelerate) or Kotlin.

### 2.4 Hybrid Search Behavior
- **Instant offline exact/prefix search (0 ms):**
  - Tokenizes Latin words and splits each CJK character into its own token (`tokenize` in `src/domain/search.ts`).
  - Merges `summary + labels + ocr` into the card search index (`vision` field, boost `1.2`).
  - **Photos view (per-photo filtering):** On multi-photo entries, a photo tile matches if *either* its entry's text/title/tags match, *or* **that specific photo's** vision record matches (`visionMatches`), *or* its semantic embedding matches, *or* a named person in that photo matches. Sibling photos on the same entry that did not match stay hidden.
  - **Global Search snippets:** If a card matched via photo vision (and not via its own text), show `"In photo: <snippet>"`. If it matched only via semantic similarity, append after exact hits with `"Similar photo: <summary>"`.
  - **Journal, Map & Command Palette:** Automatically include `vision` text through shared `buildSearch(index, vision)`.
- **Automatic upload indexing:**
  - When `photoSearch` is enabled (off until turned on, since 2026-12-08), newly added photos (and video poster stills) in spaces neither encrypted nor locked by a PIN are enqueued serially in the background after upload preparation. Stopping/429/501 halts the queue cleanly without surfacing errors.

---

## 3. Stage 2B — On-Device People (Face Clustering)

### 3.1 Local Data Model ([src/domain/photoPeople.ts](../src/domain/photoPeople.ts))
Stored locally per account (web: IndexedDB meta key `photoPeople`; native: local SQLite table):
- `scanned: string[]` — photo IDs already scanned (including photos with 0 faces, so scanning is resumable and never re-scans).
- `faces: DetectedFace[]`:
  - `id: string`
  - `photoId: string`, `vaultId: string`
  - `box: { x, y, w, h }` — normalized `[0..1]` face bounding box
  - `descriptor: string` — base64-encoded Float32 face embedding vector
  - `personId: string`
  - `avatar: string` — `96×96` square JPEG crop padded by `+35%` around the face box
- `people: PersonRecord[]`:
  - `id: string`, `name: string` (`""` until named), `hidden?: boolean`, `coverFaceId: string`, `updatedAt: number`

### 3.2 Clustering & Editing Rules (Shared Across All Platforms)
1. **Incremental centroid assignment (`assignFacesToPeople`):**
   - Compute the mean descriptor (centroid) of each existing person from their currently assigned faces.
   - For each newly detected face, find the closest person centroid within the engine's same-person threshold **who is not already assigned to another face in the same photo** (two distinct people standing in the same photo must never collapse onto one person).
   - If matched, assign to that person and update their centroid; otherwise create a new unnamed `PersonRecord`.
   - Re-scanning a photo replaces its prior faces cleanly and prunes any empty person records (repairing `coverFaceId` if needed).
2. **User management actions:**
   - **Rename (`renamePerson`):** Up to 60 chars; clearing resets to unnamed.
   - **Merge (`mergePeople(source, target)`):** Moves all faces from `source` to `target`, removes `source`, unhides `target`, and keeps `target`'s name (adopting `source`'s name if `target` was unnamed).
   - **Detach / "Not this person" (`removeFaceFromPerson`):** Splits the mis-clustered face out into its own new unnamed person (or drops the face if it was already the person's only face).
   - **Hide (`toggleHidePerson`):** Removes from the default People strip while keeping photos untouched.
   - **Ordering (`visiblePeople`):** Named people first, then descending by unique photo count, then alphabetical.
3. **Person-name search:**
   - Matching a query against named people (`photosMatchingPersonQuery`, token prefix match) surfaces their photos in **Photos** search and **Global Search** (`"Person in photo: <query>"`).

### 3.3 Platform ML Engine Choices

| Platform | Face Detection & Embeddings | Notes |
|---|---|---|
| **Web** (built) | `@vladmandic/face-api` (`ssdMobilenetv1` + `faceLandmark68TinyNet` + `faceRecognitionNet`, 128-dim Euclidean distance `<= 0.54`) | Lazy-imported on scan; 6 model files (~11.6 MB) self-hosted at `/models/face/*` via Vite build plugin (never committed to git, excluded from PWA precache). |
| **Mac & iPhone** (planned) | Apple `Vision` (`VNDetectFaceRectanglesRequest` + `VNDetectFaceLandmarksRequest`) + bundled CoreML MobileFaceNet / ArcFace model (Neural Engine) | 100% on-device, fast background scanning while plugged in; Apple's `VNRecognizeTextRequest` can optionally also provide local OCR for encrypted spaces. |
| **Android** (planned) | Google ML Kit Face Detection (`com.google.mlkit:face-detection`) + bundled TFLite/ONNX MobileFaceNet / FaceNet descriptor model | 100% on-device, works offline and in encrypted spaces; resumable via `WorkManager` / foreground coroutine. |

*(Because face embeddings are model-specific and stored locally per device, each platform uses the distance threshold calibrated for its own face descriptor model while keeping the exact same clustering, editing, and UI behavior.)*

---

## 4. Cross-Platform UI & UX Contract

### 4.1 Photos Page
- **People strip** (`src/ui/PeopleStrip.tsx`): Horizontal scrollable row of circular `58×58` face avatars beneath **Memories**, each showing name (or muted `"Add name"`) and a photo count badge, plus a right-aligned **Scan (N)** link (switching to live progress + **Stop** while scanning). Hidden during multi-select or active text search.
- **Active Person filter** (`?person=<id>`): Replaces the strip with a **Person header** showing avatar, name, photo count, and actions: **Rename** (inline form), **Merge with…** (avatar chip picker of other people), **Hide / Unhide**, and **All photos**.
- **Search bar:** Placeholder `"Search photos, people, things, or text"`. Supports deep-linking via `?q=<term>` (e.g. from clicking a Details label chip) and clears `?q=` when the search bar is closed.

### 4.2 Photo Viewer Details Panel / Sheet (`src/ui/PhotoInfo.tsx`)
Sections shown below Date / Video / Edited / Live Photo / Original / Camera / Location:
1. **People** (when 1+ faces detected in unlocked spaces): Circular avatar chips with name; tapping filters Photos to that person; trailing `×` detaches the face (*"Not this person"*).
2. **In this photo**:
   - On non-encrypted spaces: 1-sentence summary + clickable label chips (tapping closes the viewer and opens Photos filtered to that label) + **Scan / Rescan** action (for editable entries).
   - On encrypted spaces: lock icon + calm note *"Encrypted spaces aren’t scanned on the server."* (no Scan button).
3. **Text in photo** (when `ocr` is non-empty): Selectable text block (preserving line breaks) + one-click **Copy** button.

### 4.3 Settings → Appearance → Photos (`src/ui/DisplaySection.tsx`)
1. **Search inside photos** (`On` / `Off`, default `Off` since 2026-12-08): Says that photos, and what's searched for, then go to AI on the server, and never those of spaces encrypted or locked by a PIN. Shows `"X of Y photos indexed"` + **"Scan older photos (N)"** (or `"Scanning A of B…"` + **Stop**), with clear notices if the daily limit is reached or server AI isn't configured.
2. **People (on-device)**: Explains 100% local execution including encrypted spaces. Shows `"X of Y photos scanned · Z people"` + **"Scan photos for people (N)"** (or loading-model / scanning progress + **Stop**) + **"Reset people"**.

---

## 5. Cross-Platform Consistency & Model Versioning

Running different local models on Web, Apple, and Android produces different labels/OCR and **mathematically incompatible** embedding/face vectors. To keep search and People consistent across every device:

1. **Canonical Cloud index for non-encrypted spaces:** Workers AI (`gemma-4-26b-a4b-it` + `bge-m3`) is the single shared index for open spaces across Web, Mac, iPhone, and Android — guaranteeing identical descriptions, labels, OCR, and semantic rankings with 0 MB client download.
2. **No on-device Vision/OCR model on the Web:** Browser-based CLIP + Tesseract would require an ~85–120 MB download with weaker OCR and heavy mobile battery drain. Instead, when native apps add on-device OCR/labeling (Apple Vision on Mac/iPhone, ML Kit on Android) for **encrypted spaces**, they can sync the extracted `{ summary, labels, ocr }` **sealed with the space's key** (the same pattern as `photo_places`) so every device — including the Web app — searches encrypted photos consistently without re-scanning.
3. **Version-tag every vector space:** Any synced embedding or face descriptor stored on the server must carry its model identifier (e.g. `bge-m3-v1`, `faceapi-v1`). Clients must never compute cosine/Euclidean distance between vectors produced by different models.
4. **Shared ONNX path if synced People is desired later:** If People face clusters are ever synced across platforms rather than kept device-local, all four platforms should standardize on one identical quantized ONNX face-embedding model (via ONNX Runtime: WebGPU/WASM on Web, CoreML EP on Apple, NNAPI on Android) so face descriptors stay 100% comparable everywhere.

---

## 6. Testing & Demo Seed Contract
- **Demo vision seed (`scripts/demoData.ts` + `scripts/demoEmbed.mjs`):** Seeds realistic descriptions, labels, OCR text (including Japanese `"京都駅"` / `"Shinkansen"`, whiteboard milestones, wireframe text), and deterministic topic embeddings for the demo's main non-encrypted photos (never for the encrypted `Diary` vault), leaving older history photos unindexed so **"Scan older photos"** can be tested. Dev server middleware (`vite.config.ts`) answers `/api/photo-vision/embed` for the demo account so fuzzy queries like `"seaside"` work locally without remote Cloudflare AI credentials.
- **Demo People seed (`buildDemoPeople` in `src/photos/demoPeople.ts`):** Seeds sample `Sam` and `Ava` clusters once on the demo account's illustrative photos (without overwriting user scans or resets) so People strip filtering, Rename, Merge, Hide, search-by-name, and Details face chips can be exercised immediately.
- **Unit test coverage:** `src/domain/photoVision.test.ts`, `server/photoVision.test.ts`, `src/photos/vision.test.ts`, `src/domain/search.test.ts`, `src/domain/photoPeople.test.ts`, `src/photos/people.test.ts`.
