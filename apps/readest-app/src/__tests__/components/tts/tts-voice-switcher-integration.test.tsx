// @vitest-environment happy-dom
import { bookDataStoreHooks } from '@/__tests__/helpers/book-data-store-mock';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TTSVoicesGroup } from '@/services/tts/types';

const mockState = vi.hoisted(() => ({
  viewSettings: {} as Record<string, unknown>,
  ttsState: {} as Record<string, unknown>,
  setViewSettings: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? Object.entries(opts).reduce((s, [k, v]) => s.replace(`{{${k}}}`, String(v)), key) : key,
}));

vi.mock('@/hooks/useResponsiveSize', () => ({
  useResponsiveSize: (size: number) => size,
  useDefaultIconSize: () => 24,
}));

vi.mock('@/components/Dialog', () => ({
  default: ({
    isOpen,
    header,
    children,
  }: {
    isOpen: boolean;
    header?: React.ReactNode;
    children: React.ReactNode;
  }) =>
    isOpen ? (
      <div role='dialog'>
        {header}
        {children}
      </div>
    ) : null,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    envConfig: {},
    appService: { isMobile: false, hasSafeAreaInset: false },
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, token: 'tok' }),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('@/hooks/useQuotaStats', () => ({
  useQuotaStats: () => ({ userProfilePlan: 'pro', customizationPurchased: false }),
}));

vi.mock('@/store/themeStore', () => ({
  useThemeStore: (sel?: (s: Record<string, unknown>) => unknown) => {
    const store = {
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      isIPhoneDuo: false,
      navigationBarInsets: null,
    };
    return sel ? sel(store) : store;
  },
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: (sel?: (s: Record<string, unknown>) => unknown) => {
    const store = {
      viewStates: {},
      hoveredBookKey: '',
      bottomBarTab: '',
      paragraphBar: null,
      setHoveredBookKey: vi.fn(),
      getViewSettings: () => mockState.viewSettings,
      setViewSettings: mockState.setViewSettings,
    };
    return sel ? sel(store) : store;
  },
}));

vi.mock('@/store/settingsStore', () => {
  const state = {
    settings: { globalViewSettings: { ttsRate: 1.0 } },
    setSettings: vi.fn(),
    saveSettings: vi.fn(),
  };
  return {
    useSettingsStore: Object.assign(
      (sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state),
      { getState: () => state },
    ),
  };
});

vi.mock('@/store/bookDataStore', () => ({
  ...bookDataStoreHooks(() => ({
    getBookData: () => ({ book: { title: '将夜', coverImageUrl: null } }),
  })),
}));

vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => ({ index: 0, sectionLabel: '第一章 渭城' }),
  getBookProgress: () => null,
}));

vi.mock('@/helpers/settings', () => ({
  saveViewSettings: vi.fn(),
  saveSysSettings: vi.fn(),
}));

vi.mock('@/app/reader/hooks/useTTSControl', () => ({
  useTTSControl: () => mockState.ttsState,
}));

vi.mock('@/app/reader/hooks/useTTSDownloads', () => ({
  useTTSDownloads: () => ({
    supported: false,
    chapters: [],
    statuses: new Map(),
    cacheBytes: 0,
    clearing: false,
    items: [],
    itemFor: () => undefined,
    downloadChapter: vi.fn(),
    downloadAll: vi.fn(),
    cancelChapter: vi.fn(),
    cancelAll: vi.fn(),
    clearDownloads: vi.fn(),
    statusOf: () => 'none',
    refresh: vi.fn(),
  }),
}));

vi.mock('@/app/reader/components/tts/useSpeakerSearch', () => ({
  useSpeakerSearch: () => undefined,
}));

vi.mock('@/services/tts/voicePreview', () => ({
  canPreviewEngine: () => true,
  primeVoicePreview: vi.fn(),
  suspendReadingForPreview: vi.fn().mockResolvedValue(false),
  playVoicePreview: vi.fn().mockResolvedValue(undefined),
  READEST_TTS_ENGINE: 'readest-tts',
}));

vi.mock('@/utils/misc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/misc')>()),
  getLocale: () => 'zh-CN',
}));

import TTSControl from '@/app/reader/components/tts/TTSControl';
import { DEFAULT_BOOK_LAYOUT, DEFAULT_TTS_CONFIG, DEFAULT_VIEW_CONFIG } from '@/services/constants';
import { notifyCustomTTSVoicesRefreshed } from '@/services/tts/localVoicePrivacy';

const INITIAL_GROUPS: TTSVoicesGroup[] = [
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
        name: '苏婉 (Serena)',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
];

const gridInsets = { top: 0, right: 0, bottom: 0, left: 0 };

