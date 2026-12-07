import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../public/i18n/ar.json?raw';
import enMessages from '../../public/i18n/en.json?raw';
import source from './FieldsReport.tsx?raw';
import type { SessionUser, UserRole } from '../auth/models';
import { routes } from '../routes';
import { fakeAuth, mockFetch, renderRoutes, testI18n } from '../test/render';
import { FieldsReport } from './FieldsReport';

afterEach(() => vi.unstubAllGlobals());

const rows = [
  { field: { id: 'f-be', name: 'Backend' }, applications: 5, accepted: 2, completed: 1 },
  { field: { id: 'f-qa', name: 'QA' }, applications: 1, accepted: 0, completed: 0 },
  { field: { id: 'f-ux', name: 'UX' }, applications: 0, accepted: 0, completed: 0 },
];
const mentors = {
  employees: [
    { id: 'm-1', fullName: 'Mentor One' },
    { id: 'm-2', fullName: 'Mentor Two' },
  ],
};
/** What the (fake) server answers for a month or mentor filter: Backend's counts change, so the table shows them. */
const filteredRows = (query: URLSearchParams) =>
  rows.map((r) =>
    r.field.id === 'f-be' && (query.get('month') || query.get('employeeId'))
      ? { ...r, applications: query.get('employeeId') ? 1 : 3, accepted: 1, completed: 1 }
      : r,
  );

/** The API: the mentor choices, then all fields or the filtered report (by field, month and mentor). */
function api(answer: (url: string) => [number, unknown?] | null = () => null) {
  return mockFetch((_method, url) => {
    const custom = answer(url);
    if (custom) return custom;
    if (url.includes('/reports/fields/filters')) return [200, mentors];
    const query = new URLSearchParams(url.split('?')[1] ?? '');
    const fieldId = query.get('fieldId');
    const shown = filteredRows(query);
    return [200, { rows: fieldId ? shown.filter((r) => r.field.id === fieldId) : shown }];
  });
}

/** The report requests (not the mentor choices). */
const reportCalls = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes('/reports/fields') && !url.includes('/filters'));

function open(
  url = '/hr/reports/fields',
  area: 'hr' | 'admin' = 'hr',
  i18n = testI18n(null, 'en'),
) {
  return renderRoutes(
    [
      {
        path: `/${area}/reports/fields`,
        element: <FieldsReport area={area} backTo={`/${area}/reports`} />,
      },
    ],
    { url, i18n },
  );
}

const tableRows = () =>
  within(screen.getByRole('table'))
    .getAllByRole('row')
    .slice(1)
    .map((r) => [
      within(r).getByRole('rowheader').textContent,
      ...within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ]);

