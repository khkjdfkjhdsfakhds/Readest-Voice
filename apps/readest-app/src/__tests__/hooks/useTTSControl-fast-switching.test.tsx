import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomTTSService } from '@/types/customTTS';
import { FakeAudioContext } from '../services/tts-fake-audio';

// NOTE: Deliberately does NOT mock '@/utils/throttle' or '@/services/tts'!
// Tests real useTTSControl + real TTSController + real BufferedTTSClient +
// real OpenAICompatibleSpeechProvider + real throttle to verify the 3-second
// voice-switch throttle is truly gone and reactive voice state flows end-to-end.

const {
  fetchMock,
  edgeSynthesizeMock,
  mockDownloadManager,
  mockCustomServices,
  setViewSettingsSpy,
} = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  edgeSynthesizeMock: vi.fn(),
  mockDownloadManager: { restartBook: vi.fn(), cancelNonLocalDownloads: vi.fn() },
  mockCustomServices: { list: [] as CustomTTSService[] },
  setViewSettingsSpy: vi.fn(),
}));

vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/utils/access', () => ({
  getSignedInToken: () => 'token',
  isCustomTTSAllowed: () => true,
}));
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: () => false,
}));

vi.mock('@/libs/edgeTTS', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/libs/edgeTTS')>();
  return {
    ...actual,
    EdgeSpeechTTS: class FakeEdgeSpeechTTS {
      static voices = [
        { id: 'zh-CN-XiaoxiaoNeural', name: 'Xiaoxiao', lang: 'zh-CN' },
        { id: 'zh-CN-YunxiNeural', name: 'Yunxi', lang: 'zh-CN' },
      ];
      create = vi.fn().mockResolvedValue(new Response());
      createAudioData = vi.fn((payload: { voice: string; text: string }) =>
        edgeSynthesizeMock(payload),
      );
    },
  };
});

vi.mock('@/services/tts/providers/readest', () => ({
  ReadestVoiceProvider: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(this, {
      id: 'readest-tts',
      label: 'Readest Voice',
      init: async () => false,
      getAllVoices: async () => [],
      synthesize: vi.fn(),
    });
  }),
}));

vi.mock('@/services/tts/providers/bookCacheStore', () => ({
  createBookTTSCacheStore: () => {
    const map = new Map<string, { audio: ArrayBuffer; boundaries: unknown[] }>();
    return {
      canStoreDownloads: async () => true,
      get: async (k: string) => map.get(k) ?? null,
      put: async (k: string, entry: { audio: ArrayBuffer; boundaries: unknown[] }) => {
        map.set(k, entry);
      },
      cachedKeys: async (keys: string[]) => new Set(keys.filter((k) => map.has(k))),
      registerSectionMarks: async () => {},
      recordMarkKey: async () => {},
      recordMarkKeys: async () => {},
      compact: async () => {},
      close: async () => {},
    };
  },
}));

vi.mock('@/store/customTTSStore', () => ({
  getEnabledCustomTTSServices: () => mockCustomServices.list,
}));

vi.mock('@/services/tts/ttsDownloadManager', () => ({
  ttsDownloadManager: mockDownloadManager,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({
    appService: { isIOSApp: false, isAndroidApp: false, isLinuxApp: false, isMobile: false },
    envConfig: {},
  }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' } }),
}));

vi.mock('@/store/themeStore', () => {
  const theme = { isDarkMode: false, themeCode: { bg: '#ffffff' } };
  return {
    useThemeStore: Object.assign(() => ({ ...theme }), { getState: () => theme }),
  };
});

vi.mock('@/services/audiobookshelf/overlayRecording', () => ({
  loadOverlayRecording: vi.fn(async () => null),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/store/proofreadStore', () => ({
  useProofreadStore: () => ({ getMergedRules: () => [] }),
}));

vi.mock('@/services/transformers/proofread', () => ({
  proofreadTransformer: { transform: vi.fn(async (ctx: { content: string }) => ctx.content) },
}));

vi.mock('@/libs/mediaSession', () => ({
  TauriMediaSession: class {},
  getMediaSession: vi.fn(() => null),
}));

vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: vi.fn() } }));

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

const parseDoc = (html: string) =>
  new DOMParser().parseFromString(
    `<!DOCTYPE html><html lang="zh-CN"><body>${html}</body></html>`,
    'text/html',
  );

let currentDoc: Document;
const rendererEvents = new EventTarget();
const viewEvents = new EventTarget();

