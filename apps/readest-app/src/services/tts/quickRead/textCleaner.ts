import type { QuickReadBlock, QuickReadClause, QuickReadSourceSpan } from './types';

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

const SENTENCE_SPLIT_RE = /(?<=[。！？!?；;\n])\s*/gu;
const CLAUSE_PUNCT_RE = /[，,、：:；;——]|……/gu;

export const escapeXmlText = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

type Origin = {
  blockId: string;
  sourceBlockId: string;
  offset: number;
  sourceStart: number | null;
  sourceEnd: number | null;
  collapsed?: Origin[];
};
type MappedText = { text: string; origins: Array<Origin | undefined> };

const synthetic = (text: string): MappedText => ({
  text,
  origins: Array.from({ length: text.length }),
});
const slice = (value: MappedText, start: number, end?: number): MappedText => ({
  text: value.text.slice(start, end),
  origins: value.origins.slice(start, end),
});
const join = (pieces: MappedText[]): MappedText => ({
  text: pieces.map(({ text }) => text).join(''),
  origins: pieces.flatMap(({ origins }) => origins),
});
const trim = (value: MappedText) =>
  slice(value, value.text.length - value.text.trimStart().length, value.text.trimEnd().length);

function replace(
  value: MappedText,
  pattern: RegExp,
  replacement: (match: RegExpMatchArray, part: MappedText) => MappedText,
): MappedText {
  const pieces: MappedText[] = [];
  let cursor = 0;
  for (const match of value.text.matchAll(pattern)) {
    const start = match.index!;
    const end = start + match[0].length;
    pieces.push(slice(value, cursor, start), replacement(match, slice(value, start, end)));
    cursor = end;
  }
  if (!pieces.length) return value;
  pieces.push(slice(value, cursor));
  return join(pieces);
}

function collapse(value: MappedText, text: string): MappedText {
  const pieces = value.origins.flatMap((origin) => (origin ? (origin.collapsed ?? [origin]) : []));
  const result = synthetic(text);
  const first = pieces[0];
  if (first) result.origins[0] = { ...first, collapsed: pieces };
  return result;
}

const normalizeLines = (value: MappedText) =>
  replace(value, /\r\n?/g, (_, part) => collapse(part, '\n'));

function clean(value: MappedText): MappedText {
  value = normalizeLines(value);
  value = replace(value, MARKDOWN_LINK_RE, (m, part) => slice(part, 1, 1 + m[1]!.length));
  value = replace(value, BARE_URL_RE, () => synthetic('一个链接'));
  value = replace(value, LONG_PATH_RE, ([path], part) => {
    const cleaned = path.replace(/[.,;:!?。，；：！？)]+$/u, '');
    const trailing = slice(part, cleaned.length);
    const last = cleaned.split(/[\\/]/).filter(Boolean).at(-1);
    return last && last.length <= 28 && /\.[a-z0-9]{1,8}$/i.test(last)
      ? join([slice(part, cleaned.length - last.length, cleaned.length), trailing])
      : join([synthetic('一个文件路径'), trailing]);
  });
  const drop = () => synthetic('');
  value = replace(value, MARKDOWN_HEADING_RE, drop);
  value = replace(value, MARKDOWN_LIST_RE, drop);
  value = replace(value, MARKDOWN_QUOTE_RE, drop);
  value = replace(value, INLINE_CODE_RE, (m, part) => slice(part, 1, 1 + m[1]!.length));
  for (let i = 0; i < 2; i++) {
    value = replace(value, BOLD_ITALIC_RE, (m, part) => slice(part, m[1]!.length, -m[1]!.length));
  }
  value = replace(value, /^\s*[-*_]{3,}\s*$/gm, drop);
  value = replace(value, /[ \t]+/g, (_, part) => collapse(part, ' '));
  value = replace(value, /\n{3,}/g, (_, part) => collapse(part, '\n\n'));
  return trim(value);
}

export const cleanProseSegment = (raw: string): string => clean(synthetic(raw)).text;

function split(value: MappedText, pattern: RegExp, afterMatch = false): MappedText[] {
  const parts: MappedText[] = [];
  let cursor = 0;
  for (const match of value.text.matchAll(pattern)) {
    const end = match.index! + match[0].length;
    parts.push(trim(slice(value, cursor, afterMatch ? end : match.index)));
    cursor = end;
  }
  parts.push(trim(slice(value, cursor)));
  return parts.filter(({ text }) => text.length > 0);
}

const segmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })
    : null;
