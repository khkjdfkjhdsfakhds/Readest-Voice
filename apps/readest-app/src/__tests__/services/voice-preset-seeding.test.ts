// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/sync/replicaPublish', () => ({
  publishReplicaUpsert: vi.fn(),
  publishReplicaDelete: vi.fn(),
}));

import { SETTINGS_FILENAME } from '@/services/constants';
import type { EnvConfigType } from '@/services/environment';
import { loadSettings, saveSettings, type Context } from '@/services/settingsService';
import { useCustomTTSStore } from '@/store/customTTSStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { SystemSettings } from '@/types/settings';
import type { FileSystem } from '@/types/system';
import { mergeSyncedGlobalSettings } from '@/utils/settingsSync';
import { getAppDataSubdir } from '@/utils/voiceApp';

const makeFs = () => {
  const files = new Map<string, string>();
  const fs = {
    readFile: async (path: string) => {
      const value = files.get(path);
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    writeFile: async (path: string, _base: unknown, content: string) => {
      files.set(path, content);
    },
    getPrefix: async () => 'Books',
  } as unknown as FileSystem;
  const ctx: Context = {
    fs,
    isMobile: false,
    isDesktopApp: true,
    isEink: false,
    isAppDataSandbox: false,
  };
  return { fs, files, ctx };
};

const envFor = (fs: FileSystem): EnvConfigType =>
  ({
    getAppService: async () => ({
      saveSettings: (s: SystemSettings) => saveSettings(fs, s),
    }),
  }) as unknown as EnvConfigType;

describe('Voice build custom TTS preset seeding and multi-window safety', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Mac OS X)');
    localStorage.clear();
    vi.unstubAllEnvs();
    delete window.__READEST_VOICE_APP_LOCAL;
    useCustomTTSStore.setState({ services: [], loaded: false });
    useSettingsStore.setState({
      settings: {} as SystemSettings,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    delete window.__READEST_VOICE_APP_LOCAL;
  });

  it('starts Windows Voice without loopback presets and preserves an imported offline service', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Windows NT 10.0; Win64; ARM64)',
    );
    window.__READEST_VOICE_APP_LOCAL = true;
    const { files, ctx } = makeFs();
    expect((await loadSettings(ctx)).customTTSServices ?? []).toEqual([]);

    const imported = {
      id: 'local-qwen3',
      name: 'Imported Qwen3',
      baseUrl: 'http://127.0.0.1:18765/engines/qwen3/v1',
      model: 'qwen3',
      apiKey: 'local',
      responseFormat: 'wav',
      addedAt: 100,
      updatedAt: 100,
    };
    files.set(SETTINGS_FILENAME, JSON.stringify({ customTTSServices: [imported] }));
    expect((await loadSettings(ctx)).customTTSServices).toEqual([imported]);
  });

  it('seeds the 4 canonical local hub presets atomically on first hydrated Voice build startup with placeholder keys only', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { files, ctx } = makeFs();

    const loaded = await loadSettings(ctx);

    expect(loaded.seededCustomTTSPresetIds).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-turbo',
      'cloud-minimax-hd',
    ]);
    expect(loaded.customTTSServices).toHaveLength(4);
    expect(loaded.customTTSServices).toEqual([
      expect.objectContaining({
        id: 'local-voxcpm2',
        name: '本机离线 · VoxCPM2 48kHz',
        baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
        model: 'voxcpm2',
        apiKey: 'local',
        responseFormat: 'wav',
      }),
      expect.objectContaining({
        id: 'local-qwen3',
        name: '本机离线 · 千问 Qwen3-TTS',
        baseUrl: 'http://127.0.0.1:18765/engines/qwen3/v1',
        model: 'qwen3',
        apiKey: 'local',
        responseFormat: 'wav',
      }),
      expect.objectContaining({
        id: 'cloud-minimax-turbo',
        name: '云端 · MiniMax 2.8 Turbo (省额度)',
        baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
        model: 'speech-2.8-turbo',
        apiKey: 'local',
      }),
      expect.objectContaining({
        id: 'cloud-minimax-hd',
        name: '云端 · MiniMax 2.8 HD (高音质)',
        baseUrl: 'http://127.0.0.1:18765/engines/minimax-hd/v1',
        model: 'speech-2.8-hd',
        apiKey: 'local',
      }),
    ]);

    // Persisted immediately to settings.json without leaking any real API keys.
    const onDiskRaw = files.get(SETTINGS_FILENAME);
    expect(onDiskRaw).toBeDefined();
    expect(onDiskRaw).not.toMatch(/sk-cp-|AQ\./);
    const onDisk = JSON.parse(onDiskRaw!) as SystemSettings;
    expect(onDisk.seededCustomTTSPresetIds).toEqual(loaded.seededCustomTTSPresetIds);
    expect(onDisk.customTTSServices?.map((s) => s.id)).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-turbo',
      'cloud-minimax-hd',
    ]);
  });

  it('does not seed presets on standard non-Voice builds', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', '');
    vi.stubEnv('VOICE_APP_LOCAL', '');
    const { ctx } = makeFs();

    const loaded = await loadSettings(ctx);

    expect(loaded.customTTSServices).toBeUndefined();
    expect(loaded.seededCustomTTSPresetIds).toBeUndefined();
  });

  it('seeds only direct cloud MiniMax presets on Android/mobile builds without 127.0.0.1 loopback services', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { fs } = makeFs();
    const mobileCtx: Context = {
      fs,
      isMobile: true,
      isAndroidApp: true,
      isDesktopApp: false,
      isEink: false,
      isAppDataSandbox: true,
    };

    const loaded = await loadSettings(mobileCtx);

    expect(loaded.seededCustomTTSPresetIds).toEqual(['cloud-minimax-turbo', 'cloud-minimax-hd']);
    expect(loaded.customTTSServices).toHaveLength(2);
    expect(loaded.customTTSServices).toEqual([
      expect.objectContaining({
        id: 'cloud-minimax-turbo',
        baseUrl: 'https://api.minimax.cn',
        apiKey: '',
        model: 'speech-2.8-turbo',
        responseFormat: 'mp3',
      }),
      expect.objectContaining({
        id: 'cloud-minimax-hd',
        baseUrl: 'https://api.minimax.cn',
        apiKey: '',
        model: 'speech-2.8-hd',
        responseFormat: 'mp3',
      }),
    ]);
  });

  it('never resurrects a user-deleted or disabled seeded preset across restarts', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { fs, ctx } = makeFs();
    const env = envFor(fs);

    const initial = await loadSettings(ctx);
    useSettingsStore.getState().setSettings(initial);
    await useCustomTTSStore.getState().loadCustomTTSServices(env);

    useCustomTTSStore.getState().removeService('cloud-minimax-hd');
    useCustomTTSStore.getState().updateService('local-qwen3', { disabled: true });
    await useCustomTTSStore.getState().saveCustomTTSServices(env);

    // Simulate full app restart by reloading fresh from disk.
    const restarted = await loadSettings(ctx);
    expect(restarted.customTTSServices?.map((s) => s.id)).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-turbo',
    ]);
    expect(restarted.customTTSServices?.find((s) => s.id === 'local-qwen3')?.disabled).toBe(true);
    expect(restarted.seededCustomTTSPresetIds).toContain('cloud-minimax-hd');
  });

  it('protects preset deletions and disables from stale Window B unrelated saves', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { fs, ctx } = makeFs();
    const env = envFor(fs);

    // Both Window A and Window B load initial hydrated settings (all 4 presets active).
    const windowASettings = await loadSettings(ctx);
    const windowBStaleSettings = structuredClone(await loadSettings(ctx));
    expect(windowBStaleSettings.customTTSServices).toHaveLength(4);

    // Window A deletes cloud-minimax-hd and disables local-qwen3, then saves.
    useSettingsStore.getState().setSettings(windowASettings);
    await useCustomTTSStore.getState().loadCustomTTSServices(env);
    useCustomTTSStore.getState().removeService('cloud-minimax-hd');
    useCustomTTSStore.getState().updateService('local-qwen3', { disabled: true });
    await useCustomTTSStore.getState().saveCustomTTSServices(env);

    // Window B has NOT adopted Window A's broadcast yet and saves an unrelated change.
    windowBStaleSettings.libraryColumns = 6;
    await saveSettings(fs, windowBStaleSettings);

    // Reload from disk: Window B's unrelated change landed, while Window A's
    // deletion and disable stayed intact without resurrection.
    const afterRace = await loadSettings(ctx);
    expect(afterRace.libraryColumns).toBe(6);
    expect(afterRace.customTTSServices?.map((s) => s.id)).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-turbo',
    ]);
    expect(afterRace.customTTSServices?.find((s) => s.id === 'local-qwen3')?.disabled).toBe(true);
    expect(afterRace.seededCustomTTSPresetIds).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-turbo',
      'cloud-minimax-hd',
    ]);
  });

  it('preserves deletions, disables, and seeded preset IDs during cross-window mergeSyncedGlobalSettings', async () => {
    window.__READEST_VOICE_APP_LOCAL = true;
    const { fs, ctx } = makeFs();
    const env = envFor(fs);

    const staleLocal = structuredClone(await loadSettings(ctx));
    const windowASettings = await loadSettings(ctx);
    useSettingsStore.getState().setSettings(windowASettings);
    await useCustomTTSStore.getState().loadCustomTTSServices(env);
    useCustomTTSStore.getState().removeService('cloud-minimax-turbo');
    useCustomTTSStore.getState().updateService('local-voxcpm2', { disabled: true });
    await useCustomTTSStore.getState().saveCustomTTSServices(env);
    const fromDisk = await loadSettings(ctx);

    // Both directions of cross-window merge must respect newer deletion/disable.
    const adoptedByStale = mergeSyncedGlobalSettings(staleLocal, fromDisk, {});
    expect(adoptedByStale.customTTSServices?.map((s) => s.id)).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-hd',
    ]);
    expect(adoptedByStale.customTTSServices?.find((s) => s.id === 'local-voxcpm2')?.disabled).toBe(
      true,
    );

    const freshSeesStaleDisk = mergeSyncedGlobalSettings(fromDisk, staleLocal, {});
    expect(freshSeesStaleDisk.customTTSServices?.map((s) => s.id)).toEqual([
      'local-voxcpm2',
      'local-qwen3',
      'cloud-minimax-hd',
    ]);
    expect(
      freshSeesStaleDisk.customTTSServices?.find((s) => s.id === 'local-voxcpm2')?.disabled,
    ).toBe(true);
  });

  it('R12: isolates Windows custom data subdir under ReadestVoice while leaving macOS and upstream on Readest', () => {
    expect(getAppDataSubdir('windows')).toBe('Readest');
    window.__READEST_VOICE_APP_LOCAL = true;
    expect(getAppDataSubdir('windows')).toBe('ReadestVoice');
    expect(getAppDataSubdir('win32')).toBe('ReadestVoice');
    expect(getAppDataSubdir('macos')).toBe('Readest');
    expect(getAppDataSubdir('darwin')).toBe('Readest');
  });

  it('R12: keeps Windows default AppData on Readest for upgrades while isolating customRootDir under ReadestVoice', async () => {
    const prevPlatform = process.platform;
    const prevVoiceLocal = process.env['VOICE_APP_LOCAL'];
    const prevNextVoiceLocal = process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    process.env['VOICE_APP_LOCAL'] = 'true';
    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    vi.resetModules();
    try {
      const { NodeAppService } = await import('@/services/nodeAppService');
      const defaultSvc = new NodeAppService();
      expect(await defaultSvc.resolveFilePath('library.json', 'Data')).toMatch(
        /[\\/]Readest[\\/]+library\.json$/,
      );
      const customSvc = new NodeAppService('/tmp/win-custom-root');
      expect(await customSvc.resolveFilePath('library.json', 'Data')).toContain('ReadestVoice');
      expect(await customSvc.resolveFilePath('book.epub', 'Books')).toContain('ReadestVoice');
    } finally {
      Object.defineProperty(process, 'platform', { value: prevPlatform, configurable: true });
      if (prevVoiceLocal === undefined) delete process.env['VOICE_APP_LOCAL'];
      else process.env['VOICE_APP_LOCAL'] = prevVoiceLocal;
      if (prevNextVoiceLocal === undefined) delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
      else process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = prevNextVoiceLocal;
      vi.resetModules();
    }
  });
});
