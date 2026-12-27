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
  setRequestedSubPage: vi.fn(),
  setSettingsDialogOpen: vi.fn(),
  previewToggle: vi.fn(),
  previewStop: vi.fn(),
  previewClearPaused: vi.fn(),
  previewTextResolver: null as
    | ((voice: unknown, group: unknown) => { text: string; lang: string })
    | null,
  routerPush: vi.fn(),
  bookProgress: null as { range?: Range } | null,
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
  useAppRouter: () => ({ push: mocks.routerPush }),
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
  getBookProgress: () => mocks.bookProgress,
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
      setRequestedSubPage: mocks.setRequestedSubPage,
      setSettingsDialogOpen: mocks.setSettingsDialogOpen,
    };
    return select ? select(state) : state;
  };
  hook.getState = () => mocks.settingsState;
  return { useSettingsStore: hook };
});

vi.mock('@/hooks/useVoicePreview', () => ({
  useVoicePreview: (
    resolveText?: (voice: unknown, group: unknown) => { text: string; lang: string },
  ) => {
    mocks.previewTextResolver = resolveText ?? null;
    return {
      pausedReading: false,
      toggle: mocks.previewToggle,
      statusOf: () => null,
      stop: mocks.previewStop,
      clearPausedReading: mocks.previewClearPaused,
    };
  },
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
    mocks.bookProgress = null;
    mocks.previewTextResolver = null;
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
    onRetry: vi.fn(),
    ...overrides,
  });

  it('opens in compact Controls view by default without rendering full voice picker, and navigates cleanly to spacious Voices view and back', async () => {
    const manyVoicesGroups: TTSVoicesGroup[] = [
      ...GROUPS,
      {
        id: 'edge-tts',
        name: 'Edge TTS',
        engine: 'edge-tts',
        voices: Array.from({ length: 10 }, (_, idx) => ({
          id: `edge-voice-${idx}`,
          name: `Edge Voice ${idx + 1}`,
          lang: 'zh-CN',
          literalName: true,
          gender: idx % 2 === 0 ? ('female' as const) : ('male' as const),
        })),
      },
    ];
    const props = makeProps({
      onGetVoices: vi.fn().mockResolvedValue(manyVoicesGroups),
      pendingVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      audibleVoice: null,
    });

    render(<VoiceControlDashboard {...props} />);

    // Controls view sizing & separation: no full voice picker or search input here.
    const dialog = screen.getByTestId('voice-control-dashboard');
    expect(dialog.className).toContain('w-[min(460px,calc(100vw-2rem))]');
    expect(dialog.className).not.toContain('w-[min(640px,calc(100vw-2rem))]');
    expect(screen.queryByLabelText('Filter voices')).toBeNull();
    expect(screen.queryByRole('tablist', { name: 'Voice Services' })).toBeNull();
    expect(screen.queryByTestId('dashboard-voices-back-btn')).toBeNull();
    expect(screen.queryByTestId('dashboard-voices-footer')).toBeNull();

    // Prominent Voice & Model selector displays switching state & voice name.
    const openVoicesBtn = screen.getByTestId('dashboard-open-voices-btn');
    const activeVoice = within(openVoicesBtn).getByTestId('dashboard-active-voice');
    expect(activeVoice.getAttribute('data-voice-state')).toBe('switching');
    expect(within(openVoicesBtn).getByTestId('dashboard-voice-switching-spinner')).toBeTruthy();
    await waitFor(() => {
      expect(openVoicesBtn.textContent).toContain('清甜少女音');
      expect(openVoicesBtn.textContent).toContain('本机离线 · VoxCPM2 48kHz');
    });

    // Clicking Voice & Model selector switches to spacious Voices secondary view.
    fireEvent.click(openVoicesBtn);

    const voicesDialog = screen.getByTestId('voice-control-dashboard');
    expect(voicesDialog.className).toContain('w-[min(640px,calc(100vw-2rem))]');
    expect(voicesDialog.className).toContain('h-[min(86vh,720px)]');
    expect(voicesDialog.className).toContain('sm:h-[min(88vh,740px)]');
    expect(voicesDialog.className).toContain('sm:max-h-[min(88vh,740px)]');
    expect(voicesDialog.className).toContain('flex-col');
    expect(voicesDialog.className).toContain('overflow-hidden');

    // Voices view hides Controls-only speed/volume/timer cards.
    expect(screen.queryByTestId('dashboard-speed-slider')).toBeNull();
    expect(screen.queryByTestId('dashboard-volume-slider')).toBeNull();
    expect(screen.queryByTestId('dashboard-favorites-bar')).toBeNull();

    // Voices header: Back button, title, active voice pill, Refresh, Close.
    const backBtn = screen.getByTestId('dashboard-voices-back-btn');
    expect(screen.getByText('Choose Voice & Model')).toBeTruthy();
    expect(screen.getByTestId('dashboard-active-voice')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh Voices' })).toBeTruthy();

    // Multi-row wrapped VoiceServiceTabs + compact search + sticky Gender radiogroup.
    const tablist = screen.getByRole('tablist', { name: 'Voice Services' });
    expect(tablist.className).toContain('flex-wrap');
    expect(tablist.className).not.toContain('flex-nowrap');
    const search = screen.getByLabelText('Filter voices');
    expect(search.parentElement?.className).toContain('h-8');
    const genderGroups = screen.getAllByRole('radiogroup', { name: 'Gender' });
    expect(genderGroups).toHaveLength(1);
    expect(genderGroups[0]!.parentElement?.className).toContain('sticky');
    expect(genderGroups[0]!.parentElement?.className).toContain('top-0');

    // Compact row density in scrollable container fits 9+ rows comfortably with scrollbar clearance.
    const scrollContainer = search.parentElement?.nextElementSibling as HTMLElement;
    expect(scrollContainer.className).toContain('min-h-[160px]');
    expect(scrollContainer.className).toContain('flex-1');
    expect(scrollContainer.className).toContain('overflow-y-auto');
    expect(scrollContainer.className).toContain('pe-1.5');
    const edgeRow = screen.getByText('Edge Voice 1').closest('[class*="min-h-"]') as HTMLElement;
    expect(edgeRow.className).toContain('min-h-9');

    // Slim bottom transport bar with Play/Pause toggle + current voice display.
    const footer = screen.getByTestId('dashboard-voices-footer');
    expect(footer.className).toContain('h-11');
    expect(footer.className).toContain('shrink-0');
    expect(footer.textContent).toContain('清甜少女音');
    fireEvent.click(within(footer).getByLabelText('Pause'));
    expect(mocks.previewStop).toHaveBeenCalled();
    expect(props.onTogglePlay).toHaveBeenCalledOnce();

    // Back button returns cleanly to Controls view.
    mocks.previewStop.mockClear();
    fireEvent.click(backBtn);
    expect(mocks.previewStop).toHaveBeenCalled();
    expect(screen.getByTestId('dashboard-open-voices-btn')).toBeTruthy();
    expect(screen.getByTestId('dashboard-speed-slider')).toBeTruthy();
    expect(screen.queryByTestId('dashboard-voices-back-btn')).toBeNull();
  });

  it('syncs initialView when opened directly to voices, reopened, or updated while open', async () => {
    const props = makeProps({ initialView: 'voices' });
    const { rerender } = render(<VoiceControlDashboard {...props} />);

    expect(screen.getByTestId('dashboard-voices-back-btn')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('清甜少女音')).toBeTruthy());

    // Closing and reopening with initialView='controls' lands on Controls view.
    rerender(<VoiceControlDashboard {...props} isOpen={false} initialView='voices' />);
    expect(screen.queryByTestId('voice-control-dashboard')).toBeNull();
    rerender(<VoiceControlDashboard {...props} isOpen={true} initialView='controls' />);
    expect(screen.getByTestId('dashboard-open-voices-btn')).toBeTruthy();
    expect(screen.queryByTestId('dashboard-voices-back-btn')).toBeNull();

    // Changing initialView while already open syncs directly to Voices view.
    rerender(<VoiceControlDashboard {...props} isOpen={true} initialView='voices' />);
    expect(screen.getByTestId('dashboard-voices-back-btn')).toBeTruthy();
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

  it('favorites a voice for 1-click quick-switch across views and sets a local-only global default voice', async () => {
    const props = makeProps();
    render(<VoiceControlDashboard {...props} />);

    // Open Voices secondary view to browse and favorite voices.
    fireEvent.click(screen.getByTestId('dashboard-open-voices-btn'));
    await waitFor(() => {
      expect(screen.getByText('清甜少女音')).toBeTruthy();
    });

    // Favorite VoxCPM2 voice & set local/custom defaults.
    fireEvent.click(screen.getByLabelText('Add 清甜少女音 to favorites'));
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

    // Return to Controls view -> favorited voice immediately appears in Favorites quick-switch bar.
    fireEvent.click(screen.getByTestId('dashboard-voices-back-btn'));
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
  });

  it('supports Read from Current Page, Settings gear, search Escape clearing before close, Refresh, offline diagnostics, and preview privacy', async () => {
    const offlineAndCustomGroups: TTSVoicesGroup[] = [
      ...GROUPS,
      {
        id: 'custom-tts:local-qwen3',
        name: '本机离线 · Qwen3',
        literalName: true,
        engine: 'custom-tts',
        offline: true,
        voices: [],
      },
      {
        id: 'edge-tts',
        name: 'Edge TTS',
        engine: 'edge-tts',
        voices: [
          {
            id: 'zh-CN-XiaoxiaoNeural',
            name: '晓晓',
            lang: 'zh-CN',
            gender: 'female',
          },
        ],
      },
    ];
    const props = makeProps({
      selectedVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      audibleVoice: 'local-voxcpm2:voxcpm2_girl_sweet',
      voiceId: 'local-voxcpm2:voxcpm2_girl_sweet',
      onGetVoices: vi.fn().mockResolvedValue(offlineAndCustomGroups),
      onRefreshVoices: vi.fn().mockResolvedValue(offlineAndCustomGroups),
      onRetry: vi.fn(),
      ttsError: {
        code: 'local_hub_unreachable',
        message: 'Hub down',
        serviceId: 'local-voxcpm2',
        localOnly: true,
      },
    });
    render(<VoiceControlDashboard {...props} />);

    // P2-05: opening while playing clears any stale preview pausedReading flag.
    expect(mocks.previewClearPaused).toHaveBeenCalled();

    // Error alert is surfaced in Controls view with Retry.
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(props.onRetry).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByTestId('dashboard-read-from-here'));
    expect(mocks.previewStop).toHaveBeenCalled();
    expect(props.onReadFromCurrentPage).toHaveBeenCalledOnce();

    // Open Voices view -> error alert, Refresh, offline diagnostics, safe preview & search Escape.
    fireEvent.click(screen.getByTestId('dashboard-open-voices-btn'));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(
      await screen.findByText('Service offline — start the local TTS hub and refresh'),
    ).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Refresh Voices' })[0]!);
    await waitFor(() => expect(props.onRefreshVoices).toHaveBeenCalledWith('zh-CN'));

    // Safe cloud preview: local-voxcpm2 active suppresses sentinel page text for cloud voices.
    const doc = new DOMParser().parseFromString('<p id="s">绝密内容SECRET_991</p>', 'text/html');
    const range = doc.createRange();
    range.selectNodeContents(doc.getElementById('s')!);
    mocks.bookProgress = { range };
    const edgeVoice = { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', lang: 'zh-CN' };
    const edgeGroup = { id: 'edge-tts', name: 'Edge TTS', engine: 'edge-tts', voices: [edgeVoice] };
    const localVoice = {
      id: 'local-voxcpm2:voxcpm2_girl_sweet',
      name: '清甜少女音',
      lang: 'zh-CN',
    };
    const localGroup = GROUPS[0]!;
    expect(mocks.previewTextResolver?.(edgeVoice, edgeGroup).text).not.toContain('SECRET_991');
    expect(mocks.previewTextResolver?.(localVoice, localGroup).text).toContain('SECRET_991');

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
    fireEvent.click(screen.getByTestId('dashboard-voices-back-btn'));
    fireEvent.click(screen.getByTestId('dashboard-settings-btn'));
    expect(mocks.setSettingsDialogBookKey).toHaveBeenCalledWith('b1');
    expect(mocks.setRequestedPanel).toHaveBeenCalledWith('TTS');
    expect(mocks.setSettingsDialogOpen).toHaveBeenCalledWith(true);
    expect(props.onClose).toHaveBeenCalled();
  });

  it('respects disabled and tier-locked states on favorite quick-switch chips', async () => {
    const groupsWithStates: TTSVoicesGroup[] = [
      {
        id: 'readest-tts',
        name: 'Readest Voice',
        engine: 'readest-tts',
        voices: [
          {
            id: 'locked-pro-voice',
            name: 'Pro Locked Voice',
            lang: 'zh-CN',
            literalName: true,
            disabled: true,
            tier: 'pro',
          },
          {
            id: 'unavailable-voice',
            name: 'Unavailable Voice',
            lang: 'zh-CN',
            literalName: true,
            disabled: true,
          },
        ],
      },
    ];
    TTSUtils.toggleFavoriteVoice('readest-tts', 'locked-pro-voice');
    TTSUtils.toggleFavoriteVoice('readest-tts', 'unavailable-voice');

    const props = makeProps({
      onGetVoices: vi.fn().mockResolvedValue(groupsWithStates),
    });
    render(<VoiceControlDashboard {...props} />);

    const favBar = screen.getByTestId('dashboard-favorites-bar');
    const unavailableChip = (await within(favBar).findByRole('button', {
      name: /Unavailable Voice/,
    })) as HTMLButtonElement;
    const lockedChip = within(favBar).getByRole('button', {
      name: /Pro Locked Voice/,
    }) as HTMLButtonElement;

    // Non-tier disabled favorite chip must be disabled and not trigger voice selection.
    expect(unavailableChip.disabled).toBe(true);
    fireEvent.click(unavailableChip);
    expect(props.onSetVoice).not.toHaveBeenCalled();

    // Tier-locked favorite chip stays clickable and routes to upgrade/login instead of selecting voice.
    expect(lockedChip.disabled).toBe(false);
    fireEvent.click(lockedChip);
    expect(props.onSetVoice).not.toHaveBeenCalled();
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(mocks.routerPush).toHaveBeenCalled();
  });

  it('keeps tablet voice filters and choices in one scrollable region', async () => {
    vi.stubGlobal('__READEST_VOICE_APP_LOCAL', true);
    vi.stubGlobal('screen', { width: 1280, height: 800 });
    vi.stubGlobal('navigator', { userAgent: 'Android' });
    try {
      render(<VoiceControlDashboard {...makeProps({ initialView: 'voices' })} />);
      await screen.findAllByText('少女音色');
      const picker = screen.getByRole('region', { name: 'Choose Voice & Model' });
      expect(within(picker).getByLabelText('Filter voices')).toBeTruthy();
      expect(within(picker).getAllByText('少女音色').length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('P2-5: constrains wrapped VoiceServiceTabs height and sets minimum height on VoiceList container', async () => {
    const props = makeProps({ initialView: 'voices' });
    render(<VoiceControlDashboard {...props} />);
    await screen.findAllByText('少女音色');

    const tablist = screen.getByRole('tablist', { name: 'Voice Services' });
    expect(tablist.parentElement?.className).toContain('max-h-24');
    expect(tablist.parentElement?.className).toContain('overflow-y-auto');

    const scrollContainer = screen.getByLabelText('Filter voices').parentElement
      ?.nextElementSibling as HTMLElement;
    expect(scrollContainer.className).toContain('min-h-[160px]');
  });

  it('surfaces Configure API Key deep-link for unconfigured MiniMax group and auth error banner', async () => {
    const missingKeyGroup: TTSVoicesGroup = {
      id: 'custom-tts:cloud-minimax-turbo',
      name: '云端 · MiniMax 2.8 Turbo (省额度)',
      literalName: true,
      engine: 'custom-tts',
      customServiceId: 'cloud-minimax-turbo',
      missingApiKey: true,
      voices: [],
    };
    const props = makeProps({
      initialView: 'voices',
      onGetVoices: vi.fn().mockResolvedValue([missingKeyGroup]),
      ttsError: {
        code: 'minimax_credentials_invalid',
        message: 'MiniMax credentials rejected',
        serviceId: 'cloud-minimax-hd',
        localOnly: false,
      },
    });
    render(<VoiceControlDashboard {...props} />);

    await screen.findByText('Add your MiniMax API key to load Chinese voices');
    const configButtons = screen.getAllByRole('button', { name: 'Configure API Key' });
    expect(configButtons).toHaveLength(2);

    // Clicking the error-alert Configure API Key routes to cloud-minimax-hd.
    fireEvent.click(configButtons[0]!);
    expect(mocks.setSettingsDialogBookKey).toHaveBeenCalledWith('b1');
    expect(mocks.setRequestedPanel).toHaveBeenCalledWith('TTS');
    expect(mocks.setRequestedSubPage).toHaveBeenCalledWith('custom-tts:cloud-minimax-hd');
    expect(mocks.setSettingsDialogOpen).toHaveBeenCalledWith(true);
    expect(props.onClose).toHaveBeenCalledOnce();
  });
});