describe('TTSControl 1-click voice switcher integration', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        disconnect = vi.fn();
      },
    );
    window.__READEST_VOICE_APP_LOCAL = true;
    localStorage.clear();
    mockState.viewSettings = {
      ...DEFAULT_VIEW_CONFIG,
      ...DEFAULT_BOOK_LAYOUT,
      ...DEFAULT_TTS_CONFIG,
      ttsPlayerStyle: 'minimal',
      ttsRate: 1.0,
    };
    mockState.setViewSettings.mockClear();
    Object.assign(mockState.ttsState, {
      isPlaying: true,
      isPaused: false,
      buffering: false,
      ttsLang: 'zh-CN',
      ttsClientsInited: true,
      showIndicator: true,
      showBackToCurrentTTSLocation: false,
      isTTSActive: true,
      ttsSectionIndex: 0,
      getController: () => null,
      timeoutOption: 0,
      timeoutTimestamp: 0,
      chapterRemainingSec: 120,
      handleTogglePlay: vi.fn(),
      handleBackward: vi.fn(),
      handleForward: vi.fn(),
      handleSetRate: vi.fn(),
      handleGetVoices: vi.fn().mockResolvedValue(INITIAL_GROUPS),
      handleRefreshVoices: vi.fn().mockResolvedValue(INITIAL_GROUPS),
      handleSetVoice: vi.fn(),
      handleGetVoiceId: vi.fn().mockReturnValue('local-voxcpm2:voxcpm2_girl_sweet'),
      voiceId: 'local-voxcpm2:voxcpm2_girl_sweet',
      selectedVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      pendingVoice: null,
      audibleVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      handleSelectTimeout: vi.fn(),
      handleBackToCurrentTTSLocation: vi.fn(),
      handleSeekTo: vi.fn(),
      handleSeekRelative: vi.fn(),
      handleSeekPreview: vi.fn(),
      handleGetPlaybackInfo: vi
        .fn()
        .mockReturnValue({ position: 10, duration: 100, measuredFraction: 0.4 }),
      handleSupportsPlaybackInfo: vi.fn().mockReturnValue(true),
      audioTransport: false,
      stepsByPage: false,
      supportsLyrics: false,
      supportsNarrationTimeSkip: false,
      loopState: 'off',
      handleToggleLoop: vi.fn(),
      handleGetLyricLoopRange: vi.fn().mockReturnValue(null),
      handleGetLyrics: vi.fn().mockResolvedValue(null),
      handleGetLyricActiveIndex: vi.fn().mockReturnValue(-1),
      handleGetLyricPage: vi.fn().mockResolvedValue(null),
      handlePlayFromLyric: vi.fn(),
      refreshTtsLang: vi.fn(),
      ttsError: null,
      handleRetry: vi.fn(),
    });
  });

  afterEach(() => {
    delete window.__READEST_VOICE_APP_LOCAL;
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  test('displays resolved Chinese audible/pending/selected voice states on minimal mini-player', async () => {
    const { rerender } = render(<TTSControl bookKey='b1' gridInsets={gridInsets} />);

    await waitFor(() => {
      expect(screen.getByTestId('tts-mini-voice-pill').textContent).toContain('清甜少女音');
    });
    expect(screen.getByTestId('tts-mini-voice-pill').getAttribute('data-voice-state')).toBe(
      'audible',
    );

    // Switching -> displays pendingVoice target with spinner.
    mockState.ttsState['pendingVoice'] = 'local-qwen3:Serena';
    mockState.ttsState['audibleVoice'] = null;
    rerender(<TTSControl bookKey='b1' gridInsets={gridInsets} />);
    expect(screen.getByTestId('tts-mini-voice-pill').getAttribute('data-voice-state')).toBe(
      'switching',
    );
    expect(screen.getByTestId('tts-mini-voice-pill').textContent).toContain('苏婉 (Serena)');

    // Paused -> displays selectedVoice.
    mockState.ttsState['pendingVoice'] = null;
    mockState.ttsState['audibleVoice'] = null;
    mockState.ttsState['selectedVoice'] = 'local-qwen3:Serena';
    mockState.ttsState['isPlaying'] = false;
    rerender(<TTSControl bookKey='b1' gridInsets={gridInsets} />);
    expect(screen.getByTestId('tts-mini-voice-pill').getAttribute('data-voice-state')).toBe(
      'selected',
    );
    expect(screen.getByTestId('tts-mini-voice-pill').textContent).toContain('苏婉 (Serena)');
  });

  test.each([
    'minimal',
    'full',
  ] as const)('clicking %s mini-player voice pill opens Voices secondary view directly and navigates cleanly to Controls view via Back', async (playerStyle) => {
    mockState.viewSettings = {
      ...DEFAULT_VIEW_CONFIG,
      ...DEFAULT_BOOK_LAYOUT,
      ...DEFAULT_TTS_CONFIG,
      ttsPlayerStyle: playerStyle,
      ttsRate: 1.0,
    };
    render(<TTSControl bookKey='b1' gridInsets={gridInsets} />);

    await waitFor(() => {
      expect(screen.getByTestId('tts-mini-voice-pill').textContent).toContain('清甜少女音');
    });

    // 1-click on voice pill opens directly into dedicated Voices secondary view.
    fireEvent.click(screen.getByTestId('tts-mini-voice-pill'));
    expect(screen.getByTestId('voice-control-dashboard')).toBeTruthy();
    expect(screen.getByTestId('dashboard-voices-back-btn')).toBeTruthy();
    expect(screen.getByLabelText('Filter voices')).toBeTruthy();
    expect(screen.getByTestId('dashboard-voices-footer')).toBeTruthy();
    expect(screen.queryByTestId('dashboard-speed-slider')).toBeNull();

    // Selecting a voice calls handleSetVoice and keeps dashboard open for continued auditioning.
    fireEvent.click(await screen.findByText('苏婉 (Serena)'));
    expect(mockState.ttsState['handleSetVoice']).toHaveBeenCalledWith(
      'local-qwen3:Serena',
      'zh-CN',
      false,
    );
    expect(screen.getByTestId('voice-control-dashboard')).toBeTruthy();

    // Back returns to Controls view with speed & volume sliders.
    fireEvent.click(screen.getByTestId('dashboard-voices-back-btn'));
    expect(screen.getByTestId('dashboard-speed-slider')).toBeTruthy();
    expect(screen.getByTestId('dashboard-volume-slider')).toBeTruthy();
    expect(screen.getByTestId('dashboard-open-voices-btn')).toBeTruthy();

    // Closing dashboard returns smoothly to the mini-player.
    fireEvent.click(screen.getByLabelText('Close'));
    await waitFor(() => expect(screen.queryByTestId('voice-control-dashboard')).toBeNull());
    expect(screen.getByTestId('tts-mini-voice-pill')).toBeTruthy();

    // Reopening from Playback settings / expand opens Controls view first.
    fireEvent.click(
      screen.getByLabelText(
        playerStyle === 'minimal' ? 'Playback settings' : 'Open Read Aloud player',
      ),
    );
    expect(screen.getByTestId('dashboard-open-voices-btn')).toBeTruthy();
    expect(screen.queryByTestId('dashboard-voices-back-btn')).toBeNull();
  });

  test('external voice catalog refresh updates the mini-player pill voice display name', async () => {
    const updatedGroups: TTSVoicesGroup[] = [
      {
        id: 'custom-tts:local-voxcpm2',
        name: '本机离线 · VoxCPM2 48kHz',
        literalName: true,
        engine: 'custom-tts',
        voices: [
          {
            id: 'local-voxcpm2:custom_new',
            name: '新上线国风女声',
            lang: 'zh-CN',
            literalName: true,
            gender: 'female',
          },
        ],
      },
    ];
    mockState.ttsState['audibleVoice'] = 'local-voxcpm2:custom_new';
    mockState.ttsState['selectedVoice'] = 'local-voxcpm2:custom_new';
    mockState.ttsState['handleGetVoices'] = vi
      .fn()
      .mockResolvedValueOnce(INITIAL_GROUPS)
      .mockResolvedValueOnce(updatedGroups);

    render(<TTSControl bookKey='b1' gridInsets={gridInsets} />);

    // Initially unknown in catalog -> clean raw voice ID fallback.
    await waitFor(() => {
      expect(screen.getByTestId('tts-mini-voice-pill').textContent).toContain(
        'local-voxcpm2:custom_new',
      );
    });

    // After refresh notification, mini-player picks up the human-readable Chinese label.
    act(() => {
      notifyCustomTTSVoicesRefreshed();
    });
    await waitFor(() => {
      expect(screen.getByTestId('tts-mini-voice-pill').textContent).toContain('新上线国风女声');
    });
  });

  test('P1-03: clicking a voice in TTSPlayerSheet does NOT eagerly mutate vs.ttsVoice or vs.ttsUseNarration before tts-voice-committed', async () => {
    const groupsWithNarration: TTSVoicesGroup[] = [
      {
        id: 'media-overlay',
        name: 'Narrator',
        engine: 'media-overlay',
        voices: [
          {
            id: 'media-overlay',
            name: 'Book Narrator',
            lang: 'zh-CN',
          },
        ],
      },
      ...INITIAL_GROUPS,
    ];
    mockState.ttsState['handleGetVoices'] = vi.fn().mockResolvedValue(groupsWithNarration);
    mockState.viewSettings = {
      ...DEFAULT_VIEW_CONFIG,
      ...DEFAULT_BOOK_LAYOUT,
      ...DEFAULT_TTS_CONFIG,
      ttsPlayerStyle: 'minimal',
      ttsRate: 1.0,
      ttsVoice: 'media-overlay',
      ttsUseNarration: true,
    };
    mockState.setViewSettings.mockClear();

    render(<TTSControl bookKey='b1' gridInsets={gridInsets} />);
    fireEvent.click(screen.getByTestId('tts-mini-voice-pill'));
    fireEvent.click(await screen.findByText('苏婉 (Serena)'));

    expect(mockState.ttsState['handleSetVoice']).toHaveBeenCalledWith(
      'local-qwen3:Serena',
      'zh-CN',
      false,
    );
    // Must NOT eagerly mutate viewSettings before TTSController commits the voice!
    expect(mockState.setViewSettings).not.toHaveBeenCalled();
    expect(mockState.viewSettings['ttsVoice']).toBe('media-overlay');
    expect(mockState.viewSettings['ttsUseNarration']).toBe(true);
  });
});
