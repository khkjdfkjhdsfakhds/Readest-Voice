"""HTTP seam tests for multi-engine local TTS hub routes."""

from __future__ import annotations

import json
import logging
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from helpers import FakeMiniMaxServer, FakeMLXModel, http_request, make_test_wav_bytes


class TestMultiEngineVoiceCatalogs(unittest.TestCase):
    def setUp(self) -> None:
        from server import create_server

        self.tmp = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmp.name)
        self.voices_dir = self.base_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        (self.voices_dir / "voxcpm2_girl_sweet.wav").write_bytes(make_test_wav_bytes(0.25, 48000, 440.0))
        (self.voices_dir / "voxcpm2_girl_sweet.txt").write_text("你好，欢迎收听。", encoding="utf-8")

        self.loaded_models: list[str] = []
        self.models_by_engine: dict[str, FakeMLXModel] = {}

        def fake_loader(engine: str, _model_id: str) -> FakeMLXModel:
            self.loaded_models.append(engine)
            sr = 48000 if engine == "voxcpm2" else 24000
            model = FakeMLXModel(engine=engine, sample_rate=sr)
            self.models_by_engine[engine] = model
            return model

        self.server, self.manager = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.base_dir / "credentials.json",
            koodo_db_path=self.base_dir / "missing-plugins.db",
            model_loader=fake_loader,
            idle_unload_seconds=60.0,
        )
        port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{port}"
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.manager.stop()
        self.thread.join(timeout=2.0)
        self.tmp.cleanup()

    def test_synthesis_logs_never_include_user_text_with_debug_enabled(self) -> None:
        canary = "!?!!???!"
        with patch.dict("os.environ", {"HUB_DEBUG_TEXT_LOGS": "1"}), self.assertLogs("koodo-mlx-tts", logging.DEBUG) as logs:
            status, _, _ = http_request(self.base_url, "POST", "/engines/qwen3/v1/audio/speech",
                                         {"model": "qwen3", "voice": "Serena", "input": canary, "response_format": "wav"})
            self.assertEqual(status, 200)
        self.assertFalse(any(canary in line for line in logs.output), "Spoken text leaked to the hub log")

    def test_synthesis_error_does_not_log_the_provider_exception(self) -> None:
        canary = "PRIVATE_SYNTHESIS_EXCEPTION_CANARY"
        with patch.object(self.manager, "synthesize_canonical", side_effect=RuntimeError(canary)):
            with self.assertLogs("koodo-mlx-tts", logging.DEBUG) as logs:
                status, _, body = http_request(self.base_url, "POST", "/engines/qwen3/v1/audio/speech",
                                               {"model": "qwen3", "voice": "Serena", "input": "公开测试。"})
        self.assertEqual(status, 500)
        self.assertNotIn(canary.encode(), body)
        self.assertFalse(any(canary in line for line in logs.output), "Synthesis exception leaked to the hub log")

    def test_voxcpm2_voices_route_returns_chinese_label_gender_lang_and_sha256_version(self) -> None:
        status, _, raw = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        self.assertEqual(status, 200)
        payload = json.loads(raw.decode("utf-8"))
        self.assertEqual(payload["engine"], "voxcpm2")
        self.assertEqual(len(payload["voices"]), 1)
        voice = payload["voices"][0]
        self.assertEqual(voice["id"], "voxcpm2_girl_sweet")
        self.assertEqual(voice["name"], "清甜少女音")
        self.assertEqual(voice["lang"], "zh-CN")
        self.assertEqual(voice["gender"], "female")
        self.assertRegex(voice["version"], r"^[0-9a-f]{64}$")

    def test_qwen3_voices_route_exposes_all_five_chinese_voices(self) -> None:
        status, _, raw = http_request(self.base_url, "GET", "/engines/qwen3/v1/audio/voices")
        self.assertEqual(status, 200)
        payload = json.loads(raw.decode("utf-8"))
        self.assertEqual(payload["engine"], "qwen3")
        voices = payload["voices"]
        self.assertEqual([v["id"] for v in voices], ["Serena", "Vivian", "Dylan", "Uncle_Fu", "Eric"])
        by_id = {v["id"]: v for v in voices}
        self.assertEqual(by_id["Serena"]["gender"], "female")
        self.assertEqual(by_id["Vivian"]["gender"], "female")
        self.assertEqual(by_id["Dylan"]["gender"], "male")
        self.assertEqual(by_id["Uncle_Fu"]["gender"], "male")
        self.assertEqual(by_id["Eric"]["gender"], "male")
        for v in voices:
            self.assertEqual(v["lang"], "zh-CN")
            self.assertTrue(v["version"])
            self.assertRegex(v["name"], r"[\u4e00-\u9fff]")

    def test_health_and_unload_routes_respond_cleanly(self) -> None:
        status, _, raw = http_request(self.base_url, "GET", "/health")
        self.assertEqual(status, 200)
        health = json.loads(raw.decode("utf-8"))
        self.assertTrue(health["ok"])
        self.assertIsNone(health["loaded_engine"])
        self.assertIn("voxcpm2_girl_sweet", health["voices"]["voxcpm2"])

        status, _, raw = http_request(self.base_url, "POST", "/unload", {})
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(raw.decode("utf-8"))["ok"])

    def test_unknown_voice_on_local_canonical_routes_returns_404_unknown_voice(self) -> None:
        cases = [
            ("/engines/voxcpm2/v1/audio/speech", {"model": "voxcpm2", "voice": "nonexistent_voice", "input": "你好世界"}),
            ("/engines/voxcpm2/v1/audio/speech", {"model": "voxcpm2", "voice": "alloy", "input": "你好世界"}),
            ("/engines/voxcpm2/v1/audio/speech", {"model": "voxcpm2", "voice": "", "input": "你好世界"}),
            ("/engines/voxcpm2/v1/audio/speech", {"model": "voxcpm2", "voice": "missing_even_for_punct", "input": "---"}),
            ("/engines/qwen3/v1/audio/speech", {"model": "qwen3", "voice": "alloy", "input": "你好世界"}),
            ("/engines/qwen3/v1/audio/speech", {"model": "qwen3", "voice": "voxcpm2_girl_sweet", "input": "你好世界"}),
            ("/engines/qwen3/v1/audio/speech", {"model": "qwen3", "voice": "", "input": "你好世界"}),
        ]
        for path, body in cases:
            with self.subTest(path=path, voice=body["voice"]):
                status, _, raw = http_request(self.base_url, "POST", path, body)
                self.assertEqual(status, 404, f"Expected 404 for {path} voice={body['voice']!r}, got {status}: {raw!r}")
                payload = json.loads(raw.decode("utf-8"))
                self.assertEqual(payload["error"]["code"], "unknown_voice")
        self.assertEqual(self.loaded_models, [], "Unknown voice must never wake MLX model")

    def test_voxcpm2_and_qwen3_canonical_speech_synthesize_and_cache(self) -> None:
        # VoxCPM2 synthesis (WAV) + cache hit
        s1, h1, b1 = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "春风拂面而来。", "response_format": "wav"},
        )
        self.assertEqual(s1, 200)
        self.assertTrue(b1.startswith(b"RIFF"))
        self.assertEqual(h1["X-TTS-Engine"], "voxcpm2")
        self.assertEqual(h1["X-TTS-Voice"], "voxcpm2_girl_sweet")
        self.assertEqual(h1["X-TTS-Cache"], "MISS")
        self.assertEqual(len(self.models_by_engine["voxcpm2"].calls), 1)

        s2, h2, b2 = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "春风拂面而来。", "response_format": "wav"},
        )
        self.assertEqual(s2, 200)
        self.assertEqual(b2, b1)
        self.assertEqual(h2["X-TTS-Cache"], "HIT")
        self.assertEqual(len(self.models_by_engine["voxcpm2"].calls), 1)

        # Qwen3 synthesis (MP3 default)
        s3, h3, b3 = http_request(
            self.base_url,
            "POST",
            "/engines/qwen3/v1/audio/speech",
            {"model": "qwen3", "voice": "Serena", "input": "夜色温柔而安静。"},
        )
        self.assertEqual(s3, 200)
        self.assertEqual(h3["Content-Type"], "audio/mpeg")
        self.assertGreater(len(b3), 100)
        self.assertEqual(h3["X-TTS-Engine"], "qwen3")
        self.assertEqual(h3["X-TTS-Voice"], "Serena")

    def test_voxcpm2_dynamic_add_replace_and_delete_updates_version_and_invalidates_cache(self) -> None:
        # 1. Initial version & synthesis
        _, _, raw0 = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        v0 = json.loads(raw0.decode("utf-8"))["voices"][0]["version"]

        s1, h1, _ = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "测试缓存失效。", "response_format": "wav"},
        )
        self.assertEqual(s1, 200)
        self.assertEqual(h1["X-TTS-Voice-Version"], v0)
        self.assertEqual(len(self.models_by_engine["voxcpm2"].calls), 1)

        # 2. Replace .wav content -> version changes and cache misses
        (self.voices_dir / "voxcpm2_girl_sweet.wav").write_bytes(make_test_wav_bytes(0.3, 48000, 660.0))
        _, _, raw1 = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        v1 = json.loads(raw1.decode("utf-8"))["voices"][0]["version"]
        self.assertNotEqual(v1, v0)

        s2, h2, _ = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "测试缓存失效。", "response_format": "wav"},
        )
        self.assertEqual(s2, 200)
        self.assertEqual(h2["X-TTS-Cache"], "MISS")
        self.assertEqual(h2["X-TTS-Voice-Version"], v1)
        self.assertEqual(len(self.models_by_engine["voxcpm2"].calls), 2)

        # 3. Modify .txt reference text -> version changes again and cache misses
        (self.voices_dir / "voxcpm2_girl_sweet.txt").write_text("全新的参考文本内容。", encoding="utf-8")
        _, _, raw2 = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        v2 = json.loads(raw2.decode("utf-8"))["voices"][0]["version"]
        self.assertNotEqual(v2, v1)

        s3, h3, _ = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "测试缓存失效。", "response_format": "wav"},
        )
        self.assertEqual(s3, 200)
        self.assertEqual(h3["X-TTS-Cache"], "MISS")
        self.assertEqual(h3["X-TTS-Voice-Version"], v2)
        self.assertEqual(self.models_by_engine["voxcpm2"].calls[-1]["ref_text"], "全新的参考文本内容。")

        # 3b. Delete optional .txt -> version changes again and synthesizes with ref_text=None
        (self.voices_dir / "voxcpm2_girl_sweet.txt").unlink()
        _, _, raw2b = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        v2b = json.loads(raw2b.decode("utf-8"))["voices"][0]["version"]
        self.assertNotEqual(v2b, v2)
        s3b, h3b, _ = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "测试缓存失效。", "response_format": "wav"},
        )
        self.assertEqual(s3b, 200)
        self.assertEqual(h3b["X-TTS-Cache"], "MISS")
        self.assertIsNone(self.models_by_engine["voxcpm2"].calls[-1]["ref_text"])

        # 4. Add a new .wav voice -> immediately visible & synthesizable
        (self.voices_dir / "温柔女主播.wav").write_bytes(make_test_wav_bytes(0.25, 48000, 520.0))
        _, _, raw3 = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        voices3 = {v["id"]: v for v in json.loads(raw3.decode("utf-8"))["voices"]}
        self.assertIn("温柔女主播", voices3)
        self.assertEqual(voices3["温柔女主播"]["name"], "温柔女主播")
        self.assertEqual(voices3["温柔女主播"]["gender"], "female")

        s4, _, _ = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "温柔女主播", "input": "你好。", "response_format": "wav"},
        )
        self.assertEqual(s4, 200)

        # 5. Delete the newly added .wav -> disappears and speech strictly returns 404 unknown_voice
        (self.voices_dir / "温柔女主播.wav").unlink()
        _, _, raw4 = http_request(self.base_url, "GET", "/engines/voxcpm2/v1/audio/voices")
        voice_ids4 = [v["id"] for v in json.loads(raw4.decode("utf-8"))["voices"]]
        self.assertNotIn("温柔女主播", voice_ids4)

        s5, _, raw5 = http_request(
            self.base_url,
            "POST",
            "/engines/voxcpm2/v1/audio/speech",
            {"model": "voxcpm2", "voice": "温柔女主播", "input": "你好。", "response_format": "wav"},
        )
        self.assertEqual(s5, 404)
        self.assertEqual(json.loads(raw5.decode("utf-8"))["error"]["code"], "unknown_voice")


