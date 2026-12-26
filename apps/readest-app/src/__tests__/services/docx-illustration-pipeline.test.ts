import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/utils/svg', () => ({ svg2png: vi.fn() }));
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }));
vi.mock('@/libs/storage', () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
  createProgressHandler: vi.fn(),
  batchGetDownloadUrls: vi.fn(),
}));

import { BaseAppService } from '@/services/appService';
import { DocumentLoader } from '@/libs/document';
import { convertToEpub } from '@/services/send/conversion/convertToEpub';
import { ConversionError } from '@/services/send/conversion/types';
import { createTTSNodeFilter } from '@/services/tts/nodeFilter';
import { SectionTimeline, type TimelineSentence } from '@/services/tts/SectionTimeline';
import {
  computeWordOffsets,
  getTextSubRange,
  rangeTextExcludingInert,
} from '@/services/tts/wordHighlight';
import type { Book } from '@/types/book';
import type { BaseDir } from '@/types/system';
import type { ClosableFile } from '@/utils/file';
import { parseSSMLMarks } from '@/utils/ssml';
import { configureZip } from '@/utils/zip';
import * as CFI from 'foliate-js/epubcfi.js';
import { textWalker } from 'foliate-js/text-walker.js';
import { TTS, getSentences } from 'foliate-js/tts.js';

// Valid 1×1 PNG (red pixel) so Mammoth, EPUB packaging, and image loaders handle real raster bytes.
const SAMPLE_PNG_1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0,
  0x1f, 0x00, 0x05, 0x00, 0x01, 0xff, 0x89, 0x99, 0x3d, 0x1d, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
  0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

// Valid minimal JPEG bytes (SOI + APP0 + EOI) for multi-format & magic-byte fallback verification.
const SAMPLE_JPEG_1 = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

// Minimal WebP RIFF/WEBP header (Mammoth has no built-in fallback contentType for .webp).
const SAMPLE_WEBP_1 = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
  0x08, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

const escapeXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface DocxImageSpec {
  id: string;
  fileName: string;
  bytes: Uint8Array;
  alt?: string;
}

type DocxBlock =
  | { type: 'heading'; level?: 1 | 2; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'image'; imageId: string; alt?: string }
  | { type: 'anchoredImage'; imageId: string; alt?: string }
  | { type: 'vmlImage'; imageId: string; alt?: string }
  | { type: 'inlineImageParagraph'; before: string; imageId: string; after: string; alt?: string }
  | { type: 'imageTable'; imageId: string; caption: string; alt?: string };

function drawingRunXml(
  relId: string,
  docPrId: number,
  alt: string,
  mode: 'inline' | 'anchor' = 'inline',
): string {
  const wrapTag = mode === 'anchor' ? 'wp:anchor' : 'wp:inline';
  return `<w:r><w:drawing><${wrapTag} xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
    <wp:extent cx="914400" cy="914400"/>
    <wp:docPr id="${docPrId}" name="Picture ${docPrId}" descr="${escapeXml(alt)}"/>
    <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
        <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:nvPicPr><pic:cNvPr id="${docPrId}" name="Picture ${docPrId}"/><pic:cNvPicPr/></pic:nvPicPr>
          <pic:blipFill><a:blip r:embed="${escapeXml(relId)}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
          <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
        </pic:pic>
      </a:graphicData>
    </a:graphic>
  </${wrapTag}></w:drawing></w:r>`;
}

function vmlImageRunXml(relId: string, alt: string): string {
  return `<w:r><w:pict xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
    <v:shape id="Shape1" style="width:100pt;height:100pt">
      <v:imagedata r:id="${escapeXml(relId)}" o:title="${escapeXml(alt)}"/>
    </v:shape>
  </w:pict></w:r>`;
}

/**
 * Programmatically builds a real, valid OOXML `.docx` zip archive with
 * `[Content_Types].xml`, `_rels/.rels`, `word/document.xml`,
 * `word/_rels/document.xml.rels`, and embedded raster images in `word/media/`.
 */
