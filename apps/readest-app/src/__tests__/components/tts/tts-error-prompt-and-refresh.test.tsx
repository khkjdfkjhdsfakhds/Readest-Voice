// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TTSPlaybackError } from '@/services/tts/localVoicePrivacy';
import type { TTSVoicesGroup } from '@/services/tts/types';
import type { VoiceLibrary } from '@/services/tts/voiceLibrary';

const mockState = vi.hoisted(() => ({
  ttsState: {} as Record<string, unknown>,
  sheetProps: null as Record<string, unknown> | null,
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/{{(\w+)}}/g, (_m, k) => String(opts[k])) : key,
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
  useEnv: () => ({ envConfig: {}, appService: null }),
}));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, token: 'tok' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/hooks/useQuotaStats', () => ({
  useQuotaStats: () => ({ userProfilePlan: 'pro', customizationPurchased: false }),
}));
vi.mock('@/store/themeStore', () => ({
  useThemeStore: () => ({ safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } }),
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: (sel?: (s: Record<string, unknown>) => unknown) => {
    const store = {
      viewStates: {},
      hoveredBookKey: '',
      getViewSettings: () => ({ isEink: false, rtl: false, ttsRate: 1.0 }),
      setViewSettings: vi.fn(),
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
  useBookData: () => ({ book: { title: '测试书籍', primaryLanguage: 'zh-CN' } }),
}));
vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => ({ index: 0, sectionLabel: '第一章' }),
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
vi.mock('@/app/reader/components/tts/TTSMiniPlayer', () => ({
  default: ({ onExpand }: { onExpand: () => void }) => (
    <div data-testid='mini-player' onClick={onExpand} />
  ),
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
import TTSPlayerSheet from '@/app/reader/components/tts/TTSPlayerSheet';
import TTSVoicesPage from '@/components/settings/TTSVoicesPage';

const initialGroups: TTSVoicesGroup[] = [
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
      },
    ],
  },
];

const refreshedGroups: TTSVoicesGroup[] = [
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
      },
      { id: 'local-voxcpm2:custom_new', name: '新自定义音色', lang: 'zh-CN', literalName: true },
    ],
  },
];

