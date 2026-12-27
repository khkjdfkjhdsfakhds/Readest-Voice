// @vitest-environment happy-dom
import { bookDataStoreHooks } from '@/__tests__/helpers/book-data-store-mock';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { TTSVoicesGroup } from '@/services/tts/types';

const tablet = vi.hoisted(() => ({ enabled: false }));
vi.mock('@/utils/voiceTablet', () => ({ isVoiceAndroidTablet: () => tablet.enabled }));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? Object.entries(opts).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), key) : key,
}));

vi.mock('@/hooks/useResponsiveSize', () => ({
  useResponsiveSize: (size: number) => size,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    appService: { isMobile: false, hasSafeAreaInset: false },
  }),
}));

let viewSettingsOverride: Record<string, unknown> = {};
const readerState = {
  hoveredBookKey: '',
  bottomBarTab: '',
  paragraphBar: null as { bookKey: string; height: number } | null,
  setHoveredBookKey: vi.fn(),
  getViewSettings: () => ({
    ...DEFAULT_VIEW_CONFIG,
    ...DEFAULT_BOOK_LAYOUT,
    ...DEFAULT_TTS_CONFIG,
    ...viewSettingsOverride,
  }),
};
vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => readerState,
}));

vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => ({ sectionLabel: '第三章 风起云涌' }),
}));

const getBookData = vi.fn();
vi.mock('@/store/bookDataStore', () => ({
  ...bookDataStoreHooks(() => ({ getBookData })),
}));

import TTSMiniPlayer from '@/app/reader/components/tts/TTSMiniPlayer';
import { DEFAULT_BOOK_LAYOUT, DEFAULT_TTS_CONFIG, DEFAULT_VIEW_CONFIG } from '@/services/constants';

const LONG_CN_VOICE_NAME = '超长中文自定义高表现力清甜少女旁白测试音色名称示例';

