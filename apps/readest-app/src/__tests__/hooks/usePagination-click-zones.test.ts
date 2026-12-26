// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { FoliateView } from '@/types/view';
import type { ViewSettings } from '@/types/book';
import { eventDispatcher } from '@/utils/event';

const h = vi.hoisted(() => ({
  appService: { isMobile: false, isMobileApp: false, hasTrafficLight: false, hasWindowBar: true },
  viewSettingsByBook: {} as Record<string, Partial<ViewSettings>>,
  bookDataByBook: {} as Record<string, { isFixedLayout: boolean; book?: { title: string } }>,
  settings: {
    globalReadSettings: { highlightStyle: 'highlight', highlightStyles: {} },
    hardwarePageTurner: { enabled: false },
  },
  isSettingsDialogOpen: false,
  sideBarState: {
    isSideBarVisible: false,
    isSideBarPinned: false,
    isSearchBarVisible: false,
    sideBarBookKey: 'book-a',
  },
  notebookState: {
    isNotebookVisible: false,
    isNotebookPinned: false,
  },
  setSideBarBookKey: vi.fn(),
  setSideBarVisible: vi.fn(),
  setSearchBarVisible: vi.fn(),
  setConfig: vi.fn(),
  onCloseBook: vi.fn(),
}));

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: { appPlatform: 'tauri' }, appService: h.appService }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/utils/bridge', () => ({
  interceptKeys: vi.fn(),
  getScreenBrightness: vi.fn(),
  setScreenBrightness: vi.fn(),
  getCachedEinkRefreshSupported: () => null,
  refreshEinkScreen: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/services/environment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/environment')>();
  return {
    ...actual,
    isTauriAppPlatform: () => false,
  };
});

vi.mock('@/store/bookDataStore', async () => {
  const { create } = await import('zustand');
  const { bookDataStoreHooks } = await import('@/__tests__/helpers/book-data-store-mock');
  const store = create(() => ({
    booksData: {} as Record<string, unknown>,
    getBookData: (key: string) => h.bookDataByBook[key] ?? { isFixedLayout: false },
    getConfig: () => ({ viewSettings: { sideBarTab: 'toc' } }),
    setConfig: h.setConfig,
    clearBookData: vi.fn(),
  }));
  return {
    ...bookDataStoreHooks(store),
  };
});

vi.mock('@/store/themeStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    isDarkMode: false,
    systemUIVisible: false,
    statusBarHeight: 0,
    isIPhoneDuo: false,
    navigationBarInsets: null,
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  }));
  return { useThemeStore: store };
});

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
vi.mock('@/app/reader/hooks/useWindowFocusRestore', () => ({
  useWindowFocusRestore: () => () => false,
}));
vi.mock('@/app/reader/hooks/useAnnotationHovered', () => ({ useAnnotationHovered: () => false }));
vi.mock('@/app/reader/hooks/useFirstPageShown', () => ({ useFirstPageShown: () => true }));
vi.mock('@/app/reader/hooks/useBookViewState', () => ({ useBookViewState: () => {} }));
vi.mock('@/utils/insets', () => ({
  getHeaderTriggerHeight: () => 44,
  getHorizontalInsetStyle: () => ({}),
}));
vi.mock('@/helpers/settings', () => ({ saveViewSettings: vi.fn() }));
vi.mock('@/app/reader/components/SidebarToggler', () => ({
  default: () => React.createElement('button', { type: 'button' }, 'sidebar-toggler'),
}));
vi.mock('@/app/reader/components/BookmarkToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/NotebookToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/TranslationToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/DuoBookModeToggler', () => ({ default: () => null }));
vi.mock('@/app/reader/components/ViewMenu', () => ({ default: () => null }));
vi.mock('@/app/reader/components/SyncInfoDialog', () => ({ default: () => null }));
vi.mock('@/components/ModalPortal', () => ({ default: () => null }));
vi.mock('@/components/WindowButtons', () => ({
  default: ({ onClose }: { onClose?: () => void }) =>
    React.createElement(
      'button',
      { type: 'button', 'aria-label': 'Close Book', onClick: onClose },
      'close',
    ),
}));
vi.mock('@/components/Dropdown', () => ({
  default: ({ label, onToggle }: { label: string; onToggle?: (isOpen: boolean) => void }) => {
    const [open, setOpen] = React.useState(false);
    return React.createElement(
      'button',
      {
        type: 'button',
        'data-testid': `dropdown-${label}`,
        onClick: () => {
          const next = !open;
          setOpen(next);
          onToggle?.(next);
        },
      },
      label,
    );
  },
}));
vi.mock('@/app/reader/components/footerbar/MobileFooterBar', () => ({ default: () => null }));
vi.mock('@/app/reader/components/footerbar/DesktopFooterBar', () => ({
  default: ({
    bookKey,
    onSetActionTab,
  }: {
    bookKey: string;
    onSetActionTab: (tab: string) => void;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': `desktop-footer-${bookKey}` },
      React.createElement(
        'button',
        { type: 'button', onClick: () => onSetActionTab('toc') },
        `toc-${bookKey}`,
      ),
      React.createElement(
        'button',
        { type: 'button', onClick: () => onSetActionTab('note') },
        `note-${bookKey}`,
      ),
      React.createElement(
        'button',
        { type: 'button', onClick: () => onSetActionTab('font') },
        `font-${bookKey}`,
      ),
      React.createElement(
        'button',
        { type: 'button', onClick: () => onSetActionTab('tts') },
        `tts-${bookKey}`,
      ),
    ),
}));
vi.mock('@/app/reader/components/footerbar/VoiceDesktopFooterBar', async () => {
  const desktopMod = await import('@/app/reader/components/footerbar/DesktopFooterBar');
  return { default: desktopMod.default };
});
vi.mock('@/app/reader/components/tts/TTSControl', () => ({ default: () => null }));
vi.mock('@/app/reader/components/rsvp', () => ({ RSVPControl: () => null }));

vi.mock('@/store/settingsStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    settings: h.settings,
    isSettingsDialogOpen: false,
    setSettingsDialogOpen: vi.fn(),
    setSettingsDialogBookKey: vi.fn(),
  }));
  return {
    useSettingsStore: store,
  };
});

