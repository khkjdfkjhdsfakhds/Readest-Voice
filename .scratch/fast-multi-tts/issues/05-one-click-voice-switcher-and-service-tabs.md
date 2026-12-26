# 05: One-Click Voice Switcher Pill & Per-Service Picker Tabs

**What to build:** Add a direct 1-click voice switcher pill on the mini-player displaying the truly audible voice (with clear switching indicator when `pendingVoice` is loading) that opens `TTSPlayerSheet` straight to the Voices view, using a clean two-tier compact layout for the `minimal` style in Voice builds with updated bottom text clearance so transport symmetry and upstream tests remain intact, and enhance the voice picker with a Favorites tab while ensuring all 4 custom services + Edge remain distinctly grouped.

**Blocked by:** 03: Multi-Window Safe Preset Seeding, Voice Refresh & Strict Local Privacy Lock, 04: Latest-Wins Voice Switching, Audible Voice State & 2-Sentence Lookahead

**Status:** ready-for-agent

- [ ] In Voice builds, the `minimal` mini-player renders a compact two-tier layout: a slim top voice-pill bar showing the `audibleVoice` name (plus loading/switching indicator for `pendingVoice`, single-line ellipsized with full-name tooltip) stacked above the untouched symmetric 56px transport row; `ttsMiniPlayerPosition` updates bottom text clearance to match the new height so the last line of book text is never obscured.
- [ ] The `full` mini-player style also includes a 1-click voice switcher trigger reusing its existing info area cleanly.
- [ ] Clicking the mini-player voice pill opens `TTSPlayerSheet` directly onto the `voices` tab (without resetting to `main`); closing or switching voice returns smoothly to reading.
- [ ] `TTSPlayerSheet` / `VoiceList` reuses `sectionKey(group)` so all 4 custom services (`VoxCPM2`, `Qwen3`, `MiniMax Turbo`, `MiniMax HD`) and `Edge` always render as separate filter tabs (never collapsed under `custom-tts`), adds a dedicated `Favorites` filter tab alongside `All`, search, and gender filter, and includes a manual Refresh Voices action.
- [ ] Component tests verify `320px`, `360px`, and `448px` widths with long Chinese voice names, switching state, sleep timer, highlight button, and paragraph mode (zero overflow, play button centered) while all existing upstream `TTSMiniPlayer*.test.tsx` tests continue to pass.
