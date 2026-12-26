// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAIFetch } from '@/services/ai/utils/httpFetch';

const invokeMock = vi.fn();

const appRoot = path.resolve(__dirname, '../../..');

// RFC 7396 JSON Merge Patch — matches Tauri CLI `--config` merge semantics.
const mergeJsonPatch = (base: unknown, patch: unknown): unknown => {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return patch;
  }
  const target: Record<string, unknown> =
    base && typeof base === 'object' && !Array.isArray(base)
      ? { ...(base as Record<string, unknown>) }
      : {};
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value === null) {
      delete target[key];
    } else {
      target[key] = mergeJsonPatch(target[key], value);
    }
  }
  return target;
};

describe('Readest Voice standalone macOS Tauri config & scripts', () => {
  it('merges tauri.macos-voice.conf.json cleanly with isolated bundle ID, no updater, no colliding schemes, and no sourcemap upload', () => {
    const baseConf = JSON.parse(
      readFileSync(path.join(appRoot, 'src-tauri/tauri.conf.json'), 'utf8'),
    );
    const voiceOverride = JSON.parse(
      readFileSync(path.join(appRoot, 'src-tauri/tauri.macos-voice.conf.json'), 'utf8'),
    );
    const merged = mergeJsonPatch(baseConf, voiceOverride) as {
      productName: string;
      mainBinaryName: string;
      identifier: string;
      build: { beforeBuildCommand: string };
      bundle: { targets: unknown; createUpdaterArtifacts: boolean };
      plugins: {
        updater: { pubkey: string; endpoints: string[] };
        'deep-link': { desktop: { schemes: string[] } };
      };
    };

    // Isolated standalone Readest Voice bundle identity.
    expect(merged.productName).toBe('Readest Voice');
    expect(merged.mainBinaryName).toBe('readest-voice');
    expect(merged.identifier).toBe('com.readest.voice.local');
    expect(merged.identifier).not.toBe(baseConf.identifier);

    // Official updater artifacts and endpoints disabled.
    expect(merged.bundle.targets).toEqual(['app']);
    expect(merged.bundle.createUpdaterArtifacts).toBe(false);
    expect(merged.plugins.updater.endpoints).toEqual([]);
    expect(merged.plugins.updater.pubkey).toBe('');

    // Conflicting custom URL schemes removed so official Readest.app is not hijacked.
    expect(merged.plugins['deep-link'].desktop.schemes).toEqual([]);

    // Sourcemap upload omitted from beforeBuildCommand.
    expect(merged.build.beforeBuildCommand).toBeTruthy();
    expect(merged.build.beforeBuildCommand).not.toContain('upload-sourcemaps');

    // Standard upstream config remains untouched.
    expect(baseConf.productName).toBe('Readest');
    expect(baseConf.identifier).toBe('com.bilingify.readest');
    expect(baseConf.bundle.createUpdaterArtifacts).toBe(true);
    expect(baseConf.plugins.updater.endpoints.length).toBeGreaterThan(0);
  });

  it('defines build:macos-voice and build:voice-frontend without upload-sourcemaps or changing standard build', () => {
    const pkg = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };

    const buildVoice = pkg.scripts['build:macos-voice'];
    const buildVoiceFrontend = pkg.scripts['build:voice-frontend'];

    expect(buildVoice).toBeDefined();
    expect(buildVoice).toContain('src-tauri/tauri.macos-voice.conf.json');
    expect(buildVoice).toContain('NEXT_PUBLIC_VOICE_APP_LOCAL=true');
    expect(buildVoice).toContain('--bundles app');
    expect(buildVoice).not.toContain('upload-sourcemaps');

    expect(buildVoiceFrontend).toBeDefined();
    expect(buildVoiceFrontend).toContain('NEXT_PUBLIC_VOICE_APP_LOCAL=true');
    expect(buildVoiceFrontend).toContain('next build');
    expect(buildVoiceFrontend).not.toContain('upload-sourcemaps');

    // Standard build script untouched.
    expect(pkg.scripts['build']).toBe('dotenv -e .env.tauri -- next build');
  });

  it('disables productionBrowserSourceMaps only for Voice export builds while preserving standard Tauri export', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', '');
    vi.resetModules();
    const standardConfig = (await import('../../../next.config.mjs')).default;
    expect(standardConfig.productionBrowserSourceMaps).toBe(true);

    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    vi.resetModules();
    const voiceConfig = (await import('../../../next.config.mjs')).default;
    expect(voiceConfig.productionBrowserSourceMaps).toBe(false);

    vi.unstubAllEnvs();
    vi.resetModules();
  });
});

