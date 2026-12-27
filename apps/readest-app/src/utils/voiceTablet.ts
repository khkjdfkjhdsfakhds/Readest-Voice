import { getOSPlatform } from '@/utils/misc';
import { isVoiceAppLocal } from '@/utils/voiceApp';

// Some WebViews shrink screen dimensions along with the split window.
// Remember a confirmed tablet for this display only, never in synced settings.
let tabletScreen: Screen | undefined;

export const isVoiceAndroidTablet = (): boolean => {
  if (typeof window === 'undefined' || !isVoiceAppLocal() || getOSPlatform() !== 'android')
    return false;
  if ('__READEST_VOICE_TABLET' in window && window.__READEST_VOICE_TABLET === true) return true;
  const { screen } = window;
  if (Math.min(screen.width, screen.height) >= 600) tabletScreen = screen;
  return tabletScreen === screen;
};
