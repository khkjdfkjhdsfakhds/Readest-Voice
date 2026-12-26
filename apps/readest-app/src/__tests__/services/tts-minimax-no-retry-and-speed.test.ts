// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TTSClient, TTSMessageEvent } from '@/services/tts/TTSClient';
import type { CustomTTSService } from '@/types/customTTS';
import type { FoliateView } from '@/types/view';
import { FakeAudioContext } from './tts-fake-audio';

const { fetchMock, stretchCalls, cacheStoreEnabled } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  stretchCalls: [] as number[],
  cacheStoreEnabled: { value: true },
}));

vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/utils/access', () => ({
  getSignedInToken: () => 'token',
  isCustomTTSAllowed: () => true,
}));
vi.mock('@/services/tts/timeStretchWorker', () => ({
  timeStretchInWorker: vi.fn(async (samples: Float32Array, _sampleRate: number, rate: number) => {
    stretchCalls.push(rate);
    const outLen = Math.max(1, Math.round(samples.length / rate));
    return new Float32Array(outLen);
  }),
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
  getSpeakingLang: vi.fn().mockReturnValue('zh-CN'),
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
    if (!cacheStoreEnabled.value) return null;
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

import {
  clearAmbiguousBillingFailures,
  getVoiceLocalTTSPresets,
  isMiniMaxCustomService,
  type TTSPlaybackError,
  TTSVoiceFatalError,
} from '@/services/tts/localVoicePrivacy';
import { TTSController } from '@/services/tts/TTSController';

const flush = async (times = 10) => {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
};

const makeView = (ssml: string) => {
  const fakeTts = {
    start: vi.fn(() => ssml),
    resume: vi.fn(() => ssml),
    next: vi.fn(() => undefined),
    prev: vi.fn(() => undefined),
    setMark: vi.fn(() => null),
    getLastRange: vi.fn(() => null),
  };
  return {
    renderer: { primaryIndex: 0, getContents: vi.fn().mockReturnValue([]) },
    book: { sections: [] },
    language: { isCJK: true },
    tts: fakeTts,
  } as unknown as FoliateView;
};

const setupMinimaxVoices = () => {
  fetchMock.mockImplementation(async (rawUrl: string) => {
    const url = String(rawUrl);
    if (url.includes('/engines/minimax-turbo/v1/audio/voices')) {
      return Response.json({
        voices: [{ id: 'female-shaonv', name: '少女音', lang: 'zh-CN', gender: 'female' }],
      });
    }
    if (url.includes('/engines/minimax-hd/v1/audio/voices')) {
      return Response.json({
        voices: [{ id: 'female-yujie', name: '御姐音', lang: 'zh-CN', gender: 'female' }],
      });
    }
    return new Response(new ArrayBuffer(24000), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
  });
};

const speechCalls = () =>
  fetchMock.mock.calls.filter(([rawUrl]) => String(rawUrl).includes('/audio/speech'));

describe('Zero blind client-side retries on MiniMax timeouts & zero-call speed adjustments', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAmbiguousBillingFailures();
    vi.clearAllMocks();
    stretchCalls.length = 0;
    cacheStoreEnabled.value = true;
    FakeAudioContext.instances = [];
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ['cloud-minimax-turbo:female-shaonv', '/engines/minimax-turbo/v1/audio/speech'],
    ['cloud-minimax-hd:female-yujie', '/engines/minimax-hd/v1/audio/speech'],
  ])('HTTP 504 minimax_upstream_timeout on %s triggers exact 1 upstream call (no retry, no sentence skip)', async (voiceId, expectedPath) => {
    setupMinimaxVoices();
    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>第一句超时测试。' +
      '<mark name="1"/>第二句绝不能继续发送请求。</speak>';
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice(voiceId, 'zh-CN');

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'minimax_upstream_timeout',
            message: 'MiniMax upstream request timed out',
          },
        }),
        { status: 504, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });

    await controller.speak(ssml);
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    const calls = speechCalls();
    expect(calls).toHaveLength(1);
    expect(String(calls[0]![0])).toContain(expectedPath);
    expect(errors[0]).toMatchObject({
      code: 'upstream_timeout',
      status: 504,
      localOnly: false,
    });
    expect(controller.state).toBe('stop-paused');
    expect(controller.terminated).toBe(false);
  });

  it('network timeout / ambiguous fetch rejection on MiniMax triggers exact 1 upstream call', async () => {
    setupMinimaxVoices();
    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>网络超时单次调用测试。</speak>';
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'));

    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });

    await controller.speak(ssml);
    await vi.waitFor(() => expect(errors).toHaveLength(1));

    expect(speechCalls()).toHaveLength(1);
    expect(controller.state).toBe('stop-paused');
  });

  it('HTTP 502 / 500 / 429 on MiniMax triggers exact 1 upstream call without blind client retry', async () => {
    for (const status of [500, 502, 429]) {
      localStorage.clear();
      setupMinimaxVoices();
      const ssml =
        '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
        `<mark name="0"/>MiniMax 状态码 ${status} 不重试。</speak>`;
      const controller = new TTSController(null, makeView(ssml), true);
      controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
      await controller.init();
      await controller.setLang('zh-CN');
      await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

      fetchMock.mockClear();
      fetchMock.mockResolvedValue(new Response('upstream failure', { status }));

      const errors: TTSPlaybackError[] = [];
      controller.addEventListener('tts-error', (ev) => {
        errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
      });

      await controller.speak(ssml);
      await vi.waitFor(() => expect(errors).toHaveLength(1));
      expect(speechCalls(), `status ${status} must only call once`).toHaveLength(1);
    }
  });

  it.each([
    ['with persistent cache store', true],
    ['without persistent cache store', false],
  ])('speed adjustments (0.5x -> 1.5x -> 2.0x -> 3.0x) apply client-side with 0 extra synthesis calls (%s)', async (_label, withCache) => {
    cacheStoreEnabled.value = withCache;
    const service: CustomTTSService = getVoiceLocalTTSPresets().find(
      (s) => s.id === 'cloud-minimax-turbo',
    )!;
    setupMinimaxVoices();
    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>调整倍速不应该重新合成音频。</speak>';
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(() => [service]);
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    await controller.speak(ssml);
    await flush();

    // Synthesized exactly once at rate 1.0.
    expect(speechCalls()).toHaveLength(1);
    expect(JSON.parse(speechCalls()[0]![1].body)).not.toHaveProperty('speed');

    // Now adjust playback speed across 0.5x, 1.5x, 2.0x, 3.0x via stop -> setRate -> start.
    for (const rate of [0.5, 1.5, 2.0, 3.0]) {
      await controller.stop();
      await controller.setRate(rate);
      await controller.start();
      await flush();
    }

    // Still EXACTLY 1 synthesis call total — 0 extra synthesis calls!
    expect(speechCalls()).toHaveLength(1);
    expect(stretchCalls).toEqual([0.5, 1.5, 2.0, 3.0]);
    await controller.stop();
  });

  it('recognizes api.minimax.cn and minimax.cn as MiniMax custom services', () => {
    expect(isMiniMaxCustomService({ id: 'direct-cn', baseUrl: 'https://api.minimax.cn/v1' })).toBe(
      true,
    );
    expect(isMiniMaxCustomService({ id: 'direct-cn-root', baseUrl: 'https://minimax.cn/v1' })).toBe(
      true,
    );
    expect(isMiniMaxCustomService({ id: 'other', baseUrl: 'https://api.openai.com/v1' })).toBe(
      false,
    );
  });

  it('P1-10: mid-body stream drop after HTTP 200 on MiniMax throws TTSVoiceFatalError with 0 retries (playback + warmSentence)', async () => {
    setupMinimaxVoices();
    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>响应头后断线测试。</speak>';
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    const brokenResponse = {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      arrayBuffer: vi.fn().mockRejectedValue(new TypeError('network connection lost mid-body')),
    } as unknown as Response;
    fetchMock.mockResolvedValue(brokenResponse);

    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });

    await controller.speak(ssml);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(speechCalls()).toHaveLength(1);
    expect(errors[0]!.code).toBe('upstream_timeout');
    expect(controller.state).toBe('stop-paused');

    // Background download warmSentence on a fresh sentence with mid-body drop MUST throw fatal error (non-retryable by TTSDownloadManager).
    await expect(
      controller.ttsCustomClient.warmSentence(0, 1, [
        { lang: 'zh-CN', text: '后台下载响应体断线测试。' },
      ]),
    ).rejects.toBeInstanceOf(TTSVoiceFatalError);
    expect(speechCalls()).toHaveLength(2);
  });

  it('P0-04: preload timeout on MiniMax prevents a 2nd paid request when playback reaches that sentence until explicit Retry clears it', async () => {
    setupMinimaxVoices();
    const para0 =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>第一段正常播放。</speak>';
    const para1 =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>第二段预读超时绝不能重复计费。</speak>';

    const controller = new TTSController(null, makeView(para0), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    let allowSuccess = false;
    fetchMock.mockImplementation(async (_rawUrl: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { input?: string };
      if (parsed.input?.includes('第二段预读超时') && !allowSuccess) {
        return new Response(
          JSON.stringify({ error: { code: 'minimax_upstream_timeout', message: 'Timed out' } }),
          { status: 504, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(new ArrayBuffer(24000), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      });
    });

    // 1. Preload para1 -> gets HTTP 504 (1 upstream call).
    const preloadErr = await controller.preloadSSML(para1, new AbortController().signal);
    expect(preloadErr?.code).toBe('upstream_timeout');
    expect(speechCalls()).toHaveLength(1);

    // 2. Normal playback reaches para1 -> MUST pause with tts-error and make 0 additional upstream calls!
    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });
    await controller.speak(para1);
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]!.code).toBe('upstream_timeout');
    expect(controller.state).toBe('stop-paused');
    expect(speechCalls()).toHaveLength(1);

    // 3. Background download for the same sentence also refuses to send a 2nd paid call!
    await expect(
      controller.ttsCustomClient.warmSentence(0, 0, [
        { lang: 'zh-CN', text: '第二段预读超时绝不能重复计费。' },
      ]),
    ).rejects.toBeInstanceOf(TTSVoiceFatalError);
    expect(speechCalls()).toHaveLength(1);

    // 4. Explicit user Retry clears ONLY that sentence's failure record and allows a fresh request to succeed.
    allowSuccess = true;
    controller.clearLastError({ clearBillingFailures: true });
    await controller.speak(para1);
    await flush();
    expect(speechCalls()).toHaveLength(2);
    await controller.stop();
  });

  it('P0-04 (disk cache off): cross-paragraph MiniMax preload reuses preloaded audio on playback with 0 duplicate synthesis calls', async () => {
    setupMinimaxVoices();
    const para1 =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>关闭磁盘缓存时预读后正式播放只能发一次请求。</speak>';

    const controller = new TTSController(null, makeView(para1), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    // 1. Cross-paragraph preload synthesizes para1 once.
    const preloadErr = await controller.preloadSSML(para1, new AbortController().signal);
    expect(preloadErr).toBeNull();
    expect(speechCalls()).toHaveLength(1);

    // 2. Normal playback reaches para1 -> consumes preloaded audio, 0 extra MiniMax calls!
    await controller.speak(para1);
    await flush();
    expect(speechCalls()).toHaveLength(1);
    await controller.stop();
  });

  it('P0-04 (concurrent, disk cache off): live playback joins an IN-FLIGHT MiniMax preload and sends only 1 upstream call even if preload signal aborts', async () => {
    setupMinimaxVoices();
    const para1 =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>短段切换时并发共享进行中的预读请求。</speak>';

    const controller = new TTSController(null, makeView(para1), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    let resolveInflight!: (res: Response) => void;
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveInflight = resolve;
        }),
    );

    // 1. Cross-paragraph preload starts and is STILL IN-FLIGHT (not resolved yet!).
    const preloadAbort = new AbortController();
    const preloadPromise = controller.preloadSSML(para1, preloadAbort.signal);
    await vi.waitFor(() => expect(speechCalls()).toHaveLength(1));

    // 2. Playback reaches para1 while preload is still pending -> MUST join the in-flight request!
    const speakPromise = controller.speak(para1);
    await flush(5);
    expect(speechCalls()).toHaveLength(1);

    // 3. Even if preload's abort controller fires on paragraph handover, live playback keeps the shared request alive!
    preloadAbort.abort();
    await preloadPromise;

    resolveInflight(
      new Response(new ArrayBuffer(24000), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }),
    );
    await speakPromise;
    await flush();

    // Strictly 1 upstream MiniMax call total!
    expect(speechCalls()).toHaveLength(1);
    await controller.stop();
  });

  it('P1-10: retrying one failed sentence/error does NOT clear unrelated MiniMax billing failure records', async () => {
    setupMinimaxVoices();
    const paraA =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>句子甲超时。</speak>';
    const paraB =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>句子乙超时。</speak>';

    const controller = new TTSController(null, makeView(paraA), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => {
      return new Response(
        JSON.stringify({ error: { code: 'minimax_upstream_timeout', message: 'Timed out' } }),
        { status: 504, headers: { 'Content-Type': 'application/json' } },
      );
    });

    // Both paraA and paraB fail with 504 (2 calls total).
    await controller.preloadSSML(paraA, new AbortController().signal);
    await controller.preloadSSML(paraB, new AbortController().signal);
    expect(speechCalls()).toHaveLength(2);

    // Playback hits paraA -> sets lastError to paraA's billingFailureKey.
    await controller.speak(paraA);
    await vi.waitFor(() => expect(controller.lastError?.billingFailureKey).toBeTruthy());

    // Retry clears ONLY paraA's key.
    controller.clearLastError({ clearBillingFailures: true });

    // paraB MUST STILL refuse to issue a 2nd paid call!
    await controller.speak(paraB);
    await flush();
    expect(speechCalls()).toHaveLength(2);
    await controller.stop();
  });

  it('P1-02: external stop() arriving while switchVoice is stopping cancels the switch and never restarts playback', async () => {
    setupMinimaxVoices();
    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
      '<mark name="0"/>切换中断停止测试。</speak>';
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(() => getVoiceLocalTTSPresets());
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('cloud-minimax-turbo:female-shaonv', 'zh-CN');

    let releaseInnerStop!: () => void;
    const origClientStop = controller.ttsClient.stop.bind(controller.ttsClient);
    let intercepted = false;
    vi.spyOn(controller.ttsClient, 'stop').mockImplementation(async (handover?: boolean) => {
      if (!intercepted) {
        intercepted = true;
        await new Promise<void>((resolve) => {
          releaseInnerStop = resolve;
        });
      }
      return origClientStop(handover);
    });
    const startSpy = vi.spyOn(controller, 'start');

    const switchPromise = controller.switchVoice('cloud-minimax-hd:female-shaonv', 'zh-CN', {
      resume: true,
    });
    await vi.waitFor(() => expect(typeof releaseInnerStop).toBe('function'));

    // External user Stop arrives right while switchVoice is inside its internal stop!
    const externalStop = controller.stop(false);
    releaseInnerStop();
    const [switched] = await Promise.all([switchPromise, externalStop]);

    expect(switched).toBe(false);
    expect(startSpy).not.toHaveBeenCalled();
  });
});
