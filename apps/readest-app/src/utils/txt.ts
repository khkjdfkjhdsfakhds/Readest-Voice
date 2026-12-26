import { partialMD5 } from './md5';
import { getBaseFilename } from './path';
import { detectLanguage, LANGUAGE_SAMPLE_MAX_CHARS } from './lang';
import { configureZip } from './zip';

interface Metadata {
  bookTitle: string;
  author: string;
  language: string;
  identifier: string;
}

// Pull a title and (optionally) an author out of a TXT filename. Recognized
// patterns center on Chinese conventions where books are named with the title
// in 《》 and an author tacked on, e.g. 《书名》作者：张三.txt, 《书名》[张三].txt,
// 《书名》张三.txt. Falls back to the base filename as the title when no
// 《》 are present.
export const extractTxtFilenameMetadata = (
  filename: string,
): { title: string; author?: string } => {
  const base = getBaseFilename(filename);
  const cjkMatch = base.match(/《([^》]+)》(.*)/);
  if (!cjkMatch) {
    // No 《》 wrapper: keep the whole filename as the title (web-novel files use
    // 【】 brackets for the title and tack the author on, e.g.
    // 【书名】1-129 作者：起落.txt). Only the labeled "作者：X" form is safe to pull
    // here — a bracketed/bare fallback would mistake a leading 【title】 for the
    // author. See issue #4390.
    const author = parseLabeledAuthor(base);
    return author ? { title: base, author } : { title: base };
  }
  const title = cjkMatch[1]!.trim();
  const rest = (cjkMatch[2] ?? '').trim();
  const author = parseAuthorFragment(rest);
  return author ? { title, author } : { title };
};

// 作者：X / 作者:X / 作者 X — a labeled author. Returns '' when absent.
const parseLabeledAuthor = (text: string): string => {
  const labeled = text.match(/作者\s*[：:\s]\s*(.+)$/);
  return labeled ? stripWrappingPunctuation(labeled[1]!) : '';
};

const parseAuthorFragment = (text: string): string => {
  if (!text) return '';
  // 作者：X / 作者:X / 作者 X — labeled author wins
  const labeled = parseLabeledAuthor(text);
  if (labeled) return labeled;
  // [X] (X) 【X】 （X）［X］ — bracketed author
  const bracketed = text.match(/[[(（【［]\s*([^\])）】］]+?)\s*[\])）】］]/);
  if (bracketed) return stripWrappingPunctuation(bracketed[1]!);
  // bare token — strip any leading separator like " - " / "·" / "-"
  return stripWrappingPunctuation(text);
};

const stripWrappingPunctuation = (text: string): string => {
  const trimmed = text.trim();
  try {
    return trimmed.replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, '');
  } catch {
    return trimmed;
  }
};

// A header line like "作者：X" is meant to yield a short personal/pen name. Some
// web-novel TXT files instead carry a metadata blob there (e.g.
// "作者：2024/08/01发表于：是否首发：是 字数1023150字…") that the greedy capture would
// otherwise surface as the author. Reject values that look like such a blob —
// an embedded field separator (a second colon), a long digit run, or excessive
// length — so callers fall back to the filename's labeled author. See #4390.
const isPlausibleAuthorName = (name: string): boolean =>
  name.length > 0 && name.length <= 20 && !/[:：]/.test(name) && !/\d{4,}/.test(name);

interface Chapter {
  title: string;
  content: string;
  isVolume: boolean;
  // True when the title came from a detected chapter heading. Chapters whose
  // content was not found under a heading (paragraph fallback, or stray text
  // split off by the segment regex) are merged into the preceding detected
  // chapter instead of becoming bogus TOC entries. See issue #4063.
  detected?: boolean;
}

interface Txt2EpubOptions {
  file: File;
  author?: string;
  language?: string;
}

interface ExtractChapterOptions {
  linesBetweenSegments: number;
  fallbackParagraphsPerChapter: number;
}

export interface ConversionResult {
  file: File;
  bookTitle: string;
  chapterCount: number;
  language: string;
  corruptedByteCount?: number;
}

interface DecodeStats {
  corruptedByteCount: number;
}

class TentativeUtf8MismatchError extends Error {
  constructor(
    readonly byteOffset: number,
    readonly chunk: Uint8Array,
  ) {
    super('Tentative UTF-8 encountered invalid bytes');
  }
}

const isPureAscii = (bytes: Uint8Array): boolean => {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! >= 0x80) return false;
  }
  return true;
};

const firstNonAsciiOffset = (bytes: Uint8Array): number => {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! >= 0x80) return i;
  }
  return -1;
};

interface GuessEncodingOptions {
  allowStartTrim?: boolean;
  truncatedEnd?: boolean;
}

const zipWriteOptions = {
  lastAccessDate: new Date(0),
  lastModDate: new Date(0),
};

const LARGE_TXT_THRESHOLD_BYTES = 8 * 1024 * 1024;
const HEADER_TEXT_MAX_CHARS = 1024;
const HEADER_TEXT_MAX_BYTES = 128 * 1024;
const ENCODING_HEAD_SAMPLE_BYTES = 64 * 1024;
const ENCODING_MID_SAMPLE_BYTES = 8192;
const MAX_GB18030_CORRUPTED_NON_ASCII_RATIO = 0.08;
const MAX_BINARY_CTRL_RATIO = 0.005;
const MAX_GB18030_PUA_RATIO = 0.05;
const MIN_GB18030_EXPECTED_CHAR_RATIO = 0.7;
const MIN_GB18030_HIGH_TRAIL_RATIO = 0.25;
const MIN_CORRUPTED_UTF8_VALID_RATIO = 0.85;
const EMPTY_BYTES = new Uint8Array(0);

const escapeXml = (str: string) => {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
};

// Characters that can spell a chapter number after 第. Beyond the plain
// 一二三…, 两/兩 is the colloquial "two" web novels use for hundreds
// (第两百一十八章) and 壹贰叁… are the uppercase numerals of classical and formal
// editions. A numeral style left out here does not merely lose its own
// headings: its chapters glue into one oversized part that isGoodMatches
// rejects, dropping the TOC for the entire book. See issue #6172.
const CJK_NUMBER_DIGITS = '零〇一二两兩三四五六七八九十壹贰貳叁叄參肆伍陆陸柒捌玖拾0-9';
const CJK_NUMBER_UNITS = '百千万萬佰仟';
const CJK_NUMBER_CHARS = `${CJK_NUMBER_DIGITS}${CJK_NUMBER_UNITS}`;
// Spaces as the heading split allows them (第一 卷), around a required numeral.
const CJK_VOLUME_HEADING = new RegExp(
  `第[ 　]*[${CJK_NUMBER_CHARS}][ 　${CJK_NUMBER_CHARS}]*(卷|本|册|冊|部)`,
);

// English headings without a number of their own, in English rules and Korean or
// Japanese books alike.
const PREFACE_KEYWORDS = [
  'Prologue',
  'Epilogue',
  'Introduction',
  'Foreword',
  'Preface',
  'Afterword',
];

// Korean and Japanese headings that carry no number of their own.
const KO_KEYWORD_HEADINGS = String.raw`프롤로그|에필로그|(?:외전|번외)편?|작가[ \t　]*후기`;
const JA_KEYWORD_HEADINGS =
  'プロローグ|エピローグ|序章|終章|幕間|間章|断章|閑話|番外編?|外伝|まえがき|はしがき|あとがき';
