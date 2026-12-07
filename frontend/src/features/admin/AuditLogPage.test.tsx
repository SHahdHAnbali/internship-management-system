import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import source from './AuditLogPage.tsx?raw';
import type { SessionUser, UserRole } from '../../auth/models';
import { routes } from '../../routes';
import { fakeAuth, mockFetch, renderPage, renderRoutes, testI18n } from '../../test/render';
import { AuditLogPage } from './AuditLogPage';

/** The Admin audit log viewer (AD-51): read-only, safe metadata only, filters and Load More. Synthetic data only. */
afterEach(() => vi.unstubAllGlobals());

const ADMIN_ID = '01a181df-0000-7000-8000-000000000001';
/** An entry as the API returns it: no audit number (option A, owner 2026-11-22); `n` only makes its record id. */
const entry = (n: number, overrides: object = {}) => ({
  occurredAt: '2031-02-03T10:15:00Z',
  actorType: 'Staff',
  actorId: ADMIN_ID,
  actorKnown: true,
  actorName: 'Synthetic Admin',
  actorCurrentRole: 'Admin',
  operation: 'UPDATE',
  table: 'fields',
  entityId: `01a1aaaa-0000-7000-8000-${String(n).padStart(12, '0')}`,
  ...overrides,
});

const auditCalls = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith('/api/admin/audit-logs'));

function api(answer: (url: string) => [number, unknown?]) {
  return mockFetch((_method, url) => answer(url));
}

const open = (i18n = testI18n(null, 'en')) => renderPage(<AuditLogPage />, { i18n });

const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1);