const VOICE_GROUPS: TTSVoicesGroup[] = [
  {
    id: 'custom-tts:local-voxcpm2',
    name: '本机离线 · VoxCPM2 48kHz',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'local-voxcpm2:voxcpm2_girl_sweet',
        name: '清甜少女音',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
      {
        id: 'local-voxcpm2:long_cn_voice',
        name: LONG_CN_VOICE_NAME,
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
  {
    id: 'custom-tts:local-qwen3',
    name: '本机离线 · 千问 Qwen3-TTS',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'local-qwen3:Serena',
        name: '苏婉 · 温柔女声 (Serena)',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
  {
    id: 'edge-tts',
    name: 'Edge TTS',
    engine: 'edge-tts',
    voices: [
      {
        id: 'zh-CN-XiaoxiaoNeural',
        name: '晓晓',
        lang: 'zh-CN',
        gender: 'female',
      },
    ],
  },
];

const gridInsets = { top: 0, right: 0, bottom: 0, left: 0 };

const makeProps = (overrides: Record<string, unknown> = {}) => ({
  bookKey: 'b1',
  isPlaying: true,
  buffering: false,
  isEink: false,
  visible: true,
  hasTimeline: true,
  audioTransport: false,
  timeoutTimestamp: 0,
  chapterRemainingSec: null as number | null,
  gridInsets,
  onTogglePlay: vi.fn(),
  onBackward: vi.fn(),
  onForward: vi.fn(),
  onSeekRelative: vi.fn(),
  onStop: vi.fn(),
  onExpand: vi.fn(),
  onOpenVoices: vi.fn(),
  voiceGroups: VOICE_GROUPS,
  selectedVoice: 'local-voxcpm2:voxcpm2_girl_sweet' as string | null,
  pendingVoice: null as string | null,
  audibleVoice: 'local-voxcpm2:voxcpm2_girl_sweet' as string | null,
  onGetPlaybackInfo: vi
    .fn()
    .mockReturnValue({ position: 10, duration: 100, measuredFraction: 0.4 }),
  ...overrides,
});

describe('TTSMiniPlayer one-click voice switcher pill', () => {
  const prevInnerWidth = window.innerWidth;
  const prevInnerHeight = window.innerHeight;
  let resizeCallback: ResizeObserverCallback | undefined;

  beforeEach(() => {
    resizeCallback = undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    delete window.__READEST_VOICE_APP_LOCAL;
    viewSettingsOverride = { ttsPlayerStyle: 'minimal' };
    readerState.hoveredBookKey = '';
    readerState.bottomBarTab = '';
    readerState.paragraphBar = null;
    getBookData.mockReturnValue({ book: { title: '雪中悍刀行', coverImageUrl: null } });
  });

  afterEach(() => {
    tablet.enabled = false;
    delete window.__READEST_VOICE_APP_LOCAL;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: prevInnerWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: prevInnerHeight,
    });
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('collapsed tablet controls stay at the page edge and can reopen playback', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    tablet.enabled = true;
    viewSettingsOverride = { compactMarginRightPx: 18, compactMarginBottomPx: 16 };
    const onRevealMiniPlayer = vi.fn();
    render(
      <TTSMiniPlayer
        {...makeProps({
          visible: false,
          onRevealMiniPlayer,
          gridInsets: { ...gridInsets, bottom: 32 },
        })}
      />,
    );
    const button = screen.getByRole('button', { name: 'Show Read Aloud controls' });
    const style = getComputedStyle(button);
    expect(parseFloat(style.bottom)).toBeGreaterThanOrEqual(44);
    expect(parseFloat(style.right)).toBe(0);
    expect(parseFloat(style.width)).toBeGreaterThanOrEqual(44);
    expect(parseFloat(style.height)).toBeGreaterThanOrEqual(44);
    expect(style.backgroundColor).toMatch(/transparent|rgba\(0, 0, 0, 0\)/);
    // The outer edge can be just a quarter of the 18px gutter in a spread.
    const grip = button.querySelector('[aria-hidden="true"]')!;
    expect(parseFloat(getComputedStyle(grip).width)).toBeLessThanOrEqual(4);
    fireEvent.click(button);
    expect(onRevealMiniPlayer).toHaveBeenCalledOnce();
  });

  test('standard build keeps upstream minimal and full layouts completely free of the Voice pill', () => {
    const { rerender } = render(<TTSMiniPlayer {...makeProps()} />);
    expect(screen.queryByTestId('tts-mini-voice-bar')).toBeNull();
    expect(screen.queryByTestId('tts-mini-voice-pill')).toBeNull();

    viewSettingsOverride = { ttsPlayerStyle: 'full' };
    rerender(<TTSMiniPlayer {...makeProps()} />);
    expect(screen.queryByTestId('tts-mini-voice-pill')).toBeNull();
  });

  test('Voice build minimal player renders two-tier layout with audible voice display name and tooltip', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const props = makeProps({
      audibleVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      selectedVoice: 'local-qwen3:Serena',
      pendingVoice: null,
    });
    render(<TTSMiniPlayer {...props} />);

    const bar = screen.getByTestId('tts-mini-voice-bar');
    const pill = screen.getByTestId('tts-mini-voice-pill');
    expect(bar.className).toContain('h-7');
    expect(pill.getAttribute('data-voice-state')).toBe('audible');
    expect(pill.getAttribute('aria-busy')).toBe('false');
    // Steady playing MUST prefer audibleVoice over selectedVoice.
    expect(pill.textContent).toContain('清甜少女音');
    expect(pill.textContent).not.toContain('Serena');
    expect(pill.getAttribute('title')).toBe('清甜少女音');

    // Top bar sits cleanly ABOVE the untouched symmetric 56px transport row.
    const transportRow = screen.getByLabelText('Pause').parentElement!;
    expect(bar.nextElementSibling).toBe(transportRow);
    expect(transportRow.className).toContain('h-14');
    expect(transportRow.children).toHaveLength(7);
    expect(transportRow.children[3]).toBe(screen.getByLabelText('Pause'));

    // Clicking the voice pill triggers onOpenVoices directly (not onExpand).
    fireEvent.click(pill);
    expect(props.onOpenVoices).toHaveBeenCalledOnce();
    expect(props.onExpand).not.toHaveBeenCalled();
  });

  test('Voice build shows switching/loading indicator naming target pendingVoice', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    render(
      <TTSMiniPlayer
        {...makeProps({
          audibleVoice: null,
          selectedVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
          pendingVoice: 'local-qwen3:Serena',
        })}
      />,
    );

    const pill = screen.getByTestId('tts-mini-voice-pill');
    expect(pill.getAttribute('data-voice-state')).toBe('switching');
    expect(pill.getAttribute('aria-busy')).toBe('true');
    expect(within(pill).getByTestId('tts-mini-voice-spinner')).toBeTruthy();
    expect(pill.textContent).toContain('苏婉 · 温柔女声 (Serena)');
    expect(pill.getAttribute('title')).toContain('苏婉 · 温柔女声 (Serena)');
  });

  test('Voice build paused state shows selectedVoice and falls back cleanly to raw voice ID when catalog is empty', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { rerender } = render(
      <TTSMiniPlayer
        {...makeProps({
          isPlaying: false,
          audibleVoice: null,
          pendingVoice: null,
          selectedVoice: 'local-qwen3:Serena',
        })}
      />,
    );

    let pill = screen.getByTestId('tts-mini-voice-pill');
    expect(pill.className).toContain('eink-bordered');
    expect(pill.getAttribute('data-voice-state')).toBe('selected');
    expect(pill.textContent).toContain('苏婉 · 温柔女声 (Serena)');
    expect(pill.getAttribute('title')).toBe('苏婉 · 温柔女声 (Serena)');

    // Offline / unloaded voice catalog falls back to raw voice ID cleanly.
    rerender(
      <TTSMiniPlayer
        {...makeProps({
          isPlaying: false,
          audibleVoice: null,
          pendingVoice: null,
          selectedVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
          voiceGroups: [],
        })}
      />,
    );
    pill = screen.getByTestId('tts-mini-voice-pill');
    expect(pill.textContent).toContain('local-voxcpm2:voxcpm2_girl_sweet');
    expect(pill.getAttribute('title')).toBe('local-voxcpm2:voxcpm2_girl_sweet');

    // No voice selected yet displays a clean fallback label.
    rerender(
      <TTSMiniPlayer
        {...makeProps({
          isPlaying: false,
          audibleVoice: null,
          pendingVoice: null,
          selectedVoice: null,
          voiceGroups: [],
        })}
      />,
    );
    pill = screen.getByTestId('tts-mini-voice-pill');
    expect(pill.getAttribute('data-voice-state')).toBe('empty');
    expect(pill.textContent).toContain('Select Voice');
  });

  test.each([
    320, 360, 448,
  ])('minimal two-tier layout at %dpx handles long Chinese voice name, switching, sleep timer, highlight, and paragraph mode without breaking transport symmetry', (widthPx) => {
    vi.useFakeTimers();
    window.__READEST_VOICE_APP_LOCAL = true;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: widthPx,
    });
    viewSettingsOverride = {
      ttsPlayerStyle: 'minimal',
      paragraphMode: { enabled: true },
    };
    readerState.paragraphBar = { bookKey: 'b1', height: 64 };

    const onHighlight = vi.fn();
    const props = makeProps({
      audibleVoice: null,
      selectedVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      pendingVoice: 'local-voxcpm2:long_cn_voice',
      timeoutTimestamp: Date.now() + 90_000,
      onHighlight,
    });

    render(
      <div style={{ width: `${widthPx}px` }}>
        <TTSMiniPlayer {...props} />
      </div>,
    );

    // Paragraph mode keeps fixed positioning and rises above the paragraph bar.
    const card = screen.getByRole('status');
    expect(card.className).toContain('fixed');
    expect(card.style.bottom).toBe('72px');

    // Voice bar & pill constrain width and truncate single-line while preserving full title tooltip.
    const bar = screen.getByTestId('tts-mini-voice-bar');
    const pill = screen.getByTestId('tts-mini-voice-pill');
    expect(bar.className).toContain('min-w-0');
    expect(bar.className).toContain('w-full');
    expect(pill.className).toContain('max-w-full');
    expect(pill.className).toContain('min-w-0');
    const labelSpan = pill.querySelector('span');
    expect(labelSpan?.className).toContain('truncate');
    expect(labelSpan?.className).toContain('min-w-0');
    expect(pill.getAttribute('title')).toContain(LONG_CN_VOICE_NAME);

    // Transport row remains strictly 7 mirrored slots with Play/Pause dead center (index 3).
    // In Voice builds, slot 0 opens the Voice Control Dashboard instead of accidentally
    // creating yellow book highlights.
    const play = screen.getByLabelText('Pause');
    const row = play.parentElement!;
    expect(row.className).toContain('justify-between');
    expect(row.children).toHaveLength(7);
    expect(row.children[0]).toBe(screen.getByLabelText('Playback settings'));
    expect(row.children[0]!.className).toContain('w-14');
    expect(row.children[3]).toBe(play);
    expect(row.children[6]).toBe(screen.getByLabelText('Open Read Aloud player'));
    expect(row.children[6]!.className).toContain('min-w-14');

    // Sleep timer stays stacked inside the right slot, never encroaching on transport buttons.
    const timer = screen.getByText(/^1:(2\d|30)$/);
    expect(timer.parentElement).toBe(row.children[6]);

    // All 5 transport buttons preserve >= 32px hit targets.
    for (const idx of [1, 2, 3, 4, 5]) {
      const btn = row.children[idx] as HTMLElement;
      expect(parseInt(btn.style.width, 10)).toBeGreaterThanOrEqual(32);
    }

    // Slot 0 dashboard button opens the Voice Control Dashboard without creating a highlight.
    fireEvent.click(screen.getByLabelText('Playback settings'));
    expect(props.onExpand).toHaveBeenCalledOnce();
    expect(onHighlight).not.toHaveBeenCalled();
    expect(props.onOpenVoices).not.toHaveBeenCalled();
    // Top bar also surfaces quick speed pill & stop button.
    expect(screen.getByTestId('tts-mini-speed-pill')).toBeTruthy();
    expect(screen.getByTestId('tts-mini-stop-btn')).toBeTruthy();
  });

  test.each([
    320, 360, 448,
  ])('full style at %dpx reuses its info area with a 1-click non-nested voice pill without overflowing', (widthPx) => {
    vi.useFakeTimers();
    window.__READEST_VOICE_APP_LOCAL = true;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: widthPx,
    });
    viewSettingsOverride = { ttsPlayerStyle: 'full' };

    const props = makeProps({
      audibleVoice: 'local-voxcpm2:long_cn_voice',
      selectedVoice: 'local-voxcpm2:long_cn_voice',
      pendingVoice: null,
      timeoutTimestamp: Date.now() + 90_000,
    });

    render(
      <div style={{ width: `${widthPx}px` }}>
        <TTSMiniPlayer {...props} />
      </div>,
    );

    const expandRegion = screen.getByLabelText('Open Read Aloud player');
    const pill = screen.getByTestId('tts-mini-voice-pill');

    // Voice pill must NOT be nested inside the expand role="button".
    expect(expandRegion.contains(pill)).toBe(false);
    expect(pill.contains(expandRegion)).toBe(false);

    // Single-line truncation and tooltip preserve the full Chinese name cleanly.
    expect(pill.className).toContain('max-w-full');
    expect(pill.className).toContain('min-w-0');
    expect(pill.querySelector('span')?.className).toContain('truncate');
    expect(pill.getAttribute('title')).toBe(LONG_CN_VOICE_NAME);
    expect(pill.textContent).toContain(LONG_CN_VOICE_NAME);

    // Existing title + chapter/time info stays intact.
    expect(screen.getByText('雪中悍刀行')).toBeTruthy();
    expect(screen.getByText('第三章 风起云涌 · 0:10 · -1:30')).toBeTruthy();

    // Clicking voice pill calls onOpenVoices ONLY; clicking info calls onExpand ONLY.
    fireEvent.click(pill);
    expect(props.onOpenVoices).toHaveBeenCalledOnce();
    expect(props.onExpand).not.toHaveBeenCalled();

    fireEvent.click(expandRegion);
    expect(props.onExpand).toHaveBeenCalledOnce();
    expect(props.onOpenVoices).toHaveBeenCalledOnce();
  });

  test('paired audiobooks hide the voice switcher pill in both minimal and full styles', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { rerender } = render(<TTSMiniPlayer {...makeProps({ audioTransport: true })} />);
    expect(screen.queryByTestId('tts-mini-voice-pill')).toBeNull();

    viewSettingsOverride = { ttsPlayerStyle: 'full' };
    rerender(<TTSMiniPlayer {...makeProps({ audioTransport: true })} />);
    expect(screen.queryByTestId('tts-mini-voice-pill')).toBeNull();
  });

  test('Voice build uses frosted-glass styling and sm:max-w-[400px] while standard build preserves upstream card styling', () => {
    const { rerender } = render(<TTSMiniPlayer {...makeProps()} />);
    let status = screen.getByRole('status');
    let card = status.firstElementChild as HTMLElement;
    expect(status.className).toContain('sm:max-w-md');
    expect(card.className).toContain('not-eink:bg-base-300');

    window.__READEST_VOICE_APP_LOCAL = true;
    rerender(<TTSMiniPlayer {...makeProps()} />);
    status = screen.getByRole('status');
    card = status.firstElementChild as HTMLElement;
    expect(status.className).toContain('sm:max-w-[400px]');
    expect(status.className).not.toContain('sm:max-w-md');
    expect(card.className).toContain('not-eink:bg-base-100/95');
    expect(card.className).toContain('not-eink:backdrop-blur-md');
    expect(card.className).toContain('shadow-xl');
  });

  test('Voice build stacks dynamically above taller 2-row dock and hides cleanly while a dock popover is open', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    readerState.hoveredBookKey = 'b1';
    readerState.bottomBarTab = '';

    const cell = document.createElement('div');
    cell.id = 'gridcell-b1';
    const footer = document.createElement('div');
    footer.className = 'footer-bar';
    cell.appendChild(footer);
    document.body.appendChild(cell);

    let dockHeight = 112;
    cell.getBoundingClientRect = () => ({ bottom: 800, top: 0, height: 800 }) as DOMRect;
    footer.getBoundingClientRect = () =>
      ({ top: 800 - dockHeight, bottom: 800, height: dockHeight }) as DOMRect;

    try {
      const { rerender } = render(<TTSMiniPlayer {...makeProps({ visible: true })} />);
      let status = screen.getByRole('status');
      // 112px tall Voice dock + 8px gap = 120px bottom offset, and remains visible.
      expect(status.style.bottom).toBe('120px');
      expect(status.className).toContain('opacity-100');
      expect(status.className).toContain('pointer-events-auto');

      // Dock height change observed via ResizeObserver updates offset dynamically.
      dockHeight = 128;
      act(() => resizeCallback?.([], {} as ResizeObserver));
      expect(screen.getByRole('status').style.bottom).toBe('136px');

      // Opening a dock popover hides mini player cleanly so they never collide.
      readerState.bottomBarTab = 'font';
      rerender(<TTSMiniPlayer {...makeProps({ visible: true })} />);
      status = screen.getByRole('status');
      expect(status.className).toContain('opacity-0');
      expect(status.className).toContain('pointer-events-none');
      expect(status.className).not.toContain('opacity-100');
    } finally {
      cell.remove();
    }
  });

  test('seats resting minimal player at 10px on Voice desktop while keeping marginBottomPx on mobile and standard builds', () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1440,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 900,
    });
    viewSettingsOverride = { ttsPlayerStyle: 'minimal', marginBottomPx: 52 };

    // Standard build desktop keeps marginBottomPx (52px)
    const { rerender } = render(<TTSMiniPlayer {...makeProps()} />);
    expect(screen.getByRole('status').style.bottom).toBe('52px');

    // Voice desktop rests cleanly at 10px
    window.__READEST_VOICE_APP_LOCAL = true;
    rerender(<TTSMiniPlayer {...makeProps()} />);
    expect(screen.getByRole('status').style.bottom).toBe('10px');

    // Voice mobile preserves marginBottomPx (52px)
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: 844,
    });
    rerender(<TTSMiniPlayer {...makeProps()} />);
    expect(screen.getByRole('status').style.bottom).toBe('52px');
  });

  test('P3-2: marks hidden Voice mini-player inert when a dock popover hides it', () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    readerState.hoveredBookKey = 'b1';
    readerState.bottomBarTab = '';

    const { rerender } = render(<TTSMiniPlayer {...makeProps({ visible: true })} />);
    const status = screen.getByRole('status') as HTMLElement;
    expect(status.inert).toBe(false);

    readerState.bottomBarTab = 'font';
    rerender(<TTSMiniPlayer {...makeProps({ visible: true })} />);
    expect(status.inert).toBe(true);
  });

  test('renders collapse chevron and bottom-right corner pill only in Voice builds when collapsed', () => {
    const onCollapse = vi.fn();
    const onRevealMiniPlayer = vi.fn();
    const onInteraction = vi.fn();

    // Standard non-Voice builds never show the collapse button or corner pill even when hidden.
    const { rerender } = render(
      <TTSMiniPlayer
        {...makeProps({
          visible: false,
          onCollapse,
          onRevealMiniPlayer,
          onInteraction,
        })}
      />,
    );
    expect(screen.queryByTestId('tts-mini-collapse-btn')).toBeNull();
    expect(screen.queryByTestId('tts-mini-collapsed-pill')).toBeNull();

    // Voice build visible card exposes collapse chevron without firing onInteraction.
    window.__READEST_VOICE_APP_LOCAL = true;
    rerender(
      <TTSMiniPlayer
        {...makeProps({
          visible: true,
          isPlaying: true,
          onCollapse,
          onRevealMiniPlayer,
          onInteraction,
        })}
      />,
    );
    expect(screen.queryByTestId('tts-mini-collapsed-pill')).toBeNull();
    const collapseBtn = screen.getByTestId('tts-mini-collapse-btn');
    fireEvent.pointerDown(collapseBtn);
    fireEvent.click(collapseBtn);
    expect(onCollapse).toHaveBeenCalledOnce();
    expect(onInteraction).not.toHaveBeenCalled();

    // When visible=false in Voice build, renders compact corner pill that reveals the bar.
    rerender(
      <TTSMiniPlayer
        {...makeProps({
          visible: false,
          isPlaying: true,
          onCollapse,
          onRevealMiniPlayer,
          onInteraction,
        })}
      />,
    );
    const pill = screen.getByTestId('tts-mini-collapsed-pill');
    expect(pill.getAttribute('data-playing')).toBe('true');
    fireEvent.click(pill);
    expect(onRevealMiniPlayer).toHaveBeenCalledOnce();

    // Hides corner pill cleanly while a dock popover is open.
    readerState.hoveredBookKey = 'b1';
    readerState.bottomBarTab = 'font';
    rerender(
      <TTSMiniPlayer
        {...makeProps({
          visible: true,
          onCollapse,
          onRevealMiniPlayer,
          onInteraction,
        })}
      />,
    );
    expect(screen.queryByTestId('tts-mini-collapsed-pill')).toBeNull();
  });
});
