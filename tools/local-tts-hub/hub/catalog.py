"""Voice catalogs (VoxCPM2 dynamic scanner, Qwen3 fixed catalog, MiniMax live bridge)."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class VoiceEntry:
    id: str
    name: str
    lang: str
    gender: str | None
    version: str
    ref_wav: Path | None = None
    ref_txt: Path | None = None
    default_instruct: str = ""

    def to_api_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "lang": self.lang,
            "gender": self.gender,
            "version": self.version,
        }


# Known built-in VoxCPM2 reference voices: stem -> (Chinese label, gender, lang)
KNOWN_VOXCPM2_METADATA: dict[str, tuple[str, str | None, str]] = {
    "voxcpm2_girl_sweet": ("清甜少女音", "female", "zh-CN"),
}

RE_HAS_CJK = re.compile(r"[\u4e00-\u9fff]")
RE_FEMALE_ZH = re.compile(
    r"(?:女声|女性|少女|御姐|姐姐|学姐|学妹|闺蜜|大婶|空姐|小姐|阿姨|奶奶|姑娘|女孩|女童|甜心|萌妹|淑女|女士|女主持|主播女|女)"
)
RE_MALE_ZH = re.compile(
    r"(?:男声|男性|青年|大叔|少年|男孩|男童|先生|学长|学弟|弟弟|男友|少爷|大爷|小哥|竹马|爷爷|绅士|帅哥|小伙|老翁|男主持|主播男|男)"
)
RE_FEMALE_EN_TOKENS = {
    "female",
    "woman",
    "women",
    "girl",
    "lady",
    "queen",
    "princess",
    "sister",
    "miss",
    "antie",
    "auntie",
    "bestie",
    "shaonv",
    "yujie",
    "tianmei",
    "chengshu",
    "xuemei",
    "xuejie",
    "mengmei",
    "xiaoling",
    "f",
}
RE_MALE_EN_TOKENS = {
    "male",
    "man",
    "boy",
    "gentleman",
    "king",
    "prince",
    "uncle",
    "brother",
    "qingse",
    "jingying",
    "badao",
    "didi",
    "xuedi",
    "nanyou",
    "xiongzhang",
    "shaoye",
    "m",
}


def infer_gender(voice_id: str, voice_name: str = "", extra_text: str = "") -> str | None:
    """Infer 'female' or 'male' safely without matching 'man' inside 'Mandarin'."""
    id_str = str(voice_id or "")
    name_str = str(voice_name or "")
    desc_str = str(extra_text or "")

    # 1. Explicit (F)/(M) markers including fullwidth parentheses
    if re.search(r"[\(（]\s*F\s*[\)）]", id_str, re.IGNORECASE):
        return "female"
    if re.search(r"[\(（]\s*M\s*[\)）]", id_str, re.IGNORECASE):
        return "male"

    # 2. Chinese keywords in display name (most reliable)
    if RE_FEMALE_ZH.search(name_str):
        return "female"
    if RE_MALE_ZH.search(name_str):
        return "male"

    # 3. English tokens in voice_id after removing language prefixes that contain 'man'
    stripped_id = re.sub(r"Chinese\s*\(Mandarin\)|Mandarin|Cantonese", " ", id_str, flags=re.IGNORECASE)
    tokens = {t.lower() for t in re.split(r"[^A-Za-z0-9]+", stripped_id) if t}
    if tokens & RE_FEMALE_EN_TOKENS:
        return "female"
    if tokens & RE_MALE_EN_TOKENS:
        return "male"

    # 4. Fallback to description text if provided by upstream API
    if desc_str:
        if RE_FEMALE_ZH.search(desc_str):
            return "female"
        if RE_MALE_ZH.search(desc_str):
            return "male"
    return None


def compute_voxcpm2_version(wav_path: Path, txt_path: Path | None, meta_path: Path | None = None) -> str:
    """Compute a deterministic SHA-256 fingerprint over reference .wav, optional .txt, and optional .json sidecar."""
    h = hashlib.sha256()
    wav_bytes = wav_path.read_bytes()
    h.update(b"wav:")
    h.update(str(len(wav_bytes)).encode("ascii"))
    h.update(b":")
    h.update(wav_bytes)
    h.update(b"\x00txt:")
    if txt_path is not None and txt_path.is_file():
        txt_bytes = txt_path.read_bytes()
        h.update(b"1:")
        h.update(str(len(txt_bytes)).encode("ascii"))
        h.update(b":")
        h.update(txt_bytes)
    else:
        h.update(b"0")
    eff_meta = meta_path if meta_path is not None else wav_path.with_suffix(".json")
    h.update(b"\x00meta:")
    if eff_meta.is_file():
        meta_bytes = eff_meta.read_bytes()
        h.update(b"1:")
        h.update(str(len(meta_bytes)).encode("ascii"))
        h.update(b":")
        h.update(meta_bytes)
    else:
        h.update(b"0")
    return h.hexdigest()


def scan_voxcpm2_voices(voices_dir: Path) -> list[VoiceEntry]:
    """Dynamically scan voices/*.wav and return VoxCPM2 voice entries with SHA-256 versions."""
    if not voices_dir.exists() or not voices_dir.is_dir():
        return []

    wav_files = [
        p
        for p in voices_dir.iterdir()
        if p.is_file() and p.suffix.lower() == ".wav" and not p.name.startswith(".")
    ]
    wav_files.sort(key=lambda p: (0 if p.stem == "voxcpm2_girl_sweet" else 1, p.stem.lower()))

    entries: list[VoiceEntry] = []
    for wav_path in wav_files:
        stem = wav_path.stem
        txt_path = wav_path.with_suffix(".txt")
        meta_path = wav_path.with_suffix(".json")

        known = KNOWN_VOXCPM2_METADATA.get(stem)
        if known:
            label, gender, lang = known
        else:
            clean_stem = re.sub(r"^voxcpm2[_-]+", "", stem, flags=re.IGNORECASE) or stem
            label = clean_stem if RE_HAS_CJK.search(clean_stem) else f"自定义音色 · {clean_stem}"
            gender = infer_gender(stem, label)
            lang = "zh-CN"

        if meta_path.is_file():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                if isinstance(meta, dict):
                    if isinstance(meta.get("name"), str) and meta["name"].strip():
                        label = meta["name"].strip()
                    if isinstance(meta.get("lang"), str) and meta["lang"].strip():
                        lang = meta["lang"].strip()
                    if meta.get("gender") in ("female", "male", None):
                        gender = meta["gender"]
            except Exception:
                pass

        version = compute_voxcpm2_version(
            wav_path,
            txt_path if txt_path.is_file() else None,
            meta_path if meta_path.is_file() else None,
        )
        entries.append(
            VoiceEntry(
                id=stem,
                name=label,
                lang=lang,
                gender=gender,
                version=version,
                ref_wav=wav_path,
                ref_txt=txt_path if txt_path.is_file() else None,
            )
        )
    return entries


QWEN3_VOICE_ENTRIES: tuple[VoiceEntry, ...] = (
    VoiceEntry(
        id="Serena",
        name="Serena · 温润女声",
        lang="zh-CN",
        gender="female",
        version="qwen3-v1",
        default_instruct="自然亲切、咬字清晰、节奏沉稳，像温柔的有声书主播一样朗读",
    ),
    VoiceEntry(
        id="Vivian",
        name="Vivian · 明亮女声",
        lang="zh-CN",
        gender="female",
        version="qwen3-v1",
        default_instruct="咬字清脆、节奏明快、有抑扬顿挫，像优质科普视频旁白一样朗读",
    ),
    VoiceEntry(
        id="Dylan",
        name="Dylan · 松弛男声",
        lang="zh-CN",
        gender="male",
        version="qwen3-v1",
        default_instruct="自然随和、语速适中、停顿舒服，像朋友聊天或播客主播一样朗读",
    ),
    VoiceEntry(
        id="Uncle_Fu",
        name="Uncle_Fu · 醇厚大叔",
        lang="zh-CN",
        gender="male",
        version="qwen3-v1",
        default_instruct="沉稳自然、有磁性，像纪录片或长视频解说一样娓娓道来",
    ),
    VoiceEntry(
        id="Eric",
        name="Eric · 四川男声",
        lang="zh-CN",
        gender="male",
        version="qwen3-v1",
        default_instruct="轻松自然、亲切生动，带地道四川风味自然朗读",
    ),
)

QWEN3_VOICES_BY_LOWER: dict[str, VoiceEntry] = {v.id.lower(): v for v in QWEN3_VOICE_ENTRIES}

# Legacy MiniMax shortcuts & Anx Reader 9-button mapping (preserved untouched for /v1/audio/speech)
MINIMAX_VOICE_ALIASES: dict[str, str] = {
    "girl": "female-shaonv",
    "shaonv": "female-shaonv",
    "crisp": "Chinese (Mandarin)_Crisp_Girl",
    "crisp_girl": "Chinese (Mandarin)_Crisp_Girl",
    "warm": "Chinese (Mandarin)_Warm_Girl",
    "warm_girl": "Chinese (Mandarin)_Warm_Girl",
    "soft": "Chinese (Mandarin)_Soft_Girl",
    "soft_girl": "Chinese (Mandarin)_Soft_Girl",
    "tianmei": "Chinese (Mandarin)_Sweet_Lady",
    "sweet": "Chinese (Mandarin)_Sweet_Lady",
    "sweet_lady": "Chinese (Mandarin)_Sweet_Lady",
    "wise": "Chinese (Mandarin)_Wise_Women",
    "jiejie": "Chinese (Mandarin)_Wise_Women",
    "wise_women": "Chinese (Mandarin)_Wise_Women",
    "gentle": "Chinese (Mandarin)_Gentle_Senior",
    "xuejie": "Chinese (Mandarin)_Gentle_Senior",
    "yujie": "female-yujie",
    "default": "Chinese (Mandarin)_Crisp_Girl",
}

ANX_OPENAI_VOICE_MAP: dict[str, tuple[str, str, str]] = {
    "alloy": ("voxcpm2", "voxcpm2_girl_sweet", "VoxCPM2 48kHz · 清甜少女音 (本机离线默认)"),
    "nova": ("qwen3", "Serena", "Qwen3-TTS · Serena 温润女声 (本机离线)"),
    "shimmer": ("qwen3", "Vivian", "Qwen3-TTS · Vivian 明亮科普女声 (本机离线)"),
    "onyx": ("qwen3", "Dylan", "Qwen3-TTS · Dylan 松弛北方男声 (本机离线)"),
    "echo": ("qwen3", "Uncle_Fu", "Qwen3-TTS · Uncle_Fu 醇厚大叔男声 (本机离线)"),
    "fable": ("qwen3", "Eric", "Qwen3-TTS · Eric 四川方言男声 (本机离线)"),
    "coral": ("minimax", "Chinese (Mandarin)_Wise_Women", "MiniMax 2.8 · 阅历姐姐 (云端在线)"),
    "sage": ("minimax", "Chinese (Mandarin)_Crisp_Girl", "MiniMax 2.8 · 清脆少女 (云端在线)"),
    "ash": ("minimax", "female-shaonv", "MiniMax 2.8 · 少女音色 (云端在线)"),
}


def resolve_openai_route(model: str | None, voice: str | None) -> tuple[str, str, str | None]:
    """Legacy OpenAI route resolver for Anx Reader `/v1/audio/speech` backward compatibility."""
    m_raw = (model or "").strip()
    m_low = m_raw.lower()
    v_raw = (voice or "").strip()
    v_low = v_raw.lower()

    def pick_minimax_model() -> str:
        if m_low.startswith("speech-2.8"):
            return m_raw
        if "hd" in m_low and ("minimax" in m_low or "speech" in m_low):
            return "speech-2.8-hd"
        return "speech-2.8-turbo"

    def resolve_minimax_voice(token: str) -> str:
        t = token.strip()
        if not t:
            return MINIMAX_VOICE_ALIASES["default"]
        return MINIMAX_VOICE_ALIASES.get(t.lower(), t)

    # 1. Explicit voice prefix routing (`minimax:...`, `qwen3:...`, `voxcpm2:...`)
    if v_low.startswith("minimax:"):
        sub = v_raw.split(":", 1)[1].strip()
        mm_model = pick_minimax_model()
        if sub.lower().startswith("hd:"):
            mm_model = "speech-2.8-hd"
            sub = sub.split(":", 1)[1].strip()
        elif sub.lower().startswith("turbo:"):
            mm_model = "speech-2.8-turbo"
            sub = sub.split(":", 1)[1].strip()
        return "minimax", resolve_minimax_voice(sub), mm_model

    if v_low.startswith("qwen3:") or v_low.startswith("qwen:"):
        sub = v_raw.split(":", 1)[1].strip().lower()
        entry = QWEN3_VOICES_BY_LOWER.get(sub, QWEN3_VOICES_BY_LOWER["serena"])
        return "qwen3", entry.id, None

    if v_low.startswith("voxcpm"):
        return "voxcpm2", "voxcpm2_girl_sweet", None

    # 2. Explicit MiniMax model (`speech-2.8-*`, `minimax*`)
    if m_low.startswith("speech-2.8") or m_low.startswith("minimax"):
        if v_low in ANX_OPENAI_VOICE_MAP and ANX_OPENAI_VOICE_MAP[v_low][0] == "minimax":
            return "minimax", ANX_OPENAI_VOICE_MAP[v_low][1], pick_minimax_model()
        return "minimax", resolve_minimax_voice(v_raw), pick_minimax_model()

    # 3. Explicit Qwen3 speaker names
    if v_low in QWEN3_VOICES_BY_LOWER:
        return "qwen3", QWEN3_VOICES_BY_LOWER[v_low].id, None

    # 4. Explicit VoxCPM2 friendly names
    if v_low in ("voxcpm2_girl_sweet", "girl", "sweet_girl", "voxcpm2"):
        return "voxcpm2", "voxcpm2_girl_sweet", None

    # 5. Anx Reader 1-click built-in OpenAI voice picker buttons
    if v_low in ANX_OPENAI_VOICE_MAP:
        eng, v_id, _ = ANX_OPENAI_VOICE_MAP[v_low]
        return eng, v_id, (pick_minimax_model() if eng == "minimax" else None)

    # 6. Model-name fallback if voice was custom/blank
    if "qwen" in m_low:
        return "qwen3", "Serena", None
    if "voxcpm" in m_low:
        return "voxcpm2", "voxcpm2_girl_sweet", None

    # 7. Default: VoxCPM2 48kHz locked sweet-girl voice
    return "voxcpm2", "voxcpm2_girl_sweet", None
