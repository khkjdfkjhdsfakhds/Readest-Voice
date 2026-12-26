// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

import { TxtToEpubConverter } from '@/utils/txt';

const LARGE_TXT_THRESHOLD_BYTES = 8 * 1024 * 1024;

// Independently verified GB18030 4-byte byte sequences (WHATWG Encoding Standard §10.2)
const GB18030_U20000 = new Uint8Array([0x95, 0x32, 0x82, 0x36]); // 𠀀 (U+20000)
const GB18030_U20BB7 = new Uint8Array([0x95, 0x34, 0xb2, 0x35]); // 𠮷 (U+20BB7)
const GB18030_U2A6A5 = new Uint8Array([0x98, 0x35, 0xee, 0x37]); // 𪚥 (U+2A6A5)

let gb18030ReverseMap: Map<string, Uint8Array> | undefined;

function getGb18030ReverseMap(): Map<string, Uint8Array> {
  if (gb18030ReverseMap) return gb18030ReverseMap;
  const dec = new TextDecoder('gb18030', { fatal: true });
  const map = new Map<string, Uint8Array>();
  for (let b1 = 0x81; b1 <= 0xfe; b1++) {
    for (let b2 = 0x40; b2 <= 0xfe; b2++) {
      if (b2 === 0x7f) continue;
      const pair = new Uint8Array([b1, b2]);
      const ch = dec.decode(pair);
      if (!map.has(ch)) map.set(ch, pair);
    }
  }
  gb18030ReverseMap = map;
  return map;
}

function encodeGb18030(text: string): Uint8Array<ArrayBuffer> {
  const map = getGb18030ReverseMap();
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x7f) {
      out.push(cp);
      continue;
    }
    const pair = map.get(ch);
    if (pair) {
      out.push(pair[0]!, pair[1]!);
      continue;
    }
    if (cp >= 0x10000 && cp <= 0x10ffff) {
      let ptr = 189000 + (cp - 0x10000);
      const b4 = 0x30 + (ptr % 10);
      ptr = Math.floor(ptr / 10);
      const b3 = 0x81 + (ptr % 126);
      ptr = Math.floor(ptr / 126);
      const b2 = 0x30 + (ptr % 10);
      ptr = Math.floor(ptr / 10);
      const b1 = 0x81 + ptr;
      out.push(b1, b2, b3, b4);
      continue;
    }
    throw new Error(`Unsupported test character for GB18030 encoder: U+${cp.toString(16)}`);
  }
  return new Uint8Array(out);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

interface ExtractedEpub {
  tocNcx: string;
  opf: string;
  chapters: string[];
}

async function readEpub(epubFile: File): Promise<ExtractedEpub> {
  const { ZipReader, BlobReader, TextWriter } = await import('@zip.js/zip.js');
  const reader = new ZipReader(new BlobReader(epubFile));
  try {
    const entries = await reader.getEntries();
    const readEntry = async (filename: string): Promise<string> => {
      const entry = entries.find((item) => item.filename === filename) as
        | { getData?: (writer: unknown) => Promise<string> }
        | undefined;
      if (!entry?.getData) {
        throw new Error(`Missing EPUB entry: ${filename}`);
      }
      return await entry.getData(new TextWriter());
    };

    const chapterEntries = entries
      .filter((item) => /^OEBPS\/chapter\d+\.xhtml$/.test(item.filename))
      .sort((a, b) => {
        const numA = Number(a.filename.match(/chapter(\d+)\.xhtml$/)?.[1] ?? 0);
        const numB = Number(b.filename.match(/chapter(\d+)\.xhtml$/)?.[1] ?? 0);
        return numA - numB;
      });

    const chapters: string[] = [];
    for (const entry of chapterEntries) {
      chapters.push(await readEntry(entry.filename));
    }

    return {
      tocNcx: await readEntry('toc.ncx'),
      opf: await readEntry('content.opf'),
      chapters,
    };
  } finally {
    await reader.close();
  }
}

/**
 * Create a File-like object that forces the `> 8 MiB` streaming path while
 * feeding exact byte chunks through `stream()` and verifying `arrayBuffer()`
 * is never invoked.
 */
function createChunkedLargeFile(
  chunks: Uint8Array[],
  name: string,
  reportedSize = LARGE_TXT_THRESHOLD_BYTES + 1,
): { file: File; wasArrayBufferCalled: () => boolean } {
  const totalLen = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const full = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    full.set(c, offset);
    offset += c.byteLength;
  }
  const backingBlob = new Blob([full]);
  let arrayBufferCalled = false;

  const file = {
    name,
    size: reportedSize,
    type: 'text/plain',
    slice: (start?: number, end?: number) => backingBlob.slice(start, end),
    stream: () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      }),
    arrayBuffer: async () => {
      arrayBufferCalled = true;
      throw new Error('Streaming (> 8 MiB) path must not call file.arrayBuffer()');
    },
  } as unknown as File;

  return { file, wasArrayBufferCalled: () => arrayBufferCalled };
}

