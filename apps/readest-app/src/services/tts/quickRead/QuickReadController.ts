import type { CustomTTSService } from '@/types/customTTS';
import { applyEdgeFade, findSpeechBounds } from '../pcm';
import { timeStretchInWorker } from '../timeStretchWorker';
import {
  digestQuickReadIdentity,
  isUncertainQuickReadBilling,
  quickReadBillingLedger,
  type QuickReadDispatchGate,
  type QuickReadNativeSpeech,
  type QuickReadSpeechTransport,
  type QuickReadBillingState,
  formatLocalTTSError,
  TTSVoiceFatalError,
} from '../localVoicePrivacy';
import {
  CUSTOM_TTS_PROVIDER_ID,
  customVoiceId,
  LOOPBACK_MAX_LOOKAHEAD_SENTENCES,
  OpenAICompatibleSpeechProvider,
  type QuickReadSpeechObserver,
} from '../providers/openaiCompatible';
import { EdgeSpeechProvider } from '../providers/edge';
import { TTSUtils } from '../TTSUtils';
import { MacSystemSpeechAdapter } from './MacSystemSpeechAdapter';
import {
  MAC_SYSTEM_SPEECH,
  UNVERSIONED_QUICK_READ_VOICE,
  QuickReadVoiceCatalog,
  QuickReadVoiceError,
  type FrozenQuickReadTarget,
  type QuickReadVoiceSelection,
} from './QuickReadVoiceCatalog';
import {
  WebAudioPlayer,
  type SessionOptions,
  type TTSAudioBuffer,
  type WebAudioPlayerEvent,
} from '../WebAudioPlayer';
import { normalizeQuickReadSettings } from './settings';
import type { QuickReadAudioCache } from './QuickReadAudioCache';
import { buildQuickReadClauses, estimateSpokenChars, relocateQuickReadClause } from './textCleaner';
import {
  CLOUD_PREFETCH_CHAR_LIMIT,
  DEFAULT_QUICK_READ_SETTINGS,
  quickReadSourcePrivacy,
  type QuickReadSourcePrivacy,
  type QuickReadLifecycle,
  type QuickReadRequestState,
  type QuickReadUsage,
  type QuickReadClause,
  type QuickReadMode,
  type QuickReadPanelState,
  type QuickReadSettings,
  type QuickReadSnapshot,
  type QuickReadSourceKind,
  type QuickReadStatus,
  type QuickReadTriggerPayload,
  type QuickReadSourceMap,
  type QuickReadHighlightUpdate,
} from './types';

const MAX_MEMORY_AUDIO_BYTES = 8 * 1024 * 1024;
const STEP_DEBOUNCE_MS = 120;
const CLOUD_REQUEST_TIMEOUT_MS = 90_000;
const SMART_TAIL_SECONDS = 1.8;
const SMART_TAIL_PROGRESS = 0.7;
const MODEL_WARMUP_NOTICE_MS = 600;
const CLAUSE_GAP_SEC = 0.08;
const AUDIO_CLOCK_VERIFY_TIMEOUT_MS = 1200;

export interface QuickReadAudioDriver {
  ensureContext(): Promise<unknown>;
  getAudioClockTime?(): number;
  getAudibleChunkElapsed?(generation: number, chunkIndex: number): number | null;
  getPlaybackPosition?(generation: number): { chunkIndex: number; mediaTimeSec: number } | null;
  decode(data: ArrayBuffer): Promise<TTSAudioBuffer>;
  createMonoBuffer(samples: Float32Array, sampleRate: number): Promise<TTSAudioBuffer>;
  startSession(onEvent: (event: WebAudioPlayerEvent) => void, options?: SessionOptions): number;
  scheduleChunk(
    generation: number,
    buffer: TTSAudioBuffer,
    timing: { trimStartSec: number; mediaScale: number; gapSec: number },
  ): void;
  endSession(generation: number): void;
  abortSession(): void;
  pauseContext(): Promise<void>;
  resumeContext(): Promise<void>;
  setVolume(volume: number): void;
  shutdown(): Promise<void>;
}

export type QuickReadSynthesizer = (
  target: FrozenQuickReadTarget,
  text: string,
  signal: AbortSignal,
) => Promise<ArrayBuffer>;

export interface QuickReadControllerOptions {
  getServices: () => CustomTTSService[];
  diskCache?: QuickReadAudioCache;
  onHighlight?: (update: QuickReadHighlightUpdate) => void;
  voiceCatalog?: QuickReadVoiceCatalog;
  systemSpeech?: MacSystemSpeechAdapter;
  isCustomAllowed?: () => boolean;
  audioDriver?: QuickReadAudioDriver;
  synthesize?: QuickReadSynthesizer;
  nativeSpeech?: QuickReadNativeSpeech;
  onClaimOwnership?: (requestId: string) => Promise<number | null>;
  isRequestActive?: (requestId: string) => Promise<boolean>;
  onStopRequest?: (requestId: string) => Promise<void>;
  onPauseRequest?: (requestId: string, stateSeq: number) => Promise<QuickReadRequestState | null>;
  onResumeRequest?: (requestId: string, stateSeq: number) => Promise<QuickReadRequestState | null>;
  onReleaseOwnership?: (generation: number | null) => void;
  onEarcon?: (kind: 'start' | 'end', requestId: string) => void;
  onRequestNextReply?: (nextReplyKey: string) => void;
  getRate?: () => number;
  setRatePersist?: (rate: number) => void;
  translate?: (key: string) => string;
  modelWarmupMs?: number;
  clockVerifyMs?: number;
}

interface DecodedCacheEntry {
  samples: Float32Array;
  sampleRate: number;
  byteLength: number;
  privacy: QuickReadSourcePrivacy;
  diskHit?: { valid: (ms?: number) => boolean; count: () => void };
}

type PreparedAudio = {
  buffer: TTSAudioBuffer;
  trimStartSec: number;
  mediaScale: number;
  rawStartSec: number;
  rawDurationSec: number;
  diskHit?: DecodedCacheEntry['diskHit'];
};

type PrefetchReservation = { chars: number; model: string; abort: AbortController };
type SynthesisFlight = {
  audio: Promise<DecodedCacheEntry>;
  abort: AbortController;
  privacy: QuickReadSourcePrivacy;
};

class DeferredDiskHit extends Error {}

class QuickReadBillingError extends Error {
  constructor(
    readonly key: string,
    readonly decodeFailed = false,
    readonly inFlight = false,
  ) {
    super(
      inFlight ? 'in_flight' : decodeFailed ? 'succeeded_but_decode_failed' : 'uncertain_billing',
    );
  }
}

const quickReadAbort = () => new DOMException('Aborted', 'AbortError');
const isQuickReadAbort = (error: unknown) =>
  error instanceof DOMException && error.name === 'AbortError';

function subscribeToAudio<Audio>(audio: Promise<Audio>, playback: AbortSignal): Promise<Audio> {
  return new Promise((resolve, reject) => {
    const detach = () => reject(quickReadAbort());
    playback.addEventListener('abort', detach, { once: true });
    if (playback.aborted) detach();
    void audio.then(resolve, reject).finally(() => playback.removeEventListener('abort', detach));
  });
}

const defaultTranslate = (key: string) => key;

export class QuickReadController {
  #catalog: QuickReadVoiceCatalog;
  #systemSpeech: MacSystemSpeechAdapter;
  #unsubscribePreferences: () => void;
  #unsubscribeCatalog: () => void;
  #selectingVoice = false;
  #isCustomAllowed: () => boolean;
  #customProvider: OpenAICompatibleSpeechProvider;
  #edgeProvider: EdgeSpeechProvider;
  #audio: QuickReadAudioDriver;
  #customSynthesize?: QuickReadSynthesizer;
  #nativeSpeech?: QuickReadNativeSpeech;
  #onClaimOwnership: QuickReadControllerOptions['onClaimOwnership'];
  #isRequestActive: QuickReadControllerOptions['isRequestActive'];
  #onStopRequest: QuickReadControllerOptions['onStopRequest'];
  #onPauseRequest: QuickReadControllerOptions['onPauseRequest'];
  #pendingPause?: Promise<void>;
  #onResumeRequest: QuickReadControllerOptions['onResumeRequest'];
  #onReleaseOwnership?: (generation: number | null) => void;
  #onEarcon?: (kind: 'start' | 'end', requestId: string) => void;
  #onRequestNextReply?: (nextReplyKey: string) => void;
  #getRate: () => number;
  #setRatePersist?: (rate: number) => void;
  #t: (key: string) => string;
  #modelWarmupMs: number;
  #clockVerifyMs: number;

  #settings: QuickReadSettings = { ...DEFAULT_QUICK_READ_SETTINGS };
  #listeners = new Set<(snap: QuickReadSnapshot) => void>();

  // Session state
  #requestId: string | null = null;
  #playbackGeneration = 0;
  #stateSeq = 0;
  #lifecycle: QuickReadLifecycle = 'cancelled';
  #contentRevision = 0;
  #synthesisEpoch = 0;
  #receivedPayload = false;
  #wakePrefetch?: () => void;
  #reservations = new Map<number, PrefetchReservation>();
  #modelUsage = new Map<string, QuickReadUsage & { model: string }>();
  #dispatchedBeforeMount = 0;
  #abortController: AbortController | null = null;
  #ownerGeneration: number | null = null;
  #latestYieldGeneration = 0;
  #ownershipQueue = Promise.resolve<number | null>(null);
  #warmupTimer: ReturnType<typeof setTimeout> | null = null;

