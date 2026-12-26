// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expectsColumnSpread } from '@/utils/config';
import { DEFAULT_BOOK_LAYOUT, DEFAULT_VIEW_CONFIG } from '@/services/constants';
import type { BookProgress, ViewSettings } from '@/types/book';

const state = vi.hoisted(() => ({
  hoveredBookKey: '' as string | null,
  setHoveredBookKey: vi.fn(),
  isFixedLayout: false,
  bookTitle: '三体：死神永生',
  viewSettings: {} as ViewSettings,
  renderer: { columnCount: 1, page: 0, pages: 10 },
  sectionInfoCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { isAndroidApp: false, isMobile: false } }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/store/themeStore', () => ({
  useThemeStore: (select?: (s: Record<string, unknown>) => unknown) => {
    const store = {
      isDarkMode: false,
      systemUIVisible: false,
      statusBarHeight: 0,
      isIPhoneDuo: false,
      duoFold: null,
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      navigationBarInsets: null,
      statusBarHiddenInsets: null,
      statusBarShownInsets: null,
      screenCornerRadius: 0,
    };
    return select ? select(store) : store;
  },
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: (select?: (s: Record<string, unknown>) => unknown) => {
    const store = {
      settings: {
        alwaysShowStatusBar: false,
        globalReadSettings: { highlightStyle: 'highlight', highlightStyles: {} },
      },
    };
    return select ? select(store) : store;
  },
}));

vi.mock('@/store/sidebarStore', () => ({
  useSidebarStore: (select?: (s: Record<string, unknown>) => unknown) => {
    const store = {
      isSideBarPinned: false,
      isSideBarVisible: false,
      getIsSideBarVisible: () => false,
      sideBarBookKey: 'book-1',
    };
    return select ? select(store) : store;
  },
}));

vi.mock('@/store/notebookStore', () => ({
  useNotebookStore: (select?: (s: Record<string, unknown>) => unknown) => {
    const store = { isNotebookVisible: false, getIsNotebookVisible: () => false };
    return select ? select(store) : store;
  },
}));

vi.mock('@/store/trafficLightStore', () => ({
  useTrafficLightStore: () => ({
    trafficLightInFullscreen: false,
    setTrafficLightVisibility: vi.fn(),
  }),
}));

vi.mock('@/hooks/useTrafficLight', () => ({
  useTrafficLight: () => ({ isTrafficLightVisible: false }),
}));

vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (n: number) => n }));
vi.mock('@/app/reader/hooks/useSpatialNavigation', () => ({ useSpatialNavigation: () => {} }));
vi.mock('@/app/reader/hooks/useAnnotationHovered', () => ({ useAnnotationHovered: () => false }));
vi.mock('@/app/reader/hooks/useWindowFocusRestore', () => ({
  useWindowFocusRestore: () => () => false,
}));
vi.mock('@/helpers/settings', () => ({ saveViewSettings: vi.fn() }));
vi.mock('@/utils/window', () => ({ tauriSetWindowTitle: vi.fn() }));
vi.mock('@/app/reader/hooks/useContentInsets', () => ({
  useContentInsets: () => ({
    viewInsets: { top: 48, right: 48, bottom: 48, left: 48 },
    contentInsets: { top: 48, right: 48, bottom: 48, left: 48 },
  }),
}));
vi.mock('@/app/reader/hooks/usePageOverflow', () => ({ usePageOverflow: () => false }));
vi.mock('@/app/reader/hooks/useFirstPageShown', () => ({ useFirstPageShown: () => true }));

vi.mock('@/store/readerStore', () => {
  const store = {
    get hoveredBookKey() {
      return state.hoveredBookKey;
    },
    bookKeys: ['book-1'],
    setGridInsets: vi.fn(),
    setHoveredBookKey: (...args: unknown[]) => state.setHoveredBookKey(...args),
    get viewStates() {
      return {
        'book-1': {
          viewSettings: state.viewSettings,
          viewerKey: 'v1',
          inited: true,
        },
      };
    },
    getView: () => ({ renderer: state.renderer, history: new EventTarget() }),
    getViewSettings: () => state.viewSettings,
  };
  return {
    useReaderStore: (select?: (s: typeof store) => unknown) => (select ? select(store) : store),
  };
});