describe('Legacy Chinese TXT line ending normalization (<= 8 MiB and > 8 MiB)', () => {
  it('normalizes bare CR, CRLF, and trailing bare CR before author, chapter, and paragraph splitting on <= 8 MiB files', async () => {
    const content =
      [
        '作者：清风',
        '第一章 初雪',
        '窗外大雪纷飞。',
        '屋里炉火正旺。',
        '第二章 远行',
        '黎明时分，他背起行囊。',
        '前路漫漫，未知尚多。',
      ].join('\r') + '\r';

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([content], '《雪夜行》.txt', { type: 'text/plain' }),
    });

    expect(result.bookTitle).toBe('雪夜行');
    expect(result.language).toBe('zh');
    expect(result.chapterCount).toBe(3);

    const epub = await readEpub(result.file);
    expect(epub.opf).toContain('<dc:creator>清风</dc:creator>');
    expect(epub.tocNcx).toContain('第一章 初雪');
    expect(epub.tocNcx).toContain('第二章 远行');
    expect(epub.chapters[1]).toContain(
      '<h2>第一章 初雪</h2><p>窗外大雪纷飞。</p><p>屋里炉火正旺。</p>',
    );
    expect(epub.chapters[2]).toContain(
      '<h2>第二章 远行</h2><p>黎明时分，他背起行囊。</p><p>前路漫漫，未知尚多。</p>',
    );
    expect(epub.chapters.every((ch) => !ch.includes('\r'))).toBe(true);
  });

  it('normalizes bare CR, cross-chunk CRLF, and trailing bare CR without doubling newlines on > 8 MiB streaming files', async () => {
    const encoder = new TextEncoder();
    // Place 4 CRLFs across chunk boundaries — if cross-chunk `\r` + `\n` were
    // mistakenly normalized into `\n\n` (2 LFs per CRLF), 4 CRLFs would become
    // 8 LFs and falsely trigger a segment break before the next paragraph.
    const chunks = [
      encoder.encode('作者：清风\r第一章 初雪\r第一段。\r\n\r\n\r\n\r'),
      encoder.encode('\n同一章的第二段。\r'),
      encoder.encode('第二章 远行\r\n第三段。\r第四段。\r'),
    ];
    const { file, wasArrayBufferCalled } = createChunkedLargeFile(chunks, '《雪夜行》.txt');

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({ file });

    expect(wasArrayBufferCalled()).toBe(false);
    expect(result.language).toBe('zh');
    expect(result.chapterCount).toBe(3);

    const epub = await readEpub(result.file);
    expect(epub.opf).toContain('<dc:creator>清风</dc:creator>');
    expect(epub.tocNcx).toContain('第一章 初雪');
    expect(epub.tocNcx).toContain('第二章 远行');
    expect(epub.chapters[1]).toContain(
      '<h2>第一章 初雪</h2><p>第一段。</p><p>同一章的第二段。</p>',
    );
    expect(epub.chapters[2]).toContain('<h2>第二章 远行</h2><p>第三段。</p><p>第四段。</p>');
    expect(epub.chapters.every((ch) => !ch.includes('\r'))).toBe(true);
  });

  it('handles 8 bare CR segment dividers and trailing bare CR after dash divider on > 8 MiB streaming files', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      encoder.encode('第一章 开始\r正文甲。' + '\r'.repeat(7)),
      encoder.encode('\r第二章 继续\r正文乙。\r' + '-'.repeat(12) + '\r'),
    ];
    const { file } = createChunkedLargeFile(chunks, 'cr-dividers.txt');

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({ file });

    expect(result.chapterCount).toBe(2);
    const epub = await readEpub(result.file);
    expect(epub.tocNcx).toContain('第一章 开始');
    expect(epub.tocNcx).toContain('第二章 继续');
    expect(epub.chapters[0]).toContain('<h2>第一章 开始</h2><p>正文甲。</p>');
    expect(epub.chapters[1]).toContain('<h2>第二章 继续</h2><p>正文乙。</p>');
    expect(epub.chapters[1]).not.toContain('------------');
  });
});

