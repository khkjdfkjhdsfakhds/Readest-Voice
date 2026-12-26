// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { CachingProvider, type TTSCacheStore } from '@/services/tts/providers/cache';
import type {
  SpeechProvider,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
} from '@/services/tts/providers/types';

const makeAudio = (byte: number): SpeechSynthesisResult => ({
  audio: new Uint8Array([byte, byte, byte, byte]).buffer,
  boundaries: [{ offset: 0, duration: 1_000_000, text: 'hello' }],
});

class MemoryStore implements TTSCacheStore {
  map = new Map<string, { audio: ArrayBuffer; boundaries: SpeechSynthesisResult['boundaries'] }>();
  get = vi.fn(async (key: string) => this.map.get(key) ?? null);
  put = vi.fn(
    async (
      key: string,
      entry: { audio: ArrayBuffer; boundaries: SpeechSynthesisResult['boundaries'] },
    ) => {
      this.map.set(key, entry);
    },
  );
}

const req = (text = 'hello', voice = 'local-voxcpm2:sweet'): SpeechSynthesisRequest => ({
  lang: 'zh-CN',
  text,
  voice,
  pitch: 1.0,
});

const flush = async (times = 5) => {
  for (let i = 0; i < times; i++) await Promise.resolve();
};

describe('CachingProvider aborted in-flight promise isolation', () => {
  let store: MemoryStore;

  beforeEach(() => {
    store = new MemoryStore();
  });

  test('a fresh request never attaches to an in-flight promise whose caller is aborting', async () => {
    // Simulate a slow-to-unwind inner synthesis (like HTTP abort cleanup that
    // rejects a tick later after signal.abort()).
    const calls: Array<{
      signal: AbortSignal;
      resolve: (res: SpeechSynthesisResult) => void;
      reject: (err: unknown) => void;
    }> = [];

    const inner: SpeechProvider = {
      id: 'custom-tts',
      label: 'Custom',
      cacheable: true,
      init: async () => true,
      getAllVoices: async () => [],
      synthesize: vi.fn((_req, signal) => {
        return new Promise<SpeechSynthesisResult>((resolve, reject) => {
          calls.push({ signal, resolve, reject });
        });
      }),
    };

    const provider = new CachingProvider(inner, store);
    const ac1 = new AbortController();
    const p1 = provider.synthesize(req(), ac1.signal);
    await flush();
    expect(calls).toHaveLength(1);

    // Caller 1 aborts (e.g. rapid voice switch A -> B -> A or seek), while
    // inner call #1 has NOT yet rejected/settled its promise.
    ac1.abort();

    // Caller 2 immediately requests the same sentence with a fresh signal.
    const ac2 = new AbortController();
    const p2 = provider.synthesize(req(), ac2.signal);
    await flush();

    // Inner call #1 must have been aborted, and caller 2 must have started a
    // brand new synthesis (#2) instead of attaching to call #1's dying promise.
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal.aborted).toBe(false);

    // Now inner call #1 unwinds with AbortError while call #2 resolves cleanly.
    calls[0]!.reject(new DOMException('Aborted', 'AbortError'));
    calls[1]!.resolve(makeAudio(42));

    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    const res2 = await p2;
    expect(new Uint8Array(res2.audio)[0]).toBe(42);
  });

  test('aborting one of two concurrent callers does not abort underlying synthesis for the remaining active caller', async () => {
    const calls: Array<{
      signal: AbortSignal;
      resolve: (res: SpeechSynthesisResult) => void;
    }> = [];

    const inner: SpeechProvider = {
      id: 'custom-tts',
      label: 'Custom',
      cacheable: true,
      init: async () => true,
      getAllVoices: async () => [],
      synthesize: vi.fn((_req, signal) => {
        return new Promise<SpeechSynthesisResult>((resolve) => {
          calls.push({ signal, resolve });
        });
      }),
    };

    const provider = new CachingProvider(inner, store);
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = provider.synthesize(req(), ac1.signal);
    const p2 = provider.synthesize(req(), ac2.signal);
    await flush();
    expect(calls).toHaveLength(1);

    // Caller 1 (e.g. a preload) aborts while Caller 2 (live playback) is still awaiting.
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });

    // Underlying synthesis must NOT be aborted while Caller 2 still needs it.
    expect(calls[0]!.signal.aborted).toBe(false);

    calls[0]!.resolve(makeAudio(7));
    const res2 = await p2;
    expect(new Uint8Array(res2.audio)[0]).toBe(7);
    expect(inner.synthesize).toHaveBeenCalledTimes(1);
  });

  test('aborting the last active caller aborts underlying synthesis immediately', async () => {
    let innerSignal: AbortSignal | undefined;
    const inner: SpeechProvider = {
      id: 'custom-tts',
      label: 'Custom',
      cacheable: true,
      init: async () => true,
      getAllVoices: async () => [],
      synthesize: vi.fn((_req, signal) => {
        innerSignal = signal;
        return new Promise<SpeechSynthesisResult>(() => {});
      }),
    };

    const provider = new CachingProvider(inner, store);
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = provider.synthesize(req(), ac1.signal);
    const p2 = provider.synthesize(req(), ac2.signal);
    await flush();

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(innerSignal!.aborted).toBe(false);

    ac2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(innerSignal!.aborted).toBe(true);
  });

  test('a joining caller that aborts rejects immediately without waiting on or cancelling the first caller', async () => {
    let resolveInner!: (res: SpeechSynthesisResult) => void;
    let innerSignal: AbortSignal | undefined;
    const inner: SpeechProvider = {
      id: 'custom-tts',
      label: 'Custom',
      cacheable: true,
      init: async () => true,
      getAllVoices: async () => [],
      synthesize: vi.fn((_req, signal) => {
        innerSignal = signal;
        return new Promise<SpeechSynthesisResult>((resolve) => {
          resolveInner = resolve;
        });
      }),
    };

    const provider = new CachingProvider(inner, store);
    const ac1 = new AbortController();
    const ac2 = new AbortController();

    const p1 = provider.synthesize(req(), ac1.signal);
    const p2 = provider.synthesize(req(), ac2.signal);
    await flush();

    ac2.abort();
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(innerSignal!.aborted).toBe(false);

    resolveInner(makeAudio(9));
    const res1 = await p1;
    expect(new Uint8Array(res1.audio)[0]).toBe(9);
  });

  test('does not fire inner abort when caller signal aborts AFTER synthesis already completed', async () => {
    let innerSignal: AbortSignal | undefined;
    const inner: SpeechProvider = {
      id: 'custom-tts',
      label: 'Custom',
      cacheable: true,
      init: async () => true,
      getAllVoices: async () => [],
      synthesize: vi.fn(async (_req, signal) => {
        innerSignal = signal;
        return makeAudio(12);
      }),
    };

    const provider = new CachingProvider(inner, store);
    const ac = new AbortController();
    const res = await provider.synthesize(req(), ac.signal);
    expect(new Uint8Array(res.audio)[0]).toBe(12);

    // Post-completion abort must never propagate to the finished inner request.
    ac.abort();
    expect(innerSignal!.aborted).toBe(false);
  });

  test('rejects immediately if caller signal is already aborted without touching inner provider', async () => {
    const inner: SpeechProvider = {
      id: 'custom-tts',
      label: 'Custom',
      cacheable: true,
      init: async () => true,
      getAllVoices: async () => [],
      synthesize: vi.fn(async () => makeAudio(1)),
    };

    const provider = new CachingProvider(inner, store);
    const ac = new AbortController();
    ac.abort();
    await expect(provider.synthesize(req(), ac.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(inner.synthesize).not.toHaveBeenCalled();
  });
});
