// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TTSVoicesGroup } from '@/services/tts/types';
import type { VoiceLibrary } from '@/services/tts/voiceLibrary';

const SENTINEL_TOKEN = 'DO_NOT_LEAK_77319';
const SENTINEL_PAGE_TEXT = `绝密页面正文_${SENTINEL_TOKEN}。请勿上传到任何云端服务器。`;

const mockState = vi.hoisted(() => ({
  playPreview: vi.fn(),
  range: null as Range | null,
  customServices: [
    {
      id: 'local-voxcpm2',
      name: '本机离线 · VoxCPM2 48kHz',
      baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
      apiKey: 'local',
      model: 'voxcpm2',
      addedAt: 1,
      updatedAt: 1,
    },
    {
      id: 'local-qwen3',
      name: '本机离线 · 千问 Qwen3-TTS',
      baseUrl: 'http://127.0.0.1:18765/engines/qwen3/v1',
      apiKey: 'local',
      model: 'qwen3',
      addedAt: 1,
      updatedAt: 1,
    },
    {
      id: 'cloud-minimax-turbo',
      name: '云端 · MiniMax 2.8 Turbo (省额度)',
      baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
      apiKey: 'local',
      model: 'speech-2.8-turbo',
      addedAt: 1,
      updatedAt: 1,
    },
  ],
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
vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({
    getViewSettings: () => ({ ttsRate: 1.0, isEink: false }),
    setViewSettings: vi.fn(),
  }),
}));
vi.mock('@/store/settingsStore', () => {
  const state = {
    settings: { globalViewSettings: { ttsRate: 1.0 } },
    setSettings: vi.fn(),
    saveSettings: vi.fn(),
  };
  return { useSettingsStore: Object.assign(() => state, { getState: () => state }) };
});
vi.mock('@/store/bookDataStore', () => ({
  useBookData: () => ({ book: { title: '机密手稿', primaryLanguage: 'zh-CN' } }),
}));
vi.mock('@/store/customTTSStore', () => ({
  getEnabledCustomTTSServices: () => mockState.customServices,
}));
vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => ({ sectionLabel: '第一章' }),
  getBookProgress: () => (mockState.range ? { range: mockState.range } : null),
}));
vi.mock('@/helpers/settings', () => ({
  saveViewSettings: vi.fn(),
  saveSysSettings: vi.fn(),
}));
vi.mock('@/services/tts/voicePreview', () => ({
  canPreviewEngine: () => true,
  primeVoicePreview: vi.fn(),
  suspendReadingForPreview: vi.fn().mockResolvedValue(false),
  playVoicePreview: mockState.playPreview,
  READEST_TTS_ENGINE: 'readest-tts',
}));
vi.mock('@/utils/misc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/misc')>()),
  getLocale: () => 'zh-CN',
}));

import TTSPlayerSheet from '@/app/reader/components/tts/TTSPlayerSheet';
import TTSVoicesPage from '@/components/settings/TTSVoicesPage';
import { TTSUtils } from '@/services/tts/TTSUtils';

const voiceGroups: TTSVoicesGroup[] = [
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
        name: 'Serena · 温润女声',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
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
        name: 'MiniMax 少女音',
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
        name: 'Xiaoxiao',
        lang: 'zh-CN',
        gender: 'female',
      },
    ],
  },
  {
    id: 'readest-tts',
    name: 'Readest Voice',
    engine: 'readest-tts',
    voices: [
      {
        id: 'kokoro:zf_xiaobei',
        name: 'Xiaobei',
        lang: 'zh-CN',
        gender: 'female',
      },
    ],
  },
];

const createSentinelRange = (): Range => {
  const doc = new DOMParser().parseFromString(
    `<body><p id="secret">${SENTINEL_PAGE_TEXT}</p></body>`,
    'text/html',
  );
  const range = doc.createRange();
  range.selectNodeContents(doc.getElementById('secret')!);
  return range;
};

