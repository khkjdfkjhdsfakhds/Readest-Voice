// @vitest-environment happy-dom
import { bookDataStoreHooks } from '@/__tests__/helpers/book-data-store-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TTSVoicesGroup } from '@/services/tts/types';
import type { VoiceLibrary } from '@/services/tts/voiceLibrary';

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
  useEnv: () => ({ envConfig: {}, appService: null }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, token: 'tok' }),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

vi.mock('@/hooks/useQuotaStats', () => ({
  useQuotaStats: () => ({ userProfilePlan: 'pro', customizationPurchased: false }),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({
    getViewSettings: () => ({ isEink: false, ttsRate: 1.0 }),
    setViewSettings: vi.fn(),
  }),
}));

vi.mock('@/store/settingsStore', () => {
  const state = {
    settings: { globalViewSettings: { ttsRate: 1.0 } },
    setSettings: vi.fn(),
    saveSettings: vi.fn(),
  };
  return {
    useSettingsStore: Object.assign(() => state, { getState: () => state }),
  };
});

vi.mock('@/store/bookDataStore', () => ({
  ...bookDataStoreHooks(() => ({
    getBookData: () => ({ book: { title: '凡人修仙传', coverImageUrl: null } }),
  })),
}));

vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => ({ sectionLabel: '第一章 山边小村' }),
  getBookProgress: () => null,
}));

