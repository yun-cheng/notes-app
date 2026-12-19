# Notes Social Feed Bridge (Chrome / Edge / Arc / Brave Extension)

Sync posts directly from your **already-logged-in Instagram, Threads, X, Facebook, and Dcard tabs** into your Feed Spaces — no Docker, no cookie exporting, no third-party servers, and works cleanly inside your normal browser session.

## Install (60 seconds)

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `extension/` folder.
4. In `notes-app`, open each Space you want to fill (e.g. **Instagram**, **Threads**, **X**, **Facebook**, **Dcard**) → **+ New space → From a feed source** (or **Space Settings → Feed sources → Push bridge token**) and copy the token.
5. Click the **Notes Feed Bridge** extension icon → **Settings** → paste each platform's token (and your custom Notes Push URL if self-hosting) → **Save settings**.

## How to use

- **1-click Sync:** Open Instagram, Threads, X, Facebook, or Dcard (`www.dcard.tw`) and click **Sync visible posts**. Sponsored ads are skipped automatically, posts are deduplicated server-side by ID, and opening a Dcard article tab also captures B1/B2 comments.
- **Auto-capture while scrolling:** Toggle **Auto-capture while scrolling this site** per platform to quietly capture new posts as you browse.
- **Right-click any link/page:** Choose **Save link/post to Notes** to open `/capture` pre-filled with the link, title, and highlighted text.

## Privacy

- Tokens are stored only in `chrome.storage.local` on your device (never synced to browser cloud).
- The extension only sends extracted post data to the Notes Push URL you configure.
