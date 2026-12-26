// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';

import {
  TTS_MINI_PLAYER_HEIGHT,
  TTS_MINI_PLAYER_VOICE_BAR_HEIGHT,
  VOICE_DESKTOP_RESTING_OFFSET,
  getTTSMiniPlayerBottomOffset,
  getTTSMiniPlayerClearance,
  getTTSMiniPlayerHeight,
  getTTSPageReservationClearance,
} from '@/app/reader/utils/ttsMiniPlayerPosition';
import { DEFAULT_BOOK_LAYOUT, DEFAULT_VIEW_CONFIG } from '@/services/constants';
import type { ViewSettings } from '@/types/book';

// The TTS mini player stays visible for the whole session and stacks above
// whatever occupies the bottom edge (offsets exclude the safe-area inset,
// which the component applies separately as margin-bottom):
//   - bottom bar shown (hoveredBookKey === bookKey): above the bar
//     (64px mobile nav bar / 52px desktop bar, + 8px gap)
//   - bottom bar dismissed: above the footer info band (marginBottomPx)
//   - no footer info at the bottom: 16px above the bottom edge
const settings = (overrides: Partial<ViewSettings>): ViewSettings =>
  ({ ...DEFAULT_VIEW_CONFIG, ...DEFAULT_BOOK_LAYOUT, ...overrides }) as ViewSettings;

describe('getTTSMiniPlayerBottomOffset', () => {
  it('sits above the mobile bottom bar while it is shown', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({}), { barVisible: true, usesMobileBar: true }),
    ).toBe(72);
  });

  it('sits above the desktop footer bar while it is shown', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({}), { barVisible: true, usesMobileBar: false }),
    ).toBe(60);
  });

  it('rides above the Paragraph Mode bar while it shows, with an 8px gap', () => {
    expect(getTTSMiniPlayerBottomOffset(settings({}), { paragraphBarOffset: 80 })).toBe(88);
  });

  it('rides above an expanded action panel with an 8px gap', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({}), {
        barVisible: true,
        usesMobileBar: true,
        panelTopOffset: 200,
      }),
    ).toBe(208);
  });

  it('never drops below the bar offset for a tiny panel measurement', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({}), {
        barVisible: true,
        usesMobileBar: true,
        panelTopOffset: 20,
      }),
    ).toBe(72);
  });

  it('ignores the panel offset once the bar is dismissed', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({}), { barVisible: false, panelTopOffset: 200 }),
    ).toBe(DEFAULT_BOOK_LAYOUT.marginBottomPx);
  });

  it('sits above the footer band once the bar is dismissed (default settings)', () => {
    expect(getTTSMiniPlayerBottomOffset(settings({}), { barVisible: false })).toBe(
      DEFAULT_BOOK_LAYOUT.marginBottomPx,
    );
  });

  it('sits above the floating footer pills in scrolled mode', () => {
    expect(getTTSMiniPlayerBottomOffset(settings({ scrolled: true }), { barVisible: false })).toBe(
      DEFAULT_BOOK_LAYOUT.marginBottomPx,
    );
  });

  it('keeps no room for the footer a scrolled PDF hides', () => {
    const offset = (overrides: Partial<ViewSettings>) =>
      getTTSMiniPlayerBottomOffset(settings(overrides), { isFixedLayout: true });
    expect(offset({ scrolled: true })).toBe(16);
    // Shown: in a band of its own, or where the page fits the screen.
    expect(offset({ scrolled: true, solidScrolledFooter: true })).toBe(44);
    expect(offset({ scrolled: true, ttsPlayerStyle: 'minimal' })).toBe(44);
    expect(offset({ scrolled: true, scrolledDirection: 'horizontal' })).toBe(44);
    expect(offset({ scrolled: false })).toBe(44);
  });

  it('falls back to 16px when Show Footer is off', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({ showFooter: false }), { barVisible: false }),
    ).toBe(16);
  });

  it('falls back to 16px when no footer widget renders at the bottom', () => {
    expect(
      getTTSMiniPlayerBottomOffset(
        settings({
          showRemainingTime: false,
          showRemainingPages: false,
          showProgressInfo: false,
          showCurrentTime: false,
          showCurrentBatteryStatus: false,
        }),
        { barVisible: false },
      ),
    ).toBe(16);
  });

  it('keeps the footer offset for the sticky progress bar even without widgets', () => {
    expect(
      getTTSMiniPlayerBottomOffset(
        settings({
          showStickyProgressBar: true,
          showRemainingTime: false,
          showRemainingPages: false,
          showProgressInfo: false,
          showCurrentTime: false,
          showCurrentBatteryStatus: false,
        }),
        { barVisible: false },
      ),
    ).toBe(DEFAULT_BOOK_LAYOUT.marginBottomPx);
  });

  it('falls back to 16px in vertical writing mode (footer is a side column)', () => {
    expect(getTTSMiniPlayerBottomOffset(settings({ vertical: true }), { barVisible: false })).toBe(
      16,
    );
  });

  it('never drops below 16px even with a tiny bottom margin', () => {
    expect(
      getTTSMiniPlayerBottomOffset(settings({ marginBottomPx: 8 }), { barVisible: false }),
    ).toBe(16);
  });

  it('seats resting Voice desktop player at 10px while preserving barVisible, paragraph mode, mobile, and non-Voice offsets', () => {
    expect(VOICE_DESKTOP_RESTING_OFFSET).toBe(10);
    // Resting Voice desktop sits cleanly at 10px even with 52px bottom margin
    expect(
      getTTSMiniPlayerBottomOffset(settings({ marginBottomPx: 52 }), {
        barVisible: false,
        usesMobileBar: false,
        voiceDesktop: true,
      }),
    ).toBe(10);
    // Active desktop dock still lifts the mini player above it
    expect(
      getTTSMiniPlayerBottomOffset(settings({ marginBottomPx: 52 }), {
        barVisible: true,
        usesMobileBar: false,
        voiceDesktop: true,
      }),
    ).toBe(60);
    // Paragraph mode still elevates above the paragraph bar
    expect(
      getTTSMiniPlayerBottomOffset(settings({ marginBottomPx: 52 }), {
        paragraphBarOffset: 80,
        usesMobileBar: false,
        voiceDesktop: true,
      }),
    ).toBe(88);
    // Mobile Voice still clears the footer margin
    expect(
      getTTSMiniPlayerBottomOffset(settings({ marginBottomPx: 52 }), {
        barVisible: false,
        usesMobileBar: true,
        voiceDesktop: true,
      }),
    ).toBe(52);
    // Non-Voice desktop preserves marginBottomPx
    expect(
      getTTSMiniPlayerBottomOffset(settings({ marginBottomPx: 52 }), {
        barVisible: false,
        usesMobileBar: false,
        voiceDesktop: false,
      }),
    ).toBe(52);
  });
});

