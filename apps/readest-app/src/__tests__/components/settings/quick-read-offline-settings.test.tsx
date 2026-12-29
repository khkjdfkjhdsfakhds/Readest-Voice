// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (Macintosh; Mac OS X)',
  });
  window.__READEST_VOICE_APP_LOCAL = true;
  const events = new Map<string, (event: { payload: unknown }) => void>();
  let pending: string | null = null;
  let ready = false;
  const emit = (name: string, payload?: unknown) => events.get(name)?.({ payload });
  const queue = (destination: string) => {
    pending = destination;
    if (ready) emit('quick-read-settings-navigation');
  };
  const unexpected = vi.fn((..._args: unknown[]) => {
    throw new Error('Unexpected transport');
  });
  const invoke = vi.fn(
    async (command: string, args?: { destination?: string; action?: string }) => {
      switch (command) {
        case 'quick_read_cache_control':
          return {
            clearEpoch: args?.action === 'clear' ? 1 : 0,
            enabled: args?.action !== 'disable',
            bytes: 0,
          };
        case 'quick_read_sync_settings':
        case 'quick_read_sync_voices':
        case 'quick_read_sync_state':
          return undefined;
        case 'quick_read_get_ax_status':
          return false;
        case 'quick_read_get_hotkey_status':
          return '[]';
        case 'quick_read_system_voices':
          return '[{"id":"test.mac.voice","name":"系统测试音色","lang":"zh-CN","version":"test"}]';
        case 'quick_read_ready':
          ready = true;
          return undefined;
        case 'quick_read_settings_navigation': {
          if (args?.destination) {
            queue(args.destination);
            return null;
          }
          const result = pending;
          pending = null;
          return result;
        }
        default:
          return unexpected(command, args);
      }
    },
  );
  const service = { isMacOSApp: true, loadSettings: vi.fn(), saveSettings: vi.fn() };
  return {
    events,
    emit,
    queue,
    invoke,
    unexpected,
    service,
    env: { getAppService: async () => service },
  };
});

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  invoke: mock.invoke,
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    mock.events.set(name, handler);
    return () => mock.events.delete(name);
  },
}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ label: 'main' }),
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: mock.service, envConfig: mock.env }),
}));
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: () => true,
}));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/command-palette', () => ({ useCommandPalette: () => ({ open: vi.fn() }) }));
vi.mock('@/components/Dialog', () => ({
  default: ({ children, header }: { children: ReactNode; header: ReactNode }) => (
    <div role='dialog'>
      {header}
      {children}
    </div>
  ),
}));
vi.mock('@/components/settings/FontPanel', () => ({ default: () => <div>Font panel</div> }));
vi.mock('@/components/settings/LayoutPanel', () => ({ default: () => null }));
vi.mock('@/components/settings/ThemePanel', () => ({ default: () => null }));
vi.mock('@/components/settings/IntegrationsPanel', () => ({ default: () => null }));
vi.mock('@/components/settings/ControlPanel', () => ({ default: () => null }));
vi.mock('@/components/settings/LangPanel', () => ({ default: () => null }));
vi.mock('@/components/settings/MiscPanel', () => ({ default: () => null }));
vi.mock('@/components/settings/AIPanel', () => ({ default: () => null }));

import QuickReadBridge from '@/components/QuickReadBridge';
import SettingsDialog from '@/components/settings/SettingsDialog';
import { AuthProvider } from '@/context/AuthContext';
import { DEFAULT_SYSTEM_SETTINGS, DEFAULT_VIEW_SETTINGS_CONFIG } from '@/services/constants';
import { getVoiceLocalTTSPresets } from '@/services/tts/localVoicePrivacy';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { useCustomTTSStore } from '@/store/customTTSStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { SystemSettings } from '@/types/settings';