describe('FieldsReport', () => {
  it('names its table for screen readers (caption)', async () => {
    api();
    open();
    expect(await screen.findByRole('table', { name: 'reports.fields.title' })).toBeInTheDocument();
  });

  it('lists every field with its applications, accepted applications and completed trainings', async () => {
    const fetchMock = api();
    open();
    await screen.findByRole('table');
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual([
      'reports.fields.field',
      'reports.fields.applications',
      'reports.fields.accepted',
      'reports.fields.completed',
    ]);
    expect(tableRows()).toEqual([
      ['Backend', '5', '2', '1'],
      ['QA', '1', '0', '0'],
      ['UX', '0', '0', '0'], // a field without applications is listed
    ]);
    expect(screen.queryByText('reports.fields.completedNotShown')).not.toBeInTheDocument();
    expect(reportCalls(fetchMock)).toEqual(['/api/hr/reports/fields']);
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'reports.export.xlsx',
      'reports.export.pdf',
    ]); // only the export buttons: no actions
    expect(screen.getByRole('link', { name: 'reports.back' })).toHaveAttribute(
      'href',
      '/hr/reports',
    );
  });

  it('filters by field through the API, keeps the choice in the address, and back to all', async () => {
    const fetchMock = api();
    const { router } = open();
    const user = userEvent.setup();
    await screen.findByRole('table');

    const field = screen.getByLabelText('reports.fields.field');
    expect(
      within(field)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['reports.fields.allFields', 'Backend', 'QA', 'UX']);
    await user.selectOptions(field, 'f-qa');
    await waitFor(() => expect(tableRows()).toEqual([['QA', '1', '0', '0']]));
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/hr/reports/fields?fieldId=f-qa');
    expect(router.state.location.search).toBe('?field=f-qa');

    await user.selectOptions(field, '');
    await waitFor(() => expect(tableRows()).toHaveLength(3));
    expect(router.state.location.search).toBe('');
  });

  it('filters by submission month (month and year) through the API and keeps it in the address', async () => {
    const fetchMock = api();
    const { router } = open();
    const user = userEvent.setup();
    await screen.findByRole('table');

    const month = screen.getByLabelText('reports.fields.month');
    const options = within(month).getAllByRole('option');
    expect(options).toHaveLength(13);
    expect(options[0]).toHaveTextContent('reports.fields.allMonths');
    expect(options[1]).toHaveTextContent('January');
    expect(screen.queryByLabelText('reports.fields.year')).not.toBeInTheDocument(); // no month: all time

    await user.selectOptions(month, '02');
    const year = screen.getByLabelText('reports.fields.year');
    expect(year).toHaveValue(
      new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(
        new Date(),
      ),
    );
    await user.clear(year);
    await user.type(year, '20');
    expect(year).toHaveAttribute('aria-invalid', 'true');
    expect(year).toHaveAccessibleDescription('reports.fields.yearInvalid');
    await user.type(year, '31');
    await waitFor(() => expect(router.state.location.search).toBe('?month=2031-02'));
    await waitFor(() => expect(tableRows()[0]).toEqual(['Backend', '3', '1', '1']));
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/hr/reports/fields?month=2031-02');

    await user.selectOptions(month, '');
    await waitFor(() => expect(tableRows()[0]).toEqual(['Backend', '5', '2', '1']));
    expect(router.state.location.search).toBe('');
  });

  it('filters by mentor (the choices come from the API) and keeps it in the address', async () => {
    const fetchMock = api();
    const { router } = open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    const mentor = screen.getByLabelText('reports.fields.mentor');
    await waitFor(() =>
      expect(
        within(mentor)
          .getAllByRole('option')
          .map((o) => o.textContent),
      ).toEqual(['reports.fields.allMentors', 'Mentor One', 'Mentor Two']),
    );
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
      '/api/hr/reports/fields/filters',
    );
    await user.selectOptions(mentor, 'm-1');
    await waitFor(() => expect(tableRows()[0]).toEqual(['Backend', '1', '1', '1']));
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/hr/reports/fields?employeeId=m-1');
    expect(router.state.location.search).toBe('?employee=m-1');
  });

  it('opens with all three filters from the address, in one request', async () => {
    const fetchMock = api();
    open('/hr/reports/fields?field=f-be&month=2031-01&employee=m-2');
    await waitFor(() => expect(tableRows()).toEqual([['Backend', '1', '1', '1']]));
    expect(reportCalls(fetchMock)).toContain(
      '/api/hr/reports/fields?fieldId=f-be&month=2031-01&employeeId=m-2',
    );
    expect(screen.getByLabelText('reports.fields.month')).toHaveValue('01');
    expect(screen.getByLabelText('reports.fields.year')).toHaveValue('2031');
    await waitFor(() => expect(screen.getByLabelText('reports.fields.field')).toHaveValue('f-be'));
    await waitFor(() => expect(screen.getByLabelText('reports.fields.mentor')).toHaveValue('m-2'));
  });

  it('ignores a malformed month in the address (all time)', async () => {
    const fetchMock = api();
    open('/hr/reports/fields?month=2031-13');
    await screen.findByRole('table');
    expect(reportCalls(fetchMock)).toEqual(['/api/hr/reports/fields']);
    expect(screen.getByLabelText('reports.fields.month')).toHaveValue('');
  });

  it('uses the Admin routes in the Admin area', async () => {
    const fetchMock = api();
    open('/admin/reports/fields', 'admin');
    await screen.findByRole('table');
    expect(reportCalls(fetchMock)).toEqual(['/api/admin/reports/fields']);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain(
      '/api/admin/reports/fields/filters',
    );
    expect(screen.getByRole('link', { name: 'reports.back' })).toHaveAttribute(
      'href',
      '/admin/reports',
    );
  });

  it('says it is loading, when there are no fields, or the chosen one is not in the report', async () => {
    api((url) => (url.includes('/filters') ? null : [200, { rows: [] }]));
    const first = open();
    expect(screen.getByRole('status')).toHaveTextContent('common.loading');
    expect(await screen.findByText('reports.fields.empty')).toBeInTheDocument();
    first.unmount();

    api((url) => (url.includes('fieldId') ? [200, { rows: [] }] : null));
    open('/hr/reports/fields?field=unknown');
    expect(await screen.findByText('reports.fields.noMatch')).toBeInTheDocument();
  });

  it('shows a load error without technical details', async () => {
    api(() => [500, { detail: 'Stack trace', code: 'internal' }]);
    open();
    expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
    expect(screen.getByText('reports.fields.loadFailed')).toBeInTheDocument();
    expect(screen.queryByText(/Stack trace|internal|500/)).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('keeps the report when only the mentor choices fail to load', async () => {
    api((url) => (url.includes('/filters') ? [500, {}] : null));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('reports.fields.filtersFailed');
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });

  it.each([
    [
      'ar',
      arMessages,
      'تقرير المجالات',
      ['الطلبات', 'المقبولون', 'المكتمل'],
      ['شهر التقديم', 'المدرّب'],
    ],
    [
      'en',
      enMessages,
      'Fields report',
      ['Applications', 'Accepted', 'Completed'],
      ['Submission month', 'Mentor'],
    ],
  ] as const)('reads in %s', async (language, raw, title, columns, filters) => {
    api();
    open('/hr/reports/fields', 'hr', testI18n(JSON.parse(raw), language));
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    const table = await screen.findByRole('table');
    for (const name of columns) {
      expect(within(table).getByRole('columnheader', { name })).toBeInTheDocument();
    }
    for (const label of filters) expect(screen.getByLabelText(label)).toBeInTheDocument();
  });

  it('lays out with logical (RTL/LTR-neutral) classes only', () => {
    expect(source).not.toMatch(/\b(ml|mr|pl|pr|left|right)-|text-(left|right)\b/);
  });
});

