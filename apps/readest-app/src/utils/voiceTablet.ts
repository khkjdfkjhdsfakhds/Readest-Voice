import type { ViewSettings } from '@/types/book';
import { getOSPlatform } from '@/utils/misc';
import { isVoiceAppLocal } from '@/utils/voiceApp';

// Screen size identifies the device even when the reading window is split.
export const isVoiceAndroidTablet = (): boolean =>
  typeof window !== 'undefined' &&
  isVoiceAppLocal() &&
  Math.min(window.screen.width, window.screen.height) >= 600 &&
  getOSPlatform() === 'android';

// Legacy mobile defaults used 1, while 2 was an explicit selection.
export const getTabletPageMode = (settings: ViewSettings) =>
  settings.tabletPageMode ?? (settings.maxColumnCount === 2 ? 'two' : 'auto');
