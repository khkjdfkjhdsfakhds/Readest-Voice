# 02: In-Repo Multi-Engine Local MLX TTS Hub & Strict Route Contract

**What to build:** Bring the local auto-unloading MLX TTS hub into the repository (`tools/local-tts-hub/`) with a deploy script syncing cleanly to `~/.local/share/koodo-local-tts/` without touching user model caches or voice samples, and expose four strict per-engine OpenAI-compatible endpoints (`/engines/{voxcpm2,qwen3,minimax-turbo,minimax-hd}/v1/audio/{voices,speech}`) while keeping all legacy routes intact.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `tools/local-tts-hub/` contains the server implementation, unit/integration test suite, and deploy script to `~/.local/share/koodo-local-tts/` with zero hardcoded API keys.
- [ ] All four canonical routes return complete catalogs with Chinese display labels, `lang`, `gender`, and `version`:
  - `/engines/voxcpm2/v1/audio/voices` dynamically scans `~/.local/share/koodo-local-tts/voices/*.wav` (shipping `voxcpm2_girl_sweet` → `清甜少女音`) and includes a SHA-256 fingerprint of `.wav` + optional `.txt` in `version` and audio cache keys.
  - `/engines/qwen3/v1/audio/voices` exposes all 5 Chinese voices (`Serena`, `Vivian`, `Dylan`, `Uncle_Fu`, `Eric`) with Chinese labels and gender.
  - `/engines/minimax-turbo/v1/audio/voices` and `/engines/minimax-hd/v1/audio/voices` expose the full live MiniMax `/v1/get_voice` Chinese catalog (Mandarin `zh-CN` + Cantonese `zh-HK`) with distinct cache scopes.
- [ ] Unknown voice IDs on any `/engines/*` `/audio/speech` route strictly return HTTP `404` with stable JSON error code `unknown_voice` (never HTTP `400` and never silently falling back to another voice).
- [ ] MiniMax credentials load from `~/.local/share/koodo-local-tts/credentials.json` with fallback to Koodo's `plugins.db`, returning actionable HTTP `401`/`503` diagnostics when missing or expired; ambiguous upstream MiniMax timeouts NEVER trigger automatic server-side retries (simulated timeout produces exactly `1` upstream request).
- [ ] Server-side cancellation/disconnect checks run before queue wait, after GPU lock acquisition, between chunks, and before cloud dispatch; a 7-character short Chinese sentence finishes in `<= 5.0s` audio duration (no runaway hallucination).
- [ ] Legacy routes (`GET /health`, `POST /unload`, `POST /tts`, `POST /v1/audio/speech`) pass regression tests untouched.
