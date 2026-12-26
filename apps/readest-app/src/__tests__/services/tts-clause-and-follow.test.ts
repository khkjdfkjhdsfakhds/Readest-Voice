import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSentences, TTS } from 'foliate-js/tts.js';
import { textWalker } from 'foliate-js/text-walker.js';
import { gapAfterSentence } from '@/services/tts/gap';
import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import type { SpeechProvider } from '@/services/tts/providers/types';

function makeDoc(bodyHtml: string, lang = 'zh-CN'): Document {
  const doc = document.implementation.createHTMLDocument('');
  doc.documentElement.setAttribute('lang', lang);
  doc.body.innerHTML = bodyHtml;
  return doc;
}

describe('CJK long-sentence clause splitting (Readest Voice)', () => {
  const longWebNovelParagraph =
    '山谷清晨的薄雾还未完全散去，远处松林间传来一阵清脆的鸟鸣，旅人背起沉重的行囊沿着石阶缓缓向上攀登，脚下湿润的青苔在朝阳映照下泛起微光，他顺手扶住路旁斑驳的古松枝干稍作停顿，回望云海翻涌的山脚村落，只见炊烟袅袅升起，远方蜿蜒的青石驿道一直通向天际尽头，仿佛在静静等待着下一段崭新的旅程。';

  it('preserves upstream single-sentence behavior when maxClauseLength is omitted', () => {
    const doc = makeDoc(`<p>${longWebNovelParagraph}</p>`);
    const sentences = [...getSentences(doc, textWalker, null, 'sentence')];
    expect(sentences).toHaveLength(1);
    expect(sentences[0]!.range.toString()).toBe(longWebNovelParagraph);
  });

  it('splits long CJK comma-run paragraphs into contiguous natural clauses without dropping characters', () => {
    const doc = makeDoc(`<p>${longWebNovelParagraph}</p>`);
    const clauses = [...getSentences(doc, textWalker, null, 'sentence', { maxClauseLength: 45 })];

    expect(clauses.length).toBeGreaterThanOrEqual(4);
    expect(clauses.map((c) => c.range.toString()).join('')).toBe(longWebNovelParagraph);
    for (const clause of clauses) {
      const text = clause.range.toString();
      expect(text.length).toBeGreaterThanOrEqual(14);
      expect(text.length).toBeLessThanOrEqual(63);
    }
    // Every intermediate clause ends on Chinese clause punctuation (not mid-word).
    for (const clause of clauses.slice(0, -1)) {
      expect(clause.range.toString()).toMatch(/[，、；：—…]$/u);
    }
  });

  it('leaves short Chinese sentences intact and never orphans closing quotes', () => {
    const shortSentence = '“先生，远方的信使到了。”';
    const quotedLong =
      '“这里距离主城很远，路途又极其颠簸，我们必须先在驿站休整一夜，”她轻声补充道，“否则明天一早赶不到北境关口，耽误了大人的军机大事。”';
    const doc = makeDoc(`<p>${shortSentence}</p><p>${quotedLong}</p>`);
    const clauses = [...getSentences(doc, textWalker, null, 'sentence', { maxClauseLength: 45 })];

    expect(clauses[0]!.range.toString()).toBe(shortSentence);
    const secondParaClauses = clauses.slice(1).map((c) => c.range.toString());
    expect(secondParaClauses.join('')).toBe(quotedLong);
    for (const clause of secondParaClauses) {
      expect(clause).not.toMatch(/^[”’」』》】）]/u);
    }
  });

  it('hard-splits completely unpunctuated long CJK text safely around surrogate pairs and leaves English untouched', () => {
    const surrogateWall = '甲'.repeat(44) + '𠮷' + '乙'.repeat(30);
    const english =
      'This is a deliberately long English sentence with commas, clauses, and phrases that should remain untouched by CJK clause splitting.';
    const doc = makeDoc(`<p>${surrogateWall}</p><p lang="en">${english}</p>`);
    const clauses = [...getSentences(doc, textWalker, null, 'sentence', { maxClauseLength: 45 })];

    const cjkClauses = clauses.filter((c) => c.blockIndex === 0).map((c) => c.range.toString());
    const enClauses = clauses.filter((c) => c.blockIndex === 1).map((c) => c.range.toString());

    expect(cjkClauses.length).toBeGreaterThanOrEqual(2);
    expect(cjkClauses.join('')).toBe(surrogateWall);
    for (const chunk of cjkClauses) {
      expect(chunk.isWellFormed()).toBe(true);
    }
    expect(enClauses).toEqual([english]);
  });

  it('produces matching marks between TTS instance and getSentences when maxClauseLength is set', () => {
    const doc = makeDoc(`<p>${longWebNovelParagraph}</p>`);
    const highlighted: string[] = [];
    const tts = new TTS(
      doc,
      textWalker,
      null,
      (range: Range) => highlighted.push(range.toString()),
      'sentence',
      { maxClauseLength: 45 },
    );
    const ssml = tts.start();
    const expected = [...getSentences(doc, textWalker, null, 'sentence', { maxClauseLength: 45 })];

    expect(ssml).toBeTruthy();
    for (const entry of expected) {
      const range = tts.setMark(entry.markName);
      expect(range?.toString()).toBe(entry.range.toString());
    }
    expect(highlighted).toEqual(expected.map((e) => e.range.toString()));
  });
});

describe('gapAfterSentence CJK clause pause', () => {
  afterEach(() => {
    delete window.__READEST_VOICE_APP_LOCAL;
  });

  it('uses a shorter breath gap after mid-sentence CJK clause punctuation only in Voice builds', () => {
    delete window.__READEST_VOICE_APP_LOCAL;
    expect(gapAfterSentence(0.15, '微风拂过松林，')).toBe(0.15);

    window.__READEST_VOICE_APP_LOCAL = true;
    expect(gapAfterSentence(0.15, '微风拂过松林，')).toBe(0.05);
    expect(gapAfterSentence(0.15, '话音未落；')).toBe(0.05);
    expect(gapAfterSentence(0.15, '她轻声说：')).toBe(0.05);
    expect(gapAfterSentence(0.15, '“先别动，”')).toBe(0.05);
    expect(gapAfterSentence(0.15, '普通句号结尾。')).toBe(0.15);
    expect(gapAfterSentence(0.15, '惊叹号结尾！')).toBe(0.3);
  });
});

describe('BufferedTTSClient.getChunkProgress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns null when idle and exposes getChunkProgress method', () => {
    const provider: SpeechProvider = {
      id: 'test-provider',
      label: 'Test',
      init: vi.fn(async () => true),
      getAllVoices: vi.fn(async () => []),
      synthesize: vi.fn(),
    };
    const client = new BufferedTTSClient(provider);
    expect(typeof client.getChunkProgress).toBe('function');
    expect(client.getChunkProgress()).toBeNull();
  });
});