vi.mock('@/helpers/settings', () => ({
  saveViewSettings: vi.fn(),
  saveSysSettings: vi.fn(),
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

import TTSPlayerSheet from '@/app/reader/components/tts/TTSPlayerSheet';
import VoiceServiceTabs from '@/components/tts/VoiceServiceTabs';
import TTSVoicesPage from '@/components/settings/TTSVoicesPage';
import { TTSUtils } from '@/services/tts/TTSUtils';

const FIVE_SERVICE_GROUPS: TTSVoicesGroup[] = [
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
        id: 'local-voxcpm2:voxcpm2_narrator_male',
        name: '沉稳男声旁白',
        lang: 'zh-CN',
        literalName: true,
        gender: 'male',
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
      {
        id: 'local-qwen3:Dylan',
        name: '北京小伙 (Dylan)',
        lang: 'zh-CN',
        literalName: true,
        gender: 'male',
      },
    ],
  },
  {
    id: 'custom-tts:cloud-minimax-turbo',
    name: '云端 · MiniMax 2.8 Turbo (省额度)',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'cloud-minimax-turbo:female-shaonv',
        name: 'MiniMax 少女音 Turbo',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
  {
    id: 'custom-tts:cloud-minimax-hd',
    name: '云端 · MiniMax 2.8 HD (高音质)',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'cloud-minimax-hd:male-qn-qingse',
        name: 'MiniMax 青涩青年 HD',
        lang: 'zh-CN',
        literalName: true,
        gender: 'male',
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
      {
        id: 'zh-CN-YunxiNeural',
        name: '云希',
        lang: 'zh-CN',
        gender: 'male',
      },
    ],
  },
];

const renderSheet = (overrides: Record<string, unknown> = {}) => {
  const props = {
    bookKey: 'b1',
    isOpen: true,
    initialView: 'voice' as const,
    ttsLang: 'zh-CN',
    isPlaying: true,
    hasTimeline: true,
    audioTransport: false,
    timeoutOption: 0,
    timeoutTimestamp: 0,
    chapterRemainingSec: null as number | null,
    onClose: vi.fn(),
    onTogglePlay: vi.fn(),
    onBackward: vi.fn(),
    onForward: vi.fn(),
    loopState: 'off' as const,
    onToggleLoop: vi.fn(),
    onGetLyricLoopRange: vi.fn().mockReturnValue(null),
    onSetRate: vi.fn(),
    clientsReady: true,
    onGetVoices: vi.fn().mockResolvedValue(FIVE_SERVICE_GROUPS),
    onRefreshVoices: vi.fn().mockResolvedValue(FIVE_SERVICE_GROUPS),
    onSetVoice: vi.fn(),
    onGetVoiceId: vi.fn().mockReturnValue('local-voxcpm2:voxcpm2_girl_sweet'),
    voiceId: 'local-voxcpm2:voxcpm2_girl_sweet',
    onSelectTimeout: vi.fn(),
    onSeek: vi.fn().mockResolvedValue(undefined),
    onSeekPreview: vi.fn(),
    onSeekRelative: vi.fn().mockResolvedValue(undefined),
    onGetPlaybackInfo: vi.fn().mockReturnValue(null),
    supportsLyrics: false,
    supportsNarrationTimeSkip: false,
    buffering: false,
    onGetLyrics: vi.fn().mockResolvedValue(null),
    onGetActiveIndex: vi.fn().mockReturnValue(-1),
    onGetLyricPage: vi.fn().mockResolvedValue(null),
    onPlayFromLyric: vi.fn().mockResolvedValue(undefined),
    downloads: {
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
      clearDownloads: vi.fn().mockResolvedValue(undefined),
      statusOf: vi.fn().mockReturnValue('none'),
      refresh: vi.fn().mockResolvedValue(undefined),
    },
    activeSectionIndex: 0,
    ...overrides,
  };
  render(<TTSPlayerSheet {...props} />);
  return props;
};

describe('Per-service filter tabs (sectionKey) and dedicated Favorites tab', () => {
  beforeEach(() => {
    window.__READEST_VOICE_APP_LOCAL = true;
    localStorage.clear();
  });

  afterEach(() => {
    delete window.__READEST_VOICE_APP_LOCAL;
    cleanup();
    vi.clearAllMocks();
  });

  it('renders all 4 custom services + Edge as distinct filter tabs alongside All and Favorites and NEVER collapses under custom-tts', async () => {
    renderSheet();
    await screen.findByText('清甜少女音');

    const tablist = screen.getByRole('tablist', { name: 'Voice Services' });
    const tabs = within(tablist).getAllByRole('tab');

    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'All',
      'Favorites',
      '本机离线 · VoxCPM2 48kHz',
      '本机离线 · 千问 Qwen3-TTS',
      '云端 · MiniMax 2.8 Turbo (省额度)',
      '云端 · MiniMax 2.8 HD (高音质)',
      'Edge TTS',
    ]);

    // Verify sectionKey(group) stays distinct per service (never collapsed to 'custom-tts').
    expect(tabs.map((tab) => tab.getAttribute('data-section-key'))).toEqual([
      '',
      '__favorites__',
      'custom-tts/custom-tts:local-voxcpm2',
      'custom-tts/custom-tts:local-qwen3',
      'custom-tts/custom-tts:cloud-minimax-turbo',
      'custom-tts/custom-tts:cloud-minimax-hd',
      'edge-tts/edge-tts',
    ]);

    // Clicking each service tab isolates strictly that service's voices.
    fireEvent.click(within(tablist).getByRole('tab', { name: '本机离线 · VoxCPM2 48kHz' }));
    expect(screen.getByText('清甜少女音')).toBeTruthy();
    expect(screen.queryByText('苏婉 (Serena)')).toBeNull();
    expect(screen.queryByText('MiniMax 少女音 Turbo')).toBeNull();
    expect(screen.queryByText('MiniMax 青涩青年 HD')).toBeNull();
    expect(screen.queryByText('晓晓')).toBeNull();

    fireEvent.click(within(tablist).getByRole('tab', { name: '本机离线 · 千问 Qwen3-TTS' }));
    expect(screen.getByText('苏婉 (Serena)')).toBeTruthy();
    expect(screen.queryByText('清甜少女音')).toBeNull();

    fireEvent.click(
      within(tablist).getByRole('tab', { name: '云端 · MiniMax 2.8 Turbo (省额度)' }),
    );
    expect(screen.getByText('MiniMax 少女音 Turbo')).toBeTruthy();
    expect(screen.queryByText('MiniMax 青涩青年 HD')).toBeNull();

    fireEvent.click(within(tablist).getByRole('tab', { name: '云端 · MiniMax 2.8 HD (高音质)' }));
    expect(screen.getByText('MiniMax 青涩青年 HD')).toBeTruthy();
    expect(screen.queryByText('MiniMax 少女音 Turbo')).toBeNull();

    fireEvent.click(within(tablist).getByRole('tab', { name: 'Edge TTS' }));
    expect(screen.getByText('晓晓')).toBeTruthy();
    expect(screen.queryByText('清甜少女音')).toBeNull();
  });

  it('supports dedicated Favorites tab with live starring, search, gender filter, manual Refresh Voices, and voice selection', async () => {
    const refreshedGroups: TTSVoicesGroup[] = FIVE_SERVICE_GROUPS.map((group) =>
      group.id === 'custom-tts:local-voxcpm2'
        ? {
            ...group,
            voices: [
              {
                id: 'local-voxcpm2:voxcpm2_girl_sweet',
                name: '清甜少女音 · 焕新版',
                lang: 'zh-CN',
                literalName: true,
                gender: 'female',
              },
            ],
          }
        : group,
    );
    const onRefreshVoices = vi.fn().mockResolvedValue(refreshedGroups);
    const props = renderSheet({ onRefreshVoices });
    await screen.findByText('清甜少女音');

    const tablist = screen.getByRole('tablist', { name: 'Voice Services' });
    const favoritesTab = within(tablist).getByRole('tab', { name: 'Favorites' });

    // Empty Favorites state when nothing is starred yet.
    fireEvent.click(favoritesTab);
    expect(favoritesTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('No favorite voices')).toBeTruthy();

    // Switch back to All, favorite voices across different custom services + Edge, then return to Favorites.
    fireEvent.click(within(tablist).getByRole('tab', { name: 'All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 清甜少女音 to favorites' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 云希 to favorites' }));

    fireEvent.click(favoritesTab);
    expect(await screen.findByText('清甜少女音')).toBeTruthy();
    expect(screen.getByText('云希')).toBeTruthy();
    expect(screen.queryByText('苏婉 (Serena)')).toBeNull();
    expect(screen.queryByText('MiniMax 少女音 Turbo')).toBeNull();
    // Each favorite renders once (not duplicated under an extra nested Favorites header).
    expect(screen.getAllByText('清甜少女音')).toHaveLength(1);
    expect(screen.getAllByText('云希')).toHaveLength(1);

    // Gender filter works seamlessly inside Favorites tab.
    fireEvent.click(screen.getByRole('radio', { name: 'Male' }));
    expect(screen.getByText('云希')).toBeTruthy();
    expect(screen.queryByText('清甜少女音')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: 'All' }));
    expect(screen.getByText('清甜少女音')).toBeTruthy();

    // Live search works seamlessly inside Favorites tab.
    fireEvent.change(screen.getByLabelText('Filter voices'), { target: { value: '清甜' } });
    expect(screen.getByText('清甜少女音')).toBeTruthy();
    expect(screen.queryByText('云希')).toBeNull();

    fireEvent.change(screen.getByLabelText('Filter voices'), { target: { value: '不存在的音色' } });
    expect(screen.getByText('No voices match this filter')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('Clear'));
    expect(screen.getByText('云希')).toBeTruthy();

    // Manual Refresh Voices stays on Favorites tab and reflects updated catalog labels!
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Voices' }));
    await waitFor(() => expect(onRefreshVoices).toHaveBeenCalledWith('zh-CN'));
    expect(favoritesTab.getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByText('清甜少女音 · 焕新版')).toBeTruthy();
    expect(screen.getByText('云希')).toBeTruthy();

    // Picking a voice from Favorites selects it with its real owning service and closes direct voice picker.
    fireEvent.click(screen.getByText('云希'));
    expect(props.onSetVoice).toHaveBeenCalledWith('zh-CN-YunxiNeural', 'zh-CN', false);
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('also exposes distinct 4-service + Edge + All + Favorites tabs in Settings TTSVoicesPage on Voice builds', async () => {
    TTSUtils.toggleFavoriteVoice('custom-tts', 'cloud-minimax-turbo:female-shaonv');
    const library: VoiceLibrary = {
      languages: ['zh-CN'],
      getVoices: async () => FIVE_SERVICE_GROUPS,
      refreshVoices: vi.fn().mockResolvedValue(undefined),
    };

    render(
      <TTSVoicesPage
        library={library}
        lang='zh-CN'
        bookKey='b1'
        onBack={vi.fn()}
        onDefaultChange={vi.fn()}
        initialSection=''
        onLeave={vi.fn()}
      />,
    );

    await screen.findByText('清甜少女音');
    const tablist = screen.getByRole('tablist', { name: 'Voice Services' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      'All',
      'Favorites',
      '本机离线 · VoxCPM2 48kHz',
      '本机离线 · 千问 Qwen3-TTS',
      '云端 · MiniMax 2.8 Turbo (省额度)',
      '云端 · MiniMax 2.8 HD (高音质)',
      'Edge TTS',
    ]);

    fireEvent.click(within(tablist).getByRole('tab', { name: 'Favorites' }));
    expect(await screen.findByText('MiniMax 少女音 Turbo')).toBeTruthy();
    expect(screen.queryByText('清甜少女音')).toBeNull();
  });

  it('hides native horizontal scrollbars in scrollable VoiceServiceTabs and supports wrapped compact mode', () => {
    const { rerender } = render(
      <VoiceServiceTabs
        groups={FIVE_SERVICE_GROUPS}
        activeSection=''
        onSelectSection={vi.fn()}
        scrollable={true}
      />,
    );

    const scrollableTablist = screen.getByRole('tablist', { name: 'Voice Services' });
    expect(scrollableTablist.className).toContain('overflow-x-auto');
    expect(scrollableTablist.className).toContain('[scrollbar-width:none]');
    expect(scrollableTablist.className).toContain('[-ms-overflow-style:none]');
    expect(scrollableTablist.className).toContain('[&::-webkit-scrollbar]:hidden');

    rerender(
      <VoiceServiceTabs
        groups={FIVE_SERVICE_GROUPS}
        activeSection=''
        onSelectSection={vi.fn()}
        scrollable={false}
        compact
      />,
    );

    const wrappedTablist = screen.getByRole('tablist', { name: 'Voice Services' });
    expect(wrappedTablist.className).toContain('flex-wrap');
    expect(wrappedTablist.className).not.toContain('flex-nowrap');
    expect(within(wrappedTablist).getByRole('tab', { name: 'All' }).className).toContain('h-7');
  });
});
