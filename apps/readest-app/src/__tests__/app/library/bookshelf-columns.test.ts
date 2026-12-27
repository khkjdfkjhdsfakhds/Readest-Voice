import { describe, expect, it } from 'vitest';
import { bookshelfColumns } from '@/app/library/components/BookshelfStream';

describe('bookshelfColumns', () => {
  it('keeps tablet covers similarly sized across rotation and near desktop breakpoints', () => {
    const widths = [800, 1024, 1280, 1535, 1536];
    expect(widths.map((width) => bookshelfColumns(width, true, 3, true))).toEqual([5, 6, 8, 9, 10]);
  });

  it('keeps the compact layout in a tablet split window', () => {
    const widths = [350, 360, 639, 640];
    expect(widths.map((width) => bookshelfColumns(width, true, 6, true))).toEqual([2, 3, 3, 4]);
  });

  it('caps automatic tablet columns at the largest shelf size when zoomed out', () => {
    expect(bookshelfColumns(3200, true, 3, true)).toBe(12);
  });

  it('honors the manual tablet setting across rotation and split windows', () => {
    for (const width of [480, 800, 1280]) {
      expect(bookshelfColumns(width, false, 7, true)).toBe(7);
    }
  });

  it.each([
    // The Xteink S4 is 480 px wide at 219 dpi: three covers there are ~95 px each.
    [350, 2],
    [320, 2],
    // The narrowest common phone width keeps three.
    [360, 3],
    [393, 3],
    [640, 4],
    [768, 6],
    [1280, 8],
    [1536, 12],
  ])('fits %i px with %i columns when automatic', (width, columns) => {
    expect(bookshelfColumns(width, true, 6)).toBe(columns);
  });

  it('keeps the chosen number of columns on a small screen', () => {
    expect(bookshelfColumns(350, false, 3)).toBe(3);
  });
});
