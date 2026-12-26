// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '@/types/system';
import {
  DEFAULT_BOOK_FONT,
  DEFAULT_BOOK_LAYOUT,
  DEFAULT_BOOK_STYLE,
  DEFAULT_READSETTINGS,
  DEFAULT_SYSTEM_SETTINGS,
  DEFAULT_TTS_CONFIG,
  DEFAULT_VIEW_CONFIG,
} from '@/services/constants';
import { getDefaultViewSettings, loadSettings, type Context } from '@/services/settingsService';

const createInMemoryFs = (diskSettings?: Record<string, unknown>): FileSystem => {
  const hasFile = diskSettings !== undefined;
  let stored = hasFile ? JSON.stringify(diskSettings) : '{}';
  let exists = hasFile;

  return {
    resolvePath: vi.fn(() => ({
      baseDir: 0,
      basePrefix: async () => '/base',
      fp: 'settings.json',
      base: 'Settings' as const,
    })),
    getURL: vi.fn(() => ''),
    getBlobURL: vi.fn(async () => ''),
    getImageURL: vi.fn(async () => ''),
    openFile: vi.fn(async () => new File([], 'f')),
    copyFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => stored),
    writeFile: vi.fn(async (_path: string, content: string | ArrayBuffer | File) => {
      if (typeof content === 'string') {
        stored = content;
        exists = true;
      }
    }),
    removeFile: vi.fn(async () => {}),
    readDir: vi.fn(async () => []),
    createDir: vi.fn(async () => {}),
    removeDir: vi.fn(async () => {}),
    exists: vi.fn(async () => exists),
    stats: vi.fn(async () => ({
      isFile: exists,
      isDirectory: false,
      size: stored.length,
      mtime: null,
      atime: null,
      birthtime: null,
    })),
    getPrefix: vi.fn(
      async () => '/Users/test/Library/Application Support/com.readest.voice.local/Readest/Books',
    ),
  };
};

const makeContext = (
  diskSettings?: Record<string, unknown>,
  overrides: Partial<Context> = {},
): Context => ({
  fs: createInMemoryFs(diskSettings),
  isMobile: false,
  isDesktopApp: true,
  isEink: false,
  isAppDataSandbox: false,
  ...overrides,
});

const setLocale = (navigatorLang: string, uiLang = '') => {
  Object.defineProperty(navigator, 'language', {
    value: navigatorLang,
    configurable: true,
  });
  if (uiLang) {
    localStorage.setItem('i18nextLng', uiLang);
  } else {
    localStorage.removeItem('i18nextLng');
  }
};

const EXPECTED_VOICE_VIEW_DEFAULTS = {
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
};

