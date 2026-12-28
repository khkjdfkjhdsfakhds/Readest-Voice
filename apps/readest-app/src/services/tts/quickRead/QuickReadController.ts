import type { CustomTTSService } from '@/types/customTTS';
import { applyEdgeFade, findSpeechBounds } from '../pcm';
import { timeStretchInWorker } from '../timeStretchWorker';
import {
  clearAmbiguousBillingFailures,
  formatLocalTTSError,
  isLocalOnlyCustomService,
  TTSVoiceFatalError,
} from '../localVoicePrivacy';
import {
  CUSTOM_TTS_PROVIDER_ID,
  LOOPBACK_MAX_LOOKAHEAD_SENTENCES,
  MINIMAX_MAX_LOOKAHEAD_SENTENCES,
  OpenAICompatibleSpeechProvider,
} from '../providers/openaiCompatible';
import { EdgeSpeechProvider } from '../providers/edge';
import { TTSUtils } from '../TTSUtils';
import {
  assertQuickReadPrivacy,
  type ResolvedVoiceTarget,
  resolveVoiceTarget,
} from '../voicePolicy';
import { WebAudioPlayer, type TTSAudioBuffer, type WebAudioPlayerEvent } from '../WebAudioPlayer';
import { buildQuickReadClauses, estimateSpokenChars } from './textCleaner';
import {
  DEFAULT_QUICK_READ_SETTINGS,
  type QuickReadClause,
  type QuickReadMode,
  type QuickReadPanelState,
  type QuickReadSettings,
  type QuickReadSnapshot,
  type QuickReadSourceKind,
  type QuickReadStatus,
  type QuickReadTriggerPayload,
} from './types';

const MAX_MEMORY_AUDIO_BYTES = 8 * 1024 * 1024;
const MINIMAX_MAX_PENDING_CHARS = 300;
const MODEL_WARMUP_NOTICE_MS = 600;
const CLAUSE_GAP_SEC = 0.08;
const AUDIO_CLOCK_VERIFY_TIMEOUT_MS = 1200;

import { normalizeQuickReadSettings } from './settings';

export interface QuickReadAudioDriver {
  ensureContext(): Promise<unknown>;
  getAudioClockTime?(): number;
  decode(data: ArrayBuffer): Promise<TTSAudioBuffer>;
  createMonoBuffer(samples: Float32Array, sampleRate: number): Promise<TTSAudioBuffer>;
  startSession(onEvent: (event: WebAudioPlayerEvent) => void): number;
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
  target: ResolvedVoiceTarget,
  text: string,
  signal: AbortSignal,
) => Promise<ArrayBuffer>;

export interface QuickReadControllerOptions {
  getServices: () => CustomTTSService[];
  isCustomAllowed?: () => boolean;
  audioDriver?: QuickReadAudioDriver;
  synthesize?: QuickReadSynthesizer;
  onClaimOwnership?: () => Promise<number>;
  onReleaseOwnership?: (generation: number | null) => void;
  onEarcon?: (kind: 'start' | 'end') => void;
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
}

const defaultTranslate = (key: string) => key;

export class QuickReadController {
  #getServices: () => CustomTTSService[];
  #isCustomAllowed: () => boolean;
  #customProvider: OpenAICompatibleSpeechProvider;
  #edgeProvider: EdgeSpeechProvider;
  #edgeInitialized = false;
  #audio: QuickReadAudioDriver;
  #customSynthesize?: QuickReadSynthesizer;
  #onClaimOwnership?: () => Promise<number>;
  #onReleaseOwnership?: (generation: number | null) => void;
  #onEarcon?: (kind: 'start' | 'end') => void;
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
  #runToken = 0;
  #abortController: AbortController | null = null;
  #ownerGeneration: number | null = null;
  #playerGeneration = 0;
  #warmupTimer: ReturnType<typeof setTimeout> | null = null;

  #status: QuickReadStatus = 'idle';
  #mode: QuickReadMode | null = null;
  #sourceKind: QuickReadSourceKind = 'none';
  #sourceLabel = '';
  #rawText = '';
  #rawBlocks: QuickReadTriggerPayload['blocks'] = [];
  #clauses: QuickReadClause[] = [];
  #clauseIndex = 0;
  #activeTarget: ResolvedVoiceTarget | null = null;
  #rate = 1.0;
  #hasNextReply = false;
  #nextReplyKey: string | null = null;
  #partialWarning = false;
  #pendingCloudChars = 0;
  #errorCode: string | null = null;
  #errorMessage: string | null = null;
  #lastBillingFailureKey: string | null = null;
  #confirmedCloudKey: string | null = null;
  #autoPausedToken: number | null = null;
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
  #inflightByClause = new Map<number, Promise<DecodedCacheEntry>>();