vi.mock('@/store/sidebarStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    ...h.sideBarState,
    toggleSideBar: vi.fn(),
    setSideBarBookKey: h.setSideBarBookKey,
    setSideBarVisible: h.setSideBarVisible,
    setSearchBarVisible: h.setSearchBarVisible,
  }));
  return {
    useSidebarStore: store,
  };
});

vi.mock('@/store/notebookStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    ...h.notebookState,
    toggleNotebook: vi.fn(),
    setNotebookVisible: vi.fn(),
  }));
  return {
    useNotebookStore: store,
  };
});

vi.mock('@/store/libraryStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({
    library: [],
    getBookByHash: vi.fn(),
    updateBookProgress: vi.fn(),
  }));
  return {
    useLibraryStore: store,
  };
});

vi.mock('@/app/reader/hooks/useCapturedTurn', () => ({
  applyPageTurnAttributes: vi.fn(),
}));
vi.mock('@/app/reader/hooks/useBooksManager', () => ({
  default: () => ({ getNextBookKey: () => 'book-b' }),
}));
vi.mock('@/utils/window', () => ({
  tauriHandleClose: vi.fn(),
  tauriHandleToggleFullScreen: vi.fn(),
  tauriQuitApp: vi.fn(),
}));
vi.mock('@/utils/style', () => ({
  getStyles: vi.fn(),
  getTextZoom: () => 1,
}));

import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useNotebookStore } from '@/store/notebookStore';
import { useVimFindStore } from '@/store/vimFindStore';
import {
  isCenterZone,
  resolveReaderClickAction,
  usePagination,
} from '@/app/reader/hooks/usePagination';
import useBookShortcuts from '@/app/reader/hooks/useBookShortcuts';
import HeaderBar from '@/app/reader/components/HeaderBar';
import FooterBar from '@/app/reader/components/footerbar/FooterBar';
import TTSMiniPlayer from '@/app/reader/components/tts/TTSMiniPlayer';

const makeView = (columnCount = 1, rendererOverrides: Record<string, unknown> = {}) => ({
  renderer: {
    scrolled: false,
    columnCount,
    scrollHeight: 800,
    clientHeight: 800,
    size: 600,
    getAttribute: () => null,
    setAttribute: vi.fn(),
    ...rendererOverrides,
  },
  book: { dir: 'ltr' as const, rendition: {} },
  history: { back: vi.fn(), forward: vi.fn(), canGoBack: false, canGoForward: false },
  next: vi.fn(),
  prev: vi.fn(),
  pan: vi.fn(),
  goToFraction: vi.fn(),
  deselect: vi.fn(),
  select: vi.fn(),
});

