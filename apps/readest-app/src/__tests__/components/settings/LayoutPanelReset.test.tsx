// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

import { DEFAULT_BOOK_LAYOUT, DEFAULT_VIEW_CONFIG } from '@/services/constants';
import type { ViewSettings } from '@/types/book';

/**
 * Layout's Reset must hand every stateful control to resetToDefaults; a setter
 * that is missing leaves its control (and the saved value it drives) unchanged,
 * as happened to Column Gap.
 */

const resetToDefaults = vi.hoisted(() => vi.fn());
const viewSettings = { ...DEFAULT_BOOK_LAYOUT, ...DEFAULT_VIEW_CONFIG } as ViewSettings;

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { isMobileApp: false } }),
}));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (s: string) => s }));
vi.mock('@/hooks/useResetSettings', () => ({ useResetViewSettings: () => resetToDefaults }));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({
    getView: () => null,
    getViewSettings: () => viewSettings,
    getGridInsets: () => null,
    setViewSettings: vi.fn(),
    recreateViewer: vi.fn(),
  }),
}));
vi.mock('@/store/bookDataStore', () => ({ useBookDataStore: () => ({ getBookData: () => null }) }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({ settings: { globalViewSettings: viewSettings } }),
}));
vi.mock('@/helpers/settings', () => ({ saveViewSettings: vi.fn() }));

import LayoutPanel from '@/components/settings/LayoutPanel';

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  resetToDefaults.mockClear();
});

describe('LayoutPanel reset', () => {
  it('resets Column Gap along with the other layout controls', () => {
    let reset: () => void = () => {};
    render(
      <LayoutPanel
        bookKey='book-1'
        onRegisterReset={(fn: () => void) => {
          reset = fn;
        }}
      />,
    );
    reset();
    expect(resetToDefaults).toHaveBeenCalledTimes(1);
    const setters = resetToDefaults.mock.calls[0]![0] as Record<string, unknown>;
    expect(setters['columnGapPx']).toBeTypeOf('function');
  });
});

it('directs tablet readers to Page Turn instead of offering ineffective column limits', () => {
  vi.stubGlobal('__READEST_VOICE_APP_LOCAL', true);
  vi.stubGlobal('screen', { width: 1280, height: 800 });
  vi.stubGlobal('navigator', { userAgent: 'Android' });
  const panel = render(<LayoutPanel bookKey='book-1' onRegisterReset={() => {}} />);
  expect(panel.queryByText('Maximum Number of Columns') === null).toBe(true);
  expect(panel.queryByText('Maximum Column Width') === null).toBe(true);
  expect(panel.getByText('Tips')).toBeTruthy();
  expect(panel.getByText(/Page Turn/)).toBeTruthy();
});

it('resets tablet pagination to automatic without changing the reading flow', async () => {
  vi.stubGlobal('__READEST_VOICE_APP_LOCAL', true);
  vi.stubGlobal('screen', { width: 1280, height: 800 });
  vi.stubGlobal('navigator', { userAgent: 'Android' });
  let reset = () => {};
  const { saveViewSettings } = await import('@/helpers/settings');
  render(
    <LayoutPanel
      bookKey='book-1'
      onRegisterReset={(fn) => {
        reset = fn;
      }}
    />,
  );
  vi.mocked(saveViewSettings).mockClear();
  reset();
  expect(saveViewSettings).toHaveBeenCalledWith(
    {},
    'book-1',
    'tabletPageMode',
    'auto',
    false,
    false,
  );
});
