# 01: Standalone Readest Voice Bundle & Local Feature Flag

**What to build:** Configure an isolated macOS desktop build for `Readest Voice.app` (`com.readest.voice.local`) that runs alongside official `Readest.app` with its own data directory, permanently disables upstream auto-updates (even when launched from Finder without shell env vars) and Sentry sourcemap uploads, and introduces a narrow local Voice build flag that unlocks ONLY `isCustomTTSAllowed` (decoupled from `isCustomTranslatorAllowed`) and enables the Voice build profile without altering standard Readest builds or tests.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] A dedicated macOS Tauri config override (`tauri.macos-voice.conf.json`) and npm build script (`build:macos-voice`) produce `Readest Voice.app` with bundle identifier `com.readest.voice.local` and isolated app data directory separate from official `Readest.app`.
- [ ] Official auto-updater checks (both startup check and manual check UI/Rust command) are disabled via config/compile-time Voice build flag so launching the packaged app directly from Finder never checks for or downloads upstream updates.
- [ ] The Voice build script omits `upload-sourcemaps` (zero Sentry sourcemap upload calls in build output).
- [ ] `isCustomTTSAllowed` is decoupled from `isCustomTranslatorAllowed` and unlocked by the narrow local Voice build flag while keeping TTS cache enabled, cloud AI settings visible, and `isCustomTranslatorAllowed` unchanged.
- [ ] Standard (non-Voice) builds preserve exact upstream defaults and pass existing access/settings unit tests.
- [ ] Real macOS Tauri loopback HTTP (`getAIFetch`) capability is confirmed compatible with `http://127.0.0.1:18765` and `AbortSignal`.
