// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DEFAULT_BOOK_LAYOUT, DEFAULT_TTS_CONFIG, DEFAULT_VIEW_CONFIG } from '@/services/constants';
import type { TTSVoicesGroup } from '@/services/tts/types';
import { TTSUtils } from '@/services/tts/TTSUtils';
import { TTS_STOP_AT_CHAPTER_END } from '@/services/tts/TTSSessionManager';

const mocks = vi.hoisted(() => ({
  viewSettings: {
    ttsRate: 1.3,
  } as Record<string, unknown>,
  setViewSettings: vi.fn(),
  saveViewSettings: vi.fn(),
  saveSysSettings: vi.fn(),
  setSettingsDialogBookKey: vi.fn(),
  setRequestedPanel: vi.fn(),
  setSettingsDialogOpen: vi.fn(),
  previewStop: vi.fn(),
  previewClearPaused: vi.fn(),
  settingsState: {
    settings: { globalViewSettings: { ttsRate: 1.3 } },
    setSettings: vi.fn(),
  },
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, opts?: Record<string, unknown>) =>
    opts ? key.replace(/\{\{(\w+)\}\}/g, (_, k) => String(opts[k] ?? '')) : key,
}));

vi.mock('@/hooks/useAppRouter', () => ({
  useAppRouter: () => ({ push: vi.fn() }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: null }),
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: null }),
}));

vi.mock('@/helpers/settings', () => ({
  saveViewSettings: (...args: unknown[]) => mocks.saveViewSettings(...args),
  saveSysSettings: (...args: unknown[]) => mocks.saveSysSettings(...args),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: (select?: (s: unknown) => unknown) => {
    const state = {
      getViewSettings: () => mocks.viewSettings,
      setViewSettings: mocks.setViewSettings,
    };
    return select ? select(state) : state;
  },
}));

vi.mock('@/store/readerProgressStore', () => ({
  getBookProgress: () => null,
}));

vi.mock('@/store/customTTSStore', () => ({
  getEnabledCustomTTSServices: () => [
    {
      id: 'local-voxcpm2',
      name: '本机离线 · VoxCPM2 48kHz',
      baseUrl: 'http://127.0.0.1:18765/engines/voxcpm2/v1',
      apiKey: 'local',
      model: 'voxcpm2',
      responseFormat: 'wav',
      addedAt: 1,
      updatedAt: 1,
    },
    {
      id: 'custom-random-mm',
      name: 'Custom MiniMax Bridge',
      baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
      apiKey: 'local',
      model: 'speech-2.8-turbo',
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    },
    {
      id: 'cloud-minimax-turbo',
      name: 'MiniMax 2.8 极速',
      baseUrl: 'http://127.0.0.1:18765/engines/minimax-turbo/v1',
      apiKey: 'local',
      model: 'speech-2.8-turbo',
      responseFormat: 'mp3',
      addedAt: 1,
      updatedAt: 1,
    },
  ],
}));

vi.mock('@/store/settingsStore', () => {
  const hook = (select?: (s: unknown) => unknown) => {
    const state = {
      ...mocks.settingsState,
      setSettingsDialogBookKey: mocks.setSettingsDialogBookKey,
      setRequestedPanel: mocks.setRequestedPanel,
      setSettingsDialogOpen: mocks.setSettingsDialogOpen,
    };
    return select ? select(state) : state;
  };
  hook.getState = () => mocks.settingsState;
  return { useSettingsStore: hook };
});

vi.mock('@/hooks/useVoicePreview', () => ({
  useVoicePreview: () => ({
    pausedReading: false,
    toggle: vi.fn(),
    statusOf: () => null,
    stop: mocks.previewStop,
    clearPausedReading: mocks.previewClearPaused,
  }),
}));

import VoiceControlDashboard from '@/app/reader/components/tts/VoiceControlDashboard';

