# Parity: the native apps against the desktop web app

The desktop web app is the standard. Each row is one thing the web app does, and how the Mac app, the iPhone app and
the Android app do it. The phone apps are held to the web app on a phone where its two layouts differ (a tap opens, a
long press picks, the list of spaces' tabs, Account among them, take the sidebar's place).

- ✅ the same
- ⚠️ there, but different (the note says how)
- ❌ missing
- ➖ doesn't apply on that platform (a mouse or keyboard behavior on a phone)

**How each row was checked**, in its last column: **T** tried in the running app against the demo account, side by
side with the web app; **C** read in the code side by side with the web's; **?** not checked yet. A **C** is not proof:
on 2026-11-25 two rows marked ✅ turned out wrong once tried (Esc in a Mac open entry, Cmd-click while picking).

**Keeping it current.** Every change to how the web app behaves rewrites its row here, in the same commit, and marks the
native apps that no longer match; every native change updates that app's cell, with **T** only once tried. The rows
were rebuilt on 2026-11-25 from the whole git history (every web commit since 2026-11-10, later ones over earlier
ones) and the web app as it runs today.

Local testing: run `npm run dev` and point the native apps at `http://localhost:5191`, not at the API on 8788, or the
demo's photos, videos and voice messages won't load (the README says how). That was why photos and voice messages
seemed broken on the Mac and iPhone: the API answers 503 for the demo's files, which only the dev server serves.

_Last checked 2026-12-03._

