# 07: Packaged macOS App Build, Visual QA Loop & Final GPT Sign-Off

**What to build:** Build and install the real `/Applications/Readest Voice.app` bundle, run an exhaustive live-window visual QA and interaction verification loop against WeRead reference aesthetics (plus live MLX TTS hub synthesis & selection continuation), fix any visual/animation/interaction blemishes uncovered on real macOS WKWebView, run final GPT Round 2 confirmation audit, and push verified Phase 3 work to GitHub.

**Blocked by:** 06: Code Review & GPT Adversarial Audit Round 1

**Status:** ready-for-agent

- [ ] `pnpm --filter @readest/readest-app build:macos-voice` succeeds and `/Applications/Readest Voice.app` launches cleanly against live local MLX TTS hub (`127.0.0.1:18765`).
- [ ] Real window screenshots (saved strictly outside git) visually verified across: light & dark canvas at narrow/standard/wide sizes vs WeRead reference (0 right-edge clipping), right-column click opens HUD + 15% edge turns page, floating dock + `排版`/`主题`/`翻页` popovers + live macOS `slide`/`curl`/`flip`/`push` animations, pixel-identical TTS OFF vs ON zero reflow, Controls view, Voices secondary view showing 9+ rows with zero thick scrollbar, and selection speak-and-continue playback.
- [ ] Any defects found during live macOS testing are fixed, re-tested, rebuilt, and re-verified visually, followed by final Codex confirmation audit (`--mode subscription`, `relay == 0`).
- [ ] Sanitized docs (`README.voice.md`, `docs/ARCHITECTURE.md`, `docs/HANDOFF.md`) updated, `feat/readest-voice-phase3-weread-ux` merged cleanly into `feat/readest-voice-fast-tts`, Privacy Audit Gate passes, pushed to GitHub, and clean-clone verified.
