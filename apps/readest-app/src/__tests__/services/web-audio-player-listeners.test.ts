import { describe, expect, it, vi } from 'vitest';
import { WebAudioPlayer, type TTSAudioContext } from '@/services/tts/WebAudioPlayer';

function makeFakeContext(initialState: string, resumeImpl?: () => Promise<void>): TTSAudioContext {
  const ctx: TTSAudioContext = {
    currentTime: 0,
    state: initialState,
    destination: {},
    onstatechange: null,
    resume: vi.fn(async () => {
      if (resumeImpl) return resumeImpl();
      (ctx as { state: string }).state = 'running';
    }),
    suspend: vi.fn(async () => {
      (ctx as { state: string }).state = 'suspended';
    }),
    close: vi.fn(async () => {
      (ctx as { state: string }).state = 'closed';
    }),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      onended: null,
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    })),
    createGain: vi.fn(() => ({
      gain: {
        value: 1,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    })),
    createBuffer: vi.fn((_c, len, sr) => ({
      sampleRate: sr,
      length: len,
      duration: len / sr,
      getChannelData: () => new Float32Array(len),
      copyToChannel: vi.fn(),
    })),
    decodeAudioData: vi.fn(async () => ({
      sampleRate: 24000,
      length: 2400,
      duration: 0.1,
      getChannelData: () => new Float32Array(2400),
      copyToChannel: vi.fn(),
    })),
  };
  return ctx;
}

describe('WebAudioPlayer multi-listener & resume timeout', () => {
  it('does not clobber another player listener sharing the same AudioContext', async () => {
    const shared = makeFakeContext('running');
    const p1 = new WebAudioPlayer(() => shared);
    const p2 = new WebAudioPlayer(() => shared);
    const events1: string[] = [];
    const events2: string[] = [];

    await p1.ensureContext();
    await p2.ensureContext();
    p1.startSession((e) => events1.push(e.type));
    p2.startSession((e) => events2.push(e.type));

    // Simulate OS interruption triggering statechange while resume fails
    (shared as { state: string }).state = 'suspended';
    (shared.resume as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('blocked'));
    shared.onstatechange?.();
    await new Promise((r) => setTimeout(r, 20));

    expect(events1).toContain('context-error');
    expect(events2).toContain('context-error');

    await p1.shutdown();
    await p2.shutdown();
  });

  it('times out loudly when AudioContext.resume hangs forever', async () => {
    const hanging = makeFakeContext('suspended', () => new Promise(() => {}));
    const player = new WebAudioPlayer(() => hanging, { resumeTimeoutMs: 60 });
    await expect(player.ensureContext()).rejects.toThrow(/timed out/i);
    await player.shutdown();
  });
});