describe('AuditLogPage', () => {
  it('lists entries read-only, with only the safe metadata, never stored values', async () => {
    const fetchMock = api(() => [
      200,
      {
        hasMore: false,
        entries: [
          // Anything else a response might carry is never shown.
          entry(12, {
            id: '987654321', // an audit number from an older Worker: never shown
            newValues: { code_hash: 'SECRET-HASH' },
            oldValues: { phone: 'SYNTHETIC-PHONE-555' },
          }),
          entry(11, {
            actorType: 'Anonymous',
            actorId: null,
            actorKnown: false,
            actorName: null,
            actorCurrentRole: null,
            operation: 'INSERT',
            table: 'user_sessions',
            entityId: null,
          }),
        ],
      },
    ]);
    open(testI18n(JSON.parse(enMessages), 'en'));
    await screen.findByRole('table');
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Date & Time', 'Description', 'Actor', 'Actor Type', 'Action']);
    const [first, second] = rows();
    expect(document.body.textContent).not.toContain('987654321');
    expect(within(first!).getByText('Synthetic Admin')).toBeInTheDocument();
    expect(within(first!).getByText('Staff · current role: Admin')).toBeInTheDocument();
    expect(within(first!).getByText('Changed')).toBeInTheDocument();
    // Not shown: the actor's id, the table and the record (they stay in the API response only).
    expect(document.body.textContent).not.toContain(ADMIN_ID);
    expect(within(first!).queryByText('Fields')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain('01a1aaaa-0000-7000-8000-000000000012');
    // No description from the API (an older Worker): what the table and operation say.
    expect(within(first!).getByText('A training field was updated')).toBeInTheDocument();
    // Not an account: no name ("—"), the kind in the Actor type column.
    expect(within(second!).getAllByRole('cell')[2]).toHaveTextContent(/^—$/);
    expect(within(second!).getAllByRole('cell')[3]).toHaveTextContent(/^Not signed in$/);
    expect(within(second!).queryByText('Hidden')).not.toBeInTheDocument();
    expect(within(second!).getByText('A sign-in session started')).toBeInTheDocument();

    expect(document.body.textContent).not.toMatch(
      /SECRET-HASH|SYNTHETIC-PHONE-555|code_hash|phone/,
    );
    // Read-only: one GET, and no action buttons (no create, edit, delete, clear or restore).
    expect(auditCalls(fetchMock)).toEqual(['/api/admin/audit-logs']);
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('applies each filter, and the date range as whole local days', async () => {
    const fetchMock = api(() => [200, { hasMore: false, entries: [entry(1)] }]);
    open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    const last = () => auditCalls(fetchMock).at(-1)!;

    await user.selectOptions(screen.getByLabelText('admin.auditLog.operation'), 'INSERT');
    await waitFor(() => expect(last()).toBe('/api/admin/audit-logs?operation=INSERT'));
    await user.selectOptions(screen.getByLabelText('admin.auditLog.table'), 'contact_logs');
    await waitFor(() =>
      expect(last()).toBe('/api/admin/audit-logs?operation=INSERT&table=contact_logs'),
    );
    await user.selectOptions(screen.getByLabelText('admin.auditLog.actorType'), 'Staff');
    await waitFor(() =>
      expect(last()).toBe(
        '/api/admin/audit-logs?operation=INSERT&table=contact_logs&actorType=Staff',
      ),
    );

    // There is no actor id filter.
    expect(screen.queryByLabelText('admin.auditLog.actorId')).not.toBeInTheDocument();
    expect(screen.queryByText('admin.auditLog.actorId')).not.toBeInTheDocument();
    expect(within(screen.getByRole('search')).getAllByRole('combobox')).toHaveLength(3);

    // Dates: from the start of the first day to the start of the day after the last, on this device.
    await user.type(screen.getByLabelText('admin.auditLog.from'), '2031-02-01');
    await user.type(screen.getByLabelText('admin.auditLog.to'), '2031-02-03');
    const from = new Date(2031, 1, 1).toISOString();
    const to = new Date(2031, 1, 4).toISOString();
    await waitFor(() => {
      const query = new URLSearchParams(last().split('?')[1]);
      expect(query.get('from')).toBe(from);
      expect(query.get('to')).toBe(to);
    });
    expect(Object.fromEntries(new URLSearchParams(last().split('?')[1]))).toEqual({
      operation: 'INSERT',
      table: 'contact_logs',
      actorType: 'Staff',
      from,
      to,
    });
    expect(auditCalls(fetchMock).some((url) => url.includes('actorId'))).toBe(false);

    // Back to any operation.
    await user.selectOptions(screen.getByLabelText('admin.auditLog.operation'), '');
    await waitFor(() => expect(last()).not.toContain('operation='));
  });

  it('flags an end date before the start and does not apply it', async () => {
    const fetchMock = api(() => [200, { hasMore: false, entries: [entry(1)] }]);
    open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.type(screen.getByLabelText('admin.auditLog.from'), '2031-02-10');
    await user.type(screen.getByLabelText('admin.auditLog.to'), '2031-02-01');
    const to = screen.getByLabelText('admin.auditLog.to');
    expect(to).toHaveAttribute('aria-invalid', 'true');
    expect(to).toHaveAccessibleDescription('admin.auditLog.rangeInvalid');
    expect(auditCalls(fetchMock).some((url) => url.includes('to='))).toBe(false);
  });

  it('loads older entries with the cursor the API gave, until there are no more', async () => {
    // Told apart by the actor's name (the record id is not shown).
    const named = (n: number) => entry(n, { actorName: `Actor ${String(n).padStart(2, '0')}` });
    const fetchMock = api((url) =>
      url.includes('cursor=c1.FIRST')
        ? [200, { hasMore: true, nextCursor: 'c1.SECOND', entries: [named(10), named(9)] }]
        : url.includes('cursor=c1.SECOND')
          ? [200, { hasMore: false, nextCursor: null, entries: [named(8)] }]
          : [200, { hasMore: true, nextCursor: 'c1.FIRST', entries: [named(12), named(11)] }],
    );
    open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'admin.auditLog.loadMore' }));
    await waitFor(() => expect(rows()).toHaveLength(4));
    await user.click(screen.getByRole('button', { name: 'admin.auditLog.loadMore' }));
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(rows().map((r) => within(r).getAllByRole('cell')[2]!.textContent!.slice(-2))).toEqual([
      '12',
      '11',
      '10',
      '09',
      '08',
    ]);
    expect(auditCalls(fetchMock)).toEqual([
      '/api/admin/audit-logs',
      '/api/admin/audit-logs?cursor=c1.FIRST',
      '/api/admin/audit-logs?cursor=c1.SECOND',
    ]);
    expect(
      screen.queryByRole('button', { name: 'admin.auditLog.loadMore' }),
    ).not.toBeInTheDocument();
  });

  it('keeps what is shown when an older page fails', async () => {
    api((url) =>
      url.includes('cursor=')
        ? [500, { detail: 'Stack trace' }]
        : [200, { hasMore: true, nextCursor: 'c1.NEXT', entries: [entry(2)] }],
    );
    open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: 'admin.auditLog.loadMore' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('admin.auditLog.loadFailed');
    expect(rows()).toHaveLength(1);
    expect(screen.queryByText(/Stack trace/)).not.toBeInTheDocument();
  });

  it('says when there is nothing, and shows a load error without details', async () => {
    api(() => [200, { hasMore: false, entries: [] }]);
    const first = open();
    expect(await screen.findByText('admin.auditLog.empty')).toBeInTheDocument();
    first.unmount();

    api(() => [500, { detail: 'Stack trace', code: 'internal' }]);
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('admin.auditLog.loadFailed');
    expect(screen.queryByText(/Stack trace|internal|500/)).not.toBeInTheDocument();
  });

  it.each([
    [
      'ar',
      arMessages,
      'سجل التغييرات',
      'تعديل',
      'موظف · الدور الحالي: المدير',
      ['التاريخ والوقت', 'الوصف', 'المنفّذ', 'نوع المنفّذ', 'الإجراء'],
    ],
    [
      'en',
      enMessages,
      'Audit log',
      'Changed',
      'Staff · current role: Admin',
      ['Date & Time', 'Description', 'Actor', 'Actor Type', 'Action'],
    ],
  ] as const)('reads in %s', async (language, raw, title, changed, staff, headers) => {
    api(() => [
      200,
      {
        hasMore: false,
        entries: [entry(2), entry(1, { table: 'trainee_sign_in_codes', entityId: null })],
      },
    ]);
    open(testI18n(JSON.parse(raw), language));
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(headers);
    const [first] = rows();
    expect(within(first!).getByText(changed)).toBeInTheDocument();
    expect(within(first!).getAllByRole('cell')[3]).toHaveTextContent(staff);
  });

  describe('who acted', () => {
    const none = { actorId: null, actorKnown: false, actorName: null, actorCurrentRole: null };
    const cases = [
      entry(9, {
        actorId: '01a1bbbb-0000-7000-8000-000000000009',
        actorName: 'Synthetic HR',
        actorCurrentRole: 'HR',
      }),
      entry(8, {
        actorType: 'Trainee',
        actorId: '01a1cccc-0000-7000-8000-000000000008',
        actorName: 'Synthetic Trainee',
        actorCurrentRole: null,
      }),
      entry(7, {
        actorType: 'Trainee',
        actorId: '01a1cccc-0000-7000-8000-000000000007',
        actorName: null,
        actorCurrentRole: null,
      }),
      entry(6, {
        actorType: 'Staff',
        actorId: '01a1dddd-0000-7000-8000-000000000006',
        actorKnown: false,
        actorName: null,
        actorCurrentRole: null,
      }),
      entry(5, { actorType: 'Anonymous', ...none }),
      entry(4, { actorType: 'System', ...none }),
      entry(3, { actorType: 'Database', ...none }),
    ];
    /** Each row's Actor and Actor type cells. */
    const actorLines = () =>
      rows().map((r) => {
        const cells = within(r).getAllByRole('cell');
        return [cells[2]!.textContent, cells[3]!.textContent];
      });

    it.each([
      [
        'en',
        enMessages,
        [
          ['Synthetic HR', 'Staff · current role: HR'],
          ['Synthetic Trainee', 'Trainee'],
          ['Trainee (name not entered yet)', 'Trainee'],
          ['Unknown user', 'Staff'],
          ['—', 'Not signed in'],
          ['—', 'System'],
          ['—', 'Database'],
        ],
      ],
      [
        'ar',
        arMessages,
        [
          ['Synthetic HR', 'موظف · الدور الحالي: الموارد البشرية'],
          ['Synthetic Trainee', 'متدرب'],
          ['متدرب (لم يُدخل اسمه بعد)', 'متدرب'],
          ['مستخدم غير معروف', 'موظف'],
          ['—', 'غير مسجّل الدخول'],
          ['—', 'النظام'],
          ['—', 'قاعدة البيانات'],
        ],
      ],
    ] as const)('names each kind of actor, name first (%s)', async (language, raw, expected) => {
      api(() => [200, { hasMore: false, entries: cases }]);
      open(testI18n(JSON.parse(raw), language));
      await screen.findByRole('table');
      expect(actorLines()).toEqual(expected);
      // The name is prominent; the actor type is secondary; no recorded id is shown.
      const cells = within(rows()[0]!).getAllByRole('cell');
      expect(cells[2]!.className).toContain('font-semibold');
      expect(cells[3]!.className).toContain('text-muted');
      expect(document.body.textContent).not.toMatch(/01a1(bbbb|cccc|dddd)-/);
    });

    it('keeps names when older entries are loaded', async () => {
      api((url) =>
        url.includes('cursor=')
          ? [200, { hasMore: false, nextCursor: null, entries: [cases[1]] }]
          : [200, { hasMore: true, nextCursor: 'c1.NEXT', entries: [cases[0]] }],
      );
      open();
      const user = userEvent.setup();
      await screen.findByRole('table');
      await user.click(screen.getByRole('button', { name: 'admin.auditLog.loadMore' }));
      await waitFor(() => expect(rows()).toHaveLength(2));
      expect(within(rows()[0]!).getByText('Synthetic HR')).toBeInTheDocument();
      expect(within(rows()[1]!).getByText('Synthetic Trainee')).toBeInTheDocument();
    });
  });

  it.each([
    [
      'en',
      enMessages,
      ['A training application was accepted', 'A record was created in another part of the system'],
      'Other data',
    ],
    ['ar', arMessages, ['تم قبول طلب تدريب', 'تم إنشاء سجل في جزء آخر من النظام'], 'بيانات أخرى'],
  ] as const)(
    'shows each entry’s description in %s',
    async (language, raw, descriptions, otherTable) => {
      api(() => [
        200,
        {
          hasMore: false,
          entries: [
            entry(31, {
              table: 'training_applications',
              description: { event: 'application.accepted' },
            }),
            entry(30, {
              operation: 'INSERT',
              table: 'a_future_table',
              description: { event: 'other.created' },
            }),
          ],
        },
      ]);
      open(testI18n(JSON.parse(raw), language));
      await screen.findByRole('table');
      expect(rows().map((r) => within(r).getAllByRole('cell')[1]!.textContent)).toEqual(
        descriptions,
      );
      // The table is not a column any more: its label is not shown.
      expect(within(rows()[1]!).queryByText(otherTable)).not.toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/admin\.auditLog|a_future_table/);
    },
  );

  it('lays out with logical (RTL/LTR-neutral) classes only', () => {
    expect(source).not.toMatch(/\b(ml|mr|pl|pr|left|right)-|text-(left|right)\b/);
  });
});

