"""Shared test fixtures for local-tts-hub HTTP seam tests."""

from __future__ import annotations

import hashlib
import io
import json
import math
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
import wave
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

HUB_ROOT = Path(__file__).resolve().parent.parent
if str(HUB_ROOT) not in sys.path:
    sys.path.insert(0, str(HUB_ROOT))


def make_test_wav_bytes(duration_s: float = 0.2, sample_rate: int = 24000, freq_hz: float = 440.0) -> bytes:
    """Create a small valid 16-bit mono PCM WAV for reference voices or stub audio."""
    n_samples = max(1, int(sample_rate * duration_s))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(n_samples):
            val = int(16000.0 * math.sin(2.0 * math.pi * freq_hz * i / sample_rate))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


def wav_duration_seconds(wav_bytes: bytes) -> float:
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        return wf.getnframes() / float(wf.getframerate())


def http_request(
    base_url: str,
    method: str,
    path: str,
    body: dict[str, Any] | None = None,
    timeout: float = 15.0,
) -> tuple[int, dict[str, str], bytes]:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, dict(exc.headers.items()), exc.read()


@dataclass
class FakeGenerationResult:
    audio: Any


class FakeMLXModel:
    """Deterministic stub MLX TTS model injected at the GPU model-loader boundary."""

    def __init__(
        self,
        engine: str,
        sample_rate: int,
        audio_seconds_fn: Callable[[dict[str, Any], int], float] | None = None,
        on_generate: Callable[[dict[str, Any], int], None] | None = None,
    ) -> None:
        self.engine = engine
        self.sample_rate = sample_rate
        self.calls: list[dict[str, Any]] = []
        self._audio_seconds_fn = audio_seconds_fn
        self._on_generate = on_generate

    def generate(self, **kwargs: Any):
        import numpy as np

        call_idx = len(self.calls)
        self.calls.append(dict(kwargs))
        if self._on_generate is not None:
            self._on_generate(kwargs, call_idx)
        dur = self._audio_seconds_fn(kwargs, call_idx) if self._audio_seconds_fn else 0.6
        n = max(1, int(self.sample_rate * dur))
        t = np.arange(n, dtype=np.float32) / float(self.sample_rate)
        # Seed frequency slightly by voice/ref_audio/ref_text so tests can distinguish audio bytes
        seed_src = f"{self.engine}:{kwargs.get('voice','')}:{kwargs.get('ref_audio','')}:{kwargs.get('ref_text','')}"
        h = int(hashlib.sha256(seed_src.encode("utf-8")).hexdigest()[:4], 16)
        freq = 300.0 + (h % 400)
        tone = (0.4 * np.sin(2.0 * math.pi * freq * t)).astype(np.float32)
        yield FakeGenerationResult(audio=tone)