const setupPagination = (
  bookKey: string,
  rect: { left: number; width: number },
  view = makeView(),
) => {
  const container = document.createElement('div');
  container.getBoundingClientRect = () =>
    ({ left: rect.left, width: rect.width, top: 0, height: 800 }) as DOMRect;
  const { result } = renderHook(() =>
    usePagination(bookKey, { current: view as unknown as FoliateView }, { current: container }),
  );
  const iframeClick = async (
    windowX: number,
    options: {
      media?: { elementType: string; src?: string; html?: string };
      source?: MessageEventSource | null;
      windowY?: number;
    } = {},
  ) => {
    await act(async () => {
      await result.current.handlePageFlip(
        new MessageEvent('message', {
          data: {
            bookKey,
            type: 'iframe-single-click',
            windowX,
            windowY: options.windowY ?? 400,
            ...(options.media ? { media: options.media } : {}),
          },
          source: options.source === undefined ? window : options.source,
        }),
      );
    });
  };
  const blankClick = async (clientX: number, clientY = 400) => {
    await act(async () => {
      await result.current.handlePageFlip({
        type: 'click',
        clientX,
        clientY,
      } as React.MouseEvent<HTMLDivElement, MouseEvent>);
    });
  };
  return { view, container, iframeClick, blankClick };
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  delete window.__READEST_VOICE_APP_LOCAL;
  h.setSideBarBookKey.mockReset();
  h.setSideBarVisible.mockReset();
  h.setSearchBarVisible.mockReset();
  h.setConfig.mockReset();
  h.onCloseBook.mockReset();
  h.viewSettingsByBook = {
    'book-a': { scrolled: false, vertical: false, clickTurnZone: 'edge', disableClick: false },
    'book-b': { scrolled: false, vertical: false, clickTurnZone: 'edge', disableClick: false },
  };
  h.bookDataByBook = {
    'book-a': { isFixedLayout: false, book: { title: 'Book A' } },
    'book-b': { isFixedLayout: false, book: { title: 'Book B' } },
  };
  useReaderStore.setState({
    hoveredBookKey: null,
    hudLockedBookKey: null,
    bottomBarTab: '',
    bookKeys: ['book-a', 'book-b'],
    viewStates: {
      'book-a': {
        key: 'book-a',
        view: makeView() as unknown as FoliateView,
        viewerKey: 'v-a',
        isPrimary: true,
        loading: false,
        inited: true,
        error: null,
        ribbonVisible: false,
        ttsEnabled: false,
        autoScrollEnabled: false,
        drawingEnabled: false,
        syncing: false,
        gridInsets: null,
        previewMode: false,
        viewSettings: h.viewSettingsByBook['book-a'] as ViewSettings,
      },
      'book-b': {
        key: 'book-b',
        view: makeView() as unknown as FoliateView,
        viewerKey: 'v-b',
        isPrimary: false,
        loading: false,
        inited: true,
        error: null,
        ribbonVisible: false,
        ttsEnabled: false,
        autoScrollEnabled: false,
        drawingEnabled: false,
        syncing: false,
        gridInsets: null,
        previewMode: false,
        viewSettings: h.viewSettingsByBook['book-b'] as ViewSettings,
      },
    },
  });
  useSettingsStore.setState({ isSettingsDialogOpen: false });
  useSidebarStore.setState({
    isSideBarVisible: false,
    isSideBarPinned: false,
    isSearchBarVisible: false,
    sideBarBookKey: 'book-a',
  });
  useNotebookStore.setState({
    isNotebookVisible: false,
    isNotebookPinned: false,
  });
  useVimFindStore.getState().closeFind();
});

