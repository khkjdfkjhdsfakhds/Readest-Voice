import { invoke } from '@tauri-apps/api/core';

export interface QuickReadCacheStatus {
  clearEpoch: number;
  enabled: boolean;
  bytes?: number;
  issue?: 'protection_failed' | 'delete_failed' | 'storage_failed' | 'cache_unavailable';
}

export interface QuickReadCacheHit {
  audio: ArrayBuffer;
  expiresAtMs: number;
  expiresAtMonotonicMs: number;
}

type CacheAction = 'enable' | 'disable' | 'clear' | 'status';
interface CacheTransport {
  control(action: CacheAction): Promise<QuickReadCacheStatus>;
  read(requestId: string, key: string, clearEpoch: number, discard: boolean): Promise<ArrayBuffer>;
  write(
    requestId: string,
    key: string,
    clearEpoch: number,
    audio: ArrayBuffer,
  ): Promise<QuickReadCacheStatus>;
}

const nativeTransport: CacheTransport = {
  control: (action) => invoke('quick_read_cache_control', { action }),
  read: (requestId, key, clearEpoch, discard) =>
    invoke('quick_read_cache_read', { requestId, key, clearEpoch, discard }),
  write: (requestId, key, clearEpoch, audio) =>
    invoke('quick_read_cache_write', audio, {
      headers: {
        'x-quick-read-request': requestId,
        'x-quick-read-key': key,
        'x-quick-read-epoch': String(clearEpoch),
      },
    }),
};

interface CacheToken {
  revision: number;
  clearEpoch: number;
}

const initial: QuickReadCacheStatus = { clearEpoch: 0, enabled: false };

export class QuickReadAudioCache {
  #revision = 0;
  #desired?: boolean;
  #state = initial;
  #queue = Promise.resolve();
  #listeners = new Set<() => void>();

  constructor(private readonly transport: CacheTransport = nativeTransport) {}

  getSnapshot = () => this.#state;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #publish(state: QuickReadCacheStatus) {
    this.#state = state;
    this.#listeners.forEach((listener) => listener());
  }

  configure(enabled: boolean) {
    if (this.#desired === enabled) return this.#queue;
    this.#desired = enabled;
    return this.#control(enabled ? 'enable' : 'disable');
  }

  clear = () => this.#control('clear');
  sweep = () => this.#control('status');

  #control(action: CacheAction) {
    const revision = action === 'status' ? this.#revision : ++this.#revision;
    if (action !== 'status') this.#publish({ ...this.#state, enabled: false });
    this.#queue = this.#queue.then(async () => {
      try {
        const state = await this.transport.control(action);
        if (revision === this.#revision) this.#publish(state);
      } catch {
        if (revision === this.#revision) {
          this.#publish({
            ...initial,
            issue:
              action === 'disable' || action === 'clear' ? 'delete_failed' : 'cache_unavailable',
          });
        }
      }
    });
    return this.#queue;
  }

  async capture(allowDiskCache: boolean): Promise<CacheToken | undefined> {
    if (!allowDiskCache || !this.#desired) return;
    const revision = this.#revision;
    await this.#queue;
    return revision === this.#revision ? this.captureCurrent(allowDiskCache) : undefined;
  }

  captureCurrent(allowDiskCache: boolean): CacheToken | undefined {
    if (allowDiskCache && this.#desired && this.#state.enabled) {
      return { revision: this.#revision, clearEpoch: this.#state.clearEpoch };
    }
    return undefined;
  }

  isCurrent(token: CacheToken | undefined): token is CacheToken {
    return Boolean(
      token &&
        this.#desired &&
        this.#state.enabled &&
        token.revision === this.#revision &&
        token.clearEpoch === this.#state.clearEpoch,
    );
  }

  async read(
    token: CacheToken | undefined,
    requestId: string,
    key: string,
  ): Promise<QuickReadCacheHit | undefined> {
    if (!this.isCurrent(token)) return;
    try {
      const packet = await this.transport.read(requestId, key, token.clearEpoch, false);
      if (!this.isCurrent(token) || packet.byteLength <= 8) return;
      const expiresAtMs = Number(new DataView(packet).getBigInt64(0));
      const remaining = expiresAtMs - Date.now();
      if (remaining <= 0 || remaining > 86_400_000) return;
      return {
        audio: packet.slice(8),
        expiresAtMs,
        expiresAtMonotonicMs: performance.now() + remaining,
      };
    } catch {
      // The existing billing ledger still decides whether a miss may synthesize.
      return undefined;
    }
  }

  async discard(token: CacheToken | undefined, requestId: string, key: string) {
    if (this.isCurrent(token))
      await this.transport.read(requestId, key, token.clearEpoch, true).catch(() => {});
  }

  async write(token: CacheToken | undefined, requestId: string, key: string, audio: ArrayBuffer) {
    if (!this.isCurrent(token) || audio.byteLength > 100_000_000 - 36) return;
    try {
      const state = await this.transport.write(requestId, key, token.clearEpoch, audio);
      if (this.isCurrent(token) && state.clearEpoch === token.clearEpoch) this.#publish(state);
    } catch {
      // The native backend may reject a cancelled request. Playback is independent.
    }
  }
}

export const quickReadAudioCache = new QuickReadAudioCache();