class FakeMiniMaxServer:
    """Real loopback HTTP stub for MiniMax `/v1/get_voice` and `/v1/t2a_v2`."""

    def __init__(
        self,
        expected_api_key: str = "test-minimax-key",
        voices_payload: dict[str, Any] | None = None,
        speech_delay_s: float = 0.0,
        speech_status: int = 200,
        speech_base_resp: dict[str, Any] | None = None,
        voices_status: int = 200,
        voices_base_resp: dict[str, Any] | None = None,
        on_voices_start: Callable[[dict[str, Any]], None] | None = None,
        on_speech_start: Callable[[dict[str, Any]], None] | None = None,
    ) -> None:
        self.expected_api_key = expected_api_key
        self.voices_payload = voices_payload
        self.speech_delay_s = speech_delay_s
        self.speech_status = speech_status
        self.speech_base_resp = speech_base_resp
        self.voices_status = voices_status
        self.voices_base_resp = voices_base_resp
        self.on_voices_start = on_voices_start
        self.on_speech_start = on_speech_start
        self.voice_requests: list[dict[str, Any]] = []
        self.speech_requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.base_url: str = ""

    def start(self) -> str:
        stub = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt: str, *args: Any) -> None:
                pass

            def _send_json(self, code: int, payload: dict[str, Any]) -> None:
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                try:
                    self.wfile.write(raw)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b"{}"
                body = json.loads(raw.decode("utf-8"))
                auth = self.headers.get("Authorization", "")
                if auth != f"Bearer {stub.expected_api_key}":
                    self._send_json(
                        HTTPStatus.UNAUTHORIZED,
                        {"base_resp": {"status_code": 1004, "status_msg": "invalid api key"}},
                    )
                    return

                if self.path == "/v1/get_voice":
                    with stub._lock:
                        stub.voice_requests.append({"auth": auth, "body": body})
                    if stub.on_voices_start is not None:
                        stub.on_voices_start(body)
                    if stub.voices_status != 200:
                        self._send_json(
                            stub.voices_status,
                            {"base_resp": stub.voices_base_resp or {"status_code": 1004, "status_msg": "auth failed"}},
                        )
                        return
                    payload = stub.voices_payload or {
                        "base_resp": stub.voices_base_resp or {"status_code": 0, "status_msg": "success"},
                        "system_voice": [
                            {"voice_id": "Chinese (Mandarin)_Wise_Women", "voice_name": "阅历姐姐"},
                            {"voice_id": "Chinese (Mandarin)_Crisp_Girl", "voice_name": "清脆少女"},
                            {"voice_id": "Chinese (Mandarin)_Warm_Bestie", "voice_name": "温暖闺蜜"},
                            {"voice_id": "Chinese (Mandarin)_Kind-hearted_Elder", "voice_name": "花甲奶奶"},
                            {"voice_id": "Chinese (Mandarin)_Gentleman", "voice_name": "温润男声"},
                            {"voice_id": "Cantonese_ProfessionalHost（F)", "voice_name": "专业女主持"},
                            {"voice_id": "Cantonese_ProfessionalHost（M)", "voice_name": "专业男主持"},
                            {"voice_id": "English_Trustworthy_Man", "voice_name": "Trustworthy Man"},
                            {"voice_id": "Japanese_GentleButler", "voice_name": "Gentle Butler"},
                        ],
                        "voice_cloning": [],
                        "voice_generation": [],
                    }
                    self._send_json(HTTPStatus.OK, payload)
                    return

                if self.path == "/v1/t2a_v2":
                    with stub._lock:
                        stub.speech_requests.append({"auth": auth, "body": body})
                    if stub.on_speech_start is not None:
                        stub.on_speech_start(body)
                    if stub.speech_delay_s > 0:
                        time.sleep(stub.speech_delay_s)
                    if stub.speech_status != 200:
                        self._send_json(
                            stub.speech_status,
                            {"base_resp": stub.speech_base_resp or {"status_code": 1004, "status_msg": "expired"}},
                        )
                        return
                    if stub.speech_base_resp and stub.speech_base_resp.get("status_code", 0) != 0:
                        self._send_json(HTTPStatus.OK, {"base_resp": stub.speech_base_resp})
                        return
                    model = body.get("model", "speech-2.8-turbo")
                    voice = (body.get("voice_setting") or {}).get("voice_id", "")
                    text = body.get("text", "")
                    # Distinct deterministic bytes per model+voice+text
                    tag = f"MINIMAX|{model}|{voice}|{text}".encode("utf-8")
                    # Produce valid fake MP3 or WAV bytes tagged with model/voice
                    audio_fmt = (body.get("audio_setting") or {}).get("format", "mp3")
                    if audio_fmt == "wav":
                        audio_bytes = make_test_wav_bytes(
                            duration_s=0.25,
                            sample_rate=32000,
                            freq_hz=500.0 if "hd" in model else 350.0,
                        )
                    else:
                        audio_bytes = b"ID3" + tag
                    self._send_json(
                        HTTPStatus.OK,
                        {
                            "base_resp": {"status_code": 0, "status_msg": "success"},
                            "data": {"audio": audio_bytes.hex()},
                            "extra_info": {"audio_length": 250},
                        },
                    )
                    return

                self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

        class _ReuseServer(ThreadingHTTPServer):
            allow_reuse_address = True
            daemon_threads = True

        self._server = _ReuseServer(("127.0.0.1", 0), Handler)
        port = self._server.server_address[1]
        self.base_url = f"http://127.0.0.1:{port}"
        self._thread = threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()
        return self.base_url

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None