// Clearance is the band of book text the player is allowed to cover. Only the
// persistent 'minimal' card earns one: the 'full' card is tied to the toolbar
// and auto-hides with it (#5310), so reserving a band for it would permanently
// steal a line of text for a card that is usually not on screen.
describe('getTTSMiniPlayerClearance', () => {
  it('reserves offset + card height + safe area for the minimal player', () => {
    expect(getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal' }), 12)).toBe(
      DEFAULT_BOOK_LAYOUT.marginBottomPx + TTS_MINI_PLAYER_HEIGHT + 12,
    );
  });

  it('reserves nothing for the full player', () => {
    expect(getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'full' }), 12)).toBe(0);
  });

  it('treats an unset player style as full, matching the setting default', () => {
    expect(getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: undefined }), 12)).toBe(0);
  });

  it('tracks the resting offset when the footer band is off', () => {
    expect(
      getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal', showFooter: false }), 0),
    ).toBe(16 + TTS_MINI_PLAYER_HEIGHT);
  });
});

describe('Voice build two-tier minimal height and clearance', () => {
  const prevVoiceFlag = process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];

  afterEach(() => {
    if (prevVoiceFlag === undefined) {
      delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    } else {
      process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = prevVoiceFlag;
    }
  });

  it('keeps upstream 56px height in standard builds and adds the 28px voice bar in Voice builds', () => {
    delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    expect(TTS_MINI_PLAYER_HEIGHT).toBe(56);
    expect(TTS_MINI_PLAYER_VOICE_BAR_HEIGHT).toBe(28);
    expect(getTTSMiniPlayerHeight(settings({ ttsPlayerStyle: 'minimal' }))).toBe(56);
    expect(getTTSMiniPlayerHeight(settings({ ttsPlayerStyle: 'full' }))).toBe(56);

    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    expect(getTTSMiniPlayerHeight(settings({ ttsPlayerStyle: 'minimal' }))).toBe(84);
    expect(getTTSMiniPlayerHeight(settings({ ttsPlayerStyle: 'full' }))).toBe(56);
  });

  it('reserves extra bottom text clearance for the taller two-tier minimal player in Voice builds', () => {
    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    expect(getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal' }), 12)).toBe(
      DEFAULT_BOOK_LAYOUT.marginBottomPx + 84 + 12,
    );
    expect(
      getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal', showFooter: false }), 0),
    ).toBe(16 + 84);
    // Full player still auto-hides with the toolbar and reserves no permanent band.
    expect(getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'full' }), 12)).toBe(0);
  });

  it('respects explicit voiceBar override option independent of env flag', () => {
    delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    expect(
      getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal' }), 0, { voiceBar: true }),
    ).toBe(DEFAULT_BOOK_LAYOUT.marginBottomPx + 84);

    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    expect(
      getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal' }), 0, { voiceBar: false }),
    ).toBe(DEFAULT_BOOK_LAYOUT.marginBottomPx + 56);
  });

  it('P2-01 & P2-02: advances clearance when paragraphBarOffset elevates the minimal player and drops 28px when audioTransport disables voiceBar', () => {
    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    // Paragraph mode elevates the mini-player above an 80px paragraph bar (+8px gap = 88px offset).
    expect(
      getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal' }), 12, {
        voiceBar: true,
        paragraphBarOffset: 80,
      }),
    ).toBe(88 + 84 + 12);

    // Paired audiobook (audioTransport -> voiceBar: false) reserves only 56px card height, no extra 28px blank band.
    expect(
      getTTSMiniPlayerClearance(settings({ ttsPlayerStyle: 'minimal' }), 12, {
        voiceBar: false,
        paragraphBarOffset: 80,
      }),
    ).toBe(88 + 56 + 12);
  });
});

