import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { CustomTTSService } from '@/types/customTTS';
import {
  QuickReadController,
  type QuickReadAudioDriver,
} from '@/services/tts/quickRead/QuickReadController';
import { QuickReadAudioCache } from '@/services/tts/quickRead/QuickReadAudioCache';
import { QuickReadVoiceCatalog } from '@/services/tts/quickRead/QuickReadVoiceCatalog';
import type {
  QuickReadHighlightUpdate,
  QuickReadTriggerPayload,
} from '@/services/tts/quickRead/types';
import { TTSUtils } from '@/services/tts/TTSUtils';
import {
  quickReadBillingLedger,
  TTSVoiceFatalError,
  type QuickReadBillingState,
  type QuickReadNativeSpeech,
} from '@/services/tts/localVoicePrivacy';
import type { TTSAudioBuffer, WebAudioPlayerEvent } from '@/services/tts/WebAudioPlayer';

const LOCAL_SERVICE: CustomTTSService = {
  id: 'local-voxcpm2',
  name: '本机离线 · VoxCPM2 48kHz',
  baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
  apiKey: 'local',
  model: 'voxcpm2',
  responseFormat: 'wav',
  voices: 'demo',
  addedAt: 1,
  updatedAt: 1,
};

const CLOUD_MINIMAX: CustomTTSService = {
  id: 'cloud-minimax-turbo',
  name: '云端 · MiniMax 2.8 Turbo (省额度)',
  baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
  apiKey: 'local',
  model: 'speech-2.8-turbo',
  responseFormat: 'mp3',
  addedAt: 1,
  updatedAt: 1,
};

function makeFakeBuffer(duration = 1.0, sampleRate = 24000): TTSAudioBuffer {
  const data = new Float32Array(Math.floor(duration * sampleRate)).fill(0.1);
  return {
    sampleRate,
    length: data.length,
    duration,
    getChannelData: () => data,
    copyToChannel: (src) => data.set(src.subarray(0, data.length)),
  };
}

function makeFakeAudio(opts?: {
  clockAdvance?: boolean;
  ensureContextError?: Error;
  duration?: number;
}) {
  let gen = 0;
  let clock = 1.0;
  let onEvent: ((e: WebAudioPlayerEvent) => void) | null = null;
  let scheduled = 0;
  let elapsed = 0;
  let timing = { trimStartSec: 0, mediaScale: 1 };
  const driver: QuickReadAudioDriver = {
    ensureContext: vi.fn(async () => {
      if (opts?.ensureContextError) throw opts.ensureContextError;
    }),
    getAudioClockTime: vi.fn(() => {
      if (opts?.clockAdvance !== false) clock += 0.05;
      return clock;
    }),
    decode: vi.fn(async () => makeFakeBuffer(opts?.duration ?? 0.5)),
    getAudibleChunkElapsed: () => elapsed,
    getPlaybackPosition: () =>
      scheduled
        ? {
            chunkIndex: scheduled - 1,
            mediaTimeSec: timing.trimStartSec + elapsed * timing.mediaScale,
          }
        : null,
    createMonoBuffer: vi.fn(async (samples, sr) => makeFakeBuffer(samples.length / sr, sr)),
    startSession: vi.fn((cb) => {
      onEvent = cb;
      return ++gen;
    }),
    scheduleChunk: vi.fn((g, _buffer, nextTiming) => {
      scheduled += 1;
      elapsed = 0;
      timing = nextTiming;
      onEvent?.({ type: 'chunk-audible', generation: g, chunkIndex: scheduled - 1 });
    }),
    endSession: vi.fn(() => {}),
    abortSession: vi.fn(() => {
      onEvent = null;
      scheduled = 0;
    }),
    pauseContext: vi.fn(async () => {}),
    resumeContext: vi.fn(async () => {}),
    setVolume: vi.fn(),
    shutdown: vi.fn(async () => {}),
  };
  return {
    driver,
    emitChunkEnd: (chunkIndex: number) =>
      onEvent?.({ type: 'chunk-end', generation: gen, chunkIndex }),
    emitEnd: () => onEvent?.({ type: 'session-end' }),
    getScheduledCount: () => scheduled,
    setElapsed: (seconds: number) => {
      elapsed = seconds;
    },
  };
}

let nextStateSeq = 2;

function makePayload(overrides: Partial<QuickReadTriggerPayload> = {}): QuickReadTriggerPayload {
  const text = overrides.text ?? '第一句。第二句。第三句。';
  return {
    requestId: 'qr-1',
    stateSeq: ++nextStateSeq,
    lifecycle: 'active',
    mode: 'selection',
    sourceKind: 'selection',
    sourceBundleId: 'com.google.antigravity',
    sourceAppName: 'Antigravity',
    extractorName: 'selection_exact',
    text,
    blocks: overrides.blocks ?? [{ kind: 'paragraph', text }],
    charCount: text.length,
    confidence: 'high',
    ...overrides,
  };
}

