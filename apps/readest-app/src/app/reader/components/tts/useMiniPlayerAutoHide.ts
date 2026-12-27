import { useEffect, useRef, useState } from 'react';
import type { TTSPlayerStyle } from '@/services/tts/types';
import { useReaderStore } from '@/store/readerStore';
import { isVoiceAppLocal } from '@/utils/voiceApp';

// How long the full card lingers after the toolbar goes away.
const LINGER_MS = 5000;
// Voice builds auto-hide both styles cleanly after a shorter 4s idle window.
export const VOICE_LINGER_MS = 4000;
// How long a stall must last before it brings a hidden card back.
const BUFFERING_SHOW_DELAY_MS = 500;

export interface MiniPlayerAutoHideOptions {
  autoHideMinimal?: boolean;
  lingerMs?: number;
  interactionNonce?: number;
  manuallyCollapsed?: boolean;
}

/**
 * Whether the TTS mini player should be on screen (#5310).
 *
 * The 'minimal' card is the eyes-off transport: in upstream builds it stays up
 * for the whole session, while in Readest Voice builds both styles auto-hide
 * after idle into a compact corner launcher pill so body text stays unobstructed.
 * Wait durations linger after chrome clears or user interaction finishes.
 *
 * `mounted` is whether the card is on screen at all, and it is what arms the
 * countdown -- the caller lives as long as the reader does, so keying off its
 * own mount would burn the linger at book-open and leave a session started without
 * the toolbar (a headset or lock-screen button) with an invisible card. It also
 * resets while the full player sheet has replaced the card, so closing the
 * sheet hands back a visible one.
 *
 * With that, one branch covers both the session start and every later toolbar
 * dismissal: no toolbar up means arm a fresh countdown on the card the
 * toolbar (or the mount) already showed. Re-running on hoveredBookKey also
 * cancels a countdown in flight when the toolbar returns, so a stale remainder
 * can never hide a card just summoned.
 *
 * While `buffering` (nothing audible yet: a cold GPU worker can take far longer
 * than the linger) the countdown pauses, so a card on screen keeps its spinning
 * play button, and it starts again once audio does. A hidden card comes back
 * only when the stall outlasts BUFFERING_SHOW_DELAY_MS: the next paragraph
 * usually loads in less, and popping the card up for that is just noise.
 *
 * `pointerInside` covers the case where the pointer has moved onto the card to
 * use its transport buttons: entering the card clears `hoveredBookKey`, which
 * would otherwise arm the very countdown that hides it mid-interaction. A
 * pointer inside holds the card up and cancels any countdown in flight; the
 * linger starts fresh once it leaves.
 *
 * In Paragraph Mode the reader toolbar never shows over the overlay; the
 * paragraph bar is the chrome there, so it summons the card the same way.
 */
export const useMiniPlayerAutoHide = (
  bookKey: string,
  playerStyle: TTSPlayerStyle,
  mounted: boolean,
  buffering = false,
  pointerInside = false,
  options?: MiniPlayerAutoHideOptions,
) => {
  const hoveredBookKey = useReaderStore((s) => s.hoveredBookKey);
  const paragraphBar = useReaderStore((s) => s.paragraphBar);
  const [visible, setVisible] = useState(true);

  const autoHideMinimal = options?.autoHideMinimal ?? isVoiceAppLocal();
  const lingerMs = options?.lingerMs ?? (autoHideMinimal ? VOICE_LINGER_MS : LINGER_MS);
  const interactionNonce = options?.interactionNonce ?? 0;
  const manuallyCollapsed = options?.manuallyCollapsed ?? false;
  const prevInteractionRef = useRef(interactionNonce);
  const prevCollapsedRef = useRef(manuallyCollapsed);

  useEffect(() => {
    const interactionBumped = prevInteractionRef.current !== interactionNonce;
    const uncollapsed = prevCollapsedRef.current && !manuallyCollapsed;
    prevInteractionRef.current = interactionNonce;
    prevCollapsedRef.current = manuallyCollapsed;

    const chromeShown = hoveredBookKey === bookKey || paragraphBar?.bookKey === bookKey;
    if (!mounted) {
      setVisible(true);
      return;
    }
    if (manuallyCollapsed) {
      setVisible(false);
      return;
    }
    if (chromeShown || (!autoHideMinimal && playerStyle === 'minimal') || pointerInside) {
      setVisible(true);
      return;
    }
    if (interactionBumped || uncollapsed) {
      setVisible(true);
      if (buffering) return;
      const timeout = setTimeout(() => setVisible(false), lingerMs);
      return () => clearTimeout(timeout);
    }
    if (buffering) {
      const timeout = setTimeout(() => setVisible(true), BUFFERING_SHOW_DELAY_MS);
      return () => clearTimeout(timeout);
    }
    const timeout = setTimeout(() => setVisible(false), lingerMs);
    return () => clearTimeout(timeout);
  }, [
    mounted,
    playerStyle,
    hoveredBookKey,
    paragraphBar,
    bookKey,
    buffering,
    pointerInside,
    autoHideMinimal,
    lingerMs,
    interactionNonce,
    manuallyCollapsed,
  ]);

  return visible;
};
