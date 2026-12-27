import clsx from 'clsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  MdAlarm,
  MdClose,
  MdKeyboardArrowDown,
  MdKeyboardArrowLeft,
  MdKeyboardArrowRight,
  MdKeyboardArrowUp,
  MdKeyboardDoubleArrowLeft,
  MdKeyboardDoubleArrowRight,
  MdMenuBook,
  MdOutlinePause,
  MdPauseCircleFilled,
  MdPlayArrow,
  MdPlayCircleFilled,
  MdSkipNext,
  MdSkipPrevious,
} from 'react-icons/md';
import { PiPencilSimpleLine, PiSpinner } from 'react-icons/pi';
import { RiForward30Line, RiReplay15Line, RiVoiceAiFill } from 'react-icons/ri';
import { BookCoverImage } from '@/components/BookCoverImage';
import { Insets } from '@/types/misc';
import type { TTSVoicesGroup } from '@/services/tts/types';
import { ANDROID_BOTTOM_INSET } from '../footerbar/utils';
import { isVoiceAndroidTablet } from '@/utils/voiceTablet';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import { useBookProgress } from '@/store/readerProgressStore';
import { useBookData } from '@/store/bookDataStore';
import { useThemeStore } from '@/store/themeStore';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { useTranslation } from '@/hooks/useTranslation';
import { formatCompactTime, formatPlaybackTime } from '@/utils/time';
import { getTextZoom } from '@/utils/style';
import { isForcedMobileLayout } from '../../utils/mobileLayout';
import { TTSPlaybackInfo, usePlaybackInfo } from './usePlaybackInfo';
import { useCountdownLabel } from './useCountdownLabel';
import { formatRate } from './SpeedRuler';
import BufferingRing from './BufferingRing';
import {
  getTTSMiniPlayerBottomOffset,
  VOICE_DESKTOP_RESTING_OFFSET,
} from '../../utils/ttsMiniPlayerPosition';
import { resolveMiniPlayerVoiceDisplay } from '../../utils/ttsVoiceDisplay';

// Playback-settings glyph: a hex nut whose top-right edge is left open so
// the current speed sits in the gap (podcast-player convention). The number
// juts past the icon box on purpose; the button reserves room for it. It is
// part of the glyph, so it keeps the glyph's px scale under Android's system
// font size (#8118): scaled back down rather than given a smaller font-size,
// which the WebView's 8px minimum font size would undo at large zooms.
const SpeedSettingsIcon = ({
  size,
  label,
  zoom,
}: {
  size: number;
  label: string;
  zoom: number;
}) => (
  <span className='relative inline-flex shrink-0'>
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth={2}
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      {/* Edges numbered clockwise from the top: the path starts two thirds
          into edge 2 (only its trailing third draws), runs through edges
          3-6, and stops at edge 1's midpoint (only its leading half draws).
          The opening between the two partial edges carries the speed label. */}
      <path d='M19.33 9.46 L20.8 12 L16.4 19.62 L7.6 19.62 L3.2 12 L7.6 4.38 L12 4.38' />
      <circle cx='12' cy='12' r='3.2' />
    </svg>
    <span
      className='absolute start-[56%] top-[5%] origin-top-left text-[9px] font-semibold leading-none tabular-nums'
      style={zoom !== 1 ? { transform: `scale(${1 / zoom})` } : undefined}
    >
      {label}
    </span>
  </span>
);

// How far the minimal row's time follows Android's system font size (#8118).
// Past 1.5x the row has no room left for it and the play glyph is pushed off
// center, so the time stops growing there; the full player, one tap away,
// shows it at any size. 1.5x also keeps the time over an armed sleep timer
// inside the row's 3.5rem height.
const TIME_TEXT_ZOOM_CAP = 1.5;

type TTSMiniPlayerProps = {
  bookKey: string;
  isPlaying: boolean;
  // Playing, but nothing audible yet — the play/pause button wears a ring.
  buffering: boolean;
  isEink: boolean;
  visible: boolean;
  hasTimeline: boolean;
  // A paired audiobook has no sentences to step by: the small step is the
  // audiobook player's 30s forward / 15s back skip and the large step moves
  // by audiobook chapter, with the glyphs and labels of an audio player
  // (#5863).
  audioTransport: boolean;
  // A PDF: the large step moves by page.
  stepsByPage?: boolean;
  timeoutTimestamp: number;
  chapterRemainingSec: number | null;
  gridInsets: Insets;
  onTogglePlay: () => void;
  onBackward: (byMark: boolean) => void;
  onForward: (byMark: boolean) => void;
  // Recorded narration with a skip interval set: the paragraph steps seek by
  // that many seconds instead (#8083).
  skipInterval?: number;
  onSeekRelative: (seconds: number) => void;
  onStop: () => void;
  onExpand: () => void;
  // Opens TTSPlayerSheet directly to the Voices view (1-click voice pill).
  onOpenVoices?: () => void;
  // Explicit three-state reactive voice model from useTTSControl.
  selectedVoice?: string | null;
  pendingVoice?: string | null;
  audibleVoice?: string | null;
  // Active voice catalog used to resolve human-readable voice display names.
  voiceGroups?: TTSVoicesGroup[];
  // Explicit override for showing the voice switcher pill (defaults to isVoiceAppLocal()).
  showVoicePill?: boolean;
  // Set while the sheet offers Highlight: the minimal row then carries it in
  // place of its settings glyph (#8498).
  onHighlight?: () => void;
  onGetPlaybackInfo: () => TTSPlaybackInfo | null;
  onPointerHoverChange?: (inside: boolean) => void;
  onCollapse?: () => void;
  onRevealMiniPlayer?: () => void;
  onInteraction?: () => void;
};

