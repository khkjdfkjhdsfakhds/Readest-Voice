import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type { CustomTTSService } from '@/types/customTTS';
import type { SystemSettings } from '@/types/settings';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import { isMacVoiceAppLocal } from '@/utils/macVoiceApp';
import { SpeechSynthesisFatalError } from './providers/types';
import { MULTILINGUAL_LANG, type TTSVoice } from './types';
import { getSampleText, getShortSampleText } from './voicePreviewText';

export const LOCAL_TTS_HUB_ORIGIN = 'http://127.0.0.1:18765';
export const DEFAULT_MINIMAX_API_BASE_URL = 'https://api.minimax.cn';
export const LOCAL_VOXCPM2_SERVICE_ID = 'local-voxcpm2';
export const LOCAL_QWEN3_SERVICE_ID = 'local-qwen3';
export const CLOUD_MINIMAX_TURBO_SERVICE_ID = 'cloud-minimax-turbo';
export const CLOUD_MINIMAX_HD_SERVICE_ID = 'cloud-minimax-hd';

export const VOICE_LOCAL_TTS_PRESET_IDS = [
  LOCAL_VOXCPM2_SERVICE_ID,
  LOCAL_QWEN3_SERVICE_ID,
  CLOUD_MINIMAX_TURBO_SERVICE_ID,
  CLOUD_MINIMAX_HD_SERVICE_ID,
] as const;

export const LOCAL_ONLY_SERVICE_IDS: ReadonlySet<string> = new Set([
  LOCAL_VOXCPM2_SERVICE_ID,
  LOCAL_QWEN3_SERVICE_ID,
]);

export const isSharedMiniMaxPresetId = (serviceId: string | null | undefined): boolean =>
  serviceId === CLOUD_MINIMAX_TURBO_SERVICE_ID || serviceId === CLOUD_MINIMAX_HD_SERVICE_ID;

export const CANONICAL_LOCAL_ONLY_BASE_URLS: Readonly<Record<string, string>> = {
  [LOCAL_VOXCPM2_SERVICE_ID]: `${LOCAL_TTS_HUB_ORIGIN}/engines/voxcpm2/v1`,
  [LOCAL_QWEN3_SERVICE_ID]: `${LOCAL_TTS_HUB_ORIGIN}/engines/qwen3/v1`,
};

export const getCanonicalLocalOnlyBaseUrl = (
  serviceId: string | null | undefined,
): string | null => (serviceId ? (CANONICAL_LOCAL_ONLY_BASE_URLS[serviceId] ?? null) : null);

const SEEDED_BASELINE_TS = 1;

export type TTSFatalErrorCode =
  | 'unknown_voice'
  | 'local_hub_unreachable'
  | 'local_service_disabled'
  | 'local_service_unavailable'
  | 'local_language_mismatch'
  | 'local_privacy_blocked'
  | 'upstream_timeout'
  | 'minimax_credentials_missing'
  | 'minimax_credentials_invalid'
  | 'service_error';

export interface TTSPlaybackError {
  code: TTSFatalErrorCode;
  message: string;
  serviceId?: string;
  voiceId?: string;
  status?: number;
  localOnly: boolean;
  billingFailureKey?: string;
}

export const formatLocalTTSError = (
  error: TTSPlaybackError,
  _: (key: string) => string,
): string => {
  switch (error.code) {
    case 'local_hub_unreachable':
      return _(
        'Local TTS service is unreachable. Playback paused without sending text to the cloud.',
      );
    case 'unknown_voice':
      return _(
        'Selected local voice was not found. Playback paused without falling back to cloud.',
      );
    case 'local_service_disabled':
      return _(
        'Selected local TTS service is disabled. Playback paused without falling back to cloud.',
      );
    case 'local_service_unavailable':
      return _(
        'Selected local TTS service is unavailable. Playback paused without falling back to cloud.',
      );
    case 'local_language_mismatch':
      return _(
        'Selected local voice does not support this language. Playback paused without falling back to cloud.',
      );
    case 'local_privacy_blocked':
      return _(
        'Blocked non-local target URL for offline TTS service. Playback paused to protect privacy.',
      );
    case 'upstream_timeout':
      return _(
        'Cloud TTS request timed out. Playback paused to avoid duplicate charges — tap Retry to try again.',
      );
    case 'minimax_credentials_missing':
      return _('MiniMax API key is not configured. Open Settings to add your API key.');
    case 'minimax_credentials_invalid':
      return _('MiniMax API key was rejected or expired. Update your API key in Settings.');
    default:
      return error.message;
  }
};

