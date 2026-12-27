// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getColumnGapHostTracks, getHorizontalColumnMetrics } from 'foliate-js/paginator.js';
import {
  DEFAULT_BOOK_LAYOUT,
  DEFAULT_SYSTEM_SETTINGS,
  SETTINGS_FILENAME,
} from '@/services/constants';
import * as localVoicePrivacy from '@/services/tts/localVoicePrivacy';
import {
  getDefaultViewSettings,
  getVoiceDefaultViewSettings,
  loadSettings,
  type Context,
} from '@/services/settingsService';
import type { SystemSettings } from '@/types/settings';
import type { FileSystem } from '@/types/system';
import { expectsColumnSpread, getMinColumnRatio } from '@/utils/config';
import { getViewInsets } from '@/utils/insets';
import { getStyles } from '@/utils/style';

const createMemoryFs = (diskSettings?: Record<string, unknown>) => {
  const files = new Map<string, string>();
  if (diskSettings !== undefined) {
    files.set(SETTINGS_FILENAME, JSON.stringify(diskSettings));
  }
  const writeCalls: Array<{ path: string; content: string }> = [];
  const fs = {
    resolvePath: vi.fn(),
    getURL: vi.fn(() => ''),
    getBlobURL: vi.fn(async () => ''),
    getImageURL: vi.fn(async () => ''),
    openFile: vi.fn(async () => new File([], 'f')),
    copyFile: vi.fn(async () => {}),
    readFile: vi.fn(async (path: string) => {
      const val = files.get(path);
      if (val === undefined) throw new Error(`ENOENT: ${path}`);
      return val;
    }),
    writeFile: vi.fn(async (path: string, _base: unknown, content: string | ArrayBuffer | File) => {
      if (typeof content === 'string') {
        files.set(path, content);
        writeCalls.push({ path, content });
      }
    }),
    removeFile: vi.fn(async () => {}),
    readDir: vi.fn(async () => []),
    createDir: vi.fn(async () => {}),
    removeDir: vi.fn(async () => {}),
    exists: vi.fn(async (path: string) => files.has(path)),
    stats: vi.fn(async (path: string) => ({
      isFile: files.has(path),
      isDirectory: false,
      size: files.get(path)?.length ?? 0,
      mtime: null,
      atime: null,
      birthtime: null,
    })),
    getPrefix: vi.fn(async () => '/tmp/Readest/Books'),
  } as unknown as FileSystem;
  return { fs, files, writeCalls };
};

const makeContext = (diskSettings?: Record<string, unknown>, overrides: Partial<Context> = {}) => {
  const mem = createMemoryFs(diskSettings);
  const ctx: Context = {
    fs: mem.fs,
    isMobile: false,
    isDesktopApp: true,
    isEink: false,
    isAppDataSandbox: false,
    ...overrides,
  };
  return { ctx, ...mem };
};

describe('Phase 3 WeRead typography defaults and true outer margins', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.__READEST_VOICE_APP_LOCAL;
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete window.__READEST_VOICE_APP_LOCAL;
    localStorage.clear();
  });

  it('provides WeRead-calibrated defaults including 64px compact horizontal margins and edge click zones in Voice builds', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const { ctx } = makeContext();
    const defaults = getDefaultViewSettings(ctx);

    expect(defaults).toMatchObject({
      defaultFont: 'Sans-serif',
      sansSerifFont: 'PingFang SC',
      serifFont: 'Songti SC',
      defaultCJKFont: 'PingFang SC',
      overrideFont: true,
      overrideLayout: false,
      defaultFontSize: 17,
      lineHeight: 1.85,
      paragraphMargin: 0.85,
      textIndent: 2,
      fullJustification: true,
      maxColumnCount: 2,
      maxInlineSize: 640,
      marginTopPx: 52,
      marginBottomPx: 52,
      marginLeftPx: 64,
      marginRightPx: 64,
      compactMarginTopPx: 24,
      compactMarginBottomPx: 24,
      compactMarginLeftPx: 64,
      compactMarginRightPx: 64,
      gapPercent: 10,
      columnGapPx: 72,
      animated: true,
      pageTurnStyle: 'slide',
      clickTurnZone: 'edge',
      ttsPlayerStyle: 'minimal',
      ttsHighlightGranularity: 'sentence',
      ttsHighlightOptions: { style: 'highlight', color: '#3b82f6' },
    });

    // Horizontal reading uses compactMarginLeftPx / compactMarginRightPx via getViewInsets().
    expect(getViewInsets(defaults)).toEqual({
      top: 52,
      right: 64,
      bottom: 52,
      left: 64,
    });
    expect(getViewInsets({ ...defaults, showHeader: false, showFooter: false })).toEqual({
      top: 24,
      right: 64,
      bottom: 24,
      left: 64,
    });
  });

  it('keeps upstream DEFAULT_BOOK_LAYOUT clickTurnZone as wide and leaves non-Voice defaults untouched', () => {
    expect(DEFAULT_BOOK_LAYOUT.clickTurnZone).toBe('wide');

    const { ctx } = makeContext();
    const standard = getDefaultViewSettings(ctx);
    expect(standard.clickTurnZone).toBe('wide');
    expect(standard.defaultFontSize).toBe(16);
    expect(standard.compactMarginLeftPx).toBe(16);
    expect(standard.compactMarginRightPx).toBe(16);
    expect(standard.animated).toBe(false);
    expect(standard.pageTurnStyle).toBe('push');
  });
});

