# Readest Voice Architecture Guide

This document maps the Readest Voice customizations on top of upstream `readest/readest` (`main`) and the `packages/foliate-js` submodule.

## Repository & Branch Structure

- **Main repository**: repository root (`.`)
  - `main`: tracks upstream `readest/readest` (`origin/main`)
  - `feat/readest-voice-fast-tts`: active Readest Voice integration branch
- **Submodule**: `packages/foliate-js`
  - Checked out at custom commit `d58ba3b` (`feat(tts): add grapheme-safe CJK long-sentence clause splitting option`) on top of upstream `readest/foliate-js` (`aca4f88`).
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

All Phase 3 desktop WeRead-aligned controls and reading layout adjustments are strictly gated behind `isVoiceAppLocal()` so upstream non-Voice builds keep their original UI and interaction behavior:

- **Voice Controls & Voices Subview**:
  - `apps/readest-app/src/app/reader/components/tts/TTSControl.tsx`: renders `VoiceControlDashboard` instead of `TTSPlayerSheet` when `isVoiceAppLocal()`.
  - `apps/readest-app/src/app/reader/components/tts/VoiceControlDashboard.tsx`: split into a compact **Controls** view (`Read from Current Page`, settings button, 6-button transport, speed slider & presets, volume slider & mute, sleep timer chips, favorites quick-switch pills, and a dedicated Voice picker entry button) and a full-height **Voices** secondary view (`VoiceServiceTabs.tsx` with wrapped pills and zero thick scrollbar, search/gender filters, `VoiceList.tsx` showing 9+ rows cleanly).
  - `apps/readest-app/src/app/reader/components/tts/TTSMiniPlayer.tsx` & `apps/readest-app/src/app/reader/utils/ttsMiniPlayerPosition.ts`: pure overlay mini-player dynamically positioned above the floating desktop dock or open popover (`PANEL_GAP = 8px`) without modifying page margins.
- **Zero-Reflow Overlay, Typography, Click Zones & Click-Locked HUD**:
  - `apps/readest-app/src/services/settingsService.ts` (`getVoiceDefaultViewSettings`, `migrateVoicePhase3Settings`), `apps/readest-app/src/helpers/settings.ts`, `apps/readest-app/src/services/constants.ts`, & `apps/readest-app/src/types/{book,settings}.ts`: WeRead-aligned desktop defaults (font size `17px`, spacious margins/gutter with zero right-edge clipping, edge click zone `clickTurnZone: 'edge'`, page-turn animation `animated` + `pageTurnStyle`), plus one-shot migration of legacy Voice settings.
  - `apps/readest-app/src/app/reader/components/FoliateViewer.tsx`: decouples Voice TTS state from `marginBottom` (`voiceOverlayMode`), preventing page reflow/jump on TTS toggle; coordinates `free-scroll` lock & book-scoped release on navigation.
  - `apps/readest-app/src/app/reader/hooks/usePagination.ts`: outer `15%` left/right edge paging (`edge`) vs `70%` center HUD toggle, click-through protection, and zero accidental right-column page turns.
  - `apps/readest-app/src/store/readerStore.ts`, `HeaderBar.tsx`, `ProgressBar.tsx`, `SidebarToggler.tsx`, `NotebookToggler.tsx`, `utils/hud.ts`, `hooks/useShortcuts.ts`, & `app/reader/hooks/useBookShortcuts.ts`: per-book `hudLockedBookKey` state (`openLockedHud`, `dismissHud`, `bottomBarTab`) with two-step `Escape` dismissal (`SettingsDialog`/popover first, then HUD).
  - `apps/readest-app/src/app/reader/components/footerbar/{FooterBar,VoiceDesktopFooterBar,VoiceFooterPopovers,PageJumpInput,types}.ts` & `public/locales/zh-CN/translation.json`: unified WeRead-style desktop floating dock (`目录`, `排版`, `主题`, `翻页`, `朗读`, `更多`), mutually exclusive popovers (`Typography`, `Theme`, `PageTurn` including fixed-layout `spreadMode` sync), quick page jump input, and `zh-CN` localization.
  - `apps/readest-app/src/app/reader/components/annotator/Annotator.tsx` & `apps/readest-app/src/app/reader/hooks/useTTSControl.ts`: selection "Speak" dispatches `oneTime: false, fromSelection: true` in Voice builds for seamless continuation across sentences/chapters, with `pendingSelectionSpeakRef` queueing during engine init.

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
