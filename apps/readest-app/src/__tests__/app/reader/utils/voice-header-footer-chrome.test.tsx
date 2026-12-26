// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import {
  getChromeFontSize,
  getChromeTextColor,
  isChromeStyled,
} from '@/app/reader/utils/headerFooterStyle';
import SectionInfo from '@/app/reader/components/SectionInfo';
import ProgressBar from '@/app/reader/components/ProgressBar';
import { DEFAULT_BOOK_LAYOUT, DEFAULT_VIEW_CONFIG } from '@/services/constants';
import type { BookProgress, ViewSettings } from '@/types/book';

let currentBookData: { isFixedLayout: boolean; book?: { title: string } } = {
  isFixedLayout: false,
  book: { title: 'Test Book' },
};
let currentViewSettings: ViewSettings = {
  ...DEFAULT_BOOK_LAYOUT,
  ...DEFAULT_VIEW_CONFIG,
  marginTopPx: 48,
  marginBottomPx: 48,
} as ViewSettings;
const currentProgress: BookProgress = {
  location: 'cfi',
  sectionLabel: '第一章',
  section: { current: 0, total: 5 },
  pageinfo: { current: 1, next: 2, total: 20 },
  timeinfo: { section: 0, total: 0 },
} as unknown as BookProgress;

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: { isAndroidApp: false, isMobile: false, hasSafeAreaInset: false } }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/hooks/useMedianPageDurationSecs', () => ({
  useMedianPageDurationSecs: () => null,
}));

vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ systemUIVisible: false, statusBarHeight: 0, isIPhoneDuo: false }),
}));

vi.mock('@/store/readerStore', () => {
  const state = {
    hoveredBookKey: '',
    getView: () => ({ renderer: { page: 0, pages: 10 }, getSectionFractions: () => [] }),
    getViewSettings: () => currentViewSettings,
    setHoveredBookKey: vi.fn(),
    viewStates: { 'book-1': { ttsEnabled: false } },
  };
  return {
    useReaderStore: <R,>(selector?: (s: typeof state) => R) => (selector ? selector(state) : state),
  };
});

vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => currentProgress,
  useBookProgressValue: (_key: string, sel: (p: BookProgress) => unknown) => sel(currentProgress),
  usePagePreview: () => null,
}));

vi.mock('@/store/bookDataStore', () => {
  const state = { getBookData: () => currentBookData };
  return {
    useBookDataStore: <R,>(selector?: (s: typeof state) => R) =>
      selector ? selector(state) : state,
  };
});

const makeViewSettings = (overrides: Partial<ViewSettings> = {}): ViewSettings =>
  ({
    ...DEFAULT_BOOK_LAYOUT,
    ...DEFAULT_VIEW_CONFIG,
    marginTopPx: 48,
    marginBottomPx: 48,
    ...overrides,
  }) as ViewSettings;

describe('Readest Voice reflowable-only faint gray header/footer chrome', () => {
  beforeEach(() => {
    delete window.__READEST_VOICE_APP_LOCAL;
    currentBookData = { isFixedLayout: false, book: { title: 'Test Book' } };
    currentViewSettings = makeViewSettings();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    delete window.__READEST_VOICE_APP_LOCAL;
  });

  it('returns #9ca3af at 12px for reflowable books in Voice builds while keeping isChromeStyled false', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const vs = makeViewSettings({ headerFooterTextColor: '', headerFooterBackground: 'auto' });

    expect(isChromeStyled(vs)).toBe(false);
    expect(getChromeTextColor(vs, false, false)).toBe('#9ca3af');
    expect(getChromeFontSize(vs, false)).toBe(12);
  });

  it('does not apply faint gray color to fixed-layout PDF/CBZ unless explicitly styled by the user', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const vs = makeViewSettings({ headerFooterTextColor: '', headerFooterBackground: 'auto' });

    expect(isChromeStyled(vs)).toBe(false);
    expect(getChromeTextColor(vs, false, true)).toBeUndefined();

    const custom = makeViewSettings({ headerFooterTextColor: '#e11d48' });
    expect(isChromeStyled(custom)).toBe(true);
    expect(getChromeTextColor(custom, false, true)).toBe('#e11d48');
  });

  it('respects user custom color on reflowable books, keeps e-ink themed, and leaves standard builds untouched', () => {
    const base = makeViewSettings({ headerFooterTextColor: '' });
    // Standard build: untouched
    expect(getChromeTextColor(base, false, false)).toBeUndefined();

    // Voice build: custom overrides default, e-ink returns undefined
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    expect(
      getChromeTextColor(makeViewSettings({ headerFooterTextColor: '#112233' }), false, false),
    ).toBe('#112233');
    expect(getChromeTextColor(base, true, false)).toBeUndefined();
    expect(getChromeFontSize(makeViewSettings({ headerFooterFontSize: 0 }), true)).toBe(14);
  });

  it('applies #9ca3af 12px to SectionInfo and ProgressBar for reflowable books in Voice builds', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    currentBookData = { isFixedLayout: false, book: { title: 'Test Book' } };
    currentViewSettings = makeViewSettings();

    const { container: headerContainer } = render(
      <SectionInfo
        bookKey='book-1'
        showDoubleBorder={false}
        isScrolled={false}
        isVertical={false}
        isEink={false}
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
      />,
    );
    const header = headerContainer.querySelector('.sectioninfo') as HTMLElement;
    expect(header.style.color).toMatch(/#9ca3af|rgb\(156,\s*163,\s*175\)/i);
    expect(header.style.fontSize).toBe('12px');
    expect(header.classList.contains('mix-blend-difference')).toBe(false);

    const { container: footerContainer } = render(
      <ProgressBar
        bookKey='book-1'
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
      />,
    );
    const footer = footerContainer.querySelector('.progressinfo') as HTMLElement;
    expect(footer.style.color).toMatch(/#9ca3af|rgb\(156,\s*163,\s*175\)/i);
    expect(footer.style.fontSize).toBe('12px');
    expect(footer.classList.contains('mix-blend-difference')).toBe(false);
  });

  it('preserves mix-blend-difference without inline color on fixed-layout PDF/CBZ in Voice builds', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    currentBookData = { isFixedLayout: true, book: { title: 'Sample PDF' } };
    currentViewSettings = makeViewSettings();

    const { container: headerContainer } = render(
      <SectionInfo
        bookKey='book-1'
        showDoubleBorder={false}
        isScrolled={false}
        isVertical={false}
        isEink={false}
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
      />,
    );
    const header = headerContainer.querySelector('.sectioninfo') as HTMLElement;
    expect(header.classList.contains('mix-blend-difference')).toBe(true);
    expect(header.classList.contains('text-white/75')).toBe(true);
    expect(header.style.color).toBe('');

    const { container: footerContainer } = render(
      <ProgressBar
        bookKey='book-1'
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
      />,
    );
    const footer = footerContainer.querySelector('.progressinfo') as HTMLElement;
    expect(footer.classList.contains('mix-blend-difference')).toBe(true);
    expect(footer.classList.contains('text-white/75')).toBe(true);
    expect(footer.style.color).toBe('');
  });
});
