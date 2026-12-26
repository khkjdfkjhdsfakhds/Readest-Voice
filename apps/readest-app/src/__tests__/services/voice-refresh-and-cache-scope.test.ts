// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/utils/access', () => ({
  getSignedInToken: () => 'token',
  isCustomTTSAllowed: () => true,
}));
vi.mock('@/services/tts/providers/edge', () => ({
  EdgeSpeechProvider: class {
    id = 'edge-tts';
    label = 'Edge TTS';
    getAllVoices = async () => [];
  },
}));
vi.mock('@/services/tts/providers/readest', () => ({
  ReadestVoiceProvider: class {
    id = 'readest-tts';
    label = 'Readest Voice';
    getAllVoices = async () => [];
    init = async () => false;
    warmup = () => {};
  },
}));
vi.mock('@/services/tts/WebSpeechClient', () => ({
  WebSpeechClient: class {
    name = 'web-speech';
    initialized = false;
    init = async () => false;
    shutdown = async () => {};
    getAllVoices = async () => [];
    getVoices = async () => [];
    setPrimaryLang = () => {};
    getVoiceId = () => '';
    getSpeakingLang = () => 'zh-CN';
  },
}));
vi.mock('@/services/tts/EdgeTTSClient', () => ({
  DEFAULT_SENTENCE_GAP_SEC: 0.15,
  EdgeTTSClient: class {
    name = 'edge-tts';
    initialized = false;
    init = async () => false;
    shutdown = async () => {};
    getAllVoices = async () => [];
    getVoices = async () => [];
    setPrimaryLang = () => {};
    getVoiceId = () => '';
    getSpeakingLang = () => 'zh-CN';
  },
}));
vi.mock('@/services/tts/NativeTTSClient', () => ({ NativeTTSClient: vi.fn() }));
vi.mock('foliate-js/overlayer.js', () => ({ Overlayer: { highlight: 'highlightFn' } }));

import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import {
  CachingProvider,
  type TTSCacheEntry,
  type TTSCacheStore,
} from '@/services/tts/providers/cache';
import { FakeAudioContext } from './tts-fake-audio';
import {
  OPENAI_TTS_VOICES,
  OpenAICompatibleSpeechProvider,
} from '@/services/tts/providers/openaiCompatible';
import { TTSController } from '@/services/tts/TTSController';
import { loadVoiceLibrary } from '@/services/tts/voiceLibrary';
import type { CustomTTSService } from '@/types/customTTS';
import type { FoliateView } from '@/types/view';

const voxcpmService: CustomTTSService = {
  id: 'local-voxcpm2',
  name: '本机离线 · VoxCPM2 48kHz',
  baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
  apiKey: 'local',
  model: 'voxcpm2',
  responseFormat: 'wav',
  addedAt: 1,
  updatedAt: 1,
};

const qwenService: CustomTTSService = {
  id: 'local-qwen3',
  name: '本机离线 · 千问 Qwen3-TTS',
  baseUrl: 'http://127.0.0.1:18765/engines/qwen3/v1',
  apiKey: 'local',
  model: 'qwen3',
  responseFormat: 'wav',
  addedAt: 1,
  updatedAt: 1,
};

const makeMemoryCacheStore = (): TTSCacheStore & { entries: Map<string, TTSCacheEntry> } => {
  const entries = new Map<string, TTSCacheEntry>();
  return {
    entries,
    get: async (key) => {
      const hit = entries.get(key);
      return hit ? { ...hit, audio: hit.audio.slice(0) } : null;
    },
    put: async (key, entry) => {
      entries.set(key, { ...entry, audio: entry.audio.slice(0) });
    },
  };
};

const fakeView = {
  renderer: { primaryIndex: 0, getContents: vi.fn().mockReturnValue([]) },
  book: { sections: [] },
  language: { isCJK: true },
  tts: null,
} as unknown as FoliateView;