describe('Phase 3 raw pre-merge migration in settingsService.loadSettings', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.__READEST_VOICE_APP_LOCAL;
    vi.unstubAllEnvs();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    delete window.__READEST_VOICE_APP_LOCAL;
    localStorage.clear();
  });

  it('upgrades untouched Phase 2 defaults, stamps voiceUiProfileVersion=4, and saves idempotently', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const phase2Disk = {
      version: 1,
      kosync: { deviceId: 'ko-1' },
      bookorbit: { deviceId: 'bo-1' },
      replicaDeviceId: 'rep-1',
      seededCustomTTSPresetIds: [
        'local-voxcpm2',
        'local-qwen3',
        'cloud-minimax-turbo',
        'cloud-minimax-hd',
      ],
      globalViewSettings: {
        serifFont: 'Bitter',
        defaultFontSize: 20,
        paragraphMargin: 0.9,
        maxInlineSize: 720,
        marginTopPx: 48,
        marginBottomPx: 48,
        marginLeftPx: 48,
        marginRightPx: 48,
        compactMarginTopPx: 16,
        compactMarginBottomPx: 16,
        compactMarginLeftPx: 16,
        compactMarginRightPx: 16,
        gapPercent: 8,
        columnGapPx: 48,
        animated: false,
        pageTurnStyle: 'push',
      },
    };

    const { ctx, files, writeCalls } = makeContext(phase2Disk);
    const first = await loadSettings(ctx);

    expect(first.voiceUiProfileVersion).toBe(4);
    expect(first.globalViewSettings).toMatchObject({
      serifFont: 'Songti SC',
      defaultFontSize: 17,
      paragraphMargin: 0.85,
      maxInlineSize: 640,
      marginTopPx: 52,
      marginBottomPx: 52,
      marginLeftPx: 64,
      marginRightPx: 64,
      compactMarginTopPx: 24,
      compactMarginBottomPx: 24,
      compactMarginLeftPx: 64,
      compactMarginRightPx: 64,
      gapPercent: 10,
      columnGapPx: 72,
      animated: true,
      pageTurnStyle: 'slide',
      clickTurnZone: 'edge',
    });

    expect(writeCalls.some((w) => w.path === SETTINGS_FILENAME)).toBe(true);
    const savedOnDisk = JSON.parse(files.get(SETTINGS_FILENAME)!) as SystemSettings;
    expect(savedOnDisk.voiceUiProfileVersion).toBe(4);
    expect(savedOnDisk.globalViewSettings.compactMarginLeftPx).toBe(64);

    // Reloading again does NOT re-write when already at voiceUiProfileVersion=4.
    writeCalls.length = 0;
    const second = await loadSettings(ctx);
    expect(second.voiceUiProfileVersion).toBe(4);
    expect(writeCalls).toEqual([]);
  });

  it('upgrades compactMarginLeftPx/RightPx when set to 48 and handles partial pre-v3 settings', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const { ctx } = makeContext({
      version: 1,
      globalViewSettings: {
        compactMarginLeftPx: 48,
        compactMarginRightPx: 48,
      },
    });

    const loaded = await loadSettings(ctx);
    expect(loaded.voiceUiProfileVersion).toBe(4);
    expect(loaded.globalViewSettings.compactMarginLeftPx).toBe(64);
    expect(loaded.globalViewSettings.compactMarginRightPx).toBe(64);
    expect(loaded.globalViewSettings.clickTurnZone).toBe('edge');
    expect(loaded.globalViewSettings.animated).toBe(true);
    expect(loaded.globalViewSettings.pageTurnStyle).toBe('slide');
  });

  it('preserves user-customized Phase 2 values while upgrading untouched fields', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const customRaw = {
      version: 1,
      globalViewSettings: {
        serifFont: 'Georgia',
        defaultFontSize: 22,
        paragraphMargin: 1.2,
        maxInlineSize: 800,
        marginTopPx: 40,
        marginBottomPx: 40,
        marginLeftPx: 32,
        marginRightPx: 32,
        compactMarginTopPx: 12,
        compactMarginBottomPx: 12,
        compactMarginLeftPx: 28,
        compactMarginRightPx: 28,
        gapPercent: 6,
        columnGapPx: 36,
        animated: false,
        pageTurnStyle: 'curl',
        clickTurnZone: 'wide',
      },
    };
    const snapshot = structuredClone(customRaw);

    const { ctx } = makeContext(customRaw);
    const loaded = await loadSettings(ctx);

    expect(loaded.voiceUiProfileVersion).toBe(4);
    expect(loaded.globalViewSettings).toMatchObject(snapshot.globalViewSettings);
  });

  it('preserves disableClick=true and keeps animated=false / pageTurnStyle=push when upgrading from Phase 2', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    // Case A: explicit Phase 2 animated=false + pageTurnStyle='push' + disableClick=true
    const { ctx: ctxA } = makeContext({
      version: 1,
      globalViewSettings: {
        disableClick: true,
        animated: false,
        pageTurnStyle: 'push',
        defaultFontSize: 20,
      },
    });
    const loadedA = await loadSettings(ctxA);
    expect(loadedA.globalViewSettings.disableClick).toBe(true);
    expect(loadedA.globalViewSettings.animated).toBe(false);
    expect(loadedA.globalViewSettings.pageTurnStyle).toBe('push');
    expect(loadedA.globalViewSettings.defaultFontSize).toBe(17);

    // Case B: unset animated/pageTurnStyle alongside disableClick=true on disk
    const { ctx: ctxB } = makeContext({
      version: 1,
      globalViewSettings: {
        disableClick: true,
      },
    });
    const loadedB = await loadSettings(ctxB);
    expect(loadedB.globalViewSettings.disableClick).toBe(true);
    expect(loadedB.globalViewSettings.animated).toBe(false);
    expect(loadedB.globalViewSettings.pageTurnStyle).toBe('push');

    // Case C: user intentionally set animated=true with pageTurnStyle='push' (do not overwrite 'push' with 'slide')
    const { ctx: ctxC } = makeContext({
      version: 1,
      globalViewSettings: {
        animated: true,
        pageTurnStyle: 'push',
      },
    });
    const loadedC = await loadSettings(ctxC);
    expect(loadedC.globalViewSettings.animated).toBe(true);
    expect(loadedC.globalViewSettings.pageTurnStyle).toBe('push');
  });

  it('does not re-upgrade user overrides once voiceUiProfileVersion is 3', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const { ctx } = makeContext({
      version: 1,
      voiceUiProfileVersion: 3,
      globalViewSettings: {
        defaultFontSize: 20,
        marginLeftPx: 48,
        compactMarginLeftPx: 48,
        animated: false,
        pageTurnStyle: 'push',
        clickTurnZone: 'wide',
      },
    });

    const loaded = await loadSettings(ctx);
    expect(loaded.globalViewSettings.defaultFontSize).toBe(20);
    expect(loaded.globalViewSettings.marginLeftPx).toBe(48);
    expect(loaded.globalViewSettings.compactMarginLeftPx).toBe(48);
    expect(loaded.globalViewSettings.animated).toBe(false);
    expect(loaded.globalViewSettings.pageTurnStyle).toBe('push');
    expect(loaded.globalViewSettings.clickTurnZone).toBe('wide');
  });

  it('never runs Voice Phase 3 migration on non-Voice builds', async () => {
    const { ctx } = makeContext({
      version: 1,
      globalViewSettings: {
        defaultFontSize: 20,
        marginLeftPx: 48,
        compactMarginLeftPx: 16,
        animated: false,
        pageTurnStyle: 'push',
      },
    });

    const loaded = await loadSettings(ctx);
    expect(loaded.voiceUiProfileVersion).toBeUndefined();
    expect(loaded.globalViewSettings.defaultFontSize).toBe(20);
    expect(loaded.globalViewSettings.marginLeftPx).toBe(48);
    expect(loaded.globalViewSettings.compactMarginLeftPx).toBe(16);
    expect(loaded.globalViewSettings.animated).toBe(false);
    expect(loaded.globalViewSettings.pageTurnStyle).toBe('push');
    expect(loaded.globalViewSettings.clickTurnZone).toBe('wide');
  });

  it('starts fresh installs at voiceUiProfileVersion=4 without running migration or writing solely for migration', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    // 1. Real empty-disk fresh install starts at v4 with Phase 3 defaults and writes idempotently
    const { ctx: freshCtx, writeCalls: freshWrites } = makeContext(undefined);
    const freshLoaded = await loadSettings(freshCtx);
    expect(freshLoaded.voiceUiProfileVersion).toBe(4);
    expect(freshLoaded.globalViewSettings).toMatchObject(getVoiceDefaultViewSettings());
    freshWrites.length = 0;
    const reloaded = await loadSettings(freshCtx);
    expect(reloaded.voiceUiProfileVersion).toBe(4);
    expect(freshWrites).toEqual([]);

    // 2. When device IDs, bookshelves, and presets do not require persistence, fresh install
    // without a settings file must perform ZERO writes (no write purely due to migration).
    const origKosyncId = DEFAULT_SYSTEM_SETTINGS.kosync!.deviceId;
    const origBookorbitId = DEFAULT_SYSTEM_SETTINGS.bookorbit!.deviceId;
    const origReplicaId = DEFAULT_SYSTEM_SETTINGS.replicaDeviceId;
    const origBookshelves = DEFAULT_SYSTEM_SETTINGS.bookshelves;
    DEFAULT_SYSTEM_SETTINGS.kosync!.deviceId = 'ko-fresh';
    DEFAULT_SYSTEM_SETTINGS.bookorbit!.deviceId = 'bo-fresh';
    DEFAULT_SYSTEM_SETTINGS.replicaDeviceId = 'rep-fresh';
    DEFAULT_SYSTEM_SETTINGS.bookshelves = { rows: {}, legacySettingsMigrated: true };
    const seedSpy = vi.spyOn(localVoicePrivacy, 'seedVoiceCustomTTSPresets').mockReturnValue(false);
    try {
      const { ctx, writeCalls } = makeContext(undefined);
      const loaded = await loadSettings(ctx);
      expect(loaded.voiceUiProfileVersion).toBe(4);
      expect(loaded.globalViewSettings).toMatchObject(getVoiceDefaultViewSettings());
      expect(writeCalls).toEqual([]);
    } finally {
      seedSpy.mockRestore();
      DEFAULT_SYSTEM_SETTINGS.kosync!.deviceId = origKosyncId;
      DEFAULT_SYSTEM_SETTINGS.bookorbit!.deviceId = origBookorbitId;
      DEFAULT_SYSTEM_SETTINGS.replicaDeviceId = origReplicaId;
      DEFAULT_SYSTEM_SETTINGS.bookshelves = origBookshelves;
    }
  });
});

