import { describe, expect, it, vi } from 'vitest';
import {
  QuickReadAudioCache,
  type QuickReadCacheStatus,
} from '@/services/tts/quickRead/QuickReadAudioCache';
import { quickReadSourcePrivacy, type QuickReadSourceOrigin } from '@/services/tts/quickRead/types';

const key = 'a'.repeat(64);
const bytes = new ArrayBuffer(24);

function fixture() {
  let enabled = false;
  let epoch = 0;
  let stored = 0;
  let cannotDelete = false;
  const status = (): QuickReadCacheStatus => ({
    enabled: enabled && !cannotDelete,
    clearEpoch: epoch,
    bytes: stored,
    issue: cannotDelete ? 'delete_failed' : undefined,
  });
  const transport = {
    control: vi.fn(async (action: string) => {
      if (action === 'enable') enabled = true;
      if (action === 'disable') enabled = false;
      if (action === 'disable' || action === 'clear') {
        epoch += 1;
        if (!cannotDelete) stored = 0;
      }
      return status();
    }),
    read: vi.fn(async (_id: string, _key: string, _epoch: number, _discard: boolean) => {
      const packet = new ArrayBuffer(8 + stored);
      new DataView(packet).setBigInt64(0, BigInt(Date.now() + 5_000));
      return packet;
    }),
    write: vi.fn(async (_id: string, _key: string, at: number, audio: ArrayBuffer) => {
      if (enabled && at === epoch) stored = audio.byteLength;
      return status();
    }),
  };
  return {
    transport,
    cache: new QuickReadAudioCache(transport),
    cannotDelete: () => {
      cannotDelete = true;
    },
  };
}

describe('Quick Read disk cache epoch and privacy', () => {
  it('fences an old synthesis even when a new renderer restarts after clear', async () => {
    const { cache, transport } = fixture();
    await cache.configure(true);
    const capture = await cache.capture(true);
    await cache.write(capture, 'qr-1', key, bytes);
    await cache.clear();
    await cache.write(capture, 'qr-1', key, bytes);
    const restarted = new QuickReadAudioCache(transport);
    await restarted.configure(true);
    expect(await restarted.read(await restarted.capture(true), 'qr-2', key)).toBeUndefined();
    expect(transport.write).toHaveBeenCalledTimes(1);
    expect(restarted.getSnapshot().bytes).toBe(0);
  });

  it('cannot commit an encode that spans off and on', async () => {
    const { cache, transport } = fixture();
    await cache.configure(true);
    const old = await cache.capture(true);
    const disable = cache.configure(false);
    const enable = cache.configure(true);
    await Promise.all([disable, enable]);
    await cache.write(old, 'qr-1', key, bytes);
    expect(transport.write).not.toHaveBeenCalled();
    await cache.write(await cache.capture(true), 'qr-1', key, bytes);
    expect(transport.write).toHaveBeenCalledTimes(1);
  });

  it('discards an old read returned after clear begins', async () => {
    const { cache, transport } = fixture();
    await cache.configure(true);
    const epoch = await cache.capture(true);
    let finish!: (buffer: ArrayBuffer) => void;
    transport.read.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const reading = cache.read(epoch, 'qr-1', key);
    const clearing = cache.clear();
    const packet = new ArrayBuffer(9);
    new DataView(packet).setBigInt64(0, BigInt(Date.now() + 10_000));
    finish(packet);
    expect(await reading).toBeUndefined();
    await clearing;
  });

  it('reports remaining bytes and blocks persistence after a failed deletion', async () => {
    const { cache, cannotDelete } = fixture();
    await cache.configure(true);
    await cache.write(await cache.capture(true), 'qr-1', key, bytes);
    cannotDelete();
    await cache.clear();
    expect(cache.getSnapshot()).toMatchObject({
      enabled: false,
      bytes: 24,
      issue: 'delete_failed',
    });
    expect(await cache.capture(true)).toBeUndefined();
  });

  it('does not look up or persist restricted sources, including derived text', async () => {
    const { cache, transport } = fixture();
    await cache.configure(true);
    const restricted: QuickReadSourceOrigin[] = [
      'clipboard',
      'macos_service',
      'unknown',
      'quick_result',
    ];
    for (const sourceOrigin of restricted) {
      const source = quickReadSourcePrivacy({ sourceOrigin, allowDiskCache: true });
      const token = await cache.capture(source.allowDiskCache);
      await cache.read(token, 'qr-1', key);
      await cache.write(token, 'qr-1', key, bytes);
    }
    const derived = quickReadSourcePrivacy({
      sourceOrigin: 'derived_translation',
      allowDiskCache: true,
      originChain: ['ax_selection', 'clipboard'],
    });
    expect(derived.allowDiskCache).toBe(false);
    expect(transport.read).not.toHaveBeenCalled();
    expect(transport.write).not.toHaveBeenCalled();
    expect(
      quickReadSourcePrivacy({ sourceOrigin: 'ax_main_content', allowDiskCache: true })
        .allowDiskCache,
    ).toBe(true);
  });

  it('ignores expired packets and does not make a native write for oversized audio', async () => {
    const { cache, transport } = fixture();
    await cache.configure(true);
    const epoch = await cache.capture(true);
    const packet = new ArrayBuffer(9);
    new DataView(packet).setBigInt64(0, BigInt(Date.now()));
    transport.read.mockResolvedValueOnce(packet);
    expect(await cache.read(epoch, 'qr-1', key)).toBeUndefined();
    await cache.write(epoch, 'qr-1', key, new ArrayBuffer(100_000_001));
    expect(transport.write).not.toHaveBeenCalled();
  });
});
