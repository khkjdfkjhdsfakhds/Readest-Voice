import type { QuickReadHighlightColor } from './highlightColors';

export type QuickReadBlockKind =
  | 'heading'
  | 'paragraph'
  | 'list_item'
  | 'inline_code'
  | 'code_block'
  | 'link'
  | 'quote';

export interface QuickReadBlock {
  kind: QuickReadBlockKind;
  text: string;
  isCodeBlock?: boolean;
  blockId?: string;
  startUtf16?: number | null;
  endUtf16?: number | null;
  sourceSpans?: QuickReadSourceSpan[];
}

export interface QuickReadSourceSpan {
  blockId: string;
  blockOffsetUtf16?: number;
  startUtf16: number | null;
  endUtf16: number | null;
}

export interface QuickReadSourceMap {
  pid: number;
  windowIdentity: number;
  elementIdentity: string;
  contentRevision: string;
  originalRange: QuickReadSourceSpan;
  allowFollowHighlight: boolean;
}

export interface QuickReadHighlightUpdate {
  requestId: string;
  playbackGeneration: number;
  highlightRevision: number;
  sourceMap: QuickReadSourceMap | null;
  sourceSpans: QuickReadSourceSpan[];
}

export type QuickReadMode = 'selection' | 'from_here' | 'clipboard' | 'next_reply';
export type QuickReadSourceKind = 'selection' | 'main_content' | 'clipboard' | 'none';
export type QuickReadSourceOrigin =
  | 'ax_selection'
  | 'ax_main_content'
  | 'clipboard'
  | 'macos_service'
  | 'derived_translation'
  | 'quick_result'
  | 'unknown';

export interface QuickReadSourcePrivacy {
  sourceOrigin: QuickReadSourceOrigin;
  originChain?: QuickReadSourceOrigin[];
  allowDiskCache: boolean;
}

export function quickReadSourcePrivacy(
  source: Partial<QuickReadSourcePrivacy> & {
    mode?: QuickReadMode;
    sourceKind?: QuickReadSourceKind;
  },
): QuickReadSourcePrivacy {
  const { originChain, allowDiskCache } = source;
  const sourceOrigin =
    source.mode === 'clipboard' || source.sourceKind === 'clipboard'
      ? 'clipboard'
      : (source.sourceOrigin ?? 'unknown');
  const derived = sourceOrigin === 'quick_result' || sourceOrigin === 'derived_translation';
  const trustedChain =
    (originChain?.[0] === 'ax_selection' || originChain?.[0] === 'ax_main_content') &&
    originChain.every(
      (origin) =>
        origin === 'ax_selection' ||
        origin === 'ax_main_content' ||
        origin === 'derived_translation' ||
        origin === 'quick_result',
    );
  const direct = sourceOrigin === 'ax_selection' || sourceOrigin === 'ax_main_content';
  return {
    sourceOrigin,
    originChain,
    allowDiskCache:
      allowDiskCache === true &&
      ((direct && !originChain?.length) || ((direct || derived) && trustedChain === true)),
  };
}

export type QuickReadLifecycle = 'active' | 'frozen' | 'cancelled';

export interface QuickReadRequestState {
  requestId: string;
  stateSeq: number;
  lifecycle: QuickReadLifecycle;
  actualDispatchedChars?: number;
}

export interface QuickReadTriggerPayload
  extends QuickReadRequestState,
    Partial<QuickReadSourcePrivacy> {
  mode: QuickReadMode;
  sourceKind: QuickReadSourceKind;
  sourceBundleId: string;
  sourceAppName: string;
  extractorName: string;
  text: string;
  blocks: QuickReadBlock[];
  sourceMap?: QuickReadSourceMap | null;
  charCount: number;
  clipboardAgeSec?: number | null;
  selectionTruncatedToReplyEnd?: boolean;
  partialContentWarning?: boolean;
  hasNextReply?: boolean;
  nextReplyKey?: string | null;
  confidence: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  candidates?: Array<{
    id: string;
    preview: string;
    blockIndex: number;
    charOffsetUtf16: number;
  }> | null;
}

export type QuickReadStatus =
  | 'idle'
  | 'extracting'
  | 'loading_model'
  | 'playing'
  | 'paused'
  | 'finished_reply'
  | 'awaiting_cloud_confirm'
  | 'error';

export type SelectionBubbleMode = 'off' | 'ai_apps_only' | 'all_apps';

export const SELECTION_BUBBLE_ACTION_KEYS = [
  'explain',
  'copy',
  'translate',
  'summarize',
  'selection',
  'from_here',
] as const;

export type SelectionBubbleActionKey = (typeof SELECTION_BUBBLE_ACTION_KEYS)[number];

export const DEFAULT_SELECTION_BUBBLE_ACTIONS: SelectionBubbleActionKey[] = [
  ...SELECTION_BUBBLE_ACTION_KEYS,
];

export type GeminiTarget = 'auto' | 'web_app' | 'native_app';

