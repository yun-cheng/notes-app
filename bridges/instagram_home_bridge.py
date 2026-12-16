#!/usr/bin/env python3
"""
Local Instagram Home Feed -> Notes Space Push Bridge (powered by subzeroid/instagrapi).

Pulls the latest posts from your logged-in Instagram timeline and pushes them to a
Feed-Linked Space via POST /api/feeds/push (automatically deduplicated server-side).

Setup:
  pip install instagrapi requests
  export NOTES_PUSH_URL="https://your-notes-app.example/api/feeds/push"
  export NOTES_FEED_TOKEN="<token from Space -> Settings -> Feed sources>"
  export IG_SESSION_FILE="$HOME/.config/notes-bridges/ig-session.json"
  # First run only (creates IG_SESSION_FILE with 0600 permissions so subsequent runs reuse your session):
  export IG_USERNAME="your_username"
  export IG_PASSWORD="your_password"
  python3 bridges/instagram_home_bridge.py
"""

import os
import sys
from pathlib import Path
from typing import Any

import requests
from instagrapi import Client
from instagrapi.exceptions import LoginRequired


def save_session(cl: Client, session_path: Path) -> None:
    session_path.parent.mkdir(parents=True, exist_ok=True)
    cl.dump_settings(str(session_path))
    os.chmod(session_path, 0o600)


def fetch_timeline_once(session_path: Path) -> dict[str, Any]:
    cl = Client()
    cl.delay_range = [1, 3]

    if session_path.exists():
        cl.load_settings(str(session_path))
        try:
            feed = cl.get_timeline_feed(reason="pull_to_refresh")
            save_session(cl, session_path)
            return feed
        except LoginRequired:
            pass  # Fall through to fresh login if credentials are provided.

    username = os.environ.get("IG_USERNAME", "").strip()
    password = os.environ.get("IG_PASSWORD", "").strip()
    if not username or not password:
        raise SystemExit(
            f"Session missing or expired at {session_path}. Set IG_USERNAME and IG_PASSWORD to sign in."
        )
    cl.login(username, password)
    feed = cl.get_timeline_feed(reason="cold_start_fetch")
    save_session(cl, session_path)
    return feed


def extract_images(media: dict[str, Any]) -> list[str]:
    urls: list[str] = []
    carousel = media.get("carousel_media") or []
    sources = carousel if carousel else [media]
    for item in sources:
        candidates = (item.get("image_versions2") or {}).get("candidates") or []
        if candidates and isinstance(candidates[0].get("url"), str):
            urls.append(candidates[0]["url"])
        if len(urls) >= 6:
            break
    return urls


def main() -> int:
    push_url = os.environ.get("NOTES_PUSH_URL", "").strip()
    token = os.environ.get("NOTES_FEED_TOKEN", "").strip()
    if not push_url or not token:
        print("Set NOTES_PUSH_URL and NOTES_FEED_TOKEN.", file=sys.stderr)
        return 1

    session_path = Path(
        os.environ.get("IG_SESSION_FILE", str(Path.home() / ".config/notes-bridges/ig-session.json"))
    )
    feed = fetch_timeline_once(session_path)

    items: list[dict[str, Any]] = []
    for entry in feed.get("feed_items", []):
        media = entry.get("media_or_ad")
        if not isinstance(media, dict) or media.get("ad_id") or media.get("injected"):
            continue  # Skip sponsored ads!
        pk = str(media.get("pk") or media.get("id") or "").strip()
        if not pk:
            continue
        user = media.get("user") or {}
        username = user.get("username") or ""
        code = media.get("code") or ""
        caption = ((media.get("caption") or {}).get("text") or "").strip()
        taken_at = int(media.get("taken_at") or 0) * 1000
        images = extract_images(media)
        if not caption and not images:
            continue
        items.append(
            {
                "externalId": f"ig:{pk}",
                "platform": "instagram",
                "author": f"@{username}" if username else "",
                "text": caption,
                "url": f"https://www.instagram.com/p/{code}/" if code else "",
                "publishedAt": taken_at or None,
                "images": images,
            }
        )
        if len(items) >= 30:
            break

    if not items:
        print("No new posts found.")
        return 0

    res = requests.post(
        push_url,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        json={"items": items},
        timeout=20,
    )
    res.raise_for_status()
    print(f"Pushed Instagram feed: {res.json()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