const KEYWORD_HEADING: Record<string, RegExp> = {
  ko: new RegExp(`^(?:${KO_KEYWORD_HEADINGS}|${PREFACE_KEYWORDS.join('|')})`, 'i'),
  ja: new RegExp(`^(?:${JA_KEYWORD_HEADINGS}|${PREFACE_KEYWORDS.join('|')})`, 'i'),
};
const KANJI_DIGITS: Record<string, number> = {
  〇: 0,
  零: 0,
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const KANJI_UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

// "12", "１２", "十二" or "一二" as 12.
const parseHeadingNumber = (text: string): number => {
  if (/^[0-9０-９]+$/.test(text)) {
    return Number(text.replace(/[０-９]/g, (d) => String(d.charCodeAt(0) - 0xff10)));
  }
  // Without 十, 百 or 千, each kanji digit is one place: 一〇 is 10.
  if (![...text].some((char) => KANJI_UNITS[char])) {
    return Number([...text].map((char) => KANJI_DIGITS[char]).join(''));
  }
  let total = 0;
  let digit = 0;
  for (const char of text) {
    const unit = KANJI_UNITS[char];
    if (unit) {
      total += (digit || 1) * unit;
      digit = 0;
    } else {
      digit = KANJI_DIGITS[char] ?? 0;
    }
  }
  return total + digit;
};

// The number a Korean or Japanese heading counts by, and its series: the
// characters right around the number, so "第…回" and "第…編" count apart, as
// do "…화" and "…." headings. A unit counts past spaces ("제 2 장"), a title
// word doesn't, even one that starts like a unit ("001 재회", "003 화해").
const headingSeries = (heading: string, language: string) => {
  if (KEYWORD_HEADING[language]?.test(heading)) return undefined;
  const match = /[0-9０-９]+|[〇零一二三四五六七八九十百千]+/.exec(heading);
  if (!match) return undefined;
  const before = heading.slice(0, match.index).trimEnd().slice(-1);
  const after = /^(?:(\p{L})|[ \t　]+([화장회편章話回節部巻幕編篇夜])차?(?!\p{L}))/u.exec(
    heading.slice(match.index + match[0].length),
  );
  return { key: before + (after?.[1] ?? after?.[2] ?? ''), number: parseHeadingNumber(match[0]) };
};

// A byte order mark names the encoding outright, so it is read before any
// guessing. UTF-16 text that is mostly ASCII is also valid UTF-8 once the BOM
// is skipped (every other byte is NUL), so the UTF-8 checks would claim it.
const encodingFromBom = (bytes: Uint8Array): string | undefined => {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  return undefined;
};

const normalizeLineEndings = (text: string): string =>
  text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;

class StreamingLineEndingNormalizer {
  private pendingCarriageReturn = false;

  push(chunk: string, isFinal = false): string {
    let text = chunk;
    let prefix = '';

    if (this.pendingCarriageReturn) {
      if (text.length > 0) {
        this.pendingCarriageReturn = false;
        if (!text.startsWith('\n')) {
          prefix = '\n';
        }
      } else if (isFinal) {
        this.pendingCarriageReturn = false;
        return '\n';
      } else {
        return '';
      }
    }

    if (!isFinal && text.endsWith('\r')) {
      this.pendingCarriageReturn = true;
      text = text.slice(0, -1);
    }

    text = normalizeLineEndings(text);
    return prefix ? prefix + text : text;
  }
}

const isGbFamilyEncoding = (encoding: string): boolean => {
  const lower = encoding.toLowerCase();
  return lower === 'gb18030' || lower === 'gbk' || lower === 'gb2312';
};

const isBinaryControlByte = (byte: number): boolean =>
  byte > 0 &&
  byte < 0x20 &&
  byte !== 0x09 &&
  byte !== 0x0a &&
  byte !== 0x0b &&
  byte !== 0x0c &&
  byte !== 0x0d;

// WHATWG Encoding Standard §10.2.1 gb18030 4-byte valid pointer ranges:
// 0..39419 (BMP) and 189000..1237575 (U+10000..U+10FFFF).
const isValidGb18030FourByte = (b1: number, b2: number, b3: number, b4: number): boolean => {
  const pointer = (((b1 - 0x81) * 10 + (b2 - 0x30)) * 126 + (b3 - 0x81)) * 10 + (b4 - 0x30);
  return (pointer >= 0 && pointer <= 39419) || (pointer >= 189000 && pointer <= 1237575);
};

const isExpectedGb18030NonAsciiCodePoint = (cp: number): boolean =>
  (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
  (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
  (cp >= 0x20000 && cp <= 0x2ebef) || // CJK Extensions B–F
  (cp >= 0x30000 && cp <= 0x323af) || // CJK Extensions G–H
  (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
  (cp >= 0x3000 && cp <= 0x303f) || // CJK Symbols & Punctuation
  (cp >= 0xfe10 && cp <= 0xfe6f) || // Vertical / CJK Compatibility Forms
  (cp >= 0xff00 && cp <= 0xffef) || // Fullwidth Forms
  (cp >= 0x2000 && cp <= 0x26ff) || // General punctuation / symbols (— “ ” … ★ etc.)
  (cp >= 0x00a0 && cp <= 0x00ff) || // Common Latin-1 symbols in GB2312 (· × ÷ ± °)
  cp === 0xfffd; // Valid 4-byte GB18030 encoding of literal U+FFFD (0x84 0x31 0xA4 0x37)

class StreamingGb18030Decoder {
  private readonly fatalDecoder: TextDecoder;
  private carry: Uint8Array = EMPTY_BYTES;
  public totalBytes = 0;
  public validTwoBytePairs = 0;
  public highTrailTwoBytePairs = 0;
  public validFourByteBytes = 0;
  public validMultibyteBytes = 0;
  public corruptedByteCount = 0;
  public nulByteCount = 0;
  public binaryControlByteCount = 0;

  constructor(encoding = 'gb18030') {
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder('gb18030', { fatal: true });
    } catch {
      decoder = new TextDecoder(encoding, { fatal: true });
    }
    this.fatalDecoder = decoder;
  }

  push(chunk: Uint8Array | undefined, isFinal = false): string {
    if (chunk?.byteLength) {
      this.totalBytes += chunk.byteLength;
    }

    let data: Uint8Array;
    if (this.carry.byteLength > 0) {
      if (chunk?.byteLength) {
        data = new Uint8Array(this.carry.byteLength + chunk.byteLength);
        data.set(this.carry, 0);
        data.set(chunk, this.carry.byteLength);
      } else {
        data = this.carry;
      }
      this.carry = EMPTY_BYTES;
    } else {
      data = chunk ?? EMPTY_BYTES;
    }

    const len = data.byteLength;
    if (len === 0) return '';

    const parts: string[] = [];
    let segStart = 0;
    let i = 0;

    const flushSegment = (end: number) => {
      if (end > segStart) {
        parts.push(this.fatalDecoder.decode(data.subarray(segStart, end)));
      }
    };

    while (i < len) {
      const b1 = data[i]!;
      if (b1 <= 0x80) {
        if (b1 === 0) {
          this.nulByteCount++;
        } else if (isBinaryControlByte(b1)) {
          this.binaryControlByteCount++;
        }
        i += 1;
        continue;
      }

      if (b1 === 0xff) {
        flushSegment(i);
        this.corruptedByteCount += 1;
        i += 1;
        segStart = i;
        continue;
      }

      // Lead byte in 0x81..0xFE
      if (i + 1 >= len) {
        flushSegment(i);
        if (!isFinal) {
          this.carry = data.slice(i);
          segStart = len;
          break;
        }
        this.corruptedByteCount += 1;
        i += 1;
        segStart = i;
        continue;
      }

      const b2 = data[i + 1]!;
      if ((b2 >= 0x40 && b2 <= 0x7e) || (b2 >= 0x80 && b2 <= 0xfe)) {
        this.validTwoBytePairs += 1;
        if (b2 >= 0x80) this.highTrailTwoBytePairs += 1;
        this.validMultibyteBytes += 2;
        i += 2;
        continue;
      }

      if (b2 >= 0x30 && b2 <= 0x39) {
        if (i + 2 >= len) {
          flushSegment(i);
          if (!isFinal) {
            this.carry = data.slice(i);
            segStart = len;
            break;
          }
          this.corruptedByteCount += 1;
          i += 1;
          segStart = i;
          continue;
        }

        const b3 = data[i + 2]!;
        if (b3 >= 0x81 && b3 <= 0xfe) {
          if (i + 3 >= len) {
            flushSegment(i);
            if (!isFinal) {
              this.carry = data.slice(i);
              segStart = len;
              break;
            }
            this.corruptedByteCount += 1;
            i += 1;
            segStart = i;
            continue;
          }

          const b4 = data[i + 3]!;
          if (b4 >= 0x30 && b4 <= 0x39) {
            if (isValidGb18030FourByte(b1, b2, b3, b4)) {
              this.validFourByteBytes += 4;
              this.validMultibyteBytes += 4;
              i += 4;
              continue;
            }
            flushSegment(i);
            this.corruptedByteCount += 4;
            i += 4;
            segStart = i;
            continue;
          }
        }
      }

      // Orphan/invalid lead byte
      flushSegment(i);
      this.corruptedByteCount += 1;
      i += 1;
      segStart = i;
    }

    if (segStart < i) {
      flushSegment(i);
    }

    if (parts.length === 0) return '';
    if (parts.length === 1) return parts[0]!;
    return parts.join('');
  }

  assertValid(): void {
    if (this.nulByteCount > 0) {
      throw new Error('Unable to decode TXT file: unsupported or corrupted encoding.');
    }
    const maxBinaryCtrl = Math.max(2, Math.floor(this.totalBytes * MAX_BINARY_CTRL_RATIO));
    if (this.binaryControlByteCount > maxBinaryCtrl) {
      throw new Error('Unable to decode TXT file: unsupported or corrupted encoding.');
    }
    if (this.corruptedByteCount > 0) {
      const nonAsciiBytes = this.validMultibyteBytes + this.corruptedByteCount;
      if (
        this.validMultibyteBytes === 0 ||
        this.corruptedByteCount / nonAsciiBytes > MAX_GB18030_CORRUPTED_NON_ASCII_RATIO
      ) {
        throw new Error('Unable to decode TXT file: unsupported or corrupted encoding.');
      }
    }
  }
}

export class TxtToEpubConverter {
  private lastDetectionTentativeUtf8 = false;

  public async convert(options: Txt2EpubOptions): Promise<ConversionResult> {
    // Let the decoded text go before the ZIP writer starts buffering chapters.
    const { chapters, metadata, corruptedByteCount } = await this.readChapters(options);
    const blob = await this.createEpub(chapters, metadata);
    return {
      file: new File([blob], `${metadata.bookTitle}.epub`),
      bookTitle: metadata.bookTitle,
      chapterCount: chapters.length,
      language: metadata.language,
      corruptedByteCount,
    };
  }

  private async readChapters({ file, author, language }: Txt2EpubOptions) {
    let text: string | undefined;
    let encoding: string;
    let tentativeUtf8 = false;
    let corruptedByteCount = 0;
    if (file.size <= LARGE_TXT_THRESHOLD_BYTES) {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      this.lastDetectionTentativeUtf8 = false;
      encoding = this.resolveSupportedEncoding(this.detectEncoding(buffer));
      tentativeUtf8 = this.lastDetectionTentativeUtf8;
      let decoded: { text: string; corruptedByteCount: number };
      try {
        decoded = this.decodeBytes(bytes, encoding, { isFinal: true });
      } catch (err) {
        if (!tentativeUtf8) throw err;
        const firstIdx = firstNonAsciiOffset(bytes);
        if (firstIdx < 0) throw err;
        const sampleEnd = Math.min(bytes.length, firstIdx + ENCODING_HEAD_SAMPLE_BYTES);
        const sample = bytes.subarray(firstIdx, sampleEnd);
        encoding = this.resolveSupportedEncoding(
          this.guessEncoding(sample, {
            allowStartTrim: false,
            truncatedEnd: sampleEnd < bytes.length,
          }),
        );
        tentativeUtf8 = false;
        decoded = this.decodeBytes(bytes, encoding, { isFinal: true });
      }
      corruptedByteCount = decoded.corruptedByteCount;
      text = normalizeLineEndings(decoded.text).trim();
    } else {
      this.lastDetectionTentativeUtf8 = false;
      encoding = this.resolveSupportedEncoding(await this.detectEncodingFromFile(file));
      tentativeUtf8 = this.lastDetectionTentativeUtf8;
    }

    const filename = extractTxtFilenameMetadata(file.name);
    let header: string;
    if (text !== undefined) {
      header = text;
    } else {
      const headerResult = await this.readHeaderTextFromFile(file, encoding, tentativeUtf8);
      header = headerResult.header;
      encoding = headerResult.encoding;
      tentativeUtf8 = headerResult.tentativeUtf8;
    }
    const identifier = await partialMD5(file);
    let metadata = {
      bookTitle: filename.title,
      ...this.extractAuthorAndLanguage(header, filename.author || author, language),
      identifier,
    };
    const extract = async (linesBetweenSegments: number) => {
      const option = { linesBetweenSegments, fallbackParagraphsPerChapter: 100 };
      if (text === undefined) {
        const stats: DecodeStats = { corruptedByteCount: 0 };
        const extracted = await this.extractChaptersFromFileBySegments(
          file,
          encoding,
          metadata,
          option,
          stats,
          tentativeUtf8,
        );
        corruptedByteCount = stats.corruptedByteCount;
        return extracted;
      }
      return this.extractChapters(text, metadata, option);
    };

    let chapters: Chapter[];
    try {
      chapters = await extract(8);
    } catch (err) {
      if (!(err instanceof TentativeUtf8MismatchError) || !tentativeUtf8 || text !== undefined) {
        throw err;
      }
      const inChunk = firstNonAsciiOffset(err.chunk);
      const sampleStart = err.byteOffset + Math.max(0, inChunk);
      const sampleEnd = Math.min(file.size, sampleStart + ENCODING_HEAD_SAMPLE_BYTES);
      const sliced = new Uint8Array(await file.slice(sampleStart, sampleEnd).arrayBuffer());
      const sample = sliced.length > 0 ? sliced : err.chunk.subarray(Math.max(0, inChunk));
      encoding = this.resolveSupportedEncoding(
        this.guessEncoding(sample, {
          allowStartTrim: true,
          truncatedEnd: sampleEnd < file.size,
        }),
      );
      tentativeUtf8 = false;
      const sampleText = normalizeLineEndings(
        this.decodeBytes(sample, encoding, { isFinal: sampleEnd >= file.size }).text,
      )
        .slice(0, LANGUAGE_SAMPLE_MAX_CHARS)
        .trim();
      if (sampleText) {
        metadata = {
          bookTitle: filename.title,
          ...this.extractAuthorAndLanguage(sampleText, filename.author || author, language),
          identifier,
        };
      }
      chapters = await extract(8);
    }
    if (!chapters.length) throw new Error('No chapters detected.');
    if (chapters.length === 1) {
      const option = { linesBetweenSegments: 7, fallbackParagraphsPerChapter: 100 };
      const count =
        text === undefined
          ? await this.probeChapterCountFromFileBySegments(file, encoding, metadata, option)
          : this.probeChapterCount(text, metadata, option);
      chapters = await extract(count > 1 ? 7 : 6);
    }
    return { chapters, metadata, corruptedByteCount };
  }

  private extractChapters(
    txtContent: string,
    metadata: Metadata,
    option: ExtractChapterOptions,
  ): Chapter[] {
    const { linesBetweenSegments } = option;
    const segmentRegex = this.createSegmentRegex(linesBetweenSegments);
    const chapters: Chapter[] = [];
    const segments = normalizeLineEndings(txtContent).split(segmentRegex);
    for (const segment of segments) {
      const segmentChapters = this.extractChaptersFromSegment(
        segment,
        metadata,
        option,
        chapters.length,
      );
      this.appendSegmentChapters(chapters, segmentChapters);
    }

    return chapters;
  }

  /**
   * Append a segment's chapters to the running list. The segment regex also
   * splits on dash dividers, which authors frequently use as in-chapter scene
   * breaks; the content after such a divider has no heading of its own. When a
   * heading-less chapter follows a detected chapter, merge its content into
   * that chapter instead of emitting a separate (bogus) TOC entry. See #4063.
   */
  private appendSegmentChapters(chapters: Chapter[], segmentChapters: Chapter[]): void {
    for (const chapter of segmentChapters) {
      const previous = chapters[chapters.length - 1];
      if (!chapter.detected && previous?.detected) {
        previous.content += chapter.content.replace(/^<h[1-6][^>]*>[\s\S]*?<\/h[1-6]>/, '');
      } else {
        chapters.push(chapter);
      }
    }
  }

  private probeChapterCount(
    txtContent: string,
    metadata: Metadata,
    option: ExtractChapterOptions,
  ): number {
    const { linesBetweenSegments } = option;
    const segmentRegex = this.createSegmentRegex(linesBetweenSegments);
    let chapterCount = 0;
    const segments = normalizeLineEndings(txtContent).split(segmentRegex);
    for (const segment of segments) {
      chapterCount += this.probeChapterCountFromSegment(segment, metadata, option);

      if (chapterCount > 1) {
        return chapterCount;
      }
    }

    return chapterCount;
  }

  private async extractChaptersFromFileBySegments(
    txtFile: File,
    encoding: string,
    metadata: Metadata,
    option: ExtractChapterOptions,
    decodeStats?: DecodeStats,
    tentativeUtf8 = false,
  ): Promise<Chapter[]> {
    const chapters: Chapter[] = [];
    for await (const segment of this.iterateSegmentsFromFile(
      txtFile,
      encoding,
      option.linesBetweenSegments,
      decodeStats,
      tentativeUtf8,
    )) {
      const segmentChapters = this.extractChaptersFromSegment(
        segment,
        metadata,
        option,
        chapters.length,
      );
      this.appendSegmentChapters(chapters, segmentChapters);
    }
    return chapters;
  }

  private async probeChapterCountFromFileBySegments(
    txtFile: File,
    encoding: string,
    metadata: Metadata,
    option: ExtractChapterOptions,
  ): Promise<number> {
    let chapterCount = 0;
    for await (const segment of this.iterateSegmentsFromFile(
      txtFile,
      encoding,
      option.linesBetweenSegments,
    )) {
      chapterCount += this.probeChapterCountFromSegment(segment, metadata, option);
      if (chapterCount > 1) {
        return chapterCount;
      }
    }
    return chapterCount;
  }

  private detectEncoding(buffer: ArrayBuffer): string {
    this.lastDetectionTentativeUtf8 = false;
    const head = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, ENCODING_HEAD_SAMPLE_BYTES));
    const bom = encodingFromBom(head);
    if (bom) return bom;

    try {
      this.assertStrictUtf8Sample(head, false, buffer.byteLength > head.length);
    } catch {
      return this.guessEncoding(head, {
        allowStartTrim: false,
        truncatedEnd: buffer.byteLength > head.length,
      });
    }

    let sawNonAscii = !isPureAscii(head);

    if (buffer.byteLength > head.length * 2) {
      const start = Math.floor((buffer.byteLength - ENCODING_MID_SAMPLE_BYTES) / 2);
      const mid = new Uint8Array(buffer, start, ENCODING_MID_SAMPLE_BYTES);
      try {
        this.assertStrictUtf8Sample(mid, true, start + mid.length < buffer.byteLength);
      } catch {
        return this.guessEncoding(mid, {
          allowStartTrim: true,
          truncatedEnd: start + mid.length < buffer.byteLength,
        });
      }
      if (!sawNonAscii) sawNonAscii = !isPureAscii(mid);
    }
    this.lastDetectionTentativeUtf8 = !sawNonAscii;
    return 'utf-8';
  }

  private async detectEncodingFromFile(file: File): Promise<string> {
    this.lastDetectionTentativeUtf8 = false;
    const headSize = Math.min(file.size, ENCODING_HEAD_SAMPLE_BYTES);
    const head = new Uint8Array(await file.slice(0, headSize).arrayBuffer());
    const bom = encodingFromBom(head);
    if (bom) return bom;

    try {
      this.assertStrictUtf8Sample(head, false, file.size > head.length);
    } catch {
      return this.guessEncoding(head, {
        allowStartTrim: false,
        truncatedEnd: file.size > head.length,
      });
    }

    let sawNonAscii = !isPureAscii(head);

    if (file.size > headSize * 2) {
      const start = Math.floor((file.size - ENCODING_MID_SAMPLE_BYTES) / 2);
      const mid = new Uint8Array(
        await file.slice(start, start + ENCODING_MID_SAMPLE_BYTES).arrayBuffer(),
      );
      try {
        this.assertStrictUtf8Sample(mid, true, start + mid.length < file.size);
      } catch {
        return this.guessEncoding(mid, {
          allowStartTrim: true,
          truncatedEnd: start + mid.length < file.size,
        });
      }
      if (!sawNonAscii) sawNonAscii = !isPureAscii(mid);
    }
    this.lastDetectionTentativeUtf8 = !sawNonAscii;
    return 'utf-8';
  }

  private analyzeUtf8NonAscii(sample: Uint8Array): {
    validMultibyteBytes: number;
    invalidBytes: number;
  } {
    let i = 0;
    let validMultibyteBytes = 0;
    let invalidBytes = 0;
    const len = sample.length;
    while (i < len) {
      const b = sample[i]!;
      if (b < 0x80) {
        i += 1;
        continue;
      }
      if (b >= 0xc2 && b <= 0xdf && i + 1 < len && (sample[i + 1]! & 0xc0) === 0x80) {
        validMultibyteBytes += 2;
        i += 2;
        continue;
      }
      if (
        b >= 0xe0 &&
        b <= 0xef &&
        i + 2 < len &&
        (sample[i + 1]! & 0xc0) === 0x80 &&
        (sample[i + 2]! & 0xc0) === 0x80
      ) {
        const cp = ((b & 0x0f) << 12) | ((sample[i + 1]! & 0x3f) << 6) | (sample[i + 2]! & 0x3f);
        if (cp >= 0x800 && !(cp >= 0xd800 && cp <= 0xdfff)) {
          validMultibyteBytes += 3;
          i += 3;
          continue;
        }
      }
      if (
        b >= 0xf0 &&
        b <= 0xf4 &&
        i + 3 < len &&
        (sample[i + 1]! & 0xc0) === 0x80 &&
        (sample[i + 2]! & 0xc0) === 0x80 &&
        (sample[i + 3]! & 0xc0) === 0x80
      ) {
        const cp =
          ((b & 0x07) << 18) |
          ((sample[i + 1]! & 0x3f) << 12) |
          ((sample[i + 2]! & 0x3f) << 6) |
          (sample[i + 3]! & 0x3f);
        if (cp >= 0x10000 && cp <= 0x10ffff) {
          validMultibyteBytes += 4;
          i += 4;
          continue;
        }
      }
      invalidBytes += 1;
      i += 1;
    }
    return { validMultibyteBytes, invalidBytes };
  }

  private looksLikeShiftJisSample(
    sample: Uint8Array,
    allowStartTrim: boolean,
    truncatedEnd: boolean,
  ): boolean {
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder('shift-jis', { fatal: true });
    } catch {
      return false;
    }

    const maxStart = allowStartTrim ? Math.min(1, sample.length - 1) : 0;
    const maxEnd = truncatedEnd ? Math.min(1, sample.length - 1) : 0;
    let decoded: string | undefined;

    for (let start = 0; start <= maxStart && decoded === undefined; start++) {
      for (let endTrim = 0; endTrim <= maxEnd; endTrim++) {
        const end = sample.length - endTrim;
        if (end <= start) continue;
        try {
          decoded = decoder.decode(sample.subarray(start, end));
          break;
        } catch {
          // try next boundary offset
        }
      }
    }

    if (!decoded) return false;
    let kanaCount = 0;
    let halfWidthKanaCount = 0;
    for (const ch of decoded) {
      const cp = ch.codePointAt(0)!;
      if ((cp >= 0x3040 && cp <= 0x309f) || (cp >= 0x30a0 && cp <= 0x30ff)) {
        kanaCount++;
      } else if (cp >= 0xff61 && cp <= 0xff9f) {
        halfWidthKanaCount++;
      }
    }
    return kanaCount > 0 && halfWidthKanaCount <= kanaCount;
  }

  private evaluateGb18030Sample(
    sample: Uint8Array,
    allowStartTrim: boolean,
    truncatedEnd: boolean,
  ): boolean {
    const startOffsets = allowStartTrim ? [0, 1, 2, 3] : [0];

    for (const offset of startOffsets) {
      if (offset >= sample.length) continue;
      const slice = offset === 0 ? sample : sample.subarray(offset);
      const decoder = new StreamingGb18030Decoder('gb18030');
      const text = decoder.push(slice, !truncatedEnd);

      if (decoder.nulByteCount > 0) continue;
      const maxBinaryCtrl = Math.max(2, Math.floor(decoder.totalBytes * MAX_BINARY_CTRL_RATIO));
      if (decoder.binaryControlByteCount > maxBinaryCtrl) continue;
      if (decoder.validMultibyteBytes === 0) continue;

      const nonAsciiBytes = decoder.validMultibyteBytes + decoder.corruptedByteCount;
      if (decoder.corruptedByteCount / nonAsciiBytes > MAX_GB18030_CORRUPTED_NON_ASCII_RATIO) {
        continue;
      }

      if (
        decoder.validFourByteBytes === 0 &&
        decoder.validTwoBytePairs >= 4 &&
        decoder.highTrailTwoBytePairs / decoder.validTwoBytePairs < MIN_GB18030_HIGH_TRAIL_RATIO
      ) {
        continue;
      }

      let nonAsciiChars = 0;
      let expectedChars = 0;
      let puaChars = 0;
      let inspected = 0;
      for (const ch of text) {
        const cp = ch.codePointAt(0)!;
        if (cp <= 0x7f) continue;
        nonAsciiChars++;
        if (cp >= 0xe000 && cp <= 0xf8ff) {
          puaChars++;
        } else if (isExpectedGb18030NonAsciiCodePoint(cp)) {
          expectedChars++;
        }
        inspected++;
        if (inspected >= 8192) break;
      }

      if (nonAsciiChars === 0) continue;
      if (puaChars / nonAsciiChars > MAX_GB18030_PUA_RATIO) continue;
      if (expectedChars / nonAsciiChars < MIN_GB18030_EXPECTED_CHAR_RATIO) continue;
      return true;
    }

    return false;
  }

  private guessEncoding(head: Uint8Array, options: GuessEncodingOptions = {}): string {
    const { allowStartTrim = false, truncatedEnd = false } = options;

    let binaryCtrl = 0;
    for (let i = 0; i < head.length; i++) {
      const byte = head[i]!;
      if (byte === 0) {
        throw new Error('Unable to decode TXT file: unsupported or corrupted encoding.');
      }
      if (isBinaryControlByte(byte)) binaryCtrl++;
    }
    if (binaryCtrl > Math.max(2, Math.floor(head.length * MAX_BINARY_CTRL_RATIO))) {
      throw new Error('Unable to decode TXT file: unsupported or corrupted encoding.');
    }

    const utf8Stats = this.analyzeUtf8NonAscii(head);
    const utf8NonAscii = utf8Stats.validMultibyteBytes + utf8Stats.invalidBytes;
    if (
      utf8Stats.validMultibyteBytes >= 12 &&
      utf8NonAscii > 0 &&
      utf8Stats.validMultibyteBytes / utf8NonAscii >= MIN_CORRUPTED_UTF8_VALID_RATIO
    ) {
      throw new Error('Unable to decode TXT file: corrupted UTF-8 encoding.');
    }

    if (this.looksLikeShiftJisSample(head, allowStartTrim, truncatedEnd)) {
      return 'shift-jis';
    }

    if (this.evaluateGb18030Sample(head, allowStartTrim, truncatedEnd)) {
      return 'gb18030';
    }

    throw new Error('Unable to decode TXT file: unsupported or corrupted encoding.');
  }

  private decodeBytes(
    bytes: Uint8Array,
    encoding: string,
    options: { isFinal: boolean },
  ): { text: string; corruptedByteCount: number } {
    if (isGbFamilyEncoding(encoding)) {
      const decoder = new StreamingGb18030Decoder(encoding);
      const text = decoder.push(bytes, options.isFinal);
      if (options.isFinal) {
        decoder.assertValid();
      }
      return { text, corruptedByteCount: decoder.corruptedByteCount };
    }

    const decoder = new TextDecoder(encoding, { fatal: true });
    let text: string;
    try {
      text = decoder.decode(bytes, { stream: !options.isFinal });
    } catch {
      throw new Error(
        `Unable to decode TXT file as ${encoding}: corrupted or invalid byte sequence.`,
      );
    }
    if (text.includes('\0')) {
      throw new Error('Unable to decode TXT file: unexpected NUL byte detected.');
    }
    return { text, corruptedByteCount: 0 };
  }

  private async readHeaderTextFromFile(
    file: File,
    encoding: string,
    tentativeUtf8 = false,
  ): Promise<{ header: string; encoding: string; tentativeUtf8: boolean }> {
    const headerSize = Math.min(file.size, HEADER_TEXT_MAX_BYTES);
    const header = new Uint8Array(await file.slice(0, headerSize).arrayBuffer());
    let effEncoding = encoding;
    let effTentative = tentativeUtf8;
    let decoded: string;
    try {
      decoded = this.decodeBytes(header, effEncoding, { isFinal: file.size <= headerSize }).text;
    } catch (err) {
      if (!effTentative) throw err;
      const firstIdx = firstNonAsciiOffset(header);
      if (firstIdx < 0) throw err;
      const sample = header.subarray(firstIdx);
      effEncoding = this.resolveSupportedEncoding(
        this.guessEncoding(sample, {
          allowStartTrim: false,
          truncatedEnd: file.size > headerSize,
        }),
      );
      effTentative = false;
      decoded = this.decodeBytes(header, effEncoding, { isFinal: file.size <= headerSize }).text;
    }
    return {
      header: normalizeLineEndings(decoded).slice(0, LANGUAGE_SAMPLE_MAX_CHARS).trim(),
      encoding: effEncoding,
      tentativeUtf8: effTentative,
    };
  }

  private async *iterateSegmentsFromFile(
    file: File,
    encoding: string,
    linesBetweenSegments: number,
    decodeStats?: DecodeStats,
    tentativeUtf8 = false,
  ): AsyncGenerator<string> {
    const reader = file.stream().getReader();
    const useGbDecoder = isGbFamilyEncoding(encoding);
    const gbDecoder = useGbDecoder ? new StreamingGb18030Decoder(encoding) : undefined;
    const strictDecoder = useGbDecoder ? undefined : new TextDecoder(encoding, { fatal: true });
    const lineNormalizer = new StreamingLineEndingNormalizer();
    const segmentRegex = this.createSegmentRegex(linesBetweenSegments);
    // The shortest divider that crosses a chunk boundary fits in `overlap`
    // characters on each side, so check the chunk and that window without
    // copying the chunk. Split the full text on a hit so even a longer
    // divider is removed in full.
    const overlap = Math.max(2 * linesBetweenSegments, 10) - 1;
    let tail = '';
    let pending = '';
    let completed = false;
    let bytesRead = 0;

    try {
      while (!completed) {
        const { value, done } = await reader.read();
        completed = done;
        const chunkOffset = bytesRead;
        if (value) bytesRead += value.byteLength;
        let rawChunk: string;
        if (gbDecoder) {
          rawChunk = gbDecoder.push(value, done);
          if (done) {
            gbDecoder.assertValid();
          }
        } else {
          try {
            rawChunk = strictDecoder!.decode(value, { stream: !done });
          } catch {
            if (tentativeUtf8 && value && value.byteLength > 0) {
              throw new TentativeUtf8MismatchError(chunkOffset, value);
            }
            throw new Error(
              `Unable to decode TXT file as ${encoding}: corrupted or invalid byte sequence.`,
            );
          }
          if (rawChunk.includes('\0')) {
            throw new Error('Unable to decode TXT file: unexpected NUL byte detected.');
          }
        }
        const chunk = lineNormalizer.push(rawChunk, done);
        if (!chunk) continue;
        pending += chunk;
        if (!segmentRegex.test(chunk) && !segmentRegex.test(tail + chunk.slice(0, overlap))) {
          tail = (tail + chunk).slice(-overlap);
          continue;
        }
        const segments = pending.split(segmentRegex);
        pending = segments.pop()!;
        tail = pending.slice(-overlap);
        for (const segment of segments) yield segment;
      }
      if (decodeStats) {
        decodeStats.corruptedByteCount = gbDecoder ? gbDecoder.corruptedByteCount : 0;
      }
      if (pending) yield pending;
    } finally {
      if (!completed) {
        try {
          await reader.cancel();
        } catch {}
      }
      reader.releaseLock();
    }
  }

  private extractAuthorAndLanguage(
    fileHeader: string,
    providedAuthor?: string,
    providedLanguage?: string,
  ): { author: string; language: string } {
    const normalizedHeader = normalizeLineEndings(fileHeader);
    const authorHeader = normalizedHeader.slice(0, HEADER_TEXT_MAX_CHARS);
    const authorMatch =
      authorHeader.match(/[【\[]?作者[】\]]?[:：\s]\s*(.+)\r?\n/) ||
      authorHeader.match(/[【\[]?\s*(.+)\s+著\s*[】\]]?\r?\n/);
    let matchedAuthor = authorMatch ? authorMatch[1]!.trim() : '';
    try {
      matchedAuthor = matchedAuthor.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
    } catch {}
    const headerAuthor = isPlausibleAuthorName(matchedAuthor) ? matchedAuthor : '';
    const author = headerAuthor || providedAuthor || '';
    const language = providedLanguage || detectLanguage(normalizedHeader);
    return { author, language };
  }

  private matchHeadings(segment: string, language: string) {
    let sanitizedSegment = normalizeLineEndings(segment);
    let previousSegment: string;
    do {
      previousSegment = sanitizedSegment;
      sanitizedSegment = sanitizedSegment.replace(/<!--.*?-->/gs, '');
    } while (sanitizedSegment !== previousSegment);
    const trimmedSegment = sanitizedSegment.trim();
    if (!trimmedSegment) return { trimmedSegment, matches: [] };

    const chapterRegexps = this.createChapterRegexps(language);
    const numberedInSequence = language === 'ko' || language === 'ja';
    let unsequenced: string[] | undefined;
    for (const chapterRegex of chapterRegexps) {
      const tryMatches = trimmedSegment.split(chapterRegex);
      if (!this.isGoodMatches(tryMatches)) continue;
      const matches = this.joinAroundUndefined(tryMatches);
      if (!numberedInSequence) return { trimmedSegment, matches };
      // A later tier whose numbers run in sequence wins over an earlier one
      // whose numbers don't ("남은 기회 3회" lines in a book headed "001").
      const sequenced = this.keepHeadingsInSequence(matches, language);
      if (sequenced && this.isGoodMatches(sequenced)) return { trimmedSegment, matches: sequenced };
      if (unsequenced) continue;
      unsequenced = matches;
      // A segment that opens on a numbered heading is a chapter set apart on
      // its own, so a numbered list in it doesn't count as a sequence.
      if (!matches[0]?.trim() && headingSeries(matches[1]!.trim(), language)) break;
    }
    return { trimmedSegment, matches: unsequenced ?? [] };
  }

  /**
   * Korean and Japanese chapters count up one by one, so a numbered heading
   * with no heading of its series one apart near it is prose that looks like
   * one ("3장 남았다!", "HP 100"): put it back into the text. Returns undefined
   * when no two headings of a series run in sequence, which leaves nothing to
   * judge by (issue #9222).
   */
  private keepHeadingsInSequence(matches: string[], language: string): string[] | undefined {
    const headings = new Map<number, { key: string; number: number; title: string }>();
    const series = new Map<string, { index: number; number: number }[]>();
    for (let i = 1; i < matches.length; i += 2) {
      const title = matches[i]!.trim();
      const heading = headingSeries(title, language);
      if (!heading) continue;
      headings.set(i, { ...heading, title });
      const list = series.get(heading.key) ?? [];
      list.push({ index: i, number: heading.number });
      series.set(heading.key, list);
    }
    const kept = new Set<number>();
    // Parts of one chapter follow each other with their own titles ("5화
    // (1)", "5화 (2)") and hold on their own. A status line repeated word for
    // word ("남은 기회 3회") doesn't.
    for (const [i, heading] of headings) {
      const next = headings.get(i + 2);
      if (
        next?.key === heading.key &&
        next.number === heading.number &&
        next.title !== heading.title
      ) {
        kept.add(i).add(i + 2);
      }
    }
    let inSequence = false;
    for (const list of series.values()) {
      // Parts share a number, so a run of one number counts as one step. A
      // run is in sequence when one of the three runs before it is one less
      // or one of the three after it is one more, so two stray lines between
      // headings can't hide one.
      const runs: { number: number; indices: number[] }[] = [];
      for (const heading of list) {
        const last = runs.at(-1);
        if (last?.number === heading.number) last.indices.push(heading.index);
        else runs.push({ number: heading.number, indices: [heading.index] });
      }
      runs.forEach((run, r) => {
        const before = runs.slice(Math.max(0, r - 3), r);
        const after = runs.slice(r + 1, r + 4);
        if (
          before.some((other) => other.number === run.number - 1) ||
          after.some((other) => other.number === run.number + 1)
        ) {
          inSequence = true;
          for (const index of run.indices) kept.add(index);
        }
      });
    }
    if (!inSequence) return undefined;
    const result = [matches[0] ?? ''];
    for (let i = 1; i < matches.length; i += 2) {
      const content = matches[i + 1] ?? '';
      if (kept.has(i) || !headings.has(i)) result.push(matches[i]!, content);
      else result[result.length - 1] += `\n${matches[i]}\n${content}`;
    }
    return result;
  }

  private extractChaptersFromSegment(
    segment: string,
    metadata: Metadata,
    option: ExtractChapterOptions,
    chapterOffset: number,
  ): Chapter[] {
    const { language } = metadata;
    const { fallbackParagraphsPerChapter } = option;
    const { trimmedSegment, matches } = this.matchHeadings(segment, language);
    if (!trimmedSegment) return [];

    if (matches.length === 0 && fallbackParagraphsPerChapter > 0) {
      const chapters: Chapter[] = [];
      const paragraphs = trimmedSegment.split(/\n+/);
      const totalParagraphs = paragraphs.length;
      for (let i = 0; i < totalParagraphs; i += fallbackParagraphsPerChapter) {
        const chunks = paragraphs.slice(i, i + fallbackParagraphsPerChapter);
        const formattedSegment = this.formatSegment(chunks.join('\n'));
        const title = `${chapterOffset + chapters.length + 1}`;
        // `title` is only a TOC placeholder: a TXT without any chapter heading
        // has no real titles, and writing the index into the body put a stray
        // "1" at the top of the book that read-aloud then spoke.
        const content = `<p>${formattedSegment}</p>`;
        chapters.push({ title, content, isVolume: false, detected: false });
      }
      return chapters;
    }

    const segmentChapters: Chapter[] = [];
    for (let j = 1; j < matches.length; j += 2) {
      const title = matches[j]?.trim() || '';
      const content = matches[j + 1]?.trim() || '';

      let isVolume = false;
      if (language === 'zh') {
        isVolume = CJK_VOLUME_HEADING.test(title);
      } else {
        isVolume = /\b(Part|Volume|Book)\b/i.test(title);
      }

      const headTitle = isVolume ? `<h1>${title}</h1>` : `<h2>${title}</h2>`;
      const formattedSegment = this.formatSegment(content);
      segmentChapters.push({
        title: escapeXml(title),
        content: `${headTitle}<p>${formattedSegment}</p>`,
        isVolume,
        detected: true,
      });
    }

    if (matches[0] && matches[0].trim()) {
      const initialContent = matches[0].trim();
      const firstLine = initialContent.split('\n', 1)[0]!.trim();
      const segmentTitle =
        (firstLine.length > 16 ? initialContent.split(/[\n\s\p{P}]/u, 1)[0]!.trim() : firstLine) ||
        initialContent.slice(0, 16);
      const formattedSegment = this.formatSegment(initialContent);
      segmentChapters.unshift({
        title: escapeXml(segmentTitle),
        content: `<h3></h3><p>${formattedSegment}</p>`,
        isVolume: false,
        detected: false,
      });
    }

    return segmentChapters;
  }

  private probeChapterCountFromSegment(
    segment: string,
    metadata: Metadata,
    option: ExtractChapterOptions,
  ): number {
    const { language } = metadata;
    const { fallbackParagraphsPerChapter } = option;
    const { trimmedSegment, matches } = this.matchHeadings(segment, language);
    if (!trimmedSegment) return 0;

    if (matches.length === 0 && fallbackParagraphsPerChapter > 0) {
      const paragraphs = trimmedSegment.split(/\n+/);
      return Math.ceil(paragraphs.length / fallbackParagraphsPerChapter);
    }

    let chapterCount = Math.floor(matches.length / 2);
    if (matches[0] && matches[0].trim()) {
      chapterCount++;
    }
    return chapterCount;
  }

  private createSegmentRegex(linesBetweenSegments: number): RegExp {
    return new RegExp(`(?:\\r?\\n){${linesBetweenSegments},}|-{8,}\r?\n`);
  }

  private formatSegment(segment: string): string {
    segment = escapeXml(segment);
    return segment
      .replace(/-{8,}|_{8,}/g, '\n')
      .split(/\n+/)
      .map((line) => line.trim())
      .filter((line) => line)
      .join('</p><p>');
  }

  private joinAroundUndefined(arr: (string | undefined)[]): string[] {
    return arr.reduce<string[]>((acc, curr, i, src) => {
      if (
        curr === undefined &&
        i > 0 &&
        i < src.length - 1 &&
        src[i - 1] !== undefined &&
        src[i + 1] !== undefined
      ) {
        acc[acc.length - 1] += src[i + 1]!;
        return acc;
      }
      if (curr !== undefined && (i === 0 || src[i - 1] !== undefined)) {
        acc.push(curr);
      }
      return acc;
    }, []);
  }

  private isGoodMatches(matches: string[], maxLength: number = 100000): boolean {
    const meaningfulParts = matches.filter((part) => part && part.trim().length > 0);
    if (meaningfulParts.length <= 1) return false;

    const hasLongParts = meaningfulParts.some((part) => part.length > maxLength);
    return !hasLongParts;
  }

  private createChapterRegexps(language: string): RegExp[] {
    const chapterRegexps: RegExp[] = [];

    if (language === 'zh') {
      // 第N + unit, expressed as two explicit tiers that share the 第N prefix and
      // the trailing boundary. They stay in ONE alternation (and so one split
      // pass) on purpose: a segment often mixes chapter and volume headings (a
      // volume wraps chapters), and the regexps array is a fallback chain — the
      // first regex that splits "well enough" wins — so separate entries would
      // recognize one tier and silently drop the other.
      const cjkNumber = `第[ 　${CJK_NUMBER_DIGITS}][ 　${CJK_NUMBER_CHARS}]*`;
      // Tier 1 — chapter units. Real headings; a title may attach directly
      // (第一章天地初开) or after a separator.
      const chapterUnit = String.raw`[章节節回讲講篇话話](?:[：:、 　\(\)0-9]*[^\n]{0,36})`;
      // Tier 2 — volume/measure-word units. These double as 量词 in prose
      // (第一封信 "the first letter", 第四本书 "the fourth book"), so a title only
      // counts when introduced by a separator (：:、, space, parens) or the line
      // ends — never a bare noun directly after the unit. See issue #4658.
      const volumeUnit = String.raw`[卷本册冊部封](?:[：:、 　\(\)][：:、 　\(\)0-9]*[^\n]{0,36})?`;
      const numberedHeading = String.raw`${cjkNumber}(?:${chapterUnit}|${volumeUnit})(?!\S)`;
      const prefaceHeading = String.raw`(?:楔子|前言|简介|引言|序言|序章|总论|概论|后记|番外篇|番外|外传)(?:[：: 　][^\n]{0,36})?(?!\S)`;
      const englishHeading = String.raw`chapter[\s.]*[0-9]+(?:[：:. 　]+[^\n]{0,50})?(?!\S)`;
      chapterRegexps.push(
        new RegExp(
          String.raw`(?:^|\n)\s*(` +
            [numberedHeading, prefaceHeading, englishHeading].join('|') +
            ')',
          'gui',
        ),
      );
      chapterRegexps.push(
        new RegExp(
          String.raw`(?:^|\n)\s*` +
            '(' +
            [
              String.raw`[一二三四五六七八九十][零〇一二三四五六七八九十百千万]?[：:、 　][^\n]{0,36}(?=\n|$)`,
              String.raw`[0-9]+[^\n]{0,16}(?=\n|$)`,
            ].join('|') +
            ')',
          'gu',
        ),
      );
      return chapterRegexps;
    }

    const chapterKeywords = ['Chapter', 'Part', 'Section', 'Book', 'Volume', 'Act'];

    const numberPattern = String.raw`(?:\d+|(?:[IVXLCDM]{2,}|V|X|L|C|D|M)\b)`;
    const dotNumberPattern = String.raw`\.\d{1,4}`;
    const titlePattern = String.raw`[^\n]{0,50}`;

    const normalChapterPattern = chapterKeywords
      .map(
        (k) =>
          String.raw`${k}\s*(?:${numberPattern}|${dotNumberPattern})(?:[:.\-–—]?\s*${titlePattern})?`,
      )
      .join('|');

    const prefacePattern = PREFACE_KEYWORDS.map(
      (k) => String.raw`${k}(?:[:.\-–—]?\s*${titlePattern})?`,
    ).join('|');

    const combinedPattern = String.raw`(?:^|\n)(${normalChapterPattern}|${prefacePattern})(?=\s|$)`;
    // A Korean or Japanese heading is a whole line of at most 60 characters
    // that doesn't end like a sentence (a single "." or "。"), so prose such as
    // "12화 만에 돌아온 그가 웃었다." or "3장 남았다." stays in the body. Tier 1
    // holds the headings with a unit or keyword, plus the English headings.
    // Tier 2 holds bare numbers, which also number lists in prose. It is
    // tried when tier 1 doesn't split the text, or when tier 1's numbers run
    // in no sequence and tier 2's do (see matchHeadings).
    const line = (headings: string[]) =>
      String.raw`(?=[^\r\n]{1,60}\r?(?:\n|$))(?![^\n]*(?:[^.\n]\.|。)[ \t　]*\r?(?:\n|$))(?:${headings.join('|')})(?=\r?\n|$)`;
    // Tier 2 keeps English keyword headings ("Epilogue: End") too, on one line.
    const englishKeywordLine = String.raw`(?:${PREFACE_KEYWORDS.join('|')})(?:[ \t　:.\-–—][^\n\r]*)?`;
    const cjkHeadingRegexps = (tier1: string[], tier2: string[]) => [
      new RegExp(
        String.raw`(?:^|\n)[ \t　]*(${line(tier1)}|(?:${normalChapterPattern}|${prefacePattern})(?=\s|$))`,
        'gi',
      ),
      new RegExp(String.raw`(?:^|\n)[ \t　]*(${line([...tier2, englishKeywordLine])})`, 'gi'),
    ];
    const episodeHeading = String.raw`episode[ \t　]*\d{1,4}`;
    if (language === 'ko') {
      // Korean web novels head episodes "12화 재회", "제1장", "001. 재회" or
      // "프롤로그" (issue #9222).
      // An optional title after a separator: "12화. 재회", "1회차 (1)".
      const title = String.raw`(?:[ \t　.:\-–—)\]][^\n\r]*)?`;
      // Before the number, a book title, season or volume ("작품명 12화",
      // "1권 : 제1장"). Quotes, colons and brackets mark dialogue and game
      // status windows ("남은 횟수: 3회", "레벨: 1") instead, so a colon
      // follows only a volume.
      const prefixText = String.raw`[^\n\r"'“”‘’「」『』:：\[\]【】]`;
      const prefix = String.raw`${prefixText}{1,30}?[ \t　]+`;
      const volume = String.raw`${prefixText}{0,30}?\d{1,4}[ \t　]*(?:권|부)[ \t　]*[:：][ \t　]*`;
      const special = `(?:${KO_KEYWORD_HEADINGS})${title}`;
      chapterRegexps.push(
        ...cjkHeadingRegexps(
          [
            String.raw`(?:${prefix}|${volume})?#?(?:제[ \t　]*)?\d{1,4}[ \t　]*(?:회차|화|장|회|편)${title}`,
            `${episodeHeading}${title}`,
            special,
          ],
          // A bare number's title can't start with a digit, so "2024. 3. 1"
          // stays a date.
          [
            String.raw`#?\d{1,4}(?:[ \t　.:)\]]+(?![ \t　.:)\]\d])[^\n\r]*)?`,
            String.raw`-[ \t　]*\d{1,4}[ \t　]*-${title}`,
            String.raw`(?![\d#-])${prefix}\d{1,4}`,
            special,
          ],
        ),
      );
    } else if (language === 'ja') {
      // Japanese novels head chapters "第一章", "第1話　異世界へ", "１話",
      // "プロローグ" or "閑話　休日", and older ones number sections with a
      // bare "一", "二" or "一、午后の授業".
      const numeral = '[0-9０-９〇零一二三四五六七八九十百千]';
      const title = String.raw`(?:[ \t　.．:：・、,，「『（(【\-－―—~〜][^\n\r]*)?`;
      const special = `(?:${JA_KEYWORD_HEADINGS})(?:${numeral}{1,6})?${title}`;
      chapterRegexps.push(
        ...cjkHeadingRegexps(
          [
            String.raw`(?:第[ \t　]*${numeral}{1,6}|[0-9０-９]{1,4})[ \t　]*(?:章|話|回|節|部|巻|幕|編|篇|夜)${title}`,
            // "第一の手記": a short noun after の, so "第一の矢が放たれた" is prose.
            String.raw`第${numeral}{1,6}の[^\n\r]{1,4}`,
            `${episodeHeading}${title}`,
            special,
          ],
          // A bare number's title can't start with a numeral, so "一、二、三と
          // 数えた" stays prose.
          [
            String.raw`${numeral}{1,6}(?:[ \t　.．:：、,，)）]+(?![ \t　.．:：、,，)）]|${numeral})[^\n\r]*)?`,
            `[（(【［]${numeral}{1,6}[）)】］]${title}`,
            special,
          ],
        ),
      );
    } else {
      chapterRegexps.push(new RegExp(combinedPattern, 'gi'));
    }

    // Second-tier: bare numbered headings like "1.1The Elements" or "1Building Data"
    // Dotted numbers (1.1, 1.2.3) allow an optional space before the title.
    // Single bare digits (1, 2) require the title to start immediately (no space)
    // to avoid matching footnotes like "1 The Lisp...".
    const numberedHeadingPattern = String.raw`(?:^|\n)(\d+\.\d+(?:\.\d+)* ?[A-Z][^\n]{0,80}|\d+[A-Z][^\n]{0,80})`;
    chapterRegexps.push(new RegExp(numberedHeadingPattern, 'g'));

    return chapterRegexps;
  }

  private async createEpub(chapters: Chapter[], metadata: Metadata): Promise<Blob> {
    await configureZip();
    const { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } = await import('@zip.js/zip.js');
    const { bookTitle, author, language, identifier } = metadata;

    const zipWriter = new ZipWriter(new BlobWriter('application/epub+zip'), {
      extendedTimestamp: false,
    });
    await zipWriter.add('mimetype', new TextReader('application/epub+zip'), zipWriteOptions);

    // Add META-INF/container.xml
    const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
    <container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
      <rootfiles>
        <rootfile full-path="content.opf" media-type="application/oebps-package+xml"/>
      </rootfiles>
    </container>`.trim();

    await zipWriter.add('META-INF/container.xml', new TextReader(containerXml), zipWriteOptions);

    // Create navigation points for TOC
    let isNested = false;
    let navPoints = ``;
    for (let i = 0; i < chapters.length; i++) {
      const id = `chapter${i + 1}`;
      const playOrder = i + 1;
      if (chapters[i]!.isVolume && isNested) {
        navPoints += `</navPoint>\n`;
        isNested = !isNested;
      }
      navPoints +=
        `<navPoint id="navPoint-${id}" playOrder="${playOrder}">\n` +
        `<navLabel><text>${chapters[i]!.title}</text></navLabel>\n` +
        `<content src="./OEBPS/${id}.xhtml" />\n`;
      if (chapters[i]!.isVolume && !isNested) {
        isNested = !isNested;
      } else {
        navPoints += `</navPoint>\n`;
      }
    }
    if (isNested) {
      navPoints += `</navPoint>`;
    }

    // Add NCX file (table of contents)
    const tocNcx = `<?xml version="1.0" encoding="UTF-8"?>
    <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
      <head>
        <meta name="dtb:uid" content="book-id" />
        <meta name="dtb:depth" content="1" />
        <meta name="dtb:totalPageCount" content="0" />
        <meta name="dtb:maxPageNumber" content="0" />
      </head>
      <docTitle>
        <text>${escapeXml(bookTitle)}</text>
      </docTitle>
      <docAuthor>
        <text>${escapeXml(author)}</text>
      </docAuthor>
      <navMap>
        ${navPoints}
      </navMap>
    </ncx>`.trim();

    await zipWriter.add('toc.ncx', new TextReader(tocNcx), zipWriteOptions);

    // Create manifest and spine items
    const manifest = chapters
      .map(
        (_, index) => `
      <item id="chap${index + 1}" href="OEBPS/chapter${index + 1}.xhtml" media-type="application/xhtml+xml"/>
    `,
      )
      .join('\n')
      .trim();

    const spine = chapters
      .map(
        (_, index) => `
      <itemref idref="chap${index + 1}"/>`,
      )
      .join('\n')
      .trim();

    // Add CSS stylesheet
    const css = `
      body { line-height: 1.6; font-size: 1em; font-family: 'Arial', sans-serif; text-align: justify; }
      p { text-indent: 2em; margin: 0; }
    `;

    await zipWriter.add('style.css', new TextReader(css), zipWriteOptions);

    // Add chapter files. Drop each chapter body from the chapters array before
    // zip.js buffers the entry so the full HTML corpus is not retained beside
    // BlobWriter's growing archive (folder TXT import converts many books).
    const encoder = new TextEncoder();
    let lastYield = performance.now();
    for (let i = 0; i < chapters.length; i++) {
      const chapter = chapters[i]!;
      const lang = language;
      const body = chapter.content;
      chapter.content = '';
      const chapterContent = `<?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
        <html xmlns="http://www.w3.org/1999/xhtml" lang="${lang}" xml:lang="${lang}">
          <head>
            <title>${chapter.title}</title>
            <link rel="stylesheet" type="text/css" href="../style.css"/>
          </head>
          <body>${body}</body>
        </html>`.trim();

      // Avoid a Blob round trip for every short chapter. Keep the asynchronous
      // reader for long chapters and yield regularly during main thread imports.
      const now = performance.now();
      const useBlob = chapterContent.length > 64 * 1024 || now - lastYield >= 8;
      if (useBlob) lastYield = now;
      await zipWriter.add(
        `OEBPS/chapter${i + 1}.xhtml`,
        useBlob
          ? new TextReader(chapterContent)
          : new Uint8ArrayReader(encoder.encode(chapterContent)),
        zipWriteOptions,
      );
    }

    const tocManifest = `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`;
    const styleManifest = `<item id="css" href="style.css" media-type="text/css"/>`;

    // Add content.opf file
    const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
      <package xmlns="http://www.idpf.org/2007/opf" unique-identifier="book-id" version="2.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>${escapeXml(bookTitle)}</dc:title>
          <dc:language>${language}</dc:language>
          <dc:creator>${escapeXml(author)}</dc:creator>
          <dc:identifier id="book-id">${identifier}</dc:identifier>
        </metadata>
        <manifest>
          ${manifest}
          ${tocManifest}
          ${styleManifest}
        </manifest>
        <spine toc="ncx">
          ${spine}
        </spine>
      </package>`.trim();

    await zipWriter.add('content.opf', new TextReader(contentOpf), zipWriteOptions);

    return await zipWriter.close();
  }

  private assertStrictUtf8Sample(
    sample: Uint8Array,
    allowStartTrim = false,
    allowEndTrim = false,
  ): void {
    if (sample.includes(0)) {
      throw new Error('invalid utf-8 sample');
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
      decoder.decode(sample);
      return;
    } catch {
      if (!allowStartTrim && !allowEndTrim) {
        throw new Error('invalid utf-8 sample');
      }
      // Sampling may start/end inside a multibyte code point.
      // Retry a few boundary offsets only on truncated edges while keeping most bytes untouched.
      const maxStart = allowStartTrim ? Math.min(3, sample.length - 1) : 0;
      const maxEnd = allowEndTrim ? Math.min(3, sample.length - 1) : 0;
      for (let startOffset = 0; startOffset <= maxStart; startOffset++) {
        for (let endOffset = 0; endOffset <= maxEnd; endOffset++) {
          if (startOffset === 0 && endOffset === 0) continue;
          const end = sample.length - endOffset;
          if (end - startOffset < 16) continue;
          try {
            decoder.decode(sample.subarray(startOffset, end));
            return;
          } catch {
            // continue trying other offsets
          }
        }
      }
      throw new Error('invalid utf-8 sample');
    }
  }

  private isEncodingSupported(encoding: string): boolean {
    try {
      new TextDecoder(encoding);
      return true;
    } catch {
      return false;
    }
  }

  private resolveSupportedEncoding(detectedEncoding: string): string {
    const normalized = detectedEncoding.toLowerCase();
    const candidates = [
      normalized,
      ...(normalized === 'gbk' ? ['gb18030', 'gb2312'] : []),
      ...(normalized === 'gb18030' ? ['gbk', 'gb2312'] : []),
      ...(normalized === 'shift-jis' ? ['shift_jis', 'sjis'] : []),
      ...(normalized === 'utf-16' ? ['utf-16le', 'utf-16be'] : []),
      'utf-8',
    ];

    for (const encoding of candidates) {
      if (this.isEncodingSupported(encoding)) {
        return encoding;
      }
    }
    return 'utf-8';
  }
}

// First non-empty line of pasted or shared text, as a book title.
export const getTextTitle = (text: string): string =>
  (text.split('\n').find((line) => line.trim()) ?? '').trim().slice(0, 80);

// Wrap pasted or shared text as a .txt file for the normal import path. The
// TXT importer titles the book after the file name, so a blank title falls
// back to the text's first line, then to `fallbackTitle`.
export const createTextBookFile = (text: string, title: string, fallbackTitle: string): File => {
  // "Briefing: today" -> "Briefing - today"; trailing dots and spaces are
  // not allowed in Windows file names.
  const name = (title.trim() || getTextTitle(text))
    .replace(/\s*[<>:"/\\|?*\x00-\x1f]+\s*/g, ' - ')
    .slice(0, 80)
    .replace(/^[\s-]+|[\s.-]+$/g, '');
  return new File([text], `${name || fallbackTitle}.txt`, { type: 'text/plain' });
};