const renderSheet = (activeVoiceId: string) =>
  render(
    <TTSPlayerSheet
      bookKey='secret-book-1'
      isOpen={true}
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
      onGetVoices={vi.fn().mockResolvedValue(voiceGroups)}
      onSetVoice={vi.fn()}
      onGetVoiceId={() => activeVoiceId}
      voiceId={activeVoiceId}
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

describe('Safe cloud voice preview when local-only privacy lock is active', () => {
  beforeEach(() => {
    localStorage.clear();
    mockState.playPreview.mockReset().mockResolvedValue(undefined);
    mockState.range = createSentinelRange();
  });

  afterEach(cleanup);

  it('uses built-in safe sample text instead of live book page text when previewing Edge, Readest, or MiniMax while local-voxcpm2 is active in TTSPlayerSheet', async () => {
    renderSheet('local-voxcpm2:voxcpm2_girl_sweet');

    // Open Voices sub-view.
    fireEvent.click(screen.getByLabelText('Voice'));
    await screen.findByText('MiniMax 少女音');

    // 1. Preview Edge voice -> MUST NOT contain sentinel page text!
    fireEvent.click(screen.getByLabelText('Preview Xiaoxiao'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(1));
    expect(mockState.playPreview.mock.calls[0]![0].text).not.toContain(SENTINEL_TOKEN);
    expect(mockState.playPreview.mock.calls[0]![0].text).toContain('你好！这就是这个声音的效果');

    // 2. Preview MiniMax cloud voice -> MUST NOT contain sentinel page text!
    fireEvent.click(screen.getByLabelText('Preview MiniMax 少女音'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(2));
    expect(mockState.playPreview.mock.calls[1]![0].text).not.toContain(SENTINEL_TOKEN);
    expect(mockState.playPreview.mock.calls[1]![0].text).toContain('你好！这就是这个声音的效果');

    // 3. Preview Readest Voice -> MUST NOT contain sentinel page text!
    fireEvent.click(screen.getByLabelText('Preview Xiaobei'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(3));
    expect(mockState.playPreview.mock.calls[2]![0].text).not.toContain(SENTINEL_TOKEN);

    // 4. Preview another local-only voice (Qwen3) -> allowed to use live page text locally!
    fireEvent.click(screen.getByLabelText('Preview Serena · 温润女声'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(4));
    expect(mockState.playPreview.mock.calls[3]![0].text).toContain(SENTINEL_TOKEN);
  });

  it('keeps live page preview text for free Edge voices while always using the short sample for metered MiniMax voices', async () => {
    renderSheet('zh-CN-XiaoxiaoNeural');
    fireEvent.click(screen.getByLabelText('Voice'));
    await screen.findByText('MiniMax 少女音');

    // Free cloud voice still previews with the live book excerpt when not local-locked.
    fireEvent.click(screen.getByLabelText('Preview Xiaoxiao'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(1));
    expect(mockState.playPreview.mock.calls[0]![0].text).toContain(SENTINEL_TOKEN);

    // Metered MiniMax always sends the fixed ultra-short sample, never the 400-char page excerpt.
    fireEvent.click(screen.getByLabelText('Preview MiniMax 少女音'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(2));
    expect(mockState.playPreview.mock.calls[1]![0].text).toBe('你好！这就是这个声音的效果。');
    expect(mockState.playPreview.mock.calls[1]![0].text).not.toContain(SENTINEL_TOKEN);
  });

  it('uses built-in safe sample text in Settings TTSVoicesPage when local-only default voice is active for the open book', async () => {
    TTSUtils.setDefaultVoice('custom-tts', 'zh-CN', 'local-voxcpm2:voxcpm2_girl_sweet');
    const library: VoiceLibrary = {
      languages: ['zh'],
      getVoices: async () => voiceGroups,
    };

    render(
      <TTSVoicesPage
        library={library}
        lang='zh-CN'
        bookKey='secret-book-1'
        onBack={vi.fn()}
        onDefaultChange={vi.fn()}
        initialSection=''
        onLeave={vi.fn()}
      />,
    );

    await screen.findByText('MiniMax 少女音');
    fireEvent.click(screen.getByLabelText('Preview Xiaoxiao'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(1));
    expect(mockState.playPreview.mock.calls[0]![0].text).not.toContain(SENTINEL_TOKEN);
    expect(mockState.playPreview.mock.calls[0]![0].text).toContain('你好！这就是这个声音的效果');
  });

  it('P0-03: uses built-in safe sample text in Settings TTSVoicesPage on an English book with no per-lang voice when global preferred service is local-only and no controller is active', async () => {
    // User chose VoxCPM2 in a Chinese book earlier, then closed playback and opened an English book.
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:voxcpm2_girl_sweet');
    expect(TTSUtils.getDefaultVoice('en-US')).toBeNull();

    const enGroups: TTSVoicesGroup[] = [
      {
        id: 'edge-tts',
        name: 'Edge TTS',
        engine: 'edge-tts',
        voices: [
          {
            id: 'en-US-AriaNeural',
            name: 'Aria',
            lang: 'en-US',
            gender: 'female',
          },
        ],
      },
    ];
    const library: VoiceLibrary = {
      languages: ['en'],
      getVoices: async () => enGroups,
    };

    render(
      <TTSVoicesPage
        library={library}
        lang='en-US'
        bookKey='secret-book-en'
        onBack={vi.fn()}
        onDefaultChange={vi.fn()}
        initialSection=''
        onLeave={vi.fn()}
      />,
    );

    await screen.findByText('Aria');
    fireEvent.click(screen.getByLabelText('Preview Aria'));
    await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(1));
    expect(mockState.playPreview.mock.calls[0]![0].text).not.toContain(SENTINEL_TOKEN);
  });

  it('P0-03: fails safe to built-in sample text in Settings TTSVoicesPage when a remembered local-only service is missing from customServices', async () => {
    TTSUtils.markLocalOnlyCustomService('my-offline-mlx');
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'my-offline-mlx:speaker1');

    const saved = mockState.customServices;
    mockState.customServices = [];
    try {
      const library: VoiceLibrary = {
        languages: ['zh'],
        getVoices: async () => voiceGroups,
      };
      render(
        <TTSVoicesPage
          library={library}
          lang='zh-CN'
          bookKey='secret-book-1'
          onBack={vi.fn()}
          onDefaultChange={vi.fn()}
          initialSection=''
          onLeave={vi.fn()}
        />,
      );

      await screen.findByText('Xiaoxiao');
      fireEvent.click(screen.getByLabelText('Preview Xiaoxiao'));
      await waitFor(() => expect(mockState.playPreview).toHaveBeenCalledTimes(1));
      expect(mockState.playPreview.mock.calls[0]![0].text).not.toContain(SENTINEL_TOKEN);
    } finally {
      mockState.customServices = saved;
    }
  });
});
