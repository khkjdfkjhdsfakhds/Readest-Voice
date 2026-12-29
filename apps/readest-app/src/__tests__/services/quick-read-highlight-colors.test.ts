import { describe, expect, it } from 'vitest';
import { QUICK_READ_HIGHLIGHT_COLORS } from '@/services/tts/quickRead/highlightColors';
import { normalizeQuickReadSettings } from '@/services/tts/quickRead/settings';

type RGB = readonly [number, number, number];
type RGBA = readonly [number, number, number, number];
const composited = (background: RGB, [r, g, b, alpha]: RGBA): RGB => [
  r * alpha + background[0] * (1 - alpha),
  g * alpha + background[1] * (1 - alpha),
  b * alpha + background[2] * (1 - alpha),
];
const luminance = (rgb: RGB) => {
  const linear = (c: number) =>
    c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
};
const contrast = (text: RGB, background: RGB) => {
  const values = [luminance(text), luminance(background)];
  return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
};

describe('Quick Read external highlight presets', () => {
  it('defaults to amber and accepts only the five spec colors', () => {
    expect(normalizeQuickReadSettings(null)).toMatchObject({
      diskCacheEnabled: true,
      quickReadHighlightColor: 'amber',
    });
    expect(Object.keys(QUICK_READ_HIGHLIGHT_COLORS)).toEqual([
      'amber',
      'blue',
      'green',
      'pink',
      'purple',
    ]);
    for (const color of Object.keys(QUICK_READ_HIGHLIGHT_COLORS)) {
      expect(
        normalizeQuickReadSettings({ quickReadHighlightColor: color }).quickReadHighlightColor,
      ).toBe(color);
    }
    expect(
      normalizeQuickReadSettings({ quickReadHighlightColor: 'constructor' })
        .quickReadHighlightColor,
    ).toBe('amber');
  });
  it.each(
    Object.entries(QUICK_READ_HIGHLIGHT_COLORS),
  )('%s preserves 4.5:1 on reference light and dark reading surfaces', (_, palette) => {
    const reference: Array<{ mode: 'light' | 'dark'; text: RGB; bg: RGB }> = [
      { mode: 'light', text: [0, 0, 0], bg: [255, 255, 255] },
      { mode: 'light', text: [31, 41, 55], bg: [249, 250, 251] },
      { mode: 'light', text: [51, 51, 51], bg: [245, 241, 231] },
      { mode: 'dark', text: [255, 255, 255], bg: [18, 18, 18] },
      { mode: 'dark', text: [229, 231, 235], bg: [32, 33, 36] },
      { mode: 'dark', text: [224, 224, 224], bg: [41, 42, 45] },
    ];
    for (const { mode, text, bg } of reference) {
      const [fill, border] = palette[mode];
      expect(fill[3]).toBeLessThanOrEqual(0.26);
      expect(border[3]).toBeGreaterThan(fill[3]);
      expect(contrast(composited(text, fill), composited(bg, fill))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
