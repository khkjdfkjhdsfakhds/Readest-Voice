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

### 1. Standalone macOS & Android Packaging (`Readest Voice`)

- **macOS**: `apps/readest-app/src-tauri/tauri.macos-voice.conf.json` defines `Readest Voice` with isolated bundle ID `com.readest.voice.local` and disabled updater artifact generation (`pnpm --filter @readest/readest-app build:macos-voice`).
- **Android**:
  - `apps/readest-app/src-tauri/tauri.android-voice.conf.json` sets `productName: "Readest Voice"`, `build:voice-frontend`, disabled updater artifacts, and clears `deep-link.mobile`, while keeping Tauri's base identifier aligned with the Kotlin/JNI source tree (`com.bilingify.readest`).
  - `apps/readest-app/src-tauri/gen/android/app/build.gradle.kts` switches Android `applicationId = "com.readest.voice.local"` and clears `sentryDsn` when `ORG_GRADLE_PROJECT_voiceAppLocal=true`, ensuring clean co-installability alongside upstream Readest (`com.bilingify.readest`).
  - `apps/readest-app/scripts/build-android-voice.sh` (invoked by `pnpm --filter @readest/readest-app build:android-voice`) provisions/reads persistent external release signing credentials under `~/.local/share/readest-voice/`, restores tracked `gen/android/` / `icons/` / `AndroidManifest.xml`, builds the release APK to `target/android-voice/Readest-Voice-arm64.apk`, and verifies `apksigner` + `aapt2` metadata.
- `apps/readest-app/src-tauri/src/lib.rs`: injects `window.__READEST_VOICE_APP_LOCAL=true` and `window.__READEST_UPDATER_DISABLED=true` across both desktop and mobile targets when updater/Voice flags are compiled in.
- `apps/readest-app/src/utils/voiceApp.ts`, `src/helpers/updater.ts`, & `src/utils/access.ts`: expose `isVoiceAppLocal()`, disable upstream updater checks, and unlock `isCustomTTSAllowed` independently of paid tiers.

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
  - `apps/readest-app/src/services/tts/localVoicePrivacy.ts`: `local-voxcpm2` / `local-qwen3` fail-closed guards, safe cloud preview sample sentence, desktop (`getVoiceLocalTTSPresets`) vs mobile/Android (`getVoiceAndroidTTSPresets`) preset seeding (`seedVoiceCustomTTSPresets`), custom voice refresh bus, and error formatting (`minimax_credentials_missing`, `minimax_credentials_invalid`).
  - `apps/readest-app/src/services/tts/providers/minimaxDirect.ts` & `apps/readest-app/src/services/tts/providers/openaiCompatible.ts`: direct HTTPS MiniMax `/v1/get_voice` + `/v1/t2a_v2` hex protocol (`minimaxDirect.ts`), HTTPS enforcement (`assertDirectMiniMaxHttps`), HTTP `307/308` redirect blocking (`redirect: 'error'`, `maxRedirections: 0`), loopback dispatch URL validation (`assertLocalOnlyDispatchUrl`), zero blind MiniMax retries, `localStorage` `SavedVoices` eviction on key rejection, and cross-origin `apiKey` isolation on remote sync (`apps/readest-app/src/store/customTTSStore.ts`).
  - `apps/readest-app/src/services/tts/ttsDownloadManager.ts`: preserves privacy lock and default voice during offline downloads.
- **Reader Hook**:
  - `apps/readest-app/src/app/reader/hooks/useTTSControl.ts`: coordinates play/pause/jump, auto-re-engagement of page follow (`reengageFollow`, `resumePageFollowRef`), `handleReadFromCurrentPage()`, and fast latest-wins voice switching.

### 4. Reader & Voice UI (`apps/readest-app/src/app/reader/components/`)

All Phase 3 desktop WeRead-aligned controls and reading layout adjustments are strictly gated behind `isVoiceAppLocal()` so upstream non-Voice builds keep their original UI and interaction behavior:

