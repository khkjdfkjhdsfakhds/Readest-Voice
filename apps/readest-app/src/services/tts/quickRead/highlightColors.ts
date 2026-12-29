export const QUICK_READ_HIGHLIGHT_COLORS = {
  blue: {
    label: '天空蓝',
    light: [59, 130, 246, 0.2],
    dark: [96, 165, 250, 0.24],
  },
  amber: {
    label: '暖浅黄',
    light: [250, 204, 21, 0.22],
    dark: [250, 204, 21, 0.2],
  },
  green: {
    label: '薄荷绿',
    light: [74, 222, 128, 0.22],
    dark: [74, 222, 128, 0.22],
  },
  pink: {
    label: '柔粉',
    light: [244, 114, 182, 0.2],
    dark: [244, 114, 182, 0.22],
  },
  purple: {
    label: '淡紫',
    light: [167, 139, 250, 0.22],
    dark: [167, 139, 250, 0.24],
  },
} as const;

export type QuickReadHighlightColor = keyof typeof QUICK_READ_HIGHLIGHT_COLORS;

export const isQuickReadHighlightColor = (color: unknown): color is QuickReadHighlightColor =>
  typeof color === 'string' && Object.hasOwn(QUICK_READ_HIGHLIGHT_COLORS, color);
