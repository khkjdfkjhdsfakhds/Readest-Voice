import { isVoiceAndroidTablet } from '@/utils/voiceTablet';
import clsx from 'clsx';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MdAlarm,
  MdArrowBack,
  MdClose,
  MdFavorite,
  MdKeyboardArrowLeft,
  MdKeyboardArrowRight,
  MdKeyboardDoubleArrowLeft,
  MdKeyboardDoubleArrowRight,
  MdMyLocation,
  MdOutlinePause,
  MdPlayArrow,
  MdRefresh,
  MdSearch,
  MdSettings,
  MdStop,
  MdVolumeOff,
  MdVolumeUp,
} from 'react-icons/md';
import { PiSpinner } from 'react-icons/pi';
import { RiVoiceAiFill } from 'react-icons/ri';
import { useEnv } from '@/context/EnvContext';
import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import { useVoicePreview } from '@/hooks/useVoicePreview';
import { saveSysSettings, saveViewSettings } from '@/helpers/settings';
import { useReaderStore } from '@/store/readerStore';
import { getBookProgress } from '@/store/readerProgressStore';
import { useSettingsStore } from '@/store/settingsStore';
import { getEnabledCustomTTSServices } from '@/store/customTTSStore';
import { navigateToLogin, navigateToProfile } from '@/utils/nav';
import { TTSVoice, TTSVoicesGroup } from '@/services/tts';
import {
  CLOUD_MINIMAX_TURBO_SERVICE_ID,
  formatLocalTTSError,
  isLocalOnlyServiceId,
  isLocalVoicePrivacyLocked,
  parseCustomVoiceId,
  resolveVoicePreviewText,
  subscribeCustomTTSVoicesRefreshed,
  type TTSPlaybackError,
} from '@/services/tts/localVoicePrivacy';
import { getPagePreviewText } from '@/services/tts/voicePreviewText';
import {
  asTTSController,
  ttsSessionManager,
  TTS_STOP_AT_CHAPTER_END,
} from '@/services/tts/TTSSessionManager';
import { type GlobalDefaultVoice, TTSUtils } from '@/services/tts/TTSUtils';
import VoiceList from '@/components/tts/VoiceList';
import VoiceServiceTabs, {
  FAVORITES_SECTION_KEY,
  resolveActiveVoiceSection,
  voiceGroupSectionKey,
} from '@/components/tts/VoiceServiceTabs';
import { resolveMiniPlayerVoiceDisplay } from '@/app/reader/utils/ttsVoiceDisplay';
import BufferingRing from './BufferingRing';
import { formatRate, SPEED_MAX, SPEED_MIN, SPEED_STEP } from './SpeedRuler';
import { useCountdownLabel } from './useCountdownLabel';

const SPEED_PRESETS = [0.8, 1.0, 1.2, 1.5, 2.0] as const;

interface VoiceControlDashboardProps {
  bookKey: string;
  isOpen: boolean;
  initialView?: 'controls' | 'voices';
  clientsReady: boolean;
  ttsLang: string;
  isPlaying: boolean;
  buffering: boolean;
  isEink: boolean;
  stepsByPage?: boolean;
  timeoutOption: number;
  timeoutTimestamp: number;
  volume: number;
  selectedVoice: string | null;
  pendingVoice: string | null;
  audibleVoice: string | null;
  voiceId: string;
  ttsError?: TTSPlaybackError | null;
  onClose: () => void;
  onTogglePlay: () => void;
  onStop: () => void;
  onBackward: (byMark: boolean) => void;
  onForward: (byMark: boolean) => void;
  onReadFromCurrentPage: () => void;
  onSetRate: (rate: number) => void;
  onSetVolume: (volume: number) => void;
  onGetVoices: (lang: string, readingEngine?: boolean) => Promise<TTSVoicesGroup[]>;
  onRefreshVoices?: (lang: string) => Promise<TTSVoicesGroup[]>;
  onSetVoice: (voice: string, lang: string, resume?: boolean) => void;
  onSelectTimeout: (bookKey: string, value: number) => void;
  onRetry?: () => void;
}