const GROUPS: TTSVoicesGroup[] = [
  {
    id: 'custom-tts:local-voxcpm2',
    name: '本机离线 · VoxCPM2 48kHz',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'local-voxcpm2:voxcpm2_girl_sweet',
        name: '清甜少女音',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
  {
    id: 'custom-tts:cloud-minimax-turbo',
    name: 'MiniMax 2.8 极速',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'cloud-minimax-turbo:female-shaonv',
        name: '少女音色',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
  {
    id: 'custom-tts:custom-random-mm',
    name: 'Custom MiniMax Bridge',
    literalName: true,
    engine: 'custom-tts',
    voices: [
      {
        id: 'custom-random-mm:female-shaonv',
        name: '自定义桥接少女',
        lang: 'zh-CN',
        literalName: true,
        gender: 'female',
      },
    ],
  },
];

describe('VoiceControlDashboard', () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.viewSettings = {
      ...DEFAULT_VIEW_CONFIG,
      ...DEFAULT_BOOK_LAYOUT,
      ...DEFAULT_TTS_CONFIG,
      ttsRate: 1.3,
    };
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  const makeProps = (overrides: Record<string, unknown> = {}) => ({
    bookKey: 'b1',
    isOpen: true,
    clientsReady: true,
    ttsLang: 'zh-CN',
    isPlaying: true,
    buffering: false,
    isEink: false,
    timeoutOption: 0,
    timeoutTimestamp: 0,
    volume: 0.8,
    selectedVoice: 'cloud-minimax-turbo:female-shaonv',
    pendingVoice: null,
    audibleVoice: 'cloud-minimax-turbo:female-shaonv',
    voiceId: 'cloud-minimax-turbo:female-shaonv',
    onClose: vi.fn(),
    onTogglePlay: vi.fn(),
    onStop: vi.fn(),
    onBackward: vi.fn(),
    onForward: vi.fn(),
    onReadFromCurrentPage: vi.fn(),
    onSetRate: vi.fn(),
    onSetVolume: vi.fn(),
    onGetVoices: vi.fn().mockResolvedValue(GROUPS),
    onRefreshVoices: vi.fn().mockResolvedValue(GROUPS),
    onSetVoice: vi.fn(),
    onSelectTimeout: vi.fn(),
    ...overrides,
  });

  it('wires 6-button transport, speed slider + presets, volume, sleep timer, and omits pitch', async () => {
    const props = makeProps();
    render(<VoiceControlDashboard {...props} />);

    // No pitch slider anywhere on the dashboard.
    expect(screen.queryByLabelText(/pitch/i)).toBeNull();

    // 6-button transport row: << < Pause Stop > >>
    const transport = screen.getByTestId('dashboard-transport-row');
    fireEvent.click(within(transport).getByLabelText('Previous Paragraph'));
    fireEvent.click(within(transport).getByLabelText('Previous Sentence'));
    fireEvent.click(within(transport).getByLabelText('Pause'));
    fireEvent.click(within(transport).getByLabelText('Stop reading aloud'));
    fireEvent.click(within(transport).getByLabelText('Next Sentence'));
    fireEvent.click(within(transport).getByLabelText('Next Paragraph'));

    expect(props.onBackward).toHaveBeenNthCalledWith(1, false);
    expect(props.onBackward).toHaveBeenNthCalledWith(2, true);
    expect(props.onTogglePlay).toHaveBeenCalledOnce();
    expect(props.onStop).toHaveBeenCalledOnce();
    expect(props.onForward).toHaveBeenNthCalledWith(1, true);
    expect(props.onForward).toHaveBeenNthCalledWith(2, false);

    // Speed slider & 1-click preset buttons.
    fireEvent.change(screen.getByTestId('dashboard-speed-slider'), { target: { value: '1.75' } });
    expect(props.onSetRate).toHaveBeenCalledWith(1.75);
    fireEvent.click(screen.getByRole('button', { name: '1.5×' }));
    expect(props.onSetRate).toHaveBeenCalledWith(1.5);

    // Independent volume slider & mute button.
    fireEvent.change(screen.getByTestId('dashboard-volume-slider'), { target: { value: '45' } });
    expect(props.onSetVolume).toHaveBeenCalledWith(0.45);
    fireEvent.click(screen.getByLabelText('Mute'));
    expect(props.onSetVolume).toHaveBeenCalledWith(0);

    // Sleep timer chips.
    fireEvent.click(screen.getByRole('button', { name: '30m' }));
    expect(props.onSelectTimeout).toHaveBeenCalledWith('b1', 1800);
    fireEvent.click(screen.getByRole('button', { name: 'End of Chapter' }));
    expect(props.onSelectTimeout).toHaveBeenCalledWith('b1', TTS_STOP_AT_CHAPTER_END);
  });

  it('favorites a voice for 1-click quick-switch and sets a local-only global default voice', async () => {
    const props = makeProps();
    render(<VoiceControlDashboard {...props} />);

    // Wait for voice list to load.
    await waitFor(() => {
      expect(screen.getByText('清甜少女音')).toBeTruthy();
    });

    // Favorite VoxCPM2 voice -> immediately shows in Favorites quick-switch bar.
    fireEvent.click(screen.getByLabelText('Add 清甜少女音 to favorites'));
    const favBar = screen.getByTestId('dashboard-favorites-bar');
    const favChip = within(favBar).getByRole('button', { name: /清甜少女音/ });
    expect(favChip).toBeTruthy();

    // Clicking favorite chip switches voice directly.
    fireEvent.click(favChip);
    expect(props.onSetVoice).toHaveBeenCalledWith(
      'local-voxcpm2:voxcpm2_girl_sweet',
      'zh-CN',
      false,
    );

    // Set VoxCPM2 voice as global default -> persists with localOnly lock & updates badges.
    fireEvent.click(screen.getByLabelText('Set 清甜少女音 as Default'));
    expect(TTSUtils.getGlobalDefaultVoice()).toEqual({
      engine: 'custom-tts',
      voiceId: 'local-voxcpm2:voxcpm2_girl_sweet',
      lang: 'zh-CN',
      localOnly: true,
    });
    expect(TTSUtils.isRememberedLocalOnlyService('local-voxcpm2')).toBe(true);
    expect(screen.getByLabelText('清甜少女音 is Default')).toBeTruthy();
    // P1-05: Custom loopback MiniMax bridge with a random ID must NOT be marked localOnly.
    fireEvent.click(screen.getByLabelText('Set 自定义桥接少女 as Default'));
    expect(TTSUtils.getGlobalDefaultVoice()).toEqual({
      engine: 'custom-tts',
      voiceId: 'custom-random-mm:female-shaonv',
      lang: 'zh-CN',
    });
    expect(TTSUtils.isRememberedLocalOnlyService('custom-random-mm')).toBe(false);
  });

  it('supports Read from Current Page, Settings gear, search Escape clearing before close, and preview cleanup', async () => {
    const props = makeProps();
    render(<VoiceControlDashboard {...props} />);

    // P2-05: opening while playing clears any stale preview pausedReading flag.
    expect(mocks.previewClearPaused).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('dashboard-read-from-here'));
    expect(mocks.previewStop).toHaveBeenCalled();
    expect(props.onReadFromCurrentPage).toHaveBeenCalledOnce();

    // P2-06: Escape inside a non-empty search box clears the query without closing the dashboard.
    const search = screen.getByLabelText('Filter voices') as HTMLInputElement;
    fireEvent.change(search, { target: { value: '少女' } });
    expect(search.value).toBe('少女');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search.value).toBe('');
    expect(props.onClose).not.toHaveBeenCalled();

    // Second Escape with empty search closes the dashboard cleanly.
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(props.onClose).toHaveBeenCalledOnce();

    props.onClose.mockClear();
    fireEvent.click(screen.getByTestId('dashboard-settings-btn'));
    expect(mocks.setSettingsDialogBookKey).toHaveBeenCalledWith('b1');
    expect(mocks.setRequestedPanel).toHaveBeenCalledWith('TTS');
    expect(mocks.setSettingsDialogOpen).toHaveBeenCalledWith(true);
    expect(props.onClose).toHaveBeenCalled();
  });
});
