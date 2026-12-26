"""MiniMax credentials store (credentials.json + Koodo plugins.db fallback) and live API bridge."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import socket
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable

from hub.catalog import RE_HAS_CJK, VoiceEntry, infer_gender

log = logging.getLogger("koodo-mlx-tts")

DEFAULT_MINIMAX_BASE_URL = "https://api.minimax.cn"
MINIMAX_AUTH_STATUS_CODES = {1004, 2049}
CATALOG_TTL_S = 300.0

RE_CANTONESE = re.compile(r"粤语|广东话", re.IGNORECASE)
RE_FOREIGN_PREFIX = re.compile(
    r"^(?:English|Japanese|Korean|Spanish|Portuguese|French|German|Russian|Italian|"
    r"Arabic|Turkish|Indonesian|Vietnamese|Thai|Dutch|Polish|Ukrainian|Czech|Greek|"
    r"Finnish|Romanian|Hindi|Tamil|Malay|Swedish|Norwegian|Danish|Hungarian|Hebrew|Persian)(?:[_\s-]|$)",
    re.IGNORECASE,
)
RE_MANDARIN_PREFIX = re.compile(
    r"^(?:Chinese\s*\(Mandarin\)|Mandarin_|male-qn-|female-|presenter_|audiobook_|"
    r"clever_|cute_|lovely_|bingjiao_|junlang_|chunzhen_|lengdan_|badao_|tianxin_|"
    r"qiaopi_|wumei_|diadia_|danya_|shangwu_|xiaoyi_|yujie_|qingse_)",
    re.IGNORECASE,
)


class MiniMaxError(Exception):
    """Structured MiniMax bridge error mapped cleanly to HTTP responses."""

    def __init__(self, status: int, code: str, message: str, error_type: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.error_type = error_type


def detect_minimax_chinese_locale(voice_id: str, voice_name: str = "", description: str = "") -> str | None:
    """Return 'zh-HK', 'zh-CN', or None if not a Chinese voice."""
    vid = str(voice_id or "").strip()
    vname = str(voice_name or "").strip()
    desc = str(description or "").strip()

    if vid.lower().startswith("cantonese") or RE_CANTONESE.search(vname) or RE_CANTONESE.search(desc):
        return "zh-HK"
    if RE_FOREIGN_PREFIX.match(vid):
        return None
    if RE_MANDARIN_PREFIX.match(vid) or RE_HAS_CJK.search(vname):
        return "zh-CN"
    return None


def _is_auth_error_resp(status_code: Any, status_msg: str) -> bool:
    if isinstance(status_code, int) and status_code in MINIMAX_AUTH_STATUS_CODES:
        return True
    low = (status_msg or "").lower()
    return any(tok in low for tok in ("invalid api key", "unauthorized", "token expired", "login fail", "secret key"))


def _is_timeout_exc(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return True
    if isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, (TimeoutError, socket.timeout)):
        return True
    return "timed out" in str(exc).lower()


class MiniMaxCredentialStore:
    """Loads MiniMax credentials from credentials.json first, falling back to Koodo plugins.db.

    API keys are never logged or embedded in error messages.
    """

    def __init__(self, credentials_path: Path, koodo_db_path: Path) -> None:
        self._credentials_path = Path(credentials_path)
        self._koodo_db_path = Path(koodo_db_path)
        self._lock = threading.Lock()
        self._cached_sig: tuple[Any, ...] | None = None
        self._cached_creds: tuple[str, str] | None = None

    def _stat_sig(self, path: Path) -> tuple[bool, int, int, int]:
        try:
            st = path.stat()
            return (True, st.st_ino, st.st_mtime_ns, st.st_size)
        except OSError:
            return (False, 0, 0, 0)

    def _read_from_credentials_json(self) -> tuple[str, str] | None:
        if not self._credentials_path.is_file():
            return None
        try:
            raw = json.loads(self._credentials_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise MiniMaxError(
                503,
                "minimax_credentials_invalid_file",
                f"Failed to parse MiniMax credentials file ({self._credentials_path.name}): {exc}",
                "service_unavailable",
            ) from exc
        if not isinstance(raw, dict):
            return None
        section = raw.get("minimax") if isinstance(raw.get("minimax"), dict) else raw
        api_key = str(section.get("apiKey") or section.get("api_key") or "").strip()
        base_url = str(section.get("baseUrl") or section.get("base_url") or DEFAULT_MINIMAX_BASE_URL).strip().rstrip("/")
        if not api_key:
            return None
        return api_key, (base_url or DEFAULT_MINIMAX_BASE_URL)

    def _read_from_koodo_db(self) -> tuple[str, str] | None:
        if not self._koodo_db_path.is_file():
            return None
        conn = sqlite3.connect(str(self._koodo_db_path), timeout=5.0)
        try:
            cur = conn.cursor()
            cur.execute("SELECT config FROM plugins WHERE key = 'minimax-28-tts-voice-plugin' LIMIT 1")
            row = cur.fetchone()
        except sqlite3.Error:
            return None
        finally:
            conn.close()
        if not row or not row[0]:
            return None
        cfg = json.loads(row[0]) if isinstance(row[0], str) else row[0]
        if not isinstance(cfg, dict):
            return None
        api_key = str(cfg.get("apiKey") or cfg.get("api_key") or "").strip()
        base_url = str(cfg.get("baseUrl") or cfg.get("base_url") or DEFAULT_MINIMAX_BASE_URL).strip().rstrip("/")
        if not api_key:
            return None
        return api_key, (base_url or DEFAULT_MINIMAX_BASE_URL)

    def get(self) -> tuple[str, str]:
        with self._lock:
            sig = (self._stat_sig(self._credentials_path), self._stat_sig(self._koodo_db_path))
            if self._cached_creds is not None and sig == self._cached_sig:
                return self._cached_creds

            creds = self._read_from_credentials_json()
            if creds is None:
                creds = self._read_from_koodo_db()
            if creds is None:
                self._cached_sig = None
                self._cached_creds = None
                raise MiniMaxError(
                    503,
                    "minimax_credentials_missing",
                    (
                        "MiniMax API credentials are not configured. "
                        "Create ~/.local/share/koodo-local-tts/credentials.json with "
                        '{"minimax":{"apiKey":"...","baseUrl":"https://api.minimax.cn"}} '
                        "or configure the MiniMax plugin in Koodo plugins.db."
                    ),
                    "service_unavailable",
                )
            self._cached_sig = sig
            self._cached_creds = creds
            return creds


class MiniMaxBridge:
    """Live MiniMax /v1/get_voice catalog + /v1/t2a_v2 synthesis with ZERO blind retries."""

    def __init__(self, creds: MiniMaxCredentialStore, timeout_s: float = 30.0) -> None:
        self._creds = creds
        self._timeout_s = float(timeout_s)
        self._lock = threading.Lock()
        self._catalog_ts: float = 0.0
        self._catalog_creds_sig: str = ""
        self._catalog_items: list[tuple[str, str, str, str | None]] = []
        self._catalog_hash: str = ""

    def _post_json_once(self, url: str, api_key: str, payload: dict[str, Any]) -> dict[str, Any]:
        """Execute a single outbound MiniMax POST request. NEVER retries automatically."""
        req = urllib.request.Request(
            url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            status = int(exc.code)
            detail_msg = ""
            try:
                err_json = json.loads(exc.read().decode("utf-8"))
                base_resp = err_json.get("base_resp") or {}
                detail_msg = str(base_resp.get("status_msg") or "")
            except Exception:
                pass
            if status in (401, 403):
                raise MiniMaxError(
                    401,
                    "minimax_credentials_invalid",
                    (
                        f"MiniMax credentials rejected or expired (HTTP {status}"
                        f"{f': {detail_msg}' if detail_msg else ''}). "
                        "Update ~/.local/share/koodo-local-tts/credentials.json."
                    ),
                    "authentication_error",
                ) from exc
            raise MiniMaxError(
                503,
                "minimax_upstream_error",
                f"MiniMax upstream HTTP {status}{f': {detail_msg}' if detail_msg else ''}",
                "upstream_error",
            ) from exc
        except Exception as exc:
            if _is_timeout_exc(exc):
                raise MiniMaxError(
                    504,
                    "minimax_upstream_timeout",
                    "MiniMax upstream request timed out (no automatic server retry was performed).",
                    "upstream_timeout",
                ) from exc
            raise MiniMaxError(
                503,
                "minimax_upstream_unavailable",
                f"MiniMax upstream network error: {type(exc).__name__}",
                "service_unavailable",
            ) from exc

        base_resp = body.get("base_resp") or {}
        status_code = base_resp.get("status_code")
        status_msg = str(base_resp.get("status_msg") or "")
        if isinstance(status_code, int) and status_code != 0:
            if _is_auth_error_resp(status_code, status_msg):
                raise MiniMaxError(
                    401,
                    "minimax_credentials_invalid",
                    (
                        f"MiniMax credentials rejected or expired (code {status_code}"
                        f"{f': {status_msg}' if status_msg else ''}). "
                        "Update ~/.local/share/koodo-local-tts/credentials.json."
                    ),
                    "authentication_error",
                )
            raise MiniMaxError(
                503,
                "minimax_api_error",
                f"MiniMax API error {status_code}: {status_msg}",
                "upstream_error",
            )
        return body

    def _parse_chinese_voices(self, body: dict[str, Any]) -> list[tuple[str, str, str, str | None]]:
        raw_items: list[dict[str, Any]] = []
        for field_name in ("system_voice", "voice_cloning", "voice_generation"):
            val = body.get(field_name)
            if isinstance(val, list):
                raw_items.extend(x for x in val if isinstance(x, dict))

        seen: set[str] = set()
        parsed: list[tuple[str, str, str, str | None]] = []
        for item in raw_items:
            vid = str(item.get("voice_id") or "").strip()
            if not vid or vid in seen:
                continue
            vname = str(item.get("voice_name") or "").strip()
            desc_val = item.get("description")
            if isinstance(desc_val, list):
                desc = " ".join(str(x) for x in desc_val if x)
            else:
                desc = str(desc_val or "")

            locale = detect_minimax_chinese_locale(vid, vname, desc)
            if locale not in ("zh-CN", "zh-HK"):
                continue
            seen.add(vid)
            label = vname or vid
            if locale == "zh-HK" and "粤语" not in label:
                label = f"{label} (粤语)"
            gender = infer_gender(vid, vname, desc)
            parsed.append((vid, label, locale, gender))

        # Recommended Wise_Women first, then zh-CN, then zh-HK (preserving relative order within group)
        parsed.sort(key=lambda t: (0 if t[0] == "Chinese (Mandarin)_Wise_Women" else (1 if t[2] == "zh-CN" else 2)))
        return parsed

    def list_chinese_voices(
        self,
        model_name: str,
        refresh: bool = False,
        cancel_check: Callable[[], bool] | None = None,
    ) -> list[VoiceEntry]:
        api_key, base_url = self._creds.get()
        creds_sig = hashlib.sha256(f"{base_url}|{api_key}".encode("utf-8")).hexdigest()[:16]

        now = time.monotonic()
        with self._lock:
            if (
                not refresh
                and self._catalog_items
                and self._catalog_creds_sig == creds_sig
                and (now - self._catalog_ts) < CATALOG_TTL_S
            ):
                items = list(self._catalog_items)
                cat_hash = self._catalog_hash
                return [
                    VoiceEntry(id=vid, name=label, lang=lang, gender=gender, version=f"{model_name}:{cat_hash}")
                    for vid, label, lang, gender in items
                ]

        if cancel_check is not None and cancel_check():
            raise ConnectionAbortedError("Client disconnected before MiniMax catalog fetch")

        body = self._post_json_once(f"{base_url}/v1/get_voice", api_key, {"voice_type": "all"})
        items = self._parse_chinese_voices(body)
        cat_hash = hashlib.sha256(
            json.dumps([(vid, label, lang, gender) for vid, label, lang, gender in items], ensure_ascii=False).encode(
                "utf-8"
            )
        ).hexdigest()[:12]

        with self._lock:
            self._catalog_items = items
            self._catalog_hash = cat_hash
            self._catalog_creds_sig = creds_sig
            self._catalog_ts = time.monotonic()

        return [
            VoiceEntry(id=vid, name=label, lang=lang, gender=gender, version=f"{model_name}:{cat_hash}")
            for vid, label, lang, gender in items
        ]

    def synthesize(
        self,
        text: str,
        voice_id: str,
        rate: float,
        model_name: str = "speech-2.8-turbo",
        out_format: str = "mp3",
        voice_version: str = "",
        cancel_check: Callable[[], bool] | None = None,
    ) -> tuple[bytes, dict[str, str]]:
        api_key, base_url = self._creds.get()
        if cancel_check is not None and cancel_check():
            raise ConnectionAbortedError("Client disconnected before cloud dispatch")

        mm_speed = round(max(0.5, min(2.0, rate)), 2)
        req_format = "mp3" if out_format == "mp3" else "wav"

        payload = {
            "model": model_name,
            "text": text,
            "stream": False,
            "voice_setting": {
                "voice_id": voice_id,
                "speed": mm_speed,
                "vol": 1,
                "pitch": 0,
            },
            "audio_setting": {
                "sample_rate": 32000,
                "bitrate": 128000,
                "format": req_format,
                "channel": 1,
            },
            "output_format": "hex",
        }

        t0 = time.perf_counter()
        body = self._post_json_once(f"{base_url}/v1/t2a_v2", api_key, payload)

        hex_audio = (body.get("data") or {}).get("audio")
        if not hex_audio or not isinstance(hex_audio, str):
            raise MiniMaxError(503, "minimax_empty_audio", "MiniMax returned empty audio payload", "upstream_error")
        try:
            audio_bytes = bytes.fromhex(hex_audio)
        except ValueError as exc:
            raise MiniMaxError(503, "minimax_invalid_audio", "MiniMax returned invalid hex audio", "upstream_error") from exc
        if not audio_bytes:
            raise MiniMaxError(503, "minimax_empty_audio", "MiniMax decoded empty audio bytes", "upstream_error")

        gen_s = time.perf_counter() - t0
        extra_info = body.get("extra_info") or {}
        audio_ms = extra_info.get("audio_length")
        audio_s = (float(audio_ms) / 1000.0) if audio_ms else 0.0
        log.info(
            "TTS ok | engine=minimax model=%s voice=%s fmt=%s chars=%d rate=%.2fx gen=%.2fs audio=%.2fs",
            model_name,
            voice_id,
            req_format,
            len(text),
            mm_speed,
            gen_s,
            audio_s,
        )
        return audio_bytes, {
            "X-TTS-Engine": "minimax",
            "X-TTS-Model": model_name,
            "X-TTS-Voice": voice_id,
            "X-TTS-Voice-Version": voice_version or model_name,
            "X-TTS-Sample-Rate": "32000",
            "X-TTS-Gen-Seconds": f"{gen_s:.3f}",
            "X-TTS-Audio-Seconds": f"{audio_s:.3f}",
            "X-TTS-Cache": "MISS",
        }