describe('Readest Voice three-scope minimalist UI defaults', () => {
  const originalLang = navigator.language;

  beforeEach(() => {
    localStorage.clear();
    delete window.__READEST_VOICE_APP_LOCAL;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    localStorage.clear();
    delete window.__READEST_VOICE_APP_LOCAL;
    Object.defineProperty(navigator, 'language', {
      value: originalLang,
      configurable: true,
    });
  });

  it.each([
    { label: 'English OS locale (en-US)', navLang: 'en-US', uiLang: 'en' },
    { label: 'Chinese OS locale (zh-CN)', navLang: 'zh-CN', uiLang: 'zh-CN' },
  ])('layers Voice defaults across all three scopes after DEFAULT_CJK_VIEW_SETTINGS in $label', async ({
    navLang,
    uiLang,
  }) => {
    setLocale(navLang, uiLang);
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const settings = await loadSettings(makeContext());

    // Scope 1: SystemSettings
    expect(settings.openBookInNewWindow).toBe(false);
    expect(settings.autoCheckUpdates).toBe(false);

    // Scope 2: globalReadSettings
    expect(settings.globalReadSettings.isSideBarPinned).toBe(false);

    // Scope 3: globalViewSettings (independent of isCJKEnv and layered AFTER DEFAULT_CJK_VIEW_SETTINGS)
    expect(settings.globalViewSettings).toMatchObject(EXPECTED_VOICE_VIEW_DEFAULTS);
    // Reflowable header/footer text color stays Auto ('') so fixed-layout mix-blend-difference stays intact
    expect(settings.globalViewSettings.headerFooterTextColor).toBe('');
    expect(settings.globalViewSettings.headerFooterFontSize).toBe(12);
  });

  it('also returns Voice view defaults from getDefaultViewSettings (used by Reset to Defaults) in both locales', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    for (const [navLang, uiLang] of [
      ['en-US', 'en'],
      ['zh-CN', 'zh-CN'],
    ] as const) {
      setLocale(navLang, uiLang);
      const defaults = getDefaultViewSettings(makeContext());
      expect(defaults).toMatchObject(EXPECTED_VOICE_VIEW_DEFAULTS);
    }
  });

  it('returns fresh ttsHighlightOptions objects so mutating one instance never leaks into future defaults', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const first = getDefaultViewSettings(makeContext());
    first.ttsHighlightOptions.color = '#ff0000';

    const second = getDefaultViewSettings(makeContext());
    expect(second.ttsHighlightOptions).toEqual({ style: 'highlight', color: '#3b82f6' });
  });

  it('preserves user-saved preferences across all three scopes in Voice builds', async () => {
    setLocale('zh-CN', 'zh-CN');
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    const saved = {
      version: 1,
      openBookInNewWindow: true,
      globalReadSettings: {
        isSideBarPinned: true,
      },
      globalViewSettings: {
        defaultFont: 'Serif',
        sansSerifFont: 'Helvetica Neue',
        defaultCJKFont: 'Songti SC',
        overrideFont: false,
        overrideLayout: true,
        defaultFontSize: 24,
        lineHeight: 2.1,
        paragraphMargin: 1.4,
        textIndent: 0,
        maxColumnCount: 1,
        marginTopPx: 32,
        marginBottomPx: 32,
        marginLeftPx: 24,
        marginRightPx: 24,
        gapPercent: 4,
        columnGapPx: 16,
        ttsPlayerStyle: 'full',
        ttsHighlightGranularity: 'word',
        ttsHighlightOptions: { style: 'underline', color: '#10b981' },
      },
    };

    const settings = await loadSettings(makeContext(saved));

    expect(settings.openBookInNewWindow).toBe(true);
    expect(settings.globalReadSettings.isSideBarPinned).toBe(true);
    expect(settings.globalViewSettings).toMatchObject(saved.globalViewSettings);
  });

  it('keeps standard build defaults and all upstream DEFAULT_* constants untouched', async () => {
    setLocale('en-US', 'en');

    const standardEn = await loadSettings(makeContext());
    expect(standardEn.openBookInNewWindow).toBe(true);
    expect(standardEn.globalReadSettings.isSideBarPinned).toBe(true);
    expect(standardEn.globalViewSettings.defaultFont).toBe('Serif');
    expect(standardEn.globalViewSettings.sansSerifFont).toBe('Roboto');
    expect(standardEn.globalViewSettings.defaultCJKFont).toBe('LXGW WenKai GB Screen');
    expect(standardEn.globalViewSettings.overrideFont).toBe(false);
    expect(standardEn.globalViewSettings.defaultFontSize).toBe(16);
    expect(standardEn.globalViewSettings.lineHeight).toBe(1.4);
    expect(standardEn.globalViewSettings.paragraphMargin).toBe(0.6);
    expect(standardEn.globalViewSettings.textIndent).toBe(0);
    expect(standardEn.globalViewSettings.marginTopPx).toBe(44);
    expect(standardEn.globalViewSettings.marginLeftPx).toBe(16);
    expect(standardEn.globalViewSettings.gapPercent).toBe(5);
    expect(standardEn.globalViewSettings.columnGapPx).toBe(0);
    expect(standardEn.globalViewSettings.ttsPlayerStyle).toBe('full');
    expect(standardEn.globalViewSettings.ttsHighlightGranularity).toBe('word');
    expect(standardEn.globalViewSettings.ttsHighlightOptions).toEqual({
      style: 'highlight',
      color: '#808080',
    });

    setLocale('zh-CN', 'zh-CN');
    const standardZh = await loadSettings(makeContext());
    expect(standardZh.globalViewSettings.lineHeight).toBe(1.6);
    expect(standardZh.globalViewSettings.paragraphMargin).toBe(1);
    expect(standardZh.globalViewSettings.textIndent).toBe(2);

    // Load Voice settings and confirm upstream constants remain unchanged
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    await loadSettings(makeContext());

    expect(DEFAULT_SYSTEM_SETTINGS.openBookInNewWindow).toBe(true);
    expect(DEFAULT_SYSTEM_SETTINGS.autoCheckUpdates).toBe(true);
    expect(DEFAULT_READSETTINGS.isSideBarPinned).toBe(true);
    expect(DEFAULT_BOOK_FONT.defaultFont).toBe('Serif');
    expect(DEFAULT_BOOK_FONT.sansSerifFont).toBe('Roboto');
    expect(DEFAULT_BOOK_FONT.defaultCJKFont).toBe('LXGW WenKai GB Screen');
    expect(DEFAULT_BOOK_FONT.defaultFontSize).toBe(16);
    expect(DEFAULT_BOOK_STYLE.overrideFont).toBe(false);
    expect(DEFAULT_BOOK_STYLE.overrideLayout).toBe(false);
    expect(DEFAULT_BOOK_STYLE.lineHeight).toBe(1.4);
    expect(DEFAULT_BOOK_STYLE.paragraphMargin).toBe(0.6);
    expect(DEFAULT_BOOK_STYLE.textIndent).toBe(0);
    expect(DEFAULT_BOOK_LAYOUT.marginTopPx).toBe(44);
    expect(DEFAULT_BOOK_LAYOUT.marginLeftPx).toBe(16);
    expect(DEFAULT_BOOK_LAYOUT.gapPercent).toBe(5);
    expect(DEFAULT_BOOK_LAYOUT.columnGapPx).toBe(0);
    expect(DEFAULT_VIEW_CONFIG.headerFooterTextColor).toBe('');
    expect(DEFAULT_TTS_CONFIG.ttsPlayerStyle).toBe('full');
    expect(DEFAULT_TTS_CONFIG.ttsHighlightGranularity).toBe('word');
    expect(DEFAULT_TTS_CONFIG.ttsHighlightOptions).toEqual({
      style: 'highlight',
      color: '#808080',
    });
  });
});
