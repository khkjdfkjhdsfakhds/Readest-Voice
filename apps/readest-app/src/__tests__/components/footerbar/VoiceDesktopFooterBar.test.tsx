// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as capturedTurn from '@/app/reader/hooks/useCapturedTurn';
import FooterBar from '@/app/reader/components/footerbar/FooterBar';
import {
  DEFAULT_BOOK_FONT,
  DEFAULT_BOOK_LAYOUT,
  DEFAULT_BOOK_STYLE,
  DEFAULT_VIEW_CONFIG,
} from '@/services/constants';
import { getVoiceDefaultViewSettings } from '@/services/settingsService';
import { useBookDataStore } from '@/store/bookDataStore';
import { clearBookProgress, setBookProgress } from '@/store/readerProgressStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { useThemeStore } from '@/store/themeStore';
import type { CustomTheme } from '@/styles/themes';
import type { BookConfig, BookProgress, ViewSettings } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { eventDispatcher } from '@/utils/event';

const saveSettingsMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const saveBookConfigMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const appServiceMock = vi.hoisted(() => ({
  isMobile: false,
  isAndroidApp: false,
  isMobileApp: false,
  hasRoundedWindow: false,
  hasSafeAreaInset: false,
  hasTrafficLight: true,
  hasWindowBar: false,
  hasAmbientLightSensor: false,
  supportsViewTransitionGroup: true,
  saveSettings: saveSettingsMock,
  saveBookConfig: saveBookConfigMock,
}));
const envConfigMock = vi.hoisted(() => ({
  getAppService: vi.fn().mockResolvedValue(appServiceMock),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: envConfigMock, appService: appServiceMock }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/app/reader/hooks/useSpatialNavigation', () => ({ useSpatialNavigation: () => {} }));
vi.mock('@/app/reader/hooks/useWindowFocusRestore', () => ({
  useWindowFocusRestore: () => () => false,
}));
vi.mock('@/app/reader/components/tts/TTSControl', () => ({ default: () => null }));
vi.mock('@/app/reader/components/rsvp', () => ({ RSVPControl: () => null }));
vi.mock('@/store/deviceStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/store/deviceStore')>();
  const mockAcquire = vi.fn();
  const mockRelease = vi.fn();
  const origUseDeviceControlStore = actual.useDeviceControlStore;
  const wrappedStore = (selector?: (s: Record<string, unknown>) => unknown) => {
    const state = origUseDeviceControlStore();
    const patched = {
      ...state,
      acquireBackKeyInterception: mockAcquire,
      releaseBackKeyInterception: mockRelease,
    };
    return selector ? selector(patched) : patched;
  };
  return {
    ...actual,
    useDeviceControlStore: Object.assign(wrappedStore, origUseDeviceControlStore),
  };
});

const BOOK_KEY = 'book1-0';
const BOOK_ID = 'book1';

const createViewSettings = (overrides: Partial<ViewSettings> = {}): ViewSettings =>
  ({
    ...DEFAULT_BOOK_LAYOUT,
    ...DEFAULT_BOOK_STYLE,
    ...DEFAULT_BOOK_FONT,
    ...DEFAULT_VIEW_CONFIG,
    ...getVoiceDefaultViewSettings(),
    isGlobal: true,
    ...overrides,
  }) as ViewSettings;

const createMockView = (options?: { canGoBack?: boolean; canGoForward?: boolean }) => ({
  renderer: {
    page: 1,
    pages: 10,
    columnCount: 2,
    scrolled: false,
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    getAttribute: vi.fn(() => null),
    toggleAttribute: vi.fn(),
    setStyles: vi.fn(),
    prev: vi.fn(),
    next: vi.fn(),
    prevSection: vi.fn(),
    nextSection: vi.fn(),
    getContents: () => [],
  },
  history: {
    canGoBack: options?.canGoBack ?? false,
    canGoForward: options?.canGoForward ?? false,
    back: vi.fn(),
    forward: vi.fn(),
  },
  goTo: vi.fn(),
  goToFraction: vi.fn(),
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
  getSectionFractions: () => [0, 0.5, 1],
});

const setupStores = ({
  ttsEnabled = false,
  canGoBack = false,
  canGoForward = false,
  hoveredBookKey = BOOK_KEY as string | null,
  hudLockedBookKey = BOOK_KEY as string | null,
  viewSettingsOverrides = {} as Partial<ViewSettings>,
} = {}) => {
  const view = createMockView({ canGoBack, canGoForward });
  const viewSettings = createViewSettings(viewSettingsOverrides);
  const config: BookConfig = {
    bookHash: BOOK_ID,
    progress: [5, 20],
    location: 'cfi-5',
    updatedAt: 0,
    viewSettings: { ...viewSettings },
  };

  useSettingsStore.setState({
    settings: {
      globalViewSettings: { ...viewSettings },
      globalReadSettings: { customThemes: [] },
      autoCheckUpdates: false,
    } as unknown as SystemSettings,
    saveSettings: saveSettingsMock,
    setSettingsDialogOpen: vi.fn(),
    setSettingsDialogBookKey: vi.fn(),
    setRequestedPanel: vi.fn(),
  });

  useBookDataStore.setState({
    booksData: {
      [BOOK_ID]: {
        id: BOOK_ID,
        book: {
          hash: BOOK_ID,
          title: '测试书',
          format: 'EPUB',
          createdAt: 0,
          updatedAt: 0,
        } as never,
        file: null,
        config,
        bookDoc: {
          sections: [{ size: 1000 }, { size: 1000 }],
          metadata: { title: '测试书' },
        } as never,
        isFixedLayout: false,
      },
    },
  });

  useReaderStore.setState({
    bookKeys: [BOOK_KEY],
    hoveredBookKey,
    hudLockedBookKey,
    bottomBarTab: '',
    viewStates: {
      [BOOK_KEY]: {
        key: BOOK_KEY,
        view: view as never,
        viewerKey: 'viewer-1',
        isPrimary: true,
        loading: false,
        inited: true,
        error: null,
        ribbonVisible: false,
        ttsEnabled,
        autoScrollEnabled: false,
        drawingEnabled: false,
        syncing: false,
        gridInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        previewMode: false,
        viewSettings,
      },
    },
  });

  useSidebarStore.setState({
    isSideBarVisible: false,
    isSideBarPinned: false,
    sideBarBookKey: null,
  });

  useThemeStore.setState({
    themeMode: 'light',
    readerThemeMode: 'light',
    themeColor: 'paper',
    readerThemeColor: 'paper',
    isDarkMode: false,
  });

  setBookProgress(BOOK_KEY, {
    location: 'cfi-5',
    sectionLabel: '第 1 章',
    section: { current: 0, total: 2 },
    pageinfo: { current: 4, total: 20 },
    timeinfo: { section: 0, total: 0 },
    fraction: 0.25,
  } as unknown as BookProgress);

  return { view, viewSettings };
};

