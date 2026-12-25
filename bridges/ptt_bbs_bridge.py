#!/usr/bin/env python3
"""
Real-time Taiwan PTT BBS -> Notes Space Push Bridge (powered by PyPtt over wss://ws.ptt.cc/bbs).

Connects directly to PTT BBS with your PTT account to stream new posts, live push counts,
and fresh 推/噓/→ comment snapshots straight into your Space via POST /api/feeds/push —
eliminating www.ptt.cc indexing lag (ideal for Stock, Gossiping, Lifeismoney, NBA/Baseball [LIVE]).

Setup:
  pip install PyPtt requests
  export NOTES_PUSH_URL="https://your-notes-app.example/api/feeds/push"
  export NOTES_FEED_TOKEN="<token from Space -> Settings -> Feed sources -> Push bridge token>"
  export PTT_ID="your_ptt_id"
  export PTT_PASSWORD="your_ptt_password"
  export PTT_BOARDS="Stock,Soft_Job,Lifeismoney"
  # Optional filters:
  # export PTT_MIN_PUSH="10"
  # export PTT_TAGS="情報,標的,新聞"
  # export PTT_KEYWORDS="台積電,特價"
  # export PTT_AUTHORS=""
  # export PTT_SKIP_ANNOUNCEMENTS="1"
  # export PTT_POLL_INTERVAL="45"

  # One-shot sync (great for cron):
  python3 bridges/ptt_bbs_bridge.py --once

  # Continuous real-time watcher (re-pushes live push score & 推文 updates as threads heat up):
  python3 bridges/ptt_bbs_bridge.py --watch
"""

from __future__ import annotations

import argparse
import inspect
import json
import os
import re
import signal
import sys
import time
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlparse

import requests

AID_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_"
AID_MAP = {ch: idx for idx, ch in enumerate(AID_ALPHABET)}
BOARD_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")
ARTICLE_URL_RE = re.compile(
    r"^https?://(?:www\.)?ptt\.cc/bbs/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})/([MG]\.\d{9,12}\.A\.[A-Za-z0-9]{1,8})\.html$",
    re.IGNORECASE,
)
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
ORIGIN_SIG_RE = re.compile(r"(?:^|\n)--\s*\n\s*※ 發信站:")
SERIES_PREFIX_RE = re.compile(r"^(?:Re:\s*|Fw:\s*|\[Fw\]\s*)", re.IGNORECASE)
TITLE_TAG_RE = re.compile(r"^\[([^\[\]]{1,16})\]")
ANNOUNCEMENT_RE = re.compile(r"^(?:Re:\s*|Fw:\s*)*\[(?:公告|版務)\]", re.IGNORECASE)
URL_RE = re.compile(r"https?://[^\s<>\"'\]）」。，、]+", re.IGNORECASE)
IMAGE_URL_RE = re.compile(r"^https://[^\s<>\"']+\.(?:jpe?g|png|webp|gif|avif)(?:[?#][^\s<>\"']*)?$", re.IGNORECASE)
IMGUR_PAGE_RE = re.compile(r"^https?://(?:m\.)?imgur\.com/([A-Za-z0-9]{5,12})(?:[?#].*)?$", re.IGNORECASE)
IMGUR_RESERVED_PATHS = frozenset(
    {
        "gallery",
        "album",
        "upload",
        "signin",
        "signup",
        "login",
        "logout",
        "register",
        "search",
        "account",
        "about",
        "privacy",
        "terms",
        "rules",
        "new",
        "hot",
        "top",
        "user",
        "users",
        "topic",
        "topics",
        "random",
        "score",
        "emerald",
        "memegen",
        "apps",
        "blog",
        "jobs",
        "press",
        "help",
    }
)
MEEE_PAGE_RE = re.compile(r"^https?://(?:www\.)?meee\.com\.tw/([A-Za-z0-9]{6,14})(?:[?#].*)?$", re.IGNORECASE)
LOCALHOST_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})

TAIPEI_TZ = timezone(timedelta(hours=8))
MAX_BATCH_ITEMS = 20
MAX_BATCH_BYTES = 440 * 1024
MAX_COMMENTS_PER_ITEM = 300
MAX_SEEN_STATE = 2000