const mockView = {
  isConnected: true,
  addEventListener: viewEvents.addEventListener.bind(viewEvents),
  removeEventListener: viewEvents.removeEventListener.bind(viewEvents),
  book: {
    primaryLanguage: 'zh-CN',
    sections: [{ id: 's0', createDocument: async () => currentDoc }],
    rendition: undefined,
  },
  renderer: {
    getContents: () => [
      { index: 0, doc: currentDoc, overlayer: { add: vi.fn(), remove: vi.fn() } },
    ],
    scrollToAnchor: vi.fn(),
    primaryIndex: 0,
    scrolled: false,
    start: 0,
    end: 1000,
    sideProp: 'width' as const,
    next: vi.fn(),
    goTo: vi.fn(),
    hasAttribute: vi.fn().mockReturnValue(false),
    getAttribute: vi.fn().mockReturnValue(null),
    addEventListener: rendererEvents.addEventListener.bind(rendererEvents),
    removeEventListener: rendererEvents.removeEventListener.bind(rendererEvents),
  },
  language: { isCJK: true, canonical: 'zh-CN' },
  resolveCFI: vi.fn(() => ({ index: 0, anchor: () => null })),
  getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
  deselect: vi.fn(),
  resolveNavigation: vi.fn(),
  goTo: vi.fn(),
  tts: null as unknown,
};

const mockProgress = {
  location: { start: { cfi: '' }, end: { cfi: '' } },
  index: 0,
  range: null as Range | null,
  sectionLabel: 'Ch 1',
};

const mockViewSettings = {
  ttsLocation: null as string | null,
  ttsVoice: '' as string,
  ttsUseNarration: undefined as boolean | undefined,
  ttsRate: 1,
  ttsSentenceGap: 0.15,
  ttsParagraphGap: 0.3,
  ttsHighlightOptions: { style: 'highlight', color: '#3b82f6' },
  ttsHighlightGranularity: 'sentence' as const,
  ttsSkipInlineAnnotations: false,
  hideEmbeddedTranslation: false,
  isEink: false,
  ttsMediaMetadata: 'sentence' as const,
  translationEnabled: false,
  ttsReadAloudText: 'source' as const,
};

vi.mock('@/store/readerStore', () => {
  const store = {
    viewStates: { 'book-1': { inited: true } },
    bookKeys: ['book-1'],
    getView: () => mockView,
    getProgress: () => mockProgress,
    getViewSettings: () => mockViewSettings,
    setViewSettings: setViewSettingsSpy,
    setTTSLocation: vi.fn(),
    setTTSEnabled: vi.fn(),
  };
  const useReaderStore = <R,>(selector?: (s: typeof store) => R) =>
    selector ? selector(store) : store;
  useReaderStore.getState = () => store;
  return { useReaderStore };
});

vi.mock('@/store/settingsStore', () => {
  const state = {
    settings: { globalViewSettings: { ttsRate: 1, ttsSentenceGap: 0.15, ttsParagraphGap: 0.3 } },
    setSettings: vi.fn(),
    saveSettings: vi.fn(),
  };
  return {
    useSettingsStore: Object.assign(() => state, { getState: () => state }),
  };
});

vi.mock('@/store/bookDataStore', () => {
  const state = {
    getBookData: () => ({
      isFixedLayout: false,
      book: { primaryLanguage: 'zh-CN', title: 'Test Book', author: 'A', coverImageUrl: '' },
    }),
  };
  return {
    useBookDataStore: <R,>(selector?: (s: typeof state) => R) =>
      selector ? selector(state) : state,
  };
});

vi.mock('@/store/readerProgressStore', () => ({
  useBookProgress: () => mockProgress,
  getBookProgress: () => mockProgress,
}));

const presets = (): CustomTTSService[] => [
  {
    id: 'local-voxcpm2',
    name: 'VoxCPM2',
    baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
    apiKey: 'local',
    model: 'voxcpm2',
    responseFormat: 'wav',
    addedAt: 1,
    updatedAt: 1,
  },
  {
    id: 'local-qwen3',
    name: 'Qwen3',
    baseUrl: 'http://127.0.0.1:18765/engines/qwen3/v1',
    apiKey: 'local',
    model: 'qwen3',
    responseFormat: 'wav',
    addedAt: 1,
    updatedAt: 1,
  },
  {
    id: 'cloud-minimax-turbo',
    name: 'MiniMax Turbo',
    baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
    apiKey: 'local',
    model: 'speech-2.8-turbo',
    responseFormat: 'mp3',
    addedAt: 1,
    updatedAt: 1,
  },
];