const insets = { top: 0, right: 0, bottom: 0, left: 0 };

describe('VoiceDesktopFooterBar & FooterBar routing', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
    saveSettingsMock.mockClear();
    saveBookConfigMock.mockClear();
    appServiceMock.isMobile = false;
    appServiceMock.isAndroidApp = false;
    delete window.__READEST_VOICE_APP_LOCAL;
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
    clearBookProgress(BOOK_KEY);
    vi.unstubAllEnvs();
    vi.useRealTimers();
    delete window.__READEST_VOICE_APP_LOCAL;
  });

  it('keeps upstream DesktopFooterBar when !isVoiceAppLocal() and switches to VoiceDesktopFooterBar when isVoiceAppLocal()', () => {
    setupStores();
    render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );

    const standardFooter = screen.getByRole('contentinfo', { name: 'Footer Bar' });
    expect(standardFooter.className).toContain('sm:h-[52px]');
    expect(standardFooter.className).toContain('sm:bg-base-100');
    // DesktopFooterBar renders its h-8 sm:flex row alongside MobileFooterBar's sm:hidden panels
    const desktopRow = standardFooter.querySelector('div.sm\\:flex.h-8') as HTMLElement;
    expect(desktopRow).not.toBeNull();
    expect(within(desktopRow).getByRole('button', { name: 'Previous Page' })).toBeTruthy();
    expect(standardFooter.querySelector('[data-voice-footer-dock]')).toBeNull();

    cleanup();
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores();

    render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );

    const voiceFooter = screen.getByRole('contentinfo', { name: 'Footer Bar' });
    expect(voiceFooter.className).toContain('h-auto');
    expect(voiceFooter.className).toContain('bg-transparent');
    expect(voiceFooter.className).toContain('border-none');
    expect(voiceFooter.className).toContain('shadow-none');
    expect(voiceFooter.className).toContain('pointer-events-none');

    const dock = voiceFooter.querySelector('[data-voice-footer-dock]') as HTMLElement;
    expect(dock).not.toBeNull();
    expect(dock.className).toContain('pointer-events-auto');
    // Voice builds unify around the WeRead dock/popover UX across both desktop and mobile.
    expect(voiceFooter.querySelector('.footerbar-font-mobile')).toBeNull();
    expect(voiceFooter.querySelector('div.sm\\:flex.h-8')).toBeNull();
  });

  it('disables dock pointer-events when HUD is hidden and keeps hover strip working without stealing dock clicks', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores({ hoveredBookKey: null, hudLockedBookKey: null });

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );

    const voiceFooter = screen.getByRole('contentinfo', { name: 'Footer Bar' });
    const dock = voiceFooter.querySelector('[data-voice-footer-dock]') as HTMLElement;
    expect(dock.className).toContain('pointer-events-none');

    const strip = container.querySelector('div[role="none"]') as HTMLElement;
    fireEvent.mouseEnter(strip);
    expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);

    // Leaving the strip onto the centered dock keeps the HUD open; leaving into the book hides it
    vi.spyOn(dock, 'getBoundingClientRect').mockReturnValue({
      left: 350,
      right: 1090,
      top: 800,
      bottom: 888,
    } as DOMRect);
    fireEvent.mouseLeave(strip, { clientX: 700, clientY: 840 });
    expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);

    fireEvent.mouseLeave(strip, { clientX: 200, clientY: 840 });
    expect(useReaderStore.getState().hoveredBookKey).toBe('');
  });

  it('suppresses immediate hover strip re-open for 600ms after closing HUD via Read Aloud on Voice desktop', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores({ ttsEnabled: false, hoveredBookKey: BOOK_KEY, hudLockedBookKey: BOOK_KEY });

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );

    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    const strip = container.querySelector('div[role="none"]') as HTMLElement;

    // Click Read Aloud (朗读) on the dock while pointer rests inside the bottom hover strip
    fireEvent.click(dock.getByRole('button', { name: 'Read Aloud' }));
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();

    // Immediate mouseenter on the underlying hover strip within 600ms must NOT re-open the dock
    act(() => vi.advanceTimersByTime(200));
    fireEvent.mouseEnter(strip);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();

    // Once the 600ms cooldown expires, hovering the bottom strip reveals the dock again
    act(() => vi.advanceTimersByTime(400));
    fireEvent.mouseEnter(strip);
    expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);
  });

  it('renders progress row controls, optional history buttons, and all 6 dock action buttons', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const { view } = setupStores({ canGoBack: true, canGoForward: false });

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);

    fireEvent.click(dock.getByRole('button', { name: 'Previous Section' }));
    expect(view.renderer.prevSection).toHaveBeenCalledOnce();

    fireEvent.click(dock.getByRole('button', { name: 'Next Section' }));
    expect(view.renderer.nextSection).toHaveBeenCalledOnce();

    const backBtn = dock.getByRole('button', { name: 'Go Back' }) as HTMLButtonElement;
    const forwardBtn = dock.getByRole('button', { name: 'Go Forward' }) as HTMLButtonElement;
    expect(backBtn.disabled).toBe(false);
    expect(forwardBtn.disabled).toBe(true);
    fireEvent.click(backBtn);
    expect(view.history.back).toHaveBeenCalledOnce();

    // PageJumpInput + percentage readout
    expect(dock.getByRole('textbox', { name: 'Go to Page' })).toBeTruthy();
    expect(dock.getByText('25%')).toBeTruthy();

    // Slider preview updates percentage readout and dispatches throttled goTo
    vi.useFakeTimers();
    const slider = dock.getByRole('slider', { name: 'Jump to Location' });
    fireEvent.change(slider, { target: { value: '80' } });
    expect(dock.getByText('80%')).toBeTruthy();
    act(() => vi.advanceTimersByTime(150));
    expect(view.goTo).toHaveBeenCalledWith({ fraction: 0.8 }, { step: 'slider' });

    // All 6 action buttons
    expect(dock.getByRole('button', { name: 'Table of Contents' })).toBeTruthy();
    expect(dock.getByRole('button', { name: 'Typography' })).toBeTruthy();
    expect(dock.getByRole('button', { name: 'Theme' })).toBeTruthy();
    expect(dock.getByRole('button', { name: 'Page Turn' })).toBeTruthy();
    expect(dock.getByRole('button', { name: 'Read Aloud' })).toBeTruthy();
    expect(dock.getByRole('button', { name: 'More' })).toBeTruthy();
  });

  it('handles TOC, Read Aloud (active vs idle), and More actions cleanly with HUD dismissal', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const dispatchSpy = vi.spyOn(eventDispatcher, 'dispatch');

    // 1. Read Aloud when TTS is ALREADY active -> open controls dashboard without stopping playback
    setupStores({ ttsEnabled: true });
    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock1 = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    fireEvent.click(dock1.getByRole('button', { name: 'Read Aloud' }));
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(dispatchSpy).toHaveBeenCalledWith('tts-open-dashboard', {
      bookKey: BOOK_KEY,
      view: 'controls',
    });
    expect(dispatchSpy).not.toHaveBeenCalledWith('tts-stop', expect.anything());

    cleanup();
    dispatchSpy.mockClear();

    // 2. Read Aloud when TTS is idle -> dismiss HUD and dispatch tts-speak
    setupStores({ ttsEnabled: false });
    const r2 = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock2 = within(r2.container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    fireEvent.click(dock2.getByRole('button', { name: 'Read Aloud' }));
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(dispatchSpy).toHaveBeenCalledWith('tts-speak', { bookKey: BOOK_KEY });

    cleanup();
    dispatchSpy.mockClear();

    // 3. TOC -> dismiss HUD, set sideBarTab to 'toc', open sidebar
    setupStores({ viewSettingsOverrides: { sideBarTab: 'annotations' } });
    const r3 = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock3 = within(r3.container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    fireEvent.click(dock3.getByRole('button', { name: 'Table of Contents' }));
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useSidebarStore.getState().isSideBarVisible).toBe(true);
    expect(useSidebarStore.getState().sideBarBookKey).toBe(BOOK_KEY);
    expect(useBookDataStore.getState().getConfig(BOOK_KEY)?.viewSettings?.sideBarTab).toBe('toc');

    cleanup();

    // 4. More -> dismiss HUD and open SettingsDialog
    setupStores();
    const r4 = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock4 = within(r4.container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    fireEvent.click(dock4.getByRole('button', { name: 'More' }));
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useSettingsStore.getState().setSettingsDialogBookKey).toHaveBeenCalledWith(BOOK_KEY);
    expect(useSettingsStore.getState().setSettingsDialogOpen).toHaveBeenCalledWith(true);

    dispatchSpy.mockRestore();
  });

  it('toggles mutually exclusive popovers and updates Typography (font) controls cleanly', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const { view } = setupStores({
      viewSettingsOverrides: {
        defaultFontSize: 18,
        lineHeight: 1.85,
        paragraphMargin: 0.85,
        compactMarginLeftPx: 64,
        compactMarginRightPx: 64,
        marginLeftPx: 64,
        marginRightPx: 64,
        gapPercent: 10,
        columnGapPx: 72,
        maxColumnCount: 2,
        scrolled: false,
        pageTurnStyle: 'curl',
        clickTurnZone: 'wide',
      },
    });

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);

    // Open Typography popover
    fireEvent.click(dock.getByRole('button', { name: 'Typography' }));
    expect(useReaderStore.getState().bottomBarTab).toBe('font');
    const fontPopoverEl = container.querySelector(
      '[data-voice-footer-popover="font"]',
    ) as HTMLElement;
    expect(fontPopoverEl).not.toBeNull();
    const fontPopover = within(fontPopoverEl);

    // Font size A- / A+ / slider + live readout
    expect(fontPopover.getByText('18px')).toBeTruthy();
    fireEvent.click(fontPopover.getByRole('button', { name: 'Decrease Font Size' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.defaultFontSize).toBe(17);
    fireEvent.click(fontPopover.getByRole('button', { name: 'Increase Font Size' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.defaultFontSize).toBe(18);
    fireEvent.change(fontPopover.getByRole('slider', { name: 'Font Size' }), {
      target: { value: '22' },
    });
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.defaultFontSize).toBe(22);
    expect(fontPopover.getByText('22px')).toBeTruthy();
    expect(view.renderer.setStyles).toHaveBeenCalled();

    // CJK Font chips: Serif (Songti SC), Sans-serif (Heiti SC), Book Default
    fireEvent.click(fontPopover.getByRole('button', { name: 'Songti SC' }));
    let vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.overrideFont).toBe(true);
    expect(vs.defaultCJKFont).toBe('Songti SC');
    expect(vs.defaultFont).toBe('Serif');
    expect(vs.serifFont).toBe('Songti SC');

    fireEvent.click(fontPopover.getByRole('button', { name: 'Heiti SC' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.overrideFont).toBe(true);
    expect(vs.defaultCJKFont).toBe('Heiti SC');
    expect(vs.defaultFont).toBe('Sans-serif');
    expect(vs.sansSerifFont).toBe('Heiti SC');

    fireEvent.click(fontPopover.getByRole('button', { name: 'Book Default' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.overrideFont).toBe(false);

    // Line spacing presets & slider
    fireEvent.click(fontPopover.getByRole('button', { name: '2.1' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.lineHeight).toBe(2.1);
    fireEvent.change(fontPopover.getByRole('slider', { name: 'Line Spacing' }), {
      target: { value: '1.65' },
    });
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.lineHeight).toBe(1.65);

    // Outer margin presets & slider update BOTH compact and full horizontal margins + gapPercent
    fireEvent.click(fontPopover.getByRole('button', { name: 'Compact' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.compactMarginLeftPx).toBe(32);
    expect(vs.compactMarginRightPx).toBe(32);
    expect(vs.marginLeftPx).toBe(32);
    expect(vs.marginRightPx).toBe(32);
    expect(vs.gapPercent).toBe(6);

    fireEvent.change(fontPopover.getByRole('slider', { name: 'Outer Margin' }), {
      target: { value: '88' },
    });
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.compactMarginLeftPx).toBe(88);
    expect(vs.compactMarginRightPx).toBe(88);
    expect(vs.marginLeftPx).toBe(88);
    expect(vs.marginRightPx).toBe(88);
    expect(vs.gapPercent).toBe(14);

    // Dual-column gutter slider updates columnGapPx
    fireEvent.change(fontPopover.getByRole('slider', { name: 'Column Spacing' }), {
      target: { value: '96' },
    });
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.columnGapPx).toBe(96);

    // Paragraph spacing slider updates paragraphMargin
    fireEvent.change(fontPopover.getByRole('slider', { name: 'Paragraph Spacing' }), {
      target: { value: '1.2' },
    });
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.paragraphMargin).toBe(1.2);

    // Restore Default Typography restores getVoiceDefaultViewSettings typography/margins
    // without clobbering pageTurnStyle / clickTurnZone
    fireEvent.click(fontPopover.getByRole('button', { name: 'Restore Default Typography' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    const defaults = getVoiceDefaultViewSettings();
    expect(vs.defaultFontSize).toBe(defaults.defaultFontSize);
    expect(vs.defaultCJKFont).toBe(defaults.defaultCJKFont);
    expect(vs.overrideFont).toBe(true);
    expect(vs.lineHeight).toBe(defaults.lineHeight);
    expect(vs.compactMarginLeftPx).toBe(defaults.compactMarginLeftPx);
    expect(vs.marginLeftPx).toBe(defaults.marginLeftPx);
    expect(vs.columnGapPx).toBe(defaults.columnGapPx);
    expect(vs.paragraphMargin).toBe(defaults.paragraphMargin);
    expect(vs.pageTurnStyle).toBe('curl');
    expect(vs.clickTurnZone).toBe('wide');

    // More Font Settings dismisses HUD and opens SettingsDialog on 'Font'
    fireEvent.click(fontPopover.getByRole('button', { name: 'More Font Settings' }));
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useSettingsStore.getState().setRequestedPanel).toHaveBeenCalledWith('Font');
    expect(useSettingsStore.getState().setSettingsDialogBookKey).toHaveBeenCalledWith(BOOK_KEY);
    expect(useSettingsStore.getState().setSettingsDialogOpen).toHaveBeenCalledWith(true);
  });

  it('hides Dual-Column Gutter slider in Single Column or Vertical Scroll mode', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores({ viewSettingsOverrides: { maxColumnCount: 1, scrolled: false } });
    useReaderStore.getState().setBottomBarTab('font');

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const fontPopover = within(
      container.querySelector('[data-voice-footer-popover="font"]') as HTMLElement,
    );
    expect(fontPopover.queryByRole('slider', { name: 'Column Spacing' })).toBeNull();
  });

  it('updates theme mode and built-in/custom theme swatches in Theme popover and stays immune to mouseLeave when HUD is locked', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const customTheme: CustomTheme = {
      name: 'custom-sage',
      label: 'Sage',
      colors: {
        light: { bg: '#eef3ec', fg: '#1e2b20', primary: '#2f6f44' },
        dark: { bg: '#162018', fg: '#d4e2d6', primary: '#63b57d' },
      },
    };
    setupStores();
    useSettingsStore.setState((prev) => ({
      settings: {
        ...prev.settings,
        globalReadSettings: {
          ...prev.settings.globalReadSettings,
          customThemes: [customTheme],
        },
      },
    }));

    const setThemeModeSpy = vi.spyOn(useThemeStore.getState(), 'setThemeMode');
    const setThemeColorSpy = vi.spyOn(useThemeStore.getState(), 'setThemeColor');

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);

    // Open Typography, then switch to Theme (mutually exclusive)
    fireEvent.click(dock.getByRole('button', { name: 'Typography' }));
    expect(container.querySelector('[data-voice-footer-popover="font"]')).not.toBeNull();
    fireEvent.click(dock.getByRole('button', { name: 'Theme' }));
    expect(container.querySelector('[data-voice-footer-popover="font"]')).toBeNull();

    const themePopoverEl = container.querySelector(
      '[data-voice-footer-popover="theme"]',
    ) as HTMLElement;
    expect(themePopoverEl).not.toBeNull();
    const themePopover = within(themePopoverEl);

    fireEvent.click(themePopover.getByRole('radio', { name: 'Dark' }));
    expect(setThemeModeSpy).toHaveBeenCalledWith('dark');
    fireEvent.click(themePopover.getByRole('radio', { name: 'Auto' }));
    expect(setThemeModeSpy).toHaveBeenCalledWith('auto');
    fireEvent.click(themePopover.getByRole('radio', { name: 'Light' }));
    expect(setThemeModeSpy).toHaveBeenCalledWith('light');

    const paperRadio = themePopover.getByRole('radio', { name: 'Paper' });
    expect(paperRadio.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(themePopover.getByRole('radio', { name: 'Sepia' }));
    expect(setThemeColorSpy).toHaveBeenCalledWith('sepia');

    const customRadio = themePopover.getByRole('radio', { name: 'Sage' });
    fireEvent.click(customRadio);
    expect(setThemeColorSpy).toHaveBeenCalledWith('custom-sage');

    // HUD lock immunity to mouseLeave on footerBar & hover strip
    const footerEl = screen.getByRole('contentinfo', { name: 'Footer Bar' });
    const strip = container.querySelector('div[role="none"]') as HTMLElement;
    fireEvent.mouseLeave(footerEl);
    fireEvent.mouseLeave(strip, { clientX: 100, clientY: 100 });
    expect(useReaderStore.getState().hudLockedBookKey).toBe(BOOK_KEY);
    expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);

    // Clicking active Theme button again closes the popover
    fireEvent.click(dock.getByRole('button', { name: 'Theme' }));
    expect(container.querySelector('[data-voice-footer-popover="theme"]')).toBeNull();

    setThemeModeSpy.mockRestore();
    setThemeColorSpy.mockRestore();
  });

  it('shows 24px spacing for actual tablet spreads and hides it on returning to one column', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    vi.stubGlobal('screen', { width: 1440, height: 900 });
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    appServiceMock.isAndroidApp = appServiceMock.isMobile = true;
    const { view } = setupStores({
      viewSettingsOverrides: {
        tabletPageMode: 'auto',
        maxColumnCount: 1,
        scrolled: false,
        columnGapPx: 48,
      },
    });
    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const panel = within(container);
    fireEvent.click(panel.getByRole('button', { name: 'Typography' }));
    const spacing = panel.getByRole('slider', { name: 'Column Spacing' });
    expect(spacing.getAttribute('min')).toBe('24');
    fireEvent.change(spacing, { target: { value: '24' } });
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.columnGapPx).toBe(24);
    view.renderer.columnCount = 1;
    act(() =>
      setBookProgress(BOOK_KEY, {
        ...useReaderStore.getState().getProgress(BOOK_KEY)!,
        fraction: 0.26,
      }),
    );
    expect(panel.queryByRole('slider', { name: 'Column Spacing' })).toBeNull();
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.maxColumnCount).toBe(1);
  });

  it('reopens tablet layout choices from saved settings without exporting computed columns', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    vi.stubGlobal('screen', { width: 1440, height: 900 });
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    appServiceMock.isAndroidApp = appServiceMock.isMobile = true;
    const open = (saved: Partial<ViewSettings>) => {
      const { view } = setupStores({ viewSettingsOverrides: saved });
      const { container, unmount } = render(
        <FooterBar
          bookKey={BOOK_KEY}
          bookFormat='EPUB'
          isHoveredAnim={false}
          gridInsets={insets}
        />,
      );
      const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);
      fireEvent.click(dock.getByRole('button', { name: 'Page Turn' }));
      return {
        view,
        unmount,
        radio: (name: string) => within(container).getByRole('radio', { name }),
      };
    };
    let panel = open({ maxColumnCount: 1, scrolled: true });
    expect(panel.radio('Vertical Scroll').getAttribute('aria-checked')).toBe('true');
    for (const [name, columns] of [
      ['Auto', 2],
      ['Single Column', 1],
      ['Two Columns', 2],
      ['Vertical Scroll', 1],
    ] as const) {
      fireEvent.click(panel.radio(name));
      expect(panel.view.renderer.setAttribute).toHaveBeenCalledWith(
        'max-column-count',
        String(columns),
      );
      const saved = JSON.parse(
        JSON.stringify(saveSettingsMock.mock.lastCall![1].globalViewSettings),
      );
      expect(saved.maxColumnCount).toBe(1);
      panel.unmount();
      panel = open(saved);
      expect(panel.radio(name).getAttribute('aria-checked')).toBe('true');
    }
  });

  it('updates reading layout, animation style, and click zones in Page Turn popover with renderer/turn sync', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const { view } = setupStores({
      viewSettingsOverrides: {
        scrolled: false,
        maxColumnCount: 2,
        maxInlineSize: 640,
        animated: true,
        pageTurnStyle: 'slide',
        disableClick: false,
        clickTurnZone: 'edge',
      },
    });
    const applyTurnSpy = vi.spyOn(capturedTurn, 'applyPageTurnAttributes');

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);

    fireEvent.click(dock.getByRole('button', { name: 'Page Turn' }));
    const popoverEl = container.querySelector(
      '[data-voice-footer-popover="pageTurn"]',
    ) as HTMLElement;
    expect(popoverEl).not.toBeNull();
    const pageTurnPopover = within(popoverEl);

    // Switch to Single Column
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Single Column' }));
    let vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.scrolled).toBe(false);
    expect(vs.maxColumnCount).toBe(1);
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('flow', 'paginated');
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('max-column-count', '1');
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('max-inline-size', '640px');
    expect(view.renderer.setStyles).toHaveBeenCalled();
    expect(applyTurnSpy).toHaveBeenCalled();

    // Animation style chips while paginated
    fireEvent.click(pageTurnPopover.getByRole('button', { name: 'Page Curl' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.pageTurnStyle).toBe('curl');
    expect(applyTurnSpy).toHaveBeenCalled();

    fireEvent.click(pageTurnPopover.getByRole('button', { name: 'Page Flip' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.pageTurnStyle).toBe('flip');

    fireEvent.click(pageTurnPopover.getByRole('button', { name: 'Push' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.pageTurnStyle).toBe('push');

    // Toggle Page Turn Animation off
    const animSwitch = pageTurnPopover.getByRole('switch', { name: 'Page Turn Animation' });
    fireEvent.click(animSwitch);
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.animated).toBe(false);
    expect(view.renderer.toggleAttribute).toHaveBeenCalledWith('animated', false);
    expect(applyTurnSpy).toHaveBeenCalled();

    // Switch to Vertical Scroll -> hides Page Turn Animation section
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Vertical Scroll' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.scrolled).toBe(true);
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('flow', 'scrolled');
    expect(pageTurnPopover.queryByRole('switch', { name: 'Page Turn Animation' })).toBeNull();

    // Switch back to Two Columns -> restores paginated 2-column & animation controls
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Two Columns' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.scrolled).toBe(false);
    expect(vs.maxColumnCount).toBe(2);
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('flow', 'paginated');
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('max-column-count', '2');
    expect(pageTurnPopover.getByRole('switch', { name: 'Page Turn Animation' })).toBeTruthy();

    // Click-to-Turn Zone options
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Menu Only' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.disableClick).toBe(true);

    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Wide Area' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.disableClick).toBe(false);
    expect(vs.clickTurnZone).toBe('wide');

    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Edge Only' }));
    vs = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
    expect(vs.disableClick).toBe(false);
    expect(vs.clickTurnZone).toBe('edge');

    applyTurnSpy.mockRestore();
  });

  it('syncs Page Turn renderer attributes across all split-pane books when isGlobal is enabled, and scopes to current pane when isGlobal is false', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const { view: view1 } = setupStores({
      viewSettingsOverrides: {
        isGlobal: true,
        scrolled: false,
        maxColumnCount: 2,
        maxInlineSize: 640,
        animated: true,
        pageTurnStyle: 'slide',
      },
    });
    const book2Key = 'book2-0';
    const book2Id = 'book2';
    const view2 = createMockView();
    const vs2 = createViewSettings({
      isGlobal: true,
      scrolled: false,
      maxColumnCount: 2,
      maxInlineSize: 640,
      animated: true,
      pageTurnStyle: 'slide',
    });
    useBookDataStore.setState((prev) => ({
      booksData: {
        ...prev.booksData,
        [book2Id]: {
          id: book2Id,
          book: {
            hash: book2Id,
            title: '书 2',
            format: 'EPUB',
            createdAt: 0,
            updatedAt: 0,
          } as never,
          file: null,
          config: {
            bookHash: book2Id,
            progress: [1, 10],
            location: 'cfi-1',
            updatedAt: 0,
            viewSettings: { ...vs2 },
          },
          bookDoc: { sections: [{ size: 500 }], metadata: { title: '书 2' } } as never,
          isFixedLayout: false,
        },
      },
    }));
    useReaderStore.setState((prev) => ({
      bookKeys: [BOOK_KEY, book2Key],
      bottomBarTab: 'pageTurn',
      viewStates: {
        ...prev.viewStates,
        [book2Key]: {
          key: book2Key,
          view: view2 as never,
          viewerKey: 'viewer-2',
          isPrimary: true,
          loading: false,
          inited: true,
          error: null,
          ribbonVisible: false,
          ttsEnabled: false,
          autoScrollEnabled: false,
          drawingEnabled: false,
          syncing: false,
          gridInsets: { top: 0, right: 0, bottom: 0, left: 0 },
          previewMode: false,
          viewSettings: vs2,
        },
      },
    }));

    const applyTurnSpy = vi.spyOn(capturedTurn, 'applyPageTurnAttributes');
    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const pageTurnPopover = within(
      container.querySelector('[data-voice-footer-popover="pageTurn"]') as HTMLElement,
    );

    // Global mode: layout, animation toggle, and pageTurnStyle sync both view1 and view2
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Single Column' }));
    expect(view1.renderer.setAttribute).toHaveBeenCalledWith('flow', 'paginated');
    expect(view2.renderer.setAttribute).toHaveBeenCalledWith('flow', 'paginated');
    expect(view2.renderer.setAttribute).toHaveBeenCalledWith('max-column-count', '1');
    expect(view2.renderer.setAttribute).toHaveBeenCalledWith('max-inline-size', '640px');
    expect(view2.renderer.setStyles).toHaveBeenCalled();
    expect(applyTurnSpy).toHaveBeenCalledWith(
      view2,
      expect.objectContaining({ maxColumnCount: 1 }),
      false,
    );

    applyTurnSpy.mockClear();
    fireEvent.click(pageTurnPopover.getByRole('button', { name: 'Page Curl' }));
    expect(applyTurnSpy).toHaveBeenCalledWith(
      view1,
      expect.objectContaining({ pageTurnStyle: 'curl' }),
      false,
    );
    expect(applyTurnSpy).toHaveBeenCalledWith(
      view2,
      expect.objectContaining({ pageTurnStyle: 'curl' }),
      false,
    );

    fireEvent.click(pageTurnPopover.getByRole('switch', { name: 'Page Turn Animation' }));
    expect(view1.renderer.toggleAttribute).toHaveBeenCalledWith('animated', false);
    expect(view2.renderer.toggleAttribute).toHaveBeenCalledWith('animated', false);

    // Per-book mode (isGlobal: false): only view1 updates, view2 stays untouched
    view2.renderer.setAttribute.mockClear();
    view2.renderer.toggleAttribute.mockClear();
    view2.renderer.setStyles.mockClear();
    applyTurnSpy.mockClear();
    act(() => {
      const current1 = useReaderStore.getState().getViewSettings(BOOK_KEY)!;
      useReaderStore.getState().setViewSettings(BOOK_KEY, { ...current1, isGlobal: false });
    });
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Two Columns' }));
    expect(view1.renderer.setAttribute).toHaveBeenCalledWith('max-column-count', '2');
    expect(view2.renderer.setAttribute).not.toHaveBeenCalled();
    expect(view2.renderer.setStyles).not.toHaveBeenCalled();
    expect(applyTurnSpy).not.toHaveBeenCalledWith(view2, expect.anything(), expect.anything());

    applyTurnSpy.mockRestore();
  });

  it('handles two-step Escape inside focused dock/popovers while letting PageJumpInput cancel editing first', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores();
    useReaderStore.getState().setBottomBarTab('font');
    const parentKeyDown = vi.fn();

    const { container } = render(
      <div onKeyDown={parentKeyDown}>
        <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />
      </div>,
    );

    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    const fontPopover = within(
      container.querySelector('[data-voice-footer-popover="font"]') as HTMLElement,
    );

    // 1. Focused PageJumpInput handles Escape first without closing popover or HUD
    const pageInput = dock.getByRole('textbox', { name: 'Go to Page' }) as HTMLInputElement;
    fireEvent.focus(pageInput);
    fireEvent.change(pageInput, { target: { value: '12' } });
    fireEvent.keyDown(pageInput, { key: 'Escape' });
    expect(document.activeElement).not.toBe(pageInput);
    expect(useReaderStore.getState().bottomBarTab).toBe('font');
    expect(useReaderStore.getState().hudLockedBookKey).toBe(BOOK_KEY);
    expect(parentKeyDown).not.toHaveBeenCalled();

    // 2. Step 1 inside focused popover control closes bottomBarTab, blurs control, keeps HUD open
    const fontSizeSlider = fontPopover.getByRole('slider', { name: 'Font Size' });
    fontSizeSlider.focus();
    expect(document.activeElement).toBe(fontSizeSlider);
    fireEvent.keyDown(fontSizeSlider, { key: 'Escape' });
    expect(useReaderStore.getState().bottomBarTab).toBe('');
    expect(document.activeElement).not.toBe(fontSizeSlider);
    expect(useReaderStore.getState().hudLockedBookKey).toBe(BOOK_KEY);
    expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);
    expect(parentKeyDown).not.toHaveBeenCalled();

    // 3. Step 2 inside focused dock control dismisses HUD, blurs control, and stops propagation
    const progressSlider = dock.getByRole('slider', { name: 'Jump to Location' });
    progressSlider.focus();
    expect(document.activeElement).toBe(progressSlider);
    fireEvent.keyDown(progressSlider, { key: 'Escape' });
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(document.activeElement).not.toBe(progressSlider);
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it('applies eink-inverted / eink-bordered classes to active buttons and theme swatches', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores({
      ttsEnabled: true,
      viewSettingsOverrides: {
        overrideFont: false,
        lineHeight: 1.85,
        compactMarginLeftPx: 64,
        scrolled: false,
        maxColumnCount: 2,
        animated: true,
        pageTurnStyle: 'slide',
        clickTurnZone: 'edge',
      },
    });
    useReaderStore.getState().setBottomBarTab('font');

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const dock = within(container.querySelector('[data-voice-footer-dock]') as HTMLElement);
    expect(dock.getByRole('button', { name: 'Typography' }).className).toContain('eink-inverted');
    expect(dock.getByRole('button', { name: 'Read Aloud' }).className).toContain('eink-inverted');
    expect(dock.getByRole('button', { name: 'Theme' }).className).not.toContain('eink-inverted');

    const fontPopover = within(
      container.querySelector('[data-voice-footer-popover="font"]') as HTMLElement,
    );
    expect(fontPopover.getByRole('button', { name: 'Book Default' }).className).toContain(
      'eink-inverted',
    );
    expect(fontPopover.getByRole('button', { name: 'PingFang SC' }).className).toContain(
      'eink-bordered',
    );
    expect(fontPopover.getByRole('button', { name: '1.85' }).className).toContain('eink-inverted');
    expect(fontPopover.getByRole('button', { name: '1.5' }).className).toContain('eink-bordered');
    expect(fontPopover.getByRole('button', { name: 'Comfortable' }).className).toContain(
      'eink-inverted',
    );
    expect(fontPopover.getByRole('button', { name: 'Compact' }).className).toContain(
      'eink-bordered',
    );

    fireEvent.click(dock.getByRole('button', { name: 'Theme' }));
    const themePopover = within(
      container.querySelector('[data-voice-footer-popover="theme"]') as HTMLElement,
    );
    expect(themePopover.getByRole('radio', { name: 'Paper' }).className).toContain('eink-inverted');
    expect(themePopover.getByRole('radio', { name: 'Sepia' }).className).toContain('eink-bordered');

    fireEvent.click(dock.getByRole('button', { name: 'Page Turn' }));
    const pageTurnPopover = within(
      container.querySelector('[data-voice-footer-popover="pageTurn"]') as HTMLElement,
    );
    expect(pageTurnPopover.getByRole('radio', { name: 'Two Columns' }).className).toContain(
      'eink-inverted',
    );
    expect(pageTurnPopover.getByRole('radio', { name: 'Single Column' }).className).toContain(
      'eink-bordered',
    );
    expect(pageTurnPopover.getByRole('button', { name: 'Slide' }).className).toContain(
      'eink-inverted',
    );
    expect(pageTurnPopover.getByRole('button', { name: 'Page Curl' }).className).toContain(
      'eink-bordered',
    );
    expect(pageTurnPopover.getByRole('radio', { name: 'Edge Only' }).className).toContain(
      'eink-inverted',
    );
    expect(pageTurnPopover.getByRole('radio', { name: 'Menu Only' }).className).toContain(
      'eink-bordered',
    );
  });

  it('provides Simplified Chinese translations in zh-CN/translation.json for every new Voice dock and popover label', () => {
    const zhPath = path.resolve(process.cwd(), 'public/locales/zh-CN/translation.json');
    const zh = JSON.parse(fs.readFileSync(zhPath, 'utf8')) as Record<string, string>;

    const requiredKeys = [
      'Table of Contents',
      'Typography',
      'Theme',
      'Page Turn',
      'Read Aloud',
      'More',
      'Previous Section',
      'Next Section',
      'Go Back',
      'Go Forward',
      'Font Size',
      'Decrease Font Size',
      'Increase Font Size',
      'Fonts',
      'PingFang SC',
      'Songti SC',
      'Kaiti SC',
      'Yuanti SC',
      'Heiti SC',
      'System Heiti',
      'MiSans L3',
      'Source Han Serif CN',
      'LXGW WenKai GB Screen',
      'Kaiti',
      'Book Default',
      'Line Spacing',
      'Outer Margin',
      'Compact',
      'Comfortable',
      'Wide',
      'Column Spacing',
      'Paragraph Spacing',
      'Restore Default Typography',
      'More Font Settings',
      'Theme Mode',
      'Light',
      'Dark',
      'Auto',
      'Theme Color',
      'Reading Layout',
      'Two Columns',
      'Single Column',
      'Vertical Scroll',
      'Page Turn Animation',
      'Slide',
      'Page Curl',
      'Page Flip',
      'Push',
      'Click-to-Turn Zone',
      'Edge Only',
      'Menu Only',
      'Wide Area',
      'Click outer edges to turn pages; click the middle to toggle the menu.',
      'Click anywhere on the page only to toggle the menu.',
      'Click left or right sides to turn pages; click the center to toggle the menu.',
    ];

    const missing = requiredKeys.filter((k) => !zh[k] || !zh[k].trim());
    expect(missing).toEqual([]);
  });

  it('P2-1: keeps standard non-Voice mobile bottomBarTab memory across hide/show and avoids foreign HUD lock', () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'false');
    useReaderStore.setState({
      hoveredBookKey: 'book1-0',
      bottomBarTab: 'font',
      hudLockedBookKey: null,
    });

    // Hiding toolbar in non-Voice must retain mobile bottomBarTab memory
    useReaderStore.getState().setHoveredBookKey(null);
    expect(useReaderStore.getState().bottomBarTab).toBe('font');

    // Foreign pane tab/hover must not block desktop hover strip in non-Voice
    setupStores();
    appServiceMock.isMobile = false;
    useReaderStore.setState({ hoveredBookKey: 'book2-0', bottomBarTab: 'font' });
    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const hoverArea = container.querySelector('[role="none"]') as HTMLElement;
    expect(hoverArea.className).not.toContain('pointer-events-none');
    fireEvent.mouseEnter(hoverArea);
    expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);
  });

  it('P2-4: Android Back closes open popover first, then HUD, using latest active pane state', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores();
    appServiceMock.isAndroidApp = true;
    useReaderStore.setState({
      hoveredBookKey: BOOK_KEY,
      hudLockedBookKey: BOOK_KEY,
      bottomBarTab: '',
    });

    try {
      render(
        <>
          <FooterBar
            bookKey={BOOK_KEY}
            bookFormat='EPUB'
            isHoveredAnim={false}
            gridInsets={insets}
          />
          <FooterBar
            bookKey='book2-0'
            bookFormat='EPUB'
            isHoveredAnim={false}
            gridInsets={insets}
          />
        </>,
      );

      // Open popover AFTER initial Back registration
      act(() => {
        useReaderStore.getState().setBottomBarTab('font');
      });

      const firstConsumed = eventDispatcher.dispatchSync('native-key-down', { keyName: 'Back' });
      expect(firstConsumed).toBe(true);
      expect(useReaderStore.getState().bottomBarTab).toBe('');
      expect(useReaderStore.getState().hoveredBookKey).toBe(BOOK_KEY);

      const secondConsumed = eventDispatcher.dispatchSync('native-key-down', { keyName: 'Back' });
      expect(secondConsumed).toBe(true);
      expect(useReaderStore.getState().hoveredBookKey).toBeNull();
      expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    } finally {
      appServiceMock.isAndroidApp = false;
    }
  });

  it('P3-2: marks hidden FooterBar container inert so keyboard focus cannot enter invisible controls', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores();
    useReaderStore.getState().dismissHud();

    const { container, rerender } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const footerEl = container.querySelector('.footer-bar') as HTMLElement;
    expect(footerEl.inert).toBe(true);

    act(() => {
      useReaderStore.getState().openLockedHud(BOOK_KEY);
    });
    rerender(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    expect(footerEl.inert).toBe(false);
  });

  it('Round 3 P2-1: non-Voice HeaderBar and FooterBar do not pin open or block peer panes when bottomBarTab is set', () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'false');
    setupStores();
    appServiceMock.isMobile = false;

    useReaderStore.setState({
      hoveredBookKey: BOOK_KEY,
      bottomBarTab: 'font',
      hudLockedBookKey: null,
    });
    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const footerEl = container.querySelector('.footer-bar') as HTMLElement;
    fireEvent.mouseLeave(footerEl);
    expect(useReaderStore.getState().hoveredBookKey).toBe('');
  });

  it('Round 5 P2-3: global paginated layout switch clears peer pane webtoonMode and resets scroll-gap', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    setupStores({
      viewSettingsOverrides: {
        isGlobal: true,
        scrolled: false,
        webtoonMode: false,
        maxColumnCount: 2,
      },
    });
    const book2Key = 'book2-0';
    const book2Id = 'book2';
    const view2 = createMockView();
    const vs2 = createViewSettings({
      isGlobal: true,
      scrolled: true,
      webtoonMode: true,
      maxColumnCount: 2,
    });
    useBookDataStore.setState((prev) => ({
      booksData: {
        ...prev.booksData,
        [book2Id]: {
          id: book2Id,
          book: {
            hash: book2Id,
            title: '书 2',
            format: 'EPUB',
            createdAt: 0,
            updatedAt: 0,
          } as never,
          file: null,
          config: {
            bookHash: book2Id,
            progress: [1, 10],
            location: 'cfi-1',
            updatedAt: 0,
            viewSettings: { ...vs2 },
          },
          bookDoc: { sections: [{ size: 500 }], metadata: { title: '书 2' } } as never,
          isFixedLayout: false,
        },
      },
    }));
    useReaderStore.setState((prev) => ({
      bookKeys: [BOOK_KEY, book2Key],
      bottomBarTab: 'pageTurn',
      viewStates: {
        ...prev.viewStates,
        [book2Key]: {
          key: book2Key,
          view: view2 as never,
          viewerKey: 'viewer-2',
          isPrimary: true,
          loading: false,
          inited: true,
          error: null,
          ribbonVisible: false,
          ttsEnabled: false,
          autoScrollEnabled: false,
          drawingEnabled: false,
          syncing: false,
          gridInsets: { top: 0, right: 0, bottom: 0, left: 0 },
          previewMode: false,
          viewSettings: vs2,
        },
      },
    }));

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const pageTurnPopover = within(
      container.querySelector('[data-voice-footer-popover="pageTurn"]') as HTMLElement,
    );
    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Single Column' }));

    expect(useReaderStore.getState().getViewSettings(book2Key)?.webtoonMode).toBe(false);
    expect(useReaderStore.getState().getViewSettings(book2Key)?.scrolled).toBe(false);
    expect(view2.renderer.setAttribute).toHaveBeenCalledWith('flow', 'paginated');
    expect(view2.renderer.setAttribute).toHaveBeenCalledWith('scroll-gap', expect.any(String));
  });

  it('Round 9 P2: fixed-layout PDF/CBZ reads and updates spreadMode and spread attribute on single/two layout toggle', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const { view } = setupStores({
      viewSettingsOverrides: {
        isGlobal: false,
        scrolled: false,
        spreadMode: 'auto',
      },
    });
    useBookDataStore.setState((prev) => ({
      booksData: {
        ...prev.booksData,
        [BOOK_ID]: {
          ...prev.booksData[BOOK_ID]!,
          isFixedLayout: true,
        },
      },
    }));
    useReaderStore.setState({ bottomBarTab: 'pageTurn' });

    const { container } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='PDF' isHoveredAnim={false} gridInsets={insets} />,
    );
    const pageTurnPopover = within(
      container.querySelector('[data-voice-footer-popover="pageTurn"]') as HTMLElement,
    );
    expect(
      pageTurnPopover.getByRole('radio', { name: 'Two Columns' }).getAttribute('aria-checked'),
    ).toBe('true');

    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Single Column' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.spreadMode).toBe('none');
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('spread', 'none');
    expect(
      pageTurnPopover.getByRole('radio', { name: 'Single Column' }).getAttribute('aria-checked'),
    ).toBe('true');

    fireEvent.click(pageTurnPopover.getByRole('radio', { name: 'Two Columns' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.spreadMode).toBe('auto');
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('spread', 'auto');
  });

  it('unifies mobile Voice builds around the 6-tab WeRead dock, Android font/margin presets, and portrait 2-mode layout', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    appServiceMock.isMobile = true;
    appServiceMock.isAndroidApp = true;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

    setupStores({
      viewSettingsOverrides: {
        maxColumnCount: 1,
        marginLeftPx: 18,
        marginRightPx: 18,
        compactMarginLeftPx: 18,
        compactMarginRightPx: 18,
        defaultFontSize: 15,
        sansSerifFont: 'sans-serif',
        defaultCJKFont: 'sans-serif',
        overrideFont: true,
      },
    });
    useReaderStore.setState({ bottomBarTab: 'font' });

    const { container, rerender } = render(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );

    const footer = screen.getByRole('contentinfo', { name: 'Footer Bar' });
    expect(footer.querySelector('.footerbar-font-mobile')).toBeNull();
    const dock = footer.querySelector('[data-voice-footer-dock]') as HTMLElement;
    expect(dock).not.toBeNull();

    const fontPopover = within(
      container.querySelector('[data-voice-footer-popover="font"]') as HTMLElement,
    );
    expect(fontPopover.getByRole('button', { name: 'System Heiti' })).toBeTruthy();
    expect(fontPopover.getByRole('button', { name: 'MiSans L3' })).toBeTruthy();
    expect(fontPopover.getByRole('button', { name: 'Source Han Serif CN' })).toBeTruthy();
    expect(fontPopover.getByRole('button', { name: 'LXGW WenKai GB Screen' })).toBeTruthy();
    expect(fontPopover.getByRole('button', { name: 'Kaiti' })).toBeTruthy();
    expect(fontPopover.getByText('18px')).toBeTruthy();

    fireEvent.click(fontPopover.getByRole('button', { name: 'Source Han Serif CN' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)?.serifFont).toBe(
      'Source Han Serif CN',
    );

    fireEvent.click(fontPopover.getByRole('button', { name: 'Restore Default Typography' }));
    expect(useReaderStore.getState().getViewSettings(BOOK_KEY)).toMatchObject({
      defaultFont: 'Sans-serif',
      sansSerifFont: 'sans-serif',
      defaultCJKFont: 'sans-serif',
      overrideFont: true,
      defaultFontSize: 15,
      compactMarginLeftPx: 18,
    });

    // Portrait mobile (<600px) PageTurn popover offers Single Column + Vertical Scroll without Two Columns.
    useReaderStore.setState({ bottomBarTab: 'pageTurn' });
    rerender(
      <FooterBar bookKey={BOOK_KEY} bookFormat='EPUB' isHoveredAnim={false} gridInsets={insets} />,
    );
    const portraitPageTurn = within(
      container.querySelector('[data-voice-footer-popover="pageTurn"]') as HTMLElement,
    );
    expect(portraitPageTurn.queryByRole('radio', { name: 'Two Columns' })).toBeNull();
    expect(portraitPageTurn.getByRole('radio', { name: 'Single Column' })).toBeTruthy();
    expect(portraitPageTurn.getByRole('radio', { name: 'Vertical Scroll' })).toBeTruthy();

    // Wide Android tablet (>=600px) keeps Two Columns (even on rotation/resize).
    act(() => {
      Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
      window.dispatchEvent(new Event('resize'));
    });
    expect(
      within(
        container.querySelector('[data-voice-footer-popover="pageTurn"]') as HTMLElement,
      ).getByRole('radio', { name: 'Two Columns' }),
    ).toBeTruthy();
  });
});
