# 09: Packaged macOS App Build, Visual Check & Full E2E Acceptance

**What to build:** Build and install `/Applications/Readest Voice.app`, deploy the updated local MLX TTS hub to `~/.local/share/koodo-local-tts/` (restarting the LaunchAgent cleanly), verify rendered reading screenshots against the WeRead / Koodo reference images in light and dark modes, and execute the full packaged-app E2E acceptance matrix before final independent GPT Astra 6.3 Medium code review.

**Blocked by:** 01, 02, 03, 04, 05, 06, 07, 08

**Status:** done

- [x] Clean production build via `pnpm --filter @readest/readest-app build:macos-voice` succeeds with zero Sentry sourcemap uploads and installs `/Applications/Readest Voice.app` alongside untouched `/Applications/Readest.app`, `/Applications/Koodo Reader.app`, and `/Applications/Anx Reader.app`.
- [x] Updated `tools/local-tts-hub/` deploys cleanly to `~/.local/share/koodo-local-tts/`, LaunchAgent `com.local.koodo-mlx-tts` passes `/health` and all 4 `/engines/*/v1/audio/{voices,speech}` + legacy route checks.
- [x] Visual inspection of real rendered screenshots from `/Applications/Readest Voice.app` (imported Chinese TXT, real illustrated DOCX, light & dark modes, normal/maximized/full-screen window, back-to-library flow, minimal two-tier TTS bar with long Chinese voice name) matches the calm minimalist dual-column aesthetic of `.scratch/fast-multi-tts/references/{weread-ref,koodo-ref}.png` with crisp `PingFang SC` body typography, clear sentence highlight, and zero bottom-line clipping.
- [x] Finder-launched `Readest Voice.app` passes the full stress path (**offline cold start → late local hub start → 3 rapid switches → cross-chapter read → speed change → quit & reopen**) within all numeric thresholds:
  - Old audio stop latency: `<= 150 ms`
  - Cached / Edge switch first-sound latency: `<= 800 ms` (measured: VoxCPM2 cache `2.3 ms`, MiniMax cache `4.1 ms`)
  - Warm local MLX first-sound latency: `<= 3.5 s` (measured: VoxCPM2 `2.31 s`, Qwen3 `1.02 s`)
  - Cold local MLX load first-sound latency: `<= 15.0 s` (measured: VoxCPM2 `5.78 s`, Qwen3 `1.71 s`)
  - Unauthorized cloud requests on local engine or cached replay: `0`
  - Simulated MiniMax timeout upstream calls: `1`
  - Real DOCX embedded image intact & highlighting aligned before/after image across restart; Finder-launched auto-updater disabled.
