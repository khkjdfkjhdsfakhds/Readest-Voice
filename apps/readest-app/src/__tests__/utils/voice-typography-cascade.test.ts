// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tinycolor from 'tinycolor2';
import { BlobReader, TextWriter, ZipReader } from '@zip.js/zip.js';
import { TxtToEpubConverter } from '@/utils/txt';
import { buildEpub } from '@/services/send/conversion/buildEpub';
import { getDefaultViewSettings } from '@/services/settingsService';
import {
  getBaseFontFamily,
  getBaseFontSize,
  getFontFamilies,
  getOverlayerBlendMode,
  getStyles,
  getThemeCode,
  transformStylesheet,
} from '@/utils/style';
import type { ViewSettings } from '@/types/book';
import type { FileSystem } from '@/types/system';

async function extractStyleCssFromEpub(epubBlob: Blob): Promise<string> {
  const reader = new ZipReader(new BlobReader(epubBlob));
  try {
    const entries = await reader.getEntries();
    const cssEntry = entries.find((e) => e.filename.endsWith('style.css'));
    if (!cssEntry || !('getData' in cssEntry) || !cssEntry.getData) {
      throw new Error('style.css not found in generated EPUB');
    }
    return await cssEntry.getData(new TextWriter());
  } finally {
    await reader.close();
  }
}

function makeVoiceViewSettings() {
  return getDefaultViewSettings({
    fs: {} as FileSystem,
    isMobile: false,
    isDesktopApp: true,
    isEink: false,
    isAppDataSandbox: false,
  });
}

function mountBookDocument(bookCss: string, readestCss: string, bodyHtml: string) {
  document.head.innerHTML = '';
  document.body.innerHTML = bodyHtml;
  document.body.className = 'paginated-mode theme-light';
  document.documentElement.lang = 'zh-CN';

  const bookStyle = document.createElement('style');
  bookStyle.id = 'book-style';
  bookStyle.textContent = bookCss;
  document.head.appendChild(bookStyle);

  const readestStyle = document.createElement('style');
  readestStyle.id = 'readest-style';
  readestStyle.textContent = readestCss;
  document.head.appendChild(readestStyle);
}

/**
 * Resolve numeric line-height in px from computed `line-height` and `font-size`,
 * supporting unitless multipliers (e.g. "1.85") as well as pixel values ("37px").
 */
function resolveLineHeightPx(computed: CSSStyleDeclaration): number {
  const fontSizePx = parseFloat(computed.fontSize);
  const raw = computed.lineHeight.trim();
  if (raw.endsWith('px')) return parseFloat(raw);
  const multiplier = parseFloat(raw);
  return Number.isFinite(multiplier) ? multiplier * fontSizePx : NaN;
}