const VoiceControlDashboard: React.FC<VoiceControlDashboardProps> = ({
  bookKey,
  isOpen,
  initialView = 'controls',
  clientsReady,
  ttsLang,
  isPlaying,
  buffering,
  isEink,
  stepsByPage,
  timeoutOption,
  timeoutTimestamp,
  volume,
  selectedVoice,
  pendingVoice,
  audibleVoice,
  voiceId,
  ttsError,
  onClose,
  onTogglePlay,
  onStop,
  onBackward,
  onForward,
  onReadFromCurrentPage,
  onSetRate,
  onSetVolume,
  onGetVoices,
  onRefreshVoices,
  onSetVoice,
  onSelectTimeout,
  onRetry,
}) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { envConfig } = useEnv();
  const { user } = useAuth();
  const getViewSettings = useReaderStore((s) => s.getViewSettings);
  const setViewSettings = useReaderStore((s) => s.setViewSettings);
  const {
    setSettingsDialogBookKey,
    setRequestedPanel,
    setRequestedSubPage,
    setSettingsDialogOpen,
  } = useSettingsStore();

  const viewSettings = getViewSettings(bookKey);
  const [activeView, setActiveView] = useState<'controls' | 'voices'>(initialView);
  const [rate, setRate] = useState(viewSettings?.ttsRate ?? 1.0);
  const [voiceGroups, setVoiceGroups] = useState<TTSVoicesGroup[]>([]);
  const [voiceSection, setVoiceSection] = useState('');
  const [voiceQuery, setVoiceQuery] = useState('');
  const [refreshingVoices, setRefreshingVoices] = useState(false);
  const [catalogSyncTick, setCatalogSyncTick] = useState(0);
  const [favorites, setFavorites] = useState<string[]>(() => TTSUtils.getFavoriteVoices());
  const [globalDefault, setGlobalDefault] = useState<GlobalDefaultVoice | null>(
    () => TTSUtils.getGlobalDefaultVoice?.() ?? null,
  );
  const [localSelectedVoice, setLocalSelectedVoice] = useState<string>(
    () => selectedVoice || voiceId || '',
  );
  const lastNonZeroVolumeRef = useRef(volume > 0 ? volume : 1);

  useEffect(() => {
    if (isOpen) {
      setActiveView(initialView);
    }
  }, [isOpen, initialView]);

  useEffect(() => {
    if (volume > 0) lastNonZeroVolumeRef.current = volume;
  }, [volume]);

  useEffect(() => {
    if (viewSettings?.ttsRate !== undefined) {
      setRate(viewSettings.ttsRate);
    }
  }, [viewSettings?.ttsRate]);

  useEffect(() => {
    const resolved = pendingVoice || selectedVoice || audibleVoice || voiceId || '';
    if (resolved) setLocalSelectedVoice(resolved);
  }, [pendingVoice, selectedVoice, audibleVoice, voiceId]);

  useEffect(() => {
    if (!isOpen) return;
    return TTSUtils.subscribePreferences?.(() => {
      setFavorites(TTSUtils.getFavoriteVoices());
      setGlobalDefault(TTSUtils.getGlobalDefaultVoice?.() ?? null);
    });
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    return subscribeCustomTTSVoicesRefreshed(() => {
      setCatalogSyncTick((tick) => tick + 1);
    });
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !clientsReady) return;
    let cancelled = false;
    Promise.resolve(onGetVoices(ttsLang))
      .then((groups) => {
        if (!cancelled && Array.isArray(groups)) {
          setVoiceGroups(groups);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, clientsReady, ttsLang, catalogSyncTick]);

  // Privacy-safe preview: never sends live book text to cloud voices when a
  // local-only offline service is locked.
  const voicePreview = useVoicePreview((voice, group) => {
    const customServices = getEnabledCustomTTSServices();
    const activeVoiceId = localSelectedVoice || voiceId;
    const activeController = asTTSController(ttsSessionManager.getActiveSession()?.controller);
    const localPrivacyLocked = isLocalVoicePrivacyLocked({
      activeControllerLocked: !!activeController?.isLocalOnlyLocked,
      activeVoiceId,
      defaultVoice: TTSUtils.getDefaultVoice?.(ttsLang),
      preferredServiceForLang: TTSUtils.getPreferredCustomService?.(ttsLang),
      globalPreferredService: TTSUtils.getPreferredCustomService?.(),
      customServices,
      isRememberedLocalOnlyService: (id) => TTSUtils.isRememberedLocalOnlyService?.(id) ?? false,
    });
    const pageText = getPagePreviewText(getBookProgress(bookKey)?.range, ttsLang);
    return resolveVoicePreviewText({
      engine: group.engine,
      voice,
      bookLang: ttsLang,
      pageText,
      localPrivacyLocked,
      customServices,
    });
  });

  useEffect(() => {
    if (!isOpen) voicePreview.stop();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  useEffect(() => {
    if (isPlaying) voicePreview.clearPausedReading?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        voicePreview.stop();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, onClose]);

  const timerLabel = useCountdownLabel(timeoutTimestamp);

  const handleSelectRate = useCallback(
    (newRate: number) => {
      const clamped = Math.round(Math.min(SPEED_MAX, Math.max(SPEED_MIN, newRate)) * 100) / 100;
      setRate(clamped);
      onSetRate(clamped);
      const vs = getViewSettings(bookKey);
      if (vs) {
        vs.ttsRate = clamped;
        setViewSettings(bookKey, vs);
      }
      saveViewSettings(envConfig, bookKey, 'ttsRate', clamped, false, false);
      const { settings, setSettings } = useSettingsStore.getState();
      settings.globalViewSettings.ttsRate = clamped;
      setSettings(settings);
      saveSysSettings(envConfig, 'globalViewSettings', settings.globalViewSettings);
    },
    [bookKey, envConfig, getViewSettings, onSetRate, setViewSettings],
  );

  const handleSelectVoice = useCallback(
    (_group: TTSVoicesGroup, voice: TTSVoice) => {
      const shouldResume = voicePreview.pausedReading;
      voicePreview.stop();
      setLocalSelectedVoice(voice.id);
      onSetVoice(voice.id, voice.lang || ttsLang, shouldResume);
    },
    [onSetVoice, ttsLang, voicePreview],
  );

  const handleSetDefaultVoice = useCallback(
    (group: TTSVoicesGroup, voice: TTSVoice) => {
      const engine = group.engine ?? group.id;
      let localOnly = false;
      if (engine === 'custom-tts') {
        const parsed = parseCustomVoiceId(voice.id);
        if (parsed) {
          localOnly = isLocalOnlyServiceId(parsed.serviceId, getEnabledCustomTTSServices());
        }
      }
      TTSUtils.setGlobalDefaultVoice(engine, voice.id, voice.lang || ttsLang, { localOnly });
      setGlobalDefault(TTSUtils.getGlobalDefaultVoice?.() ?? null);
    },
    [ttsLang],
  );

  const handleRefreshVoicesClick = async () => {
    if (!onRefreshVoices || refreshingVoices) return;
    setRefreshingVoices(true);
    try {
      const groups = await onRefreshVoices(ttsLang);
      if (Array.isArray(groups)) setVoiceGroups(groups);
    } finally {
      setRefreshingVoices(false);
    }
  };

  const handleOpenSettings = () => {
    voicePreview.stop();
    onClose();
    setSettingsDialogBookKey(bookKey);
    setRequestedPanel('TTS');
    setSettingsDialogOpen(true);
  };

  const handleConfigureCustomService = (serviceId: string) => {
    voicePreview.stop();
    onClose();
    setSettingsDialogBookKey(bookKey);
    setRequestedPanel('TTS');
    setRequestedSubPage(`custom-tts:${serviceId}`);
    setSettingsDialogOpen(true);
  };

  const handleUpgrade = () => {
    voicePreview.stop();
    onClose();
    if (user) navigateToProfile(router);
    else navigateToLogin(router);
  };

  const handleMuteToggle = () => {
    if (volume > 0) {
      lastNonZeroVolumeRef.current = volume;
      onSetVolume(0);
    } else {
      onSetVolume(lastNonZeroVolumeRef.current || 1);
    }
  };

  const offeredGroups = useMemo(
    () =>
      voiceGroups.filter(
        (group) =>
          group.voices.length > 0 ||
          group.offline === true ||
          group.missingApiKey === true ||
          group.invalidApiKey === true,
      ),
    [voiceGroups],
  );
  const activeSection = resolveActiveVoiceSection(voiceSection, offeredGroups);
  const isFavoritesSection = activeSection === FAVORITES_SECTION_KEY;
  const shownGroups =
    activeSection && !isFavoritesSection
      ? offeredGroups.filter((group) => voiceGroupSectionKey(group) === activeSection)
      : offeredGroups;

  const favoriteItems = useMemo(() => {
    const out: Array<{ group: TTSVoicesGroup; voice: TTSVoice; isDefault: boolean }> = [];
    for (const group of offeredGroups) {
      const engine = group.engine ?? group.id;
      for (const voice of group.voices) {
        const key = TTSUtils.favoriteVoiceKey(engine, voice.id);
        if (!favorites.includes(key)) continue;
        const isDefault =
          !!globalDefault &&
          globalDefault.voiceId === voice.id &&
          (!globalDefault.engine || globalDefault.engine === engine);
        out.push({ group, voice, isDefault });
      }
    }
    return out;
  }, [offeredGroups, favorites, globalDefault]);

  const voiceDisplay = useMemo(
    () =>
      resolveMiniPlayerVoiceDisplay({
        selectedVoice: selectedVoice ?? (localSelectedVoice || null),
        pendingVoice,
        audibleVoice,
        voiceGroups,
        _,
      }),
    [selectedVoice, localSelectedVoice, pendingVoice, audibleVoice, voiceGroups, _],
  );

  const activeVoiceGroup = useMemo(() => {
    const targetId = voiceDisplay.voiceId;
    if (!targetId) return null;
    return offeredGroups.find((group) => group.voices.some((v) => v.id === targetId)) ?? null;
  }, [offeredGroups, voiceDisplay.voiceId]);

  const activeEngineHint = activeVoiceGroup
    ? activeVoiceGroup.literalName
      ? activeVoiceGroup.name
      : _(activeVoiceGroup.name)
    : null;

  const timerChips = useMemo(
    () => [
      { label: _('Off'), value: 0 },
      { label: _('{{value}}m', { value: 15 }), value: 900 },
      { label: _('{{value}}m', { value: 30 }), value: 1800 },
      { label: _('{{value}}m', { value: 60 }), value: 3600 },
      { label: _('End of Chapter'), value: TTS_STOP_AT_CHAPTER_END },
    ],
    [_],
  );

  if (!isOpen) return null;

  const volumePercent = Math.round(volume * 100);
  const voiceName = (item: TTSVoice | TTSVoicesGroup) =>
    item.literalName ? item.name : _(item.name);

  const renderVoiceStatusIcon = (sizeClass: string, iconOpacityClass = 'opacity-80') =>
    voiceDisplay.status === 'switching' ? (
      <PiSpinner
        data-testid='dashboard-voice-switching-spinner'
        className={clsx(sizeClass, 'shrink-0 animate-spin')}
        aria-hidden='true'
      />
    ) : (
      <RiVoiceAiFill className={clsx(sizeClass, 'shrink-0', iconOpacityClass)} aria-hidden='true' />
    );

  const renderCloseButton = () => (
    <button
      type='button'
      onClick={() => {
        voicePreview.stop();
        onClose();
      }}
      title={_('Close')}
      aria-label={_('Close')}
      className='btn btn-ghost btn-circle h-8 min-h-8 w-8 p-0'
    >
      <MdClose className='h-5 w-5 opacity-80' />
    </button>
  );

  const renderPlayPauseButton = (compactButton = false) => (
    <button
      type='button'
      disabled={!clientsReady}
      aria-label={isPlaying ? _('Pause') : _('Play')}
      aria-busy={buffering}
      title={isPlaying ? _('Pause') : _('Play')}
      onClick={() => {
        voicePreview.stop();
        onTogglePlay();
      }}
      className={clsx(
        'btn btn-contrast btn-circle relative p-0',
        compactButton ? 'h-8 min-h-8 w-8 shrink-0' : 'h-11 min-h-11 w-11',
      )}
    >
      {isPlaying ? (
        <MdOutlinePause className={compactButton ? 'h-5 w-5' : 'h-7 w-7'} />
      ) : (
        <MdPlayArrow className={compactButton ? 'h-5 w-5' : 'h-7 w-7'} />
      )}
      {buffering && <BufferingRing size={compactButton ? 30 : 40} isEink={isEink} />}
    </button>
  );

  const renderErrorAlert = () =>
    ttsError ? (
      <div
        role='alert'
        className='bg-base-200 border-base-content/10 flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2 text-xs'
      >
        <span className='text-base-content min-w-0 flex-1 leading-snug'>
          {formatLocalTTSError(ttsError, _)}
        </span>
        <div className='flex shrink-0 items-center gap-1.5'>
          {(ttsError.code === 'minimax_credentials_missing' ||
            ttsError.code === 'minimax_credentials_invalid') && (
            <button
              type='button'
              onClick={() =>
                handleConfigureCustomService(ttsError.serviceId || CLOUD_MINIMAX_TURBO_SERVICE_ID)
              }
              className='btn btn-xs btn-contrast shrink-0'
            >
              {_('Configure API Key')}
            </button>
          )}
          {onRetry && (
            <button type='button' onClick={onRetry} className='btn btn-xs btn-contrast shrink-0'>
              {_('Retry')}
            </button>
          )}
          {activeView === 'controls' && (
            <button
              type='button'
              onClick={() => setActiveView('voices')}
              className='btn btn-xs btn-ghost eink-bordered shrink-0'
            >
              {_('Switch Voice')}
            </button>
          )}
        </div>
      </div>
    ) : null;

  const tablet = isVoiceAndroidTablet();
  return (
    <div
      data-testid='voice-control-dashboard-backdrop'
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          voicePreview.stop();
          onClose();
        }
      }}
      className='fixed inset-0 z-50 flex items-center justify-center bg-black/15 p-3 max-sm:p-2 sm:p-4'
    >
      <div
        role='dialog'
        aria-modal='true'
        aria-label={
          activeView === 'voices' ? _('Choose Voice & Model') : _('Voice Control Dashboard')
        }
        data-testid='voice-control-dashboard'
        className={clsx(
          'eink-bordered bg-base-100 text-base-content border-base-content/15',
          'flex flex-col rounded-2xl border font-sans shadow-2xl',
          activeView === 'voices'
            ? 'h-[min(86vh,720px)] max-sm:h-[min(86dvh,720px)] sm:h-[min(88vh,740px)] sm:max-h-[min(88vh,740px)] w-[min(640px,calc(100vw-2rem))] max-sm:w-[min(640px,calc(100vw-1rem))] overflow-hidden'
            : 'max-h-[min(88vh,680px)] max-sm:max-h-[min(88dvh,680px)] w-[min(460px,calc(100vw-2rem))] max-sm:w-[min(460px,calc(100vw-1rem))] overflow-y-auto',
        )}
      >
        {activeView === 'controls' ? (
          <>
            {/* Controls Header: Title + Read from Current Page + Settings + Close */}
            <div
              className={clsx(
                'border-base-content/10 flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2.5 sm:px-4',
                tablet && 'flex-wrap',
              )}
            >
              <span className='shrink-0 text-base font-semibold'>{_('Read Aloud')}</span>
              <div className='flex shrink-0 items-center gap-1'>
                <button
                  type='button'
                  data-testid='dashboard-read-from-here'
                  onClick={() => {
                    voicePreview.stop();
                    onReadFromCurrentPage();
                  }}
                  title={_('Read from Current Page')}
                  aria-label={_('Read from Current Page')}
                  className='not-eink:bg-base-200 eink-bordered text-base-content/85 hover:bg-base-300 inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors'
                >
                  <MdMyLocation className='h-3.5 w-3.5 shrink-0' aria-hidden='true' />
                  <span>{_('Read from Current Page')}</span>
                </button>
                <button
                  type='button'
                  data-testid='dashboard-settings-btn'
                  onClick={handleOpenSettings}
                  title={_('TTS Settings')}
                  aria-label={_('TTS Settings')}
                  className='btn btn-ghost btn-circle h-8 min-h-8 w-8 p-0'
                >
                  <MdSettings className='h-5 w-5 opacity-80' />
                </button>
                {renderCloseButton()}
              </div>
            </div>

            {renderErrorAlert()}

            {/* Prominent Clickable Voice & Model Selector -> opens Voices secondary view */}
            <div className='border-base-content/10 shrink-0 border-b px-4 py-2.5'>
              <button
                type='button'
                data-testid='dashboard-open-voices-btn'
                onClick={() => setActiveView('voices')}
                className='not-eink:bg-base-200/75 hover:not-eink:bg-base-200 eink-bordered border-base-content/10 flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-start transition-colors'
              >
                <div className='flex min-w-0 flex-1 items-center gap-2.5'>
                  <span className='not-eink:bg-base-100 eink-bordered flex h-8 w-8 shrink-0 items-center justify-center rounded-lg'>
                    {renderVoiceStatusIcon('h-4 w-4')}
                  </span>
                  <div className='flex min-w-0 flex-1 flex-col'>
                    <span className='text-base-content/60 text-[11px] font-medium leading-tight'>
                      {_('Voice & Model')}
                    </span>
                    <span
                      data-testid='dashboard-active-voice'
                      data-voice-state={voiceDisplay.status}
                      className='truncate text-sm font-semibold leading-snug'
                    >
                      {voiceDisplay.label}
                    </span>
                    {activeEngineHint && (
                      <span className='text-base-content/65 truncate text-[11px] leading-tight'>
                        {activeEngineHint}
                      </span>
                    )}
                  </div>
                </div>
                <span className='text-base-content/75 flex shrink-0 items-center gap-0.5 text-xs font-medium'>
                  <span>{_('Switch Voice / Model')}</span>
                  <MdKeyboardArrowRight
                    className='h-4 w-4 shrink-0 rtl:-scale-x-100'
                    aria-hidden='true'
                  />
                </span>
              </button>
            </div>

            {/* Favorite Voices Quick-Switch Strip */}
            <div
              data-testid='dashboard-favorites-bar'
              className='border-base-content/10 flex shrink-0 flex-col gap-1 border-b px-4 py-2'
            >
              <div className='flex items-center justify-between gap-2'>
                <span className='text-base-content/80 flex items-center gap-1 text-xs font-semibold'>
                  <MdFavorite className='h-3.5 w-3.5' aria-hidden='true' />
                  <span>{_('Favorite Voices')}</span>
                  {favoriteItems.length > 0 && (
                    <span className='text-base-content/50 font-normal'>
                      ({favoriteItems.length})
                    </span>
                  )}
                </span>
                {globalDefault && (
                  <span className='text-base-content/60 truncate text-xs'>
                    {_('Default')}: {(() => {
                      const found = offeredGroups
                        .flatMap((g) => g.voices)
                        .find((v) => v.id === globalDefault.voiceId);
                      return found ? voiceName(found) : globalDefault.voiceId;
                    })()}
                  </span>
                )}
              </div>
              {favoriteItems.length > 0 ? (
                <div className='flex max-h-16 flex-wrap items-center gap-1.5 overflow-y-auto'>
                  {favoriteItems.map(({ group, voice, isDefault }) => {
                    const active = localSelectedVoice === voice.id;
                    const locked = !!voice.disabled && !!voice.tier;
                    const disabled = !!voice.disabled && !locked;
                    return (
                      <button
                        key={`${group.id}:${voice.id}`}
                        type='button'
                        disabled={disabled}
                        aria-pressed={active}
                        onClick={() => (locked ? handleUpgrade() : handleSelectVoice(group, voice))}
                        className={clsx(
                          'inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45',
                          active
                            ? 'bg-base-content text-base-100 eink-inverted shadow-xs'
                            : 'not-eink:bg-base-200 eink-bordered text-base-content/85 hover:bg-base-300',
                          locked && 'opacity-75',
                        )}
                      >
                        <span className='truncate'>{voiceName(voice)}</span>
                        {voice.tier && (
                          <span
                            className={clsx(
                              'rounded px-1 text-[10px]',
                              active ? 'bg-base-100/20 text-base-100' : 'bg-base-300/80',
                            )}
                          >
                            {voice.tier === 'pro' ? _('Pro') : _('Plus')}
                          </span>
                        )}
                        {isDefault && (
                          <span
                            className={clsx(
                              'rounded px-1 text-[10px]',
                              active ? 'bg-base-100/20 text-base-100' : 'bg-base-300/80',
                            )}
                          >
                            {_('Default')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <span className='text-base-content/55 text-xs'>
                  {_('Open Switch Voice / Model and tap a heart for 1-click quick switching here.')}
                </span>
              )}
            </div>

            {/* Prominent 6-Button Transport Row: << < Play/Pause Stop > >> */}
            <div
              dir='ltr'
              data-testid='dashboard-transport-row'
              className='border-base-content/10 grid shrink-0 grid-cols-6 items-center justify-items-center border-b px-3 py-2'
            >
              <button
                type='button'
                disabled={!clientsReady}
                aria-label={stepsByPage ? _('Previous Page') : _('Previous Paragraph')}
                title={stepsByPage ? _('Previous Page') : _('Previous Paragraph')}
                onClick={() => onBackward(false)}
                className='btn btn-ghost btn-circle h-10 min-h-10 w-10 p-0'
              >
                <MdKeyboardDoubleArrowLeft className='h-6 w-6' />
              </button>
              <button
                type='button'
                disabled={!clientsReady}
                aria-label={_('Previous Sentence')}
                title={_('Previous Sentence')}
                onClick={() => onBackward(true)}
                className='btn btn-ghost btn-circle h-10 min-h-10 w-10 p-0'
              >
                <MdKeyboardArrowLeft className='h-7 w-7' />
              </button>
              {renderPlayPauseButton(false)}
              <button
                type='button'
                aria-label={_('Stop reading aloud')}
                title={_('Stop reading aloud')}
                onClick={() => {
                  voicePreview.stop();
                  onStop();
                }}
                className='eink-bordered btn btn-ghost btn-circle border-base-content/20 h-10 min-h-10 w-10 border p-0'
              >
                <MdStop className='h-6 w-6' />
              </button>
              <button
                type='button'
                disabled={!clientsReady}
                aria-label={_('Next Sentence')}
                title={_('Next Sentence')}
                onClick={() => onForward(true)}
                className='btn btn-ghost btn-circle h-10 min-h-10 w-10 p-0'
              >
                <MdKeyboardArrowRight className='h-7 w-7' />
              </button>
              <button
                type='button'
                disabled={!clientsReady}
                aria-label={stepsByPage ? _('Next Page') : _('Next Paragraph')}
                title={stepsByPage ? _('Next Page') : _('Next Paragraph')}
                onClick={() => onForward(false)}
                className='btn btn-ghost btn-circle h-10 min-h-10 w-10 p-0'
              >
                <MdKeyboardDoubleArrowRight className='h-6 w-6' />
              </button>
            </div>

            {/* Core Inline Controls: Speed + Volume + Sleep Timer */}
            <div className='flex shrink-0 flex-col gap-2.5 px-4 py-3'>
              {/* Speed Control */}
              <div className='flex flex-col gap-1.5'>
                <div className='flex items-center gap-3'>
                  <span className='min-w-[4.75rem] shrink-0 whitespace-nowrap text-sm font-medium'>
                    {_('Speed')}
                  </span>
                  <input
                    type='range'
                    data-testid='dashboard-speed-slider'
                    aria-label={_('Speed')}
                    min={SPEED_MIN}
                    max={SPEED_MAX}
                    step={SPEED_STEP}
                    value={rate}
                    onChange={(e) => handleSelectRate(parseFloat(e.target.value))}
                    className='range range-xs range-primary min-w-0 flex-1'
                  />
                  <span
                    data-testid='dashboard-speed-value'
                    className='w-12 shrink-0 text-end text-sm font-semibold tabular-nums'
                  >
                    {formatRate(rate)}
                  </span>
                </div>
                <div className='flex flex-wrap items-center gap-1.5 ps-[5.5rem]'>
                  {SPEED_PRESETS.map((preset) => {
                    const active = Math.abs(rate - preset) < 0.01;
                    return (
                      <button
                        key={preset}
                        type='button'
                        onClick={() => handleSelectRate(preset)}
                        aria-pressed={active}
                        className={clsx(
                          'rounded-full px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors',
                          active
                            ? 'bg-base-content text-base-100 eink-inverted'
                            : 'not-eink:bg-base-200 eink-bordered text-base-content/75 hover:bg-base-300',
                        )}
                      >
                        {formatRate(preset)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Independent App Volume Control */}
              <div className='flex items-center gap-3'>
                <button
                  type='button'
                  onClick={handleMuteToggle}
                  aria-label={volume > 0 ? _('Mute') : _('Unmute')}
                  title={volume > 0 ? _('Mute') : _('Unmute')}
                  className='text-base-content/80 hover:text-base-content flex min-w-[4.75rem] shrink-0 items-center gap-1 text-sm font-medium whitespace-nowrap'
                >
                  {volume <= 0 ? (
                    <MdVolumeOff className='h-4 w-4 shrink-0' />
                  ) : (
                    <MdVolumeUp className='h-4 w-4 shrink-0' />
                  )}
                  <span>{_('Volume')}</span>
                </button>
                <input
                  type='range'
                  data-testid='dashboard-volume-slider'
                  aria-label={_('Volume')}
                  min={0}
                  max={100}
                  step={1}
                  value={volumePercent}
                  onChange={(e) => onSetVolume(parseInt(e.target.value, 10) / 100)}
                  className='range range-xs range-primary min-w-0 flex-1'
                />
                <span
                  data-testid='dashboard-volume-value'
                  className='w-12 shrink-0 text-end text-xs font-medium tabular-nums opacity-80'
                >
                  {volumePercent}%
                </span>
              </div>

              {/* Sleep Timer Chips */}
              <div className='flex flex-wrap items-center gap-x-3 gap-y-2'>
                <span className='text-base-content/80 flex min-w-[4.75rem] shrink-0 items-center gap-1 text-sm font-medium whitespace-nowrap'>
                  <MdAlarm className='h-4 w-4 shrink-0' aria-hidden='true' />
                  <span>{_('Timer')}</span>
                </span>
                <div className='flex min-w-0 flex-1 flex-wrap items-center gap-1.5'>
                  {timerChips.map((chip) => {
                    const active = timeoutOption === chip.value;
                    return (
                      <button
                        key={chip.value}
                        type='button'
                        aria-pressed={active}
                        onClick={() => onSelectTimeout(bookKey, chip.value)}
                        className={clsx(
                          'rounded-full px-2.5 py-0.5 text-xs font-medium whitespace-nowrap transition-colors',
                          active
                            ? 'bg-base-content text-base-100 eink-inverted'
                            : 'not-eink:bg-base-200 eink-bordered text-base-content/75 hover:bg-base-300',
                        )}
                      >
                        {chip.label}
                      </button>
                    );
                  })}
                  {timeoutOption > 0 && timeoutOption !== TTS_STOP_AT_CHAPTER_END && timerLabel && (
                    <span className='text-base-content/70 ms-auto text-xs font-medium tabular-nums'>
                      {timerLabel}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            {/* Dedicated Voices Secondary View Header */}
            <div className='border-base-content/10 flex shrink-0 items-center justify-between gap-2 border-b px-4 py-1.5'>
              <div className='flex min-w-0 flex-1 items-center gap-2'>
                <button
                  type='button'
                  data-testid='dashboard-voices-back-btn'
                  onClick={() => {
                    voicePreview.stop();
                    setActiveView('controls');
                  }}
                  title={_('Back')}
                  aria-label={_('Back')}
                  className='btn btn-ghost btn-circle h-8 min-h-8 w-8 shrink-0 p-0'
                >
                  <MdArrowBack className='h-5 w-5 rtl:-scale-x-100' />
                </button>
                <span className='shrink-0 text-sm font-semibold'>{_('Choose Voice & Model')}</span>
                <span
                  data-testid='dashboard-active-voice'
                  data-voice-state={voiceDisplay.status}
                  className='bg-base-200 text-base-content/85 inline-flex min-w-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium'
                >
                  {renderVoiceStatusIcon('h-3.5 w-3.5', 'opacity-75')}
                  <span className='truncate'>{voiceDisplay.label}</span>
                </span>
              </div>
              <div className='flex shrink-0 items-center gap-1'>
                {onRefreshVoices && (
                  <button
                    type='button'
                    onClick={() => void handleRefreshVoicesClick()}
                    disabled={refreshingVoices}
                    title={_('Refresh Voices')}
                    aria-label={_('Refresh Voices')}
                    className='btn btn-ghost btn-circle h-8 min-h-8 w-8 p-0'
                  >
                    <MdRefresh
                      className={clsx('h-4 w-4 opacity-80', refreshingVoices && 'animate-spin')}
                    />
                  </button>
                )}
                {renderCloseButton()}
              </div>
            </div>

            {renderErrorAlert()}

            {/* Spacious Picker Body: Wrapped Service Tabs (height-capped) + Compact Search + Scrollable VoiceList */}
            <div
              role={tablet ? 'region' : undefined}
              aria-label={tablet ? _('Choose Voice & Model') : undefined}
              className={clsx(
                'flex min-h-0 flex-1 flex-col gap-1.5 px-3 py-1.5 sm:px-4',
                tablet ? 'overflow-y-auto' : 'overflow-hidden',
              )}
            >
              <div
                className={
                  tablet
                    ? 'shrink-0'
                    : 'max-h-24 shrink-0 overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden'
                }
              >
                <VoiceServiceTabs
                  groups={offeredGroups}
                  activeSection={activeSection}
                  onSelectSection={setVoiceSection}
                  scrollable={false}
                  compact
                />
              </div>
              <div className='eink-bordered bg-base-200/60 focus-within:ring-base-content/15 flex h-8 shrink-0 items-center rounded-lg focus-within:ring-2'>
                <MdSearch className='text-base-content/50 ms-2.5 h-4 w-4 shrink-0' />
                <input
                  type='text'
                  value={voiceQuery}
                  spellCheck={false}
                  onChange={(e) => setVoiceQuery(e.target.value)}
                  onKeyDownCapture={(e) => {
                    if (e.key === 'Escape') {
                      if (voiceQuery) {
                        e.preventDefault();
                        e.stopPropagation();
                        setVoiceQuery('');
                      }
                      return;
                    }
                    e.stopPropagation();
                  }}
                  placeholder={_('Filter voices')}
                  aria-label={_('Filter voices')}
                  className='min-w-0 flex-1 bg-transparent px-2 text-xs focus:outline-hidden'
                />
                {voiceQuery && (
                  <button
                    type='button'
                    onClick={() => setVoiceQuery('')}
                    className='btn btn-ghost h-7 min-h-7 w-7 shrink-0 p-0'
                    title={_('Clear')}
                    aria-label={_('Clear')}
                  >
                    <MdClose className='h-3.5 w-3.5 opacity-60' />
                  </button>
                )}
              </div>
              <div
                className={
                  tablet ? 'shrink-0 pe-1.5' : 'min-h-[160px] flex-1 overflow-y-auto pe-1.5'
                }
              >
                <VoiceList
                  compact
                  groups={shownGroups}
                  query={voiceQuery}
                  favoritesOnly={isFavoritesSection}
                  onRefresh={onRefreshVoices ? () => void handleRefreshVoicesClick() : undefined}
                  refreshing={refreshingVoices}
                  onConfigureService={handleConfigureCustomService}
                  selected={{ voiceId: localSelectedVoice }}
                  defaultVoice={globalDefault}
                  onSetDefault={handleSetDefaultVoice}
                  onFavoritesChange={setFavorites}
                  onSelect={handleSelectVoice}
                  onUpgrade={handleUpgrade}
                  preview={voicePreview}
                />
              </div>
            </div>

            {/* Slim Bottom Transport Bar */}
            <div
              data-testid='dashboard-voices-footer'
              className='border-base-content/10 bg-base-100 flex h-11 shrink-0 items-center justify-between gap-3 border-t px-4'
            >
              <div className='flex min-w-0 flex-1 items-center gap-2.5'>
                {renderPlayPauseButton(true)}
                <div className='flex min-w-0 flex-1 items-center gap-1.5 text-xs'>
                  <span className='text-base-content truncate font-medium'>
                    {voiceDisplay.label}
                  </span>
                  {activeEngineHint && (
                    <span className='text-base-content/60 truncate'>· {activeEngineHint}</span>
                  )}
                </div>
              </div>
              <button
                type='button'
                onClick={() => {
                  voicePreview.stop();
                  setActiveView('controls');
                }}
                title={_('Speed')}
                className='text-base-content/75 hover:text-base-content shrink-0 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums transition-colors'
              >
                {formatRate(rate)}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default VoiceControlDashboard;
