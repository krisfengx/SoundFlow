# -*- coding: utf-8 -*-
"""多源歌词检索契约测试：旧字段兼容、token 往返、单源隔离、KRC 解密。"""
from __future__ import annotations

import base64
import io
import json
import ssl
import sys
import types
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

from lyrics import _ssl, lyrics_alignment as align, provider_utaten, search_contract, search_providers as providers
from lyrics.search_contract import (
    Candidate, FetchedLyrics, SearchError, SearchService, decode_candidate, encode_candidate,
)


class _Stub:
    def __init__(self, key, label, candidates=None, fetched=None, error=None):
        self.key, self.label = key, label
        self.candidates, self.fetched, self.error = candidates or [], fetched, error

    def search(self, query, limit, page=1):
        if self.error:
            raise SearchError(self.error)
        return self.candidates

    def fetch(self, candidate):
        return self.fetched or FetchedLyrics("LRC", self.key)


class TokenTests(unittest.TestCase):
    def test_roundtrip(self):
        candidate = Candidate(
            provider="qq", track_id="mid-1", name="歌", artist="甲", album="专辑",
            duration_ms=210000, word_level=True, ref={"mid": "mid-1"},
        )
        restored = decode_candidate(candidate.token)
        self.assertEqual(restored, candidate)

    def test_legacy_numeric_id_maps_to_netease(self):
        restored = decode_candidate("123456")
        self.assertEqual(restored.provider, "netease")
        self.assertEqual(restored.track_id, "123456")

    def test_invalid_token(self):
        for token in ("", "qq", "unknown:!!!!"):
            with self.subTest(token=token), self.assertRaises(SearchError):
                decode_candidate(token)


class ServiceTests(unittest.TestCase):
    def test_worker_shape_legacy_fields_and_source_labels(self):
        # 参考项目按 provider:track 去重，同歌跨来源保留，并优先来源权重。
        service = SearchService([
            _Stub("netease", "网易云", [
                Candidate("netease", "1", "同名", "甲", source_priority=20, provider_position=1),
                Candidate("netease", "2", "同名", "甲", source_priority=20, provider_position=2),
            ]),
            _Stub("qq", "QQ 音乐", [Candidate("qq", "m1", "同名", "甲", ref={"mid": "m1"},
                                            source_priority=40, provider_position=1)]),
            _Stub("lrclib", "LRCLIB", [Candidate("lrclib", "9", "另一首", "乙",
                                                source_priority=10, provider_position=1)]),
        ])
        results = service.search("同名", limit=10)
        self.assertEqual([r["name"] for r in results], ["同名"] * 3 + ["另一首"])
        self.assertEqual([r["source"] for r in results[:3]], ["qq", "netease", "netease"])
        self.assertEqual(results[0]["sourceLabel"], "QQ 音乐")
        self.assertTrue(all(r["hasMore"] is False for r in results))
        self.assertEqual(next(r for r in results if r["source"] == "netease")["songId"], 1)
        for key in ("songId", "name", "artist", "album", "durationMs", "id", "source", "sourceLabel"):
            self.assertIn(key, results[0])

    def test_single_provider_failure_is_isolated(self):
        service = SearchService([
            _Stub("netease", "网易云", error="风控"),
            _Stub("qq", "QQ 音乐", [Candidate("qq", "m1", "歌", "甲")]),
        ])
        self.assertEqual(len(service.search("x")), 1)
        all_bad = SearchService([_Stub("netease", "网易云", error="风控")])
        with self.assertRaises(SearchError):
            all_bad.search("x")

    def test_sources_filter(self):
        service = SearchService([
            _Stub("netease", "网易云", [Candidate("netease", "1", "歌", "甲")]),
            _Stub("qq", "QQ 音乐", [Candidate("qq", "m1", "歌", "乙")]),
        ])
        results = service.search("x", sources=["qq"])
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["source"], "qq")

    def test_fetch_routes_by_token_and_keeps_legacy_result_keys(self):
        q = _Stub("qq", "QQ 音乐", fetched=FetchedLyrics("[00:01.00]词", "qq"))
        netease = _Stub("netease", "网易云", fetched=FetchedLyrics("[00:02.00]词", "netease"))
        service = SearchService([netease, q])
        token = Candidate("qq", "m1", "歌", ref={"mid": "m1"}).token
        got = service.fetch(token, song_name="歌 - 甲")
        self.assertEqual(got["source"], "qq")
        for key in ("lyricsText", "format", "wordLevel", "translationIncluded", "songName"):
            self.assertIn(key, got)
        self.assertEqual(service.fetch("123")["source"], "netease")

    def test_fetch_exposes_full_verbatim_with_intro_lines(self):
        """参考项目按字视图连介绍行也有字级时间戳，不能退回按行文本。"""
        raw = (
            "[00:00.00]晴天 - 周杰伦\n[00:04.25]词：周杰伦\n"
            "[00:29.26]故事的小黄花\n[00:33.50]从前的雨天"
        )
        cleaned = "[00:29.26]故事的小黄花\n[00:33.50]从前的雨天"
        fetched = FetchedLyrics(
            cleaned, "qq", line_lyrics=cleaned,
            verbatim_lyrics=align.build_estimated_verbatim_lrc(cleaned),
        )
        service = SearchService([_Stub("qq", "QQ 音乐", fetched=fetched)])
        token = Candidate(
            "qq", "m1", "晴天", "周杰伦",
            ref={"mid": "m1", "_raw_cleaned_lyrics": raw},
        ).token
        got = service.fetch(token)
        self.assertEqual(got["rawLyricsText"], raw)
        self.assertIn("rawVerbatimLyrics", got)
        verbatim = got["rawVerbatimLyrics"]
        self.assertRegex(verbatim, r"^\[00:00\.00\]<00:00\.00>晴")
        self.assertIn("[00:04.25]<", verbatim)
        self.assertIn("[00:29.26]<", verbatim)


