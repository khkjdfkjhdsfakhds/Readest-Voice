// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TTSClient, TTSMessageEvent } from '@/services/tts/TTSClient';
import type { CustomTTSService } from '@/types/customTTS';
import type { FoliateView } from '@/types/view';

const SENTINEL_BOOK_TEXT = '机密个人日记_PRIVACY_SENTINEL_94812';

const {
  fetchMock,
  edgeSpeakSpy,
  edgeInitSpy,
  edgeWarmSpy,
  webSpeakSpy,
  readestSynthesizeSpy,
  audioPlayMock,
} = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  edgeSpeakSpy: vi.fn(),
  edgeInitSpy: vi.fn(),
  edgeWarmSpy: vi.fn(),
  webSpeakSpy: vi.fn(),
  readestSynthesizeSpy: vi.fn(),
  audioPlayMock: {
    schedule: vi.fn(),
  },
}));

vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/utils/access', () => ({
  getSignedInToken: () => 'token',
  isCustomTTSAllowed: () => true,
}));

// Minimal WebAudioPlayer fake so real BufferedTTSClient runs its full scheduler,
// retries, voice resolution, and playback lifecycle without needing real WebAudio.
vi.mock('@/services/tts/WebAudioPlayer', () => ({
  startAudioKeepAlive: vi.fn(),
  stopAudioKeepAlive: vi.fn(),
  WebAudioPlayer: class FakeWebAudioPlayer {
    #gen = 0;
    #onEvent: ((ev: { type: string; chunkIndex?: number; message?: string }) => void) | null = null;
    #chunkCount = 0;
    startSession(onEvent: (ev: { type: string; chunkIndex?: number; message?: string }) => void) {
      this.#gen += 1;
      this.#onEvent = onEvent;
      this.#chunkCount = 0;
      return this.#gen;
    }
    async ensureContext() {}
    async pauseContext() {}
    async resumeContext() {}
    async waitUntilReady(gen: number) {
      return gen === this.#gen;
    }
    async decode() {
      const samples = new Float32Array(2400).fill(0.2);
      return {
        sampleRate: 24000,
        length: samples.length,
        duration: 0.1,
        getChannelData: () => samples,
        copyToChannel: () => {},
      };
    }
    async createMonoBuffer(samples: Float32Array, sampleRate: number) {
      return {
        sampleRate,
        length: samples.length,
        duration: samples.length / sampleRate,
        getChannelData: () => samples,
        copyToChannel: () => {},
      };
    }
    scheduleChunk(gen: number) {
      if (gen !== this.#gen) return;
      const idx = this.#chunkCount++;
      audioPlayMock.schedule(idx);
      queueMicrotask(() => {
        if (gen !== this.#gen) return;
        this.#onEvent?.({ type: 'chunk-start', chunkIndex: idx });
      });
    }
    endSession(gen: number) {
      if (gen !== this.#gen) return;
      queueMicrotask(() => {
        if (gen !== this.#gen) return;
        this.#onEvent?.({ type: 'session-end' });
      });
    }
    getPlaybackPosition() {
      return null;
    }
    abortSession() {
      this.#gen += 1;
      this.#onEvent = null;
    }
    async shutdown() {
      this.abortSession();
    }
  },
}));

const makeSpyEngine = (
  name: string,
  voices: Array<{ id: string; name: string; lang: string }>,
  speakSpy: (ssml: string) => void,
  extra: Record<string, unknown> = {},
): TTSClient => ({
  name,
  initialized: true,
  init: vi.fn().mockImplementation(async () => {
    if (name === 'edge-tts') edgeInitSpy();
    return true;
  }),
  shutdown: vi.fn().mockResolvedValue(undefined),
  speak: vi.fn(async function* (ssml: string): AsyncGenerator<TTSMessageEvent> {
    speakSpy(ssml);
    yield { code: 'end', message: 'spoke' };
  }),
  pause: vi.fn().mockResolvedValue(true),
  resume: vi.fn().mockResolvedValue(true),
  stop: vi.fn().mockResolvedValue(undefined),
  setPrimaryLang: vi.fn(),
  setRate: vi.fn().mockResolvedValue(undefined),
  setPitch: vi.fn().mockResolvedValue(undefined),
  setVoice: vi.fn().mockResolvedValue(undefined),
  getAllVoices: vi.fn().mockResolvedValue(voices),
  getVoices: vi
    .fn()
    .mockImplementation(async () => [{ id: name, name, engine: name, voices, disabled: false }]),
  getGranularities: vi.fn().mockReturnValue(['sentence']),
  getCapabilities: vi.fn().mockReturnValue({
    wordBoundaries: false,
    mediaClock: true,
    gapControl: true,
    liveRateChange: false,
    preloadsAudio: true,
  }),
  getVoiceId: vi.fn().mockReturnValue(voices[0]?.id ?? ''),
  getSpeakingLang: vi.fn().mockReturnValue('zh-CN'),
  ...extra,
});

vi.mock('@/services/tts/WebSpeechClient', () => ({
  WebSpeechClient: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(
      this,
      makeSpyEngine(
        'web-speech',
        [
          { id: 'web-zh', name: 'Web Chinese', lang: 'zh-CN' },
          { id: 'web-en', name: 'Web English', lang: 'en-US' },
        ],
        webSpeakSpy,
      ),
    );
  }),
}));

vi.mock('@/services/tts/EdgeTTSClient', () => ({
  DEFAULT_SENTENCE_GAP_SEC: 0.15,
  EdgeTTSClient: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(
      this,
      makeSpyEngine(
        'edge-tts',
        [
          { id: 'zh-CN-XiaoxiaoNeural', name: 'Xiaoxiao', lang: 'zh-CN' },
          { id: 'en-US-AriaNeural', name: 'Aria', lang: 'en-US' },
        ],
        edgeSpeakSpy,
        {
          providerLabel: 'Edge TTS',
          setSentenceGap: vi.fn(),
          setParagraphGap: vi.fn(),
          canDownload: () => true,
          selectDownloadVoice: vi.fn().mockResolvedValue({
            id: 'zh-CN-XiaoxiaoNeural',
            name: 'Xiaoxiao',
            lang: 'zh-CN',
          }),
          warmSentence: vi.fn().mockImplementation(async (...args: unknown[]) => {
            edgeWarmSpy(...args);
            return true;
          }),
          registerSectionManifest: vi.fn(),
          compactCache: vi.fn().mockResolvedValue(undefined),
          closeProvider: vi.fn().mockResolvedValue(undefined),
        },
      ),
    );
  }),
}));

