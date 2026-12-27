import { afterEach, beforeAll, onTestFinished, expect, it, vi } from 'vitest';
import { getCurrentRendererLayout } from '@/hooks/useDuoPose';
import type { BookDoc } from '@/libs/document';
import type { ViewSettings } from '@/types/book';
import type { Renderer } from '@/types/view';
import { applyRendererLayout } from '@/utils/duo';

const html = `<html xmlns="http://www.w3.org/1999/xhtml"><body>
  ${Array.from({ length: 120 }, (_, i) => `<p>第${i}段 ${'平板阅读测试。'.repeat(20)}</p>`).join('')}
</body></html>`;

beforeAll(async () => {
  await import('foliate-js/paginator.js');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  false,
  true,
])('restores tablet layout through split view, portrait and landscape (scrolled=%s)', async (scrolled) => {
  vi.stubGlobal('__READEST_VOICE_APP_LOCAL', true);
  vi.stubGlobal('screen', { width: 1280, height: 820 });
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
  const settings = Object.freeze({
    tabletPageMode: 'auto',
    maxColumnCount: 1,
    maxInlineSize: 640,
    columnGapPx: 24,
    scrolled,
  }) as ViewSettings;
  const el = document.createElement('foliate-paginator') as Renderer;
  const src = URL.createObjectURL(new Blob([html], { type: 'application/xhtml+xml' }));
  onTestFinished(() => {
    el.destroy();
    el.remove();
    URL.revokeObjectURL(src);
  });
  document.body.appendChild(el);
  if (scrolled) el.setAttribute('flow', 'scrolled');
  const resize = (width: number, height: number) => {
    Object.assign(el.style, { width: `${width}px`, height: `${height}px` });
    applyRendererLayout(el, getCurrentRendererLayout(settings, el), undefined);
  };
  resize(1280, 820);
  const stabilized = new Promise((resolve) =>
    el.addEventListener('stabilized', resolve, { once: true }),
  );
  el.open({
    dir: 'ltr',
    sections: [{ load: () => src, unload: () => {}, size: html.length }],
  } as unknown as BookDoc);
  await el.goTo({
    index: 0,
    anchor: (doc) => {
      const range = doc.createRange();
      range.selectNodeContents(doc.querySelectorAll('p')[40]!);
      return range;
    },
  });
  await stabilized;

  const check = (columns: number) => {
    expect(el.scrolled).toBe(scrolled);
    expect(el.columnCount).toBe(columns);
    const paragraph = el.getContents()[0]!.doc.querySelectorAll('p')[40]!;
    // A paragraph can straddle columns. Check the visible fragment itself.
    const visible = Array.from(paragraph.getClientRects()).find((rect) =>
      scrolled
        ? rect.bottom > el.start && rect.top < el.end
        : rect.right > el.start && rect.left < el.end,
    );
    expect(visible).toBeDefined();
    // Allow margins and the gutter, but catch a stale narrow text block.
    expect(visible!.width).toBeGreaterThan((el.clientWidth / columns) * 0.8);
  };
  const landscapeColumns = scrolled ? 1 : 2;
  check(landscapeColumns);
  // Narrow landscape isolates the width cutoff. Portrait is wide enough for two.
  for (const [width, height, columns] of [
    [680, 540, 1],
    [820, 1280, 1],
    [1280, 820, landscapeColumns],
  ] as const) {
    const anchored = new Promise<void>((resolve) => {
      const relocated = (event: Event) => {
        if ((event as CustomEvent).detail.reason !== 'anchor') return;
        el.removeEventListener('relocate', relocated);
        resolve();
      };
      el.addEventListener('relocate', relocated);
    });
    resize(width, height);
    await anchored;
    // Let the paginator's debounced scroll relocation finish between turns.
    await new Promise((resolve) => setTimeout(resolve, 500));
    check(columns);
  }
}, 15000);
