import { useState } from 'react';
import VoiceDesktopFooterBar from '@/app/reader/components/footerbar/VoiceDesktopFooterBar';
import { page } from 'vitest/browser';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SideBar from '@/app/reader/components/sidebar/SideBar';
import { useSidebarStore } from '@/store/sidebarStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useThemeStore } from '@/store/themeStore';
import { useSettingsStore } from '@/store/settingsStore';

vi.mock(import('@/utils/voiceTablet'), async (importOriginal) => ({
  ...(await importOriginal()),
  isVoiceAndroidTablet: () => true,
}));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: { isMobile: true, isAndroidApp: true } }),
}));
vi.mock('@/app/reader/components/sidebar/BookMenu', () => ({ default: () => null }));
vi.mock('@/app/reader/components/sidebar/BookCard', () => ({ default: () => null }));
vi.mock('@/app/reader/components/sidebar/SearchBar', () => ({ default: () => null }));
vi.mock('@/app/reader/components/sidebar/Content', () => ({
  default: () => <div>Chapter one</div>,
}));

afterEach(async () => {
  cleanup();
  useSidebarStore.setState(useSidebarStore.getInitialState());
  useSettingsStore.setState(useSettingsStore.getInitialState());
  useBookDataStore.setState(useBookDataStore.getInitialState());
  await page.viewport(1920, 1080);
});

it('opens over the page despite a saved desktop pin and closes without changing it', async () => {
  await page.viewport(1200, 800);
  const { settings } = useSettingsStore.getState();
  const globalReadSettings = {
    ...settings.globalReadSettings,
    isSideBarPinned: true,
    sideBarWidth: '45%',
  };
  useSettingsStore.setState({ settings: { ...settings, globalReadSettings } });
  useBookDataStore.setState({
    booksData: {
      book: { book: { title: 'Book' }, bookDoc: { metadata: { language: 'en' } } } as never,
    },
  });
  useSidebarStore.setState({ sideBarBookKey: 'book-0' });
  const theme = useThemeStore.getState();
  useThemeStore.setState({ systemUIVisible: true, statusBarHeight: 32 });
  const { container } = render(<SideBar />);
  expect(screen.queryByRole('navigation')).toBeNull();
  act(() => useSidebarStore.getState().setSideBarVisible(true));
  const drawer = screen.getByRole('navigation', { name: 'Sidebar' });
  expect(parseFloat(drawer.style.paddingTop)).toBeGreaterThanOrEqual(32);
  act(() => useThemeStore.setState(theme));
  expect(getComputedStyle(drawer).position).toBe('fixed');
  expect(drawer.getBoundingClientRect().width).toBeLessThanOrEqual(420);
  await page.viewport(390, 500);
  expect(drawer.getBoundingClientRect().width).toBeLessThanOrEqual(342);
  expect(drawer.getBoundingClientRect().width).toBeGreaterThanOrEqual(260);
  expect(screen.queryByTitle('Pin Sidebar')).toBeNull();
  fireEvent.click(screen.getByTitle('Close'));
  expect(drawer.isConnected).toBe(false);
  act(() => useSidebarStore.getState().setSideBarVisible(true));
  fireEvent.click(container.querySelector('.overlay')!);
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(useSettingsStore.getState().settings.globalReadSettings.isSideBarPinned).toBe(true);
});

function ReadingControls() {
  const [tab, setTab] = useState('');
  return (
    <VoiceDesktopFooterBar
      bookKey='book-0'
      actionTab={tab}
      onSetActionTab={setTab}
      isVisible
      forceMobileLayout
      gridInsets={{ top: 0, right: 0, bottom: 0, left: 0 }}
      progressFraction={0}
      progressValid={false}
      onSpeakText={vi.fn()}
      navigationHandlers={{
        onPrevPage: vi.fn(),
        onNextPage: vi.fn(),
        onPrevSection: vi.fn(),
        onNextSection: vi.fn(),
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onProgressChange: vi.fn(),
      }}
    />
  );
}

it.each([
  'Typography',
  'Theme',
  'Page Turn',
])('keeps %s scrollable above the dock in a short split window', async (name) => {
  await page.viewport(390, 300);
  const { container } = render(<ReadingControls />);
  const button = screen.getByRole('button', { name });
  fireEvent.click(button);
  const panel = container.querySelector<HTMLElement>('[data-voice-footer-popover]')!;
  expect(panel.getBoundingClientRect().height).toBeLessThanOrEqual(150);
  expect(panel.getBoundingClientRect().width).toBeLessThanOrEqual(390);
  expect(getComputedStyle(panel).overflowY).toBe('auto');
  container.style.setProperty('--cell-navigation-bar-bottom', '40px');
  expect(panel.getBoundingClientRect().height).toBeLessThanOrEqual(110);
  expect(panel.clientHeight).toBeGreaterThan(0);
  await page.viewport(390, 210);
  expect(panel.clientHeight).toBeGreaterThanOrEqual(48);
  panel.scrollTop = panel.scrollHeight;
  expect(panel.scrollTop + panel.clientHeight).toBeGreaterThanOrEqual(panel.scrollHeight - 1);
  fireEvent.keyDown(button, { key: 'Escape' });
  expect(panel.isConnected).toBe(false);
});
