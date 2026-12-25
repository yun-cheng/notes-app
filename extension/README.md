# Notes Social Feed Bridge (Chrome / Edge / Arc / Brave Extension)

Sync posts directly from your **already-logged-in Instagram, Threads, X, Facebook, and Dcard tabs** into your Feed Spaces — no Docker, no cookie exporting, no third-party servers, and works cleanly inside your normal browser session.

## Install (60 seconds)

1. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `extension/` folder.
4. In `notes-app`, open each Space you want to fill (e.g. **Instagram**, **Threads**, **X**, **Facebook**, **Dcard**) → **+ New space → From a feed source** (or **Space Settings → Feed sources → Push bridge token**) and copy the token.
5. Click the **Notes Feed Bridge** extension icon → **Settings** → paste each platform's token (and your custom Notes Push URL if self-hosting) → **Save settings**.

## How to use

- **Logs tab (default):** Monitor live Dcard fetch activity (boards, posts, comments, topics, Cloudflare verification alerts, and rate-limit status) and jump straight to your Notes Space settings.
- **Features tab:** Control **Image & video links** (auto date-password unlock + ad-popup blocking on `lurl.cc`, `myppt.cc`, `oktw.cc`, `drrop.cc`, `liurl.cc`, `urlo.cc`, etc.), **Current tab capture** (**Sync visible posts** + **Auto-capture while scrolling this site** for Instagram, Threads, X, Facebook, and Dcard), and the opt-in **Developer · Dcard link tracker** (records only hostnames opened from your Dcard Space so you can spot new sites to support next).
- **Settings tab:** Jump to **Notes Space settings**, reset Dcard pairing, or configure manual platform tokens and a custom Notes Push URL.
- **Right-click any link/page:** Choose **Save link/post to Notes** to open `/capture` pre-filled with the link, title, and highlighted text.

## Privacy

- Tokens are stored only in `chrome.storage.local` on your device (never synced to browser cloud).
- The extension only sends extracted post data to the Notes Push URL you configure.
