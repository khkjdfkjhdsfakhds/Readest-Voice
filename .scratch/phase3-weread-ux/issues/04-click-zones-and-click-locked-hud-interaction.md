# 04: Edge Click Zones, Book-Owned HUD Lock & Prioritized Escape

**What to build:** Replace over-sensitive right-half click paging with WeRead-style edge-only paging (middle 70% toggles HUD, outer 15% edges turn pages), introduce atomic book-owned HUD locking so cursor motion across floating bars/popovers or split panes never prematurely dismisses controls, and unify click & `Escape` prioritization.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `BookLayout` / `ViewSettings` adds `clickTurnZone?: 'edge' | 'wide'` (`'wide'` upstream default, `'edge'` Voice default). `isCenterZone` exports and implements `[0.15, 0.85]` for `'edge'` and `[0.375, 0.625]` for `'wide'`.
- [ ] `readerStore` adds book-owned HUD lock state (`hudLockedBookKey`, `openLockedHud`, `dismissHud`) synchronized with `hoveredBookKey` (`''` and `null`) and `bottomBarTab`, using safe optional calls (`?.`) so partial-store upstream tests keep passing.
- [ ] `usePagination` routes both iframe single-clicks and blank-space clicks through one shared decision helper: selection/toolbar and paragraph handlers retain priority; clicking when HUD is visible/locked dismisses HUD cleanly (before opening media or turning pages); center/disabled clicks open locked HUD in Voice mode; outer 15% clicks turn pages when HUD is hidden.
- [ ] `HeaderBar`, `FooterBar`, and `useBookShortcuts` ignore foreign hover/leave events while a book's HUD is locked (`hudLockedBookKey === bookKey` or `bottomBarTab !== ''` or `isDropdownOpen`), while handling split-pane lock transfers and book close cleanly.
- [ ] `Escape` dismisses in strict top-down priority (modal/dashboard/Vim find → open `bottomBarTab` popover → locked HUD), consuming the key once per step.
- [ ] `usePagination-click-zones.test.ts`, existing `HeaderBar.test.tsx` / `useBookShortcuts.test.tsx`, and `pnpm --filter @readest/readest-app lint` pass completely.
