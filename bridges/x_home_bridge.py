#!/usr/bin/env python3
"""
Local X (Twitter) Following Timeline -> Notes Space Push Bridge (powered by d60/twikit).

Pulls your chronological X Following feed using exported browser cookies and pushes new posts
to a Feed-Linked Space via POST /api/feeds/push (automatically deduplicated server-side).

Setup:
  pip install twikit requests
  # Save your browser cookies JSON (e.g. {"auth_token": "...", "ct0": "..."}) to X_COOKIES_FILE (chmod 600).
  export NOTES_PUSH_URL="https://your-notes-app.example/api/feeds/push"
  export NOTES_FEED_TOKEN="<token from Space -> Settings -> Feed sources>"
  export X_COOKIES_FILE="$HOME/.config/notes-bridges/x-cookies.json"
  python3 bridges/x_home_bridge.py
"""

import asyncio
import os
import sys
from pathlib import Path
from typing import Any

import requests
from twikit import Client

MAX_BATCH = 40


def media_url_of(media: Any) -> str | None:
    if isinstance(media, dict):
        url = media.get("media_url_https") or media.get("media_url")
    else:
        url = getattr(media, "media_url_https", None) or getattr(media, "media_url", None)
    return url if isinstance(url, str) and url.startswith("https://") else None


async def fetch_following_tweets(cookies_path: Path, count: int = 30) -> list[dict[str, Any]]:
    if not cookies_path.exists():
        raise SystemExit(f"Cookies file not found: {cookies_path}")
    client = Client("en-US")
    client.load_cookies(str(cookies_path))
    tweets = await client.get_latest_timeline(count=count)

    items: list[dict[str, Any]] = []
    for t in tweets:
        tid = str(getattr(t, "id", "") or "").strip()
        if not tid:
            continue
        user = getattr(t, "user", None)
        screen_name = getattr(user, "screen_name", "") if user else ""
        text = (getattr(t, "full_text", None) or getattr(t, "text", "") or "").strip()

        dt = getattr(t, "created_at_datetime", None)
        if dt is not None and hasattr(dt, "timestamp"):
            published_at: int | str | None = int(dt.timestamp() * 1000)
        else:
            raw_created = getattr(t, "created_at", None)
            published_at = str(raw_created) if raw_created else None

        images: list[str] = []
        for media in getattr(t, "media", None) or []:
            url = media_url_of(media)
            if url:
                images.append(url)
            if len(images) >= 6:
                break
        items.append(
            {
                "externalId": f"x:{tid}",
                "platform": "x",
                "author": f"@{screen_name}" if screen_name else "",
                "text": text,
                "url": f"https://x.com/{screen_name}/status/{tid}" if screen_name else f"https://x.com/i/status/{tid}",
                "publishedAt": published_at,
                "images": images,
            }
        )
    return items


def main() -> int:
    push_url = os.environ.get("NOTES_PUSH_URL", "").strip()
    token = os.environ.get("NOTES_FEED_TOKEN", "").strip()
    if not push_url or not token:
        print("Set NOTES_PUSH_URL and NOTES_FEED_TOKEN.", file=sys.stderr)
        return 1

    cookies_path = Path(
        os.environ.get("X_COOKIES_FILE", str(Path.home() / ".config/notes-bridges/x-cookies.json"))
    )
    items = asyncio.run(fetch_following_tweets(cookies_path))
    if not items:
        print("No tweets found.")
        return 0

    total_imported = 0
    total_skipped = 0
    for i in range(0, len(items), MAX_BATCH):
        chunk = items[i : i + MAX_BATCH]
        res = requests.post(
            push_url,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            json={"items": chunk},
            timeout=20,
        )
        res.raise_for_status()
        data = res.json()
        total_imported += int(data.get("imported", 0))
        total_skipped += int(data.get("skipped", 0))

    print(f"Pushed X timeline: imported={total_imported}, skipped={total_skipped}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
