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

export type GeminiTarget = 'auto' | 'web_app' | 'native_app';

export const DEFAULT_GEMINI_PROMPTS = {
  explain: '请用通俗易懂的中文解释下面这段内容：',
  translate: '请将下面这段内容翻译成自然流畅的中文（如果原文已是中文，则翻译成自然地道的英文）：',
  summarize: '请用简洁清晰的要点总结下面这段内容的核心意思：',
};

export interface QuickReadSettings {
  orbVisible: boolean;
  selectionBubbleMode: SelectionBubbleMode;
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
