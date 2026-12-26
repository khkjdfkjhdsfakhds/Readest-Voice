"""Audio processing, text splitting, transcoding, and socket disconnect helpers."""

from __future__ import annotations

import io
import re
import select
import shutil
import socket
import subprocess
import wave
from pathlib import Path
from typing import Any

import numpy as np

FFMPEG_BIN = (
    "/opt/homebrew/bin/ffmpeg"
    if Path("/opt/homebrew/bin/ffmpeg").exists()
    else (shutil.which("ffmpeg") or "ffmpeg")
)

RE_SPOKEN = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7afA-Za-z0-9]")
RE_CJK = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff\uac00-\ud7af]")
RE_EN_WORD = re.compile(r"[A-Za-z]+")
RE_DIGIT = re.compile(r"\d")
RE_SENT_SPLIT = re.compile(r"(?<=[。！？!?；;…])\s*")
RE_TERMINAL_PUNCT = re.compile(r"[。！？!?….;；][\s”’\"'）)\]】》]*$")
RE_ANX_SPEED = re.compile(r"(?im)^\s*Please\s+speak\s+at\s+a\s+speed\s+of\s+([0-9]+(?:\.[0-9]+)?)x\.?\s*$")
RE_ANX_PITCH = re.compile(r"(?im)^\s*Please\s+use\s+a\s+pitch\s+of\s+([0-9]+(?:\.[0-9]+)?)x\.?\s*$")


def is_socket_disconnected(sock: socket.socket | None) -> bool:
    """Non-blocking check whether remote HTTP peer already closed the TCP connection."""
    if sock is None:
        return False
    try:
        r, _, _ = select.select([sock], [], [], 0.0)
        if not r:
            return False
        peek = sock.recv(1, socket.MSG_PEEK)
        return len(peek) == 0
    except OSError:
        return True


def estimate_spoken_units(text: str) -> float:
    cjk = len(RE_CJK.findall(text))
    words = len(RE_EN_WORD.findall(text))
    digits = len(RE_DIGIT.findall(text))
    return max(1.0, cjk + words * 1.6 + digits * 0.7)


def normalize_tts_chunk(text: str) -> str:
    """Ensure short/title lines have a clean terminal punctuation cue so EOS fires reliably."""
    s = text.strip()
    if not s:
        return s
    if not RE_TERMINAL_PUNCT.search(s):
        s = s.rstrip("，,、：:") + "。"
    return s


def trim_audio_edges_rms(
    audio: np.ndarray,
    sample_rate: int,
    max_lead_s: float = 0.10,
    max_tail_s: float = 0.22,
    db_thresh: float = -38.0,
) -> np.ndarray:
    """Trim excessive leading/trailing near-silence while keeping natural breathing edges."""
    arr = np.asarray(audio, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return arr
    win = max(1, int(sample_rate * 0.02))
    hop = max(1, int(sample_rate * 0.01))
    if arr.size <= win:
        return arr
    n_frames = 1 + (arr.size - win) // hop
    frames = np.lib.stride_tricks.as_strided(
        arr,
        shape=(n_frames, win),
        strides=(arr.strides[0] * hop, arr.strides[0]),
    )
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-12)
    thresh = 10.0 ** (db_thresh / 20.0)
    voiced = np.where(rms >= thresh)[0]
    if voiced.size == 0:
        return arr[: min(arr.size, int(sample_rate * 0.3))]
    start = max(0, int(voiced[0] * hop - max_lead_s * sample_rate))
    end = min(arr.size, int(voiced[-1] * hop + win + max_tail_s * sample_rate))
    return arr[start:end]


