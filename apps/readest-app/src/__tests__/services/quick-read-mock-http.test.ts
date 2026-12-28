// @vitest-environment node
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomTTSService } from '@/types/customTTS';
import {
  QuickReadController,
  type QuickReadAudioDriver,
} from '@/services/tts/quickRead/QuickReadController';
import type { QuickReadTriggerPayload } from '@/services/tts/quickRead/types';
import type { TTSAudioBuffer } from '@/services/tts/WebAudioPlayer';
import { TTSUtils } from '@/services/tts/TTSUtils';

// Use Node's actual HTTP client in place of the renderer's Tauri transport.
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetch }));

const CANARY = 'UPSTREAM_PRIVATE_CANARY';
const audioBuffer: TTSAudioBuffer = {
  duration: 0.25,
  sampleRate: 8000,
  length: 2000,
  getChannelData: () => new Float32Array(2000).fill(0.1),
  copyToChannel: () => {},
};
const payload = (requestId: string, text: string): QuickReadTriggerPayload => ({
  requestId,
  stateSeq: Number(requestId.slice(3)),
  lifecycle: 'active',
  text,
  mode: 'selection',
  sourceKind: 'selection',
  sourceAppName: '',
  sourceBundleId: '',
  extractorName: 'selection_exact',
  blocks: [],
  charCount: text.length,
  confidence: 'high',
});

describe('Quick Read through a loopback HTTP speech service', () => {
  let server: Server;
  let service: CustomTTSService;
  let sends: string[];
  let redirected: number;
  let behavior:
    | 'ok'
    | 'disconnect'
    | 'partial'
    | 'corrupt'
    | '5xx'
    | '408'
    | 'hang'
    | 'redirect'
    | '401';

  beforeEach(async () => {
    const preferences = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => preferences.get(key) ?? null,
      setItem: (key: string, value: string) => preferences.set(key, value),
      removeItem: (key: string) => preferences.delete(key),
    });
    sends = [];
    redirected = 0;
    behavior = 'ok';
    server = createServer(async (request, response) => {
      if (request.url === '/redirect-target') {
        redirected += 1;
        response.end();
        return;
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of request) chunks.push(chunk);
      sends.push(JSON.parse(Buffer.concat(chunks).toString()).input);
      switch (behavior) {
        case 'hang':
          return;
        case 'disconnect':
          request.socket.destroy();
          return;
        case 'partial':
          response.writeHead(200, { 'Content-Length': 64 });
          response.write('partial');
          setImmediate(() => response.destroy());
          return;
        case '5xx':
          response.writeHead(503).end(CANARY);
          return;
        case '408':
          response.writeHead(408).end(CANARY);
          return;
        case '401':
          response.writeHead(401).end(CANARY);
          return;
        case 'redirect':
          response.writeHead(307, { Location: '/redirect-target' }).end();
          return;
        case 'corrupt':
          response.end('invalid audio');
          return;
        case 'ok':
          response.end(new Uint8Array([1, 2, 3, 4]));
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    service = {
      id: 'mock-billable-proxy',
      name: 'Mock paid proxy',
      model: 'mock-model',
      baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
      addedAt: 1,
      updatedAt: 1,
    };
    TTSUtils.setGlobalDefaultVoice('custom-tts', service.id + ':voice', 'zh-CN');
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (!server?.listening) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const controller = () => {
    const driver: QuickReadAudioDriver = {
      ensureContext: async () => {},
      decode: async (audio) => {
        if (new Uint8Array(audio)[0] !== 1) throw new Error(CANARY);
        return audioBuffer;
      },
      createMonoBuffer: async () => audioBuffer,
      startSession: () => 1,
      scheduleChunk: () => {},
      endSession: () => {},
      abortSession: () => {},
      pauseContext: async () => {},
      resumeContext: async () => {},
      setVolume: () => {},
      shutdown: async () => {},
    };
    return new QuickReadController({ getServices: () => [service], audioDriver: driver });
  };

  it.each([
    'disconnect',
    'partial',
    '5xx',
    '408',
    'corrupt',
    'redirect',
  ] as const)('blocks an automatic resend after %s across stops and new controllers', async (outcome) => {
    behavior = outcome;
    const text = '请求次数核对。';
    const first = controller();
    await first.handleTrigger(payload('qr-1', text));
    expect(first.getSnapshot()).toMatchObject({
      status: 'error',
      actualDispatchedChars: text.length,
      errorCode: outcome === 'corrupt' ? 'succeeded_but_decode_failed' : 'uncertain_billing',
    });
    expect(first.getSnapshot().errorMessage).not.toContain(CANARY);
    await first.stop();
    behavior = 'ok';
    const second = controller();
    await second.handleTrigger(payload('qr-2', text));
    expect(second.getSnapshot()).toMatchObject({ status: 'error', actualDispatchedChars: 0 });
    expect(sends).toEqual([text]);
    expect(redirected).toBe(0);
    await second.retryClause();
    expect(second.getSnapshot()).toMatchObject({
      status: 'playing',
      actualDispatchedChars: text.length,
    });
    expect(sends).toEqual([text, text]);
    await second.stop();
  });

  it('records a post-send stop before re-reading the same sentence', async () => {
    behavior = 'hang';
    const control = controller();
    const text = '已提交后停止。';
    const first = control.handleTrigger(payload('qr-1', text));
    await vi.waitFor(() => expect(sends).toEqual([text]));
    await control.stop();
    behavior = 'ok';
    await control.handleTrigger(payload('qr-2', text));
    await first;
    expect(control.getSnapshot()).toMatchObject({
      status: 'error',
      errorCode: 'uncertain_billing',
    });
    expect(sends).toEqual([text]);
  });

  it('treats a rejection before synthesis as definitive and hides its response body', async () => {
    behavior = '401';
    const control = controller();
    const text = '明确拒绝。';
    await control.handleTrigger(payload('qr-1', text));
    expect(control.getSnapshot().errorCode).toBe('synthesis_error');
    expect(control.getSnapshot().errorMessage).not.toContain(CANARY);
    behavior = 'ok';
    await control.handleTrigger(payload('qr-2', text));
    expect(control.getSnapshot().status).toBe('playing');
    expect(sends).toEqual([text, text]);
    await control.stop();
  });
});
