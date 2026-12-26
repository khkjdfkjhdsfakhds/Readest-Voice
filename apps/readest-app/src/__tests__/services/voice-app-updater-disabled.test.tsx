// @vitest-environment happy-dom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FileSystem } from '@/types/system';

const mocks = vi.hoisted(() => ({
  updaterCheck: vi.fn(),
  tauriFetch: vi.fn(),
  invoke: vi.fn(),
  osType: vi.fn(() => 'macos'),
  osArch: vi.fn(() => 'aarch64'),
  setUpdaterWindowVisible: vi.fn(),
  webviewWindowCtor: vi.fn(),
  appService: { hasUpdater: false } as Record<string, unknown>,
  push: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: (...args: unknown[]) => mocks.updaterCheck(...args),
}));

vi.mock('@tauri-apps/plugin-os', () => ({
  type: () => mocks.osType(),
  arch: () => mocks.osArch(),
}));

vi.mock('@tauri-apps/plugin-http', () => ({
  fetch: (...args: unknown[]) => mocks.tauriFetch(...args),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mocks.invoke(...args),
  convertFileSrc: (p: string) => p,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: class {
    once = vi.fn();
    constructor(...args: unknown[]) {
      mocks.webviewWindowCtor(...args);
    }
  },
}));

vi.mock('@tauri-apps/plugin-fs', () => ({
  exists: vi.fn(async () => false),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async () => '{}'),
  readFile: vi.fn(async () => new Uint8Array()),
  writeTextFile: vi.fn(async () => {}),
  writeFile: vi.fn(async () => {}),
  readDir: vi.fn(async () => []),
  remove: vi.fn(async () => {}),
  copyFile: vi.fn(async () => {}),
  rename: vi.fn(async () => {}),
  stat: vi.fn(async () => ({})),
  BaseDirectory: { AppConfig: 1, AppData: 2, AppCache: 3, AppLog: 4 },
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  save: vi.fn(),
  ask: vi.fn(),
}));

vi.mock('@tauri-apps/api/path', () => ({
  join: vi.fn(async (...parts: string[]) => parts.join('/')),
  basename: vi.fn(async (p: string) => p),
  appDataDir: vi.fn(async () => '/Users/test/Library/Application Support/com.readest.voice.local'),
  appConfigDir: vi.fn(
    async () => '/Users/test/Library/Application Support/com.readest.voice.local',
  ),
  appCacheDir: vi.fn(async () => '/Users/test/Library/Caches/com.readest.voice.local'),
  appLogDir: vi.fn(async () => '/Users/test/Library/Logs/com.readest.voice.local'),
  tempDir: vi.fn(async () => '/tmp'),
}));

vi.mock('@choochmeque/tauri-plugin-sharekit-api', () => ({
  shareFile: vi.fn(),
}));

vi.mock('@/components/UpdaterWindow', () => ({
  setUpdaterWindowVisible: (...args: unknown[]) => mocks.setUpdaterWindowVisible(...args),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string, params?: Record<string, unknown>) =>
    params ? s.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => String(params[k] ?? '')) : s,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: mocks.appService }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: null, user: null }),
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: mocks.push }),
}));

vi.mock('@/store/settingsStore', () => {
  const store = {
    settings: {
      updateChannel: 'stable' as const,
      globalReadSettings: { customTtsHighlightColors: [] },
      globalViewSettings: {
        ttsMediaMetadata: 'sentence',
        ttsPlayerStyle: 'full',
        ttsHighlightGranularity: 'word',
        ttsHighlightOptions: { style: 'highlight', color: '#808080' },
        ttsSkipInlineAnnotations: false,
      },
    },
    setSettings: vi.fn(),
    saveSettings: vi.fn(),
  };
  return { useSettingsStore: Object.assign(() => store, { getState: () => store }) };
});

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ getViewSettings: () => null }),
}));

vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => ({ getBookData: () => null }),
}));

vi.mock('@/store/customTranslatorStore', () => ({
  ensureCustomTranslatorsLoaded: vi.fn(),
  useCustomTranslatorStore: (selector: (s: { translators: [] }) => unknown) =>
    selector({ translators: [] }),
}));

vi.mock('@/store/customTTSStore', () => ({
  ensureCustomTTSServicesLoaded: vi.fn(),
  getEnabledCustomTTSServices: () => [],
  useCustomTTSStore: (selector: (s: { services: [] }) => unknown) => selector({ services: [] }),
}));

vi.mock('@/components/settings/CustomTTSServices', () => ({
  default: () => <div data-testid='custom-tts-services-page'>Custom TTS Services Page</div>,
}));

vi.mock('@/components/settings/theme/TTSHighlightStyleEditor', () => ({
  default: () => null,
}));

vi.mock('@/services/tts/voiceLibrary', () => ({
  loadVoiceLibrary: async () => ({ languages: ['zh'], getVoices: async () => [] }),
}));

vi.mock('@/hooks/useResetSettings', () => ({
  useResetViewSettings: () => vi.fn(),
}));

vi.mock('@/helpers/settings', () => ({
  saveViewSettings: vi.fn(),
}));

vi.mock('@/utils/version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/version')>()),
  getAppVersion: () => '0.12.26',
}));

vi.mock('next/image', () => ({
  default: ({ alt }: { alt: string }) => <span>{alt}</span>,
}));

vi.mock('@/components/SupportLinks', () => ({ default: () => null }));
vi.mock('@/components/LegalLinks', () => ({ default: () => null }));
vi.mock('@/components/StoreRatingLink', () => ({ default: () => null }));
vi.mock('@/components/Link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/components/Dialog', () => ({
  default: ({ children, isOpen }: { children: ReactNode; isOpen: boolean }) =>
    isOpen ? <div>{children}</div> : null,
}));

