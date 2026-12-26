# 01: Zero-Reflow TTS Overlay & Selection Speak-and-Continue

**What to build:** Eliminate page reflow/re-pagination whenever Readest Voice toggles TTS or displays its floating mini player, keep overlay positioning collision-free against popovers/selection toolbars, and make selecting text and triggering "Speak" continue reading seamlessly from the selected sentence/clause without breaking active local-only privacy lock or concurrent init races.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `getTTSPageReservationClearance` returns `0` in Voice overlay mode while `getTTSMiniPlayerClearance` preserves all upstream non-Voice clearance contracts (`tts-mini-player-position.test.ts` stays 100% green).
- [ ] `FoliateViewer.applyMarginAndGap()` uses `getTTSPageReservationClearance`, skips redundant `setAttribute`/`removeAttribute` writes when attribute values have not changed, and skips Voice TTS-only margin/gap triggers so starting, pausing, or stopping TTS triggers zero `render()` / `invalidateChapterScreens()` calls.
- [ ] `TTSMiniPlayer` in Voice builds uses sleek frosted-glass styling, measures visible `.footer-bar` / dock height dynamically, hides cleanly (`opacity-0 pointer-events-none`) whenever a bottom popover (`bottomBarTab !== ''`) is open, and never overlaps popovers or selection toolbars.
- [ ] All 3 selection "Speak" entry points pass explicit `fromSelection: true` with `oneTime: false` only when `isVoiceAppLocal()` is true, leaving upstream `oneTime: true` behavior intact (`AnnotatorShortcuts.test.tsx` green).
- [ ] `useTTSControl` handles `index === 0` properly, queues latest mid-init selections (`pendingSelectionSpeakRef`) without cancelling or downgrading local-only privacy lock, jumps directly via `jumpToRange(range, index, true)` when a controller is ready (without `startInNextText` skipping the selected sentence), never falls back to recreating a cloud controller if the jump fails, and distinguishes `'init-failed'` from `'cancelled'` cleanly.
- [ ] Unit tests (`tts-mini-player-position.test.ts`, `useTTSControl-selection-continue.test.tsx`) and `pnpm --filter @readest/readest-app lint` pass completely.
