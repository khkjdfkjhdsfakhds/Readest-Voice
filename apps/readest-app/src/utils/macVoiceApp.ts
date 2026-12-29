import { isVoiceAppLocal } from './voiceApp';

/** The macOS Voice build starts in local mode. Explicit cloud actions remain available. */
export const isMacVoiceAppLocal = (): boolean =>
  isVoiceAppLocal() &&
  typeof navigator !== 'undefined' &&
  /macintosh|mac os x/i.test(navigator.userAgent) &&
  !/iphone|ipad|ipod/i.test(navigator.userAgent);
