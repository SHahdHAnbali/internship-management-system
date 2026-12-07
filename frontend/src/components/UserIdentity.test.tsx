import { screen, within } from '@testing-library/react';
import arMessages from '../../public/i18n/ar.json?raw';
import enMessages from '../../public/i18n/en.json?raw';
import type { SessionUser } from '../auth/models';
import { AdminLayout } from '../features/admin/AdminLayout';
import { fakeAuth, mockFetch, renderPage, renderRoutes, testI18n } from '../test/render';
import { AreaShell } from './AreaShell';
import { UserIdentity } from './UserIdentity';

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
      'sara@company.example',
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
    expect(identity.querySelector('.ims-badge')).toBeNull();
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
  });
});
