import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TTSClient, TTSMessageEvent } from '@/services/tts/TTSClient';
import type { CustomTTSService } from '@/types/customTTS';
import type { FoliateView } from '@/types/view';
import { FakeAudioContext } from './tts-fake-audio';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/utils/access', () => ({
  getSignedInToken: () => 'token',
  isCustomTTSAllowed: () => true,
}));
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: () => false,
}));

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
  getSpeakingLang: vi.fn().mockReturnValue('en'),
});

vi.mock('@/services/tts/WebSpeechClient', () => ({
  WebSpeechClient: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(this, stubEngine('web-speech'));
  }),
}));
vi.mock('@/services/tts/EdgeTTSClient', () => ({
  DEFAULT_SENTENCE_GAP_SEC: 0.15,
  EdgeTTSClient: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(this, stubEngine('edge-tts'));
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

const parseDoc = (bodyHTML: string, lang = 'en') =>
  new DOMParser().parseFromString(
    `<!DOCTYPE html><html lang="${lang}"><body>${bodyHTML}</body></html>`,
    'text/html',
  );

const makeBookView = (chapters: string[], lang = 'en'): FoliateView => {
  const docs = chapters.map((html) => parseDoc(html, lang));
  return {
    book: {
      sections: docs.map((doc, idx) => ({
        id: `sec-${idx}`,
        createDocument: vi.fn(async () => doc),
      })),
    },
    renderer: {
      getContents: () => [{ doc: docs[0], index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } }],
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

const spokenInputs = (): string[] =>
  fetchMock.mock.calls
    .filter(([rawUrl]) => String(rawUrl).includes('/audio/speech'))
    .map(([, init]) => String(JSON.parse(String(init?.body ?? '{}')).input ?? '').trim());

const makeLoopbackService = (id: string, baseUrl: string, voiceId: string): CustomTTSService => ({
  id,
  name: `Local ${id}`,
  baseUrl,
  apiKey: 'local',
  model: 'voxcpm2',
  responseFormat: 'wav',
  addedAt: 1,
  updatedAt: 1,
  voices: voiceId,
});

const setupController = async (
  chapters: string[],
  service: CustomTTSService,
  voiceName: string,
  lang = 'en',
) => {
  const { TTSController } = await import('@/services/tts/TTSController');
  fetchMock.mockImplementation(async () => {
    // 1 second of audio at 24kHz
    return new Response(new ArrayBuffer(24000), {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    });
  });

  const controller = new TTSController(null, makeBookView(chapters, lang), true);
  controller.setCustomTTSServices(() => [service]);
  await controller.init();
  await controller.initViewTTS(0);
  await controller.setLang(lang);
  await controller.setVoice(`${service.id}:${voiceName}`, lang);
  fetchMock.mockClear();
  return controller;
};

describe('Unified 2-sentence lookahead cap for loopback endpoints', () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.clearAllMocks();
    FakeAudioContext.instances = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    if (originalVisibility) {
      Object.defineProperty(document, 'visibilityState', originalVisibility);
    } else {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['127.0.0.1 visible', 'http://127.0.0.1:18765/engines/voxcpm2/v1', 'visible'],
    ['127.0.0.1 hidden', 'http://127.0.0.1:18765/engines/voxcpm2/v1', 'hidden'],
    ['localhost hidden', 'http://localhost:18765/engines/qwen3/v1', 'hidden'],
  ])('caps intra-paragraph synthesis lookahead at <= 2 sentences ahead (%s)', async (_label, baseUrl, visibility) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    const service = makeLoopbackService('local-voxcpm2', baseUrl, 'sweet');
    const controller = await setupController(['<p>S0. S1. S2. S3. S4. S5.</p>'], service, 'sweet');

    void controller.start();
    await flush();

    // While S0 is audible, at most S1 and S2 (+2 ahead) may be synthesized.
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.']);

    // Advance audio clock so S0 finishes and S1 becomes audible -> unlocks S3 only.
    const ctx = FakeAudioContext.instances[0]!;
    await ctx.advanceTo(1.2);
    await flush();
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.', 'S3.']);

    // Advance audio clock so S1 finishes and S2 becomes audible -> unlocks S4 only.
    await ctx.advanceTo(2.4);
    await flush();
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.', 'S3.', 'S4.']);

    await controller.stop();
  });

  it('caps multi-paragraph preloads at <= 2 upcoming sentences ahead of the audible cursor', async () => {
    const service = makeLoopbackService(
      'local-voxcpm2',
      'http://127.0.0.1:18765/engines/voxcpm2/v1',
      'sweet',
    );
    const controller = await setupController(
      ['<p>P0.</p><p>P1.</p><p>P2.</p><p>P3.</p><p>P4.</p><p>P5.</p>'],
      service,
      'sweet',
    );

    void controller.start();
    await flush();

    // Even if preloadNextSSML(4) is triggered, total upcoming must stay <= 2 (P1, P2).
    await controller.preloadNextSSML(4);
    await flush();
    expect(spokenInputs()).toEqual(['P0.', 'P1.', 'P2.']);

    await controller.stop();
  });

  it('unifies lookahead budget across current paragraph and next paragraph as the audible cursor advances', async () => {
    const service = makeLoopbackService(
      'local-voxcpm2',
      'http://127.0.0.1:18765/engines/voxcpm2/v1',
      'sweet',
    );
    const controller = await setupController(
      ['<p>S0. S1. S2. S3.</p><p>S4. S5. S6.</p>'],
      service,
      'sweet',
    );

    void controller.start();
    await flush();
    // S0 audible -> remaining in current paragraph = 3 (S1, S2, S3) -> 0 budget for P1!
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.']);

    const ctx = FakeAudioContext.instances[0]!;
    // S1 becomes audible -> remaining in current paragraph = 2 (S2, S3) -> S3 synthesized, 0 from P1!
    await ctx.advanceTo(1.2);
    await flush();
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.', 'S3.']);

    // S2 becomes audible -> remaining in current paragraph = 1 (S3) -> budget 1 for P1 -> S4 ONLY!
    await ctx.advanceTo(2.4);
    await flush();
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.', 'S3.', 'S4.']);

    // S3 becomes audible -> remaining in current paragraph = 0 -> budget 2 for P1 -> S5 ONLY (not S6)!
    await ctx.advanceTo(3.6);
    await flush();
    expect(spokenInputs()).toEqual(['S0.', 'S1.', 'S2.', 'S3.', 'S4.', 'S5.']);

    await controller.stop();
  });

  it('caps cross-chapter preload lookahead at <= 2 upcoming sentences ahead', async () => {
    const service = makeLoopbackService(
      'local-voxcpm2',
      'http://127.0.0.1:18765/engines/voxcpm2/v1',
      'sweet',
    );
    const controller = await setupController(
      ['<p>Ch0 last.</p>', '<p>Ch1 s0. Ch1 s1. Ch1 s2.</p><p>Ch1 s3.</p>'],
      service,
      'sweet',
    );

    void controller.start();
    await flush();
    await controller.preloadNextSSML(4);
    await flush();

    // Only Ch0 last + 2 upcoming sentences from Chapter 1 (Ch1 s0, Ch1 s1). Never Ch1 s2 or Ch1 s3!
    expect(spokenInputs()).toEqual(['Ch0 last.', 'Ch1 s0.', 'Ch1 s1.']);
    await controller.stop();
  });

  it('caps prepared audio buffers at <= 2 upcoming chunks on loopback endpoints', async () => {
    const service = makeLoopbackService(
      'local-voxcpm2',
      'http://127.0.0.1:18765/engines/voxcpm2/v1',
      'sweet',
    );
    const controller = await setupController(
      ['<p>P0.</p><p>P1.</p><p>P2.</p><p>P3.</p><p>P4.</p>'],
      service,
      'sweet',
    );

    void controller.start();
    await flush();
    const ctx = FakeAudioContext.instances[0]!;
    const decodeSpy = vi.spyOn(ctx, 'decodeAudioData');
    // Preload P1..P4 directly via preloadNextSSML: at most 2 upcoming sentences synthesized & decoded.
    await controller.preloadNextSSML(4);
    await flush();
    expect(spokenInputs()).toEqual(['P0.', 'P1.', 'P2.']);
    expect(decodeSpy.mock.calls.length).toBeLessThanOrEqual(2);
    await controller.stop();
  });

  it('leaves non-loopback remote endpoints unrestricted by the loopback 2-sentence cap', async () => {
    const remoteService: CustomTTSService = {
      id: 'remote-openai',
      name: 'Remote OpenAI',
      baseUrl: 'https://tts.example.com/v1',
      apiKey: 'test-key',
      model: 'tts-1',
      voices: 'nova',
      addedAt: 1,
      updatedAt: 1,
    };
    const controller = await setupController(
      ['<p>P0.</p><p>P1.</p><p>P2.</p><p>P3.</p><p>P4.</p>'],
      remoteService,
      'nova',
    );

    void controller.start();
    await flush();

    // Default count=4 preloads P1, P2, P3, P4 on non-loopback services.
    expect(spokenInputs()).toEqual(['P0.', 'P1.', 'P2.', 'P3.', 'P4.']);
    await controller.stop();
  });
});