async function buildRealDocx(blocks: DocxBlock[], images: DocxImageSpec[]): Promise<ArrayBuffer> {
  await configureZip();
  const { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } = await import('@zip.js/zip.js');

  const zipWriter = new ZipWriter(new BlobWriter());

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Default Extension="jpg" ContentType="image/jpeg"/>
  <Default Extension="jpeg" ContentType="image/jpeg"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsItems = images
    .map(
      (img) =>
        `  <Relationship Id="${escapeXml(img.id)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${escapeXml(img.fileName)}"/>`,
    )
    .join('\n');

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${docRelsItems}
</Relationships>`;

  let docPrId = 1;
  const bodyXml = blocks
    .map((block) => {
      if (block.type === 'heading') {
        const style = `Heading${block.level ?? 1}`;
        return `<w:p><w:pPr><w:pStyle w:val="${style}"/></w:pPr><w:r><w:t xml:space="preserve">${escapeXml(block.text)}</w:t></w:r></w:p>`;
      }
      if (block.type === 'paragraph') {
        return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(block.text)}</w:t></w:r></w:p>`;
      }
      if (block.type === 'image') {
        const alt = block.alt ?? images.find((i) => i.id === block.imageId)?.alt ?? '';
        return `<w:p>${drawingRunXml(block.imageId, docPrId++, alt, 'inline')}</w:p>`;
      }
      if (block.type === 'anchoredImage') {
        const alt = block.alt ?? images.find((i) => i.id === block.imageId)?.alt ?? '';
        return `<w:p>${drawingRunXml(block.imageId, docPrId++, alt, 'anchor')}</w:p>`;
      }
      if (block.type === 'vmlImage') {
        const alt = block.alt ?? images.find((i) => i.id === block.imageId)?.alt ?? '';
        return `<w:p>${vmlImageRunXml(block.imageId, alt)}</w:p>`;
      }
      if (block.type === 'imageTable') {
        const alt = block.alt ?? images.find((i) => i.id === block.imageId)?.alt ?? '';
        return `<w:tbl><w:tr><w:tc><w:p>${drawingRunXml(block.imageId, docPrId++, alt, 'inline')}</w:p></w:tc><w:tc><w:p><w:r><w:t xml:space="preserve">${escapeXml(block.caption)}</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
      }
      const alt = block.alt ?? images.find((i) => i.id === block.imageId)?.alt ?? '';
      return `<w:p><w:r><w:t xml:space="preserve">${escapeXml(block.before)}</w:t></w:r>${drawingRunXml(block.imageId, docPrId++, alt, 'inline')}<w:r><w:t xml:space="preserve">${escapeXml(block.after)}</w:t></w:r></w:p>`;
    })
    .join('\n');

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${bodyXml}
  </w:body>
</w:document>`;

  await zipWriter.add('[Content_Types].xml', new TextReader(contentTypes));
  await zipWriter.add('_rels/.rels', new TextReader(rootRels));
  await zipWriter.add('word/document.xml', new TextReader(documentXml));
  await zipWriter.add('word/_rels/document.xml.rels', new TextReader(docRels));
  for (const img of images) {
    await zipWriter.add(`word/media/${img.fileName}`, new Uint8ArrayReader(img.bytes));
  }

  const blob = await zipWriter.close();
  return blob.arrayBuffer();
}

async function unzipEpubBytes(blob: Blob): Promise<Map<string, Uint8Array>> {
  await configureZip();
  const { BlobReader, Uint8ArrayWriter, ZipReader } = await import('@zip.js/zip.js');
  const reader = new ZipReader(new BlobReader(blob));
  const entries = await reader.getEntries();
  const out = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (entry.directory) continue;
    const data = await entry.getData!(new Uint8ArrayWriter());
    out.set(entry.filename, data);
  }
  await reader.close();
  return out;
}

const decodeText = (bytes: Uint8Array | undefined): string =>
  bytes ? new TextDecoder('utf-8').decode(bytes) : '';

/**
 * In-memory FileSystem + AppService that persists raw bytes across a simulated
 * restart without mocking Mammoth, EPUB building, MD5 hashing, or DocumentLoader.
 */
class InMemoryBookAppService extends BaseAppService {
  readonly storedFiles = new Map<string, Uint8Array | string>();
  readonly sourceFiles = new Map<string, { bytes: Uint8Array; name: string; closed: boolean }>();

  private key(path: string, base: BaseDir) {
    return `${base}:${path}`;
  }

  registerSourceDocx(sourcePath: string, name: string, bytes: ArrayBuffer) {
    this.sourceFiles.set(sourcePath, { bytes: new Uint8Array(bytes), name, closed: false });
  }

  protected fs = {
    openFile: async (path: string, base: BaseDir) => {
      const source = this.sourceFiles.get(path);
      if (source) {
        const file = new File([source.bytes.slice()], source.name, {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        }) as ClosableFile;
        file.close = async () => {
          source.closed = true;
        };
        file.open = async () => file;
        return file;
      }
      const persisted = this.storedFiles.get(this.key(path, base));
      if (!persisted) throw new Error(`File not found: ${base}:${path}`);
      const buf =
        typeof persisted === 'string' ? new TextEncoder().encode(persisted) : persisted.slice();
      const name = path.split('/').pop() ?? 'book.epub';
      const file = new File([buf], name, { type: 'application/epub+zip' }) as ClosableFile;
      file.close = async () => undefined;
      file.open = async () => file;
      return file;
    },
    readFile: async (path: string, base: BaseDir, mode: 'text' | 'binary') => {
      const stored = this.storedFiles.get(this.key(path, base));
      if (stored === undefined) {
        return mode === 'text' ? '{}' : new ArrayBuffer(0);
      }
      if (mode === 'text') {
        return typeof stored === 'string' ? stored : new TextDecoder('utf-8').decode(stored);
      }
      if (typeof stored === 'string') {
        return new TextEncoder().encode(stored).buffer;
      }
      return stored.slice().buffer;
    },
    writeFile: async (path: string, base: BaseDir, content: string | ArrayBuffer | File | Blob) => {
      if (typeof content === 'string') {
        this.storedFiles.set(this.key(path, base), content);
      } else if (content instanceof Blob) {
        this.storedFiles.set(this.key(path, base), new Uint8Array(await content.arrayBuffer()));
      } else {
        this.storedFiles.set(this.key(path, base), new Uint8Array(content.slice(0)));
      }
    },
    copyFile: vi.fn(async () => undefined),
    removeFile: async (path: string, base: BaseDir) => {
      this.storedFiles.delete(this.key(path, base));
    },
    readDir: async () => [],
    createDir: async () => undefined,
    removeDir: async () => undefined,
    exists: async (path: string, base: BaseDir) => this.storedFiles.has(this.key(path, base)),
    stats: async (path: string, base: BaseDir) => {
      const stored = this.storedFiles.get(this.key(path, base));
      const size =
        stored === undefined
          ? 0
          : typeof stored === 'string'
            ? new TextEncoder().encode(stored).byteLength
            : stored.byteLength;
      return {
        size,
        mtime: new Date(0),
        atime: new Date(0),
        birthtime: new Date(0),
        isFile: true,
        isDirectory: false,
      };
    },
    resolvePath: (path: string, base: BaseDir) => ({
      baseDir: 0,
      basePrefix: async () => '',
      fp: this.key(path, base),
      base,
    }),
    getURL: (path: string) => path,
    getBlobURL: async () => '',
    getImageURL: async () => '',
    getPrefix: async (base: BaseDir) => `${base}`,
  };

