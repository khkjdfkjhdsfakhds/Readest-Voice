// The user's own speech services (OpenAI, Kokoro-FastAPI, SiliconFlow,
// LocalAI, Xiaomi MiMo, Fish Audio, ElevenLabs, ...) as one SpeechProvider.
// OpenAI-compatible services use POST {baseUrl}/audio/speech; Xiaomi MiMo uses
// chat completions, and Fish Audio and ElevenLabs their own timestamped
// routes, with their key, straight from the device. Every configured service
// lives behind this one provider; a voice id is `<service id>:<voice>`, so a
// request routes to the service the picked voice belongs to. Only Fish and
// ElevenLabs return word timings; the others highlight sentences.

import type { TTSWordBoundary } from '@/libs/edgeTTS';
import { getAIFetch } from '@/services/ai/utils/httpFetch';
import type { CustomTTSService } from '@/types/customTTS';
import { getOSPlatform } from '@/utils/misc';
import { isVoiceAppLocal } from '@/utils/voiceApp';
import {
  assertLocalOnlyDispatchUrl,
  getAmbiguousBillingFailure,
  getCustomTTSCatalogGeneration,
  isDirectMiniMaxService,
  isLocalOnlyCustomService,
  isLocalOnlyServiceId,
  isLocalTTSHubService,
  isLoopbackUrl,
  isMiniMaxCustomService,
  isValidLocalOnlyTargetUrl,
  notifyCustomTTSVoicesRefreshed,
  parseCustomVoiceId,
  recordAmbiguousBillingFailure,
  subscribeCustomTTSVoicesRefreshed,
  type TTSFatalErrorCode,
  TTSVoiceFatalError,
} from '../localVoicePrivacy';
import {
  assertDirectMiniMaxHttps,
  buildDirectMiniMaxSpeechBody,
  decodeDirectMiniMaxSpeechResponse,
  minimaxSpeechEndpoint,
  requestDirectMiniMaxVoices,
} from './minimaxDirect';
import { TTSUtils } from '../TTSUtils';
import { MULTILINGUAL_LANG, type TTSVoice, type TTSVoicesGroup } from '../types';
import { computeTTSCacheKey } from './cache';
import {
  type SpeechProvider,
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
  type SpeechSynthesisRequest,
  type SpeechSynthesisResult,
} from './types';

export { isDirectMiniMaxService };
export const CUSTOM_TTS_PROVIDER_ID = 'custom-tts';
export const LOOPBACK_MAX_LOOKAHEAD_SENTENCES = 2;
export const MINIMAX_MAX_LOOKAHEAD_SENTENCES = 1;

export const OPENAI_TTS_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
];

// How long a service gets to list its voices before the standard names stand in.
const VOICE_LIST_TIMEOUT_MS = 5000;
const DIRECT_MINIMAX_VOICE_LIST_TIMEOUT_MS = 8000;

// Xiaomi MiMo has no /audio/voices endpoint; its preset voices are fixed.
// https://github.com/XiaomiMiMo/MiMo-Skills/tree/main/skills/mimo-v2-5-tts
const MIMO_VOICES: ListedVoice[] = [
  ...['冰糖', '茉莉', '苏打', '白桦'].map((name) => ({ name, lang: 'zh-CN' })),
  ...['Mia', 'Chloe', 'Milo', 'Dean'].map((name) => ({ name, lang: 'en-US' })),
];

// MiMo serves speech only from chat completions, so any service on its host
// (whatever the model) uses them; a proxy elsewhere keeps the OpenAI route.
export const isMiMoService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)xiaomimimo\.com$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// Fish Audio's own voices, offered when none are typed: its OpenAI route
// refuses OpenAI's names, and it has no /audio/voices. Its models speak any
// language in any voice.
const FISH_VOICES: ListedVoice[] = [
  { name: '933563129e564b19a115bedd57b7406a', label: 'Sarah' },
  { name: 'bf322df2096a46f18c579d0baa36f41d', label: 'Adrian' },
  { name: '536d3a5e000945adb7038665781a4aca', label: 'Ethan' },
  { name: 'b347db033a6549378b48d00acb0d06cd', label: 'Selene' },
].map((voice) => ({ ...voice, lang: MULTILINGUAL_LANG }));

// Fish's OpenAI route returns audio only; its own route also times each word,
// so any service on its host uses that one.
export const isFishService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)fish\.audio$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// ElevenLabs has no OpenAI route; its own one times every character, so any
// service on its host (or a regional one) uses that.
export const isElevenLabsService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)elevenlabs\.io$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// Statuses that no later request can get past (bad key, wrong URL or model).
class EmptySpeechResponseError extends Error {}

const FATAL_STATUSES = new Set([401, 403, 404]);
// Statuses worth retrying; any other 4xx is about this sentence.
const TRANSIENT_STATUSES = new Set([408, 409, 425, 429]);

export const customVoiceId = (serviceId: string, voice: string) => `${serviceId}:${voice}`;

// A base URL pasted with the endpoint on it (`…/v1/audio/speech`) works too.
const endpoint = (service: CustomTTSService, path: string) =>
  `${service.baseUrl.replace(/(\/audio\/(speech|voices))?\/*$/, '')}${path}`;

// MiMo's, Fish's, ElevenLabs', and direct MiniMax's endpoints are known, so
// the path typed into their base URL is ignored. ElevenLabs names the voice in
// the path.
export const speechEndpoint = (service: CustomTTSService, voice = '{voice_id}') => {
  if (isMiMoService(service)) return new URL('/v1/chat/completions', service.baseUrl).href;
  if (isFishService(service)) return new URL('/v1/tts/stream/with-timestamp', service.baseUrl).href;
  if (isElevenLabsService(service)) {
    return `${new URL(service.baseUrl).origin}/v1/text-to-speech/${voice}/with-timestamps`;
  }
  if (isDirectMiniMaxService(service)) {
    return minimaxSpeechEndpoint(service.baseUrl);
  }
  return endpoint(service, '/audio/speech');
};