describe('QuickReadController', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps queued frozen text silent and plays directly without cloud confirmation on resume', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const claim = vi.fn(async () => 1);
    const earcon = vi.fn();
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: makeFakeAudio().driver,
      synthesize,
      onClaimOwnership: claim,
      onEarcon: earcon,
    });
    await ctrl.handleTrigger(
      makePayload({ text: '甲'.repeat(2001), lifecycle: 'frozen', stateSeq: 2 }),
    );
    expect(ctrl.getSnapshot()).toMatchObject({ status: 'paused', requestId: 'qr-1' });
    expect(synthesize).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(earcon).not.toHaveBeenCalled();
    await ctrl.resume();
    expect(ctrl.getSnapshot().status).toBe('playing');
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalled();
  });

  it('waits for native pause when an older extraction arrives during the pause', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:pause-race', 'zh-CN');
    const payload = makePayload({ text: '暂停提取测试。' });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    let acknowledgePause!: () => void;
    const onPauseRequest = vi.fn(
      () =>
        new Promise<QuickReadTriggerPayload>((resolve) => {
          acknowledgePause = () =>
            resolve({ ...payload, stateSeq: payload.stateSeq + 1, lifecycle: 'frozen' });
        }),
    );
    const onResumeRequest = vi.fn(async () => ({ ...payload, stateSeq: payload.stateSeq + 2 }));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: makeFakeAudio().driver,
      synthesize,
      onPauseRequest,
      onResumeRequest,
    });
    ctrl.beginExtracting(payload);
    await ctrl.pause();
    await ctrl.handleTrigger(payload);
    expect(ctrl.getSnapshot()).toMatchObject({ lifecycle: 'frozen', status: 'paused' });
    expect(synthesize).not.toHaveBeenCalled();
    const resume = ctrl.resume();
    expect(onResumeRequest).not.toHaveBeenCalled();
    acknowledgePause();
    await resume;
    expect(onResumeRequest).toHaveBeenCalledExactlyOnceWith(
      payload.requestId,
      payload.stateSeq + 1,
    );
    expect(synthesize).toHaveBeenCalledOnce();
  });

  it('coalesces A→B→A across debounce, pause and speed changes', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:step-test', 'zh-CN');
    let finish!: (audio: ArrayBuffer) => void;
    const synthesize = vi.fn(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        }),
    );
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: makeFakeAudio().driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    const first = ctrl.handleTrigger(makePayload({ text: '起始。中间。末尾。' }));
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    const next = ctrl.nextClause();
    const previous = ctrl.prevClause();
    await ctrl.pause();
    await ctrl.setRate(1.5);
    const resume = ctrl.resume();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(synthesize).toHaveBeenCalledTimes(1);
    finish(new ArrayBuffer(16));
    await Promise.all([first, next, previous, resume]);
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'playing',
      clauseIndex: 0,
      actualDispatchedChars: 3,
    });
  });

  it.each([
    1999, 2000, 2001, 25000,
  ])('starts playing immediately without cloud confirmation at %i UTF-16 chars', async (count) => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:confirm-test', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: makeFakeAudio().driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    const text = '🌙é' + '甲'.repeat(count - 4);
    expect(text.length).toBe(count);
    await ctrl.handleTrigger(makePayload({ text }));
    expect(ctrl.getSnapshot()).toMatchObject({
      estimatedSpokenChars: count,
      status: 'playing',
    });
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it.each([299, 300, 301])('enforces the %i UTF-16 character prefetch boundary', async (count) => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:budget-test', 'zh-CN');
    const audio = makeFakeAudio();
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'eager' });
    // Combining marks keep the candidate within the grapheme-based clause limit.
    const candidate = '🌙e' + '́'.repeat(count - 4) + '。';
    expect(candidate.length).toBe(count);
    const text = '前句。' + candidate;
    await ctrl.handleTrigger(makePayload({ text }));
    expect(ctrl.getSnapshot().pendingPrefetchChars).toBe(count <= 300 ? count : 0);
    if (count <= 300) {
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    } else {
      expect(synthesize).toHaveBeenCalledTimes(1);
      audio.emitChunkEnd(0);
      await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    }
    await ctrl.stop();
  });

  it('waits for audible tail time and wakes zero-prefetch only on a natural ending', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:tail-test', 'zh-CN');
    const audio = makeFakeAudio({ duration: 5 });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    await ctrl.handleTrigger(makePayload());
    expect(synthesize).toHaveBeenCalledTimes(1);
    audio.setElapsed(3.25);
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    await ctrl.stop();
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    await ctrl.handleTrigger(makePayload({ requestId: 'qr-2' }));
    audio.setElapsed(5);
    expect(synthesize).toHaveBeenCalledTimes(3);
    audio.emitChunkEnd(0);
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(4));
    await ctrl.stop();
  });

  it('silences A immediately and only sends C when stepping through B', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:step-final', 'zh-CN');
    const audio = makeFakeAudio();
    const synthesize = vi.fn(async (_target, _text: string) => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    await ctrl.handleTrigger(makePayload({ text: '起始。中间。末尾。' }));
    const step1 = ctrl.nextClause();
    expect(audio.getScheduledCount()).toBe(0);
    const step2 = ctrl.nextClause();
    expect(ctrl.getSnapshot().clauseIndex).toBe(2);
    await Promise.all([step1, step2]);
    expect(synthesize.mock.calls.map((call) => call[1])).toEqual(['起始。', '末尾。']);
  });

  it('ignores a cancelled extraction and an older stop after the next request starts', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const onStopRequest = vi.fn(async () => {});
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: makeFakeAudio().driver,
      synthesize,
      onStopRequest,
    });
    const first = { requestId: 'qr-1', stateSeq: 1, lifecycle: 'active' } as const;
    ctrl.beginExtracting(first);
    await ctrl.stop();
    expect(onStopRequest).toHaveBeenCalledWith('qr-1');
    await ctrl.handleTrigger(makePayload({ ...first, text: '取消后的文本。' }));
    expect(synthesize).not.toHaveBeenCalled();
    await ctrl.handleTrigger(makePayload({ requestId: 'qr-3', stateSeq: 3, text: '新任务。' }));
    await ctrl.stop({ nativeState: { ...first, stateSeq: 2, lifecycle: 'cancelled' } });
    expect(ctrl.getSnapshot()).toMatchObject({ requestId: 'qr-3', status: 'playing' });
  });

  it('ignores an older AudioContext failure while a newer request is playing', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    const audio = makeFakeAudio();
    let rejectContext!: (error: Error) => void;
    vi.mocked(audio.driver.ensureContext).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectContext = reject;
        }),
    );
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: audio.driver,
      synthesize,
    });
    const first = ctrl.handleTrigger(makePayload({ text: '先发起。' }));
    await ctrl.handleTrigger(makePayload({ requestId: 'qr-2', text: '后发起。' }));
    rejectContext(new Error('context failure'));
    await first;
    expect(ctrl.getSnapshot()).toMatchObject({ status: 'playing', currentClause: '后发起。' });
    expect(audio.getScheduledCount()).toBe(1);
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it('protects a paid loopback proxy after a post-send stop across a replacement task', async () => {
    const proxy = {
      ...CLOUD_MINIMAX,
      id: 'paid-loopback-proxy',
      model: 'billable',
      baseUrl: 'http://127.0.0.1:18765/v1',
    };
    TTSUtils.setGlobalDefaultVoice('custom-tts', proxy.id + ':voice', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    synthesize.mockImplementationOnce(() => new Promise(() => {}));
    const ctrl = new QuickReadController({
      getServices: () => [proxy],
      audioDriver: makeFakeAudio().driver,
      synthesize,
    });
    const text = '已发出后取消。';
    const first = ctrl.handleTrigger(makePayload({ text }));
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    await ctrl.stop();
    await first;
    expect(ctrl.getSnapshot().actualDispatchedChars).toBe(text.length);
    await ctrl.handleTrigger(makePayload({ requestId: 'qr-2', text }));
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'error',
      errorCode: 'uncertain_billing',
      actualDispatchedChars: 0,
    });
    expect(synthesize).toHaveBeenCalledTimes(1);
    await ctrl.retryClause();
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'playing',
      actualDispatchedChars: text.length,
    });
    expect(synthesize).toHaveBeenCalledTimes(2);
  });

  it('restores the process ledger after renderer memory is lost and clears only the selected retry key', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:process-ledger', 'zh-CN');
    const states = new Map<string, QuickReadBillingState>([['other-key', 'uncertain_billing']]);
    const dispatch = vi
      .fn<QuickReadNativeSpeech['dispatch']>()
      .mockImplementationOnce(async (gate, _transport, submitted) => {
        submitted(gate.chars);
        states.set(gate.key, 'uncertain_billing');
        throw 'speech_transport_failed';
      })
      .mockImplementation(async (gate, _transport, submitted) => {
        submitted(gate.chars);
        const response = new ArrayBuffer(18);
        new DataView(response).setUint16(0, 200);
        states.set(gate.key, 'succeeded_but_decode_failed');
        return response;
      });
    const nativeSpeech: QuickReadNativeSpeech = {
      getBillingState: async (key) => states.get(key) ?? 'not_sent',
      setBillingState: async (key, _attemptId, state) => {
        states.set(key, state);
      },
      clearBillingState: vi.fn(async (_id, _seq, key) => states.delete(key)),
      cancel: vi.fn(),
      dispatch,
    };
    const create = () =>
      new QuickReadController({
        getServices: () => [CLOUD_MINIMAX],
        audioDriver: makeFakeAudio().driver,
        nativeSpeech,
      });
    const text = '网页重新加载。';
    const original = create();
    await original.handleTrigger(makePayload({ text }));
    expect(original.getSnapshot()).toMatchObject({
      errorCode: 'uncertain_billing',
      actualDispatchedChars: text.length,
    });
    const key = dispatch.mock.calls[0]![0].key;
    quickReadBillingLedger.clear();
    const remounted = create();
    const payload = makePayload({ requestId: 'qr-reload', text });
    await remounted.handleTrigger(payload);
    expect(remounted.getSnapshot()).toMatchObject({
      errorCode: 'uncertain_billing',
      actualDispatchedChars: 0,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    await remounted.retryClause();
    expect(nativeSpeech.clearBillingState).toHaveBeenCalledExactlyOnceWith(
      payload.requestId,
      payload.stateSeq,
      key,
    );
    expect(remounted.getSnapshot()).toMatchObject({
      status: 'playing',
      actualDispatchedChars: text.length,
    });
    expect(states.get('other-key')).toBe('uncertain_billing');
    expect(states.get(key)).toBe('succeeded');
  });

  it('reclaims a reserved prefetch immediately on mode switches and does not schedule it before the next clause', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:reclaim', 'zh-CN');
    const audio = makeFakeAudio({ duration: 4 });
    let finishPrefetch!: (raw: ArrayBuffer) => void;
    const synthesize = vi
      .fn(async () => new ArrayBuffer(16))
      .mockResolvedValueOnce(new ArrayBuffer(16))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishPrefetch = resolve;
          }),
      );
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'eager' });
    await ctrl.handleTrigger(makePayload({ text: '第一句。第二句。' }));
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    expect(ctrl.getSnapshot().pendingPrefetchChars).toBe(4);
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    expect(ctrl.getSnapshot().pendingPrefetchChars).toBe(0);
    finishPrefetch(new ArrayBuffer(16));
    await vi.waitFor(() => expect(audio.driver.decode).toHaveBeenCalledTimes(2));
    expect(audio.getScheduledCount()).toBe(1);
    audio.emitChunkEnd(0);
    await vi.waitFor(() => expect(audio.getScheduledCount()).toBe(2));
    expect(synthesize).toHaveBeenCalledTimes(2);
  });

  it('keeps oversized PCM available during the task and releases it on natural completion', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:oversized-memory', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio({ duration: 90 });
    vi.mocked(audio.driver.decode)
      .mockResolvedValueOnce(makeFakeBuffer(90))
      .mockResolvedValueOnce(makeFakeBuffer(0.4));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    await ctrl.handleTrigger(makePayload({ text: '大音频测试。短音频。' }));
    expect(ctrl.getSnapshot().status).toBe('playing');
    audio.setElapsed(89);
    await ctrl.setRate(1.5);
    expect(audio.driver.scheduleChunk).toHaveBeenLastCalledWith(
      expect.any(Number),
      expect.objectContaining({ duration: expect.any(Number) }),
      expect.objectContaining({ trimStartSec: 89 }),
    );
    await ctrl.pause();
    await ctrl.resume();
    expect(synthesize).toHaveBeenCalledTimes(1);
    await ctrl.nextClause();
    await ctrl.setRate(1);
    await ctrl.prevClause();
    expect(ctrl.getSnapshot().clauseIndex).toBe(0);
    expect(synthesize).toHaveBeenCalledTimes(2);
    audio.emitChunkEnd(0);
    await vi.waitFor(() => expect(audio.getScheduledCount()).toBe(2));
    audio.emitChunkEnd(1);
    audio.emitEnd();
    await ctrl.rereadReply();
    expect(ctrl.getSnapshot()).toMatchObject({ status: 'playing' });
    expect(synthesize).toHaveBeenCalledTimes(3);
  });

  it('plays long text to MiniMax cloud immediately without blocking on confirmation', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });

    await ctrl.handleTrigger(
      makePayload({
        text: '这是一段很长的云端测试文本，用于确认不会再弹出二次确认打断朗读。'.repeat(80),
      }),
    );
    expect(synthesize).toHaveBeenCalled();
    expect(ctrl.getSnapshot()).toMatchObject({
      localOnly: false,
      status: 'playing',
    });
  });

  it('fails closed on local-only engine failure without falling back to cloud', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    const synthesize = vi.fn(async (_target: unknown, _text: string, _signal: AbortSignal) => {
      throw new TTSVoiceFatalError('local_hub_unreachable', 'Local hub down', {
        serviceId: 'local-voxcpm2',
        localOnly: true,
      });
    });
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });

    await ctrl.handleTrigger(makePayload());
    const snap = ctrl.getSnapshot();
    expect(snap.status).toBe('error');
    expect(snap.errorCode).toBe('local_hub_unreachable');
    expect(snap.localOnly).toBe(true);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({ serviceId: 'local-voxcpm2' });
  });

  it('reads the translated result with the selected local voice', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    const synthesize = vi.fn(async (_target: unknown, _text: string) => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: makeFakeAudio().driver,
      synthesize,
    });

    await ctrl.handleTrigger(
      makePayload({
        extractorName: 'quick_result',
        sourceBundleId: 'com.readest.voice.local',
        sourceAppName: '翻译结果',
        text: '这是译文。',
      }),
    );

    expect(ctrl.getSnapshot()).toMatchObject({ sourceLabel: '翻译结果', status: 'playing' });
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(synthesize.mock.calls[0]?.[0]).toMatchObject({
      serviceId: 'local-voxcpm2',
      localOnly: true,
    });
    expect(synthesize.mock.calls[0]?.[1]).toBe('这是译文。');
  });

  it('does NOT synthesize when AudioContext fails to resume', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio({ ensureContextError: new Error('AudioContext suspended') });
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });

    await ctrl.handleTrigger(makePayload());
    expect(ctrl.getSnapshot().status).toBe('error');
    expect(ctrl.getSnapshot().errorCode).toBe('audio_context_failed');
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('halts cloud lookahead if AudioContext clock does not advance', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio({ clockAdvance: false });
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
      clockVerifyMs: 120,
    });

    await ctrl.handleTrigger(makePayload());
    expect(ctrl.getSnapshot().status).toBe('error');
    expect(ctrl.getSnapshot().errorCode).toBe('audio_clock_stalled');
    // Only clause 0 was synthesized before halting!
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it('reuses decoded in-memory PCM cache for speed change and reread (0 extra synthesis)', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: audio.driver,
      synthesize,
    });

    await ctrl.handleTrigger(makePayload({ text: '单句测试。' }));
    expect(synthesize).toHaveBeenCalledTimes(1);

    audio.setElapsed(0.2);
    await ctrl.setRate(1.5);
    expect(vi.mocked(audio.driver.scheduleChunk).mock.lastCall?.[2].trimStartSec).toBeCloseTo(0.2);
    expect(vi.mocked(audio.driver.scheduleChunk).mock.lastCall?.[1].duration).toBeLessThan(0.3);
    expect(synthesize).toHaveBeenCalledTimes(1);

    const timing = vi.mocked(audio.driver.scheduleChunk).mock.lastCall![2];
    audio.setElapsed(0.1);
    await ctrl.setRate(0.8);
    expect(vi.mocked(audio.driver.scheduleChunk).mock.lastCall?.[2].trimStartSec).toBeCloseTo(
      0.2 + 0.1 * timing.mediaScale,
    );
    expect(synthesize).toHaveBeenCalledTimes(1);

    await ctrl.rereadReply();
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it('stops cleanly and releases ownership, ignoring late synthesis responses', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    let resolveSynth!: (buf: ArrayBuffer) => void;
    const synthesize = vi.fn(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          resolveSynth = resolve;
        }),
    );
    const onRelease = vi.fn();
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: audio.driver,
      synthesize,
      onClaimOwnership: async () => 42,
      onReleaseOwnership: onRelease,
    });

    const p = ctrl.handleTrigger(makePayload());
    await new Promise((r) => setTimeout(r, 15));
    await ctrl.stop();
    resolveSynth(new ArrayBuffer(16));
    await p;

    expect(ctrl.getSnapshot().status).toBe('idle');
    expect(onRelease).toHaveBeenCalledWith(42);
    expect(audio.getScheduledCount()).toBe(0);
  });

  it('reuses cached audio across a catalog-only refresh and invalidates it on a voice version change', async () => {
    const services = [LOCAL_SERVICE];
    const catalog = new QuickReadVoiceCatalog(() => services);
    const refresh = (version: string) =>
      catalog.refresh(LOCAL_SERVICE.id, async () => ({
        engine: 'voxcpm2',
        model: LOCAL_SERVICE.model,
        voices: [{ id: 'demo', name: '测试音色', lang: 'zh-CN', version }],
      }));
    const choice = () => catalog.getSnapshot().groups[0]!.voices[0]!;
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => services,
      voiceCatalog: catalog,
      audioDriver: makeFakeAudio().driver,
      synthesize,
    });
    await refresh('one');
    const oldRevision = choice().catalogRevision;
    await ctrl.selectVoice(choice());
    await ctrl.handleTrigger(makePayload({ text: 'Caf\u00e9。' }));
    await refresh('one');
    expect(choice().catalogRevision).not.toBe(oldRevision);
    await ctrl.handleTrigger(makePayload({ text: 'Cafe\u0301。' }));
    expect(synthesize).toHaveBeenCalledTimes(1);
    await refresh('two');
    await ctrl.selectVoice(choice());
    await ctrl.handleTrigger(makePayload({ text: 'Caf\u00e9。' }));
    expect(synthesize).toHaveBeenCalledTimes(2);
  });

  it('stops before decoding when the local hub serves a different reference version', async () => {
    const services = [LOCAL_SERVICE, CLOUD_MINIMAX];
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-shaonv', 'zh-CN');
    const catalog = new QuickReadVoiceCatalog(() => services);
    await catalog.refresh(LOCAL_SERVICE.id, async () => ({
      engine: 'voxcpm2',
      model: LOCAL_SERVICE.model,
      voices: [{ id: 'demo', name: '测试音色', lang: 'zh-CN', version: 'expected' }],
    }));
    const fetchAudio = vi.spyOn(window, 'fetch').mockResolvedValue(
      new Response(new ArrayBuffer(16), {
        headers: { 'X-TTS-Voice': 'demo', 'X-TTS-Voice-Version': 'changed' },
      }),
    );
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => services,
      voiceCatalog: catalog,
      audioDriver: audio.driver,
    });
    try {
      await ctrl.selectVoice(catalog.getSnapshot().groups[0]!.voices[0]!);
      await ctrl.handleTrigger(makePayload({ text: '本地音色。' }));
      expect(fetchAudio).toHaveBeenCalledExactlyOnceWith(
        LOCAL_SERVICE.baseUrl + '/audio/speech',
        expect.objectContaining({ redirect: 'error' }),
      );
      expect(audio.driver.decode).not.toHaveBeenCalled();
      expect(ctrl.getSnapshot()).toMatchObject({ status: 'error', errorCode: 'unknown_voice' });
    } finally {
      ctrl.dispose();
      fetchAudio.mockRestore();
    }
  });

  it('latest trigger wins across 3 rapid switches', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    const spoken: string[] = [];
    const synthesize = vi.fn(async (_t, text: string, signal: AbortSignal) => {
      await new Promise((r) => setTimeout(r, 20));
      if (!signal.aborted) spoken.push(text);
      return new ArrayBuffer(16);
    });
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: audio.driver,
      synthesize,
    });

    const p1 = ctrl.handleTrigger(makePayload({ requestId: 'qr-1', text: '第一段。' }));
    const p2 = ctrl.handleTrigger(makePayload({ requestId: 'qr-2', text: '第二段。' }));
    const p3 = ctrl.handleTrigger(makePayload({ requestId: 'qr-3', text: '第三段。' }));
    await Promise.all([p1, p2, p3]);

    expect(ctrl.getSnapshot().requestId).toBe('qr-3');
    expect(ctrl.getSnapshot().currentClause).toBe('第三段。');
    expect(spoken).toEqual(['第三段。']);
  });

  it('constructs safely during cold boot when getRate returns undefined or NaN', () => {
    const audio = makeFakeAudio();
    const ctrlUndef = new QuickReadController({
      getServices: () => [],
      audioDriver: audio.driver,
      getRate: () => undefined as unknown as number,
    });
    expect(ctrlUndef.getSnapshot().rate).toBe(1.0);

    const ctrlNaN = new QuickReadController({
      getServices: () => [],
      audioDriver: audio.driver,
      getRate: () => Number.NaN,
    });
    expect(ctrlNaN.getSnapshot().rate).toBe(1.0);
  });

  it('P0-01: switching from cloud MiniMax to local VoxCPM2 mid-request cancels remaining cloud calls', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const calls: Array<{ serviceId?: string; text: string }> = [];
    let releaseFirst!: (buf: ArrayBuffer) => void;
    const synthesize = vi.fn(
      (target: { serviceId?: string }, text: string, signal: AbortSignal) => {
        calls.push({ serviceId: target.serviceId, text });
        if (calls.length === 1) {
          return new Promise<ArrayBuffer>((resolve) => {
            releaseFirst = resolve;
            signal.addEventListener('abort', () => resolve(new ArrayBuffer(0)), { once: true });
          });
        }
        return Promise.resolve(new ArrayBuffer(16));
      },
    );
    const audio = makeFakeAudio();
    const voiceCatalog = new QuickReadVoiceCatalog(() => [LOCAL_SERVICE, CLOUD_MINIMAX]);
    const ctrl = new QuickReadController({
      voiceCatalog,
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });

    const p = ctrl.handleTrigger(makePayload({ text: '第一句。第二句。第三句。' }));
    await new Promise((r) => setTimeout(r, 15));
    const localVoice = voiceCatalog
      .getSnapshot()
      .groups.find((group) => group.id === LOCAL_SERVICE.id)!.voices[0]!;
    await ctrl.selectVoice(localVoice);
    expect(TTSUtils.getGlobalDefaultVoice()?.voiceId).toBe('cloud-minimax-turbo:female-1');
    releaseFirst(new ArrayBuffer(16));
    await p;

    const nonInitialCloudCalls = calls
      .slice(1)
      .filter((c) => c.serviceId === 'cloud-minimax-turbo');
    expect(nonInitialCloudCalls).toHaveLength(0);
    expect(ctrl.getSnapshot().localOnly).toBe(true);
  });

  it('jumps cleanly across clauses on long cloud text without confirmation gate', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });

    await ctrl.handleTrigger(
      makePayload({ text: `${'第一句测试内容。'.repeat(200)}第二句内容。` }),
    );
    expect(ctrl.getSnapshot().status).toBe('playing');
    expect(synthesize).toHaveBeenCalledTimes(1);

    await ctrl.jumpToClause(ctrl.getSnapshot().totalClauses - 1);
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'playing',
      clauseIndex: ctrl.getSnapshot().totalClauses - 1,
    });
    expect(synthesize).toHaveBeenCalledTimes(2);
  });

  it('P1-02: auto_pause during extracting/first-clause synthesis prevents playback from starting', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    let releaseFirst!: (buf: ArrayBuffer) => void;
    const synthesize = vi.fn(
      (_t: unknown, _text: string, signal: AbortSignal) =>
        new Promise<ArrayBuffer>((resolve) => {
          releaseFirst = resolve;
          signal.addEventListener('abort', () => resolve(new ArrayBuffer(0)), { once: true });
        }),
    );
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });

    ctrl.beginExtracting({ requestId: 'qr-1', stateSeq: 1, lifecycle: 'active' });
    await ctrl.handleAutoPause('audio_route_changed', {
      requestId: 'qr-1',
      stateSeq: 2,
      lifecycle: 'frozen',
    });
    await ctrl.handleTrigger(
      makePayload({ text: '耳机断开测试。', stateSeq: 2, lifecycle: 'frozen' }),
    );
    expect(ctrl.getSnapshot().status).toBe('paused');
    expect(synthesize).not.toHaveBeenCalled();

    const resume = ctrl.resume();
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    await ctrl.handleAutoPause('audio_route_changed');
    releaseFirst(new ArrayBuffer(16));
    await resume;
    expect(ctrl.getSnapshot().status).toBe('paused');
    expect(audio.getScheduledCount()).toBe(0);
  });

  it('selects Edge independently from the ebook default', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    const voiceCatalog = new QuickReadVoiceCatalog(() => [LOCAL_SERVICE]);
    const ctrl = new QuickReadController({
      voiceCatalog,
      getServices: () => [LOCAL_SERVICE],
      audioDriver: makeFakeAudio().driver,
    });
    voiceCatalog.sync();
    const edgeVoice = voiceCatalog
      .getSnapshot()
      .groups.find((group) => group.id === 'edge-tts')!
      .languages!.flatMap((language) => language.voices)
      .find((voice) => voice.voiceId === 'zh-CN-XiaoxiaoNeural')!;
    await ctrl.selectVoice(edgeVoice);
    expect(TTSUtils.getGlobalDefaultVoice()?.voiceId).toBe('local-voxcpm2:demo');
    expect(ctrl.getSnapshot()).toMatchObject({ voiceId: edgeVoice.voiceId, localOnly: false });
    ctrl.dispose();
  });

  it('dispatches the exact service configuration frozen at initial extraction', async () => {
    const service = { ...CLOUD_MINIMAX, instructions: 'original instructions' };
    const dispatch = vi.fn<QuickReadNativeSpeech['dispatch']>(
      async (gate, _transport, submitted) => {
        submitted(gate.chars);
        const packet = new ArrayBuffer(18);
        new DataView(packet).setUint16(0, 200);
        return packet;
      },
    );
    const nativeSpeech: QuickReadNativeSpeech = {
      dispatch,
      getBillingState: async () => 'not_sent',
      setBillingState: async () => {},
      clearBillingState: async () => true,
      cancel: vi.fn(),
    };
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-shaonv', 'zh-CN');
    const ctrl = new QuickReadController({
      getServices: () => [service],
      audioDriver: makeFakeAudio().driver,
      nativeSpeech,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    const original = { ...service };
    await ctrl.handleTrigger(makePayload({ text: '第一句冻结配置。第二句沿用冻结配置。' }));
    expect(ctrl.getSnapshot().status).toBe('playing');
    await ctrl.pause();
    service.instructions = 'changed instructions';
    service.model = 'changed-model';
    service.baseUrl = 'https://edited.invalid';
    service.apiKey = 'changed-key';
    await ctrl.nextClause();
    await ctrl.resume();
    expect(dispatch).toHaveBeenCalledTimes(2);
    const [, transport] = dispatch.mock.calls[1]!;
    expect(transport).toMatchObject({
      kind: 'http',
      url: original.baseUrl + '/audio/speech',
      headers: { Authorization: 'Bearer ' + original.apiKey },
    });
    if (transport.kind !== 'http') throw new Error('Wrong TTS transport');
    expect(JSON.parse(transport.body)).toMatchObject({
      model: original.model,
      voice: 'female-shaonv',
      input: '第二句沿用冻结配置。',
      instructions: original.instructions,
      response_format: original.responseFormat,
    });
    ctrl.dispose();
  });

  it('surfaces a prefetch failure only when the current clause naturally ends', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN', {
      localOnly: true,
    });
    let count = 0;
    const synthesize = vi.fn(async () => {
      count += 1;
      if (count === 2) throw new Error('合成失败');
      return new ArrayBuffer(16);
    });
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: audio.driver,
      synthesize,
    });

    await ctrl.handleTrigger(makePayload({ text: '第一句。第二句。第三句。' }));
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(2));
    expect(ctrl.getSnapshot()).toMatchObject({ status: 'playing', clauseIndex: 0 });
    audio.emitChunkEnd(0);
    await vi.waitFor(() => expect(ctrl.getSnapshot().status).toBe('error'));
    expect(ctrl.getSnapshot().clauseIndex).toBe(1);
    expect(audio.driver.abortSession).toHaveBeenCalled();
  });

  it('P1-03: disabled custom service is rejected even if saved as global default', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const disabledCloud: CustomTTSService = { ...CLOUD_MINIMAX, disabled: true };
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, disabledCloud].filter((s) => !s.disabled),
      audioDriver: audio.driver,
      synthesize,
    });

    await ctrl.handleTrigger(makePayload());
    expect(ctrl.getSnapshot().status).toBe('error');
    expect(synthesize).not.toHaveBeenCalled();
  });
});

