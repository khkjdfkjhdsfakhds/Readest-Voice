# Readest Voice (Local Multi-TTS Fork)

Personal macOS fork of `readest/readest` focused on fast multi-engine AI TTS voice switching (local MLX VoxCPM2 48kHz, local MLX Qwen3-TTS, cloud MiniMax 2.8, native Edge TTS), audible-clock sentence highlighting, and resilient Chinese `.txt`/`.docx` reading.

## Quick Commands

- Install deps: `pnpm install`
- Unit tests (Vitest): `pnpm --filter @readest/readest-app test:pr:web:unit`
- Targeted Vitest file: `pnpm --filter @readest/readest-app exec vitest run <path>`
- Lint & typecheck: `pnpm --filter @readest/readest-app lint`
- Build standalone macOS `.app`: `pnpm --filter @readest/readest-app build:macos-voice` (uses `src-tauri/tauri.macos-voice.conf.json`, disables upstream updater & sourcemap upload, outputs `Readest Voice.app` with isolated bundle ID `com.readest.voice.local`)
- Local MLX TTS hub tests: `~/.local/share/koodo-local-tts/.venv/bin/python -m unittest discover -s tools/local-tts-hub/tests`

## Iron Rules

- Never hardcode or commit API keys (`sk-cp-*`, `AQ.*`, etc.) anywhere in the repo.
- Never silently fall back from a user-selected local offline engine (`voxcpm2`, `qwen3`) to any cloud engine (`edge`, `minimax`, `readest`) on failure, disconnect, or language mismatch.
- Keep local MLX hub backward-compatible with existing `/tts`, `/health`, `/unload`, and `/v1/audio/speech` endpoints; strict unknown-voice errors apply only to the new `/engines/*/v1` routes.
- Disable official Readest auto-updater and Sentry sourcemap uploads in `Readest Voice.app` so an upstream update never overwrites the custom build.
- Never claim completion on dry-run alone; run real unit tests, real TTS synthesis verification, and real packaged-app E2E verification.

## Agent skills

### Issue tracker

Local markdown files under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/`). See `docs/agents/domain.md`.
