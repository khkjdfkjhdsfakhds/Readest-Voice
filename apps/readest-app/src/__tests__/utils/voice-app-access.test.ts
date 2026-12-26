// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jwtDecode } from 'jwt-decode';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { isVoiceAppLocal as isVoiceAppLocalFromEnv } from '@/services/environment';
import {
  isAnkiAllowed,
  isCloudSyncAllowed,
  isCustomizationAllowed,
  isCustomTranslatorAllowed,
  isCustomTTSAllowed,
  isSelfHosted,
  isTTSCacheAllowed,
} from '@/utils/access';
import { getTTSCacheConfig } from '@/services/tts/providers/bookCacheStore';

vi.mock('jwt-decode', () => ({ jwtDecode: vi.fn() }));

const mockToken = (claims: Record<string, unknown>) => {
  (jwtDecode as unknown as ReturnType<typeof vi.fn>).mockReturnValue(claims);
  return 'token';
};

describe('isVoiceAppLocal', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('is false by default on standard builds', () => {
    expect(isVoiceAppLocal()).toBe(false);
    expect(isVoiceAppLocalFromEnv()).toBe(false);
  });

  it('is true when NEXT_PUBLIC_VOICE_APP_LOCAL is "true"', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    expect(isVoiceAppLocal()).toBe(true);
    expect(isVoiceAppLocalFromEnv()).toBe(true);
  });

  it('falls through an explicitly blank VOICE_APP_LOCAL to NEXT_PUBLIC_VOICE_APP_LOCAL', () => {
    vi.stubEnv('VOICE_APP_LOCAL', '');
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    expect(isVoiceAppLocal()).toBe(true);
  });

  it('rejects non-"true" values', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'false');
    expect(isVoiceAppLocal()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', '1');
    expect(isVoiceAppLocal()).toBe(false);
  });

  it('recognizes the Rust-injected window.__READEST_VOICE_APP_LOCAL runtime flag', () => {
    vi.stubGlobal('window', { __READEST_VOICE_APP_LOCAL: true });
    expect(isVoiceAppLocal()).toBe(true);
  });
});

describe('isCustomTTSAllowed decoupling in Voice builds', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('matches isCustomTranslatorAllowed in standard builds', () => {
    expect(isCustomTTSAllowed(null)).toBe(false);
    expect(isCustomTTSAllowed(mockToken({ plan: 'free' }))).toBe(false);
    expect(isCustomTTSAllowed(mockToken({ plan: 'free', storage_purchased_bytes: 1e9 }))).toBe(
      false,
    );
    expect(isCustomTTSAllowed(mockToken({ plan: 'plus' }))).toBe(true);
    expect(isCustomTTSAllowed(mockToken({ customization_purchased: true }))).toBe(true);

    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'true');
    expect(isCustomTTSAllowed(null)).toBe(true);
  });

  it('unlocks ONLY isCustomTTSAllowed in Voice builds without flipping self-hosted or other gates', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    // Custom TTS is unlocked for signed-out and free users.
    expect(isCustomTTSAllowed(null)).toBe(true);
    expect(isCustomTTSAllowed(undefined)).toBe(true);
    expect(isCustomTTSAllowed(mockToken({ plan: 'free' }))).toBe(true);

    // Narrow scope: self-hosted, custom translators, and every other premium gate stay untouched.
    expect(isSelfHosted()).toBe(false);
    expect(isCustomTranslatorAllowed(null)).toBe(false);
    expect(isCustomTranslatorAllowed(mockToken({ plan: 'free' }))).toBe(false);
    expect(isCustomizationAllowed('free', false)).toBe(false);
    expect(isCloudSyncAllowed('free', false)).toBe(false);
    expect(isAnkiAllowed('free', false)).toBe(false);
    expect(isTTSCacheAllowed('free', false)).toBe(false);

    // Playback TTS cache config remains enabled by default.
    expect(getTTSCacheConfig().enabled).toBe(true);
  });
});