class ProviderTests(unittest.TestCase):
    def test_lrclib_search_and_offline_fetch(self):
        payload = [{
            "id": 7, "trackName": "Name", "artistName": "Artist", "albumName": "Album",
            "duration": 128.5, "syncedLyrics": "[00:01.00]词", "plainLyrics": "词",
        }]
        with patch.object(providers, "http_json", return_value=payload) as mocked:
            candidates = providers.LrclibProvider().search("q", 10)
            self.assertEqual(len(candidates), 1)
            self.assertEqual(candidates[0].duration_ms, 128500)
            result = providers.LrclibProvider().fetch(candidates[0])
            self.assertEqual(mocked.call_count, 1)
        self.assertEqual(result.lyrics_text, "[00:01.00]词")

    def test_netease_weapi_failure_falls_back_to_public_endpoint(self):
        with patch.object(providers, "_netease_weapi", side_effect=SearchError("风控")), \
             patch.object(providers, "http_json", return_value={"lrc": {"lyric": "[00:01.00]词"}}):
            result = providers.NeteaseProvider().fetch(Candidate("netease", "1", "歌"))
        self.assertEqual(result.lyrics_text, "[00:01.00]词")

    def test_qq_search_and_fetch(self):
        search_payload = {"req_0": {"data": {"body": {"song": {"list": [{
            "id": 42, "mid": "abc", "title": "歌", "singer": [{"name": "甲"}],
            "album": {"name": "专辑"}, "interval": 200,
        }]}}}}}
        lyric_payload = {"lyric": base64.b64encode("[00:01.00]词".encode()).decode(), "trans": ""}
        # 参考项目在主接口缺翻译时会再打 GetPlayLyricInfo 备用接口。
        modern_payload = {"req": {"data": {"trans": "[00:01.00]译"}}}
        provider = providers.QqProvider()
        with patch.object(providers, "http_json", side_effect=[
            search_payload, lyric_payload, modern_payload,
        ]):
            candidates = provider.search("q", 10)
            result = provider.fetch(candidates[0])
        self.assertEqual(candidates[0].ref["mid"], "abc")
        self.assertEqual(result.lyrics_text, "[00:01.00]词")
        self.assertEqual(result.translation_lyrics, "[00:01.00]译")

    def test_qq_credit_intro_lines_are_stripped_before_lyrics(self):
        """真实 QQ 晴天返回的制作人员行不得进入歌词正文（验收硬指标）。"""
        intro = "".join(
            f"[{ms // 100 // 60:02}:{ms // 100 % 60:02}.{ms % 100:02}]{text}\n"
            for ms, text in (
                (0, "晴天 - 周杰伦 (Jay Chou)"), (225, "词：周杰伦"), (450, "曲：周杰伦"),
                (675, "编曲：周杰伦"), (900, "制作人：周杰伦"), (1125, "合声：周杰伦"),
                (1350, "合声编写：周杰伦"), (1575, "吉他：蔡科俊Again"),
                (1800, "贝斯：陈任佑"), (2025, "鼓：陈柏州"),
                (2476, "录音工程：杨瑞代"), (2701, "混音工程：杨大纬"),
            )
        )
        lyric = intro + "[00:29.26]故事的小黄花\n[00:33.50]从前的雨天"
        provider = providers.QqProvider()
        candidate = Candidate(
            "qq", "1", "晴天", "周杰伦", ref={"mid": "m1", "id": "1"}
        )
        payload = {"lyric": lyric, "trans": "[00:29.26]translations"}
        with patch.object(providers, "http_json", return_value=payload):
            result = provider.fetch(candidate)
        lines = [line for line in result.lyrics_text.splitlines() if line.strip()]
        self.assertEqual(lines[0], "[00:29.26]故事的小黄花")
        self.assertNotIn("周杰伦", result.lyrics_text)
        self.assertTrue(result.translation_included)

    @staticmethod
    def _krc_content(text: str) -> str:
        encrypted = bytes(
            item ^ providers._KUGOU_KRC_KEY[idx % len(providers._KUGOU_KRC_KEY)]
            for idx, item in enumerate(zlib.compress(text.encode("utf-8")))
        )
        return base64.b64encode(b"krc1" + encrypted).decode()

    def test_krc_decrypt_and_enhanced_lrc(self):
        raw = "[0,2000]<0,1000,0>你<1000,1000,0>好"
        plain = providers._decrypt_krc(base64.b64decode(self._krc_content(raw)))
        self.assertEqual(plain, raw)
        lrc = providers._krc_to_enhanced_lrc(raw)
        self.assertEqual(lrc, "[00:00.00]<00:00.00>你<00:01.00>好")

    def test_kugou_search_uses_http_endpoint(self):
        with patch.object(providers, "http_json", return_value={"data": {"info": []}}) as mocked:
            self.assertEqual(providers.KugouProvider().search("晴天", 3), [])
        self.assertTrue(mocked.call_args.args[0].startswith("http://mobilecdnbj.kugou.com/"))

    def test_kugou_fetch_uses_lyric_search_then_download(self):
        candidate = Candidate(
            "kugou", "111", "歌", "甲", ref={"hash": "h", "album_audio_id": "111", "duration_ms": 2000},
        )
        found = {"candidates": [{"id": "9", "accesskey": "k"}]}
        content = self._krc_content("[0,2000]<0,1000,0>你<1000,1000,0>好")
        downloaded = {"content": content, "contenttype": "0"}
        provider = providers.KugouProvider()
        with patch.object(provider, "_request_lyrics", side_effect=[found, downloaded]):
            result = provider.fetch(candidate)
        self.assertTrue(result.word_level)
        self.assertIn("<00:01.00>好", result.lyrics_text)