// Mirrors Paginator.#beforeRender() host grid + columnize() geometry so we can
// audit narrow (780px), standard (1150px), and wide (1440px) desktop viewports
// with Phase 3 defaults and extreme slider bounds.
function simulatePaginatorGeometry(
  hostWidth: number,
  options: {
    marginLeft: number;
    marginRight: number;
    gapPercent: number;
    columnGap: number;
    maxColumnCount: number;
    maxInlineSize: number;
  },
) {
  const { marginLeft, marginRight, gapPercent, columnGap, maxColumnCount, maxInlineSize } = options;
  const minColumnSize = maxInlineSize * getMinColumnRatio();
  const oneColumn = hostWidth > maxInlineSize && hostWidth < minColumnSize * 2;
  const columnCount = Math.min(
    maxColumnCount,
    oneColumn ? 1 : Math.ceil(Math.floor(hostWidth) / Math.floor(maxInlineSize)),
  );
  const effectiveColumnGap = columnCount > 1 && columnGap > 0 ? columnGap : null;
  const hostGap = (gapPercent / 100) * hostWidth;
  const maxWidth = oneColumn ? maxInlineSize : maxInlineSize * maxColumnCount;
  const tracks =
    effectiveColumnGap != null
      ? getColumnGapHostTracks({ columnGap: effectiveColumnGap, marginLeft, marginRight, hostGap })
      : {
          outerMinLeft: (columnCount - 1) * (marginLeft / 4 + hostGap / 4),
          outerMinRight: (columnCount - 1) * (marginRight / 4 + hostGap / 4),
          capExtra: 0,
        };
  const middleCap = Math.max(0, maxWidth - hostGap + tracks.capExtra);
  const fixedMinTotal = tracks.outerMinLeft + marginLeft + marginRight + tracks.outerMinRight;
  const middleWidth = Math.min(
    middleCap,
    Math.max(0, hostWidth - marginLeft - marginRight - tracks.outerMinLeft - tracks.outerMinRight),
  );
  const extraOuterEach = Math.max(0, hostWidth - marginLeft - marginRight - middleWidth) / 2;
  const outerTrackLeft = Math.max(tracks.outerMinLeft, extraOuterEach);
  const outerTrackRight = Math.max(tracks.outerMinRight, extraOuterEach);
  const containerWidth = Math.min(hostWidth, marginLeft + middleWidth + marginRight);
  const g = gapPercent / 100;
  const gap = (-g / (g - 1)) * containerWidth;
  const rawColumnWidth = containerWidth / columnCount - gap - marginRight / 2 - marginLeft / 2;
  const metrics = getHorizontalColumnMetrics({
    width: containerWidth,
    marginLeft,
    marginRight,
    gap,
    columnWidth: rawColumnWidth,
    columnCount,
    columnGap: effectiveColumnGap,
  });
  const pageWidth = containerWidth / columnCount;
  const pageContentWidth = pageWidth - metrics.sidePaddingLeft - metrics.sidePaddingRight;
  const cssColumnsPerPage = Math.max(
    1,
    Math.floor((pageContentWidth + metrics.columnGap) / (metrics.columnWidth + metrics.columnGap)),
  );
  return {
    columnCount,
    containerWidth,
    outerTrackLeft,
    outerTrackRight,
    outerVisualLeft: outerTrackLeft + metrics.sidePaddingLeft,
    outerVisualRight: outerTrackRight + metrics.sidePaddingRight,
    fixedMinTotal,
    cssColumnsPerPage,
    ...metrics,
  };
}