class TestMiniMaxCredentialsAndCatalog(unittest.TestCase):
    def setUp(self) -> None:
        from server import create_server

        self.tmp = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmp.name)
        self.voices_dir = self.base_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        self.creds_path = self.base_dir / "credentials.json"
        self.koodo_db_path = self.base_dir / "plugins.db"

        self.stub = FakeMiniMaxServer(expected_api_key="test-minimax-key")
        self.stub.start()

        self.server, self.manager = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=lambda eng, _mid: FakeMLXModel(engine=eng, sample_rate=24000),
            idle_unload_seconds=60.0,
            minimax_timeout_s=2.0,
        )
        port = self.server.server_address[1]
        self.base_url = f"http://127.0.0.1:{port}"
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.manager.stop()
        self.thread.join(timeout=2.0)
        self.stub.stop()
        self.tmp.cleanup()

    def _write_koodo_db(self, api_key: str, base_url: str) -> None:
        conn = sqlite3.connect(str(self.koodo_db_path))
        try:
            conn.execute("CREATE TABLE IF NOT EXISTS plugins (key TEXT PRIMARY KEY, config TEXT)")
            cfg = json.dumps({"apiKey": api_key, "baseUrl": base_url})
            conn.execute(
                "INSERT OR REPLACE INTO plugins (key, config) VALUES (?, ?)",
                ("minimax-28-tts-voice-plugin", cfg),
            )
            conn.commit()
        finally:
            conn.close()

    def test_missing_credentials_returns_actionable_503(self) -> None:
        s1, _, r1 = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices")
        self.assertEqual(s1, 503)
        p1 = json.loads(r1.decode("utf-8"))
        self.assertEqual(p1["error"]["code"], "minimax_credentials_missing")
        self.assertIn("credentials.json", p1["error"]["message"])

        s2, _, r2 = http_request(
            self.base_url,
            "POST",
            "/engines/minimax-turbo/v1/audio/speech",
            {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "你好。"},
        )
        self.assertEqual(s2, 503)
        self.assertEqual(json.loads(r2.decode("utf-8"))["error"]["code"], "minimax_credentials_missing")

    def test_credentials_json_loads_live_chinese_catalog_with_distinct_turbo_and_hd_versions(self) -> None:
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )
        s_turbo, _, r_turbo = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices")
        self.assertEqual(s_turbo, 200)
        p_turbo = json.loads(r_turbo.decode("utf-8"))
        self.assertEqual(p_turbo["engine"], "minimax-turbo")
        self.assertEqual(p_turbo["model"], "speech-2.8-turbo")

        voices = p_turbo["voices"]
        ids = [v["id"] for v in voices]
        # Filtered to Mandarin + Cantonese only (excludes English & Japanese)
        self.assertIn("Chinese (Mandarin)_Wise_Women", ids)
        self.assertIn("Cantonese_ProfessionalHost（F)", ids)
        self.assertIn("Cantonese_ProfessionalHost（M)", ids)
        self.assertNotIn("English_Trustworthy_Man", ids)
        self.assertNotIn("Japanese_GentleButler", ids)
        self.assertEqual(ids[0], "Chinese (Mandarin)_Wise_Women")

        by_id = {v["id"]: v for v in voices}
        self.assertEqual(by_id["Chinese (Mandarin)_Wise_Women"]["lang"], "zh-CN")
        self.assertEqual(by_id["Chinese (Mandarin)_Wise_Women"]["gender"], "female")
        self.assertEqual(by_id["Chinese (Mandarin)_Warm_Bestie"]["gender"], "female")
        self.assertEqual(by_id["Chinese (Mandarin)_Kind-hearted_Elder"]["gender"], "female")
        self.assertEqual(by_id["Chinese (Mandarin)_Gentleman"]["gender"], "male")
        self.assertEqual(by_id["Cantonese_ProfessionalHost（F)"]["lang"], "zh-HK")
        self.assertEqual(by_id["Cantonese_ProfessionalHost（F)"]["gender"], "female")
        self.assertEqual(by_id["Cantonese_ProfessionalHost（M)"]["lang"], "zh-HK")
        self.assertEqual(by_id["Cantonese_ProfessionalHost（M)"]["gender"], "male")
        for v in voices:
            self.assertIn(v["lang"], ("zh-CN", "zh-HK"))
            self.assertRegex(v["name"], r"[\u4e00-\u9fff]")

        # HD catalog shares underlying fetch cache but exposes distinct model & version scope
        s_hd, _, r_hd = http_request(self.base_url, "GET", "/engines/minimax-hd/v1/audio/voices")
        self.assertEqual(s_hd, 200)
        p_hd = json.loads(r_hd.decode("utf-8"))
        self.assertEqual(p_hd["model"], "speech-2.8-hd")
        self.assertNotEqual(p_turbo["voices"][0]["version"], p_hd["voices"][0]["version"])
        self.assertEqual(len(self.stub.voice_requests), 1)

        # Explicit ?refresh=1 forces a live refresh
        s_ref, _, _ = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices?refresh=1")
        self.assertEqual(s_ref, 200)
        self.assertEqual(len(self.stub.voice_requests), 2)

    def test_falls_back_to_koodo_plugins_db_and_prefers_credentials_json_when_present(self) -> None:
        self._write_koodo_db(api_key="test-minimax-key", base_url=self.stub.base_url)
        s1, _, r1 = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices")
        self.assertEqual(s1, 200)
        self.assertGreaterEqual(len(json.loads(r1.decode("utf-8"))["voices"]), 5)

        # Now write credentials.json with an invalid key -> credentials.json must take priority over plugins.db
        self.creds_path.write_text(
            json.dumps({"apiKey": "override-wrong-key", "baseUrl": self.stub.base_url}),
            encoding="utf-8",
        )
        s2, _, r2 = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices?refresh=1")
        self.assertEqual(s2, 401)
        self.assertEqual(json.loads(r2.decode("utf-8"))["error"]["code"], "minimax_credentials_invalid")

    def test_expired_credentials_returns_401_without_leaking_api_key(self) -> None:
        secret_key = "fake-expired-token-never-leak-9999"
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": secret_key, "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )
        s1, _, r1 = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices")
        self.assertEqual(s1, 401)
        self.assertNotIn(secret_key, r1.decode("utf-8"))
        self.assertEqual(json.loads(r1.decode("utf-8"))["error"]["code"], "minimax_credentials_invalid")

        # Also verify HTTP 200 with MiniMax base_resp status_code=1004 maps to HTTP 401
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )
        self.stub.voices_base_resp = {"status_code": 1004, "status_msg": "token expired"}
        s2, _, r2 = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices?refresh=1")
        self.assertEqual(s2, 401)
        self.assertEqual(json.loads(r2.decode("utf-8"))["error"]["code"], "minimax_credentials_invalid")

        # Also verify mid-session expiration during /audio/speech returns 401 without leaking key
        self.stub.voices_base_resp = None
        s_ok, _, _ = http_request(self.base_url, "GET", "/engines/minimax-turbo/v1/audio/voices?refresh=1")
        self.assertEqual(s_ok, 200)
        self.stub.speech_base_resp = {"status_code": 2049, "status_msg": "invalid api key"}
        try:
            s3, _, r3 = http_request(
                self.base_url,
                "POST",
                "/engines/minimax-turbo/v1/audio/speech",
                {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "过期密钥测试。"},
            )
            self.assertEqual(s3, 401)
            self.assertEqual(json.loads(r3.decode("utf-8"))["error"]["code"], "minimax_credentials_invalid")
            self.assertNotIn("test-minimax-key", r3.decode("utf-8"))
        finally:
            self.stub.speech_base_resp = None

    def test_minimax_unknown_voice_returns_404_without_calling_t2a_v2(self) -> None:
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )
        for route in ("/engines/minimax-turbo/v1/audio/speech", "/engines/minimax-hd/v1/audio/speech"):
            for bad_voice in ("unknown_mm_voice", "alloy", "English_Trustworthy_Man", ""):
                with self.subTest(route=route, voice=bad_voice):
                    s, _, raw = http_request(
                        self.base_url,
                        "POST",
                        route,
                        {"model": "speech-2.8-turbo", "voice": bad_voice, "input": "你好世界。"},
                    )
                    self.assertEqual(s, 404)
                    self.assertEqual(json.loads(raw.decode("utf-8"))["error"]["code"], "unknown_voice")
        self.assertEqual(len(self.stub.speech_requests), 0)

    def test_minimax_turbo_and_hd_use_distinct_models_and_cache_scopes(self) -> None:
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )
        # Synthesize on Turbo
        s1, h1, b1 = http_request(
            self.base_url,
            "POST",
            "/engines/minimax-turbo/v1/audio/speech",
            {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "月光洒满窗台。"},
        )
        self.assertEqual(s1, 200)
        self.assertEqual(h1["X-TTS-Model"], "speech-2.8-turbo")
        self.assertEqual(h1["X-TTS-Cache"], "MISS")
        self.assertEqual(len(self.stub.speech_requests), 1)
        self.assertEqual(self.stub.speech_requests[0]["body"]["model"], "speech-2.8-turbo")

        # Replay on Turbo -> cache HIT, 0 additional upstream requests
        s2, h2, b2 = http_request(
            self.base_url,
            "POST",
            "/engines/minimax-turbo/v1/audio/speech",
            {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "月光洒满窗台。"},
        )
        self.assertEqual(s2, 200)
        self.assertEqual(b2, b1)
        self.assertEqual(h2["X-TTS-Cache"], "HIT")
        self.assertEqual(len(self.stub.speech_requests), 1)

        # Same text + voice on HD -> MUST miss Turbo cache and enforce speech-2.8-hd even if body passes turbo
        s3, h3, b3 = http_request(
            self.base_url,
            "POST",
            "/engines/minimax-hd/v1/audio/speech",
            {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "月光洒满窗台。"},
        )
        self.assertEqual(s3, 200)
        self.assertEqual(h3["X-TTS-Model"], "speech-2.8-hd")
        self.assertEqual(h3["X-TTS-Cache"], "MISS")
        self.assertNotEqual(b3, b1)
        self.assertEqual(len(self.stub.speech_requests), 2)
        self.assertEqual(self.stub.speech_requests[1]["body"]["model"], "speech-2.8-hd")

        # Cantonese voice ID with fullwidth paren synthesizes cleanly without HTTP header encoding crash
        s4, _, _ = http_request(
            self.base_url,
            "POST",
            "/engines/minimax-turbo/v1/audio/speech",
            {"model": "speech-2.8-turbo", "voice": "Cantonese_ProfessionalHost（F)", "input": "你好呀。"},
        )
        self.assertEqual(s4, 200)

    def test_minimax_ambiguous_timeout_dispatches_exactly_one_upstream_call_with_zero_retries(self) -> None:
        from server import create_server

        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )
        # Spin up a hub with tight timeout (0.2s) against slow upstream (0.7s)
        timeout_server, timeout_mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=lambda eng, _mid: FakeMLXModel(engine=eng, sample_rate=24000),
            idle_unload_seconds=60.0,
            minimax_timeout_s=0.2,
        )
        url = f"http://127.0.0.1:{timeout_server.server_address[1]}"
        t = threading.Thread(target=timeout_server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            # Prime catalog first while stub is fast
            sv, _, _ = http_request(url, "GET", "/engines/minimax-turbo/v1/audio/voices")
            self.assertEqual(sv, 200)

            self.stub.speech_delay_s = 0.7
            self.stub.speech_requests.clear()

            status, _, raw = http_request(
                url,
                "POST",
                "/engines/minimax-turbo/v1/audio/speech",
                {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "超时不可重试。"},
                timeout=5.0,
            )
            self.assertEqual(status, 504)
            self.assertEqual(json.loads(raw.decode("utf-8"))["error"]["code"], "minimax_upstream_timeout")
            self.assertEqual(
                len(self.stub.speech_requests),
                1,
                f"Expected exactly 1 upstream call on ambiguous timeout, got {len(self.stub.speech_requests)}",
            )

            # Same guarantee on minimax-hd
            self.stub.speech_requests.clear()
            status_hd, _, raw_hd = http_request(
                url,
                "POST",
                "/engines/minimax-hd/v1/audio/speech",
                {"model": "speech-2.8-hd", "voice": "Chinese (Mandarin)_Wise_Women", "input": "高清超时也不可重试。"},
                timeout=5.0,
            )
            self.assertEqual(status_hd, 504)
            self.assertEqual(json.loads(raw_hd.decode("utf-8"))["error"]["code"], "minimax_upstream_timeout")
            self.assertEqual(len(self.stub.speech_requests), 1)
        finally:
            self.stub.speech_delay_s = 0.0
            timeout_server.shutdown()
            timeout_server.server_close()
            timeout_mgr.stop()
            t.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