describe('Loopback HTTP capability & getAIFetch AbortSignal compatibility', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    vi.stubEnv('NEXT_PUBLIC_APP_PLATFORM', 'tauri');
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
      },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('allows http://127.0.0.1:18765/* in Tauri HTTP capabilities and CSP', () => {
    const cap = JSON.parse(
      readFileSync(path.join(appRoot, 'src-tauri/capabilities/default.json'), 'utf8'),
    ) as {
      permissions: Array<string | { identifier: string; allow?: Array<{ url: string }> }>;
    };
    const httpPerm = cap.permissions.find(
      (p): p is { identifier: string; allow?: Array<{ url: string }> } =>
        typeof p === 'object' && p.identifier === 'http:default',
    );
    expect(httpPerm?.allow?.length).toBeGreaterThan(0);

    const targetUrls = [
      'http://127.0.0.1:18765/health',
      'http://127.0.0.1:18765/engines/voxcpm2/v1/audio/voices',
      'http://127.0.0.1:18765/engines/voxcpm2/v1/audio/speech',
    ];
    for (const target of targetUrls) {
      const matched = httpPerm!.allow!.some(({ url }) => new URLPattern(url).test(target));
      expect(matched, `expected http:default allow rules to permit ${target}`).toBe(true);
    }

    const tauriConf = JSON.parse(
      readFileSync(path.join(appRoot, 'src-tauri/tauri.conf.json'), 'utf8'),
    ) as { app: { security: { csp: { 'connect-src': string } } } };
    expect(tauriConf.app.security.csp['connect-src']).toContain('http://*:*');
  });

  it('routes loopback POST through @tauri-apps/plugin-http and returns response payload', async () => {
    const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46]); // "RIFF"
    let readCount = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'plugin:http|fetch') return 42;
      if (cmd === 'plugin:http|fetch_send') {
        return {
          status: 200,
          statusText: 'OK',
          url: 'http://127.0.0.1:18765/engines/voxcpm2/v1/audio/speech',
          headers: [['content-type', 'audio/wav']],
          rid: 99,
        };
      }
      if (cmd === 'plugin:http|fetch_read_body') {
        readCount += 1;
        // Last byte is 0 for data chunk, 1 for EOF sentinel in @tauri-apps/plugin-http.
        return readCount === 1 ? [...audioBytes, 0] : [1];
      }
      return undefined;
    });

    const controller = new AbortController();
    const res = await getAIFetch()('http://127.0.0.1:18765/engines/voxcpm2/v1/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'voxcpm2', voice: 'voxcpm2_girl_sweet', input: '你好' }),
      signal: controller.signal,
    });

    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(audioBytes);
    expect(invokeMock).toHaveBeenCalledWith(
      'plugin:http|fetch',
      expect.objectContaining({
        clientConfig: expect.objectContaining({
          method: 'POST',
          url: 'http://127.0.0.1:18765/engines/voxcpm2/v1/audio/speech',
        }),
      }),
    );
  });

  it('cancels an in-flight loopback request via plugin:http|fetch_cancel when AbortSignal aborts', async () => {
    let rejectSend!: (err: Error) => void;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === 'plugin:http|fetch') return Promise.resolve(77);
      if (cmd === 'plugin:http|fetch_send') {
        return new Promise((_resolve, reject) => {
          rejectSend = reject;
        });
      }
      if (cmd === 'plugin:http|fetch_cancel') {
        rejectSend(new Error('Request cancelled'));
        return Promise.resolve();
      }
      return Promise.resolve();
    });

    const controller = new AbortController();
    const pending = getAIFetch()('http://127.0.0.1:18765/engines/voxcpm2/v1/audio/speech', {
      method: 'POST',
      body: '{}',
      signal: controller.signal,
    });

    // Allow plugin:http|fetch to resolve and enter fetch_send.
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('plugin:http|fetch_send', { rid: 77 });
    });

    controller.abort();

    await expect(pending).rejects.toThrow('Request cancelled');
    expect(invokeMock).toHaveBeenCalledWith('plugin:http|fetch_cancel', { rid: 77 });
  });

  it('rejects immediately on a pre-aborted AbortSignal without invoking plugin:http|fetch', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      getAIFetch()('http://127.0.0.1:18765/engines/voxcpm2/v1/audio/voices', {
        signal: controller.signal,
      }),
    ).rejects.toThrow('Request cancelled');
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