describe('Quick Read disk playback and external highlighting', () => {
  const status = { clearEpoch: 0, enabled: true, bytes: 0 };
  const allowed = { sourceOrigin: 'ax_selection' as const, allowDiskCache: true };
  const packet = () => {
    const buffer = new ArrayBuffer(24);
    new DataView(buffer).setBigInt64(0, BigInt(Date.now() + 30_000));
    return buffer;
  };
  beforeEach(() => {
    localStorage.clear();
  });

  it('decodes a persistent hit without calling synthesis and bypasses all disk IO for clipboard', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    const transport = {
      control: vi.fn(async () => status),
      read: vi.fn(async () => packet()),
      write: vi.fn(async () => status),
    };
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: makeFakeAudio().driver,
      synthesize,
      diskCache: new QuickReadAudioCache(transport),
    });
    ctrl.updateSettings({});
    await ctrl.handleTrigger(makePayload({ ...allowed, text: '缓存句。' }));
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'playing',
      cacheReusedChars: 4,
      actualDispatchedChars: 0,
    });
    expect(synthesize).not.toHaveBeenCalled();
    expect(transport.read).toHaveBeenCalledExactlyOnceWith(
      'qr-1',
      expect.stringMatching(/^[a-f0-9]{64}$/),
      0,
      false,
    );
    await ctrl.handleTrigger(
      makePayload({
        ...allowed,
        requestId: 'qr-2',
        text: '缓存句。',
        sourceKind: 'clipboard',
        mode: 'clipboard',
      }),
    );
    expect(synthesize).toHaveBeenCalledOnce();
    expect(transport.read).toHaveBeenCalledTimes(1);
    expect(transport.write).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('removes a decoded-corrupt cache hit and still blocks an uncertain billed retry', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:cached-billing', 'zh-CN');
    const read = vi.fn(async () => packet());
    const disk = new QuickReadAudioCache({
      control: async () => status,
      read,
      write: async () => status,
    });
    const { driver } = makeFakeAudio();
    vi.mocked(driver.decode).mockRejectedValueOnce(new Error('bad audio'));
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const nativeSpeech: QuickReadNativeSpeech = {
      getBillingState: async () => 'uncertain_billing',
      dispatch: vi.fn(),
      setBillingState: vi.fn(),
      clearBillingState: vi.fn(),
      cancel: vi.fn(),
    };
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: driver,
      synthesize,
      diskCache: disk,
      nativeSpeech,
    });
    ctrl.updateSettings({});
    await ctrl.handleTrigger(makePayload({ ...allowed, text: '计费未知。' }));
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'error',
      errorCode: 'uncertain_billing',
      actualDispatchedChars: 0,
    });
    expect(read).toHaveBeenLastCalledWith('qr-1', expect.stringMatching(/^[a-f0-9]{64}$/), 0, true);
    expect(synthesize).not.toHaveBeenCalled();
    expect(nativeSpeech.dispatch).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('blocks the actual synthesis already in flight when cache is cleared', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    let epoch = 0;
    const write = vi.fn(async () => status);
    const disk = new QuickReadAudioCache({
      control: async (action) => ({ ...status, clearEpoch: action === 'clear' ? ++epoch : epoch }),
      read: async () => new ArrayBuffer(0),
      write,
    });
    let finish!: (data: ArrayBuffer) => void;
    const synthesize = vi.fn(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finish = resolve;
        }),
    );
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: makeFakeAudio().driver,
      synthesize,
      diskCache: disk,
    });
    ctrl.updateSettings({});
    const playing = ctrl.handleTrigger(makePayload({ ...allowed, text: '迟到的音频。' }));
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledOnce());
    await disk.clear();
    finish(new ArrayBuffer(16));
    await playing;
    expect(ctrl.getSnapshot().status).toBe('playing');
    expect(write).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('emits provenance only when the matching clause is audible and hides on pause and new queries', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    const updates: QuickReadHighlightUpdate[] = [];
    const fake = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: fake.driver,
      synthesize: async () => new ArrayBuffer(16),
      onHighlight: (update) => updates.push(update),
    });
    const text = '测试。';
    const originalRange = { blockId: 'block-one', startUtf16: 4, endUtf16: 7 };
    const sourceMap = {
      pid: 100,
      windowIdentity: 90,
      elementIdentity: 'element',
      contentRevision: 'captured',
      originalRange,
      allowFollowHighlight: true,
    };
    const payload = makePayload({
      text,
      sourceMap,
      blocks: [{ kind: 'paragraph', text, ...originalRange }],
    });
    await ctrl.handleTrigger(payload);
    const playing = updates.at(-1)!;
    expect(playing).toMatchObject({
      requestId: payload.requestId,
      sourceMap,
      sourceSpans: [originalRange],
    });
    await ctrl.pause();
    expect(updates.at(-1)).toMatchObject({ sourceMap: null, sourceSpans: [] });
    expect(updates.at(-1)!.highlightRevision).toBeGreaterThan(playing.highlightRevision);
    await ctrl.resume();
    expect(updates.at(-1)!.playbackGeneration).toBeGreaterThan(playing.playbackGeneration);
    ctrl.beginExtracting({
      requestId: 'qr-next',
      stateSeq: payload.stateSeq + 1,
      lifecycle: 'active',
    });
    expect(updates.at(-1)).toMatchObject({
      requestId: payload.requestId,
      sourceMap: null,
      sourceSpans: [],
    });
    ctrl.dispose();
  });

  it('R07: clear during cache read prevents post-synthesis write using a fresh epoch', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    let epoch = 0;
    const write = vi.fn(async () => ({ ...status, clearEpoch: epoch }));
    let resolveRead!: (buf: ArrayBuffer) => void;
    const disk = new QuickReadAudioCache({
      control: async (action) => ({
        ...status,
        clearEpoch: action === 'clear' ? ++epoch : epoch,
      }),
      read: () =>
        new Promise<ArrayBuffer>((r) => {
          resolveRead = r;
        }),
      write,
    });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: makeFakeAudio().driver,
      synthesize,
      diskCache: disk,
    });
    ctrl.updateSettings({});
    const play = ctrl.handleTrigger(makePayload({ ...allowed, text: '清空窗口期缓存。' }));
    await vi.waitFor(() => expect(resolveRead).toBeTypeOf('function'));
    await disk.clear();
    resolveRead(new ArrayBuffer(0));
    await play;
    expect(synthesize).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('resumes long cloud text directly after manual pause without re-prompting', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:demo', 'zh-CN');
    const fake = makeFakeAudio();
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [CLOUD_MINIMAX],
      audioDriver: fake.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'zero_prefetch' });
    const longText = `${'第一句足够长的云端测试内容，'.repeat(55)}。${'第二句在暂停恢复后直接继续，'.repeat(55)}。`;
    await ctrl.handleTrigger(makePayload({ text: longText }));
    expect(ctrl.getSnapshot().status).toBe('playing');
    await ctrl.pause();
    expect(ctrl.getSnapshot().status).toBe('paused');
    await ctrl.resume();
    expect(ctrl.getSnapshot().status).toBe('playing');
    ctrl.dispose();
  });

  it('R09: ownership IPC failure surfaces recoverable error instead of stalling on extracting', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: makeFakeAudio().driver,
      synthesize: vi.fn(async () => new ArrayBuffer(16)),
      onClaimOwnership: async () => {
        throw new Error('ipc_lost');
      },
    });
    await ctrl.handleTrigger(makePayload({ text: '测试通道失败恢复。' }));
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'error',
      errorCode: 'native_bridge_unavailable',
      canRetry: true,
    });
    ctrl.dispose();
  });

  it('R04: external voice catalog corruption during active session surfaces error without cloud fallback', async () => {
    const services = [LOCAL_SERVICE, CLOUD_MINIMAX];
    const catalog = new QuickReadVoiceCatalog(() => services);
    catalog.sync();
    const localVoice = catalog.getSnapshot().groups[0]!.voices[0]!;
    catalog.select(localVoice);
    const ctrl = new QuickReadController({
      getServices: () => services,
      voiceCatalog: catalog,
      audioDriver: makeFakeAudio().driver,
      synthesize: vi.fn(async () => new ArrayBuffer(16)),
    });
    await ctrl.handleTrigger(makePayload({ text: '保持本地。' }));
    expect(ctrl.getSnapshot().status).toBe('playing');
    localStorage.setItem('readest-quick-read-selected-voice-v2', '{bad');
    catalog.sync();
    expect(ctrl.getSnapshot()).toMatchObject({
      status: 'error',
      errorCode: 'selected_voice_unavailable',
    });
    ctrl.dispose();
  });

  it('clears stale #activeTarget in finished_reply when catalog selection changes so rereadReply uses the new voice', async () => {
    const services = [LOCAL_SERVICE, CLOUD_MINIMAX];
    TTSUtils.setGlobalDefaultVoice('custom-tts', `${CLOUD_MINIMAX.id}:cloud-voice`, 'zh-CN');
    const catalog = new QuickReadVoiceCatalog(() => services);
    catalog.sync();
    const audio = makeFakeAudio();
    const synthesizedServices: string[] = [];
    const synthesize = vi.fn(async (target: { serviceId: string }) => {
      synthesizedServices.push(target.serviceId);
      return new ArrayBuffer(16);
    });
    const ctrl = new QuickReadController({
      getServices: () => services,
      voiceCatalog: catalog,
      audioDriver: audio.driver,
      synthesize,
    });
    await ctrl.handleTrigger(makePayload({ text: '重读切换音色。' }));
    audio.emitChunkEnd(0);
    audio.emitEnd();
    await Promise.resolve();
    expect(ctrl.getSnapshot().status).toBe('finished_reply');

    const localVoice = catalog.getSnapshot().groups.find((g) => g.id === LOCAL_SERVICE.id)!
      .voices[0]!;
    catalog.select(localVoice);
    await ctrl.rereadReply();
    expect(synthesizedServices).toEqual([CLOUD_MINIMAX.id, LOCAL_SERVICE.id]);
    ctrl.dispose();
  });

  it('skips disk cache write on replacement synthesis when disk cache is cleared during buffer prepare', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:demo', 'zh-CN');
    const status = { clearEpoch: 0, enabled: true, bytes: 0 };
    const allowed = { sourceOrigin: 'ax_selection' as const, allowDiskCache: true };
    const packet = () => {
      const buffer = new ArrayBuffer(24);
      new DataView(buffer).setBigInt64(0, BigInt(Date.now() + 30_000));
      return buffer;
    };
    const write = vi.fn(async () => status);
    const read = vi.fn(async () => packet());
    const disk = new QuickReadAudioCache({
      control: vi.fn(async (action) =>
        action === 'clear' ? { clearEpoch: 1, enabled: true, bytes: 0 } : status,
      ),
      read,
      write,
    });
    const fake = makeFakeAudio();
    let clearedOnce = false;
    vi.mocked(fake.driver.createMonoBuffer).mockImplementation(async (samples, sr) => {
      if (!clearedOnce) {
        clearedOnce = true;
        await disk.clear();
      }
      return makeFakeBuffer(samples.length / sr, sr);
    });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: fake.driver,
      synthesize,
      diskCache: disk,
    });
    ctrl.updateSettings({});
    await ctrl.handleTrigger(makePayload({ ...allowed, text: '清理竞态测试。' }));
    expect(read).toHaveBeenCalledTimes(1);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    ctrl.dispose();
  });

  it('tracks duplicate oversized #taskAudio clause hits and prunes superseded keys on voice switch', async () => {
    const services = [LOCAL_SERVICE, CLOUD_MINIMAX];
    TTSUtils.setGlobalDefaultVoice('custom-tts', `${LOCAL_SERVICE.id}:demo`, 'zh-CN');
    const catalog = new QuickReadVoiceCatalog(() => services);
    catalog.sync();
    const audio = makeFakeAudio({ duration: 90 });
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => services,
      voiceCatalog: catalog,
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudPrefetchMode: 'eager' });
    await ctrl.handleTrigger(makePayload({ text: '重复长句。重复长句。' }));
    await vi.waitFor(() => expect(audio.getScheduledCount()).toBe(2));
    expect(synthesize).toHaveBeenCalledTimes(1);

    // Finishing clause 0 must NOT evict the oversized entry still bound to clause 1.
    audio.emitChunkEnd(0);
    await ctrl.prevClause();
    expect(synthesize).toHaveBeenCalledTimes(1);

    // Switching voice overwrites clause 0's key and prunes the orphaned old oversized entry.
    const cloudVoice = catalog.getSnapshot().groups.find((g) => g.id === CLOUD_MINIMAX.id)!
      .voices[0]!;
    await ctrl.selectVoice(cloudVoice);
    await vi.waitFor(() => expect(audio.getScheduledCount()).toBe(2));
    expect(synthesize).toHaveBeenCalledTimes(2);
    const localVoice = catalog.getSnapshot().groups.find((g) => g.id === LOCAL_SERVICE.id)!
      .voices[0]!;
    await ctrl.selectVoice(localVoice);
    expect(synthesize).toHaveBeenCalledTimes(3);
    ctrl.dispose();
  });

  it('supports 0.05x ultra-slow speed, clamps 0.01 to 0.05, caps gapSec, and skips no-op setRate', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', `${LOCAL_SERVICE.id}:demo`, 'zh-CN', {
      localOnly: true,
    });
    const audio = makeFakeAudio();
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE],
      audioDriver: audio.driver,
      synthesize,
    });
    await ctrl.handleTrigger(makePayload({ text: '语速滑条测试。' }));
    expect(synthesize).toHaveBeenCalledTimes(1);

    await ctrl.setRate(0.05);
    expect(ctrl.getSnapshot().rate).toBe(0.05);
    expect(synthesize).toHaveBeenCalledTimes(1);
    const countAfter005 = audio.getScheduledCount();
    expect(vi.mocked(audio.driver.scheduleChunk).mock.lastCall?.[2].gapSec).toBeLessThanOrEqual(
      0.6,
    );

    await ctrl.setRate(0.01);
    expect(ctrl.getSnapshot().rate).toBe(0.05);
    expect(audio.getScheduledCount()).toBe(countAfter005);

    await ctrl.setRate(0.05);
    expect(audio.getScheduledCount()).toBe(countAfter005);
    ctrl.dispose();
  });
});
