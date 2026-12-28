import { NativeAudioPlayer } from './NativeAudioPlayer';
import { TTSClient, TTSCapabilities, TTSMessageEvent, VoiceSwitchTarget } from './TTSClient';
import { TTSWordBoundary } from '@/libs/edgeTTS';
import { MULTILINGUAL_LANG, TTSGranularity, TTSMark, TTSVoice } from './types';
import { AppService } from '@/types/system';
import { speechLangCode } from '@/utils/lang';
import { parseSSMLMarks } from '@/utils/ssml';
import type { TTSController } from './TTSController';
import { TTSUtils } from './TTSUtils';
import type { SentencePart } from './TTSDownloader';
import { groupProviderVoices, offersVoice } from './voiceGroups';
import { alignBoundariesToSpeech, findBoundaryIndexAtTime } from './wordHighlight';
import { applyEdgeFade, findSpeechBounds } from './pcm';
import { timeStretchInWorker } from './timeStretchWorker';
import { DEFAULT_PARAGRAPH_GAP_SEC, DEFAULT_SENTENCE_GAP_SEC, gapAfterSentence } from './gap';
import {
  calibrateVoiceRate,
  estimateSentenceSeconds,
  recordMeasuredDuration,
  recordParts,
  recordProvisionalDuration,
} from './ttsDuration';
import { CachingProvider, type SectionMark } from './providers/cache';
import {
  SpeechProvider,
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
} from './providers/types';
import { TTSVoiceFatalError } from './localVoicePrivacy';
import { TTSAudioBuffer, WebAudioPlayer, WebAudioPlayerEvent } from './WebAudioPlayer';

// The generic buffered TTS client: one SpeechProvider synthesizes compressed
// audio + word boundaries, and everything engine-independent lives here —
// the scheduler with backpressure, decode/trim/time-stretch (web path), native raw
// playout (iOS), word tracking against the player's media clock, preload,
// and duration bookkeeping. A new engine is just a new SpeechProvider.
//
// Playback pipeline: synthesize MP3 (cached at rate 1.0) -> decode -> trim
// silence -> time-stretch (Sonic) to the playback rate -> schedule gaplessly on
// the shared AudioContext. Marks are dispatched when a chunk becomes AUDIBLE
// (player chunk-start events ride source onended, which keeps working with
// the screen off), not when it is fetched — schedule-ahead would otherwise
// run foliate's mark cursor ahead of the voice and break prev/next/resume.

export { DEFAULT_SENTENCE_GAP_SEC };
const TICKS_PER_SECOND = 10_000_000;

// How many consecutive unreachable sentences (offline with nothing cached, or
// a persistent service failure) to skip before stopping. A cached chapter
// whose heading is uncached still plays: the heading skips, the cached body
// resets the count. A wholly-uncached run stops instead of racing to the end.
const MAX_CONSECUTIVE_SKIPS = 3;

// Windowed providers (SpeechProvider.prefetch) are told about upcoming marks so
// they can synthesize several per request, minutes ahead: a GPU worker is
// slower than playback for a long sentence, and unheard audio after a stop or
// seek costs little next to an audible stall. The lookahead covers the current
// paragraph; preloads give each upcoming paragraph its first minute.
const PREFETCH_AHEAD_MARKS = 32;
const PREFETCH_AHEAD_SEC = 180;
const PRELOAD_AHEAD_SEC = 60;
const MAX_PREPARED_CHUNKS = 8;
// Bounded in-memory rate-1.0 audio fallback when no CachingProvider wraps the
// provider (e.g. disk cache disabled): guarantees speed adjustments (0.5x-3.0x)
// re-stretch client-side with 0 extra synthesis calls.
const SESSION_AUDIO_CACHE_BYTES = 8 * 1024 * 1024;

interface PreparedChunk {
  buffer: TTSAudioBuffer;
  trimStartSec: number;
  trimmedDurationSec: number;
}

interface ChunkMeta {
  mark: TTSMark;
  sentenceOrdinal: number;
  readingVoiceId: string;
  boundaries: TTSWordBoundary[];
  trimStartSec: number;
  trimmedDurationSec: number;
  // The exact synthesis request, for manifest key recording at chunk-start.
  req: SpeechSynthesisRequest;
  // False if native enqueue failed after pushing metadata so skip tracking
  // still advances the lookahead gate.
  enqueued?: boolean;
}

interface LookaheadGate {
  audibleOrdinal: number;
  skippedOrdinals: Set<number>;
  waiters: Set<() => void>;
  effectiveAhead(sentenceOrdinal: number): number;
  notify(): void;
}

type SpeakQueueEvent =
  | { kind: 'chunk-start'; index: number }
  | { kind: 'chunk-skip'; markName: string }
  | { kind: 'session-end' }
  | { kind: 'error'; message: string; error?: unknown };

class AsyncQueue<T> {
  #items: T[] = [];
  #resolvers: Array<(item: T) => void> = [];

  push(item: T): void {
    const resolve = this.#resolvers.shift();
    if (resolve) resolve(item);
    else this.#items.push(item);
  }

  next(): Promise<T> {
    const item = this.#items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => this.#resolvers.push(resolve));
  }
}

export class BufferedTTSClient implements TTSClient {
  name: string;
  initialized = false;
  controller?: TTSController;
  appService?: AppService | null;

  protected readonly provider: SpeechProvider;
  protected voices: TTSVoice[] = [];
  #primaryLang = 'en';
  #speakingLang = '';
  #currentVoiceId = '';
  #audibleVoiceId: string | null = null;
  #pausedAudibleVoiceId: string | null = null;
  // In-memory target voice used while a playing voice switch is loading so
  // synthesis targets the clicked voice without prematurely mutating TTSUtils.
  #pendingVoiceTarget: VoiceSwitchTarget | null = null;
  // Explicit global default voice armed at session init until an in-session switch.
  #explicitDefaultVoice: VoiceSwitchTarget | null = null;
  #lockedServiceId: string | null = null;
  #downloadVoice?: { lang: string; id: string };
  #rate = 1.0;
  #pitch = 1.0;
  #volume = 1.0;
  #sentenceGapSec = DEFAULT_SENTENCE_GAP_SEC;
  #paragraphGapSec = DEFAULT_PARAGRAPH_GAP_SEC;