  constructor(options: QuickReadControllerOptions) {
    this.#getServices = options.getServices;
    this.#isCustomAllowed = options.isCustomAllowed ?? (() => true);
    this.#customProvider = new OpenAICompatibleSpeechProvider(options.getServices, async () =>
      this.#isCustomAllowed(),
    );
    this.#edgeProvider = new EdgeSpeechProvider();
    this.#audio = options.audioDriver ?? (new WebAudioPlayer() as unknown as QuickReadAudioDriver);
    this.#customSynthesize = options.synthesize;
    this.#onClaimOwnership = options.onClaimOwnership;
    this.#onReleaseOwnership = options.onReleaseOwnership;
    this.#onEarcon = options.onEarcon;
    this.#onRequestNextReply = options.onRequestNextReply;
    this.#getRate = options.getRate ?? (() => this.#rate);
    this.#setRatePersist = options.setRatePersist;
    this.#t = options.translate ?? defaultTranslate;
    this.#modelWarmupMs = options.modelWarmupMs ?? MODEL_WARMUP_NOTICE_MS;
    this.#clockVerifyMs = options.clockVerifyMs ?? AUDIO_CLOCK_VERIFY_TIMEOUT_MS;
    this.#rate = this.#clampRate(this.#getRate());

    TTSUtils.subscribePreferences?.(() => {
      this.#audio.setVolume(TTSUtils.getVolume?.() ?? 1);
      if (this.#status === 'idle') {
        const refreshed = resolveVoiceTarget(this.#getServices());
        if (refreshed) this.#activeTarget = refreshed;
        this.#emit();
      }
    });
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
    this.#settings = normalizeQuickReadSettings({ ...this.#settings, ...patch });
    this.#emit();
  }

  getSnapshot(): QuickReadSnapshot {
    const target = this.#activeTarget ?? resolveVoiceTarget(this.#getServices());
    return {
      requestId: this.#requestId,
      status: this.#status,
      sourceLabel: this.#sourceLabel,
      engineBadge: target?.label ?? '默认音色',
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
      orbVisible: this.#settings.orbVisible,
      selectionBubbleMode: this.#settings.selectionBubbleMode,
      earconEnabled: this.#settings.earconEnabled,
      clauses: this.#clauses,
      nextReplyKey: this.#nextReplyKey,
      rawBlocks: this.#rawBlocks,
      rawText: this.#rawText,
      sourceKind: this.#sourceKind,
      mode: this.#mode,
      drawerOpen: this.#drawerOpen,
    };
  }

  getPanelState(): QuickReadPanelState {
    const s = this.getSnapshot();
    return {
      status: s.status,
      sourceLabel: s.sourceLabel,
      engineBadge: s.engineBadge,
      voiceId: s.voiceId,
      localOnly: s.localOnly,
      currentClause: s.currentClause,
      clauseIndex: s.clauseIndex,
      totalClauses: s.totalClauses,
      rate: s.rate,
      skipCodeBlocks: s.skipCodeBlocks,
      hasNextReply: s.hasNextReply,
      partialWarning: s.partialWarning,
      pendingCloudChars: s.pendingCloudChars,
      errorCode: s.errorCode,
      errorMessage: s.errorMessage,
      canRetry: s.canRetry,
      canSkip: s.canSkip,
      canReadClipboard: s.canReadClipboard,
      clipboardCharEstimate: s.clipboardCharEstimate,
      clipboardAgeSec: s.clipboardAgeSec,
      orbVisible: s.orbVisible,
      selectionBubbleMode: s.selectionBubbleMode,
      earconEnabled: s.earconEnabled,
    };
  }

  beginExtracting(): void {
    this.#cancelActivePipeline();
    this.#status = 'extracting';
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#canRetry = false;
    this.#canSkip = false;
    this.#emit();
  }

