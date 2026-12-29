import { describe, expect, it } from 'vitest';
import {
  buildQuickReadClauses,
  cleanProseSegment,
  escapeXmlText,
  relocateQuickReadClause,
  splitIntoClauses,
} from '@/services/tts/quickRead/textCleaner';

describe('QuickRead textCleaner', () => {
  it('strips Markdown artifacts while preserving inline code and link labels', () => {
    const raw =
      '### 总结\n- **核心结论**：请先运行 `pnpm install` 并查看 [架构文档](https://example.com/a/b/c?x=1) 里的 /Users/demo/Documents/Agents/Readest-Voice/docs/ARCHITECTURE.md。';
    const cleaned = cleanProseSegment(raw);
    expect(cleaned).not.toContain('###');
    expect(cleaned).not.toContain('**');
    expect(cleaned).not.toContain('https://example.com');
    expect(cleaned).not.toContain('/Users/demo');
    expect(cleaned).toContain('总结');
    expect(cleaned).toContain('核心结论');
    expect(cleaned).toContain('pnpm install');
    expect(cleaned).toContain('架构文档');
    expect(cleaned).toContain('ARCHITECTURE.md');
  });

  it('replaces fenced code blocks when skipCodeBlocks=true but reads them when explicitly selected', () => {
    const text = '先看说明。\n```ts\nconst x = 1;\nconsole.log(x);\n```\n再看结论。';
    const skipped = buildQuickReadClauses({ text, skipCodeBlocks: true });
    expect(skipped.map((c) => c.text)).toEqual(['先看说明。', '这里有一段代码。', '再看结论。']);
    expect(skipped[1]?.isCodePlaceholder).toBe(true);

    const readAll = buildQuickReadClauses({ text, skipCodeBlocks: false });
    expect(readAll.some((c) => c.text.includes('const x = 1;'))).toBe(true);

    const explicitCodeOnly = buildQuickReadClauses({
      text: 'const a = 1;\nconst b = 2;\nconst c = 3;',
      blocks: [
        { kind: 'code_block', text: 'const a = 1;\nconst b = 2;\nconst c = 3;', isCodeBlock: true },
      ],
      skipCodeBlocks: true,
      explicitSelection: true,
    });
    expect(explicitCodeOnly.some((c) => c.text.includes('const a = 1;'))).toBe(true);
    expect(explicitCodeOnly.every((c) => !c.isCodePlaceholder)).toBe(true);
  });

  it('collapses consecutive code blocks into a single placeholder', () => {
    const clauses = buildQuickReadClauses({
      text: '',
      blocks: [
        { kind: 'code_block', text: 'a = 1\nb = 2\nc = 3', isCodeBlock: true },
        { kind: 'code_block', text: 'd = 4\ne = 5\nf = 6', isCodeBlock: true },
        { kind: 'paragraph', text: '完成。', isCodeBlock: false },
      ],
      skipCodeBlocks: true,
    });
    expect(clauses.map((c) => c.text)).toEqual(['这里有一段代码。', '完成。']);
  });

  it('splits long CJK sentences safely without breaking surrogate pairs/emoji', () => {
    const sentence =
      '这是一段非常非常长的中文回复😀，用于验证我们在没有开启大窗口的情况下，也能够按自然标点符号安全拆分长句，并且不会把表情符号拆成乱码。';
    const clauses = splitIntoClauses(sentence, 25);
    expect(clauses.length).toBeGreaterThanOrEqual(3);
    for (const c of clauses) {
      // No lone surrogate halves
      expect(c).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
    expect(clauses.join('')).toBe(sentence);
  });

  it('escapes XML special characters safely for SSML consumers', () => {
    expect(escapeXmlText('<script>"a" & \'b\'</script>')).toBe(
      '&lt;script&gt;&quot;a&quot; &amp; &apos;b&apos;&lt;/script&gt;',
    );
  });
});

describe('Quick Read UTF-16 clause provenance', () => {
  it('keeps exact source slices through Markdown, combining marks, emoji and CRLF', () => {
    const text = '### **😀e\u0301** [相同](https://example.test)\r\n相同。';
    const clauses = buildQuickReadClauses({
      text,
      skipCodeBlocks: true,
      blocks: [
        {
          kind: 'paragraph',
          blockId: 'original',
          text,
          startUtf16: 27,
          endUtf16: 27 + text.length,
        },
      ],
    });
    expect(clauses.map((clause) => clause.text)).toEqual(['😀e\u0301 相同', '相同。']);
    const originals = clauses.map((clause) =>
      clause.sourceSpans.map(({ startUtf16, endUtf16 }) =>
        text.slice(startUtf16! - 27, endUtf16! - 27),
      ),
    );
    expect(originals).toEqual([['😀e\u0301', ' ', '相同'], ['相同。']]);
    expect(clauses[0]?.sourceSpans[0]).toEqual({
      blockId: 'original',
      startUtf16: 33,
      endUtf16: 37,
    });
  });

  it('retains more than one block in a clause and leaves unknown offsets null', () => {
    const blocks = [
      { kind: 'paragraph' as const, blockId: 'a', text: '前半句', startUtf16: 12, endUtf16: 15 },
      { kind: 'inline_code' as const, blockId: 'b', text: '接上。', startUtf16: 7, endUtf16: 10 },
      {
        kind: 'paragraph' as const,
        blockId: 'c',
        text: '未知范围。',
        startUtf16: null,
        endUtf16: null,
      },
    ];
    const clauses = buildQuickReadClauses({ text: '', blocks, skipCodeBlocks: false });
    expect(clauses[0]?.sourceSpans).toEqual([
      { blockId: 'a', startUtf16: 12, endUtf16: 15 },
      { blockId: 'b', startUtf16: 7, endUtf16: 10 },
    ]);
    expect(clauses[1]?.sourceSpans).toEqual([{ blockId: 'c', startUtf16: null, endUtf16: null }]);
  });

  it('retains leaf IDs and offsets for text assembled from multiple AX elements', () => {
    const text = '😀  e\u0301。';
    const clauses = buildQuickReadClauses({
      text,
      skipCodeBlocks: true,
      blocks: [
        {
          kind: 'paragraph',
          blockId: 'group',
          text,
          startUtf16: null,
          endUtf16: null,
          sourceSpans: [
            { blockId: 'left', blockOffsetUtf16: 0, startUtf16: 2, endUtf16: 5 },
            { blockId: 'right', blockOffsetUtf16: 3, startUtf16: 0, endUtf16: 4 },
          ],
        },
      ],
    });
    expect(clauses[0]).toMatchObject({
      text: '😀 e\u0301。',
      anchor: { blockId: 'group', offsetUtf16: 0 },
      sourceSpans: [
        { blockId: 'left', startUtf16: 2, endUtf16: 5 },
        { blockId: 'right', startUtf16: 0, endUtf16: 4 },
      ],
    });
  });

  it('uses block identity when identical clauses move across the code placeholder', () => {
    const blocks = [
      { kind: 'paragraph' as const, blockId: 'first', text: '相同。', startUtf16: 0, endUtf16: 3 },
      {
        kind: 'code_block' as const,
        blockId: 'code',
        text: '甲；乙；',
        startUtf16: 0,
        endUtf16: 4,
      },
      { kind: 'paragraph' as const, blockId: 'second', text: '相同。', startUtf16: 0, endUtf16: 3 },
    ];
    const before = buildQuickReadClauses({ text: '', blocks, skipCodeBlocks: true });
    const after = buildQuickReadClauses({ text: '', blocks, skipCodeBlocks: false });
    expect(before[1]?.sourceSpans).toEqual([]);
    expect(relocateQuickReadClause(before[2], after)).toBe(3);
    expect(after[3]?.sourceSpans[0]?.blockId).toBe('second');
    expect(relocateQuickReadClause(after[3], before)).toBe(2);
  });
});