  // iOS plays natively (app-process AVPlayer): audio in the app's own audio
  // session makes Now Playing, pause-slot retention, AirPods routing, and the
  // mute switch behave like a music app — the WebAudio path renders in
  // WebKit's GPU process under a session the app cannot own. Everywhere else
  // the gapless time-stretched WebAudio pipeline stays.
  #player: WebAudioPlayer | NativeAudioPlayer;
  #activeGeneration: number | null = null;
  #activeQueue: AsyncQueue<SpeakQueueEvent> | null = null;
  #chunkMeta: ChunkMeta[] = [];
  #audibleMarkName: string | null = null;
  #markParts = new Map<string, TTSMark[]>();
  #isPlaying = false;
  #wordTrackingRafId: number | null = null;
  // Run of consecutive unreachable sentences (offline misses / persistent
  // failures) in the current session. Reset by any successful chunk; persists
  // across auto-advanced sections so a wholly-uncached run stops instead of
  // skipping to the end. A user-initiated restart builds a fresh client, so it
  // starts at 0 there too.
  #consecutiveSkips = 0;
  // Upcoming paragraphs' first sentences, decoded and time-stretched while the
  // current one plays, in reading order (see #prepareAhead).
  #preparedChunks = new Map<string, Promise<PreparedChunk>>();
  // The prepared key of the playing paragraph's first sentence: no longer ahead.
  #playingParagraphKey: string | null = null;
  // Rate-1.0 raw audio of the active utterance kept across client-side speed
  // changes when no CachingProvider wraps the provider (disk cache disabled).
  #sessionAudioCache = new Map<string, { data: ArrayBuffer; boundaries: TTSWordBoundary[] }>();
  #sessionAudioCacheBytes = 0;
  // Bounded one-shot store for cross-paragraph preloaded audio when disk cache
  // is disabled so live playback consumes preloaded MiniMax/custom audio
  // without issuing a second paid upstream synthesis call.
  #preloadedSessionAudio = new Map<string, { data: ArrayBuffer; boundaries: TTSWordBoundary[] }>();
  #preloadedSessionAudioBytes = 0;
  // In-flight request coalescing when disk cache is disabled: lets live
  // playback join an already-running cross-paragraph preload for the exact
  // same synthesis key (with refcounted per-caller AbortSignal isolation so
  // preload handover abort never cancels live playback or double-bills).
  #inflightSessionAudio = new Map<
    string,
    {
      controller: AbortController;
      callers: number;
      consumedByPlayback: boolean;
      promise: Promise<{ data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined>;
    }
  >();
  #reuseSessionAudioAfterRateChange = false;

  constructor(
    provider: SpeechProvider,
    controller?: TTSController,
    appService?: AppService | null,
  ) {
    this.provider = provider;
    this.name = provider.id;
    this.controller = controller;
    this.appService = appService;
    this.#player = appService?.isIOSApp ? new NativeAudioPlayer() : new WebAudioPlayer();
    this.#volume = TTSUtils.getVolume?.() ?? 1;
    if (this.#player instanceof WebAudioPlayer) {
      this.#player.setVolume?.(this.#volume);
    }
  }

  async init(): Promise<boolean> {
    this.voices = await this.provider.getAllVoices();
    this.initialized = await this.provider.init();
    return this.initialized;
  }

  async initWithForceRefresh(): Promise<boolean> {
    this.voices = this.provider.refreshVoices
      ? await this.provider.refreshVoices(true)
      : await this.provider.getAllVoices();
    this.initialized = await this.provider.init();
    return this.initialized;
  }

  // Lists the provider's voices again, for a list that failed to load at init
  // or when the user requests an explicit force refresh (`force = true`).
  async refreshVoices(force = false): Promise<TTSVoice[]> {
    this.voices = this.provider.refreshVoices
      ? await this.provider.refreshVoices(force)
      : await this.provider.getAllVoices();
    // Evict pre-decoded chunks so updated voice versions / reference audio
    // take effect immediately instead of playing stale decoded buffers.
    this.#preparedChunks.clear();
    if (force) {
      this.#sessionAudioCache.clear();
      this.#sessionAudioCacheBytes = 0;
      this.#preloadedSessionAudio.clear();
      this.#preloadedSessionAudioBytes = 0;
      this.#inflightSessionAudio.clear();
    }
    return this.getAllVoices();
  }

  #sessionCacheKey(req: SpeechSynthesisRequest): string {
    const scope = this.provider.cacheScope?.(req) ?? '';
    return JSON.stringify([
      this.provider.id,
      scope,
      req.lang,
      req.voice,
      req.pitch,
      req.text.replace(/\s+/g, ' ').trim(),
    ]);
  }

  #rememberSessionAudio(key: string, audio: ArrayBuffer, boundaries: TTSWordBoundary[]): void {
    const prev = this.#sessionAudioCache.get(key);
    if (prev) this.#sessionAudioCacheBytes -= prev.data.byteLength;
    this.#sessionAudioCache.delete(key);
    this.#sessionAudioCache.set(key, { data: audio.slice(0), boundaries });
    this.#sessionAudioCacheBytes += audio.byteLength;
    for (const [oldest, entry] of this.#sessionAudioCache) {
      if (this.#sessionAudioCacheBytes <= SESSION_AUDIO_CACHE_BYTES) break;
      this.#sessionAudioCache.delete(oldest);
      this.#sessionAudioCacheBytes -= entry.data.byteLength;
    }
  }

  #rememberPreloadedAudio(key: string, audio: ArrayBuffer, boundaries: TTSWordBoundary[]): void {
    if (audio.byteLength > SESSION_AUDIO_CACHE_BYTES) return;
    const prev = this.#preloadedSessionAudio.get(key);
    if (prev) this.#preloadedSessionAudioBytes -= prev.data.byteLength;
    this.#preloadedSessionAudio.delete(key);
    this.#preloadedSessionAudio.set(key, { data: audio.slice(0), boundaries });
    this.#preloadedSessionAudioBytes += audio.byteLength;
    for (const [oldest, entry] of this.#preloadedSessionAudio) {
      if (this.#preloadedSessionAudioBytes <= SESSION_AUDIO_CACHE_BYTES) break;
      this.#preloadedSessionAudio.delete(oldest);
      this.#preloadedSessionAudioBytes -= entry.data.byteLength;
    }
  }

