# Readest Voice (Local Multi-TTS Fork)

Personal macOS fork of `readest/readest` focused on fast multi-engine AI TTS voice switching (local MLX VoxCPM2 48kHz, local MLX Qwen3-TTS, cloud MiniMax 2.8 Turbo/HD, native Edge TTS), audible-clock CJK clause highlighting, comfortable Chinese reading, and resilient `.txt`/`.docx` import.

## Start Here (Docs & Handoff)

- Project overview (Chinese): [README.voice.md](README.voice.md)
- Code & hub architecture map: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Next-session handoff (GitHub upload + Phase 3 UX roadmap)**: [docs/HANDOFF.md](docs/HANDOFF.md)
- User's agent collaboration workflow ("标准流程"): defined in the local agent workflow handbook configured in user global rules
- Local-only visual screenshots (gitignored, never commit): `local-references/`

## Quick Commands

- Install deps: `pnpm install`
- Unit tests (Vitest): `pnpm --filter @readest/readest-app test:pr:web:unit`
- Targeted Vitest file: `pnpm --filter @readest/readest-app exec dotenv -e .env -e .env.test.local -- vitest run <path>`
- Lint & typecheck: `pnpm --filter @readest/readest-app lint`
- Build standalone macOS `.app`: `pnpm --filter @readest/readest-app build:macos-voice` (uses `src-tauri/tauri.macos-voice.conf.json`, disables upstream updater & sourcemap upload, outputs `Readest Voice.app` with isolated bundle ID `com.readest.voice.local`)
- Local MLX TTS hub tests: `~/.local/share/koodo-local-tts/.venv/bin/python -m unittest discover -s tools/local-tts-hub/tests`
- Deploy updated hub to runtime dir: `bash tools/local-tts-hub/deploy.sh --restart`

## Iron Rules

- Never hardcode or commit API keys (`sk-cp-*`, `AQ.*`, tokens) anywhere in the repo.
- Never commit `local-references/`, `.scratch/*/references/`, personal book files, or screenshots containing private reading excerpts to git or GitHub.
- Never silently fall back from a user-selected local offline engine (`local-voxcpm2`, `local-qwen3`) to any cloud engine (`edge`, `minimax`, `readest`) on failure, disconnect, or language mismatch.
- Keep local MLX hub backward-compatible with existing `/tts`, `/health`, `/unload`, and `/v1/audio/speech` endpoints; strict unknown-voice `404` (`unknown_voice`) errors apply only to the `/engines/*/v1` routes.
- Disable official Readest auto-updater and Sentry sourcemap uploads in `Readest Voice.app` so an upstream update never overwrites the custom build.
- Never claim completion on dry-run alone; run real unit tests, real TTS synthesis verification, and real packaged-app E2E verification.

## Agent skills

### Issue tracker

Local markdown files under `.scratch/<feature-slug>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` + `docs/adr/`). See `docs/agents/domain.md`.