- **Voice Controls, Voices Subview & Direct Key Deep-Link**:
  - `apps/readest-app/src/app/reader/components/tts/TTSControl.tsx`: renders `VoiceControlDashboard` instead of `TTSPlayerSheet` when `isVoiceAppLocal()`.
  - `apps/readest-app/src/app/reader/components/tts/VoiceControlDashboard.tsx`: split into a compact **Controls** view (`Read from Current Page`, settings button, 6-button transport, speed slider & presets, volume slider & mute, sleep timer chips, favorites quick-switch pills, and a dedicated Voice picker entry button) and a full-height **Voices** secondary view (`VoiceServiceTabs.tsx` with wrapped pills and zero thick scrollbar, search/gender filters, responsive mobile/desktop `VoiceList.tsx` preserving unconfigured/invalid-key MiniMax tabs with 1-tap `Configure API Key` deep-linking via `TTSPanel.tsx` -> `CustomTTSServices.tsx` -> `CustomTTSServiceEditor.tsx`, where sibling Turbo/HD API key & URL sync is enabled by default).
  - `apps/readest-app/src/app/reader/components/tts/TTSMiniPlayer.tsx` & `apps/readest-app/src/app/reader/utils/ttsMiniPlayerPosition.ts`: pure overlay mini-player dynamically positioned above the floating desktop dock or open popover (`PANEL_GAP = 8px`) without modifying page margins.
- **Zero-Reflow Overlay, Typography, Click Zones & Click-Locked HUD**:
  - `apps/readest-app/src/services/settingsService.ts` (`getVoiceDefaultViewSettings` for desktop, `getVoiceMobileViewSettings` for mobile/Android, `upgradeVoicePhase3Defaults`), `apps/readest-app/src/services/appService.ts`, `apps/readest-app/src/helpers/settings.ts`, `apps/readest-app/src/services/constants.ts`, & `apps/readest-app/src/types/{book,settings}.ts`: desktop defaults (`17px` font, 64px margins) and mobile defaults (18px narrow margins, `18px` font, `overrideFont: false`, `clickTurnZone: 'edge'`, `animated` + `pageTurnStyle`), plus one-shot migration of legacy desktop Voice settings.
  - `apps/readest-app/src/app/reader/components/FoliateViewer.tsx`: decouples Voice TTS state from `marginBottom` (`voiceOverlayMode`), preventing page reflow/jump on TTS toggle; coordinates `free-scroll` lock & book-scoped release on navigation.
  - `apps/readest-app/src/app/reader/hooks/usePagination.ts`: outer `15%` left/right edge paging (`edge`) vs `70%` center HUD toggle, click-through protection, and zero accidental right-column page turns.
  - `apps/readest-app/src/store/readerStore.ts`, `HeaderBar.tsx`, `ProgressBar.tsx`, `SidebarToggler.tsx`, `NotebookToggler.tsx`, `utils/hud.ts`, `hooks/useShortcuts.ts`, & `app/reader/hooks/useBookShortcuts.ts`: per-book `hudLockedBookKey` state (`openLockedHud`, `dismissHud`, `bottomBarTab`) with two-step `Escape` dismissal (`SettingsDialog`/popover first, then HUD).
  - `apps/readest-app/src/app/reader/components/footerbar/{FooterBar,VoiceDesktopFooterBar,VoiceFooterPopovers,PageJumpInput,types}.ts` & `public/locales/zh-CN/translation.json`: unified WeRead-style desktop floating dock (`目录`, `排版`, `主题`, `翻页`, `朗读`, `更多`), mutually exclusive popovers (`Typography`, `Theme`, `PageTurn` including fixed-layout `spreadMode` sync), quick page jump input, and `zh-CN` localization.
  - `apps/readest-app/src/app/reader/components/annotator/Annotator.tsx` & `apps/readest-app/src/app/reader/hooks/useTTSControl.ts`: selection "Speak" dispatches `oneTime: false, fromSelection: true` in Voice builds for seamless continuation across sentences/chapters, with `pendingSelectionSpeakRef` queueing during engine init.

### 5. Document Import Pipeline

- `apps/readest-app/src/utils/txt.ts`: resilient Chinese GB18030 decoding, corrupted-byte handling, and `\r\n`/`\r` normalization across both standard (`<= 8 MiB`) and streaming (`> 8 MiB`) TXT paths.
- `apps/readest-app/src/services/send/conversion/convertToEpub.ts`: `.docx` to EPUB conversion preserving embedded images as EPUB manifest assets.

