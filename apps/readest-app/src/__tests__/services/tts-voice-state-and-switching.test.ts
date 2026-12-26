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

  it('P1-02: pausing during an in-flight local->cloud switch rolls back client, local privacy lock, and pending target so Play never speaks via cloud under a local selectedVoice', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const controller = new TTSController(
      null,
      makeBookView('<p>本机切云端中途暂停测试。</p>', 'zh-CN'),
      true,
    );
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    // 1. Local Qwen3 is playing and audible.
    void controller.start();
    await flush();
    expect(controller.audibleVoice).toBe('local-qwen3:Serena');
    expect(controller.lockedLocalOnlyServiceId).toBe('local-qwen3');

    // 2. User initiates switch from local Qwen3 -> cloud Edge, but Edge is slow (not audible yet).
    let resolveEdge!: (res: { data: ArrayBuffer; boundaries: unknown[] }) => void;
    edgeSynthesizeMock.mockReset();
    edgeSynthesizeMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveEdge = resolve;
        }),
    );

    const switchPromise = controller.switchVoice('zh-CN-XiaoxiaoNeural', 'zh-CN');
    await flush(5);
    expect(controller.pendingVoice).toBe('zh-CN-XiaoxiaoNeural');
    expect(controller.audibleVoice).toBeNull();

    // 3. User clicks Pause BEFORE cloud Edge produces its first audible chunk!
    await controller.pause();
    await switchPromise;

    // Must roll back cleanly to local Qwen3 + local privacy lock!
    expect(controller.ttsClient).toBe(controller.ttsCustomClient);
    expect(controller.isLocalOnlyLocked).toBe(true);
    expect(controller.lockedLocalOnlyServiceId).toBe('local-qwen3');
    expect(controller.selectedVoice).toBe('local-qwen3:Serena');
    expect(controller.pendingVoice).toBeNull();
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-qwen3:Serena');

    // Late resolution of the cancelled Edge fetch must be ignored.
    resolveEdge({ data: new ArrayBuffer(24000), boundaries: [] });
    await flush();

    // 4. User clicks Play (`start()`) -> MUST resume on local Qwen3, NEVER Edge!
    edgeSynthesizeMock.mockClear();
    fetchMock.mockClear();
    await controller.start();
    await flush();
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();
    expect(controller.audibleVoice).toBe('local-qwen3:Serena');
    expect(controller.selectedVoice).toBe('local-qwen3:Serena');
    expect(controller.lockedLocalOnlyServiceId).toBe('local-qwen3');

    await controller.stop();
  });

  it('P1-02: pausing during an in-flight local A->local B switch rolls back client #pendingVoiceTarget so Play never speaks B while persisting A', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { TTSUtils } = await import('@/services/tts/TTSUtils');

    let gateVox = false;
    let resolveVox!: (res: Response) => void;
    fetchMock.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      const catalog = voiceCatalogResponse(url);
      if (catalog) return Promise.resolve(catalog);
      if (gateVox && url.includes('/engines/voxcpm2/')) {
        return new Promise<Response>((resolve) => {
          resolveVox = resolve;
        });
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const controller = new TTSController(
      null,
      makeBookView('<p>本机音色切换暂停回滚测试。</p>', 'zh-CN'),
      true,
    );
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    void controller.start();
    await flush();
    expect(controller.audibleVoice).toBe('local-qwen3:Serena');

    gateVox = true;
    const switchPromise = controller.switchVoice('local-voxcpm2:sweet', 'zh-CN');
    await flush(5);
    expect(controller.pendingVoice).toBe('local-voxcpm2:sweet');

    await controller.pause();
    await switchPromise;
    resolveVox(new Response(new ArrayBuffer(24000), { status: 200 }));
    await flush();

    // Resume playback -> MUST play Serena (A), NEVER sweet (B) while persisting Serena!
    gateVox = false;
    fetchMock.mockClear();
    await controller.start();
    await flush();

    const speechUrls = fetchMock.mock.calls
      .map(([u]) => String(u))
      .filter((u) => u.includes('/audio/speech'));
    expect(speechUrls.some((u) => u.includes('/engines/voxcpm2/'))).toBe(false);
    expect(controller.audibleVoice).toBe('local-qwen3:Serena');
    expect(controller.selectedVoice).toBe('local-qwen3:Serena');
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh-CN')).toBe('local-qwen3:Serena');

    await controller.stop();
  });

  it('P1-05: preloadNextSSML snapshots signal, client, and generation at entry so a voice switch during async chapter prep cancels the stale preload', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    let resolveNextDoc!: (doc: Document) => void;
    const doc0 = parseDoc('<p>第一章唯一一段。</p>', 'zh-CN');
    const doc1 = parseDoc('<p>第二章预读句子。</p>', 'zh-CN');
    const view = {
      book: {
        sections: [
          { id: 'sec-0', createDocument: vi.fn(async () => doc0) },
          {
            id: 'sec-1',
            createDocument: vi.fn(
              () =>
                new Promise<Document>((resolve) => {
                  resolveNextDoc = resolve;
                }),
            ),
          },
        ],
      },
      renderer: {
        getContents: () => [{ doc: doc0, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } }],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');
    // Position iterator on the only paragraph in chapter 0 so preloadNextSSML steps into chapter 1.
    view.tts?.start();

    // Start cross-chapter preload (suspends awaiting sec-1 createDocument).
    const stalePreload = controller.preloadNextSSML(1);
    await flush(3);

    // Meanwhile user switches voice to Edge while paused -> aborts old preload & swaps client!
    edgeSynthesizeMock.mockClear();
    fetchMock.mockClear();
    await controller.switchVoice('zh-CN-XiaoxiaoNeural', 'zh-CN');

    // Now the stale chapter-1 document finishes loading.
    resolveNextDoc(doc1);
    await stalePreload;
    await flush();

    // Stale preload MUST have exited without calling the new Edge client or synthesizing chapter 1!
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('/audio/speech'))).toHaveLength(
      0,
    );
  });

  it('P2-3: discards late async section-A narration init after a newer jump to section B has already completed', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    let resolveNarrationA!: (val: string) => void;
    const doc0 = parseDoc('<p id="p0">第零章起点。</p>', 'zh-CN');
    const doc1 = parseDoc('<p id="p1">第一章旧旁白。</p>', 'zh-CN');
    const doc2 = parseDoc('<p id="p2">第二章新句子。</p>', 'zh-CN');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const view = {
      book: {
        sections: [
          {
            id: 'sec-0',
            mediaOverlay: { href: 'OEBPS/ch0.smil' },
            createDocument: vi.fn(async () => doc0),
          },
          {
            id: 'sec-1',
            mediaOverlay: { href: 'OEBPS/ch1.smil' },
            createDocument: vi.fn(async () => doc1),
          },
          {
            id: 'sec-2',
            mediaOverlay: { href: 'OEBPS/ch2.smil' },
            createDocument: vi.fn(async () => doc2),
          },
        ],
        getSize: vi.fn(() => 1024),
        resolveHref: vi.fn((href: string) => href),
        loadBlob: vi.fn(async () => new Blob([new Uint8Array(64)], { type: 'audio/mpeg' })),
        loadText: vi.fn((href: string) => {
          if (href === 'OEBPS/ch0.smil') {
            return Promise.resolve(
              '<smil xmlns="http://www.w3.org/ns/SMIL"><body><par id="par0"><text src="#p0"/><audio src="audio0.mp3" clipBegin="0s" clipEnd="2s"/></par></body></smil>',
            );
          }
          if (href === 'OEBPS/ch2.smil') {
            return Promise.resolve(
              '<smil xmlns="http://www.w3.org/ns/SMIL"><body><par id="par2"><text src="#p2"/><audio src="audio2.mp3" clipBegin="0s" clipEnd="2s"/></par></body></smil>',
            );
          }
          return new Promise<string>((resolve) => {
            resolveNarrationA = resolve;
          });
        }),
      },
      renderer: {
        getContents: () => [
          { doc: doc0, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } },
          { doc: doc1, index: 1, overlayer: { add: vi.fn(), remove: vi.fn() } },
          { doc: doc2, index: 2, overlayer: { add: vi.fn(), remove: vi.fn() } },
        ],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.useNarration = true;
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');

    // Jump to narrated section 1 (suspends awaiting ch1 SMIL load)
    const r1 = doc1.createRange();
    r1.selectNodeContents(doc1.getElementById('p1')!.firstChild!);
    const jumpA = controller.jumpToRange(r1, 1, false);
    await flush(5);

    // Rapidly jump to narrated section 2, which settles immediately
    const r2 = doc2.createRange();
    r2.selectNodeContents(doc2.getElementById('p2')!.firstChild!);
    const jumpBStatus = await controller.jumpToRange(r2, 2, false);
    expect(jumpBStatus).toBe('ok');
    const viewTtsAfterB = view.tts;

    // Now resolve late section-1 narration load -> MUST NOT overwrite section 2!
    resolveNarrationA(
      '<smil xmlns="http://www.w3.org/ns/SMIL"><body><par id="par1"><text src="#p1"/><audio src="audio1.mp3" clipBegin="0s" clipEnd="2s"/></par></body></smil>',
    );
    const jumpAStatus = await jumpA;
    await flush();

    expect(jumpAStatus).toBe('cancelled');
    expect(view.tts).toBe(viewTtsAfterB);
    expect(view.tts?.doc).toBe(doc2);
  });

  it('Round 3 P0: transitioning from narration to a local-only voice never leaks selection text to web-speech when section rebuild throws', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    let failNextCreateDoc = false;
    const doc0 = parseDoc('<p id="p0">第零章旁白。</p><p id="p1">第二句。</p>', 'zh-CN');
    const view = {
      book: {
        sections: [
          {
            id: 'sec-0',
            mediaOverlay: { href: 'OEBPS/ch0.smil' },
            createDocument: vi.fn(async () => {
              if (failNextCreateDoc) throw new Error('chapter reload failed');
              return doc0;
            }),
          },
        ],
        getSize: vi.fn(() => 1024),
        resolveHref: vi.fn((href: string) => href),
        loadBlob: vi.fn(async () => new Blob([new Uint8Array(64)], { type: 'audio/mpeg' })),
        loadText: vi.fn(() =>
          Promise.resolve(
            '<smil xmlns="http://www.w3.org/ns/SMIL"><body><par id="par0"><text src="#p0"/><audio src="audio0.mp3" clipBegin="0s" clipEnd="2s"/></par></body></smil>',
          ),
        ),
      },
      renderer: {
        getContents: () => [],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.useNarration = true;
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');

    const webSpeakSpy = vi.spyOn(controller.ttsWebClient, 'speak');
    edgeSynthesizeMock.mockClear();
    failNextCreateDoc = true;

    const switchPromise = controller.switchVoice('local-voxcpm2:sweet', 'zh-CN', { resume: true });
    const selRange = doc0.createRange();
    selRange.selectNodeContents(doc0.getElementById('p1')!.firstChild!);
    const jumpStatus = await controller.jumpToRange(selRange, 0, true);
    await switchPromise;

    expect(jumpStatus).toBe('init-failed');
    expect(webSpeakSpy).not.toHaveBeenCalled();
    expect(edgeSynthesizeMock).not.toHaveBeenCalled();
    expect(controller.isLocalOnlyLocked).toBe(true);
  });

  it('Round 3 P1-2: stopping or re-jumping while handover stop(true) is pending prevents stale selection speak from reviving playback', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc('<p id="p0">第一句。</p><p id="p1">第二句。</p>', 'zh-CN');
    const view = {
      book: {
        sections: [{ id: 'sec-0', createDocument: vi.fn(async () => doc0) }],
      },
      renderer: {
        getContents: () => [{ doc: doc0, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } }],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;
    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    let resolveHandover!: () => void;
    const origStop = controller.stop.bind(controller);
    const speakSpy = vi.spyOn(controller.ttsCustomClient, 'speak');
    vi.spyOn(controller, 'stop').mockImplementationOnce(
      (handover = false) =>
        new Promise<void>((resolve) => {
          resolveHandover = () => {
            void origStop(handover).then(resolve);
          };
        }),
    );

    const r1 = doc0.createRange();
    r1.selectNodeContents(doc0.getElementById('p0')!.firstChild!);
    const jumpPromise = controller.jumpToRange(r1, 0, true);
    await flush(5);
    expect(resolveHandover).toBeTypeOf('function');

    // User stops while #speak awaits stop(true)
    await controller.stop(false);
    resolveHandover();
    await jumpPromise;
    await flush(5);

    expect(speakSpy).not.toHaveBeenCalled();
    expect(controller.state).toBe('stopped');
  });

  it('Round 3 P3-1 / Round 4 P2-1: TTSController.shutdown() aborts pending WebSpeechClient init listener and keeps initialized=false', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');
    const { WebSpeechClient: RealWebSpeechClient } = await vi.importActual<
      typeof import('@/services/tts/WebSpeechClient')
    >('@/services/tts/WebSpeechClient');
    const mockSynth = {
      getVoices: vi.fn(() => []),
      onvoiceschanged: null as (() => void) | null,
      cancel: vi.fn(),
      speak: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
    };
    const origSynth = window.speechSynthesis;
    Object.defineProperty(window, 'speechSynthesis', { value: mockSynth, configurable: true });
    try {
      const view = {
        book: { sections: [{ id: 'sec-0', createDocument: vi.fn() }] },
        renderer: { getContents: () => [], primaryIndex: 0 },
        language: { isCJK: true, canonical: 'zh-CN' },
        getCFI: vi.fn(() => 'cfi'),
        resolveCFI: vi.fn(() => ({ anchor: () => null })),
        tts: null,
      } as unknown as FoliateView;
      const controller = new TTSController(null, view, true);
      controller.ttsWebClient = new RealWebSpeechClient(controller);
      const initPromise = controller.ttsWebClient.init();
      expect(mockSynth.onvoiceschanged).toBeTypeOf('function');
      expect(controller.ttsWebClient.initialized).toBe(false);
      expect(controller.ttsWebClient.hasPendingInit).toBe(true);

      await controller.shutdown();
      const ready = await initPromise;
      expect(ready).toBe(false);
      expect(controller.ttsWebClient.initialized).toBe(false);
      expect(controller.ttsWebClient.hasPendingInit).toBe(false);
      expect(mockSynth.onvoiceschanged).toBeNull();
    } finally {
      Object.defineProperty(window, 'speechSynthesis', { value: origSynth, configurable: true });
    }
  });

  it('Round 4 P1: jumpToRange cancels queued #loadInTurn forward() so the queued step cannot advance past the selection', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc('<p id="p0">第零章。</p>', 'zh-CN');
    const doc1 = parseDoc('<p id="p1">第一章。</p>', 'zh-CN');
    const doc2 = parseDoc('<p id="p2">第二章。</p>', 'zh-CN');
    const doc3 = parseDoc('<p id="p3">第三章。</p>', 'zh-CN');

    let resolveSlowSec1!: (doc: Document) => void;
    let currentIndex = 0;
    const sec3Spy = vi.fn(async () => doc3);

    const view = {
      book: {
        sections: [
          { id: 'sec-0', createDocument: vi.fn(async () => doc0) },
          {
            id: 'sec-1',
            createDocument: vi.fn(
              () =>
                new Promise<Document>((resolve) => {
                  resolveSlowSec1 = resolve;
                }),
            ),
          },
          { id: 'sec-2', createDocument: vi.fn(async () => doc2) },
          { id: 'sec-3', createDocument: sec3Spy },
        ],
      },
      renderer: {
        getContents: () => [
          {
            doc: [doc0, doc1, doc2, doc3][currentIndex],
            index: currentIndex,
            overlayer: { add: vi.fn(), remove: vi.fn() },
          },
        ],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    // Consume section 0 and enqueue two forward() calls behind slow section 1
    view.tts?.start();
    view.tts?.next();
    const firstForward = controller.forward(false, false);
    await flush(5);
    const secondForward = controller.forward(false, false);
    await flush(5);
    expect(resolveSlowSec1).toBeTypeOf('function');

    // User jumps to section 2 before section 1 resolves
    currentIndex = 2;
    const selRange = doc2.createRange();
    selRange.selectNodeContents(doc2.getElementById('p2')!.firstChild!);
    await controller.jumpToRange(selRange, 2, false);
    expect(view.tts?.doc).toBe(doc2);
    expect(controller.getSectionIndex()).toBe(2);

    // Release slow section 1 load; queued secondForward must also be cancelled
    resolveSlowSec1(doc1);
    await Promise.all([firstForward, secondForward]);
    await flush(10);

    expect(controller.getSectionIndex()).toBe(2);
    expect(view.tts?.doc).toBe(doc2);
    expect(sec3Spy).not.toHaveBeenCalled();
    await controller.shutdown();
  });

  it('Round 3 P2-2: late same-section async load without jumpSeq cannot overwrite newer jumpToRange view.tts', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc('<p id="p0">第零章。</p>', 'zh-CN');
    const docStale1 = parseDoc('<p id="p1-stale">旧章节文本。</p>', 'zh-CN');
    const docFresh1 = parseDoc('<p id="p1-fresh">新选区文本。</p>', 'zh-CN');

    let resolveSlowSec1!: (doc: Document) => void;
    let sec1Calls = 0;
    let currentIndex = 0;

    const view = {
      book: {
        sections: [
          { id: 'sec-0', createDocument: vi.fn(async () => doc0) },
          {
            id: 'sec-1',
            createDocument: vi.fn(() => {
              sec1Calls++;
              if (sec1Calls === 1) {
                return new Promise<Document>((resolve) => {
                  resolveSlowSec1 = resolve;
                });
              }
              return Promise.resolve(docFresh1);
            }),
          },
        ],
      },
      renderer: {
        getContents: () => [
          {
            doc: currentIndex === 0 ? doc0 : docFresh1,
            index: currentIndex,
            overlayer: { add: vi.fn(), remove: vi.fn() },
          },
        ],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    // Consume the only sentence in section 0 so forward() crosses into section 1 and awaits createDocument(1)
    view.tts?.start();
    view.tts?.next();
    const forwardPromise = controller.forward(false, false);
    await flush(5);
    expect(resolveSlowSec1).toBeTypeOf('function');

    // Before slow section-1 load settles, jumpToRange targets the SAME section 1 with fresh rendered doc
    currentIndex = 1;
    const freshRange = docFresh1.createRange();
    freshRange.selectNodeContents(docFresh1.getElementById('p1-fresh')!.firstChild!);
    await controller.jumpToRange(freshRange, 1, false);
    expect(view.tts?.doc).toBe(docFresh1);

    // Late stale section-1 load finally resolves; must be ignored and never overwrite view.tts
    resolveSlowSec1(docStale1);
    await forwardPromise;
    await flush(5);

    expect(view.tts?.doc).toBe(docFresh1);
    await controller.shutdown();
  });

  it('Round 5 P1: stale adjacent-chunk goTo resolving after jumpToRange cannot reload old chunk section', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0Chunk = parseDoc('<p id="p0">第一块。</p><p data-foliate-chunk="1"></p>', 'zh-CN');
    const doc1 = parseDoc('<p id="p1">新选区章节。</p>', 'zh-CN');

    let resolveGoTo!: () => void;
    let currentIndex = 0;
    const sec0CreateSpy = vi.fn(async () => doc0Chunk);

    const view = {
      book: {
        sections: [
          { id: 'sec-0', createDocument: sec0CreateSpy },
          { id: 'sec-1', createDocument: vi.fn(async () => doc1) },
        ],
      },
      renderer: {
        getContents: () => [
          {
            doc: currentIndex === 0 ? doc0Chunk : doc1,
            index: currentIndex,
            overlayer: { add: vi.fn(), remove: vi.fn() },
          },
        ],
        primaryIndex: 0,
        goTo: vi.fn(
          () =>
            new Promise<void>((resolve) => {
              resolveGoTo = resolve;
            }),
        ),
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    // Consume chunk 0 so forward() enters #initTTSForAdjacentChunk(1) and awaits renderer.goTo()
    view.tts?.start();
    view.tts?.next();
    sec0CreateSpy.mockClear();
    const forwardPromise = controller.forward(false, false);
    await flush(5);
    expect(resolveGoTo).toBeTypeOf('function');

    // Jump to section 1 while adjacent-chunk goTo is still suspended
    currentIndex = 1;
    const selRange = doc1.createRange();
    selRange.selectNodeContents(doc1.getElementById('p1')!.firstChild!);
    await controller.jumpToRange(selRange, 1, false);
    expect(controller.getSectionIndex()).toBe(1);
    expect(view.tts?.doc).toBe(doc1);

    // Late adjacent-chunk goTo resolves; must bail out and leave section 1 untouched
    resolveGoTo();
    await forwardPromise;
    await flush(10);

    expect(controller.getSectionIndex()).toBe(1);
    expect(view.tts?.doc).toBe(doc1);
    expect(sec0CreateSpy).not.toHaveBeenCalled();
    await controller.shutdown();
  });

  it('Round 6 P1: jumpToRange during backward narration seek prevents old #seekBy fallback from reopening stale section', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc('<p id="p0">第零章旁白。</p>', 'zh-CN');
    const doc1 = parseDoc('<p id="p1">第一章旁白。</p>', 'zh-CN');
    const doc2 = parseDoc('<p id="p2">第二章新位置。</p>', 'zh-CN');

    let resolveSlowSec0!: (doc: Document) => void;
    let sec0Calls = 0;
    const sec1Spy = vi.fn(async () => doc1);

    const view = {
      book: {
        sections: [
          {
            id: 'sec-0',
            mediaOverlay: {},
            createDocument: vi.fn(() => {
              sec0Calls++;
              if (sec0Calls === 1) {
                return new Promise<Document>((resolve) => {
                  resolveSlowSec0 = resolve;
                });
              }
              return Promise.resolve(doc0);
            }),
          },
          { id: 'sec-1', mediaOverlay: {}, createDocument: sec1Spy },
          { id: 'sec-2', createDocument: vi.fn(async () => doc2) },
        ],
        getSize: vi.fn(() => 1024),
        resolveHref: vi.fn((href: string) => href),
        loadBlob: vi.fn(async () => new Blob([new Uint8Array(64)], { type: 'audio/mpeg' })),
        loadText: vi.fn((_href: string) =>
          Promise.resolve(
            '<smil xmlns="http://www.w3.org/ns/SMIL"><body><par id="par0"><text src="#p1"/><audio src="audio1.mp3" clipBegin="0s" clipEnd="2s"/></par></body></smil>',
          ),
        ),
      },
      renderer: {
        getContents: () => [{ doc: doc2, index: 2, overlayer: { add: vi.fn(), remove: vi.fn() } }],
        primaryIndex: 1,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.useNarration = true;
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(1);

    sec1Spy.mockClear();
    const seekPromise = controller.backward(true);
    await flush(5);
    expect(resolveSlowSec0).toBeTypeOf('function');

    // User switches to local voice and jumps to section 2 while backward narration seek waits on section 0
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');
    const r2 = doc2.createRange();
    r2.selectNodeContents(doc2.getElementById('p2')!.firstChild!);
    await controller.jumpToRange(r2, 2, false);
    expect(controller.getSectionIndex()).toBe(2);
    expect(view.tts?.doc).toBe(doc2);

    resolveSlowSec0(doc0);
    await seekPromise;
    await flush(10);

    expect(controller.getSectionIndex()).toBe(2);
    expect(view.tts?.doc).toBe(doc2);
    expect(sec1Spy).not.toHaveBeenCalled();
    await controller.shutdown();
  });

  it('Round 6 P2-1: switching voice while PDF #stepPage is loading still speaks the arriving page with the new voice', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    const speechUrls: string[] = [];
    fetchMock.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      const catalog = voiceCatalogResponse(url);
      if (catalog) return Promise.resolve(catalog);
      if (url.includes('/audio/speech')) speechUrls.push(url);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc(
      '<div class="textLayer"><p id="p0">第一页。</p><div class="endOfContent"></div></div>',
      'zh-CN',
    );
    const doc1 = parseDoc(
      '<div class="textLayer"><p id="p1">第二页。</p><div class="endOfContent"></div></div>',
      'zh-CN',
    );
    let resolvePage1!: (doc: Document) => void;

    const view = {
      book: {
        rendition: { layout: 'pre-paginated' },
        sections: [
          { id: 'p0', createDocument: vi.fn(async () => doc0) },
          {
            id: 'p1',
            createDocument: vi.fn(
              () =>
                new Promise<Document>((resolve) => {
                  resolvePage1 = resolve;
                }),
            ),
          },
        ],
      },
      renderer: {
        getContents: () => [{ doc: doc0, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } }],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');
    controller.state = 'playing';

    // Step to PDF page 1 while page 1 is slow to load (#loadingPage = true)
    const stepPromise = controller.forward(false, false);
    await flush(5);
    expect(resolvePage1).toBeTypeOf('function');

    // Switch voice mid-load while playing: start() sees #loadingPage and arms 'playing'
    const switched = await controller.switchVoice('local-voxcpm2:sweet', 'zh-CN', { resume: true });
    expect(switched).toBe(true);
    expect(controller.state).toBe('playing');

    // Page 1 finally arrives: #stepPage must speak it immediately on the new voice (voxcpm2)
    resolvePage1(doc1);
    await stepPromise;
    await flush(25);

    expect(controller.getSectionIndex()).toBe(1);
    expect(speechUrls.some((u) => u.includes('/engines/voxcpm2/v1/audio/speech'))).toBe(true);
    expect(speechUrls.some((u) => u.includes('/engines/qwen3/v1/audio/speech'))).toBe(false);
    await controller.shutdown();
  });

  it('Round 6 P2-2: jumpToRange rebuilds #tts when same sectionIndex renders a new chunk document', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    const speechBodies: string[] = [];
    fetchMock.mockImplementation((rawUrl: string, init?: RequestInit) => {
      const url = String(rawUrl);
      const catalog = voiceCatalogResponse(url);
      if (catalog) return Promise.resolve(catalog);
      if (url.includes('/audio/speech') && init?.body) {
        try {
          const parsed = JSON.parse(String(init.body)) as { input?: string };
          if (parsed.input) speechBodies.push(parsed.input);
        } catch {}
      }
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const chunk0 = parseDoc('<p id="c0">第一块旧内容。</p>', 'zh-CN');
    const chunk1 = parseDoc('<p id="c1">第二块新位置。</p>', 'zh-CN');
    let liveDoc = chunk0;

    const view = {
      book: {
        sections: [{ id: 'sec-0', createDocument: vi.fn(async () => liveDoc) }],
      },
      renderer: {
        getContents: () => [
          { doc: liveDoc, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } },
        ],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');
    expect(view.tts?.doc).toBe(chunk0);

    // User pages inside same huge section 0 to chunk 1, then triggers jumpToRange on chunk 1
    liveDoc = chunk1;
    const rangeChunk1 = chunk1.createRange();
    rangeChunk1.selectNodeContents(chunk1.getElementById('c1')!.firstChild!);
    const status = await controller.jumpToRange(rangeChunk1, 0, true);
    expect(status).toBe('ok');
    await flush(25);

    expect(view.tts?.doc).toBe(chunk1);
    expect(speechBodies.some((text) => text.includes('第二块新位置'))).toBe(true);
    await controller.shutdown();
  });

  it('Round 7 P2-1: jumpToRange clears pending #loadingPage so a subsequent switchVoice starts immediately instead of waiting on abandoned page load', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    const speechUrls: string[] = [];
    fetchMock.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      const catalog = voiceCatalogResponse(url);
      if (catalog) return Promise.resolve(catalog);
      if (url.includes('/audio/speech')) speechUrls.push(url);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc(
      '<div class="textLayer"><p id="p0">第一页。</p><div class="endOfContent"></div></div>',
      'zh-CN',
    );
    const doc1 = parseDoc(
      '<div class="textLayer"><p id="p1">第二页。</p><div class="endOfContent"></div></div>',
      'zh-CN',
    );
    const doc2 = parseDoc(
      '<div class="textLayer"><p id="p2">第三页选区。</p><div class="endOfContent"></div></div>',
      'zh-CN',
    );
    let resolvePage1!: (doc: Document) => void;

    const view = {
      book: {
        rendition: { layout: 'pre-paginated' },
        sections: [
          { id: 'p0', createDocument: vi.fn(async () => doc0) },
          {
            id: 'p1',
            createDocument: vi.fn(
              () =>
                new Promise<Document>((resolve) => {
                  resolvePage1 = resolve;
                }),
            ),
          },
          { id: 'p2', createDocument: vi.fn(async () => doc2) },
        ],
      },
      renderer: {
        getContents: () => [{ doc: doc2, index: 2, overlayer: { add: vi.fn(), remove: vi.fn() } }],
        primaryIndex: 0,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(0);
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');
    controller.state = 'playing';

    // Start slow PDF step into page 1 (#loadingPage = true)
    const stepPromise = controller.forward(false, false);
    await flush(5);
    expect(resolvePage1).toBeTypeOf('function');

    // User jumps to page 2, then immediately switches voice while page 1 is STILL unloaded
    const r2 = doc2.createRange();
    r2.selectNodeContents(doc2.getElementById('p2')!.firstChild!);
    await controller.jumpToRange(r2, 2, false);
    speechUrls.length = 0;

    const switched = await controller.switchVoice('local-voxcpm2:sweet', 'zh-CN', { resume: true });
    expect(switched).toBe(true);
    await flush(25);

    // Must already be synthesizing with voxcpm2 on page 2 BEFORE page 1 resolves!
    expect(speechUrls.some((u) => u.includes('/engines/voxcpm2/v1/audio/speech'))).toBe(true);
    expect(controller.getSectionIndex()).toBe(2);

    resolvePage1(doc1);
    await stepPromise;
    await flush(10);
    expect(controller.getSectionIndex()).toBe(2);
    await controller.shutdown();
  });

  it('Round 7 P2-2: queued second backward narration seek is cancelled if jumpToRange intervenes before dequeue', async () => {
    const { TTSController } = await import('@/services/tts/TTSController');

    fetchMock.mockImplementation((rawUrl: string) => {
      const catalog = voiceCatalogResponse(String(rawUrl));
      if (catalog) return Promise.resolve(catalog);
      return Promise.resolve(new Response(new ArrayBuffer(24000), { status: 200 }));
    });

    const doc0 = parseDoc('<p id="p0">第零章。</p>', 'zh-CN');
    const doc1 = parseDoc('<p id="p1">第一章。</p>', 'zh-CN');
    const doc2 = parseDoc('<p id="p2">第二章新位置。</p>', 'zh-CN');

    let resolveSlowSec0!: (doc: Document) => void;
    let sec0Calls = 0;

    const view = {
      book: {
        sections: [
          {
            id: 'sec-0',
            mediaOverlay: {},
            createDocument: vi.fn(() => {
              sec0Calls++;
              if (sec0Calls === 1) {
                return new Promise<Document>((resolve) => {
                  resolveSlowSec0 = resolve;
                });
              }
              return Promise.resolve(doc0);
            }),
          },
          { id: 'sec-1', mediaOverlay: {}, createDocument: vi.fn(async () => doc1) },
          { id: 'sec-2', createDocument: vi.fn(async () => doc2) },
        ],
        getSize: vi.fn(() => 1024),
        resolveHref: vi.fn((href: string) => href),
        loadBlob: vi.fn(async () => new Blob([new Uint8Array(64)], { type: 'audio/mpeg' })),
        loadText: vi.fn(() =>
          Promise.resolve(
            '<smil xmlns="http://www.w3.org/ns/SMIL"><body><par id="par0"><text src="#p0"/><audio src="audio0.mp3" clipBegin="0s" clipEnd="2s"/></par><par id="par1"><text src="#p1"/><audio src="audio1.mp3" clipBegin="0s" clipEnd="2s"/></par></body></smil>',
          ),
        ),
      },
      renderer: {
        getContents: () => [{ doc: doc2, index: 2, overlayer: { add: vi.fn(), remove: vi.fn() } }],
        primaryIndex: 1,
      },
      language: { isCJK: true, canonical: 'zh-CN' },
      getCFI: vi.fn((_index: number, range: Range) => range?.toString() ?? 'cfi'),
      resolveCFI: vi.fn(() => ({ anchor: () => null })),
      tts: null,
    } as unknown as FoliateView;

    const controller = new TTSController(null, view, true);
    controller.useNarration = true;
    controller.setCustomTTSServices(makePresets);
    await controller.init();
    await controller.initViewTTS(1);

    // Queue TWO backward narration seeks while section 0 is slow
    const seek1 = controller.backward(true);
    const seek2 = controller.backward(true);
    await flush(5);
    expect(resolveSlowSec0).toBeTypeOf('function');

    // Jump manually to local voice at section 2 while both seeks are pending/queued
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');
    const r2 = doc2.createRange();
    r2.selectNodeContents(doc2.getElementById('p2')!.firstChild!);
    await controller.jumpToRange(r2, 2, false);
    expect(controller.getSectionIndex()).toBe(2);
    expect(view.tts?.doc).toBe(doc2);

    resolveSlowSec0(doc0);
    await Promise.all([seek1, seek2]);
    await flush(10);

    expect(controller.getSectionIndex()).toBe(2);
    expect(view.tts?.doc).toBe(doc2);
    expect(sec0Calls).toBe(1);
    await controller.shutdown();
  });
});