describe('Phase 3 horizontal column geometry and zero-edge-clipping audit', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15',
      configurable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 0, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('produces balanced columns and generous right-edge padding across 780px, 1150px, and 1440px widths', () => {
    const { ctx } = makeContext();
    const defaults = getDefaultViewSettings(ctx);
    const insets = getViewInsets(defaults);

    // Narrow desktop (780px): gracefully falls back to 1 column.
    expect(expectsColumnSpread(defaults, 780)).toBe(false);
    const narrow = simulatePaginatorGeometry(780, {
      marginLeft: insets.left,
      marginRight: insets.right,
      gapPercent: defaults.gapPercent,
      columnGap: defaults.columnGapPx,
      maxColumnCount: defaults.maxColumnCount,
      maxInlineSize: defaults.maxInlineSize,
    });
    expect(narrow.columnCount).toBe(1);
    expect(narrow.cssColumnsPerPage).toBe(1);
    expect(narrow.availableWidth).toBe(549);
    // Right padding inside documentElement easily clears 1em (17px) for hanging-punctuation.
    expect(narrow.sidePaddingRight).toBeGreaterThan(defaults.defaultFontSize * 2);
    expect(narrow.outerVisualLeft).toBeGreaterThan(100);
    expect(narrow.outerVisualRight).toBeGreaterThan(100);

    // Standard desktop (1150px): 2 columns with 72px center gutter and >= 89px outer margin.
    expect(expectsColumnSpread(defaults, 1150)).toBe(true);
    const standard = simulatePaginatorGeometry(1150, {
      marginLeft: insets.left,
      marginRight: insets.right,
      gapPercent: defaults.gapPercent,
      columnGap: defaults.columnGapPx,
      maxColumnCount: defaults.maxColumnCount,
      maxInlineSize: defaults.maxInlineSize,
    });
    expect(standard.columnCount).toBe(2);
    expect(standard.cssColumnsPerPage).toBe(1);
    expect(standard.columnGap).toBe(72);
    expect(standard.sidePaddingLeft).toBe(36);
    expect(standard.sidePaddingRight).toBe(36);
    expect(standard.availableWidth).toBe(449);
    expect(standard.outerVisualRight).toBeCloseTo(89.5, 1);
    expect(standard.outerVisualRight).toBeGreaterThan(standard.columnGap);
    expect(standard.sidePaddingRight).toBeGreaterThan(defaults.defaultFontSize);

    // Wide desktop (1440px): 2 columns capped at maxInlineSize=640 with 72px center gutter.
    expect(expectsColumnSpread(defaults, 1440)).toBe(true);
    const wide = simulatePaginatorGeometry(1440, {
      marginLeft: insets.left,
      marginRight: insets.right,
      gapPercent: defaults.gapPercent,
      columnGap: defaults.columnGapPx,
      maxColumnCount: defaults.maxColumnCount,
      maxInlineSize: defaults.maxInlineSize,
    });
    expect(wide.columnCount).toBe(2);
    expect(wide.cssColumnsPerPage).toBe(1);
    expect(wide.columnGap).toBe(72);
    expect(wide.sidePaddingLeft).toBe(36);
    expect(wide.sidePaddingRight).toBe(36);
    expect(wide.availableWidth).toBe(544);
    expect(wide.outerVisualRight).toBe(140);
    expect(wide.outerVisualRight).toBeGreaterThan(wide.columnGap);
    expect(wide.sidePaddingRight).toBeGreaterThan(defaults.defaultFontSize);

    // Verify stylesheet keeps justified CJK safe from right-edge word-shredding or clipping.
    const css = getStyles(defaults);
    expect(css).toContain('overflow-wrap: break-word !important');
    expect(css).toContain('--default-text-align: justify');
    expect(css).toContain('hanging-punctuation: allow-end last');
  });

  it('keeps positive column widths and single-column-per-page tiling even at tight compact margin / max gutter slider bounds', () => {
    for (const hostWidth of [780, 860, 1150, 1440]) {
      const m = simulatePaginatorGeometry(hostWidth, {
        marginLeft: 24,
        marginRight: 24,
        gapPercent: 0,
        columnGap: 112,
        maxColumnCount: 2,
        maxInlineSize: 640,
      });
      expect(m.cssColumnsPerPage).toBe(1);
      expect(m.availableWidth).toBeGreaterThan(250);
      expect(m.sidePaddingRight).toBeGreaterThanOrEqual(12);
    }
  });

  it('P3-3: preserves single-field legacy pageTurnStyle or animated user overrides when migrating settings', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    // Only pageTurnStyle: 'curl' saved -> old default animated was false, must stay false + curl
    const { ctx: curlCtx } = makeContext({
      version: 1,
      globalViewSettings: {
        defaultFontSize: 20,
        pageTurnStyle: 'curl',
      },
    });
    const curlOnly = await loadSettings(curlCtx);
    expect(curlOnly.globalViewSettings.pageTurnStyle).toBe('curl');
    expect(curlOnly.globalViewSettings.animated).toBe(false);

    // Only animated: true saved -> old default pageTurnStyle was 'push', must stay 'push' + true
    const { ctx: animCtx } = makeContext({
      version: 1,
      globalViewSettings: {
        defaultFontSize: 20,
        animated: true,
      },
    });
    const animatedOnly = await loadSettings(animCtx);
    expect(animatedOnly.globalViewSettings.animated).toBe(true);
    expect(animatedOnly.globalViewSettings.pageTurnStyle).toBe('push');
  });

  it('uses crisp Heiti mobile defaults (sans-serif, overrideFont: true, 15px base font) and upgrades untouched v3 mobile settings cleanly to v4', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const { fs } = makeContext();
    const mobileCtx: Context = {
      fs,
      isMobile: true,
      isAndroidApp: true,
      isDesktopApp: false,
      isEink: false,
      isAppDataSandbox: true,
    };

    const mobileDefaults = getDefaultViewSettings(mobileCtx);
    expect(mobileDefaults).toMatchObject({
      maxColumnCount: 1,
      spreadMode: 'none',
      marginLeftPx: 18,
      marginRightPx: 18,
      compactMarginLeftPx: 18,
      compactMarginRightPx: 18,
      marginTopPx: 44,
      marginBottomPx: 44,
      defaultFont: 'Sans-serif',
      sansSerifFont: 'sans-serif',
      serifFont: 'Source Han Serif CN',
      defaultCJKFont: 'sans-serif',
      overrideFont: true,
      defaultFontSize: 15,
      lineHeight: 1.85,
      clickTurnZone: 'edge',
      animated: true,
      pageTurnStyle: 'slide',
      ttsPlayerStyle: 'minimal',
    });

    // Upgrading an untouched v3 Android install applies v4 Heiti typography & never applies desktop 64px margins.
    const { fs: v3MobileFs, writeCalls: v3Writes } = makeContext({
      version: 1,
      voiceUiProfileVersion: 3,
      globalViewSettings: {
        overrideFont: false,
        defaultFont: 'Sans-serif',
        sansSerifFont: 'Roboto',
        serifFont: 'Bitter',
        defaultCJKFont: 'LXGW WenKai GB Screen',
        defaultFontSize: 18,
        lineHeight: 1.8,
        marginLeftPx: 18,
        marginRightPx: 18,
        compactMarginLeftPx: 16,
        compactMarginRightPx: 16,
      },
    });
    const migratedMobile = await loadSettings({ ...mobileCtx, fs: v3MobileFs });
    expect(migratedMobile.voiceUiProfileVersion).toBe(4);
    expect(migratedMobile.globalViewSettings).toMatchObject({
      overrideFont: true,
      defaultFont: 'Sans-serif',
      sansSerifFont: 'sans-serif',
      serifFont: 'Source Han Serif CN',
      defaultCJKFont: 'sans-serif',
      defaultFontSize: 15,
      lineHeight: 1.85,
      marginLeftPx: 18,
      marginRightPx: 18,
      compactMarginLeftPx: 18,
      compactMarginRightPx: 18,
    });
    // Reloading v4 again performs zero redundant writes.
    v3Writes.length = 0;
    const reloadedV4 = await loadSettings({ ...mobileCtx, fs: v3MobileFs });
    expect(reloadedV4.voiceUiProfileVersion).toBe(4);
    expect(v3Writes).toEqual([]);

    // Explicit mobile user customizations survive v3->v4 migration intact.
    const { fs: customMobileFs } = makeContext({
      version: 1,
      voiceUiProfileVersion: 3,
      globalViewSettings: {
        defaultFont: 'Serif',
        serifFont: 'KingHwa_OldSong',
        defaultCJKFont: 'Noto Serif SC',
        defaultFontSize: 20,
        lineHeight: 2.0,
        marginLeftPx: 24,
        marginRightPx: 24,
        compactMarginLeftPx: 24,
        compactMarginRightPx: 24,
      },
    });
    const preservedCustom = await loadSettings({ ...mobileCtx, fs: customMobileFs });
    expect(preservedCustom.voiceUiProfileVersion).toBe(4);
    expect(preservedCustom.globalViewSettings).toMatchObject({
      defaultFont: 'Serif',
      serifFont: 'KingHwa_OldSong',
      defaultCJKFont: 'Noto Serif SC',
      defaultFontSize: 20,
      lineHeight: 2.0,
      marginLeftPx: 24,
      marginRightPx: 24,
      compactMarginLeftPx: 24,
      compactMarginRightPx: 24,
    });
  });
});