const voicesEndpoint = (service: CustomTTSService, force = false) => {
  if (isElevenLabsService(service)) {
    return `${new URL(service.baseUrl).origin}/v1/voices`;
  }
  const base = endpoint(service, '/audio/voices');
  if (force && isLocalTTSHubService(service)) {
    return `${base}${base.includes('?') ? '&' : '?'}refresh=1`;
  }
  return base;
};

// ElevenLabs refuses its key as a bearer token.
const authHeaders = (service: CustomTTSService): Record<string, string> =>
  !service.apiKey
    ? {}
    : isElevenLabsService(service)
      ? { 'xi-api-key': service.apiKey }
      : { Authorization: `Bearer ${service.apiKey}` };

interface ListedVoice {
  /** The voice sent to the service. */
  name: string;
  lang?: string;
  /** What the picker shows, when the service names the voice apart from its id. */
  label?: string;
  /** Explicit gender returned by the service (`female` | `male`). */
  gender?: 'female' | 'male';
  /** Reference-file / catalog version fingerprint for cache invalidation. */
  version?: string;
}

// Kokoro names a voice by language and gender (`zf_xiaobei`: Mandarin, female).
const KOKORO_LANGS: Record<string, string> = {
  a: 'en-US',
  b: 'en-GB',
  e: 'es-ES',
  f: 'fr-FR',
  h: 'hi-IN',
  i: 'it-IT',
  j: 'ja-JP',
  p: 'pt-BR',
  z: 'zh-CN',
};

// Explicit service gender first; fallback to Kokoro name gender letter.
const voiceGender = ({ name, gender }: ListedVoice): TTSVoice['gender'] => {
  if (gender === 'female' || gender === 'male') return gender;
  const letter = name.match(/^[a-z]([fm])_/)?.[1];
  return letter ? (letter === 'f' ? 'female' : 'male') : undefined;
};

// A voice's language: the one the service states, else the one a Kokoro name
// carries, else any (OpenAI's voices speak every language).
const voiceLang = ({ name, lang }: ListedVoice): string =>
  lang ?? (/^[a-z][fm]_/.test(name) ? KOKORO_LANGS[name[0]!] : undefined) ?? MULTILINGUAL_LANG;

const parseGender = (raw: unknown): 'female' | 'male' | undefined => {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'female' || normalized === 'male') return normalized;
  return undefined;
};

// `{ voices: [...] }` of names (Kokoro-FastAPI) or of `{ id, name, lang, gender, version }`
// objects (`language` also read; ElevenLabs' id is `voice_id`). An object's id
// is spoken with, its name shown.
const parseVoiceList = (body: unknown): ListedVoice[] => {
  const list = (body as { voices?: unknown } | null)?.voices;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item: unknown) => {
    if (typeof item === 'string') return [{ name: item }];
    const { id, voice_id, name, lang, language, gender, version } = (item ?? {}) as Record<
      string,
      unknown
    >;
    const voice = [id, voice_id, name].find((v): v is string => typeof v === 'string');
    if (!voice) return [];
    const stated = typeof lang === 'string' ? lang : typeof language === 'string' ? language : '';
    const label = typeof name === 'string' && name.trim() ? name.trim() : undefined;
    const parsedGender = parseGender(gender);
    const parsedVersion =
      typeof version === 'string' && version.trim() ? version.trim() : undefined;
    return [
      {
        name: voice,
        ...(stated && { lang: stated }),
        ...(label && { label }),
        ...(parsedGender && { gender: parsedGender }),
        ...(parsedVersion && { version: parsedVersion }),
      },
    ];
  });
};

const STANDARD_VOICES: ListedVoice[] = OPENAI_TTS_VOICES.map((name) => ({ name }));

// ElevenLabs knows none of OpenAI's names; its premade voices speak for any
// account, so they stand in when its list can't be read (a key without access
// to voices, offline).
const ELEVENLABS_VOICES: ListedVoice[] = [
  { name: 'EXAVITQu4vr4xnSDxMaL', label: 'Sarah - Mature, Reassuring, Confident' },
  { name: 'JBFqnCBsd6RMkjVDRZzb', label: 'George - Warm, Captivating Storyteller' },
  { name: 'Xb7hH8MSUJpSbSDYk0k2', label: 'Alice - Clear, Engaging Educator' },
  { name: 'nPczCjzI2devNBz1zQrb', label: 'Brian - Deep, Resonant and Comforting' },
];

const standardVoices = (service: CustomTTSService) =>
  isElevenLabsService(service) ? ELEVENLABS_VOICES : STANDARD_VOICES;

