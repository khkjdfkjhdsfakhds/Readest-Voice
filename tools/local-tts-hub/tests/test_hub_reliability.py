"""Reliability seam tests: 4-checkpoint cancellation, 7-char runaway cap, idle auto-unload, model swap."""

from __future__ import annotations

import json
import os
import socket
import tempfile
import threading
import time
import unittest
from unittest import mock
import weakref
from pathlib import Path
from typing import Any

from helpers import (
    FakeMiniMaxServer,
    FakeMLXModel,
    http_request,
    make_test_wav_bytes,
    wav_duration_seconds,
)


def _send_raw_http_post(host: str, port: int, path: str, body: dict[str, Any]) -> socket.socket:
    payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = (
        f"POST {path} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        f"Content-Type: application/json\r\n"
        f"Content-Length: {len(payload)}\r\n"
        f"Connection: close\r\n\r\n"
    ).encode("utf-8") + payload
    sock = socket.create_connection((host, port), timeout=5.0)
    sock.sendall(req)
    return sock


class TestCancellationCheckpoints(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmp.name)
        self.voices_dir = self.base_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        (self.voices_dir / "voxcpm2_girl_sweet.wav").write_bytes(make_test_wav_bytes(0.2, 48000))
        (self.voices_dir / "voxcpm2_girl_sweet.txt").write_text("参考文本。", encoding="utf-8")
        self.creds_path = self.base_dir / "credentials.json"
        self.koodo_db_path = self.base_dir / "missing.db"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_checkpoint_1_before_queue_wait_and_checkpoint_2_after_gpu_lock(self) -> None:
        from server import create_server

        first_started = threading.Event()
        release_first = threading.Event()
        models: dict[str, FakeMLXModel] = {}

        def loader(engine: str, _mid: str) -> FakeMLXModel:
            def on_gen(kwargs: dict[str, Any], idx: int) -> None:
                if idx == 0:
                    first_started.set()
                    release_first.wait(timeout=5.0)

            m = FakeMLXModel(engine=engine, sample_rate=24000, on_generate=on_gen)
            models[engine] = m
            return m

        server, mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=loader,
            idle_unload_seconds=60.0,
        )
        port = server.server_address[1]
        base_url = f"http://127.0.0.1:{port}"
        t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            # Checkpoint 1: pre-disconnected client never acquires lock or loads model
            with self.assertRaises(ConnectionAbortedError):
                mgr.synthesize_canonical(
                    engine_slug="qwen3",
                    text="这条请求在排队前就断开了。",
                    voice="Serena",
                    out_format="wav",
                    cancel_check=lambda: True,
                )
            self.assertEqual(models, {})

            # Checkpoint 2: Request 1 holds GPU lock; Request 2 queues on real TCP socket then disconnects
            req1_result: list[int] = []

            def run_req1() -> None:
                status, _, _ = http_request(
                    base_url,
                    "POST",
                    "/engines/qwen3/v1/audio/speech",
                    {"model": "qwen3", "voice": "Serena", "input": "第一句占用显卡。", "response_format": "wav"},
                )
                req1_result.append(status)

            t1 = threading.Thread(target=run_req1)
            t1.start()
            self.assertTrue(first_started.wait(timeout=3.0))

            # Send Request 2 over raw TCP socket so it blocks waiting for GPU lock, then close socket
            sock2 = _send_raw_http_post(
                "127.0.0.1",
                port,
                "/engines/qwen3/v1/audio/speech",
                {"model": "qwen3", "voice": "Serena", "input": "第二句排队后断开。", "response_format": "wav"},
            )
            time.sleep(0.15)
            sock2.close()
            time.sleep(0.10)

            # Release Request 1 and verify Request 2 was skipped immediately after lock acquisition
            release_first.set()
            t1.join(timeout=5.0)
            time.sleep(0.20)

            self.assertEqual(req1_result, [200])
            self.assertEqual(len(models["qwen3"].calls), 1, "Disconnected queued request must skip GPU generation")
        finally:
            release_first.set()
            server.shutdown()
            server.server_close()
            mgr.stop()
            t.join(timeout=2.0)

    def test_checkpoint_3_disconnect_between_chunks_aborts_remaining_chunks(self) -> None:
        from server import create_server

        for engine_slug, voice_id, sr in (
            ("voxcpm2", "voxcpm2_girl_sweet", 48000),
            ("qwen3", "Serena", 24000),
        ):
            with self.subTest(engine=engine_slug):
                chunk0_started = threading.Event()
                client_closed = threading.Event()
                models: dict[str, FakeMLXModel] = {}

                def loader(eng: str, _mid: str) -> FakeMLXModel:
                    def on_gen(_kwargs: dict[str, Any], idx: int) -> None:
                        if idx == 0:
                            chunk0_started.set()
                            client_closed.wait(timeout=5.0)

                    m = FakeMLXModel(engine=eng, sample_rate=sr, on_generate=on_gen)
                    models[eng] = m
                    return m

                server, mgr = create_server(
                    host="127.0.0.1",
                    port=0,
                    base_dir=self.base_dir,
                    voices_dir=self.voices_dir,
                    credentials_path=self.creds_path,
                    koodo_db_path=self.koodo_db_path,
                    model_loader=loader,
                    idle_unload_seconds=60.0,
                )
                port = server.server_address[1]
                t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
                t.start()
                try:
                    three_chunk_text = "第一段很清晰。\n\n第二段应该被取消。\n\n第三段更不应该生成。"
                    sock = _send_raw_http_post(
                        "127.0.0.1",
                        port,
                        f"/engines/{engine_slug}/v1/audio/speech",
                        {"model": engine_slug, "voice": voice_id, "input": three_chunk_text, "response_format": "wav"},
                    )
                    self.assertTrue(chunk0_started.wait(timeout=3.0))
                    sock.close()
                    time.sleep(0.08)
                    client_closed.set()
                    time.sleep(0.25)

                    self.assertEqual(
                        len(models[engine_slug].calls),
                        1,
                        f"Expected abort after chunk 0 on {engine_slug}, got {len(models[engine_slug].calls)} chunk calls",
                    )
                finally:
                    client_closed.set()
                    server.shutdown()
                    server.server_close()
                    mgr.stop()
                    t.join(timeout=2.0)

    def test_checkpoint_4_disconnect_before_cloud_dispatch_prevents_minimax_call(self) -> None:
        from server import create_server

        catalog_entered = threading.Event()
        release_catalog = threading.Event()

        class SlowCatalogMiniMax(FakeMiniMaxServer):
            pass

        stub = SlowCatalogMiniMax(expected_api_key="test-minimax-key")
        stub.start()

        # Patch stub's get_voice response latency by overriding a minimal delayed proxy server
        # Simpler & cleaner: prime catalog via direct HTTP first, then test BOTH:
        # 1) disconnected before cloud dispatch (pre-aborted cancel_check after catalog primed)
        # 2) real TCP disconnect during slow /v1/get_voice before /v1/t2a_v2 dispatch
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": stub.base_url}}),
            encoding="utf-8",
        )
        server, mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=lambda eng, _mid: FakeMLXModel(engine=eng, sample_rate=24000),
            idle_unload_seconds=60.0,
            minimax_timeout_s=5.0,
        )
        base_url = f"http://127.0.0.1:{server.server_address[1]}"
        t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            # Prime catalog so voice validation hits local cache
            sv, _, _ = http_request(base_url, "GET", "/engines/minimax-turbo/v1/audio/voices")
            self.assertEqual(sv, 200)

            # Flip cancel signal right after initial check (just before cloud dispatch)
            calls = {"n": 0}

            def disconnect_just_before_cloud() -> bool:
                calls["n"] += 1
                # First call is Checkpoint 1 (False); second call is Checkpoint 4 right before /v1/t2a_v2 (True)
                return calls["n"] >= 2

            with self.assertRaises(ConnectionAbortedError):
                mgr.synthesize_canonical(
                    engine_slug="minimax-turbo",
                    text="发送给云端前刚好取消。",
                    voice="Chinese (Mandarin)_Wise_Women",
                    out_format="mp3",
                    cancel_check=disconnect_just_before_cloud,
                )
            self.assertEqual(
                len(stub.speech_requests),
                0,
                "Disconnected client must trigger 0 upstream MiniMax /v1/t2a_v2 requests",
            )
        finally:
            catalog_entered.set()
            release_catalog.set()
            server.shutdown()
            server.server_close()
            mgr.stop()
            t.join(timeout=2.0)
            stub.stop()

    def test_checkpoint_4_real_tcp_disconnect_during_catalog_skips_cloud_t2a_v2(self) -> None:
        from server import create_server

        voices_entered = threading.Event()
        release_voices = threading.Event()

        def on_voices(_body: dict[str, Any]) -> None:
            voices_entered.set()
            release_voices.wait(timeout=5.0)

        stub = FakeMiniMaxServer(expected_api_key="test-minimax-key", on_voices_start=on_voices)
        stub.start()
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": stub.base_url}}),
            encoding="utf-8",
        )
        server, mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=lambda eng, _mid: FakeMLXModel(engine=eng, sample_rate=24000),
            idle_unload_seconds=60.0,
            minimax_timeout_s=5.0,
        )
        port = server.server_address[1]
        t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            sock = _send_raw_http_post(
                "127.0.0.1",
                port,
                "/engines/minimax-turbo/v1/audio/speech",
                {"model": "speech-2.8-turbo", "voice": "Chinese (Mandarin)_Wise_Women", "input": "拉取音色时断开。"},
            )
            self.assertTrue(voices_entered.wait(timeout=3.0))
            sock.close()
            time.sleep(0.08)
            release_voices.set()
            time.sleep(0.25)

            self.assertEqual(len(stub.voice_requests), 1)
            self.assertEqual(len(stub.speech_requests), 0, "TCP disconnect before cloud dispatch must skip /v1/t2a_v2")
        finally:
            release_voices.set()
            server.shutdown()
            server.server_close()
            mgr.stop()
            t.join(timeout=2.0)
            stub.stop()