### 6. macOS Quick-Read ("随手朗读", `feat/macos-quick-read`)

Strictly isolated behind `isVoiceAppLocal()` / `cfg(readest_voice_local)` and `main` window label so upstream Readest builds and detached reader windows are unaffected:

- **Native macOS AppKit Module (`apps/readest-app/src-tauri/swift/QuickReadMac/`)**:
  - `Models.swift`: JSON event/state structs, `SelectionAction` key mappings, `QuickReadSettings` (`selectionBubbleActions` normalization with non-empty fallback, legacy Gemini prompt migration), and `ClipboardChangeTracker` (polls `NSPasteboard.changeCount` only; never passively reads clipboard contents).
  - `AXExtractor.swift`: `AXExtractionRules` + live Accessibility tree extractor implementing Edge-style forward reading from a selection/anchor to the end of the current AI reply, skipping sidebars, composers, toolbars, `sr-only` labels (`您说` / `智能体说`), standalone metadata timestamps, and multi-line code blocks. Supports Antigravity, Codex, and general Mac apps (`maxDepth: 64`, `budget: 6000`).
  - `PanelPlacement.swift`: edge-anchor positioning (`PanelAnchor`), screen-edge clamping, `CapsuleIdleTimer` (5s auto-collapse), and dismissal priority (`Escape` / outside clicks).
  - `FloatingPanel.swift`: hosts the draggable orb, auto-collapsing capsule, mini-player, and Doubao-style selection bar (`bubblePanel`, `hasShadow = false`) wrapped in click-through `SelectionBubbleBackdropView` (`14pt` shadow inset) + adaptive `SelectionBubbleShadowView` + `SelectionBubbleContainerView` (`38pt` height, `10pt` radius, `0.5pt` hairline border, dynamic light/dark surfaces, uniform monochrome `SelectionBarItemView` controls with custom hollow vector `文/A` template icon, live `setSelectionBubbleActions(_:)` filtering/resizing, and unclipped `"已复制"` expansion).
  - `HotkeysAndServices.swift`: combines passive mouse/key monitors with AXObserver notifications. Selection probes run separately from full extraction and skip editors, password fields, terminals, and disabled apps. System Services accept modern and legacy plain-text types.
  - `QuickActionRouter.swift`, `QuickTranslation.swift`, `QuickResultPanel.swift`, & `TranslationSetupView.swift`: Doubao-style short prompts, invisible-character sanitization, and weak-linked `Translation.framework` / `NaturalLanguage` offline translation card (`QuickResultPanel`) beside the cursor with pin toggle, direct read-aloud (`result_read`), copy, offline language-pack download guide, Google Translate fallback, and deep-chat handoff to Gemini.
  - `ComposerVerifier.swift` & `GeminiRouter.swift`: invisible-character-tolerant readback verification (`U+FFFC`/`U+200B`/`U+2060` stripped while preserving `U+200D` ZWJ emojis), draft protection, `AXSystemDialog` Mini Chat focus check, `Option+Space` / `AXRaise` launch preserving existing `Task` mode instead of forcing `Chat`, and multi-format pasteboard restore.
  - `StatusBarAndBridge.swift`: `NSStatusItem` menu (`读这段文字`, `从这里开始读`, `读剪贴板`, voice switcher, Accessibility status, `展开悬浮播放条`), optional earcon, wires `setSelectionBubbleActions(_:)` on startup and `updateSettingsJSON(_:)`, routes `result_read`, and manages `QuickResultPanel` lifecycle.
  - `Tests/`: `bash apps/readest-app/scripts/test-quick-read-macos.sh` builds and runs all 7 Swift test suites (`AXRulesTest`, `ComposerVerifierTest`, `PanelPlacementTest`, `PasteboardTransactionTest`, `QuickActionRouterTest`, `QuickReadSettingsTest`, `SelectionBubbleLayoutTest`).