// GET {baseUrl}/audio/voices. OpenAI itself has no such endpoint, so a remote
// service without one (404, 405) or that answers without a list gets its
// standard voices. Local multi-engine hub services NEVER fall back to OpenAI's
// 11 hardcoded English voices (404/5xx/network failure returns null; an explicit
// empty `voices: []` returns `[]`).
const requestVoiceList = async (
  service: CustomTTSService,
  force = false,
): Promise<ListedVoice[] | null> => {
  const isLocalHub = isLocalTTSHubService(service);
  // Imported macOS hub services keep their cached voices. An explicit
  // refresh still lets the user check a compatible local server.
  if (
    !force &&
    isLocalHub &&
    isVoiceAppLocal() &&
    typeof navigator !== 'undefined' &&
    getOSPlatform() === 'windows'
  ) {
    return null;
  }
  const isLocalOnly =
    isLocalOnlyCustomService(service) || !!TTSUtils.isRememberedLocalOnlyService?.(service.id);
  const targetUrl = voicesEndpoint(service, force);
  if (isLocalOnly && !isValidLocalOnlyTargetUrl(service, targetUrl)) {
    return null;
  }
  // A timer rather than AbortSignal.timeout: tauriFetch rejects unhandled when
  // a finished request is aborted.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOICE_LIST_TIMEOUT_MS);
  try {
    const res = await getAIFetch()(targetUrl, {
      headers: authHeaders(service),
      signal: controller.signal,
      ...(isLocalOnly
        ? ({ redirect: 'error' as RequestRedirect, maxRedirections: 0 } as RequestInit)
        : {}),
    });
    if (isLocalOnly && res.status >= 300 && res.status < 400) {
      return null;
    }
    if (isLocalOnly && res.url && !isValidLocalOnlyTargetUrl(service, res.url)) {
      return null;
    }
    if (!res.ok) {
      if (isLocalHub) return null;
      return res.status === 404 || res.status === 405 ? standardVoices(service) : null;
    }
    const body = await res.json();
    const voices = parseVoiceList(body);
    if (isLocalHub) {
      return Array.isArray((body as { voices?: unknown } | null)?.voices) ? voices : null;
    }
    return voices.length ? voices : standardVoices(service);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

// The list each service last gave on this device, so a failed request still
// offers that service's own voices, the reader's choice among them, rather
// than OpenAI's (#7974).
const SAVED_VOICES_KEY = 'readest-custom-tts-voices';
type SavedVoices = Record<
  string,
  { baseUrl: string; updatedAt?: number; hasKey?: boolean; voices: ListedVoice[] }
>;

export { getCustomTTSCatalogGeneration, subscribeCustomTTSVoicesRefreshed };

export const invalidateCustomTTSVoiceLists = (): void => {
  notifyCustomTTSVoicesRefreshed();
};

const readSavedVoices = (): SavedVoices => {
  try {
    return JSON.parse(localStorage.getItem(SAVED_VOICES_KEY) ?? '{}') as SavedVoices;
  } catch {
    return {};
  }
};

const savedVoices = (service: CustomTTSService): ListedVoice[] | null => {
  const saved = readSavedVoices()[service.id];
  if (!saved || saved.baseUrl !== service.baseUrl) return null;
  if (
    saved.updatedAt !== undefined &&
    service.updatedAt !== undefined &&
    saved.updatedAt !== service.updatedAt
  ) {
    return null;
  }
  if (saved.hasKey !== undefined && saved.hasKey !== Boolean(service.apiKey?.trim())) {
    return null;
  }
  return Array.isArray(saved.voices) ? saved.voices : null;
};

/** Settings can display saved and built-in entries without initializing a provider. */
export const getOfflineCustomVoiceList = (service: CustomTTSService): TTSVoice[] => {
  const typed = service.voices?.split(',').flatMap((name) => name.trim() || []);
  const list: ListedVoice[] = typed?.length
    ? typed.map((name) => ({ name }))
    : (savedVoices(service) ??
      (isMiMoService(service)
        ? MIMO_VOICES
        : isFishService(service)
          ? FISH_VOICES
          : isElevenLabsService(service)
            ? ELEVENLABS_VOICES
            : /^(?:tts-1(?:-hd)?|gpt-4o-mini-tts(?:-.*)?)$/.test(service.model)
              ? STANDARD_VOICES
              : []));
  return list
    .filter((voice) => typeof voice?.name === 'string' && voice.name.length > 0)
    .map((voice) => ({
      id: customVoiceId(service.id, voice.name),
      name: voice.label ?? voice.name,
      lang: voiceLang(voice),
      literalName: true,
      gender: voiceGender(voice),
      version: voice.version,
    }));
};

const saveVoices = (service: CustomTTSService, voices: ListedVoice[]) => {
  try {
    const saved = readSavedVoices();
    saved[service.id] = {
      baseUrl: service.baseUrl,
      ...(service.updatedAt !== undefined ? { updatedAt: service.updatedAt } : {}),
      hasKey: Boolean(service.apiKey?.trim()),
      voices,
    };
    localStorage.setItem(SAVED_VOICES_KEY, JSON.stringify(saved));
  } catch {
    // No storage here: the list just isn't remembered.
  }
};

const clearSavedVoices = (service: Pick<CustomTTSService, 'id'>) => {
  try {
    const saved = readSavedVoices();
    if (!(service.id in saved)) return;
    delete saved[service.id];
    localStorage.setItem(SAVED_VOICES_KEY, JSON.stringify(saved));
  } catch {
    // No storage here.
  }
};

// MiMo chat completions wraps the generated MP3 in a Base64 audio.data field.
const decodeMiMoAudio = async (res: Response): Promise<ArrayBuffer> => {
  const body = (await res.json()) as {
    choices?: { message?: { audio?: { data?: unknown } } }[];
  };
  const data = body.choices?.[0]?.message?.audio?.data;
  const binary = atob(typeof data === 'string' ? data : '');
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (!bytes.length) throw new EmptySpeechResponseError('MiMo returned no audio data');
  return bytes.buffer;
};

const TICKS_PER_SECOND = 10_000_000;

interface FishEvent {
  audio_base64?: string;
  chunk_seq?: number;
  chunk_audio_offset_sec?: number;
  alignment?: { segments?: { text: string; start: number; end: number }[] } | null;
}

const straightApostrophes = (text: string) => text.replace(/[‘’ʼ]/g, "'");

// Fish streams Server-Sent Events, each with a Base64 piece of the MP3 and,
// for the text chunk it belongs to (`chunk_seq`), every word timed so far, in
// seconds from that chunk's start (`chunk_audio_offset_sec`).
const decodeFishStream = async (res: Response, text: string): Promise<SpeechSynthesisResult> => {
  let binary = '';
  const words = new Map<number, TTSWordBoundary[]>();
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data:')) continue;
    const event = JSON.parse(line.slice(5)) as FishEvent;
    if (event.audio_base64) binary += atob(event.audio_base64);
    const segments = event.alignment?.segments;
    if (!segments) continue;
    const at = event.chunk_audio_offset_sec ?? 0;
    // A later snapshot of a chunk holds all of its words: it replaces the last.
    words.set(
      event.chunk_seq ?? 0,
      segments.map(({ text, start, end }) => ({
        text,
        offset: Math.round((at + start) * TICKS_PER_SECOND),
        duration: Math.round((end - start) * TICKS_PER_SECOND),
      })),
    );
  }
  if (!binary) throw new EmptySpeechResponseError('Fish Audio returned no audio');
  const audio = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  // Fish writes a curly apostrophe straight (`can’t` as `can't`), so each word
  // is found in the text sent and spelled as there, to match the book.
  const sent = straightApostrophes(text);
  let cursor = 0;
  const boundaries = [...words.values()].flat().map((word) => {
    const at = sent.indexOf(straightApostrophes(word.text), cursor);
    if (at < 0) return word;
    cursor = at + word.text.length;
    return { ...word, text: text.slice(at, cursor) };
  });
  return { audio: audio.buffer, boundaries };
};

interface ElevenLabsTimedSpeech {
  audio_base64?: string;
  alignment?: {
    characters: string[];
    character_start_times_seconds: number[];
    character_end_times_seconds: number[];
  } | null;
}

// ElevenLabs answers with the whole MP3 in Base64 and the start and end of
// each character of the text, in seconds. A word runs from its first
// character's start to its last one's end; Intl.Segmenter finds the words,
// also in text written without spaces.
const decodeElevenLabs = async (res: Response, text: string): Promise<SpeechSynthesisResult> => {
  const { audio_base64, alignment } = (await res.json()) as ElevenLabsTimedSpeech;
  const binary = atob(audio_base64 ?? '');
  if (!binary) throw new EmptySpeechResponseError('ElevenLabs returned no audio');
  const audio = Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer;
  if (!alignment || !('Segmenter' in Intl)) return { audio, boundaries: [] };
  const { characters, character_start_times_seconds: starts } = alignment;
  const ends = alignment.character_end_times_seconds;
  // The character each UTF-16 unit of the text belongs to.
  const owner = characters.flatMap((c, i) => Array<number>(c.length).fill(i));
  // Words are spelled as in the text sent when ElevenLabs' copy lines up with
  // it, in case it writes a curly apostrophe straight, as Fish does.
  const spoken = characters.join('');
  const source = spoken.length === text.length ? text : spoken;
  const words = new Intl.Segmenter(undefined, { granularity: 'word' }).segment(source);
  const boundaries = [...words].flatMap(({ segment, index, isWordLike }) => {
    if (!isWordLike) return [];
    const first = owner[index]!;
    const last = owner[index + segment.length - 1]!;
    return [
      {
        text: segment,
        offset: Math.round(starts[first]! * TICKS_PER_SECOND),
        duration: Math.round((ends[last]! - starts[first]!) * TICKS_PER_SECOND),
      },
    ];
  });
  return { audio, boundaries };
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const fourCC = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

const isWav = (bytes: Uint8Array) =>
  bytes.length >= 12 && fourCC(bytes, 0) === 'RIFF' && fourCC(bytes, 8) === 'WAVE';

// Some proxies (LiteLLM with Gemini TTS) take a service's whole WAV file for
// raw PCM and wrap it in a WAV of their own. Players then read the inner
// header and whatever follows its audio (Gemini's C2PA provenance manifest)
// as samples: a click before every sentence and static after it. The inner
// file is the service's own and intact, so it is the one to play.
const unwrapNestedWav = (audio: ArrayBuffer): ArrayBuffer => {
  const bytes = new Uint8Array(audio);
  if (!isWav(bytes)) return audio;
  const view = new DataView(audio);
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4, true);
    const start = at + 8;
    if (fourCC(bytes, at) === 'data') {
      const inner = bytes.subarray(start, start + size);
      if (!isWav(inner)) return audio;
      const innerLength = 8 + new DataView(inner.buffer, inner.byteOffset).getUint32(4, true);
      return inner.slice(0, innerLength).buffer;
    }
    at = start + size + (size & 1);
  }
  return audio;
};