class FacadeTests(unittest.TestCase):
    def test_public_api_keeps_old_names(self):
        from lyrics import lyrics_search

        for name in ("SearchError", "search", "fetch_lrc", "yrc_to_lrc", "list_sources"):
            self.assertTrue(hasattr(lyrics_search, name), name)
        self.assertEqual(
            [item["key"] for item in lyrics_search.list_sources()],
            ["qq", "kugou", "netease", "utaten", "lrclib"],
        )


class WorkerContractTests(unittest.TestCase):
    def test_search_action_passes_sources_and_keeps_done_shape(self):
        import worker_lyrics

        results = [{"songId": 1, "id": "netease:x", "name": "歌", "artist": "甲",
                    "album": "", "durationMs": 0, "source": "netease"}]
        batch = {
            "results": results, "overflow_results": [], "next_provider_pages": {},
            "has_more": False, "errors": [], "provider_pages": {"netease": 1}, "limit": 5,
        }
        with patch("lyrics.lyrics_search.search_batch", return_value=batch) as search_mock, \
             patch.object(worker_lyrics, "emit") as emit_mock:
            code = worker_lyrics._aux_search_lyrics(
                {"taskId": "t1", "query": "歌", "limit": 5, "sources": ["netease"],
                 "providerPages": {"netease": 1}}, "t1"
            )
        self.assertEqual(code, 0)
        search_mock.assert_called_once_with(
            "歌", limit=5, sources=["netease"], provider_pages={"netease": 1}
        )
        args = emit_mock.call_args
        self.assertEqual(args.args[0], "task_done")
        self.assertEqual(args.kwargs["task_id"], "t1")
        self.assertEqual(args.args[1]["results"], results)
        self.assertEqual(args.args[1]["overflowResults"], [])
        self.assertEqual(args.args[1]["nextProviderPages"], {})

    def test_fetch_action_prefers_opaque_id(self):
        import worker_lyrics

        info = {"lyricsText": "[00:01.00]词", "format": "lrc", "source": "qq"}
        with patch("lyrics.lyrics_search.fetch_lrc", return_value=info) as fetch_mock, \
             patch.object(worker_lyrics, "emit") as emit_mock:
            code = worker_lyrics._aux_fetch_lyrics(
                {"taskId": "t2", "id": "qq:abc", "songId": 9, "songName": "歌 - 甲"}, "t2"
            )
        self.assertEqual(code, 0)
        fetch_mock.assert_called_once_with("qq:abc", song_name="歌 - 甲")
        self.assertEqual(emit_mock.call_args.args[1]["source"], "qq")