describe('Legacy GB18030 decoding, 4-byte characters, and stray corrupted-byte recovery', () => {
  it('decodes GB18030 4-byte characters and recovers stray 0xff bytes without U+FFFD on <= 8 MiB files', async () => {
    const bytes = concatBytes(
      encodeGb18030('作者：墨羽\r第一章 秘境初开\r石碑上刻着古老异字'),
      GB18030_U20000,
      new Uint8Array([0xff]),
      encodeGb18030('与'),
      GB18030_U20BB7,
      encodeGb18030('，众人惊叹不已。\r少年走近细看，发现'),
      new Uint8Array([0xff]),
      encodeGb18030('石壁竟微微发光。\r第二章 群龙无首\r古籍记载'),
      GB18030_U2A6A5,
      encodeGb18030('为四龙之象'),
      new Uint8Array([0xff]),
      encodeGb18030('，唯有有缘人可解。\r'),
    );

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([bytes], '《古卷残篇》.txt', { type: 'text/plain' }),
    });

    expect(result.bookTitle).toBe('古卷残篇');
    expect(result.language).toBe('zh');
    expect(result.chapterCount).toBe(3);
    expect(result.corruptedByteCount).toBe(3);

    const epub = await readEpub(result.file);
    expect(epub.opf).toContain('<dc:creator>墨羽</dc:creator>');
    expect(epub.chapters[1]).toContain(
      '<h2>第一章 秘境初开</h2><p>石碑上刻着古老异字𠀀与𠮷，众人惊叹不已。</p><p>少年走近细看，发现石壁竟微微发光。</p>',
    );
    expect(epub.chapters[2]).toContain(
      '<h2>第二章 群龙无首</h2><p>古籍记载𪚥为四龙之象，唯有有缘人可解。</p>',
    );
    expect(epub.chapters.every((ch) => !ch.includes('\ufffd'))).toBe(true);
  });

  it('decodes GB18030 4-byte characters split across stream chunks and counts stray 0xff accurately on > 8 MiB files', async () => {
    // Split 4-byte GB18030 chars across every possible boundary: 1+3, 2+2, and 3+1,
    // and place stray 0xff at chunk end, chunk start, and mid-chunk.
    const chunks = [
      concatBytes(
        encodeGb18030('第一章 秘境初开\r首段包含'),
        GB18030_U20000.subarray(0, 1), // 1 + 3 split
      ),
      concatBytes(
        GB18030_U20000.subarray(1),
        new Uint8Array([0xff]), // stray 0xff at chunk end
      ),
      concatBytes(
        new Uint8Array([0xff]), // stray 0xff at chunk start
        encodeGb18030('以及'),
        GB18030_U20BB7.subarray(0, 2), // 2 + 2 split
      ),
      concatBytes(
        GB18030_U20BB7.subarray(2),
        encodeGb18030('。\r第二章 群龙无首\r次段包含'),
        GB18030_U2A6A5.subarray(0, 3), // 3 + 1 split
      ),
      concatBytes(
        GB18030_U2A6A5.subarray(3),
        encodeGb18030('与正文'),
        new Uint8Array([0xff]), // mid-chunk stray 0xff
        encodeGb18030('终章余韵。\r'),
      ),
    ];

    const { file, wasArrayBufferCalled } = createChunkedLargeFile(chunks, '《古卷》.txt');
    const converter = new TxtToEpubConverter();
    const result = await converter.convert({ file });

    expect(wasArrayBufferCalled()).toBe(false);
    expect(result.chapterCount).toBe(2);
    expect(result.corruptedByteCount).toBe(3);

    const epub = await readEpub(result.file);
    expect(epub.chapters[0]).toContain('<h2>第一章 秘境初开</h2><p>首段包含𠀀以及𠮷。</p>');
    expect(epub.chapters[1]).toContain('<h2>第二章 群龙无首</h2><p>次段包含𪚥与正文终章余韵。</p>');
    expect(epub.chapters.every((ch) => !ch.includes('\ufffd'))).toBe(true);
  });

  it('does not duplicate corruptedByteCount when > 8 MiB streaming triggers multi-pass 8 -> 7 -> 6 fallback', async () => {
    // Only 6 blank lines between two heading-less paragraphs so:
    // - extract(8) returns 1 chapter
    // - probe(7) returns 1 chapter
    // - extract(6) re-streams the full file and splits into 2 chapters
    // Plus readHeaderTextFromFile also reads the first 128 KiB!
    // Corrupted byte count must still be EXACTLY 2 (not 4, 6, or 8).
    const fullBytes = concatBytes(
      encodeGb18030('这是第一段正文内容，用来测试多趟流式扫描的计数准确性。'),
      new Uint8Array([0xff]),
      encodeGb18030('同一段继续叙述故事细节。'),
      encodeGb18030('\r'.repeat(6)),
      encodeGb18030('这是第二段正文内容，紧随六行空白分隔之后。'),
      new Uint8Array([0xff]),
      encodeGb18030('全文到此结束。'),
    );

    const { file, wasArrayBufferCalled } = createChunkedLargeFile(
      [fullBytes.subarray(0, 40), fullBytes.subarray(40)],
      'multi-pass.txt',
    );
    const converter = new TxtToEpubConverter();
    const result = await converter.convert({ file });

    expect(wasArrayBufferCalled()).toBe(false);
    expect(result.chapterCount).toBe(2);
    expect(result.corruptedByteCount).toBe(2);

    const epub = await readEpub(result.file);
    expect(epub.chapters.every((ch) => !ch.includes('\ufffd'))).toBe(true);
    expect(epub.chapters[0]).toContain(
      '这是第一段正文内容，用来测试多趟流式扫描的计数准确性。同一段继续叙述故事细节。',
    );
    expect(epub.chapters[1]).toContain('这是第二段正文内容，紧随六行空白分隔之后。全文到此结束。');
  });

  it('detects GB18030 accurately even when a long ASCII preamble precedes Chinese chapters', async () => {
    // > 1024 bytes of pure ASCII URL preamble (where old 1024-byte sampling saw 0% high bytes)
    const asciiPreamble = Array.from(
      { length: 40 },
      (_, i) => `https://example.com/archive/0000${i + 1}.html\r\n`,
    ).join('');
    const bytes = concatBytes(
      encodeGb18030(asciiPreamble),
      encodeGb18030(
        '第一章 序幕\r这是跟在长英文网址后面的中文正文内容，不能误判为UTF-8或Shift-JIS。\r',
      ),
      new Uint8Array([0xff]),
      encodeGb18030('第二章 正篇\r主角走进了古老的书院，翻开尘封已久的典籍，细细研读其中奥义。\r'),
    );

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([bytes], '《长序》.txt', { type: 'text/plain' }),
    });

    expect(result.language).toBe('zh');
    expect(result.chapterCount).toBe(3);
    expect(result.corruptedByteCount).toBe(1);

    const epub = await readEpub(result.file);
    expect(epub.tocNcx).toContain('第一章 序幕');
    expect(epub.tocNcx).toContain('第二章 正篇');
    expect(epub.chapters[1]).toContain('这是跟在长英文网址后面的中文正文内容');
    expect(epub.chapters.every((ch) => !ch.includes('\ufffd'))).toBe(true);
  });

  it('recovers stray orphan GB18030 lead bytes without swallowing following line breaks', async () => {
    // 0x81 right before \r is an invalid/orphan GB18030 lead byte; skipping only
    // 0x81 preserves the \r so chapter splitting stays intact.
    const bytes = concatBytes(
      encodeGb18030('第一章 破晓\r清晨薄雾弥漫山谷。'),
      new Uint8Array([0x81]),
      encodeGb18030('\r第二章 启程\r众人整装待发，踏入林间小道。\r'),
    );

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([bytes], '《山谷》.txt', { type: 'text/plain' }),
    });

    expect(result.chapterCount).toBe(2);
    expect(result.corruptedByteCount).toBe(1);
    const epub = await readEpub(result.file);
    expect(epub.chapters[0]).toContain('<h2>第一章 破晓</h2><p>清晨薄雾弥漫山谷。</p>');
    expect(epub.chapters[1]).toContain('<h2>第二章 启程</h2><p>众人整装待发，踏入林间小道。</p>');
    expect(epub.chapters.every((ch) => !ch.includes('\ufffd'))).toBe(true);
  });
});