  /** Entry point when native Rust/AX delivers an extracted payload. */
  async handleTrigger(payload: QuickReadTriggerPayload): Promise<void> {
    this.#cancelActivePipeline();
    const token = ++this.#runToken;
    this.#requestId = payload.requestId;
    this.#mode = payload.mode;
    this.#sourceKind = payload.sourceKind;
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
      this.#errorCode = payload.errorCode ?? 'empty_text';
      this.#errorMessage = payload.errorMessage ?? '未获取到可朗读的文字。';
      this.#canReadClipboard =
        payload.errorCode === 'ax_permission_denied' ||
        payload.errorCode === 'no_selection' ||
        payload.errorCode === 'no_anchor' ||
        payload.errorCode === 'window_unavailable';
      this.#emit();
      return;
    }

    // Optional soft notice (e.g., terminal degraded to selection_only)
    if (payload.errorMessage) {
      this.#errorMessage = payload.errorMessage;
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

    const target = resolveVoiceTarget(this.#getServices());
    if (!target) {
      this.#status = 'error';
      this.#errorCode = 'no_voice';
      this.#errorMessage = '尚未配置可用音色，请先打开主窗口设置。';
      this.#emit();
      return;
    }
    if (!target.voiceId && target.localOnly) {
      // Transition to extracting before awaiting local voice discovery so auto-pause can catch it.
      this.#status = 'extracting';
      this.#emit();
      // Zero-friction local default: query ONLY enabled local-only services (never cloud!).
      try {
        const localOnlyServices = this.#getServices().filter(
          (s) =>
            !s.deletedAt && !s.disabled && s.id === target.serviceId && isLocalOnlyCustomService(s),
        );
        if (localOnlyServices.length > 0) {
          const localOnlyProvider = new OpenAICompatibleSpeechProvider(
            () => localOnlyServices,
            async () => true,
          );
          const localVoices = await localOnlyProvider.getAllVoices();
          const firstLocal = localVoices.find((v) => v.id.startsWith(`${target.serviceId}:`));
          if (firstLocal) {
            target.voiceId = firstLocal.id;
          }
        }
      } catch {
        // Handled cleanly below
      }
      if (token !== this.#runToken) return;
    }
    if (!target.voiceId) {
      this.#status = 'error';
      this.#errorCode = 'no_voice';
      this.#errorMessage = target.localOnly
        ? '尚未选中本地音色，或本地语音服务未启动。'
        : '尚未配置可用音色，请先打开主窗口设置。';
      this.#emit();
      return;
    }
    this.#activeTarget = target;
    this.#confirmedCloudKey = null;
    this.#lastBillingFailureKey = null;
    this.#pendingCloudChars = 0;
    await this.#startPlaybackFrom(0, token);
  }

  async confirmCloud(): Promise<void> {
    if (this.#status !== 'awaiting_cloud_confirm' || this.#clauses.length === 0) return;
    const target = this.#activeTarget ?? resolveVoiceTarget(this.#getServices());
    if (!target || !target.voiceId) return;
    this.#confirmedCloudKey = this.#buildCloudConfirmKey(target);
    this.#pendingCloudChars = 0;
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(this.#clauseIndex, token);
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
    if (
      this.#abortController === null &&
      this.#status !== 'playing' &&
      this.#status !== 'loading_model' &&
      this.#status !== 'extracting'
    ) {
      return;
    }
    // Bump token so any in-flight extraction/ownership/first-clause synthesis cannot auto-start playing later!
    this.#autoPausedToken = this.#runToken + 1;
    this.#runToken += 1;
    this.#abortInFlightSynthesis();
    this.#audio.abortSession();
    this.#clearWarmupTimer();
    this.#status = 'paused';
    this.#emit();
    await this.#audio.pauseContext().catch(() => {});
  }

  async resume(): Promise<void> {
    if (this.#status !== 'paused' || this.#clauses.length === 0) return;
    this.#autoPausedToken = null;
    const token = ++this.#runToken;
    // Restart streaming from current clause (reuses in-memory decoded PCM cache for 0 extra synthesis!).
    await this.#startPlaybackFrom(this.#clauseIndex, token);
  }

  async stop(options?: { releaseOwnership?: boolean }): Promise<void> {
    const prevOwnerGen = this.#ownerGeneration;
    this.#cancelActivePipeline();
    this.#clearSessionContent();
    this.#clearMemoryCache();
    this.#status = 'idle';
    this.#pendingCloudChars = 0;
    this.#clipboardCharEstimate = 0;
    this.#clipboardAgeSec = null;
    this.#confirmedCloudKey = null;
    this.#lastBillingFailureKey = null;
    this.#autoPausedToken = null;
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#canRetry = false;
    this.#canSkip = false;
    this.#emit();
    if (options?.releaseOwnership !== false && prevOwnerGen !== null) {
      this.#ownerGeneration = null;
      this.#onReleaseOwnership?.(prevOwnerGen);
    }
  }

  async yieldToOtherOwner(): Promise<void> {
    if (this.#status === 'idle') return;
    await this.stop({ releaseOwnership: false });
    this.#ownerGeneration = null;
  }

  async prevClause(): Promise<void> {
    if (this.#clauses.length === 0) return;
    const targetIdx = Math.max(0, this.#clauseIndex - 1);
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(targetIdx, token);
  }

  async nextClause(): Promise<void> {
    if (this.#clauses.length === 0) return;
    if (this.#clauseIndex + 1 >= this.#clauses.length) return;
    const targetIdx = this.#clauseIndex + 1;
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(targetIdx, token);
  }

  async jumpToClause(index: number): Promise<void> {
    if (this.#clauses.length === 0) return;
    const clamped = Math.min(Math.max(0, index), this.#clauses.length - 1);
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(clamped, token);
  }

  async retryClause(): Promise<void> {
    if (this.#clauses.length === 0) return;
    // Explicit user retry clears ONLY the ambiguous billing failure key for this sentence.
    if (this.#lastBillingFailureKey) {
      clearAmbiguousBillingFailures(this.#lastBillingFailureKey);
      this.#lastBillingFailureKey = null;
    }
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(this.#clauseIndex, token);
  }

  async skipClause(): Promise<void> {
    if (this.#clauses.length === 0) return;
    if (this.#clauseIndex + 1 >= this.#clauses.length) {
      this.#status = 'finished_reply';
      this.#errorCode = null;
      this.#errorMessage = null;
      this.#emit();
      return;
    }
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(this.#clauseIndex + 1, token);
  }

  async rereadReply(): Promise<void> {
    if (this.#clauses.length === 0) return;
    const token = ++this.#runToken;
    await this.#startPlaybackFrom(0, token);
  }

  continueNextReply(): void {
    if (!this.#hasNextReply || !this.#nextReplyKey) return;
    this.beginExtracting();
    this.#onRequestNextReply?.(this.#nextReplyKey);
  }

  async setRate(nextRate: number): Promise<void> {
    const clamped = this.#clampRate(nextRate);
    this.#rate = clamped;
    this.#setRatePersist?.(clamped);
    // Re-stretch current & upcoming clauses from decoded rate-1.0 cache (ZERO extra synthesis!)
    if (this.#status === 'playing') {
      const token = ++this.#runToken;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else {
      this.#emit();
    }
  }

  async toggleSkipCodeBlocks(): Promise<void> {
    const wasPlaying = this.#status === 'playing';
    const currentText = this.#clauses[this.#clauseIndex]?.text ?? '';
    this.#settings.skipCodeBlocks = !this.#settings.skipCodeBlocks;
    this.#confirmedCloudKey = null;
    if (this.#rawText) {
      this.#clauses = buildQuickReadClauses({
        text: this.#rawText,
        blocks: this.#rawBlocks,
        skipCodeBlocks: this.#settings.skipCodeBlocks,
      });
      const relocated = currentText ? this.#clauses.findIndex((c) => c.text === currentText) : 0;
      this.#clauseIndex = relocated >= 0 ? relocated : 0;
    }
    if (wasPlaying && this.#clauses.length > 0) {
      const token = ++this.#runToken;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else {
      this.#emit();
    }
  }

  async selectVoice(voiceId: string, engineOverride?: string): Promise<void> {
    const services = this.#getServices();
    const target = resolveVoiceTarget(services, {
      overrideVoiceId: voiceId,
      overrideEngine: engineOverride,
    });
    if (!target) return;

    const prevStatus = this.#status;
    // ALWAYS invalidate any in-flight synthesis immediately when switching voices
    // (critical so switching from cloud MiniMax -> local VoxCPM2 mid-request NEVER
    // lets the old task send clause 2+ to the cloud!).
    this.#cancelActivePipeline();
    this.#activeTarget = target;
    this.#confirmedCloudKey = null;
    this.#lastBillingFailureKey = null;

    TTSUtils.setGlobalDefaultVoice(target.engine, target.voiceId, target.lang, {
      localOnly: target.localOnly,
    });

    if (
      prevStatus === 'playing' ||
      prevStatus === 'loading_model' ||
      (prevStatus === 'extracting' && this.#clauses.length > 0)
    ) {
      const token = ++this.#runToken;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else if (prevStatus === 'error' && this.#clauses.length > 0) {
      const token = ++this.#runToken;
      await this.#startPlaybackFrom(this.#clauseIndex, token);
    } else {
      // Keep paused/idle/awaiting_cloud_confirm/finished_reply in place without auto-playing.
      if (prevStatus === 'awaiting_cloud_confirm' && target.localOnly) {
        this.#pendingCloudChars = 0;
        const token = ++this.#runToken;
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
    this.#status = 'idle';
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#canRetry = false;
    this.#canSkip = false;
    this.#emit();
  }

  async handleAutoPause(reason?: string): Promise<void> {
    // Pause across ALL active/in-flight states (including extracting & first-clause synthesis!)
    // so Bluetooth disconnect or sleep NEVER lets an in-flight chunk blast out of speakers.
    if (
      this.#abortController === null &&
      this.#status !== 'playing' &&
      this.#status !== 'loading_model' &&
      this.#status !== 'extracting'
    ) {
      return;
    }
    await this.pause();
    if (reason === 'audio_route_changed') {
      this.#errorMessage = '音频设备已切换，已自动暂停防外放。';
      this.#emit();
    }
  }

  #buildCloudConfirmKey(target: ResolvedVoiceTarget): string {
    const chars = estimateSpokenChars(this.#clauses);
    const head = this.#clauses[0]?.text.slice(0, 24) ?? '';
    return `${target.engine}:${target.voiceId}|${chars}|${this.#clauses.length}|${this.#settings.skipCodeBlocks}|${head}`;
  }

  // MARK: - Core Streaming Engine (Zero-Waste Lookahead + Clock Verification)

  async #startPlaybackFrom(startIndex: number, token: number): Promise<void> {
    this.#abortInFlightSynthesis();
    this.#audio.abortSession();
    this.#clearWarmupTimer();

    // Immutable target snapshot bound to this run token (never mutated by later voice switches).
    const resolved = this.#activeTarget ?? resolveVoiceTarget(this.#getServices());
    if (!resolved || !resolved.voiceId) {
      this.#status = 'error';
      this.#errorCode = 'no_voice';
      this.#errorMessage = '未找到可用音色，请先在主窗口设置音色。';
      this.#emit();
      return;
    }
    const target: ResolvedVoiceTarget = { ...resolved };

    // Fail-closed privacy validation BEFORE touching audio or network
    try {
      assertQuickReadPrivacy(target, this.#getServices());
    } catch (err) {
      this.#surfaceError(err, false, startIndex);
      return;
    }

    // Unified cloud long-text confirmation gate (cannot be bypassed by drawer jump,
    // voice switch, reread, or toggling code blocks!).
    const totalChars = estimateSpokenChars(this.#clauses);
    const confirmKey = this.#buildCloudConfirmKey(target);
    if (
      !target.localOnly &&
      totalChars > this.#settings.cloudConfirmThreshold &&
      this.#confirmedCloudKey !== confirmKey
    ) {
      this.#activeTarget = target;
      this.#clauseIndex = Math.min(Math.max(0, startIndex), this.#clauses.length - 1);
      this.#pendingCloudChars = totalChars;
      this.#status = 'awaiting_cloud_confirm';
      this.#emit();
      return;
    }

    this.#pendingCloudChars = 0;
    this.#autoPausedToken = null;
    this.#activeTarget = target;
    this.#clauseIndex = Math.min(Math.max(0, startIndex), this.#clauses.length - 1);
    this.#errorCode = null;
    this.#errorMessage = null;
    this.#canRetry = false;
    this.#canSkip = false;

    const abort = new AbortController();
    this.#abortController = abort;
    // Leave idle/paused/error/finished_reply immediately (or when uncached) so UI and auto-pause
    // accurately reflect an active in-flight playback attempt before any await begins.
    const firstClauseText = this.#clauses[this.#clauseIndex]?.text ?? '';
    const hasCachedFirst = this.#pcmCache.has(`${target.voiceId}::${firstClauseText}`);
    if (this.#status !== 'playing' || !hasCachedFirst) {
      if (this.#status !== 'extracting' && this.#status !== 'loading_model') {
        this.#status = 'extracting';
        this.#emit();
      }
    }

    // Claim app-wide playback ownership so any detached book reader stops immediately
    if (this.#onClaimOwnership) {
      try {
        this.#ownerGeneration = await this.#onClaimOwnership();
      } catch {
        // Proceed best-effort in single-window or web test contexts
      }
    }
    if (token !== this.#runToken || this.#autoPausedToken !== null || abort.signal.aborted) return;

    // Ensure AudioContext is awake BEFORE spending any cloud synthesis quota!
    try {
      await this.#audio.ensureContext();
    } catch (err) {
      this.#cancelActivePipeline();
      this.#status = 'error';
      this.#errorCode = 'audio_context_failed';
      this.#errorMessage =
        err instanceof Error
          ? `音频输出未能就绪：${err.message}`
          : '音频输出未能就绪，请检查系统声音设备后重试。';
      this.#canRetry = true;
      this.#emit();
      return;
    }
    if (token !== this.#runToken || this.#autoPausedToken !== null || abort.signal.aborted) return;

    this.#audio.setVolume(TTSUtils.getVolume?.() ?? 1);

    // Show warm-up banner if local synthesis takes > 600ms
    if (target.localOnly) {
      this.#warmupTimer = setTimeout(() => {
        if (token === this.#runToken && this.#status !== 'playing' && !abort.signal.aborted) {
          this.#status = 'loading_model';
          this.#emit();
        }
      }, this.#modelWarmupMs);
    }

    const firstIdx = this.#clauseIndex;
    let firstEntry: DecodedCacheEntry;
    try {
      // Strictly synthesize ONLY clause 0 first before queuing any lookahead!
      firstEntry = await this.#fetchAndCacheClause(firstIdx, target, token, abort.signal);
    } catch (err) {
      this.#clearWarmupTimer();
      if (token !== this.#runToken || abort.signal.aborted) return;
      this.#surfaceError(err, true, firstIdx);
      return;
    }
    this.#clearWarmupTimer();
    if (token !== this.#runToken || this.#autoPausedToken !== null || abort.signal.aborted) return;

    const scheduledClauseIndices: number[] = [];
    const sessionGen = this.#audio.startSession((event) => {
      if (token !== this.#runToken || sessionGen !== this.#playerGeneration) return;
      if (event.type === 'chunk-start') {
        const mapped = scheduledClauseIndices[event.chunkIndex];
        if (mapped !== undefined) {
          this.#clauseIndex = mapped;
          this.#emit();
        }
      } else if (event.type === 'session-end') {
        this.#abortInFlightSynthesis();
        this.#status = 'finished_reply';
        this.#onEarcon?.('end');
        this.#emit();
      } else if (event.type === 'context-error') {
        this.#surfaceError(
          new Error('音频输出被中断，已暂停朗读。'),
          false,
          this.#clauseIndex,
          'audio_interrupted',
        );
      }
    });
    this.#playerGeneration = sessionGen;

    const clockBefore = this.#audio.getAudioClockTime?.() ?? 0;

    // Schedule clause 0 immediately
    try {
      const prepared0 = await this.#prepareBuffer(firstEntry, this.#rate);
      if (token !== this.#runToken || this.#autoPausedToken !== null || abort.signal.aborted)
        return;
      scheduledClauseIndices.push(firstIdx);
      this.#audio.scheduleChunk(sessionGen, prepared0.buffer, {
        trimStartSec: prepared0.trimStartSec,
        mediaScale: prepared0.mediaScale,
        gapSec: CLAUSE_GAP_SEC / this.#rate,
      });
    } catch (err) {
      if (token !== this.#runToken || abort.signal.aborted) return;
      this.#surfaceError(err, true, firstIdx);
      return;
    }

    this.#status = 'playing';
    this.#onEarcon?.('start');
    this.#emit();

    // Confirm audio clock is actually moving before firing cloud lookahead (zero wasted quota on silent hangs).
    if (this.#audio.getAudioClockTime && !target.localOnly) {
      const alive = await this.#verifyAudioClockAdvances(clockBefore, token, abort.signal);
      if (!alive || token !== this.#runToken || abort.signal.aborted) return;
    }

    // Sequentially feed remaining clauses respecting strict lookahead caps
    await this.#pumpRemaining(
      firstIdx + 1,
      target,
      token,
      sessionGen,
      scheduledClauseIndices,
      abort.signal,
    );
  }

  async #verifyAudioClockAdvances(
    before: number,
    token: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const startWall = Date.now();
    while (Date.now() - startWall < this.#clockVerifyMs) {
      if (token !== this.#runToken || signal.aborted) return false;
      const now = this.#audio.getAudioClockTime?.() ?? 0;
      if (now > before + 0.005) return true;
      await new Promise((r) => setTimeout(r, 80));
    }
    this.#abortInFlightSynthesis();
    this.#audio.abortSession();
    this.#status = 'error';
    this.#errorCode = 'audio_clock_stalled';
    this.#errorMessage = '音频播放未能推进，已停止后续云端请求以避免浪费额度。';
    this.#canRetry = true;
    this.#emit();
    return false;
  }

  async #pumpRemaining(
    startIdx: number,
    target: ResolvedVoiceTarget,
    token: number,
    sessionGen: number,
    scheduledClauseIndices: number[],
    signal: AbortSignal,
  ): Promise<void> {
    const maxLookahead = target.isMiniMax
      ? MINIMAX_MAX_LOOKAHEAD_SENTENCES
      : target.localOnly
        ? LOOPBACK_MAX_LOOKAHEAD_SENTENCES
        : 2;

    let nextToFetch = startIdx;
    while (nextToFetch < this.#clauses.length) {
      if (token !== this.#runToken || signal.aborted) return;

      // Respect lookahead sentence count & cloud pending character budget
      while (token === this.#runToken && !signal.aborted) {
        const aheadCount = nextToFetch - this.#clauseIndex;
        const pendingChars = this.#clauses
          .slice(this.#clauseIndex + 1, nextToFetch)
          .reduce((s, c) => s + c.text.length, 0);
        const charOk = !target.isMiniMax || pendingChars < MINIMAX_MAX_PENDING_CHARS;
        if (aheadCount <= maxLookahead && charOk) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      if (token !== this.#runToken || signal.aborted) return;

      let entry: DecodedCacheEntry;
      try {
        entry = await this.#fetchAndCacheClause(nextToFetch, target, token, signal);
        if (token !== this.#runToken || this.#autoPausedToken !== null || signal.aborted) return;
        const prepared = await this.#prepareBuffer(entry, this.#rate);
        if (token !== this.#runToken || this.#autoPausedToken !== null || signal.aborted) return;
        scheduledClauseIndices.push(nextToFetch);
        this.#audio.scheduleChunk(sessionGen, prepared.buffer, {
          trimStartSec: prepared.trimStartSec,
          mediaScale: prepared.mediaScale,
          gapSec: CLAUSE_GAP_SEC / this.#rate,
        });
      } catch (err) {
        if (token !== this.#runToken || signal.aborted) return;
        // Abort already-queued audio so chunk-start cannot clobber the failed clause index!
        this.#surfaceError(err, true, nextToFetch);
        return;
      }
      nextToFetch += 1;
    }

    if (token === this.#runToken && !signal.aborted) {
      this.#audio.endSession(sessionGen);
    }
  }

  async #fetchAndCacheClause(
    clauseIdx: number,
    target: ResolvedVoiceTarget,
    token: number,
    signal: AbortSignal,
  ): Promise<DecodedCacheEntry> {
    const clause = this.#clauses[clauseIdx];
    if (!clause) throw new Error('Clause index out of bounds');

    const cacheKey = `${target.voiceId}::${clause.text}`;
    const hit = this.#pcmCache.get(cacheKey);
    if (hit) {
      // LRU bump
      this.#pcmCache.delete(cacheKey);
      this.#pcmCache.set(cacheKey, hit);
      return hit;
    }

    const existingFlight = this.#inflightByClause.get(clauseIdx);
    if (existingFlight) return existingFlight;

    const flight = (async (): Promise<DecodedCacheEntry> => {
      // Re-validate run ownership, active target identity, AND privacy before every single request!
      if (token !== this.#runToken || this.#autoPausedToken !== null || signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (this.#activeTarget && this.#activeTarget.voiceId !== target.voiceId) {
        throw new DOMException('Superseded by voice switch', 'AbortError');
      }
      assertQuickReadPrivacy(target, this.#getServices());
      const rawAudio = await this.#synthesizeRaw(target, clause.text, signal);
      const decoded = await this.#audio.decode(rawAudio.slice(0));
      const mono = this.#toMonoSamples(decoded);
      const entry: DecodedCacheEntry = {
        samples: mono,
        sampleRate: decoded.sampleRate,
        byteLength: mono.byteLength,
      };
      this.#insertMemoryCache(cacheKey, entry);
      return entry;
    })();

    this.#inflightByClause.set(clauseIdx, flight);
    try {
      return await flight;
    } finally {
      if (this.#inflightByClause.get(clauseIdx) === flight) {
        this.#inflightByClause.delete(clauseIdx);
      }
    }
  }

  async #synthesizeRaw(
    target: ResolvedVoiceTarget,
    text: string,
    signal: AbortSignal,
  ): Promise<ArrayBuffer> {
    if (this.#customSynthesize) {
      return this.#customSynthesize(target, text, signal);
    }
    if (target.engine === CUSTOM_TTS_PROVIDER_ID) {
      const result = await this.#customProvider.synthesize(
        { lang: target.lang || 'zh-CN', text, voice: target.voiceId, pitch: 1 },
        signal,
      );
      return result.audio;
    }
    if (target.engine === 'edge-tts') {
      if (!this.#edgeInitialized) {
        const ok = await this.#edgeProvider.init('wss');
        if (!ok) {
          throw new Error('Edge 语音服务暂时无法连接，请检查网络或切换本地音色。');
        }
        this.#edgeInitialized = true;
      }
      const result = await this.#edgeProvider.synthesize(
        { lang: target.lang || 'zh-CN', text, voice: target.voiceId, pitch: 1 },
        signal,
      );
      return result.audio;
    }
    throw new Error(`暂不支持在随手朗读中使用该引擎：${target.engine}`);
  }

  async #prepareBuffer(
    entry: DecodedCacheEntry,
    rate: number,
  ): Promise<{ buffer: TTSAudioBuffer; trimStartSec: number; mediaScale: number }> {
    const bounds = findSpeechBounds(entry.samples, entry.sampleRate);
    const startIdx = Math.max(0, Math.floor(bounds.startSec * entry.sampleRate));
    const endIdx = Math.min(entry.samples.length, Math.ceil(bounds.endSec * entry.sampleRate));
    const trimmed = entry.samples.slice(startIdx, Math.max(startIdx + 1, endIdx));

    const stretched =
      Math.abs(rate - 1.0) > 0.02
        ? await timeStretchInWorker(trimmed, entry.sampleRate, rate)
        : trimmed;
    const owned = stretched.slice();
    applyEdgeFade(owned, entry.sampleRate);
    const buffer = await this.#audio.createMonoBuffer(owned, entry.sampleRate);
    const trimmedDur = trimmed.length / entry.sampleRate;
    const mediaScale = buffer.duration > 0 ? trimmedDur / buffer.duration : rate;
    return { buffer, trimStartSec: bounds.startSec, mediaScale };
  }

  #toMonoSamples(buffer: TTSAudioBuffer): Float32Array {
    return buffer.getChannelData(0).slice();
  }

  #insertMemoryCache(key: string, entry: DecodedCacheEntry): void {
    if (entry.byteLength > MAX_MEMORY_AUDIO_BYTES) return;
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
  }

  #cancelActivePipeline(): void {
    this.#runToken += 1;
    this.#clearWarmupTimer();
    this.#abortInFlightSynthesis();
    this.#audio.abortSession();
  }

  #abortInFlightSynthesis(): void {
    if (this.#abortController) {
      this.#abortController.abort();
      this.#abortController = null;
    }
    this.#inflightByClause.clear();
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
    if (typeof failedClauseIdx === 'number') {
      this.#clauseIndex = Math.min(
        Math.max(0, failedClauseIdx),
        Math.max(0, this.#clauses.length - 1),
      );
    }
    this.#status = 'error';
    if (err instanceof TTSVoiceFatalError) {
      this.#errorCode = explicitCode ?? err.code;
      this.#lastBillingFailureKey = err.billingFailureKey ?? null;
      this.#errorMessage =
        err.code === 'upstream_timeout'
          ? '云端请求超时，已暂停以防重复扣费。点「重试」将重新发送本句（可能产生计费）。'
          : formatLocalTTSError(err.toPlaybackError(), this.#t);
    } else {
      this.#errorCode = explicitCode ?? 'synthesis_error';
      this.#lastBillingFailureKey = null;
      this.#errorMessage = err instanceof Error ? err.message : '朗读失败，已暂停。';
    }
    this.#canRetry = true;
    this.#canSkip = allowSkip && this.#clauseIndex + 1 < this.#clauses.length;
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