function App() {
  const settingsOpen = useSettingsStore((state) => state.isSettingsDialogOpen);
  return (
    <AuthProvider>
      <QuickReadBridge />
      {settingsOpen && <SettingsDialog bookKey='' />}
    </AuthProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  mock.unexpected.mockClear();
  mock.invoke.mockClear();
  vi.stubGlobal('fetch', (input: unknown, init?: unknown) => {
    if (input === '/locales/en/translation.json') return Promise.resolve(new Response('{}'));
    return mock.unexpected(input, init);
  });
  vi.stubGlobal(
    'XMLHttpRequest',
    class {
      constructor() {
        mock.unexpected('XMLHttpRequest');
      }
    },
  );
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor() {
        mock.unexpected('WebSocket');
      }
    },
  );
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: mock.invoke });
  const settings = {
    ...DEFAULT_SYSTEM_SETTINGS,
    globalViewSettings: {
      ...DEFAULT_VIEW_SETTINGS_CONFIG,
      ttsHighlightOptions: { style: 'highlight', color: '#808080' },
    },
    globalReadSettings: {},
    customTTSServices: [
      ...getVoiceLocalTTSPresets(),
      {
        id: 'remote-user-service',
        name: '远程模型',
        baseUrl: 'https://test.invalid/v1',
        model: 'test',
        apiKey: 'test-only-credential',
        addedAt: 1,
        updatedAt: 1,
      },
    ],
  } as SystemSettings;
  mock.service.loadSettings.mockResolvedValue(settings);
  useSettingsStore.setState({
    settings,
    requestedSubPage: null,
    requestedPanel: null,
    activeSettingsItemId: null,
    isSettingsDialogOpen: false,
  });
  useCustomTTSStore.setState({ loaded: false, services: [] });
  TTSUtils.setGlobalDefaultVoice('edge-tts', 'zh-CN-XiaoxiaoNeural', 'zh-CN');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('mounts Auth, Quick Read, Settings and the full TTS/custom service pages with no network transports', async () => {
  // A previous expired app session used to trigger a startup auth refresh.
  localStorage.setItem('refresh_token', 'expired-test-token');
  const setEbookDefault = vi.spyOn(TTSUtils, 'setGlobalDefaultVoice');
  render(<App />);
  await waitFor(() =>
    expect(mock.invoke.mock.calls.some(([cmd]) => cmd === 'quick_read_ready')).toBe(true),
  );
  expect(mock.invoke.mock.calls.some(([cmd]) => cmd === 'quick_read_sync_voices')).toBe(true);
  act(() => mock.queue('quick_read'));
  const selector = await screen.findByRole('combobox', { name: '随手朗读音色' });
  expect(screen.getByRole('option', { name: /跟随电子书全局默认/ })).toBeTruthy();
  expect(await screen.findByText('缓存占用 · 0.00 MB')).toBeTruthy();
  const highlight = screen.getByRole('combobox', { name: '外部跟读高亮颜色' }) as HTMLSelectElement;
  expect(highlight.value).toBe('amber');
  fireEvent.change(highlight, { target: { value: 'purple' } });
  expect(highlight.value).toBe('purple');
  fireEvent.click(screen.getByRole('button', { name: '立即清空' }));
  await waitFor(() =>
    expect(mock.invoke).toHaveBeenCalledWith('quick_read_cache_control', { action: 'clear' }),
  );
  const systemOption = screen.getByRole('option', { name: '系统测试音色' }) as HTMLOptionElement;
  fireEvent.change(selector, { target: { value: systemOption.value } });
  await waitFor(() => expect((selector as HTMLSelectElement).value).toBe(systemOption.value));
  expect(TTSUtils.getGlobalDefaultVoice()?.voiceId).toBe('zh-CN-XiaoxiaoNeural');
  expect(setEbookDefault).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('添加 / 管理更多语音模型'));
  await screen.findByText('远程模型');
  fireEvent.click(screen.getByText('远程模型'));
  expect(await screen.findByDisplayValue('https://test.invalid/v1')).toBeTruthy();
  expect(mock.unexpected).not.toHaveBeenCalled();
});

it('consumes only the newest cold-start Settings navigation and leaves later openings at their requested tab', async () => {
  // Queue both requests with the native side before any frontend listener exists.
  mock.queue('quick_read');
  mock.queue('custom_tts');
  render(<App />);
  expect(await screen.findByText('远程模型')).toBeTruthy();
  await waitFor(() => expect(useSettingsStore.getState().requestedSubPage).toBeNull());
  act(() => useSettingsStore.setState({ requestedPanel: 'Font' }));
  expect(await screen.findByText('Font panel')).toBeTruthy();
  act(() => mock.emit('quick-read-settings-navigation'));
  await act(async () => {});
  expect(screen.getByText('Font panel')).toBeTruthy();
  act(() => mock.queue('custom_tts'));
  expect(await screen.findByText('远程模型')).toBeTruthy();
  expect(mock.unexpected).not.toHaveBeenCalled();
});