  #status: QuickReadStatus = 'idle';
  #mode: QuickReadMode | null = null;
  #sourceKind: QuickReadSourceKind = 'none';
  #sourcePrivacy = quickReadSourcePrivacy({});
  #diskCache?: QuickReadAudioCache;
  #onHighlight?: (update: QuickReadHighlightUpdate) => void;
  #sourceMap: QuickReadSourceMap | null = null;
  #highlightRevision = 0;
  #audibleClause: number | undefined;
  #sourceLabel = '';
  #rawText = '';
  #rawBlocks: QuickReadTriggerPayload['blocks'] = [];
  #clauses: QuickReadClause[] = [];
  #clauseIndex = 0;
  #activeTarget: FrozenQuickReadTarget | null = null;
  #rate = 1.0;
  #hasNextReply = false;
  #nextReplyKey: string | null = null;
  #partialWarning = false;
  #pendingCloudChars = 0;
  #errorCode: string | null = null;
  #errorMessage: string | null = null;
  #lastBillingFailureKey: string | null = null;
  #clearingBilling = false;
  #confirmedCloudKey: string | null = null;
  #canRetry = false;
  #canSkip = false;
  #canReadClipboard = false;
  #clipboardCharEstimate = 0;
  #clipboardAgeSec: number | null = null;
  #drawerOpen = false;

  // Bounded in-memory LRU decoded audio cache (rate-1.0 mono PCM) for zero-cost
  // Pause/Resume, Prev sentence, Re-read, and live speed adjustments.
  #pcmCache = new Map<string, DecodedCacheEntry>();
  #pcmCacheBytes = 0;
  #taskAudio = new Map<string, DecodedCacheEntry>();
  #taskAudioKeysByClause = new Map<number, string>();
  #playbackPosition?: () => { index: number; offset: number } | undefined;
  #resumeOffset = 0;
  #synthesisFlights = new Map<string, SynthesisFlight>();

  constructor(options: QuickReadControllerOptions) {
    this.#diskCache = options.diskCache;
    this.#onHighlight = options.onHighlight;
    this.#catalog = options.voiceCatalog ?? new QuickReadVoiceCatalog(options.getServices);
    this.#systemSpeech = options.systemSpeech ?? new MacSystemSpeechAdapter();
    this.#isCustomAllowed = options.isCustomAllowed ?? (() => true);
    this.#customProvider = new OpenAICompatibleSpeechProvider(options.getServices, async () =>
      this.#isCustomAllowed(),
    );
    this.#edgeProvider = new EdgeSpeechProvider();
    this.#audio = options.audioDriver ?? (new WebAudioPlayer() as unknown as QuickReadAudioDriver);
    this.#customSynthesize = options.synthesize;
    this.#nativeSpeech = options.nativeSpeech;
    this.#onClaimOwnership = options.onClaimOwnership;
    this.#isRequestActive = options.isRequestActive;
    this.#onStopRequest = options.onStopRequest;
    this.#onPauseRequest = options.onPauseRequest;
    this.#onResumeRequest = options.onResumeRequest;
    this.#onReleaseOwnership = options.onReleaseOwnership;
    this.#onEarcon = options.onEarcon;
    this.#onRequestNextReply = options.onRequestNextReply;
    this.#getRate = options.getRate ?? (() => this.#rate);
    this.#setRatePersist = options.setRatePersist;
    this.#t = options.translate ?? defaultTranslate;
    this.#modelWarmupMs = options.modelWarmupMs ?? MODEL_WARMUP_NOTICE_MS;
    this.#clockVerifyMs = options.clockVerifyMs ?? AUDIO_CLOCK_VERIFY_TIMEOUT_MS;
    this.#rate = this.#clampRate(this.#getRate());

