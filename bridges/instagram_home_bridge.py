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

import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import requests

MAX_TEXT_CHARS = 8000
SHORTCODE_RE = re.compile(r"^[A-Za-z0-9_-]{3,40}$")
LOCALHOST_HOSTS = {"localhost", "127.0.0.1", "::1"}


def validate_push_url(push_url: str) -> str:
    parsed = urlparse((push_url or "").strip())
    host = (parsed.hostname or "").lower()
    if parsed.username or parsed.password:
        raise ValueError("NOTES_PUSH_URL must not contain embedded credentials.")
    if parsed.scheme == "https" and host:
        return push_url.strip()
    if parsed.scheme == "http" and host in LOCALHOST_HOSTS:
        return push_url.strip()
    raise ValueError(
        "NOTES_PUSH_URL must use HTTPS (HTTP is only allowed for localhost, 127.0.0.1, or ::1)."
    )


def save_session(cl: Any, session_path: Path) -> None:
    parent = session_path.parent
    created_parent = not parent.exists()
    parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if created_parent or parent.name == "notes-bridges":
        try:
            os.chmod(parent, 0o700)
        except PermissionError:
            pass
    fd, tmp_name = tempfile.mkstemp(dir=str(parent), prefix=".ig-session-", suffix=".tmp")
    fd_owned = True
    tmp_path = Path(tmp_name)
    try:
        if hasattr(os, "fchmod"):
            os.fchmod(fd, 0o600)
        else:
            os.chmod(tmp_path, 0o600)
        if hasattr(cl, "get_settings") and callable(cl.get_settings):
            settings = cl.get_settings()
            fd_owned = False
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(settings, fh, indent=2)
                fh.flush()
                os.fsync(fh.fileno())
        else:
            fd_owned = False
            os.close(fd)
            cl.dump_settings(str(tmp_path))
            os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, session_path)
        os.chmod(session_path, 0o600)
    except Exception:
        if fd_owned:
            try:
                os.close(fd)
            except OSError:
                pass
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def fetch_timeline_once(session_path: Path) -> dict[str, Any]:
    from instagrapi import Client
    from instagrapi.exceptions import LoginRequired

    cl = Client()
    cl.delay_range = [1, 3]

    if session_path.exists():
        cl.load_settings(str(session_path))
        try:
            feed = cl.get_timeline_feed(reason="pull_to_refresh")
            save_session(cl, session_path)
            return feed if isinstance(feed, dict) else {}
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
    return feed if isinstance(feed, dict) else {}


def extract_images(media: Any) -> list[str]:
    if not isinstance(media, dict):
        return []
    urls: list[str] = []
    seen: set[str] = set()
    carousel = media.get("carousel_media")
    sources = carousel if isinstance(carousel, list) and carousel else [media]
    for item in sources:
        if not isinstance(item, dict):
            continue
        iv2 = item.get("image_versions2")
        if not isinstance(iv2, dict):
            continue
        candidates = iv2.get("candidates")
        if not isinstance(candidates, list) or not candidates:
            continue
        first = candidates[0]
        if not isinstance(first, dict):
            continue
        url = first.get("url")
        if isinstance(url, str) and url.startswith("https://") and url not in seen:
            seen.add(url)
            urls.append(url)
        if len(urls) >= 6:
            break
    return urls


def extract_feed_items(feed: Any) -> list[dict[str, Any]]:
    if not isinstance(feed, dict):
        return []
    raw_items = feed.get("feed_items")
    if not isinstance(raw_items, list):
        return []

    items: list[dict[str, Any]] = []
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        media = entry.get("media_or_ad")
        if not isinstance(media, dict) or media.get("ad_id") or media.get("injected"):
            continue  # Skip sponsored ads!
        pk = str(media.get("pk") or media.get("id") or "").strip()
        raw_code = media.get("code")
        code = raw_code.strip() if isinstance(raw_code, str) and SHORTCODE_RE.match(raw_code.strip()) else ""
        if not code and not pk:
            continue
        user = media.get("user")
        raw_username = user.get("username") if isinstance(user, dict) else ""
        username = raw_username.strip() if isinstance(raw_username, str) else ""
        caption_obj = media.get("caption")
        raw_caption = caption_obj.get("text") if isinstance(caption_obj, dict) else ""
        caption = raw_caption.strip()[:MAX_TEXT_CHARS] if isinstance(raw_caption, str) else ""
        raw_taken_at = media.get("taken_at")
        try:
            taken_at = int(raw_taken_at) * 1000 if raw_taken_at else 0
        except (TypeError, ValueError):
            taken_at = 0
        images = extract_images(media)
        if not caption and not images:
            continue
        external_id = f"ig:{code}" if code else f"ig:{pk}"
        items.append(
            {
                "externalId": external_id,
                "platform": "instagram",
                "author": f"@{username}" if username else "",
                "text": caption,
                "url": f"https://www.instagram.com/p/{code}/" if code else "",
                "publishedAt": taken_at if taken_at > 0 else None,
                "images": images,
            }
        )
        if len(items) >= 30:
            break
    return items


def main() -> int:
    push_url = os.environ.get("NOTES_PUSH_URL", "").strip()
    token = os.environ.get("NOTES_FEED_TOKEN", "").strip()
    if not push_url or not token:
        print("Set NOTES_PUSH_URL and NOTES_FEED_TOKEN.", file=sys.stderr)
        return 1
    try:
        push_url = validate_push_url(push_url)
    except ValueError as exc:
        print(f"[instagram-bridge] {exc}", file=sys.stderr)
        return 1

    session_path = Path(
        os.environ.get("IG_SESSION_FILE", "").strip()
        or str(Path.home() / ".config/notes-bridges/ig-session.json")
    )
    feed = fetch_timeline_once(session_path)
    items = extract_feed_items(feed)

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