- **Rust Bridge & Playback Arbiter (`apps/readest-app/src-tauri/src/`)**:
  - `playback_arbiter.rs`: app-wide playback ownership coordinator (`claim_playback_owner`, `release_playback_owner`, `playback-yield` events) so Quick-Read and book reading never overlap.
  - `macos/quick_read.rs`: one-time selection snapshot token, monotonic `request_id`, `quick_read_ready` cold-start queue, `result_read -> qr_mac_read_result`, targeted `app.emit_to("main", ...)`, cache clearing on `stop`, and `build.rs` compilation of `libQuickReadMac.a` (weak-linking `Translation`, `_Translation_SwiftUI`, `SwiftUI`, `NaturalLanguage`, `CoreServices`).
  - `lib.rs`: checks `main` window visibility directly on `RunEvent::Reopen` so Dock reopen restores the main window even while the floating orb/player is visible. Reopen also repositions the enabled orb.
- **TypeScript Core & UI (`apps/readest-app/src/`)**:
  - `services/tts/voicePolicy.ts`: fail-closed voice resolver filtering deleted/disabled services and recognizing bare Edge Neural IDs.
  - `services/tts/quickRead/{types,settings,textCleaner,QuickReadController}.ts`: settings normalization (`selectionBubbleActions` canonical order + non-empty fallback, short Gemini prompt defaults/migration), text cleaner, and streaming controller enforcing strict cloud confirmation, immutable target snapshots on mid-request voice switches, in-memory decoded PCM caching (0 extra synthesis on speed change / pause / reread), `WebAudioPlayer` clock verification before cloud lookahead, auto-pause across all active/in-flight states, and zero silent fallback from local offline engines to cloud.
  - `components/QuickReadBridge.tsx`: mounted inside `<AuthProvider>` strictly on the `main` window; dynamically imports `TTSSessionManager` (avoids SSR `jieba-wasm` error), discovers local-only MLX voices for the menu bar/orb, and syncs live `QuickReadSettings` JSON to Swift.
  - `components/QuickReadDrawer.tsx` & `components/settings/TTSPanel.tsx`: full-text drawer and macOS Quick-Read settings section (`浮标显示按钮` per-action toggles with at-least-1 guard, Gemini target/auto-submit, prompt templates, orb/bubble mode, and AX status).

---

## Verification & Development Commands

```bash
# 1. Frontend typecheck & lint
pnpm --filter @readest/readest-app lint

# 2. Full unit suite (Vitest)
pnpm --filter @readest/readest-app test:pr:web:unit

# 3. Targeted TTS UI, Quick-Read & controller tests
pnpm --filter @readest/readest-app exec dotenv -e .env -e .env.test.local -- vitest run \
  src/__tests__/components/tts/VoiceControlDashboard.test.tsx \
  src/__tests__/services/tts-clause-and-follow.test.ts \
  src/__tests__/services/tts-volume-and-default.test.ts \
  src/__tests__/services/quick-read-cleaner.test.ts \
  src/__tests__/services/quick-read-controller.test.ts \
  src/__tests__/services/web-audio-player-listeners.test.ts \
  src/__tests__/services/tts-session-manager.test.ts

# 4. Swift Quick-Read tests (all 7 suites: AXRules, ComposerVerifier, PanelPlacement, PasteboardTransaction, QuickActionRouter, QuickReadSettings, SelectionBubbleLayout)
bash apps/readest-app/scripts/test-quick-read-macos.sh

# 5. Rust arbiter, quick-read & reopen tests
NEXT_PUBLIC_VOICE_APP_LOCAL=true cargo test --manifest-path apps/readest-app/src-tauri/Cargo.toml --lib -- playback_arbiter quick_read dock_reopen

# 6. Local Python MLX hub tests
~/.local/share/koodo-local-tts/.venv/bin/python -m unittest discover -s tools/local-tts-hub/tests

# 7. Build standalone Readest Voice.app (macOS)
pnpm --filter @readest/readest-app install:macos-voice
bash apps/readest-app/scripts/test-quick-read-macos.sh
bash apps/readest-app/scripts/tests/install-macos-voice.test.sh

# 8. Build signed standalone Readest-Voice-arm64.apk (Android arm64)
pnpm --filter @readest/readest-app build:android-voice
```
