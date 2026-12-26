# 03: WeRead Typography Defaults, True Outer Margins, Migration & Edge Clipping Fix

**What to build:** Calibrate Readest Voice's default reading typography and actual horizontal margins (fixing the `compactMarginLeftPx` / `compactMarginRightPx` oversight in `getViewInsets`), safely upgrade untouched Phase 2 settings before default-merging, and ensure `FoliateViewer` reacts cleanly to live margin/gutter updates with zero right-edge glyph clipping.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `getVoiceDefaultViewSettings()` updates Voice defaults to WeRead-calibrated proportions: `defaultFontSize: 17`, `lineHeight: 1.85`, `paragraphMargin: 0.85`, `textIndent: 2`, `fullJustification: true`, `maxColumnCount: 2`, `maxInlineSize: 640`, `marginTopPx: 52`, `marginBottomPx: 52`, `marginLeftPx: 64`, `marginRightPx: 64`, **`compactMarginLeftPx: 64`**, **`compactMarginRightPx: 64`**, `gapPercent: 10`, `columnGapPx: 72`, `animated: true`, `pageTurnStyle: 'slide'`, `clickTurnZone: 'edge'`.
- [ ] `SystemSettings` adds optional `voiceUiProfileVersion?: number`. `settingsService.loadSettings` inspects **raw** on-disk `globalViewSettings` BEFORE merging defaults so `upgradeVoicePhase3Defaults` upgrades only unset or exact Phase-2 default values (preserving custom user choices and `disableClick: true`), runs idempotently once, sets `voiceUiProfileVersion = 3`, and saves.
- [ ] `FoliateViewer` includes `compactMargin*`, `margin*`, `gapPercent`, `columnGapPx`, `maxColumnCount`, and `maxInlineSize` updates cleanly in its live margin/gap synchronization path without breaking existing `foliate-viewer-*` unit tests.
- [ ] Horizontal column metrics (`getHorizontalColumnMetrics` / `getColumnGapHostTracks` / `style.ts`) are verified across narrow/standard/wide desktop widths with zero right-edge clipping on justified CJK paragraphs.
- [ ] `voice-phase3-defaults-and-migration.test.ts` and `voice-ui-defaults.test.ts` + `pnpm --filter @readest/readest-app lint` pass completely.
