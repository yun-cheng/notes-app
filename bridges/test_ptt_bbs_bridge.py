import os
import stat
import sys
import tempfile
import types
import unittest
from collections import OrderedDict
from pathlib import Path

from instagram_home_bridge import (
    extract_feed_items as ig_extract_feed_items,
    save_session as ig_save_session,
    validate_push_url as ig_validate_push_url,
)
from ptt_bbs_bridge import (
    _env_int,
    _is_deleted_post,
    aid_to_filename,
    batch_push_items,
    build_push_item,
    clean_bbs_body,
    extract_title_tag,
    format_push_label,
    matches_filters,
    normalize_comments,
    normalize_image_url,
    parse_ptt_date_ms,
    sync_board_once,
    validate_push_url as ptt_validate_push_url,
)
from x_home_bridge import (
    normalize_tweets as x_normalize_tweets,
    validate_push_url as x_validate_push_url,
)


class PttBbsBridgeTests(unittest.TestCase):
    def test_aid_to_filename_roundtrip(self) -> None:
        # Known PTT AID math: type=0 ('M'), ts=1765880100 (0x69412124), rand=0xCA4
        # Encode manually to verify decoder.
        alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_"
        ts = 1765880100
        rand = 0xCA4
        high = ts  # kind=0 -> M
        chars = []
        v = high
        for _ in range(6):
            chars.append(alphabet[v & 63])
            v >>= 6
        aid = "".join(reversed(chars)) + alphabet[(rand >> 6) & 63] + alphabet[rand & 63]
        self.assertEqual(aid_to_filename(f"#{aid}"), f"M.{ts}.A.CA4")
        self.assertIsNone(aid_to_filename("bad"))

    def test_filters_and_tags(self) -> None:
        self.assertEqual(extract_title_tag("Re: [標的] 2330 台積電"), "標的")
        self.assertEqual(extract_title_tag("Fw: [情報] 特價"), "情報")
        self.assertTrue(
            matches_filters(
                title="Re: [標的] 2330 台積電多",
                author="alice (TW)",
                push_score=40,
                min_push=30,
                title_tags=["標的", "情報"],
                keywords=["台積電"],
                authors=["alice"],
            )
        )
        self.assertFalse(
            matches_filters(
                title="[公告] 板規",
                author="mod",
                push_score=100,
                skip_announcements=True,
            )
        )

    def test_clean_body_images_and_comments(self) -> None:
        body = (
            "\x1b[1;33m快訊\x1b[m https://imgur.com/AbCd123 https://meee.com.tw/XyZ98765\n"
            ": 原本引述\n"
            "--\n"
            "※ 發信站: 批踢踢實業坊(ptt.cc)\n"
        )
        md, imgs = clean_bbs_body(body)
        self.assertIn("快訊", md)
        self.assertIn("> 原本引述", md)
        self.assertNotIn("※ 發信站", md)
        self.assertEqual(imgs, ["https://i.imgur.com/AbCd123.jpg", "https://i.meee.com.tw/XyZ98765.jpg"])
        self.assertIsNone(normalize_image_url("https://imgur.com/a/album99"))
        # Reserved Imgur top-level pages must not be rewritten into broken .jpg image URLs.
        for reserved in ("gallery", "album", "upload", "signin", "search", "register", "account"):
            self.assertIsNone(normalize_image_url(f"https://imgur.com/{reserved}"))

        # Reply quoting an earlier signature must truncate at the LAST origin signature, keeping reply body.
        quoted_reply = (
            ": 原文內容\n"
            "--\n"
            "※ 發信站: 批踢踢實業坊(ptt.cc)\n"
            "\n"
            "這是我真正的回覆內容！\n"
            "--\n"
            "※ 發信站: 批踢踢實業坊(ptt.cc)\n"
        )
        reply_md, _ = clean_bbs_body(quoted_reply)
        self.assertIn("這是我真正的回覆內容！", reply_md)

        comments, p, b, a = normalize_comments(
            [
                {"type": "推", "author": "u1", "content": "讚", "time": "12/16 10:00"},
                {"type": "噓", "author": "u2", "content": "噓", "time": "12/16 10:01"},
                {"type": "→", "author": "u3", "content": "路過", "time": "12/16 10:02"},
            ]
        )
        self.assertEqual((p, b, a), (1, 1, 1))
        self.assertEqual(len(comments), 3)
        self.assertEqual(format_push_label(100), "爆")
        self.assertEqual(format_push_label(-25), "X2")

    def test_build_push_item_and_batching(self) -> None:
        item = build_push_item(
            "Stock",
            {
                "title": "[LIVE] 盤中即時串",
                "author": "liveop (Live)",
                "url": "https://www.ptt.cc/bbs/Stock/M.1765880555.A.1A2.html",
                "date": "Wed Dec 16 09:00:00 2026",
                "content": "開盤了！\n--\n※ 發信站: 批踢踢實業坊(ptt.cc)",
                "push_list": [{"type": "推", "author": "u1", "content": "頭推", "time": "12/16 09:01"}],
            },
        )
        assert item is not None
        self.assertEqual(item["externalId"], "ptt:Stock:M.1765880555.A.1A2")
        self.assertEqual(item["pttBoard"], "Stock")
        self.assertEqual(item["pttPushScore"], 1)
        self.assertEqual(item["pttPushLabel"], "1")
        self.assertEqual(item["pttCommentCount"], 1)
        self.assertEqual(len(item["pttComments"]), 1)

        batches = batch_push_items([item] * 25)
        self.assertEqual([len(b) for b in batches], [20, 5])
        self.assertEqual(item["pttPushCount"], 1)

    def test_deleted_status_and_locale_independent_date(self) -> None:
        class FakePostStatus:
            EXISTS = 0
            DELETED_BY_AUTHOR = 1

        class FakePyPtt:
            PostStatus = FakePostStatus

        self.assertFalse(_is_deleted_post({"post_status": 0}, FakePyPtt))
        self.assertTrue(_is_deleted_post({"post_status": 1}, FakePyPtt))
        self.assertTrue(_is_deleted_post({"delete_status": 1}, None))
        self.assertFalse(_is_deleted_post({"delete_status": 0}, None))

        ms = parse_ptt_date_ms("Wed Dec 16 11:30:13 2026")
        # 2026-12-16 11:30:13 UTC+8 == 2026-12-16 03:30:13 UTC
        self.assertEqual(ms, 1797391813000)

    def test_env_int_and_https_transport_enforcement(self) -> None:
        prev = os.environ.get("PTT_TEST_INT")
        try:
            os.environ["PTT_TEST_INT"] = ""
            self.assertEqual(_env_int("PTT_TEST_INT", 45), 45)
            os.environ["PTT_TEST_INT"] = "   "
            self.assertEqual(_env_int("PTT_TEST_INT", 45), 45)
            os.environ["PTT_TEST_INT"] = "not-a-num"
            self.assertEqual(_env_int("PTT_TEST_INT", 45), 45)
            os.environ["PTT_TEST_INT"] = "60"
            self.assertEqual(_env_int("PTT_TEST_INT", 45), 60)
        finally:
            if prev is None:
                os.environ.pop("PTT_TEST_INT", None)
            else:
                os.environ["PTT_TEST_INT"] = prev

        for validator in (ptt_validate_push_url, ig_validate_push_url, x_validate_push_url):
            self.assertEqual(validator("https://notes.example.com/api/feeds/push"), "https://notes.example.com/api/feeds/push")
            self.assertEqual(validator("http://localhost:5191/api/feeds/push"), "http://localhost:5191/api/feeds/push")
            self.assertEqual(validator("http://127.0.0.1:5191/api/feeds/push"), "http://127.0.0.1:5191/api/feeds/push")
            self.assertEqual(validator("http://[::1]:5191/api/feeds/push"), "http://[::1]:5191/api/feeds/push")
            with self.assertRaises(ValueError):
                validator("http://notes.example.com/api/feeds/push")
            with self.assertRaises(ValueError):
                validator("https://user:pass@notes.example.com/api/feeds/push")

    def test_sync_board_once_isolates_per_post_parse_errors_and_propagates_connection_errors(self) -> None:
        fake_pyptt = types.SimpleNamespace(
            NewIndex=types.SimpleNamespace(BOARD=1),
            PostStatus=types.SimpleNamespace(EXISTS=0),
        )
        prev_mod = sys.modules.get("PyPtt")
        sys.modules["PyPtt"] = fake_pyptt  # type: ignore[assignment]
        try:
            class FakeApi:
                def get_newest_index(self, _t: int, board: str) -> int:
                    return 2

                def get_post(self, board: str, index: int):
                    if index == 1:
                        raise ValueError("malformed post encoding")
                    return {
                        "post_status": 0,
                        "title": "[情報] 好康",
                        "author": "alice",
                        "url": "https://www.ptt.cc/bbs/Stock/M.1765880555.A.1A2.html",
                        "date": "Wed Dec 16 09:00:00 2026",
                        "content": "內文",
                        "push_list": [],
                    }

            res = sync_board_once(
                FakeApi(),
                "Stock",
                recent_count=2,
                min_push=0,
                skip_announcements=True,
                title_tags=[],
                keywords=[],
                authors=[],
                seen_state=OrderedDict(),
                watch_hot_refresh=True,
            )
            self.assertEqual(len(res), 1)
            self.assertEqual(res[0][0]["externalId"], "ptt:Stock:M.1765880555.A.1A2")

            class DisconnectedApi:
                def get_newest_index(self, _t: int, board: str) -> int:
                    return 1

                def get_post(self, board: str, index: int):
                    raise ConnectionResetError("socket closed")

            with self.assertRaises(ConnectionResetError):
                sync_board_once(
                    DisconnectedApi(),
                    "Stock",
                    recent_count=1,
                    min_push=0,
                    skip_announcements=True,
                    title_tags=[],
                    keywords=[],
                    authors=[],
                    seen_state=OrderedDict(),
                    watch_hot_refresh=True,
                )
        finally:
            if prev_mod is None:
                sys.modules.pop("PyPtt", None)
            else:
                sys.modules["PyPtt"] = prev_mod

    def test_instagram_session_permissions_and_item_normalization(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            sess_dir = Path(td) / "nested-ig-dir"
            sess_file = sess_dir / "ig-session.json"

            class FakeIgClient:
                def get_settings(self):
                    return {"uuids": {"phone_id": "abc"}}

            ig_save_session(FakeIgClient(), sess_file)
            self.assertEqual(stat.S_IMODE(sess_dir.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(sess_file.stat().st_mode), 0o600)

        items = ig_extract_feed_items(
            {
                "feed_items": [
                    None,
                    {"media_or_ad": "bad"},
                    {
                        "media_or_ad": {
                            "pk": 123456,
                            "code": "CxAbC987",
                            "user": {"username": "alice"},
                            "caption": {"text": "hello ig"},
                            "taken_at": 1765880555,
                            "image_versions2": {
                                "candidates": [{"url": "http://insecure.example/a.jpg"}]
                            },
                        }
                    },
                    {
                        "media_or_ad": {
                            "pk": 789012,
                            "code": None,
                            "user": None,
                            "caption": None,
                            "taken_at": "invalid",
                            "carousel_media": [
                                None,
                                {"image_versions2": {"candidates": [{"url": "https://cdn.example/photo.jpg"}]}},
                            ],
                        }
                    },
                ]
            }
        )
        self.assertEqual(len(items), 2)
        self.assertEqual(items[0]["externalId"], "ig:CxAbC987")
        self.assertEqual(items[0]["images"], [])  # Non-HTTPS image stripped
        self.assertEqual(items[1]["externalId"], "ig:789012")
        self.assertEqual(items[1]["images"], ["https://cdn.example/photo.jpg"])
        self.assertIsNone(items[1]["publishedAt"])

    def test_x_home_bridge_skips_empty_and_caps_text(self) -> None:
        t_empty = types.SimpleNamespace(id="100", user=None, full_text="   ", media=[])
        t_long = types.SimpleNamespace(
            id="200",
            user=types.SimpleNamespace(screen_name="bob"),
            full_text="A" * 9500,
            created_at_datetime=None,
            created_at="2026-12-16",
            media=[{"media_url_https": "https://pbs.twimg.com/media/1.jpg"}],
        )
        items = x_normalize_tweets([t_empty, t_long])
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["externalId"], "x:200")
        self.assertEqual(len(items[0]["text"]), 8000)


if __name__ == "__main__":
    unittest.main()
