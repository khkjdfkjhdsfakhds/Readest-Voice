import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import FoliateViewer from '@/app/reader/components/FoliateViewer';
import * as chapterScreens from '@/utils/chapterScreens';

const {
  readerState,
  openGate,
  bookDataState,
  attrs,
  attrLog,
  rendererCaps,
  viewSettings,
  viewState,
} = vi.hoisted(() => {
  const viewSettings: {
    writingMode: string;
    showHeader: boolean;
    vertical: boolean;
    compactMarginTopPx: number;
    compactMarginBottomPx: number;
    marginBottomPx: number;
    gapPercent: number;
    ttsPlayerStyle: string;
    showFooter: boolean;
    [key: string]: unknown;
  } = {
    writingMode: 'auto',
    showHeader: true,
    vertical: false,
    compactMarginTopPx: 16,
    compactMarginBottomPx: 16,
    marginBottomPx: 32,
    gapPercent: 5,
    ttsPlayerStyle: 'minimal',
    showFooter: false,
  };
  const viewState = {
    ttsEnabled: false,
    ttsAudioTransport: false,
  };
  return {
    attrs: new Map<string, string>(),
    attrLog: {
      setCalls: [] as Array<[string, string]>,
      removeCalls: [] as string[],
    },
    rendererCaps: {
      hasGetAttribute: true,
    },
    bookDataState: { bookData: null as unknown },
    openGate: { pending: null as Promise<void> | null, started: false },
    viewSettings,
    viewState,
    readerState: {
      setProgress: vi.fn(),
      viewStates: { 'test-book': viewState },
      getViewState: () => viewState,
      getViewSettings: () => viewSettings,
      setView: () => {},
      setViewInited: () => {},
    },
  };
});