const graphemes = (text: string) =>
  segmenter ? Array.from(segmenter.segment(text), ({ segment }) => segment) : Array.from(text);

function mappedClauses(value: MappedText, maxLength: number): MappedText[] {
  const clauses: MappedText[] = [];
  for (const sentence of split(trim(value), SENTENCE_SPLIT_RE)) {
    if (graphemes(sentence.text).length <= maxLength) {
      clauses.push(sentence);
      continue;
    }
    let buffer: MappedText[] = [];
    let length = 0;
    const flush = () => {
      if (buffer.length) clauses.push(join(buffer));
      buffer = [];
      length = 0;
    };
    for (const piece of split(sentence, CLAUSE_PUNCT_RE, true)) {
      const segments = graphemes(piece.text);
      if (length + segments.length > maxLength) flush();
      if (segments.length <= maxLength) {
        buffer.push(piece);
        length += segments.length;
        continue;
      }
      let cursor = 0;
      for (let i = 0; i < segments.length; i += maxLength) {
        const end = cursor + segments.slice(i, i + maxLength).join('').length;
        const subclause = trim(slice(piece, cursor, end));
        if (subclause.text) clauses.push(subclause);
        cursor = end;
      }
    }
    flush();
  }
  return clauses;
}

export const splitIntoClauses = (
  text: string,
  maxClauseLength = DEFAULT_MAX_CLAUSE_LENGTH,
): string[] => mappedClauses(synthetic(text), Math.max(1, maxClauseLength)).map(({ text }) => text);

function sourceSpans(origins: MappedText['origins']): QuickReadSourceSpan[] {
  const spans: QuickReadSourceSpan[] = [];
  let previousOffset = -2;
  for (const origin of origins.flatMap((item) => (item ? (item.collapsed ?? [item]) : []))) {
    const last = spans.at(-1);
    const adjacent =
      last &&
      last.blockId === origin.sourceBlockId &&
      (last.endUtf16 === null
        ? origin.sourceStart === null && origin.offset === previousOffset + 1
        : origin.sourceStart !== null && origin.sourceStart <= last.endUtf16);
    if (adjacent && origin.sourceEnd !== null && last.endUtf16 !== null) {
      last.endUtf16 = Math.max(last.endUtf16, origin.sourceEnd);
    } else if (!adjacent) {
      spans.push({
        blockId: origin.sourceBlockId,
        startUtf16: origin.sourceStart,
        endUtf16: origin.sourceEnd,
      });
    }
    previousOffset = origin.offset;
  }
  return spans;
}

function mapBlock(block: QuickReadBlock, blockId: string): MappedText {
  const start = block.startUtf16 ?? null;
  const mapped =
    start !== null && start >= 0 && block.endUtf16 === start + block.text.length ? start : null;
  const origins: Origin[] = Array.from({ length: block.text.length }, (_, offset) => ({
    blockId,
    sourceBlockId: blockId,
    offset,
    sourceStart: mapped === null ? null : mapped + offset,
    sourceEnd: mapped === null ? null : mapped + offset + 1,
  }));
  for (const span of block.sourceSpans ?? []) {
    const offset = span.blockOffsetUtf16 ?? 0;
    const { startUtf16, endUtf16 } = span;
    if (
      startUtf16 === null ||
      endUtf16 === null ||
      !Number.isSafeInteger(startUtf16) ||
      !Number.isSafeInteger(endUtf16) ||
      startUtf16 < 0 ||
      endUtf16 <= startUtf16 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset + endUtf16 - startUtf16 > origins.length
    )
      continue;
    for (let source = startUtf16; source < endUtf16; source++) {
      const at = offset + source - startUtf16;
      origins[at] = {
        blockId,
        sourceBlockId: span.blockId,
        offset: at,
        sourceStart: source,
        sourceEnd: source + 1,
      };
    }
  }
  return normalizeLines({ text: block.text, origins });
}

