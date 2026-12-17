# Journaling & Day One Roadmap

`notes-app` already has a strong personal journaling foundation: a dedicated **Diary** Space (`#diary`), PIN + biometric lock, idle/background auto-lock, hidden Spaces, multi-device **end-to-end encryption (E2EE)**, **Calendar / Timeline / Map / Photos** views, Photo Memories (*"On this day"* & Trips), rich formatting, multi-page cards, voice notes with Whisper transcription, reusable **Templates** (`{date}`), and **Day One JSON ZIP import** (`dayOneImport.ts`).

This doc tracks **Day One** (and Apple Journal)–inspired features we want to add to turn `notes-app` into a first-class private journal across **Web, macOS, iOS, and Android**, while respecting our local-first and E2EE architecture.

---

## 1. Day One Parity Snapshot

- ✅ Supported
- ⚠️ Partial (note explains the gap)
- ❌ Not built yet

| Day One feature | Status | How `notes-app` handles it today |
| --- | --- | --- |
| Multiple journals (Personal, Diary, Travel, Work) | ✅ | Unlimited Spaces with custom icons, colors, folders, and default layouts (`List`, `Photos`, `Map`, `Calendar`, `Timeline`). |
| End-to-end encryption, passcode & biometrics | ✅ | Per-Space PIN + biometrics, idle/background auto-lock, hidden Spaces, recovery key, and full E2EE (including Drive attachments). |
| Rich text, checklists, photos, video & audio | ✅ | Rich formatting, inline & pure media entries, non-destructive photo editing, Live/Motion Photos, and Whisper voice transcripts. |
| Calendar, Timeline, Map & Photos views | ✅ | All four layouts built into every Space and across Spaces, including heat map, EXIF date/place editing, and PlacePicker. |
| Day One JSON ZIP import | ✅ | Imports `Journal.json` entries with dates, GPS locations, tags, starred pins, and embedded media with deterministic dedup IDs. |
| On This Day memories | ⚠️ | Works for **Photos** (*"On this day"* & Trips strip in Photos view), not yet for text/journal entries or daily reflection notifications. |
| Templates & placeholders | ⚠️ | Reusable entry templates with `{date}` exist, but no curated prompt/template library or `{day}` / `{location}` / `{weather}` tokens yet. |
| Entry date/time backdating | ❌ | Entries stamp `createdAt` at write time (imported entries keep original dates, but users cannot edit an entry's creation date/time in UI). |
| Writing streaks & journal stats | ❌ | No streak counter, yearly heatmap, or word/entry/photo statistics view yet. |
| Daily writing prompts | ❌ | No daily rotating prompt banner or prompt packs yet. |
| Daily journaling reminders | ❌ | Entry-specific reminders & scheduled messages are shipped, but no recurring daily *"Write in Diary"* prompt reminder yet. |
| Weather & activity metadata snapshot | ❌ | Location is captured, but weather (temp + condition) and optional activity/step context aren't stamped on entries yet. |
| Mood / feeling check-in | ❌ | Only manual `#tags`; no dedicated mood/energy selector or mood trends on Calendar/Insights. |
| Editorial / book-style PDF export | ❌ | JSON and Markdown exports exist, but no printable/typeset PDF journal book export yet. |
| Shared journal editorial mode | ⚠️ | Shared Spaces work great for couple/family/trip logs, but default to chat-bubble alignment rather than a full-width editorial journal view. |

---

## 2. High Value (Core Day One Experience)

| Feature | Why it's great in Day One | How it fits `notes-app` |
| --- | --- | --- |
| **On This Day (All Entries)** | Re-reading what you wrote 1, 3, or 5 years ago is the #1 reason people stay loyal to a journal | Extend `src/domain/memories.ts` beyond photos to surface past-year text, voice, and photo entries in a calm **On This Day** strip (top of Diary / Journal Spaces + dedicated view under **More**), strictly excluding locked/hidden Spaces until unlocked |
| **Entry Date & Time Backdating** | People frequently log yesterday's reflection or backfill trip days after getting home | Let users click/tap the timestamp in `EntrySheet` (or pick a date in the composer) to edit `createdAt` with Undo, updating Calendar, Timeline, and stream sort order cleanly |
| **Writing Streaks & Local Insights** | Builds a gentle daily habit with current/longest streak, yearly activity heatmap, and entry/word/photo counts | Compute 100% locally from SQLite / IndexedDB (works offline and in **E2EE** Spaces with zero server tracking); show a compact **Insights** view or drawer in Diary/Journal Spaces |
| **Daily Writing Prompts** | Eliminates blank-page friction with a thoughtful daily question | Optional daily prompt card above the composer in Diary/Journal Spaces (shuffle, dismiss, or 1-click **Answer** creating a pre-titled entry), plus built-in prompt packs (*Gratitude*, *Evening Wind-Down*, *Weekly Review*, *Travel*, *Self-Reflection*) and custom user prompts |
| **Recurring Daily Journal Reminders** | A gentle 9:00 PM nudge keeps the journaling habit alive | Per-Space recurring reminder setting (time + days of week + optional prompt/template) using existing Web Push & native local notifications, deep-linking straight to that Space's composer |
| **Weather & Place Metadata Snapshot** | Seeing *"18°C Partly Cloudy · Kyoto"* on an entry 5 years later instantly brings the moment back | Opt-in metadata stamp (`weather: { tempC, code, label }` alongside `location`) captured once when creating an entry in a Journal/Diary Space; displayed subtly in `EntrySheet` & bubble meta (strictly opt-in; never auto-fetched on locked/encrypted Spaces without explicit consent) |

---

## 3. Medium Value (Journaling Craft & Reflection)

| Feature | Why it's great in Day One / Apple Journal | How it fits `notes-app` |
| --- | --- | --- |
| **Mood & Energy Check-In** | Quick emotional pulse (`Great`, `Calm`, `Okay`, `Low`, `Stressed`) makes patterns visible over months | Lightweight `mood` field in card payload (offline & E2EE safe), optional 1-tap mood chip in composer / `EntrySheet`, filterable in FilterBar and plotted on the **Calendar** & **Insights** views |
| **Template Library & Smart Tokens** | Start structured reflections in 1 click without rebuilding layouts | Upgrade existing **Templates** with a quick template picker in the composer (`Morning Pages`, `5-Minute Journal`, `Weekly Review`, `Trip Day`) and dynamic tokens (`{date}`, `{day}`, `{time}`, `{location}`, `{weather}`) |
| **Printable PDF Journal Book Export** | Turn a year of Diary entries or a shared trip into an archival PDF keepsake | Client-side printable HTML/PDF layout generator (so even **E2EE** Spaces export privately without touching the server) with cover page, date headers, location/weather stamps, and embedded photos |
| **Local "Moments" Suggestions** | Apple Journal / Day One reduce friction by suggesting drafts from today's photos and places | On-device suggestion strip in Diary Spaces surfacing today's unjournaled photos, trips, or completed todos with 1-tap *"Write about this"* |
| **Editorial Journal Layout Mode** | Chat bubbles feel great for messaging, but long-form Diary entries read better like a book | Add a **Journal / Editorial** Space look (full-width cards, generous serif/readable typography, large date headers, hero photo on top) selectable per Space — ideal for solo Diaries and shared couple/family/travel journals |

---

## 4. Nice to Have (Power Journaler & Polish)

| Feature | Details |
| --- | --- |
| **Distraction-Free Full-Screen Editor** | Clean focus mode inside `EntrySheet` with optional serif font, live word count & reading time, and hidden chrome while writing |
| **Audio-First Journaling ("Talk to Journal")** | 1-tap voice journal button that records, transcribes locally/via Whisper, and optionally cleans up filler words into readable paragraphs (opt-in; never server AI on E2EE Spaces) |
| **Year in Review Recap** | Auto-generated annual summary (100% client-side): total words/entries, longest streak, top Map cities, favorite photos, mood distribution, and top tags |
| **Home Screen Widgets & Quick Capture** | iOS, macOS, and Android widgets for **On This Day**, **Current Streak**, and 1-tap **"New Diary Entry"** / voice capture |
| **Custom Cover Photos & Journal Themes** | Per-Space header banner image and warm paper/sepia reading theme for personal Diaries |

---

## 5. Privacy & Architecture Guardrails

Every journaling feature must honor `notes-app`'s core guarantees across **Web, macOS, iOS, and Android**:
1. **E2EE-first by default:** Streaks, Insights, On This Day, Mood trends, PDF Book Export, and Moments Suggestions run **100% on-device** so encrypted `Diary` Spaces get full functionality with zero plaintext sent to servers.
2. **Locked & hidden Space isolation:** Locking a PIN/E2EE Space immediately clears its entries from **On This Day**, **Insights**, **Widgets**, and **Daily Prompt** previews, and notifications never leak titles or body text for locked Spaces.
3. **Zero lock-in:** All new journaling fields (`mood`, `weather`, `prompt`, backdated `createdAt`) live cleanly in the portable card JSON payload and round-trip through backups and exports.
