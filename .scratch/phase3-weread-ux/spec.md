# Phase 3 Specification: WeRead-Aligned Reading UX, Click-Locked Desktop Controls & Separated Voice Picker

**Status:** ready-for-agent  
**Target Branch:** `feat/readest-voice-phase3-weread-ux` (integrating onto `feat/readest-voice-fast-tts`)  
**Audited By:** Codex Round 0 (`gpt-6.2-sol`, `--mode subscription`) — all 12 P0/P1/P2 architectural findings incorporated below.

## Problem Statement

After real daily usage of `Readest Voice.app` alongside WeRead (微信读书 Mac) and Anx Reader, five concrete UX regressions and gaps remain:

1. **Overcrowded Voice Dashboard**: Playback controls (transport, speed slider + presets, volume, sleep timer, favorites bar) and the engine/voice picker share one fixed-height dialog, showing a thick horizontal scrollbar under engine tabs and leaving room for only 2–3 voices at a time.
2. **Selection Speak Stops Too Early**: Selecting text and triggering "Speak" (`朗读`) reads only the highlighted selection (`oneTime: true`) and immediately terminates playback instead of continuing seamlessly through the rest of the chapter and book.
3. **Reflow / Page Jump on TTS Toggle**: Toggling TTS on/off changes `FoliateViewer` bottom margins via `getTTSMiniPlayerClearance`, AND `applyMarginAndGap` re-writes renderer attributes unconditionally, triggering re-pagination and shifting the last lines of the current page onto the next page.
4. **Over-Sensitive Right-Half Click Paging & Brittle Desktop HUD**: Clicking the center of the right column (~75% width in a dual-column spread) immediately flips the page instead of toggling the top/bottom floating chrome because `isCenterZone` only covers the center 25% (`37.5%–62.5%`). Furthermore, desktop HUD visibility relies purely on hover/`onMouseLeave`, causing menus to vanish prematurely when moving the cursor toward floating panels.
5. **Sparse Desktop Floating Toolbar & Tight Horizontal Margins**: Unlike WeRead Mac, desktop click-to-reveal HUD only shows a basic progress bar and headphone button, forcing readers into `SettingsDialog` for font size, font family, margins, line spacing, themes, reading layout, and page-turn animations. Moreover, Phase 2 set `marginLeftPx/marginRightPx` to `48` while horizontal reading actually reads **`compactMarginLeftPx/compactMarginRightPx`** (`getViewInsets`), leaving outer horizontal margins stuck at a tight `16px` alongside `20px` body font.

## Solution

Deliver a cohesive, WeRead-aligned desktop reading & listening experience scoped strictly to `isVoiceAppLocal()` (leaving upstream Readest defaults, tests, and non-Voice builds intact):

1. **Separated Two-View Voice Dashboard**: Split `VoiceControlDashboard` into a focused **Controls view** (playback, speed, volume, timer, favorite quick-switch pills, prominent "Switch Voice / Model →" row) and a spacious **Voices secondary view** (back arrow, multi-row wrapped engine tabs with zero native scrollbars, search + refresh, built-in gender filter, **9+ fully visible voice rows** at standard desktop height, slim bottom play/pause bar).
2. **Selection Speak-and-Continue (Race-Safe & Privacy-Locked)**: In Voice builds, all 3 selection speak call sites send an explicit `fromSelection: true` intent with `oneTime: false`. When a controller is active, it jumps directly via `jumpToRange` without tearing down the active voice/local-only privacy lock; if a selection arrives while initialization is still in flight, it queues on the initializing session (`pendingSelectionSpeak`) and drains post-init (latest selection wins), never falling back to recreating a cloud controller if the jump fails.
3. **Zero-Reflow Overlay Mini Player + Collision-Safe Positioning**: Keep **page-reservation** clearance strictly `0` in Voice builds AND guard `FoliateViewer.applyMarginAndGap()` against redundant renderer attribute writes and Voice playback-only effect triggers so TTS start/pause/stop/dashboard transitions produce **zero** `render()`/re-pagination calls. Keep **overlay clearance** separate so `Annotator` selection popups, `JumpReturn`, `ProgressBar`, and `ContentNavBar` remain collision-free, and lift/hide `TTSMiniPlayer` cleanly around the measured 2-row desktop dock and open popovers.
4. **Intuitive Edge Click Zones & Book-Owned Click-Locked Desktop HUD**: Default Voice builds to `clickTurnZone: 'edge'` (middle 70% toggles HUD; outer 15% edges turn pages), sharing one click decision across iframe and blank-space clicks. Introduce atomic book-owned HUD locking (`hudLockedBookKey`) in `readerStore` so hovering/leaving another split pane or moving into popovers never dismisses a locked HUD, while clicking the book again, opening a modal/sidebar, or pressing `Escape` (topmost surface → popover → locked HUD) dismisses cleanly.
5. **Unified WeRead-Style Desktop Floating Dock & Popovers + True Calibrated Margins**: Replace desktop bottom bar in Voice builds with a centered frosted-glass dock (`目录`, `排版`, `主题`, `翻页`, `朗读`, `更多` + progress slider) and inline floating popovers (`font`, `theme`, `pageTurn`) writing **both** `compactMargin*` and `margin*` consistently through shared layout helpers. Calibrate Phase 3 WeRead defaults (`defaultFontSize: 17`, `compactMarginLeftPx/RightPx: 64`, `marginLeftPx/RightPx: 64`, `marginTopPx/BottomPx: 52`, `columnGapPx: 72`, `gapPercent: 10`, `maxInlineSize: 640`, `animated: true`, `pageTurnStyle: 'slide'`, `clickTurnZone: 'edge'`) and inspect raw saved settings before default-merging for non-destructive migration.