def aid_to_filename(aid: str) -> str | None:
    """Converts a PTT AID (e.g. '#1c2D3e4F' or '1c2D3e4F') into canonical 'M.<ts>.A.<HEX>' filename."""
    clean = aid.strip().lstrip("#")
    if len(clean) != 8:
        return None
    val = 0
    for ch in clean[:6]:
        if ch not in AID_MAP:
            return None
        val = (val << 6) | AID_MAP[ch]
    kind_bits = (val >> 32) & 0xF
    if kind_bits == 0:
        kind = "M"
    elif kind_bits == 1:
        kind = "G"
    else:
        return None
    ts = val & 0xFFFFFFFF
    if ts < 700_000_000:
        return None
    rand = 0
    for ch in clean[6:8]:
        if ch not in AID_MAP:
            return None
        rand = (rand << 6) | AID_MAP[ch]
    return f"{kind}.{ts}.A.{rand:03X}"


def format_push_label(net_score: int) -> str:
    if net_score >= 100:
        return "爆"
    if net_score > 0:
        return str(net_score)
    if net_score <= -100:
        return "XX"
    if net_score <= -10:
        return f"X{min(9, abs(net_score) // 10)}"
    return ""


def parse_push_score(raw: Any) -> int:
    if isinstance(raw, (int, float)):
        return int(raw)
    s = str(raw or "").strip()
    if not s:
        return 0
    if s == "爆":
        return 100
    if s == "XX":
        return -100
    m = re.match(r"^X([1-9])$", s, re.IGNORECASE)
    if m:
        return -int(m.group(1)) * 10
    if s.lstrip("-").isdigit():
        return int(s)
    return 0


def extract_author_id(author: str) -> str:
    clean = (author or "").strip()
    if not clean:
        return ""
    m = re.match(r"^([A-Za-z0-9_]+)", clean)
    return m.group(1) if m else clean.split()[0]


def extract_title_tag(title: str) -> str | None:
    rest = (title or "").strip()
    for _ in range(6):
        m = SERIES_PREFIX_RE.match(rest)
        if not m:
            break
        rest = rest[m.end() :].lstrip()
    tm = TITLE_TAG_RE.match(rest)
    return tm.group(1).strip() if tm else None


def normalize_filter_list(raw: str, *, strip_brackets: bool = False, author_id: bool = False) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for piece in re.split(r"[,，\n]+", raw or ""):
        clean = re.sub(r"\s+", " ", piece).strip()
        if strip_brackets:
            clean = clean.strip("[]").strip()
        if author_id:
            clean = extract_author_id(clean.lstrip("@"))
        if not clean:
            continue
        low = clean.lower()
        if low in seen:
            continue
        seen.add(low)
        out.append(clean)
    return out


def matches_filters(
    *,
    title: str,
    author: str,
    push_score: int,
    min_push: int = 0,
    skip_announcements: bool = True,
    title_tags: list[str] | None = None,
    keywords: list[str] | None = None,
    authors: list[str] | None = None,
) -> bool:
    if skip_announcements and ANNOUNCEMENT_RE.match(title or ""):
        return False
    if push_score < min_push:
        return False
    if title_tags:
        tag = (extract_title_tag(title) or "").lower()
        if not tag or all(tag != t.lower() for t in title_tags):
            return False
    if keywords:
        low_title = (title or "").lower()
        if not any(kw.lower() in low_title for kw in keywords):
            return False
    if authors:
        aid = extract_author_id(author).lower()
        if not aid or all(aid != a.lower() for a in authors):
            return False
    return True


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


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError:
        return default


def _is_connection_error(exc: BaseException) -> bool:
    if isinstance(exc, (ConnectionError, TimeoutError, BrokenPipeError, EOFError)):
        return True
    name = type(exc).__name__.lower()
    return any(
        tok in name
        for tok in (
            "connection",
            "disconnect",
            "timeout",
            "socket",
            "websocket",
            "login",
            "unregistered",
            "wrongidpassword",
            "session",
            "kick",
            "connecterror",
        )
    )