class SslContextTests(unittest.TestCase):
    def test_shared_context_keeps_verification_enabled(self):
        context = _ssl.shared_ssl_context()
        self.assertIsInstance(context, ssl.SSLContext)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)
        self.assertIs(context, _ssl.shared_ssl_context())

    def test_certifi_missing_falls_back_to_system_roots(self):
        with patch.object(_ssl, "_context", None), patch.dict(sys.modules, {"certifi": None}):
            context = _ssl.shared_ssl_context()
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)

    def test_certifi_load_failure_falls_back_to_system_roots(self):
        broken = types.SimpleNamespace(where=lambda: "Z:/missing/cacert.pem")
        with patch.object(_ssl, "_context", None), patch.dict(sys.modules, {"certifi": broken}):
            context = _ssl.shared_ssl_context()
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)

    def test_http_json_passes_shared_context_and_keeps_request_semantics(self):
        with patch("urllib.request.urlopen", return_value=io.BytesIO(b'{"ok": true}')) as mocked:
            data = search_contract.http_json(
                "https://example.test/api", timeout=7, headers={"X-Test": "1"}
            )
        self.assertEqual(data, {"ok": True})
        args, kwargs = mocked.call_args
        self.assertEqual(args[0].full_url, "https://example.test/api")
        self.assertEqual(args[0].get_header("X-test"), "1")
        self.assertEqual(kwargs["timeout"], 7)
        self.assertIs(kwargs["context"], _ssl.shared_ssl_context())


