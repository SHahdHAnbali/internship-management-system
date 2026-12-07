import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { AuthProvider, VISIBLE_RECHECK_MS } from '../../auth/AuthProvider';
import type { SessionUser, UserRole } from '../../auth/models';
import { ToastProvider } from '../../components/Toast';
import { I18nContext } from '../../i18n/context';
import { routes } from '../../routes';
import { fakeAuth, mockFetch, renderRoutes, testI18n } from '../../test/render';

/** Phase 2A: My profile, the signed-in user's own account, read-only, in every role's area. */
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const person = (role: UserRole, overrides: Partial<SessionUser> = {}): SessionUser => ({
  id: 'u1',
  role,
  email: 'sara@company.example',
  name: 'Sara Haddad',
  ...overrides,
});
/** Every area page may load its own data; the notifications menu reads its list. */
const anyApi = () =>
  mockFetch((_method, url) =>
    url.includes('/notifications')
      ? [200, { unreadCount: 0, hasMore: false, notifications: [] }]
      : [200, []],
  );
/** The API with the staff profile answered as given (other requests: an empty success). */
const profileApi = (answer: () => [number, unknown]) =>
  mockFetch((_method, url) =>
    url === '/api/staff/profile'
      ? answer()
      : url.includes('/notifications')
        ? [200, { unreadCount: 0, hasMore: false, notifications: [] }]
        : [200, []],
  );
const staffRequests = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.filter(([url]) => url === '/api/staff/profile').length;

const AREAS = [
  ['Admin', '/admin/profile'],
  ['HR', '/hr/profile'],
  ['Employee', '/employee/profile'],
  ['Trainee', '/trainee/profile'],
] as const;

