// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

import {
  clearAmbiguousBillingFailures,
  CLOUD_MINIMAX_HD_SERVICE_ID,
  CLOUD_MINIMAX_TURBO_SERVICE_ID,
  isDirectMiniMaxService,
  isLocalTTSHubService,
  isMiniMaxCustomService,
  TTSVoiceFatalError,
} from '@/services/tts/localVoicePrivacy';
import {
  buildDirectMiniMaxSpeechBody,
  decodeHexAudio,
  detectMiniMaxChineseLocale,
  inferMiniMaxVoiceGender,
  minimaxSpeechEndpoint,
  minimaxVoicesEndpoint,
  parseMiniMaxVoiceCatalog,
} from '@/services/tts/providers/minimaxDirect';
import {
  OpenAICompatibleSpeechProvider,
  speechEndpoint,
} from '@/services/tts/providers/openaiCompatible';
import type { CustomTTSService } from '@/types/customTTS';

const makeDirectService = (overrides: Partial<CustomTTSService> = {}): CustomTTSService => ({
  id: CLOUD_MINIMAX_TURBO_SERVICE_ID,
  name: '云端 · MiniMax 2.8 Turbo (省额度)',
  baseUrl: 'https://api.minimax.cn',
  apiKey: 'test-key-android',
  model: 'speech-2.8-turbo',
  responseFormat: 'mp3',
  addedAt: 1,
  updatedAt: 1,
  ...overrides,
});

