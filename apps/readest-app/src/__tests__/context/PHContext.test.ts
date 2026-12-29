import posthog, { type CaptureResult } from 'posthog-js';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  delete window.__READEST_VOICE_APP_LOCAL;
});

it('skips PostHog in Windows Voice even with production consent', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0)');
  window.__READEST_VOICE_APP_LOCAL = true;
  localStorage.setItem('readest-telemetry-decision', 'opt-in');
  const init = vi.spyOn(posthog, 'init');

  const { initPostHog } = await import('@/context/PHContext');
  initPostHog();

  expect(init).not.toHaveBeenCalled();
});

it('sends page addresses without what comes after the path', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_HOST', 'https://analytics.test');
  vi.stubGlobal('fetch', async () => new Response('{}'));
  localStorage.setItem('readest-telemetry-decision', 'opt-in');
  window.history.replaceState(null, '', '/reader?ids=private#private');
  const events: CaptureResult[] = [];
  posthog.on('eventCaptured', (event: CaptureResult) => events.push(event));

  const { initPostHog } = await import('@/context/PHContext');
  initPostHog();
  posthog.capture('test', { note: 'why? #1' });

  const event = events.find((e) => e.event === 'test')!;
  expect(event.properties).toMatchObject({
    $current_url: `${window.location.origin}/reader`,
    $session_entry_url: `${window.location.origin}/reader`,
    note: 'why? #1',
  });
  posthog.identify('someone');
  expect(events.map((e) => e.event)).toContain('$identify');
  expect(JSON.stringify(events)).not.toContain('private');
  vi.unstubAllGlobals();
});
