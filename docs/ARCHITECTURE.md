# Readest Voice Architecture Guide

This document maps the Readest Voice customizations on top of upstream `readest/readest` (`main`) and the `packages/foliate-js` submodule.

## Repository & Branch Structure

- **Main repository**: repository root (`.`)
  - `main`: tracks upstream `readest/readest` (`origin/main`)
  - `feat/readest-voice-fast-tts`: active Readest Voice integration branch
- **Submodule**: `packages/foliate-js`
  - Checked out at custom commit `cd380a8` (`feat(tts): add grapheme-safe CJK long-sentence clause splitting option`) on top of upstream `readest/foliate-js` (`aca4f88`).
  - Keep `packages/foliate-js` synced to its own fork remote before pushing the superproject (see [HANDOFF.md](HANDOFF.md)).
- **Local-only folders (never committed)**:
  - `local-references/` — visual reference screenshots for UI/UX alignment (gitignored).
  - `~/.local/share/koodo-local-tts/` — deployed Python MLX hub runtime, `.venv`, `hf_cache/`, `voices/`, `credentials.json`, and logs.

---

## Core Subsystems

### 1. Standalone macOS Packaging & Build Flag

- `apps/readest-app/src-tauri/tauri.macos-voice.conf.json`: defines `Readest Voice` with isolated identifier `com.readest.voice.local` and disabled updater artifact generation.
- `apps/readest-app/package.json`:
  - `build:macos-voice`: builds macOS `.app` bundle with `NEXT_PUBLIC_VOICE_APP_LOCAL=true`, `NEXT_PUBLIC_DISABLE_UPDATER=true`, `READEST_DISABLE_UPDATER=1`, `CARGO_PROFILE_RELEASE_STRIP=none`.
- `apps/readest-app/src/utils/voiceApp.ts`: exposes `isVoiceAppLocal()`.
- `apps/readest-app/src/helpers/updater.ts` & `apps/readest-app/src/utils/access.ts`: disables upstream updater checks in Voice builds and unlocks `isCustomTTSAllowed` independently of paid tiers.

### 2. Local Multi-Engine MLX & MiniMax Hub (`tools/local-tts-hub/`)

- **Entrypoint**: `tools/local-tts-hub/server.py` (LaunchAgent `com.local.koodo-mlx-tts`, `127.0.0.1:18765`)
- **Modules**:
  - `tools/local-tts-hub/hub/catalog.py`: scans `voices/*.wav` + `.txt` with SHA-256 reference fingerprints (VoxCPM2), provides Qwen3 voices, and exposes MiniMax Chinese voice catalog (`zh-CN`, `zh-HK`).
  - `tools/local-tts-hub/hub/manager.py`: model lifecycle, idle auto-unload, per-engine dispatch, disconnect cancellation checks, and `/engines/{voxcpm2,qwen3,minimax-turbo,minimax-hd}/v1/audio/{voices,speech}` routing (HTTP `404` + `unknown_voice` for missing voices).
  - `tools/local-tts-hub/hub/minimax.py`: MiniMax Speech 2.8 Turbo/HD integration reading credentials from `~/.local/share/koodo-local-tts/credentials.json` (never committed).
  - `tools/local-tts-hub/hub/audio.py`: WAV/PCM normalization, short-utterance guarding, and timing helpers.
  - `tools/local-tts-hub/deploy.sh`: atomically syncs `server.py` and `hub/` into `~/.local/share/koodo-local-tts/` while preserving `.venv/`, `hf_cache/`, `voices/`, `credentials.json`, and logs, optionally restarting the LaunchAgent.
- **Tests**: `tools/local-tts-hub/tests/` (`test_hub_engines.py`, `test_hub_reliability.py`, `test_deploy.py`, `helpers.py`).

### 3. TTS Engine, Highlight Tracking, Volume & Default Voice (`apps/readest-app/src/`)

- **CJK Clause Segmentation**:
  - `packages/foliate-js/tts.js`: adds `{ maxClauseLength }` option in `getSegmenter` -> `splitLongCJKClauses()` + `alignSafeCut()` (`Intl.Segmenter` grapheme-safe splitting along CJK punctuation `[；：，、]|——|……`).
  - `apps/readest-app/src/services/tts/TTSController.ts`: applies `isVoiceAppLocal() ? { maxClauseLength: 45 } : undefined` uniformly across all `new TTS(...)` / `getSentences(...)` call sites; manages `selectedVoice`, `pendingVoice`, `audibleVoice`, global default resolution, rollback on failed switches, and `jumpToRange(...)` (`'ok' | 'cancelled' | 'no-text'`).
  - `apps/readest-app/src/services/tts/gap.ts`: shortens mid-sentence CJK clause gaps (`0.35x`) when `isVoiceAppLocal()` is true.
