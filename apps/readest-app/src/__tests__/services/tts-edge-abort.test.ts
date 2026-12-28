// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuthMock, wsInstances } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(),
  wsInstances: [] as Array<{
    url: string;
    closed: boolean;
    close: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    emit: (type: string, ev?: unknown) => void;
  }>,
}));

vi.mock('@/utils/fetch', () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: () => false,
  isCloudflareWorkers: () => false,
  getAPIBaseUrl: () => 'https://api.example.test',
}));

vi.mock('isomorphic-ws', () => {
  class FakeWebSocket {
    url: string;
    binaryType = 'arraybuffer';
    closed = false;
    #listeners = new Map<string, Set<(ev?: unknown) => void>>();
    send = vi.fn();
    close = vi.fn(() => {
      this.closed = true;
    });
    constructor(url: string) {
      this.url = url;
      wsInstances.push({
        url,
        closed: false,
        close: this.close,
        send: this.send,
        emit: (type: string, ev?: unknown) => {
          for (const fn of this.#listeners.get(type) ?? []) fn(ev);
        },
      });
      const record = wsInstances.at(-1)!;
      this.close.mockImplementation(() => {
        this.closed = true;
        record.closed = true;
      });
    }
    addEventListener(type: string, fn: (ev?: unknown) => void) {
      const set = this.#listeners.get(type) ?? new Set();
      set.add(fn);
      this.#listeners.set(type, set);
    }
  }
  return { default: FakeWebSocket };
});

import { EdgeSpeechTTS } from '@/libs/edgeTTS';
import { EdgeSpeechProvider } from '@/services/tts/providers/edge';

describe('P1-06: EdgeSpeechTTS aborts underlying HTTP / WebSocket synthesis when no callers remain', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    wsInstances.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes the actual normalized speech text for Quick Read accounting', () => {
    const edge = new EdgeSpeechProvider();
    expect(
      edge.effectiveText({
        text: 'cafe\u0301',
        lang: 'fr-FR',
        voice: 'fr-FR-DeniseNeural',
        pitch: 1,
      }),
    ).toBe('café');
  });

  it('opens no probe connection for Quick Read and aborts the first real clause', async () => {
    const edge = new EdgeSpeechProvider();
    edge.prepareQuickRead();
    expect(wsInstances).toHaveLength(0);
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    const controller = new AbortController();
    const result = edge.synthesize(
      { text: 'First actual clause.', lang: 'en-US', voice: 'en-US-AriaNeural', pitch: 1 },
      controller.signal,
    );
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(wsInstances).toHaveLength(1));
    controller.abort();
    await rejected;
    expect(wsInstances[0]?.closed).toBe(true);
  });

  it('aborts the underlying HTTP fetchWithAuth signal when the sole caller cancels', async () => {
    let capturedSignal: AbortSignal | undefined;
    let firstInitCall = true;
    fetchWithAuthMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (firstInitCall) {
        firstInitCall = false;
        return Promise.resolve(new Response(new ArrayBuffer(16), { status: 200 }));
      }
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const provider = new EdgeSpeechProvider();
    expect(await provider.init('https')).toBe(true);

    const ac = new AbortController();
    const synthPromise = provider.synthesize(
      { lang: 'zh-CN', text: '取消HTTP请求测试句子。', voice: 'zh-CN-XiaoxiaoNeural', pitch: 1 },
      ac.signal,
    );

    await vi.waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    ac.abort();
    await expect(synthPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(capturedSignal!.aborted).toBe(true);
  });

  it('closes the underlying WebSocket when the sole caller aborts a WSS synthesis', async () => {
    const tts = new EdgeSpeechTTS('wss');
    const ac = new AbortController();
    const p = tts.createAudioData(
      {
        lang: 'zh-CN',
        text: '取消WebSocket连接测试句子。',
        voice: 'zh-CN-XiaoxiaoNeural',
        rate: 1.0,
        pitch: 1.0,
      },
      ac.signal,
    );

    await vi.waitFor(() => expect(wsInstances).toHaveLength(1));
    const ws = wsInstances[0]!;
    expect(ws.closed).toBe(false);

    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(ws.closed).toBe(true);
  });

  it('keeps the underlying synthesis alive while a sibling caller awaits the same payload, then aborts only when all callers cancel', async () => {
    let capturedSignal: AbortSignal | undefined;
    let resolveHttp!: (res: Response) => void;
    fetchWithAuthMock.mockImplementation((_url: string, init?: RequestInit) => {
      capturedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        resolveHttp = resolve;
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const tts = new EdgeSpeechTTS('https');
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const payload = {
      lang: 'zh-CN',
      text: '共享去重请求测试句子。',
      voice: 'zh-CN-XiaoxiaoNeural',
      rate: 1.0,
      pitch: 1.0,
    };

    const p1 = tts.createAudioData(payload, ac1.signal);
    const p2 = tts.createAudioData(payload, ac2.signal);

    await vi.waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
    expect(capturedSignal).toBeDefined();

    // Caller 1 aborts -> Caller 2 is still waiting, so underlying request MUST NOT abort!
    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(capturedSignal!.aborted).toBe(false);

    // Underlying response resolves -> Caller 2 succeeds cleanly!
    resolveHttp(new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
    const res2 = await p2;
    expect(res2.data.byteLength).toBe(4);
  });
});