vi.mock('@/store/readerStore', () => ({
  useReaderStore: (select: (s: typeof readerState) => unknown) => select(readerState),
}));
vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: (select: (s: { getBookData: () => unknown }) => unknown) =>
    select({ getBookData: () => bookDataState.bookData }),
}));
vi.mock('@/store/parallelViewStore', () => ({ useParallelViewStore: () => () => [] }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: Object.assign(() => ({ settings: {} }), { getState: () => ({ settings: {} }) }),
}));
vi.mock('@/store/themeStore', () => {
  const state = { isIPhoneDuo: false, duoFold: null, safeAreaInsets: null };
  const useThemeStore = (selector?: (s: typeof state) => unknown) =>
    selector ? selector(state) : state;
  return { useThemeStore: Object.assign(useThemeStore, { getState: () => state }) };
});
vi.mock('@/store/customFontStore', () => ({
  useCustomFontStore: () => ({ getLoadedFonts: () => [], getAvailableFonts: () => [] }),
}));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({}) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => null }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (text: string) => text }));
vi.mock('@/libs/document', () => ({}));
vi.mock('foliate-js/view.js', () => ({}));
vi.mock('@/types/view', () => ({
  wrappedFoliateView: (view: HTMLElement & { book?: unknown }) => {
    const anyCall: object = new Proxy(() => anyCall, { get: () => anyCall, apply: () => anyCall });
    return Object.assign(view, {
      open: async (book: unknown) => {
        view.book = book;
        openGate.started = true;
        await openGate.pending;
      },
      init: async () => {},
      goToFraction: async () => {},
      // Records the attributes the reader writes; everything else is a no-op.
      renderer: new Proxy(
        {
          getContents: () => [],
          setAttribute: (name: string, value: unknown) => {
            attrLog.setCalls.push([name, String(value)]);
            attrs.set(name, String(value));
          },
          getAttribute: (name: string) => attrs.get(name) ?? null,
          removeAttribute: (name: string) => {
            attrLog.removeCalls.push(name);
            attrs.delete(name);
          },
        },
        {
          get: (target, key) => {
            if (key === 'getAttribute' && !rendererCaps.hasGetAttribute) return undefined;
            return key in target ? target[key as keyof typeof target] : anyCall;
          },
        },
      ),
    });
  },
}));
vi.mock('@/utils/style', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getStyles: () => '',
}));
vi.mock('@/services/transformService', () => ({}));
vi.mock('@/app/reader/utils/wordlensSection', () => ({}));
vi.mock('@/app/reader/hooks/useFoliateEvents', () => ({ useFoliateEvents: vi.fn() }));
vi.mock('@/app/reader/hooks/useBrightnessGesture', () => ({ useBrightnessGesture: () => ({}) }));
const isWipeAhead = vi.hoisted(() => () => false);
vi.mock('@/app/reader/hooks/useAutoScroll', () => ({
  useAutoScroll: () => ({ isWipeAhead }),
}));
vi.mock('@/app/reader/hooks/useAutoScrollSpeedGesture', () => ({
  useAutoScrollSpeedGesture: () => ({}),
}));
vi.mock('@/app/reader/hooks/useMiddleClickAutoscroll', () => ({
  useMiddleClickAutoscroll: () => null,
}));
vi.mock('@/app/reader/hooks/useKOSync', () => ({ useKOSync: () => ({}) }));
vi.mock('@/app/reader/hooks/useIframeEvents', () => ({
  useMouseEvent: () => ({}),
  useTouchEvent: () => ({}),
  useOpenMediaEvent: () => {},
}));
vi.mock('@/app/reader/hooks/useFormFields', () => ({ useFormFields: () => {} }));
vi.mock('@/app/reader/hooks/useCapturedTurn', () => ({
  useCapturedTurn: () => {},
  applyPageTurnAttributes: () => {},
}));
vi.mock('@/app/reader/hooks/usePagination', () => ({ usePagination: () => ({}) }));
vi.mock('@/app/reader/hooks/useProgressSync', () => ({ useProgressSync: () => {} }));
vi.mock('@/app/reader/hooks/useABSProgressSync', () => ({ useABSProgressSync: () => {} }));
vi.mock('@/app/reader/hooks/useProgressAutoSave', () => ({ useProgressAutoSave: () => {} }));
vi.mock('@/app/reader/hooks/useAutoSaveBookCover', () => ({ useBookCoverAutoSave: () => {} }));
vi.mock('@/app/reader/hooks/useFileSync', () => ({ useFileSync: () => {} }));
vi.mock('@/app/reader/hooks/useTextTranslation', () => ({ useTextTranslation: () => {} }));
vi.mock('@/hooks/useBackgroundTexture', () => ({
  useBackgroundTexture: () => ({ applyBackgroundTexture: vi.fn() }),
}));
vi.mock('@/hooks/useAutoFocus', () => ({ useAutoFocus: () => {} }));
vi.mock('@/hooks/useEinkMode', () => ({ useEinkMode: () => ({ applyEinkMode: () => {} }) }));
vi.mock('@/hooks/useUICSS', () => ({ useUICSS: () => {} }));
vi.mock('@/hooks/useDiscordPresence', () => ({ useDiscordPresence: () => {} }));
vi.mock('@/app/reader/hooks/bookOrbitProgressProvider', () => ({ bookOrbitProgressProvider: {} }));
vi.mock('@/app/reader/hooks/grimmoryProgressProvider', () => ({ grimmoryProgressProvider: {} }));
vi.mock('@/app/reader/components/paragraph', () => ({ ParagraphControl: () => null }));
vi.mock('@/app/reader/components/BrightnessOverlay', () => ({ default: () => null }));
vi.mock('@/app/reader/components/ImageViewer', () => ({ default: () => null }));
vi.mock('@/app/reader/components/TableViewer', () => ({ default: () => null }));

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.__READEST_VOICE_APP_LOCAL;
  rendererCaps.hasGetAttribute = true;
  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  viewState.ttsEnabled = false;
  viewState.ttsAudioTransport = false;
  viewSettings.vertical = false;
  viewSettings.showHeader = true;
  viewSettings.compactMarginTopPx = 16;
  viewSettings.compactMarginBottomPx = 16;
  viewSettings.marginBottomPx = 32;
  viewSettings.gapPercent = 5;
  viewSettings.ttsPlayerStyle = 'minimal';
  viewSettings.showFooter = false;
  delete viewSettings['showProgressInfo'];
  delete viewSettings['ttsLocation'];
  delete viewSettings['ttsVoice'];
  delete viewSettings['marginTopPx'];
  delete viewSettings['marginLeftPx'];
  delete viewSettings['marginRightPx'];
  delete viewSettings['compactMarginLeftPx'];
  delete viewSettings['compactMarginRightPx'];
  delete viewSettings['columnGapPx'];
  delete viewSettings['maxColumnCount'];
  delete viewSettings['maxInlineSize'];
  delete viewSettings['scrolled'];
  vi.restoreAllMocks();
  cleanup();
});