describe('My profile', () => {
  it.each(AREAS)(
    '%s: reachable from the identity menu (not a navigation tab), showing their own account',
    async (role, url) => {
      anyApi();
      renderRoutes(routes, { url, auth: fakeAuth({ user: person(role) }) });
      const main = await screen.findByRole('main');
      expect(
        await within(main).findByRole('heading', { level: 1, name: 'profile.title' }),
      ).toBeInTheDocument();
      expect(within(main).getByText('Sara Haddad')).toBeInTheDocument();
      expect(within(main).getByText('sara@company.example')).toHaveAttribute('dir', 'ltr');
      expect(within(main).getByText(`roles.${role}`)).toBeInTheDocument();
      // No navigation tab: the entry is the menu of the identity under the logo, marked as the current page.
      expect(screen.queryByRole('link', { name: 'profile.nav' })).not.toBeInTheDocument();
      await userEvent
        .setup()
        .click(within(screen.getByRole('banner')).getByTestId('user-identity'));
      const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'profile.nav' });
      expect(item).toHaveAttribute('href', url);
      expect(item).toHaveAttribute('aria-current', 'page');
    },
  );

  it.each(AREAS)('%s: the account fields are read only and say so', async (role, url) => {
    anyApi();
    renderRoutes(routes, { url, auth: fakeAuth({ user: person(role) }) });
    const main = await screen.findByRole('main');
    await within(main).findByRole('heading', { level: 1, name: 'profile.title' });
    expect(within(main).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(main).queryByRole('combobox')).not.toBeInTheDocument();
    expect(within(main).queryByRole('button')).not.toBeInTheDocument();
    expect(
      within(main).getByText(
        role === 'Trainee' ? 'profile.readOnlyTrainee' : 'profile.readOnlyStaff',
      ),
    ).toBeInTheDocument();
  });

  it('shows only the signed-in account, from the session: no other account is requested', async () => {
    const fetchMock = anyApi();
    renderRoutes(routes, { url: '/hr/profile', auth: fakeAuth({ user: person('HR') }) });
    const main = await screen.findByRole('main');
    await within(main).findByRole('heading', { level: 1, name: 'profile.title' });
    const requested = fetchMock.mock.calls.map(([url]) => String(url));
    expect(requested.filter((url) => /\/users|\/employees|\/auth\/me|u1/.test(url))).toEqual([]);
    await within(main).findByText('profile.notSet');
    expect(within(main).getAllByRole('definition')).toHaveLength(4); // name, e-mail, role, department: nothing else
  });

  it('a missing name is shown as not recorded, never invented', async () => {
    anyApi();
    renderRoutes(routes, {
      url: '/trainee/profile',
      auth: fakeAuth({ user: person('Trainee', { name: null }) }),
    });
    const main = await screen.findByRole('main');
    await within(main).findByRole('heading', { level: 1, name: 'profile.title' });
    expect(within(main).getByText('profile.notRecorded')).toBeInTheDocument();
  });

  it('a trainee is pointed to where their personal details are managed; staff see no such section', async () => {
    anyApi();
    const { unmount } = renderRoutes(routes, {
      url: '/trainee/profile',
      auth: fakeAuth({ user: person('Trainee') }),
    });
    const main = await screen.findByRole('main');
    expect(
      await within(main).findByRole('heading', { level: 2, name: 'profile.traineeDetailsTitle' }),
    ).toBeInTheDocument();
    expect(within(main).getByRole('link', { name: 'profile.traineeDetailsLink' })).toHaveAttribute(
      'href',
      '/trainee',
    );
    unmount();

    renderRoutes(routes, {
      url: '/employee/profile',
      auth: fakeAuth({ user: person('Employee') }),
    });
    const staffMain = await screen.findByRole('main');
    await within(staffMain).findByRole('heading', { level: 1, name: 'profile.title' });
    expect(within(staffMain).queryByText('profile.traineeDetailsTitle')).not.toBeInTheDocument();
  });

  it('the trainee profile-completion page keeps its own route', async () => {
    anyApi();
    const { router } = renderRoutes(routes, {
      url: '/trainee/profile/complete',
      auth: fakeAuth({ user: person('Trainee') }),
    });
    await screen.findByRole('main');
    expect(router.state.location.pathname).toBe('/trainee/profile/complete');
    expect(
      screen.queryByRole('heading', { level: 1, name: 'profile.title' }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ['en', enMessages],
    ['ar', arMessages],
  ] as const)('reads in %s', async (language, raw) => {
    anyApi();
    const messages = JSON.parse(raw) as { profile: { title: string }; roles: { HR: string } };
    renderRoutes(routes, {
      url: '/hr/profile',
      auth: fakeAuth({ user: person('HR') }),
      i18n: testI18n(JSON.parse(raw), language),
    });
    const main = await screen.findByRole('main');
    expect(
      await within(main).findByRole('heading', { level: 1, name: messages.profile.title }),
    ).toBeInTheDocument();
    expect(within(main).getByText(messages.roles.HR)).toBeInTheDocument();
    // The e-mail stays left to right inside the Arabic layout.
    expect(within(main).getByText('sara@company.example')).toHaveAttribute('dir', 'ltr');
  });

  it.each([
    ['Admin', '/admin/profile'],
    ['HR', '/hr/profile'],
    ['Employee', '/employee/profile'],
  ] as const)('%s sees their own department, read only', async (role, url) => {
    const fetchMock = profileApi(() => [200, { department: `${role} Department` }]);
    renderRoutes(routes, { url, auth: fakeAuth({ user: person(role) }) });
    const main = await screen.findByRole('main');
    expect(await within(main).findByText(`${role} Department`)).toBeInTheDocument();
    expect(within(main).getByText('profile.department')).toBeInTheDocument();
    expect(within(main).queryByRole('textbox')).not.toBeInTheDocument();
    expect(within(main).queryByRole('button')).not.toBeInTheDocument();
    expect(staffRequests(fetchMock)).toBe(1);
  });

  it('no department: "not set"', async () => {
    profileApi(() => [200, { department: null }]);
    renderRoutes(routes, { url: '/hr/profile', auth: fakeAuth({ user: person('HR') }) });
    expect(
      await within(await screen.findByRole('main')).findByText('profile.notSet'),
    ).toBeInTheDocument();
  });

  it('shows loading while the department is fetched', async () => {
    let release: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url === '/api/staff/profile'
          ? new Promise<Response>((resolve) => (release = resolve))
          : Promise.resolve(
              new Response(
                JSON.stringify(url.includes('/notifications') ? { notifications: [] } : []),
                {
                  headers: { 'content-type': 'application/json' },
                },
              ),
            ),
      ),
    );
    renderRoutes(routes, {
      url: '/employee/profile',
      auth: fakeAuth({ user: person('Employee') }),
    });
    const main = await screen.findByRole('main');
    expect(await within(main).findByText('common.loading')).toBeInTheDocument();
    await act(async () =>
      release(
        new Response(JSON.stringify({ department: 'QA' }), {
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    expect(await within(main).findByText('QA')).toBeInTheDocument();
  });

  it('a failure is explained with the shared message and can be retried', async () => {
    let calls = 0;
    const fetchMock = profileApi(() =>
      ++calls === 1 ? [503, { status: 503 }] : [200, { department: 'Ops' }],
    );
    renderRoutes(routes, { url: '/hr/profile', auth: fakeAuth({ user: person('HR') }) });
    const main = await screen.findByRole('main');
    expect(await within(main).findByRole('alert')).toHaveTextContent('errors.unavailable');
    await userEvent.setup().click(within(main).getByRole('button', { name: 'profile.retry' }));
    expect(await within(main).findByText('Ops')).toBeInTheDocument();
    expect(staffRequests(fetchMock)).toBe(2);
  });

  it('an expired session while loading it is explained (sign in again)', async () => {
    profileApi(() => [401, { status: 401 }]);
    renderRoutes(routes, {
      url: '/employee/profile',
      auth: fakeAuth({ user: person('Employee') }),
    });
    const main = await screen.findByRole('main');
    expect(await within(main).findByRole('alert')).toHaveTextContent('errors.unauthorized');
  });

  it('a trainee never requests the staff profile and sees no department', async () => {
    const fetchMock = profileApi(() => [200, { department: 'Should not show' }]);
    renderRoutes(routes, { url: '/trainee/profile', auth: fakeAuth({ user: person('Trainee') }) });
    const main = await screen.findByRole('main');
    await within(main).findByRole('heading', { level: 1, name: 'profile.title' });
    expect(within(main).queryByText('profile.department')).not.toBeInTheDocument();
    expect(staffRequests(fetchMock)).toBe(0);
  });

  it('follows a role change while the page is open (identity checked again when the tab is shown)', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let role: UserRole = 'HR';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body =
          url === '/api/auth/me'
            ? { id: 'u1', role, email: 'sara@company.example', name: 'Sara Haddad' }
            : url.includes('/notifications')
              ? { unreadCount: 0, hasMore: false, notifications: [] }
              : [];
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const router = createMemoryRouter(routes, { initialEntries: ['/hr/profile'] });
    render(
      <I18nContext.Provider value={testI18n()}>
        <AuthProvider>
          <ToastProvider>
            <RouterProvider router={router} />
          </ToastProvider>
        </AuthProvider>
      </I18nContext.Provider>,
    );
    const main = await screen.findByRole('main');
    expect(await within(main).findByText('roles.HR')).toBeInTheDocument();

    role = 'Employee';
    now += VISIBLE_RECHECK_MS;
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(router.state.location.pathname.startsWith('/employee')).toBe(true));
    expect(await screen.findByTestId('user-identity')).toHaveTextContent('roles.Employee');
  });
});