describe('Local privacy lock Retry / Switch Voice UI and manual Refresh Voices', () => {
  beforeEach(() => {
    localStorage.clear();
    mockState.sheetProps = null;
    Object.assign(mockState.ttsState, {
      isPlaying: false,
      isPaused: true,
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
      chapterRemainingSec: null,
      handleTogglePlay: vi.fn(),
      handleBackward: vi.fn(),
      handleForward: vi.fn(),
      handleSetRate: vi.fn(),
      handleGetVoices: vi.fn().mockResolvedValue(initialGroups),
      handleRefreshVoices: vi.fn().mockResolvedValue(refreshedGroups),
      handleSetVoice: vi.fn(),
      handleGetVoiceId: vi.fn().mockReturnValue('local-voxcpm2:voxcpm2_girl_sweet'),
      voiceId: 'local-voxcpm2:voxcpm2_girl_sweet',
      handleSelectTimeout: vi.fn(),
      handleBackToCurrentTTSLocation: vi.fn(),
      handleSeekTo: vi.fn(),
      handleSeekRelative: vi.fn(),
      handleSeekPreview: vi.fn(),
      handleGetPlaybackInfo: vi.fn().mockReturnValue(null),
      handleSupportsPlaybackInfo: vi.fn().mockReturnValue(false),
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
      ttsError: null as TTSPlaybackError | null,
      handleRetry: vi.fn(),
    });
  });

  afterEach(cleanup);

  it('shows Retry and Switch Voice buttons in TTSControl on local privacy error, and Switch Voice opens the sheet directly to the Voices view', async () => {
    mockState.ttsState['ttsError'] = {
      code: 'local_hub_unreachable',
      message: 'Local hub down',
      serviceId: 'local-voxcpm2',
      localOnly: true,
    } satisfies TTSPlaybackError;

    render(<TTSControl bookKey='book-1' gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }} />);

    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockState.ttsState['handleRetry']).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Switch Voice' }));
    expect(await screen.findByText('清甜少女音')).toBeTruthy();
  });

  it('allows manual Refresh Voices in TTSPlayerSheet voice view to load newly added voices', async () => {
    const onRefreshVoices = vi.fn().mockResolvedValue(refreshedGroups);
    render(
      <TTSPlayerSheet
        bookKey='book-1'
        isOpen={true}
        initialView='voice'
        ttsLang='zh-CN'
        isPlaying={false}
        hasTimeline={false}
        audioTransport={false}
        timeoutOption={0}
        timeoutTimestamp={0}
        chapterRemainingSec={null}
        onClose={vi.fn()}
        onTogglePlay={vi.fn()}
        onBackward={vi.fn()}
        onForward={vi.fn()}
        loopState='off'
        onToggleLoop={vi.fn()}
        onGetLyricLoopRange={vi.fn().mockReturnValue(null)}
        onSetRate={vi.fn()}
        clientsReady={true}
        onGetVoices={vi.fn().mockResolvedValue(initialGroups)}
        onRefreshVoices={onRefreshVoices}
        onSetVoice={vi.fn()}
        onGetVoiceId={() => 'local-voxcpm2:voxcpm2_girl_sweet'}
        voiceId='local-voxcpm2:voxcpm2_girl_sweet'
        onSelectTimeout={vi.fn()}
        onSeek={vi.fn().mockResolvedValue(undefined)}
        onSeekRelative={vi.fn().mockResolvedValue(undefined)}
        onSeekPreview={vi.fn()}
        onGetPlaybackInfo={vi.fn().mockReturnValue(null)}
        supportsLyrics={false}
        supportsNarrationTimeSkip={false}
        buffering={false}
        onGetLyrics={vi.fn().mockResolvedValue(null)}
        onGetActiveIndex={vi.fn().mockReturnValue(-1)}
        onGetLyricPage={vi.fn().mockResolvedValue(null)}
        onPlayFromLyric={vi.fn().mockResolvedValue(undefined)}
        downloads={{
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
        }}
        activeSectionIndex={0}
      />,
    );

    expect(await screen.findByText('清甜少女音')).toBeTruthy();
    expect(screen.queryByText('新自定义音色')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh Voices' }));
    await waitFor(() => expect(onRefreshVoices).toHaveBeenCalledWith('zh-CN'));
    expect(await screen.findByText('新自定义音色')).toBeTruthy();
  });

  it('allows manual Refresh Voices and cross-surface sync subscription in Settings TTSVoicesPage', async () => {
    let current = initialGroups;
    const listeners = new Set<() => void>();
    const refreshVoices = vi.fn(async () => {
      current = refreshedGroups;
    });
    const library: VoiceLibrary = {
      languages: ['zh'],
      getVoices: async () => current,
      refreshVoices,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    render(
      <TTSVoicesPage
        library={library}
        lang='zh-CN'
        bookKey='book-1'
        onBack={vi.fn()}
        onDefaultChange={vi.fn()}
        initialSection=''
        onLeave={vi.fn()}
      />,
    );

    expect(await screen.findByText('清甜少女音')).toBeTruthy();
    expect(screen.queryByText('新自定义音色')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh Voices' }));
    await waitFor(() => expect(refreshVoices).toHaveBeenCalledWith(true));
    expect(await screen.findByText('新自定义音色')).toBeTruthy();

    // External refresh event (e.g. from Player) also updates Settings view immediately.
    current = initialGroups;
    act(() => {
      for (const listener of listeners) listener();
    });
    await waitFor(() => expect(screen.queryByText('新自定义音色')).toBeNull());
  });

  it('Spec(a)(2): renders offline local hub group with status indicator and inline Refresh action even when uncached (voices: [])', async () => {
    const offlineGroups: TTSVoicesGroup[] = [
      {
        id: 'custom-tts:local-voxcpm2',
        name: '本机离线 · VoxCPM2 48kHz',
        literalName: true,
        engine: 'custom-tts',
        voices: [],
        offline: true,
      },
    ];
    let current = offlineGroups;
    const refreshVoices = vi.fn(async () => {
      current = refreshedGroups;
    });
    const library: VoiceLibrary = {
      languages: ['zh'],
      getVoices: async () => current,
      refreshVoices,
    };

    render(
      <TTSVoicesPage
        library={library}
        lang='zh-CN'
        bookKey='book-1'
        onBack={vi.fn()}
        onDefaultChange={vi.fn()}
        initialSection=''
        onLeave={vi.fn()}
      />,
    );

    // Offline service header & status message MUST stay visible instead of disappearing!
    expect(await screen.findByText(/本机离线 · VoxCPM2 48kHz.*Offline/)).toBeTruthy();
    expect(screen.getByText('Service offline — start the local TTS hub and refresh')).toBeTruthy();

    // Clicking the inline Refresh button reloads the voices!
    const refreshButtons = screen.getAllByRole('button', { name: 'Refresh Voices' });
    fireEvent.click(refreshButtons.at(-1)!);
    await waitFor(() => expect(refreshVoices).toHaveBeenCalledWith(true));
    expect(await screen.findByText('新自定义音色')).toBeTruthy();
  });

  it('Standards #3: TTSPlayerSheet displays localized formatLocalTTSError instead of raw error.message', () => {
    const rawError: TTSPlaybackError = {
      code: 'local_hub_unreachable',
      message: 'RAW_INTERNAL_ENG_MSG_SHOULD_NOT_SHOW',
      serviceId: 'local-voxcpm2',
      localOnly: true,
    };
    render(
      <TTSPlayerSheet
        bookKey='book-1'
        isOpen={true}
        initialView='main'
        ttsLang='zh-CN'
        isPlaying={false}
        hasTimeline={false}
        audioTransport={false}
        timeoutOption={0}
        timeoutTimestamp={0}
        chapterRemainingSec={null}
        onClose={vi.fn()}
        onTogglePlay={vi.fn()}
        onBackward={vi.fn()}
        onForward={vi.fn()}
        loopState='off'
        onToggleLoop={vi.fn()}
        onGetLyricLoopRange={vi.fn().mockReturnValue(null)}
        onSetRate={vi.fn()}
        clientsReady={true}
        onGetVoices={vi.fn().mockResolvedValue(initialGroups)}
        ttsError={rawError}
        onRetry={vi.fn()}
        onSetVoice={vi.fn()}
        onGetVoiceId={() => 'local-voxcpm2:voxcpm2_girl_sweet'}
        voiceId='local-voxcpm2:voxcpm2_girl_sweet'
        onSelectTimeout={vi.fn()}
        onSeek={vi.fn().mockResolvedValue(undefined)}
        onSeekRelative={vi.fn().mockResolvedValue(undefined)}
        onSeekPreview={vi.fn()}
        onGetPlaybackInfo={vi.fn().mockReturnValue(null)}
        supportsLyrics={false}
        supportsNarrationTimeSkip={false}
        buffering={false}
        onGetLyrics={vi.fn().mockResolvedValue(null)}
        onGetActiveIndex={vi.fn().mockReturnValue(-1)}
        onGetLyricPage={vi.fn().mockResolvedValue(null)}
        onPlayFromLyric={vi.fn().mockResolvedValue(undefined)}
        downloads={{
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
        }}
        activeSectionIndex={0}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).not.toContain('RAW_INTERNAL_ENG_MSG_SHOULD_NOT_SHOW');
    expect(alert.textContent).toContain(
      'Local TTS service is unreachable. Playback paused without sending text to the cloud.',
    );
  });

  it('Standards #3: zh-CN locale provides Chinese translations for all new Voice UI and error strings', () => {
    const zhPath = path.resolve(process.cwd(), 'public/locales/zh-CN/translation.json');
    const zh = JSON.parse(fs.readFileSync(zhPath, 'utf-8')) as Record<string, string>;
    const requiredKeys = [
      'Refresh Voices',
      'Voice Services',
      'Switching to {{voice}}',
      'No favorite voices',
      'Favorites',
      'Retry',
      'Switch Voice',
      'Paper',
      'Offline',
      'Service offline — start the local TTS hub and refresh',
      'Local TTS service is unreachable. Playback paused without sending text to the cloud.',
      'Selected local voice was not found. Playback paused without falling back to cloud.',
      'Selected local TTS service is disabled. Playback paused without falling back to cloud.',
      'Selected local TTS service is unavailable. Playback paused without falling back to cloud.',
      'Selected local voice does not support this language. Playback paused without falling back to cloud.',
      'Blocked non-local target URL for offline TTS service. Playback paused to protect privacy.',
      'Cloud TTS request timed out. Playback paused to avoid duplicate charges — tap Retry to try again.',
      'Choose Voice & Model',
      'Switch Voice / Model',
      'Voice & Model',
      'Open Switch Voice / Model and tap a heart for 1-click quick switching here.',
    ];
    for (const key of requiredKeys) {
      expect(zh[key], `Missing zh-CN translation for "${key}"`).toBeTruthy();
      expect(zh[key], `Untranslated zh-CN entry for "${key}"`).not.toBe(key);
    }
  });
});