vi.mock('@/store/bookDataStore', () => {
  const store = {
    getConfig: () => ({ location: 'cfi' }),
    getBookData: () => ({
      isFixedLayout: state.isFixedLayout,
      book: { title: state.bookTitle, format: 'EPUB', metadata: {} },
      bookDoc: { toc: [] },
    }),
  };
  return {
    useBookDataStore: (select?: (s: typeof store) => unknown) => (select ? select(store) : store),
    useBookData: () => store.getBookData(),
  };
});

// Stub heavy sibling overlays rendered by BooksGrid so we test the real
// BooksGrid -> SectionInfo & HeaderBar seam without foliate iframe setup.
vi.mock('@/app/reader/components/FoliateViewer', () => ({ default: () => null }));
vi.mock('@/app/reader/components/HintInfo', () => ({ default: () => null }));
vi.mock('@/app/reader/components/ProgressBar', () => ({ default: () => null }));
vi.mock('@/app/reader/components/footerbar/FooterBar', () => ({ default: () => null }));
vi.mock('@/app/reader/components/BookmarkPullDown', () => ({ default: () => null }));
vi.mock('@/app/reader/components/PageNavigationButtons', () => ({ default: () => null }));
vi.mock('@/app/reader/components/JumpReturn', () => ({ default: () => null }));
vi.mock('@/app/reader/components/NextBookCard', () => ({ default: () => null }));
vi.mock('@/app/reader/components/sidebar/SearchResultsNav', () => ({ default: () => null }));
vi.mock('@/app/reader/components/VimCommandLine', () => ({ default: () => null }));
vi.mock('@/app/reader/components/sidebar/BooknotesNav', () => ({ default: () => null }));
vi.mock('@/app/reader/components/FootnotePopup', () => ({ default: () => null }));
vi.mock('@/app/reader/components/annotator/Annotator', () => ({ default: () => null }));
vi.mock('@/app/reader/components/handwriting/HandwritingOverlay', () => ({ default: () => null }));
vi.mock('@/app/reader/components/ReadingRuler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/DoubleBorder', () => ({ default: () => null }));
vi.mock('@/app/reader/components/ReadingStatsTracker', () => ({ default: () => null }));
vi.mock('@/app/reader/components/SidebarToggler', () => ({
  default: () => <button type='button'>sidebar-toggler</button>,
}));
vi.mock('@/app/reader/components/BookmarkToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/DuoBookModeToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/NotebookToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/TranslationToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/ViewMenu', () => ({ default: () => null }));
vi.mock('@/app/reader/components/SyncInfoDialog', () => ({ default: () => null }));
vi.mock('@/components/WindowButtons', () => ({ default: () => null }));
vi.mock('@/components/Dropdown', () => ({
  default: ({ label }: { label: string }) => <div data-dropdown={label} />,
}));
vi.mock('@/components/ModalPortal', () => ({ default: () => null }));

import BooksGrid from '@/app/reader/components/BooksGrid';
import SectionInfo from '@/app/reader/components/SectionInfo';
import { clearBookProgress, setBookProgress, setPagePreview } from '@/store/readerProgressStore';

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const setViewport = (width: number, height: number) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true });
};

const turnTo = (sectionLabel: string, page = 1) =>
  act(() => {
    setBookProgress('book-1', {
      location: `cfi-${page}-${sectionLabel}`,
      sectionLabel,
      section: { current: 0, total: 3 },
      pageinfo: { current: page, total: 40 },
    } as unknown as BookProgress);
  });

const makeViewSettings = (overrides: Partial<ViewSettings> = {}): ViewSettings =>
  ({
    ...DEFAULT_BOOK_LAYOUT,
    ...DEFAULT_VIEW_CONFIG,
    marginTopPx: 48,
    marginBottomPx: 48,
    marginLeftPx: 48,
    marginRightPx: 48,
    gapPercent: 8,
    columnGapPx: 48,
    maxColumnCount: 2,
    maxInlineSize: 720,
    scrolled: false,
    vertical: false,
    isEink: false,
    showHeader: true,
    showFooter: true,
    enableAnnotationQuickActions: false,
    showInstantDrawButton: false,
    ...overrides,
  }) as ViewSettings;