class TestShortSentenceGuardAndLifecycle(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmp.name)
        self.voices_dir = self.base_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        (self.voices_dir / "voxcpm2_girl_sweet.wav").write_bytes(make_test_wav_bytes(0.2, 48000))
        (self.voices_dir / "voxcpm2_girl_sweet.txt").write_text("参考语音文本。", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_seven_char_sentence_runaway_hallucination_retries_and_stays_under_5s(self) -> None:
        from server import create_server

        models: dict[str, FakeMLXModel] = {}

        def runaway_loader(engine: str, _mid: str) -> FakeMLXModel:
            sr = 48000 if engine == "voxcpm2" else 24000
            # Simulate severe runaway: attempt 0 produces 12s, attempt 1 still produces 9s
            m = FakeMLXModel(
                engine=engine,
                sample_rate=sr,
                audio_seconds_fn=lambda _kw, idx: 12.0 if idx == 0 else 9.0,
            )
            models[engine] = m
            return m

        server, mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.base_dir / "credentials.json",
            koodo_db_path=self.base_dir / "missing.db",
            model_loader=runaway_loader,
            idle_unload_seconds=60.0,
        )
        base_url = f"http://127.0.0.1:{server.server_address[1]}"
        t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            short_sentence = "今天天气真不错"  # Exact 7 Chinese characters, no trailing punctuation
            for engine_slug, voice_id in (
                ("voxcpm2", "voxcpm2_girl_sweet"),
                ("qwen3", "Serena"),
            ):
                with self.subTest(engine=engine_slug):
                    status, _, wav_bytes = http_request(
                        base_url,
                        "POST",
                        f"/engines/{engine_slug}/v1/audio/speech",
                        {"model": engine_slug, "voice": voice_id, "input": short_sentence, "response_format": "wav"},
                    )
                    self.assertEqual(status, 200)
                    dur = wav_duration_seconds(wav_bytes)
                    self.assertGreater(dur, 0.5)
                    self.assertLessEqual(dur, 5.0, f"7-char sentence duration {dur:.2f}s exceeded 5.0s on {engine_slug}")
                    # Verify terminal punctuation cue appended and 1-shot retry triggered
                    self.assertEqual(len(models[engine_slug].calls), 2)
                    self.assertEqual(models[engine_slug].calls[0]["text"], "今天天气真不错。")
        finally:
            server.shutdown()
            server.server_close()
            mgr.stop()
            t.join(timeout=2.0)

    def test_model_swap_releases_previous_model_and_idle_reaper_auto_unloads(self) -> None:
        from server import create_server

        weak_refs: dict[str, weakref.ref[FakeMLXModel]] = {}

        def loader(engine: str, _mid: str) -> FakeMLXModel:
            sr = 48000 if engine == "voxcpm2" else 24000
            m = FakeMLXModel(engine=engine, sample_rate=sr)
            weak_refs[engine] = weakref.ref(m)
            return m

        server, mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.base_dir / "credentials.json",
            koodo_db_path=self.base_dir / "missing.db",
            model_loader=loader,
            idle_unload_seconds=0.25,
        )
        base_url = f"http://127.0.0.1:{server.server_address[1]}"
        t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        t.start()
        try:
            # 1. Load VoxCPM2
            s1, _, _ = http_request(
                base_url,
                "POST",
                "/engines/voxcpm2/v1/audio/speech",
                {"model": "voxcpm2", "voice": "voxcpm2_girl_sweet", "input": "第一段。", "response_format": "wav"},
            )
            self.assertEqual(s1, 200)
            _, _, h1 = http_request(base_url, "GET", "/health")
            self.assertEqual(json.loads(h1.decode("utf-8"))["loaded_engine"], "voxcpm2")

            # 2. Swap to Qwen3 -> VoxCPM2 reference MUST be released cleanly (no leak)
            s2, _, _ = http_request(
                base_url,
                "POST",
                "/engines/qwen3/v1/audio/speech",
                {"model": "qwen3", "voice": "Serena", "input": "第二段。", "response_format": "wav"},
            )
            self.assertEqual(s2, 200)
            _, _, h2 = http_request(base_url, "GET", "/health")
            self.assertEqual(json.loads(h2.decode("utf-8"))["loaded_engine"], "qwen3")
            self.assertIsNone(weak_refs["voxcpm2"](), "Old VoxCPM2 model reference leaked after swap")

            # 3. Wait past idle_unload_seconds -> reaper auto-unloads Qwen3 and releases reference
            time.sleep(0.55)
            _, _, h3 = http_request(base_url, "GET", "/health")
            self.assertIsNone(json.loads(h3.decode("utf-8"))["loaded_engine"])
            self.assertIsNone(weak_refs["qwen3"](), "Qwen3 model reference leaked after idle auto-unload")
        finally:
            server.shutdown()
            server.server_close()
            mgr.stop()
            t.join(timeout=2.0)


