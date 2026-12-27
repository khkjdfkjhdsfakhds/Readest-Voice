import clsx from 'clsx';
import React, { useEffect, useRef, useState } from 'react';
import { useThemeStore } from '@/store/themeStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookViewState } from '@/app/reader/hooks/useBookViewState';
import { useTranslation } from '@/hooks/useTranslation';
import { useTTSControl } from '@/app/reader/hooks/useTTSControl';
import { useTTSDownloads } from '@/app/reader/hooks/useTTSDownloads';
import { Insets } from '@/types/misc';
import {
  formatLocalTTSError,
  subscribeCustomTTSVoicesRefreshed,
} from '@/services/tts/localVoicePrivacy';
import type { TTSVoicesGroup } from '@/services/tts/types';
import { eventDispatcher } from '@/utils/event';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import TTSMiniPlayer from './TTSMiniPlayer';
import TTSPlayerSheet from './TTSPlayerSheet';
import VoiceControlDashboard from './VoiceControlDashboard';
import { useSpeakerSearch } from './useSpeakerSearch';
import { useMiniPlayerAutoHide } from './useMiniPlayerAutoHide';

interface TTSControlProps {
  bookKey: string;
  gridInsets: Insets;
}

const TTSControl: React.FC<TTSControlProps> = ({ bookKey, gridInsets }) => {
  const _ = useTranslation();
  const { safeAreaInsets } = useThemeStore();
  const getViewSettings = useReaderStore((s) => s.getViewSettings);
  const hoveredBookKey = useReaderStore((s) => s.hoveredBookKey);
  const settings = useSettingsStore((s) => s.settings);
  useBookViewState(bookKey);

  const [showPlayerSheet, setShowPlayerSheet] = useState(false);
  const [sheetInitialView, setSheetInitialView] = useState<'main' | 'voice'>('main');
  const [voiceGroups, setVoiceGroups] = useState<TTSVoicesGroup[]>([]);
  const [catalogSyncTick, setCatalogSyncTick] = useState(0);
  const [miniPlayerHovered, setMiniPlayerHovered] = useState(false);
  const [miniPlayerInteractionNonce, setMiniPlayerInteractionNonce] = useState(0);
  const [miniPlayerManuallyCollapsed, setMiniPlayerManuallyCollapsed] = useState(false);
  const [shouldMountBackButton, setShouldMountBackButton] = useState(false);
  const [isBackButtonVisible, setIsBackButtonVisible] = useState(false);

  const handleCloseSheet = () => {
    setShowPlayerSheet(false);
    setSheetInitialView('main');
  };

  const tts = useTTSControl({
    bookKey,
    onRequestHidePanel: handleCloseSheet,
  });

  const downloads = useTTSDownloads(
    bookKey,
    tts.getController,
    showPlayerSheet,
    tts.ttsClientsInited,
  );
  const activeSectionIndex = tts.ttsSectionIndex;
  // Here, not in the player: it goes on when the player is closed.
  const speakerSearch = useSpeakerSearch(bookKey, tts.isTTSActive, activeSectionIndex, tts);

  const viewSettings = getViewSettings(bookKey);
  const isEink = viewSettings?.isEink ?? false;
  const playerStyle = viewSettings?.ttsPlayerStyle ?? 'full';
  const hasTimeline = tts.ttsClientsInited && tts.handleSupportsPlaybackInfo();
  const audioTransport = tts.ttsClientsInited && tts.audioTransport;
  // Recorded narration can trade the paragraph steps for a time skip, in both
  // players, once the reader has set an interval (#8083).
  const savedSkip = settings.ttsNarrationSkipSeconds;
  const skipInterval =
    tts.ttsClientsInited &&
    tts.supportsNarrationTimeSkip &&
    savedSkip &&
    Number.isSafeInteger(savedSkip) &&
    savedSkip >= 1
      ? savedSkip
      : undefined;
  // A paired audiobook knows only the chapter playing, so it has no passage to
  // highlight (#6060). Both players offer Highlight on the same terms (#8498).
  const handleHighlight = tts.getController()?.supportsPassageHighlight
    ? tts.handleHighlight
    : undefined;
  const isVoiceBuild = isVoiceAppLocal();
  const miniPlayerMounted = tts.showIndicator && !showPlayerSheet;
  const buffering = !tts.ttsClientsInited || tts.buffering;
  const miniPlayerVisible = useMiniPlayerAutoHide(
    bookKey,
    playerStyle,
    miniPlayerMounted,
    buffering,
    miniPlayerHovered,
    {
      interactionNonce: miniPlayerInteractionNonce,
      manuallyCollapsed: miniPlayerManuallyCollapsed,
    },
  );
  // A card unmounted under the pointer (the sheet replaced it) never reports
  // pointerleave: drop the hold, or the card would never auto-hide again.
  useEffect(() => {
    if (!miniPlayerMounted) setMiniPlayerHovered(false);
  }, [miniPlayerMounted]);

  const hudShown = hoveredBookKey === bookKey;
  const prevHudShownRef = useRef(hudShown);
  useEffect(() => {
    const becameHudShown = hudShown && !prevHudShownRef.current;
    prevHudShownRef.current = hudShown;
    if (!miniPlayerMounted || becameHudShown) {
      setMiniPlayerManuallyCollapsed(false);
    }
  }, [miniPlayerMounted, hudShown]);

  const handleCollapseMiniPlayer = () => {
    setMiniPlayerHovered(false);
    setMiniPlayerManuallyCollapsed(true);
  };
  const handleRevealMiniPlayer = () => {
    setMiniPlayerManuallyCollapsed(false);
    setMiniPlayerInteractionNonce((n) => n + 1);
  };
  const handleMiniPlayerInteraction = () => {
    setMiniPlayerManuallyCollapsed(false);
    setMiniPlayerInteractionNonce((n) => n + 1);
  };

  useEffect(() => {
    if (!tts.showIndicator) return;
    return subscribeCustomTTSVoicesRefreshed(() => {
      setCatalogSyncTick((tick) => tick + 1);
    });
  }, [tts.showIndicator]);

  useEffect(() => {
    if (!tts.showIndicator || !tts.ttsClientsInited) {
      setVoiceGroups([]);
      return;
    }
    let cancelled = false;
    Promise.resolve(tts.handleGetVoices?.(tts.ttsLang))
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
  }, [tts.showIndicator, tts.ttsClientsInited, tts.ttsLang, catalogSyncTick]);

  const handleRefreshVoices = async (lang: string): Promise<TTSVoicesGroup[]> => {
    if (typeof tts.handleRefreshVoices !== 'function') return [];
    const groups = await tts.handleRefreshVoices(lang);
    if (Array.isArray(groups)) setVoiceGroups(groups);
    return groups;
  };

  // Paragraph Mode covers the page and follows the voice by itself, with its own
  // pill in this one's place. The page behind it can fall behind.
  const showBackButton = tts.showBackToCurrentTTSLocation && !viewSettings?.paragraphMode?.enabled;

  useEffect(() => {
    if (showBackButton) {
      setShouldMountBackButton(true);
      const fadeInTimeout = setTimeout(() => {
        setIsBackButtonVisible(true);
      }, 10);
      return () => clearTimeout(fadeInTimeout);
    } else {
      setIsBackButtonVisible(false);
      const unmountTimeout = setTimeout(() => {
        setShouldMountBackButton(false);
      }, 300);
      return () => clearTimeout(unmountTimeout);
    }
  }, [showBackButton]);

  // The full player opens whenever the mini player shows, even while the
  // clients initialize: it fills in its voices once they are ready.
  const handleExpand = () => {
    setSheetInitialView('main');
    tts.refreshTtsLang();
    setShowPlayerSheet(true);
  };

  const handleOpenVoices = () => {
    setSheetInitialView('voice');
    tts.refreshTtsLang();
    setShowPlayerSheet(true);
  };

  const refreshTtsLangRef = useRef(tts.refreshTtsLang);
  refreshTtsLangRef.current = tts.refreshTtsLang;

  useEffect(() => {
    if (!isVoiceAppLocal()) return;
    const handleOpenDashboard = (event: CustomEvent) => {
      const detail = event.detail as { bookKey?: string; view?: 'controls' | 'voices' } | undefined;
      if (detail?.bookKey !== bookKey) return;
      setSheetInitialView(detail.view === 'voices' ? 'voice' : 'main');
      refreshTtsLangRef.current?.();
      setShowPlayerSheet(true);
    };
    eventDispatcher.on('tts-open-dashboard', handleOpenDashboard);
    return () => {
      eventDispatcher.off('tts-open-dashboard', handleOpenDashboard);
    };
  }, [bookKey]);

  const handleStop = () => {
    eventDispatcher.dispatch('tts-stop', { bookKey });
  };

  return (
    <>
      {shouldMountBackButton && (
        <div
          className={clsx(
            'absolute left-1/2 top-0 z-50 -translate-x-1/2',
            'transition-opacity duration-300',
            isBackButtonVisible ? 'opacity-100' : 'opacity-0',
            safeAreaInsets?.top ? '' : 'py-1',
          )}
          style={{
            top: `${safeAreaInsets?.top || 0}px`,
          }}
        >
          <button
            onClick={tts.handleBackToCurrentTTSLocation}
            className={clsx(
              'not-eink:bg-base-300 eink-bordered whitespace-nowrap rounded-full px-4 py-2 font-sans text-sm shadow-lg',
              safeAreaInsets?.top ? 'h-11' : 'h-9',
            )}
          >
            {_('Back to Read Aloud')}
          </button>
        </div>
      )}
      {tts.ttsError && tts.showIndicator && !showPlayerSheet && (
        <div
          role='alert'
          className={clsx(
            'absolute left-1/2 z-50 w-[min(28rem,calc(100%-2rem))] -translate-x-1/2',
            'eink-bordered bg-base-100 border-base-300 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 font-sans text-sm shadow-lg',
          )}
          style={{
            top: `${(safeAreaInsets?.top || 0) + (shouldMountBackButton ? 52 : 12)}px`,
          }}
        >
          <span className='text-base-content min-w-0 flex-1 text-xs leading-snug'>
            {formatLocalTTSError(tts.ttsError, _)}
          </span>
          <div className='flex shrink-0 items-center gap-1.5'>
            <button
              type='button'
              onClick={() => void tts.handleRetry?.()}
              className='btn btn-xs btn-contrast'
            >
              {_('Retry')}
            </button>
            <button
              type='button'
              onClick={handleOpenVoices}
              className='btn btn-xs btn-ghost eink-bordered'
            >
              {_('Switch Voice')}
            </button>
          </div>
        </div>
      )}
      {/* One surface at a time: the sheet replaces the mini player while open.
          Mounts on showIndicator alone so the card appears the moment the
          session starts, before the TTS clients finish initializing. */}
      {miniPlayerMounted && (
        <TTSMiniPlayer
          bookKey={bookKey}
          isPlaying={tts.isPlaying}
          buffering={buffering}
          isEink={isEink}
          visible={miniPlayerVisible}
          hasTimeline={hasTimeline}
          audioTransport={audioTransport}
          stepsByPage={tts.stepsByPage}
          timeoutTimestamp={tts.timeoutTimestamp}
          chapterRemainingSec={tts.chapterRemainingSec}
          gridInsets={gridInsets}
          onTogglePlay={tts.handleTogglePlay}
          onBackward={tts.handleBackward}
          onForward={tts.handleForward}
          skipInterval={skipInterval}
          onSeekRelative={tts.handleSeekRelative}
          onStop={handleStop}
          onExpand={handleExpand}
          onOpenVoices={handleOpenVoices}
          selectedVoice={tts.selectedVoice ?? (tts.voiceId || null)}
          pendingVoice={tts.pendingVoice ?? null}
          audibleVoice={tts.audibleVoice ?? null}
          voiceGroups={voiceGroups}
          onHighlight={handleHighlight}
          onGetPlaybackInfo={tts.handleGetPlaybackInfo}
          onPointerHoverChange={setMiniPlayerHovered}
          onCollapse={isVoiceBuild ? handleCollapseMiniPlayer : undefined}
          onRevealMiniPlayer={isVoiceBuild ? handleRevealMiniPlayer : undefined}
          onInteraction={isVoiceBuild ? handleMiniPlayerInteraction : undefined}
        />
      )}
      {showPlayerSheet && isVoiceAppLocal() && (
        <VoiceControlDashboard
          bookKey={bookKey}
          isOpen={showPlayerSheet}
          initialView={sheetInitialView === 'voice' ? 'voices' : 'controls'}
          clientsReady={tts.ttsClientsInited}
          ttsLang={tts.ttsLang}
          isPlaying={tts.isPlaying}
          buffering={buffering}
          isEink={isEink}
          stepsByPage={tts.stepsByPage}
          timeoutOption={tts.timeoutOption}
          timeoutTimestamp={tts.timeoutTimestamp}
          volume={tts.ttsVolume ?? 1}
          selectedVoice={tts.selectedVoice ?? (tts.voiceId || null)}
          pendingVoice={tts.pendingVoice ?? null}
          audibleVoice={tts.audibleVoice ?? null}
          voiceId={tts.voiceId}
          ttsError={tts.ttsError}
          onClose={handleCloseSheet}
          onTogglePlay={tts.handleTogglePlay}
          onStop={handleStop}
          onBackward={tts.handleBackward}
          onForward={tts.handleForward}
          onReadFromCurrentPage={tts.handleReadFromCurrentPage}
          onSetRate={tts.handleSetRate}
          onSetVolume={tts.handleSetVolume}
          onGetVoices={tts.handleGetVoices}
          onRefreshVoices={
            typeof tts.handleRefreshVoices === 'function' ? handleRefreshVoices : undefined
          }
          onSetVoice={tts.handleSetVoice}
          onSelectTimeout={tts.handleSelectTimeout}
          onRetry={tts.handleRetry}
        />
      )}
      {showPlayerSheet && !isVoiceAppLocal() && (
        <TTSPlayerSheet
          bookKey={bookKey}
          isOpen={showPlayerSheet}
          initialView={sheetInitialView}
          clientsReady={tts.ttsClientsInited}
          ttsLang={tts.ttsLang}
          isPlaying={tts.isPlaying}
          hasTimeline={hasTimeline}
          audioTransport={audioTransport}
          stepsByPage={tts.stepsByPage}
          timeoutOption={tts.timeoutOption}
          timeoutTimestamp={tts.timeoutTimestamp}
          chapterRemainingSec={tts.chapterRemainingSec}
          onClose={handleCloseSheet}
          onTogglePlay={tts.handleTogglePlay}
          onBackward={tts.handleBackward}
          onForward={tts.handleForward}
          onHighlight={handleHighlight}
          loopState={tts.loopState}
          onToggleLoop={tts.handleToggleLoop}
          onGetLyricLoopRange={tts.handleGetLyricLoopRange}
          onSetRate={tts.handleSetRate}
          onGetVoices={tts.handleGetVoices}
          onRefreshVoices={
            typeof tts.handleRefreshVoices === 'function' ? handleRefreshVoices : undefined
          }
          onSetVoice={tts.handleSetVoice}
          onGetVoiceId={tts.handleGetVoiceId}
          voiceId={tts.voiceId}
          ttsError={tts.ttsError}
          onRetry={tts.handleRetry}
          onSelectTimeout={tts.handleSelectTimeout}
          onSeek={tts.handleSeekTo}
          onSeekRelative={tts.handleSeekRelative}
          onSeekPreview={tts.handleSeekPreview}
          onGetPlaybackInfo={tts.handleGetPlaybackInfo}
          supportsLyrics={tts.supportsLyrics}
          supportsNarrationTimeSkip={tts.supportsNarrationTimeSkip}
          skipInterval={skipInterval}
          buffering={tts.buffering}
          onGetLyrics={tts.handleGetLyrics}
          onGetActiveIndex={tts.handleGetLyricActiveIndex}
          onGetLyricPage={tts.handleGetLyricPage}
          onPlayFromLyric={tts.handlePlayFromLyric}
          downloads={downloads}
          activeSectionIndex={activeSectionIndex}
          speakerSearch={speakerSearch}
        />
      )}
    </>
  );
};

export default TTSControl;
