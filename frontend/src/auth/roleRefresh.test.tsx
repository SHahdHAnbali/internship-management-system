import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { ToastProvider } from '../components/Toast';
import { I18nContext } from '../i18n/context';
import { apiRequest } from '../lib/api';
import { routes } from '../routes';
import { testI18n } from '../test/render';
import { AuthProvider, FORBIDDEN_RECHECK_MS, VISIBLE_RECHECK_MS } from './AuthProvider';
import type { UserRole } from './models';

/**
 * Phase 1 (UX): the role can change while the app is open (an Admin edits it; the API applies it to the very next
 * request). The app checks the identity again after a refused request (403) and when the tab is shown again, at most
 * once per interval, and the route guards then follow the new role. The API stays the authority.
 */
let now = 1_000_000;
let role: UserRole | null = 'Employee';
let meStatus = 200;

beforeEach(() => {
  now = 1_000_000;
  role = 'Employee';
  meStatus = 200;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** GET /api/auth/me answers the current `role`; `/api/refused` answers 403; everything else an empty success. */
function api() {
  const fetchMock = vi.fn(async (url: string) => {
    const json = (status: number, body?: unknown) =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
      });
    if (url === '/api/auth/me')
      return meStatus === 200
        ? json(200, { id: 'u1', role, email: 'sara@company.example', name: 'Sara' })
        : json(meStatus, { status: meStatus });
    if (url === '/api/refused' || url === '/api/auth/refused') return json(403, { status: 403 });
    if (url.includes('/notifications'))
      return json(200, { unreadCount: 0, hasMore: false, notifications: [] });
    return json(200, []);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { meCalls: () => fetchMock.mock.calls.filter(([url]) => url === '/api/auth/me').length };
}

async function openApp(url: string) {
  const router = createMemoryRouter(routes, { initialEntries: [url] });
  render(
    <I18nContext.Provider value={testI18n()}>
      <AuthProvider>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </AuthProvider>
    </I18nContext.Provider>,
  );
  await waitFor(() => expect(area(router)).toBe(url));
  await screen.findByTestId('user-identity');
  return router;
}

/** The area of the current page (`/hr/applications` → `/hr`): an area's index redirects to its first page. */
const area = (router: { state: { location: { pathname: string } } }) =>
  `/${router.state.location.pathname.split('/')[1]}`;

/** A request the API refuses with 403 (as a page would make it). */
const refused = (path = '/refused') =>
  act(async () => {
    await apiRequest('GET', path).catch(() => undefined);
  });
const showTab = () =>
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });

describe('a role changed while the app is open', () => {
  it('promotion: after a refused request the identity is checked once and the user moves to the new area', async () => {
    const { meCalls } = api();
    const router = await openApp('/employee');
    expect(screen.getByTestId('user-identity')).toHaveTextContent('roles.Employee');
    expect(meCalls()).toBe(1);

    role = 'HR'; // an Admin promoted the user
    now += FORBIDDEN_RECHECK_MS;
    await refused();
    await waitFor(() => expect(area(router)).toBe('/hr'));
    expect(meCalls()).toBe(2);
    expect(await screen.findByTestId('user-identity')).toHaveTextContent('roles.HR');
    // The identity menu leads to the new area's profile.
    await userEvent.setup().click(screen.getByTestId('user-identity'));
    expect(screen.getByRole('menuitem', { name: 'profile.nav' })).toHaveAttribute(
      'href',
      '/hr/profile',
    );
  });

  it('demotion: the old area is left, and direct navigation back to it is refused by the guard', async () => {
    role = 'HR';
    api();
    const router = await openApp('/hr');

    role = 'Employee';
    now += FORBIDDEN_RECHECK_MS;
    await refused();
    await waitFor(() => expect(area(router)).toBe('/employee'));

    await act(() => router.navigate('/hr'));
    await waitFor(() => expect(area(router)).toBe('/employee'));
    expect(screen.getByTestId('user-identity')).toHaveTextContent('roles.Employee');
  });

  it('an Admin demoted while on an Admin page goes to their new area', async () => {
    role = 'Admin';
    api();
    const router = await openApp('/admin');

    role = 'Employee';
    now += FORBIDDEN_RECHECK_MS;
    await refused();
    await waitFor(() => expect(area(router)).toBe('/employee'));
  });

  it('a stale tab shown again checks the identity and follows the new role', async () => {
    const { meCalls } = api();
    const router = await openApp('/employee');

    role = 'HR';
    now += VISIBLE_RECHECK_MS;
    await showTab();
    await waitFor(() => expect(area(router)).toBe('/hr'));
    expect(meCalls()).toBe(2);
  });

  it('a session ended meanwhile (401) leads to sign-in, as before', async () => {
    api();
    const router = await openApp('/employee');

    meStatus = 401;
    now += VISIBLE_RECHECK_MS;
    await showTab();
    await waitFor(() => expect(router.state.location.pathname).toBe('/sign-in'));
  });
});

describe('no needless checks, loops or redirects', () => {
  it('an unrelated 403 (role unchanged) keeps the user where they are', async () => {
    const { meCalls } = api();
    const router = await openApp('/employee');

    now += FORBIDDEN_RECHECK_MS;
    await refused();
    await waitFor(() => expect(meCalls()).toBe(2));
    expect(area(router)).toBe('/employee');
    expect(screen.getByTestId('user-identity')).toHaveTextContent('roles.Employee');
  });

  it('many refusals within the interval cause at most one check', async () => {
    const { meCalls } = api();
    await openApp('/employee');

    now += FORBIDDEN_RECHECK_MS;
    await refused();
    await refused();
    await refused();
    await waitFor(() => expect(meCalls()).toBe(2));

    now += FORBIDDEN_RECHECK_MS - 1; // still within the interval after that check
    await refused();
    expect(meCalls()).toBe(2);
  });

  it('a refusal right after the last check, or one under /auth/, triggers nothing', async () => {
    const { meCalls } = api();
    await openApp('/employee');

    await refused(); // the first check was just made
    now += FORBIDDEN_RECHECK_MS;
    await refused('/auth/refused'); // the session check's own answers are never reported
    expect(meCalls()).toBe(1);
  });

  it('a tab shown again soon after the last check, or hidden, makes no request', async () => {
    const { meCalls } = api();
    await openApp('/employee');

    now += VISIBLE_RECHECK_MS - 1;
    await showTab();
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    now += VISIBLE_RECHECK_MS;
    await showTab();
    hidden.mockRestore();
    expect(meCalls()).toBe(1);
  });

  it('signed out: refusals and tab changes check nothing', async () => {
    meStatus = 401;
    const { meCalls } = api();
    const router = createMemoryRouter(routes, { initialEntries: ['/'] });
    render(
      <I18nContext.Provider value={testI18n()}>
        <AuthProvider>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </AuthProvider>
      </I18nContext.Provider>,
    );
    await waitFor(() => expect(meCalls()).toBe(1));
    now += VISIBLE_RECHECK_MS;
    await refused();
    await showTab();
    expect(meCalls()).toBe(1);
  });
});
