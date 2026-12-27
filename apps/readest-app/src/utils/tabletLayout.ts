import type { ViewSettings } from '@/types/book';

export const TABLET_LAYOUT_DELAY_MS = 150;

export interface TabletLayoutContext {
  tablet?: boolean;
  fixed?: boolean;
  multiPane?: boolean;
  pageHeight?: number;
}

export const usesTabletLayout = (
  settings: ViewSettings | null | undefined,
  { tablet, fixed, multiPane }: TabletLayoutContext,
) => !!tablet && !!settings && !settings.vertical && !fixed && !multiPane;

// Legacy mobile defaults used 1, while 2 was an explicit selection.
export const getTabletPageMode = (settings: ViewSettings) =>
  settings.tabletPageMode ?? (settings.maxColumnCount === 2 ? 'two' : 'auto');
