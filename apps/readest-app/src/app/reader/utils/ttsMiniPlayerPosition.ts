import type { ViewSettings } from '@/types/book';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { footerAtBottom } from './footerBand';

// Card height of the standard single-row TTS mini player (h-14). See
// getTTSMiniPlayerClearance for when the reader text reserves a band.
export const TTS_MINI_PLAYER_HEIGHT = 56;

// Slim top voice-pill bar (h-7) stacked above the 56px transport row in Voice
// builds' two-tier minimal mini player.
export const TTS_MINI_PLAYER_VOICE_BAR_HEIGHT = 28;

// 64px mobile nav bar / 52px desktop footer bar, plus an 8px gap.
const ABOVE_MOBILE_BAR = 72;
const ABOVE_DESKTOP_BAR = 60;
const PANEL_GAP = 8;
const BASE_OFFSET = 16;
export const VOICE_DESKTOP_RESTING_OFFSET = 10;

export const getTTSMiniPlayerHeight = (
  viewSettings?: Pick<ViewSettings, 'ttsPlayerStyle'>,
  { voiceBar = isVoiceAppLocal() }: { voiceBar?: boolean } = {},
): number => {
  if (viewSettings?.ttsPlayerStyle === 'minimal' && voiceBar) {
    return TTS_MINI_PLAYER_HEIGHT + TTS_MINI_PLAYER_VOICE_BAR_HEIGHT;
  }
  return TTS_MINI_PLAYER_HEIGHT;
};

/**
 * Bottom offset (px) of the TTS mini player, excluding the safe-area inset
 * (applied separately as margin-bottom). The card stacks above whatever
 * occupies the bottom edge:
 *   - the bottom bar while it is shown (hoveredBookKey === bookKey), or the
 *     expanded action panel above it (panelTopOffset: measured distance from
 *     the bottom edge to the open panel's top, safe-area margin excluded)
 *   - the Paragraph Mode bar while it shows (paragraphBarOffset: measured
 *     distance from the bottom edge to the bar's top, safe-area margin
 *     excluded)
 *   - on Voice desktop, rests at 10px in the open bottom center between corner
 *     progress readouts
 *   - the footer info band / floating pills once the bar is dismissed
 *   - otherwise a 16px resting offset above the bottom edge
 *
 * Under the 'minimal' card the footer info always shows: the card's clearance
 * keeps the pages of a scrolled fixed-layout book off it (see ProgressBar).
 */
export const getTTSMiniPlayerBottomOffset = (
  viewSettings: ViewSettings,
  {
    barVisible = false,
    usesMobileBar = false,
    panelTopOffset = 0,
    paragraphBarOffset = 0,
    isFixedLayout = false,
    voiceDesktop = false,
  } = {},
): number => {
  if (paragraphBarOffset > 0) {
    return Math.max(BASE_OFFSET, paragraphBarOffset + PANEL_GAP);
  }
  if (barVisible) {
    const aboveBar = usesMobileBar ? ABOVE_MOBILE_BAR : ABOVE_DESKTOP_BAR;
    return Math.max(aboveBar, panelTopOffset + PANEL_GAP);
  }
  if (voiceDesktop && !usesMobileBar) {
    return VOICE_DESKTOP_RESTING_OFFSET;
  }
  return footerAtBottom(viewSettings, isFixedLayout && viewSettings.ttsPlayerStyle !== 'minimal')
    ? Math.max(viewSettings.marginBottomPx, BASE_OFFSET)
    : BASE_OFFSET;
};

/**
 * Band of book text (px) kept clear for the mini player while a TTS session is
 * active, measured at the card's resting position (bottom bar dismissed).
 * FoliateViewer consumes it via applyMarginAndGap.
 *
 * Only the 'minimal' card earns one. The 'full' card follows the toolbar and
 * auto-hides with it (#5310), so a permanent reservation would cost a line of
 * text for a card that is off screen most of the session; it overlaps the text
 * during its brief visible window instead, exactly as the toolbars do.
 */
export const getTTSMiniPlayerClearance = (
  viewSettings: ViewSettings,
  safeAreaBottom: number,
  options?: { voiceBar?: boolean; paragraphBarOffset?: number; isFixedLayout?: boolean },
): number => {
  if (viewSettings.ttsPlayerStyle !== 'minimal') return 0;
  return (
    getTTSMiniPlayerBottomOffset(viewSettings, {
      paragraphBarOffset: options?.paragraphBarOffset ?? 0,
      isFixedLayout: options?.isFixedLayout,
    }) +
    getTTSMiniPlayerHeight(viewSettings, { voiceBar: options?.voiceBar }) +
    safeAreaBottom
  );
};

/**
 * Page-layout clearance (px) reserved in FoliateViewer.applyMarginAndGap().
 * In Readest Voice builds, TTS UI runs strictly as a zero-reflow overlay so
 * toggling playback or switching styles never alters page margins or reflows
 * text; overlay callers still use getTTSMiniPlayerClearance for collision math.
 */
export const getTTSPageReservationClearance = (
  viewSettings: ViewSettings,
  safeAreaBottom: number,
  options?: {
    voiceBar?: boolean;
    paragraphBarOffset?: number;
    isFixedLayout?: boolean;
    overlayOnly?: boolean;
  },
): number => {
  const overlayOnly = options?.overlayOnly ?? isVoiceAppLocal();
  if (overlayOnly) return 0;
  return getTTSMiniPlayerClearance(viewSettings, safeAreaBottom, options);
};
