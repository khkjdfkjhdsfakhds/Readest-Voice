# 06: Code Review & GPT Adversarial Audit Round 1

**What to build:** Execute full regression verification (full Vitest suite, TypeScript/Biome lint, Python local MLX hub tests), run Dual-Axis `/code-review` (Standards + Spec compliance) via parallel independent subagents, run Codex Round 1 adversarial audit (`--mode subscription --sandbox read-only --effort high`), and resolve every valid finding before packaged-app QA.

**Blocked by:** 01: Zero-Reflow TTS Overlay & Selection Speak-and-Continue, 02: Voice Dashboard Split Controls & Dedicated Voices Secondary View, 03: WeRead Typography Defaults, True Outer Margins, Migration & Edge Clipping Fix, 04: Edge Click Zones, Book-Owned HUD Lock & Prioritized Escape, 05: WeRead-Aligned Desktop Floating Dock, Inline Popovers & zh-CN Polish

**Status:** ready-for-agent

- [ ] `pnpm --filter @readest/readest-app lint`, `pnpm -w format:check`, `pnpm --filter @readest/readest-app test:pr:web:unit`, and `~/.local/share/koodo-local-tts/.venv/bin/python -m unittest discover -s tools/local-tts-hub/tests` all pass with 0 failures.
- [ ] Dual-Axis `/code-review` (Standards + Spec compliance) completed and all valid issues fixed with regression tests.
- [ ] Independent Codex Round 1 audit (`--mode subscription`, `relay == 0`) completed, every P0/P1/P2 finding verified directly in code and resolved, and tests re-run green.