export const LEGACY_GEMINI_PROMPTS = {
  explain: [
    '请用通俗易懂的中文解释下面这段内容：',
    '请直接用简体中文解释下面内容，不要寒暄或复述问题。先用一句大白话说明它是什么、解决什么问题，必要时举一个简短例子（尽量控制在 120 字内）。',
  ],
  translate: [
    '请将下面这段内容翻译成自然流畅的中文（如果原文已是中文，则翻译成自然地道的英文）：',
    '请基于下面的原文和参考译文，直接用简体中文进一步解释（不要寒暄）。先给直接结论，再说明关键语境或容易忽略的细节。',
  ],
  summarize: [
    '请用简洁清晰的要点总结下面这段内容的核心意思：',
    '请直接用简体中文总结下面内容，不要寒暄或复述问题。第一句先给核心结论，下面列最多 3 条不重复的关键要点，保留重要数字、条件和否定含义；如果原文很短，只用一句话总结。',
  ],
};

export const DEFAULT_GEMINI_PROMPTS = {
  explain: '解释这段文本：',
  translate: '结合原文和译文，进一步解释：',
  summarize: '总结以下内容：',
};

export const CLOUD_PREFETCH_MODES = ['smart_tail', 'zero_prefetch', 'eager'] as const;
export type CloudPrefetchMode = (typeof CLOUD_PREFETCH_MODES)[number];
export const CLOUD_PREFETCH_CHAR_LIMIT = 300;

export interface QuickReadUsage {
  estimatedSpokenChars: number;
  actualDispatchedChars: number;
  cacheReusedChars: number;
  pendingPrefetchChars: number;
}

export interface QuickReadSettings {
  diskCacheEnabled: boolean;
  quickReadHighlightColor: QuickReadHighlightColor;
  cloudPrefetchMode: CloudPrefetchMode;
  selectionBubbleMode: SelectionBubbleMode;
  selectionBubbleActions: SelectionBubbleActionKey[];
  skipCodeBlocks: boolean;
  earconEnabled: boolean;
  cloudConfirmThreshold: number;
  aiBundleIds: string[];
  disabledBubbleBundleIds: string[];
  geminiTarget: GeminiTarget;
  geminiAutoSubmit: boolean;
  geminiPromptTemplates: typeof DEFAULT_GEMINI_PROMPTS;
}

export const DEFAULT_QUICK_READ_SETTINGS: QuickReadSettings = {
  diskCacheEnabled: true,
  quickReadHighlightColor: 'amber',
  selectionBubbleMode: 'all_apps',
  selectionBubbleActions: [...DEFAULT_SELECTION_BUBBLE_ACTIONS],
  disabledBubbleBundleIds: [],
  geminiTarget: 'auto',
  geminiAutoSubmit: true,
  geminiPromptTemplates: DEFAULT_GEMINI_PROMPTS,
  skipCodeBlocks: true,
  earconEnabled: true,
  cloudConfirmThreshold: 2000,
  cloudPrefetchMode: 'smart_tail',
  aiBundleIds: [
    'com.google.antigravity',
    'com.openai.codex',
    'com.deepseek.dsh',
    'com.anthropic.claudefordesktop',
  ],
};

export interface QuickReadClause {
  index: number;
  text: string;
  kind: QuickReadBlockKind;
  isCodePlaceholder?: boolean;
  sourceSpans: QuickReadSourceSpan[];
  /** Position in the extracted blocks, including unmappable sources and placeholders. */
  anchor: { blockId: string; offsetUtf16: number };
}

export interface QuickReadPanelState extends QuickReadUsage {
  requestId: string | null;
  stateSeq: number;
  lifecycle: QuickReadLifecycle;
  cloudPrefetchMode: CloudPrefetchMode;
  paidCloud: boolean;
  modelUsage: Array<QuickReadUsage & { model: string }>;
  status: QuickReadStatus;
  sourceLabel: string;
  engineBadge: string;
  voiceId: string;
  localOnly: boolean;
  currentClause: string;
  clauseIndex: number;
  totalClauses: number;
  rate: number;
  skipCodeBlocks: boolean;
  hasNextReply: boolean;
  partialWarning: boolean;
  pendingCloudChars: number;
  errorCode: string | null;
  errorMessage: string | null;
  canRetry: boolean;
  canSkip: boolean;
  canReadClipboard: boolean;
  clipboardCharEstimate: number;
  clipboardAgeSec: number | null;
  selectionBubbleMode: SelectionBubbleMode;
  earconEnabled: boolean;
}

export interface QuickReadSnapshot extends QuickReadPanelState, QuickReadSourcePrivacy {
  clauses: QuickReadClause[];
  nextReplyKey: string | null;
  rawBlocks: QuickReadBlock[];
  rawText: string;
  sourceKind: QuickReadSourceKind;
  mode: QuickReadMode | null;
  drawerOpen: boolean;
}
