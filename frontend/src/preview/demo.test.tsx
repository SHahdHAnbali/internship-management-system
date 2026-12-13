import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import en from '../../public/i18n/en.json';
import ar from '../../public/i18n/ar.json';
import { AuthProvider } from '../auth/AuthProvider';
import { PreviewBanner } from '../components/PreviewBanner';
import { ToastProvider } from '../components/Toast';
import { installAdminPreview } from '../features/admin/preview/installAdminPreview';
import { DEMO_ADMIN } from '../features/admin/preview/demoSession';
import { hrApi } from '../features/hr/hrApi';
import { I18nContext } from '../i18n/context';
import type { Messages } from '../i18n/translate';
import { ApiError, apiRequest, setApiMock } from '../lib/api';
import { routes } from '../routes';
import { testI18n } from '../test/render';
import { DemoNetworkBlockedError } from './demoNetworkGuard';
import { demoActive, previewActive } from './mode';

/**
 * The Interactive Admin Demo build, end to end in the browser runtime of the tests: this file runs in the `demo` Vite
 * mode (set before any module loads), with a `fetch` that records every request that would leave the browser.
 */
const network = vi.hoisted(() => {
  vi.stubEnv('MODE', 'demo');
  const realRequests: string[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    realRequests.push(String(input));
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { realRequests };
});

const SLOW = { timeout: 4000 };

beforeEach(() => {
  network.realRequests.length = 0;
});

describe('the demo mode', () => {
  it('is active only in the demo build, and counts as preview', () => {
    expect(import.meta.env.MODE).toBe('demo');
    expect(demoActive).toBe(true);
    expect(previewActive).toBe(true);
  });

  it('fails closed: a request no mock answers is refused without a network request', async () => {
    setApiMock(null);
    for (const path of [
      '/auth/me',
      '/auth/config',
      '/staff/profile',
      '/admin/fields',
      '/hr/certificates',
    ]) {
      const error = await apiRequest('GET', path).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).status).toBe(503);
    }
    expect(network.realRequests).toEqual([]);
  });
});

describe('the installed demo', () => {
  beforeEach(() => installAdminPreview()); // a fresh synthetic store each time, like a page reload

  it('signs in a fictional Admin only, with a reserved .example address', async () => {
    const me = await apiRequest('GET', '/auth/me');
    expect(me).toEqual(DEMO_ADMIN);
    expect(DEMO_ADMIN.email).toMatch(/@[a-z.-]+\.example$/);
    await apiRequest('POST', '/auth/sign-out');
    await expect(apiRequest('GET', '/auth/me')).rejects.toMatchObject({ status: 401 });
    expect(network.realRequests).toEqual([]);
  });

  it('answers the Admin API from synthetic data and refuses everything else', async () => {
    const fields = await apiRequest<{ id: string }[]>('GET', '/admin/fields');
    expect(fields.length).toBeGreaterThan(0);
    expect(fields.every((f) => f.id.startsWith('pv-'))).toBe(true);
    for (const path of ['/auth/config', '/staff/profile', '/hr/signature', '/public/fields']) {
      await expect(apiRequest('GET', path)).rejects.toMatchObject({ status: 503 });
    }
    await expect(apiRequest('POST', '/auth/staff/google', { idToken: 'x' })).rejects.toMatchObject({
      status: 503,
    });
    expect(network.realRequests).toEqual([]);
  });

  it('blocks direct fetch calls (the HR signature image included), XHR, WebSocket, EventSource and beacons', async () => {
    await expect(hrApi.signatureImageUrl()).rejects.toBeInstanceOf(DemoNetworkBlockedError);
    for (const url of [
      '/api/auth/me',
      'https://progineer-ims.pages.dev/api/auth/me',
      'https://fonts.googleapis.com/css2?family=Cairo',
      'https://accounts.google.com/gsi/client',
    ]) {
      await expect(fetch(url)).rejects.toBeInstanceOf(DemoNetworkBlockedError);
    }
    await expect(fetch('/i18n/en.json', { method: 'POST' })).rejects.toBeInstanceOf(
      DemoNetworkBlockedError,
    );
    expect(network.realRequests).toEqual([]);

    expect(() => new XMLHttpRequest().open('GET', '/api/auth/me')).toThrow(DemoNetworkBlockedError);
    expect(() => new WebSocket('wss://example.com')).toThrow(DemoNetworkBlockedError);
    expect(() => new EventSource('/api/events')).toThrow(DemoNetworkBlockedError);
    expect(navigator.sendBeacon?.('/api/x', 'x') ?? false).toBe(false);

    // The demo's own static files are still served.
    await fetch('/i18n/en.json');
    expect(network.realRequests).toEqual(['/i18n/en.json']);
  });

  it('starts again from the synthetic data after a reload', async () => {
    await apiRequest('POST', '/admin/fields', { name: 'Demo field', description: null });
    expect(
      (await apiRequest<{ name: string }[]>('GET', '/admin/fields')).map((f) => f.name),
    ).toContain('Demo field');
    installAdminPreview();
    expect(
      (await apiRequest<{ name: string }[]>('GET', '/admin/fields')).map((f) => f.name),
    ).not.toContain('Demo field');
  });
});