  #consumePreloadedAudio(
    key: string,
  ): { data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined {
    const hit = this.#preloadedSessionAudio.get(key);
    if (!hit) return undefined;
    this.#preloadedSessionAudio.delete(key);
    this.#preloadedSessionAudioBytes = Math.max(
      0,
      this.#preloadedSessionAudioBytes - hit.data.byteLength,
    );
    return { data: hit.data.slice(0), boundaries: hit.boundaries };
  }

  // Synthesis requests fail intermittently (network transports); retry a few
  // times before giving up so a single transient failure doesn't stall
  // playback. SpeechSynthesisPermanentError is permanent for a given
  // sentence, so it rethrows immediately for the caller's skip path.
  // Non-idempotent billed cloud engines (MiniMax) and strict local-only engines
  // configure max attempts = 1 via getMaxSynthesisAttempts to prevent retries.
  #synthesizeWithRetry = async (
    lang: string,
    text: string,
    voiceId: string,
    signal: AbortSignal,
    maxAttempts = 3,
    recordForRateChange = false,
    fromPreload = false,
  ): Promise<{ data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined> => {
    const req: SpeechSynthesisRequest = { lang, text, voice: voiceId, pitch: this.#pitch };
    const useSessionFallback =
      !(this.provider instanceof CachingProvider) && this.provider.cacheable !== false;
    const cacheKey = useSessionFallback ? this.#sessionCacheKey(req) : null;
    if (cacheKey && !fromPreload) {
      const preloadedHit = this.#consumePreloadedAudio(cacheKey);
      if (preloadedHit) {
        if (recordForRateChange) {
          this.#rememberSessionAudio(cacheKey, preloadedHit.data, preloadedHit.boundaries);
        }
        return preloadedHit;
      }
    }
    if (cacheKey && this.#reuseSessionAudioAfterRateChange) {
      const hit = this.#sessionAudioCache.get(cacheKey);
      if (hit) {
        return { data: hit.data.slice(0), boundaries: hit.boundaries };
      }
    }

    const providerMax = this.provider.getMaxSynthesisAttempts?.(voiceId);
    const effectiveMaxAttempts = providerMax != null ? Math.max(1, providerMax) : maxAttempts;

    const runSynthesisLoop = async (
      execSignal: AbortSignal,
    ): Promise<{ data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined> => {
      let lastError: unknown;
      for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
        if (execSignal.aborted) return undefined;
        try {
          // Rate is deliberately absent from the request: the provider
          // synthesizes at rate 1.0 and playout applies the playback rate.
          const { audio, boundaries } = await this.provider.synthesize(req, execSignal);
          return { data: audio, boundaries };
        } catch (err) {
          if (err instanceof SpeechSynthesisPermanentError) throw err;
          if (err instanceof SpeechSynthesisFatalError) throw err;
          // Stopped on purpose (stop, seek, voice change): not a failure.
          if (execSignal.aborted) return undefined;
          lastError = err;
          console.warn(`TTS synthesis attempt ${attempt}/${effectiveMaxAttempts} failed`, err);
          if (attempt < effectiveMaxAttempts && !execSignal.aborted) {
            await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
          }
        }
      }
      throw lastError;
    };

    if (!cacheKey) {
      return runSynthesisLoop(signal);
    }

    if (signal.aborted) return undefined;
    let entry = this.#inflightSessionAudio.get(cacheKey);
    if (!entry || entry.controller.signal.aborted) {
      const sharedController = new AbortController();
      const created = {
        controller: sharedController,
        callers: 0,
        consumedByPlayback: !fromPreload,
        promise: Promise.resolve(undefined) as Promise<
          { data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined
        >,
      };
      created.promise = runSynthesisLoop(sharedController.signal)
        .then((result) => {
          if (result && !created.consumedByPlayback && !sharedController.signal.aborted) {
            this.#rememberPreloadedAudio(cacheKey, result.data, result.boundaries);
          }
          return result;
        })
        .finally(() => {
          if (this.#inflightSessionAudio.get(cacheKey) === created) {
            this.#inflightSessionAudio.delete(cacheKey);
          }
        });
      // Prevent unhandled rejection if every caller aborts before settlement.
      created.promise.catch(() => {});
      this.#inflightSessionAudio.set(cacheKey, created);
      entry = created;
    } else if (!fromPreload) {
      entry.consumedByPlayback = true;
    }

    entry.callers += 1;
    let released = false;
    const releaseCaller = (aborted: boolean) => {
      if (released) return;
      released = true;
      entry.callers -= 1;
      if (aborted && entry.callers <= 0) {
        if (this.#inflightSessionAudio.get(cacheKey) === entry) {
          this.#inflightSessionAudio.delete(cacheKey);
        }
        entry.controller.abort();
      }
    };

    let onAbort: (() => void) | null = null;
    try {
      const result = await new Promise<
        { data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined
      >((resolve, reject) => {
        if (signal.aborted) {
          releaseCaller(true);
          resolve(undefined);
          return;
        }
        onAbort = () => {
          releaseCaller(true);
          resolve(undefined);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
          (val) => {
            if (signal.aborted) resolve(undefined);
            else resolve(val);
          },
          (err) => {
            if (signal.aborted) resolve(undefined);
            else reject(err);
          },
        );
      });
      if (!result || signal.aborted) return undefined;
      const copy = { data: result.data.slice(0), boundaries: result.boundaries };
      if (!fromPreload && recordForRateChange) {
        this.#rememberSessionAudio(cacheKey, copy.data, copy.boundaries);
      }
      return copy;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
      releaseCaller(signal.aborted);
    }
  };

  #recordDurations = (
    voiceId: string,
    text: string,
    boundaries: TTSWordBoundary[],
    trimmedDurationSec?: number,
  ) => {
    if (trimmedDurationSec !== undefined) {
      // Canonical: decode-time trimmed duration; also feeds the per-voice
      // speaking-rate calibration used by timeline estimates.
      recordMeasuredDuration(voiceId, text, trimmedDurationSec);
      calibrateVoiceRate(voiceId, text, trimmedDurationSec);
      return;
    }
    const last = boundaries[boundaries.length - 1];
    if (last) {
      recordProvisionalDuration(voiceId, text, (last.offset + last.duration) / TICKS_PER_SECOND);
    }
  };

  setLockedServiceId(serviceId: string | null): void {
    this.#lockedServiceId = serviceId;
    if (serviceId && this.#downloadVoice && !this.#downloadVoice.id.startsWith(`${serviceId}:`)) {
      this.#downloadVoice = undefined;
    }
  }

  getLockedServiceId(): string | null {
    return this.#lockedServiceId;
  }

  setPendingTargetVoice(target: VoiceSwitchTarget | null): void {
    this.#pendingVoiceTarget = target;
  }

  setExplicitDefaultVoice(target: VoiceSwitchTarget | null): void {
    this.#explicitDefaultVoice = target;
  }

  #matchesTarget(target: VoiceSwitchTarget | null, lang: string): string | null {
    if (!target?.voiceId) return null;
    if (target.lang === MULTILINGUAL_LANG) return target.voiceId;
    const targetCode = speechLangCode(target.lang);
    const reqCode = speechLangCode(lang);
    if (!targetCode || !reqCode || targetCode === reqCode) return target.voiceId;
    return null;
  }

  #matchesPendingTarget(lang: string): string | null {
    return this.#matchesTarget(this.#pendingVoiceTarget, lang);
  }

  #matchesExplicitDefault(lang: string): string | null {
    return this.#matchesTarget(this.#explicitDefaultVoice, lang);
  }

  // A library batch keeps the voice shown when it was queued, even if
  // playback changes the saved preference between sentences.
  async selectDownloadVoice(lang: string) {
    const id = await this.getVoiceIdFromLang(lang);
    if (!id) return;
    if (this.#lockedServiceId) {
      const state = this.provider.inspectServiceState?.(this.#lockedServiceId);
      if (state && !state.enabled) {
        throw new TTSVoiceFatalError(
          'local_service_disabled',
          `Local TTS service "${this.#lockedServiceId}" is disabled or removed`,
          { serviceId: this.#lockedServiceId, voiceId: id, localOnly: true },
        );
      }
      if (state?.offline) {
        throw new TTSVoiceFatalError(
          'local_hub_unreachable',
          `Local TTS service "${this.#lockedServiceId}" is unreachable`,
          { serviceId: this.#lockedServiceId, voiceId: id, localOnly: true },
        );
      }
    }
    this.#downloadVoice = { lang: speechLangCode(lang), id };
    return this.voices.find((voice) => voice.id === id);
  }

  #resolveLockedLocalVoice(lang: string, lockedServiceId: string): string {
    const state = this.provider.inspectServiceState?.(lockedServiceId);
    if (state && !state.enabled) {
      throw new TTSVoiceFatalError(
        'local_service_disabled',
        `Local TTS service "${lockedServiceId}" is disabled or removed`,
        { serviceId: lockedServiceId, localOnly: true },
      );
    }

    const prefix = `${lockedServiceId}:`;
    const serviceVoices = this.voices.filter((v) => v.id.startsWith(prefix) && !v.disabled);
    const code = speechLangCode(lang);
    const matchesLang = (v: TTSVoice) =>
      v.lang === MULTILINGUAL_LANG || (!!code && speechLangCode(v.lang) === code);

    const pendingVoice = this.#matchesPendingTarget(lang);
    const explicitDefault = this.#matchesExplicitDefault(lang);
    const preferredForLang = TTSUtils.getPreferredVoice(this.name, lang);
    const preferredMul = TTSUtils.getPreferredVoice(this.name, MULTILINGUAL_LANG);
    const preferred =
      (pendingVoice?.startsWith(prefix) ? pendingVoice : null) ??
      (this.#pendingVoiceTarget?.voiceId.startsWith(prefix)
        ? this.#pendingVoiceTarget.voiceId
        : null) ??
      (explicitDefault?.startsWith(prefix) ? explicitDefault : null) ??
      (this.#explicitDefaultVoice?.voiceId.startsWith(prefix)
        ? this.#explicitDefaultVoice.voiceId
        : null) ??
      (preferredForLang?.startsWith(prefix) ? preferredForLang : null) ??
      (preferredMul?.startsWith(prefix) ? preferredMul : null);

    if (preferred) {
      const listed = serviceVoices.find((v) => v.id === preferred);
      if (listed) {
        if (matchesLang(listed)) return listed.id;
        throw new TTSVoiceFatalError(
          'local_language_mismatch',
          `Local TTS service "${lockedServiceId}" has no voice for language "${lang}"`,
          { serviceId: lockedServiceId, voiceId: preferred, localOnly: true },
        );
      }
      if (state?.offline) {
        // Offline cold start / unreachable hub: return preferred ID so cache
        // hits can still replay and cache misses fail closed with local_hub_unreachable.
        return preferred;
      }
      if (!this.initialized) {
        throw new TTSVoiceFatalError(
          'local_service_disabled',
          `Local TTS service "${lockedServiceId}" is disabled or unavailable`,
          { serviceId: lockedServiceId, voiceId: preferred, localOnly: true },
        );
      }
      throw new TTSVoiceFatalError(
        'unknown_voice',
        `Selected local voice "${preferred}" is no longer available`,
        { serviceId: lockedServiceId, voiceId: preferred, status: 404, localOnly: true },
      );
    }

    const matchingVoices = serviceVoices.filter(matchesLang);
    if (matchingVoices.length > 0) {
      return matchingVoices[0]!.id;
    }

    if (serviceVoices.length === 0) {
      if (state?.offline) {
        if (this.#currentVoiceId.startsWith(prefix)) return this.#currentVoiceId;
        throw new TTSVoiceFatalError(
          'local_hub_unreachable',
          `Local TTS service "${lockedServiceId}" is unreachable`,
          { serviceId: lockedServiceId, localOnly: true },
        );
      }
      if (!this.initialized) {
        throw new TTSVoiceFatalError(
          'local_service_disabled',
          `Local TTS service "${lockedServiceId}" is disabled or unavailable`,
          { serviceId: lockedServiceId, localOnly: true },
        );
      }
      throw new TTSVoiceFatalError(
        'unknown_voice',
        `Local TTS service "${lockedServiceId}" has no available voices`,
        { serviceId: lockedServiceId, status: 404, localOnly: true },
      );
    }

    throw new TTSVoiceFatalError(
      'local_language_mismatch',
      `Local TTS service "${lockedServiceId}" has no voice for language "${lang}"`,
      { serviceId: lockedServiceId, localOnly: true },
    );
  }

  getVoiceIdFromLang = async (lang: string) => {
    if (this.#lockedServiceId) {
      return this.#resolveLockedLocalVoice(lang, this.#lockedServiceId);
    }
    if (this.#downloadVoice && speechLangCode(lang) === this.#downloadVoice.lang) {
      return this.#downloadVoice.id;
    }
    const pendingVoiceId = this.#matchesPendingTarget(lang);
    if (pendingVoiceId) {
      const listed = this.voices.find((v) => v.id === pendingVoiceId && !v.disabled);
      if (listed) return listed.id;
    }
    const explicitDefaultId = this.#matchesExplicitDefault(lang);
    if (explicitDefaultId) {
      const listed = this.voices.find((v) => v.id === explicitDefaultId && !v.disabled);
      if (listed) return listed.id;
    }
    // A multilingual voice is remembered under its own language and reads any.
    const preferredVoiceId =
      TTSUtils.getPreferredVoice(this.name, lang) ??
      TTSUtils.getPreferredVoice(this.name, MULTILINGUAL_LANG);
    // A voice the plan lacks (listed, disabled) is never spoken with.
    const preferredVoice = this.voices.find((v) => v.id === preferredVoiceId && !v.disabled);
    if (preferredVoice) return preferredVoice.id;

    // Every group: a provider grouping its voices (one group per custom
    // service) may have them in a later one.
    const availableVoices = (await this.getVoices(lang))
      .flatMap((group) => group.voices)
      .filter((v) => !v.disabled);
    const picked = this.provider.pickDefaultVoice?.(availableVoices);
    if (this.provider.sameLanguageVoicesOnly) return picked || availableVoices[0]?.id || '';
    return (
      picked ||
      availableVoices[0]?.id ||
      this.#currentVoiceId ||
      this.provider.fallbackVoiceId ||
      ''
    );
  };

  // The voice for a sentence, or for a part of one: its character's where this
  // engine reads the language with it, else the language's.
  #voiceFor = async (lang: string, roleVoice?: string) => {
    if (this.#lockedServiceId) {
      if (
        roleVoice &&
        roleVoice.startsWith(`${this.#lockedServiceId}:`) &&
        offersVoice(await this.getVoices(lang), roleVoice)
      ) {
        return roleVoice;
      }
      return this.getVoiceIdFromLang(lang);
    }
    return roleVoice && offersVoice(await this.getVoices(lang), roleVoice)
      ? roleVoice
      : this.getVoiceIdFromLang(lang);
  };

  async *speak(ssml: string, signal: AbortSignal, preload = false) {
    const { marks } = parseSSMLMarks(ssml, this.#primaryLang);

    if (preload) {
      yield* this.#preload(marks, signal);
      return;
    }

    await this.stopInternal();

    const queue = new AsyncQueue<SpeakQueueEvent>();
    const chunkMeta: ChunkMeta[] = [];
    const lookaheadGate: LookaheadGate = {
      audibleOrdinal: 0,
      skippedOrdinals: new Set<number>(),
      waiters: new Set(),
      effectiveAhead(sentenceOrdinal: number) {
        let skipped = 0;
        for (const ord of this.skippedOrdinals) {
          if (ord >= this.audibleOrdinal && ord < sentenceOrdinal) skipped += 1;
        }
        return sentenceOrdinal - this.audibleOrdinal - skipped;
      },
      notify() {
        for (const wake of [...this.waiters]) wake();
        this.waiters.clear();
      },
    };
    this.#activeQueue = queue;
    this.#chunkMeta = chunkMeta;
    this.#audibleMarkName = null;
    this.#markParts = new Map();
    for (const m of marks) {
      const list = this.#markParts.get(m.name);
      if (list) list.push(m);
      else this.#markParts.set(m.name, [m]);
    }

    // startSession before ensureContext: starting a session declares playback
    // intent, clearing any lingering user-pause so the context may resume.
    const generation = this.#player.startSession(
      (event: WebAudioPlayerEvent) => {
        if (event.type === 'chunk-start') {
          queue.push({ kind: 'chunk-start', index: event.chunkIndex });
        } else if (event.type === 'session-end') {
          queue.push({ kind: 'session-end' });
        } else if (event.type === 'context-error') {
          queue.push({ kind: 'error', message: event.message });
        }
      },
      // One speak() is one paragraph, so the pause before this session's first
      // sample is the inter-paragraph pause. Scheduling it against the previous
      // session's end is what hides synthesis and decode inside the pause; when
      // they overrun it the player just starts as soon as it can (#5750).
      { startAfterPreviousSec: this.#paragraphGapSec },
    );
    this.#activeGeneration = generation;
    // Before the context wakes, which takes a moment: a Pause meanwhile must
    // reach the player.
    this.#isPlaying = true;
    await this.#player.ensureContext();

    this.#runScheduler(marks, signal, generation, queue, chunkMeta, lookaheadGate);

    let abortHandler: (() => void) | null = null;
    try {
      if (signal.aborted) {
        yield { code: 'error', message: 'Aborted' } as TTSMessageEvent;
        return;
      }
      abortHandler = () => {
        lookaheadGate.notify();
        queue.push({ kind: 'error', message: 'Aborted' });
      };
      signal.addEventListener('abort', abortHandler);

      for (;;) {
        const event = await queue.next();
        if (event.kind === 'chunk-start') {
          const meta = chunkMeta[event.index];
          if (!meta) continue;
          lookaheadGate.audibleOrdinal = Math.max(
            lookaheadGate.audibleOrdinal,
            meta.sentenceOrdinal,
          );
          lookaheadGate.notify();
          // Update reading and audible voice strictly on the real playback
          // clock alongside sentence highlighting (never during prefetch).
          // If the player is user-paused while chunk 0 finishes decoding, hold
          // the voice for resume() rather than reporting it audible while silent.
          this.#currentVoiceId = meta.readingVoiceId;
          this.#speakingLang = meta.mark.language;
          this.#audibleMarkName = meta.mark.name;
          if (this.#player instanceof WebAudioPlayer && this.#player.isUserPaused?.()) {
            this.#pausedAudibleVoiceId = meta.req.voice;
            this.#audibleVoiceId = null;
          } else {
            this.#audibleVoiceId = meta.req.voice;
          }
          // The audio says whether the sentence has words to follow.
          const hasWords = meta.boundaries.length > 0;
          const located = this.controller?.dispatchSpeakMark(meta.mark, false, hasWords);
          // A sentence a tag splits plays in several chunks under one mark.
          const parts = marks.filter((mark) => mark.name === meta.mark.name);
          const played = chunkMeta.filter((chunk) => chunk.mark.name === meta.mark.name);
          if (
            located &&
            meta.mark === parts.at(-1) &&
            played.length === parts.length &&
            this.provider instanceof CachingProvider
          ) {
            // The sentence audibly played, every part of it: record its cache
            // keys against the section manifest so a fully covered section
            // can compact.
            const reqs = played.map((chunk) => chunk.req);
            void this.provider.recordMark(located.sectionIndex, located.ordinal, reqs);
          }
          this.#startWordTracking(generation, event.index, meta);
          yield {
            code: 'boundary',
            message: `Start chunk: ${meta.mark.name}`,
            mark: meta.mark.name,
            voiceId: meta.req.voice,
            readingVoiceId: meta.readingVoiceId,
          } as TTSMessageEvent;
        } else if (event.kind === 'chunk-skip') {
          yield {
            code: 'end',
            message: `Chunk skipped: ${event.markName}`,
          } as TTSMessageEvent;
        } else if (event.kind === 'session-end') {
          yield { code: 'end', message: 'Speak finished' } as TTSMessageEvent;
          return;
        } else {
          this.#audibleVoiceId = null;
          this.#pausedAudibleVoiceId = null;
          yield { code: 'error', message: event.message, error: event.error } as TTSMessageEvent;
          return;
        }
      }
    } finally {
      // The controller aborts the signal after every successful paragraph; a
      // lingering listener would push a stale 'Aborted' into a dead queue.
      if (abortHandler) signal.removeEventListener('abort', abortHandler);
      lookaheadGate.notify();
      this.#stopWordTracking();
      if (this.#activeGeneration === generation) {
        this.#isPlaying = false;
        this.#activeGeneration = null;
        this.#activeQueue = null;
        this.#player.abortSession();
      }
    }
  }

  // Parts of a sentence share its mark, one after another. One a character says
  // from start to end has a single part, in their voice.
  async #noteParts(marks: TTSMark[]): Promise<void> {
    let parts: { voiceId: string; text: string }[] = [];
    for (const [i, { name, language, voice, text }] of marks.entries()) {
      const isFirst = name !== marks[i - 1]?.name;
      const isLast = name !== marks[i + 1]?.name;
      if (isFirst && isLast && !voice) continue;
      if (isFirst) parts = [];
      parts.push({ voiceId: await this.#voiceFor(language, voice), text });
      if (isLast) recordParts(await this.getVoiceIdFromLang(language), parts);
    }
  }

  // Requests for marks, voices resolved exactly as playback does.
  async #requestsFor(marks: TTSMark[]): Promise<SpeechSynthesisRequest[]> {
    const reqs: SpeechSynthesisRequest[] = [];
    for (const mark of marks) {
      const voice = await this.#voiceFor(mark.language, mark.voice);
      reqs.push({ lang: mark.language, text: mark.text, voice, pitch: this.#pitch });
    }
    return reqs;
  }

  // The marks from `from` within `horizonSec` of estimated audio (at least the
  // first, at most PREFETCH_AHEAD_MARKS).
  async #marksAhead(marks: TTSMark[], from: number, horizonSec: number): Promise<TTSMark[]> {
    const ahead: TTSMark[] = [];
    let seconds = 0;
    for (let i = from; i < marks.length && ahead.length < PREFETCH_AHEAD_MARKS; i++) {
      const mark = marks[i]!;
      const voice = await this.#voiceFor(mark.language, mark.voice);
      seconds += estimateSentenceSeconds(mark.text, mark.language, voice);
      if (ahead.length > 0 && seconds > horizonSec) break;
      ahead.push(mark);
    }
    return ahead;
  }

  // A prefetched sentence counts as buffered once its audio exists, as an Edge
  // preload does once synthesized.
  #onPrefetchDelivered = (req: SpeechSynthesisRequest, result: SpeechSynthesisResult) => {
    if (req.voice) this.#recordDurations(req.voice, req.text, result.boundaries);
  };

  // Tell a windowed provider which marks come next.
  async #prefetchAhead(marks: TTSMark[], from: number, signal: AbortSignal) {
    if (!this.provider.prefetch) return;
    const ahead = await this.#marksAhead(marks, from, PREFETCH_AHEAD_SEC);
    if (signal.aborted) return;
    this.provider.prefetch(await this.#requestsFor(ahead), 'listen', signal, {
      onDelivered: this.#onPrefetchDelivered,
    });
  }

  async *#preload(marks: TTSMark[], signal: AbortSignal) {
    try {
      await this.#noteParts(marks);
    } catch (err) {
      if (err instanceof SpeechSynthesisFatalError) {
        yield { code: 'error', message: err.message, error: err } as TTSMessageEvent;
        return;
      }
      console.warn('Error noting parts during preload', err);
    }
    // The lookahead cannot see past the current paragraph: hint each upcoming
    // paragraph's first minute at background priority, and let the scheduler's
    // lookahead do the rest once the paragraph starts.
    if (this.provider.prefetch) {
      try {
        const reqs = await this.#requestsFor(await this.#marksAhead(marks, 0, PRELOAD_AHEAD_SEC));
        if (reqs.length && !signal.aborted) {
          const first = reqs[0];
          this.provider.prefetch(reqs, 'listen', signal, {
            background: true,
            onDelivered: (req, result) => {
              this.#onPrefetchDelivered(req, result);
              if (req === first && !signal.aborted) this.#prepareAhead(req, result.audio);
            },
          });
        }
      } catch (err) {
        if (err instanceof SpeechSynthesisFatalError) {
          yield { code: 'error', message: err.message, error: err } as TTSMessageEvent;
          return;
        }
      }
      yield { code: 'end', message: 'Preload finished' } as TTSMessageEvent;
      return;
    }
    // Fetch the first couple of marks immediately and the rest in the
    // background; the provider's in-flight dedup keeps this from racing
    // duplicate requests against the playback scheduler. For loopback
    // endpoints (127.0.0.1 / localhost), cap total preloaded sentences and
    // never spawn the unbounded background loop.
    let loopbackMaxSentences: number | null = this.getMaxLookaheadSentences();
    if (loopbackMaxSentences === null && marks[0]) {
      try {
        const firstVoice = await this.#voiceFor(marks[0].language, marks[0].voice);
        loopbackMaxSentences = this.provider.getMaxLookaheadSentences?.(firstVoice) ?? null;
      } catch (err) {
        if (err instanceof SpeechSynthesisFatalError) {
          yield { code: 'error', message: err.message, error: err } as TTSMessageEvent;
          return;
        }
      }
    }

    if (loopbackMaxSentences !== null) {
      let distinctSeen = 0;
      let lastMarkName: string | null = null;
      for (let i = 0; i < marks.length; i++) {
        if (signal.aborted) break;
        const mark = marks[i]!;
        if (mark.name !== lastMarkName) {
          if (distinctSeen >= loopbackMaxSentences) break;
          distinctSeen += 1;
          lastMarkName = mark.name;
        }
        try {
          const voiceId = await this.#voiceFor(mark.language, mark.voice);
          const audio = await this.#synthesizeWithRetry(
            mark.language,
            mark.text,
            voiceId,
            signal,
            3,
            false,
            true,
          );
          if (audio) this.#recordDurations(voiceId, mark.text, audio.boundaries);
          if (audio && i === 0 && !signal.aborted) {
            const req = {
              lang: mark.language,
              text: mark.text,
              voice: voiceId,
              pitch: this.#pitch,
            };
            this.#prepareAhead(req, audio.data);
          }
        } catch (err) {
          if (err instanceof SpeechSynthesisFatalError) {
            yield { code: 'error', message: err.message, error: err } as TTSMessageEvent;
            return;
          }
          console.warn('Error preloading mark', i, err);
        }
      }
      yield {
        code: 'end',
        message: 'Preload finished',
      } as TTSMessageEvent;
      return;
    }

    const maxImmediate = 2;
    for (let i = 0; i < Math.min(maxImmediate, marks.length); i++) {
      if (signal.aborted) break;
      const mark = marks[i]!;
      try {
        const voiceId = await this.#voiceFor(mark.language, mark.voice);
        const audio = await this.#synthesizeWithRetry(mark.language, mark.text, voiceId, signal);
        if (audio) this.#recordDurations(voiceId, mark.text, audio.boundaries);
        if (audio && i === 0 && !signal.aborted) {
          const req = { lang: mark.language, text: mark.text, voice: voiceId, pitch: this.#pitch };
          this.#prepareAhead(req, audio.data);
        }
      } catch (err) {
        if (err instanceof SpeechSynthesisFatalError) {
          yield { code: 'error', message: err.message, error: err } as TTSMessageEvent;
          return;
        }
        console.warn('Error preloading mark', i, err);
      }
    }
    if (marks.length > maxImmediate) {
      (async () => {
        for (let i = maxImmediate; i < marks.length; i++) {
          const mark = marks[i]!;
          try {
            if (signal.aborted) break;
            const voiceId = await this.#voiceFor(mark.language, mark.voice);
            const audio = await this.#synthesizeWithRetry(
              mark.language,
              mark.text,
              voiceId,
              signal,
            );
            if (audio) this.#recordDurations(voiceId, mark.text, audio.boundaries);
          } catch (err) {
            if (err instanceof SpeechSynthesisFatalError) break;
            console.warn('Error preloading mark (bg)', i, err);
          }
        }
      })();
    }

    yield {
      code: 'end',
      message: 'Preload finished',
    } as TTSMessageEvent;
  }

  // Detached scheduler: fetches, prepares, and schedules chunks ahead of the
  // playhead under the player's backpressure. Never throws; failures surface
  // through the event queue.
  async #runScheduler(
    marks: TTSMark[],
    signal: AbortSignal,
    generation: number,
    queue: AsyncQueue<SpeakQueueEvent>,
    chunkMeta: ChunkMeta[],
    lookaheadGate: LookaheadGate,
  ): Promise<void> {
    const rate = this.#rate;
    const sentenceOrdinals: number[] = [];
    let currentOrdinal = -1;
    for (let i = 0; i < marks.length; i++) {
      if (i === 0 || marks[i]!.name !== marks[i - 1]!.name) currentOrdinal += 1;
      sentenceOrdinals.push(currentOrdinal);
    }
    const markSentenceSkipped = (sentenceOrdinal: number, markName: string) => {
      if (
        !chunkMeta.some(
          (meta) => meta.sentenceOrdinal === sentenceOrdinal && meta.enqueued !== false,
        )
      ) {
        lookaheadGate.skippedOrdinals.add(sentenceOrdinal);
        lookaheadGate.notify();
      }
      queue.push({ kind: 'chunk-skip', markName });
    };
    try {
      await this.#noteParts(marks);
      for (const [index, mark] of marks.entries()) {
        if (signal.aborted || this.#activeGeneration !== generation) return;
        const sentenceOrdinal = sentenceOrdinals[index] ?? 0;
        await this.#prefetchAhead(marks, index, signal);
        // Voices resolve per mark: mixed-language sections speak (and record
        // durations under) the voice actually used for each sentence.
        const voiceId = await this.#voiceFor(mark.language, mark.voice);
        const maxLookahead = this.provider.getMaxLookaheadSentences?.(voiceId) ?? null;
        while (
          maxLookahead !== null &&
          lookaheadGate.effectiveAhead(sentenceOrdinal) > maxLookahead &&
          !signal.aborted &&
          this.#activeGeneration === generation
        ) {
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              lookaheadGate.waiters.delete(wake);
              resolve();
            };
            const wake = () => {
              signal.removeEventListener('abort', onAbort);
              lookaheadGate.waiters.delete(wake);
              resolve();
            };
            lookaheadGate.waiters.add(wake);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted || this.#activeGeneration !== generation) {
              wake();
            }
          });
        }
        if (signal.aborted || this.#activeGeneration !== generation) return;
        // Resolve the reading voice now so chunk-start updates #currentVoiceId
        // on the playback clock (never ahead of playback during prefetch).
        const readingVoiceId = await this.getVoiceIdFromLang(mark.language);

        const req: SpeechSynthesisRequest = {
          lang: mark.language,
          text: mark.text,
          voice: voiceId,
          pitch: this.#pitch,
        };
        if (index === 0) this.#playingParagraphKey = this.#preparedKey(req, rate);
        let audio: { data: ArrayBuffer; boundaries: TTSWordBoundary[] } | undefined;
        try {
          audio = await this.#synthesizeWithRetry(
            mark.language,
            mark.text,
            voiceId,
            signal,
            3,
            true,
          );
        } catch (error) {
          if (error instanceof SpeechSynthesisFatalError) {
            // Nothing later can succeed either (e.g. the daily quota is used up,
            // or a strict local-only privacy lock error occurred).
            queue.push({ kind: 'error', message: error.message, error });
            return;
          }
          if (error instanceof SpeechSynthesisPermanentError) {
            // Genuinely unsynthesizable sentence (server returned no audio):
            // skip it and keep going — a few bad sentences must not stop a
            // chapter. These don't count toward the offline stop budget.
            console.warn('No audio data received for:', mark.text);
            markSentenceSkipped(sentenceOrdinal, mark.name);
            continue;
          }
          // A synthesis error that survived the retries: offline with this
          // sentence uncached, or a persistent service failure. Skip it so
          // cached neighbours still play (a cached section whose heading is
          // uncached must not stop on the heading), but stop after a RUN of
          // unreachable sentences rather than silently skipping to the end of
          // the book. A later cached hit resets the budget below.
          const message = error instanceof Error ? error.message : String(error);
          this.#consecutiveSkips += 1;
          if (this.#consecutiveSkips > MAX_CONSECUTIVE_SKIPS) {
            console.warn('TTS stopping after consecutive unreachable sentences:', message);
            queue.push({ kind: 'error', message });
            return;
          }
          console.warn('TTS skipping unreachable sentence:', mark.text, message);
          markSentenceSkipped(sentenceOrdinal, mark.name);
          continue;
        }
        if (!audio || signal.aborted || this.#activeGeneration !== generation) return;
        this.#consecutiveSkips = 0;
        this.#recordDurations(voiceId, mark.text, audio.boundaries);

        if (this.#player instanceof NativeAudioPlayer) {
          // Native playout: no decode/time-stretch here — the raw MP3 goes to the
          // AVPlayer, which stops it at the end of speech and time-stretches at
          // the pitch-preserving native rate. Only the tail is cut, so the file
          // still starts where it always did: word boundaries stay in original
          // media time, matching the player's media clock, and trimStartSec is
          // 0 by construction.
          const ready = await this.#player.waitUntilReady(generation);
          if (!ready || signal.aborted) return;
          const index = chunkMeta.length;
          const meta: ChunkMeta = {
            mark,
            sentenceOrdinal,
            readingVoiceId,
            boundaries: audio.boundaries,
            trimStartSec: 0,
            trimmedDurationSec: 0,
            req,
          };
          // Push before enqueue: the chunk-start event can arrive as soon as
          // the native side starts the item.
          chunkMeta.push(meta);
          try {
            const durationSec = await this.#player.scheduleRawChunk(generation, index, audio.data, {
              gapSec: gapAfterSentence(this.#sentenceGapSec, mark.text),
            });
            meta.trimmedDurationSec = durationSec;
            this.#recordDurations(voiceId, mark.text, audio.boundaries, durationSec);
          } catch (error) {
            meta.enqueued = false;
            console.warn('Failed to enqueue TTS audio for:', mark.text, error);
            markSentenceSkipped(sentenceOrdinal, mark.name);
          }
          continue;
        }

        const webPlayer = this.#player;
        let prepared: PreparedChunk;
        try {
          const ahead = index === 0 ? this.#takePrepared(req, rate) : null;
          prepared = await (ahead ?? this.#prepareChunkBuffer(webPlayer, audio.data, rate));
        } catch (error) {
          // Malformed MP3 must not dead-end the session: same UX as no-audio.
          console.warn('Failed to decode TTS audio for:', mark.text, error);
          markSentenceSkipped(sentenceOrdinal, mark.name);
          continue;
        }
        this.#recordDurations(voiceId, mark.text, audio.boundaries, prepared.trimmedDurationSec);

        const ready = await this.#player.waitUntilReady(generation);
        if (!ready || signal.aborted) return;
        chunkMeta.push({
          mark,
          sentenceOrdinal,
          readingVoiceId,
          boundaries: alignBoundariesToSpeech(audio.boundaries, prepared.trimStartSec),
          trimStartSec: prepared.trimStartSec,
          trimmedDurationSec: prepared.trimmedDurationSec,
          req,
        });
        this.#player.scheduleChunk(generation, prepared.buffer, {
          trimStartSec: prepared.trimStartSec,
          mediaScale: prepared.trimmedDurationSec / prepared.buffer.duration,
          gapSec: gapAfterSentence(this.#sentenceGapSec, mark.text),
        });
      }
      if (!signal.aborted && this.#activeGeneration === generation) {
        // Fires session-end synchronously when every mark was skipped or the
        // last chunk already ended, so the session always terminates.
        this.#player.endSession(generation);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      queue.push({ kind: 'error', message, error });
    }
  }

  #preparedKey(req: SpeechSynthesisRequest, rate: number): string {
    const scope = this.provider.cacheScope?.(req) ?? '';
    return JSON.stringify([
      this.provider.id,
      scope,
      req.lang,
      req.voice,
      req.pitch,
      req.text,
      rate,
    ]);
  }

  // Prepare a preloaded paragraph's first sentence now, so the paragraph
  // doesn't open on decode and time-stretch. Preloads come in reading order:
  // once full, the nearest paragraphs are the ones kept.
  #prepareAhead(req: SpeechSynthesisRequest, data: ArrayBuffer): void {
    const player = this.#player;
    if (!(player instanceof WebAudioPlayer)) return;
    const maxPrepared = this.provider.getMaxLookaheadSentences?.(req.voice) ?? MAX_PREPARED_CHUNKS;
    if (this.#preparedChunks.size >= maxPrepared) return;
    const key = this.#preparedKey(req, this.#rate);
    // A windowed preload can deliver a first sentence only as its paragraph
    // starts: added then, it would sit after the paragraphs that follow it.
    if (key === this.#playingParagraphKey || this.#preparedChunks.has(key)) return;
    // decodeAudioData detaches its input, which may be a cache's own copy.
    const prepared = this.#prepareChunkBuffer(player, data.slice(0), this.#rate);
    this.#preparedChunks.set(key, prepared);
    prepared.catch(() => {
      if (this.#preparedChunks.get(key) === prepared) this.#preparedChunks.delete(key);
    });
  }

  // A paragraph's prepared first sentence, used once. Whatever was prepared
  // before it belongs to paragraphs already passed.
  #takePrepared(req: SpeechSynthesisRequest, rate: number): Promise<PreparedChunk> | null {
    const key = this.#preparedKey(req, rate);
    const prepared = this.#preparedChunks.get(key);
    if (!prepared) return null;
    for (const passed of this.#preparedChunks.keys()) {
      this.#preparedChunks.delete(passed);
      if (passed === key) break;
    }
    return prepared;
  }

  async #prepareChunkBuffer(
    player: WebAudioPlayer,
    data: ArrayBuffer,
    rate: number,
  ): Promise<PreparedChunk> {
    // decodeAudioData resamples to the context rate (44.1/48kHz on real
    // devices, not the stream's 24kHz) — all math below must use the decoded
    // buffer's sampleRate.
    const decoded = await player.decode(data);
    const sampleRate = decoded.sampleRate;
    const channel = decoded.getChannelData(0);
    const bounds = findSpeechBounds(channel, sampleRate);
    const startSample = Math.floor(bounds.startSec * sampleRate);
    const endSample = Math.min(channel.length, Math.ceil(bounds.endSec * sampleRate));
    // A subarray is a view; timeStretch never writes its input and
    // createMonoBuffer copies, so no mutation can reach the decoded buffer.
    const trimmed = channel.subarray(startSample, endSample);
    const trimmedDurationSec = trimmed.length / sampleRate;
    const samples = rate !== 1 ? await timeStretchInWorker(trimmed, sampleRate, rate) : trimmed;
    const buffer = await player.createMonoBuffer(samples, sampleRate);
    // Silence-trimmed edges sit on non-zero samples; fade the buffer's own copy
    // so chunk starts/ends don't click against the inter-sentence gap.
    applyEdgeFade(buffer.getChannelData(0), sampleRate);
    return { buffer, trimStartSec: startSample / sampleRate, trimmedDurationSec };
  }

  // Poll the audio clock (visual concern only, so rAF throttling with the
  // screen off is fine) and tell the controller which word is being spoken.
  // The player reports original (rate-1.0) media time, so the boundary
  // ticks need no rescaling for trim or rate.
  #startWordTracking(generation: number, chunkIndex: number, meta: ChunkMeta): void {
    this.#stopWordTracking();
    const controller = this.controller;
    if (!controller) return;
    // Always hand the words to the controller — with boundaries it highlights
    // word-by-word; with none it draws the sentence highlight that was
    // suppressed at mark dispatch (see TTSController.prepareSpeakWords).
    controller.prepareSpeakWords(meta.boundaries.map((boundary) => boundary.text));
    if (!meta.boundaries.length) return;
    let lastIndex = -1;
    const tick = () => {
      const pos = this.#player.getPlaybackPosition(generation);
      // Guard the one-frame window around a transition where this tick still
      // holds the previous chunk's boundaries.
      if (pos && pos.chunkIndex === chunkIndex) {
        const index = findBoundaryIndexAtTime(meta.boundaries, pos.mediaTimeSec);
        if (index !== lastIndex && index >= 0) {
          lastIndex = index;
          controller.dispatchSpeakWord(index);
        }
      }
      this.#wordTrackingRafId = requestAnimationFrame(tick);
    };
    this.#wordTrackingRafId = requestAnimationFrame(tick);
  }

  #stopWordTracking(): void {
    if (this.#wordTrackingRafId !== null) {
      cancelAnimationFrame(this.#wordTrackingRafId);
      this.#wordTrackingRafId = null;
    }
  }

  async pause() {
    if (!this.#isPlaying) return true;
    this.#pausedAudibleVoiceId = this.#audibleVoiceId;
    this.#audibleVoiceId = null;
    await this.#player.pauseContext();
    return true;
  }

  async resume() {
    // Throws when the context refuses to run again (iOS post-interruption);
    // the controller's catch stops playback visibly instead of showing
    // "playing" over silence.
    await this.#player.resumeContext();
    if (this.#pausedAudibleVoiceId) {
      this.#audibleVoiceId = this.#pausedAudibleVoiceId;
      this.#pausedAudibleVoiceId = null;
    }
    return true;
  }

  async stop(handover = false) {
    // A handover (the next paragraph starting) keeps what was prepared for it
    // and keeps the audible voice continuous across paragraph boundaries.
    if (!handover) {
      this.#preparedChunks.clear();
      this.#playingParagraphKey = null;
      this.#audibleVoiceId = null;
      this.#pausedAudibleVoiceId = null;
    }
    await this.stopInternal();
  }

  protected async stopInternal() {
    this.#stopWordTracking();
    this.#isPlaying = false;
    this.#audibleMarkName = null;
    this.#markParts.clear();
    if (this.#activeGeneration !== null) {
      this.#activeGeneration = null;
      // Unblock a generator awaiting the queue; without this a stop() outside
      // the abort path would leave the consumer parked forever.
      this.#activeQueue?.push({ kind: 'error', message: 'Aborted' });
      this.#activeQueue = null;
      this.#player.abortSession();
    }
  }

  getChunkPosition(): number | null {
    const generation = this.#activeGeneration;
    if (generation === null) return null;
    const pos = this.#player.getPlaybackPosition(generation);
    if (!pos) return null;
    const meta = this.#chunkMeta[pos.chunkIndex];
    if (!meta) return null;
    // Trim-relative and clamped: the section timeline sums TRIMMED durations,
    // while the player reports untrimmed media time (kept that way for word
    // boundaries).
    const within = Math.min(
      Math.max(pos.mediaTimeSec - meta.trimStartSec, 0),
      meta.trimmedDurationSec,
    );
    // The position is in the sentence, which can play in several parts.
    let before = 0;
    for (let i = pos.chunkIndex - 1; this.#chunkMeta[i]?.mark.name === meta.mark.name; i--) {
      before += this.#chunkMeta[i]!.trimmedDurationSec;
    }
    return before + within;
  }

  getChunkProgress(): number | null {
    const generation = this.#activeGeneration;
    if (generation === null) return null;
    const pos = this.#player.getPlaybackPosition(generation);
    if (!pos) return null;
    const meta = this.#chunkMeta[pos.chunkIndex];
    if (!meta) return null;
    // chunk-start fires on prior onended while the inter-sentence gap is still
    // elapsing, so the player's media clock can briefly still report the end of
    // the previous sentence. Report 0 until the newly highlighted mark sounds.
    if (this.#audibleMarkName !== null && meta.mark.name !== this.#audibleMarkName) {
      return 0;
    }
    if (!(meta.trimmedDurationSec > 0)) return null;
    const within = Math.min(
      Math.max(pos.mediaTimeSec - meta.trimStartSec, 0),
      meta.trimmedDurationSec,
    );
    const partFraction = Math.min(Math.max(within / meta.trimmedDurationSec, 0), 1);

    const allParts = this.#markParts.get(meta.mark.name);
    if (!allParts || allParts.length <= 1) {
      return partFraction;
    }

    // For a multi-part sentence (split by inline tags), compute progress using
    // fixed character-length weights across all parts of the mark so progress
    // stays strictly monotonic even while trailing parts are still synthesizing.
    let partIdx = 0;
    for (let i = 0; i < pos.chunkIndex; i++) {
      if (this.#chunkMeta[i]?.mark.name === meta.mark.name) partIdx += 1;
    }
    const clampedIdx = Math.min(partIdx, allParts.length - 1);
    const weights = allParts.map((part) => Math.max(1, part.text.trim().length));
    const totalWeight = weights.reduce((acc, w) => acc + w, 0);
    if (!(totalWeight > 0)) return partFraction;
    let beforeWeight = 0;
    for (let i = 0; i < clampedIdx; i++) {
      beforeWeight += weights[i]!;
    }
    const currentWeight = weights[clampedIdx]!;
    return Math.min(Math.max((beforeWeight + currentWeight * partFraction) / totalWeight, 0), 1);
  }

  async setRate(rate: number) {
    // Web path: applied client-side via time-stretch (Sonic) at schedule time;
    // takes effect on the next speak() session (the controller restarts
    // playback on rate changes). Native path: applied live by the AVPlayer.
    if (this.#rate !== rate) {
      this.#reuseSessionAudioAfterRateChange = true;
    }
    this.#rate = rate;
    if (this.#player instanceof NativeAudioPlayer) {
      await this.#player.setRate(rate);
    }
  }

  async setPitch(pitch: number) {
    // Passed through to the provider per synthesis request (Edge accepts
    // pitch in [0.5 .. 1.5]).
    this.#pitch = pitch;
  }

  setVolume(volume: number) {
    const clamped = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
    this.#volume = clamped;
    if (this.#player instanceof WebAudioPlayer) {
      this.#player.setVolume?.(clamped);
    }
  }

  async setVoice(voice: string) {
    const selectedVoice = this.voices.find((v) => v.id === voice);
    if (selectedVoice) {
      this.#currentVoiceId = selectedVoice.id;
    } else if (this.#lockedServiceId && voice.startsWith(`${this.#lockedServiceId}:`)) {
      this.#currentVoiceId = voice;
    }
  }

  setSentenceGap(sec: number): void {
    this.#sentenceGapSec = sec;
  }

  setParagraphGap(sec: number): void {
    this.#paragraphGapSec = sec;
  }

  registerSectionManifest(section: number, marks: SectionMark[]): Promise<void> | void {
    if (this.provider instanceof CachingProvider) {
      return this.provider.registerSectionManifest(section, marks);
    }
  }

  // Per-ordinal cached durations for the section under the current voice,
  // consumed by the timeline's hydration pass.
  async getSectionDurations(section: number, roleVoices: string[]): Promise<Map<number, number>> {
    if (!(this.provider instanceof CachingProvider)) return new Map();
    return this.provider.getSectionDurations(section, this.#currentVoiceId, ...roleVoices);
  }

  // ── Headless pre-synthesis (TTSDownloader CacheWarmer) ─────────────────

  // Whether this client has a persistent cache to download into.
  canDownload(): boolean {
    return this.provider instanceof CachingProvider;
  }

  // Chapter downloads: hand a windowed provider the whole section on the
  // download lane (cached sentences are filtered out by CachingProvider).
  // Whether it did: its sentences then arrive in windows, in any order.
  async prefetchSentences(sentences: SentencePart[], signal?: AbortSignal): Promise<boolean> {
    if (!this.provider.prefetch) return false;
    const reqs: SpeechSynthesisRequest[] = [];
    for (const { lang, text, voice: roleVoice } of sentences) {
      const voice = await this.#voiceFor(lang, roleVoice);
      reqs.push({ lang, text, voice, pitch: this.#pitch });
    }
    this.provider.prefetch(reqs, 'download', signal ?? new AbortController().signal);
    return true;
  }

  // The ordinals of a section's sentences already stored, with their marks
  // recorded, keyed exactly as warmSentence keys them (a whole section in a
  // few queries).
  async cachedSentences(
    section: number,
    sentences: { ordinal: number; parts: SentencePart[] }[],
  ): Promise<Set<number>> {
    if (!(this.provider instanceof CachingProvider)) return new Set();
    const keyed = [];
    for (const { ordinal, parts } of sentences) {
      const reqs: SpeechSynthesisRequest[] = [];
      for (const { lang, text, voice: roleVoice } of parts) {
        const voice = await this.#voiceFor(lang, roleVoice);
        reqs.push({ lang, text, voice, pitch: this.#pitch });
      }
      keyed.push({ ordinal, reqs });
    }
    return this.provider.cachedSentences(section, keyed);
  }

  // Synthesize one sentence into the cache (a hit is a no-op) and record its
  // key against the section manifest. Resolves the voice exactly as live
  // playback does, so the computed key matches. A sentence that a tag splits
  // is synthesized part by part, as playback speaks it, and recorded with
  // every part's key, as playback records it, once every part is in the
  // store (a failed cache write still returns the audio). Returns whether
  // audio is now cached for it.
  async warmSentence(
    section: number,
    ordinal: number,
    parts: SentencePart[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!(this.provider instanceof CachingProvider)) return false;
    const reqs: SpeechSynthesisRequest[] = [];
    for (const { lang, text, voice: roleVoice } of parts) {
      const voiceId = await this.#voiceFor(lang, roleVoice);
      reqs.push({ lang, text, voice: voiceId, pitch: this.#pitch });
      try {
        // Retry transient failures exactly like live playback: a single network
        // blip (DNS, socket reset) must not drop a sentence and fail a chapter.
        // Abort with the caller's signal so cancelling a download interrupts an
        // in-flight synthesis instead of waiting for it to finish. An aborted
        // synthesis resolves undefined: nothing was cached, so record nothing.
        const result = await this.#synthesizeWithRetry(
          lang,
          text,
          voiceId,
          signal ?? new AbortController().signal,
        );
        if (!result) return false;
      } catch (err) {
        // A fatal failure (quota) ends the whole download, not just this
        // sentence: let it reach the downloader.
        if (err instanceof SpeechSynthesisFatalError) throw err;
        // Offline / permanent failure: leave the ordinal unrecorded so the
        // section stays incomplete and can be retried later.
        console.warn(
          `[TTS] warmSentence FAIL s=${section} o=${ordinal} lang=${lang} voice=${voiceId} ` +
            `text="${text.slice(0, 80)}" err=${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    }
    const cached = await this.provider.cachedSentences(section, [{ ordinal, reqs }]);
    return cached.has(ordinal);
  }

  async beginDownloadSections(sections: number[]): Promise<void> {
    if (this.provider instanceof CachingProvider) {
      await this.provider.beginDownloadSections(sections);
    }
  }

  async completeDownloadSections(sections: number[]): Promise<void> {
    if (this.provider instanceof CachingProvider) {
      await this.provider.completeDownloadSections(sections);
    }
  }

  async cancelDownloadSections(sections: number[]): Promise<void> {
    if (this.provider instanceof CachingProvider) {
      await this.provider.cancelDownloadSections(sections);
    }
  }

  async clearDownloads(): Promise<void> {
    if (this.provider instanceof CachingProvider) {
      await this.provider.clearDownloads();
    }
  }

  async compactCache(): Promise<void> {
    if (this.provider instanceof CachingProvider) await this.provider.compact();
  }

  async getSectionCacheStatuses(): Promise<
    Map<
      number,
      { total: number; recorded: number; packed: boolean; pinned: boolean; active: boolean }
    >
  > {
    if (!(this.provider instanceof CachingProvider)) return new Map();
    return this.provider.getSectionStatuses();
  }

  async getCacheBytes(): Promise<number> {
    if (!(this.provider instanceof CachingProvider)) return 0;
    return this.provider.totalCacheBytes();
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    // Initialized, each voice keeps the provider's own flag (a voice the plan
    // lacks stays disabled); otherwise none is usable.
    return this.initialized
      ? this.voices
      : this.voices.map((voice) => ({ ...voice, disabled: true }));
  }

  async getVoices(lang: string) {
    return groupProviderVoices(
      this.provider,
      this.name,
      await this.getAllVoices(),
      lang,
      !this.initialized,
    );
  }

  setPrimaryLang(lang: string) {
    this.#primaryLang = lang;
  }

  getCapabilities(): TTSCapabilities {
    return {
      wordBoundaries: true,
      mediaClock: true,
      gapControl: true,
      // The native player time-stretches live; the web path bakes the rate
      // into the scheduled buffers, so it needs a session restart.
      liveRateChange: this.#player instanceof NativeAudioPlayer,
      // Only the web path carries an audio clock across sessions; the native
      // queue starts each session fresh, so its paragraph pause stays with the
      // controller.
      scheduledGaps: !(this.#player instanceof NativeAudioPlayer),
      windowedPrefetch: !!this.provider.prefetch,
      preloadsAudio: true,
    };
  }

  getGranularities(): TTSGranularity[] {
    return ['sentence'];
  }

  getVoiceId(): string {
    return this.#currentVoiceId;
  }

  getAudibleVoiceId(): string | null {
    return this.#audibleVoiceId;
  }

  getSpeakingLang(): string {
    return this.#speakingLang;
  }

  getMaxLookaheadSentences(): number | null {
    const activeVoice =
      this.#pendingVoiceTarget?.voiceId ||
      this.#currentVoiceId ||
      (this.#lockedServiceId ? `${this.#lockedServiceId}:` : undefined);
    return this.provider.getMaxLookaheadSentences?.(activeVoice) ?? null;
  }

  get providerLabel() {
    return this.provider.label;
  }

  // A library download never started a player. Stopping the native player
  // here would interrupt the book the user is listening to.
  async closeProvider(): Promise<void> {
    await this.provider.shutdown?.();
  }

  async shutdown(): Promise<void> {
    await this.stopInternal();
    this.#preparedChunks.clear();
    this.#sessionAudioCache.clear();
    this.#sessionAudioCacheBytes = 0;
    this.#preloadedSessionAudio.clear();
    this.#preloadedSessionAudioBytes = 0;
    this.#reuseSessionAudioAfterRateChange = false;
    this.#audibleVoiceId = null;
    this.#pausedAudibleVoiceId = null;
    this.#pendingVoiceTarget = null;
    this.#explicitDefaultVoice = null;
    await this.#player.shutdown();
    await this.closeProvider();
    this.initialized = false;
    this.voices = [];
  }
}
