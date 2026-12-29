export const QUICK_READ_HIGHLIGHT_COLORS = {
  amber: {
    label: '浅琥珀黄',
    light: [
      [253, 224, 71, 0.24],
      [217, 119, 6, 0.55],
    ],
    dark: [
      [250, 204, 21, 0.2],
      [251, 191, 36, 0.5],
    ],
  },
  blue: {
    label: '天空蓝',
    light: [
      [147, 197, 253, 0.26],
      [37, 99, 235, 0.52],
    ],
    dark: [
      [96, 165, 250, 0.22],
      [147, 197, 253, 0.5],
    ],
  },
  green: {
    label: '薄荷绿',
    light: [
      [134, 239, 172, 0.24],
      [22, 163, 74, 0.5],
    ],
    dark: [
      [74, 222, 128, 0.2],
      [134, 239, 172, 0.48],
    ],
  },
  pink: {
    label: '柔粉',
    light: [
      [249, 168, 212, 0.24],
      [219, 39, 119, 0.48],
    ],
    dark: [
      [244, 114, 182, 0.2],
      [249, 168, 212, 0.48],
    ],
  },
  purple: {
    label: '淡紫',
    light: [
      [196, 181, 253, 0.26],
      [124, 58, 237, 0.5],
    ],
    dark: [
      [167, 139, 250, 0.22],
      [196, 181, 253, 0.5],
    ],
  },
} as const;

export type QuickReadHighlightColor = keyof typeof QUICK_READ_HIGHLIGHT_COLORS;

export const isQuickReadHighlightColor = (color: unknown): color is QuickReadHighlightColor =>
  typeof color === 'string' && Object.hasOwn(QUICK_READ_HIGHLIGHT_COLORS, color);