describe('Native UTF-8 U+FFFD preservation and strict rejection of undecodable/wrong-encoding inputs', () => {
  it('preserves literal valid native UTF-8 U+FFFD untouched on <= 8 MiB files (with and without BOM)', async () => {
    const content =
      '第一章 字符测试\r\n这里保留原生的替换符：\ufffd，绝不能被错误清除。\r\n第二章 尾声\r\n结尾也有一个\ufffd。';

    for (const withBom of [false, true]) {
      const encoded = new TextEncoder().encode(content);
      const bytes = withBom ? concatBytes(new Uint8Array([0xef, 0xbb, 0xbf]), encoded) : encoded;

      const converter = new TxtToEpubConverter();
      const result = await converter.convert({
        file: new File([bytes], 'utf8-fffd.txt', { type: 'text/plain' }),
      });

      expect(result.chapterCount).toBe(2);
      expect(result.corruptedByteCount).toBe(0);
      const epub = await readEpub(result.file);
      expect(epub.chapters[0]).toContain('这里保留原生的替换符：\ufffd，绝不能被错误清除。');
      expect(epub.chapters[1]).toContain('结尾也有一个\ufffd。');
    }
  });

  it('preserves literal valid native UTF-8 U+FFFD split across chunks on > 8 MiB streaming files', async () => {
    const encoder = new TextEncoder();
    const part1 = encoder.encode('第一章 流式测试\r正文前半段');
    const fffdUtf8 = new Uint8Array([0xef, 0xbf, 0xbd]); // valid UTF-8 for U+FFFD
    const part2 = encoder.encode('正文后半段。\r第二章 结束\r尾声。');

    const chunks = [
      concatBytes(part1, fffdUtf8.subarray(0, 1)),
      concatBytes(fffdUtf8.subarray(1), part2),
    ];
    const { file, wasArrayBufferCalled } = createChunkedLargeFile(chunks, 'utf8-stream-fffd.txt');

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({ file });

    expect(wasArrayBufferCalled()).toBe(false);
    expect(result.chapterCount).toBe(2);
    expect(result.corruptedByteCount).toBe(0);

    const epub = await readEpub(result.file);
    expect(epub.chapters[0]).toContain('正文前半段\ufffd正文后半段。');
  });

  it('preserves valid 4-byte GB18030 literal U+FFFD (0x84 0x31 0xA4 0x37) with corruptedByteCount = 0', async () => {
    const gb18030Fffd = new Uint8Array([0x84, 0x31, 0xa4, 0x37]);
    const bytes = concatBytes(
      encodeGb18030('第一章 测试\r字面替换符'),
      gb18030Fffd,
      encodeGb18030('应当保留。\r第二章 结束\r正常中文内容。\r'),
    );

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([bytes], 'gb18030-fffd.txt', { type: 'text/plain' }),
    });

    expect(result.chapterCount).toBe(2);
    expect(result.corruptedByteCount).toBe(0);
    const epub = await readEpub(result.file);
    expect(epub.chapters[0]).toContain('字面替换符\ufffd应当保留。');
  });

  it('still converts valid Shift-JIS Japanese files without regression', async () => {
    // 第一章 旅立ち\n吾輩は猫である。名前はまだ無い。\n第二章 出会い\nそうして物語は始まった。
    const sjisDec = new TextDecoder('shift-jis', { fatal: true });
    const map = new Map<string, Uint8Array>();
    for (let b1 = 0x81; b1 <= 0xfc; b1++) {
      if (b1 >= 0xa0 && b1 <= 0xdf) continue;
      for (let b2 = 0x40; b2 <= 0xfc; b2++) {
        if (b2 === 0x7f) continue;
        try {
          const pair = new Uint8Array([b1, b2]);
          const ch = sjisDec.decode(pair);
          if (!map.has(ch)) map.set(ch, pair);
        } catch {
          // unmapped pair
        }
      }
    }
    const text =
      '第一章 旅立ち\r\n吾輩は猫である。名前はまだ無い。\r\n第二章 出会い\r\nそうして物語は始まった。\r\n';
    const out: number[] = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (cp <= 0x7f) out.push(cp);
      else out.push(...map.get(ch)!);
    }

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([new Uint8Array(out)], 'sjis-novel.txt', { type: 'text/plain' }),
    });

    expect(result.language).toBe('ja');
    expect(result.chapterCount).toBe(2);
    expect(result.corruptedByteCount).toBe(0);
    const epub = await readEpub(result.file);
    expect(epub.chapters[0]).toContain('吾輩は猫である。名前はまだ無い。');
  });

  it('rejects all-0xff undecodable files on both <= 8 MiB and > 8 MiB paths', async () => {
    const converter = new TxtToEpubConverter();
    const smallAllFF = new Uint8Array(512).fill(0xff);
    await expect(
      converter.convert({ file: new File([smallAllFF], 'corrupt.txt') }),
    ).rejects.toThrow();

    const { file: largeAllFF } = createChunkedLargeFile([smallAllFF], 'large-corrupt.txt');
    await expect(converter.convert({ file: largeAllFF })).rejects.toThrow();
  });

  it('rejects binary data and BOM-less UTF-16LE files instead of masking them as text', async () => {
    const converter = new TxtToEpubConverter();

    // Pseudo-random binary file
    const binary = new Uint8Array(2048);
    let seed = 42;
    for (let i = 0; i < binary.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      binary[i] = (seed >>> 16) & 0xff;
    }
    await expect(converter.convert({ file: new File([binary], 'binary.txt') })).rejects.toThrow();

    // BOM-less UTF-16LE English (50% NUL bytes)
    const en = 'Chapter 1\nIt was a bright cold day in April.\n';
    const utf16le = new Uint8Array(en.length * 2);
    for (let i = 0; i < en.length; i++) {
      utf16le[i * 2] = en.charCodeAt(i) & 0xff;
      utf16le[i * 2 + 1] = en.charCodeAt(i) >> 8;
    }
    await expect(
      converter.convert({ file: new File([utf16le], 'utf16-no-bom.txt') }),
    ).rejects.toThrow();
  });

  it('rejects UTF-8 BOM followed by invalid UTF-8 bytes and corrupted UTF-8 prose', async () => {
    const converter = new TxtToEpubConverter();

    const bomBad = concatBytes(
      new Uint8Array([0xef, 0xbb, 0xbf]),
      new TextEncoder().encode('第一章 开始\n'),
      new Uint8Array([0xff, 0xfe, 0x80]),
    );
    await expect(converter.convert({ file: new File([bomBad], 'bom-bad.txt') })).rejects.toThrow();

    // Corrupted UTF-8 Chinese (valid UTF-8 prose with invalid 0xff byte) must NOT
    // be silently misclassified as GB18030 mojibake.
    const utf8Zh = new TextEncoder().encode(
      '第一章 天地初开\n这是第一章的内容，故事从这里开始。\n第二章 风起云涌\n少年踏上了漫长的旅途。',
    );
    const corruptedUtf8 = concatBytes(
      utf8Zh.subarray(0, 15),
      new Uint8Array([0xff]),
      utf8Zh.subarray(15),
    );
    await expect(
      converter.convert({ file: new File([corruptedUtf8], 'corrupted-utf8.txt') }),
    ).rejects.toThrow();
  });

  it('rejects heavily corrupted GB18030 and clean-head/corrupted-tail files', async () => {
    const converter = new TxtToEpubConverter();

    // Heavily corrupted GB18030 (> 25% stray 0xff bytes)
    const base = encodeGb18030(
      '第一章 开始\r这是第一章正文内容。\r第二章 继续\r这是第二章正文内容。\r',
    );
    const heavyParts: Uint8Array[] = [];
    for (let i = 0; i < base.length; i += 4) {
      heavyParts.push(base.subarray(i, Math.min(i + 4, base.length)));
      heavyParts.push(new Uint8Array([0xff, 0xff]));
    }
    await expect(
      converter.convert({ file: new File([concatBytes(...heavyParts)], 'heavy-corrupt.txt') }),
    ).rejects.toThrow();

    // Clean GB18030 head (> 64 KiB) followed by a huge corrupted 0xff tail
    const validLine = encodeGb18030('第一章 正常正文内容测试编码检测与全文件校验。\r');
    const headCopies = Math.ceil((70 * 1024) / validLine.length);
    const cleanHead = new Uint8Array(headCopies * validLine.length);
    for (let i = 0; i < headCopies; i++) cleanHead.set(validLine, i * validLine.length);
    const corruptTail = new Uint8Array(30 * 1024).fill(0xff);
    await expect(
      converter.convert({
        file: new File([concatBytes(cleanHead, corruptTail)], 'corrupt-tail.txt'),
      }),
    ).rejects.toThrow();
  });

  it('rejects wrong encodings (Windows-1252, Big5, and pure ASCII with stray 0xff)', async () => {
    const converter = new TxtToEpubConverter();

    // Windows-1252 French
    const win1252 = new Uint8Array([
      ...new TextEncoder().encode("Chapitre 1\nL'"),
      0xe9,
      ...new TextEncoder().encode('t'),
      0xe9,
      ...new TextEncoder().encode(' '),
      0xe9,
      ...new TextEncoder().encode('tait tr'),
      0xe8,
      ...new TextEncoder().encode('s chaud '),
      0xe0,
      ...new TextEncoder().encode(' Paris, o'),
      0xf9,
      ...new TextEncoder().encode(' les caf'),
      0xe9,
      ...new TextEncoder().encode('s '),
      0xe9,
      ...new TextEncoder().encode('taient pleins.\n'),
    ]);
    await expect(
      converter.convert({ file: new File([win1252], 'french-win1252.txt') }),
    ).rejects.toThrow();

    // Big5 Traditional Chinese (wrong encoding — must not decode as GB18030 mojibake)
    const big5Dec = new TextDecoder('big5');
    const big5Map = new Map<string, Uint8Array>();
    for (let b1 = 0x81; b1 <= 0xfe; b1++) {
      for (let b2 = 0x40; b2 <= 0xfe; b2++) {
        if (b2 >= 0x7f && b2 <= 0xa0) continue;
        const pair = new Uint8Array([b1, b2]);
        const ch = big5Dec.decode(pair);
        if (ch !== '\ufffd' && !big5Map.has(ch)) big5Map.set(ch, pair);
      }
    }
    const tradText =
      '第一章 開始\n這是繁體中文的傳統小說內容，請測試編碼識別與轉換效果。\n第二章 繼續\n故事仍在緩緩展開。';
    const big5Out: number[] = [];
    for (const ch of tradText) {
      const cp = ch.codePointAt(0)!;
      if (cp <= 0x7f) big5Out.push(cp);
      else big5Out.push(...big5Map.get(ch)!);
    }
    await expect(
      converter.convert({ file: new File([new Uint8Array(big5Out)], 'big5.txt') }),
    ).rejects.toThrow();

    // Pure ASCII with stray 0xff bytes (no valid Chinese/GB18030 at all)
    const asciiWithFF = concatBytes(
      new TextEncoder().encode('Chapter 1\nHello world '),
      new Uint8Array([0xff]),
      new TextEncoder().encode(' trailing text.\n'),
    );
    await expect(
      converter.convert({ file: new File([asciiWithFF], 'ascii-ff.txt') }),
    ).rejects.toThrow();
  });

  it('detects GB18030 from mid-file sample even when first 64 KiB is ASCII and mid slice starts mid-character', async () => {
    // 65 KiB pure ASCII URL header + 90 KiB continuous GB18030 Chinese (no spaces/newlines
    // inside a long paragraph around the midpoint), shifted so the 8 KiB mid-file slice
    // starts on byte 2 of a 2-byte GB18030 character.
    const urlLine = 'https://example.com/archive/00001.html\r\n';
    const headerAscii = urlLine.repeat(Math.ceil((65 * 1024) / urlLine.length));
    // Pick a byte shift so `midStart = Math.floor((totalBytes - 8192) / 2)` lands on
    // byte 2 of a GB18030 character inside `denseChinese`.
    const denseChinese = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳'.repeat(
      1400,
    );
    const bodyPrefix = encodeGb18030('\r第一章 古典开篇\r');
    const denseBytes = encodeGb18030(denseChinese);
    const tailBytes = encodeGb18030('\r第二章 尾声\r故事至此暂告段落。\r');
    let headerBytes = encodeGb18030(headerAscii);
    const tentativeTotal =
      headerBytes.byteLength + bodyPrefix.byteLength + denseBytes.byteLength + tailBytes.byteLength;
    const tentativeMidStart = Math.floor((tentativeTotal - 8192) / 2);
    const denseStart = headerBytes.byteLength + bodyPrefix.byteLength;
    if ((tentativeMidStart - denseStart) % 2 === 0) {
      headerBytes = concatBytes(headerBytes, new Uint8Array([0x20])); // force odd offset into denseBytes
    }
    const bytes = concatBytes(headerBytes, bodyPrefix, denseBytes, tailBytes);

    // Ensure file > 128 KiB and mid slice starts strictly on byte 2 of a 2-byte GB18030 char
    expect(bytes.byteLength).toBeGreaterThan(128 * 1024);
    const actualMidStart = Math.floor((bytes.byteLength - 8192) / 2);
    const actualDenseStart = headerBytes.byteLength + bodyPrefix.byteLength;
    expect(actualMidStart).toBeGreaterThan(actualDenseStart);
    expect((actualMidStart - actualDenseStart) % 2).toBe(1);

    const converter = new TxtToEpubConverter();
    const result = await converter.convert({
      file: new File([bytes], 'mid-aligned-gb18030.txt', { type: 'text/plain' }),
      language: 'zh',
    });

    expect(result.chapterCount).toBe(3);
    expect(result.corruptedByteCount).toBe(0);
    const epub = await readEpub(result.file);
    expect(epub.tocNcx).toContain('第一章 古典开篇');
    expect(epub.tocNcx).toContain('第二章 尾声');
    expect(epub.chapters[1]).toContain('天地玄黄宇宙洪荒');
    expect(epub.chapters.every((ch) => !ch.includes('\ufffd'))).toBe(true);
  });
});