def float_audio_to_wav_bytes(audio: np.ndarray, sample_rate: int) -> bytes:
    """Encode float32 [-1, 1] mono audio into standard 16-bit PCM RIFF WAV bytes."""
    arr = np.asarray(audio, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        arr = np.zeros(int(sample_rate * 0.3), dtype=np.float32)
    arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    if peak > 1.0:
        arr = arr / peak
    pcm16 = np.clip(arr * 32767.0, -32768.0, 32767.0).astype(np.int16)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def build_atempo_filter(rate: float) -> str:
    """Chain ffmpeg atempo filters safely for any rate in [0.25, 4.0]."""
    rate = max(0.25, min(4.0, rate))
    parts: list[str] = []
    rem = rate
    while rem > 2.0:
        parts.append("atempo=2.0")
        rem /= 2.0
    while rem < 0.5:
        parts.append("atempo=0.5")
        rem /= 0.5
    parts.append(f"atempo={rem:.4f}")
    return ",".join(parts)


def transcode_wav(wav_bytes: bytes, sample_rate: int, rate: float = 1.0, out_format: str = "wav") -> bytes:
    """Single-pass ffmpeg speed scaling (atempo) and/or MP3 encoding."""
    need_tempo = abs(rate - 1.0) >= 0.02
    if not need_tempo and out_format == "wav":
        return wav_bytes

    cmd = [FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0"]
    if need_tempo:
        cmd.extend(["-filter:a", build_atempo_filter(rate)])
    if out_format == "mp3":
        cmd.extend(["-ar", str(int(sample_rate)), "-ac", "1", "-c:a", "libmp3lame", "-b:a", "160k", "-f", "mp3", "pipe:1"])
    else:
        cmd.extend(["-ar", str(int(sample_rate)), "-ac", "1", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"])

    proc = subprocess.run(cmd, input=wav_bytes, capture_output=True, timeout=45, check=True)
    return proc.stdout


def make_silence_audio(sample_rate: int, response_format: str = "wav", duration_s: float = 0.3) -> bytes:
    samples = np.zeros(int(sample_rate * duration_s), dtype=np.float32)
    wav_bytes = float_audio_to_wav_bytes(samples, sample_rate)
    if response_format == "mp3":
        return transcode_wav(wav_bytes, sample_rate=sample_rate, rate=1.0, out_format="mp3")
    return wav_bytes


def split_text_for_tts(text: str, max_chars: int = 180) -> list[tuple[str, float]]:
    """Split long multi-paragraph text into safe chunks with trailing pause durations."""
    paragraphs = [p.strip() for p in re.split(r"\n+", text.replace("\r\n", "\n")) if p.strip()]
    chunks: list[tuple[str, float]] = []
    for p_idx, para in enumerate(paragraphs):
        if not RE_SPOKEN.search(para):
            continue
        if len(para) <= max_chars:
            pause = 0.35 if p_idx < len(paragraphs) - 1 else 0.0
            chunks.append((para, pause))
            continue

        sentences = [s.strip() for s in RE_SENT_SPLIT.split(para) if s.strip()]
        buf = ""
        para_chunks: list[str] = []
        for sent in sentences:
            if not buf:
                buf = sent
            elif len(buf) + len(sent) <= max_chars:
                buf += sent
            else:
                para_chunks.append(buf)
                buf = sent
        if buf:
            para_chunks.append(buf)

        final_para_chunks: list[str] = []
        for c in para_chunks:
            if len(c) <= max_chars + 40:
                final_para_chunks.append(c)
            else:
                parts = re.split(r"(?<=[，,、：:])", c)
                sub = ""
                for part in parts:
                    if not sub:
                        sub = part
                    elif len(sub) + len(part) <= max_chars:
                        sub += part
                    else:
                        final_para_chunks.append(sub.strip())
                        sub = part
                if sub.strip():
                    final_para_chunks.append(sub.strip())

        for c_idx, c in enumerate(final_para_chunks):
            if not RE_SPOKEN.search(c):
                continue
            is_last_in_para = c_idx == len(final_para_chunks) - 1
            is_last_overall = is_last_in_para and (p_idx == len(paragraphs) - 1)
            pause = 0.0 if is_last_overall else (0.35 if is_last_in_para else 0.18)
            chunks.append((c, pause))

    return chunks


def parse_openai_instructions_and_speed(
    raw_instructions: str | None,
    raw_speed: Any,
) -> tuple[float, str | None]:
    """Extract speed (OpenAI numeric OR Anx Reader instructions text) and strip English speed/pitch lines."""
    cleaned_instr = (raw_instructions or "").strip()
    rate: float | None = None

    if raw_speed is not None and raw_speed != "":
        try:
            rate = float(raw_speed)
        except (TypeError, ValueError):
            rate = None

    if cleaned_instr:
        m = RE_ANX_SPEED.search(cleaned_instr)
        if m and rate is None:
            try:
                rate = float(m.group(1))
            except ValueError:
                pass
        cleaned_instr = RE_ANX_SPEED.sub("", cleaned_instr)
        cleaned_instr = RE_ANX_PITCH.sub("", cleaned_instr)
        cleaned_instr = "\n".join(line.strip() for line in cleaned_instr.splitlines() if line.strip())

    final_rate = max(0.25, min(4.0, rate if rate is not None else 1.0))
    return final_rate, (cleaned_instr or None)