const insets = (top: number) => ({ top, right: 0, bottom: 0, left: 0 });
const props = (contentTop: number, gridTop = 0) =>
  ({
    bookKey: 'test-book',
    bookDoc: { metadata: {}, transformTarget: new EventTarget() },
    config: {},
    gridInsets: insets(gridTop),
    contentInsets: insets(contentTop),
  }) as unknown as ComponentProps<typeof FoliateViewer>;

// The book opens while the status bar still shows (iPhone Duo's 82pt top
// strip in inner portrait) and the reader hides it before the open finishes.
// The margins applied once the book is open must be the current ones.
it('applies the insets current when the book finishes opening', async () => {
  attrs.clear();
  let finishOpen = () => {};
  openGate.pending = new Promise<void>((resolve) => {
    finishOpen = resolve;
  });
  openGate.started = false;
  const shown = props(126);
  const { rerender } = render(<FoliateViewer {...shown} />);
  await waitFor(() => expect(openGate.started).toBe(true));
  rerender(<FoliateViewer {...shown} contentInsets={insets(44)} />);
  finishOpen();
  await waitFor(() => expect(attrs.has('max-block-size')).toBe(true));
  expect(attrs.get('margin-top')).toBe('44px');
});

it('preserves gridInsets.top / 1.5 + viewInsets.top in vertical mode (#7389)', async () => {
  attrs.clear();
  viewSettings.vertical = true;
  viewSettings.showHeader = false;
  openGate.pending = Promise.resolve();
  openGate.started = false;
  render(
    <FoliateViewer
      {...({
        ...props(75, 59),
        gridInsets: { top: 59, right: 0, bottom: 34, left: 0 },
        contentInsets: { top: 75, right: 0, bottom: 50, left: 0 },
      } as unknown as ComponentProps<typeof FoliateViewer>)}
    />,
  );
  await waitFor(() => expect(attrs.has('margin-top')).toBe(true));
  expect(attrs.get('margin-top')).toBe(`${59 / 1.5 + 16}px`);
  expect(attrs.get('margin-bottom')).toBe(`${34 / 1.5 + 16}px`);
});

it('floors vertical header/footer side margins at 16px when side margins are 0px', async () => {
  attrs.clear();
  viewSettings.vertical = true;
  viewSettings.showHeader = true;
  Object.assign(viewSettings, {
    showFooter: true,
    showProgressInfo: true,
    marginLeftPx: 0,
    marginRightPx: 0,
    compactMarginLeftPx: 0,
    compactMarginRightPx: 0,
  });
  openGate.pending = Promise.resolve();
  openGate.started = false;
  render(<FoliateViewer {...props(75, 59)} />);
  await waitFor(() => expect(attrs.has('margin-left')).toBe(true));
  expect(attrs.get('margin-left')).toBe('16px');
  expect(attrs.get('margin-right')).toBe('16px');
});

it('keeps horizontal mode edge-to-edge when header is hidden (#5565)', async () => {
  attrs.clear();
  viewSettings.vertical = false;
  viewSettings.showHeader = false;
  openGate.pending = Promise.resolve();
  openGate.started = false;
  render(<FoliateViewer {...props(75, 59)} />);
  await waitFor(() => expect(attrs.has('margin-top')).toBe(true));
  expect(attrs.get('margin-top')).toBe('16px');
});