def normalize_image_url(raw: str) -> str | None:
    trimmed = raw.strip().rstrip(".,;:!?)】」")
    imgur = IMGUR_PAGE_RE.match(trimmed)
    if imgur:
        slug = imgur.group(1)
        if slug.lower() in IMGUR_RESERVED_PATHS:
            return None
        return f"https://i.imgur.com/{slug}.jpg"
    meee = MEEE_PAGE_RE.match(trimmed)
    if meee:
        return f"https://i.meee.com.tw/{meee.group(1)}.jpg"
    if IMAGE_URL_RE.match(trimmed):
        return trimmed
    return None


def clean_bbs_body(raw_content: str) -> tuple[str, list[str]]:
    text = ANSI_RE.sub("", raw_content or "").replace("\r\n", "\n").replace("\r", "\n")
    sigs = list(ORIGIN_SIG_RE.finditer(text))
    if sigs:
        text = text[: sigs[-1].start()]

    images: list[str] = []
    seen_img: set[str] = set()
    for m in URL_RE.finditer(text):
        img = normalize_image_url(m.group(0))
        if img and img not in seen_img:
            seen_img.add(img)
            images.append(img)
            if len(images) >= 6:
                break

    lines = []
    for line in text.split("\n"):
        if line.startswith(": ") or line == ":":
            lines.append("> " + line[1:].lstrip())
        else:
            lines.append(line)
    markdown = re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()[:8000]
    return markdown, images


EN_MONTHS = {
    "jan": 1,
    "feb": 2,
    "mar": 3,
    "apr": 4,
    "may": 5,
    "jun": 6,
    "jul": 7,
    "aug": 8,
    "sep": 9,
    "oct": 10,
    "nov": 11,
    "dec": 12,
}
PTT_HEADER_DATE_RE = re.compile(
    r"^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$"
)


def parse_ptt_date_ms(raw_date: Any, fallback_ts_sec: int | None = None) -> int:
    if isinstance(raw_date, (int, float)) and raw_date > 700_000_000:
        return int(raw_date * 1000) if raw_date < 1e12 else int(raw_date)
    s = re.sub(r"\s+", " ", str(raw_date or "")).strip()
    if s:
        # Locale-independent parse for standard PTT header date: "Wed Dec 16 11:30:13 2026"
        m = PTT_HEADER_DATE_RE.match(s)
        if m:
            month = EN_MONTHS.get(m.group(1).lower())
            if month:
                try:
                    dt = datetime(
                        int(m.group(6)),
                        month,
                        int(m.group(2)),
                        int(m.group(3)),
                        int(m.group(4)),
                        int(m.group(5)),
                        tzinfo=TAIPEI_TZ,
                    )
                    return int(dt.timestamp() * 1000)
                except ValueError:
                    pass
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"):
            try:
                dt = datetime.strptime(s, fmt).replace(tzinfo=TAIPEI_TZ)
                return int(dt.timestamp() * 1000)
            except ValueError:
                continue
    if fallback_ts_sec and fallback_ts_sec > 700_000_000:
        return fallback_ts_sec * 1000
    return int(time.time() * 1000)


def _field(obj: Any, *names: str, default: Any = None) -> Any:
    for name in names:
        if isinstance(obj, dict) and name in obj:
            v = obj[name]
            if v is not None:
                return v
        elif hasattr(obj, name):
            v = getattr(obj, name)
            if v is not None:
                return v
    return default


def normalize_push_tag(raw_type: Any) -> str:
    s = str(raw_type or "").strip()
    if s in ("1", "推") or "PUSH" in s.upper():
        return "推"
    if s in ("2", "噓") or "BOO" in s.upper():
        return "噓"
    return "→"


def normalize_comments(raw_pushes: Any) -> tuple[list[dict[str, str]], int, int, int]:
    comments: list[dict[str, str]] = []
    push_count = 0
    boo_count = 0
    arrow_count = 0
    if not isinstance(raw_pushes, (list, tuple)):
        return comments, 0, 0, 0

    for entry in raw_pushes:
        user_id = str(_field(entry, "author", "push_author", "userId", default="") or "").strip()[:40]
        if not user_id:
            continue
        tag = normalize_push_tag(_field(entry, "type", "push_type", "tag", default="→"))
        content = ANSI_RE.sub("", str(_field(entry, "content", "push_content", default="") or "")).strip()[:300]
        push_time = str(_field(entry, "time", "push_time", default="") or "").strip()[:32]
        if tag == "推":
            push_count += 1
        elif tag == "噓":
            boo_count += 1
        else:
            arrow_count += 1
        comments.append({"tag": tag, "userId": user_id, "content": content, "time": push_time})

    if len(comments) > MAX_COMMENTS_PER_ITEM:
        comments = comments[-MAX_COMMENTS_PER_ITEM:]
    return comments, push_count, boo_count, arrow_count