describe('Readest Voice typography cascade across real TXT, DOCX, and EPUB styles', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    localStorage.clear();
    localStorage.setItem('themeMode', 'light');
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15',
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    localStorage.clear();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.body.className = '';
  });

  it('enforces PingFang SC, 17px, and 1.85 (~31.45px) line-height over real TXT converter style.css', async () => {
    const txtContent =
      '第一章 起始\n\n这是一个用于测试中文排版效果的段落。\n\n第二段继续测试行高与段间距。';
    const txtFile = new File([txtContent], '《排版测试》.txt', { type: 'text/plain' });
    const converted = await new TxtToEpubConverter().convert({ file: txtFile });
    const rawTxtCss = await extractStyleCssFromEpub(converted.file);

    // Sanity-check that the TXT converter really emits Arial + 1.6 line-height + margin 0.
    expect(rawTxtCss).toContain("font-family: 'Arial', sans-serif");
    expect(rawTxtCss).toContain('line-height: 1.6');

    const vs = makeVoiceViewSettings();
    const themeCode = getThemeCode();
    const transformedBookCss = transformStylesheet(rawTxtCss, 1200, 900, false, false);
    const readestCss = getStyles(vs, themeCode);

    expect(getBaseFontFamily(vs).startsWith('"PingFang SC"')).toBe(true);
    expect(getBaseFontSize(vs)).toBe(17);
    expect(readestCss).toContain('--sans-serif: "PingFang SC"');
    expect(readestCss).toContain('font-size: 17px !important');
    expect(readestCss).toContain('font-family: var(--sans-serif) !important');
    expect(readestCss).toContain('line-height: 1.85');
    expect(readestCss).toContain('margin-top: 0.85em');
    expect(readestCss).toContain('margin-bottom: 0.85em');
    expect(readestCss).toContain('text-indent: 2em');
    // overrideLayout is false -> layout rules do NOT force !important
    expect(readestCss).not.toContain('line-height: 1.85 !important');

    mountBookDocument(
      transformedBookCss,
      readestCss,
      '<p id="body-p">这是一个用于测试中文排版效果的段落。</p>',
    );

    const bodyStyle = getComputedStyle(document.body);
    const pStyle = getComputedStyle(document.getElementById('body-p')!);

    expect(bodyStyle.fontFamily).toContain('PingFang SC');
    expect(bodyStyle.fontSize).toBe('17px');
    expect(pStyle.fontSize).toBe('17px');
    expect(resolveLineHeightPx(pStyle)).toBeCloseTo(31.45, 1);
    expect(parseFloat(pStyle.marginTop)).toBeGreaterThan(0);
    expect(parseFloat(pStyle.marginBottom)).toBeGreaterThan(0);
    expect(parseFloat(pStyle.textIndent)).toBeGreaterThan(0);
  });

  it('enforces PingFang SC, 17px, ~31.45px line-height over real DOCX/buildEpub CSS while keeping code blocks monospace and illustrations clean', async () => {
    const docxEpub = await buildEpub(
      [
        {
          title: 'DOCX 文档测试',
          html: [
            '<h1>第一章 标题</h1>',
            '<p id="docx-p">这是一段从 Word 文档转换而来的中文正文。</p>',
            '<pre id="docx-pre"><code id="docx-code">const x = 42;</code></pre>',
            '<figure id="docx-fig"><img id="docx-img" src="images/pic.png" alt="插图" /></figure>',
          ].join('\n'),
        },
      ],
      {
        title: 'DOCX 文档测试',
        author: '测试作者',
        language: 'zh-CN',
        identifier: 'test-docx-1',
      },
    );
    const rawDocxCss = await extractStyleCssFromEpub(docxEpub);

    // Sanity-check that buildEpub emits -apple-system + 1.6 line-height.
    expect(rawDocxCss).toContain('line-height: 1.6');
    expect(rawDocxCss).toContain('-apple-system');

    const vs = makeVoiceViewSettings();
    const themeCode = getThemeCode();
    const transformedBookCss = transformStylesheet(rawDocxCss, 1440, 900, false, false);
    const readestCss = getStyles(vs, themeCode);

    mountBookDocument(
      transformedBookCss,
      readestCss,
      [
        '<h1 id="docx-h1">第一章 标题</h1>',
        '<p id="docx-p">这是一段从 Word 文档转换而来的中文正文。</p>',
        '<pre id="docx-pre"><code id="docx-code">const x = 42;</code></pre>',
        '<figure id="docx-fig"><img id="docx-img" src="images/pic.png" alt="插图" /></figure>',
      ].join('\n'),
    );

    const bodyStyle = getComputedStyle(document.body);
    const pStyle = getComputedStyle(document.getElementById('docx-p')!);
    const codeStyle = getComputedStyle(document.getElementById('docx-code')!);
    const imgStyle = getComputedStyle(document.getElementById('docx-img')!);

    // Body prose gets PingFang SC, 17px, 31.45px line-height.
    expect(bodyStyle.fontFamily).toContain('PingFang SC');
    expect(pStyle.fontSize).toBe('17px');
    expect(resolveLineHeightPx(pStyle)).toBeCloseTo(31.45, 1);

    // Code blocks stay monospace (NOT overridden to PingFang SC).
    expect(codeStyle.fontFamily).toContain('Consolas');
    expect(codeStyle.fontFamily).not.toContain('PingFang SC');

    // Illustrations stay clean (overrideLayout: false -> no forced margin/aspect corruption).
    expect(imgStyle.maxWidth).toBe('100%');
    expect(imgStyle.objectFit).toBe('contain');
  });

  it('overrides publisher serif font and small body size in an illustrated EPUB without stomping layout', () => {
    const epubCss = `
      html { font-family: "Times New Roman", serif; font-size: 15px; }
      body { font-family: Georgia, serif; line-height: 1.4; }
      p { font-family: "Songti SC", serif; font-size: 14px; }
      pre, code { font-family: "Courier New", monospace; }
      figure { margin: 1.5em 0; text-align: center; }
      figure img { max-width: 100%; height: auto; }
    `;

    const vs = makeVoiceViewSettings();
    const themeCode = getThemeCode();
    const transformedBookCss = transformStylesheet(epubCss, 1440, 900, false, false);
    const readestCss = getStyles(vs, themeCode);

    mountBookDocument(
      transformedBookCss,
      readestCss,
      [
        '<p id="epub-p">插图轻小说正文段落。</p>',
        '<code id="epub-code">let speed = 1.3;</code>',
        '<figure id="epub-fig"><img id="epub-img" alt="cover" /></figure>',
      ].join('\n'),
    );

    const bodyStyle = getComputedStyle(document.body);
    const pStyle = getComputedStyle(document.getElementById('epub-p')!);
    const codeStyle = getComputedStyle(document.getElementById('epub-code')!);
    const figStyle = getComputedStyle(document.getElementById('epub-fig')!);

    expect(bodyStyle.fontFamily).toContain('PingFang SC');
    // Body paragraph gets 17px and 1.85 (~31.45px) line-height even when EPUB specifies 14px.
    expect(pStyle.fontSize).toBe('17px');
    expect(resolveLineHeightPx(pStyle)).toBeCloseTo(31.45, 1);
    // Monospace code stays monospace.
    expect(codeStyle.fontFamily).toContain('Consolas');
    // Figure layout authored by the EPUB survives because overrideLayout is false.
    expect(figStyle.textAlign).toBe('center');
  });

  it('maintains accessible sentence highlight contrast for #3b82f6 on paper theme in both light (multiply) and dark (screen) modes', () => {
    const vs = makeVoiceViewSettings();
    const highlightHex = vs.ttsHighlightOptions.color;
    const opacity = vs.highlightOpacity; // 0.4
    expect(highlightHex).toBe('#3b82f6');

    const blend = (bgHex: string, fgHex: string, mode: 'multiply' | 'screen') => {
      const bg = tinycolor(bgHex).toRgb();
      const hl = tinycolor(fgHex).toRgb();
      const mixChannel = (b: number, h: number) => {
        const blended = mode === 'multiply' ? (b * h) / 255 : 255 - ((255 - b) * (255 - h)) / 255;
        return Math.round((1 - opacity) * b + opacity * blended);
      };
      return tinycolor({
        r: mixChannel(bg.r, hl.r),
        g: mixChannel(bg.g, hl.g),
        b: mixChannel(bg.b, hl.b),
      }).toHexString();
    };

    // Light paper theme (#f8f9fa bg / #1d1d1f fg) with multiply blend mode
    localStorage.setItem('themeMode', 'light');
    const lightTheme = getThemeCode();
    const lightMode = getOverlayerBlendMode({ isDarkMode: false, isBwEink: false });
    expect(lightMode).toBe('multiply');
    const lightHighlightedBg = blend(lightTheme.bg, highlightHex, 'multiply');
    expect(tinycolor.readability(lightTheme.fg, lightHighlightedBg)).toBeGreaterThanOrEqual(7);

    // Dark paper theme (#1c1c1e bg / #d1d5db fg) with screen blend mode
    localStorage.setItem('themeMode', 'dark');
    const darkTheme = getThemeCode();
    const darkMode = getOverlayerBlendMode({ isDarkMode: true, isBwEink: false });
    expect(darkMode).toBe('screen');
    const darkHighlightedBg = blend(darkTheme.bg, highlightHex, 'screen');
    expect(tinycolor.readability(darkTheme.fg, darkHighlightedBg)).toBeGreaterThanOrEqual(4.5);
  });

  it('emits unquoted generic sans-serif and scaled 18.75px body font for Android mobile Voice defaults', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 15; M098FE) AppleWebKit/537.36 Chrome/130.0 Mobile',
      configurable: true,
    });
    Object.defineProperty(navigator, 'platform', {
      value: 'Linux armv8l',
      configurable: true,
    });
    try {
      const mobileVs = getDefaultViewSettings({
        fs: {} as FileSystem,
        isMobile: true,
        isAndroidApp: true,
        isDesktopApp: false,
        isEink: false,
        isAppDataSandbox: true,
      });
      const css = getStyles(mobileVs, getThemeCode());
      expect(getBaseFontFamily(mobileVs).startsWith('sans-serif, ')).toBe(true);
      expect(css).toContain('--sans-serif: sans-serif, ');
      expect(css).not.toContain('--sans-serif: "sans-serif"');
      expect(css).toContain('font-size: 18.75px !important');
      expect(css).toContain('font-family: var(--sans-serif) !important');
    } finally {
      if (originalPlatform) {
        Object.defineProperty(navigator, 'platform', originalPlatform);
      }
    }
  });

  it('tolerates partial ViewSettings with missing font fields in getFontFamilies and getBaseFontFamily', () => {
    const partialSettings = {
      defaultFont: undefined,
      serifFont: undefined,
      sansSerifFont: 'sans-serif',
      monospaceFont: '',
      defaultCJKFont: undefined,
    } as unknown as ViewSettings;

    const families = getFontFamilies(partialSettings);
    expect(families.serif).not.toContain('undefined');
    expect(families.sans.startsWith('sans-serif, ')).toBe(true);
    expect(getBaseFontFamily(partialSettings).startsWith('sans-serif, ')).toBe(true);
  });
});