export interface QuickReadSpeechObserver {
  onSubmitted(chars: number): void;
  onDefinitiveError(): void;
  dispatchHttp?(url: string, request: RequestInit, chars: number): Promise<Response>;
}

export class OpenAICompatibleSpeechProvider implements SpeechProvider {
  readonly id = CUSTOM_TTS_PROVIDER_ID;
  readonly label = 'Custom TTS';
  readonly cacheable = true;

  // `getServices`: the enabled services, read on every call so edits apply
  // without restarting Read Aloud. `isAllowed`: the premium gate.
  constructor(
    readonly getServices: () => CustomTTSService[],
    private readonly isAllowed: () => Promise<boolean>,
  ) {}

  async init(): Promise<boolean> {
    return this.getServices().length > 0 && (await this.isAllowed());
  }

  // Each service's list once known in this session. A service whose request
  // failed with no list saved is asked again on the next call (the voice list
  // opening), so a timeout as Read Aloud starts doesn't leave OpenAI's voices
  // standing in for the whole session.
  #lists = new Map<string, ListedVoice[]>();
  #offlineKeys = new Set<string>();
  #authStateByKey = new Map<string, 'missing_key' | 'invalid_key'>();
  #catalogGeneration = getCustomTTSCatalogGeneration();

  #syncCatalogGeneration(): boolean {
    const current = getCustomTTSCatalogGeneration();
    if (this.#catalogGeneration === current) return false;
    this.#lists.clear();
    this.#offlineKeys.clear();
    this.#authStateByKey.clear();
    this.#catalogGeneration = current;
    return true;
  }