afterEach(() => {
  cleanup();
  delete window.__READEST_VOICE_APP_LOCAL;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isCenterZone', () => {
  test('edge mode keeps middle 70% [0.15, 0.85] as center and outer 15% as page edges', () => {
    expect(isCenterZone(149, 0, 1000, 'edge')).toBe(false);
    expect(isCenterZone(150, 0, 1000, 'edge')).toBe(true);
    expect(isCenterZone(250, 0, 1000, 'edge')).toBe(true);
    expect(isCenterZone(500, 0, 1000, 'edge')).toBe(true);
    expect(isCenterZone(750, 0, 1000, 'edge')).toBe(true);
    expect(isCenterZone(850, 0, 1000, 'edge')).toBe(true);
    expect(isCenterZone(851, 0, 1000, 'edge')).toBe(false);

    // Split pane starting at x = 500 with width = 500: center is [575, 925]
    expect(isCenterZone(574, 500, 500, 'edge')).toBe(false);
    expect(isCenterZone(575, 500, 500, 'edge')).toBe(true);
    expect(isCenterZone(925, 500, 500, 'edge')).toBe(true);
    expect(isCenterZone(926, 500, 500, 'edge')).toBe(false);
  });

  test('wide mode and default preserve upstream middle 25% [0.375, 0.625]', () => {
    expect(isCenterZone(250, 0, 1000)).toBe(false);
    expect(isCenterZone(374, 0, 1000, 'wide')).toBe(false);
    expect(isCenterZone(375, 0, 1000, 'wide')).toBe(true);
    expect(isCenterZone(625, 0, 1000, 'wide')).toBe(true);
    expect(isCenterZone(626, 0, 1000, 'wide')).toBe(false);
    expect(isCenterZone(750, 0, 1000, 'wide')).toBe(false);
  });
});

describe('resolveReaderClickAction and usePagination click zones', () => {
  test('Voice edge mode opens locked HUD on middle-right-column click via both iframe and blank space', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { view, iframeClick, blankClick } = setupPagination('book-a', { left: 0, width: 1000 });

    // Click center of right column (75% width = 750px): previously turned page, now locks HUD.
    await iframeClick(750);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');
    expect(view.next).not.toHaveBeenCalled();

    // Clicking anywhere on book-a while locked dismisses HUD cleanly instead of turning.
    await blankClick(920);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(view.next).not.toHaveBeenCalled();

    // Blank-space click in middle 70% (250px, left column center) also opens locked HUD.
    await blankClick(250);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');
  });

  test('outer 15% edges turn pages when HUD is hidden, and disableClick always opens locked HUD', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { view, iframeClick, blankClick } = setupPagination('book-a', { left: 0, width: 1000 });

    await iframeClick(100);
    expect(view.prev).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    await blankClick(900);
    expect(view.next).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    h.viewSettingsByBook['book-a']!.disableClick = true;
    await iframeClick(50);
    expect(view.prev).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');
  });

  test('non-Voice mode keeps hover-only HUD and wide 25% center zone', async () => {
    h.viewSettingsByBook['book-a']!.clickTurnZone = 'wide';
    const { view, iframeClick } = setupPagination('book-a', { left: 0, width: 1000 });

    await iframeClick(750);
    expect(view.next).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();

    await iframeClick(500);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
  });

  test('selection/toolbar consumer, ParagraphOverlay, and isTurnTaken retain priority over HUD and paging', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { view, iframeClick, blankClick } = setupPagination('book-a', { left: 0, width: 1000 });

    // Selection/toolbar consumer wins first
    const consumeSelection = vi.fn(() => true);
    eventDispatcher.onSync('iframe-single-click', consumeSelection);
    await iframeClick(500);
    expect(consumeSelection).toHaveBeenCalledOnce();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    eventDispatcher.offSync('iframe-single-click', consumeSelection);

    // ParagraphOverlay surface wins before HUD toggle or page turn
    const surface = document.createElement('div');
    surface.setAttribute('role', 'dialog');
    surface.setAttribute('aria-modal', 'true');
    surface.setAttribute('data-reading-surface', 'paragraph');
    surface.setAttribute('data-book-key', 'book-a');
    document.body.appendChild(surface);
    await blankClick(500);
    await iframeClick(900);
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(view.next).not.toHaveBeenCalled();
    surface.remove();

    // isTurnTaken (e.g. NextBookCard) wins on center click
    const takeTurn = vi.fn(() => true);
    eventDispatcher.onSync('reader-turn', takeTurn);
    await iframeClick(500);
    expect(takeTurn).toHaveBeenCalledOnce();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    eventDispatcher.offSync('reader-turn', takeTurn);
  });

  test('dismisses locked HUD BEFORE opening media on media tap, and keeps per-column zones when hidden', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    const media = { elementType: 'image', src: 'blob:http://localhost/fig1' };
    const view = makeView(2);
    const { iframeClick } = setupPagination('book-a', { left: 0, width: 1000 }, view);

    // When HUD is locked, tapping media dismisses HUD FIRST without opening media viewer
    useReaderStore.getState().openLockedHud('book-a');
    await iframeClick(250, { media });
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(postSpy).not.toHaveBeenCalled();

    // When HUD is hidden in 2-column edge mode, center of right column (750) opens media
    await iframeClick(750, { media });
    expect(postSpy).toHaveBeenCalledWith(
      { type: 'iframe-open-media', bookKey: 'book-a', ...media },
      '*',
    );
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    // Outer 15% of left column (50 < 75) turns prev instead of opening media
    await iframeClick(50, { media });
    expect(view.prev).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  test('non-Voice mode keeps #6424 media tap priority even when hoveredBookKey is open', async () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    h.bookDataByBook['book-a'] = { isFixedLayout: true, book: { title: 'Comic' } };
    h.viewSettingsByBook['book-a']!.clickTurnZone = 'wide';
    const postSpy = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    const media = { elementType: 'image', src: 'blob:http://localhost/cover' };
    const { iframeClick } = setupPagination('book-a', { left: 0, width: 1000 });

    useReaderStore.getState().setHoveredBookKey('book-a');
    await iframeClick(500, { media });
    expect(postSpy).toHaveBeenCalledWith(
      { type: 'iframe-open-media', bookKey: 'book-a', ...media },
      '*',
    );
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');

    // Center tap without media still toggles hovered HUD off in non-Voice mode
    await iframeClick(500);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
  });

  test('split-pane click on pane B center transfers HUD lock cleanly and edge click on pane B turns page B', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const viewA = makeView();
    const viewB = makeView();
    setupPagination('book-a', { left: 0, width: 500 }, viewA);
    const paneB = setupPagination('book-b', { left: 500, width: 500 }, viewB);

    useReaderStore.getState().openLockedHud('book-a');
    useReaderStore.getState().setBottomBarTab('font');

    // Outer 15% edge on pane B (960 > 500 + 500*0.85 = 925) turns pane B without dropping A's lock
    await paneB.iframeClick(960);
    expect(viewB.next).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    // Center click on pane B (750 in 500..1000) transfers HUD lock from A to B and clears A's tab
    await paneB.blankClick(750);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-b');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-b');
    expect(useReaderStore.getState().bottomBarTab).toBe('');
  });

  test('exported resolveReaderClickAction unifies iframe and blank-space behavior', () => {
    const onOpenHud = vi.fn();
    const onDismissHud = vi.fn();
    const onTurnPage = vi.fn();
    const action = resolveReaderClickAction({
      bookKey: 'book-a',
      clientX: 750,
      clientY: 400,
      viewRect: { left: 0, width: 1000 },
      view: makeView() as unknown as FoliateView,
      viewSettings: {
        scrolled: false,
        vertical: false,
        clickTurnZone: 'edge',
        disableClick: false,
      } as ViewSettings,
      isFixedLayout: false,
      hoveredBookKey: null,
      hudLockedBookKey: null,
      onDismissHud,
      onOpenHud,
      onTurnPage,
    });
    expect(action).toBe('open-hud');
    expect(onOpenHud).toHaveBeenCalledOnce();
    expect(onTurnPage).not.toHaveBeenCalled();
  });
});

