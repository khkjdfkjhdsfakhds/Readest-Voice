"""Local MLX + MiniMax multi-engine TTS manager."""

from __future__ import annotations

import collections
import gc
import logging
import os
import socket
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import numpy as np

from hub.audio import (
    estimate_spoken_units,
    float_audio_to_wav_bytes,
    is_socket_disconnected,
    make_silence_audio,
    normalize_tts_chunk,
    split_text_for_tts,
    transcode_wav,
    trim_audio_edges_rms,
    RE_SPOKEN,
)
from hub.catalog import (
    ANX_OPENAI_VOICE_MAP,
    MINIMAX_VOICE_ALIASES,
    QWEN3_VOICE_ENTRIES,
    QWEN3_VOICES_BY_LOWER,
    VoiceEntry,
    scan_voxcpm2_voices,
)
from hub.minimax import MiniMaxBridge, MiniMaxCredentialStore, MiniMaxError

log = logging.getLogger("koodo-mlx-tts")

BASE_DIR = Path.home() / ".local" / "share" / "koodo-local-tts"
HF_CACHE_DIR = BASE_DIR / "hf_cache"
VOICES_DIR = BASE_DIR / "voices"
CREDENTIALS_PATH = BASE_DIR / "credentials.json"
KOODO_PLUGINS_DB = (
    Path.home()
    / "Library"
    / "Application Support"
    / "koodo-reader"
    / "uploads"
    / "data"
    / "config"
    / "plugins.db"
)

MODEL_IDS: dict[str, str] = {
    "voxcpm2": "mlx-community/VoxCPM2-8bit",
    "qwen3": "mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit",
}

DEFAULT_SAMPLE_RATES: dict[str, int] = {
    "voxcpm2": 48000,
    "qwen3": 24000,
    "minimax": 32000,
}

CANONICAL_ENGINES: dict[str, tuple[str, str]] = {
    "voxcpm2": ("voxcpm2", "voxcpm2"),
    "qwen3": ("qwen3", "qwen3"),
    "minimax-turbo": ("minimax", "speech-2.8-turbo"),
    "minimax-hd": ("minimax", "speech-2.8-hd"),
}

RESPONSE_CACHE_MAX = 128
RESPONSE_CACHE_TTL_S = 900.0


def _debug_text_logs_enabled() -> bool:
    return os.environ.get("HUB_DEBUG_TEXT_LOGS", "").strip().lower() in ("1", "true", "yes")


