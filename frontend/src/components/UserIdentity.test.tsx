import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../public/i18n/ar.json?raw';
import enMessages from '../../public/i18n/en.json?raw';
import type { SessionUser } from '../auth/models';
import { AdminLayout } from '../features/admin/AdminLayout';
import { fakeAuth, mockFetch, renderPage, renderRoutes, testI18n } from '../test/render';
import { AreaShell } from './AreaShell';
import { UserIdentity } from './UserIdentity';
import { routes } from '../routes';

const person = (overrides: Partial<SessionUser> = {}): SessionUser => ({
  id: 'u1',
  role: 'HR',
  email: 'sara@company.example',
  name: 'Sara Haddad',
  ...overrides,
});

afterEach(() => vi.unstubAllGlobals());

describe('UserIdentity', () => {
  it('shows the name and the current role, and says who is signed in to screen readers', () => {
    renderPage(<UserIdentity />, { auth: fakeAuth({ user: person() }) });
    const identity = screen.getByTestId('user-identity');
    expect(identity).toHaveTextContent('auth.signedInAs');
    expect(within(identity).getByText('Sara Haddad')).toHaveAttribute(
      'title',
      'Sara Haddad (sara@company.example)',
    );
    expect(within(identity).getByText('roles.HR')).toBeInTheDocument();
  });

  it.each(['Admin', 'HR', 'Employee', 'Trainee'] as const)('shows the %s role', (role) => {
    renderPage(<UserIdentity />, { auth: fakeAuth({ user: person({ role }) }) });
    expect(screen.getByText(`roles.${role}`)).toBeInTheDocument();
  });

  it('falls back to the e-mail without a name, and shows no role for an account without one', () => {
    renderPage(<UserIdentity />, {
      auth: fakeAuth({ user: person({ role: null, name: null }) }),
    });
    const identity = screen.getByTestId('user-identity');
    expect(within(identity).getByText('sara@company.example')).toBeInTheDocument();
    expect(within(identity).getByText('sara@company.example')).toHaveAttribute(
      'title',
      'sara@company.example',
    );
    expect(identity).not.toHaveTextContent('roles.');
  });

  it.each(['Admin', 'HR', 'Employee', 'Trainee'] as const)(
    '%s: the same block: avatar, name, then role',
    (role) => {
      renderPage(<UserIdentity />, {
        auth: fakeAuth({ user: person({ role, picture: 'v1' }) }),
      });
      const identity = screen.getByTestId('user-identity');
      expect(identity.querySelector('img')).toHaveAttribute('src', '/api/auth/me/picture?v=v1');
      expect(within(identity).getByText('SH')).toBeInTheDocument();
      const name = within(identity).getByText('Sara Haddad');
      const text = within(identity).getByText(`roles.${role}`);
      expect(name.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(name.parentElement).toBe(text.parentElement);
      expect(name.parentElement).toHaveClass('flex-col');
      expect(text).toHaveClass('text-primary', 'text-xs'); // plain text, never a badge
      for (const line of [name, text]) expect(line).toHaveClass('font-semibold'); // the same weight
      expect(text.className).not.toMatch(/\b(bg-|rounded|border|ims-badge)/);
    },
  );

  it('the menu button is named by the text, not by the initials or the picture', () => {
    renderPage(<UserIdentity />, { auth: fakeAuth({ user: person({ picture: 'v1' }) }) });
    const button = screen.getByRole('button');
    expect(button).toHaveAccessibleName(/auth\.signedInAs.*Sara Haddad.*roles\.HR/);
    expect(button).not.toHaveAccessibleName(/\bSH\b/);
  });

  it('renders nothing when signed out', () => {
    renderPage(<UserIdentity />, { auth: fakeAuth({ user: null }) });
    expect(screen.queryByTestId('user-identity')).not.toBeInTheDocument();
  });

  it('stays visible on narrow screens: the name shrinks and is cut, the role never hides', () => {
    renderPage(<UserIdentity />, { auth: fakeAuth({ user: person() }) });
    const identity = screen.getByTestId('user-identity');
    expect(identity).toHaveClass('flex', 'min-w-0');
    expect(identity).not.toHaveClass('hidden');
    expect(screen.getByText('Sara Haddad')).toHaveClass('truncate', 'min-w-0');
    const role = screen.getByText('roles.HR');
    expect(role).toHaveClass('flex-none');
    expect(role.className).not.toMatch(/\bhidden\b/);
  });

  it.each([
    ['en', enMessages, 'Signed in as', 'HR'],
    ['ar', arMessages, 'مسجّل الدخول باسم', 'الموارد البشرية'],
  ] as const)('reads in %s', (language, raw, signedIn, hr) => {
    const messages = JSON.parse(raw) as { roles: Record<string, string> };
    renderPage(<UserIdentity />, {
      auth: fakeAuth({ user: person() }),
      i18n: testI18n(JSON.parse(raw), language),
    });
    const identity = screen.getByTestId('user-identity');
    expect(identity).toHaveTextContent(signedIn);
    expect(identity).toHaveTextContent(messages.roles.HR ?? hr);
  });
});

describe('every area header shows who is signed in', () => {
  it('a role area (AreaShell)', async () => {
    mockFetch(() => [200, { unreadCount: 0, hasMore: false, notifications: [] }]);
    renderRoutes([{ path: '/hr', element: <AreaShell>Content</AreaShell> }], {
      url: '/hr',
      auth: fakeAuth({ user: person() }),
    });
    const header = await screen.findByRole('banner');
    expect(within(header).getByTestId('user-identity')).toHaveTextContent('Sara Haddad');
    expect(within(header).getByText('roles.HR')).toBeInTheDocument();
  });

  it('the Admin area (AdminLayout), on every screen size', async () => {
    mockFetch(() => [200, []]);
    renderRoutes([{ path: '/admin', element: <AdminLayout /> }], {
      url: '/admin',
      auth: fakeAuth({ user: person({ role: 'Admin', name: 'Admin User' }) }),
    });
    const header = await screen.findByRole('banner');
    const identity = within(header).getByTestId('user-identity');
    expect(identity).toHaveTextContent('Admin User');
    expect(identity).toHaveTextContent('roles.Admin');
    expect(identity).not.toHaveClass('hidden');
    // The role shows once, under the name: no badge beside the system title.
    expect(header.querySelector('.ims-badge')).toBeNull();
    expect(within(header).getByRole('link', { name: 'app.title' })).toBeInTheDocument();
  });
});

describe('the identity menu (My profile), under the logo of every area', () => {
  const AREAS = [
    ['Admin', '/admin/fields', '/admin/profile'],
    ['HR', '/hr/applications', '/hr/profile'],
    ['Employee', '/employee/available', '/employee/profile'],
    ['Trainee', '/trainee', '/trainee/profile'],
  ] as const;
  const anyApi = () =>
    mockFetch((_method, url) =>
      url.includes('/notifications')
        ? [200, { unreadCount: 0, hasMore: false, notifications: [] }]
        : url === '/api/staff/profile'
          ? [200, { department: null }]
          : [200, []],
    );

  it.each(AREAS)(
    '%s: the identity sits right under the logo/brand; its menu opens My profile; no profile tab',
    async (role, start, profile) => {
      anyApi();
      const { router } = renderRoutes(routes, {
        url: start,
        auth: fakeAuth({ user: person({ role }) }),
      });
      const header = await screen.findByRole('banner');
      const identity = await within(header).findByTestId('user-identity');
      // Directly below the brand: the brand link and the identity share the same column, the brand first.
      const column = identity.closest<HTMLElement>('div.flex-col')!;
      expect(column.firstElementChild).toContainElement(
        within(column).getAllByRole('link')[0]!, // the logo / brand link
      );
      expect(identity).toHaveTextContent('Sara Haddad');
      expect(identity).toHaveTextContent(`roles.${role}`);
      expect(screen.queryByRole('link', { name: 'profile.nav' })).not.toBeInTheDocument();

      const user = userEvent.setup();
      expect(identity).toHaveAttribute('aria-haspopup', 'menu');
      expect(identity).toHaveAttribute('aria-expanded', 'false');
      await user.click(identity);
      expect(identity).toHaveAttribute('aria-expanded', 'true');
      const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: 'profile.nav' });
      expect(item).toHaveAttribute('href', profile);
      expect(item).toHaveFocus();
      await user.click(item);
      await waitFor(() => expect(router.state.location.pathname).toBe(profile));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(
        await within(screen.getByRole('main')).findByRole('heading', {
          level: 1,
          name: 'profile.title',
        }),
      ).toBeInTheDocument();
    },
  );

  it('keyboard: Down opens it on the item, Esc closes it and returns the focus; Enter on the button opens it', async () => {
    anyApi();
    renderRoutes(routes, { url: '/hr/applications', auth: fakeAuth({ user: person() }) });
    const identity = await screen.findByTestId('user-identity');
    const user = userEvent.setup();
    identity.focus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'profile.nav' })).toHaveFocus();
    await user.keyboard('{ArrowDown}'); // a single item: the focus stays
    expect(screen.getByRole('menuitem', { name: 'profile.nav' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(identity).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'profile.nav' })).toHaveFocus();
  });

  it('a click outside closes it, and a second click on the button too', async () => {
    anyApi();
    renderRoutes(routes, {
      url: '/employee/available',
      auth: fakeAuth({ user: person({ role: 'Employee' }) }),
    });
    const identity = await screen.findByTestId('user-identity');
    const user = userEvent.setup();
    await user.click(identity);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.click(screen.getByRole('main'));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await user.click(identity);
    await user.click(identity);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('the menu is not clipped: it opens over the page from a positioned wrapper, with no hidden overflow above it', async () => {
    anyApi();
    renderRoutes(routes, {
      url: '/admin/fields',
      auth: fakeAuth({ user: person({ role: 'Admin' }) }),
    });
    const identity = await screen.findByTestId('user-identity');
    await userEvent.setup().click(identity);
    const menu = screen.getByRole('menu');
    expect(menu).toHaveClass('absolute', 'top-full', 'start-0', 'z-30');
    expect(menu.parentElement).toHaveClass('relative');
    for (let node = menu.parentElement; node; node = node.parentElement) {
      expect(node.className.toString()).not.toMatch(/overflow-(hidden|clip)/);
    }
  });

  it('an account without a role (no area) has the plain identity, no menu', () => {
    renderPage(<UserIdentity />, { auth: fakeAuth({ user: person({ role: null }) }) });
    const identity = screen.getByTestId('user-identity');
    expect(identity.tagName).toBe('P');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