describe('reaching the fields report', () => {
  const signedIn = (role: UserRole): SessionUser => ({
    id: '01a181df-0000-7000-8000-000000000001',
    role,
    email: 'someone@stu.najah.edu',
    name: 'Someone',
  });
  const answer = (url: string): [number, unknown] =>
    url.includes('/reports/fields/filters')
      ? [200, mentors]
      : url.includes('/reports/fields')
        ? [200, { rows }]
        : [200, []];

  it.each([
    ['HR', '/hr/reports', '/api/hr/reports/fields'],
    ['Admin', '/admin/reports', '/api/admin/reports/fields'],
  ] as const)('%s: Reports → Fields report', async (role, reports, endpoint) => {
    const fetchMock = mockFetch((_m, url) => answer(url));
    const { router } = renderRoutes(routes, {
      url: reports,
      auth: fakeAuth({ user: signedIn(role) }),
    });
    await userEvent
      .setup()
      .click(await screen.findByRole('link', { name: 'reports.fields.title' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`${reports}/fields`));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(reportCalls(fetchMock)).toEqual([endpoint]);
  });

  it.each(['Employee', 'Trainee'] as const)('is not opened for %s', async (role) => {
    const fetchMock = mockFetch(() => [200, []]);
    for (const url of ['/hr/reports/fields', '/admin/reports/fields']) {
      const { router, unmount } = renderRoutes(routes, {
        url,
        auth: fakeAuth({ user: signedIn(role) }),
      });
      await waitFor(() => expect(router.state.location.pathname).not.toBe(url));
      unmount();
    }
    expect(reportCalls(fetchMock)).toEqual([]);
  });
});