describe('HeaderBar, FooterBar, and TTSMiniPlayer HUD lock immunity', () => {
  const insets = { top: 0, right: 0, bottom: 0, left: 0 };

  const renderChrome = (bookKey: string) =>
    render(
      React.createElement(
        'div',
        { 'data-testid': `pane-${bookKey}` },
        React.createElement(HeaderBar, {
          bookKey,
          bookTitle: bookKey,
          isTopLeft: bookKey === 'book-a',
          isHoveredAnim: false,
          gridInsets: insets,
          screenInsets: insets,
          onCloseBook: h.onCloseBook,
          onGoToLibrary: vi.fn(),
        }),
        React.createElement(FooterBar, {
          bookKey,
          bookFormat: 'EPUB',
          isHoveredAnim: false,
          gridInsets: insets,
        }),
      ),
    );

  test('HeaderBar and FooterBar ignore mouseLeave when hudLockedBookKey, bottomBarTab, or dropdown is active', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { container } = renderChrome('book-a');
    const banner = screen.getByRole('banner');
    const headerStrip = container.querySelectorAll('div[role="none"]')[0] as HTMLElement;
    const footer = screen.getByRole('contentinfo', { name: 'Footer Bar' });
    const footerStrip = container.querySelectorAll('div[role="none"]')[1] as HTMLElement;

    vi.spyOn(banner, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1440,
      top: 0,
      bottom: 44,
    } as DOMRect);
    vi.spyOn(footer, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1440,
      top: 848,
      bottom: 900,
    } as DOMRect);

    // 1. Click-locked HUD stays visible when leaving HeaderBar / FooterBar or their strips
    act(() => useReaderStore.getState().openLockedHud('book-a'));
    fireEvent.mouseLeave(headerStrip, { clientX: 500, clientY: 300 });
    fireEvent.mouseLeave(banner, { clientX: 500, clientY: 300 });
    fireEvent.mouseLeave(footerStrip, { clientX: 500, clientY: 300 });
    fireEvent.mouseLeave(footer, { clientX: 500, clientY: 300 });
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    // Closing a HeaderBar dropdown does NOT dismiss a click-locked HUD
    fireEvent.click(screen.getByTestId('dropdown-View Options'));
    fireEvent.click(screen.getByTestId('dropdown-View Options'));
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    // 2. Non-locked HUD with open bottomBarTab also resists mouseLeave
    act(() => {
      useReaderStore.getState().setHoveredBookKey('book-a');
      useReaderStore.setState({ hudLockedBookKey: null, bottomBarTab: 'font' });
    });
    fireEvent.mouseLeave(banner, { clientX: 500, clientY: 300 });
    fireEvent.mouseLeave(footer, { clientX: 500, clientY: 300 });
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');

    // 3. Non-locked HUD without bottomBarTab or dropdown DOES dismiss on mouseLeave
    act(() => useReaderStore.getState().setBottomBarTab(''));
    fireEvent.mouseLeave(banner, { clientX: 500, clientY: 300 });
    expect(useReaderStore.getState().hoveredBookKey).toBe('');
  });

  test('foreign split-pane hover, focus, and leave do not steal or dismiss a locked HUD', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    renderChrome('book-a');
    const paneB = renderChrome('book-b');

    act(() => {
      useReaderStore.getState().openLockedHud('book-a');
      useReaderStore.getState().setBottomBarTab('theme');
    });

    const paneBHeader = paneB.container.querySelector('.header-bar') as HTMLElement;
    const paneBHeaderStrip = paneB.container.querySelectorAll('div[role="none"]')[0] as HTMLElement;
    const paneBFooter = paneB.container.querySelector('.footer-bar') as HTMLElement;
    const paneBFooterStrip = paneB.container.querySelectorAll('div[role="none"]')[1] as HTMLElement;

    vi.spyOn(paneBHeader, 'getBoundingClientRect').mockReturnValue({
      left: 720,
      right: 1440,
      top: 0,
      bottom: 44,
    } as DOMRect);
    vi.spyOn(paneBFooter, 'getBoundingClientRect').mockReturnValue({
      left: 720,
      right: 1440,
      top: 848,
      bottom: 900,
    } as DOMRect);

    fireEvent.mouseEnter(paneBHeaderStrip);
    fireEvent.focus(paneBHeader);
    fireEvent.mouseLeave(paneBHeaderStrip, { clientX: 900, clientY: 300 });
    fireEvent.mouseEnter(paneBFooterStrip);
    fireEvent.focus(paneBFooter);
    fireEvent.mouseLeave(paneBFooter, { clientX: 900, clientY: 300 });

    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');
    expect(useReaderStore.getState().bottomBarTab).toBe('theme');

    // Also when hudLockedBookKey is null (non-locked hover HUD) with an open bottomBarTab,
    // foreign pane hover/focus must NOT steal hoveredBookKey or wipe bottomBarTab.
    act(() => {
      useReaderStore.setState({
        hoveredBookKey: 'book-a',
        hudLockedBookKey: null,
        bottomBarTab: 'font',
      });
    });
    fireEvent.mouseEnter(paneBHeaderStrip);
    fireEvent.focus(paneBHeader);
    fireEvent.mouseEnter(paneBFooterStrip);
    fireEvent.focus(paneBFooter);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().bottomBarTab).toBe('font');
  });

  test('opening a popover tab locks HUD in Voice mode and toggling closed preserves hoveredBookKey', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    renderChrome('book-a');

    act(() => {
      useReaderStore.getState().setHoveredBookKey('book-a');
      useReaderStore.setState({ hudLockedBookKey: null, bottomBarTab: '' });
    });

    fireEvent.click(screen.getByText('font-book-a'));
    expect(useReaderStore.getState().bottomBarTab).toBe('font');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');

    // Toggling popover closed keeps hoveredBookKey === 'book-a' cleanly
    fireEvent.click(screen.getByText('font-book-a'));
    expect(useReaderStore.getState().bottomBarTab).toBe('');
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
  });

  test('FooterBar toc/note actions and HeaderBar close button clear hudLockedBookKey cleanly', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    renderChrome('book-a');

    act(() => useReaderStore.getState().openLockedHud('book-a'));
    fireEvent.click(screen.getByText('toc-book-a'));
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(h.setSideBarVisible).toHaveBeenCalledWith(true);

    act(() => useReaderStore.getState().openLockedHud('book-a'));
    fireEvent.click(screen.getByText('note-book-a'));
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    // Idle TTS action does not pollute bottomBarTab with 'tts'
    act(() => {
      useReaderStore.getState().openLockedHud('book-a');
      useReaderStore.getState().setBottomBarTab('font');
    });
    fireEvent.click(screen.getByText('tts-book-a'));
    expect(useReaderStore.getState().bottomBarTab).toBe('');

    // Active TTS action clears hudLockedBookKey cleanly
    act(() => {
      useReaderStore.getState().setTTSEnabled('book-a', true);
      useReaderStore.getState().openLockedHud('book-a');
    });
    fireEvent.click(screen.getByText('tts-book-a'));
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    act(() => useReaderStore.getState().openLockedHud('book-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Close Book' }));
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(h.onCloseBook).toHaveBeenCalledWith('book-a');
  });

  test('hovering TTSMiniPlayer does not collapse a click-locked HUD in Voice mode', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    act(() => useReaderStore.getState().openLockedHud('book-a'));

    render(
      React.createElement(TTSMiniPlayer, {
        bookKey: 'book-a',
        isPlaying: true,
        buffering: false,
        isEink: false,
        visible: true,
        hasTimeline: false,
        audioTransport: false,
        timeoutTimestamp: 0,
        chapterRemainingSec: null,
        gridInsets: insets,
        onTogglePlay: vi.fn(),
        onBackward: vi.fn(),
        onForward: vi.fn(),
        onSeekRelative: vi.fn(),
        onStop: vi.fn(),
        onExpand: vi.fn(),
        onGetPlaybackInfo: () => null,
      }),
    );

    fireEvent.mouseEnter(screen.getByRole('status'));
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    // Non-locked hover HUD with open bottomBarTab also resists TTSMiniPlayer hover
    act(() => {
      useReaderStore.setState({
        hoveredBookKey: 'book-a',
        hudLockedBookKey: null,
        bottomBarTab: 'font',
      });
    });
    fireEvent.mouseEnter(screen.getByRole('status'));
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().bottomBarTab).toBe('font');

    // Non-locked hover HUD without bottomBarTab still dismisses when hovering TTSMiniPlayer
    act(() => useReaderStore.setState({ hudLockedBookKey: null, bottomBarTab: '' }));
    fireEvent.mouseEnter(screen.getByRole('status'));
    expect(useReaderStore.getState().hoveredBookKey).toBe('');
  });
});