describe('the demo app', () => {
  beforeEach(() => installAdminPreview());

  function renderApp(url = '/', language: 'ar' | 'en' = 'en') {
    const router = createMemoryRouter(routes, { initialEntries: [url] });
    const messages = (language === 'en' ? en : ar) as unknown as Messages;
    render(
      <I18nContext.Provider value={testI18n(messages, language)}>
        <AuthProvider>
          <ToastProvider>
            <PreviewBanner />
            <RouterProvider router={router} />
          </ToastProvider>
        </AuthProvider>
      </I18nContext.Provider>,
    );
    return router;
  }

  it('opens on the Admin area as the fictional Admin, with the demo banner, in English and Arabic', async () => {
    const router = renderApp('/');
    expect(screen.getByRole('status')).toHaveTextContent('Demo Mode — Synthetic Data Only');
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/fields'), SLOW);
    expect(await screen.findByText('Backend', {}, SLOW)).toBeInTheDocument();
    expect(network.realRequests).toEqual([]);
  });

  it('shows the Arabic banner', () => {
    renderApp('/', 'ar');
    expect(screen.getAllByRole('status')[0]).toHaveTextContent(
      'وضع العرض التجريبي — بيانات وهمية فقط',
    );
  });

  it('has no certificate verification, Trainee, Employee or HR pages', async () => {
    for (const url of ['/c/ABCD-EFGH', '/trainee', '/hr', '/employee', '/sign-in/verify']) {
      const router = renderApp(url);
      await waitFor(() => expect(router.state.location.pathname).toBe('/admin/fields'), SLOW);
      document.body.innerHTML = '';
    }
    expect(network.realRequests).toEqual([]);
  });

  it('navigates the Admin pages and adds a field through the dialog, in memory only', async () => {
    const user = userEvent.setup();
    const router = renderApp('/admin/fields');
    const nav = await screen.findByRole('navigation', { name: 'Admin pages' }, SLOW);

    for (const [name, path] of [
      ['Evaluation criteria', '/admin/evaluation-criteria'],
      ['Users & roles', '/admin/users'],
      ['Accepted trainees', '/admin/accepted-trainees'],
      ['Reports', '/admin/reports'],
      ['Audit log', '/admin/audit-log'],
      ['Notification settings', '/admin/settings'],
      ['Certificate', '/admin/certificate'],
      ['Fields', '/admin/fields'],
    ] as const) {
      await user.click(within(nav).getByRole('link', { name }));
      await waitFor(() => expect(router.state.location.pathname).toBe(path), SLOW);
    }

    await user.click(await screen.findByRole('button', { name: 'Add field' }, SLOW));
    const dialog = await screen.findByRole('dialog', { name: 'Add field' });
    await user.type(within(dialog).getByLabelText(/Name/), 'Cloud & DevOps');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Cloud & DevOps', {}, SLOW)).toBeInTheDocument();

    expect(network.realRequests).toEqual([]);
  });
});