## User Stories

1. As a Voice reader opening the TTS sheet from the dock or mini-player speed pill, I want a focused playback control card without a crowded voice list, so I can adjust play/pause, speed, volume, and sleep timer cleanly.
2. As a Voice reader clicking "Switch Voice / Model" (or the mini-player voice pill), I want a dedicated full-height voice picker showing 9+ fully visible voice rows at once with multi-row wrapped engine tabs and zero thick scrollbars, so browsing and auditioning voices feels effortless.
3. As a Voice reader inside the dedicated voice picker, I want to return to the control card via Back, filter by engine/gender/search, audition voices with local privacy protection, toggle favorites, set global default voice, and pause/resume from a slim footer transport bar.
4. As a Voice reader selecting text in the middle of a page and clicking "Speak", I want playback to start at that sentence and continue seamlessly through subsequent clauses, pages, and chapters.
5. As a Voice reader selecting new text while TTS is already playing (or still initializing on a local-only engine), I want the latest selection to win cleanly without interrupting local privacy lock, resetting voice/volume/speed/timer, or falling back to cloud engines on error.
6. As a Voice reader starting, pausing, stopping TTS, opening the dashboard, or summoning the dock, I want the reading text, line wraps, and page breaks to stay pixel-identical with zero reflow or page jumps.
7. As a Voice reader with TTS playing who opens a dock popover (`排版`, `主题`, `翻页`) or selects text, I want the mini player and floating selection/jump controls to yield smoothly so zero UI panels overlap or block clicks.
8. As a Voice reader in dual-column or single-column desktop mode, I want single-clicking the middle 70% of the page (including the middle of the right column) to toggle the floating HUD rather than turning pages.
9. As a Voice reader, I want outer 15% edge bands to turn pages (or switch to Menu-only / Wide click mode right inside the `翻页` popover), while keeping selection/annotation and paragraph-mode priority intact.
10. As a Voice reader who clicked to summon the floating HUD, I want moving my cursor across the header, dock, or popovers (or hovering another split pane) to keep the HUD steady, and clicking the page or pressing `Escape` step-by-step to dismiss it cleanly.
11. As a Voice reader, I want one-click access inside the floating dock to `目录`, `排版`, `主题`, `翻页`, `朗读` (opening the dashboard if already active, starting TTS if idle), and `更多`.
12. As a Voice reader opening `排版`, I want live font size (`A-`/`A+`/slider `12–28px`), Chinese font family presets (`苹方`/`宋体`/`楷体`/`圆体`/`黑体`/`原书默认`), line-height presets & slider, real horizontal outer margin & dual-column gutter adjustments (updating both compact and full margins), paragraph spacing, and one-click reset to WeRead defaults.
13. As a Voice reader opening `主题`, I want live Day/Night/System switching and theme swatches with clear active state.
14. As a Voice reader opening `翻页`, I want live Dual-Column / Single-Column / Scroll switching, animated page-turn toggles & styles (`slide`, `curl`, `flip`, `push` via shared `applyPageTurnAttributes`), and click-zone mode controls.
15. As a Voice reader upgrading from Phase 2 or resizing across narrow/standard/wide windows, I want raw untouched Phase 2 defaults upgraded safely, customized settings preserved, and zero right-edge character clipping at every viewport width.