def build_push_item(board: str, post_info: Any) -> dict[str, Any] | None:
    """Converts a PyPtt post_info object/dict into a notes-app POST /api/feeds/push item."""
    title = re.sub(r"\s+", " ", str(_field(post_info, "title", "post_title", default="") or "")).strip()[:240]
    author = re.sub(r"\s+", " ", str(_field(post_info, "author", "post_author", default="") or "")).strip()[:120]
    raw_url = str(_field(post_info, "url", "web_url", default="") or "").strip()
    aid = str(_field(post_info, "aid", "post_aid", default="") or "").strip()

    article_id: str | None = None
    canonical_url = ""
    if raw_url:
        m = ARTICLE_URL_RE.match(raw_url)
        if m:
            board = m.group(1)
            article_id = m.group(2)
            canonical_url = f"https://www.ptt.cc/bbs/{board}/{article_id}.html"
    if not article_id and aid:
        fn = aid_to_filename(aid)
        if fn:
            article_id = fn
            canonical_url = f"https://www.ptt.cc/bbs/{board}/{article_id}.html"
    if not article_id:
        return None

    ts_match = re.match(r"^[MG]\.(\d{9,12})\.A\.", article_id)
    fallback_ts = int(ts_match.group(1)) if ts_match else None
    published_at = parse_ptt_date_ms(_field(post_info, "date", "post_date", default=""), fallback_ts)

    markdown, images = clean_bbs_body(str(_field(post_info, "content", "post_content", default="") or ""))
    comments, push_count, boo_count, arrow_count = normalize_comments(
        _field(post_info, "push_list", "comments", default=[])
    )
    if comments:
        net_score = push_count - boo_count
        push_label = format_push_label(net_score)
        comment_count = push_count + boo_count + arrow_count
    else:
        net_score = parse_push_score(_field(post_info, "push_number", "push_count", default=0))
        push_label = format_push_label(net_score)
        comment_count = 0

    item: dict[str, Any] = {
        "externalId": f"ptt:{board}:{article_id}",
        "platform": "ptt",
        "pttBoard": board,
        "author": author,
        "title": title,
        "markdown": markdown,
        "url": canonical_url,
        "publishedAt": published_at,
        "images": images,
        "pttPushScore": net_score,
        "pttPushLabel": push_label,
        "pttCommentCount": comment_count,
    }
    if comments:
        item["pttComments"] = comments
        item["pttPushCount"] = push_count
        item["pttBooCount"] = boo_count
        item["pttArrowCount"] = arrow_count
    return item