describe('Local hub voice parsing, cacheScope version busting, offline handling, and force-refresh sync', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
  });

  it('parses gender and version from local hub /audio/voices responses', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        engine: 'voxcpm2',
        model: 'voxcpm2',
        voices: [
          {
            id: 'voxcpm2_girl_sweet',
            name: '清甜少女音',
            lang: 'zh-CN',
            gender: 'female',
            version: 'sha256-aaa111',
          },
          {
            id: 'custom_mystery',
            name: '自定义神秘音',
            lang: 'zh-CN',
            gender: null,
            version: 'sha256-bbb222',
          },
        ],
      }),
    );

    const provider = new OpenAICompatibleSpeechProvider(
      () => [voxcpmService],
      async () => true,
    );
    const voices = await provider.getAllVoices();

    expect(voices).toEqual([
      expect.objectContaining({
        id: 'local-voxcpm2:voxcpm2_girl_sweet',
        name: '清甜少女音',
        lang: 'zh-CN',
        gender: 'female',
        version: 'sha256-aaa111',
        literalName: true,
      }),
      expect.objectContaining({
        id: 'local-voxcpm2:custom_mystery',
        name: '自定义神秘音',
        lang: 'zh-CN',
        version: 'sha256-bbb222',
        literalName: true,
      }),
    ]);
    expect(voices[1]!.gender).toBeUndefined();
  });

  it('includes voice version in cacheScope and invalidates stale cached audio when reference .wav/.txt changes', async () => {
    let refVersion = 'sha256-v1';
    let synthCount = 0;

    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/audio/voices')) {
        return Response.json({
          engine: 'voxcpm2',
          model: 'voxcpm2',
          voices: [
            {
              id: 'voxcpm2_girl_sweet',
              name: '清甜少女音',
              lang: 'zh-CN',
              gender: 'female',
              version: refVersion,
            },
          ],
        });
      }
      synthCount += 1;
      return new Response(new Uint8Array([synthCount, synthCount, synthCount]), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    });

    const provider = new OpenAICompatibleSpeechProvider(
      () => [voxcpmService],
      async () => true,
    );
    const store = makeMemoryCacheStore();
    const cachedProvider = new CachingProvider(provider, store);

    await cachedProvider.getAllVoices();
    const req = {
      lang: 'zh-CN',
      text: '今天天气不错。',
      voice: 'local-voxcpm2:voxcpm2_girl_sweet',
      pitch: 1,
    };

    const scopeV1 = provider.cacheScope(req);
    expect(scopeV1).toContain('sha256-v1');

    // First synthesis hits hub; replay with same version hits cache (0 extra calls).
    const first = await cachedProvider.synthesize(req, new AbortController().signal);
    const replay = await cachedProvider.synthesize(req, new AbortController().signal);
    expect(new Uint8Array(first.audio)).toEqual(new Uint8Array([1, 1, 1]));
    expect(new Uint8Array(replay.audio)).toEqual(new Uint8Array([1, 1, 1]));
    expect(synthCount).toBe(1);

    // Replace reference .wav/.txt -> hub returns new SHA-256 version; force refresh busts cache!
    refVersion = 'sha256-v2';
    await provider.refreshVoices(true);
    const scopeV2 = provider.cacheScope(req);
    expect(scopeV2).not.toBe(scopeV1);
    expect(scopeV2).toContain('sha256-v2');

    const afterReplace = await cachedProvider.synthesize(req, new AbortController().signal);
    expect(new Uint8Array(afterReplace.audio)).toEqual(new Uint8Array([2, 2, 2]));
    expect(synthCount).toBe(2);
  });

  it('never substitutes OpenAI 11 English stub voices when local hub is offline, 404, or returns empty voices', async () => {
    const provider = new OpenAICompatibleSpeechProvider(
      () => [voxcpmService, qwenService],
      async () => true,
    );

    // 1. Fresh offline cold start: network failure -> 0 OpenAI stub voices, offline flag set.
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const offlineVoices = await provider.getAllVoices();
    expect(offlineVoices).toEqual([]);
    for (const stub of OPENAI_TTS_VOICES) {
      expect(offlineVoices.some((v) => v.id.endsWith(`:${stub}`))).toBe(false);
    }
    const offlineGroups = provider.groupVoices(offlineVoices);
    expect(offlineGroups.every((g) => g.offline === true)).toBe(true);

    // 2. Hub returns 404 or 503 -> still 0 OpenAI stub voices.
    fetchMock.mockResolvedValue(new Response('Not Found', { status: 404 }));
    expect(await provider.refreshVoices(true)).toEqual([]);

    // 3. Hub comes online with 0 .wav files in voices/ -> empty list, NOT OpenAI stubs.
    fetchMock.mockResolvedValue(Response.json({ engine: 'voxcpm2', model: 'voxcpm2', voices: [] }));
    expect(await provider.refreshVoices(true)).toEqual([]);

    // 4. Hub populates voices, then later goes offline -> keeps cached local voices with offline=true.
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/engines/voxcpm2/')) {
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
    });
    const onlineVoices = await provider.refreshVoices(true);
    expect(onlineVoices.map((v) => v.id)).toEqual([
      'local-voxcpm2:voxcpm2_girl_sweet',
      'local-qwen3:Serena',
    ]);

    // Now hub stops: a new session/provider falls back to cached local voices (NOT OpenAI stubs) and marks offline.
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const nextProvider = new OpenAICompatibleSpeechProvider(
      () => [voxcpmService, qwenService],
      async () => true,
    );
    const cachedWhileOffline = await nextProvider.getAllVoices();
    expect(cachedWhileOffline.map((v) => v.id)).toEqual([
      'local-voxcpm2:voxcpm2_girl_sweet',
      'local-qwen3:Serena',
    ]);
    expect(nextProvider.groupVoices(cachedWhileOffline).every((g) => g.offline === true)).toBe(
      true,
    );
  });

  it('synchronizes force-refresh (?refresh=1) between Settings VoiceLibrary and active Player TTSController', async () => {
    let voices = [
      {
        id: 'voxcpm2_girl_sweet',
        name: '清甜少女音',
        lang: 'zh-CN',
        gender: 'female',
        version: 'v1',
      },
    ];
    fetchMock.mockImplementation(async () =>
      Response.json({ engine: 'voxcpm2', model: 'voxcpm2', voices }),
    );

    const services = () => [voxcpmService];
    const library = await loadVoiceLibrary({
      appService: null,
      customServices: services,
      customAllowed: true,
    });
    const controller = new TTSController(null, fakeView, true);
    controller.setCustomTTSServices(services);
    await controller.init();
    await controller.setLang('zh-CN');

    expect((await library.getVoices('zh-CN')).flatMap((g) => g.voices.map((v) => v.id))).toEqual([
      'local-voxcpm2:voxcpm2_girl_sweet',
    ]);
    expect((await controller.getVoices('zh-CN')).flatMap((g) => g.voices.map((v) => v.id))).toEqual(
      ['local-voxcpm2:voxcpm2_girl_sweet'],
    );

    // User drops a new custom .wav in voices/ and triggers force refresh from Settings.
    voices = [
      ...voices,
      { id: 'my_new_voice', name: '自定义女声', lang: 'zh-CN', gender: 'female', version: 'v2' },
    ];
    fetchMock.mockClear();
    await library.refreshVoices!(true);

    // Verified ?refresh=1 query param was sent to local hub.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('refresh=1'))).toBe(true);

    // BOTH Settings and Player reflect the newly added voice immediately!
    expect((await library.getVoices('zh-CN')).flatMap((g) => g.voices.map((v) => v.id))).toEqual([
      'local-voxcpm2:voxcpm2_girl_sweet',
      'local-voxcpm2:my_new_voice',
    ]);
    expect((await controller.getVoices('zh-CN')).flatMap((g) => g.voices.map((v) => v.id))).toEqual(
      ['local-voxcpm2:voxcpm2_girl_sweet', 'local-voxcpm2:my_new_voice'],
    );

    // Now user deletes the custom .wav and triggers force refresh from Player.
    voices = [voices[0]!];
    await controller.refreshVoices(true);

    expect((await controller.getVoices('zh-CN')).flatMap((g) => g.voices.map((v) => v.id))).toEqual(
      ['local-voxcpm2:voxcpm2_girl_sweet'],
    );
    expect((await library.getVoices('zh-CN')).flatMap((g) => g.voices.map((v) => v.id))).toEqual([
      'local-voxcpm2:voxcpm2_girl_sweet',
    ]);
  });

  it('P1-08: pre-decoded audio cache key includes voice version/cacheScope and evicts stale buffers on refreshVoices', async () => {
    FakeAudioContext.instances = [];
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    let refVersion = 'sha256-old-v1';
    let speechSeq = 0;

    fetchMock.mockImplementation(async (rawUrl: string) => {
      const url = String(rawUrl);
      if (url.includes('/audio/voices')) {
        return Response.json({
          engine: 'voxcpm2',
          model: 'voxcpm2',
          voices: [
            {
              id: 'voxcpm2_girl_sweet',
              name: '清甜少女音',
              lang: 'zh-CN',
              gender: 'female',
              version: refVersion,
            },
          ],
        });
      }
      speechSeq += 1;
      // Distinct length so FakeAudioContext produces distinct decoded durations (v1 = 12000 -> 0.5s, v2 = 48000 -> 2.0s)
      const byteLen = refVersion === 'sha256-old-v1' ? 12000 : 48000;
      return new Response(new ArrayBuffer(byteLen), {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      });
    });

    try {
      const provider = new OpenAICompatibleSpeechProvider(
        () => [voxcpmService],
        async () => true,
      );
      const store = makeMemoryCacheStore();
      const cachedProvider = new CachingProvider(provider, store);
      const client = new BufferedTTSClient(cachedProvider);
      await client.init();
      await client.setVoice('local-voxcpm2:voxcpm2_girl_sweet');

      const ssml =
        '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
        '<mark name="0"/>音色替换后不应播放旧预解码缓存。</speak>';

      // 1. Preload under v1 -> populates #preparedChunks with v1 decoded buffer (length 12000).
      for await (const _ev of client.speak(ssml, new AbortController().signal, true)) {
        // drain preload
      }
      await new Promise((r) => setTimeout(r, 10));
      expect(speechSeq).toBe(1);

      // 2. Replace .wav reference file -> version changes to v2; refresh catalog via ANOTHER provider instance (simulating Settings refresh!).
      refVersion = 'sha256-new-v2';
      const settingsProvider = new OpenAICompatibleSpeechProvider(
        () => [voxcpmService],
        async () => true,
      );
      await settingsProvider.refreshVoices(true);

      // 3. Now speak the preloaded SSML on client -> MUST decode the new 48000-byte v2 audio, NOT reuse stale v1 pre-decoded buffer!
      const ctx = FakeAudioContext.instances[0]!;
      const decodeSpy = vi.spyOn(ctx, 'decodeAudioData');
      const ac = new AbortController();
      for await (const ev of client.speak(ssml, ac.signal, false)) {
        if (ev.code === 'boundary') {
          ac.abort();
          break;
        }
      }

      expect(speechSeq).toBe(2);
      expect(decodeSpy.mock.calls.some(([buf]) => buf.byteLength === 48000)).toBe(true);
      await client.shutdown();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('Spec(a)(1): TTSController.init() force-refreshes local hub services (?refresh=1) once on session open', async () => {
    fetchMock.mockResolvedValue(
      Response.json({
        engine: 'voxcpm2',
        model: 'voxcpm2',
        voices: [
          {
            id: 'brand_new_wav',
            name: '新放进来的音色',
            lang: 'zh-CN',
            gender: 'female',
            version: 'v-fresh',
          },
        ],
      }),
    );

    const controller = new TTSController(null, fakeView, true);
    controller.setCustomTTSServices(() => [voxcpmService]);
    await controller.init();

    const voiceUrls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(
      voiceUrls.some(
        (u) => u.includes('/engines/voxcpm2/v1/audio/voices') && u.includes('refresh=1'),
      ),
    ).toBe(true);
    expect(controller.ttsCustomVoices.map((v) => v.id)).toEqual(['local-voxcpm2:brand_new_wav']);
  });

  it('Spec(a)(2): preserves { voices: [], offline: true } groups for uncached offline local hub services through TTSController.getVoices and VoiceLibrary.getVoices', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const controller = new TTSController(null, fakeView, true);
    controller.setCustomTTSServices(() => [voxcpmService, qwenService]);
    await controller.init();

    const playerGroups = await controller.getVoices('zh-CN');
    expect(playerGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'custom-tts:local-voxcpm2',
          voices: [],
          offline: true,
        }),
        expect.objectContaining({
          id: 'custom-tts:local-qwen3',
          voices: [],
          offline: true,
        }),
      ]),
    );

    const library = await loadVoiceLibrary({
      appService: null,
      customServices: () => [voxcpmService, qwenService],
      customAllowed: true,
    });
    const settingsGroups = await library.getVoices('zh-CN');
    expect(settingsGroups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'custom-tts:local-voxcpm2',
          voices: [],
          offline: true,
        }),
        expect.objectContaining({
          id: 'custom-tts:local-qwen3',
          voices: [],
          offline: true,
        }),
      ]),
    );
  });
});
