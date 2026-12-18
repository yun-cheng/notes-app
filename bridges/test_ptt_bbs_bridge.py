import unittest

from ptt_bbs_bridge import (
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


if __name__ == "__main__":
    unittest.main()
