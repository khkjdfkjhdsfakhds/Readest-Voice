import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { CustomTTSService } from '@/types/customTTS';
import {
  QuickReadController,
  type QuickReadAudioDriver,
} from '@/services/tts/quickRead/QuickReadController';
import type { QuickReadTriggerPayload } from '@/services/tts/quickRead/types';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { TTSVoiceFatalError } from '@/services/tts/localVoicePrivacy';
import type { TTSAudioBuffer, WebAudioPlayerEvent } from '@/services/tts/WebAudioPlayer';

const LOCAL_SERVICE: CustomTTSService = {
  id: 'local-voxcpm2',
  name: '本机离线 · VoxCPM2 48kHz',
  baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
  apiKey: 'local',
  model: 'voxcpm2',
  responseFormat: 'wav',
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

function makeFakeAudio(opts?: { clockAdvance?: boolean; ensureContextError?: Error }) {
  let gen = 0;
  let clock = 1.0;
  let onEvent: ((e: WebAudioPlayerEvent) => void) | null = null;
  let scheduled = 0;
  const driver: QuickReadAudioDriver = {
    ensureContext: vi.fn(async () => {
      if (opts?.ensureContextError) throw opts.ensureContextError;
    }),
    getAudioClockTime: vi.fn(() => {
      if (opts?.clockAdvance !== false) clock += 0.05;
      return clock;
    }),
    decode: vi.fn(async () => makeFakeBuffer(0.5)),
    createMonoBuffer: vi.fn(async (samples, sr) => makeFakeBuffer(samples.length / sr, sr)),
    startSession: vi.fn((cb) => {
      onEvent = cb;
      return ++gen;
    }),
    scheduleChunk: vi.fn((g) => {
      scheduled += 1;
      onEvent?.({ type: 'chunk-start', chunkIndex: scheduled - 1 });
      void g;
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
    emitEnd: () => onEvent?.({ type: 'session-end' }),
    getScheduledCount: () => scheduled,
  };
}

function makePayload(overrides: Partial<QuickReadTriggerPayload> = {}): QuickReadTriggerPayload {
  const text = overrides.text ?? '第一句。第二句。第三句。';
  return {
    requestId: 'qr-1',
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

  it('requires confirmation before sending long text to MiniMax cloud (even via 127.0.0.1 hub)', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudConfirmThreshold: 20 });

    await ctrl.handleTrigger(
      makePayload({
        text: '这是一段很长的云端测试文本，用于确认不会在未经允许的情况下扣费。'.repeat(2),
      }),
    );
    expect(ctrl.getSnapshot().status).toBe('awaiting_cloud_confirm');
    expect(ctrl.getSnapshot().localOnly).toBe(false);
    expect(synthesize).not.toHaveBeenCalled();

    await ctrl.confirmCloud();
    expect(synthesize).toHaveBeenCalled();
    expect(ctrl.getSnapshot().status).toBe('playing');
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

    await ctrl.setRate(1.5);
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
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });

    const p = ctrl.handleTrigger(makePayload({ text: '第一句。第二句。第三句。' }));
    await new Promise((r) => setTimeout(r, 15));
    await ctrl.selectVoice('local-voxcpm2:demo', 'custom-tts');
    releaseFirst(new ArrayBuffer(16));
    await p;

    const nonInitialCloudCalls = calls
      .slice(1)
      .filter((c) => c.serviceId === 'cloud-minimax-turbo');
    expect(nonInitialCloudCalls).toHaveLength(0);
    expect(ctrl.getSnapshot().localOnly).toBe(true);
  });

  it('P0-03: jumpToClause during awaiting_cloud_confirm does NOT bypass cloud confirmation', async () => {
    TTSUtils.setGlobalDefaultVoice('custom-tts', 'cloud-minimax-turbo:female-1', 'zh-CN');
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });
    ctrl.updateSettings({ cloudConfirmThreshold: 10 });

    await ctrl.handleTrigger(makePayload({ text: '第一句内容超过阈值。第二句内容也超过阈值。' }));
    expect(ctrl.getSnapshot().status).toBe('awaiting_cloud_confirm');

    await ctrl.jumpToClause(0);
    expect(ctrl.getSnapshot().status).toBe('awaiting_cloud_confirm');
    expect(synthesize).not.toHaveBeenCalled();

    await ctrl.rereadReply();
    expect(ctrl.getSnapshot().status).toBe('awaiting_cloud_confirm');
    expect(synthesize).not.toHaveBeenCalled();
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

    ctrl.beginExtracting();
    await ctrl.handleAutoPause('audio_route_changed');
    expect(ctrl.getSnapshot().status).toBe('paused');

    const p = ctrl.handleTrigger(makePayload({ text: '耳机断开测试。' }));
    await new Promise((r) => setTimeout(r, 15));
    await ctrl.handleAutoPause('audio_route_changed');
    releaseFirst(new ArrayBuffer(16));
    await p;

    expect(ctrl.getSnapshot().status).toBe('paused');
    expect(audio.getScheduledCount()).toBe(0);
  });

  it('UX-Edge: selecting an Edge Neural voice ID resolves as edge-tts, never custom-tts', async () => {
    const synthesize = vi.fn(async () => new ArrayBuffer(16));
    const audio = makeFakeAudio();
    const ctrl = new QuickReadController({
      getServices: () => [LOCAL_SERVICE, CLOUD_MINIMAX],
      audioDriver: audio.driver,
      synthesize,
    });

    await ctrl.selectVoice('zh-CN-XiaoxiaoNeural');
    expect(TTSUtils.getGlobalDefaultVoice()?.engine).toBe('edge-tts');
    expect(TTSUtils.getGlobalDefaultVoice()?.voiceId).toBe('zh-CN-XiaoxiaoNeural');
    expect(ctrl.getSnapshot().localOnly).toBe(false);
  });

  it('P1-09: pre-synthesis failure aborts queued chunks and preserves failed clause index for retry', async () => {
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
    expect(ctrl.getSnapshot().status).toBe('error');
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