class ReferenceAlignmentTests(unittest.TestCase):
    """参考项目 krok_helper/lyrics.py 行为对齐用例。"""

    def test_candidate_reference_fields_and_frozen_rank(self):
        c = Candidate("qq", "1", "晴天", "周杰伦", "叶惠美", 269000,
                      provider_name="QQ 音乐", source_priority=40, provider_position=1)
        ranked = align.rank_candidate(c, "晴天")
        self.assertEqual(ranked.title_match_tier, 4)
        self.assertGreater(ranked.title_score, 60)
        self.assertGreater(ranked.display_score, 0)
        self.assertEqual(ranked.key, "qq:1")
        self.assertTrue(hasattr(c, "lyrics_loaded") and hasattr(c, "match_source"))
        self.assertEqual(c.title_match_tier, 0)  # frozen：不改变原对象

    def test_source_priority_and_title_tier_sort(self):
        exact = Candidate("lrclib", "1", "晴天", "周杰伦", source_priority=10, provider_position=1)
        partial = Candidate("qq", "2", "晴天 (Live)", "周杰伦", source_priority=40, provider_position=2)
        exact = align.rank_candidate(exact, "晴天")
        partial = align.rank_candidate(partial, "晴天")
        self.assertGreater(exact.title_match_tier, partial.title_match_tier)
        self.assertGreater(align.sort_key(exact), align.sort_key(partial))
        service = SearchService([
            _Stub("lrclib", "LRCLIB", [exact]),
            _Stub("qq", "QQ 音乐", [partial]),
        ])
        self.assertEqual([r["source"] for r in service.search("晴天")], ["lrclib", "qq"])

    def test_query_variants(self):
        self.assertEqual(
            align.build_query_variants("晴天 - 周杰伦"),
            ["晴天 - 周杰伦", "晴天 周杰伦", "晴天", "周杰伦"],
        )

    def test_lrc_sanitize_and_intro_strip(self):
        raw = "[ti:晴天]\n[00:01:30]　你好\n作词：周杰伦\n无时间戳噪声行\n[00:02.45]世界"
        cleaned = align.sanitize_lrc_text(raw)
        self.assertIn("[00:01.30]你好", cleaned)
        self.assertIn("[00:02.45]世界", cleaned)
        self.assertNotIn("[ti:", cleaned)
        self.assertNotIn("无时间戳噪声行", cleaned)
        stripped = align.strip_leading_intro_lines(
            "[tool:utaten-ruby]\n作词：周杰伦\n[00:01.30]歌词",
            title="晴天", artist="周杰伦",
        )
        self.assertTrue(stripped.startswith("[tool:utaten-ruby]"))
        self.assertIn("[00:01.30]歌词", stripped)
        self.assertNotIn("作词", stripped)

    def test_intro_strip_removes_timestamped_credit_lines(self):
        """介绍行常常自带时间戳：必须先剥时间戳再判断，否则整行漏判。"""
        raw = (
            "[00:00.50]作词：周杰伦\n"
            "[00:01.20]作曲：周杰伦\n"
            "[00:02.30]编曲：钟兴民\n"
            "[00:12.00]第一句歌词\n"
            "[00:15.00]第二句歌词"
        )
        stripped = align.strip_leading_intro_lines(raw, title="爱在西元前", artist="周杰伦")
        self.assertEqual(stripped, "[00:12.00]第一句歌词\n[00:15.00]第二句歌词")
        # 只剥开头连续几行；正文中间出现冒号行时保持原样
        body = "[00:12.00]第一句歌词\n[00:15.00]作词：周杰伦"
        self.assertEqual(
            align.strip_leading_intro_lines(body, title="爱在西元前"),
            "[00:12.00]第一句歌词\n[00:15.00]作词：周杰伦",
        )

    def test_estimated_verbatim_lrc_units(self):
        text = "[00:01.00]Hello晴天\n[00:03.00]世界"
        result = align.build_estimated_verbatim_lrc(text)
        self.assertIn("<00:01.00>Hello", result)
        self.assertRegex(result, r"<00:01\.\d{2}>晴<")
        self.assertIn("<00:03.00>世", result)

    def test_qq_placeholders_and_krc_translation(self):
        translated = align.strip_qq_translation_placeholders(
            "[00:01.00]//\n[00:02.00]译文"
        )
        self.assertEqual(translated, "[00:02.00]译文")
        payload = base64.b64encode(json.dumps({
            "content": [{"type": 1, "lyricContent": [["译文"]]}],
        }).encode()).decode()
        raw = f"[language:{payload}]\n[0,2000]<0,1000,0>你"
        line, verbatim, plain, translation = align.convert_krc_text(raw)
        self.assertEqual(line, "[00:00.00]你")
        self.assertIn("<00:00.00>你", verbatim)
        self.assertEqual(translation, "[00:00.00]译文")

    def test_utaten_search_result_parsing_and_local_filter(self):
        page = """
        <table class="table table-searchResult">
          <tr>
            <td class="searchResult__title"><a href="/lyric/abc123/">打上花火</a></td>
            <td class="searchResult__artist"><p><a href="/artist/1/">DAOKO</a></p></td>
            <td class="lyricList__beginning"><a href="/lyric/abc123/">Introduction</a></td>
          </tr>
        </table>
        """
        self.assertTrue(provider_utaten.has_utaten_search_table(page))
        items = provider_utaten.parse_search_results(page)
        self.assertEqual(items[0]["title"], "打上花火")
        self.assertEqual(items[0]["artist"], "DAOKO")
        self.assertTrue(provider_utaten.utaten_title_matches("打上花火", "打上花火"))
        self.assertTrue(provider_utaten.utaten_artist_matches(" DAOKO ", "daoko"))
        self.assertFalse(provider_utaten.utaten_artist_matches("米津玄師", "DAOKO"))

    def test_search_batch_reports_has_more_and_errors(self):
        service = SearchService([
            _Stub("qq", "QQ 音乐", [
                Candidate("qq", str(i), f"歌{i}", "甲", ref={"mid": str(i)})
                for i in range(3)
            ]),
            _Stub("netease", "网易云", error="风控"),
        ])
        batch = service.search_batch("歌", limit=2)
        self.assertEqual(len(batch["results"]), 2)
        self.assertTrue(batch["has_more"])
        self.assertEqual(len(batch["overflow_results"]), 1)
        self.assertEqual(len(batch["errors"]), 1)

    def test_search_batch_uses_reference_provider_pages_and_overflow(self):
        pages = []

        class PagedStub(_Stub):
            def search(self, query, limit, page=1):
                pages.append(page)
                start = (page - 1) * 25
                return [
                    Candidate("qq", str(i), f"歌{i}", "甲", ref={"mid": str(i)})
                    for i in range(start, start + limit)
                ]

        service = SearchService([PagedStub("qq", "QQ 音乐")])
        batch = service.search_batch("歌", limit=25, provider_pages={"qq": 2})
        self.assertEqual(pages, [2])
        self.assertEqual(len(batch["results"]), 25)
        self.assertEqual(batch["next_provider_pages"], {"qq": 3})
        self.assertTrue(batch["has_more"])
        self.assertTrue(all(isinstance(row, dict) for row in batch["overflow_results"]))

    def test_fetched_lyrics_keeps_separate_tracks(self):
        fetched = FetchedLyrics(
            "占位", "kugou", word_level=True,
            line_lyrics="[00:01.00]你好", verbatim_lyrics="[00:01.00]<00:01.00>你<00:01.50>好",
            plain_lyrics="你好", translation_lyrics="[00:01.00]hello",
        )
        worker = fetched.to_worker(song_name="歌")
        self.assertEqual(worker["lyricsText"], fetched.best_text)
        self.assertIn("<00:01.00>你", worker["lyricsText"])
        self.assertEqual(worker["translationLyrics"], "[00:01.00]hello")


if __name__ == "__main__":
    unittest.main()