  protected resolvePath() {
    return { baseDir: 0, basePrefix: async () => '', fp: '', base: 'Books' as const };
  }

  async init() {}
  async setCustomRootDir() {}
  async selectDirectory() {
    return '';
  }
  async selectFiles() {
    return [];
  }
  async saveFile() {
    return false;
  }
  async saveImageToGallery() {
    return false;
  }
  async ask() {
    return false;
  }
  async openDatabase() {
    return {} as ReturnType<BaseAppService['openDatabase']>;
  }
  async createWindow() {}
  async getCacheDir() {
    return '';
  }
  async clearWebviewCache() {}
  async showNotification() {}
}

describe('Real DOCX illustrated pipeline (Mammoth → EPUB)', () => {
  it('converts a real DOCX with Chinese paragraphs before and after an embedded PNG into a valid EPUB with embedded image asset and OPF manifest entry', async () => {
    const paraBefore = '第一章开篇。山谷里升起了淡淡的晨雾，微风拂过松林。';
    const paraAfter = '画卷之后，旅人继续向北前行。远方的灯火在暮色中闪烁。';

    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: paraBefore },
        { type: 'image', imageId: 'rIdImg1', alt: '晨雾山谷插图' },
        { type: 'paragraph', text: paraAfter },
      ],
      [{ id: 'rIdImg1', fileName: 'image1.png', bytes: SAMPLE_PNG_1, alt: '晨雾山谷插图' }],
    );

    const converted = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '山谷见闻.docx',
    });

    expect(converted.title).toBe('山谷见闻');
    expect(converted.file.name).toBe('山谷见闻.epub');
    expect(converted.file.type).toBe('application/epub+zip');

    const entries = await unzipEpubBytes(converted.file);
    expect(entries.has('mimetype')).toBe(true);
    expect(entries.has('META-INF/container.xml')).toBe(true);
    expect(entries.has('content.opf')).toBe(true);
    expect(entries.has('OEBPS/chapter1.xhtml')).toBe(true);

    // Embedded PNG asset exists inside OEBPS/images/ and matches original PNG byte-for-byte
    const imageEntryNames = [...entries.keys()].filter((name) =>
      /^OEBPS\/images\/.+\.png$/i.test(name),
    );
    expect(imageEntryNames).toHaveLength(1);
    const embeddedImagePath = imageEntryNames[0]!;
    expect(entries.get(embeddedImagePath)).toEqual(SAMPLE_PNG_1);

    // OPF manifest declares the embedded image and Chinese language
    const opfXml = decodeText(entries.get('content.opf'));
    const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
    expect(opfDoc.getElementsByTagName('parsererror')).toHaveLength(0);
    const manifestItems = Array.from(opfDoc.getElementsByTagName('item'));
    const imageManifestItem = manifestItems.find(
      (item) => item.getAttribute('href') === embeddedImagePath,
    );
    expect(imageManifestItem).toBeDefined();
    expect(imageManifestItem!.getAttribute('media-type')).toBe('image/png');
    expect(
      opfDoc.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'language')[0]?.textContent,
    ).toBe('zh');

    // XHTML chapter is well-formed, references the embedded image (not a data: URI),
    // and preserves exact paragraph order before and after the image
    const chapterXhtml = decodeText(entries.get('OEBPS/chapter1.xhtml'));
    const chapterDoc = new DOMParser().parseFromString(chapterXhtml, 'application/xhtml+xml');
    expect(chapterDoc.getElementsByTagName('parsererror')).toHaveLength(0);

    const imgEl = chapterDoc.querySelector('img');
    expect(imgEl).not.toBeNull();
    const expectedRelativeSrc = embeddedImagePath.replace(/^OEBPS\//, '');
    expect(imgEl!.getAttribute('src')).toBe(expectedRelativeSrc);
    expect(imgEl!.getAttribute('src')).not.toMatch(/^data:/);
    expect(imgEl!.getAttribute('alt')).toBe('晨雾山谷插图');

    // Document order: paraBefore -> <img> -> paraAfter
    const bodyChildren = Array.from(chapterDoc.body.children);
    const beforeIdx = bodyChildren.findIndex((el) => el.textContent?.includes(paraBefore));
    const imgIdx = bodyChildren.findIndex((el) => el.querySelector('img') !== null);
    const afterIdx = bodyChildren.findIndex((el) => el.textContent?.includes(paraAfter));
    expect(beforeIdx).toBeGreaterThanOrEqual(0);
    expect(imgIdx).toBeGreaterThan(beforeIdx);
    expect(afterIdx).toBeGreaterThan(imgIdx);
  });

  it('produces byte-identical EPUBs across repeated conversions and deduplicates identical images', async () => {
    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: '第一段文字，准备展示第一张插图。' },
        { type: 'image', imageId: 'rIdImg1', alt: '重复图一' },
        { type: 'paragraph', text: '中间过渡段落。' },
        { type: 'image', imageId: 'rIdImg2', alt: '重复图二' },
        { type: 'paragraph', text: '结尾段落。' },
      ],
      [
        { id: 'rIdImg1', fileName: 'image1.png', bytes: SAMPLE_PNG_1, alt: '重复图一' },
        { id: 'rIdImg2', fileName: 'image2.png', bytes: SAMPLE_PNG_1, alt: '重复图二' },
      ],
    );

    const first = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '重复图测试.docx',
    });
    const second = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '重复图测试.docx',
    });

    const [bytesA, bytesB] = [
      new Uint8Array(await first.file.arrayBuffer()),
      new Uint8Array(await second.file.arrayBuffer()),
    ];
    expect(bytesA).toEqual(bytesB);

    const entries = await unzipEpubBytes(first.file);
    const imageEntryNames = [...entries.keys()].filter((name) => /^OEBPS\/images\//.test(name));
    expect(imageEntryNames).toHaveLength(1);

    const chapterDoc = new DOMParser().parseFromString(
      decodeText(entries.get('OEBPS/chapter1.xhtml')),
      'application/xhtml+xml',
    );
    const imgs = Array.from(chapterDoc.querySelectorAll('img'));
    expect(imgs).toHaveLength(2);
    expect(imgs[0]!.getAttribute('src')).toBe(imgs[1]!.getAttribute('src'));
    expect(imgs[0]!.getAttribute('alt')).toBe('重复图一');
    expect(imgs[1]!.getAttribute('alt')).toBe('重复图二');
  });

  it('embeds multiple image formats including WebP omitted from Content_Types via magic-byte sniffing and preserves heading TOC', async () => {
    const docxBytes = await buildRealDocx(
      [
        { type: 'heading', level: 1, text: '第一章 江南春色' },
        {
          type: 'inlineImageParagraph',
          before: '小桥流水人家，',
          imageId: 'rIdJpeg',
          after: '烟雨朦胧。',
          alt: '江南水乡',
        },
        { type: 'image', imageId: 'rIdWebp', alt: '古镇全景' },
        { type: 'paragraph', text: '尾声缓缓落下。' },
      ],
      [
        { id: 'rIdJpeg', fileName: 'photo.jpg', bytes: SAMPLE_JPEG_1, alt: '江南水乡' },
        // Intentionally not listed in [Content_Types].xml — Mammoth yields null contentType.
        { id: 'rIdWebp', fileName: 'scene.webp', bytes: SAMPLE_WEBP_1, alt: '古镇全景' },
      ],
    );

    const converted = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '江南.docx',
    });
    const entries = await unzipEpubBytes(converted.file);

    const jpgPath = [...entries.keys()].find((n) => /^OEBPS\/images\/.+\.jpg$/.test(n));
    const webpPath = [...entries.keys()].find((n) => /^OEBPS\/images\/.+\.webp$/.test(n));
    expect(jpgPath).toBeDefined();
    expect(webpPath).toBeDefined();
    expect(entries.get(jpgPath!)).toEqual(SAMPLE_JPEG_1);
    expect(entries.get(webpPath!)).toEqual(SAMPLE_WEBP_1);

    const opfXml = decodeText(entries.get('content.opf'));
    expect(opfXml).toContain(`href="${jpgPath}" media-type="image/jpeg"`);
    expect(opfXml).toContain(`href="${webpPath}" media-type="image/webp"`);

    const ncxXml = decodeText(entries.get('toc.ncx'));
    expect(ncxXml).toContain('第一章 江南春色');
  });

  it('allows an image-only DOCX while rejecting truly empty DOCX inputs', async () => {
    const imageOnlyDocx = await buildRealDocx(
      [{ type: 'image', imageId: 'rIdImg1', alt: '纯图页' }],
      [{ id: 'rIdImg1', fileName: 'scan.png', bytes: SAMPLE_PNG_1, alt: '纯图页' }],
    );
    const converted = await convertToEpub({
      kind: 'docx',
      bytes: imageOnlyDocx,
      fileName: '纯图扫描.docx',
    });
    const entries = await unzipEpubBytes(converted.file);
    expect([...entries.keys()].some((n) => /^OEBPS\/images\/.+\.png$/.test(n))).toBe(true);

    await expect(
      convertToEpub({ kind: 'docx', bytes: new ArrayBuffer(0), fileName: 'empty.docx' }),
    ).rejects.toThrow(ConversionError);

    const blankBodyDocx = await buildRealDocx([], []);
    await expect(
      convertToEpub({ kind: 'docx', bytes: blankBodyDocx, fileName: 'blank.docx' }),
    ).rejects.toThrow(ConversionError);
  });

  it('gracefully skips a zero-byte image without breaking conversion or trailing Chinese paragraphs', async () => {
    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: '空图前面的段落。' },
        { type: 'image', imageId: 'rIdEmpty', alt: '损坏占位图' },
        { type: 'image', imageId: 'rIdGood', alt: '正常插图' },
        { type: 'paragraph', text: '正常插图后面的段落。' },
      ],
      [
        { id: 'rIdEmpty', fileName: 'empty.png', bytes: new Uint8Array(0), alt: '损坏占位图' },
        { id: 'rIdGood', fileName: 'good.png', bytes: SAMPLE_PNG_1, alt: '正常插图' },
      ],
    );

    const converted = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '容错测试.docx',
    });
    const entries = await unzipEpubBytes(converted.file);
    const embeddedImages = [...entries.keys()].filter((n) => /^OEBPS\/images\//.test(n));
    expect(embeddedImages).toHaveLength(1);
    expect(entries.get(embeddedImages[0]!)).toEqual(SAMPLE_PNG_1);

    const { book } = await new DocumentLoader(converted.file).open();
    const doc = await book.sections[0]!.createDocument();
    // Broken image has no empty src="" attribute; good image resolves cleanly
    const imgs = Array.from(doc.querySelectorAll('img'));
    expect(imgs.some((el) => el.getAttribute('src') === '')).toBe(false);
    expect(
      imgs.some((el) => el.getAttribute('src') === embeddedImages[0]!.replace(/^OEBPS\//, '')),
    ).toBe(true);
    expect(doc.body.textContent).toContain('空图前面的段落。');
    expect(doc.body.textContent).toContain('正常插图后面的段落。');
  });
});