    this.#unsubscribePreferences = TTSUtils.subscribePreferences(() => {
      this.#audio.setVolume(TTSUtils.getVolume?.() ?? 1);
      if (this.#status === 'idle') this.#emit();
    });
    this.#unsubscribeCatalog = this.#catalog.subscribe(() => {
      if (this.#selectingVoice) return;
      this.#syncWithCatalogChange();
    });
  }

  dispose(): void {
    this.#unsubscribePreferences();
    this.#unsubscribeCatalog();
    void this.stop();
  }

  #syncWithCatalogChange(): void {
    if (this.#status === 'finished_reply') {
      this.#activeTarget = null;
      this.#confirmedCloudKey = null;
      this.#emit();
      return;
    }
    if (!this.#activeTarget || this.#status === 'idle') {
      if (this.#status === 'idle') this.#emit();
      return;
    }
    let resolved: FrozenQuickReadTarget | null;
    try {
      resolved = this.#catalog.resolve();
    } catch (error) {
      this.#invalidateSynthesis();
      this.#activeTarget = null;
      this.#confirmedCloudKey = null;
      this.#surfaceError(error, false, this.#clauseIndex);
      return;
    }
    const prev = this.#activeTarget;
    if (
      !resolved ||
      prev.serviceId !== resolved.serviceId ||
      prev.voiceId !== resolved.voiceId ||
      prev.modelId !== resolved.modelId ||
      prev.voiceVersion !== resolved.voiceVersion ||
      prev.configScopeHash !== resolved.configScopeHash ||
      prev.localOnly !== resolved.localOnly
    ) {
      const wasActive =
        this.#status === 'playing' ||
        this.#status === 'loading_model' ||
        (this.#status === 'extracting' && this.#clauses.length > 0);
      this.#invalidateSynthesis();
      this.#cancelActivePipeline();
      this.#activeTarget = resolved;
      this.#confirmedCloudKey = null;
      this.#resumeOffset = 0;
      if (wasActive && resolved && this.#lifecycle === 'active') {
        void this.#startPlaybackFrom(this.#clauseIndex, ++this.#playbackGeneration);
      } else if (!resolved) {
        this.#surfaceError(null, false, this.#clauseIndex, 'no_voice');
      } else {
        this.#emit();
      }
    }
  }

  #previewTarget(): FrozenQuickReadTarget | null {
    try {
      return this.#activeTarget ?? this.#catalog.resolve();
    } catch {
      return null;
    }
  }

  subscribe(listener: (snap: QuickReadSnapshot) => void): () => void {
    this.#listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.#listeners.delete(listener);
    };
  }

  getSettings(): QuickReadSettings {
    return normalizeQuickReadSettings(this.#settings);
  }

  updateSettings(patch: Partial<QuickReadSettings>): void {
    const oldMode = this.#settings.cloudPrefetchMode;
    this.#settings = normalizeQuickReadSettings({ ...this.#settings, ...patch });
    void this.#diskCache?.configure(this.#settings.diskCacheEnabled);
    if (oldMode !== this.#settings.cloudPrefetchMode) {
      this.#reclaimPrefetch();
      this.#wakePrefetch?.();
    }
    this.#emit();
  }

  getSnapshot(): QuickReadSnapshot {
    const target = this.#previewTarget();
    return {
      requestId: this.#requestId,
      stateSeq: this.#stateSeq,
      lifecycle: this.#lifecycle,
      cloudPrefetchMode: this.#settings.cloudPrefetchMode,
      paidCloud: Boolean(target && this.#isPaid(target)),
      ...this.#usage(target),
      status: this.#status,
      sourceLabel: this.#sourceLabel,
      engineBadge: target ? this.#modelName(target) : '默认音色',
      voiceId: target?.voiceId ?? '',
      localOnly: target?.localOnly ?? true,
      currentClause: this.#clauses[this.#clauseIndex]?.text ?? '',
      clauseIndex: this.#clauseIndex,
      totalClauses: this.#clauses.length,
      rate: this.#rate,
      skipCodeBlocks: this.#settings.skipCodeBlocks,
      hasNextReply: this.#hasNextReply,
      partialWarning: this.#partialWarning,
      pendingCloudChars: this.#pendingCloudChars,
      errorCode: this.#errorCode,
      errorMessage: this.#errorMessage,
      canRetry: this.#canRetry,
      canSkip: this.#canSkip,
      canReadClipboard: this.#canReadClipboard,
      clipboardCharEstimate: this.#clipboardCharEstimate,
      clipboardAgeSec: this.#clipboardAgeSec,
      selectionBubbleMode: this.#settings.selectionBubbleMode,
      earconEnabled: this.#settings.earconEnabled,
      clauses: this.#clauses,
      nextReplyKey: this.#nextReplyKey,
      rawBlocks: this.#rawBlocks,
      rawText: this.#rawText,
      sourceKind: this.#sourceKind,
      ...this.#sourcePrivacy,
      mode: this.#mode,
      drawerOpen: this.#drawerOpen,
    };
  }

  getPanelState(): QuickReadPanelState {
    const {
      clauses,
      nextReplyKey,
      rawBlocks,
      rawText,
      sourceKind,
      sourceOrigin,
      originChain,
      allowDiskCache,
      mode,
      drawerOpen,
      ...panel
    } = this.getSnapshot();
    return panel;
  }

  #adoptRequest(state: QuickReadRequestState): boolean {
    if (state.stateSeq < this.#stateSeq) return false;
    if (
      state.requestId === this.#requestId &&
      this.#lifecycle === 'cancelled' &&
      state.lifecycle !== 'cancelled'
    )
      return false;
    if (state.requestId !== this.#requestId) {
      this.#invalidateSynthesis();
      this.#cancelActivePipeline();
      this.#releaseOwnership();
      this.#clearSessionContent();
      this.#clearMemoryCache();
      this.#modelUsage.clear();
      this.#dispatchedBeforeMount = state.actualDispatchedChars ?? 0;
      this.#activeTarget = null;
      this.#receivedPayload = false;
      this.#requestId = state.requestId;
      this.#pendingPause = undefined;
      this.#pendingCloudChars = 0;
      this.#confirmedCloudKey = null;
      this.#lastBillingFailureKey = null;
      this.#errorCode = null;
      this.#errorMessage = null;
      this.#canRetry = false;
      this.#canSkip = false;
      this.#canReadClipboard = false;
      this.#status = 'extracting';
    }
    // A renderer-initiated pause freezes immediately. A payload stamped just before
    // the native pause arrives can still bring text, but cannot unfreeze the task.
    const pausePending = this.#lifecycle === 'frozen' && this.#stateSeq === state.stateSeq;
    this.#stateSeq = state.stateSeq;
    if (!pausePending || state.lifecycle !== 'active') this.#lifecycle = state.lifecycle;
    return true;
  }

  beginExtracting(state: QuickReadRequestState): void {
    if (!this.#adoptRequest(state) || this.#receivedPayload) return;
    this.#status = state.lifecycle === 'frozen' ? 'paused' : 'extracting';
    this.#emit();
  }

  /** Entry point when native Rust/AX delivers an extracted payload. */
  async handleTrigger(payload: QuickReadTriggerPayload, onAccepted?: () => void): Promise<void> {
    const wasPaused = this.#requestId === payload.requestId && this.#status === 'paused';
    if (!this.#adoptRequest(payload) || this.#receivedPayload || this.#lifecycle === 'cancelled')
      return;
    this.#receivedPayload = true;
    onAccepted?.();
    const token = ++this.#playbackGeneration;
    this.#contentRevision += 1;
    this.#mode = payload.mode;
    this.#sourceKind = payload.sourceKind;
    this.#sourcePrivacy = quickReadSourcePrivacy(payload);
    this.#sourceMap = payload.sourceMap ?? null;
    this.#hasNextReply = Boolean(payload.hasNextReply);
    this.#nextReplyKey = payload.nextReplyKey ?? null;
    this.#partialWarning = Boolean(payload.partialContentWarning);
    this.#clipboardAgeSec = payload.clipboardAgeSec ?? null;
    this.#clipboardCharEstimate = payload.sourceKind === 'clipboard' ? payload.charCount : 0;
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#canRetry = false;
    this.#canSkip = false;

    if (payload.errorCode || !payload.text.trim()) {
      this.#clearSessionContent();
      this.#status = 'error';
      const knownErrors = [
        'ax_permission_denied',
        'no_selection',
        'no_anchor',
        'window_unavailable',
        'selection_expired',
        'empty_text',
      ];
      this.#errorCode = knownErrors.find((code) => code === payload.errorCode) ?? 'empty_text';
      this.#errorMessage =
        this.#errorCode === 'selection_expired'
          ? '选区已过期，请重新选择文字。'
          : '未获取到可朗读的文字。';
      this.#canReadClipboard =
        payload.errorCode === 'ax_permission_denied' ||
        payload.errorCode === 'no_selection' ||
        payload.errorCode === 'no_anchor' ||
        payload.errorCode === 'window_unavailable';
      this.#emit();
      return;
    }

    this.#rawText = payload.text;
    this.#rawBlocks = payload.blocks ?? [];
    this.#sourceLabel = this.#formatSourceLabel(payload);
    this.#clauses = buildQuickReadClauses({
      text: this.#rawText,
      blocks: this.#rawBlocks,
      skipCodeBlocks: this.#settings.skipCodeBlocks,
      explicitSelection: payload.mode === 'selection' || payload.sourceKind === 'selection',
    });
    this.#clauseIndex = 0;

    if (this.#clauses.length === 0) {
      this.#status = 'error';
      this.#errorCode = 'empty_after_clean';
      this.#errorMessage = '清洗后没有可朗读的正文内容（可能全是代码块或按钮）。';
      this.#emit();
      return;
    }

    if (wasPaused || this.#lifecycle === 'frozen') {
      this.#status = 'paused';
      this.#emit();
      return;
    }
    await this.#startPlaybackFrom(this.#clauseIndex, token, this.#resumeOffset);
  }

  async confirmCloud(): Promise<void> {
    if (this.#status !== 'awaiting_cloud_confirm' || this.#clauses.length === 0) return;
    const target = this.#activeTarget;
    if (!target || !target.voiceId) return;
    if (this.#lifecycle !== 'active') return;
    const key = this.#buildCloudConfirmKey(target);
    if (this.#nativeSpeech) {
      const requestId = this.#requestId;
      const stateSeq = this.#stateSeq;
      const generation = this.#playbackGeneration;
      if (
        !requestId ||
        !(await this.#nativeSpeech.confirmCloud(requestId, stateSeq, key).catch(() => false))
      )
        return;
      if (
        generation !== this.#playbackGeneration ||
        this.#lifecycle !== 'active' ||
        this.#stateSeq !== stateSeq
      )
        return;
    }
    this.#confirmedCloudKey = key;
    this.#pendingCloudChars = 0;
    const token = ++this.#playbackGeneration;
    await this.#startPlaybackFrom(this.#clauseIndex, token, this.#resumeOffset);
  }

  async togglePause(): Promise<void> {
    if (
      this.#status === 'playing' ||
      this.#status === 'loading_model' ||
      this.#status === 'extracting'
    ) {
      await this.pause();
    } else if (this.#status === 'paused') {
      await this.resume();
    } else if (this.#status === 'finished_reply') {
      await this.rereadReply();
    }
  }

  async pause(): Promise<void> {
    if (this.#lifecycle === 'cancelled' || this.#status === 'idle') return;
    const position = this.#playbackPosition?.();
    if (position) {
      this.#clauseIndex = position.index;
      this.#resumeOffset = position.offset;
    }
    if (this.#lifecycle === 'active' && this.#requestId && this.#onPauseRequest) {
      const requestId = this.#requestId;
      const seq = this.#stateSeq;
      this.#pendingPause = this.#onPauseRequest(requestId, seq)
        .then((state) => {
          if (state && this.#requestId === requestId && this.#lifecycle === 'frozen') {
            this.#adoptRequest(state);
            this.#emit();
          }
        })
        .catch(() => {});
    }
    this.#lifecycle = 'frozen';
    this.#confirmedCloudKey = null;
    this.#cancelActivePipeline();
    this.#releaseOwnership();
    this.#status = 'paused';
    this.#emit();
  }

  async resume(): Promise<void> {
    if (this.#status !== 'paused' || this.#clauses.length === 0 || !this.#requestId) return;
    const pausedRequest = this.#requestId;
    if (this.#pendingPause) await this.#pendingPause;
    if (this.#requestId !== pausedRequest || this.#status !== 'paused') return;
    if (this.#lifecycle === 'frozen') {
      if (this.#onResumeRequest) {
        const requestId = this.#requestId;
        const stateSeq = this.#stateSeq;
        const state = await this.#onResumeRequest(requestId, stateSeq).catch(() => null);
        if (
          this.#requestId !== requestId ||
          this.#stateSeq !== stateSeq ||
          this.#lifecycle !== 'frozen' ||
          !state ||
          state.lifecycle !== 'active' ||
          !this.#adoptRequest(state)
        )
          return;
      }
      this.#lifecycle = 'active';
    }
    void this.#diskCache?.sweep();
    await this.#startPlaybackFrom(
      this.#clauseIndex,
      ++this.#playbackGeneration,
      this.#resumeOffset,
    );
  }

  async stop(options?: {
    releaseOwnership?: boolean;
    nativeState?: QuickReadRequestState;
  }): Promise<void> {
    const nativeState = options?.nativeState;
    if (nativeState && !this.#adoptRequest(nativeState)) return;
    const requestId = this.#requestId;
    const notifyNative = !nativeState && requestId && this.#lifecycle !== 'cancelled';
    this.#lifecycle = 'cancelled';
    this.#invalidateSynthesis();
    this.#cancelActivePipeline();
    this.#clearSessionContent();
    this.#clearMemoryCache();
    this.#status = 'idle';
    this.#activeTarget = null;
    this.#pendingCloudChars = 0;
    this.#clipboardCharEstimate = 0;
    this.#clipboardAgeSec = null;
    this.#confirmedCloudKey = null;
    this.#lastBillingFailureKey = null;
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#canRetry = false;
    this.#canSkip = false;
    if (options?.releaseOwnership !== false) this.#releaseOwnership();
    else this.#ownerGeneration = null;
    this.#emit();
    if (notifyNative) await this.#onStopRequest?.(requestId);
  }

  async yieldToOtherOwner(generation: number): Promise<void> {
    this.#latestYieldGeneration = Math.max(this.#latestYieldGeneration, generation);
    if (
      this.#lifecycle !== 'active' ||
      this.#ownerGeneration === null ||
      this.#ownerGeneration >= generation
    )
      return;
    await this.stop({ releaseOwnership: false });
  }

  async prevClause(): Promise<void> {
    await this.jumpToClause(this.#clauseIndex - 1);
  }

  async nextClause(): Promise<void> {
    if (this.#clauseIndex + 1 < this.#clauses.length)
      await this.jumpToClause(this.#clauseIndex + 1);
  }

  async jumpToClause(index: number): Promise<void> {
    if (this.#clauses.length === 0 || this.#lifecycle === 'cancelled') return;
    this.#cancelActivePipeline();
    const generation = this.#playbackGeneration;
    this.#clauseIndex = Math.min(Math.max(0, index), this.#clauses.length - 1);
    this.#resumeOffset = 0;
    this.#emit();
    if (this.#lifecycle === 'frozen') return;
    await new Promise((resolve) => setTimeout(resolve, STEP_DEBOUNCE_MS));
    if (generation !== this.#playbackGeneration) return;
    await this.#startPlaybackFrom(this.#clauseIndex, generation);
  }

  async retryClause(): Promise<void> {
    if (this.#clauses.length === 0) return;
    if (this.#lifecycle !== 'active' || this.#status !== 'error' || this.#clearingBilling) return;
    if (this.#lastBillingFailureKey) {
      const key = this.#lastBillingFailureKey;
      const generation = this.#playbackGeneration;
      if (this.#nativeSpeech) {
        if (!this.#requestId) return;
        this.#clearingBilling = true;
        try {
          if (
            !(await this.#nativeSpeech
              .clearBillingState(this.#requestId, this.#stateSeq, key)
              .catch(() => false))
          )
            return;
        } finally {
          this.#clearingBilling = false;
        }
        if (generation !== this.#playbackGeneration || this.#lastBillingFailureKey !== key) return;
      }
      quickReadBillingLedger.delete(key);
      this.#lastBillingFailureKey = null;
    }
    const token = ++this.#playbackGeneration;
    await this.#startPlaybackFrom(this.#clauseIndex, token);
  }

  async skipClause(): Promise<void> {
    if (this.#clauses.length === 0) return;
    if (this.#lifecycle !== 'active' || this.#status !== 'error' || this.#clearingBilling) return;
    if (this.#clauseIndex + 1 >= this.#clauses.length) {
      this.#taskAudio.clear();
      this.#status = 'finished_reply';
      this.#errorCode = null;
      this.#errorMessage = null;
      this.#lastBillingFailureKey = null;
      this.#canRetry = this.#canSkip = false;
      this.#emit();
      return;
    }
    const token = ++this.#playbackGeneration;
    await this.#startPlaybackFrom(this.#clauseIndex + 1, token);
  }

  async rereadReply(): Promise<void> {
    if (this.#clauses.length === 0) return;
    const token = ++this.#playbackGeneration;
    await this.#startPlaybackFrom(0, token);
  }

  continueNextReply(): void {
    if (!this.#hasNextReply || !this.#nextReplyKey) return;
    this.#onRequestNextReply?.(this.#nextReplyKey);
  }

  async setRate(nextRate: number, persist = true): Promise<void> {
    const clamped = this.#clampRate(nextRate);
    const position = this.#playbackPosition?.();
    this.#reclaimPrefetch();
    this.#rate = clamped;
    if (persist) this.#setRatePersist?.(clamped);
    // Re-stretch current & upcoming clauses from decoded rate-1.0 cache (ZERO extra synthesis!)
    if (this.#abortController && this.#lifecycle === 'active') {
      const token = ++this.#playbackGeneration;
      await this.#startPlaybackFrom(
        position?.index ?? this.#clauseIndex,
        token,
        position?.offset ?? this.#resumeOffset,
      );
    } else {
      this.#emit();
    }
  }

  async toggleSkipCodeBlocks(): Promise<void> {
    const wasPlaying = this.#abortController !== null || this.#status === 'awaiting_cloud_confirm';
    this.#contentRevision += 1;
    this.#reclaimPrefetch();
    const current = this.#clauses[this.#clauseIndex];
    this.#settings.skipCodeBlocks = !this.#settings.skipCodeBlocks;
    this.#confirmedCloudKey = null;
    if (this.#rawText) {
      this.#clauses = buildQuickReadClauses({
        text: this.#rawText,
        blocks: this.#rawBlocks,
        skipCodeBlocks: this.#settings.skipCodeBlocks,
        explicitSelection: this.#mode === 'selection' || this.#sourceKind === 'selection',
      });
      this.#clauseIndex = relocateQuickReadClause(current, this.#clauses);
    }
    if (wasPlaying && this.#clauses.length > 0) {
      const token = ++this.#playbackGeneration;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else {
      this.#emit();
    }
  }

  async selectVoice(selection: QuickReadVoiceSelection): Promise<void> {
    this.#selectingVoice = true;
    let target: FrozenQuickReadTarget;
    try {
      target = this.#catalog.select(selection);
    } finally {
      this.#selectingVoice = false;
    }
    const prevStatus = this.#status;
    // ALWAYS invalidate any in-flight synthesis immediately when switching voices
    // (critical so switching from cloud MiniMax -> local VoxCPM2 mid-request NEVER
    // lets the old task send clause 2+ to the cloud!).
    this.#invalidateSynthesis();
    this.#cancelActivePipeline();
    this.#activeTarget = prevStatus === 'idle' ? null : target;
    this.#resumeOffset = 0;
    this.#confirmedCloudKey = null;
    this.#lastBillingFailureKey = null;

    if (
      prevStatus === 'playing' ||
      prevStatus === 'loading_model' ||
      (prevStatus === 'extracting' && this.#clauses.length > 0)
    ) {
      const token = ++this.#playbackGeneration;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else if (prevStatus === 'error' && this.#clauses.length > 0) {
      const token = ++this.#playbackGeneration;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else {
      // Keep paused/idle/awaiting_cloud_confirm/finished_reply in place without auto-playing.
      if (prevStatus === 'awaiting_cloud_confirm') {
        this.#pendingCloudChars = 0;
        const token = ++this.#playbackGeneration;
        await this.#startPlaybackFrom(this.#clauseIndex, token);
      } else {
        this.#emit();
      }
    }
  }

  setDrawerOpen(open: boolean): void {
    this.#drawerOpen = open;
    this.#emit();
  }

  dismissError(): void {
    if (this.#status !== 'error') return;
    void this.stop();
  }

  async handleAutoPause(reason?: string, state?: QuickReadRequestState): Promise<void> {
    if (state && !this.#adoptRequest(state)) return;
    if (this.#lifecycle === 'cancelled' || this.#status === 'idle') return;
    this.#lifecycle = 'frozen';
    this.#confirmedCloudKey = null;
    if (reason === 'audio_route_changed') this.#errorMessage = '音频设备已切换，已自动暂停防外放。';
    await this.pause();
  }

  #buildCloudConfirmKey(target: FrozenQuickReadTarget): string {
    return digestQuickReadIdentity([this.#contentRevision, this.#synthesisKey(target, '')]);
  }

  #isPaid(target: FrozenQuickReadTarget): boolean {
    return target.paidCloud;
  }

  #confirmThreshold(): number {
    return Math.min(2000, this.#settings.cloudConfirmThreshold);
  }

  #awaitCloudConfirmation(totalChars: number): void {
    this.#detachPlayback();
    this.#releaseOwnership();
    this.#pendingCloudChars = totalChars;
    this.#status = 'awaiting_cloud_confirm';
    this.#emit();
  }

  async #startPlaybackFrom(startIndex: number, generation: number, rawOffset = 0): Promise<void> {
    if (this.#lifecycle !== 'active' || generation !== this.#playbackGeneration || !this.#requestId)
      return;
    this.#detachPlayback();
    const requestId = this.#requestId;
    const firstIndex = Math.min(Math.max(0, startIndex), this.#clauses.length - 1);
    let target: FrozenQuickReadTarget | null;
    try {
      target = this.#activeTarget ?? this.#catalog.resolve();
      if (!target?.voiceId) {
        this.#surfaceError(null, false, firstIndex, 'no_voice');
        return;
      }
    } catch (error) {
      this.#surfaceError(error, false, firstIndex);
      return;
    }
    const abort = new AbortController();
    this.#abortController = abort;
    const current = () => !abort.signal.aborted && generation === this.#playbackGeneration;
    this.#clauseIndex = firstIndex;
    this.#resumeOffset = rawOffset;
    this.#activeTarget = target;
    this.#status = 'extracting';
    this.#pendingCloudChars = 0;
    this.#errorCode = this.#errorMessage = this.#lastBillingFailureKey = null;
    this.#canRetry = this.#canSkip = false;
    this.#emit();

    try {
      const totalChars = this.#estimatedChars(target);
      if ((this.#isPaid(target) || !target.localOnly) && totalChars > this.#confirmThreshold()) {
        const confirmKey = this.#buildCloudConfirmKey(target);
        if (!current()) return;
        if (this.#confirmedCloudKey !== confirmKey) {
          this.#awaitCloudConfirmation(totalChars);
          return;
        }
      }
    } catch (err) {
      if (current()) this.#surfaceError(err, false, firstIndex);
      return;
    }

    try {
      await this.#audio.ensureContext();
    } catch {
      if (current()) this.#surfaceError(null, false, firstIndex, 'audio_context_failed');
      return;
    }
    if (!current()) return;
    const claimOwnership = this.#onClaimOwnership;
    if (claimOwnership && this.#ownerGeneration === null) {
      let claimFailed = false;
      const claim = this.#ownershipQueue
        .then(() => (current() ? claimOwnership(requestId) : null))
        .catch(() => {
          claimFailed = true;
          return null;
        });
      this.#ownershipQueue = claim;
      const owner = await claim;
      if (!current()) {
        if (owner !== null) this.#onReleaseOwnership?.(owner);
        return;
      }
      if (claimFailed) {
        this.#surfaceError(null, false, firstIndex, 'native_bridge_unavailable');
        return;
      }
      if (owner === null) return;
      this.#ownerGeneration = owner;
      if (owner < this.#latestYieldGeneration) {
        await this.yieldToOtherOwner(this.#latestYieldGeneration);
        return;
      }
    }
    this.#audio.setVolume(TTSUtils.getVolume?.() ?? 1);

    if (target.localOnly) {
      this.#warmupTimer = setTimeout(() => {
        if (!current()) return;
        this.#status = 'loading_model';
        this.#emit();
      }, this.#modelWarmupMs);
    }

    let prepared: PreparedAudio;
    try {
      prepared = await this.#prepareClause(firstIndex, target, abort.signal, rawOffset);
      if (!current()) return;
      this.#clearWarmupTimer();
    } catch (err) {
      if (current() && !isQuickReadAbort(err)) this.#surfaceError(err, true, firstIndex);
      return;
    }
    if (!current()) return;
    if (this.#isRequestActive) {
      let active = false;
      try {
        active = await this.#isRequestActive(requestId);
      } catch {
        if (current()) this.#surfaceError(null, false, firstIndex, 'native_bridge_unavailable');
        return;
      }
      if (!active) return;
    }
    if (!current()) return;
    if (prepared.diskHit && !prepared.diskHit.valid(prepared.buffer.duration * 1000 + 250)) {
      try {
        prepared = await this.#prepareClause(
          firstIndex,
          target,
          abort.signal,
          rawOffset,
          undefined,
          undefined,
          undefined,
          false,
          false,
        );
      } catch (error) {
        if (current() && !isQuickReadAbort(error)) this.#surfaceError(error, true, firstIndex);
        return;
      }
      if (!current()) return;
    }

    const paid = this.#isPaid(target);
    const scheduled: Array<{ index: number; audio: Omit<PreparedAudio, 'buffer'> }> = [];
    let naturalEnd = firstIndex - 1;
    let started = -1;
    let nextIndex = firstIndex + 1;
    let feeding = false;
    let deferDisk = -1;
    let ready = false;
    let failure: { index: number; error: unknown } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clockBefore = this.#audio.getAudioClockTime?.() ?? 0;

    const session = this.#audio.startSession(
      (event) => {
        if (!current()) return;
        if (event.type === 'chunk-audible' && event.generation === session) {
          const chunk = scheduled[event.chunkIndex];
          if (!chunk) return;
          started = event.chunkIndex;
          this.#clauseIndex = chunk.index;
          this.#updateHighlight(chunk.index);
          this.#resumeOffset = chunk.audio.trimStartSec;
          this.#reservations.delete(chunk.index);
          this.#emit();
          kick();
        } else if (event.type === 'chunk-end' && event.generation === session) {
          const chunk = scheduled[event.chunkIndex];
          if (!chunk || chunk.index !== naturalEnd + 1) return;
          naturalEnd = chunk.index;
          this.#releaseFinishedTaskAudio(naturalEnd);
          if (this.#audibleClause === chunk.index) this.#updateHighlight();
          kick();
        } else if (event.type === 'session-end') {
          this.#detachPlayback();
          this.#taskAudio.clear();
          this.#taskAudioKeysByClause.clear();
          this.#resumeOffset = 0;
          this.#releaseOwnership();
          this.#status = 'finished_reply';
          if (this.#settings.earconEnabled) this.#onEarcon?.('end', requestId);
          this.#emit();
        } else if (event.type === 'context-error') {
          this.#surfaceError(null, false, this.#clauseIndex, 'audio_interrupted');
        }
      },
      { audibleEvents: true },
    );
    this.#playbackPosition = () => {
      const position = this.#audio.getPlaybackPosition?.(session);
      const chunk = position && scheduled[position.chunkIndex];
      if (chunk && chunk.index <= naturalEnd && chunk.index + 1 < this.#clauses.length) {
        return { index: chunk.index + 1, offset: 0 };
      }
      return chunk ? { index: chunk.index, offset: position.mediaTimeSec } : undefined;
    };
    const schedule = (index: number, audio: PreparedAudio) => {
      const { buffer, diskHit, ...timing } = audio;
      diskHit?.count();
      scheduled.push({ index, audio: timing });
      this.#audio.scheduleChunk(session, buffer, {
        trimStartSec: audio.trimStartSec,
        mediaScale: audio.mediaScale,
        gapSec: CLAUSE_GAP_SEC / this.#rate,
      });
    };
    const pump = async () => {
      if (!ready || !current() || feeding) return;
      if (failure) {
        if (failure.index <= naturalEnd + 1) this.#surfaceError(failure.error, true, failure.index);
        return;
      }
      if (nextIndex >= this.#clauses.length) {
        this.#audio.endSession(session);
        return;
      }
      const required = nextIndex <= naturalEnd + 1;
      if (!required && nextIndex === deferDisk) return;
      let reservation: PrefetchReservation | undefined;
      if (!required) {
        if (
          started < 0 ||
          nextIndex - this.#clauseIndex > (paid ? 1 : LOOPBACK_MAX_LOOKAHEAD_SENTENCES)
        )
          return;
        if (paid) {
          const mode = this.#settings.cloudPrefetchMode;
          if (mode === 'zero_prefetch') return;
          const chars = this.#effectiveText(target, this.#clauses[nextIndex]!.text).length;
          if (
            !this.#reservations.has(nextIndex) &&
            (this.#reservations.size + 1 > 1 ||
              this.#pendingPrefetchChars() + chars > CLOUD_PREFETCH_CHAR_LIMIT)
          )
            return;
          const { audio } = scheduled[started]!;
          const elapsed = this.#audio.getAudibleChunkElapsed?.(session, started) ?? 0;
          const rawElapsed = Math.max(
            0,
            Math.min(
              audio.rawDurationSec,
              audio.trimStartSec - audio.rawStartSec + elapsed * audio.mediaScale,
            ),
          );
          const rawRemaining = audio.rawDurationSec - rawElapsed;
          if (
            elapsed < 0 ||
            (mode === 'smart_tail' &&
              rawRemaining / this.#rate > SMART_TAIL_SECONDS &&
              !(
                audio.rawDurationSec > 0 && rawElapsed / audio.rawDurationSec >= SMART_TAIL_PROGRESS
              ))
          ) {
            if (this.#audio.getAudibleChunkElapsed) timer = setTimeout(kick, 40);
            return;
          }
          reservation = { chars, model: this.#modelKey(target), abort: new AbortController() };
          this.#reservations.set(nextIndex, reservation);
          this.#emit();
        }
      }
      const candidateIndex = nextIndex;
      feeding = true;
      const eligible = () =>
        !reservation ||
        candidateIndex <= naturalEnd + 1 ||
        this.#reservations.get(candidateIndex) === reservation;
      try {
        const audio = await this.#prepareClause(
          nextIndex,
          target,
          abort.signal,
          0,
          eligible,
          reservation?.abort.signal,
          () => nextIndex <= naturalEnd + 1,
        );
        if (!current()) return;
        if (!eligible()) return;
        schedule(nextIndex, audio);
        nextIndex += 1;
      } catch (error) {
        if (!current() || !eligible() || isQuickReadAbort(error)) return;
        this.#reservations.delete(nextIndex);
        if (error instanceof DeferredDiskHit) {
          deferDisk = nextIndex;
          this.#emit();
          if (nextIndex <= naturalEnd + 1) queueMicrotask(kick);
          return;
        }
        failure = { index: nextIndex, error };
        this.#emit();
      } finally {
        feeding = false;
        if (current() && !eligible()) queueMicrotask(kick);
      }
      kick();
    };
    const kick = () => {
      clearTimeout(timer);
      void pump();
    };
    abort.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    this.#wakePrefetch = kick;
    this.#status = 'playing';
    schedule(firstIndex, prepared);
    if (this.#settings.earconEnabled) this.#onEarcon?.('start', requestId);
    this.#emit();
    if (
      this.#audio.getAudioClockTime &&
      !target.localOnly &&
      !(await this.#verifyAudioClockAdvances(clockBefore, abort.signal))
    )
      return;
    if (!current()) return;
    ready = true;
    kick();
  }

  async #verifyAudioClockAdvances(before: number, signal: AbortSignal): Promise<boolean> {
    const started = Date.now();
    while (!signal.aborted && Date.now() - started < this.#clockVerifyMs) {
      if ((this.#audio.getAudioClockTime?.() ?? 0) > before + 0.005) return true;
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    if (!signal.aborted) this.#surfaceError(null, false, this.#clauseIndex, 'audio_clock_stalled');
    return false;
  }

  #speechRequest(target: FrozenQuickReadTarget, text: string) {
    return {
      lang: target.lang || 'zh-CN',
      text: text.normalize('NFC'),
      voice:
        target.engine === CUSTOM_TTS_PROVIDER_ID
          ? customVoiceId(target.serviceId, target.voiceId)
          : target.voiceId,
      rate: 1,
      pitch: 1,
    };
  }

  #effectiveText(target: FrozenQuickReadTarget, text: string): string {
    if (this.#customSynthesize) return text;
    const request = this.#speechRequest(target, text);
    if (target.engine === CUSTOM_TTS_PROVIDER_ID)
      return this.#customProvider.effectiveText(request, target.service);
    if (target.engine === 'edge-tts') return this.#edgeProvider.effectiveText(request);
    return text;
  }

  #synthesisKey(target: FrozenQuickReadTarget, text: string): string {
    const request = this.#speechRequest(target, text);
    return digestQuickReadIdentity([
      'quick-read-audio-v2',
      target.engine,
      target.serviceId,
      target.modelId,
      target.voiceId,
      target.voiceVersion,
      target.engine === MAC_SYSTEM_SPEECH
        ? 'native-pcm16-wav-v1'
        : (target.service?.responseFormat ?? 'mp3'),
      this.#effectiveText(target, text).normalize('NFC'),
      request.lang,
      request.rate,
      request.pitch,
      target.service?.instructions,
      target.configScopeHash,
    ]);
  }

  #reuseMemoryAudio(
    key: string,
    target: FrozenQuickReadTarget,
    text: string,
    clauseIndex?: number,
  ): DecodedCacheEntry | undefined {
    const hit = this.#taskAudio.get(key) ?? this.#pcmCache.get(key);
    if (hit) {
      hit.privacy.allowDiskCache &&= this.#sourcePrivacy.allowDiskCache;
      const inPcm = this.#pcmCache.delete(key);
      if (inPcm) this.#pcmCache.set(key, hit);
      if (typeof clauseIndex === 'number') {
        if (this.#status !== 'finished_reply' && this.#taskAudio.has(key)) {
          this.#bindTaskAudioClause(clauseIndex, key);
        } else if (inPcm) {
          this.#unbindTaskAudioClause(clauseIndex);
        }
      }
      this.#usageFor(target).cacheReusedChars += this.#effectiveText(target, text).length;
    }
    return hit;
  }

  async #fetchClause(
    index: number,
    target: FrozenQuickReadTarget,
    playback: AbortSignal,
    eligible = () => true,
    prefetch?: AbortSignal,
    allowDiskRead = true,
    allowDiskWrite = true,
  ): Promise<DecodedCacheEntry> {
    const text = this.#clauses[index]!.text;
    const requestId = this.#requestId!;
    const epoch = this.#synthesisEpoch;
    const stateSeq = this.#stateSeq;
    const privacy = { ...this.#sourcePrivacy };
    const disk = this.#diskCache;
    const diskEpoch = disk?.capture(privacy.allowDiskCache);
    if (playback.aborted) throw quickReadAbort();
    const key = this.#synthesisKey(target, text);
    const hit = this.#reuseMemoryAudio(key, target, text, index);
    if (hit) return hit;
    const joinFlight = async (flight: SynthesisFlight): Promise<DecodedCacheEntry> => {
      flight.privacy.allowDiskCache &&= this.#sourcePrivacy.allowDiskCache;
      try {
        return await subscribeToAudio(flight.audio, playback);
      } catch (error) {
        if (
          isQuickReadAbort(error) &&
          !playback.aborted &&
          eligible() &&
          this.#lifecycle === 'active'
        ) {
          return this.#fetchClause(
            index,
            target,
            playback,
            eligible,
            prefetch,
            allowDiskRead,
            allowDiskWrite,
          );
        }
        throw error;
      }
    };
    const flight = this.#synthesisFlights.get(key);
    if (flight) return joinFlight(flight);
    if (this.#isRequestActive) {
      let active = false;
      try {
        active = await this.#isRequestActive(requestId);
      } catch {
        throw new QuickReadVoiceError(
          'native_bridge_unavailable',
          '语音控制通道暂时不可用，请重试。',
        );
      }
      if (!active) throw quickReadAbort();
    }
    if (playback.aborted || epoch !== this.#synthesisEpoch || !eligible()) throw quickReadAbort();
    const diskToken = await diskEpoch;
    if (disk && allowDiskRead) {
      const cached = await disk.read(diskToken, requestId, key);
      if (playback.aborted || epoch !== this.#synthesisEpoch || !eligible()) throw quickReadAbort();
      if (cached) {
        let decoded: TTSAudioBuffer | undefined;
        try {
          decoded = await subscribeToAudio(this.#audio.decode(cached.audio), playback);
          if (!decoded.length) throw new Error('empty_audio');
        } catch (error) {
          if (isQuickReadAbort(error)) throw error;
          await disk.discard(diskToken, requestId, key);
          decoded = undefined;
        }
        const valid = (ms = 0) =>
          disk.isCurrent(diskToken) &&
          Date.now() + ms < cached.expiresAtMs &&
          performance.now() + ms < cached.expiresAtMonotonicMs;
        if (decoded && valid() && epoch === this.#synthesisEpoch && eligible()) {
          const samples = decoded.getChannelData(0).slice();
          return {
            samples,
            sampleRate: decoded.sampleRate,
            byteLength: samples.byteLength,
            privacy,
            diskHit: {
              valid,
              count: () => {
                this.#usageFor(target).cacheReusedChars += this.#effectiveText(target, text).length;
              },
            },
          };
        }
      }
    }
    // Another generation may have been waiting on the native lifecycle check.
    const remote = this.#isPaid(target) || target.engine === 'edge-tts';
    const native = remote ? this.#nativeSpeech : undefined;
    const previous = native ? await native.getBillingState(key) : quickReadBillingLedger.get(key);
    if (playback.aborted || epoch !== this.#synthesisEpoch || !eligible()) throw quickReadAbort();
    const filled = this.#reuseMemoryAudio(key, target, text, index);
    if (filled) return filled;
    const existing = this.#synthesisFlights.get(key);
    if (existing) return joinFlight(existing);
    if (native && previous) quickReadBillingLedger.set(key, previous);
    if (remote && (isUncertainQuickReadBilling(previous) || previous === 'in_flight')) {
      throw new QuickReadBillingError(
        key,
        previous === 'succeeded_but_decode_failed',
        previous === 'in_flight',
      );
    }
    const abort = new AbortController();
    const usage = this.#usageFor(target);
    const billing: { state: QuickReadBillingState } = { state: 'not_sent' };
    let gate: QuickReadDispatchGate | undefined;
    let dispatchError: unknown;
    const ledger = (state: QuickReadBillingState) => {
      billing.state = state;
      if (remote) quickReadBillingLedger.set(key, state);
    };
    ledger('not_sent');
    let counted = false;
    const onSubmitted = (chars: number) => {
      if (counted) return;
      counted = true;
      if (billing.state === 'not_sent') ledger('in_flight');
      usage.actualDispatchedChars += chars;
      queueMicrotask(() => {
        if (epoch === this.#synthesisEpoch) this.#emit();
      });
    };
    const checkBeforeSend = () => {
      if (
        abort.signal.aborted ||
        playback.aborted ||
        !eligible() ||
        this.#requestId !== requestId ||
        this.#stateSeq !== stateSeq ||
        epoch !== this.#synthesisEpoch ||
        this.#lifecycle !== 'active'
      )
        throw quickReadAbort();
      const confirmationKey = this.#buildCloudConfirmKey(target);
      const estimatedChars = this.#estimatedChars(target);
      if (
        remote &&
        estimatedChars > this.#confirmThreshold() &&
        this.#confirmedCloudKey !== confirmationKey
      ) {
        this.#awaitCloudConfirmation(estimatedChars);
        throw quickReadAbort();
      }
      const state = quickReadBillingLedger.get(key);
      if (remote && (isUncertainQuickReadBilling(state) || state === 'in_flight')) {
        throw new QuickReadBillingError(
          key,
          state === 'succeeded_but_decode_failed',
          state === 'in_flight',
        );
      }
      return { confirmationKey, estimatedChars };
    };
    const beforeSend = (chars: number) => {
      try {
        checkBeforeSend();
        onSubmitted(chars);
      } catch (error) {
        dispatchError = error;
        throw error;
      }
    };
    const dispatch = native
      ? async (transport: QuickReadSpeechTransport, chars: number) => {
          try {
            const { estimatedChars, confirmationKey } = checkBeforeSend();
            gate = {
              requestId,
              stateSeq,
              key,
              chars,
              estimatedChars,
              confirmationKey,
              attemptId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
              confirmThreshold: this.#confirmThreshold(),
              confirmedKey: this.#confirmedCloudKey,
            };
            return await native.dispatch(gate, transport, onSubmitted);
          } catch (error) {
            dispatchError = error === 'dispatch_cancelled' ? quickReadAbort() : error;
            throw dispatchError;
          }
        }
      : undefined;
    const onDefinitiveError = () => {
      if ((billing.state === 'in_flight' || (native && gate)) && !abort.signal.aborted)
        ledger('definitive_error');
    };
    const onAbort = () => {
      if (native && gate) native.cancel(gate, false);
      if (billing.state === 'in_flight') ledger('uncertain_billing');
    };
    const cancelPending = () => {
      if (native && gate) native.cancel(gate, true);
    };
    abort.signal.addEventListener('abort', onAbort, { once: true });
    playback.addEventListener('abort', cancelPending, { once: true });
    prefetch?.addEventListener('abort', cancelPending, { once: true });
    const deadline = remote ? setTimeout(() => abort.abort(), CLOUD_REQUEST_TIMEOUT_MS) : undefined;
    const audio = (async () => {
      try {
        if (abort.signal.aborted || playback.aborted) throw quickReadAbort();
        const raw = await subscribeToAudio(
          this.#synthesizeRaw(
            target,
            text,
            abort.signal,
            {
              onSubmitted: beforeSend,
              onDefinitiveError,
              ...(dispatch && {
                dispatchHttp: async (url, request, chars) => {
                  const packet = await dispatch(
                    {
                      kind: 'http',
                      url,
                      headers: request.headers as Record<string, string>,
                      body: String(request.body),
                    },
                    chars,
                  );
                  const status = new DataView(packet).getUint16(0);
                  return new Response([204, 205, 304].includes(status) ? null : packet.slice(2), {
                    status,
                  });
                },
              }),
            },
            dispatch,
          ),
          abort.signal,
        );
        if (abort.signal.aborted) throw quickReadAbort();
        let decoded: TTSAudioBuffer;
        try {
          decoded = await subscribeToAudio(this.#audio.decode(raw.slice(0)), abort.signal);
          if (decoded.length === 0) throw new Error('empty_audio');
        } catch {
          if (abort.signal.aborted) throw quickReadAbort();
          ledger('succeeded_but_decode_failed');
          throw new Error('audio_decode_failed');
        }
        if (abort.signal.aborted) throw quickReadAbort();
        if (native && gate) await native.setBillingState(key, gate.attemptId, 'succeeded');
        ledger('succeeded');
        const samples = decoded.getChannelData(0).slice();
        const entry = {
          samples,
          sampleRate: decoded.sampleRate,
          byteLength: samples.byteLength,
          privacy,
        };
        if (epoch === this.#synthesisEpoch && this.#requestId === requestId) {
          this.#insertMemoryCache(key, entry, index);
          if (allowDiskWrite && privacy.allowDiskCache && disk?.isCurrent(diskToken)) {
            void disk.write(diskToken, requestId, key, raw);
          }
        }
        return entry;
      } catch (error) {
        if (native && gate) {
          if (billing.state === 'definitive_error') {
            await native.setBillingState(key, gate.attemptId, 'definitive_error').catch(() => {});
          }
          const saved = await native.getBillingState(key).catch(() => billing.state);
          if (saved !== 'not_sent') ledger(saved);
        }
        if (dispatchError === 'in_flight') throw new QuickReadBillingError(key, false, true);
        if (billing.state === 'in_flight') ledger('uncertain_billing');
        if (remote && isUncertainQuickReadBilling(billing.state)) {
          throw new QuickReadBillingError(key, billing.state === 'succeeded_but_decode_failed');
        }
        throw dispatchError ?? error;
      } finally {
        playback.removeEventListener('abort', cancelPending);
        prefetch?.removeEventListener('abort', cancelPending);
        clearTimeout(deadline);
        if (this.#synthesisFlights.get(key)?.abort === abort) this.#synthesisFlights.delete(key);
      }
    })();
    this.#synthesisFlights.set(key, { audio, abort, privacy });
    return subscribeToAudio(audio, playback);
  }

  async #synthesizeRaw(
    target: FrozenQuickReadTarget,
    text: string,
    signal: AbortSignal,
    observer: QuickReadSpeechObserver,
    dispatch?: (transport: QuickReadSpeechTransport, chars: number) => Promise<ArrayBuffer>,
  ): Promise<ArrayBuffer> {
    if (this.#customSynthesize) {
      observer.onSubmitted(text.length);
      return this.#customSynthesize(target, text.normalize('NFC'), signal);
    }
    const request = this.#speechRequest(target, text);
    if (target.engine === CUSTOM_TTS_PROVIDER_ID) {
      if (!target.service) {
        throw new QuickReadVoiceError(
          'selected_voice_unavailable',
          '所选语音服务已不可用，请重新选择音色。',
        );
      }
      const voiceVersion =
        target.voiceVersion === UNVERSIONED_QUICK_READ_VOICE ? undefined : target.voiceVersion;
      return (
        await this.#customProvider.synthesizeQuickRead(
          request,
          signal,
          observer,
          target.service,
          voiceVersion,
        )
      ).audio;
    }
    if (target.engine === MAC_SYSTEM_SPEECH) {
      observer.onSubmitted(request.text.length);
      return this.#systemSpeech.synthesize(
        this.#requestId!,
        this.#stateSeq,
        target.voiceId,
        request.text,
        signal,
      );
    }
    if (target.engine === 'edge-tts') {
      const chars = this.#edgeProvider.effectiveText(request).length;
      return this.#edgeProvider.synthesizeQuickRead(request, signal, {
        beforeSend: () => observer.onSubmitted(chars),
        ...(dispatch && {
          dispatch: (transport) => dispatch({ kind: 'edge', ...transport }, chars),
        }),
      });
    }
    throw new Error('unsupported_engine');
  }

  async #prepareClause(
    index: number,
    target: FrozenQuickReadTarget,
    playback: AbortSignal,
    offset: number,
    eligible = () => true,
    prefetch?: AbortSignal,
    canPlayImmediately = () => true,
    allowDisk = true,
    allowDiskWrite = true,
  ): Promise<PreparedAudio> {
    const entry = await this.#fetchClause(
      index,
      target,
      playback,
      eligible,
      prefetch,
      allowDisk,
      allowDiskWrite,
    );
    const prepared = await this.#prepareBuffer(entry, this.#rate, offset);
    if (!entry.diskHit) return prepared;
    if (entry.diskHit.valid(prepared.buffer.duration * 1000 + 250) && canPlayImmediately()) {
      return { ...prepared, diskHit: entry.diskHit };
    }
    // A prefetched disk hit is retained only until the preceding clause ends.
    // At that point it gets a fresh epoch/expiry check before scheduling.
    if (!canPlayImmediately()) throw new DeferredDiskHit();
    const replacement = await this.#fetchClause(
      index,
      target,
      playback,
      eligible,
      prefetch,
      false,
      false,
    );
    return this.#prepareBuffer(replacement, this.#rate, offset);
  }

  async #prepareBuffer(
    entry: DecodedCacheEntry,
    rate: number,
    rawOffset = 0,
  ): Promise<PreparedAudio> {
    const bounds = findSpeechBounds(entry.samples, entry.sampleRate);
    const speechStart = Math.min(
      entry.samples.length - 1,
      Math.max(0, Math.floor(bounds.startSec * entry.sampleRate)),
    );
    const endIdx = Math.max(
      speechStart + 1,
      Math.min(entry.samples.length, Math.ceil(bounds.endSec * entry.sampleRate)),
    );
    const startIdx = Math.max(
      speechStart,
      Math.min(endIdx - 1, Math.round(rawOffset * entry.sampleRate)),
    );
    const trimmed = entry.samples.slice(startIdx, endIdx);

    const stretched =
      Math.abs(rate - 1.0) > 0.02
        ? await timeStretchInWorker(trimmed, entry.sampleRate, rate)
        : trimmed;
    const owned = stretched.slice();
    applyEdgeFade(owned, entry.sampleRate);
    const buffer = await this.#audio.createMonoBuffer(owned, entry.sampleRate);
    const trimmedDur = trimmed.length / entry.sampleRate;
    const mediaScale = buffer.duration > 0 ? trimmedDur / buffer.duration : rate;
    return {
      buffer,
      trimStartSec: startIdx / entry.sampleRate,
      mediaScale,
      rawStartSec: speechStart / entry.sampleRate,
      rawDurationSec: (endIdx - speechStart) / entry.sampleRate,
    };
  }

  #bindTaskAudioClause(clauseIndex: number, key: string): void {
    const prevKey = this.#taskAudioKeysByClause.get(clauseIndex);
    this.#taskAudioKeysByClause.set(clauseIndex, key);
    if (prevKey && prevKey !== key) {
      this.#pruneUnreferencedTaskAudioKey(prevKey);
    }
  }

  #unbindTaskAudioClause(clauseIndex: number): void {
    const prevKey = this.#taskAudioKeysByClause.get(clauseIndex);
    if (prevKey === undefined) return;
    this.#taskAudioKeysByClause.delete(clauseIndex);
    this.#pruneUnreferencedTaskAudioKey(prevKey);
  }

  #pruneUnreferencedTaskAudioKey(key: string): void {
    for (const remainingKey of this.#taskAudioKeysByClause.values()) {
      if (remainingKey === key) return;
    }
    this.#taskAudio.delete(key);
  }

  #releaseFinishedTaskAudio(upToClauseIndex: number): void {
    const expiredKeys = new Set<string>();
    for (const [clauseIndex, key] of this.#taskAudioKeysByClause.entries()) {
      if (clauseIndex <= upToClauseIndex) {
        this.#taskAudioKeysByClause.delete(clauseIndex);
        expiredKeys.add(key);
      }
    }
    for (const key of expiredKeys) {
      this.#pruneUnreferencedTaskAudioKey(key);
    }
  }

  #insertMemoryCache(key: string, entry: DecodedCacheEntry, clauseIndex?: number): void {
    if (entry.byteLength > MAX_MEMORY_AUDIO_BYTES) {
      if (this.#status !== 'finished_reply') {
        this.#taskAudio.set(key, entry);
        if (typeof clauseIndex === 'number') this.#bindTaskAudioClause(clauseIndex, key);
      }
      return;
    }
    if (typeof clauseIndex === 'number') this.#unbindTaskAudioClause(clauseIndex);
    const previous = this.#pcmCache.get(key);
    if (previous) {
      this.#pcmCacheBytes -= previous.byteLength;
      this.#pcmCache.delete(key);
    }
    while (
      this.#pcmCacheBytes + entry.byteLength > MAX_MEMORY_AUDIO_BYTES &&
      this.#pcmCache.size > 0
    ) {
      const oldestKey = this.#pcmCache.keys().next().value;
      if (oldestKey === undefined) break;
      const old = this.#pcmCache.get(oldestKey);
      this.#pcmCache.delete(oldestKey);
      if (old) this.#pcmCacheBytes -= old.byteLength;
    }
    this.#pcmCache.set(key, entry);
    this.#pcmCacheBytes += entry.byteLength;
  }

  #clearMemoryCache(): void {
    this.#pcmCache.clear();
    this.#taskAudio.clear();
    this.#taskAudioKeysByClause.clear();
    this.#pcmCacheBytes = 0;
  }

  #clearSessionContent(): void {
    this.#rawText = '';
    this.#rawBlocks = [];
    this.#clauses = [];
    this.#clauseIndex = 0;
    this.#hasNextReply = false;
    this.#nextReplyKey = null;
    this.#partialWarning = false;
    this.#sourceLabel = '';
    this.#sourcePrivacy = quickReadSourcePrivacy({});
    this.#sourceMap = null;
    this.#resumeOffset = 0;
  }

  #cancelActivePipeline(): void {
    this.#playbackGeneration += 1;
    this.#detachPlayback();
  }

  #updateHighlight(index?: number): void {
    this.#audibleClause = index;
    if (!this.#requestId || !this.#onHighlight) return;
    const sourceSpans = index === undefined ? [] : (this.#clauses[index]?.sourceSpans ?? []);
    this.#onHighlight({
      requestId: this.#requestId,
      playbackGeneration: this.#playbackGeneration,
      highlightRevision: ++this.#highlightRevision,
      sourceMap:
        sourceSpans.length && this.#sourceMap?.allowFollowHighlight ? this.#sourceMap : null,
      sourceSpans,
    });
  }

  #detachPlayback(): void {
    this.#updateHighlight();
    this.#clearWarmupTimer();
    this.#wakePrefetch = undefined;
    this.#playbackPosition = undefined;
    this.#reclaimPrefetch();
    this.#abortController?.abort();
    this.#abortController = null;
    this.#audio.abortSession();
  }

  #invalidateSynthesis(): void {
    this.#synthesisEpoch += 1;
    for (const flight of this.#synthesisFlights.values()) flight.abort.abort();
    this.#synthesisFlights.clear();
    this.#reclaimPrefetch();
  }

  #reclaimPrefetch(): void {
    const reservations = [...this.#reservations.values()];
    this.#reservations.clear();
    for (const reservation of reservations) reservation.abort.abort();
  }

  #releaseOwnership(): void {
    const owner = this.#ownerGeneration;
    this.#ownerGeneration = null;
    if (owner !== null) this.#onReleaseOwnership?.(owner);
  }

  #estimatedChars(target: FrozenQuickReadTarget | null): number {
    return target
      ? estimateSpokenChars(this.#clauses, (text) => this.#effectiveText(target, text))
      : estimateSpokenChars(this.#clauses);
  }

  #modelName(target: FrozenQuickReadTarget): string {
    if (target.isMiniMax || target.localOnly) return target.label;
    return target.service?.model || target.label;
  }

  #modelKey(target: FrozenQuickReadTarget): string {
    return JSON.stringify([target.engine, target.serviceId, target.modelId]);
  }

  #usageFor(target: FrozenQuickReadTarget): QuickReadUsage & { model: string } {
    const key = this.#modelKey(target);
    const previous = this.#modelUsage.get(key);
    if (previous) return previous;
    const usage = {
      model: this.#modelName(target),
      estimatedSpokenChars: 0,
      actualDispatchedChars: 0,
      cacheReusedChars: 0,
      pendingPrefetchChars: 0,
    };
    this.#modelUsage.set(key, usage);
    return usage;
  }

  #pendingPrefetchChars(model?: string): number {
    let chars = 0;
    for (const reservation of this.#reservations.values()) {
      if (model === undefined || reservation.model === model) chars += reservation.chars;
    }
    return chars;
  }

  #usage(
    target: FrozenQuickReadTarget | null,
  ): QuickReadUsage & { modelUsage: Array<QuickReadUsage & { model: string }> } {
    const estimated = this.#estimatedChars(target);
    if (target && this.#clauses.length > 0) this.#usageFor(target).estimatedSpokenChars = estimated;
    const modelUsage = Array.from(this.#modelUsage, ([key, usage]) => ({
      ...usage,
      pendingPrefetchChars: this.#pendingPrefetchChars(key),
    }));
    return {
      estimatedSpokenChars: estimated,
      actualDispatchedChars: modelUsage.reduce(
        (total, model) => total + model.actualDispatchedChars,
        this.#dispatchedBeforeMount,
      ),
      cacheReusedChars: modelUsage.reduce((total, model) => total + model.cacheReusedChars, 0),
      pendingPrefetchChars: this.#pendingPrefetchChars(),
      modelUsage,
    };
  }

  #clearWarmupTimer(): void {
    if (this.#warmupTimer !== null) {
      clearTimeout(this.#warmupTimer);
      this.#warmupTimer = null;
    }
  }

  #surfaceError(
    err: unknown,
    allowSkip: boolean,
    failedClauseIdx?: number,
    explicitCode?: string,
  ): void {
    // Invalidate current run AND stop already-queued audio so late chunk-start events
    // cannot overwrite the failing clause index or keep playing past the failure.
    this.#cancelActivePipeline();
    this.#resumeOffset = 0;
    if (typeof failedClauseIdx === 'number') {
      this.#clauseIndex = Math.min(
        Math.max(0, failedClauseIdx),
        Math.max(0, this.#clauses.length - 1),
      );
    }
    this.#releaseOwnership();
    this.#reservations.clear();
    this.#status = 'error';
    this.#lastBillingFailureKey = null;
    if (err instanceof QuickReadBillingError) {
      this.#errorCode = err.message;
      if (!err.inFlight) this.#lastBillingFailureKey = err.key;
      this.#errorMessage = err.inFlight
        ? '这句已有请求在处理，请稍候。'
        : err.decodeFailed
          ? '已收到音频，但无法播放。重新请求这句可能再次计费。'
          : '云端请求的计费状态未知。重新请求这句可能再次计费。';
    } else if (err instanceof QuickReadVoiceError) {
      this.#errorCode = err.code;
      this.#errorMessage = err.message;
    } else if (err instanceof TTSVoiceFatalError) {
      this.#errorCode = err.code;
      const localMessages: Record<string, string> = {
        local_hub_unreachable: '无法连接所选本地语音服务，请启动本地语音 Hub 后重试。',
        unknown_voice: '找不到所选本地音色，请刷新本地音色并重新选择。',
        local_service_disabled: '所选本地语音服务已停用，请在语音模型设置中重新启用。',
        local_service_unavailable: '所选本地语音服务暂时不可用，请检查 Hub 和模型状态后重试。',
        local_language_mismatch: '所选本地音色不支持这段文字的语言，请换用支持该语言的音色。',
        local_privacy_blocked: '所选离线服务的地址有误，请在语音模型设置中检查本机地址。',
      };
      this.#errorMessage =
        (err.localOnly ? localMessages[err.code] : undefined) ??
        formatLocalTTSError(
          { ...err.toPlaybackError(), message: '语音服务暂时无法完成请求。' },
          this.#t,
        );
    } else {
      this.#errorCode = explicitCode ?? 'synthesis_error';
      const messages: Record<string, string> = {
        no_voice: '未找到可用音色，请先在主窗口设置音色。',
        native_bridge_unavailable: '语音控制通道暂时不可用，请重试。',
        audio_context_failed: '音频输出未能就绪，请检查系统声音设备后重试。',
        audio_clock_stalled: '音频播放未能推进，已停止后续云端请求以避免浪费额度。',
        audio_interrupted: '音频输出被中断，已暂停朗读。',
      };
      this.#errorMessage = messages[this.#errorCode] ?? '朗读失败，已暂停。';
    }
    this.#canRetry = true;
    this.#canSkip = allowSkip;
    this.#emit();
  }

  #formatSourceLabel(payload: QuickReadTriggerPayload): string {
    if (payload.sourceKind === 'clipboard') {
      const age =
        typeof payload.clipboardAgeSec === 'number'
          ? payload.clipboardAgeSec < 60
            ? '刚刚复制'
            : `${Math.round(payload.clipboardAgeSec / 60)} 分钟前复制`
          : '剪贴板';
      return `${age} · ${payload.charCount} 字`;
    }
    return payload.sourceAppName || '选区';
  }

  #clampRate(rate: number): number {
    if (!Number.isFinite(rate)) return 1.0;
    return Math.round(Math.min(3.0, Math.max(0.5, rate)) * 100) / 100;
  }

  #emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.#listeners) {
      try {
        listener(snap);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }
}