## Journal: bubbles

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| A tag on a bubble is a label; pressing it does what pressing the bubble does | ✅ | ✅ | ✅ | C |
| Double-click opens an entry, ready to type (mouse) | ✅ | ➖ | ➖ | T |
| A tap opens an entry (touch) | ➖ | ✅ | ✅ | T |
| A long press picks the entry (touch); there's no menu on touch, its actions are in the open entry and the picking bar | ➖ | ✅ | ✅ | T |
| Right-click opens the entry menu (mouse) | ✅ | ➖ | ✅ with a mouse | C |
| A mouse click leaves the bubble's text to select; a right-click on selected words offers Copy, New note, Search Google, Translate | ✅ (since 2026-11-25; Copy has no chip for the other styles, as no copy on the Mac has yet; Shift with the right-click gives the Mac's own text menu, as the browser's on the web) | ➖ | ➖ | T |
| Cmd-click picks; Shift-click picks a range, on the bubble or the circle; a double-click while picking, or with a key held, doesn't open | ✅ (since 2026-11-25; before, a Shift-click on the bubble did nothing and a double-click while picking opened it) | ➖ | ➖ | T |
| A click beside a bubble picks it | ✅ | ➖ | ➖ | T |
| A drag from empty space picks with a box, beside the stream too, picking as it moves; Shift or Cmd adds to what's picked | ✅ (since 2026-11-25) | ➖ | ➖ | T |
| A click on empty space stops picking | ✅ (since 2026-11-25) | ➖ | ➖ | T |
| Pointing at a bubble shows a copy button in its corner | ✅ | ➖ | ➖ | C |
| Pointing at a bubble shows the pick circle on its left; while picking every circle shows | ✅ | ➖ | ➖ | T |
| A smiley at the start of the bottom row adds a reaction, from six common ones, then + for search, Recent and every group | ✅ | ✅ | ✅ | T |
| A comment button beside the smiley, on an entry others can comment on that has no open comments | ✅ | ✅ | ✅ | T |
| Open comments show as a count that opens the entry | ✅ | ✅ | ✅ | C |
| Checklist progress (done/total), green when all done | ✅ | ✅ | ✅ | C |
| Page number and ‹ › down the sides of a card with pages | ✅ | ✅ | ✅ | C |
| More / Less folds a long entry | ✅ | ✅ | ✅ | T |
| Vault names in the bottom row, a lock on a private one; "Shared with you" | ✅ | ✅ | ✅ | T |
| A clock on an entry not on the server yet; a warning once syncing has failed | ✅ | ✅ | ✅ | C |
| An eye on an entry set to view only | ✅ | ✅ | ✅ | T |
| Tags on the left, a todo's dates on the right, red once overdue, ↻ for a repeat | ✅ | ✅ | ✅ | T |
| A waiting todo: dashed box and a Waiting mark | ✅ | ✅ | ✅ | C |
| Ticking a todo's box finishes it (a repeating one moves on) | ✅ | ✅ | ✅ | C |
| Hidden words as drifting dots until pressed; each press shows or hides that stretch | ✅ (C) | ✅ (C) | ✅ (T) | T/C |
| Links in the text open | ✅ | ✅ | ✅ | T |
| Code: indents kept, syntax-colored by language, the language named, a copy button | ✅ (C) | ✅ (C) | ✅ (T) | T/C |
| A template shows Use it | ✅ | ✅ | ✅ | C |
| Photos under the bubble, whole, in rows; the last of five says +N | ✅ | ✅ | ✅ | T |
| Pure photo, video, voice and file entries (since 2026-12-06; Telegram/WhatsApp-style **Send Media** sheet since 2026-12-07): picking, pasting or dropping photos/videos into an empty or short-caption journal box opens a preview sheet with thumbnail filmstrip, add/remove controls, and **individual per-photo captions** (Enter sends on desktop; multi-captioned collages show a `+N more` jump in the stream and each photo's own caption in `PhotoViewer`), while longer notes/todos keep inserting photos inline; sending media directly creates frameless media bubbles (multiple photos/videos sent together split into independent entries sharing a batch ID and render as one collage bubble in the stream); individual pure photo/video entries can be trashed directly from the viewer or Photos selection bar with Undo, and support reactions, comments and Reply directly in the stream, in `PhotoViewer`, on Photos tiles/menus, and on Files/Links rows | ❌ waiting for the web's to be final (render as regular notes with inline attachments) | ❌ waiting | ❌ waiting | T |
| Per-photo favorites (since 2026-12-06): individual photos and videos can be starred from the viewer (`F` or star button), Photos right-click menu or Photos multi-select bar with Undo; starred items show a star badge on Photos tiles and filter via the Favorites chip (`?fav=1`) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Edit photo/video date and place by hand (since 2026-12-06): in the photo viewer's Details panel, editable photos and videos let you add, edit or remove the date taken (with Undo) and add, move or remove the location on the map via PlacePicker (updating your private `photo_places` record) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Non-destructive photo editing (since 2026-12-06): from the photo viewer (`E` or crop button), rotate 90°, flip, crop (free or aspect presets), and adjust brightness, contrast, saturation and warmth with hold-to-compare and Reset/Revert to original (with Undo); the untouched original stays intact and the edited render displays across stream, Photos, Map and downloads | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Live Photos & Android Motion Photos (since 2026-12-06): Android Motion Photos extract their embedded MP4 on upload (keeping the original untouched) and Apple Live Photo still + `.MOV` pairs uploaded together automatically combine; shown with a `LIVE` badge, hover-to-play muted on mouse hover across Photos and bubbles (respecting reduced motion), and auto-play in place when opened or navigated to inside the photo viewer just like videos (returning to the still on end, click, zoom or edit; replayable via `L` or the `LIVE` button) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Photo Memories (since 2026-12-06): horizontal Memories strip at the top of Photos surfacing "On this day" from previous years and named Trips (clustered away from home on the device using the local gazetteer), tapping opens directly in the viewer | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Photo Stacks (since 2026-12-06): **Stack similar photos** setting (Settings → Appearance → Photos, on by default) automatically collapses rapid visually similar shots (20 s debounced shot-time window + required on-device 128-bit H+V gradient & exposure-normalized 4×4 color similarity against both previous and anchor shots, cached in `localStorage`) into one Top-pick tile with count badge; opening in the viewer shows the stack filmstrip with **Set as top pick**, **Keep only this** (with Undo), and **Unstack** (with Undo) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Photo library import (since 2026-12-06): bulk import from Google Takeout ZIP/folder (preserving `.json` sidecar dates taken, places, captions and favorites), iCloud Photos export (pairing Live Photos), or a local folder into an existing or new Photos space in one undoable action (Settings → Your data → Import & empty Photos space) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Search inside photos — things, scenes, text/OCR & semantic embeddings (since 2026-12-07; spec in `PHOTO_AI.md`): non-encrypted photos (and video stills) are indexed once via Workers AI (`photo_vision`, migrations 0032 & 0033, never for encrypted spaces, purged on encrypt) for a scene summary, object/scene labels, visible text (OCR), and a compact Int8-quantized multilingual BGE-M3 embedding, synced and cached for instant offline keyword/OCR search plus fuzzy/synonym cosine similarity search across Photos (per-photo filtering), Global Search (`"In photo:"` / `"Similar photo:"` snippets), Cmd+K, Journal and Map; viewer Details shows recognized summary, clickable label chips, copyable OCR text and Scan/Rescan; Settings → Appearance → Photos has the toggle and "Scan older photos" backfill | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| On-device People / face clustering (since 2026-12-07; spec in `PHOTO_AI.md`): lazy-loaded on-device face detection and 128-dim descriptor clustering (`@vladmandic/face-api`, self-hosted `/models/face`, works offline and in unlocked encrypted spaces, never leaves the device); horizontal People avatar strip on Photos (`?person=<id>`) with inline Rename, Merge with…, Hide, and person-name search in Photos & Global Search; viewer Details shows detected People chips with click-to-filter and "Not this person" detach; Settings → Appearance → Photos has "Scan photos for people" and "Reset people" | ❌ waiting for the web's to be final (Apple Vision) | ❌ waiting (Apple Vision) | ❌ waiting (ML Kit / ONNX) | T |
| Floating Scroll to top / bottom buttons (since 2026-12-06): Photos, Files, Links, History, Trash and Archive show floating bottom-right Scroll to top / Scroll to bottom buttons when long (offset clear of the scroll rail on desktop, jumping straight to either end of virtualized lists), and read-only spaces anchor ScrollJump above their bar | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Files as chips with size and type; open, share and download | ✅ | ✅ | ✅ | C |
| Link previews as cards, one line or off | ✅ | ✅ | ✅ | T |
| Reactions under the entry with counts; press one to add or take off yours | ✅ | ✅ | ✅ | T |
| Right-click on a photo: Open entry, Show in journal, Copy photo, Share via public link | ✅ | ➖ | ➖ | C |

## Voice messages

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Play and pause; the waveform fills as it plays and seeks where it's pressed | ✅ | ✅ | ✅ | T |
| Speed 1×, 1.5×, 2× | ✅ | ✅ | ✅ | T |
| One volume for all of them, from a speaker button: a click mutes on a computer, the slider shows on hover; a tap shows it on a phone | ✅ | ✅ | ✅ | T |
| Each evened out to the same loudness | ✅ (`Voice.Leveler` on `MTAudioProcessingTap`) (C) | ✅ (`Voice.Leveler` on `MTAudioProcessingTap`) (C) | ✅ (`Voice.nextLevel` + `LoudnessEnhancer`) (T) | T/C |
| One plays at a time, and runs on to the next in the same entry or the next one | ✅ | ✅ | ✅ | C |
| A bar along the top of the journal while one plays: previous, play, next, what's said, time, speed, volume, close, a line to seek | ✅ | ✅ | ✅ | T |
| Transcript: each sentence plays from there, the one being said marked; hidden or shown from the player, kept on the device | ✅ | ✅ | ✅ | T |
| Copy and Transcribe again under the transcript | ✅ | ✅ | ✅ | T |
| Recording from the box's mic: a bar over the box with a pulsing dot, the time, how loud it is now (28 bars, from the microphone a tenth of a second at a time), Discard and Done; it stops by itself after 15 minutes, and leaving the page throws it away; on a phone's browser the same bar fits above the box and the tabs | ✅ (since 2026-11-26; before, the mic turned into a stop button with the time) (C: built; not recorded with, as it would use this Mac's microphone) | ✅ (since 2026-11-26, the Mac's code) (T: refusing the microphone says so; recording not tried, as the Simulator records from the Mac's microphone) | ✅ (since 2026-11-26; before, the same stop button) (T: the bar, Done adding the recording, Discard dropping it; the levels stayed flat, as the emulator's microphone is silent) | T |

## Journal page

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Title bar on a computer: count, Demo, sync state, eye, search (since 2026-12-05 the order and the board switch are at the filter row's right) | ⚠️ the count is a subtitle; no Demo tag by the title; the order and board switch still in the title bar (waiting for the web's to be final) | ➖ | ⚠️ on a tablet, the order and board switch still in the title bar (waiting for the web's to be final) | T |
| Every page shows the sync state, and the eye where something can be changed (not Settings, Vaults, Photos, Links, Files) | ✅ | ✅ | ✅ | T |
| The sync state is an icon alone, named in its tooltip and its panel; only Not synced is tinted (since 2026-12-05; before, it named the state beside the icon) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| Title bar on a phone: sync, eye, search (the order at the filter row's right since 2026-12-05); no sidebar, and no Tags and spaces button (since 2026-12-05: the filter row's Tags and Space chips do its work). Every page but the list of spaces has a back arrow before a smaller title, back to where it was opened from (or the list, opened from outside the app); Search is on the list of spaces only, and the account is its Account tab (since 2026-12-04; before, the account's picture was in the title bar) | ➖ | ⚠️ the system's back arrow (since 2026-12-04, T); still a Tags and spaces button off a space, and the order in the title bar (waiting for the web's to be final) | ⚠️ still a Tags and spaces button off a space, and the order in the title bar (waiting for the web's to be final) | T |
| Tags and spaces on a phone: chips in the filter row, as on a computer, no sheet (since 2026-12-05; before, a Tags and spaces sheet with Spaces, Views and Tags tabs and Done) | ➖ | ⚠️ the sheet (waiting for the web's to be final) | ⚠️ the sheet (waiting for the web's to be final) | T |
| Sidebar bottom tabs switch between Spaces (with unread badge / active dot) and More (Today, History, then Calendar, Timeline, Photos, Links and Files across every space, each with a Space chip that keeps them across once picked, then Archive and Trash; named Views until 2026-12-05); no Tags tab (since 2026-12-05: tags are the filter row's Tags chip); desktop keeps New note and Search at top, and Account + Settings button at the foot | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| A computer's sidebar hides, for the page to take the whole width: Hide sidebar beside the app's name, Show sidebar at the window's top left once hidden, Cmd+\\ (Ctrl+\\) and Cmd+K's Hide sidebar / Show sidebar for either, kept on the device (since 2026-12-05) | ✅ (since 2026-12-07) | ➖ | ✅ (since 2026-12-07, on a tablet) | C |
| More starts with Today: open todos due by today, across the spaces in the folder picked (since 2026-12-04) | ✅ (since 2026-12-04) (C) | ✅ (since 2026-12-04) (T) | ✅ (since 2026-12-04) (T) | T |
| On a phone, More's rows are a finger's height (52px), in 17px text of the text's colour, as the spaces' and Settings' rows are (since 2026-12-05; before, the sidebar's small grey rows) | ➖ | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| A swipe across the list of spaces moves to the next folder (to the left) or the one before (to the right), the list sliding in from that side, as a chat app's folders; a folder picked by its tab slides in too (since 2026-12-04). The swipe works anywhere on the list, down to the tabs at the foot, also under a folder with few spaces (since later on 2026-12-04; before, the web's took only a swipe on the rows, and a phone's browser could take it for a scroll) | ➖ | ✅ (since 2026-12-04): a page for each folder, following the finger; a space's row has no swipe to pin there, only its menu (T) | ✅ (since 2026-12-04): a page for each folder, following the finger (T) | T |
| A phone's Account tab, the last at the foot of the list of spaces, with the account's photo for its icon (since 2026-12-04; before, the account's picture in the list's title bar, with a menu): the account, others to switch to and Add another account, then Backup & settings in full (sync now, sign out, backup, import, reminders, display, photos, AI apps, delete account). The list is titled by its tab, and the Account tab has no Search or New note; a computer keeps the account at the sidebar's foot | ➖ | ⚠️ (since 2026-12-04): the search field stays on the Account tab, as iOS moves it to the screen's foot when put back (T) | ✅ (since 2026-12-04) (T) | T |
| A phone's tabs are the list of spaces' own: Spaces, More and Account at the foot of the screen (since 2026-12-04, Account since later that day, no Tags tab since 2026-12-05, and More named Views until then; before, Spaces, Today, Calendar and Search, with Spaces, Views and Tags at the top of the list as well). It opens on the list of spaces, with Search in its title bar and New note (into Quick notes) over the tabs; any other page, a space or a view, opens over the whole screen, without the tabs, as a chat does | ➖ | ⚠️ (since 2026-12-07): Spaces, More and Account; search pulled down under the title and New note in the title bar, as Apple's apps have them with tabs below | ✅ (since 2026-12-07) | C |
| Back on a phone (the arrow, the back gesture, the browser's back) closes the top thing first: a menu, a dialog or sheet, an open entry, picking entries, a page's search; then the page (since 2026-12-04; before, the web's went back under a dialog left open) | ➖ | ⚠️ (since 2026-12-04): sheets close with a swipe down, and while picking the back arrow and its swipe give way to the batch bar's Done, as Mail's editing does (C) | ✅ (since 2026-12-04) (T) | T |
| Back steps between places, not changes in one: opening a space, a view, Search, an entry or a settings page is a step back; a filter, the order, the board, the calendar's month, a folder or a tab isn't (since 2026-12-04; before, the web's back went through every filter changed; the same in a browser on a computer) | ➖ | ✅ | ✅ | T |
| Back goes to the screen it was opened from: a tag's entries back to Tags, a day back to the calendar, Today back to the More tab (since 2026-12-04) | ➖ | ✅ (since 2026-12-04): the arrow and the swipe from the edge (T) | ✅ (since 2026-12-04) (T) | T |
| Back on the list of spaces from another tab goes to the first one (Spaces, or More with a single space), then out of the app (since 2026-12-04) | ➖ | ➖ iOS has no back on an app's first page | ✅ (since 2026-12-04) (T) | T |
| A phone opened on another page (a link, a reload, a notification) has the list of spaces under it, so back goes there (since 2026-12-04) | ➖ | ✅ | ✅ | T |
| No stream mixes every space: the journal is a space's, or a view across them (Today and the other todo statuses, a tag, a day, Templates, the Archive); the bare journal opens the list of spaces on a phone and, on a computer, the space last open on the device, or Quick notes; an entry opened by its address opens over its own space; Journal is gone from Views; a space's own journal has no chip to take the space off (since 2026-12-04) | ✅ (since 2026-12-04): opens the space last open, or Quick notes; Journal is only in ⌘K (T) | ✅ (since 2026-12-04): the list of spaces (T) | ✅ (since 2026-12-04): the list of spaces on a phone (T); the space last open, or Quick notes, on a tablet (C) | T |
| Quick notes: a space every account has (made at sign-in, or by the app for an account from before it), with a notes icon in the list, where New note and anything written outside a space (Today, a tag) go; New note in a space goes to that space (since 2026-12-04) | ✅ (since 2026-12-04) (T) | ✅ (since 2026-12-04) (T) | ✅ (since 2026-12-04) (T) | T |
| The folder picked above the list of spaces scopes the views across spaces (Today and the statuses, a tag, a day, the calendar, the timeline, Photos, Links, Files, the Archive, the Trash, the history, Search), unless one space is picked; an "In <folder> ×" chip says so and goes back to every space; Search says "In <folder> only. Search every space"; such a view is titled by what it shows (Due today) (since 2026-12-04) | ✅ (since 2026-12-04): "In Personal ×" in the filter row; Search says "In Personal only. Search every space" (T: the Archive) | ✅ (since 2026-12-04) (T: Today) | ❌ || T/C |
| The folder tabs stay pinned at the top of the list of spaces as it scrolls (since 2026-12-04) | ✅ (since 2026-12-04): under New note and Search (T) | ✅ (since 2026-12-04): under the switch between Spaces, Views and Tags (T) | ✅ (since 2026-12-04) (T) | T |
| The browser tab names the open space and counts unread messages in shared spaces: "(3) Family – Notes" (since 2026-12-04) | ➖ (the Dock icon's badge) | ➖ | ➖ | T |
| The order at the filter row's right, apart from the chips: a quiet button naming it (only its icon on a phone 520px wide or less) over a menu like the chips' (a sheet on a phone), left by Clear all; on a board, Columns in its place (todo state, a group, Other…); beside it the Layout menu (the row below); on a phone the chips scroll under them (since 2026-12-05; before, in the title bar, the order menu picking a board too, and one board button showing the other view) | ⚠️ in the title bar, the order menu picking a board (waiting for the web's to be final) | ⚠️ the same | ⚠️ the same | T |
| The Layout menu at the filter row's right, named by the layout in use (its icon alone on a narrow phone), a sheet on a phone: List, Board, Calendar, Timeline, then under What they hold Photos, Links and Files, in a space (Today, a tag across spaces, the Archive and Templates List and Board only; the layouts across spaces in More none), replacing the page; a layout of one space is that space: titled by it, no Space chip, Clear all keeping to it, while one across spaces (from More) keeps its Space chip and title with a space picked; no calendar/timeline switch in their title bars (since 2026-12-05; before, a List \| Board switch, and the rest pages in Views) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Space default layout & direct library upload (since 2026-12-06): each space can pick a Default layout (List, Photos, Files, Map, Board, Calendar, Timeline, Links) in Space settings (logged in Settings history with Change back, shown by its layout icon in the sidebar, opened on click and startup); writable spaces on Photos and Files have a `+` button, empty-state upload CTA and drag-and-drop to upload photos/videos or files directly as pure media entries (with Undo) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| A space's ⋯ in its title bar, on every page of the space (the one shown ticked): Archive, Trash, History, Space settings, no counts (a sheet on a phone); each the space's own, titled "Work · Archive" ("Work · Settings"), no Space chip, an arrow back to the space before the title, on a computer too (Space settings too, opened from the space); More's Archive, Trash and History across spaces with a Space chip (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Settings' pages have an arrow back before the title on a computer too: back where it was opened from, or up to the page above when opened from outside the app (since 2026-12-05; before, a phone's alone) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| Search (the title bar's button and `/`) on Photos, the calendar, the timeline, the Trash and History too, narrowing them to the entries with the words (since 2026-12-05; before, only the journal, Links and Files) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| The search field takes the title's place while open, naming the space it searches; on a phone the bar is the field's but for the arrow back (since 2026-12-05; before, a row under the title) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Photos' photos-or-videos and Files' kind of file are a Type chip like the other filters (Any type first, a ✓, a sheet on a phone), taken off by Clear all too (since 2026-12-05; before, a switch of All and the kinds) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Eye: view only for the whole app, the box replaced by "View only… Turn off" | ✅ | ✅ | ✅ | T |
| Picking: Select all and Done in the title bar; a bar of N selected, Tags, Done, Not done, Waiting, Due date, Make todos/notes, Move to…, Stack, Pin/Unpin, Copy, Archive, Trash, × | ✅ | ✅ | ✅ | C |
| Filter row, as wide as the title bar, each chip naming its filter with a ▾ over its menu: Type (Notes, Todos, Stacks, Templates), Status once Todos is picked, Contains (links, photos, videos, voice and sound, files, checklists, code, links to entries, a place, hidden text), Tags (only those on the entries the rest of the filters leave, a search once there are eight or more, pinned tags first, then by group, each section showing its five most used (an ordered group its first five) and its heading (with how many it holds and ›) opening the whole section in the same order (the search stays at the top, now looking within it, with a way back under it; Escape or back leaves the section first), and no Manage tags (that's Settings, Tags); since 2026-12-05); every chip's menu alike, as wide as its words (one with a search a fixed width), rows of one height with an icon each, first an Any… (Any type, Any status, Anything, Any tag, Any space) that takes the filter off, the choice picked ✓ at the end, and on a phone a sheet from the foot of the screen, titled (since later on 2026-12-05), and on the views across spaces All spaces (the spaces of the folder picked, with a search; since 2026-12-05); a chip in use names its choice, with ▾ and no × (the menu's Any… takes it off; only In <folder>, which has no menu, has an ×; History's Archived is a switch, ✓ while on); Clear all, a plain link, as soon as any filter is on; a Date chip, always there, opening the date picker, which a day's heading opens too (the Written chip went 2026-12-05 for the headings alone, and came back as Date later that day) (since 2026-12-05; before, icons, a Written chip, Templates a chip of its own and Contains only links, photos and files) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Day badges, pinned while their day scrolls past | ✅ | ✅ | ✅ | T |
| A round button back to the newest entries (the end the journal opens at), shown once well away from it, floating over the screen above the writing box | ✅ (since 2026-11-25) | ✅ (since 2026-11-25; floats above full-width bubbles on compact screens since 2026-12-03) | ✅ (since 2026-11-25; floats above full-width bubbles on phones since 2026-12-03) | T/C |
| A rail down the right of the Journal, Archive and Templates, the Trash, Photos, Links and Files, with the years (or months, or days) by where their items fall, a thumb at where the page is, to point at, press and drag; on small phones floats on top of full-width entries without blocking the column | ✅ (since 2026-11-25 on all six; before, the journal's gave each month an equal share and the others had none) (T) | ✅ (since 2026-11-25 on all six; floating overlay over full-width bubbles on compact screens with hit-testing off while hidden since 2026-12-03) (T/C) | ✅ (since 2026-11-25 on all six; floating overlay over full-width bubbles on phones since 2026-12-03) (T/C) | T/C |
| Rail years, a setting in Journal display (and Cmd+K on the web): by entries, or nearer years larger, each entry counting by how far its year is from the one being read (1, ½, ⅓…), so a year of few entries stays small, spaced again only once the rail is let go and no longer pointed at | ✅ (since 2026-11-26; a setting, not in Cmd+K) (T: the journal, dragged to 2019 and let go; staying put while only pointed at not tried, as the tools drag without a pointer) | ✅ (since 2026-11-26) (T: the journal, a drag landed in 2024, where the nearer spacing puts it) | ✅ (since 2026-11-26) (T: the journal, held at 2023 with the marks kept, spaced around it once let go) | T |
| A long journal draws 150 entries at a time, and more by itself as the reader scrolls toward them, keeping in place what's on screen as earlier ones come in above | ✅ (since 2026-11-26; before, Show earlier entries had to be pressed) (T) | ✅ (since 2026-11-26, the Mac's code) (C) | ✅ (since 2026-11-26; before, the button had to be pressed) (T) | T |
| Each page, and each view of the journal (a tag, a vault, the Archive, a sort), opens where it was left while the app stays open: by the entry or item at the top of the screen and how far down it was; one left at its newest opens at the newest again; another page opens at its top, not wherever the last one was scrolled to | ✅ (since 2026-11-26, the iPhone's code: the journal and the Trash tried) (T) | ✅ (since 2026-11-26) (T) | ✅ (since 2026-11-26; the journal tried, the Trash, Photos, Links and Files the same code) (T) | T |

## Journal box

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| No placeholder hint in the writing box (keeps a single line on small phones); toggling todo causes no UI shift | ✅ (since 2026-12-03) | ✅ (since 2026-12-03) | ✅ (since 2026-12-03) | C |
| Enter saves, Shift+Enter a new line; on a phone Return is a new line and the arrow saves | ✅ | ✅ | ✅ | C |
| `#` suggests tags, with a new one offered | ✅ | ✅ | ✅ | T |
| `@` suggests today, tomorrow, the next six weekdays, a typed time and repeats | ✅ | ✅ | ✅ | T |
| `/` lists what can be added | ✅ | ✅ | ✅ | T |
| Typed `- `, `1. `, `> `, `#` become lists, quotes and headings | ✅ | ✅ | ✅ | C |
| A draft is kept per view and follows the account to its other devices | ✅ | ✅ | ✅ | C |
| Pasting keeps formatting; a chip offers Markdown or plain instead | ✅ (since 2026-12-03: open entry and writing box honor Paste as and offer the other distinct styles via a chip; code blocks keep text as is) (C) | ✅ (since 2026-12-03: reads pasted formatting from the editor directly without triggering iOS's Allow Paste prompt) (C) | ✅ (since 2026-12-03: HTML formatting, Markdown and plain text in open entry and writing box, with post-paste style chip) (T/C) | T/C |
| `+` menu holds Todo, Photo or video, Attach a file, and Current location (tinted when writing todos); voice mic sits beside the input; Save shows only once there's something to save | ✅ (since 2026-12-03) | ✅ (since 2026-12-03) | ✅ (since 2026-12-03) | C |
| Current location attached to an entry shows as a clickable Maps chip on the bubble and in the open entry (removable/updatable there), works offline | ✅ (since 2026-12-03: CoreLocation + offline coordinate fallback) | ✅ (since 2026-12-03: CoreLocation + offline coordinate fallback) | ✅ (since 2026-12-03: LocationManager + offline coordinate fallback) | C |
| A bubble shows its location as a pin beside its time, the place named in its tooltip, not its coordinates (since 2026-12-05); clicking the pin (or the map icon on the open entry's chip) opens our in-app Map zoomed to neighborhood scale (`z=14`) and highlights the entry so nearby location-related entries show at once, while external **Open in Google Maps** lives in the entry/photo context menu alongside **Show on map** (updated 2026-12-07) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Settings, Writing: Add location to new entries, per device, off by default; on, every entry written there gets where it was written (not pasted or imported ones, and since 2026-12-07 not pure photo/video uploads unless explicitly attached), found ahead as the box is focused; turning it on asks for leave (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| A pasted picture, or a picture's address alone, becomes a photo; typing goes on after it | ✅ (since 2026-11-28: pasted images, files, HTML pictures and picture URLs) (C) | ✅ (since 2026-11-28: pasted images, HTML pictures and picture URLs without prompting until Paste is pressed) (C) | ✅ (since 2026-11-28: ReceiveContent images/HTML pictures and pasted/shared picture URLs) (T/C) | T/C |

## Open entry

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Over the dimmed page, as tall as what's in it; a click outside or Esc closes it | ✅ (Esc since 2026-11-25: the journal behind kept the keys, and a second Esc closed the whole window) | ➖ | ➖ | T |
| On a phone: a sheet from the foot as tall as what's in it, over the dimmed page; a tap above closes it; no Done | ➖ | ✅ | ✅ | T |
| Photos, voice messages and files show in the open entry, where they are in the text | ✅ (since 2026-11-25; before, under the text, named in it; Remove from the entry in each one's menu, where the web selects it and deletes) (T) | ✅ (since 2026-11-25, the same) (T) | ✅ (since 2026-11-25; a photo's menu on a long press, a file's or voice message's from the ⋮ beside it, with Remove from the entry) (T) | T |
| Grouped tag opens its group to switch it; "+ Priority" for a group it has none of; other tags are labels | ✅ | ✅ | ✅ | T |
| Bar: make it a todo/note (showing what it makes it), Aa, Tags, a page, title, color, view only, template, copy, share, archive, trash, vault; Edited, Undo, Redo, Discard | ✅ | ✅ | ✅ | T |
| Comments only where someone else can read them | ✅ | ✅ | ✅ | T |

## Photos

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Viewer over the whole window: entry and day at the top (opens it), close, ‹ ›, "1 / 19", a strip of all of them | ✅ | ✅ | ✅ | T |
| Arrows page, Esc closes, + − 0 zoom (keyboard) | ✅ | ➖ | ➖ | C |
| A swipe pages (touch; web since 2026-12-07 in `PhotoViewer` and `MediaSendSheet` when fitted at 1×, with follow-finger drag) | ➖ | ✅ | ✅ | T |
| Photos page: All/Photos/Videos, rows by day, count line | ✅ | ✅ | ✅ | T |
| Photos page: pick photos to copy, download or share | ✅ | ✅ | ✅ | C |
| Photos page: tiles at each photo's shape before it loads, from the size its block keeps (added since 2026-11-26), so nothing moves as they load | ✅ | ✅ | ✅ | C |
| The Map (since 2026-12-05): a layout of a space (Layout menu) and across spaces (More, Cmd+K), narrowed by the filter row (Tag scoped to the current map viewport and Show mode since 2026-12-07), Show, Place chip (since 2026-12-06: lists cities by count with search and All places to refit, flying there and clearing when panned away) and search; deep-linkable to any entry or photo at neighborhood scale (`?lat=&lng=&z=14&focus=&photo=`, since 2026-12-07) from an entry's pin, open sheet, Details panel or context menu (**Show on map**), automatically highlighting the target until hovered/moved; always-on heat map across every zoom, with clusters (count, or the newest photo with its count), pins and photos toggleable via a bottom-left **Pins** button (since 2026-12-06); a cluster zooms in, a pin opens its entry, a photo opens full screen; bottom-left live Map theme picker (since 2026-12-06: Match app — Bright in light, high-contrast Night blue/Fiord in dark — plus Bright, Classic, Minimal, Night blue, Midnight, synced with Settings → Appearance → Map and used in PlacePicker; dark-themed MapLibre controls) and bottom-right Current location button (flies there with a blue dot, replacing Show all since 2026-12-06); sticky full-width map above the page's own Entry list view (Journal bubbles + attachments grouped by day) or full-width justified Photos view (when Show → Photos is active), scrolling natively with the right-side year/date `ScrollRail` and live count in the title (since 2026-12-06); pointing at an entry or photo highlights its exact coordinates on the map — ringing its pin when unclustered, or showing a pulsing photo preview (for photos) / pulsing beacon (for entries) even when clustered or Pins are off; offline note | ❌ waiting for the web's to be final (MapKit) | ❌ waiting (MapKit) | ❌ waiting (MapLibre Native) | T |
| Places named on the device from a world list of towns (GeoNames), offline once fetched: the Map's rows say their town, its **Place** filter chip lists the cities written in most (with counts) and flies there, its search finds towns to go to; an entry's sheet, its pin's tooltip and a photo's Details name the town (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Where an entry was written set or moved by hand on a map, with a town search and Use current location: Add location… / Location… in its menu (with Undo), its place in the open entry, Choose on map in the + menu (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| A photo keeps its original as it came from the camera beside the copy shown (since 2026-12-05; before, only the copy shrunk to 2048 px; HEIC/HEIF decoded on the device with WASM in Chrome/Firefox and camera RAW embedded JPEG previews extracted for DNG, CR3, NEF, ARW, RAF… since 2026-12-06): sent up after it, not kept on the device once the server has it, up to 200 MB, sealed in an encrypted space and copied with its photo when a space starts or stops encrypting; zooming in shows it (including HEIC outside Safari), Download original saves it (the photo's menu, the details, the Photos page's download), and it goes to the Trash and back with its photo | ❌ waiting for the web's to be final (they count it as held, so they never trash it, and let it go when they encrypt a space) | ❌ waiting (as the Mac) | ❌ waiting (as the Mac) | T |
| A photo keeps what its file says: when it was taken on its camera's clock, and the camera and its settings (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Where a photo was taken kept for whoever added it, apart from the entry (sealed in an encrypted space), shown to the others only where the space shares photo locations ("Share photo locations", owners and admins, asked as a space is first shared); the original keeps it in Drive and the server takes it out for the others, or the device does before sealing in an encrypted space, putting it back for the owner's own download (since 2026-12-05) | ❌ waiting for the web's to be final (their uploads have no record yet, so a photo added there has no place) | ❌ waiting | ❌ waiting | T |
| A video keeps what its file says too: when it was shot and on what in its block, where in its owner's record, its location bytes blanked by the server for those who aren't to see it (each piece as it streams) or by the device before sealing in an encrypted space; videos on the Map by their still, and Details for them (since 2026-12-06) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| The photo viewer's Details (ⓘ, or I): inline **Caption** editor at the top (adds/edits/removes per-photo captions with Undo since 2026-12-07), when taken with its zone, the original's name, pixels and size, the camera, lens and settings, where with **Show on map** and **Open in Google Maps**, Download original; a panel at the right on a computer (remembered), a sheet on a phone (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Photos page by the day each photo was taken, when it says (since 2026-12-05; before, every photo under its entry's day); Date filter on Photos and the Map filters photos and videos by their day taken (since 2026-12-06; entry pins on the Map still filter by day written) | ❌ waiting for the web's to be final | ❌ waiting | ❌ waiting | T |
| Videos play under their entry, full screen and in the open entry, marked with their length | ✅ | ✅ | ✅ | C |
| A photo, video or file shared by its Google Drive link (Share via public link) | ✅ | ✅ | ✅ | C |
| Files page: one kind of file at a time (PDFs, documents, spreadsheets, slides, audio, images, video, archives, other) | ✅ | ✅ | ✅ | C |

## Pages

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Board: drag cards between columns and within one (a finger by the card's grip), scrolling near the sides; add a card in a column | ✅ | ✅ | ✅ | T |
| Calendar: a month with bars for spans, a todo dragged to another day (with a mouse; the web can't drag there with a finger either), the day's list below | ✅ | ✅ | ⚠️ no dragging on a tablet | C |
| The calendar's month (the timeline's weeks) heads the page, with Today and ‹ › at the row's end, at every width; the title bar has only the page's name, the space's or Calendar / Timeline (since 2026-12-05; before, the month in the title and Today and ‹ › in the bar) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Timeline: bars dragged or stretched | ✅ | ✅ | ✅ | C |
| Calendar on a phone: counts per day, Today, the day's todos and Written this day | ➖ | ✅ | ✅ | T |
| Search: words across notes, todos and tags | ✅ | ✅ | ✅ | T |
| Links and Files: a search button opens a field under the filters | ✅ | ✅ | ✅ | T |
| Links, Files, Trash, History, Tags and Vaults on a phone, against the web's | ➖ | ✅ | ✅ | T |
| "Today" moves on at midnight in an app left open | ✅ | ✅ | ✅ | C |
| Settings, grouped (since 2026-12-04; before, Backup & settings, one long page): the account and the others to switch to, then a row for each group, each to its own page: Account and sync (with Google Drive storage meter "X of Y used" and app usage since 2026-12-06); Spaces and folders; Tags; Notifications (reminders on this device, and each shared space's notifications in one list); Appearance; Writing (copy as, paste as); Privacy and security (when private spaces lock, hidden spaces, AI apps); Your data (storage, backup and restore, Markdown export, import, Google Drive with storage meter); Delete account apart at the end. A phone's Account tab is the same | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| Settings, Appearance: Theme (as the device, light, dark — dark UI palette refined 2026-12-06), Text size of entries (smaller, default, larger), Photo stacks (on/off), Map style (Match app, Bright, Classic, Minimal, Night blue, Midnight, since 2026-12-06), and the calendar's first day of the week (as the language, Sunday, Monday), on this device (since 2026-12-04) | ⚠️ (since 2026-12-07; Theme, dark palette, Text size and Weeks start on; Photo stacks and Map style with Slices B/C) | ⚠️ the same | ⚠️ the same | C |
| Settings, Privacy and security: private spaces lock after 1, 5 or 15 idle minutes, or only on leaving the app, on this device; leaving the app always locks them (since 2026-12-04; before, always 5 minutes) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| Settings, Writing: Paste as (keep formatting, Markdown, plain) | ✅ (since 2026-12-03) (C) | ✅ (since 2026-12-03) (C) | ✅ (since 2026-12-03) (C) | C |

## Everywhere

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Cmd+K: commands and search | ✅ | ➖ | ➖ | C |
| `?` lists the shortcuts | ✅ | ➖ | ➖ | C |
| Cmd+Z undoes the last change anywhere, Cmd+Shift+Z redoes | ✅ | ➖ | ➖ | C |
| ↑ ↓ Home End move between entries, Space picks, Return opens, Delete trashes, Esc stops picking; with none focused, ↑ ↓ and Space start from the entry in the middle of the screen; Shift ↑ ↓ picks from the entry it starts on | ✅ (the middle and Shift's start since 2026-11-25) | ➖ | ➖ | T |
| ← → turn the focused entry's pages | ✅ | ➖ | ➖ | C |
| Cmd+V outside a text field stops picking and puts what's pasted in the writing box (copied entries come back whole there) | ✅ | ➖ | ➖ | T |
| Right-click with several picked: Copy, Cut, Stop selecting, Archive, Move to Trash | ✅ | ➖ | ➖ | C |

## Entries and todos

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| The entry menu, in order: Edit, Tags…, Make it a todo (or a note), a color, Translate, Save as template, Share…, View only, Vaults…, Take out of the stack, Archive, Move to Trash, each only where this account may | ✅ | ✅ | ✅ | C |
| An untitled entry or stack is named by its first line | ✅ | ✅ | ✅ | C |
| A todo has a due date and maybe a time, a start date shown until the day it starts, and a repeat; ticking a repeating one moves it on | ✅ | ✅ | ✅ | C |
| Waiting: a todo leaves what's due without being done | ✅ | ✅ | ✅ | C |
| Archive puts any entry away without trashing it; the Archive page holds them | ✅ | ✅ | ✅ | C |
| The Trash has no Restore all: press to pick, Select all, then Restore in the bar (since 2026-12-05; before, Restore all in the title bar) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| A space archives its done todos on its own, a day, a week or 30 days after they're left unchanged (its settings' Todos section, set by owners and admins, shown to the others when on), with an Undo in a toast and Archived automatically in History (since 2026-12-05) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | ✅ (since 2026-12-07) | C |
| Save as template saves a copy among the templates (the Templates filter), where Use it starts a new entry from it | ✅ | ✅ | ✅ | C |
| Stack: picked entries become one, in an order of their own; Add entry inline inside an open stack or stack sheet; Add to stack… / Take out of the stack from an entry's menu | ✅ (since 2026-12-03) | ✅ (since 2026-12-03) | ✅ (since 2026-12-03) | C |
| An open stack's cards are dragged into a new order | ✅ (since 2026-11-28) (C) | ✅ (since 2026-11-28) (C) | ✅ (since 2026-11-28; expanded in the journal and dragged by grip) (T) | T/C |
| Add a page behind the first; numbered pages, turned with ‹ › round from the last to the first | ✅ | ✅ | ✅ | C |
| Each entry's color and its preview style (Color and previews) | ✅ | ✅ | ✅ | C |
| Undo in the toast after ticking a todo, moving or trashing an entry | ✅ | ✅ | ✅ | C |
| The date picker (Date): Any date, Today, Yesterday, Past 7 days, Past 30 days, This month, Last month, This year and Last year, ticked when in use and marked on the month, beside the month on a computer and above it on a phone; a day or a range of days, a month or a year, and Set a length… for a length of days from the picked day, shown only once asked for; what Apply would show beside Cancel and Apply; titled, with a ×; opened from the Date chip or a day's heading (the journal's, the Trash's, Photos', Links' and Files') (since 2026-12-05; before, no Date chip, four quick choices, the length row always showing though not in effect, and Clear, Every day and Show) | ⚠️ opened from Written; no quick choices (waiting for the web's to be final) | ⚠️ the same | ⚠️ the same | T |
| A conflict keeps the losing side, its other pages too, as a copy | ✅ | ✅ | ✅ | C |
| A translation shows in the entry's words' place, with "From Japanese · Show original · Save as a page", or "Show in English" once put aside | ✅ | ✅ | ✅ | C |

## Vaults and privacy

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Vaults are called spaces in everything people read (New space, Spaces, Tags and spaces, Move to space…); Chat folders are Folders; a shared space's Room info and Room controls are About this space and Admin settings (since 2026-12-04) | ✅ (since 2026-12-04) | ✅ (since 2026-12-04) | ✅ (since 2026-12-04) | C |
| Edit, at the end of the folder tabs, opens Spaces and folders: two rows, Spaces and Folders, each to its own page. Spaces: a search by name (there may be hundreds), New space first, each space to its settings, Open a hidden space last. Folders: New folder first, each folder to its page, with arrows to move it up or down the tabs. A folder's page: its name, a search over the spaces with those in it first, a tick for each, Save and Delete. Every form is a page of its own. The list of spaces has no Manage spaces row (since 2026-12-04; before, + opened a dialog of folders, Manage spaces ended every folder's list, and the page had every form open at once) | ✅ (since 2026-12-04) (T) | ✅ (since 2026-12-04) (T) | T |
| Vaults page: each vault with its count and its state (Locked, Encrypted, Needs your PIN, waiting to be let in); Create vault (works offline, synced before cards when back online); Hidden vaults: Unlock | ✅ (offline since 2026-12-03) | ✅ (offline since 2026-12-03) | ✅ (offline since 2026-12-03) | C |
| A vault's page, opened from Spaces and folders: its settings only, its entries being in the space itself (since 2026-12-04; before, the web's listed every entry in it, with New note here, above the settings). Settings: Rename, Make private, Encrypt end to end, AI access on non-encrypted vaults (Default/Off/Read/Read and write on open vaults; Off by default/Read/Read and write on PIN-locked non-encrypted vaults) — all work offline and sync when back online; People with their roles (Can edit, Can view and comment), Remove, Share | ✅ (offline vault & AI updates since 2026-12-03) | ✅ (offline vault & AI updates since 2026-12-03) | ✅ (offline vault & AI updates since 2026-12-03) | C |
| A private vault: a PIN lock, Change PIN, Remove PIN, Hide this vault until it is unlocked | ✅ | ✅ | ✅ | C |
| A locked vault looks like any vault: one entry says it's locked and to type its PIN below; the PIN goes in the usual writing box, shown as dots, whose + is a lock (its menu: Use fingerprint, Forgot PIN?, where they apply) and which has no mic; a wrong PIN, too many tries or a failed fingerprint is answered with another entry; Forgot PIN? goes on the same way, entries asking for the recovery key (typed plain) and then a new PIN (dots, with the weak-PIN warning as an entry), or, for a member, explaining they'll ask the owner again, and Use my PIN in the lock's menu goes back (since 2026-12-04; before, a panel with a PIN box and Unlock, and a form for recovering) | ❌ a panel | ❌ a panel | ❌ a panel | T |
| Encrypt end to end: a recovery key shown once, which recovers a forgotten PIN; its photos and files sealed on the device too | ✅ | ✅ | ✅ | C |
| In a shared vault each member can lock it with a PIN of their own, and an owner can require one of everyone; in an encrypted one a member sets a PIN and asks, and the owner lets them in; everyone sees a code made from its key to compare | ✅ | ✅ | ✅ | C |
| Every open vault locks after five idle minutes and when the app goes to the background | ✅ (since 2026-11-25) clicks and keys keep it open; a minimized window, the app hidden, or the screen sleeping or locking locks it (T) | ✅ (since 2026-11-25) touches keep it open; the Home Screen locks it (T) | ✅ (since 2026-11-25) touches keep it open; Home and the screen going off lock it, but not a picker or browser tab the app opened itself (T) | T |
| After five wrong PINs, the next try waits 30 seconds ("Too many tries. Wait 30 seconds and try again."); a wrong one says "That PIN isn't right." | ✅ (since 2026-11-25; the iPhone's code, tried there: the Mac's test tools can't type in a PIN field) | ✅ (since 2026-11-25) | ✅ (since 2026-11-25) | T |

## Sharing and comments

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Share an entry with people, a vault's members (after saying where it goes) or a read-only link; a private vault's entry asks first | ✅ | ✅ | ✅ | T |
| Share a vault: invite by email with a role, see waiting invites, change each one's access | ✅ | ✅ | ✅ | C |
| An entry can be in several vaults (Vaults…); one shared with a vault shows in that vault's journal | ✅ | ✅ | ✅ | C |
| A read-only public link opens a page anyone can read, with its photos and videos | ➖ the link opens in the browser | ➖ | ➖ | C |
| A comment written but not sent is kept for each entry on the device; resolved comments hide behind Hide resolved | ✅ | ✅ | ✅ | C |
| Shared vault chat room: own entries align right with outgoing tint when viewing a shared vault in written order; other members' entries show sender avatar and name (grouped within 5 min), and also show sender name in the unified Journal | ✅ | ✅ | ✅ | C |
| Reply / Quote any entry from its menu or bubble reply button: composer shows a reply banner, saved entry renders a clickable quoted strip that scrolls to and highlights the original (works offline and in encrypted vaults) | ✅ | ✅ | ✅ | C |
| Live message delivery via Server-Sent Events (`/api/sync/events`) while active in the foreground, unread message count badges on shared vaults in the sidebar/drawer, and member count in the room header | ✅ | ✅ | ✅ | C |
| Push / OS notifications for new messages and replies in shared vaults, with per-vault notification controls (All messages / Replies to me / Off, temporary silence for 15m–1w + Unmute, throttle cooldown, and scheduled quiet hours with weekdays & time zone; synced offline-first). Web delivers background Web Push via VAPID; Mac, iPhone and Android deliver local OS notifications on live/background sync and open the vault on tap | ✅ | ✅ | ✅ | C |
| A default for shared spaces' notifications (Settings, Notifications: All messages, Replies to me, Off), synced with the account; each space follows it unless it has its own, offered as Default (its value) with Change the default; Settings lists each space as Default or Its own (since 2026-12-05) | ❌ waiting for the web's to be final (until then, All messages saved there reads as the default) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Add location to new entries per space, on the device: Default (its value), On, Off in the space's Just for you; Settings, Writing names the spaces with their own (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| A space's settings by who they affect: This space (rename, description and rules, archive done todos), People, Privacy (lock, encryption, AI access, with Change the default), Just for you (notifications, location) (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Settings history in the History (Changes to: Settings): a space's changes, a member's own and the account's, with who, through what AI app, from what to what, and Change back for plain ones; kept by the server for changes from any app (since 2026-12-05) | ❌ waiting for the web's to be final (its changes are kept) | ❌ waiting for the web's to be final (its changes are kept) | ❌ waiting for the web's to be final (its changes are kept) | T |
| Let AI apps change settings (Privacy and security, AI apps), off by default: then AI apps may change a space's name, description, rules and archiving, the user's notifications and pinning, and the notifications default, never AI access, locks, encryption or people (since 2026-12-05) | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | ❌ waiting for the web's to be final | T |
| Pinned messages in a vault: Pin / Unpin any entry from its menu or the selection bar / multi-select menu; a slim banner at the top of the vault jumps immediately (no smooth scroll) to and highlights the pinned entry, cycles through multiple pins, and opens a list of all pinned entries (works offline and in encrypted vaults) | ✅ | ✅ | ✅ | C |
| Vault / room admin controls: Admin role (`owner`, `admin`, `editor`, `viewer`) with inline role switcher in People; admins can manage editors/viewers, rename the room, set a room description, toggle broadcast mode (only admins can post), restrict pinning to admins, and set slow mode (server-enforced for non-admins); quick Room info access from shared vault headers | ✅ | ✅ | ✅ | C |
| Chat-style vault list, pinned vaults & Chat folders: vaults in the sidebar/drawer sort pinned vaults first (per-user, synced offline-first via the space's menu on web, a right-click or a hold on a phone, with Pin to top / Unpin, Mark as read and Space settings, and a pin mark, not a button, on a pinned row since 2026-12-05; context menu/swipe on Apple, long-press menu on Android), then by recent activity, showing last-message preview (with sender prefix for shared rooms), compact relative timestamp, muted indicator, pin icon, and unread count badge; scrollable folder tabs (`All`, `Shared`, `Personal`, plus custom user folders synced offline-first across all devices, edited from Edit) | ✅ | ✅ | ✅ | C |

## History and undo

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| An entry's version history, from the "Edited" date in the open entry: every version with who, which device or which AI app made it, compared with the one before, and Restore | ✅ | ✅ | ✅ | C |
| History page: this device's changes and those from other devices, AI apps and people, with filters; undo one; Undo and Redo reach back through the newest 500 | ✅ | ✅ | ✅ | C |

## Accounts and settings

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Several accounts signed in at once, switched from the account's picture; Add another account | ✅ | ✅ | ✅ | C |
| Backup: Download backup, Restore from backup, Export as Markdown; Import Markdown files or a zip | ✅ | ✅ | ✅ | C |
| AI apps: the connector address to add in Claude and other AI apps; default AI access for open vaults and per-vault overrides including unlocked non-encrypted private vaults (filterable when > 6); the apps connected, each to disconnect | ✅ (C) | ✅ (C) | ✅ (T) | T/C |
| Reminders: the web's words; This device with Turn on reminders, Turn off and Send a test; Todos with a time; Todos with only a date | ✅ | ✅ | ✅ | C |
| Storage: whether the browser has agreed to keep the notes | ➖ | ➖ | ➖ | C |
| A new version is looked for every half hour and on coming back, and offered with Reload | ➖ the apps update as releases | ➖ | ➖ | C |

## The platform's own way

The native apps should do what the web does the way their platform does it, not copy how a web page has to do it.
Reviewed 2026-11-24, after Android's sign-in turned out to send people to Chrome for no reason.

| Web behavior | Mac | iPhone | Android | How |
|---|---|---|---|---|
| Sign in with Google | ✅ Apple's sign-in sheet goes straight to Google with the app's own client, then the browser once it's closed (C: the same code as the iPhone) | ✅ the same (T: the sheet opens accounts.google.com, and closing it offers the browser; Google accepts the client and its return address) | ✅ the phone's own Google account picker; the browser too once the picker is closed, for an account kept off the phone | T |
| Connect Google Drive for photos and files, and come back to Settings saying how it went | ✅ in Apple's sign-in sheet, which Google's answer closes (it used to open Safari and end on the web app's Settings page) | ✅ the same | ✅ the browser comes back to the app at `notesapp://drive` (it used to stay on the web app's Settings page) | C |
| Unlock a vault with the device's fingerprint: off until turned on, one vault at a time and one device at a time, in that vault's lock settings (Unlock with fingerprint, which keeps an encrypted vault's key on the device) | ✅ Touch ID, asked before the key is read from the Keychain (C) | ✅ Face ID, asked as the locked vault shows; the key is in a Keychain item only Face ID opens (T) | ✅ Android's fingerprint sheet, asked as the locked vault shows; the key is sealed with a Keystore key only a fingerprint opens, which adding a fingerprint throws away (T) | T/C |
| A due todo's reminder comes even when it was made on another device and this one hasn't been opened since (the server pushes it) | ⚠️ while the app runs, it syncs once a minute; closed, nothing syncs | ✅ iOS wakes it to sync now and then (background app refresh), which sets its reminders again; iOS decides how often (C) | ✅ WorkManager syncs about every half hour with the app closed, and sets its reminders again (T: a todo added on the web got its alarm with the app's process killed) | T/C |
| A long press that picks gives a small vibration (touch) | ➖ | ✅ | ✅ Compose's long click does it | C |

## Not checked yet

No rows marked **?** or **❌** remain. Rows marked **C** were read in the code, not tried live yet, so they're next.

(Locking open vaults by themselves, the wait after wrong PINs, the button back to the newest entries, dragging an open stack's cards into a new order, pasting pictures or picture URLs into the writing box, and Paste as are all done.)
