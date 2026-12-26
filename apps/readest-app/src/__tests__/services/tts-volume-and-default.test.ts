import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { WebAudioPlayer, type TTSAudioContext } from '@/services/tts/WebAudioPlayer';

function createFakeAudioContext() {
  const gainNodes: Array<{
    gain: {
      value: number;
      cancelScheduledValues: ReturnType<typeof vi.fn>;
      setValueAtTime: ReturnType<typeof vi.fn>;
      linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }> = [];

  const ctx = {
    currentTime: 1,
    state: 'running',
    destination: {},
    onstatechange: null as (() => void) | null,
    resume: vi.fn(async () => {}),
    suspend: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      onended: null as (() => void) | null,
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    })),
    createGain: vi.fn(() => {
      const node = {
        gain: {
          value: 1,
          cancelScheduledValues: vi.fn(),
          setValueAtTime: vi.fn(function (this: { value: number }, v: number) {
            this.value = v;
          }),
          linearRampToValueAtTime: vi.fn(function (this: { value: number }, v: number) {
            this.value = v;
          }),
        },
        connect: vi.fn(),
        disconnect: vi.fn(),
      };
      gainNodes.push(node);
      return node;
    }),
    createBuffer: vi.fn(() => ({
      sampleRate: 24000,
      length: 24000,
      duration: 1,
      getChannelData: () => new Float32Array(24000),
      copyToChannel: vi.fn(),
    })),
    decodeAudioData: vi.fn(),
  };

  return { ctx: ctx as unknown as TTSAudioContext, gainNodes };
}

describe('TTSUtils volume and global default voice', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('persists and clamps TTS volume cleanly to [0, 1]', () => {
    expect(TTSUtils.getVolume()).toBe(1);
    expect(TTSUtils.setVolume(0.65)).toBe(0.65);
    expect(TTSUtils.getVolume()).toBe(0.65);
    expect(TTSUtils.setVolume(-0.2)).toBe(0);
    expect(TTSUtils.getVolume()).toBe(0);
    expect(TTSUtils.setVolume(1.8)).toBe(1);
    expect(TTSUtils.getVolume()).toBe(1);
  });

  it('persists an explicit global default voice and marks local-only custom services', () => {
    expect(TTSUtils.getGlobalDefaultVoice()).toBeNull();

    TTSUtils.setGlobalDefaultVoice('custom-tts', 'local-voxcpm2:voxcpm2_girl_sweet', 'zh', {
      localOnly: true,
    });

    expect(TTSUtils.getGlobalDefaultVoice()).toEqual({
      engine: 'custom-tts',
      voiceId: 'local-voxcpm2:voxcpm2_girl_sweet',
      lang: 'zh',
      localOnly: true,
    });
    expect(TTSUtils.isRememberedLocalOnlyService('local-voxcpm2')).toBe(true);
    expect(TTSUtils.getPreferredClient('zh')).toBe('custom-tts');
    expect(TTSUtils.getPreferredVoice('custom-tts', 'zh')).toBe('local-voxcpm2:voxcpm2_girl_sweet');
  });

  it('clears explicit global default cleanly and notifies listeners on favorites/default changes', () => {
    const listener = vi.fn();
    const unsub = TTSUtils.subscribePreferences(listener);
    TTSUtils.setGlobalDefaultVoice('edge-tts', 'zh-CN-XiaoxiaoNeural', 'zh-CN');
    TTSUtils.toggleFavoriteVoice('edge-tts', 'zh-CN-XiaoxiaoNeural');
    TTSUtils.setVolume(0.8);
    expect(listener).toHaveBeenCalledTimes(3);

    TTSUtils.clearGlobalDefaultVoice();
    expect(TTSUtils.getGlobalDefaultVoice()).toBeNull();
    unsub();
  });
});

describe('WebAudioPlayer live volume control', () => {
  it('routes volume through a separate master gain node so resume fade-in is never cancelled', async () => {
    const { ctx, gainNodes } = createFakeAudioContext();
    const player = new WebAudioPlayer(() => ctx);
    await player.ensureContext();

    player.setVolume(0.5);
    expect(player.getVolume()).toBe(0.5);

    const gen = player.startSession(() => {});
    const buf = await player.createMonoBuffer(new Float32Array(24000), 24000);
    player.scheduleChunk(gen, buf, { trimStartSec: 0, mediaScale: 1, gapSec: 0.1 });

    // gainNodes[0] = master volume gain, gainNodes[1] = chunk fade gain.
    expect(gainNodes).toHaveLength(2);
    const masterGain = gainNodes[0]!;
    const chunkGain = gainNodes[1]!;
    expect(masterGain.gain.value).toBe(0.5);
    expect(chunkGain.gain.value).toBe(1);

    // Live volume drag ramps only masterGain, leaving per-chunk gain untouched.
    player.setVolume(0.25);
    expect(masterGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.25, expect.any(Number));
    expect(masterGain.gain.value).toBe(0.25);
    expect(chunkGain.gain.cancelScheduledValues).not.toHaveBeenCalled();
  });

  it('mutes an already-playing chunk started at default 100% volume (P2-04)', async () => {
    const { ctx, gainNodes } = createFakeAudioContext();
    const player = new WebAudioPlayer(() => ctx);
    await player.ensureContext();

    // Start playing WITHOUT calling setVolume first (default volume = 1.0).
    const gen = player.startSession(() => {});
    const buf = await player.createMonoBuffer(new Float32Array(24000), 24000);
    player.scheduleChunk(gen, buf, { trimStartSec: 0, mediaScale: 1, gapSec: 0.1 });

    expect(gainNodes).toHaveLength(1);
    const chunkGain = gainNodes[0]!;

    // First mute lazily inserts masterGain, re-routes the already-playing chunk
    // through it without touching the chunk's fade ramp, and ramps masterGain to 0.
    player.setVolume(0);
    expect(gainNodes).toHaveLength(2);
    const masterGain = gainNodes[1]!;
    expect(chunkGain.disconnect).toHaveBeenCalledOnce();
    expect(chunkGain.connect).toHaveBeenCalledWith(masterGain);
    expect(masterGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, expect.any(Number));
    expect(masterGain.gain.value).toBe(0);
    expect(chunkGain.gain.cancelScheduledValues).not.toHaveBeenCalled();
  });
});