describe('Readest Voice dual-column header & BooksGrid live columnCount transition', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15',
      configurable: true,
    });
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 0, configurable: true });
    state.hoveredBookKey = '';
    state.setHoveredBookKey.mockReset();
    state.isFixedLayout = false;
    state.bookTitle = '三体：死神永生';
    state.renderer = { columnCount: 1, page: 0, pages: 10 };
    state.viewSettings = makeViewSettings();
    clearBookProgress('book-1');
    setViewport(1440, 900);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearBookProgress('book-1');
  });

  it('transitions layout spread expectation cleanly between 900px (1-col) and 1200px/1440px (2-col)', () => {
    const vs = makeViewSettings();
    setViewport(900, 700);
    expect(expectsColumnSpread(vs, 900)).toBe(false);

    setViewport(1200, 800);
    expect(expectsColumnSpread(vs, 1200)).toBe(true);

    setViewport(1440, 900);
    expect(expectsColumnSpread(vs, 1440)).toBe(true);
  });

  it('propagates live renderer.columnCount from BooksGrid to SectionInfo when resizing between 900px and 1200px/1440px', () => {
    setViewport(900, 700);
    state.renderer.columnCount = 1;
    turnTo('第 13 章 执剑人');

    const { container } = render(
      <BooksGrid bookKeys={['book-1']} onCloseBook={vi.fn()} onGoToLibrary={vi.fn()} />,
    );

    // 900px single-column: only chapter title, no right-side book title.
    expect(container.querySelector('[aria-label^="Section Title"]')?.textContent).toBe(
      '第 13 章 执剑人',
    );
    expect(container.querySelector('[aria-label^="Book Title"]')).toBeNull();

    // Widen to 1200px / 1440px -> renderer relayouts to columnCount = 2 and relocates.
    setViewport(1200, 800);
    state.renderer.columnCount = 2;
    turnTo('第 13 章 执剑人', 2);

    const chapterEl = container.querySelector('[aria-label^="Section Title"]') as HTMLElement;
    const bookEl = container.querySelector('[aria-label^="Book Title"]') as HTMLElement;
    expect(chapterEl?.textContent).toBe('第 13 章 执剑人');
    expect(bookEl?.textContent).toBe('三体：死神永生');
    // Independent single-line truncation classes on both spans.
    expect(chapterEl.classList.contains('truncate')).toBe(true);
    expect(bookEl.classList.contains('truncate')).toBe(true);
    // Container does not raise z-index over HeaderBar.
    const band = container.querySelector('.sectioninfo') as HTMLElement;
    expect(band.classList.contains('z-10')).toBe(false);

    // Narrow back to 900px -> columnCount = 1 restores single-column header cleanly.
    setViewport(900, 700);
    state.renderer.columnCount = 1;
    turnTo('第 13 章 执剑人', 3);

    expect(container.querySelector('[aria-label^="Section Title"]')?.textContent).toBe(
      '第 13 章 执剑人',
    );
    expect(container.querySelector('[aria-label^="Book Title"]')).toBeNull();
  });

  it('preserves preview.progress.sectionLabel in dual-column mode during native page-turn capture', () => {
    turnTo('第 1 章');
    const { container } = render(
      <SectionInfo
        bookKey='book-1'
        showDoubleBorder={false}
        isScrolled={false}
        isVertical={false}
        isEink={false}
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
        columnGap={48}
        columnCount={2}
      />,
    );

    const chapterText = () => container.querySelector('[aria-label^="Section Title"]')?.textContent;
    const bookText = () => container.querySelector('[aria-label^="Book Title"]')?.textContent;

    expect(chapterText()).toBe('第 1 章');
    expect(bookText()).toBe('三体：死神永生');

    act(() =>
      setPagePreview('book-1', {
        progress: { location: 'cfi-next', sectionLabel: '第 2 章' } as BookProgress,
        page: 1,
        pages: 5,
        atEnd: false,
      }),
    );
    expect(chapterText()).toBe('第 2 章');
    expect(bookText()).toBe('三体：死神永生');

    act(() => setPagePreview('book-1', null));
    expect(chapterText()).toBe('第 1 章');
  });

  it('hides both chapter and book titles when HeaderBar is visible and keeps HeaderBar clickable without z-index conflict', () => {
    state.renderer.columnCount = 2;
    state.hoveredBookKey = 'book-1';
    turnTo('第 13 章');
    const onGoToLibrary = vi.fn();

    const { container } = render(
      <BooksGrid bookKeys={['book-1']} onCloseBook={vi.fn()} onGoToLibrary={onGoToLibrary} />,
    );

    const band = container.querySelector('.sectioninfo') as HTMLElement;
    const chapterEl = container.querySelector('[aria-label^="Section Title"]') as HTMLElement;
    const bookEl = container.querySelector('[aria-label^="Book Title"]') as HTMLElement;
    const headerBar = container.querySelector('.header-bar') as HTMLElement;

    // Both spans hidden while HeaderBar is open.
    expect(chapterEl.classList.contains('hidden')).toBe(true);
    expect(bookEl.classList.contains('hidden')).toBe(true);
    // SectionInfo stays z-auto while HeaderBar owns z-10.
    expect(band.classList.contains('z-10')).toBe(false);
    expect(headerBar.classList.contains('z-10')).toBe(true);

    // HeaderBar controls remain interactive and hover/leave callbacks work.
    fireEvent.click(screen.getByTitle('Go to Library'));
    expect(onGoToLibrary).toHaveBeenCalledTimes(1);

    vi.spyOn(headerBar, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1440,
      top: 0,
      bottom: 44,
      width: 1440,
      height: 44,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    fireEvent.mouseLeave(headerBar, { clientX: 700, clientY: 300 });
    expect(state.setHoveredBookKey).toHaveBeenCalledWith('');
  });

  it.each([
    {
      label: 'scrolled mode',
      props: { isScrolled: true, isVertical: false, isEink: false },
      fixed: false,
    },
    {
      label: 'vertical mode',
      props: { isScrolled: false, isVertical: true, isEink: false },
      fixed: false,
    },
    {
      label: 'e-ink mode',
      props: { isScrolled: false, isVertical: false, isEink: true },
      fixed: false,
    },
    {
      label: 'fixed-layout PDF/CBZ',
      props: { isScrolled: false, isVertical: false, isEink: false },
      fixed: true,
    },
  ])('keeps upstream single-title header in $label even when columnCount is 2', ({
    props,
    fixed,
  }) => {
    state.isFixedLayout = fixed;
    turnTo('第 5 章');

    const { container } = render(
      <SectionInfo
        bookKey='book-1'
        showDoubleBorder={false}
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
        columnGap={48}
        columnCount={2}
        {...props}
      />,
    );

    expect(container.querySelector('[aria-label^="Section Title"]')?.textContent).toBe('第 5 章');
    expect(container.querySelector('[aria-label^="Book Title"]')).toBeNull();
    if (fixed) {
      expect(
        container.querySelector('.sectioninfo')?.classList.contains('mix-blend-difference'),
      ).toBe(true);
    }
  });

  it('keeps upstream single-title header in standard (non-Voice) builds even when columnCount is 2', () => {
    vi.unstubAllEnvs();
    turnTo('Chapter 5');

    const { container } = render(
      <SectionInfo
        bookKey='book-1'
        showDoubleBorder={false}
        isScrolled={false}
        isVertical={false}
        isEink={false}
        horizontalGap={8}
        contentInsets={{ top: 48, right: 48, bottom: 48, left: 48 }}
        gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
        columnGap={48}
        columnCount={2}
      />,
    );

    expect(container.querySelector('[aria-label^="Section Title"]')?.textContent).toBe('Chapter 5');
    expect(container.querySelector('[aria-label^="Book Title"]')).toBeNull();
  });
});