class HubHTTPError(Exception):
    """Structured HTTP error returned as OpenAI-compatible JSON."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        error_type: str = "invalid_request_error",
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.error_type = error_type
        self.extra = extra or {}

    def to_payload(self) -> dict[str, Any]:
        err: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "type": self.error_type,
        }
        err.update(self.extra)
        return {"error": err}


def _try_import_mlx() -> Any | None:
    try:
        import mlx.core as mx

        return mx
    except Exception:
        return None


def clear_mlx_cache() -> None:
    mx = _try_import_mlx()
    if mx is None:
        return
    if hasattr(mx, "clear_cache"):
        mx.clear_cache()
    elif hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
        mx.metal.clear_cache()


def get_mlx_memory_mb() -> tuple[float, float]:
    mx = _try_import_mlx()
    if mx is None:
        return 0.0, 0.0
    active = mx.get_active_memory() / (1024 * 1024) if hasattr(mx, "get_active_memory") else 0.0
    cache = mx.get_cache_memory() / (1024 * 1024) if hasattr(mx, "get_cache_memory") else 0.0
    return round(active, 1), round(cache, 1)


def default_model_loader(_engine: str, model_id: str) -> Any:
    from mlx_audio.tts.utils import load_model

    return load_model(model_id)


def _short_sentence_limits(units: float) -> tuple[float, float, float]:
    """Return (cap_s, badcase_s, hard_cap_s) guaranteeing 7-char sentences stay <= 5.0s."""
    cap_s = max(4.2, units * 0.40 + 2.0)
    badcase_s = max(3.6, units * 0.36 + 1.6)
    hard_cap_s = min(badcase_s + 0.6, max(4.8, units * 0.44 + 1.8))
    return cap_s, badcase_s, hard_cap_s


@dataclass
class _InFlightJob:
    event: threading.Event = field(default_factory=threading.Event)
    result: tuple[bytes, dict[str, str]] | None = None
    error: BaseException | None = None
    active_checks: list[Callable[[], bool]] = field(default_factory=list)

    def all_disconnected(self, lock: threading.Lock) -> bool:
        with lock:
            checks = list(self.active_checks)
        if not checks:
            return True
        return all(chk() for chk in checks)


class LocalTTSManager:
    def __init__(
        self,
        base_dir: Path = BASE_DIR,
        voices_dir: Path | None = None,
        credentials_path: Path | None = None,
        koodo_db_path: Path = KOODO_PLUGINS_DB,
        model_loader: Callable[[str, str], Any] | None = None,
        idle_unload_seconds: float = 600.0,
        minimax_timeout_s: float = 30.0,
    ) -> None:
        self.base_dir = Path(base_dir)
        self.voices_dir = Path(voices_dir) if voices_dir is not None else (self.base_dir / "voices")
        self.credentials_path = (
            Path(credentials_path) if credentials_path is not None else (self.base_dir / "credentials.json")
        )
        self.koodo_db_path = Path(koodo_db_path)
        self._model_loader = model_loader or default_model_loader
        self.idle_unload_seconds = float(idle_unload_seconds)
        self.minimax_timeout_s = float(minimax_timeout_s)
        self._minimax_creds = MiniMaxCredentialStore(self.credentials_path, self.koodo_db_path)
        self._minimax = MiniMaxBridge(self._minimax_creds, timeout_s=self.minimax_timeout_s)

        self._gpu_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._loaded_engine: str | None = None
        self._model: Any = None
        self._last_used: float | None = None
        self._inflight: dict[tuple[Any, ...], _InFlightJob] = {}
        self._cache: collections.OrderedDict[tuple[Any, ...], tuple[float, bytes, dict[str, str]]] = (
            collections.OrderedDict()
        )
        self._stop_event = threading.Event()
        self._reaper = threading.Thread(target=self._idle_reaper_loop, name="idle-unloader", daemon=True)
        self._reaper.start()

    def stop(self) -> None:
        self._stop_event.set()
        with self._gpu_lock:
            self._unload_locked(reason="shutdown")

    def _unload_locked(self, reason: str) -> None:
        if self._loaded_engine is None and self._model is None:
            return
        prev = self._loaded_engine
        log.info("Unloading engine=%s (reason=%s)", prev, reason)
        self._model = None
        self._loaded_engine = None
        self._last_used = None
        gc.collect()
        clear_mlx_cache()
        gc.collect()
        active_mb, cache_mb = get_mlx_memory_mb()
        log.info("Unloaded engine=%s | active_mem=%.1fMB cache_mem=%.1fMB", prev, active_mb, cache_mb)

    def _idle_reaper_loop(self) -> None:
        poll = min(15.0, max(0.05, self.idle_unload_seconds / 4.0))
        while not self._stop_event.wait(poll):
            if self._loaded_engine is None or self._last_used is None:
                continue
            if (time.monotonic() - self._last_used) < self.idle_unload_seconds:
                continue
            if self._gpu_lock.acquire(blocking=False):
                try:
                    if (
                        self._loaded_engine is not None
                        and self._last_used is not None
                        and (time.monotonic() - self._last_used) >= self.idle_unload_seconds
                    ):
                        self._unload_locked(reason=f"idle>{self.idle_unload_seconds}s")
                finally:
                    self._gpu_lock.release()

    def _ensure_loaded_locked(self, engine: str) -> Any:
        if self._loaded_engine == engine and self._model is not None:
            return self._model
        if self._loaded_engine is not None:
            self._unload_locked(reason=f"swap->{engine}")

        model_id = MODEL_IDS[engine]
        t0 = time.perf_counter()
        log.info("Loading engine=%s model=%s", engine, model_id)
        model = self._model_loader(engine, model_id)
        dt = time.perf_counter() - t0
        self._model = model
        self._loaded_engine = engine
        self._last_used = time.monotonic()
        active_mb, cache_mb = get_mlx_memory_mb()
        log.info(
            "Loaded engine=%s in %.2fs | sample_rate=%s active_mem=%.1fMB cache_mem=%.1fMB",
            engine,
            dt,
            getattr(model, "sample_rate", DEFAULT_SAMPLE_RATES[engine]),
            active_mb,
            cache_mb,
        )
        return model

    def _cache_get_unlocked(self, key: tuple[Any, ...]) -> tuple[bytes, dict[str, str]] | None:
        now = time.monotonic()
        entry = self._cache.get(key)
        if entry is None:
            return None
        ts, data, hdrs = entry
        if (now - ts) > RESPONSE_CACHE_TTL_S:
            self._cache.pop(key, None)
            return None
        self._cache.move_to_end(key)
        out_hdrs = dict(hdrs)
        out_hdrs["X-TTS-Cache"] = "HIT"
        return data, out_hdrs

    def _cache_get(self, key: tuple[Any, ...]) -> tuple[bytes, dict[str, str]] | None:
        with self._state_lock:
            return self._cache_get_unlocked(key)

    def _cache_put_unlocked(self, key: tuple[Any, ...], data: bytes, hdrs: dict[str, str]) -> None:
        now = time.monotonic()
        self._cache[key] = (now, data, dict(hdrs))
        self._cache.move_to_end(key)
        while len(self._cache) > RESPONSE_CACHE_MAX:
            self._cache.popitem(last=False)

    def _cache_put(self, key: tuple[Any, ...], data: bytes, hdrs: dict[str, str]) -> None:
        with self._state_lock:
            self._cache_put_unlocked(key, data, hdrs)

    def list_engine_voices(self, engine_slug: str, refresh: bool = False) -> tuple[str, list[VoiceEntry]]:
        if engine_slug not in CANONICAL_ENGINES:
            raise HubHTTPError(
                404,
                "unknown_engine",
                f"Unknown engine '{engine_slug}'",
                error_type="not_found_error",
            )
        backend, model_name = CANONICAL_ENGINES[engine_slug]
        if backend == "voxcpm2":
            return model_name, scan_voxcpm2_voices(self.voices_dir)
        if backend == "qwen3":
            return model_name, list(QWEN3_VOICE_ENTRIES)
        if backend == "minimax":
            try:
                return model_name, self._minimax.list_chinese_voices(model_name=model_name, refresh=refresh)
            except MiniMaxError as exc:
                raise HubHTTPError(exc.status, exc.code, exc.message, exc.error_type) from exc
        raise HubHTTPError(404, "unknown_engine", f"Unknown engine '{engine_slug}'", "not_found_error")

    def _resolve_voice(
        self,
        norm_engine: str,
        voice: str | None,
        instruct: str | None,
        minimax_model: str | None,
        strict_voice: bool,
        engine_label: str,
        cancel_check: Callable[[], bool] | None = None,
    ) -> tuple[str, str, str, str, VoiceEntry | None]:
        """Return (resolved_voice_id, voice_version, eff_instruct, eff_mm_model, voice_entry)."""
        req_voice = (voice or "").strip()

        if norm_engine == "voxcpm2":
            scanned = scan_voxcpm2_voices(self.voices_dir)
            by_id = {v.id: v for v in scanned}
            if strict_voice:
                if not req_voice or req_voice not in by_id:
                    raise HubHTTPError(
                        404,
                        "unknown_voice",
                        f"Unknown voice '{req_voice}' for engine '{engine_label}'",
                        error_type="not_found_error",
                        extra={"engine": engine_label, "voice": req_voice},
                    )
                entry = by_id[req_voice]
                return entry.id, entry.version, "", "", entry
            # Legacy fallback behavior
            entry = by_id.get(req_voice) or by_id.get("voxcpm2_girl_sweet") or (scanned[0] if scanned else None)
            if entry is None:
                raise FileNotFoundError(f"No VoxCPM2 reference .wav files found in {self.voices_dir}")
            return entry.id, entry.version, "", "", entry

        if norm_engine == "qwen3":
            entry = QWEN3_VOICES_BY_LOWER.get(req_voice.lower()) if req_voice else None
            if strict_voice:
                if entry is None:
                    raise HubHTTPError(
                        404,
                        "unknown_voice",
                        f"Unknown voice '{req_voice}' for engine '{engine_label}'",
                        error_type="not_found_error",
                        extra={"engine": engine_label, "voice": req_voice},
                    )
            else:
                entry = entry or QWEN3_VOICES_BY_LOWER["serena"]
            eff_instruct = (instruct or "").strip() or entry.default_instruct
            return entry.id, entry.version, eff_instruct, "", entry

        if norm_engine == "minimax":
            eff_mm_model = (minimax_model or "speech-2.8-turbo").strip()
            if strict_voice:
                try:
                    catalog = self._minimax.list_chinese_voices(
                        model_name=eff_mm_model,
                        refresh=False,
                        cancel_check=cancel_check,
                    )
                except MiniMaxError as exc:
                    raise HubHTTPError(exc.status, exc.code, exc.message, exc.error_type) from exc
                by_id = {v.id: v for v in catalog}
                if not req_voice or req_voice not in by_id:
                    raise HubHTTPError(
                        404,
                        "unknown_voice",
                        f"Unknown voice '{req_voice}' for engine '{engine_label}'",
                        error_type="not_found_error",
                        extra={"engine": engine_label, "voice": req_voice},
                    )
                entry = by_id[req_voice]
                return entry.id, entry.version, "", eff_mm_model, entry
            # Legacy MiniMax path
            resolved_voice = req_voice or MINIMAX_VOICE_ALIASES["default"]
            resolved_voice = MINIMAX_VOICE_ALIASES.get(resolved_voice.lower(), resolved_voice)
            return resolved_voice, eff_mm_model, "", eff_mm_model, None

        raise ValueError(f"Unsupported engine '{norm_engine}'")

    def _generate_voxcpm2_chunk_locked(
        self,
        model: Any,
        chunk_text: str,
        ref_wav_path: str,
        ref_txt: str | None,
        sr: int,
    ) -> np.ndarray:
        norm_text = normalize_tts_chunk(chunk_text)
        units = estimate_spoken_units(norm_text)
        cap_s, badcase_s, hard_cap_s = _short_sentence_limits(units)
        # VoxCPM2: 6.25 steps/second (0.16s/step)
        max_tok = min(2000, max(24, int(cap_s * 6.25)))

        def _run_once(tok_limit: int, cfg_val: float) -> tuple[np.ndarray, float, bool]:
            parts: list[np.ndarray] = []
            for res in model.generate(
                text=norm_text,
                ref_audio=ref_wav_path,
                ref_text=ref_txt,
                max_tokens=tok_limit,
                inference_timesteps=10,
                cfg_value=cfg_val,
            ):
                part = np.asarray(res.audio, dtype=np.float32).reshape(-1)
                if part.size:
                    parts.append(part)
            raw = np.concatenate(parts) if parts else np.zeros(int(sr * 0.3), dtype=np.float32)
            raw_s = len(raw) / float(sr)
            hit_cap = raw_s >= (tok_limit * 0.16 - 0.17)
            trimmed = trim_audio_edges_rms(raw, sr)
            return trimmed, len(trimmed) / float(sr), hit_cap

        audio1, dur1, hit1 = _run_once(max_tok, 2.0)
        if not hit1 and dur1 <= badcase_s:
            return audio1

        if _debug_text_logs_enabled():
            log.warning(
                "VoxCPM2 short/runaway guard triggered: chars=%d units=%.1f dur1=%.2fs hit_cap=%s (badcase>%.2fs) text=%r -> retrying once",
                len(norm_text),
                units,
                dur1,
                hit1,
                badcase_s,
                norm_text[:30],
            )
        else:
            log.warning(
                "VoxCPM2 short/runaway guard triggered: chars=%d units=%.1f dur1=%.2fs hit_cap=%s (badcase>%.2fs) -> retrying once",
                len(norm_text),
                units,
                dur1,
                hit1,
                badcase_s,
            )
        retry_tok = min(max_tok, max(22, int((badcase_s + 0.4) * 6.25)))
        audio2, dur2, _ = _run_once(retry_tok, 2.2)
        best = audio2 if dur2 <= dur1 else audio1
        max_samples = int(hard_cap_s * sr)
        if len(best) > max_samples:
            best = best[:max_samples]
        return best

    def _generate_qwen3_chunk_locked(
        self,
        model: Any,
        chunk_text: str,
        voice_name: str,
        eff_instruct: str,
        sr: int,
    ) -> np.ndarray:
        norm_text = normalize_tts_chunk(chunk_text)
        units = estimate_spoken_units(norm_text)
        cap_s, badcase_s, hard_cap_s = _short_sentence_limits(units)
        # Qwen3-TTS-12Hz: 12.5 tokens/second (0.08s/token)
        max_tok = min(2048, max(50, int(cap_s * 12.5)))

        def _run_once(tok_limit: int, rep_penalty: float | None = None) -> tuple[np.ndarray, float, bool]:
            parts: list[np.ndarray] = []
            kwargs: dict[str, Any] = {
                "text": norm_text,
                "voice": voice_name,
                "lang_code": "chinese",
                "instruct": eff_instruct,
                "max_tokens": tok_limit,
            }
            if rep_penalty is not None:
                kwargs["repetition_penalty"] = rep_penalty
            for res in model.generate(**kwargs):
                part = np.asarray(res.audio, dtype=np.float32).reshape(-1)
                if part.size:
                    parts.append(part)
            raw = np.concatenate(parts) if parts else np.zeros(int(sr * 0.3), dtype=np.float32)
            raw_s = len(raw) / float(sr)
            hit_cap = raw_s >= (tok_limit * 0.08 - 0.09)
            trimmed = trim_audio_edges_rms(raw, sr)
            return trimmed, len(trimmed) / float(sr), hit_cap

        audio1, dur1, hit1 = _run_once(max_tok)
        if not hit1 and dur1 <= badcase_s:
            return audio1

        if _debug_text_logs_enabled():
            log.warning(
                "Qwen3 short/runaway guard triggered: voice=%s chars=%d units=%.1f dur1=%.2fs hit_cap=%s (badcase>%.2fs) text=%r -> retrying once",
                voice_name,
                len(norm_text),
                units,
                dur1,
                hit1,
                badcase_s,
                norm_text[:30],
            )
        else:
            log.warning(
                "Qwen3 short/runaway guard triggered: voice=%s chars=%d units=%.1f dur1=%.2fs hit_cap=%s (badcase>%.2fs) -> retrying once",
                voice_name,
                len(norm_text),
                units,
                dur1,
                hit1,
                badcase_s,
            )
        retry_tok = min(max_tok, max(44, int((badcase_s + 0.4) * 12.5)))
        audio2, dur2, _ = _run_once(retry_tok, rep_penalty=1.15)
        best = audio2 if dur2 <= dur1 else audio1
        max_samples = int(hard_cap_s * sr)
        if len(best) > max_samples:
            best = best[:max_samples]
        return best

    def synthesize_canonical(
        self,
        engine_slug: str,
        text: str,
        voice: str | None = None,
        rate: float = 1.0,
        instruct: str | None = None,
        out_format: str = "mp3",
        client_sock: socket.socket | None = None,
        cancel_check: Callable[[], bool] | None = None,
    ) -> tuple[bytes, dict[str, str]]:
        if engine_slug not in CANONICAL_ENGINES:
            raise HubHTTPError(
                404,
                "unknown_engine",
                f"Unknown engine '{engine_slug}'",
                error_type="not_found_error",
            )
        backend, fixed_model = CANONICAL_ENGINES[engine_slug]
        return self.synthesize(
            engine=backend,
            text=text,
            voice=voice,
            rate=rate,
            instruct=instruct,
            out_format=out_format,
            minimax_model=fixed_model if backend == "minimax" else None,
            client_sock=client_sock,
            cancel_check=cancel_check,
            strict_voice=True,
            engine_label=engine_slug,
        )

    def synthesize(
        self,
        engine: str,
        text: str,
        voice: str | None = None,
        rate: float = 1.0,
        instruct: str | None = None,
        out_format: str = "wav",
        minimax_model: str | None = None,
        client_sock: socket.socket | None = None,
        cancel_check: Callable[[], bool] | None = None,
        strict_voice: bool = False,
        engine_label: str | None = None,
    ) -> tuple[bytes, dict[str, str]]:
        norm_engine = (engine or "").strip().lower()
        if norm_engine in ("voxcpm", "voxcpm2"):
            norm_engine = "voxcpm2"
        elif norm_engine in ("qwen3", "qwen3_tts", "qwen3-tts"):
            norm_engine = "qwen3"
        elif norm_engine == "minimax":
            norm_engine = "minimax"
        else:
            raise ValueError(f"Unsupported engine '{engine}'. Expected 'voxcpm2', 'qwen3', or 'minimax'.")

        eff_label = engine_label or norm_engine
        fmt = "mp3" if (out_format or "wav").strip().lower() == "mp3" else "wav"
        rate = max(0.25, min(4.0, float(rate)))
        cleaned = (text or "").strip()
        default_sr = DEFAULT_SAMPLE_RATES[norm_engine]

        check_fn = cancel_check or (lambda: is_socket_disconnected(client_sock))

        # Checkpoint 1: disconnect check before voice resolution / queue wait
        if check_fn():
            raise ConnectionAbortedError("Client disconnected before queue wait")

        resolved_voice, voice_version, eff_instruct, eff_mm_model, voice_entry = self._resolve_voice(
            norm_engine=norm_engine,
            voice=voice,
            instruct=instruct,
            minimax_model=minimax_model,
            strict_voice=strict_voice,
            engine_label=eff_label,
            cancel_check=check_fn,
        )

        # Empty / punctuation-only guard (runs AFTER strict voice validation!)
        if not cleaned or not RE_SPOKEN.search(cleaned):
            silent_bytes = make_silence_audio(default_sr, response_format=fmt, duration_s=0.3)
            if _debug_text_logs_enabled():
                log.info(
                    "Guard silent audio: engine=%s voice=%s fmt=%s chars=%d text=%r",
                    norm_engine,
                    resolved_voice,
                    fmt,
                    len(cleaned),
                    cleaned[:30],
                )
            else:
                log.info(
                    "Guard silent audio: engine=%s voice=%s fmt=%s chars=%d",
                    norm_engine,
                    resolved_voice,
                    fmt,
                    len(cleaned),
                )
            return silent_bytes, {
                "X-TTS-Engine": norm_engine,
                "X-TTS-Voice": resolved_voice,
                "X-TTS-Voice-Version": voice_version,
                "X-TTS-Sample-Rate": str(default_sr),
                "X-TTS-Gen-Seconds": "0.000",
                "X-TTS-Audio-Seconds": "0.300",
                "X-TTS-Guarded": "1",
            }

        cache_key = (
            norm_engine,
            eff_mm_model,
            resolved_voice,
            voice_version,
            round(rate, 2),
            eff_instruct,
            fmt,
            cleaned,
        )

        is_owner = False
        cached: tuple[bytes, dict[str, str]] | None = None
        job: _InFlightJob | None = None
        with self._state_lock:
            cached = self._cache_get_unlocked(cache_key)
            if cached is None:
                existing = self._inflight.get(cache_key)
                if existing is not None:
                    existing.active_checks.append(check_fn)
                    job = existing
                else:
                    job = _InFlightJob(active_checks=[check_fn])
                    self._inflight[cache_key] = job
                    is_owner = True

        if cached is not None:
            log.info("TTS cache HIT | engine=%s voice=%s fmt=%s chars=%d", norm_engine, resolved_voice, fmt, len(cleaned))
            return cached

        assert job is not None

        if not is_owner:
            log.info("Coalescing duplicate in-flight TTS request | engine=%s voice=%s chars=%d", norm_engine, resolved_voice, len(cleaned))
            deadline = time.monotonic() + 115.0
            try:
                while not job.event.wait(timeout=0.05):
                    if check_fn():
                        raise ConnectionAbortedError("Client disconnected while waiting on coalesced job")
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Timed out waiting for coalesced TTS job")
            finally:
                with self._state_lock:
                    if check_fn in job.active_checks:
                        job.active_checks.remove(check_fn)
            if job.error is not None:
                raise job.error
            if job.result is None:
                raise TimeoutError("Timed out waiting for coalesced TTS job")
            data, hdrs = job.result
            out_hdrs = dict(hdrs)
            out_hdrs["X-TTS-Cache"] = "COALESCED"
            return data, out_hdrs

        try:
            # Cloud MiniMax path does NOT touch local Metal GPU lock
            if norm_engine == "minimax":
                try:
                    audio_bytes, hdrs = self._minimax.synthesize(
                        text=cleaned,
                        voice_id=resolved_voice,
                        rate=rate,
                        model_name=eff_mm_model,
                        out_format=fmt,
                        voice_version=voice_version,
                        cancel_check=lambda: job.all_disconnected(self._state_lock),
                    )
                except MiniMaxError as exc:
                    raise HubHTTPError(exc.status, exc.code, exc.message, exc.error_type) from exc
                self._cache_put(cache_key, audio_bytes, hdrs)
                job.result = (audio_bytes, hdrs)
                return audio_bytes, hdrs

            chunks = split_text_for_tts(cleaned, max_chars=180)
            if not chunks:
                silent_bytes = make_silence_audio(default_sr, response_format=fmt, duration_s=0.3)
                hdrs = {
                    "X-TTS-Engine": norm_engine,
                    "X-TTS-Voice": resolved_voice,
                    "X-TTS-Voice-Version": voice_version,
                    "X-TTS-Sample-Rate": str(default_sr),
                    "X-TTS-Gen-Seconds": "0.000",
                    "X-TTS-Audio-Seconds": "0.300",
                    "X-TTS-Guarded": "1",
                }
                job.result = (silent_bytes, hdrs)
                return silent_bytes, hdrs

            t_req = time.perf_counter()
            audio_parts: list[np.ndarray] = []
            sr = default_sr

            # Checkpoint 1b: before GPU lock queue wait
            if job.all_disconnected(self._state_lock):
                raise ConnectionAbortedError("Client disconnected before GPU queue wait")

            with self._gpu_lock:
                # Checkpoint 2: immediately after GPU lock acquisition
                if job.all_disconnected(self._state_lock):
                    log.info("Skipping stale disconnected queued request after GPU lock | engine=%s chars=%d", norm_engine, len(cleaned))
                    raise ConnectionAbortedError("Client disconnected while queued for GPU")

                model = self._ensure_loaded_locked(norm_engine)
                try:
                    sr = int(getattr(model, "sample_rate", default_sr))
                    t_gen = time.perf_counter()

                    if norm_engine == "voxcpm2":
                        assert voice_entry is not None and voice_entry.ref_wav is not None
                        ref_wav_path = str(voice_entry.ref_wav)
                        if not voice_entry.ref_wav.is_file():
                            raise HubHTTPError(
                                404,
                                "unknown_voice",
                                f"Reference audio removed for voice '{resolved_voice}'",
                                error_type="not_found_error",
                                extra={"engine": eff_label, "voice": resolved_voice},
                            )
                        ref_txt = (
                            voice_entry.ref_txt.read_text(encoding="utf-8").strip()
                            if (voice_entry.ref_txt is not None and voice_entry.ref_txt.is_file())
                            else None
                        )
                        for idx, (chunk_text, pause_s) in enumerate(chunks):
                            # Checkpoint 3: between chunks
                            if idx > 0 and job.all_disconnected(self._state_lock):
                                log.info("Aborting VoxCPM2 synthesis between chunks (%d/%d)", idx, len(chunks))
                                raise ConnectionAbortedError("Client disconnected between chunks")
                            part = self._generate_voxcpm2_chunk_locked(model, chunk_text, ref_wav_path, ref_txt, sr)
                            if part.size:
                                audio_parts.append(part)
                            if pause_s > 0:
                                audio_parts.append(np.zeros(int(sr * pause_s), dtype=np.float32))
                    else:
                        for idx, (chunk_text, pause_s) in enumerate(chunks):
                            # Checkpoint 3: between chunks
                            if idx > 0 and job.all_disconnected(self._state_lock):
                                log.info("Aborting Qwen3 synthesis between chunks (%d/%d)", idx, len(chunks))
                                raise ConnectionAbortedError("Client disconnected between chunks")
                            part = self._generate_qwen3_chunk_locked(model, chunk_text, resolved_voice, eff_instruct, sr)
                            if part.size:
                                audio_parts.append(part)
                            if pause_s > 0:
                                audio_parts.append(np.zeros(int(sr * pause_s), dtype=np.float32))

                    gen_s = time.perf_counter() - t_gen
                    self._last_used = time.monotonic()
                finally:
                    # Drop local reference INSIDE lock so engine swap never leaks 3GB Metal weights!
                    model = None
                    clear_mlx_cache()

            full_audio = np.concatenate(audio_parts) if audio_parts else np.zeros(int(sr * 0.3), dtype=np.float32)
            raw_audio_s = len(full_audio) / float(sr)
            wav_bytes = float_audio_to_wav_bytes(full_audio, sr)
            out_bytes = transcode_wav(wav_bytes, sample_rate=sr, rate=rate, out_format=fmt)
            out_audio_s = raw_audio_s / rate

            total_s = time.perf_counter() - t_req
            log.info(
                "TTS ok | engine=%s voice=%s fmt=%s chars=%d chunks=%d rate=%.2fx gen=%.2fs total=%.2fs audio=%.2fs",
                norm_engine,
                resolved_voice,
                fmt,
                len(cleaned),
                len(chunks),
                rate,
                gen_s,
                total_s,
                out_audio_s,
            )
            hdrs = {
                "X-TTS-Engine": norm_engine,
                "X-TTS-Voice": resolved_voice,
                "X-TTS-Voice-Version": voice_version,
                "X-TTS-Sample-Rate": str(sr),
                "X-TTS-Gen-Seconds": f"{gen_s:.3f}",
                "X-TTS-Audio-Seconds": f"{out_audio_s:.3f}",
                "X-TTS-Cache": "MISS",
            }
            self._cache_put(cache_key, out_bytes, hdrs)
            job.result = (out_bytes, hdrs)
            return out_bytes, hdrs
        except BaseException as exc:
            job.error = exc
            raise
        finally:
            with self._state_lock:
                if check_fn in job.active_checks:
                    job.active_checks.remove(check_fn)
                self._inflight.pop(cache_key, None)
            job.event.set()

    def health(self) -> dict[str, Any]:
        idle_s = round(time.monotonic() - self._last_used, 1) if (self._loaded_engine and self._last_used) else None
        active_mb, cache_mb = get_mlx_memory_mb()
        vox_voices = [v.id for v in scan_voxcpm2_voices(self.voices_dir)]
        with self._state_lock:
            cache_len = len(self._cache)
            inflight_len = len(self._inflight)
        return {
            "ok": True,
            "loaded_engine": self._loaded_engine,
            "idle_seconds": idle_s,
            "idle_unload_seconds": self.idle_unload_seconds,
            "active_memory_mb": active_mb,
            "cache_memory_mb": cache_mb,
            "response_cache_items": cache_len,
            "inflight_jobs": inflight_len,
            "endpoints": [
                "/health",
                "/tts",
                "/v1/audio/speech",
                "/v1/models",
                "/v1/voices",
                "/unload",
                "/engines/voxcpm2/v1/audio/voices",
                "/engines/voxcpm2/v1/audio/speech",
                "/engines/qwen3/v1/audio/voices",
                "/engines/qwen3/v1/audio/speech",
                "/engines/minimax-turbo/v1/audio/voices",
                "/engines/minimax-turbo/v1/audio/speech",
                "/engines/minimax-hd/v1/audio/voices",
                "/engines/minimax-hd/v1/audio/speech",
            ],
            "voices": {
                "voxcpm2": vox_voices,
                "qwen3": [v.id for v in QWEN3_VOICE_ENTRIES],
                "minimax_aliases": list(MINIMAX_VOICE_ALIASES.keys()),
                "anx_openai_buttons": {
                    k: {"engine": v[0], "voice": v[1], "label": v[2]} for k, v in ANX_OPENAI_VOICE_MAP.items()
                },
            },
        }

    def force_unload(self) -> dict[str, Any]:
        with self._gpu_lock:
            self._unload_locked(reason="manual")
        return self.health()
