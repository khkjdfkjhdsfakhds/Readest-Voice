#!/usr/bin/env python3
"""Permanent local multi-engine MLX TTS + MiniMax bridge HTTP server.

Canonical Readest Voice routes (127.0.0.1:18765):
  - GET  /engines/{voxcpm2,qwen3,minimax-turbo,minimax-hd}/v1/audio/voices
  - POST /engines/{voxcpm2,qwen3,minimax-turbo,minimax-hd}/v1/audio/speech

Backward-compatible legacy routes (preserved untouched):
  - GET  /health
  - POST /unload
  - POST /tts
  - POST /v1/audio/speech
  - GET  /v1/models
  - GET  /v1/voices
"""

from __future__ import annotations

import json
import logging
import os
import re
import signal
import sys
import threading
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

# Ensure `hub` package next to server.py is importable when invoked as `python -u /path/to/server.py`
_THIS_DIR = Path(__file__).resolve().parent
if str(_THIS_DIR) not in sys.path:
    sys.path.insert(0, str(_THIS_DIR))

BASE_DIR = Path(os.environ.get("KOODO_TTS_BASE_DIR", str(Path.home() / ".local" / "share" / "koodo-local-tts")))
HF_CACHE_DIR = Path(os.environ.get("HF_HUB_CACHE", str(BASE_DIR / "hf_cache")))

os.environ.setdefault("HF_HUB_CACHE", str(HF_CACHE_DIR))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

from hub.audio import parse_openai_instructions_and_speed  # noqa: E402
from hub.catalog import (  # noqa: E402
    ANX_OPENAI_VOICE_MAP,
    MINIMAX_VOICE_ALIASES,
    QWEN3_VOICE_ENTRIES,
    resolve_openai_route,
    scan_voxcpm2_voices,
)
from hub.manager import (  # noqa: E402
    CANONICAL_ENGINES,
    KOODO_PLUGINS_DB,
    HubHTTPError,
    LocalTTSManager,
)

HOST = "127.0.0.1"
PORT = int(os.environ.get("KOODO_TTS_PORT", "18765"))
IDLE_UNLOAD_SECONDS = float(os.environ.get("KOODO_TTS_IDLE_SECONDS", "600"))

RE_ENGINE_ROUTE = re.compile(r"^/engines/([^/]+)/v1/(audio/voices|audio/speech|models)$")

log = logging.getLogger("koodo-mlx-tts")


class TTSHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], manager: LocalTTSManager) -> None:
        self.manager = manager
        super().__init__(server_address, TTSRequestHandler)


class TTSRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: TTSHTTPServer

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_audio(self, audio_bytes: bytes, content_type: str, extra_headers: dict[str, str]) -> None:
        try:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(audio_bytes)))
            self.send_header("Connection", "close")
            for k, v in extra_headers.items():
                val = str(v)
                try:
                    val.encode("ascii")
                except UnicodeEncodeError:
                    val = urllib.parse.quote(val, safe=" -_.:/()")
                self.send_header(k, val)
            self.end_headers()
            self.wfile.write(audio_bytes)
        except (BrokenPipeError, ConnectionResetError):
            log.warning("Client closed connection while sending audio response (audio still cached for fast retry)")

    def _read_json_body(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid Content-Length"})
            return None
        if length <= 0 or length > 2_000_000:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Empty or oversized body"})
            return None

        raw_body = self.rfile.read(length)
        try:
            data = json.loads(raw_body.decode("utf-8"))
        except Exception as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": f"Invalid JSON: {exc}"})
            return None
        if not isinstance(data, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "JSON body must be an object"})
            return None
        return data

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = urllib.parse.parse_qs(parsed.query)

        if path == "/health":
            self._send_json(HTTPStatus.OK, self.server.manager.health())
            return

        if path == "/v1/models":
            models = [
                {"id": "auto", "object": "model", "owned_by": "local-mlx-tts"},
                {"id": "voxcpm2", "object": "model", "owned_by": "local-mlx-tts"},
                {"id": "qwen3-tts", "object": "model", "owned_by": "local-mlx-tts"},
                {"id": "speech-2.8-turbo", "object": "model", "owned_by": "minimax-bridge"},
                {"id": "speech-2.8-hd", "object": "model", "owned_by": "minimax-bridge"},
            ]
            self._send_json(HTTPStatus.OK, {"object": "list", "data": models})
            return

        if path == "/v1/voices":
            vox_ids = [v.id for v in scan_voxcpm2_voices(self.server.manager.voices_dir)] or ["voxcpm2_girl_sweet"]
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "anx_reader_buttons": {
                        k: {"engine": v[0], "voice": v[1], "label": v[2]} for k, v in ANX_OPENAI_VOICE_MAP.items()
                    },
                    "explicit_voices": {
                        "voxcpm2": vox_ids + (["girl"] if "girl" not in vox_ids else []),
                        "qwen3": [v.id for v in QWEN3_VOICE_ENTRIES],
                        "minimax_shortcuts": [f"minimax:{k}" for k in MINIMAX_VOICE_ALIASES.keys()],
                    },
                },
            )
            return

        match = RE_ENGINE_ROUTE.match(path)
        if match:
            engine_slug, subpath = match.group(1), match.group(2)
            if subpath == "audio/voices":
                refresh_val = (query.get("refresh") or [""])[0].strip().lower()
                refresh = refresh_val in ("1", "true", "yes")
                try:
                    model_name, voices = self.server.manager.list_engine_voices(engine_slug, refresh=refresh)
                except HubHTTPError as exc:
                    self._send_json(exc.status, exc.to_payload())
                    return
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "engine": engine_slug,
                        "model": model_name,
                        "voices": [v.to_api_dict() for v in voices],
                    },
                )
                return
            if subpath == "models":
                if engine_slug not in CANONICAL_ENGINES:
                    self._send_json(
                        HTTPStatus.NOT_FOUND,
                        {"error": {"code": "unknown_engine", "message": f"Unknown engine '{engine_slug}'", "type": "not_found_error"}},
                    )
                    return
                _, model_name = CANONICAL_ENGINES[engine_slug]
                self._send_json(
                    HTTPStatus.OK,
                    {"object": "list", "data": [{"id": model_name, "object": "model", "owned_by": f"local-tts-hub:{engine_slug}"}]},
                )
                return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown GET path: {path}"})

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path.rstrip("/") or "/"

        if path == "/unload":
            self._send_json(HTTPStatus.OK, self.server.manager.force_unload())
            return

        if path == "/tts":
            # Backward-compatible Koodo Reader endpoint (`speed` is percentage offset: 0 = 1.0x, 15 = 1.15x)
            data = self._read_json_body()
            if data is None:
                return
            try:
                speed_pct = float(data.get("speed", 0) or 0)
            except (TypeError, ValueError):
                speed_pct = 0.0
            rate = max(0.5, min(2.0, 1.0 + speed_pct / 100.0))
            try:
                audio_bytes, headers = self.server.manager.synthesize(
                    engine=str(data.get("engine", "")),
                    text=str(data.get("text", "")),
                    voice=data.get("voice"),
                    rate=rate,
                    instruct=data.get("instruct"),
                    out_format="wav",
                    client_sock=self.connection,
                    strict_voice=False,
                )
            except ConnectionAbortedError:
                return
            except HubHTTPError as exc:
                self._send_json(exc.status, {"ok": False, "error": exc.message, "code": exc.code})
                return
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
                return
            except Exception as exc:
                log.exception("Koodo /tts synthesis failed")
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": f"Synthesis failed: {exc}"})
                return
            self._send_audio(audio_bytes, "audio/wav", headers)
            return

        if path in ("/v1/audio/speech", "/audio/speech"):
            # Backward-compatible OpenAI endpoint for Anx Reader (`speed` 0.25-4.0 or inside `instructions`)
            data = self._read_json_body()
            if data is None:
                return
            text = str(data.get("input") if data.get("input") is not None else data.get("text", ""))
            model_arg = data.get("model")
            voice_arg = data.get("voice")
            raw_fmt = str(data.get("response_format") or "mp3").strip().lower()
            out_fmt = "wav" if raw_fmt == "wav" else "mp3"
            content_type = "audio/wav" if out_fmt == "wav" else "audio/mpeg"

            rate, cleaned_instr = parse_openai_instructions_and_speed(
                data.get("instructions") or data.get("instruct"),
                data.get("speed"),
            )
            engine, resolved_voice, mm_model = resolve_openai_route(model_arg, voice_arg)

            try:
                audio_bytes, headers = self.server.manager.synthesize(
                    engine=engine,
                    text=text,
                    voice=resolved_voice,
                    rate=rate,
                    instruct=cleaned_instr,
                    out_format=out_fmt,
                    minimax_model=mm_model,
                    client_sock=self.connection,
                    strict_voice=False,
                )
            except ConnectionAbortedError:
                return
            except HubHTTPError as exc:
                self._send_json(exc.status, exc.to_payload())
                return
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": {"message": str(exc), "type": "invalid_request_error"}})
                return
            except Exception as exc:
                log.exception("OpenAI /v1/audio/speech synthesis failed")
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"error": {"message": f"Synthesis failed: {exc}", "type": "server_error"}},
                )
                return
            self._send_audio(audio_bytes, content_type, headers)
            return

        match = RE_ENGINE_ROUTE.match(path)
        if match and match.group(2) == "audio/speech":
            engine_slug = match.group(1)
            data = self._read_json_body()
            if data is None:
                return
            text = str(data.get("input") if data.get("input") is not None else data.get("text", ""))
            voice_arg = data.get("voice")
            raw_fmt = str(data.get("response_format") or "mp3").strip().lower()
            out_fmt = "wav" if raw_fmt == "wav" else "mp3"
            content_type = "audio/wav" if out_fmt == "wav" else "audio/mpeg"
            rate, cleaned_instr = parse_openai_instructions_and_speed(
                data.get("instructions") or data.get("instruct"),
                data.get("speed"),
            )
            try:
                audio_bytes, headers = self.server.manager.synthesize_canonical(
                    engine_slug=engine_slug,
                    text=text,
                    voice=voice_arg if isinstance(voice_arg, str) else "",
                    rate=rate,
                    instruct=cleaned_instr,
                    out_format=out_fmt,
                    client_sock=self.connection,
                )
            except ConnectionAbortedError:
                return
            except HubHTTPError as exc:
                self._send_json(exc.status, exc.to_payload())
                return
            except ValueError as exc:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": {"code": "invalid_request", "message": str(exc), "type": "invalid_request_error"}},
                )
                return
            except Exception as exc:
                log.exception("Canonical /engines/%s/v1/audio/speech synthesis failed", engine_slug)
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"error": {"code": "server_error", "message": f"Synthesis failed: {exc}", "type": "server_error"}},
                )
                return
            self._send_audio(audio_bytes, content_type, headers)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": f"Unknown POST path: {path}"})