/**
 * Structured fatal voice/privacy error. Subclasses `SpeechSynthesisFatalError`
 * so `BufferedTTSClient` and `TTSDownloadManager` halt immediately instead of
 * retrying blindly or skipping sentences.
 */
export class TTSVoiceFatalError extends SpeechSynthesisFatalError {
  readonly code: TTSFatalErrorCode;
  readonly serviceId?: string;
  readonly voiceId?: string;
  readonly status?: number;
  readonly localOnly: boolean;
  readonly billingFailureKey?: string;

  constructor(
    code: TTSFatalErrorCode,
    message: string,
    details: {
      serviceId?: string;
      voiceId?: string;
      status?: number;
      localOnly?: boolean;
      billingFailureKey?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'TTSVoiceFatalError';
    this.code = code;
    this.serviceId = details.serviceId;
    this.voiceId = details.voiceId;
    this.status = details.status;
    this.localOnly = details.localOnly ?? false;
    this.billingFailureKey = details.billingFailureKey;
  }

  toPlaybackError(): TTSPlaybackError {
    return {
      code: this.code,
      message: this.message,
      serviceId: this.serviceId,
      voiceId: this.voiceId,
      status: this.status,
      localOnly: this.localOnly,
      ...(this.billingFailureKey ? { billingFailureKey: this.billingFailureKey } : {}),
    };
  }
}

/** Preset definitions for the macOS hub. Seeding checks the current platform. */
export const getVoiceLocalTTSPresets = (): CustomTTSService[] => [
  {
    id: LOCAL_VOXCPM2_SERVICE_ID,
    name: '本机离线 · VoxCPM2 48kHz',
    baseUrl: `${LOCAL_TTS_HUB_ORIGIN}/engines/voxcpm2/v1`,
    apiKey: 'local',
    model: 'voxcpm2',
    responseFormat: 'wav',
    addedAt: SEEDED_BASELINE_TS,
    updatedAt: SEEDED_BASELINE_TS,
  },
  {
    id: LOCAL_QWEN3_SERVICE_ID,
    name: '本机离线 · 千问 Qwen3-TTS',
    baseUrl: `${LOCAL_TTS_HUB_ORIGIN}/engines/qwen3/v1`,
    apiKey: 'local',
    model: 'qwen3',
    responseFormat: 'wav',
    addedAt: SEEDED_BASELINE_TS,
    updatedAt: SEEDED_BASELINE_TS,
  },
  {
    id: CLOUD_MINIMAX_TURBO_SERVICE_ID,
    name: '云端 · MiniMax 2.8 Turbo (省额度)',
    baseUrl: `${LOCAL_TTS_HUB_ORIGIN}/engines/minimax-turbo/v1`,
    apiKey: 'local',
    model: 'speech-2.8-turbo',
    responseFormat: 'mp3',
    addedAt: SEEDED_BASELINE_TS,
    updatedAt: SEEDED_BASELINE_TS,
  },
  {
    id: CLOUD_MINIMAX_HD_SERVICE_ID,
    name: '云端 · MiniMax 2.8 HD (高音质)',
    baseUrl: `${LOCAL_TTS_HUB_ORIGIN}/engines/minimax-hd/v1`,
    apiKey: 'local',
    model: 'speech-2.8-hd',
    responseFormat: 'mp3',
    addedAt: SEEDED_BASELINE_TS,
    updatedAt: SEEDED_BASELINE_TS,
  },
];

/**
 * Mobile/Android preset list for standalone Option A (device -> MiniMax cloud
 * directly, zero 127.0.0.1 loopback dependencies).
 */
export const getVoiceAndroidTTSPresets = (): CustomTTSService[] => [
  {
    id: CLOUD_MINIMAX_TURBO_SERVICE_ID,
    name: '云端 · MiniMax 2.8 Turbo (省额度)',
    baseUrl: DEFAULT_MINIMAX_API_BASE_URL,
    apiKey: '',
    model: 'speech-2.8-turbo',
    responseFormat: 'mp3',
    addedAt: SEEDED_BASELINE_TS,
    updatedAt: SEEDED_BASELINE_TS,
  },
  {
    id: CLOUD_MINIMAX_HD_SERVICE_ID,
    name: '云端 · MiniMax 2.8 HD (高音质)',
    baseUrl: DEFAULT_MINIMAX_API_BASE_URL,
    apiKey: '',
    model: 'speech-2.8-hd',
    responseFormat: 'mp3',
    addedAt: SEEDED_BASELINE_TS,
    updatedAt: SEEDED_BASELINE_TS,
  },
];

export const parseCustomVoiceId = (
  voiceId: string | null | undefined,
): { serviceId: string; voice: string } | null => {
  if (!voiceId) return null;
  const sep = voiceId.indexOf(':');
  if (sep <= 0) return null;
  return { serviceId: voiceId.slice(0, sep), voice: voiceId.slice(sep + 1) };
};

export const isLoopbackHost = (hostname: string): boolean => {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
};

export const isLoopbackUrl = (baseUrl: string | null | undefined): boolean => {
  if (!baseUrl) return false;
  try {
    return isLoopbackHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
};

/**
 * Whether `service` points directly at an official remote MiniMax API host
 * (`api.minimax.cn`, `api.minimax.io`, `api.minimaxi.com`) rather than a
 * loopback hub proxy.
 */
export const isDirectMiniMaxService = (
  service: Pick<CustomTTSService, 'baseUrl'> | null | undefined,
): boolean => {
  if (!service?.baseUrl) return false;
  try {
    const parsed = new URL(service.baseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (isLoopbackHost(parsed.hostname)) return false;
    return /(^|\.)(minimax\.io|minimaxi\.com|minimax\.cn)$/i.test(parsed.hostname);
  } catch {
    return false;
  }
};

/**
 * Whether `service` points at the local multi-engine TTS hub (including both
 * local MLX engines and the local MiniMax bridge routes). Direct remote MiniMax
 * presets (e.g. Android `https://api.minimax.cn`) return `false`.
 */
export const isLocalTTSHubService = (
  service: Pick<CustomTTSService, 'id' | 'baseUrl'> | null | undefined,
): boolean => {
  if (!service) return false;
  if (LOCAL_ONLY_SERVICE_IDS.has(service.id)) return true;
  if (!isLoopbackUrl(service.baseUrl)) return false;
  try {
    const parsed = new URL(service.baseUrl);
    return /\/engines\/[^/]+\/v1(?:\/|$)/i.test(parsed.pathname) || parsed.port === '18765';
  } catch {
    return false;
  }
};

/**
 * Whether `service` targets a MiniMax cloud endpoint (either via our local
 * hub's `/engines/minimax-*` bridge or directly via MiniMax's API host).
 * Ambiguous timeouts / 5xx failures on MiniMax must NEVER be blindly retried
 * client-side to prevent double-billing.
 */
export const isMiniMaxCustomService = (
  service: Pick<CustomTTSService, 'id' | 'baseUrl'> | null | undefined,
): boolean => {
  if (!service) return false;
  if (service.id === CLOUD_MINIMAX_TURBO_SERVICE_ID || service.id === CLOUD_MINIMAX_HD_SERVICE_ID) {
    return true;
  }
  try {
    const parsed = new URL(service.baseUrl);
    if (/(^|\.)(minimax\.io|minimaxi\.com|minimax\.cn)$/i.test(parsed.hostname)) return true;
    if (
      isLoopbackHost(parsed.hostname) &&
      /\/engines\/minimax-[^/]+(?:\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
  } catch {
    // Invalid URL.
  }
  return false;
};

/**
 * Whether `service` is strictly a local offline engine (`local-voxcpm2`,
 * `local-qwen3`, or any loopback `/engines/(voxcpm2|qwen3)` route).
 * Cloud bridges (`cloud-minimax-turbo`, `cloud-minimax-hd`) return `false`.
 */
export const isLocalOnlyCustomService = (
  service: Pick<CustomTTSService, 'id' | 'baseUrl'> | null | undefined,
): boolean => {
  if (!service) return false;
  if (LOCAL_ONLY_SERVICE_IDS.has(service.id)) return true;
  if (!isLoopbackUrl(service.baseUrl)) return false;
  try {
    const parsed = new URL(service.baseUrl);
    return /^\/engines\/(voxcpm2|qwen3)(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
};

/**
 * Verifies that an actual resolved dispatch URL for a local-only service is
 * strictly loopback (`127.0.0.1` / `localhost` / `::1`), uses http(s) without
 * embedded credentials, and stays on the canonical local engine path
 * (`/engines/voxcpm2` or `/engines/qwen3`).
 */
export const isValidLocalOnlyTargetUrl = (
  service: Pick<CustomTTSService, 'id' | 'baseUrl'>,
  resolvedUrl: string,
): boolean => {
  try {
    const parsed = new URL(resolvedUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (!isLoopbackHost(parsed.hostname)) return false;
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    if (service.id === LOCAL_VOXCPM2_SERVICE_ID) {
      return /^\/engines\/voxcpm2\/v1(?:\/audio\/(?:speech|voices))?$/i.test(normalizedPath);
    }
    if (service.id === LOCAL_QWEN3_SERVICE_ID) {
      return /^\/engines\/qwen3\/v1(?:\/audio\/(?:speech|voices))?$/i.test(normalizedPath);
    }
    return /^\/engines\/(voxcpm2|qwen3)(?:\/v1)?(?:\/audio\/(?:speech|voices))?$/i.test(
      normalizedPath,
    );
  } catch {
    return false;
  }
};

export const assertLocalOnlyDispatchUrl = (
  service: Pick<CustomTTSService, 'id' | 'name' | 'baseUrl'>,
  resolvedUrl: string,
  voiceId?: string,
): void => {
  if (!isValidLocalOnlyTargetUrl(service, resolvedUrl)) {
    throw new TTSVoiceFatalError(
      'local_privacy_blocked',
      `${service.name}: blocked non-local or invalid target URL for local-only service`,
      { serviceId: service.id, voiceId, localOnly: true },
    );
  }
};

export const isLocalOnlyServiceId = (
  serviceId: string | null | undefined,
  services?: readonly Pick<CustomTTSService, 'id' | 'baseUrl'>[],
): boolean => {
  if (!serviceId) return false;
  if (LOCAL_ONLY_SERVICE_IDS.has(serviceId)) return true;
  const match = services?.find((service) => service.id === serviceId);
  return isLocalOnlyCustomService(match);
};

export const isLocalOnlyVoiceId = (
  voiceId: string | null | undefined,
  services?: readonly Pick<CustomTTSService, 'id' | 'baseUrl'>[],
): boolean => {
  const parsed = parseCustomVoiceId(voiceId);
  if (!parsed) return false;
  return isLocalOnlyServiceId(parsed.serviceId, services);
};

export const isMiniMaxVoiceId = (
  voiceId: string | null | undefined,
  services?: readonly Pick<CustomTTSService, 'id' | 'baseUrl'>[],
): boolean => {
  const parsed = parseCustomVoiceId(voiceId);
  if (!parsed) return false;
  if (isSharedMiniMaxPresetId(parsed.serviceId)) return true;
  const match = services?.find((service) => service.id === parsed.serviceId);
  return isMiniMaxCustomService(match);
};

/**
 * Whether previewing `(engine, voiceId)` can transmit text outside the local
 * offline engine. True for Edge, Readest Voice, Web Speech, Native TTS, and
 * any custom service that is NOT strictly local-only (including MiniMax).
 */
export const isCloudPreviewTarget = (
  engine: string | undefined,
  voiceId: string,
  services?: readonly Pick<CustomTTSService, 'id' | 'baseUrl'>[],
): boolean => {
  if (!engine || engine === 'media-overlay') return false;
  if (engine === 'custom-tts') {
    return !isLocalOnlyVoiceId(voiceId, services);
  }
  return true;
};

export interface LocalVoicePrivacyStateInput {
  activeControllerLocked?: boolean;
  activeVoiceId?: string | null;
  defaultVoice?: { engine?: string; voiceId?: string } | null;
  preferredServiceForLang?: string | null;
  globalPreferredService?: string | null;
  customServices?: readonly Pick<CustomTTSService, 'id' | 'baseUrl'>[];
  isRememberedLocalOnlyService?: (serviceId: string) => boolean;
}

/**
 * Shared local-only privacy-lock resolver used by both the Player sheet and
 * Settings voice library before previewing a voice. Checks:
 * 1. Active TTS controller lock
 * 2. Active voice / current-language default voice
 * 3. Current-language preferred custom service
 * 4. Global preferred custom service
 * 5. Persisted local-only service identity (even if disabled/deleted)
 *
 * Fails safe (`true`) whenever a referenced custom service cannot be proven
 * non-local or state inspection throws.
 */
export const isLocalVoicePrivacyLocked = ({
  activeControllerLocked,
  activeVoiceId,
  defaultVoice,
  preferredServiceForLang,
  globalPreferredService,
  customServices,
  isRememberedLocalOnlyService,
}: LocalVoicePrivacyStateInput): boolean => {
  try {
    if (activeControllerLocked) return true;

    const isLocalOrUncertainService = (serviceId: string | null | undefined): boolean => {
      if (!serviceId) return false;
      if (isLocalOnlyServiceId(serviceId, customServices)) return true;
      if (isRememberedLocalOnlyService?.(serviceId)) return true;
      if (!customServices || customServices.length === 0) return true;
      return !customServices.some((service) => service.id === serviceId);
    };

    const parsedActive = parseCustomVoiceId(activeVoiceId);
    if (parsedActive && isLocalOrUncertainService(parsedActive.serviceId)) return true;

    if (defaultVoice?.voiceId && (!defaultVoice.engine || defaultVoice.engine === 'custom-tts')) {
      const parsedDefault = parseCustomVoiceId(defaultVoice.voiceId);
      if (parsedDefault && isLocalOrUncertainService(parsedDefault.serviceId)) return true;
    }

    if (isLocalOrUncertainService(preferredServiceForLang)) return true;
    if (isLocalOrUncertainService(globalPreferredService)) return true;

    return false;
  } catch {
    return true;
  }
};

/**
 * Resolves the text a voice preview speaks. While a local-only privacy-locked
 * service is active, previewing any cloud/non-local voice ALWAYS defaults to
 * the built-in safe sample sentence instead of transmitting live book page text.
 */
export const resolveVoicePreviewText = ({
  engine,
  voice,
  bookLang,
  pageText,
  localPrivacyLocked,
  customServices,
}: {
  engine: string | undefined;
  voice: Pick<TTSVoice, 'id' | 'lang'>;
  bookLang: string;
  pageText: string | null;
  localPrivacyLocked: boolean;
  customServices?: readonly Pick<CustomTTSService, 'id' | 'baseUrl'>[];
}): { text: string; lang: string } => {
  const sampleLang = voice.lang === MULTILINGUAL_LANG ? bookLang : voice.lang;
  if (engine === 'custom-tts' && isMiniMaxVoiceId(voice.id, customServices)) {
    return { text: getShortSampleText(sampleLang), lang: sampleLang };
  }
  if (localPrivacyLocked && isCloudPreviewTarget(engine, voice.id, customServices)) {
    return { text: getSampleText(sampleLang), lang: sampleLang };
  }
  if (pageText) {
    return { text: pageText, lang: bookLang };
  }
  return { text: getSampleText(sampleLang), lang: sampleLang };
};

/**
 * Seeds the TTS presets for this platform once on Voice builds,
 * recording every seeded preset ID in `settings.seededCustomTTSPresetIds` so
 * user deletions never resurrect. Returns `true` when `settings` was mutated.
 */
export const seedVoiceCustomTTSPresets = (
  settings: SystemSettings,
  options?: { isMobile?: boolean; isAndroidApp?: boolean },
): boolean => {
  if (!isVoiceAppLocal()) return false;

  const presets =
    options?.isAndroidApp || options?.isMobile
      ? getVoiceAndroidTTSPresets()
      : isMacVoiceAppLocal()
        ? getVoiceLocalTTSPresets()
        : [];
  if (!presets.length) return false;

  const seeded = new Set(settings.seededCustomTTSPresetIds ?? []);
  const existing = settings.customTTSServices ? [...settings.customTTSServices] : [];
  const existingIds = new Set(existing.map((s) => s.id));
  const deletedIds = settings.customTTSDeletedIds ?? {};
  let changed = false;

  for (const preset of presets) {
    if (seeded.has(preset.id)) continue;
    seeded.add(preset.id);
    changed = true;
    const deletedAt = deletedIds[preset.id] ?? 0;
    if (!existingIds.has(preset.id) && deletedAt < preset.updatedAt) {
      existing.push(preset);
      existingIds.add(preset.id);
    }
  }

  if (!changed) return false;
  settings.customTTSServices = existing;
  settings.seededCustomTTSPresetIds = [...seeded];
  return true;
};

type CustomTTSSlice = Pick<
  Partial<SystemSettings>,
  'customTTSServices' | 'seededCustomTTSPresetIds' | 'customTTSDeletedIds'
>;

const serviceUpdatedAt = (service: CustomTTSService): number =>
  typeof service.updatedAt === 'number' && Number.isFinite(service.updatedAt)
    ? service.updatedAt
    : 0;

/**
 * Multi-window safe merge of custom TTS presets, deletions, and edits.
 *
 * - `seededCustomTTSPresetIds` is union-merged (grow-only).
 * - `customTTSDeletedIds` keeps the latest deletion timestamp per service ID.
 * - `customTTSServices` merges per service ID by `updatedAt` (newer wins),
 *   excluding any service whose `updatedAt <= deletedAt` so a stale window
 *   saving an unrelated setting can never resurrect a deleted preset or revert
 *   a newer disable/edit.
 */
export const mergeCustomTTSState = (
  base: CustomTTSSlice,
  incoming: CustomTTSSlice,
): CustomTTSSlice => {
  const hasSeeded =
    base.seededCustomTTSPresetIds !== undefined || incoming.seededCustomTTSPresetIds !== undefined;
  const hasDeleted =
    base.customTTSDeletedIds !== undefined || incoming.customTTSDeletedIds !== undefined;
  const hasServices =
    base.customTTSServices !== undefined || incoming.customTTSServices !== undefined;

  if (!hasSeeded && !hasDeleted && !hasServices) {
    return {};
  }

  const out: CustomTTSSlice = {};

  if (hasSeeded) {
    out.seededCustomTTSPresetIds = [
      ...new Set([
        ...(base.seededCustomTTSPresetIds ?? []),
        ...(incoming.seededCustomTTSPresetIds ?? []),
      ]),
    ];
  }

  const mergedDeleted: Record<string, number> = {};
  for (const source of [base.customTTSDeletedIds, incoming.customTTSDeletedIds]) {
    if (!source) continue;
    for (const [id, ts] of Object.entries(source)) {
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue;
      mergedDeleted[id] = Math.max(mergedDeleted[id] ?? 0, ts);
    }
  }
  if (hasDeleted && Object.keys(mergedDeleted).length > 0) {
    out.customTTSDeletedIds = mergedDeleted;
  }

  if (hasServices) {
    const order: string[] = [];
    const byId = new Map<string, CustomTTSService>();
    const addCandidate = (service: CustomTTSService, preferOnTie: boolean) => {
      if (!byId.has(service.id)) {
        order.push(service.id);
        byId.set(service.id, service);
        return;
      }
      const prev = byId.get(service.id)!;
      const nextTs = serviceUpdatedAt(service);
      const prevTs = serviceUpdatedAt(prev);
      if (nextTs > prevTs || (preferOnTie && nextTs === prevTs)) {
        byId.set(service.id, service);
      }
    };

    for (const service of base.customTTSServices ?? []) addCandidate(service, false);
    for (const service of incoming.customTTSServices ?? []) addCandidate(service, true);

    const mergedServices: CustomTTSService[] = [];
    for (const id of order) {
      const candidate = byId.get(id)!;
      if (candidate.deletedAt) continue;
      const deletedAt = mergedDeleted[id] ?? 0;
      if (deletedAt > 0 && serviceUpdatedAt(candidate) <= deletedAt) continue;
      mergedServices.push(candidate);
    }
    out.customTTSServices = mergedServices;
  }

  return out;
};

// Cross-surface catalog refresh generation so Settings (VoiceLibrary) and
// active Player (TTSController) stay synchronized when either force-refreshes.
let customTTSCatalogGeneration = 0;
const customTTSCatalogListeners = new Set<() => void>();

export const getCustomTTSCatalogGeneration = (): number => customTTSCatalogGeneration;

export const subscribeCustomTTSVoicesRefreshed = (listener: () => void): (() => void) => {
  customTTSCatalogListeners.add(listener);
  return () => {
    customTTSCatalogListeners.delete(listener);
  };
};

export const notifyCustomTTSVoicesRefreshed = (): number => {
  customTTSCatalogGeneration += 1;
  for (const listener of customTTSCatalogListeners) {
    try {
      listener();
    } catch (err) {
      console.warn('Custom TTS voice refresh listener failed:', err);
    }
  }
  return customTTSCatalogGeneration;
};

// Shared across preload, live playback, and background downloads: records
// ambiguous failures (504 / timeout / 5xx / mid-body drop) for paid metered
// engines (MiniMax) keyed by synthesis cache key so playback reaching a
// sentence whose preload timed out pauses and prompts for explicit Retry
// instead of silently sending a second paid upstream request.
const MAX_AMBIGUOUS_BILLING_FAILURES = 256;
const ambiguousBillingFailures = new Map<string, TTSVoiceFatalError>();

export const recordAmbiguousBillingFailure = (
  cacheKey: string,
  error: TTSVoiceFatalError,
): void => {
  if (!cacheKey) return;
  ambiguousBillingFailures.delete(cacheKey);
  ambiguousBillingFailures.set(cacheKey, error);
  while (ambiguousBillingFailures.size > MAX_AMBIGUOUS_BILLING_FAILURES) {
    const oldest = ambiguousBillingFailures.keys().next().value;
    if (oldest === undefined) break;
    ambiguousBillingFailures.delete(oldest);
  }
};

export const getAmbiguousBillingFailure = (cacheKey: string): TTSVoiceFatalError | null =>
  ambiguousBillingFailures.get(cacheKey) ?? null;

export const clearAmbiguousBillingFailures = (keyOrServiceId?: string): void => {
  if (!keyOrServiceId) {
    ambiguousBillingFailures.clear();
    return;
  }
  ambiguousBillingFailures.delete(keyOrServiceId);
  for (const [key, err] of ambiguousBillingFailures) {
    if (err.serviceId === keyOrServiceId) {
      ambiguousBillingFailures.delete(key);
    }
  }
};

export type QuickReadBillingState =
  | 'not_sent'
  | 'in_flight'
  | 'succeeded'
  | 'definitive_error'
  | 'uncertain_billing'
  | 'succeeded_but_decode_failed';

// Renderer mirror of the process-lifetime ledger. The native transport always
// consults its own state before sending. Keys contain only digests.
export const quickReadBillingLedger = new Map<string, QuickReadBillingState>();

export type QuickReadSpeechTransport =
  | { kind: 'http'; url: string; headers: Record<string, string>; body: string }
  | { kind: 'edge'; url: string; headers: Record<string, string>; config: string; content: string };

export interface QuickReadDispatchGate {
  requestId: string;
  stateSeq: number;
  key: string;
  attemptId: string;
  chars: number;
  estimatedChars: number;
  confirmThreshold: number;
  confirmationKey: string;
  confirmedKey: string | null;
}

export interface QuickReadNativeSpeech {
  confirmCloud(requestId: string, stateSeq: number, key: string): Promise<boolean>;
  getBillingState(key: string): Promise<QuickReadBillingState>;
  setBillingState(key: string, attemptId: string, state: QuickReadBillingState): Promise<void>;
  clearBillingState(requestId: string, stateSeq: number, key: string): Promise<boolean>;
  dispatch(
    gate: QuickReadDispatchGate,
    transport: QuickReadSpeechTransport,
    onSubmitted: (chars: number) => void,
  ): Promise<ArrayBuffer>;
  cancel(gate: QuickReadDispatchGate, pendingOnly: boolean): void;
}

export const isUncertainQuickReadBilling = (state: QuickReadBillingState | undefined): boolean =>
  state === 'uncertain_billing' || state === 'succeeded_but_decode_failed';

export function digestQuickReadIdentity(fields: readonly unknown[]): string {
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(fields))));
}