vi.mock('@/services/tts/NativeTTSClient', () => ({ NativeTTSClient: vi.fn() }));

vi.mock('@/services/tts/providers/readest', () => ({
  ReadestVoiceProvider: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    Object.assign(this, {
      id: 'readest-tts',
      label: 'Readest Voice',
      init: async () => true,
      warmup: () => {},
      getAllVoices: async () => [
        { id: 'kokoro:af_heart', name: 'Heart', lang: 'en-US' },
        { id: 'kokoro:zf_xiaobei', name: 'Xiaobei', lang: 'zh-CN' },
      ],
      synthesize: vi.fn(async (req: unknown) => {
        readestSynthesizeSpy(req);
        return { audio: new ArrayBuffer(8), boundaries: [] };
      }),
    });
  }),
}));

vi.mock('@/services/tts/providers/bookCacheStore', () => ({
  createBookTTSCacheStore: () => ({
    canStoreDownloads: async () => true,
    get: async () => null,
    put: async () => {},
    cachedKeys: async () => new Set<string>(),
    registerSectionMarks: async () => {},
    recordMarkKey: async () => {},
    recordMarkKeys: async () => {},
    compact: async () => {},
    close: async () => {},
  }),
}));

vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: 'highlightFn' } }));

import { getVoiceLocalTTSPresets, type TTSPlaybackError } from '@/services/tts/localVoicePrivacy';
import { TTSController } from '@/services/tts/TTSController';
import { TTSUtils } from '@/services/tts/TTSUtils';

const allFourPresets = (): CustomTTSService[] => getVoiceLocalTTSPresets();

const makeSSML = (text: string, lang = 'zh-CN') =>
  `<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><mark name="0"/>${text}</speak>`;