class TestLegacyRoutesRegression(unittest.TestCase):
    def setUp(self) -> None:
        from server import create_server

        self.tmp = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmp.name)
        self.voices_dir = self.base_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        (self.voices_dir / "voxcpm2_girl_sweet.wav").write_bytes(make_test_wav_bytes(0.2, 48000))
        (self.voices_dir / "voxcpm2_girl_sweet.txt").write_text("参考语音。", encoding="utf-8")

        self.stub = FakeMiniMaxServer(expected_api_key="test-minimax-key")
        self.stub.start()
        self.creds_path = self.base_dir / "credentials.json"
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": self.stub.base_url}}),
            encoding="utf-8",
        )

        self.models: dict[str, FakeMLXModel] = {}

        def loader(engine: str, _mid: str) -> FakeMLXModel:
            sr = 48000 if engine == "voxcpm2" else 24000
            m = FakeMLXModel(engine=engine, sample_rate=sr)
            self.models[engine] = m
            return m

        self.server, self.mgr = create_server(
            host="127.0.0.1",
            port=0,
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.base_dir / "missing.db",
            model_loader=loader,
            idle_unload_seconds=60.0,
        )
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.mgr.stop()
        self.thread.join(timeout=2.0)
        self.stub.stop()
        self.tmp.cleanup()

    def test_legacy_koodo_tts_endpoint_and_punctuation_guard(self) -> None:
        # Punctuation-only divider returns silent WAV without loading any model
        s_guard, h_guard, b_guard = http_request(
            self.base_url,
            "POST",
            "/tts",
            {"engine": "voxcpm2", "text": "------", "speed": 0},
        )
        self.assertEqual(s_guard, 200)
        self.assertEqual(h_guard["X-TTS-Guarded"], "1")
        self.assertTrue(b_guard.startswith(b"RIFF"))
        self.assertEqual(self.models, {})

        # Normal Koodo synthesis with percentage speed offset (speed=20 -> 1.2x)
        s1, h1, b1 = http_request(
            self.base_url,
            "POST",
            "/tts",
            {"engine": "voxcpm2", "text": "旧版接口兼容测试。", "speed": 20},
        )
        self.assertEqual(s1, 200)
        self.assertEqual(h1["Content-Type"], "audio/wav")
        self.assertTrue(b1.startswith(b"RIFF"))
        self.assertEqual(h1["X-TTS-Engine"], "voxcpm2")

        # Legacy /tts still falls back gracefully on unknown voice (unlike strict /engines/*)
        s2, h2, _ = http_request(
            self.base_url,
            "POST",
            "/tts",
            {"engine": "qwen3", "voice": "legacy_unknown", "text": "回退到默认女声。"},
        )
        self.assertEqual(s2, 200)
        self.assertEqual(h2["X-TTS-Voice"], "Serena")

        # Invalid engine still returns 400
        s3, _, _ = http_request(self.base_url, "POST", "/tts", {"engine": "bad_engine", "text": "你好"})
        self.assertEqual(s3, 400)

    def test_legacy_anx_openai_speech_buttons_instructions_and_discovery(self) -> None:
        # Discovery endpoints
        sm, _, rm = http_request(self.base_url, "GET", "/v1/models")
        self.assertEqual(sm, 200)
        model_ids = [m["id"] for m in json.loads(rm.decode("utf-8"))["data"]]
        self.assertIn("voxcpm2", model_ids)
        self.assertIn("speech-2.8-turbo", model_ids)

        sv, _, rv = http_request(self.base_url, "GET", "/v1/voices")
        self.assertEqual(sv, 200)
        self.assertIn("alloy", json.loads(rv.decode("utf-8"))["anx_reader_buttons"])

        # Anx alloy -> VoxCPM2 MP3
        s1, h1, b1 = http_request(
            self.base_url,
            "POST",
            "/v1/audio/speech",
            {"model": "tts-1", "voice": "alloy", "input": "安读默认音色。"},
        )
        self.assertEqual(s1, 200)
        self.assertEqual(h1["Content-Type"], "audio/mpeg")
        self.assertEqual(h1["X-TTS-Engine"], "voxcpm2")
        self.assertGreater(len(b1), 100)

        # Anx nova + injected English speed/pitch instructions stripped cleanly
        s2, h2, _ = http_request(
            self.base_url,
            "POST",
            "/v1/audio/speech",
            {
                "model": "tts-1",
                "voice": "nova",
                "input": "测试指令解析。",
                "response_format": "wav",
                "instructions": "Please speak at a speed of 1.25x.\nPlease use a pitch of 1.0x.\n轻快自然朗读",
            },
        )
        self.assertEqual(s2, 200)
        self.assertEqual(h2["X-TTS-Engine"], "qwen3")
        self.assertEqual(h2["X-TTS-Voice"], "Serena")
        self.assertEqual(self.models["qwen3"].calls[-1]["instruct"], "轻快自然朗读")

        # Anx coral -> MiniMax Wise_Women, and minimax:hd:wise -> speech-2.8-hd
        s3, h3, _ = http_request(
            self.base_url,
            "POST",
            "/v1/audio/speech",
            {"model": "tts-1", "voice": "coral", "input": "安读云端音色。"},
        )
        self.assertEqual(s3, 200)
        self.assertEqual(h3["X-TTS-Engine"], "minimax")
        self.assertEqual(h3["X-TTS-Voice"], "Chinese (Mandarin)_Wise_Women")
        self.assertEqual(h3["X-TTS-Model"], "speech-2.8-turbo")

        s4, h4, _ = http_request(
            self.base_url,
            "POST",
            "/audio/speech",
            {"model": "tts-1", "voice": "minimax:hd:wise", "input": "高清云端音色。"},
        )
        self.assertEqual(s4, 200)
        self.assertEqual(h4["X-TTS-Model"], "speech-2.8-hd")