export const buildQuickReadClauses = (input: {
  text: string;
  blocks?: QuickReadBlock[];
  skipCodeBlocks: boolean;
  explicitSelection?: boolean;
  maxClauseLength?: number;
}): QuickReadClause[] => {
  const maxLength = Math.max(1, input.maxClauseLength ?? DEFAULT_MAX_CLAUSE_LENGTH);
  const blocks: QuickReadBlock[] = input.blocks?.length
    ? input.blocks
    : [{ kind: 'paragraph', text: input.text }];
  const isCode = (block: QuickReadBlock) => block.isCodeBlock || block.kind === 'code_block';
  const shouldSkipCode = input.skipCodeBlocks && !(input.explicitSelection && blocks.every(isCode));
  const clauses: QuickReadClause[] = [];
  let prose: MappedText[] = [];
  let proseKind: QuickReadClause['kind'] = 'paragraph';
  let proseAnchor: QuickReadClause['anchor'] | undefined;

  const push = (
    value: MappedText,
    kind: QuickReadClause['kind'],
    fallback: QuickReadClause['anchor'],
    placeholder = false,
  ) => {
    const origin = value.origins.find((entry) => entry);
    clauses.push({
      index: clauses.length,
      text: value.text,
      kind,
      isCodePlaceholder: placeholder,
      sourceSpans: sourceSpans(value.origins),
      anchor: origin ? { blockId: origin.blockId, offsetUtf16: origin.offset } : fallback,
    });
  };
  const flush = () => {
    if (proseAnchor) {
      for (const clause of mappedClauses(join(prose), maxLength))
        push(clause, proseKind, proseAnchor);
    }
    prose = [];
    proseAnchor = undefined;
  };
  const append = (
    part: MappedText,
    kind: QuickReadClause['kind'],
    anchor: QuickReadClause['anchor'],
  ) => {
    const cleaned = clean(part);
    if (!cleaned.text) return;
    if (prose.length) prose.push(synthetic(' '));
    else {
      proseKind = kind;
      proseAnchor = anchor;
    }
    prose.push(cleaned);
  };
  const code = (part: MappedText, anchor: QuickReadClause['anchor']) => {
    flush();
    if (shouldSkipCode) {
      if (!clauses.at(-1)?.isCodePlaceholder)
        push(synthetic('这里有一段代码。'), 'code_block', anchor, true);
    } else {
      for (const clause of mappedClauses(part, maxLength)) push(clause, 'code_block', anchor);
    }
  };
  for (const [index, block] of blocks.entries()) {
    const blockId = block.blockId ?? 'block-' + index;
    const raw = mapBlock(block, blockId);
    const anchor = { blockId, offsetUtf16: 0 };
    if (isCode(block)) {
      code(raw, anchor);
      continue;
    }
    // Headings, quotes and list items keep their structural pause. Adjacent
    // paragraph/inline fragments may be part of the same spoken sentence.
    const structural =
      block.kind !== 'paragraph' && block.kind !== 'inline_code' && block.kind !== 'link';
    if (structural) flush();
    let cursor = 0;
    for (const match of raw.text.matchAll(FENCED_CODE_RE)) {
      const start = match.index!;
      append(slice(raw, cursor, start), block.kind, anchor);
      cursor = start + match[0].length;
      code(slice(raw, start + match[0].indexOf('\n') + 1, cursor - 3), {
        blockId,
        offsetUtf16: raw.origins[start]?.offset ?? start,
      });
    }
    append(slice(raw, cursor), block.kind, anchor);
    if (structural) flush();
  }
  flush();
  return clauses;
};

/** Relocate by the captured block and offset, even when two clauses read identically. */
export function relocateQuickReadClause(
  previous: QuickReadClause | undefined,
  clauses: QuickReadClause[],
): number {
  if (!previous) return 0;
  for (const span of previous.sourceSpans) {
    if (span.startUtf16 === null) continue;
    const containing = clauses.findIndex(({ sourceSpans }) =>
      sourceSpans.some(
        (next) =>
          next.blockId === span.blockId &&
          next.startUtf16 !== null &&
          next.endUtf16 !== null &&
          span.startUtf16! >= next.startUtf16 &&
          span.startUtf16! < next.endUtf16,
      ),
    );
    if (containing >= 0) return containing;
  }
  const { blockId, offsetUtf16 } = previous.anchor;
  const first = clauses.findIndex(({ anchor }) => anchor.blockId === blockId);
  if (first < 0) return Math.min(previous.index, Math.max(0, clauses.length - 1));
  let nearest = first;
  for (let i = first; i < clauses.length; i++) {
    const anchor = clauses[i]!.anchor;
    if (anchor.blockId !== blockId || anchor.offsetUtf16 > offsetUtf16) break;
    nearest = i;
  }
  return nearest;
}

// String length counts UTF-16 code units, including two units for astral characters.
export const estimateSpokenChars = (
  clauses: QuickReadClause[],
  effectiveText: (text: string) => string = (text) => text,
): number => clauses.reduce((sum, clause) => sum + effectiveText(clause.text).length, 0);