it('Voice build triggers zero attribute writes and zero chapter screen invalidations when toggling TTS', async () => {
  window.__READEST_VOICE_APP_LOCAL = true;
  attrs.clear();
  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  openGate.pending = Promise.resolve();
  openGate.started = false;
  viewSettings.vertical = false;
  viewSettings.showHeader = false;
  viewSettings.showFooter = false;
  viewSettings.ttsPlayerStyle = 'minimal';

  const clearSpy = vi.spyOn(chapterScreens, 'clearChapterScreens');
  const { rerender } = render(<FoliateViewer {...props(75, 59)} />);
  await waitFor(() => expect(attrs.has('margin-bottom')).toBe(true));
  const initialBottom = attrs.get('margin-bottom');
  expect(initialBottom).toBe('16px');

  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  clearSpy.mockClear();

  // Start TTS, flip audioTransport, update Voice ttsLocation/ttsVoice, then stop TTS.
  viewState.ttsEnabled = true;
  viewState.ttsAudioTransport = true;
  viewSettings['ttsLocation'] = 'epubcfi(/6/2!/4/2)';
  viewSettings['ttsVoice'] = 'local-voxcpm2:sweet';
  rerender(<FoliateViewer {...props(75, 59)} />);

  viewState.ttsEnabled = false;
  viewState.ttsAudioTransport = false;
  rerender(<FoliateViewer {...props(75, 59)} />);

  expect(attrs.get('margin-bottom')).toBe(initialBottom);
  expect(attrLog.setCalls).toEqual([]);
  expect(attrLog.removeCalls).toEqual([]);
  expect(clearSpy).not.toHaveBeenCalled();
});

it('non-Voice build still reserves margin-bottom for minimal TTS player when ttsEnabled toggles on', async () => {
  delete window.__READEST_VOICE_APP_LOCAL;
  attrs.clear();
  openGate.pending = Promise.resolve();
  openGate.started = false;
  viewSettings.vertical = false;
  viewSettings.showHeader = false;
  viewSettings.showFooter = false;
  viewSettings.ttsPlayerStyle = 'minimal';

  const { rerender } = render(<FoliateViewer {...props(75, 59)} />);
  await waitFor(() => expect(attrs.has('margin-bottom')).toBe(true));
  expect(attrs.get('margin-bottom')).toBe('16px');

  viewState.ttsEnabled = true;
  rerender(<FoliateViewer {...props(75, 59)} />);
  await waitFor(() => expect(attrs.get('margin-bottom')).toBe('88px'));
});

it('skips redundant setAttribute/removeAttribute writes when layout attributes are unchanged, even without getAttribute', async () => {
  rendererCaps.hasGetAttribute = false;
  attrs.clear();
  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  openGate.pending = Promise.resolve();
  openGate.started = false;
  viewSettings.vertical = false;
  viewSettings.showHeader = false;
  viewSettings.showFooter = false;

  const { rerender } = render(<FoliateViewer {...props(75, 59)} />);
  await waitFor(() => expect(attrs.has('margin-top')).toBe(true));
  expect(attrLog.setCalls.length).toBeGreaterThan(0);

  attrLog.setCalls = [];
  attrLog.removeCalls = [];

  // Trigger the margin effect with a dep that resolves to identical margin/gap values.
  viewSettings['showProgressInfo'] = true;
  rerender(<FoliateViewer {...props(75, 59)} />);

  expect(attrLog.setCalls).toEqual([]);
  expect(attrLog.removeCalls).toEqual([]);
});

