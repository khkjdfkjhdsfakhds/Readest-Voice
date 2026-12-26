import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TTSClient, TTSMessageEvent } from '@/services/tts/TTSClient';
import type { CustomTTSService } from '@/types/customTTS';
import type { FoliateView } from '@/types/view';
import { FakeAudioContext } from './tts-fake-audio';

const { fetchMock, edgeSynthesizeMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  edgeSynthesizeMock: vi.fn(),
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
        { id: 'en-US-AriaNeural', name: 'Aria', lang: 'en-US' },
        { id: 'fr-FR-DeniseNeural', name: 'Denise', lang: 'fr-FR' },
      ];
      create = vi.fn().mockResolvedValue(new Response());
      createAudioData = vi.fn((payload: { voice: string; text: string }, signal?: AbortSignal) =>
        edgeSynthesizeMock(payload, signal),
      );
    },
  };
});

const stubEngine = (name: string): TTSClient => ({
  name,
  initialized: false,
  init: vi.fn().mockResolvedValue(false),
  shutdown: vi.fn().mockResolvedValue(undefined),
  speak: vi.fn(async function* (): AsyncGenerator<TTSMessageEvent> {}),
  pause: vi.fn().mockResolvedValue(true),
  resume: vi.fn().mockResolvedValue(true),
  stop: vi.fn().mockResolvedValue(undefined),
  setPrimaryLang: vi.fn(),
  setRate: vi.fn().mockResolvedValue(undefined),
  setPitch: vi.fn().mockResolvedValue(undefined),
  setVoice: vi.fn().mockResolvedValue(undefined),
  getAllVoices: vi.fn().mockResolvedValue([]),
  getVoices: vi.fn().mockResolvedValue([]),
  getGranularities: vi.fn().mockReturnValue(['sentence']),
  getCapabilities: vi.fn().mockReturnValue({
    wordBoundaries: false,
    mediaClock: false,
    gapControl: false,
    liveRateChange: false,
  }),
  getVoiceId: vi.fn().mockReturnValue(''),
  getSpeakingLang: vi.fn().mockReturnValue('zh-CN'),
});

vi.mock('@/services/tts/WebSpeechClient', () => ({
  WebSpeechClient: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(this, stubEngine('web-speech'));
  }),
}));
vi.mock('@/services/tts/NativeTTSClient', () => ({ NativeTTSClient: vi.fn() }));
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
vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: 'highlightFn' } }));

const parseDoc = (bodyHTML: string, lang = 'zh-CN') =>
  new DOMParser().parseFromString(
    `<!DOCTYPE html><html lang="${lang}"><body>${bodyHTML}</body></html>`,
    'text/html',
  );

const makeBookView = (bodyHTML: string, lang = 'zh-CN'): FoliateView => {
  const doc = parseDoc(bodyHTML, lang);
  return {
    book: {
      sections: [{ id: 'sec-0', createDocument: vi.fn(async () => doc) }],
    },
    renderer: {
      getContents: () => [{ doc, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } }],
      primaryIndex: 0,
    },
    language: { isCJK: lang.startsWith('zh'), canonical: lang },
    getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
    resolveCFI: vi.fn(() => ({ anchor: () => null })),
    tts: null,
  } as unknown as FoliateView;
};

const flush = async (times = 15) => {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
};

const makePresets = (): CustomTTSService[] => [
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

const voiceCatalogResponse = (url: string): Response | null => {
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
      voices: [
        { id: 'Serena', name: 'Serena', lang: 'zh-CN', gender: 'female' },
        { id: 'Vivian', name: 'Vivian', lang: 'zh-CN', gender: 'female' },
      ],
    });
  }
  if (url.includes('/engines/minimax-turbo/v1/audio/voices')) {
    return Response.json({
      voices: [{ id: 'female-shaonv', name: '少女音', lang: 'zh-CN', gender: 'female' }],
    });
  }
  return null;
};