- **Buffered Playback & Progress**:
  - `apps/readest-app/src/services/tts/BufferedTTSClient.ts`: implements monotonic `getChunkProgress()` bound to `#audibleMarkName` for accurate cross-page auto-turn, caps loopback lookahead, applies global default on init/downloads, and cancels superseded switches.
  - `apps/readest-app/src/services/tts/WebAudioPlayer.ts`: Sonic time-stretch speed control (client-side, zero extra synthesis cost) + lazy `#masterGain` in-app volume (`0`–`1`) isolated from per-chunk resume fade ramps.
  - `apps/readest-app/src/services/tts/WebSpeechClient.ts`, `apps/readest-app/src/services/tts/mediaOverlay/MediaOverlayClient.ts`, `apps/readest-app/src/services/tts/voicePreview.ts`: wire live volume updates.
- **Preferences & Privacy Lock**:
  - `apps/readest-app/src/services/tts/TTSUtils.ts`: stores favorites, global default voice (`getGlobalDefaultVoice`, `setGlobalDefaultVoice`, `clearGlobalDefaultVoice`), and app TTS volume (`getVolume`, `setVolume`, `subscribePreferences`).
  - `apps/readest-app/src/services/tts/localVoicePrivacy.ts`: `local-voxcpm2` / `local-qwen3` fail-closed guards, safe cloud preview sample sentence, custom voice refresh bus, and error formatting.
  - `apps/readest-app/src/services/tts/providers/openaiCompatible.ts`: loopback dispatch URL validation (`assertLocalOnlyDispatchUrl`), zero blind MiniMax retries, and strict voice list handling.
  - `apps/readest-app/src/services/tts/ttsDownloadManager.ts`: preserves privacy lock and default voice during offline downloads.
- **Reader Hook**:
  - `apps/readest-app/src/app/reader/hooks/useTTSControl.ts`: coordinates play/pause/jump, auto-re-engagement of page follow (`reengageFollow`, `resumePageFollowRef`), `handleReadFromCurrentPage()`, and fast latest-wins voice switching.

### 4. Reader & Voice UI (`apps/readest-app/src/app/reader/components/`)

- **Voice Controls**:
  - `apps/readest-app/src/app/reader/components/tts/TTSControl.tsx`: renders `VoiceControlDashboard` instead of `TTSPlayerSheet` when `isVoiceAppLocal()`.
  - `apps/readest-app/src/app/reader/components/tts/VoiceControlDashboard.tsx`: bottom-centered floating dashboard (header with `Read from Current Page` + settings, 6-button transport, speed slider & presets, volume slider & mute, sleep timer chips, favorites strip, scrollable service tabs via `src/components/tts/VoiceServiceTabs.tsx`, search/gender filters, `src/components/tts/VoiceList.tsx` with preview / set default / favorite).
  - `apps/readest-app/src/app/reader/components/tts/TTSMiniPlayer.tsx`: upgraded compact bar showing current voice pill, speed pill, and stop button (replacing the misleading highlight-pencil trigger on the left).
- **Reader Typography, Layout, Click Zones & Toolbar**:
  - `apps/readest-app/src/services/settingsService.ts` (`getVoiceDefaultViewSettings`) & `apps/readest-app/src/styles/themes.ts` (`paper` theme): Voice build reading defaults.
  - `apps/readest-app/src/app/reader/components/FoliateViewer.tsx`: applies renderer attributes (`margin-*`, `gap`, `column-gap`, `max-inline-size`, `max-column-count`, `animated`), scroll margins, and layout invalidation.
  - `apps/readest-app/src/app/reader/hooks/usePagination.ts`: click zone math (`getClickZone`, `isCenterZone`, `resolveTurnSide`), mouse wheel paging, and single-click HUD toggle (`setHoveredBookKey`).
  - `apps/readest-app/src/app/reader/components/annotator/Annotator.tsx`: selection context menu and `handleSpeakText(oneTime: boolean)`.
  - `apps/readest-app/src/app/reader/components/footerbar/{FooterBar,DesktopFooterBar,MobileFooterBar,FontLayoutPanel}.tsx` & `apps/readest-app/src/app/reader/components/HeaderBar.tsx`: click-triggered header/footer toolbars.

### 5. Document Import Pipeline

- `apps/readest-app/src/utils/txt.ts`: resilient Chinese GB18030 decoding, corrupted-byte handling, and `\r\n`/`\r` normalization across both standard (`<= 8 MiB`) and streaming (`> 8 MiB`) TXT paths.
- `apps/readest-app/src/services/send/conversion/convertToEpub.ts`: `.docx` to EPUB conversion preserving embedded images as EPUB manifest assets.

---

## Verification & Development Commands

```bash
# 1. Frontend typecheck & lint
pnpm --filter @readest/readest-app lint

# 2. Full unit suite (Vitest)
pnpm --filter @readest/readest-app test:pr:web:unit

# 3. Targeted TTS UI & controller tests
pnpm --filter @readest/readest-app exec dotenv -e .env -e .env.test.local -- vitest run \
  src/__tests__/components/tts/VoiceControlDashboard.test.tsx \
  src/__tests__/services/tts-clause-and-follow.test.ts \
  src/__tests__/services/tts-volume-and-default.test.ts

# 4. Local Python MLX hub tests
~/.local/share/koodo-local-tts/.venv/bin/python -m unittest discover -s tools/local-tts-hub/tests

# 5. Build standalone Readest Voice.app
pnpm --filter @readest/readest-app build:macos-voice
```