import { checkAppReleaseNotes, checkForAppUpdates } from '@/helpers/updater';
import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';
import { NativeAppService } from '@/services/nativeAppService';
import { loadSettings } from '@/services/settingsService';
import { AboutWindow, setAboutDialogVisible } from '@/components/AboutWindow';
import AIServices from '@/components/settings/AIServices';
import TTSPanel from '@/components/settings/TTSPanel';

const createInMemoryFs = (): FileSystem => ({
  resolvePath: vi.fn(() => ({
    baseDir: 0,
    basePrefix: async () => '/base',
    fp: 'settings.json',
    base: 'Settings' as const,
  })),
  getURL: vi.fn(() => ''),
  getBlobURL: vi.fn(async () => ''),
  getImageURL: vi.fn(async () => ''),
  openFile: vi.fn(async () => new File([], 'f')),
  copyFile: vi.fn(async () => {}),
  readFile: vi.fn(async () => '{}'),
  writeFile: vi.fn(async () => {}),
  removeFile: vi.fn(async () => {}),
  readDir: vi.fn(async () => []),
  createDir: vi.fn(async () => {}),
  removeDir: vi.fn(async () => {}),
  exists: vi.fn(async () => false),
  stats: vi.fn(async () => ({
    isFile: false,
    isDirectory: false,
    size: 0,
    mtime: null,
    atime: null,
    birthtime: null,
  })),
  getPrefix: vi.fn(
    async () => '/Users/test/Library/Application Support/com.readest.voice.local/Readest/Books',
  ),
});

describe('Voice build updater disabling & UI isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    delete window.__READEST_UPDATER_DISABLED;
    delete window.__READEST_VOICE_APP_LOCAL;
    mocks.appService = { hasUpdater: true };
    mocks.invoke.mockResolvedValue(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('disables NativeAppService.hasUpdater in Voice builds without needing NEXT_PUBLIC_DISABLE_UPDATER', () => {
    const standardService = new NativeAppService();
    expect(standardService.hasUpdater).toBe(true);

    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const voiceService = new NativeAppService();
    expect(voiceService.hasUpdater).toBe(false);
  });

  it('defaults autoCheckUpdates to false in Voice loadSettings without mutating DEFAULT_SYSTEM_SETTINGS', async () => {
    expect(DEFAULT_SYSTEM_SETTINGS.autoCheckUpdates).toBe(true);

    const standardSettings = await loadSettings({
      fs: createInMemoryFs(),
      isMobile: false,
      isDesktopApp: true,
      isEink: false,
      isAppDataSandbox: false,
    });
    expect(standardSettings.autoCheckUpdates).toBe(true);

    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const voiceSettings = await loadSettings({
      fs: createInMemoryFs(),
      isMobile: false,
      isDesktopApp: true,
      isEink: false,
      isAppDataSandbox: false,
    });
    expect(voiceSettings.autoCheckUpdates).toBe(false);
    expect(DEFAULT_SYSTEM_SETTINGS.autoCheckUpdates).toBe(true);
  });

  it('short-circuits both auto and manual update checks and release-note fetches in Voice builds', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));

    await expect(checkForAppUpdates((s) => s, true, 'stable')).resolves.toBe(false);
    await expect(checkForAppUpdates((s) => s, false, 'stable')).resolves.toBe(false);
    await expect(checkForAppUpdates((s) => s, false, 'nightly')).resolves.toBe(false);
    await expect(checkAppReleaseNotes(true)).resolves.toBe(false);
    await expect(checkAppReleaseNotes(false)).resolves.toBe(false);

    expect(mocks.updaterCheck).not.toHaveBeenCalled();
    expect(mocks.tauriFetch).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mocks.webviewWindowCtor).not.toHaveBeenCalled();
    expect(mocks.setUpdaterWindowVisible).not.toHaveBeenCalled();
  });

  it('hides the manual Check Update control in AboutWindow on Voice builds while keeping it on standard builds', async () => {
    // Standard build renders Check Update.
    render(
      <>
        <div id='about_window' />
        <AboutWindow />
      </>,
    );
    setAboutDialogVisible(true);
    expect(await screen.findByRole('button', { name: 'Check Update' })).toBeTruthy();

    cleanup();

    // Voice build omits Check Update completely (even when launched without shell env vars via baked flag).
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    mocks.appService = { hasUpdater: false };
    render(
      <>
        <div id='about_window' />
        <AboutWindow />
      </>,
    );
    setAboutDialogVisible(true);
    await screen.findByText(/Version 0\.12\.26/);
    expect(screen.queryByRole('button', { name: 'Check Update' })).toBeNull();
  });

  it('unlocks Custom TTS Services in TTSPanel while keeping Cloud AI visible and translators gated in AIServices', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    // AIServices still displays Readest Cloud AI and keeps Add AI Service gated behind Premium.
    const { unmount } = render(<AIServices parentLabel='Settings' onBack={vi.fn()} />);
    expect(screen.getByText('Readest Cloud AI')).toBeTruthy();
    expect(screen.getByText('Add AI Service')).toBeTruthy();
    expect(screen.getByText('Premium')).toBeTruthy();
    unmount();

    // TTSPanel unlocks Custom TTS Services without Premium badge and opens it directly.
    render(<TTSPanel bookKey='' onRegisterReset={vi.fn()} />);
    expect(screen.queryByText('Premium')).toBeNull();
    fireEvent.click(screen.getByText('Custom TTS Services'));
    expect(screen.getByTestId('custom-tts-services-page')).toBeTruthy();
  });
});