describe('Prioritized Escape chain and flipToolbar in useBookShortcuts', () => {
  const ShortcutHarness = ({ sideBarBookKey = 'book-a' }: { sideBarBookKey?: string }) => {
    useBookShortcuts({ sideBarBookKey, bookKeys: ['book-a', 'book-b'] });
    return null;
  };

  const pressEscape = () => {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return event;
  };

  test('Escape steps down strictly: Vim find -> open bottomBarTab popover -> locked HUD', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    render(React.createElement(ShortcutHarness));

    const viewA = useReaderStore.getState().viewStates['book-a']!.view as unknown as ReturnType<
      typeof makeView
    >;
    act(() => {
      useVimFindStore.setState({
        bookKey: 'book-a',
        typing: false,
        term: 'hello',
        matches: ['cfi-1'],
        index: 0,
      });
      useReaderStore.getState().openLockedHud('book-a');
      useReaderStore.getState().setBottomBarTab('font');
    });

    // 1. First Escape closes Vim find only
    const ev1 = pressEscape();
    expect(ev1.defaultPrevented).toBe(true);
    expect(useVimFindStore.getState().bookKey).toBeNull();
    expect(viewA.deselect).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().bottomBarTab).toBe('font');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    // 2. Second Escape closes open bottomBarTab popover while keeping HUD locked
    const ev2 = pressEscape();
    expect(ev2.defaultPrevented).toBe(true);
    expect(useReaderStore.getState().bottomBarTab).toBe('');
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    // 3. Third Escape dismisses locked HUD cleanly
    const ev3 = pressEscape();
    expect(ev3.defaultPrevented).toBe(true);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    // 4. Fourth Escape does not consume when nothing is open
    const ev4 = pressEscape();
    expect(ev4.defaultPrevented).toBe(false);
  });

  test('Escape yields to topmost modal/dialog (like VoiceControlDashboard), dropdown, or unpinned sidebar', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    render(React.createElement(ShortcutHarness));

    act(() => {
      useReaderStore.getState().openLockedHud('book-a');
      useReaderStore.getState().setBottomBarTab('theme');
    });

    // Simulate VoiceControlDashboard dialog listener mounted AFTER useBookShortcuts
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    const dashboardEscHandled = vi.fn();
    const dashboardListener = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        dashboardEscHandled();
      }
    };
    window.addEventListener('keydown', dashboardListener);

    const evModal = pressEscape();
    expect(dashboardEscHandled).toHaveBeenCalledOnce();
    expect(useReaderStore.getState().bottomBarTab).toBe('theme');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');
    expect(evModal.defaultPrevented).toBe(true);

    window.removeEventListener('keydown', dashboardListener);
    dialog.remove();

    // Open dropdown menu also yields
    const menuToggle = document.createElement('button');
    menuToggle.setAttribute('aria-haspopup', 'menu');
    menuToggle.setAttribute('aria-expanded', 'true');
    document.body.appendChild(menuToggle);
    expect(pressEscape().defaultPrevented).toBe(false);
    expect(useReaderStore.getState().bottomBarTab).toBe('theme');
    menuToggle.remove();

    // Unpinned SideBar yields
    act(() => useSidebarStore.setState({ isSideBarVisible: true, isSideBarPinned: false }));
    expect(pressEscape().defaultPrevented).toBe(false);
    expect(useReaderStore.getState().bottomBarTab).toBe('theme');
    act(() => useSidebarStore.setState({ isSideBarVisible: false }));

    // Iframe-forwarded Escape also steps down bottomBarTab -> HUD
    const iframeConsumed1 = eventDispatcher.dispatchSync('iframe-shortcut-keydown', {
      bookKey: 'book-a',
      event: new KeyboardEvent('keydown', { key: 'Escape' }),
    });
    expect(iframeConsumed1).toBe(true);
    expect(useReaderStore.getState().bottomBarTab).toBe('');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    const iframeConsumed2 = eventDispatcher.dispatchSync('iframe-shortcut-keydown', {
      bookKey: 'book-a',
      event: new KeyboardEvent('keydown', { key: 'Escape' }),
    });
    expect(iframeConsumed2).toBe(true);
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
  });

  test('flipToolbar opens locked HUD in Voice mode and dismisses cleanly on second toggle', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    render(React.createElement(ShortcutHarness));

    const enter1 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    window.dispatchEvent(enter1);
    expect(enter1.defaultPrevented).toBe(true);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().hudLockedBookKey).toBe('book-a');

    const enter2 = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    window.dispatchEvent(enter2);
    expect(enter2.defaultPrevented).toBe(true);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
  });

  test('non-Voice Escape only exits Vim find and never dismisses hoveredBookKey or bottomBarTab', () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    render(React.createElement(ShortcutHarness));

    act(() => {
      useVimFindStore.setState({
        bookKey: 'book-a',
        typing: false,
        term: 'hello',
        matches: ['cfi-1'],
        index: 0,
      });
      useReaderStore.getState().setHoveredBookKey('book-a');
      useReaderStore.getState().setBottomBarTab('font');
    });

    const ev1 = pressEscape();
    expect(ev1.defaultPrevented).toBe(true);
    expect(useVimFindStore.getState().bookKey).toBeNull();
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().bottomBarTab).toBe('font');

    const ev2 = pressEscape();
    expect(ev2.defaultPrevented).toBe(false);
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');
    expect(useReaderStore.getState().bottomBarTab).toBe('font');
  });

  test('P2-1: non-Voice builds ignore persisted clickTurnZone: edge and keep standard wide zones', async () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    const view = makeView();
    const { iframeClick } = setupPagination('book-a', { left: 0, width: 1000 }, view);
    h.viewSettingsByBook['book-a']!.clickTurnZone = 'edge';

    // 25% lies inside standard 'wide' left turn zone (0..37.5%), outside 15% edge zone
    await iframeClick(250);
    expect(view.prev).toHaveBeenCalledTimes(1);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
  });
});
