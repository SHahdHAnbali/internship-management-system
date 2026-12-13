import {
  DemoNetworkBlockedError,
  installDemoNetworkGuard,
  isDemoRequestAllowed,
} from './demoNetworkGuard';

const ORIGIN = 'https://demo.example';

describe('the demo network policy', () => {
  it.each([
    ['/assets/index-abc.js'],
    ['/i18n/ar.json'],
    ['/fonts/NotoSansArabic-Regular.ttf'],
    ['/brand/progineer-logo.png'],
    ['/favicon.ico'],
    [`${ORIGIN}/i18n/en.json`],
    ['blob:https://demo.example/1234'],
    ['data:text/plain,x'],
  ])('allows the demo’s own static file %s', (url) => {
    expect(isDemoRequestAllowed(url, 'GET', ORIGIN)).toBe(true);
  });

  it.each([
    ['/api/auth/me', 'GET'],
    ['/api/admin/fields', 'GET'],
    ['/health', 'GET'],
    ['/c/ABCD', 'GET'],
    ['/i18n/en.json', 'POST'],
    ['https://progineer-ims.pages.dev/i18n/en.json', 'GET'],
    ['https://fonts.googleapis.com/css2', 'GET'],
    ['//evil.example/assets/x.js', 'GET'],
    ['/assets/../api/auth/me', 'GET'],
  ])('refuses %s %s', (url, method) => {
    expect(isDemoRequestAllowed(url, method, ORIGIN)).toBe(false);
  });

  it('never calls the real fetch for a refused request', async () => {
    const realFetch = vi.fn(async () => new Response('{}'));
    const target = { fetch: realFetch } as unknown as typeof globalThis;
    installDemoNetworkGuard(target);
    await expect(target.fetch('/api/auth/me')).rejects.toBeInstanceOf(DemoNetworkBlockedError);
    await expect(target.fetch(new Request('https://example.com/x'))).rejects.toBeInstanceOf(
      DemoNetworkBlockedError,
    );
    expect(realFetch).not.toHaveBeenCalled();
  });
});