const catalogResponse = (url: string): Response | null => {
  if (url.includes('/engines/voxcpm2/v1/audio/voices')) {
    return Response.json({
      voices: [
        { id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' },
        { id: 'gentle', name: '温柔女声', lang: 'zh-CN', gender: 'female' },
      ],
    });
  }
  if (url.includes('/engines/qwen3/v1/audio/voices')) {
    return Response.json({
      voices: [{ id: 'Serena', name: 'Serena', lang: 'zh-CN', gender: 'female' }],
    });
  }
  if (url.includes('/engines/minimax-turbo/v1/audio/voices')) {
    return Response.json({
      voices: [{ id: 'female-shaonv', name: '少女音', lang: 'zh-CN', gender: 'female' }],
    });
  }
  return null;
};

const flush = async (times = 12) => {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('useTTSControl unthrottled latest-wins voice switching & reactive voice state', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    FakeAudioContext.instances = [];
    currentDoc = parseDoc('<p>快速切换音色端到端测试句。</p>');
    mockView.tts = null;
    mockViewSettings.ttsVoice = '';
    mockViewSettings.ttsUseNarration = undefined;
    mockCustomServices.list = presets();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    edgeSynthesizeMock.mockResolvedValue({ data: new ArrayBuffer(24000), boundaries: [] });
  });

  afterEach(async () => {
    const { eventDispatcher } = await import('@/utils/event');
    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'book-1' });
      await flush();
    });
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('switches rapidly A -> B -> C -> A within <200ms without 3s throttle, updates reactive three-state voice fields, and persists only the final voice', async () => {
    const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
    const { eventDispatcher } = await import('@/utils/event');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    // Start on local-voxcpm2:sweet
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    const inflight: Array<{
      voice: string;
      signal: AbortSignal;
      resolve: (res: Response) => void;
    }> = [];

    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      const cat = catalogResponse(url);
      if (cat) return Promise.resolve(cat);
      const body = JSON.parse(String(init?.body ?? '{}')) as { voice: string };
      return new Promise<Response>((resolve, reject) => {
        const signal = init!.signal!;
        inflight.push({ voice: body.voice, signal, resolve });
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const Harness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<Harness />);

    await act(async () => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });

    // Resolve initial synthesis -> audibleVoice becomes local-voxcpm2:sweet
    expect(inflight).toHaveLength(1);
    await act(async () => {
      inflight[0]!.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
      await flush();
    });
    expect(hook.selectedVoice).toBe('local-voxcpm2:sweet');
    expect(hook.pendingVoice).toBeNull();
    expect(hook.audibleVoice).toBe('local-voxcpm2:sweet');

    mockDownloadManager.restartBook.mockClear();
    const setPrefSpy = vi.spyOn(TTSUtils, 'setPreferredVoice');
    inflight.length = 0;

    // Fire 4 consecutive clicks within milliseconds (previously dropped by throttle(..., 3000)!)
    await act(async () => {
      void hook.handleSetVoice('local-qwen3:Serena', 'zh-CN');
      await flush(3);
      void hook.handleSetVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');
      await flush(3);
      void hook.handleSetVoice('local-voxcpm2:gentle', 'zh-CN');
      await flush(3);
      void hook.handleSetVoice('local-qwen3:Serena', 'zh-CN');
      await flush(6);
    });

    // All intermediate requests aborted; hook reactively reports pendingVoice = final click!
    expect(inflight.length).toBeGreaterThanOrEqual(2);
    for (const stale of inflight.slice(0, -1)) {
      expect(stale.signal.aborted).toBe(true);
    }
    const finalReq = inflight.at(-1)!;
    expect(finalReq.voice).toBe('Serena');
    expect(finalReq.signal.aborted).toBe(false);

    expect(hook.selectedVoice).toBe('local-voxcpm2:sweet');
    expect(hook.pendingVoice).toBe('local-qwen3:Serena');
    expect(hook.audibleVoice).toBeNull();
    // Stale switches never persisted preferences or spammed download restarts!
    expect(setPrefSpy).not.toHaveBeenCalled();
    expect(mockDownloadManager.restartBook).not.toHaveBeenCalled();

    // Final voice becomes audible -> commits once!
    await act(async () => {
      finalReq.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
      await flush();
    });

    await waitFor(() => {
      expect(hook.selectedVoice).toBe('local-qwen3:Serena');
      expect(hook.pendingVoice).toBeNull();
      expect(hook.audibleVoice).toBe('local-qwen3:Serena');
    });
    expect(setPrefSpy).toHaveBeenCalledTimes(1);
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-qwen3:Serena');
    expect(mockDownloadManager.restartBook).toHaveBeenCalledTimes(1);
  });

  it('rapid switches while paused stay paused with 0 synthesis calls and persist only final voice', async () => {
    const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
    const { eventDispatcher } = await import('@/utils/event');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    fetchMock.mockImplementation((rawUrl: string) => {
      const cat = catalogResponse(String(rawUrl));
      if (cat) return Promise.resolve(cat);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const Harness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<Harness />);

    await act(async () => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });

    await act(async () => {
      await hook.handlePause();
      await flush();
    });
    expect(hook.isPlaying).toBe(false);
    expect(hook.isPaused).toBe(true);
    expect(hook.audibleVoice).toBeNull();

    fetchMock.mockClear();
    mockDownloadManager.restartBook.mockClear();

    // Rapid clicks while paused (no 3s throttle!)
    await act(async () => {
      const p1 = hook.handleSetVoice('local-qwen3:Serena', 'zh-CN');
      const p2 = hook.handleSetVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');
      const p3 = hook.handleSetVoice('zh-CN-XiaoxiaoNeural', 'zh-CN');
      const p4 = hook.handleSetVoice('local-voxcpm2:gentle', 'zh-CN');
      await Promise.all([p1, p2, p3, p4]);
      await flush();
    });

    // Remains paused, 0 synthesis calls, final voice settled!
    expect(hook.isPlaying).toBe(false);
    expect(hook.isPaused).toBe(true);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/audio/speech'))).toHaveLength(
      0,
    );
    expect(hook.selectedVoice).toBe('local-voxcpm2:gentle');
    expect(hook.pendingVoice).toBeNull();
    expect(hook.audibleVoice).toBeNull();
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-voxcpm2:gentle');
    expect(mockDownloadManager.restartBook).toHaveBeenCalledTimes(1);
  });

  it('stopping or pausing mid-switch cancels the pending switch and never auto-resumes', async () => {
    const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
    const { eventDispatcher } = await import('@/utils/event');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let resolveSwitchAudio: ((res: Response) => void) | null = null;
    let speechCount = 0;
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const cat = catalogResponse(String(rawUrl));
      if (cat) return Promise.resolve(cat);
      speechCount += 1;
      if (speechCount === 1) {
        return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
      }
      return new Promise<Response>((resolve, reject) => {
        resolveSwitchAudio = resolve;
        init!.signal!.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const Harness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<Harness />);

    await act(async () => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });
    expect(hook.audibleVoice).toBe('local-voxcpm2:sweet');

    // Start switching to qwen3:Serena (in-flight synthesis), then pause mid-switch!
    await act(async () => {
      void hook.handleSetVoice('local-qwen3:Serena', 'zh-CN');
      await flush(5);
    });
    expect(hook.pendingVoice).toBe('local-qwen3:Serena');

    await act(async () => {
      await hook.handlePause();
      await flush();
    });
    expect(hook.isPlaying).toBe(false);
    expect(hook.isPaused).toBe(true);
    expect(hook.pendingVoice).toBeNull();
    expect(hook.audibleVoice).toBeNull();

    // Even if the paused synthesis resolves, playback stays paused!
    await act(async () => {
      resolveSwitchAudio?.(new Response(new ArrayBuffer(24000), { status: 200 }));
      await flush();
    });
    expect(hook.isPlaying).toBe(false);
    expect(hook.audibleVoice).toBeNull();

    // Stop clears all reactive voice state cleanly.
    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'book-1' });
      await flush();
    });
    expect(hook.selectedVoice).toBeNull();
    expect(hook.pendingVoice).toBeNull();
    expect(hook.audibleVoice).toBeNull();
  });

  it('P1-03: persists vs.ttsVoice only when tts-voice-committed fires', async () => {
    const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
    const { eventDispatcher } = await import('@/utils/event');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');
    mockViewSettings.ttsVoice = 'local-voxcpm2:sweet';

    let resolveSwitchAudio: ((res: Response) => void) | null = null;
    let speechCount = 0;
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const cat = catalogResponse(String(rawUrl));
      if (cat) return Promise.resolve(cat);
      speechCount += 1;
      if (speechCount === 1) {
        return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
      }
      return new Promise<Response>((resolve, reject) => {
        resolveSwitchAudio = resolve;
        init!.signal!.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const Harness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<Harness />);

    await act(async () => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });
    setViewSettingsSpy.mockClear();

    // Start switch to local-qwen3:Serena (not yet audible).
    await act(async () => {
      void hook.handleSetVoice('local-qwen3:Serena', 'zh-CN');
      await flush(5);
    });
    // Before commit: vs.ttsVoice MUST remain unchanged!
    expect(mockViewSettings.ttsVoice).toBe('local-voxcpm2:sweet');

    // Once audio becomes audible -> tts-voice-committed writes vs.ttsVoice!
    await act(async () => {
      resolveSwitchAudio?.(new Response(new ArrayBuffer(24000), { status: 200 }));
      await flush();
    });
    await waitFor(() => {
      expect(mockViewSettings.ttsVoice).toBe('local-qwen3:Serena');
    });
    expect(setViewSettingsSpy).toHaveBeenCalled();
  });

  it('P1-04: handleRetry superseded by stop or voice switch during refreshVoices never restarts stale playback', async () => {
    const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
    const { eventDispatcher } = await import('@/utils/event');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let gateRefresh = false;
    let resolveRefresh: ((res: Response) => void) | null = null;
    fetchMock.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        if (gateRefresh && url.includes('/engines/voxcpm2/')) {
          return new Promise<Response>((resolve) => {
            resolveRefresh = resolve;
          });
        }
        return Promise.resolve(catalogResponse(url)!);
      }
      // Initial speech fails with local hub unreachable so ttsError is set.
      return Promise.reject(new TypeError('Failed to fetch'));
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const Harness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<Harness />);

    await act(async () => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(25);
    });
    expect(hook.ttsError).not.toBeNull();

    // User clicks Retry while refreshVoices is slow; then clicks Stop mid-refresh!
    gateRefresh = true;
    let retryPromise!: Promise<void>;
    await act(async () => {
      retryPromise = hook.handleRetry();
      await flush(3);
    });

    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'book-1' });
      await flush(5);
    });

    // Now the stale refreshVoices resolves: Retry MUST NOT flip isPlaying=true or call start()!
    fetchMock.mockClear();
    await act(async () => {
      resolveRefresh?.(
        Response.json({
          voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
        }),
      );
      await retryPromise;
      await flush(10);
    });

    expect(hook.isPlaying).toBe(false);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/audio/speech'))).toHaveLength(
      0,
    );
  });

  it('P1-03: persists ttsUseNarration only on tts-voice-committed when book has narration', async () => {
    const { useTTSControl } = await import('@/app/reader/hooks/useTTSControl');
    const { eventDispatcher } = await import('@/utils/event');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');
    const { ttsSessionManager } = await import('@/services/tts/TTSSessionManager');

    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    fetchMock.mockImplementation((rawUrl: string) => {
      const cat = catalogResponse(String(rawUrl));
      if (cat) return Promise.resolve(cat);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const Harness = () => {
      useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<Harness />);

    await act(async () => {
      void eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });

    const controller = ttsSessionManager.getActiveSession()?.controller as EventTarget;
    expect(controller).toBeTruthy();

    // Book without narration: ttsUseNarration stays undefined.
    await act(async () => {
      controller.dispatchEvent(
        new CustomEvent('tts-voice-committed', {
          detail: { voiceId: 'local-qwen3:Serena', lang: 'zh-CN', hasNarration: false },
        }),
      );
      await flush(3);
    });
    expect(mockViewSettings.ttsVoice).toBe('local-qwen3:Serena');
    expect(mockViewSettings.ttsUseNarration).toBeUndefined();

    // Narrated book picking narrator -> true.
    await act(async () => {
      controller.dispatchEvent(
        new CustomEvent('tts-voice-committed', {
          detail: { voiceId: 'media-overlay', lang: 'zh-CN', hasNarration: true },
        }),
      );
      await flush(3);
    });
    expect(mockViewSettings.ttsVoice).toBe('media-overlay');
    expect(mockViewSettings.ttsUseNarration).toBe(true);

    // Narrated book picking synthetic voice -> false.
    await act(async () => {
      controller.dispatchEvent(
        new CustomEvent('tts-voice-committed', {
          detail: { voiceId: 'local-qwen3:Serena', lang: 'zh-CN', hasNarration: true },
        }),
      );
      await flush(3);
    });
    expect(mockViewSettings.ttsVoice).toBe('local-qwen3:Serena');
    expect(mockViewSettings.ttsUseNarration).toBe(false);
  });
});
