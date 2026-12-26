// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import daisyuiThemes from '@/styles/daisyui-themes';
import { getDefaultThemeColor, themes, themeVariables } from '@/styles/themes';
import { getThemeCode } from '@/utils/style';

describe('Readest Voice isolated built-in paper theme', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.__READEST_IS_EINK;
    delete window.__READEST_VOICE_APP_LOCAL;
    document.documentElement.removeAttribute('data-theme');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    localStorage.clear();
    delete window.__READEST_IS_EINK;
    delete window.__READEST_VOICE_APP_LOCAL;
    document.documentElement.removeAttribute('data-theme');
  });

  it('registers built-in paper theme with exact light/dark palettes without modifying upstream default theme', () => {
    // Upstream default theme stays at index 0 with untouched colors.
    const defaultTheme = themes[0]!;
    expect(defaultTheme.name).toBe('default');
    expect(defaultTheme.colors.light['base-100']).toBe('#ffffff');
    expect(defaultTheme.colors.light['base-content']).toBe('#171717');
    expect(defaultTheme.colors.light.primary).toBe('#0066cc');
    expect(defaultTheme.colors.dark['base-100']).toBe('#222222');
    expect(defaultTheme.colors.dark['base-content']).toBe('#e0e0e0');
    expect(defaultTheme.colors.dark.primary).toBe('#77bbee');

    // Isolated paper theme registered alongside built-in themes.
    const paperTheme = themes.find((t) => t.name === 'paper');
    expect(paperTheme).toBeDefined();
    expect(paperTheme!.label).toBe('Paper');
    expect(paperTheme!.colors.light['base-100']).toBe('#f8f9fa');
    expect(paperTheme!.colors.light['base-content']).toBe('#1d1d1f');
    expect(paperTheme!.colors.light.primary).toBe('#2563eb');
    expect(paperTheme!.colors.dark['base-100']).toBe('#1c1c1e');
    expect(paperTheme!.colors.dark['base-content']).toBe('#d1d5db');
    expect(paperTheme!.colors.dark.primary).toBe('#60a5fa');
  });

  it('emits [data-theme="paper-light"] and [data-theme="paper-dark"] via daisyui-themes plugin', () => {
    const addBase = vi.fn();
    daisyuiThemes.handler({ addBase } as never);
    const base = Object.assign({}, ...addBase.mock.calls.map(([styles]) => styles)) as Record<
      string,
      Record<string, string>
    >;

    const paperTheme = themes.find((t) => t.name === 'paper')!;
    expect(paperTheme).toBeDefined();
    expect(base['[data-theme="paper-light"]']).toEqual(
      themeVariables(paperTheme.colors.light, 'light'),
    );
    expect(base['[data-theme="paper-dark"]']).toEqual(
      themeVariables(paperTheme.colors.dark, 'dark'),
    );
  });

  it('selects paper by default only in Voice builds, preserving default in standard builds and contrast on e-ink', () => {
    expect(getDefaultThemeColor()).toBe('default');

    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    expect(getDefaultThemeColor()).toBe('paper');

    window.__READEST_IS_EINK = true;
    expect(getDefaultThemeColor()).toBe('contrast');
  });

  it('resolves getThemeCode to paper light/dark palettes in Voice builds and respects saved user themeColor', () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');

    localStorage.setItem('themeMode', 'light');
    expect(getThemeCode()).toMatchObject({
      bg: '#f8f9fa',
      fg: '#1d1d1f',
      primary: '#2563eb',
      isDarkMode: false,
    });

    localStorage.setItem('themeMode', 'dark');
    expect(getThemeCode()).toMatchObject({
      bg: '#1c1c1e',
      fg: '#d1d5db',
      primary: '#60a5fa',
      isDarkMode: true,
    });

    // User-picked themeColor overrides Voice default.
    localStorage.setItem('themeColor', 'sepia');
    localStorage.setItem('themeMode', 'light');
    expect(getThemeCode()).toMatchObject({
      bg: '#f1e8d0',
      fg: '#5b4636',
      primary: '#008b8b',
      isDarkMode: false,
    });
  });

  it('initializes themeStore to paper in Voice builds, respects saved user choice, and resets scopes back to paper', async () => {
    vi.stubEnv('NEXT_PUBLIC_VOICE_APP_LOCAL', 'true');
    vi.resetModules();

    const { useThemeStore } = await import('@/store/themeStore');
    const initial = useThemeStore.getState();
    expect(initial.themeColor).toBe('paper');
    expect(initial.readerThemeColor).toBe('paper');
    expect(initial.themeCode).toMatchObject({
      bg: '#f8f9fa',
      fg: '#1d1d1f',
      primary: '#2563eb',
    });

    // User switches to sepia, then resets theme scopes -> returns to paper in Voice build.
    initial.setThemeColor('sepia');
    expect(useThemeStore.getState().themeColor).toBe('sepia');
    expect(localStorage.getItem('themeColor')).toBe('sepia');

    useThemeStore.getState().resetThemeScopes();
    expect(useThemeStore.getState().themeColor).toBe('paper');
    expect(useThemeStore.getState().readerThemeColor).toBe('paper');
    expect(localStorage.getItem('themeColor')).toBe('paper');
    expect(document.documentElement.getAttribute('data-theme')).toBe('paper-light');

    // Fresh store init with persisted user themeColor respects user's saved theme.
    localStorage.setItem('themeColor', 'nord');
    vi.resetModules();
    const { useThemeStore: reloadedStore } = await import('@/store/themeStore');
    expect(reloadedStore.getState().themeColor).toBe('nord');
  });
});
