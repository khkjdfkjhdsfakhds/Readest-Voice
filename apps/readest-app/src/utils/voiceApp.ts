declare global {
  interface Window {
    __READEST_VOICE_APP_LOCAL?: boolean;
  }
}

/**
 * Whether this build/runtime is standalone Readest Voice.
 *
 * Baked at build time via `NEXT_PUBLIC_VOICE_APP_LOCAL=true` (and mirrored by
 * Rust's init script `window.__READEST_VOICE_APP_LOCAL` in packaged builds).
 *
 * Kept deliberately narrow: unlike `isSelfHosted()`, it unlocks custom TTS
 * services and Voice-specific defaults without unlocking custom translators,
 * hiding Readest Cloud AI, or altering standard Readest builds.
 */
export const isVoiceAppLocal = (): boolean =>
  (typeof window !== 'undefined' && window.__READEST_VOICE_APP_LOCAL === true) ||
  (process.env['VOICE_APP_LOCAL'] || process.env['NEXT_PUBLIC_VOICE_APP_LOCAL']) === 'true';

export const VOICE_WINDOWS_DATA_SUBDIR = 'ReadestVoice';

export const getAppDataSubdir = (osPlatform?: string): string => {
  if (!isVoiceAppLocal()) return 'Readest';
  if (osPlatform === 'windows' || osPlatform === 'win32') return VOICE_WINDOWS_DATA_SUBDIR;
  if (
    osPlatform === undefined &&
    typeof navigator !== 'undefined' &&
    /windows/i.test(navigator.userAgent)
  ) {
    return VOICE_WINDOWS_DATA_SUBDIR;
  }
  return 'Readest';
};