describe('Real DOCX import persistence and simulated restart reload', () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let blobRegistry: Map<string, Blob>;

  beforeEach(() => {
    let nextId = 0;
    blobRegistry = new Map();
    URL.createObjectURL = (blob: Blob) => {
      const url = `blob:docx-test/${nextId++}`;
      blobRegistry.set(url, blob);
      return url;
    };
    URL.revokeObjectURL = (url: string) => {
      blobRegistry.delete(url);
    };
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it('imports a real illustrated DOCX into Books storage, then reloads intact images and text after a simulated restart (cold & snapshot)', async () => {
    const paraBefore = '重逢之前的清晨，院子里的桂花刚刚开放。';
    const paraAfter = '看过照片以后，大家相视一笑，继续聊起了往事。';

    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: paraBefore },
        { type: 'image', imageId: 'rIdImg1', alt: '桂花院落旧照' },
        { type: 'paragraph', text: paraAfter },
      ],
      [{ id: 'rIdImg1', fileName: 'courtyard.png', bytes: SAMPLE_PNG_1, alt: '桂花院落旧照' }],
    );

    const appService = new InMemoryBookAppService();
    const sourcePath = '/Users/reader/Documents/桂花旧事.docx';
    appService.registerSourceDocx(sourcePath, '桂花旧事.docx', docxBytes);

    const library: Book[] = [];
    const imported = await appService.importBook(sourcePath, library);

    expect(imported).not.toBeNull();
    expect(imported!.format).toBe('EPUB');
    expect(imported!.originalFilename).toBe('桂花旧事.docx');
    expect(appService.sourceFiles.get(sourcePath)!.closed).toBe(true);

    // Persisted under Books/<hash>/*.epub (never copied raw .docx)
    const persistedEpubEntry = [...appService.storedFiles.entries()].find(([key]) =>
      /^Books:.*\.epub$/.test(key),
    );
    expect(persistedEpubEntry).toBeDefined();
    const persistedBytes = persistedEpubEntry![1] as Uint8Array;
    expect(persistedBytes.byteLength).toBeGreaterThan(0);

    // Embedded cover extracted automatically from the manifest image
    const persistedCoverEntry = [...appService.storedFiles.entries()].find(([key]) =>
      /^Books:.*\/cover\.png$/.test(key),
    );
    expect(persistedCoverEntry).toBeDefined();
    expect(persistedCoverEntry![1]).toEqual(SAMPLE_PNG_1);

    // --- Simulate full app restart: discard all live objects & blob URLs ---
    blobRegistry.clear();
    const reopenedFile = new File([persistedBytes.slice()], 'reopened.epub', {
      type: 'application/epub+zip',
    });

    const firstReopen = await new DocumentLoader(reopenedFile).open();
    expect(firstReopen.format).toBe('EPUB');
    expect(firstReopen.book.sections).toHaveLength(1);
    expect(typeof firstReopen.epubSnapshot).toBe('string');

    // Render path (Loader.loadReplaced): <img src="images/..."> resolves to a blob URL with exact PNG bytes
    const section = firstReopen.book.sections[0] as unknown as {
      load: () => Promise<string>;
      loadContent: () => Promise<string | undefined>;
      createDocument: () => Promise<Document>;
    };
    await section.load();
    const renderedHtml = await section.loadContent();
    expect(renderedHtml).toBeTruthy();

    const renderedDoc = new DOMParser().parseFromString(renderedHtml!, 'application/xhtml+xml');
    expect(renderedDoc.getElementsByTagName('parsererror')).toHaveLength(0);
    const renderedImg = renderedDoc.querySelector('img');
    expect(renderedImg).not.toBeNull();
    const blobUrl = renderedImg!.getAttribute('src')!;
    expect(blobUrl).toMatch(/^blob:/);
    const imgBlob = blobRegistry.get(blobUrl);
    expect(imgBlob).toBeDefined();
    expect(new Uint8Array(await imgBlob!.arrayBuffer())).toEqual(SAMPLE_PNG_1);
    expect(renderedDoc.body.textContent).toContain(paraBefore);
    expect(renderedDoc.body.textContent).toContain(paraAfter);

    // Cover remains readable after restart
    const reloadedCover = await firstReopen.book.getCover();
    expect(reloadedCover).not.toBeNull();
    expect(new Uint8Array(await reloadedCover!.arrayBuffer())).toEqual(SAMPLE_PNG_1);

    // --- Second restart using saved epubSnapshot fast-path ---
    const snapshotReopen = await new DocumentLoader(reopenedFile, {
      epubSnapshot: firstReopen.epubSnapshot,
    }).open();
    expect(snapshotReopen.format).toBe('EPUB');
    expect(snapshotReopen.book.sections).toHaveLength(1);
    const snapDoc = await snapshotReopen.book.sections[0]!.createDocument();
    expect(snapDoc.querySelector('img')?.getAttribute('alt')).toBe('桂花院落旧照');
    expect(snapDoc.body.textContent).toContain(paraBefore);
    expect(snapDoc.body.textContent).toContain(paraAfter);
  });
});

