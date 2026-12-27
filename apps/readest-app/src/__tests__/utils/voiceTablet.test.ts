// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isVoiceAndroidTablet } from '@/utils/voiceTablet';
import type { ViewSettings } from '@/types/book';
import { getRendererLayout, isRendererSpread } from '@/utils/duo';

beforeEach(() => {
  vi.stubGlobal('__READEST_VOICE_APP_LOCAL', true);
  vi.stubGlobal('navigator', { userAgent: 'Android' });
  vi.stubGlobal('screen', { width: 1280, height: 600 });
  vi.stubGlobal('innerWidth', 1280);
  vi.stubGlobal('innerHeight', 800);
});
afterEach(() => vi.unstubAllGlobals());

const defaults = { maxColumnCount: 1, maxInlineSize: 640, columnGapPx: 24 } as ViewSettings;
const layout = (width: number, settings = defaults) =>
  getRendererLayout(settings, 'off', width, null, {
    tablet: isVoiceAndroidTablet(),
    pageHeight: window.innerHeight,
  });

it('uses the available reading area for automatic spreads without changing saved defaults', () => {
  expect(isRendererSpread(defaults, layout(1280), 'off', false, 1280)).toBe(true);
  expect(layout(720).maxColumnCount).toBe(1);
  vi.stubGlobal('innerHeight', 1400);
  expect(layout(1000).maxColumnCount).toBe(1);
  expect(defaults.maxColumnCount).toBe(1);
});

it('widens existing scroll mode to the pane while leaving vertical and comparison views alone', () => {
  const scroll = { ...defaults, scrolled: true };
  expect(layout(1280, scroll)).toMatchObject({ maxColumnCount: 1, maxInlineSize: 1280 });
  expect(layout(480, scroll).maxInlineSize).toBe(480);
  expect(layout(1280, { ...defaults, vertical: true }).maxColumnCount).toBe(1);
  expect(
    getRendererLayout(scroll, 'off', 1280, null, { tablet: true, multiPane: true }).maxInlineSize,
  ).toBe(640);
  expect(
    getRendererLayout(defaults, 'off', 1280, null, { tablet: true, pageHeight: 800, fixed: true })
      .maxColumnCount,
  ).toBe(1);
});

it('keeps explicit choices across narrow windows and recognizes legacy double columns', () => {
  const single = { ...defaults, tabletPageMode: 'single' as const };
  const two = { ...defaults, tabletPageMode: 'two' as const };
  expect(layout(1280, single).maxColumnCount).toBe(1);
  expect(layout(560, two).maxColumnCount).toBe(1);
  vi.stubGlobal('innerHeight', 1280);
  expect(layout(820, two).maxColumnCount).toBe(2);
  expect(layout(820, { ...defaults, maxColumnCount: 2 }).maxColumnCount).toBe(2);
  vi.stubGlobal('screen', { width: 599, height: 1280 });
  expect(layout(1280, two).maxColumnCount).toBe(1);
  vi.stubGlobal('screen', { width: 1440, height: 900 });
  vi.stubGlobal('navigator', { userAgent: 'Macintosh' });
  expect(layout(1440, two).maxColumnCount).toBe(1);
});

it('keeps the saved layout when a caller supplies no tablet context', () => {
  expect(getRendererLayout(defaults, 'off', 1280, null)).toMatchObject({
    maxColumnCount: 1,
    maxInlineSize: 640,
  });
});

it('keeps tablet preferences when Android reports the split window as the same screen', () => {
  const display = { width: 1280, height: 800 };
  vi.stubGlobal('screen', display);
  expect(isVoiceAndroidTablet()).toBe(true);
  display.width = 470;
  expect(isVoiceAndroidTablet()).toBe(true);
  expect(layout(470, { ...defaults, maxColumnCount: 2 }).maxColumnCount).toBe(1);
});

it('recognizes a tablet cold-started in a tiny window from its Android display', () => {
  vi.stubGlobal('screen', { width: 430, height: 800 });
  vi.stubGlobal('__READEST_VOICE_TABLET', true);
  expect(isVoiceAndroidTablet()).toBe(true);
  expect(layout(430, { ...defaults, maxColumnCount: 2 }).maxColumnCount).toBe(1);
});

it('fits a legacy multi-column choice to two pages on a wide portrait tablet', () => {
  vi.stubGlobal('innerHeight', 1400);
  expect(layout(901, { ...defaults, maxColumnCount: 3 })).toMatchObject({
    maxColumnCount: 2,
    maxInlineSize: 451,
  });
});