  // The voices a service offers: the names typed for it, else the list it gives.
  async #serviceVoices(
    service: CustomTTSService,
    force = false,
    preferSavedAfterSync = false,
  ): Promise<ListedVoice[]> {
    const typed = service.voices?.split(',').flatMap((name) => name.trim() || []);
    if (typed?.length) return typed.map((name) => ({ name }));
    if (isMiMoService(service)) return MIMO_VOICES;
    if (isFishService(service)) return FISH_VOICES;
    const key = `${service.id} ${service.baseUrl}`;

    if (isDirectMiniMaxService(service)) {
      if (!service.apiKey?.trim()) {
        this.#authStateByKey.set(key, 'missing_key');
        this.#offlineKeys.delete(key);
        this.#lists.delete(key);
        clearSavedVoices(service);
        return [];
      }
      if (!force) {
        const known = this.#lists.get(key);
        const hasAuthError = this.#authStateByKey.has(key);
        if (known && !this.#offlineKeys.has(key) && !hasAuthError) return known;
        if (preferSavedAfterSync) {
          const synced = savedVoices(service);
          if (synced !== null && synced.length > 0) {
            this.#authStateByKey.delete(key);
            this.#offlineKeys.delete(key);
            this.#lists.set(key, synced);
            return synced;
          }
        }
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DIRECT_MINIMAX_VOICE_LIST_TIMEOUT_MS);
      const result = await requestDirectMiniMaxVoices(service, controller.signal).finally(() =>
        clearTimeout(timer),
      );
      if (result.status === 'missing_key' || result.status === 'invalid_key') {
        this.#authStateByKey.set(key, result.status);
        this.#offlineKeys.delete(key);
        this.#lists.delete(key);
        clearSavedVoices(service);
        return [];
      }
      if (result.status === 'ok') {
        this.#authStateByKey.delete(key);
        this.#offlineKeys.delete(key);
        saveVoices(service, result.voices);
        this.#lists.set(key, result.voices);
        return result.voices;
      }
      this.#authStateByKey.delete(key);
      this.#offlineKeys.add(key);
      const cached = savedVoices(service);
      if (cached !== null) {
        this.#lists.set(key, cached);
        return cached;
      }
      this.#lists.delete(key);
      return [];
    }

    if (!force) {
      const known = this.#lists.get(key);
      if (known && !this.#offlineKeys.has(key)) return known;
      if (preferSavedAfterSync) {
        const synced = savedVoices(service);
        if (synced !== null) {
          this.#lists.set(key, synced);
          return synced;
        }
      }
    }
    const listed = await requestVoiceList(service, force);
    if (listed !== null) {
      this.#offlineKeys.delete(key);
      saveVoices(service, listed);
      this.#lists.set(key, listed);
      return listed;
    }
    if (isLocalTTSHubService(service)) {
      this.#offlineKeys.add(key);
      const cached = savedVoices(service);
      if (cached !== null) {
        this.#lists.set(key, cached);
        return cached;
      }
      this.#lists.delete(key);
      return [];
    }
    const voices = savedVoices(service);
    if (!voices) return standardVoices(service);
    this.#lists.set(key, voices);
    return voices;
  }

  #mapVoices(services: CustomTTSService[], lists: ListedVoice[][]): TTSVoice[] {
    return services.flatMap((service, i) =>
      lists[i]!.map((voice) => {
        const gender = voiceGender(voice);
        return {
          id: customVoiceId(service.id, voice.name),
          name: voice.label ?? voice.name,
          literalName: true,
          lang: voiceLang(voice),
          ...(gender && { gender }),
          ...(voice.version && { version: voice.version }),
        };
      }),
    );
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    return this.refreshVoices(false);
  }

  async refreshVoices(force = true): Promise<TTSVoice[]> {
    if (!(await this.init())) return [];
    const syncedFromOtherInstance = !force && this.#syncCatalogGeneration();
    if (force) {
      this.#lists.clear();
      this.#offlineKeys.clear();
      this.#authStateByKey.clear();
    }
    const services = this.getServices();
    const lists = await Promise.all(
      services.map((service) => this.#serviceVoices(service, force, syncedFromOtherInstance)),
    );
    if (force) {
      this.#catalogGeneration = notifyCustomTTSVoicesRefreshed();
    }
    return this.#mapVoices(services, lists);
  }

  groupVoices(voices: TTSVoice[]): Omit<TTSVoicesGroup, 'disabled'>[] {
    return this.getServices().map((service) => {
      const key = `${service.id} ${service.baseUrl}`;
      const authState = this.#authStateByKey.get(key);
      return {
        id: `${this.id}:${service.id}`,
        name: service.name,
        literalName: true,
        customServiceId: service.id,
        voices: voices.filter((voice) => voice.id.startsWith(`${service.id}:`)),
        ...(this.#offlineKeys.has(key) ? { offline: true } : {}),
        ...(authState === 'missing_key' ? { missingApiKey: true } : {}),
        ...(authState === 'invalid_key' ? { invalidApiKey: true } : {}),
      };
    });
  }

  #voiceVersion(service: CustomTTSService, voice: string): string | undefined {
    this.#syncCatalogGeneration();
    const key = `${service.id} ${service.baseUrl}`;
    const fromSession = this.#lists.get(key)?.find((entry) => entry.name === voice)?.version;
    if (fromSession) return fromSession;
    return savedVoices(service)?.find((entry) => entry.name === voice)?.version;
  }

  voiceVersion(voiceId: string): string | undefined {
    const resolved = this.#resolve(voiceId);
    return resolved ? this.#voiceVersion(resolved.service, resolved.voice) : undefined;
  }

  cacheScope(req: SpeechSynthesisRequest): string {
    const resolved = this.#resolve(req.voice);
    const service = resolved?.service;
    // Only a non-MP3 format or explicit voice version joins the key, so
    // existing MP3 caches without versions stay valid.
    const format = service?.responseFormat;
    const version = resolved ? this.#voiceVersion(resolved.service, resolved.voice) : undefined;
    return JSON.stringify([
      service?.baseUrl,
      service?.model,
      service?.instructions,
      ...(format && format !== 'mp3' ? [format] : []),
      ...(version ? [`v:${version}`] : []),
    ]);
  }

  inspectServiceState(serviceId: string): {
    enabled: boolean;
    offline: boolean;
    localOnly: boolean;
  } {
    const services = this.getServices();
    const service = services.find((s) => s.id === serviceId);
    const localOnly =
      isLocalOnlyServiceId(serviceId, services) ||
      !!TTSUtils.isRememberedLocalOnlyService?.(serviceId);
    if (!service) {
      return { enabled: false, offline: false, localOnly };
    }
    const key = `${service.id} ${service.baseUrl}`;
    return {
      enabled: true,
      offline: this.#offlineKeys.has(key),
      localOnly,
    };
  }

  getMaxSynthesisAttempts(voiceId: string): number | null {
    const resolved = this.#resolve(voiceId);
    if (!resolved) return null;
    if (
      isMiniMaxCustomService(resolved.service) ||
      isLocalOnlyCustomService(resolved.service) ||
      TTSUtils.isRememberedLocalOnlyService?.(resolved.service.id)
    ) {
      return 1;
    }
    return null;
  }

  getMaxLookaheadSentences(voiceId?: string): number | null {
    const lookaheadForService = (service: CustomTTSService): number | null => {
      if (isMiniMaxCustomService(service)) return MINIMAX_MAX_LOOKAHEAD_SENTENCES;
      if (isLoopbackUrl(service.baseUrl)) return LOOPBACK_MAX_LOOKAHEAD_SENTENCES;
      return null;
    };
    const services = this.getServices();
    if (voiceId) {
      const parsed = parseCustomVoiceId(voiceId);
      const serviceId = parsed?.serviceId ?? voiceId.replace(/:$/, '');
      const service = services.find((s) => s.id === serviceId);
      return service ? lookaheadForService(service) : null;
    }
    const preferredServiceId = TTSUtils.getPreferredCustomService?.();
    if (preferredServiceId) {
      const preferred = services.find((s) => s.id === preferredServiceId);
      if (preferred) {
        return lookaheadForService(preferred);
      }
    }
    if (services.length > 0 && services.every((s) => isMiniMaxCustomService(s))) {
      return MINIMAX_MAX_LOOKAHEAD_SENTENCES;
    }
    if (services.length > 0 && services.every((s) => isLoopbackUrl(s.baseUrl))) {
      return LOOPBACK_MAX_LOOKAHEAD_SENTENCES;
    }
    return null;
  }

  effectiveText(req: SpeechSynthesisRequest, service?: Readonly<CustomTTSService>): string {
    const resolved = service ? { service } : this.#resolve(req.voice);
    if (!resolved || (!isFishService(resolved.service) && !isElevenLabsService(resolved.service))) {
      return req.text;
    }
    return req.text
      .replace(/[[\]]/g, ' ')
      .replace(
        /<\/?(?!\p{L}[-/][\p{L}\p{N}]>)(\p{L}(?:[\p{L}\p{M}\p{N}_.'’/-]|:(?!\/)|&(?!&))*?[!?]*(?:\s+[\p{L}\p{N}][^\s<>]*?)?)\s*\/?>/gu,
        ' $1 ',
      );
  }

  synthesize(req: SpeechSynthesisRequest, signal: AbortSignal): Promise<SpeechSynthesisResult> {
    return this.#synthesize(req, signal);
  }

  async synthesizeQuickRead(
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
    observer: QuickReadSpeechObserver,
    service: Readonly<CustomTTSService>,
    voiceVersion?: string,
  ): Promise<SpeechSynthesisResult> {
    try {
      return await this.#synthesize(req, signal, observer, service, voiceVersion);
    } catch (error) {
      if (error instanceof TTSVoiceFatalError) {
        throw new TTSVoiceFatalError(error.code, error.code, {
          localOnly: error.localOnly,
          status: error.status,
        });
      }
      throw new Error('speech_request_failed');
    }
  }

  async #synthesize(
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
    quickRead?: QuickReadSpeechObserver,
    frozenService?: Readonly<CustomTTSService>,
    voiceVersion?: string,
  ): Promise<SpeechSynthesisResult> {
    const parsedVoice = parseCustomVoiceId(req.voice);
    const resolved = frozenService
      ? parsedVoice?.serviceId === frozenService.id
        ? { service: frozenService, voice: parsedVoice.voice }
        : null
      : this.#resolve(req.voice);
    if (!resolved) {
      const parsed = parseCustomVoiceId(req.voice);
      if (parsed && this.inspectServiceState(parsed.serviceId).localOnly) {
        throw new TTSVoiceFatalError(
          'local_service_disabled',
          `Local TTS service "${parsed.serviceId}" is disabled or removed`,
          { serviceId: parsed.serviceId, voiceId: req.voice, localOnly: true },
        );
      }
      throw new SpeechSynthesisPermanentError('unknown_voice');
    }
    if (signal.aborted) throw abortError();
    const { service, voice } = resolved;
    const isLocalOnly =
      isLocalOnlyCustomService(service) ||
      (!frozenService && !!TTSUtils.isRememberedLocalOnlyService?.(service.id));
    const isMiniMax = isMiniMaxCustomService(service);
    const isDirectMiniMax = isDirectMiniMaxService(service);
    const isMiMo = isMiMoService(service);
    const isFish = isFishService(service);
    const isElevenLabs = isElevenLabsService(service);
    if (isDirectMiniMax && !service.apiKey?.trim()) {
      throw new TTSVoiceFatalError(
        'minimax_credentials_missing',
        `${service.name}: MiniMax API key is not configured`,
        { serviceId: service.id, voiceId: req.voice, localOnly: false },
      );
    }
    const synthesisKey =
      isMiniMax && !quickRead
        ? computeTTSCacheKey(`${this.id}#${this.cacheScope(req)}`, req)
        : null;
    if (synthesisKey) {
      const priorFailure = getAmbiguousBillingFailure(synthesisKey);
      if (priorFailure) throw priorFailure;
    }
    const throwAmbiguousMiniMaxError = (
      code: TTSFatalErrorCode,
      message: string,
      details: { status?: number } = {},
    ): never => {
      const fatal = new TTSVoiceFatalError(code, message, {
        serviceId: service.id,
        voiceId: req.voice,
        status: details.status,
        localOnly: false,
        billingFailureKey: synthesisKey ?? undefined,
      });
      if (synthesisKey) recordAmbiguousBillingFailure(synthesisKey, fatal);
      throw fatal;
    };
    // Follow the caller's signal only while the request is in flight: tauriFetch
    // rejects unhandled when a finished request is aborted.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const body = isMiMo
        ? {
            model: service.model,
            messages: [
              ...(service.instructions ? [{ role: 'user', content: service.instructions }] : []),
              { role: 'assistant', content: req.text },
            ],
            audio: { format: 'mp3', voice },
          }
        : {
            model: service.model,
            input: req.text,
            voice,
            ...(service.responseFormat !== 'none' && {
              response_format: service.responseFormat ?? 'mp3',
            }),
            ...(service.instructions ? { instructions: service.instructions } : {}),
          };
      // Fish and ElevenLabs take text in square brackets as a direction for the
      // voice (`[whispers]`) and a word or two in angle brackets as markup
      // (`<break/>`), but in a book it is text to read. Anything else between
      // `<` and `>` is read as it is, as in `x<y, then z>w` and `x<y-z>w`.
      const text = this.effectiveText(req, service);
      const targetUrl = speechEndpoint(service, encodeURIComponent(voice));
      if (isLocalOnly) {
        assertLocalOnlyDispatchUrl(service, targetUrl, req.voice);
      } else if (isDirectMiniMax) {
        assertDirectMiniMaxHttps(service.baseUrl);
      }
      let res: Response;
      try {
        const fetchAudio = getAIFetch();
        const request: RequestInit = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders(service),
            // Fish's own route names its model without the `fish-audio/` prefix.
            ...(isFish && { model: service.model.replace(/^fish-audio\//, '') }),
          },
          body: JSON.stringify(
            isFish
              ? { text, reference_id: voice, format: 'mp3' }
              : isElevenLabs
                ? { text, model_id: service.model }
                : isDirectMiniMax
                  ? buildDirectMiniMaxSpeechBody(service, voice, req.text)
                  : body,
          ),
          signal: controller.signal,
          ...(isLocalOnly || isDirectMiniMax || quickRead
            ? ({ redirect: 'error' as RequestRedirect, maxRedirections: 0 } as RequestInit)
            : {}),
        };
        if (signal.aborted) throw abortError();
        if (quickRead?.dispatchHttp && !isLocalOnly) {
          res = await quickRead.dispatchHttp(targetUrl, request, text.length);
        } else {
          quickRead?.onSubmitted(text.length);
          res = await fetchAudio(targetUrl, request);
        }
      } catch (err) {
        if (err instanceof TTSVoiceFatalError) throw err;
        if (signal.aborted) throw abortError();
        if (isLocalOnly) {
          const errMsg = err instanceof Error ? err.message : String(err ?? '');
          if (/redirect/i.test(errMsg)) {
            throw new TTSVoiceFatalError(
              'local_privacy_blocked',
              `${service.name}: blocked redirect on local-only TTS service`,
              { serviceId: service.id, voiceId: req.voice, localOnly: true },
            );
          }
          throw new TTSVoiceFatalError(
            'local_hub_unreachable',
            `${service.name}: local TTS hub is unreachable`,
            { serviceId: service.id, voiceId: req.voice, localOnly: true },
          );
        }
        if (isMiniMax) {
          throwAmbiguousMiniMaxError(
            'upstream_timeout',
            `${service.name}: upstream request failed or timed out`,
          );
        }
        throw new Error('speech_transport_failed');
      }
      if (isLocalOnly && res.status >= 300 && res.status < 400) {
        throw new TTSVoiceFatalError(
          'local_privacy_blocked',
          `${service.name}: blocked HTTP ${res.status} redirect on local-only TTS service`,
          { serviceId: service.id, voiceId: req.voice, status: res.status, localOnly: true },
        );
      }
      if ((isDirectMiniMax || quickRead) && res.status >= 300 && res.status < 400) {
        throwAmbiguousMiniMaxError(
          'service_error',
          `${service.name}: blocked HTTP ${res.status} redirect on direct MiniMax request`,
          { status: res.status },
        );
      }
      if (isLocalOnly && res.url) {
        assertLocalOnlyDispatchUrl(service, res.url, req.voice);
      }
      if (!res.ok) {
        if ([400, 401, 403, 404, 405, 413, 415, 422].includes(res.status)) {
          quickRead?.onDefinitiveError();
        }
        let errorCode: unknown;
        if (isLocalOnly || isMiniMax) {
          try {
            const body = (await res.json()) as { error?: { code?: unknown } };
            errorCode = body?.error?.code;
          } catch {
            // Only the known codes below may leave this response boundary.
          }
        }
        if (!isLocalOnly && !isMiniMax) await res.body?.cancel().catch(() => {});
        const message = 'TTS HTTP ' + res.status;
        if (res.status === 404 && errorCode === 'unknown_voice') {
          throw new TTSVoiceFatalError('unknown_voice', message, {
            serviceId: service.id,
            voiceId: req.voice,
            status: res.status,
            localOnly: isLocalOnly,
          });
        }
        if (
          res.status === 504 ||
          errorCode === 'minimax_upstream_timeout' ||
          (isMiniMax && res.status === 408)
        ) {
          if (isMiniMax) {
            throwAmbiguousMiniMaxError('upstream_timeout', message, { status: res.status });
          }
          throw new TTSVoiceFatalError('upstream_timeout', message, {
            serviceId: service.id,
            voiceId: req.voice,
            status: res.status,
            localOnly: isLocalOnly,
          });
        }
        if (FATAL_STATUSES.has(res.status)) {
          if (isDirectMiniMax && (res.status === 401 || res.status === 403)) {
            const serviceKey = `${service.id} ${service.baseUrl}`;
            this.#authStateByKey.set(serviceKey, 'invalid_key');
            this.#lists.delete(serviceKey);
            clearSavedVoices(service);
            notifyCustomTTSVoicesRefreshed();
            throw new TTSVoiceFatalError('minimax_credentials_invalid', message, {
              serviceId: service.id,
              voiceId: req.voice,
              status: res.status,
              localOnly: false,
            });
          }
          if (isLocalOnly) {
            throw new TTSVoiceFatalError('service_error', message, {
              serviceId: service.id,
              voiceId: req.voice,
              status: res.status,
              localOnly: true,
            });
          }
          throw new SpeechSynthesisFatalError(message);
        }
        if (isLocalOnly && (res.status >= 500 || TRANSIENT_STATUSES.has(res.status))) {
          throw new TTSVoiceFatalError('local_hub_unreachable', message, {
            serviceId: service.id,
            voiceId: req.voice,
            status: res.status,
            localOnly: true,
          });
        }
        if (isMiniMax && (res.status >= 500 || TRANSIENT_STATUSES.has(res.status))) {
          throwAmbiguousMiniMaxError('service_error', message, { status: res.status });
        }
        if (res.status < 500 && !TRANSIENT_STATUSES.has(res.status)) {
          throw new SpeechSynthesisPermanentError(message);
        }
        throw new Error(message);
      }
      if (
        isLocalOnly &&
        voiceVersion &&
        (res.headers.get('X-TTS-Voice-Version') !== voiceVersion ||
          res.headers.get('X-TTS-Voice') !== voice)
      ) {
        await res.body?.cancel().catch(() => {});
        throw new TTSVoiceFatalError('unknown_voice', 'Local voice version changed', {
          serviceId: service.id,
          voiceId: req.voice,
          localOnly: true,
        });
      }
      if (isFish || isElevenLabs) {
        try {
          return isFish ? await decodeFishStream(res, text) : await decodeElevenLabs(res, text);
        } catch (error) {
          if (signal.aborted) throw abortError();
          if (error instanceof EmptySpeechResponseError) throw error;
          throw new Error('speech_response_invalid');
        }
      }
      if (isDirectMiniMax) {
        try {
          const jsonBody = await res.json();
          const audio = decodeDirectMiniMaxSpeechResponse(jsonBody, service, req.voice);
          return { audio, boundaries: [] };
        } catch (err) {
          if (err instanceof TTSVoiceFatalError) {
            if (err.code === 'minimax_credentials_invalid') {
              quickRead?.onDefinitiveError();
              const serviceKey = `${service.id} ${service.baseUrl}`;
              this.#authStateByKey.set(serviceKey, 'invalid_key');
              this.#lists.delete(serviceKey);
              clearSavedVoices(service);
              notifyCustomTTSVoicesRefreshed();
            }
            throw new TTSVoiceFatalError(err.code, err.code, {
              serviceId: service.id,
              voiceId: req.voice,
              localOnly: false,
            });
          }
          if (signal.aborted) throw abortError();
          throwAmbiguousMiniMaxError(
            'upstream_timeout',
            `${service.name}: MiniMax response stream interrupted or invalid`,
            { status: res.status },
          );
        }
      }
      try {
        const rawAudio = isMiMo ? await decodeMiMoAudio(res) : await res.arrayBuffer();
        const declaredLength = Number(res.headers?.get?.('content-length') ?? '');
        if (
          !isMiMo &&
          Number.isFinite(declaredLength) &&
          declaredLength > 0 &&
          rawAudio.byteLength < declaredLength
        ) {
          throw new Error(
            `Truncated audio response (${rawAudio.byteLength}/${declaredLength} bytes)`,
          );
        }
        const audio = isMiMo ? rawAudio : unwrapNestedWav(rawAudio);
        if (audio.byteLength === 0) {
          throw new Error('Empty audio response');
        }
        const bytes = new Uint8Array(audio);
        if (isWav(bytes)) {
          if (bytes.length < 44) {
            throw new Error('Truncated WAV header');
          }
          const riffSize = new DataView(audio).getUint32(4, true);
          if (riffSize > 36 && riffSize < 0x7fffffff && bytes.length < 8 + riffSize) {
            throw new Error(`Truncated WAV payload (${bytes.length}/${8 + riffSize} bytes)`);
          }
        }
        return { audio, boundaries: [] };
      } catch (error) {
        if (signal.aborted) throw abortError();
        if (error instanceof EmptySpeechResponseError) throw error;
        if (isMiniMax) {
          throwAmbiguousMiniMaxError(
            'upstream_timeout',
            `${service.name}: audio stream interrupted or incomplete`,
            { status: res.status },
          );
        }
        if (isLocalOnly) {
          throw new TTSVoiceFatalError(
            'local_hub_unreachable',
            `${service.name}: local audio stream interrupted or incomplete`,
            {
              serviceId: service.id,
              voiceId: req.voice,
              status: res.status,
              localOnly: true,
            },
          );
        }
        throw new Error('speech_response_invalid');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  #resolve(voiceId: string): { service: CustomTTSService; voice: string } | null {
    const sep = voiceId.indexOf(':');
    if (sep < 0) return null;
    const service = this.getServices().find((s) => s.id === voiceId.slice(0, sep));
    return service ? { service, voice: voiceId.slice(sep + 1) } : null;
  }
}
