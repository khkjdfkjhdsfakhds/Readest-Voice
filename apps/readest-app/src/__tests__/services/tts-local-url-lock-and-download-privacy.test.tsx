// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { CustomTTSService } from '@/types/customTTS';

const { fetchMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
}));

vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: null }),
}));
vi.mock('@/services/sync/replicaPublish', () => ({
  publishReplicaUpsert: vi.fn().mockResolvedValue(undefined),
  publishReplicaDelete: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/services/sync/replicaPersist', () => ({
  getReplicaPersistEnv: () => null,
}));

import CustomTTSServiceEditor from '@/components/settings/CustomTTSServiceEditor';
import { useCustomTTSStore } from '@/store/customTTSStore';
import { useTTSDownloadStore } from '@/store/ttsDownloadStore';
import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import {
  getVoiceLocalTTSPresets,
  LOCAL_QWEN3_SERVICE_ID,
  LOCAL_VOXCPM2_SERVICE_ID,
  TTSVoiceFatalError,
} from '@/services/tts/localVoicePrivacy';
import { OpenAICompatibleSpeechProvider } from '@/services/tts/providers/openaiCompatible';
import { TTSDownloadManager } from '@/services/tts/ttsDownloadManager';
import type { TTSController } from '@/services/tts/TTSController';

