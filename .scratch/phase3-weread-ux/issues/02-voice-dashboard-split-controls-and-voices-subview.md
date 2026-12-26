# 02: Voice Dashboard Split Controls & Dedicated Voices Secondary View

**What to build:** Separate playback controls from the engine/voice browser inside `VoiceControlDashboard` so the primary view stays calm and compact while clicking "Switch Voice / Model" (or the mini-player voice pill) opens a spacious secondary voice picker that removes thick horizontal scrollbars and displays 9+ voice rows at once.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `VoiceControlDashboard` accepts `initialView?: 'controls' | 'voices'` (default `'controls'`) synced on open, and `TTSControl` routes `sheetInitialView === 'voice'` (mini-player voice pill + `tts-open-dashboard` `{ bookKey, view }`) directly to `'voices'` while main/dock launches open `'controls'`.
- [ ] Controls view displays a compact card (`w-[min(460px,calc(100vw-2rem))]`) with header (`Read Aloud`, `Read from Current Page`, Settings, Close), a prominent clickable Voice/Model selector button (`data-testid="dashboard-open-voices-btn"`) showing active/pending/audible voice state, favorite quick-switch pills, 6-button transport, speed slider + presets, volume slider + mute, and sleep timer chips + countdown.
- [ ] Voices secondary view (`w-[min(640px,calc(100vw-2rem))] h-[min(86vh,720px)]`) features Back button (`data-testid="dashboard-voices-back-btn"`), title, active voice pill, refresh button, close button, multi-row wrapped `VoiceServiceTabs` (`scrollable={false}`), search input, scrollable `VoiceList` (relying on `VoiceList`'s built-in gender radiogroup with no duplicate gender bar), and a slim bottom Play/Pause + current voice strip.
- [ ] `VoiceServiceTabs` hides native horizontal scrollbars across WebKit/Chromium even when `scrollable={true}`, and Voices secondary view compact vertical sizing fits 9+ voice rows comfortably at standard desktop viewport height (`760px–800px`).
- [ ] Local-only privacy-safe voice preview, favorite toggles, global default selection, and offline empty-group diagnostics continue working identically across both views.
- [ ] Updated `VoiceControlDashboard.test.tsx` (and related TTS UI tests) + `pnpm --filter @readest/readest-app lint` pass completely.
