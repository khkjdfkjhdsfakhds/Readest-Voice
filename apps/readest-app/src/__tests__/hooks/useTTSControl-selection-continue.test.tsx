import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomTTSService } from '@/types/customTTS';
import { FakeAudioContext } from '../services/tts-fake-audio';

const {
  fetchMock,
  edgeSynthesizeMock,
  mockDownloadManager,
  mockCustomServices,
  setViewSettingsSpy,
  setTTSEnabledSpy,
  startInNextTextSpy,
  controllerInstances,
} = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  edgeSynthesizeMock: vi.fn(),
  mockDownloadManager: { restartBook: vi.fn(), cancelNonLocalDownloads: vi.fn() },
  mockCustomServices: { list: [] as CustomTTSService[] },
  setViewSettingsSpy: vi.fn(),
  setTTSEnabledSpy: vi.fn(),
  startInNextTextSpy: vi.fn(),
  controllerInstances: [] as Array<import('@/services/tts').TTSController>,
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

vi.mock('@/utils/cfi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/cfi')>();
  return {
    ...actual,
    startInNextText: (...args: Parameters<typeof actual.startInNextText>) => {
      startInNextTextSpy(...args);
      return actual.startInNextText(...args);
    },
  };
});

vi.mock('@/services/tts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/tts')>();
  class TrackedTTSController extends actual.TTSController {
    constructor(...args: ConstructorParameters<typeof actual.TTSController>) {
      super(...args);
      controllerInstances.push(this);
    }
  }
  return {
    ...actual,
    TTSController: TrackedTTSController,
  };
});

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

const parseDoc = (html: string) =>
  new DOMParser().parseFromString(
    `<!DOCTYPE html><html lang="zh-CN"><body>${html}</body></html>`,
    'text/html',
  );

let sectionDocs: Document[] = [];
let primaryIndex = 0;
const rendererEvents = new EventTarget();
const viewEvents = new EventTarget();

const mockView = {
  isConnected: true,
  addEventListener: viewEvents.addEventListener.bind(viewEvents),
  removeEventListener: viewEvents.removeEventListener.bind(viewEvents),
  book: {
    primaryLanguage: 'zh-CN',
    get sections() {
      return sectionDocs.map((doc, idx) => ({
        id: `s${idx}`,
        createDocument: async () => doc,
      }));
    },
    rendition: undefined,
  },
  renderer: {
    getContents: () =>
      sectionDocs.map((doc, idx) => ({
        index: idx,
        doc,
        overlayer: { add: vi.fn(), remove: vi.fn() },
      })),
    scrollToAnchor: vi.fn(),
    get primaryIndex() {
      return primaryIndex;
    },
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
  resolveCFI: vi.fn((cfi: string) => {
    const match = typeof cfi === 'string' ? cfi.match(/^cfi:(\d+):(.*)$/) : null;
    const idx = match ? Number(match[1]) : primaryIndex;
    const needle = match?.[2] ?? '';
    return {
      index: idx,
      anchor: (doc: Document) => {
        if (!needle || !doc?.body) return null;
        const w = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          const i = (n.textContent ?? '').indexOf(needle);
          if (i >= 0) {
            const r = doc.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + needle.length);
            return r;
          }
        }
        return null;
      },
    };
  }),
  getCFI: vi.fn((index: number, range?: Range) => `cfi:${index}:${range?.toString() ?? ''}`),
  deselect: vi.fn(),
  resolveNavigation: vi.fn(),
  goTo: vi.fn(),
  tts: null as unknown,
};

const mockProgress = {
  location: '',
  index: 0,
  range: null as Range | null,
  sectionLabel: 'Ch 1',
};

const mockViewSettings = {
  ttsLocation: null as string | null,
  ttsVoice: '' as string,
  ttsUseNarration: undefined as boolean | undefined,
  ttsRate: 1.25,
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
    setTTSEnabled: setTTSEnabledSpy,
  };
  const useReaderStore = <R,>(selector?: (s: typeof store) => R) =>
    selector ? selector(store) : store;
  useReaderStore.getState = () => store;
  return { useReaderStore };
});

