import type { QuickReadBlock, QuickReadClause } from './types';

export const DEFAULT_MAX_CLAUSE_LENGTH = 45;

const FENCED_CODE_RE = /```[^\n]*\n[\s\S]*?```/g;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
const BARE_URL_RE = /https?:\/\/[^\s<>()]+/g;
const LONG_PATH_RE =
  /(?:\/(?:Users|Applications|Library|Volumes|System|var|tmp|opt|etc)[^\s"'`<>]{18,}|[A-Za-z]:\\[^\s"'`<>]{18,})/g;
const MARKDOWN_HEADING_RE = /^\s{0,3}#{1,6}\s+/gm;
const MARKDOWN_LIST_RE = /^\s*(?:[-*+•]|\d+\.)\s+/gm;
const MARKDOWN_QUOTE_RE = /^\s*>\s?/gm;
const INLINE_CODE_RE = /`([^`\n]{1,60})`/g;
const BOLD_ITALIC_RE = /(\*\*|__|\*|~~)([\s\S]*?)\1/g;

const SENTENCE_SPLIT_RE = /(?<=[。！？!?；;\n])\s*/u;
const CLAUSE_PUNCT_RE = /[，,、：:；;——]|……/gu;

export const escapeXmlText = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const shortenFilePath = (rawPath: string): string => {
  const cleaned = rawPath.replace(/[.,;:!?。，；：！？)]+$/u, '');
  const trailing = rawPath.slice(cleaned.length);
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (last && last.length <= 28 && /\.[a-z0-9]{1,8}$/i.test(last)) {
    return `${last}${trailing}`;
  }
  return `一个文件路径${trailing}`;
};

/**
 * Cleans one prose segment (Markdown artifacts, long URLs, long file paths)
 * while preserving short inline code and natural punctuation.
 */
export const cleanProseSegment = (raw: string): string => {
  let text = raw.replace(/\r\n?/g, '\n');

  // Markdown links -> display text only (drop verbose URL)
  text = text.replace(MARKDOWN_LINK_RE, '$1');

  // Bare URLs -> short spoken placeholder
  text = text.replace(BARE_URL_RE, '一个链接');

  // Long absolute paths -> basename or placeholder
  text = text.replace(LONG_PATH_RE, (m) => shortenFilePath(m));

  // Strip Markdown block prefixes
  text = text.replace(MARKDOWN_HEADING_RE, '');
  text = text.replace(MARKDOWN_LIST_RE, '');
  text = text.replace(MARKDOWN_QUOTE_RE, '');

  // Keep inline code text without backticks
  text = text.replace(INLINE_CODE_RE, '$1');

  // Unwrap bold/italic/strikethrough (twice for nested emphasis like ***foo***)
  for (let i = 0; i < 2; i++) {
    text = text.replace(BOLD_ITALIC_RE, '$2');
  }

  // Drop decorative horizontal rules
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, '');

  // Normalize excessive whitespace
  text = text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
};

/**
 * Grapheme-safe split of long CJK/mixed sentences into <= `maxClauseLength`
 * clauses along natural punctuation so local & cloud TTS stay responsive and
 * stop immediately with minimal wasted synthesis.
 */
export const splitIntoClauses = (
  text: string,
  maxClauseLength = DEFAULT_MAX_CLAUSE_LENGTH,
): string[] => {
  const normalized = text.trim();
  if (!normalized) return [];

  const segmenter =
    typeof Intl !== 'undefined' && 'Segmenter' in Intl
      ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
      : null;

  const graphemesOf = (s: string): string[] =>
    segmenter ? Array.from(segmenter.segment(s), (seg) => seg.segment) : Array.from(s);

  const rawSentences = normalized
    .split(SENTENCE_SPLIT_RE)
    .map((s) => s.trim())
    .filter(Boolean);

  const clauses: string[] = [];

  for (const sentence of rawSentences) {
    const gs = graphemesOf(sentence);
    if (gs.length <= maxClauseLength) {
      clauses.push(sentence);
      continue;
    }

    // Try splitting cleanly along CJK/minor punctuation first
    const pieces: string[] = [];
    let lastEnd = 0;
    CLAUSE_PUNCT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CLAUSE_PUNCT_RE.exec(sentence)) !== null) {
      const end = match.index + match[0].length;
      const chunk = sentence.slice(lastEnd, end).trim();
      if (chunk) pieces.push(chunk);
      lastEnd = end;
    }
    const tail = sentence.slice(lastEnd).trim();
    if (tail) pieces.push(tail);

    let buffer = '';
    for (const piece of pieces) {
      const pieceLen = graphemesOf(piece).length;
      if (pieceLen > maxClauseLength) {
        if (buffer) {
          clauses.push(buffer);
          buffer = '';
        }
        // Hard grapheme-safe split (never breaks surrogate pairs / emoji)
        const pGs = graphemesOf(piece);
        for (let i = 0; i < pGs.length; i += maxClauseLength) {
          const slice = pGs
            .slice(i, i + maxClauseLength)
            .join('')
            .trim();
          if (slice) clauses.push(slice);
        }
        continue;
      }
      if (!buffer) {
        buffer = piece;
      } else if (graphemesOf(buffer).length + pieceLen <= maxClauseLength) {
        buffer += piece;
      } else {
        clauses.push(buffer);
        buffer = piece;
      }
    }
    if (buffer) clauses.push(buffer);
  }

  return clauses;
};

/**
 * Turns structured AX blocks OR plain clipboard/service text into clean spoken
 * clauses ready for streaming TTS playback.
 */
export const buildQuickReadClauses = (input: {
  text: string;
  blocks?: QuickReadBlock[];
  skipCodeBlocks: boolean;
  explicitSelection?: boolean;
  maxClauseLength?: number;
}): QuickReadClause[] => {
  const maxLen = input.maxClauseLength ?? DEFAULT_MAX_CLAUSE_LENGTH;
  const blocks =
    input.blocks && input.blocks.length > 0
      ? input.blocks
      : [{ kind: 'paragraph' as const, text: input.text, isCodeBlock: false }];

  // Respect explicit user intent: if user deliberately selected ONLY code, read it.
  const allCode = blocks.every((b) => b.isCodeBlock || b.kind === 'code_block');
  const shouldSkipCode = input.skipCodeBlocks && !(input.explicitSelection && allCode);

  const result: QuickReadClause[] = [];
  let index = 0;

  const pushClause = (text: string, kind: QuickReadClause['kind'], isCodePlaceholder = false) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    result.push({ index: index++, text: trimmed, kind, isCodePlaceholder });
  };

  for (const block of blocks) {
    if (block.isCodeBlock || block.kind === 'code_block') {
      if (shouldSkipCode) {
        // Avoid repeating consecutive code placeholders
        if (result[result.length - 1]?.isCodePlaceholder) continue;
        pushClause('这里有一段代码。', 'code_block', true);
      } else {
        for (const c of splitIntoClauses(block.text, maxLen)) {
          pushClause(c, 'code_block', false);
        }
      }
      continue;
    }

    // Handle fenced ``` code blocks embedded inside raw clipboard / NSService text
    const raw = block.text;
    if (raw.includes('```')) {
      let lastIdx = 0;
      FENCED_CODE_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = FENCED_CODE_RE.exec(raw)) !== null) {
        const before = cleanProseSegment(raw.slice(lastIdx, match.index));
        for (const c of splitIntoClauses(before, maxLen)) {
          pushClause(c, block.kind);
        }
        if (shouldSkipCode) {
          if (!result[result.length - 1]?.isCodePlaceholder) {
            pushClause('这里有一段代码。', 'code_block', true);
          }
        } else {
          const codeBody = match[0]
            .replace(/^```[^\n]*\n?/, '')
            .replace(/```$/, '')
            .trim();
          for (const c of splitIntoClauses(codeBody, maxLen)) {
            pushClause(c, 'code_block', false);
          }
        }
        lastIdx = match.index + match[0].length;
      }
      const after = cleanProseSegment(raw.slice(lastIdx));
      for (const c of splitIntoClauses(after, maxLen)) {
        pushClause(c, block.kind);
      }
      continue;
    }

    const cleaned = cleanProseSegment(raw);
    for (const c of splitIntoClauses(cleaned, maxLen)) {
      pushClause(c, block.kind);
    }
  }

  return result;
};

// String length counts UTF-16 code units, including two units for astral characters.
export const estimateSpokenChars = (
  clauses: QuickReadClause[],
  effectiveText: (text: string) => string = (text) => text,
): number => clauses.reduce((sum, clause) => sum + effectiveText(clause.text).length, 0);