const makeView = (ssml: string) => {
  let cursor = 0;
  const paragraphs = [ssml, makeSSML(`${SENTINEL_BOOK_TEXT}_NEXT_PARAGRAPH`, 'zh-CN')];
  const fakeTts = {
    start: vi.fn(() => {
      cursor = 0;
      return paragraphs[0];
    }),
    resume: vi.fn(() => paragraphs[cursor] ?? paragraphs[0]),
    next: vi.fn(() => {
      cursor += 1;
      return paragraphs[cursor];
    }),
    prev: vi.fn(() => {
      cursor = Math.max(0, cursor - 1);
      return paragraphs[cursor];
    }),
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

const assertZeroCloudLeaks = () => {
  expect(edgeSpeakSpy).not.toHaveBeenCalled();
  expect(edgeWarmSpy).not.toHaveBeenCalled();
  expect(webSpeakSpy).not.toHaveBeenCalled();
  expect(readestSynthesizeSpy).not.toHaveBeenCalled();

  for (const [rawUrl, init] of fetchMock.mock.calls) {
    const url = String(rawUrl);
    const body = typeof init?.body === 'string' ? init.body : '';
    const isMinimax = url.includes('/engines/minimax-');
    const isRemote =
      !url.startsWith('http://127.0.0.1:18765/engines/voxcpm2/') &&
      !url.startsWith('http://127.0.0.1:18765/engines/qwen3/');
    if (isMinimax || isRemote) {
      expect(body, `sentinel leaked to ${url}`).not.toContain(SENTINEL_BOOK_TEXT);
      expect(url, `unexpected cloud speech call to ${url}`).not.toContain('/audio/speech');
    }
  }
};

const setupOnlineHubVoices = () => {
  fetchMock.mockImplementation(async (rawUrl: string) => {
    const url = String(rawUrl);
    if (url.includes('/engines/voxcpm2/v1/audio/voices')) {
      return Response.json({
        engine: 'voxcpm2',
        model: 'voxcpm2',
        voices: [
          {
            id: 'voxcpm2_girl_sweet',
            name: '清甜少女音',
            lang: 'zh-CN',
            gender: 'female',
            version: 'v1',
          },
        ],
      });
    }
    if (url.includes('/engines/qwen3/v1/audio/voices')) {
      return Response.json({
        engine: 'qwen3',
        model: 'qwen3',
        voices: [
          {
            id: 'Serena',
            name: 'Serena · 温润女声',
            lang: 'zh-CN',
            gender: 'female',
            version: 'qwen3-v1',
          },
        ],
      });
    }
    if (url.includes('/engines/minimax-turbo/v1/audio/voices')) {
      return Response.json({
        engine: 'minimax-turbo',
        model: 'speech-2.8-turbo',
        voices: [
          { id: 'female-shaonv', name: '少女音', lang: 'zh-CN', gender: 'female', version: 'mm1' },
          {
            id: 'en-minimax',
            name: 'English Cloud',
            lang: 'en-US',
            gender: 'female',
            version: 'mm1',
          },
        ],
      });
    }
    if (url.includes('/engines/minimax-hd/v1/audio/voices')) {
      return Response.json({
        engine: 'minimax-hd',
        model: 'speech-2.8-hd',
        voices: [
          { id: 'female-yujie', name: '御姐音', lang: 'zh-CN', gender: 'female', version: 'mm1' },
        ],
      });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    });
  });
};

describe('Strict local-only fail-closed privacy lock', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pauses with local_hub_unreachable (no skip, no cloud fallback) when hub stops, and recovers on retry', async () => {
    setupOnlineHubVoices();
    const ssml = makeSSML(SENTINEL_BOOK_TEXT, 'zh-CN');
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(allFourPresets);
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('local-voxcpm2:voxcpm2_girl_sweet', 'zh-CN');

    // Now the local hub stops / becomes unreachable.
    fetchMock.mockClear();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });

    await controller.speak(ssml);
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });

    expect(errors[0]).toMatchObject({
      code: 'local_hub_unreachable',
      serviceId: 'local-voxcpm2',
      localOnly: true,
    });
    expect(controller.lastError).toMatchObject({
      code: 'local_hub_unreachable',
      localOnly: true,
    });
    expect(controller.state).toBe('stop-paused');
    expect(controller.terminated).toBe(false);
    expect(controller.ttsClient).toBe(controller.ttsCustomClient);
    // Zero cloud leaks and zero blind 3x retries when local hub is down.
    assertZeroCloudLeaks();
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/audio/speech')),
    ).toHaveLength(1);

    // Hub comes back online: user clicks Retry (`controller.start()`).
    setupOnlineHubVoices();
    await controller.start();
    await vi.waitFor(() => {
      expect(audioPlayMock.schedule).toHaveBeenCalled();
    });
    expect(controller.lastError).toBeNull();
    assertZeroCloudLeaks();
  });

  it('pauses immediately with unknown_voice on HTTP 404 unknown_voice (no sentence skip, no cloud fallback)', async () => {
    setupOnlineHubVoices();
    const ssml =
      `<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">` +
      `<mark name="0"/>${SENTINEL_BOOK_TEXT}` +
      `<mark name="1"/>第二句不应该被跳过继续请求</speak>`;
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(allFourPresets);
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('local-voxcpm2:voxcpm2_girl_sweet', 'zh-CN');

    // Reference .wav was deleted on disk -> hub strictly returns 404 unknown_voice.
    fetchMock.mockClear();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { code: 'unknown_voice', message: 'Unknown voice voxcpm2_girl_sweet' },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });

    await controller.speak(ssml);
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });

    expect(errors[0]).toMatchObject({
      code: 'unknown_voice',
      serviceId: 'local-voxcpm2',
      status: 404,
      localOnly: true,
    });
    expect(controller.state).toBe('stop-paused');
    expect(controller.terminated).toBe(false);
    // Must stop on the first sentence (no skipping to sentence 2!).
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes('/audio/speech')),
    ).toHaveLength(1);
    assertZeroCloudLeaks();
  });

  it('fails closed on language change (setLang to en) while local-qwen3 is selected instead of falling back to Edge, Web Speech, or MiniMax', async () => {
    setupOnlineHubVoices();
    const enSSML = makeSSML(`Secret English ${SENTINEL_BOOK_TEXT}`, 'en-US');
    const controller = new TTSController(null, makeView(enSSML), true);
    controller.setCustomTTSServices(allFourPresets);
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('local-qwen3:Serena', 'zh-CN');

    // Now the reader moves to an English section (MiniMax Turbo has an en-US voice, Edge & Web Speech have en-US voices!).
    fetchMock.mockClear();
    await controller.setLang('en-US');

    expect(controller.ttsClient).toBe(controller.ttsCustomClient);
    expect(controller.isLocalOnlyLocked).toBe(true);
    expect(controller.lockedLocalOnlyServiceId).toBe('local-qwen3');

    const errors: TTSPlaybackError[] = [];
    controller.addEventListener('tts-error', (ev) => {
      errors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });

    await controller.speak(enSSML);
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });

    expect(errors[0]).toMatchObject({
      code: 'local_language_mismatch',
      serviceId: 'local-qwen3',
      localOnly: true,
    });
    expect(controller.state).toBe('stop-paused');
    expect(controller.terminated).toBe(false);
    assertZeroCloudLeaks();
  });

  it('stays locked on restart when local hub is offline cold-start or selected local service was disabled', async () => {
    // Session 1: user picks local-voxcpm2.
    setupOnlineHubVoices();
    const ssml = makeSSML(SENTINEL_BOOK_TEXT, 'zh-CN');
    const first = new TTSController(null, makeView(ssml), true);
    first.setCustomTTSServices(allFourPresets);
    await first.init();
    await first.setLang('zh-CN');
    await first.setVoice('local-voxcpm2:voxcpm2_girl_sweet', 'zh-CN');

    // Scenario A: Restart cold offline with empty saved voice cache and hub down.
    localStorage.removeItem('readest-custom-tts-voices');
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const restartedOffline = new TTSController(null, makeView(ssml), true);
    restartedOffline.setCustomTTSServices(allFourPresets);
    await restartedOffline.init();
    await restartedOffline.setLang('zh-CN');

    expect(restartedOffline.ttsClient).toBe(restartedOffline.ttsCustomClient);
    expect(restartedOffline.lockedLocalOnlyServiceId).toBe('local-voxcpm2');

    const offlineErrors: TTSPlaybackError[] = [];
    restartedOffline.addEventListener('tts-error', (ev) => {
      offlineErrors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });
    await restartedOffline.speak(ssml);
    await vi.waitFor(() => {
      expect(offlineErrors).toHaveLength(1);
    });
    expect(offlineErrors[0]).toMatchObject({
      code: 'local_hub_unreachable',
      serviceId: 'local-voxcpm2',
      localOnly: true,
    });
    assertZeroCloudLeaks();

    // Scenario B: User disabled local-voxcpm2 (only cloud-minimax-turbo/hd remain enabled!).
    setupOnlineHubVoices();
    const onlyCloudServices = () =>
      allFourPresets().filter((s) => s.id !== 'local-voxcpm2' && s.id !== 'local-qwen3');
    const restartedDisabled = new TTSController(null, makeView(ssml), true);
    restartedDisabled.setCustomTTSServices(onlyCloudServices);
    await restartedDisabled.init();
    await restartedDisabled.setLang('zh-CN');

    expect(restartedDisabled.ttsClient).toBe(restartedDisabled.ttsCustomClient);
    expect(restartedDisabled.lockedLocalOnlyServiceId).toBe('local-voxcpm2');

    fetchMock.mockClear();
    const disabledErrors: TTSPlaybackError[] = [];
    restartedDisabled.addEventListener('tts-error', (ev) => {
      disabledErrors.push((ev as CustomEvent<TTSPlaybackError>).detail);
    });
    await restartedDisabled.speak(ssml);
    await vi.waitFor(() => {
      expect(disabledErrors).toHaveLength(1);
    });
    expect(disabledErrors[0]).toMatchObject({
      code: 'local_service_disabled',
      serviceId: 'local-voxcpm2',
      localOnly: true,
    });
    assertZeroCloudLeaks();
  });

  it('sends 0 cloud requests during preloadSSML / preloadNextSSML when local-only service fails', async () => {
    setupOnlineHubVoices();
    const ssml = makeSSML(SENTINEL_BOOK_TEXT, 'zh-CN');
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(allFourPresets);
    await controller.init();
    await controller.setLang('zh-CN');
    await controller.setVoice('local-voxcpm2:voxcpm2_girl_sweet', 'zh-CN');

    fetchMock.mockClear();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    await controller.preloadSSML(ssml, new AbortController().signal);
    await controller.preloadNextSSML(4);
    assertZeroCloudLeaks();
  });

  it('blocks background audio download fallback to Edge or MiniMax when local-only service is unavailable', async () => {
    // Persist user selection of local-voxcpm2.
    TTSUtils.setPreferredClient('custom-tts', 'zh-CN');
    TTSUtils.setPreferredVoice('custom-tts', 'zh-CN', 'local-voxcpm2:voxcpm2_girl_sweet');

    // Local hub is stopped -> initDownloads must throw local-only error instead of falling through to Edge!
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const ssml = makeSSML(SENTINEL_BOOK_TEXT, 'zh-CN');
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(allFourPresets);

    await expect(controller.initDownloads('zh-CN')).rejects.toMatchObject({
      name: 'TTSVoiceFatalError',
      localOnly: true,
    });
    expect(edgeInitSpy).not.toHaveBeenCalled();
    expect(edgeWarmSpy).not.toHaveBeenCalled();
    assertZeroCloudLeaks();

    // Even when local-voxcpm2 is disabled while cloud-minimax-turbo is enabled -> still fail closed!
    setupOnlineHubVoices();
    const controllerDisabled = new TTSController(null, makeView(ssml), true);
    controllerDisabled.setCustomTTSServices(() =>
      allFourPresets().filter((s) => s.id === 'cloud-minimax-turbo'),
    );
    await expect(controllerDisabled.initDownloads('zh-CN')).rejects.toMatchObject({
      name: 'TTSVoiceFatalError',
      code: 'local_service_disabled',
      localOnly: true,
    });
    expect(edgeInitSpy).not.toHaveBeenCalled();
    assertZeroCloudLeaks();

    // Mid-download failure: local-voxcpm2 initialized online, then hub returns 404 unknown_voice
    // during warmSentence -> rejects fatally with 0 Edge/MiniMax requests!
    setupOnlineHubVoices();
    const controllerMidFail = new TTSController(null, makeView(ssml), true);
    controllerMidFail.setCustomTTSServices(allFourPresets);
    await controllerMidFail.initDownloads('zh-CN');

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'unknown_voice', message: 'gone' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(
      controllerMidFail.ttsCustomClient.warmSentence(0, 0, [
        { lang: 'zh-CN', text: SENTINEL_BOOK_TEXT },
      ]),
    ).rejects.toMatchObject({
      name: 'TTSVoiceFatalError',
      code: 'unknown_voice',
      localOnly: true,
    });
    assertZeroCloudLeaks();
  });

  it('enforces privacy lock for custom-ID loopback /engines/voxcpm2 services and unlocks only on explicit switch to cloud/Edge', async () => {
    const customLocal: CustomTTSService = {
      id: 'my-local-vox',
      name: 'My Local Vox',
      baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
      apiKey: 'local',
      model: 'voxcpm2',
      responseFormat: 'wav',
      addedAt: 1,
      updatedAt: 1,
    };
    setupOnlineHubVoices();
    const ssml = makeSSML(SENTINEL_BOOK_TEXT, 'zh-CN');
    const controller = new TTSController(null, makeView(ssml), true);
    controller.setCustomTTSServices(() => [customLocal, ...allFourPresets()]);
    await controller.init();
    await controller.setLang('zh-CN');

    await controller.setVoice('my-local-vox:voxcpm2_girl_sweet', 'zh-CN');
    expect(controller.isLocalOnlyLocked).toBe(true);
    expect(controller.lockedLocalOnlyServiceId).toBe('my-local-vox');

    // Explicit switch to Edge releases the local-only lock.
    await controller.setVoice('zh-CN-XiaoxiaoNeural', 'zh-CN');
    expect(controller.isLocalOnlyLocked).toBe(false);
    expect(controller.lockedLocalOnlyServiceId).toBeNull();
    expect(controller.ttsClient).toBe(controller.ttsEdgeClient);
  });
});