vi.mock('@/store/settingsStore', () => {
  const state = {
    settings: { globalViewSettings: { ttsRate: 1.25, ttsSentenceGap: 0.15, ttsParagraphGap: 0.3 } },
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

import { useTTSControl } from '@/app/reader/hooks/useTTSControl';
import { TTSController } from '@/services/tts';
import { ttsSessionManager } from '@/services/tts/TTSSessionManager';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { eventDispatcher } from '@/utils/event';

let latestReadFromCurrentPage: (() => Promise<void>) | null = null;
const Harness = () => {
  const { handleReadFromCurrentPage } = useTTSControl({ bookKey: 'book-1' });
  latestReadFromCurrentPage = handleReadFromCurrentPage;
  return null;
};

const localOnlyPreset = (): CustomTTSService => ({
  id: 'local-voxcpm2',
  name: 'VoxCPM2',
  baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
  apiKey: 'local',
  model: 'voxcpm2',
  responseFormat: 'wav',
  addedAt: 1,
  updatedAt: 1,
});

const flush = async (times = 12) => {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
};

const rangeOfText = (doc: Document, needle: string): Range => {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    const idx = text.indexOf(needle);
    if (idx >= 0) {
      const r = doc.createRange();
      r.setStart(node, idx);
      r.setEnd(node, idx + needle.length);
      return r;
    }
  }
  throw new Error(`Text not found in doc: ${needle}`);
};

describe('TTSController jumpToRange & initViewTTS(0)', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    FakeAudioContext.instances = [];
    controllerInstances.length = 0;
    primaryIndex = 1;
    sectionDocs = [
      parseDoc('<p id="s0-p1">序章第一句。序章第二句。</p>'),
      parseDoc('<p id="s1-p1">第一章第一句。第一章第二句。</p>'),
    ];
    mockView.tts = null;
    mockCustomServices.list = [localOnlyPreset()];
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
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('initViewTTS(0) initializes section 0 even when primaryIndex is 1', async () => {
    const controller = new TTSController(null, mockView as never, false);
    await controller.initViewTTS(0);
    expect(controller.getSectionIndex()).toBe(0);
  });

  it('jumpToRange returns init-failed when section init fails and cancelled when superseded', async () => {
    fetchMock.mockImplementation((rawUrl: string) => {
      if (String(rawUrl).includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });
    const controller = new TTSController(null, mockView as never, false);
    await controller.init();
    await controller.initViewTTS(0);

    // Invalid out-of-range section -> 'init-failed' (distinct from 'cancelled').
    const failStatus = await controller.jumpToRange(null, 99, false);
    expect(failStatus).toBe('init-failed');

    // Concurrent jump supersedes the first jump -> first returns 'cancelled', second returns 'ok'.
    const r0 = rangeOfText(sectionDocs[0]!, '序章第二句');
    const r1 = rangeOfText(sectionDocs[1]!, '第一章第二句');
    const p1 = controller.jumpToRange(r0, 0, false);
    const p2 = controller.jumpToRange(r1, 1, false);
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1).toBe('cancelled');
    expect(s2).toBe('ok');
  });

  it('jumpToRange returns init-failed cleanly instead of rejecting when #initTTSForSection throws', async () => {
    primaryIndex = 0;
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');
    fetchMock.mockImplementation((rawUrl: string) => {
      if (String(rawUrl).includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });
    const onSectionChange = vi.fn(async (index: number) => {
      if (index === 1) throw new Error('section navigation failed');
    });
    const controller = new TTSController(
      null,
      mockView as never,
      false,
      undefined,
      onSectionChange,
    );
    try {
      await controller.init();
      await controller.initViewTTS(0);

      const status = await controller.jumpToRange(null, 1, false);
      expect(status).toBe('init-failed');
      expect(controller.state).toBe('stop-paused');
    } finally {
      await controller.shutdown();
    }
  });
});

describe('useTTSControl selection speak-and-continue', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    FakeAudioContext.instances = [];
    controllerInstances.length = 0;
    window.__READEST_VOICE_APP_LOCAL = true;
    primaryIndex = 0;
    sectionDocs = [
      parseDoc('<p id="p1">第一句开始。第二句被选中。</p><p id="p2">第二段继续朗读。</p>'),
      parseDoc('<p id="p3">第二章继续朗读。</p>'),
    ];
    mockView.tts = null;
    mockProgress.index = 0;
    mockProgress.range = rangeOfText(sectionDocs[0]!, '第一句开始');
    mockViewSettings.ttsLocation = null;
    mockViewSettings.ttsVoice = '';
    mockViewSettings.ttsRate = 1.25;
    mockCustomServices.list = [localOnlyPreset()];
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
    delete window.__READEST_VOICE_APP_LOCAL;
    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'book-1' });
      await flush();
    });
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('idle selection speak with index=0 starts at exact selection without startInNextText and continues across paragraphs', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    // Progress points to section 1 while user selects text in section 0!
    mockProgress.index = 1;
    mockProgress.range = rangeOfText(sectionDocs[1]!, '第二章继续朗读');
    primaryIndex = 1;

    const spokenInputs: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      spokenInputs.push(body.input);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    render(<Harness />);
    const selectedRange = rangeOfText(sectionDocs[0]!, '第二句被选中');

    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: selectedRange,
        index: 0,
      });
      await flush(30);
    });

    expect(controllerInstances).toHaveLength(1);
    expect(controllerInstances[0]!.getSectionIndex()).toBe(0);
    expect(startInNextTextSpy).not.toHaveBeenCalled();
    // Continues from the selected sentence into the next paragraph (NOT oneTime stop)!
    expect(spokenInputs[0]).toContain('第二句被选中');
    expect(spokenInputs.some((t) => t.includes('第二段继续朗读'))).toBe(true);
    expect(spokenInputs[0]).not.toContain('第一句开始');
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();
  });

  it('queues latest mid-init selection speak when init is still in flight and drains it post-init', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let resolveCatalog!: (res: Response) => void;
    const spokenInputs: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return new Promise<Response>((resolve) => {
          resolveCatalog = resolve;
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      spokenInputs.push(body.input);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    render(<Harness />);

    // Start initial playback (gated inside init() waiting on local hub /audio/voices).
    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(6);
    });
    expect(controllerInstances).toHaveLength(1);

    // Rapidly fire two selection speaks while init() is still pending — latest must win!
    const sel1 = rangeOfText(sectionDocs[0]!, '第二句被选中');
    const sel2 = rangeOfText(sectionDocs[0]!, '第二段继续朗读');
    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: sel1,
        index: 0,
      });
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: sel2,
        index: 0,
      });
    });

    expect(controllerInstances).toHaveLength(1);
    expect(spokenInputs).toEqual([]);

    // Release init() — must drain sel2 (NOT stale page start '第一句开始' or sel1).
    await act(async () => {
      resolveCatalog(
        Response.json({
          voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
        }),
      );
      await startPromise;
      await flush(25);
    });

    expect(controllerInstances).toHaveLength(1);
    expect(spokenInputs[0]).toContain('第二段继续朗读');
    expect(spokenInputs.some((t) => t.includes('第一句开始'))).toBe(false);
  });

  it('picks up a newer selection C that arrives while awaiting ttsController.setLang for selection B', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let resolveCatalog!: (res: Response) => void;
    const spokenInputs: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return new Promise<Response>((resolve) => {
          resolveCatalog = resolve;
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      spokenInputs.push(body.input);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    render(<Harness />);

    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(6);
    });
    expect(controllerInstances).toHaveLength(1);
    const controller = controllerInstances[0]!;

    // Queue selection B during init().
    const selB = rangeOfText(sectionDocs[0]!, '第二句被选中');
    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: selB,
        index: 0,
      });
    });

    // Gate controller.setLang() so selection C arrives while setLang is pending.
    let resolveSetLang!: () => void;
    const originalSetLang = controller.setLang.bind(controller);
    vi.spyOn(controller, 'setLang').mockImplementationOnce(
      (lang: string) =>
        new Promise<void>((resolve) => {
          resolveSetLang = () => {
            void originalSetLang(lang).then(resolve);
          };
        }),
    );

    await act(async () => {
      resolveCatalog(
        Response.json({
          voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
        }),
      );
      await flush(8);
    });
    expect(resolveSetLang).toBeTypeOf('function');

    // Selection C arrives while await ttsController.setLang(...) is suspended.
    const selC = rangeOfText(sectionDocs[1]!, '第二章继续朗读');
    const jumpSpy = vi.spyOn(controller, 'jumpToRange');
    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: selC,
        index: 1,
      });
    });
    expect(jumpSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveSetLang();
      await startPromise;
      await flush(25);
    });

    expect(jumpSpy).toHaveBeenCalledTimes(1);
    expect(jumpSpy.mock.calls[0]?.[1]).toBe(1);
    expect(mockViewSettings.ttsLocation).toBe('cfi:1:第二章继续朗读');
    expect(spokenInputs[0]).toContain('第二章继续朗读');
    expect(spokenInputs.some((t) => t.includes('第二句被选中'))).toBe(false);
  });

  it('invalidates queued mid-init selection speak if stopped while init is pending', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let resolveCatalog!: (res: Response) => void;
    const spokenInputs: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return new Promise<Response>((resolve) => {
          resolveCatalog = resolve;
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      spokenInputs.push(body.input);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    render(<Harness />);

    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(6);
    });

    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: rangeOfText(sectionDocs[0]!, '第二段继续朗读'),
        index: 0,
      });
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'book-1' });
    });

    await act(async () => {
      resolveCatalog(
        Response.json({
          voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
        }),
      );
      await startPromise;
      await flush(20);
    });

    expect(spokenInputs).toEqual([]);
  });

  it('active controller jumps directly via jumpToRange preserving local-only privacy lock, rate, volume, and timer, and never falls back to cloud on failure', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    const spokenInputs: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      spokenInputs.push(body.input);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const toasts: Array<{ message: string; type?: string }> = [];
    const onToast = (e: CustomEvent) => {
      toasts.push(e.detail);
    };
    eventDispatcher.on('toast', onToast);

    let hook!: ReturnType<typeof useTTSControl>;
    const ApiHarness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<ApiHarness />);

    try {
      await act(async () => {
        await eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
        await flush(25);
      });

      expect(controllerInstances).toHaveLength(1);
      const controller = controllerInstances[0]!;
      expect(controller.isLocalOnlyLocked).toBe(true);

      await act(async () => {
        hook.handleSetVolume(0.6);
        hook.handleSelectTimeout('book-1', 300);
        await flush(3);
      });
      expect(hook.ttsVolume).toBe(0.6);
      expect(hook.timeoutOption).toBe(300);

      // Jump to a selection in section 1 while active: reuses SAME controller!
      spokenInputs.length = 0;
      const jumpSpy = vi.spyOn(controller, 'jumpToRange');
      await act(async () => {
        await eventDispatcher.dispatch('tts-speak', {
          bookKey: 'book-1',
          oneTime: false,
          fromSelection: true,
          range: rangeOfText(sectionDocs[1]!, '第二章继续朗读'),
          index: 1,
        });
        await flush(25);
      });

      expect(controllerInstances).toHaveLength(1);
      expect(jumpSpy).toHaveBeenCalledWith(expect.any(Range), 1, true);
      expect(controller.isLocalOnlyLocked).toBe(true);
      expect(controller.getVolume()).toBe(0.6);
      expect(hook.timeoutOption).toBe(300);
      expect(spokenInputs.some((t) => t.includes('第二章继续朗读'))).toBe(true);
      expect(edgeSynthesizeMock).not.toHaveBeenCalled();

      // Now force jumpToRange failure ('init-failed'): MUST roll back to paused & toast, NEVER recreate a controller!
      toasts.length = 0;
      await act(async () => {
        await eventDispatcher.dispatch('tts-speak', {
          bookKey: 'book-1',
          oneTime: false,
          fromSelection: true,
          range: rangeOfText(sectionDocs[0]!, '第二句被选中'),
          index: 99,
        });
        await flush(15);
      });

      expect(controllerInstances).toHaveLength(1);
      expect(hook.isPlaying).toBe(false);
      expect(hook.isPaused).toBe(true);
      expect(toasts.some((t) => t.type === 'error')).toBe(true);
      expect(edgeSynthesizeMock).not.toHaveBeenCalled();
    } finally {
      eventDispatcher.off('toast', onToast);
    }
  });

  it('rolls back showIndicator, isPlaying, and ttsEnabled when idle start produces empty speech', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    sectionDocs = [parseDoc('<p></p>')];
    mockProgress.range = null;
    fetchMock.mockImplementation((rawUrl: string) => {
      if (String(rawUrl).includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const ApiHarness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<ApiHarness />);

    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });

    expect(hook.showIndicator).toBe(false);
    expect(hook.isPlaying).toBe(false);
    expect(setTTSEnabledSpy).toHaveBeenLastCalledWith('book-1', false);
  });

  it('preserves standard non-Voice oneTime selection behavior when isVoiceAppLocal() is false', async () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    const spokenInputs: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      spokenInputs.push(body.input);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    render(<Harness />);
    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: true,
        fromSelection: true,
        range: rangeOfText(sectionDocs[0]!, '第二句被选中'),
        index: 0,
      });
      await flush(25);
    });

    // Non-Voice oneTime speaks only the selection and stops without advancing to p2.
    expect(spokenInputs).toHaveLength(1);
    expect(spokenInputs[0]!.trim()).toBe('第二句被选中');
  });

  it('P0: never falls back to prior cloud engine when selection Speak fires during an in-flight switch to a local voice', async () => {
    TTSUtils.setPreferredClient('edge-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('edge-tts', 'zh-CN', 'zh-CN-XiaoxiaoNeural');

    const localSpokenInputs: string[] = [];
    let releaseFirstLocalFetch!: () => void;
    let blockFirstLocalFetch = false;

    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { input: string };
      localSpokenInputs.push(body.input);
      if (blockFirstLocalFetch) {
        return new Promise<Response>((resolve) => {
          releaseFirstLocalFetch = () =>
            resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
        });
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    let hook!: ReturnType<typeof useTTSControl>;
    const ApiHarness = () => {
      hook = useTTSControl({ bookKey: 'book-1' });
      return null;
    };
    render(<ApiHarness />);

    await act(async () => {
      await eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(20);
    });
    expect(edgeSynthesizeMock).toHaveBeenCalled();

    // Start switching to local-voxcpm2 while first local synthesis is blocked (uncommitted)
    edgeSynthesizeMock.mockClear();
    blockFirstLocalFetch = true;
    await act(async () => {
      await hook.handleSetVoice('local-voxcpm2:sweet', 'zh-CN', true);
      await flush(3);
    });
    expect(controllerInstances[0]!.pendingVoice).toBe('local-voxcpm2:sweet');
    expect(controllerInstances[0]!.audibleVoice).toBeNull();

    // Before first local audio becomes audible, trigger selection Speak
    blockFirstLocalFetch = false;
    const selectionSpeakPromise = act(async () => {
      await eventDispatcher.dispatch('tts-speak', {
        bookKey: 'book-1',
        oneTime: false,
        fromSelection: true,
        range: rangeOfText(sectionDocs[0]!, '第二句被选中'),
        index: 0,
      });
    });
    await flush(5);
    releaseFirstLocalFetch?.();
    await selectionSpeakPromise;
    await flush(25);

    // Cloud Edge client MUST NOT receive selection text or roll back!
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();
    expect(localSpokenInputs.some((t) => t.includes('第二句被选中'))).toBe(true);
    expect(controllerInstances[0]!.isLocalOnlyLocked).toBe(true);
  });

  it('P1: cancels initializing TTS session cleanly on unmount instead of leaving a dead session in ttsSessionManager', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let resolveCatalog!: (res: Response) => void;
    fetchMock.mockImplementation((rawUrl: string) => {
      if (String(rawUrl).includes('/audio/voices')) {
        return new Promise<Response>((resolve) => {
          resolveCatalog = resolve;
        });
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const { unmount } = render(<Harness />);
    let speakPromise!: Promise<unknown>;
    await act(async () => {
      speakPromise = eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(6);
    });

    // Unmount while controller.init() is still awaiting voice catalog fetch
    unmount();

    await act(async () => {
      resolveCatalog(
        Response.json({
          voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
        }),
      );
      await speakPromise;
      await flush(10);
    });

    expect(ttsSessionManager.getActiveSession()).toBeNull();
  });

  it('Round 3 P1-1: late init error from cancelled session A never stops or clears newer active session B', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let catalogCallCount = 0;
    let rejectCatalogA!: (err: Error) => void;
    fetchMock.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        catalogCallCount += 1;
        if (catalogCallCount === 1) {
          return new Promise<Response>((_resolve, reject) => {
            rejectCatalogA = reject;
          });
        }
        return Promise.resolve(
          Response.json({
            voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
          }),
        );
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    render(<Harness />);

    // Start session A (stalls inside init -> /audio/voices), then stop A and start session B
    let speakAPromise!: Promise<unknown>;
    await act(async () => {
      speakAPromise = eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(6);
    });
    expect(controllerInstances).toHaveLength(1);
    const controllerA = controllerInstances[0]!;
    const shutdownASpy = vi.spyOn(controllerA, 'shutdown');

    await act(async () => {
      await eventDispatcher.dispatch('tts-stop', { bookKey: 'book-1' });
      await eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(25);
    });
    expect(controllerInstances).toHaveLength(2);
    const controllerB = controllerInstances[1]!;
    const shutdownBSpy = vi.spyOn(controllerB, 'shutdown');
    expect(ttsSessionManager.getActiveSession()?.controller).toBe(controllerB);

    // Now fail A's stalled init() -> MUST NOT touch or stop B!
    await act(async () => {
      rejectCatalogA(new Error('network abort'));
      await speakAPromise.catch(() => {});
      await flush(10);
    });

    expect(ttsSessionManager.getActiveSession()?.controller).toBe(controllerB);
    expect(controllerB.terminated).toBe(false);
    expect(shutdownBSpy).not.toHaveBeenCalled();
    expect(shutdownASpy).toHaveBeenCalled();
    expect(controllerA.state).toBe('stopped');
    expect(controllerA.getSectionIndex()).toBeNull();
  });

  it('Round 5 P2-2: clicking Read from Current Page during init queues position and overrides initial start range', async () => {
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:sweet');

    let resolveCatalog!: (res: Response) => void;
    const spokenTexts: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return new Promise<Response>((resolve) => {
          resolveCatalog = resolve;
        });
      }
      if (url.includes('/audio/speech') && init?.body) {
        try {
          const body = JSON.parse(String(init.body)) as { input?: string };
          if (body.input) spokenTexts.push(body.input);
        } catch {}
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    mockProgress.index = 0;
    mockProgress.range = rangeOfText(sectionDocs[0]!, '第一句开始');

    render(<Harness />);

    // Start TTS while progress is on p1; stalls inside init -> /audio/voices
    let speakPromise!: Promise<unknown>;
    await act(async () => {
      speakPromise = eventDispatcher.dispatch('tts-speak', { bookKey: 'book-1' });
      await flush(8);
    });
    expect(resolveCatalog).toBeTypeOf('function');

    // User moves to p2 and clicks "Read from Current Page" while still initializing
    mockProgress.range = rangeOfText(sectionDocs[0]!, '第二段继续朗读');
    await act(async () => {
      await latestReadFromCurrentPage?.();
    });

    await act(async () => {
      resolveCatalog(
        Response.json({
          voices: [{ id: 'sweet', name: '清甜少女音', lang: 'zh-CN', gender: 'female' }],
        }),
      );
      await speakPromise;
      await flush(25);
    });

    expect(spokenTexts.some((t) => t.includes('第二段继续朗读'))).toBe(true);
    expect(spokenTexts.some((t) => t.includes('第一句开始'))).toBe(false);
  });
});
