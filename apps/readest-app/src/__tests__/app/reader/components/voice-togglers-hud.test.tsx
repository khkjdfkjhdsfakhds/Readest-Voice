// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  appService: { isMobile: false },
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: h.appService }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

vi.mock('@/hooks/useResponsiveSize', () => ({
  useResponsiveSize: (size: number) => size,
}));

import SidebarToggler from '@/app/reader/components/SidebarToggler';
import NotebookToggler from '@/app/reader/components/NotebookToggler';
import { useNotebookStore } from '@/store/notebookStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';

describe('SidebarToggler & NotebookToggler HUD dismissal in Voice mode', () => {
  beforeEach(() => {
    delete window.__READEST_VOICE_APP_LOCAL;
    h.appService.isMobile = false;
    useReaderStore.setState({
      hoveredBookKey: null,
      hudLockedBookKey: null,
      bottomBarTab: '',
    });
    useSidebarStore.setState({
      sideBarBookKey: 'book-a',
      isSideBarVisible: false,
      isSideBarPinned: false,
    });
    useNotebookStore.setState({
      isNotebookVisible: false,
      isNotebookPinned: false,
    });
  });

  afterEach(() => {
    cleanup();
    delete window.__READEST_VOICE_APP_LOCAL;
  });

  it('dismisses locked Voice HUD when clicking SidebarToggler or NotebookToggler', () => {
    window.__READEST_VOICE_APP_LOCAL = true;

    render(
      <>
        <SidebarToggler bookKey='book-a' />
        <NotebookToggler bookKey='book-a' />
      </>,
    );

    act(() => {
      useReaderStore.getState().openLockedHud('book-a');
      useReaderStore.getState().setBottomBarTab('font');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Sidebar' }));
    expect(useSidebarStore.getState().isSideBarVisible).toBe(true);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useReaderStore.getState().bottomBarTab).toBe('');

    act(() => {
      useReaderStore.getState().openLockedHud('book-a');
      useReaderStore.getState().setBottomBarTab('theme');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Notebook' }));
    expect(useNotebookStore.getState().isNotebookVisible).toBe(true);
    expect(useReaderStore.getState().hoveredBookKey).toBeNull();
    expect(useReaderStore.getState().hudLockedBookKey).toBeNull();
    expect(useReaderStore.getState().bottomBarTab).toBe('');
  });

  it('preserves upstream non-Voice desktop behavior (does not dismiss hovered HUD on desktop)', () => {
    render(
      <>
        <SidebarToggler bookKey='book-a' />
        <NotebookToggler bookKey='book-a' />
      </>,
    );

    act(() => useReaderStore.getState().setHoveredBookKey('book-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Sidebar' }));
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');

    fireEvent.click(screen.getByRole('button', { name: 'Notebook' }));
    expect(useReaderStore.getState().hoveredBookKey).toBe('book-a');

    // Mobile non-Voice NotebookToggler still clears hoveredBookKey
    h.appService.isMobile = true;
    fireEvent.click(screen.getByRole('button', { name: 'Notebook' }));
    expect(useReaderStore.getState().hoveredBookKey).toBe('');
  });
});