describe('getTTSPageReservationClearance', () => {
  const prevVoiceFlag = process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];

  afterEach(() => {
    if (prevVoiceFlag === undefined) {
      delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    } else {
      process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = prevVoiceFlag;
    }
  });

  it('returns 0 in Voice builds even for minimal player while overlay clearance stays non-zero', () => {
    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    const vs = settings({ ttsPlayerStyle: 'minimal' });
    expect(getTTSPageReservationClearance(vs, 12)).toBe(0);
    expect(getTTSPageReservationClearance(vs, 12, { voiceBar: true, paragraphBarOffset: 80 })).toBe(
      0,
    );
    expect(getTTSMiniPlayerClearance(vs, 12)).toBe(DEFAULT_BOOK_LAYOUT.marginBottomPx + 84 + 12);
  });

  it('delegates to getTTSMiniPlayerClearance in standard non-Voice builds', () => {
    delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    const vs = settings({ ttsPlayerStyle: 'minimal' });
    expect(getTTSPageReservationClearance(vs, 12)).toBe(
      DEFAULT_BOOK_LAYOUT.marginBottomPx + TTS_MINI_PLAYER_HEIGHT + 12,
    );
    expect(getTTSPageReservationClearance(settings({ ttsPlayerStyle: 'full' }), 12)).toBe(0);
  });

  it('respects explicit overlayOnly override independent of env flag', () => {
    delete process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'];
    const vs = settings({ ttsPlayerStyle: 'minimal' });
    expect(getTTSPageReservationClearance(vs, 12, { overlayOnly: true })).toBe(0);

    process.env['NEXT_PUBLIC_VOICE_APP_LOCAL'] = 'true';
    expect(getTTSPageReservationClearance(vs, 12, { overlayOnly: false })).toBe(
      DEFAULT_BOOK_LAYOUT.marginBottomPx + 84 + 12,
    );
  });
});