class TestReviewFixesHardening(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base_dir = Path(self.tmp.name)
        self.voices_dir = self.base_dir / "voices"
        self.voices_dir.mkdir(parents=True, exist_ok=True)
        (self.voices_dir / "voxcpm2_girl_sweet.wav").write_bytes(make_test_wav_bytes(0.2, 48000))
        (self.voices_dir / "voxcpm2_girl_sweet.txt").write_text("参考语音。", encoding="utf-8")
        self.creds_path = self.base_dir / "credentials.json"
        self.koodo_db_path = self.base_dir / "missing.db"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_p1_09_atomic_cache_and_inflight_prevents_duplicate_minimax_synthesis(self) -> None:
        from hub.manager import LocalTTSManager

        stub = FakeMiniMaxServer(expected_api_key="test-minimax-key")
        stub.start()
        self.creds_path.write_text(
            json.dumps({"minimax": {"apiKey": "test-minimax-key", "baseUrl": stub.base_url}}),
            encoding="utf-8",
        )
        mgr = LocalTTSManager(
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=lambda eng, _mid: FakeMLXModel(engine=eng, sample_rate=24000),
            idle_unload_seconds=60.0,
        )
        try:
            # Prime catalog first so voice validation does not race
            mgr.list_engine_voices("minimax-turbo", refresh=True)

            req_a_in_minimax = threading.Event()
            release_req_a = threading.Event()
            req_a_done = threading.Event()

            orig_mm_synth = mgr._minimax.synthesize

            def slow_mm_synth(*args: Any, **kwargs: Any) -> tuple[bytes, dict[str, str]]:
                req_a_in_minimax.set()
                release_req_a.wait(timeout=5.0)
                return orig_mm_synth(*args, **kwargs)

            mgr._minimax.synthesize = slow_mm_synth  # type: ignore[method-assign]

            # Wrap _state_lock so if Request B releases _state_lock BEFORE finishing inflight registration
            # (i.e. split _cache_get lock + _inflight lock), Request A finishes and pops _inflight first!
            real_lock = mgr._state_lock
            req_b_tid: dict[str, int] = {}
            req_b_exits = {"n": 0}

            class InterleavingLock:
                def __enter__(self) -> bool:
                    return real_lock.__enter__()

                def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> Any:
                    res = real_lock.__exit__(exc_type, exc, tb)
                    if threading.get_ident() == req_b_tid.get("id"):
                        req_b_exits["n"] += 1
                        if req_b_exits["n"] == 1:
                            # First lock release by Request B: let Request A finish caching + popping inflight
                            release_req_a.set()
                            req_a_done.wait(timeout=5.0)
                    return res

            mgr._state_lock = InterleavingLock()  # type: ignore[assignment]

            results: list[tuple[bytes, dict[str, str]]] = []
            errors: list[BaseException] = []

            def run_a() -> None:
                try:
                    results.append(
                        mgr.synthesize_canonical(
                            engine_slug="minimax-turbo",
                            text="并发防重复计费测试句子。",
                            voice="Chinese (Mandarin)_Wise_Women",
                            out_format="mp3",
                        )
                    )
                except BaseException as exc:
                    errors.append(exc)
                finally:
                    req_a_done.set()

            def run_b() -> None:
                req_b_tid["id"] = threading.get_ident()
                try:
                    results.append(
                        mgr.synthesize_canonical(
                            engine_slug="minimax-turbo",
                            text="并发防重复计费测试句子。",
                            voice="Chinese (Mandarin)_Wise_Women",
                            out_format="mp3",
                        )
                    )
                except BaseException as exc:
                    errors.append(exc)

            ta = threading.Thread(target=run_a)
            ta.start()
            self.assertTrue(req_a_in_minimax.wait(timeout=3.0))

            tb = threading.Thread(target=run_b)
            tb.start()
            tb.join(timeout=5.0)
            release_req_a.set()
            ta.join(timeout=5.0)

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 2)
            self.assertEqual(
                len(stub.speech_requests),
                1,
                f"Expected atomic cache+inflight check to issue exactly 1 upstream MiniMax call, got {len(stub.speech_requests)}",
            )
        finally:
            mgr.stop()
            stub.stop()

    def test_synthesis_and_runaway_guard_logs_omit_private_text_even_with_debug_env(self) -> None:
        from hub.manager import LocalTTSManager

        def runaway_loader(engine: str, _mid: str) -> FakeMLXModel:
            sr = 48000 if engine == "voxcpm2" else 24000
            return FakeMLXModel(engine=engine, sample_rate=sr, audio_seconds_fn=lambda _kw, i: 12.0 if i % 2 == 0 else 1.5)

        mgr = LocalTTSManager(
            base_dir=self.base_dir,
            voices_dir=self.voices_dir,
            credentials_path=self.creds_path,
            koodo_db_path=self.koodo_db_path,
            model_loader=runaway_loader,
            idle_unload_seconds=60.0,
        )
        secret_text = "绝密日记本机隐私内容"
        # The injected model produces PCM without loading MLX or requiring a GPU.
        memory = mock.patch("hub.manager.get_mlx_memory_mb", return_value=(0.0, 0.0))
        clear = mock.patch("hub.manager.clear_mlx_cache")
        memory.start()
        clear.start()
        self.addCleanup(memory.stop)
        self.addCleanup(clear.stop)
        try:
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("HUB_DEBUG_TEXT_LOGS", None)
                with self.assertLogs("koodo-mlx-tts", level="INFO") as cm_default:
                    mgr.synthesize_canonical("voxcpm2", secret_text, "voxcpm2_girl_sweet", out_format="wav")
                    mgr.synthesize_canonical("qwen3", secret_text, "Serena", out_format="wav")
                    mgr.synthesize_canonical("qwen3", "------", "Serena", out_format="wav")
                joined_default = "\n".join(cm_default.output)
                self.assertNotIn(secret_text, joined_default)
                self.assertNotIn("------", joined_default)
                self.assertIn("chars=", joined_default)

            with mock.patch.dict(os.environ, {"HUB_DEBUG_TEXT_LOGS": "1"}):
                with self.assertLogs("koodo-mlx-tts", level="INFO") as cm_debug:
                    mgr.synthesize_canonical("voxcpm2", secret_text + "二", "voxcpm2_girl_sweet", out_format="wav")
                    mgr.synthesize_canonical("qwen3", secret_text + "三", "Serena", out_format="wav")
                    mgr.synthesize_canonical("qwen3", "======", "Serena", out_format="wav")
                joined_debug = "\n".join(cm_debug.output)
                self.assertNotIn(secret_text, joined_debug)
                self.assertNotIn("======", joined_debug)
                self.assertIn("runaway guard triggered", joined_debug)
                self.assertIn("chars=", joined_debug)
        finally:
            mgr.stop()

    def test_voxcpm2_json_sidecar_changes_version_fingerprint(self) -> None:
        from hub.catalog import scan_voxcpm2_voices

        wav_path = self.voices_dir / "custom_sidecar.wav"
        txt_path = self.voices_dir / "custom_sidecar.txt"
        json_path = self.voices_dir / "custom_sidecar.json"
        wav_path.write_bytes(make_test_wav_bytes(0.2, 48000))
        txt_path.write_text("测试参考文本。", encoding="utf-8")

        def get_ver() -> str:
            by_id = {v.id: v for v in scan_voxcpm2_voices(self.voices_dir)}
            return by_id["custom_sidecar"].version

        v_no_json = get_ver()
        json_path.write_text(json.dumps({"name": "旁白女声", "gender": "female"}), encoding="utf-8")
        v_with_json_1 = get_ver()
        self.assertNotEqual(v_no_json, v_with_json_1)

        json_path.write_text(json.dumps({"name": "旁白男声", "gender": "male"}), encoding="utf-8")
        v_with_json_2 = get_ver()
        self.assertNotEqual(v_with_json_1, v_with_json_2)

        json_path.unlink()
        self.assertEqual(get_ver(), v_no_json)


if __name__ == "__main__":
    unittest.main()