describe('reaching the audit log', () => {
  const signedIn = (role: UserRole): SessionUser => ({
    id: ADMIN_ID,
    role,
    email: 'someone@stu.najah.edu',
    name: 'Someone',
  });

  it('Admin: the Audit log page in the Admin navigation', async () => {
    const fetchMock = api((url) =>
      url.startsWith('/api/admin/audit-logs')
        ? [200, { hasMore: false, entries: [entry(1)] }]
        : [200, []],
    );
    const { router } = renderRoutes(routes, {
      url: '/admin/fields',
      auth: fakeAuth({ user: signedIn('Admin') }),
    });
    const nav = await screen.findByRole('navigation', { name: 'admin.nav.label' });
    await userEvent
      .setup()
      .click(within(nav).getAllByRole('link', { name: 'admin.nav.auditLog' })[0]!);
    await waitFor(() => expect(router.state.location.pathname).toBe('/admin/audit-log'));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(auditCalls(fetchMock)).toEqual(['/api/admin/audit-logs']);
  });

  it.each(['HR', 'Employee', 'Trainee'] as const)(
    'is neither offered to nor opened for %s',
    async (role) => {
      const fetchMock = api(() => [200, []]);
      const { router } = renderRoutes(routes, {
        url: '/admin/audit-log',
        auth: fakeAuth({ user: signedIn(role) }),
      });
      await waitFor(() => expect(router.state.location.pathname).not.toBe('/admin/audit-log'));
      expect(screen.queryByRole('link', { name: 'admin.nav.auditLog' })).not.toBeInTheDocument();
      expect(auditCalls(fetchMock)).toEqual([]);
    },
  );
});