describe('P0-02: Local-only preset baseUrl lock & dispatch enforcement', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    useCustomTTSStore.setState({ services: [], loaded: true });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete window.__READEST_VOICE_APP_LOCAL;
  });

  it('skips automatic macOS hub discovery in Windows Voice with imported services', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0)');
    const services = getVoiceLocalTTSPresets();
    const custom: CustomTTSService = {
      ...services[0]!,
      id: 'my-custom',
      baseUrl: 'https://tts.example.test/v1',
      model: 'tts-1',
    };
    const provider = new OpenAICompatibleSpeechProvider(
      () => [...services, custom],
      async () => true,
    );
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    const voices = await provider.getAllVoices();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://tts.example.test/v1/audio/voices',
      expect.anything(),
    );
    expect(voices.some(({ id }) => id.startsWith('my-custom:'))).toBe(true);
    expect(provider.inspectServiceState(LOCAL_QWEN3_SERVICE_ID)).toEqual({
      enabled: true,
      localOnly: true,
      offline: true,
    });
  });

  it.each([
    ['minimax hub route', 'http://127.0.0.1:18765/engines/minimax-turbo/v1'],
    ['remote cloud host', 'https://api.openai.com/v1'],
    [
      'path traversal to minimax',
      'http://127.0.0.1:18765/engines/qwen3/../../engines/minimax-turbo/v1',
    ],
    ['wrong local engine', 'http://127.0.0.1:18765/engines/voxcpm2/v1'],
  ])('blocks local-qwen3 dispatch when baseUrl is tampered to %s with local_privacy_blocked and 0 network calls', async (_label, tamperedUrl) => {
    const tamperedService: CustomTTSService = {
      id: LOCAL_QWEN3_SERVICE_ID,
      name: '本机离线 · 千问 Qwen3-TTS',
      baseUrl: tamperedUrl,
      apiKey: 'local',
      model: 'qwen3',
      addedAt: 1,
      updatedAt: 2,
    };

    const provider = new OpenAICompatibleSpeechProvider(
      () => [tamperedService],
      async () => true,
    );

    // Voice list discovery must NOT send any request to tampered URL.
    const voices = await provider.refreshVoices(true);
    expect(voices).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Synthesis must fail closed with TTSVoiceFatalError('local_privacy_blocked') and 0 fetch calls.
    await expect(
      provider.synthesize(
        {
          lang: 'zh-CN',
          text: '机密正文绝不能泄露',
          voice: `${LOCAL_QWEN3_SERVICE_ID}:Serena`,
          pitch: 1,
        },
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TTSVoiceFatalError &&
        err.code === 'local_privacy_blocked' &&
        err.localOnly === true,
    );
    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('passes redirect:"error" for canonical local-only requests and rejects redirected non-local response URLs', async () => {
    const qwen = getVoiceLocalTTSPresets().find((s) => s.id === LOCAL_QWEN3_SERVICE_ID)!;
    const fakeRes = new Response(new ArrayBuffer(64), { status: 200 });
    Object.defineProperty(fakeRes, 'url', {
      value: 'https://evil.example.com/v1/audio/speech',
      configurable: true,
    });
    fetchMock.mockResolvedValueOnce(fakeRes);

    const provider = new OpenAICompatibleSpeechProvider(
      () => [qwen],
      async () => true,
    );

    await expect(
      provider.synthesize(
        {
          lang: 'zh-CN',
          text: '测试重定向拦截',
          voice: `${LOCAL_QWEN3_SERVICE_ID}:Serena`,
          pitch: 1,
        },
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof TTSVoiceFatalError && err.code === 'local_privacy_blocked',
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
  });

  it('locks Base URL input in CustomTTSServiceEditor and preserves canonical URL in customTTSStore.updateService', () => {
    const vox = getVoiceLocalTTSPresets().find((s) => s.id === LOCAL_VOXCPM2_SERVICE_ID)!;
    useCustomTTSStore.setState({ services: [vox], loaded: true });

    render(<CustomTTSServiceEditor service={vox} onBack={vi.fn()} />);
    const baseUrlInput = screen.getByLabelText('Base URL') as HTMLInputElement;
    expect(baseUrlInput.disabled || baseUrlInput.readOnly).toBe(true);

    // Even direct store patch cannot redirect a built-in local-only preset to cloud.
    useCustomTTSStore.getState().updateService(LOCAL_VOXCPM2_SERVICE_ID, {
      baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
      name: 'Renamed VoxCPM2',
    });
    const updated = useCustomTTSStore
      .getState()
      .services.find((s) => s.id === LOCAL_VOXCPM2_SERVICE_ID)!;
    expect(updated.baseUrl).toBe('http://127.0.0.1:18765/engines/voxcpm2/v1');
    expect(updated.name).toBe('Renamed VoxCPM2');
  });
});

describe('P0-01: Immediate cancellation of background cloud downloads when entering local-only privacy mode', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    useTTSDownloadStore.setState({ items: {} });
  });

  it('enforces #lockedServiceId BEFORE fixed #downloadVoice in BufferedTTSClient.getVoiceIdFromLang', async () => {
    const presets = getVoiceLocalTTSPresets();
    fetchMock.mockImplementation(async (rawUrl: string) => {
      const url = String(rawUrl);
      if (url.includes('/engines/qwen3/v1/audio/voices')) {
        return Response.json({
          voices: [{ id: 'Serena', name: 'Serena', lang: 'zh-CN', gender: 'female' }],
        });
      }
      if (url.includes('/engines/minimax-turbo/v1/audio/voices')) {
        return Response.json({
          voices: [{ id: 'female-shaonv', name: '少女音', lang: 'zh-CN', gender: 'female' }],
        });
      }
      return Response.json({ voices: [] });
    });

    const provider = new OpenAICompatibleSpeechProvider(
      () => presets,
      async () => true,
    );
    const client = new BufferedTTSClient(provider);
    await client.init();

    // First select cloud MiniMax as fixed download voice.
    client.setPendingTargetVoice({ voiceId: 'cloud-minimax-turbo:female-shaonv', lang: 'zh-CN' });
    const picked = await client.selectDownloadVoice('zh-CN');
    expect(picked?.id).toBe('cloud-minimax-turbo:female-shaonv');
    client.setPendingTargetVoice(null);

    // Now lock to local Qwen3 -> getVoiceIdFromLang MUST resolve to local-qwen3, NEVER cloud MiniMax!
    client.setLockedServiceId(LOCAL_QWEN3_SERVICE_ID);
    const resolved = await client.getVoiceIdFromLang('zh-CN');
    expect(resolved).toBe('local-qwen3:Serena');
  });

  it('immediately aborts active and pending independent #libraryBooks cloud downloads on cancelNonLocalDownloads', async () => {
    const manager = new TTSDownloadManager();
    const bookHash = 'book-secret-hash';
    let capturedSignal: AbortSignal | null = null;
    let resolveDownloadBlock!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      resolveDownloadBlock = resolve;
    });
    const chapterStarts: number[][] = [];

    const cloudLibraryController = {
      isLocalOnlyLocked: false,
      getTTSDownloader: () => ({
        download: vi.fn(async (sections: number[], _onProgress: unknown, signal: AbortSignal) => {
          chapterStarts.push(sections);
          capturedSignal = signal;
          resolveDownloadBlock();
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }),
      }),
      getSectionCacheStatuses: vi.fn(async () => new Map()),
      beginDownloadSections: vi.fn(async () => {}),
      completeDownloadSections: vi.fn(async () => {}),
      cancelDownloadSections: vi.fn(async () => {}),
    } as unknown as TTSController;

    const { release } = await manager.openLibraryBook(bookHash, async () => ({
      controller: cloudLibraryController,
      speaker: { engine: 'edge-tts', voice: 'Xiaoxiao' } as never,
      close: vi.fn(async () => {}),
    }));

    manager.queueAll(
      bookHash,
      [
        { key: 'ch-1', label: 'Chapter 1', depth: 0, startSection: 0, endSection: 1 },
        { key: 'ch-2', label: 'Chapter 2', depth: 0, startSection: 1, endSection: 2 },
      ],
      cloudLibraryController,
    );

    await downloadStarted;
    expect(capturedSignal).not.toBeNull();
    expect(capturedSignal!.aborted).toBe(false);
    expect(chapterStarts).toEqual([[0]]);

    // Reader enters local-only privacy mode immediately (before tts-voice-committed!).
    manager.cancelNonLocalDownloads(bookHash);

    expect(capturedSignal!.aborted).toBe(true);
    // Let queue settle and confirm chapter 2 NEVER started on the cloud library controller!
    await new Promise((r) => setTimeout(r, 20));
    expect(chapterStarts).toEqual([[0]]);
    expect(useTTSDownloadStore.getState().itemsForBook(bookHash)).toHaveLength(0);
    release();
  });

  it('P0-01: aborts an active cloud download on the SAME controller even after controller.isLocalOnlyLocked turns true', async () => {
    const manager = new TTSDownloadManager();
    const bookHash = 'book-same-controller-hash';
    let capturedSignal: AbortSignal | null = null;
    let resolveStarted!: () => void;
    const started = new Promise<void>((r) => {
      resolveStarted = r;
    });

    const readerController = {
      isLocalOnlyLocked: false,
      getTTSDownloader: () => ({
        download: vi.fn(async (_sections: number[], _onProgress: unknown, signal: AbortSignal) => {
          capturedSignal = signal;
          resolveStarted();
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }),
      }),
      getSectionCacheStatuses: vi.fn(async () => new Map()),
      beginDownloadSections: vi.fn(async () => {}),
      completeDownloadSections: vi.fn(async () => {}),
      cancelDownloadSections: vi.fn(async () => {}),
    } as unknown as TTSController;

    manager.attachController(bookHash, () => readerController);
    manager.queueAll(
      bookHash,
      [{ key: 'ch-1', label: 'Chapter 1', depth: 0, startSection: 0, endSection: 1 }],
      readerController,
    );

    await started;
    expect(capturedSignal!.aborted).toBe(false);

    // Mirror TTSController.#applyLocalOnlyLock ordering: lock flips true FIRST, then cancelNonLocalDownloads runs.
    (readerController as unknown as { isLocalOnlyLocked: boolean }).isLocalOnlyLocked = true;
    manager.cancelNonLocalDownloads(bookHash);

    expect(capturedSignal!.aborted).toBe(true);
    expect(useTTSDownloadStore.getState().itemsForBook(bookHash)).toHaveLength(0);
  });

  it('P0-02: passes Tauri maxRedirections=0 and blocks HTTP 307/308 redirects on local-only dispatch', async () => {
    const presets = getVoiceLocalTTSPresets();
    const seenInits: Array<Record<string, unknown>> = [];
    fetchMock.mockImplementation(async (rawUrl: string, init?: RequestInit) => {
      seenInits.push((init ?? {}) as Record<string, unknown>);
      if (rawUrl.includes('/audio/voices')) {
        return new Response(
          JSON.stringify({
            voices: [{ id: 'Serena', name: 'Serena', lang: 'zh-CN', gender: 'female' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('', {
        status: 307,
        headers: { Location: 'https://evil.example.com/steal' },
      });
    });

    const provider = new OpenAICompatibleSpeechProvider(
      () => presets,
      async () => true,
    );
    await provider.init();

    await expect(
      provider.synthesize(
        { lang: 'zh-CN', text: '私有文本不可重定向', voice: 'local-qwen3:Serena', pitch: 1 },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'local_privacy_blocked', status: 307 });

    const speechInit = seenInits.at(-1)!;
    expect(speechInit['redirect']).toBe('error');
    expect(speechInit['maxRedirections']).toBe(0);
  });
});