describe('Exact 8 MiB threshold boundary fixtures (8 MiB - 1, 8 MiB, 8 MiB + 1)', () => {
  /**
   * Deterministically build a real GB18030 legacy Chinese novel buffer of exact
   * byte length `targetBytes`, containing:
   * - bare `\r`, `\r\n`, and trailing bare `\r`
   * - 4-byte GB18030 characters (𠀀, 𠮷, 𪚥) across early, middle, and final chapters
   * - exactly 5 stray `0xff` bytes spread across the file
   * - 160 chapters so every chapter stays well below the 100k char match limit
   */
  function buildExactSizeGb18030Novel(targetBytes: number): {
    bytes: Uint8Array<ArrayBuffer>;
    expectedChapters: number;
    expectedCorruptedBytes: number;
  } {
    const chapterCount = 160;
    const fillerSentence = encodeGb18030(
      '山间清风徐来，古道松影婆娑，旅人停步远眺云海翻涌，心中思绪万千。\r',
    );
    const tailChapterPrefix = concatBytes(
      encodeGb18030(`第${chapterCount}章 终章归途\r尾声古字`),
      GB18030_U2A6A5,
      new Uint8Array([0xff]), // stray #5 near EOF
      encodeGb18030('与终章正文'),
    );
    const tailChapterSuffix = encodeGb18030('。\r'); // trailing bare CR at exact EOF

    const out = new Uint8Array(targetBytes);
    let offset = 0;

    const write = (chunk: Uint8Array) => {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    };

    // Chapter 1 with author, 4-byte 𠀀, stray 0xff #1, mixed CRLF and bare CR
    write(
      concatBytes(
        encodeGb18030('第一章 初入江湖\r\n石碑刻有异字'),
        GB18030_U20000,
        new Uint8Array([0xff]), // stray #1
        encodeGb18030('，风声渐起。\r'),
      ),
    );

    const reservedForTail = tailChapterPrefix.byteLength + tailChapterSuffix.byteLength + 128;
    const budgetPerMiddleChapter = Math.floor(
      (targetBytes - offset - reservedForTail) / (chapterCount - 1),
    );

    // Chapters 2..(chapterCount - 1)
    for (let ch = 2; ch < chapterCount; ch++) {
      const chStart = offset;
      const heading = encodeGb18030(`第${ch}章 风云第${ch}折\r`);
      write(heading);

      // Inject stray 0xff #2, #3, #4 and 4-byte 𠮷 across early, mid, and late chapters
      if (ch === 40) {
        write(
          concatBytes(encodeGb18030('途经古镇'), new Uint8Array([0xff]), encodeGb18030('。\r')),
        );
      } else if (ch === 80) {
        write(
          concatBytes(
            encodeGb18030('山洞碑铭'),
            GB18030_U20BB7,
            new Uint8Array([0xff]),
            encodeGb18030('闪耀微光。\r'),
          ),
        );
      } else if (ch === 120) {
        write(
          concatBytes(encodeGb18030('夜半钟声'), new Uint8Array([0xff]), encodeGb18030('回荡。\r')),
        );
      }

      while (offset - chStart + fillerSentence.byteLength <= budgetPerMiddleChapter) {
        write(fillerSentence);
      }
    }

    // Final chapter fills the EXACT remaining byte count down to the single byte
    write(tailChapterPrefix);
    const padBytes = targetBytes - offset - tailChapterSuffix.byteLength;
    if (padBytes < 0) {
      throw new Error(`Exceeded targetBytes ${targetBytes} by ${-padBytes}`);
    }
    // Pad with repeated valid 2-byte Chinese '啊' (0xB0 0xA1) plus at most 1 ASCII '!' for odd byte parity
    const twoBytePad = encodeGb18030('啊');
    let remaining = padBytes;
    while (remaining >= 2) {
      write(twoBytePad);
      remaining -= 2;
    }
    if (remaining === 1) {
      out[offset++] = 0x21; // ASCII '!'
    }
    write(tailChapterSuffix);

    if (offset !== targetBytes) {
      throw new Error(`Expected exact size ${targetBytes}, got ${offset}`);
    }
    return { bytes: out, expectedChapters: chapterCount, expectedCorruptedBytes: 5 };
  }

  it.each([
    ['8 MiB - 1 byte (standard path)', LARGE_TXT_THRESHOLD_BYTES - 1, true],
    ['exact 8 MiB (standard path)', LARGE_TXT_THRESHOLD_BYTES, true],
    ['8 MiB + 1 byte (streaming path)', LARGE_TXT_THRESHOLD_BYTES + 1, false],
  ] as const)(
    'converts %s GB18030 legacy novel identically with bare CR, 4-byte chars, and exact corruptedByteCount',
    async (_, exactSize, expectsArrayBuffer) => {
      const { bytes, expectedChapters, expectedCorruptedBytes } =
        buildExactSizeGb18030Novel(exactSize);
      const file = new File([bytes], '《江湖长卷》.txt', { type: 'text/plain' });
      expect(file.size).toBe(exactSize);

      const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer');
      const converter = new TxtToEpubConverter();
      const result = await converter.convert({ file });

      if (expectsArrayBuffer) {
        expect(arrayBufferSpy).toHaveBeenCalledTimes(1);
      } else {
        expect(arrayBufferSpy).not.toHaveBeenCalled();
      }

      expect(result.bookTitle).toBe('江湖长卷');
      expect(result.language).toBe('zh');
      expect(result.chapterCount).toBe(expectedChapters);
      expect(result.corruptedByteCount).toBe(expectedCorruptedBytes);

      const epub = await readEpub(result.file);
      expect(epub.chapters).toHaveLength(expectedChapters);
      expect(epub.chapters[0]).toContain(
        '<h2>第一章 初入江湖</h2><p>石碑刻有异字𠀀，风声渐起。</p>',
      );
      expect(epub.chapters[79]).toContain('<h2>第80章 风云第80折</h2><p>山洞碑铭𠮷闪耀微光。</p>');
      expect(epub.chapters[expectedChapters - 1]).toContain(
        `<h2>第${expectedChapters}章 终章归途</h2>`,
      );
      expect(epub.chapters[expectedChapters - 1]).toContain('尾声古字𪚥与终章正文');
      expect(epub.chapters.every((ch) => !ch.includes('\ufffd') && !ch.includes('\r'))).toBe(true);
    },
    30_000,
  );

  it.each([
    ['exact 8 MiB (standard path)', LARGE_TXT_THRESHOLD_BYTES, true],
    ['8 MiB + 1 byte (streaming path)', LARGE_TXT_THRESHOLD_BYTES + 1, false],
  ] as const)(
    'preserves literal native UTF-8 U+FFFD untouched at %s with corruptedByteCount = 0',
    async (_, exactSize, expectsArrayBuffer) => {
      const encoder = new TextEncoder();
      const chapterCount = 160;
      const filler = encoder.encode('春风拂过江南水乡，青瓦白墙映入碧波之中。\r');
      const tailPrefix = encoder.encode(`第${chapterCount}章 终章\r保留字面替换符\ufffd结束`);
      const tailSuffix = encoder.encode('。\r');

      const out = new Uint8Array(exactSize);
      let offset = 0;
      const write = (chunk: Uint8Array) => {
        out.set(chunk, offset);
        offset += chunk.byteLength;
      };

      write(encoder.encode('第一章 开篇\r\n开篇保留字面\ufffd符号。\r'));
      const reserved = tailPrefix.byteLength + tailSuffix.byteLength + 128;
      const budget = Math.floor((exactSize - offset - reserved) / (chapterCount - 1));
      for (let ch = 2; ch < chapterCount; ch++) {
        const chStart = offset;
        write(encoder.encode(`第${ch}章 第${ch}节\r`));
        while (offset - chStart + filler.byteLength <= budget) {
          write(filler);
        }
      }

      write(tailPrefix);
      const padBytes = exactSize - offset - tailSuffix.byteLength;
      out.fill(0x21, offset, offset + padBytes); // ASCII '!'
      offset += padBytes;
      write(tailSuffix);
      expect(offset).toBe(exactSize);

      const file = new File([out], 'utf8-boundary.txt', { type: 'text/plain' });
      const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer');
      const converter = new TxtToEpubConverter();
      const result = await converter.convert({ file });

      if (expectsArrayBuffer) {
        expect(arrayBufferSpy).toHaveBeenCalledTimes(1);
      } else {
        expect(arrayBufferSpy).not.toHaveBeenCalled();
      }
      expect(result.chapterCount).toBe(chapterCount);
      expect(result.corruptedByteCount).toBe(0);

      const epub = await readEpub(result.file);
      expect(epub.chapters[0]).toContain('开篇保留字面\ufffd符号。');
      expect(epub.chapters[chapterCount - 1]).toContain('保留字面替换符\ufffd结束');
      expect(epub.chapters.every((ch) => !ch.includes('\r'))).toBe(true);
    },
    30_000,
  );

  it('P2-03 (<= 8 MiB): detects GB18030 and re-decodes cleanly when head 64 KiB and mid 8 KiB samples are pure ASCII', async () => {
    const asciiPreface = 'Preface line for legacy Chinese novel archive.\r\n'.repeat(2000); // ~96 KiB (> 64 KiB head sample)
    const asciiMidDivider = '================================================\r\n'.repeat(1600); // ~80 KiB (covers mid 8 KiB sample)
    const chineseBody = [
      '第一章 久违的中文正文',
      '经过漫长的英文前言与纯ASCII分隔线之后，真正的中文故事终于开始了。',
      '第二章 再续前缘',
      '山河万里，明月照人，绝不出现乱码或导入失败。',
    ].join('\r\n');

    const bytes = concatBytes(
      new TextEncoder().encode(asciiPreface),
      new TextEncoder().encode(asciiMidDivider),
      encodeGb18030(chineseBody),
    );
    expect(bytes.byteLength).toBeLessThan(LARGE_TXT_THRESHOLD_BYTES);

    // Sanity check: both head 64 KiB and mid 8 KiB samples are strictly ASCII!
    const head = bytes.subarray(0, 64 * 1024);
    const midStart = Math.floor((bytes.byteLength - 8192) / 2);
    const mid = bytes.subarray(midStart, midStart + 8192);
    expect(head.every((b) => b < 0x80)).toBe(true);
    expect(mid.every((b) => b < 0x80)).toBe(true);

    const file = new File([bytes], 'ascii-prefix-gb18030.txt', { type: 'text/plain' });
    const result = await new TxtToEpubConverter().convert({ file });
    const epub = await readEpub(result.file);
    const allHtml = epub.chapters.join('\n');

    expect(allHtml).toContain('第一章 久违的中文正文');
    expect(allHtml).toContain('经过漫长的英文前言与纯ASCII分隔线之后，真正的中文故事终于开始了。');
    expect(allHtml).toContain('第二章 再续前缘');
    expect(allHtml).not.toContain('\ufffd');
  });

  it('P2-03 (> 8 MiB streaming): detects GB18030 and re-decodes cleanly when head 64 KiB and mid 8 KiB samples are pure ASCII', async () => {
    // 8.2 MiB of pure ASCII prefix + divider followed by GB18030 Chinese chapters at the tail!
    const asciiLine = new TextEncoder().encode('ASCII catalog entry line 0123456789.\n');
    const gbTail = encodeGb18030(
      '\n\n第一章 流式大文件中文正文\n长篇纯英文目录之后出现中文内容，流式导入应当自动识别为GB18030。\n\n第二章 流式终章\n完整保留汉字无乱码。\n',
    );
    const targetAsciiLen = LARGE_TXT_THRESHOLD_BYTES + 128 * 1024;
    const repeats = Math.ceil(targetAsciiLen / asciiLine.byteLength);
    const totalLen = repeats * asciiLine.byteLength + gbTail.byteLength;
    const bytes = new Uint8Array(totalLen);
    for (let i = 0; i < repeats; i++) {
      bytes.set(asciiLine, i * asciiLine.byteLength);
    }
    bytes.set(gbTail, repeats * asciiLine.byteLength);

    // Confirm both head 64 KiB and mid 8 KiB samples are 100% ASCII.
    expect(bytes.subarray(0, 64 * 1024).every((b) => b < 0x80)).toBe(true);
    const midStart = Math.floor((bytes.byteLength - 8192) / 2);
    expect(bytes.subarray(midStart, midStart + 8192).every((b) => b < 0x80)).toBe(true);

    const file = new File([bytes], 'streaming-ascii-prefix-gb18030.txt', { type: 'text/plain' });
    const arrayBufferSpy = vi.spyOn(file, 'arrayBuffer');
    const result = await new TxtToEpubConverter().convert({ file });
    expect(arrayBufferSpy).not.toHaveBeenCalled();

    const epub = await readEpub(result.file);
    const allHtml = epub.chapters.join('\n');
    expect(allHtml).toContain('第一章 流式大文件中文正文');
    expect(allHtml).toContain('流式导入应当自动识别为GB18030');
    expect(allHtml).toContain('第二章 流式终章');
    expect(allHtml).not.toContain('\ufffd');
  }, 30_000);
});