it('synchronizes live updates to margins, gapPercent, columnGapPx, maxColumnCount, and maxInlineSize without redundant writes', async () => {
  window.__READEST_VOICE_APP_LOCAL = true;
  attrs.clear();
  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  openGate.pending = Promise.resolve();
  openGate.started = false;

  Object.assign(viewSettings, {
    vertical: false,
    showHeader: true,
    showFooter: true,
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
    maxColumnCount: 2,
    maxInlineSize: 640,
  });

  const initialProps = {
    bookKey: 'test-book',
    bookDoc: { metadata: {}, transformTarget: new EventTarget() },
    config: {},
    gridInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    contentInsets: { top: 52, right: 64, bottom: 52, left: 64 },
  } as unknown as ComponentProps<typeof FoliateViewer>;

  const { rerender } = render(<FoliateViewer {...initialProps} />);
  await waitFor(() => expect(attrs.get('margin-left')).toBe('64px'));
  expect(attrs.get('column-gap')).toBe('72px');
  expect(attrs.get('gap')).toBe('10%');
  expect(attrs.get('max-column-count')).toBe('2');
  expect(attrs.get('max-inline-size')).toBe('640px');

  attrLog.setCalls = [];
  attrLog.removeCalls = [];

  // Live update: change horizontal margins, gapPercent, columnGapPx, maxColumnCount, maxInlineSize.
  Object.assign(viewSettings, {
    marginLeftPx: 48,
    marginRightPx: 48,
    compactMarginLeftPx: 48,
    compactMarginRightPx: 48,
    gapPercent: 8,
    columnGapPx: 88,
    maxColumnCount: 1,
    maxInlineSize: 720,
  });
  rerender(
    <FoliateViewer
      {...({
        ...initialProps,
        contentInsets: { top: 52, right: 48, bottom: 52, left: 48 },
      } as unknown as ComponentProps<typeof FoliateViewer>)}
    />,
  );

  await waitFor(() => expect(attrs.get('margin-left')).toBe('48px'));
  expect(attrs.get('margin-right')).toBe('48px');
  expect(attrs.get('gap')).toBe('8%');
  expect(attrs.get('column-gap')).toBe('88px');
  expect(attrs.get('max-column-count')).toBe('1');
  expect(attrs.get('max-inline-size')).toBe('720px');
  // Top and bottom margins were unchanged (52px), so they must NOT be rewritten.
  expect(attrLog.setCalls.some(([name]) => name === 'margin-top')).toBe(false);
  expect(attrLog.setCalls.some(([name]) => name === 'margin-bottom')).toBe(false);

  // Clearing columnGapPx to 0 removes the column-gap attribute.
  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  viewSettings['columnGapPx'] = 0;
  rerender(
    <FoliateViewer
      {...({
        ...initialProps,
        contentInsets: { top: 52, right: 48, bottom: 52, left: 48 },
      } as unknown as ComponentProps<typeof FoliateViewer>)}
    />,
  );
  await waitFor(() => expect(attrs.has('column-gap')).toBe(false));
  expect(attrLog.removeCalls).toEqual(['column-gap']);
  expect(attrLog.setCalls).toEqual([]);

  // With header/footer hidden, compactMarginTopPx/BottomPx drive margin-top/bottom live.
  attrLog.setCalls = [];
  attrLog.removeCalls = [];
  viewSettings.showHeader = false;
  viewSettings.showFooter = false;
  viewSettings.compactMarginTopPx = 32;
  viewSettings.compactMarginBottomPx = 32;
  rerender(
    <FoliateViewer
      {...({
        ...initialProps,
        contentInsets: { top: 32, right: 48, bottom: 32, left: 48 },
      } as unknown as ComponentProps<typeof FoliateViewer>)}
    />,
  );
  await waitFor(() => expect(attrs.get('margin-top')).toBe('32px'));
  expect(attrs.get('margin-bottom')).toBe('32px');
});

it('reflows the same tablet book when only its reading pane shrinks and expands', async () => {
  window.__READEST_VOICE_APP_LOCAL = true;
  vi.stubGlobal('screen', { width: 1280, height: 800 });
  vi.stubGlobal('navigator', { userAgent: 'Android' });
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 800);
  let width = 1280;
  let resize: (() => void) | undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: HTMLElement) {
        if (el.localName !== 'foliate-view') return;
        Object.defineProperty(el, 'clientWidth', { get: () => width });
        Object.defineProperty(el, 'clientHeight', { value: 800 });
        resize = () =>
          this.callback([{ contentRect: { width, height: 800 } } as ResizeObserverEntry], this);
      }
      disconnect() {}
      unobserve() {}
    },
  );
  attrs.clear();
  openGate.pending = Promise.resolve();
  Object.assign(viewSettings, { maxColumnCount: 1, maxInlineSize: 640 });
  const { container } = render(<FoliateViewer {...props(0)} />);
  await waitFor(() => expect(resize).toBeDefined());
  const original = container.querySelector('foliate-view');
  await waitFor(() => expect(attrs.get('max-column-count')).toBe('2'));
  width = 600;
  resize!();
  await waitFor(() => expect(attrs.get('max-column-count')).toBe('1'));
  width = 1080;
  resize!();
  await waitFor(() => expect(attrs.get('max-column-count')).toBe('2'));
  expect(attrs.get('max-inline-size')).toBe('540px');
  expect(container.querySelector('foliate-view')).toBe(original);
});
