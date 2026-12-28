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
  startUtf16?: number;
  endUtf16?: number;
}

export type QuickReadMode = 'selection' | 'from_here' | 'clipboard' | 'next_reply';
export type QuickReadSourceKind = 'selection' | 'main_content' | 'clipboard' | 'none';

export interface QuickReadTriggerPayload {
  requestId: string;
  mode: QuickReadMode;
  sourceKind: QuickReadSourceKind;
  sourceBundleId: string;
  sourceAppName: string;
  extractorName: string;
  text: string;
  blocks: QuickReadBlock[];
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

export interface QuickReadSettings {
  orbVisible: boolean;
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
  orbVisible: true,
  selectionBubbleMode: 'all_apps',
  selectionBubbleActions: [...DEFAULT_SELECTION_BUBBLE_ACTIONS],
  disabledBubbleBundleIds: [],
  geminiTarget: 'auto',
  geminiAutoSubmit: true,
  geminiPromptTemplates: DEFAULT_GEMINI_PROMPTS,
  skipCodeBlocks: true,
  earconEnabled: true,
  cloudConfirmThreshold: 2000,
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
}

export interface QuickReadPanelState {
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
  orbVisible: boolean;
  selectionBubbleMode: SelectionBubbleMode;
  earconEnabled: boolean;
}

export interface QuickReadVoiceOption {
  id: string;
  engine: string;
  label: string;
  localOnly: boolean;
  isDefault: boolean;
  isFavorite: boolean;
}

export interface QuickReadSnapshot extends QuickReadPanelState {
  requestId: string | null;
  clauses: QuickReadClause[];
  nextReplyKey: string | null;
  rawBlocks: QuickReadBlock[];
  rawText: string;
  sourceKind: QuickReadSourceKind;
  mode: QuickReadMode | null;
  drawerOpen: boolean;
}