describe('Three-state voice model (selectedVoice / pendingVoice / audibleVoice) & playback clock sync', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.clearAllMocks();
    FakeAudioContext.instances = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    edgeSynthesizeMock.mockImplementation(async () => ({
      data: new ArrayBuffer(24000),
      boundaries: [],
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps audibleVoice null during initial loading and updates it strictly on the playback clock, never during prefetch', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    // Sentence 0 is English (en-US-AriaNeural), sentence 1 is French (fr-FR-DeniseNeural).
    // Gate sentence 0 so we observe initial loading before chunk-start, then observe
    // sentence 1 prefetched while sentence 0 is still audible!
    let resolveFirst!: (res: { data: ArrayBuffer; boundaries: unknown[] }) => void;
    let firstGated = false;
    edgeSynthesizeMock.mockImplementation(async (payload: { voice: string; text: string }) => {
      if (!firstGated && payload.voice === 'en-US-AriaNeural') {
        firstGated = true;
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { data: new ArrayBuffer(24000), boundaries: [] };
    });

    const controller = new TTSController(
      null,
      makeBookView('<p>Hello world. <span lang="fr">Bonjour le monde.</span></p>', 'en'),
      true,
    );
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('en');
    await controller.setVoice('en-US-AriaNeural', 'en');

    const observedStates: Array<{
      selectedVoice: string | null;
      pendingVoice: string | null;
      audibleVoice: string | null;
    }> = [];
    controller.addEventListener('tts-voice-state-change', (ev) => {
      observedStates.push((ev as CustomEvent).detail);
    });

    // Before playback starts: selectedVoice is set, audibleVoice is null.
    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'en-US-AriaNeural',
      pendingVoice: null,
      audibleVoice: null,
    });

    // Start speaking: sentence 0 is still synthesizing (initial loading).
    void controller.start();
    await flush();
    expect(controller.audibleVoice).toBeNull();

    // Deliver sentence 0 audio -> sentence 0 becomes audible AND sentence 1 (French) is prefetched ahead!
    resolveFirst({ data: new ArrayBuffer(24000), boundaries: [] });
    await flush();

    // Sentence 1 (French) was already synthesized/scheduled ahead, yet sentence 0 is still audible!
    expect(edgeSynthesizeMock.mock.calls.some(([p]) => p.voice === 'fr-FR-DeniseNeural')).toBe(
      true,
    );
    expect(controller.audibleVoice).toBe('en-US-AriaNeural');
    expect(controller.getVoiceId()).toBe('en-US-AriaNeural');

    // Advance the real audio clock past sentence 0 so sentence 1 (French) becomes audible.
    const ctx = FakeAudioContext.instances[0]!;
    await ctx.advanceTo(1.2);
    await flush();
    expect(controller.audibleVoice).toBe('fr-FR-DeniseNeural');
    expect(controller.getVoiceId()).toBe('fr-FR-DeniseNeural');
    expect(observedStates.some((s) => s.audibleVoice === 'en-US-AriaNeural')).toBe(true);
    expect(observedStates.some((s) => s.audibleVoice === 'fr-FR-DeniseNeural')).toBe(true);

    // Pause clears audibleVoice while preserving selectedVoice; resume restores audibleVoice!
    await controller.pause();
    expect(controller.audibleVoice).toBeNull();
    expect(controller.selectedVoice).toBe('en-US-AriaNeural');

    await controller.resume();
    expect(controller.audibleVoice).toBe('fr-FR-DeniseNeural');

    await controller.stop();
    expect(controller.audibleVoice).toBeNull();
  });

  it('tracks character voice in audibleVoice during multi-voice narration while keeping selectedVoice on the reading voice', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { BufferedTTSClient } = await import('@/services/tts/BufferedTTSClient');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    const provider = {
      id: 'mem',
      label: 'Mem',
      init: async () => true,
      getAllVoices: async () => [
        { id: 'reader', name: 'Reader', lang: 'en-US' },
        { id: 'tom', name: 'Tom', lang: 'en-US' },
      ],
      synthesize: vi.fn(async () => ({ audio: new ArrayBuffer(24000), boundaries: [] })),
    };

    const controller = new TTSController(
      null,
      makeBookView('<p>“Go home,” said Tom.</p>', 'en'),
      true,
    );
    const client = new BufferedTTSClient(provider, controller);
    await client.init();
    controller.ttsClient = client;
    controller.ttsLang = 'en';
    controller.getRoles = () => ({
      enabled: true,
      characters: [{ id: 't', name: 'Tom', aliases: [], voices: { en: 'tom' } }],
    });
    await controller.initViewTTS(0);
    TTSUtils.setPreferredVoice(client.name, 'en', 'reader');

    void controller.start();
    await flush();

    // Chunk 0 is Tom's quote -> audibleVoice is 'tom', selectedVoice & getVoiceId stay 'reader'.
    expect(controller.audibleVoice).toBe('tom');
    expect(controller.selectedVoice).toBe('reader');
    expect(client.getVoiceId()).toBe('reader');

    // Advance playback clock to Chunk 1 ("said Tom.") -> audibleVoice switches back to 'reader'.
    const ctx = FakeAudioContext.instances[0]!;
    await ctx.advanceTo(1.2);
    await flush();
    expect(controller.audibleVoice).toBe('reader');
    expect(controller.selectedVoice).toBe('reader');

    await controller.stop();
  });

  it('latest-wins rapid switching (A -> B -> C -> A while playing) aborts prior fetches, never persists stale voices, and settles on final voice only', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    const pendingRequests: Array<{
      voice: string;
      url: string;
      signal: AbortSignal;
      resolve: (res: Response) => void;
      reject: (err: unknown) => void;
    }> = [];

    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      const catalog = voiceCatalogResponse(url);
      if (catalog) return Promise.resolve(catalog);
      const body = JSON.parse(String(init?.body ?? '{}')) as { voice: string };
      return new Promise<Response>((resolve, reject) => {
        const signal = init!.signal!;
        const entry = { voice: body.voice, url, signal, resolve, reject };
        pendingRequests.push(entry);
        signal.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const setPreferredVoiceSpy = vi.spyOn(TTSUtils, 'setPreferredVoice');
    const setPreferredClientSpy = vi.spyOn(TTSUtils, 'setPreferredClient');

    const controller = new TTSController(
      null,
      makeBookView('<p>测试快速切音色第一句。</p>', 'zh-CN'),
      true,
    );
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-voxcpm2:sweet', 'zh-CN');

    // Start playing initial voice (local-voxcpm2:sweet) and resolve its audio.
    void controller.start();
    await flush();
    expect(pendingRequests).toHaveLength(1);
    pendingRequests[0]!.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    await flush();
    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'local-voxcpm2:sweet',
      pendingVoice: null,
      audibleVoice: 'local-voxcpm2:sweet',
    });

    setPreferredVoiceSpy.mockClear();
    setPreferredClientSpy.mockClear();
    pendingRequests.length = 0;

    // Rapid consecutive switches while playing: A (qwen3:Serena) -> B (minimax:female-shaonv) -> C (Edge) -> A (qwen3:Serena)
    const p1 = controller.switchVoice('local-qwen3:Serena', 'zh-CN');
    await flush(3);
    expect(controller.pendingVoice).toBe('local-qwen3:Serena');
    expect(controller.audibleVoice).toBeNull();
    // Stale switch has NOT persisted yet!
    expect(setPreferredVoiceSpy).not.toHaveBeenCalled();

    const p2 = controller.switchVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');
    await flush(3);
    expect(controller.pendingVoice).toBe('cloud-minimax-turbo:female-shaonv');
    expect(setPreferredVoiceSpy).not.toHaveBeenCalled();

    // Gate Edge synthesis so C is also in-flight when superseded by final A,
    // and spy on Edge client's AbortSignal to verify cancellation!
    const edgeSignals: AbortSignal[] = [];
    const origEdgeSpeak = controller.ttsEdgeClient.speak.bind(controller.ttsEdgeClient);
    vi.spyOn(controller.ttsEdgeClient, 'speak').mockImplementation((ssml, sig, preload) => {
      edgeSignals.push(sig);
      return origEdgeSpeak(ssml, sig, preload);
    });
    let resolveEdgeLate!: (res: { data: ArrayBuffer; boundaries: unknown[] }) => void;
    edgeSynthesizeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEdgeLate = resolve;
        }),
    );

    const p3 = controller.switchVoice('zh-CN-XiaoxiaoNeural', 'zh-CN');
    await flush(3);
    expect(controller.pendingVoice).toBe('zh-CN-XiaoxiaoNeural');
    expect(setPreferredVoiceSpy).not.toHaveBeenCalled();

    const p4 = controller.switchVoice('local-qwen3:Serena', 'zh-CN');
    await Promise.all([p1, p2, p3, p4]);
    await flush();

    // Every earlier custom request AND Edge speak AbortSignal must have aborted!
    const earlierRequests = pendingRequests.slice(0, -1);
    for (const req of earlierRequests) {
      expect(req.signal.aborted, `stale request for ${req.voice} must abort`).toBe(true);
    }
    expect(edgeSignals.length).toBeGreaterThan(0);
    expect(edgeSignals.every((s) => s.aborted)).toBe(true);

    // Even if the cancelled Edge network call resolves late, it must NOT play or persist!
    resolveEdgeLate({ data: new ArrayBuffer(24000), boundaries: [] });
    await flush();

    // Still zero preference writes before the final voice becomes audible!
    expect(setPreferredVoiceSpy).not.toHaveBeenCalled();
    expect(controller.selectedVoice).toBe('local-voxcpm2:sweet');
    expect(controller.pendingVoice).toBe('local-qwen3:Serena');
    expect(controller.audibleVoice).toBeNull();

    // Final request (qwen3:Serena) finishes synthesizing -> becomes audible and commits ONCE!
    const finalReq = pendingRequests.at(-1)!;
    expect(finalReq.voice).toBe('Serena');
    expect(finalReq.signal.aborted).toBe(false);
    finalReq.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    await flush();

    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'local-qwen3:Serena',
      pendingVoice: null,
      audibleVoice: 'local-qwen3:Serena',
    });
    expect(TTSUtils.getPreferredClient('zh-CN')).toBe('custom-tts');
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-qwen3:Serena');
    expect(setPreferredVoiceSpy).toHaveBeenCalledTimes(1);
    expect(controller.isLocalOnlyLocked).toBe(true);
    expect(controller.lockedLocalOnlyServiceId).toBe('local-qwen3');

    await controller.stop();
  });

  it('rapid switches while paused stay paused, fire 0 synthesis calls, and persist only the final voice', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const controller = new TTSController(
      null,
      makeBookView('<p>暂停时切换音色。</p>', 'zh-CN'),
      true,
    );
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-voxcpm2:sweet', 'zh-CN');

    // Controller is paused (not playing).
    controller.state = 'paused';
    fetchMock.mockClear();
    const setPreferredVoiceSpy = vi.spyOn(TTSUtils, 'setPreferredVoice');

    // Fire A -> B -> C -> A back-to-back without awaiting intermediate switches!
    const s1 = controller.switchVoice('local-qwen3:Serena', 'zh-CN');
    const s2 = controller.switchVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');
    const s3 = controller.switchVoice('zh-CN-XiaoxiaoNeural', 'zh-CN');
    const s4 = controller.switchVoice('local-voxcpm2:gentle', 'zh-CN');
    await Promise.all([s1, s2, s3, s4]);
    await flush();

    // Must stay paused, 0 synthesis calls fired!
    expect(controller.state).toContain('paused');
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/audio/speech'))).toHaveLength(
      0,
    );
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();

    // Only final voice settled and persisted (stale intermediate switches never wrote!).
    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'local-voxcpm2:gentle',
      pendingVoice: null,
      audibleVoice: null,
    });
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-voxcpm2:gentle');
    expect(setPreferredVoiceSpy).toHaveBeenCalledTimes(1);
    expect(setPreferredVoiceSpy).toHaveBeenCalledWith(
      'custom-tts',
      'zh-CN',
      'local-voxcpm2:gentle',
    );
  });

  it('clears pendingVoice and preserves prior saved selectedVoice when a playing switch fails, while keeping local-only lock for Retry', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const controller = new TTSController(
      null,
      makeBookView('<p>切音色失败测试。</p>', 'zh-CN'),
      true,
    );
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    // Start playing Serena.
    void controller.start();
    await flush();
    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'local-qwen3:Serena',
      pendingVoice: null,
      audibleVoice: 'local-qwen3:Serena',
    });

    // Now local hub fails on voxcpm2:sweet with 404 unknown_voice.
    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(
        new Response(
          JSON.stringify({ error: { code: 'unknown_voice', message: 'Voice deleted' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });

    const errors: unknown[] = [];
    controller.addEventListener('tts-error', (ev) => errors.push((ev as CustomEvent).detail));

    await controller.switchVoice('local-voxcpm2:sweet', 'zh-CN');
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    // pendingVoice cleared, audibleVoice null, saved preference NOT overwritten by broken voice!
    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'local-qwen3:Serena',
      pendingVoice: null,
      audibleVoice: null,
    });
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-qwen3:Serena');
    expect(controller.isLocalOnlyLocked).toBe(true);
    expect(controller.lockedLocalOnlyServiceId).toBe('local-voxcpm2');
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();

    // Hub recovers -> user clicks Retry (`controller.start()`): retries local-voxcpm2:sweet and commits!
    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });
    await controller.start();
    await flush();
    expect(controller.getVoiceState()).toEqual({
      selectedVoice: 'local-voxcpm2:sweet',
      pendingVoice: null,
      audibleVoice: 'local-voxcpm2:sweet',
    });
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-voxcpm2:sweet');
    await controller.stop();
  });
});
