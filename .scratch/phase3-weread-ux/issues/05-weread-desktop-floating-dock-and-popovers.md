# 05: WeRead-Aligned Desktop Floating Dock, Inline Popovers & zh-CN Polish

**What to build:** Build the WeRead-inspired floating desktop control dock (`目录`, `排版`, `主题`, `翻页`, `朗读`, `更多` + progress slider) and inline floating popovers (`font`, `theme`, `pageTurn`) exclusively for Voice desktop mode, updating typography/margins, themes, layout columns/scroll, page-turn animations, and click zones directly from the single-click HUD, with complete Simplified Chinese localization.

**Blocked by:** 03: WeRead Typography Defaults, True Outer Margins, Migration & Edge Clipping Fix, 04: Edge Click Zones, Book-Owned HUD Lock & Prioritized Escape

**Status:** ready-for-agent

- [ ] `FooterBar.tsx` renders `VoiceDesktopFooterBar` when `isVoiceAppLocal()` on desktop while keeping upstream `DesktopFooterBar` intact when `!isVoiceAppLocal()`, preserving responsive resize and split-view behavior.
- [ ] `VoiceDesktopFooterBar` renders a centered frosted-glass floating dock with chapter prev/next, clickable `PageJumpInput`, smooth range slider, history back/forward when available, and 6 action buttons (`目录`, `排版`, `主题`, `翻页`, `朗读`, `更多`); clicking `朗读` dispatches `'tts-open-dashboard'` when TTS is already active (without stopping playback) and `'tts-speak'` when idle.
- [ ] `font` popover supports live font size (`A-`/slider/`A+`), 6 CJK font presets (`苹方`/`宋体`/`楷体`/`圆体`/`黑体`/`原书默认`), line-height presets & slider, margin presets & slider (updating both `compactMarginLeftPx/RightPx` and `marginLeftPx/RightPx`), dual-column gutter slider, paragraph spacing slider, reset to WeRead defaults, and `More Font Settings`.
- [ ] `theme` popover supports Day/Night/System switching and all built-in + custom theme swatches with active state; `pageTurn` popover supports Two-Column / Single-Column / Vertical Scroll switching (matching `ViewMenu` attribute sync), `animated` toggle + `slide`/`curl`/`flip`/`push` styles (via `applyPageTurnAttributes`), and click-turn-zone selection (`edge` / `disabled` / `wide`).
- [ ] `HeaderBar` adopts matching frosted surface polish in Voice mode without clipping macOS traffic lights, and `apps/readest-app/public/locales/zh-CN/translation.json` contains complete Chinese translations for every new label.
- [ ] `VoiceDesktopFooterBar.test.tsx`, `pnpm --filter @readest/readest-app lint`, and `pnpm -w format:check` pass completely.