describe('Real DOCX → EPUB → TTS sentence segmentation & mark sync around images', () => {
  const ttsNodeFilter = createTTSNodeFilter();

  async function convertAndOpenDocxDocument(
    blocks: DocxBlock[],
    images: DocxImageSpec[],
    fileName = 'tts-illustrated.docx',
  ): Promise<{ doc: Document; language: string }> {
    const docxBytes = await buildRealDocx(blocks, images);
    const converted = await convertToEpub({ kind: 'docx', bytes: docxBytes, fileName });
    // Re-read from raw persisted bytes to mirror reopened EPUB state
    const rawEpubBytes = new Uint8Array(await converted.file.arrayBuffer());
    const reopened = new File([rawEpubBytes], converted.file.name, {
      type: 'application/epub+zip',
    });
    const { book } = await new DocumentLoader(reopened).open();
    const doc = await book.sections[0]!.createDocument();
    const rawLang = book.metadata.language;
    const language = Array.isArray(rawLang) ? (rawLang[0] ?? 'zh') : rawLang || 'zh';
    return { doc, language };
  }

  function collectLiveTTSMarks(doc: Document, primaryLang: string) {
    const highlightedRanges: Range[] = [];
    const tts = new TTS(
      doc,
      textWalker,
      ttsNodeFilter,
      (range: Range) => highlightedRanges.push(range),
      'sentence',
    );
    const blocks: Array<{
      ssml: string;
      marks: ReturnType<typeof parseSSMLMarks>['marks'];
      rangeTexts: string[];
    }> = [];

    let ssml = tts.start();
    while (ssml) {
      const { marks } = parseSSMLMarks(ssml, primaryLang);
      const rangeTexts: string[] = [];
      for (const mark of marks) {
        const range = tts.setMark(mark.name);
        expect(range).toBeDefined();
        expect(range!.collapsed).toBe(false);
        rangeTexts.push(range!.toString());
      }
      blocks.push({ ssml, marks, rangeTexts });
      ssml = tts.next();
    }
    return { tts, blocks, highlightedRanges };
  }

  it('extracts clean Chinese marks and synchronized highlight ranges across paragraphs before and after a block image', async () => {
    const { doc, language } = await convertAndOpenDocxDocument(
      [
        { type: 'paragraph', text: '第一段第一句。第一段第二句！' },
        { type: 'image', imageId: 'rIdImg1', alt: '中间插图不应被朗读' },
        { type: 'paragraph', text: '插图后第一句。插图后第二句？' },
      ],
      [{ id: 'rIdImg1', fileName: 'mid.png', bytes: SAMPLE_PNG_1, alt: '中间插图不应被朗读' }],
    );

    expect(language.startsWith('zh')).toBe(true);

    const { tts, blocks, highlightedRanges } = collectLiveTTSMarks(doc, language);
    expect(blocks).toHaveLength(2);

    const allMarkTexts = blocks.flatMap((b) => b.marks.map((m) => m.text));
    const allRangeTexts = blocks.flatMap((b) => b.rangeTexts);
    const expected = ['第一段第一句。', '第一段第二句！', '插图后第一句。', '插图后第二句？'];

    expect(allMarkTexts).toEqual(expected);
    expect(allRangeTexts).toEqual(expected);
    for (const block of blocks) {
      let lastOffset = -1;
      for (const mark of block.marks) {
        expect(mark.language.startsWith('zh')).toBe(true);
        expect(mark.offset).toBeGreaterThan(lastOffset);
        lastOffset = mark.offset;
      }
    }

    // Timeline enumeration matches live TTS ranges 1:1 across the image gap
    const timelineSentences: TimelineSentence[] = [
      ...getSentences(doc, textWalker, ttsNodeFilter, 'sentence'),
    ].map((s) => ({ ...s, text: s.range.toString() }));
    expect(timelineSentences.map((s) => s.text)).toEqual(expected);
    expect(timelineSentences.map((s) => s.blockIndex)).toEqual([0, 0, 1, 1]);

    const timeline = new SectionTimeline(timelineSentences, language, 'voxcpm2_girl_sweet');
    expect(highlightedRanges.map((r) => timeline.indexOfRange(r))).toEqual([0, 1, 2, 3]);

    // Step forward and backward across the embedded image boundary via nextMark / prevMark
    const stepHighlights: string[] = [];
    const navTts = new TTS(
      doc,
      textWalker,
      ttsNodeFilter,
      (range: Range) => stepHighlights.push(range.toString()),
      'sentence',
    );
    navTts.start();
    navTts.setMark('0'); // 第一段第一句。
    navTts.nextMark(true); // 第一段第二句！
    const afterImgSsml = navTts.nextMark(true); // crosses image -> 插图后第一句。
    expect(afterImgSsml).toBeTruthy();
    expect(parseSSMLMarks(afterImgSsml!, language).marks.map((m) => m.text)).toEqual([
      '插图后第一句。',
      '插图后第二句？',
    ]);
    const backBeforeImgSsml = navTts.prevMark(true); // crosses image backward -> 第一段第二句！
    expect(backBeforeImgSsml).toBeTruthy();
    expect(stepHighlights).toEqual([
      '第一段第一句。',
      '第一段第二句！',
      '插图后第一句。',
      '第一段第二句！',
    ]);

    // Start TTS directly from a selection inside the trailing paragraph after the image
    const trailingSentenceRange = timelineSentences[3]!.range.cloneRange();
    const fromSsml = tts.from(trailingSentenceRange);
    expect(fromSsml).toBeTruthy();
    expect(parseSSMLMarks(fromSsml!, language).marks.map((m) => m.text)).toEqual([
      '插图后第二句？',
    ]);
  });

  it('handles leading, consecutive, and trailing image-only paragraphs without stalling or skipping text', async () => {
    const { doc, language } = await convertAndOpenDocxDocument(
      [
        { type: 'image', imageId: 'rIdImg1', alt: '卷首图' },
        { type: 'paragraph', text: '开头正文句子。' },
        { type: 'image', imageId: 'rIdImg1', alt: '连图一' },
        { type: 'image', imageId: 'rIdImg2', alt: '连图二' },
        { type: 'paragraph', text: '结尾正文句子。' },
        { type: 'image', imageId: 'rIdImg2', alt: '卷尾图' },
      ],
      [
        { id: 'rIdImg1', fileName: 'img1.png', bytes: SAMPLE_PNG_1, alt: '图一' },
        { id: 'rIdImg2', fileName: 'img2.jpg', bytes: SAMPLE_JPEG_1, alt: '图二' },
      ],
    );

    const { blocks } = collectLiveTTSMarks(doc, language);
    expect(blocks.flatMap((b) => b.marks.map((m) => m.text))).toEqual([
      '开头正文句子。',
      '结尾正文句子。',
    ]);
    expect(blocks.flatMap((b) => b.rangeTexts)).toEqual(['开头正文句子。', '结尾正文句子。']);
  });

  it('handles inline images inside Chinese paragraphs (both sentence-boundary and mid-sentence) and keeps word highlight sub-ranges valid', async () => {
    const { doc, language } = await convertAndOpenDocxDocument(
      [
        {
          type: 'inlineImageParagraph',
          before: '图前一句。',
          imageId: 'rIdImg1',
          after: '图后一句。',
          alt: '行内图一',
        },
        {
          type: 'inlineImageParagraph',
          before: '小明看到了一幅',
          imageId: 'rIdImg1',
          after: '非常美丽的画卷。',
          alt: '行内图二',
        },
      ],
      [{ id: 'rIdImg1', fileName: 'inline.png', bytes: SAMPLE_PNG_1, alt: '行内图' }],
    );

    const { blocks, highlightedRanges } = collectLiveTTSMarks(doc, language);
    expect(blocks.flatMap((b) => b.marks.map((m) => m.text))).toEqual([
      '图前一句。',
      '图后一句。',
      '小明看到了一幅非常美丽的画卷。',
    ]);
    expect(blocks.flatMap((b) => b.rangeTexts)).toEqual([
      '图前一句。',
      '图后一句。',
      '小明看到了一幅非常美丽的画卷。',
    ]);

    // Verify word-level highlight sub-range slicing works cleanly across the mid-sentence <img>
    const spanningRange = highlightedRanges[2]!;
    const cleanText = rangeTextExcludingInert(spanningRange);
    expect(cleanText).toBe('小明看到了一幅非常美丽的画卷。');

    const offsets = computeWordOffsets(cleanText, ['小明', '一幅', '非常', '画卷']);
    expect(offsets.every((o) => o !== null)).toBe(true);
    const subTexts = offsets.map((o) =>
      getTextSubRange(spanningRange, o!.start, o!.end)?.toString(),
    );
    expect(subTexts).toEqual(['小明', '一幅', '非常', '画卷']);
  });

  it('does not crash when TTS starts on an image-only DOCX with no text', async () => {
    const { doc } = await convertAndOpenDocxDocument(
      [{ type: 'image', imageId: 'rIdImg1', alt: '纯图' }],
      [{ id: 'rIdImg1', fileName: 'only.png', bytes: SAMPLE_PNG_1, alt: '纯图' }],
    );

    const tts = new TTS(doc, textWalker, ttsNodeFilter, vi.fn(), 'sentence');
    expect(tts.start()).toBeUndefined();
    expect([...getSentences(doc, textWalker, ttsNodeFilter, 'sentence')]).toEqual([]);
  });

  it('persists an EPUB CFI after an embedded image and resumes TTS at the exact trailing sentence after restart', async () => {
    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: '开篇第一句。开篇第二句。' },
        { type: 'image', imageId: 'rIdImg1', alt: '中段插图' },
        { type: 'paragraph', text: '恢复点前一句。这里是重启后要继续朗读的句子！' },
      ],
      [{ id: 'rIdImg1', fileName: 'resume.png', bytes: SAMPLE_PNG_1, alt: '中段插图' }],
    );

    const converted = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '续读测试.docx',
    });
    const persistedBytes = new Uint8Array(await converted.file.arrayBuffer());

    // Session 1: locate trailing sentence after image and persist its EPUB CFI
    const fileSession1 = new File([persistedBytes.slice()], 'book.epub', {
      type: 'application/epub+zip',
    });
    const session1 = await new DocumentLoader(fileSession1).open();
    const doc1 = await session1.book.sections[0]!.createDocument();
    const sentences1 = [...getSentences(doc1, textWalker, ttsNodeFilter, 'sentence')];
    expect(sentences1.map((s) => s.range.toString())).toEqual([
      '开篇第一句。',
      '开篇第二句。',
      '恢复点前一句。',
      '这里是重启后要继续朗读的句子！',
    ]);
    const savedCfi = CFI.joinIndir(
      session1.book.sections[0]!.cfi,
      CFI.fromRange(sentences1[3]!.range),
    );
    expect(CFI.isCFI.test(savedCfi)).toBe(true);

    // Session 2 (after restart): reload persisted bytes, resolve CFI, and resume TTS from it
    const fileSession2 = new File([persistedBytes.slice()], 'book.epub', {
      type: 'application/epub+zip',
    });
    const session2 = await new DocumentLoader(fileSession2).open();
    const resolved = session2.book.resolveCFI!(savedCfi);
    expect(resolved).not.toBeNull();
    expect(resolved!.index).toBe(0);

    const doc2 = await session2.book.sections[resolved!.index]!.createDocument();
    const restoredRange = resolved!.anchor!(doc2) as Range;
    expect(restoredRange.toString()).toBe('这里是重启后要继续朗读的句子！');

    const tts2 = new TTS(doc2, textWalker, ttsNodeFilter, vi.fn(), 'sentence');
    tts2.start();
    const resumedSsml = tts2.from(restoredRange);
    expect(resumedSsml).toBeTruthy();
    expect(parseSSMLMarks(resumedSsml!, 'zh').marks.map((m) => m.text)).toEqual([
      '这里是重启后要继续朗读的句子！',
    ]);
  });

  it('extracts floating wp:anchor images, legacy VML pict images, XML-escaped alt text, and images inside tables without breaking TTS order', async () => {
    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: '浮动插图之前的文字。' },
        { type: 'anchoredImage', imageId: 'rIdAnchor', alt: '图<1> & "浮动画"' },
        { type: 'paragraph', text: '传统插图之前的文字。' },
        { type: 'vmlImage', imageId: 'rIdVml', alt: '传统矢量包装图' },
        { type: 'imageTable', imageId: 'rIdAnchor', caption: '表格配文第一句。表格配文第二句！' },
        { type: 'paragraph', text: '全文最后一句。' },
      ],
      [
        { id: 'rIdAnchor', fileName: 'anchor.png', bytes: SAMPLE_PNG_1 },
        { id: 'rIdVml', fileName: 'vml.jpg', bytes: SAMPLE_JPEG_1 },
      ],
    );

    const converted = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '复杂排版插图.docx',
    });
    const entries = await unzipEpubBytes(converted.file);
    const pngPaths = [...entries.keys()].filter((n) => /^OEBPS\/images\/.+\.png$/.test(n));
    const jpgPaths = [...entries.keys()].filter((n) => /^OEBPS\/images\/.+\.jpg$/.test(n));
    expect(pngPaths).toHaveLength(1);
    expect(jpgPaths).toHaveLength(1);

    const { book } = await new DocumentLoader(converted.file).open();
    const doc = await book.sections[0]!.createDocument();
    const imgs = Array.from(doc.querySelectorAll('img'));
    expect(imgs).toHaveLength(3);
    expect(imgs[0]!.getAttribute('src')).toBe(pngPaths[0]!.replace(/^OEBPS\//, ''));
    expect(imgs[0]!.getAttribute('alt')).toBe('图<1> & "浮动画"');
    expect(imgs[1]!.getAttribute('src')).toBe(jpgPaths[0]!.replace(/^OEBPS\//, ''));
    expect(imgs[2]!.getAttribute('src')).toBe(pngPaths[0]!.replace(/^OEBPS\//, ''));

    const { blocks } = collectLiveTTSMarks(doc, 'zh');
    expect(blocks.flatMap((b) => b.marks.map((m) => m.text))).toEqual([
      '浮动插图之前的文字。',
      '传统插图之前的文字。',
      '表格配文第一句。',
      '表格配文第二句！',
      '全文最后一句。',
    ]);
  });

  it('P2-04: prioritizes actual magic-byte image sniffing over mislabeled image/* MIME types in DOCX', async () => {
    // Real PNG bytes mislabeled as .jpg (image/jpeg) and real JPEG bytes mislabeled as .png (image/png).
    const docxBytes = await buildRealDocx(
      [
        { type: 'paragraph', text: '误标后缀的插图测试。' },
        { type: 'image', imageId: 'rIdMislabeledPng', alt: '伪装成JPG的PNG' },
        { type: 'image', imageId: 'rIdMislabeledJpg', alt: '伪装成PNG的JPG' },
      ],
      [
        { id: 'rIdMislabeledPng', fileName: 'fake-extension.jpg', bytes: SAMPLE_PNG_1 },
        { id: 'rIdMislabeledJpg', fileName: 'fake-extension.png', bytes: SAMPLE_JPEG_1 },
      ],
    );

    const converted = await convertToEpub({
      kind: 'docx',
      bytes: docxBytes,
      fileName: '误标图片格式.docx',
    });
    const entries = await unzipEpubBytes(converted.file);
    const opf = decodeText(entries.get('content.opf'));

    const pngPaths = [...entries.keys()].filter((n) => /^OEBPS\/images\/.+\.png$/.test(n));
    const jpgPaths = [...entries.keys()].filter((n) => /^OEBPS\/images\/.+\.jpg$/.test(n));
    expect(pngPaths).toHaveLength(1);
    expect(jpgPaths).toHaveLength(1);

    // The .png entry MUST actually hold the PNG magic-byte payload, and .jpg MUST hold the JPEG payload!
    expect(entries.get(pngPaths[0]!)).toEqual(SAMPLE_PNG_1);
    expect(entries.get(jpgPaths[0]!)).toEqual(SAMPLE_JPEG_1);

    expect(opf).toContain(`href="${pngPaths[0]!}"`);
    expect(opf).toContain(`media-type="image/png"`);
    expect(opf).toContain(`href="${jpgPaths[0]!}"`);
    expect(opf).toContain(`media-type="image/jpeg"`);
  });
});