// Mini-player shown while a TTS session is active: passive progress line with
// buffer-ahead fill on the card's bottom edge and, per the ttsPlayerStyle
// setting, one of two card layouts. 'full' (the default) is the 0.11.18 card:
// book cover, book title, chapter + timestamps line, and a sentence-only
// transport with a filled play blob; it rides with the reader chrome and fades
// out with it (see useMiniPlayerAutoHide). 'minimal' is chrome-free — no cover,
// no titles, plain glyphs — showing the remaining time alone plus the same
// paragraph/sentence transport vocabulary as the full player sheet (#5101 —
// the paragraph skips matter to eyes-off listeners); it stays up for the whole
// session, which is why it is the style that reserves a band of book text.
const TTSMiniPlayer = ({
  bookKey,
  isPlaying,
  buffering,
  isEink,
  visible,
  hasTimeline,
  audioTransport,
  stepsByPage,
  timeoutTimestamp,
  chapterRemainingSec,
  gridInsets,
  onTogglePlay,
  onBackward,
  onForward,
  skipInterval,
  onSeekRelative,
  onStop,
  onExpand,
  onOpenVoices,
  selectedVoice,
  pendingVoice,
  audibleVoice,
  voiceGroups,
  showVoicePill,
  onHighlight,
  onGetPlaybackInfo,
  onPointerHoverChange,
  onCollapse,
  onRevealMiniPlayer,
  onInteraction,
}: TTSMiniPlayerProps) => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const isIPhoneDuo = useThemeStore((s) => s.isIPhoneDuo);
  const hasNavigationButtons = useThemeStore((s) => !!s.navigationBarInsets);
  const {
    hoveredBookKey,
    hudLockedBookKey,
    setHoveredBookKey,
    getViewSettings,
    bottomBarTab,
    paragraphBar,
  } = useReaderStore();
  const progress = useBookProgress(bookKey);
  const playback = usePlaybackInfo({ bookKey, isEink, onGetPlaybackInfo });
  const timerLabel = useCountdownLabel(timeoutTimestamp);
  const iconSize14 = useResponsiveSize(14);
  const iconSize20 = useResponsiveSize(20);
  const iconSize26 = useResponsiveSize(26);
  const iconSize28 = useResponsiveSize(28);
  const iconSize40 = useResponsiveSize(40);

  const bookData = useBookData(bookKey);
  const book = bookData?.book;
  const sectionLabel = progress?.sectionLabel;

  // Stack above whatever occupies the bottom edge: the bottom bar (or its
  // expanded action panel) while it is shown, the footer info band once it is
  // dismissed, or a 16px resting offset. Mirrors FooterBar's mobile/desktop
  // layout split (see forceMobileLayout there) to pick the right bar height.
  const viewSettings = getViewSettings(bookKey);
  const barVisible = hoveredBookKey === bookKey;
  const safeAreaMargin = appService?.hasSafeAreaInset ? gridInsets.bottom * 0.33 : 0;
  const forceMobileLayout = isForcedMobileLayout(appService?.isMobile, isIPhoneDuo);
  const usesMobileBar = forceMobileLayout || window.innerWidth < 640 || window.innerHeight < 640;

  const [panelTopOffset, setPanelTopOffset] = useState(0);
  const isVoiceBuild = isVoiceAppLocal();
  useLayoutEffect(() => {
    const cell = document.getElementById(`gridcell-${bookKey}`);
    const footer = barVisible ? cell?.querySelector<HTMLElement>('.footer-bar') : null;
    if (!cell || !footer) {
      setPanelTopOffset(0);
      return;
    }
    const panel = bottomBarTab
      ? footer.querySelector<HTMLElement>(`.footerbar-${bottomBarTab}-mobile`)
      : null;
    const voiceDock = !bottomBarTab
      ? footer.querySelector<HTMLElement>('[data-voice-footer-dock]')
      : null;
    const measure = () => {
      // offsetTop ignores both the footer's slide and the panel's CSS translate.
      // A fixed footer uses viewport coordinates; an absolute footer is relative
      // to its offset parent (the book cell, including when a sidebar is pinned).
      const cellRect = cell.getBoundingClientRect();
      const footerRect = footer.getBoundingClientRect();
      const parent = footer.offsetParent;
      const hasRealOffset = footer.offsetTop > 0 || !!parent;
      const footerTop = hasRealOffset
        ? footer.offsetTop + (parent ? parent.getBoundingClientRect().top + parent.clientTop : 0)
        : footerRect.height > 0 && footerRect.height < cellRect.height
          ? cellRect.bottom - footerRect.height
          : footer.offsetTop;
      const dockHeight = voiceDock?.getBoundingClientRect().height ?? 0;
      const settledTop = panel?.getBoundingClientRect().height
        ? footerTop + footer.clientTop + panel.offsetTop
        : dockHeight > 0
          ? Math.min(
              footerTop,
              voiceDock!.offsetTop < 0 || footerRect.height === 0
                ? cellRect.bottom - dockHeight
                : footerTop + footer.clientTop + voiceDock!.offsetTop,
            )
          : footerTop;
      setPanelTopOffset(Math.max(0, Math.round(cellRect.bottom - settledTop - safeAreaMargin)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(cell);
    observer.observe(footer);
    if (panel) observer.observe(panel);
    if (voiceDock) observer.observe(voiceDock);
    return () => observer.disconnect();
  }, [barVisible, bottomBarTab, bookKey, safeAreaMargin]);

  const paragraphBarOffset =
    paragraphBar?.bookKey === bookKey ? Math.max(0, paragraphBar.height - safeAreaMargin) : 0;
  useEffect(() => {
    const store = useReaderStore.getState?.();
    store?.setTTSAudioTransport?.(bookKey, audioTransport);
    return () => {
      useReaderStore.getState?.()?.setTTSAudioTransport?.(bookKey, false);
    };
  }, [bookKey, audioTransport]);
  const voiceDesktop = isVoiceBuild && !usesMobileBar;
  const bottomOffset = viewSettings
    ? getTTSMiniPlayerBottomOffset(viewSettings, {
        barVisible,
        usesMobileBar,
        panelTopOffset,
        paragraphBarOffset,
        isFixedLayout: bookData?.isFixedLayout,
        voiceDesktop,
      })
    : voiceDesktop
      ? VOICE_DESKTOP_RESTING_OFFSET
      : 16;
  const hideForVoicePopover = isVoiceBuild && barVisible && bottomBarTab !== '';
  const effectiveVisible = visible && !hideForVoicePopover;
  const playerStyle = viewSettings?.ttsPlayerStyle ?? 'full';
  const showVoiceSwitcher = !audioTransport && (showVoicePill ?? isVoiceBuild);
  const voiceDisplay = showVoiceSwitcher
    ? resolveMiniPlayerVoiceDisplay({
        audibleVoice,
        pendingVoice,
        selectedVoice,
        voiceGroups,
        _,
      })
    : null;
  const handleOpenVoices = () => {
    if (onOpenVoices) onOpenVoices();
    else onExpand();
  };

  const { ready, position, total, measuredFraction } = playback;
  const forceHours = total >= 3600;
  const playedPct = ready && total > 0 ? Math.min((position / total) * 100, 100) : 0;
  const bufferedPct = ready ? Math.max(playedPct, Math.min(measuredFraction, 1) * 100) : 0;
  const remainingSec = Math.max(total - position, 0);
  // The full style keeps the 0.11.18 "elapsed · -remaining" string. The minimal
  // style shows the remaining time alone, compactly (#5310): elapsed is the
  // half nobody listens by, and dropping it stops the pair from being chopped
  // off at anything but the smallest UI font size.
  const elapsedLabel = hasTimeline && ready ? formatPlaybackTime(position, forceHours) : '';
  const remainingLabel =
    hasTimeline && ready ? `-${formatPlaybackTime(remainingSec, forceHours)}` : '';
  // Books with no playback timeline fall back to the chapter estimate. The
  // full style has room to say what the number means; the minimal style spends
  // its one slot on the number alone, in the same counting-down form as the
  // timeline case so the two never read as different quantities.
  const chapterLabel =
    chapterRemainingSec !== null
      ? _('{{time}} left in chapter', { time: formatPlaybackTime(chapterRemainingSec) })
      : '';
  const timeLabel = elapsedLabel ? `${elapsedLabel} · ${remainingLabel}` : chapterLabel;
  const compactLabel =
    hasTimeline && ready
      ? `-${formatCompactTime(remainingSec)}`
      : chapterRemainingSec !== null
        ? `-${formatCompactTime(chapterRemainingSec)}`
        : '';
  // A minimal-row transport button starts at its glyph (at least the 32px hit
  // target) and grows back to 4px a side as the row has room, so on a 360dp
  // phone or under a large Android system font (#8118) its side padding goes
  // before the end boxes give up a pixel. They give way only once the row
  // cannot fit even the bare glyphs.
  const transportClass = 'flex shrink-0 grow justify-center rounded-full py-1';
  const transportStyle = { width: Math.max(iconSize26, 32), maxWidth: iconSize26 + 8 };
  // The WebView renders a declared font-size times its text zoom, so declare
  // the time's text smaller by the zoom past the cap. 1 everywhere else.
  const textZoom = getTextZoom();
  const timeTextScale = Math.min(textZoom, TIME_TEXT_ZOOM_CAP) / textZoom;
  const timeTextSize = (rem: number) =>
    timeTextScale < 1 ? { fontSize: `${rem * timeTextScale}rem` } : undefined;
  const isHudProtected =
    isVoiceBuild && (!!hudLockedBookKey || (!!bottomBarTab && !!hoveredBookKey));
  const collapsedBottomOffset =
    paragraphBarOffset > 0
      ? Math.max(usesMobileBar ? 52 : 48, paragraphBarOffset + 8)
      : usesMobileBar
        ? Math.max(viewSettings?.marginBottomPx ?? 52, 52)
        : 48;
  const showCollapsedPill =
    isVoiceBuild && !effectiveVisible && !hideForVoicePopover && !!onRevealMiniPlayer;
  const dockAtEdge =
    showCollapsedPill && !barVisible && !paragraphBarOffset && isVoiceAndroidTablet();
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (effectiveVisible) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && containerRef.current?.contains(active)) {
      active.blur();
    }
  }, [effectiveVisible]);

  return (
    <>
      <div
        ref={containerRef}
        role='status'
        aria-label={`${_('Reading aloud')}: ${book?.title ?? ''}`}
        inert={!effectiveVisible}
        className={clsx(
          // The Paragraph Mode overlay covers the window, sidebar included, and
          // centers its paragraph and bar there (#4474); center the card on the
          // window too, not on the book cell a pinned sidebar pushes aside.
          viewSettings?.paragraphMode?.enabled ? 'fixed' : 'absolute in-data-under-toolbar:z-0',
          'z-40 inset-x-4 sm:inset-x-0 sm:mx-auto sm:w-full',
          isVoiceBuild ? 'sm:max-w-[400px]' : 'sm:max-w-md',
          'transition-[bottom,opacity] duration-300',
          effectiveVisible ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
        )}
        style={{
          bottom: `${bottomOffset}px`,
          // Another book's toolbar shows the navigation buttons over this book too.
          marginBottom:
            hasNavigationButtons && hoveredBookKey && !barVisible
              ? `max(${safeAreaMargin}px, var(--cell-navigation-bar-bottom))`
              : `${safeAreaMargin}px`,
          // iPhone Duo's status-bar strip reports as a large left/right inset
          // (#6307); clear it without losing the card's inset-x-4 margin. Width
          // auto so the card fits between the offsets in a book cell narrower
          // than max-w-md plus the strip (two books side by side). Android's
          // navigation buttons take the same side of a phone in landscape while a
          // toolbar shows them (#9231).
          ...(isIPhoneDuo ||
          (hasNavigationButtons && hoveredBookKey && (gridInsets.left || gridInsets.right))
            ? {
                left: `${16 + gridInsets.left}px`,
                right: `${16 + gridInsets.right}px`,
                width: 'auto',
              }
            : {}),
        }}
        onPointerDownCapture={(e) => {
          if (
            isVoiceBuild &&
            effectiveVisible &&
            !(e.target as Element | null)?.closest?.('[data-testid="tts-mini-collapse-btn"]')
          ) {
            onInteraction?.();
          }
        }}
        onMouseEnter={() => !appService?.isMobile && !isHudProtected && setHoveredBookKey('')}
        // Pointer events, not mouse events, for the auto-hide hold: a touch tap's
        // compatibility mouseenter has no mouseleave after it, while a touch
        // pointer leaves when the finger lifts.
        onPointerEnter={() => !appService?.isMobile && onPointerHoverChange?.(true)}
        onPointerLeave={() => !appService?.isMobile && onPointerHoverChange?.(false)}
        onTouchStart={() => !appService?.isMobile && !isHudProtected && setHoveredBookKey('')}
      >
        <div
          className={clsx(
            'eink-bordered relative overflow-hidden rounded-2xl',
            isVoiceBuild
              ? 'not-eink:bg-base-100/95 not-eink:backdrop-blur-md not-eink:border-base-content/10 not-eink:border shadow-xl'
              : 'not-eink:bg-base-300 shadow-lg',
          )}
        >
          {hasTimeline && (
            // E-ink has no legible grey tints: delineate the track with a crisp
            // 1px hairline, drop the buffer fill, and paint progress solid.
            <div
              aria-hidden='true'
              className={clsx(
                'audio-track not-eink:bg-neutral-content/15 absolute inset-x-0 bottom-0 h-[3px]',
                'eink:bg-base-100 eink:border-base-content eink:border-t eink:h-[5px]',
              )}
            >
              <div
                className='audio-buffered-part bg-base-content/35 eink:hidden absolute inset-y-0 left-0'
                style={{ width: `${bufferedPct}%` }}
              />
              <div
                className='audio-played-part not-eink:bg-primary eink:bg-base-content absolute inset-y-0 left-0'
                style={{ width: `${playedPct}%` }}
              />
            </div>
          )}
          {playerStyle === 'full' ? (
            <div
              className={clsx(
                'text-base-content flex items-center gap-1 px-2',
                showVoiceSwitcher ? 'min-h-14 py-1.5' : 'h-14',
              )}
            >
              {showVoiceSwitcher && voiceDisplay ? (
                <div className='flex min-w-0 flex-1 items-center gap-2'>
                  <button
                    type='button'
                    tabIndex={-1}
                    aria-hidden='true'
                    onClick={onExpand}
                    className='shrink-0 cursor-pointer rounded-lg p-0'
                  >
                    <BookCoverImage
                      book={book}
                      className='h-10 w-10 shrink-0 rounded-lg object-cover'
                    >
                      <div className='eink-bordered bg-base-200 text-base-content/40 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg'>
                        <MdMenuBook size={iconSize20} />
                      </div>
                    </BookCoverImage>
                  </button>
                  <div className='flex min-w-0 flex-1 flex-col items-start gap-0.5'>
                    <div
                      role='button'
                      tabIndex={0}
                      onClick={onExpand}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') onExpand();
                      }}
                      aria-label={_('Open Read Aloud player')}
                      className='flex w-full min-w-0 cursor-pointer flex-col text-start'
                    >
                      <span className='truncate text-sm leading-tight'>{book?.title ?? ''}</span>
                      {(sectionLabel || timeLabel) && (
                        <span className='text-base-content/70 truncate text-xs leading-tight tabular-nums'>
                          {[sectionLabel, timeLabel].filter(Boolean).join(' · ')}
                        </span>
                      )}
                    </div>
                    <button
                      type='button'
                      data-testid='tts-mini-voice-pill'
                      data-voice-state={voiceDisplay.status}
                      aria-label={voiceDisplay.ariaLabel}
                      aria-busy={voiceDisplay.status === 'switching'}
                      title={voiceDisplay.title}
                      onClick={handleOpenVoices}
                      className={clsx(
                        'not-eink:bg-base-200/80 eink-bordered text-base-content/85 hover:text-base-content hover:bg-base-200',
                        'inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium leading-none transition-colors',
                        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
                      )}
                    >
                      {voiceDisplay.status === 'switching' ? (
                        <PiSpinner
                          data-testid='tts-mini-voice-spinner'
                          className='h-3 w-3 shrink-0 animate-spin'
                          aria-hidden='true'
                        />
                      ) : (
                        <RiVoiceAiFill className='h-3 w-3 shrink-0 opacity-75' aria-hidden='true' />
                      )}
                      <span className='min-w-0 truncate'>{voiceDisplay.label}</span>
                      <MdKeyboardArrowDown
                        className='h-3.5 w-3.5 shrink-0 opacity-60'
                        aria-hidden='true'
                      />
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  role='button'
                  tabIndex={0}
                  onClick={onExpand}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') onExpand();
                  }}
                  aria-label={_('Open Read Aloud player')}
                  className='flex min-w-0 flex-1 cursor-pointer items-center gap-2'
                >
                  <BookCoverImage
                    book={book}
                    className='h-10 w-10 shrink-0 rounded-lg object-cover'
                  >
                    <div className='eink-bordered bg-base-200 text-base-content/40 flex h-10 w-10 shrink-0 items-center justify-center rounded-lg'>
                      <MdMenuBook size={iconSize20} />
                    </div>
                  </BookCoverImage>
                  <div className='flex min-w-0 flex-col'>
                    <span className='truncate text-sm'>{book?.title ?? ''}</span>
                    {(sectionLabel || timeLabel) && (
                      <span className='text-base-content/70 truncate text-xs tabular-nums'>
                        {[sectionLabel, timeLabel].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </div>
                </div>
              )}
              {timerLabel && (
                <span className='shrink-0 text-xs tabular-nums opacity-70'>{timerLabel}</span>
              )}
              <div dir='ltr' className='flex shrink-0 items-center gap-1'>
                <button
                  type='button'
                  className='shrink-0 rounded-full p-1'
                  aria-label={audioTransport ? _('Back 15 Seconds') : _('Previous Sentence')}
                  onClick={() => onBackward(true)}
                >
                  {audioTransport ? (
                    <RiReplay15Line size={iconSize26} />
                  ) : (
                    <MdSkipPrevious size={iconSize28} />
                  )}
                </button>
                <button
                  type='button'
                  className='relative shrink-0 rounded-full p-0.5'
                  aria-label={isPlaying ? _('Pause') : _('Play')}
                  aria-busy={buffering}
                  onClick={onTogglePlay}
                >
                  {isPlaying ? (
                    <MdPauseCircleFilled size={iconSize40} />
                  ) : (
                    <MdPlayCircleFilled size={iconSize40} />
                  )}
                  {/* Hugging the filled glyph: the drawn circle only fills about
                    five sixths of the icon box, so the ring tracks the box
                    rather than standing off from it. */}
                  {buffering && <BufferingRing size={iconSize40 - 2} isEink={isEink} />}
                </button>
                <button
                  type='button'
                  className='shrink-0 rounded-full p-1'
                  aria-label={audioTransport ? _('Forward 30 Seconds') : _('Next Sentence')}
                  onClick={() => onForward(true)}
                >
                  {audioTransport ? (
                    <RiForward30Line size={iconSize26} />
                  ) : (
                    <MdSkipNext size={iconSize28} />
                  )}
                </button>
                <button
                  type='button'
                  className='shrink-0 rounded-full p-1'
                  aria-label={_('Stop reading aloud')}
                  onClick={onStop}
                >
                  <MdClose size={iconSize20} />
                </button>
              </div>
            </div>
          ) : (
            // A symmetric transport (#5636): one between-spread row whose item
            // widths mirror about the middle -- a fixed box at each end, two skip
            // glyphs each side -- so the equal gaps land the play glyph on the
            // card's exact midpoint, where it doubles as a halfway mark against
            // the progress line on the bottom edge, and the remaining time sits
            // on the far right where it hangs over the un-played part of that
            // line. The spreading is also what keeps "<<" and "<" from being
            // mistaken for each other on a phone (#5310). The row is dir=ltr
            // because the progress line it annotates fills physically
            // left-to-right.
            // In Voice builds, a slim top voice-pill bar (h-7) stacks cleanly
            // above this untouched 56px transport row so play stays dead center.
            <>
              {showVoiceSwitcher && voiceDisplay && (
                <div
                  data-testid='tts-mini-voice-bar'
                  className='border-base-content/10 flex h-7 w-full min-w-0 items-center justify-between gap-1.5 border-b px-2.5'
                >
                  <button
                    type='button'
                    data-testid='tts-mini-voice-pill'
                    data-voice-state={voiceDisplay.status}
                    aria-label={voiceDisplay.ariaLabel}
                    aria-busy={voiceDisplay.status === 'switching'}
                    title={voiceDisplay.title}
                    onClick={handleOpenVoices}
                    className={clsx(
                      'eink-bordered text-base-content/85 hover:text-base-content hover:bg-base-200/70',
                      'flex h-5 max-w-full min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors',
                      'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
                    )}
                  >
                    {voiceDisplay.status === 'switching' ? (
                      <PiSpinner
                        data-testid='tts-mini-voice-spinner'
                        className='h-3.5 w-3.5 shrink-0 animate-spin'
                        aria-hidden='true'
                      />
                    ) : (
                      <RiVoiceAiFill
                        className='h-3.5 w-3.5 shrink-0 opacity-75'
                        aria-hidden='true'
                      />
                    )}
                    <span className='min-w-0 truncate'>{voiceDisplay.label}</span>
                    <MdKeyboardArrowDown
                      className='h-4 w-4 shrink-0 opacity-60'
                      aria-hidden='true'
                    />
                  </button>
                  <button
                    type='button'
                    data-testid='tts-mini-speed-pill'
                    aria-label={_('Speed')}
                    title={_('Voice Control Dashboard')}
                    onClick={onExpand}
                    className='eink-bordered text-base-content/80 hover:text-base-content hover:bg-base-200/70 flex h-5 shrink-0 items-center rounded-full px-2 text-xs font-semibold tabular-nums transition-colors'
                  >
                    {formatRate(viewSettings?.ttsRate ?? 1.0)}
                  </button>
                  <button
                    type='button'
                    data-testid='tts-mini-stop-btn'
                    aria-label={_('Stop reading aloud')}
                    title={_('Stop reading aloud')}
                    onClick={onStop}
                    className='text-base-content/70 hover:text-base-content hover:bg-base-200/70 flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors'
                  >
                    <MdClose className='h-3.5 w-3.5' aria-hidden='true' />
                  </button>
                  {onCollapse && (
                    <button
                      type='button'
                      data-testid='tts-mini-collapse-btn'
                      aria-label={_('Collapse Read Aloud bar')}
                      title={_('Collapse Read Aloud bar')}
                      onClick={onCollapse}
                      className='text-base-content/70 hover:text-base-content hover:bg-base-200/70 flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors'
                    >
                      <MdKeyboardArrowDown className='h-4 w-4' aria-hidden='true' />
                    </button>
                  )}
                </div>
              )}
              <div
                dir='ltr'
                className={clsx(
                  'text-base-content flex h-14 items-center justify-between px-3',
                  showVoiceSwitcher && 'py-1.5',
                )}
              >
                {/* In Readest Voice builds (showVoiceSwitcher), keep the far-left
                slot dedicated to opening the Voice Control Dashboard so users
                never accidentally create yellow book notes when reaching for
                speed/voice controls. Standard Readest preserves #8498 Highlight. */}
                {onHighlight && !showVoiceSwitcher ? (
                  <button
                    type='button'
                    aria-label={_('Highlight')}
                    onClick={onHighlight}
                    className='text-base-content/70 flex w-14 shrink justify-center rounded-full p-1'
                  >
                    <PiPencilSimpleLine size={iconSize26} />
                  </button>
                ) : (
                  <button
                    type='button'
                    aria-label={_('Playback settings')}
                    onClick={onExpand}
                    className='text-base-content/70 flex w-14 shrink justify-center rounded-full p-1'
                  >
                    <SpeedSettingsIcon
                      size={iconSize26}
                      zoom={textZoom}
                      label={formatRate(viewSettings?.ttsRate ?? 1.0)}
                    />
                  </button>
                )}
                <button
                  type='button'
                  className={transportClass}
                  style={transportStyle}
                  aria-label={
                    skipInterval
                      ? _('Back {{count}} Seconds', { count: skipInterval })
                      : audioTransport
                        ? _('Previous Chapter')
                        : stepsByPage
                          ? _('Previous Page')
                          : _('Previous Paragraph')
                  }
                  onClick={() => (skipInterval ? onSeekRelative(-skipInterval) : onBackward(false))}
                >
                  {audioTransport ? (
                    <MdSkipPrevious size={iconSize26} />
                  ) : skipInterval ? (
                    <span className='block max-w-10 truncate font-semibold tabular-nums'>
                      −{skipInterval}
                    </span>
                  ) : (
                    <MdKeyboardDoubleArrowLeft size={iconSize26} />
                  )}
                </button>
                <button
                  type='button'
                  className={transportClass}
                  style={transportStyle}
                  aria-label={audioTransport ? _('Back 15 Seconds') : _('Previous Sentence')}
                  onClick={() => onBackward(true)}
                >
                  {audioTransport ? (
                    <RiReplay15Line size={iconSize26} />
                  ) : (
                    <MdKeyboardArrowLeft size={iconSize26} />
                  )}
                </button>
                <button
                  type='button'
                  className={clsx(transportClass, 'relative')}
                  style={transportStyle}
                  aria-label={isPlaying ? _('Pause') : _('Play')}
                  aria-busy={buffering}
                  onClick={onTogglePlay}
                >
                  {/* Same canvas size for both glyphs, or the row shifts on toggle. */}
                  {isPlaying ? (
                    <MdOutlinePause size={iconSize26} />
                  ) : (
                    <MdPlayArrow size={iconSize26} />
                  )}
                  {buffering && <BufferingRing size={iconSize26 + 8} isEink={isEink} />}
                </button>
                <button
                  type='button'
                  className={transportClass}
                  style={transportStyle}
                  aria-label={audioTransport ? _('Forward 30 Seconds') : _('Next Sentence')}
                  onClick={() => onForward(true)}
                >
                  {audioTransport ? (
                    <RiForward30Line size={iconSize26} />
                  ) : (
                    <MdKeyboardArrowRight size={iconSize26} />
                  )}
                </button>
                {/* No stop button on purpose (#5310): five transport glyphs already
                crowd a phone, and an accidental hit on a sixth ends the
                session. Stopping lives on the same toolbar TTS button that
                started it. */}
                <button
                  type='button'
                  className={transportClass}
                  style={transportStyle}
                  aria-label={
                    skipInterval
                      ? _('Forward {{count}} Seconds', { count: skipInterval })
                      : audioTransport
                        ? _('Next Chapter')
                        : stepsByPage
                          ? _('Next Page')
                          : _('Next Paragraph')
                  }
                  onClick={() => (skipInterval ? onSeekRelative(skipInterval) : onForward(false))}
                >
                  {audioTransport ? (
                    <MdSkipNext size={iconSize26} />
                  ) : skipInterval ? (
                    <span className='block max-w-10 truncate font-semibold tabular-nums'>
                      +{skipInterval}
                    </span>
                  ) : (
                    <MdKeyboardDoubleArrowRight size={iconSize26} />
                  )}
                </button>
                <div
                  role='button'
                  tabIndex={0}
                  onClick={onExpand}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') onExpand();
                  }}
                  aria-label={_('Open Read Aloud player')}
                  className='flex min-w-14 shrink cursor-pointer flex-col items-center justify-center gap-0.5'
                >
                  {/* The settings glyph's 3.5rem box as a floor, sized to the label
                  above it. The floor holds every label at the default font, so
                  the mirrored pair keeps the play glyph centered; an Android
                  system font scale grows the text but not rem or px (#7972),
                  and a fixed box then cut the time to "-3…" (#8118). A label
                  that fits is worth the play glyph sitting off the midpoint.
                  Default shrink is the last resort on a card too narrow for
                  the row even with the transport down to its glyphs: the box
                  gives way to its floor and the label truncates, rather than
                  being cut off at the card's edge. */}
                  {/* The one way into the sheet once Highlight took the settings
                  glyph, so it never sits blank: a chevron until there is a
                  time to show (#8498). */}
                  {!compactLabel && onHighlight && (
                    <MdKeyboardArrowUp
                      className='text-base-content/70 shrink-0'
                      size={iconSize20}
                      aria-hidden='true'
                    />
                  )}
                  {compactLabel && (
                    // max-w-full is load-bearing: a nowrap span is a flex item in a
                    // column, and without it the cross size resolves to the text's
                    // width and spills over the transport instead of truncating.
                    <span
                      className='text-base-content max-w-full truncate text-sm font-medium tabular-nums'
                      style={timeTextSize(0.875)}
                    >
                      {compactLabel}
                    </span>
                  )}
                  {timerLabel && (
                    // An armed sleep timer stacks on its own line, w-0 so it never
                    // sizes the box (a "149:59" timer is wider than the floor):
                    // only the time may move the glyphs. justify-center overflows
                    // it evenly both sides; the icon's shrink-0 keeps it from
                    // collapsing into the zero width.
                    <span
                      className='text-base-content/60 flex w-0 shrink-0 items-center justify-center gap-0.5 text-xs tabular-nums'
                      style={timeTextSize(0.75)}
                    >
                      <MdAlarm className='shrink-0' size={iconSize14} aria-hidden='true' />
                      {timerLabel}
                    </span>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
      {showCollapsedPill && (
        <button
          type='button'
          data-testid='tts-mini-collapsed-pill'
          data-playing={String(isPlaying)}
          aria-label={_('Show Read Aloud controls')}
          aria-busy={buffering}
          title={
            voiceDisplay?.label
              ? `${_('Show Read Aloud controls')} · ${voiceDisplay.label}`
              : _('Show Read Aloud controls')
          }
          onClick={onRevealMiniPlayer}
          className={clsx(
            viewSettings?.paragraphMode?.enabled ? 'fixed' : 'absolute in-data-under-toolbar:z-0',
            'z-40 flex items-center focus-visible:ring-primary/40 focus-visible:outline-hidden focus-visible:ring-2',
            dockAtEdge
              ? 'justify-end'
              : 'right-4 sm:right-6 h-10 w-10 justify-center rounded-full eink-bordered not-eink:bg-base-100/90 not-eink:backdrop-blur-md not-eink:border-base-content/15 not-eink:border shadow-lg transition-all hover:scale-105 active:scale-95',
          )}
          style={{
            ...(dockAtEdge && { width: 44, height: 44, backgroundColor: 'transparent' }),
            bottom: dockAtEdge ? 12 + gridInsets.bottom : collapsedBottomOffset,
            marginBottom: dockAtEdge
              ? `max(0px, ${ANDROID_BOTTOM_INSET} - ${gridInsets.bottom}px)`
              : hasNavigationButtons && hoveredBookKey && !barVisible
                ? `max(${safeAreaMargin}px, var(--cell-navigation-bar-bottom))`
                : `${safeAreaMargin}px`,
            right: dockAtEdge
              ? gridInsets.right
              : gridInsets.right > 0
                ? 16 + gridInsets.right
                : undefined,
          }}
        >
          {dockAtEdge ? (
            // A two-column page can leave only a quarter of the gutter at the
            // outer edge. Keep the touch target clear and paint just the grip.
            <span
              aria-hidden='true'
              className={clsx(
                'h-8 rounded-l-full',
                isPlaying ? 'bg-primary' : 'bg-base-content/65',
                buffering && 'not-eink:animate-pulse',
              )}
              style={{
                width: Math.max(2, Math.min(4, (viewSettings?.compactMarginRightPx ?? 18) / 4)),
              }}
            />
          ) : (
            <>
              {buffering ? (
                <PiSpinner className='text-primary h-5 w-5 animate-spin' aria-hidden='true' />
              ) : (
                <RiVoiceAiFill
                  className={clsx('h-5 w-5', isPlaying ? 'text-primary' : 'text-base-content/65')}
                  aria-hidden='true'
                />
              )}
              {isPlaying && !buffering && (
                <span
                  aria-hidden='true'
                  className='bg-primary not-eink:animate-pulse absolute right-1.5 top-1.5 h-2 w-2 rounded-full'
                />
              )}
            </>
          )}
        </button>
      )}
    </>
  );
};

export default TTSMiniPlayer;