def create_server(
    host: str = HOST,
    port: int = PORT,
    base_dir: Path = BASE_DIR,
    voices_dir: Path | None = None,
    credentials_path: Path | None = None,
    koodo_db_path: Path = KOODO_PLUGINS_DB,
    model_loader: Callable[[str, str], Any] | None = None,
    idle_unload_seconds: float = IDLE_UNLOAD_SECONDS,
    minimax_timeout_s: float = 30.0,
) -> tuple[TTSHTTPServer, LocalTTSManager]:
    manager = LocalTTSManager(
        base_dir=base_dir,
        voices_dir=voices_dir,
        credentials_path=credentials_path or (Path(base_dir) / "credentials.json"),
        koodo_db_path=koodo_db_path,
        model_loader=model_loader,
        idle_unload_seconds=idle_unload_seconds,
        minimax_timeout_s=minimax_timeout_s,
    )
    server = TTSHTTPServer((host, port), manager)
    return server, manager


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
        stream=sys.stdout,
    )
    creds_env = os.environ.get("KOODO_TTS_CREDENTIALS_PATH")
    creds_path = Path(creds_env) if creds_env else (BASE_DIR / "credentials.json")
    koodo_db_env = os.environ.get("KOODO_PLUGINS_DB")
    koodo_db_path = Path(koodo_db_env) if koodo_db_env else KOODO_PLUGINS_DB
    server, manager = create_server(
        host=HOST,
        port=PORT,
        base_dir=BASE_DIR,
        credentials_path=creds_path,
        koodo_db_path=koodo_db_path,
        idle_unload_seconds=IDLE_UNLOAD_SECONDS,
    )

    def handle_signal(signum: int, _frame: Any) -> None:
        log.info("Received signal %d, shutting down...", signum)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    log.info(
        "koodo-mlx-tts server listening on http://%s:%d (idle_unload=%.0fs, hf_cache=%s)",
        HOST,
        PORT,
        IDLE_UNLOAD_SECONDS,
        HF_CACHE_DIR,
    )
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        manager.stop()
        log.info("koodo-mlx-tts server stopped cleanly.")


if __name__ == "__main__":
    main()