def batch_push_items(items: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Splits items into batches satisfying MAX_BATCH_ITEMS and MAX_BATCH_BYTES (exact UTF-8 wire size)."""
    batches: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cur_bytes = 24
    for item in items:
        encoded_len = len(json.dumps(item, ensure_ascii=False).encode("utf-8")) + 2
        if encoded_len > MAX_BATCH_BYTES and "pttComments" in item:
            trimmed = dict(item)
            trimmed["pttComments"] = item["pttComments"][-60:]
            item = trimmed
            encoded_len = len(json.dumps(item, ensure_ascii=False).encode("utf-8")) + 2
        if cur and (len(cur) >= MAX_BATCH_ITEMS or cur_bytes + encoded_len > MAX_BATCH_BYTES):
            batches.append(cur)
            cur = []
            cur_bytes = 24
        cur.append(item)
        cur_bytes += encoded_len
    if cur:
        batches.append(cur)
    return batches


def post_batches(
    push_url: str,
    token: str,
    candidates: list[tuple[dict[str, Any], tuple[int, int]]],
    seen_state: OrderedDict[str, tuple[int, int]] | None = None,
) -> tuple[int, int, int]:
    """Posts batches as raw UTF-8 JSON (matching batch_push_items byte budget) and commits seen_state only after 2xx."""
    imported_total = 0
    updated_total = 0
    skipped_total = 0
    sig_by_ext = {item["externalId"]: sig for item, sig in candidates}
    items = [item for item, _ in candidates]
    for batch in batch_push_items(items):
        payload_bytes = json.dumps({"items": batch}, ensure_ascii=False).encode("utf-8")
        res = requests.post(
            push_url,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json; charset=utf-8",
            },
            data=payload_bytes,
            timeout=25,
        )
        res.raise_for_status()
        body = res.json()
        imported_total += int(body.get("imported", 0))
        updated_total += int(body.get("updated", 0))
        skipped_total += int(body.get("skipped", 0))
        rejected = set(body.get("rejectedExternalIds") or [])
        if seen_state is not None:
            for pushed in batch:
                ext_id = pushed["externalId"]
                if ext_id in rejected:
                    continue
                sig = sig_by_ext.get(ext_id)
                if sig is not None:
                    seen_state[ext_id] = sig
                    seen_state.move_to_end(ext_id)
                    while len(seen_state) > MAX_SEEN_STATE:
                        seen_state.popitem(last=False)
    return imported_total, updated_total, skipped_total


def _is_deleted_post(post: Any, pyptt_mod: Any | None = None) -> bool:
    """Checks both PyPtt 1.x (`post_status != PostStatus.EXISTS`) and 0.9.x (`delete_status`)."""
    post_status = _field(post, "post_status")
    if post_status is not None:
        exists_val = getattr(getattr(pyptt_mod, "PostStatus", None), "EXISTS", None)
        if exists_val is not None:
            return post_status != exists_val
        s = str(post_status).upper()
        if "DELETE" in s:
            return True
    del_status = _field(post, "delete_status", default=0)
    if isinstance(del_status, bool):
        return del_status
    if isinstance(del_status, int):
        return del_status != 0
    s_del = str(del_status or "").upper()
    return bool(s_del and "NOT_DELETED" not in s_del and s_del != "0")


def _login_pyptt(ptt_id: str, ptt_password: str, kick_other: bool) -> Any:
    try:
        import PyPtt  # type: ignore
    except ImportError as exc:
        raise SystemExit("PyPtt is not installed. Run: pip install PyPtt requests") from exc

    # Compatible with PyPtt 1.x (`PyPtt.API()`) and 0.9.x (`PyPtt.PTT.API()`).
    ptt_ns = getattr(PyPtt, "PTT", None)
    api_cls = getattr(PyPtt, "API", None) or getattr(ptt_ns, "API", None)
    if api_cls is None:
        raise SystemExit("Unsupported PyPtt version: could not locate API class.")

    log_level = (
        getattr(getattr(PyPtt, "LogLevel", None), "SILENT", None)
        or getattr(getattr(getattr(ptt_ns, "log", None), "level", None), "SILENT", None)
    )
    api = api_cls(log_level=log_level) if log_level is not None else api_cls()
    login_params = set(inspect.signature(api.login).parameters)
    if "kick_other_session" in login_params:
        api.login(ptt_id, ptt_password, kick_other_session=kick_other)
    elif "kick_other_login" in login_params:
        api.login(ptt_id, ptt_password, kick_other_login=kick_other)
    else:
        api.login(ptt_id, ptt_password)
    return api


def _get_newest_index(api: Any, board: str) -> int:
    import PyPtt  # type: ignore

    ptt_ns = getattr(PyPtt, "PTT", None)
    index_type = (
        getattr(getattr(PyPtt, "NewIndex", None), "BOARD", None)
        or getattr(getattr(getattr(ptt_ns, "data_type", None), "NewIndex", None), "BOARD", None)
        or getattr(getattr(ptt_ns, "NewIndex", None), "BOARD", None)
    )
    if index_type is not None:
        return int(api.get_newest_index(index_type, board=board))
    return int(api.get_newest_index(board=board))


def _fetch_post_compat(api: Any, board: str, idx: int) -> Any:
    params = set(inspect.signature(api.get_post).parameters)
    if "index" in params:
        return api.get_post(board, index=idx)
    if "post_index" in params:
        return api.get_post(board, post_index=idx)
    return api.get_post(board, idx)


def _redact_secrets(text: str, *secrets: str) -> str:
    out = text
    for s in secrets:
        if s:
            out = out.replace(s, "[REDACTED]")
    return out


def sync_board_once(
    api: Any,
    board: str,
    *,
    recent_count: int,
    min_push: int,
    skip_announcements: bool,
    title_tags: list[str],
    keywords: list[str],
    authors: list[str],
    seen_state: OrderedDict[str, tuple[int, int]],
    watch_hot_refresh: bool,
) -> list[tuple[dict[str, Any], tuple[int, int]]]:
    import PyPtt  # type: ignore

    newest = _get_newest_index(api, board)
    if newest <= 0:
        return []
    start_idx = max(1, newest - recent_count + 1)
    to_push: list[tuple[dict[str, Any], tuple[int, int]]] = []

    for idx in range(start_idx, newest + 1):
        try:
            post = _fetch_post_compat(api, board, idx)
        except Exception as exc:
            # Propagate connection/session failures so main() reconnects; isolate per-post errors so remaining posts proceed.
            if _is_connection_error(exc):
                raise
            name = type(exc).__name__
            if not any(tok in name for tok in ("Deleted", "NoSuchPost", "PostNotFound")):
                print(f"[{board}] Skipping post #{idx} due to {name}: {exc}", file=sys.stderr, flush=True)
            continue
        if not post:
            continue
        if _is_deleted_post(post, PyPtt):
            continue
        item = build_push_item(board, post)
        if not item:
            continue
        if not matches_filters(
            title=item["title"],
            author=item["author"],
            push_score=int(item["pttPushScore"]),
            min_push=min_push,
            skip_announcements=skip_announcements,
            title_tags=title_tags,
            keywords=keywords,
            authors=authors,
        ):
            continue

        ext_id = item["externalId"]
        sig = (int(item["pttPushScore"]), int(item["pttCommentCount"]))
        prev = seen_state.get(ext_id)
        if prev is not None:
            if not watch_hot_refresh:
                continue
            # Require a meaningful delta (>= 5 pushes or comments) before re-pushing an already-synced post.
            if abs(sig[0] - prev[0]) < 5 and abs(sig[1] - prev[1]) < 5:
                continue
        to_push.append((item, sig))
    return to_push


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Real-time Taiwan PTT BBS -> Notes Space bridge")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Run a single sync pass and exit (default)")
    mode.add_argument("--watch", action="store_true", help="Continuously poll PTT BBS for instant posts & live 推文")
    parser.add_argument("--boards", default=os.environ.get("PTT_BOARDS", ""), help="Comma-separated board names")
    parser.add_argument("--interval", type=int, default=_env_int("PTT_POLL_INTERVAL", 180), help="Watch poll interval in seconds (min 60)")
    parser.add_argument("--recent", type=int, default=_env_int("PTT_SYNC_RECENT", 15), help="Newest posts to scan per board")
    parser.add_argument("--min-push", type=int, default=_env_int("PTT_MIN_PUSH", 0), help="Minimum push score")
    parser.add_argument("--tags", default=os.environ.get("PTT_TAGS", ""), help="Comma-separated title tags (e.g. 情報,標的)")
    parser.add_argument("--keywords", default=os.environ.get("PTT_KEYWORDS", ""), help="Comma-separated title keywords")
    parser.add_argument("--authors", default=os.environ.get("PTT_AUTHORS", ""), help="Comma-separated PTT author IDs")
    args = parser.parse_args(argv)

    push_url = os.environ.get("NOTES_PUSH_URL", "").strip()
    token = os.environ.get("NOTES_FEED_TOKEN", "").strip()
    ptt_id = os.environ.get("PTT_ID", "").strip()
    ptt_password = os.environ.get("PTT_PASSWORD", "").strip()
    if not push_url or not token:
        print("Set NOTES_PUSH_URL and NOTES_FEED_TOKEN.", file=sys.stderr)
        return 1
    try:
        push_url = validate_push_url(push_url)
    except ValueError as exc:
        print(f"[ptt-bridge] {exc}", file=sys.stderr)
        return 1
    if not ptt_id or not ptt_password:
        print("Set PTT_ID and PTT_PASSWORD for your PTT BBS account.", file=sys.stderr)
        return 1

    boards = [b for b in normalize_filter_list(args.boards) if BOARD_NAME_RE.match(b)]
    if not boards:
        print("Specify at least one valid PTT board via --boards or PTT_BOARDS (e.g. Stock,Soft_Job).", file=sys.stderr)
        return 1

    poll_interval = max(60, args.interval)
    recent_count = max(1, min(50, args.recent))
    min_push = max(0, min(100, args.min_push))
    skip_announcements = os.environ.get("PTT_SKIP_ANNOUNCEMENTS", "1").strip() != "0"
    kick_other = os.environ.get("PTT_KICK_OTHER", "0").strip() == "1"
    watch_hot_refresh = os.environ.get("PTT_WATCH_HOT_REFRESH", "1").strip() != "0"
    title_tags = normalize_filter_list(args.tags, strip_brackets=True)
    keywords = normalize_filter_list(args.keywords)
    authors = normalize_filter_list(args.authors, author_id=True)

    stop_flag = False

    def handle_stop(_sig: int, _frame: Any) -> None:
        nonlocal stop_flag
        stop_flag = True

    signal.signal(signal.SIGINT, handle_stop)
    signal.signal(signal.SIGTERM, handle_stop)

    seen_state: OrderedDict[str, tuple[int, int]] = OrderedDict()
    api: Any = None
    backoff = 10
    push_backoff = 0

    try:
        while not stop_flag:
            try:
                if api is None:
                    print(f"[ptt-bridge] Logging in to PTT BBS as {ptt_id}…", flush=True)
                    api = _login_pyptt(ptt_id, ptt_password, kick_other=kick_other)
                    backoff = 10
                    print(f"[ptt-bridge] Connected. Watching boards: {', '.join(boards)}", flush=True)

                had_board_error = False
                rate_limited = False
                for board in boards:
                    if stop_flag:
                        break
                    try:
                        candidates = sync_board_once(
                            api,
                            board,
                            recent_count=recent_count,
                            min_push=min_push,
                            skip_announcements=skip_announcements,
                            title_tags=title_tags,
                            keywords=keywords,
                            authors=authors,
                            seen_state=seen_state,
                            watch_hot_refresh=watch_hot_refresh,
                        )
                        if candidates:
                            imp, upd, skp = post_batches(push_url, token, candidates, seen_state)
                            push_backoff = 0
                            print(f"[{board}] pushed {len(candidates)} -> imported={imp}, updated={upd}, skipped={skp}", flush=True)
                    except requests.RequestException as exc:
                        had_board_error = True
                        status = getattr(getattr(exc, "response", None), "status_code", None)
                        safe_msg = _redact_secrets(str(exc), ptt_password, token)
                        print(f"[{board}] Push error: {type(exc).__name__}: {safe_msg}", file=sys.stderr, flush=True)
                        if not args.watch:
                            return 1
                        push_backoff = min(max(60, push_backoff * 2) if push_backoff else 60, 900)
                        if status in (429, 500, 502, 503, 504):
                            rate_limited = True
                            break
                    except Exception as exc:
                        if _is_connection_error(exc):
                            raise
                        had_board_error = True
                        safe_msg = _redact_secrets(str(exc), ptt_password, token)
                        print(f"[{board}] Board error (skipping): {type(exc).__name__}: {safe_msg}", file=sys.stderr, flush=True)

                if not args.watch:
                    return 1 if had_board_error else 0

                wait_seconds = max(poll_interval, push_backoff) if (rate_limited or push_backoff > 0) else poll_interval
                for _ in range(wait_seconds):
                    if stop_flag:
                        break
                    time.sleep(1)
            except Exception as exc:
                safe_msg = _redact_secrets(str(exc), ptt_password, token)
                print(f"[ptt-bridge] Error: {type(exc).__name__}: {safe_msg}", file=sys.stderr, flush=True)
                if api is not None:
                    try:
                        api.logout()
                    except Exception:
                        pass
                    api = None
                if not args.watch:
                    return 1
                print(f"[ptt-bridge] Reconnecting in {backoff}s…", file=sys.stderr, flush=True)
                for _ in range(backoff):
                    if stop_flag:
                        break
                    time.sleep(1)
                backoff = min(300, backoff * 2)
    finally:
        if api is not None:
            try:
                api.logout()
                print("[ptt-bridge] Logged out cleanly from PTT BBS.", flush=True)
            except Exception:
                pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