describe('Direct MiniMax provider for standalone Android builds', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    clearAmbiguousBillingFailures();
  });

  afterEach(() => {
    clearAmbiguousBillingFailures();
  });

  it('distinguishes direct remote MiniMax presets from 127.0.0.1 loopback hub presets', () => {
    const androidTurbo = makeDirectService();
    const androidHd = makeDirectService({
      id: CLOUD_MINIMAX_HD_SERVICE_ID,
      model: 'speech-2.8-hd',
      baseUrl: 'https://api.minimax.io',
    });
    const macHubTurbo = makeDirectService({
      baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
      apiKey: 'local',
    });

    expect(isDirectMiniMaxService(androidTurbo)).toBe(true);
    expect(isDirectMiniMaxService(androidHd)).toBe(true);
    expect(isDirectMiniMaxService(macHubTurbo)).toBe(false);

    expect(isLocalTTSHubService(androidTurbo)).toBe(false);
    expect(isLocalTTSHubService(androidHd)).toBe(false);
    expect(isLocalTTSHubService(macHubTurbo)).toBe(true);

    // Billing protection applies equally to both direct MiniMax and loopback bridge.
    expect(isMiniMaxCustomService(androidTurbo)).toBe(true);
    expect(isMiniMaxCustomService(macHubTurbo)).toBe(true);

    expect(minimaxVoicesEndpoint('https://api.minimax.cn/v1')).toBe(
      'https://api.minimax.cn/v1/get_voice',
    );
    expect(minimaxSpeechEndpoint('https://api.minimax.io/v1')).toBe(
      'https://api.minimax.io/v1/t2a_v2',
    );
    expect(speechEndpoint(androidTurbo)).toBe('https://api.minimax.cn/v1/t2a_v2');
  });

  it('filters Chinese voices cleanly and prevents "Mandarin" from matching male', () => {
    expect(detectMiniMaxChineseLocale('Chinese (Mandarin)_Wise_Women', '阅历姐姐')).toBe('zh-CN');
    expect(detectMiniMaxChineseLocale('Cantonese_GentleLady', '温柔女声')).toBe('zh-HK');
    expect(detectMiniMaxChineseLocale('English_Graceful_Lady', 'Graceful Lady')).toBeNull();
    expect(inferMiniMaxVoiceGender('Chinese (Mandarin)_Crisp_Girl', '清脆少女')).toBe('female');
    expect(
      inferMiniMaxVoiceGender('Chinese (Mandarin)_Neutral_Narrator', '旁白员'),
    ).toBeUndefined();
    expect(inferMiniMaxVoiceGender('Chinese (Mandarin)_Male_Anchor', '男主播')).toBe('male');

    const parsed = parseMiniMaxVoiceCatalog(
      {
        system_voice: [
          { voice_id: 'English_Graceful_Lady', voice_name: 'Graceful Lady' },
          { voice_id: 'Cantonese_Sweet', voice_name: '甜美港妹' },
          { voice_id: 'Chinese (Mandarin)_Crisp_Girl', voice_name: '清脆少女' },
          { voice_id: 'Chinese (Mandarin)_Wise_Women', voice_name: '阅历姐姐' },
        ],
      },
      'speech-2.8-turbo',
    );

    expect(parsed.map((v) => v.name)).toEqual([
      'Chinese (Mandarin)_Wise_Women',
      'Chinese (Mandarin)_Crisp_Girl',
      'Cantonese_Sweet',
    ]);
    expect(parsed[2]?.lang).toBe('zh-HK');
    expect(parsed[2]?.label).toBe('甜美港妹 (粤语)');
    expect(parsed.every((v) => v.version.startsWith('speech-2.8-turbo:'))).toBe(true);
  });

  it('builds rate-independent t2a_v2 payload and decodes hex audio buffers', () => {
    const body = buildDirectMiniMaxSpeechBody(
      makeDirectService({ model: 'speech-2.8-hd', responseFormat: 'mp3' }),
      'Chinese (Mandarin)_Wise_Women',
      '春天来了。',
    );
    expect(body).toEqual({
      model: 'speech-2.8-hd',
      text: '春天来了。',
      stream: false,
      voice_setting: {
        voice_id: 'Chinese (Mandarin)_Wise_Women',
        speed: 1,
        vol: 1,
        pitch: 0,
      },
      audio_setting: {
        sample_rate: 32000,
        bitrate: 128000,
        format: 'mp3',
        channel: 1,
      },
      output_format: 'hex',
    });

    const buf = decodeHexAudio('49443303');
    expect(Array.from(new Uint8Array(buf))).toEqual([0x49, 0x44, 0x33, 0x03]);
    expect(() => decodeHexAudio('not-hex!')).toThrow();
  });

  it('flags missing_key cleanly with zero network requests and no OpenAI voice fallback', async () => {
    const service = makeDirectService({ apiKey: '' });
    const provider = new OpenAICompatibleSpeechProvider(
      () => [service],
      async () => true,
    );

    const voices = await provider.getAllVoices();
    expect(voices).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    const groups = provider.groupVoices(voices);
    expect(groups).toEqual([
      expect.objectContaining({
        id: 'custom-tts:cloud-minimax-turbo',
        customServiceId: 'cloud-minimax-turbo',
        missingApiKey: true,
        voices: [],
      }),
    ]);

    await expect(
      provider.synthesize(
        {
          lang: 'zh-CN',
          text: '测试句子。',
          voice: `${CLOUD_MINIMAX_TURBO_SERVICE_ID}:Chinese (Mandarin)_Wise_Women`,
          pitch: 1,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'minimax_credentials_missing' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('marks invalid_key on HTTP 401 or base_resp 1004/2049 and never double-bills ambiguous failures', async () => {
    const service = makeDirectService({ apiKey: 'bad-key' });
    const provider = new OpenAICompatibleSpeechProvider(
      () => [service],
      async () => true,
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ base_resp: { status_code: 1004, status_msg: 'invalid key' } }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const voices = await provider.getAllVoices();
    expect(voices).toEqual([]);
    expect(provider.groupVoices(voices)[0]?.invalidApiKey).toBe(true);

    // HTTP 401 on synthesize yields minimax_credentials_invalid directly.
    fetchMock.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    await expect(
      provider.synthesize(
        {
          lang: 'zh-CN',
          text: '另一句测试。',
          voice: `${CLOUD_MINIMAX_TURBO_SERVICE_ID}:Chinese (Mandarin)_Wise_Women`,
          pitch: 1,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'minimax_credentials_invalid' });

    // Network timeout/drop throws upstream_timeout and blocks duplicate billed retries.
    fetchMock.mockRejectedValueOnce(new TypeError('network timed out'));
    const req = {
      lang: 'zh-CN',
      text: '防止重复扣费测试。',
      voice: `${CLOUD_MINIMAX_TURBO_SERVICE_ID}:Chinese (Mandarin)_Wise_Women`,
      pitch: 1,
    };
    await expect(provider.synthesize(req, new AbortController().signal)).rejects.toBeInstanceOf(
      TTSVoiceFatalError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await expect(provider.synthesize(req, new AbortController().signal)).rejects.toMatchObject({
      code: 'upstream_timeout',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fetches catalog and synthesizes direct hex audio on success', async () => {
    const service = makeDirectService();
    const provider = new OpenAICompatibleSpeechProvider(
      () => [service],
      async () => true,
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          base_resp: { status_code: 0, status_msg: 'success' },
          system_voice: [{ voice_id: 'Chinese (Mandarin)_Wise_Women', voice_name: '阅历姐姐' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const voices = await provider.getAllVoices();
    expect(voices).toHaveLength(1);
    expect(voices[0]).toMatchObject({
      id: `${CLOUD_MINIMAX_TURBO_SERVICE_ID}:Chinese (Mandarin)_Wise_Women`,
      name: '阅历姐姐',
      lang: 'zh-CN',
      gender: 'female',
    });
    expect(provider.getMaxSynthesisAttempts(voices[0]!.id)).toBe(1);
    expect(provider.getMaxLookaheadSentences(voices[0]!.id)).toBe(1);

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          base_resp: { status_code: 0, status_msg: 'success' },
          data: { audio: '494433030000' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const synth = await provider.synthesize(
      { lang: 'zh-CN', text: '测试成功。', voice: voices[0]!.id, pitch: 1 },
      new AbortController().signal,
    );
    expect(Array.from(new Uint8Array(synth.audio))).toEqual([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
    expect(synth.boundaries).toEqual([]);
  });

  it('rejects plaintext http:// MiniMax URLs with zero network requests and blocks HTTP 307 redirects', async () => {
    const httpService = makeDirectService({ baseUrl: 'http://api.minimax.cn' });
    const httpProvider = new OpenAICompatibleSpeechProvider(
      () => [httpService],
      async () => true,
    );
    expect(await httpProvider.getAllVoices()).toEqual([]);
    await expect(
      httpProvider.synthesize(
        {
          lang: 'zh-CN',
          text: '不允许明文传输密钥。',
          voice: `${CLOUD_MINIMAX_TURBO_SERVICE_ID}:Chinese (Mandarin)_Wise_Women`,
          pitch: 1,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'service_error' });
    expect(fetchMock).not.toHaveBeenCalled();

    // HTTPS direct requests enforce redirect: 'error' / maxRedirections: 0 and block 307.
    const httpsService = makeDirectService({ baseUrl: 'https://api.minimax.cn' });
    const httpsProvider = new OpenAICompatibleSpeechProvider(
      () => [httpsService],
      async () => true,
    );
    fetchMock.mockResolvedValueOnce(
      new Response('', { status: 307, headers: { Location: 'https://evil.example/t2a_v2' } }),
    );
    await expect(
      httpsProvider.synthesize(
        {
          lang: 'zh-CN',
          text: '禁止 307 重定向重复计费。',
          voice: `${CLOUD_MINIMAX_TURBO_SERVICE_ID}:Chinese (Mandarin)_Wise_Women`,
          pitch: 1,
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'service_error' });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
      maxRedirections: 0,
    });
  });

  it('evicts stale saved voices from localStorage on 401/1004 key rejection so another instance never resurrects them', async () => {
    const service = makeDirectService({ apiKey: 'good-then-revoked' });
    const providerA = new OpenAICompatibleSpeechProvider(
      () => [service],
      async () => true,
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          base_resp: { status_code: 0, status_msg: 'success' },
          system_voice: [{ voice_id: 'Chinese (Mandarin)_Wise_Women', voice_name: '阅历姐姐' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    expect(await providerA.refreshVoices(true)).toHaveLength(1);
    expect(localStorage.getItem('readest-custom-tts-voices')).toContain('Wise_Women');

    // Now simulate key revoked (HTTP 401 on refreshVoices).
    fetchMock.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    expect(await providerA.refreshVoices(true)).toEqual([]);
    expect(localStorage.getItem('readest-custom-tts-voices') ?? '{}').not.toContain('Wise_Women');

    // Second provider instance when offline must not resurrect revoked voices.
    const providerB = new OpenAICompatibleSpeechProvider(
      () => [service],
      async () => true,
    );
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    expect(await providerB.getAllVoices()).toEqual([]);
  });
});
