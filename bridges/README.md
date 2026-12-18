# Social Feed Bridges for Notes

Connect **Instagram, Threads, X (Twitter), Facebook, YouTube, Reddit, Bluesky, or any RSS/Atom/JSON feed** to any regular (non-E2EE) Space in Notes — for example, create an **Instagram** Space, a **Threads** Space, and an **X** Space.

Open **Space → Settings → Feed sources** to manage feeds for that Space.

---

## Option 1 — Self-Hosted RSSHub (Recommended for most platforms)

[DIYgod/RSSHub](https://github.com/DIYgod/RSSHub) turns 1,000+ social sites into standard JSON/RSS feeds and is maintained by a large open-source community.

1. Start RSSHub locally or on a small VPS using `docker-compose.rsshub.yml`:
   ```bash
   docker compose -f bridges/docker-compose.rsshub.yml up -d
   ```
2. Set `RSSHUB_ACCESS_KEY` and expose `127.0.0.1:1200` over HTTPS (e.g. Cloudflare Tunnel, Caddy, or Tailscale Funnel) so your Notes Worker can poll it privately.
3. In **Space → Settings → Feed sources → RSS / RSSHub URL**, paste any RSSHub route (append `?key=<ACCESS_KEY>&format=json` for auth + fastest parsing):
   - Instagram user: `https://your-rsshub.example/instagram/user/<username>?format=json`
   - Threads user: `https://your-rsshub.example/threads/<username>?format=json`
   - X / Twitter user: `https://your-rsshub.example/twitter/user/<username>?format=json`
   - YouTube channel (native, no RSSHub needed): `https://www.youtube.com/feeds/videos.xml?channel_id=<id>`
   - Reddit subreddit (native): `https://www.reddit.com/r/<subreddit>/.rss`
   - Bluesky profile (native): `https://bsky.app/profile/<handle>/rss`

> **Tip:** To avoid manually refreshing Instagram/X/Facebook cookies in `.env`, pair RSSHub with [easychen/CookieCloud](https://github.com/easychen/CookieCloud).

---

## Option 2 — Push Bridge for Logged-In Home Feeds (`instagrapi` / `twikit` / Custom)

If you want your **actual Following / Home feed** (including private friends' posts), create a **Push bridge token** inside **Space → Settings → Feed sources → Push bridge token** and run one of the lightweight local bridge scripts below on your Mac/Linux machine (e.g. every 30 minutes via `cron` or `launchd`).

### Instagram Home Feed (`instagram_home_bridge.py`)
Uses [subzeroid/instagrapi](https://github.com/subzeroid/instagrapi) to pull your Instagram timeline and push new posts (with captions and carousel photos) to your Instagram Space:

```bash
pip install instagrapi requests
export NOTES_PUSH_URL="https://your-notes-app.example/api/feeds/push"
export NOTES_FEED_TOKEN="<paste token from Space Settings>"
export IG_SESSION_FILE="$HOME/.config/notes-bridges/ig-session.json"
python3 bridges/instagram_home_bridge.py
```

### X / Twitter Following Timeline (`x_home_bridge.py`)
Uses [d60/twikit](https://github.com/d60/twikit) with your browser cookies (`auth_token`, `ct0`) to pull your chronological X Following feed:

```bash
pip install twikit requests
export NOTES_PUSH_URL="https://your-notes-app.example/api/feeds/push"
export NOTES_FEED_TOKEN="<paste token from Space Settings>"
export X_COOKIES_FILE="$HOME/.config/notes-bridges/x-cookies.json"
python3 bridges/x_home_bridge.py
```

### Real-Time Taiwan PTT BBS (`ptt_bbs_bridge.py`)
For zero-lag Taiwan PTT boards (`Stock`, `Gossiping`, `Lifeismoney`, `NBA`/`Baseball` `[LIVE]` threads) where `www.ptt.cc` lags behind BBS, run `ptt_bbs_bridge.py` with [PyPtt](https://github.com/PyPtt/PyPtt) using your PTT account:

```bash
pip install PyPtt requests
export NOTES_PUSH_URL="https://your-notes-app.example/api/feeds/push"
export NOTES_FEED_TOKEN="<paste token from Space -> Settings -> Feed sources -> Push bridge token>"
export PTT_ID="your_ptt_id"
export PTT_PASSWORD="your_ptt_password"
export PTT_BOARDS="Stock,Soft_Job,Lifeismoney"
# Optional board filters:
export PTT_MIN_PUSH="10"
export PTT_TAGS="情報,標的,新聞"
export PTT_KEYWORDS=""
export PTT_POLL_INTERVAL="45"

# One-shot (cron) or continuous real-time watcher:
python3 bridges/ptt_bbs_bridge.py --watch
```

- Uses the exact canonical `externalId` (`ptt:<Board>:M.<ts>.A.<HEX>`) so it deduplicates seamlessly with zero-login `www.ptt.cc` subscriptions.
- Re-pushes live push score & fresh `pttComments` snapshots as active threads heat up — Web, Android, and Apple automatically display a **`BBS 即時`** badge when serving real-time BBS comments ahead of `www.ptt.cc`.

---

## Push API Contract (`POST /api/feeds/push`)

Any custom script, browser extension, or n8n/Shortcuts workflow can push posts directly into a Space:

```http
POST /api/feeds/push
Authorization: Bearer <feed_token>
Content-Type: application/json

{
  "items": [
    {
      "externalId": "ig-351234567890",
      "platform": "instagram",
      "author": "@natgeo",
      "title": "",
      "text": "Golden hour in Patagonia",
      "url": "https://www.instagram.com/p/ABC123/",
      "publishedAt": 1765843200000,
      "images": ["https://cdn.example.com/photo1.jpg"]
    }
  ]
}
```

- Up to **40 items** per request (max 256 KB body).
- Posts are automatically **deduplicated** by `externalId` per Space, so re-pushing the same timeline is always safe and idempotent.
