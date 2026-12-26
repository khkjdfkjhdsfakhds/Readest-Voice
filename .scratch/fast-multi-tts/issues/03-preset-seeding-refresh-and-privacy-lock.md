# 03: Multi-Window Safe Preset Seeding, Voice Refresh & Strict Local Privacy Lock

**What to build:** Auto-seed the 4 local hub TTS services once on fresh Voice builds without ever resurrecting user-deleted or disabled presets (even across two concurrently open windows), allow manual and session-open voice list refreshing without falling back to OpenAI's 11 English stub voices, parse `gender` and `version` into voice metadata and cache keys, and enforce a strict fail-closed privacy lock keyed on the selected service ID so local offline engines never silently leak book text to any cloud or web speech engine.

**Blocked by:** 01: Standalone Readest Voice Bundle & Local Feature Flag, 02: In-Repo Multi-Engine Local MLX TTS Hub & Strict Route Contract

**Status:** ready-for-agent

- [ ] On first hydrated startup of a Voice build, the 4 canonical custom TTS services (`local-voxcpm2`, `local-qwen3`, `cloud-minimax-turbo`, `cloud-minimax-hd`) are seeded atomically and recorded in persisted `seededCustomTTSPresetIds`.
- [ ] Deleting or disabling any seeded service persists across app restarts and interleaved two-window read/save sequences (a stale window saving unrelated settings cannot resurrect a deleted preset).
- [ ] Custom OpenAI-compatible voice lists parse `gender` and `version`, include `version` in audio `cacheScope` (so replacing a VoxCPM2 `.wav`/`.txt` invalidates stale audio cache), support explicit force-refresh synchronized between Settings and Player, and never substitute OpenAI's 11 hardcoded English voices when the local hub is offline (showing offline/cached state instead).
- [ ] Selecting a local offline service (`local-voxcpm2` or `local-qwen3`) enforces a strict fail-closed privacy lock keyed on the selected service ID across ALL paths: normal playback, prefetch/preload, language change, background audio download, restart recovery, and missing/deleted voice (`404 unknown_voice`) or unreachable hub—pausing playback with clear Retry / Switch Voice prompts and sending `0` requests to Edge, Web Speech, or MiniMax.
- [ ] While a local-only privacy-locked service is active, previewing any cloud voice uses a built-in safe sample sentence by default rather than transmitting current book page text.
- [ ] Unit tests with unique sentinel book text verify `0` unauthorized cloud/web speech calls across all failure modes and verify interleaved two-window preset deletion persistence.