## Implementation Decisions

### 1. Separated Two-View Voice Dashboard (`VoiceControlDashboard`, `TTSControl`, `VoiceServiceTabs`, `TTSMiniPlayer`)

- Extend `VoiceControlDashboardProps` with `initialView?: 'controls' | 'voices'` (default `'controls'`).
- In `TTSControl.tsx`, map `sheetInitialView === 'voice' ? 'voices' : 'controls'` and pass `initialView` to `VoiceControlDashboard`, resetting `sheetInitialView` to `'main'` on close. Also subscribe cleanly to book-scoped `'tts-open-dashboard'` event (`detail: { bookKey, view?: 'controls' | 'voices' }`): only respond when `detail.bookKey === bookKey`, calling `tts.refreshTtsLang()`, setting `sheetInitialView`, and opening the dashboard.
- In `VoiceControlDashboard`:
  - Sync internal `viewMode` (`'controls' | 'voices'`) when `isOpen` opens or `initialView` changes while open.
  - **Controls View**: compact centered card (`w-[min(460px,calc(100vw-2rem))]`). Header (`朗读`, `从当前页开读`, Settings icon, Close button); prominent clickable Voice/Model selector button (`data-testid="dashboard-open-voices-btn"`) showing current `voiceDisplay` (switching spinner or icon, active voice label, chevron →); compact favorite chips strip; 6-button transport; speed slider + 5 preset chips; independent volume slider + mute; sleep timer chips + live countdown.
  - **Voices View**: spacious dialog (`w-[min(640px,calc(100vw-2rem))] h-[min(86vh,720px)] flex flex-col`). Compact header (`px-4 py-2`) with Back button (`data-testid="dashboard-voices-back-btn"` returning to `'controls'`), title `选择音色与模型`, compact active voice pill, Refresh button, Close button; wrapped `VoiceServiceTabs` (`scrollable={false}`) with `compact` spacing; compact single-line search input (`h-8`); scrollable `VoiceList` area (`min-h-0 flex-1 overflow-y-auto`) without any duplicate gender filter outside `VoiceList` (relying solely on `VoiceList`'s built-in `Gender` radiogroup); slim bottom playback strip (`h-11 px-4 border-t`) with Play/Pause toggle + current voice name. At `800px` desktop height (`688px` dialog height), keep vertical rhythm compact so **9+ voice rows** fit simultaneously in viewport without scrolling.
  - Add `[scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden` to `VoiceServiceTabs` even when `scrollable={true}` so thick native scrollbars never render.
  - Preserve all local-only privacy-safe preview logic, favorite persistence, global default setting, and offline group diagnostics across both views.

### 2. Selection Speak-and-Continue (`Annotator`, `useTTSControl`, `TTSController`)

- **Explicit Selection Intent**: All 3 `Annotator.tsx` callers (`1607`, `2521`, `3137`) pass `fromSelection: true` when dispatching `'tts-speak'` (alongside cloned `range` and `index`). Only when `isVoiceAppLocal()` is true does `Annotator.handleSpeakText` pass `oneTime: false`; non-Voice builds keep `oneTime: true` unchanged so upstream `AnnotatorShortcuts.test.tsx` and selection behavior remain 100% preserved. Paragraph Mode (`paragraphTts.ts`) and RSVP (`rsvpTts.ts`) do NOT set `fromSelection` and are completely unaffected.
- **Exact Selection Start vs Resume**:
  - In `useTTSControl.ts` (`handleTTSSpeak`): validate `ttsFromIndex` with `typeof index === 'number' && index >= 0` (NOT truthy `if (!ttsFromIndex)`, which broke section `0`!).
  - When `fromSelection && isVoiceAppLocal() && !oneTime && ttsSpeakRange`:
    - Do NOT invoke `startInNextText(ttsSpeakRange)` — pass `ttsSpeakRange` directly into `startFromRange(ttsSpeakRange, ttsFromIndex)` so foliate-js `tts.from(targetRange)` begins at the sentence containing the selection and continues through all subsequent clauses, sentences, pages, and chapters.
    - Branch BEFORE tearing down any live controller:
      1. If `isStartingTTSRef.current` is currently `true` (controller initialization in flight) for this book, record `pendingSelectionSpeakRef.current = { range: ttsSpeakRange.cloneRange(), index: ttsFromIndex, generation: startGenerationRef.current }` and return without dropping the click or recreating the controller! Once `init()` + `initViewTTS()` completes for that generation (and if `pendingSelectionSpeakRef.current` wasn't invalidated by stop/unmount/new start), drain the latest queued selection via `ttsController.jumpToRange(queued.range, queued.index, true)` instead of the stale initial page range.
      2. Else if `ttsControllerRef.current && typeof ttsControllerRef.current.jumpToRange === 'function'`: re-engage follow (`followingTTSLocationRef.current = true; setShowBackToCurrentTTSLocation(false)`), set optimistic playing UI state (`setTtsError(null); setIsPlaying(true); setIsPaused(false); emitPlaybackState('playing')`), and await `ttsControllerRef.current.jumpToRange(ttsSpeakRange, ttsFromIndex, true)`. Handle `'cancelled'` by checking if superseded or if init failed; handle `'no-text'` / `'init-failed'` by rolling back to paused (`setIsPlaying(false); setIsPaused(true); emitPlaybackState('paused')`) and showing an error toast — **NEVER fall through to recreating a new controller** (preserving strict local-only privacy lock, active voice, speed, volume, and timer).
      3. Else (idle / no active controller): run normal startup with `oneTime = false`, `ttsFromRange = ttsSpeakRange`, and `ttsController.speak(ssml, false, ...)`, rolling back `setShowIndicator(false)`, `setIsPlaying(false)`, and `setTTSEnabled(bookKey, false)` if `ssml` is empty or fails!
- **Distinguish Failed Section Init from Superseded Jump in `TTSController.jumpToRange`**:
  - Return `'init-failed'` when `#initTTSForSection` returns `false` while keeping `'cancelled'` strictly for `seq !== #jumpSeq || #terminated`, so `useTTSControl` updates playing/paused/error state accurately without swallowing section-load failures silently.

### 3. Zero-Reflow Overlay Mini Player & Collision Protection (`ttsMiniPlayerPosition`, `FoliateViewer`, `TTSMiniPlayer`, `ProgressBar`, `Annotator`, `JumpReturn`, `ContentNavBar`)

- **Separate Page Reservation vs Overlay Clearance in `ttsMiniPlayerPosition.ts`**:
  - `getTTSPageReservationClearance(viewSettings, safeAreaBottom, options)`: returns **`0`** whenever `isVoiceAppLocal()` is true (unless `options?.overlayOnly === false`), and delegates to `getTTSMiniPlayerClearance(...)` otherwise. `FoliateViewer.applyMarginAndGap()` uses `getTTSPageReservationClearance` exclusively!
  - `getTTSMiniPlayerClearance(...)` retains its existing non-zero UI clearance math for overlay positioning (`Annotator`, `JumpReturn`, `ProgressBar`, `ContentNavBar`) AND existing upstream `tts-mini-player-position.test.ts` contracts!
- **Zero Redundant Writes in `FoliateViewer.applyMarginAndGap()`**:
  - Read current renderer attributes (`getAttribute`) before calling `setAttribute` / `removeAttribute` for `margin-top`, `margin-right`, `margin-bottom`, `margin-left`, `gap`, `column-gap`, `scroll-direction`, `flow`, `no-continuous-scroll` — only call `setAttribute` / `removeAttribute` when the value actually changed!
  - In `FoliateViewer`'s layout `useEffect` dependency array, gate Voice playback-only triggers so when `isVoiceAppLocal()` is true (`getTTSPageReservationClearance` is always `0`), toggling TTS does NOT even trigger `applyMarginAndGap()`!
- **Dynamic Dock Height & Collision Avoidance in `TTSMiniPlayer.tsx`**:
  - Measure the visible desktop/mobile dock height (`panelTopOffset` via ResizeObserver on `.footer-bar` / visible dock element) so `TTSMiniPlayer` stacks cleanly above the 2-row dock when `barVisible && bottomBarTab === ''`.
  - When `isVoiceAppLocal()` and `barVisible && bottomBarTab !== ''` (a dock popover is open), hide `TTSMiniPlayer` (`pointer-events-none opacity-0`) so it never collides with popovers, and refine Voice card styling (`sm:max-w-[400px] not-eink:bg-base-100/95 not-eink:backdrop-blur-md border border-base-content/10 shadow-xl`). Ensure `Back to Read Aloud` pill and `TTSControl` error alerts remain unobstructed.

### 4. WeRead-Calibrated Typography, True Outer Margins, Migration & Edge Clipping Audit (`settingsService`, `types/settings`, `FoliateViewer`, `style.ts`, `paginator.js`)

- **Phase 3 `getVoiceDefaultViewSettings()`**:
  - `defaultFont: 'Sans-serif'`, `sansSerifFont: 'PingFang SC'`, `serifFont: 'Songti SC'`, `defaultCJKFont: 'PingFang SC'`, `overrideFont: true`, `overrideLayout: false`
  - `defaultFontSize: 17`, `lineHeight: 1.85`, `paragraphMargin: 0.85`, `textIndent: 2`, `fullJustification: true`
  - `maxColumnCount: 2`, `maxInlineSize: 640`
  - `marginTopPx: 52`, `marginBottomPx: 52`, `marginLeftPx: 64`, `marginRightPx: 64`
  - **CRITICAL FIX**: Also set `compactMarginLeftPx: 64`, `compactMarginRightPx: 64`, `compactMarginTopPx: 24`, `compactMarginBottomPx: 24` because `getViewInsets()` uses `compactMarginLeftPx`/`compactMarginRightPx` for horizontal reading!
  - `gapPercent: 10`, `columnGapPx: 72`
  - `animated: true`, `pageTurnStyle: 'slide'` (will be verified live on macOS against `curl`/`flip`/`push` in Stage 4), `clickTurnZone: 'edge'`
  - `ttsPlayerStyle: 'minimal'`, `ttsHighlightGranularity: 'sentence'`, `ttsHighlightOptions: { style: 'highlight', color: '#3b82f6' }`
- **Raw Pre-Merge Migration (`upgradeVoicePhase3Defaults`)**:
  - Add optional `voiceUiProfileVersion?: number` to `SystemSettings` (`types/settings.ts`).
  - In `settingsService.loadSettings`: inspect the **raw** `settings.globalViewSettings` read from disk BEFORE merging `getDefaultViewSettings(ctx)`! Only when `isVoiceAppLocal()` and `(rawSettings.voiceUiProfileVersion ?? 0) < 3`:
    - Upgrade `compactMarginLeftPx/RightPx` if unset or still `16`/`48`;
    - Upgrade `defaultFontSize` (`20 -> 17`), `marginTopPx/BottomPx/LeftPx/RightPx` (`48 -> 52/64`), `gapPercent` (`8 -> 10`), `columnGapPx` (`48 -> 72`), `paragraphMargin` (`0.9 -> 0.85`), `maxInlineSize` (if unset or `720 -> 640`) ONLY when those fields were unset or still match exact Phase 2 defaults;
    - Enable `animated: true`, `pageTurnStyle: 'slide'` only if `animated` was unset/false and `pageTurnStyle` was unset/`'push'` and `!rawGlobal.disableClick`;
    - Set `clickTurnZone: 'edge'` if unset;
    - Stamp `settings.voiceUiProfileVersion = 3` and set `needsSave = true`.
- **Shared Margin Sync & Edge Clipping Audit**:
  - Any UI updating horizontal margins (`VoiceDesktopFooterBar` `排版` popover) MUST update BOTH `marginLeftPx/RightPx` AND `compactMarginLeftPx/RightPx` cleanly and refresh `FoliateViewer` via `compactMargin*` / `margin*` / `gapPercent` / `columnGapPx` deps.
  - Verify horizontal text edges across `780px`, `1150px`, and `1440px` viewports in Stage 4 to confirm zero right-edge glyph clipping.

### 5. Edge Click Zones, Book-Owned HUD Lock & Prioritized Escape (`types/book`, `readerStore`, `usePagination`, `FooterBar`, `HeaderBar`, `useBookShortcuts`)

- Add `clickTurnZone?: 'edge' | 'wide'` to `BookLayout` (`types/book.ts`, `'wide'` in `DEFAULT_BOOK_LAYOUT`, `'edge'` in `getVoiceDefaultViewSettings()`).
- Export pure `isCenterZone(clientX, zoneStartX, zoneWidth, clickTurnZone = 'wide')`:
  - `'edge'`: `clientX >= zoneStartX + zoneWidth * 0.15 && clientX <= zoneStartX + zoneWidth * 0.85` (middle 70% toggles HUD; outer 15% edges turn pages).
  - `'wide'`: `clientX >= zoneStartX + zoneWidth * 0.375 && clientX <= zoneStartX + zoneWidth * 0.625` (upstream 25%).
- **Book-Owned HUD Lock in `readerStore` (keeping partial-store mock compatibility)**:
  - Add `hudLockedBookKey: string | null`, `openLockedHud: (key: string) => void`, `dismissHud: (key?: string) => void` (clearing `hoveredBookKey`, `hudLockedBookKey`, and `bottomBarTab` atomically; if `key` is provided, only dismiss if `hoveredBookKey === key` or `hudLockedBookKey === key`). Keep `setHoveredBookKey(null | '')` clearing `hudLockedBookKey` and `bottomBarTab` when clearing the active owner. Always access new store actions optionally (`?.`) at call sites where partial test mocks exist (`HeaderBar`, `useBookShortcuts`).
  - Ignore foreign `onMouseEnter` / `onMouseLeave` across split panes when another `hudLockedBookKey` is set (only explicit click on pane B transfers lock to B; closing A dismisses A's lock).
- **Shared Click Decision Helper in `usePagination.ts`**:
  - Unify `iframe-single-click` and blank-space `msg.type === 'click'` through one helper `resolveReaderClickAction(...)`:
    1. Respect selection/toolbar consumers (`iframe-single-click` event) and `ParagraphOverlay` first.
    2. When `hudLockedBookKey === bookKey` or `hoveredBookKey === bookKey`: ANY click on the book dismisses the locked HUD (`dismissHud(bookKey)`) cleanly instead of turning pages or opening media underneath.
    3. Else check `viewSettings.disableClick || isCenterZone(clientX, zoneStartX, zoneWidth, viewSettings.clickTurnZone ?? 'wide')` (preserving per-column zone math for fixed-layout/media `#6745`):
       - On center/disabled click: in Voice builds, call `openLockedHud(bookKey)`; otherwise toggle `setHoveredBookKey(bookKey)`. (Preserve `#6424` media-open behavior for media taps.)
       - On outer edge click when HUD is hidden: turn page (`resolveTurnSide` + `viewPagination`) or move reading ruler.
- **Prioritized `Escape` Chain**:
  - Topmost active modal / `VoiceControlDashboard` / Vim find handles `Escape` first.
  - Otherwise, if `bottomBarTab !== ''`, `Escape` clears `bottomBarTab` (`setBottomBarTab('')`) while keeping HUD visible.
  - Otherwise, if `hoveredBookKey` / `hudLockedBookKey` is active, `Escape` calls `dismissHud()`.
  - Update `useBookShortcuts` `onToggleToolbar` to call `openLockedHud` / `dismissHud` consistently when `isVoiceAppLocal()`.

### 6. WeRead-Aligned Desktop Floating Dock & Popovers (`VoiceDesktopFooterBar`, `VoiceFooterPopovers`, `FooterBar`, `HeaderBar`, `zh-CN/translation.json`)

- **Mounting Gate (`FooterBar.tsx`)**: Keep the exact responsive split (`!forceMobileLayout && sm:`) so window resizes and split view transition cleanly: render `VoiceDesktopFooterBar` when `isVoiceAppLocal()` and `DesktopFooterBar` when `!isVoiceAppLocal()`.
- **Floating Bottom Dock (`VoiceDesktopFooterBar.tsx`)**:
  - Centered frosted pill/card (`w-[min(740px,calc(100%-2rem))] mx-auto mb-3 rounded-2xl border border-base-content/10 bg-base-100/95 backdrop-blur-md shadow-xl px-4 py-2.5`).
  - Top row: `Prev Section`, clickable `PageJumpInput`, progress range slider (`0–100`), percentage readout, `Next Section`, and Back/Forward history buttons when `canGoBack || canGoForward`.
  - Bottom row: 6 WeRead-style icon+label buttons (`目录`, `排版`, `主题`, `翻页`, `朗读`, `更多`). Clicking `朗读`: if `viewState?.ttsEnabled`, dismisses HUD and dispatches `'tts-open-dashboard'` with `{ bookKey, view: 'controls' }`; if idle, dismisses HUD and dispatches `'tts-speak'` with `{ bookKey }`.
- **Floating Popovers (`VoiceFooterPopovers.tsx`)**: Centered above the dock (`max-w-[540px] w-[min(540px,calc(100vw-2rem))] rounded-2xl border border-base-content/10 bg-base-100/95 backdrop-blur-md shadow-2xl p-4`), mutually exclusive via `bottomBarTab` (`'font' | 'theme' | 'pageTurn'`):
  - **`font` Popover**: Font size (`A-`, slider `12–28`, `A+`, live `px` readout), 6 quick CJK font chips (`苹方`, `宋体`, `楷体`, `圆体`, `黑体`, `原书默认`), line spacing quick chips (`1.5`, `1.85`, `2.1`) + slider (`1.2–2.4`), margin presets (`紧凑`, `舒适`, `宽边`) + margin slider (`24–96px` updating both `compactMarginLeftPx/RightPx` and `marginLeftPx/RightPx` + proportional `gapPercent`) + dual-column gutter slider (`32–112px` when `maxColumnCount > 1 && !scrolled`) + paragraph spacing slider (`0.4–1.6em`), `恢复默认排版`, `更多排版设置…`.
  - **`theme` Popover**: Mode selector (`日间`, `夜间`, `跟随系统`) + built-in & custom theme swatches.
  - **`pageTurn` Popover**: Layout mode (`双栏`, `单栏`, `上下滚动`) reusing `ViewMenu`'s exact renderer attribute sequence + `applyPageTurnAttributes`; Page-turn animation toggle (`animated`) + 4 styles (`slide`, `curl`, `flip`, `push`) syncing `saveViewSettings`, `renderer.toggleAttribute('animated', ...)`, and `applyPageTurnAttributes`; Click-to-turn zone selector (`仅边缘翻页`, `仅呼出菜单`, `宽区域翻页`).
- **HeaderBar Polish**: Frosted-glass surface when `isVoiceAppLocal()`, safe macOS traffic-light spacing, honors `hudLockedBookKey`.
- **Full `zh-CN` Translations**: Add all new UI labels to `apps/readest-app/public/locales/zh-CN/translation.json`.

## Testing Decisions

- Test external behavior across real component/hook/store seams:
  1. `src/__tests__/components/tts-mini-player-position.test.ts` (keep upstream `getTTSMiniPlayerClearance` assertions 100% green + add `getTTSPageReservationClearance` Voice zero-reflow + `FoliateViewer` unchanged-attribute tests).
  2. `src/__tests__/hooks/useTTSControl-selection-continue.test.tsx` (test all 3 selection speak entries in Voice vs upstream `AnnotatorShortcuts.test.tsx` non-Voice, mid-init queued selection, active `jumpToRange` preserving privacy lock, no fallthrough on failure, empty-speech rollback, section `0` index).
  3. `src/__tests__/components/tts/VoiceControlDashboard.test.tsx` (Controls vs Voices split views, Back button, wrapped tabs with zero thick scrollbar class, bottom playback strip, privacy-safe preview, 9+ rows visible geometry).
  4. `src/__tests__/services/voice-phase3-defaults-and-migration.test.ts` (Phase 3 defaults including `compactMarginLeftPx/RightPx: 64`, raw pre-merge migration for fresh/partial/customized/double-loaded profiles, preservation of `disableClick: true`, non-Voice isolation).
  5. `src/__tests__/hooks/usePagination-click-zones.test.ts` (`isCenterZone` `'edge'` vs `'wide'` vs `disableClick`, shared iframe/blank-space decision, per-column media, book-owned `hudLockedBookKey` across split panes A/B, Escape chain).
  6. `src/__tests__/components/footerbar/VoiceDesktopFooterBar.test.tsx` (Voice desktop dock vs upstream `DesktopFooterBar`, `font`/`theme`/`pageTurn` popovers updating both compact+full horizontal margins, `applyPageTurnAttributes`, active-TTS `tts-open-dashboard`, HUD lock immunity to `onMouseLeave`).

## Out of Scope

- Changing upstream Readest UX when `isVoiceAppLocal()` is `false`.
- Replacing `foliate-js` CSS column engine or modifying Python local MLX hub `/engines/*` routes.

## Further Notes

- Live macOS testing in Stage 4 will measure 9+ visible rows in the Voices secondary picker, compare reading layout side-by-side against `local-references/weread-ref.png`, verify zero right-edge clipping at narrow/standard/wide widths, verify TTS OFF vs ON pixel-identical text layout, and benchmark real `slide`, `curl`, `flip`, and `push` smoothness on macOS WKWebView.
