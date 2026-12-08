import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../public/i18n/ar.json?raw';
import enMessages from '../../public/i18n/en.json?raw';
import source from './MentorProfileReport.tsx?raw';
import type { SessionUser, UserRole } from '../auth/models';
import { routes } from '../routes';
import { fakeAuth, mockFetch, renderRoutes, testI18n } from '../test/render';
import { MentorProfileReport } from './MentorProfileReport';

afterEach(() => vi.unstubAllGlobals());

const CY = Number(
  new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(new Date()),
);
const FIELDS: Record<string, string> = { 'f-qa': 'QA', 'f-web': 'Web' };
/** Each mentor's trainings: start year, field, trainee and (when graded) the evaluation's mean. */
const TRAININGS: Record<
  string,
  { name: string; list: { y: number; f: string; t: string; m: number | null }[] }
> = {
  e1: {
    name: 'Mentor One',
    list: [
      { y: CY, f: 'f-web', t: 'lina', m: 5 },
      { y: CY, f: 'f-web', t: 'lina', m: 4 },
      { y: CY, f: 'f-web', t: 'omar', m: null },
      { y: CY - 2, f: 'f-qa', t: 'lina', m: 2 },
    ],
  },
  e2: { name: 'Mentor Two', list: [{ y: CY - 1, f: 'f-web', t: 'sara', m: null }] },
  e3: { name: 'New Mentor', list: [] },
};
const grade = (means: number[]) => {
  if (means.length === 0) return null;
  const mean = means.reduce((a, b) => a + b, 0) / means.length;
  return mean >= 4.5
    ? 'Excellent'
    : mean >= 4
      ? 'VeryGood'
      : mean >= 3
        ? 'Good'
        : mean >= 2
          ? 'Pass'
          : 'Poor';
};
/** What the server answers (same rules: distinct trainees, assignment records, equally weighted verbal average). */
function figures(list: { y: number; f: string; t: string; m: number | null }[]) {
  return {
    trainees: new Set(list.map((x) => x.t)).size,
    assignments: list.length,
    grade: grade(list.flatMap((x) => (x.m === null ? [] : [x.m]))),
  };
}
function profileOf(id: string, year: number | null, field: string | null) {
  const all = TRAININGS[id]!.list;
  const list = all.filter(
    (x) => (year === null || x.y === year) && (field === null || x.f === field),
  );
  const years = [...new Set(list.map((x) => x.y))].sort((a, b) => b - a);
  return {
    employee: { id, fullName: TRAININGS[id]!.name },
    ...figures(list),
    years: years.map((y) => ({ year: y, ...figures(list.filter((x) => x.y === y)) })),
    options: optionsOf(all),
  };
}
function optionsOf(list: { y: number; f: string }[]) {
  return {
    years: [...new Set(list.map((x) => x.y))].sort((a, b) => b - a),
    fields: [...new Set(list.map((x) => x.f))]
      .map((f) => ({ id: f, name: FIELDS[f]! }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function api(answer: (url: string) => [number, unknown?] | null = () => null) {
  return mockFetch((_method, url) => {
    const custom = answer(url);
    if (custom) return custom;
    const [path, search = ''] = url.split('?');
    const q = new URLSearchParams(search);
    const year = q.get('year') ? Number(q.get('year')) : null;
    const field = q.get('fieldId');
    if (path === '/api/employee/reports/mentor-profile') return [200, profileOf('e1', year, field)];
    if (path === '/api/hr/reports/mentor-profile') {
      const employeeId = q.get('employeeId');
      const ids = Object.keys(TRAININGS).filter((id) => !employeeId || id === employeeId);
      const rows = ids.map((id) => {
        const { employee, trainees, assignments, grade: g } = profileOf(id, year, field);
        return { employee, trainees, assignments, grade: g };
      });
      const everything = ids.flatMap((id) => TRAININGS[id]!.list);
      return [
        200,
        {
          rows,
          options: optionsOf(everything),
          ...(employeeId && ids.length ? { profile: profileOf(employeeId, year, field) } : {}),
        },
      ];
    }
    return [200, []];
  });
}

const reportCalls = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/mentor-profile'));

function open(scope: 'all' | 'own', i18n = testI18n(null, 'en'), query = '') {
  const base = scope === 'all' ? '/hr' : '/employee';
  return renderRoutes(
    [
      {
        path: `${base}/reports/mentor-profile`,
        element: <MentorProfileReport scope={scope} backTo={`${base}/reports`} />,
      },
    ],
    { url: `${base}/reports/mentor-profile${query}`, i18n },
  );
}

const select = (name: string) =>
  screen.getByRole('combobox', { name: `reports.mentorProfile.${name}` });
const options = (name: string) =>
  within(select(name))
    .getAllByRole('option')
    .map((o) => [o.getAttribute('value'), o.textContent]);
const tableRows = (name: string) =>
  within(screen.getByRole('table', { name }))
    .getAllByRole('row')
    .slice(1)
    .map((r) => [
      within(r).getByRole('rowheader').textContent,
      ...within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ]);
/** The summary cards, as label → value. */
const cards = () =>
  Object.fromEntries(
    within(document.querySelector('dl')!)
      .getAllByRole('definition')
      .map((dd) => [dd.previousElementSibling!.textContent, dd.textContent]),
  );
const G = (g: string) => `evaluation.grades.${g}`;

describe('MentorProfileReport', () => {
  it('HR: every employee for the current year by default, with their verbal average; all fields', async () => {
    const fetchMock = api();
    open('all');
    await screen.findByRole('table', { name: 'reports.mentorProfile.title' });
    expect(select('year')).toHaveValue(String(CY));
    expect(select('field')).toHaveValue('');
    expect(reportCalls(fetchMock)).toContain(`/api/hr/reports/mentor-profile?year=${CY}`);
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual([
      'reports.mentorProfile.employee',
      'reports.mentorProfile.trainees',
      'reports.mentorProfile.assignments',
      'reports.mentorProfile.average',
    ]);
    expect(tableRows('reports.mentorProfile.title')).toEqual([
      ['Mentor One', '2', '3', G('Excellent')],
      ['Mentor Two', '0', '0', 'reports.mentorProfile.noGrade'],
      ['New Mentor', '0', '0', 'reports.mentorProfile.noGrade'],
    ]);
    // Years: all years, then the current year and every year with training, newest first.
    expect(options('year')).toEqual([
      ['all', 'reports.mentorProfile.allYears'],
      [String(CY), String(CY)],
      [String(CY - 1), String(CY - 1)],
      [String(CY - 2), String(CY - 2)],
    ]);
    // No number ever stands for an average.
    expect(document.body.textContent).not.toMatch(/\d\.\d/);
  });

  it('HR: one employee shows the summary and the table by year; all years and a field filter every figure', async () => {
    const fetchMock = api();
    const { router } = open('all');
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.selectOptions(select('employee'), 'e1');
    await screen.findByRole('table', { name: 'reports.mentorProfile.byYear' });
    expect(cards()).toEqual({
      'reports.mentorProfile.employee': 'Mentor One',
      'reports.mentorProfile.trainees': '2',
      'reports.mentorProfile.assignments': '3',
      'reports.mentorProfile.average': G('Excellent'),
    });
    expect(tableRows('reports.mentorProfile.byYear')).toEqual([
      [String(CY), '2', '3', G('Excellent')],
    ]);

    await user.selectOptions(select('year'), 'all');
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('4'));
    // All years: Lina once; the average of every graded evaluation (5, 4, 2), not of the yearly grades.
    expect(cards()['reports.mentorProfile.trainees']).toBe('2');
    expect(cards()['reports.mentorProfile.average']).toBe(G('Good'));
    expect(tableRows('reports.mentorProfile.byYear')).toEqual([
      [String(CY), '2', '3', G('Excellent')],
      [String(CY - 2), '1', '1', G('Pass')],
    ]);
    expect(router.state.location.search).toBe('?employee=e1&year=all');
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/hr/reports/mentor-profile?employeeId=e1');

    // Only this employee's fields; with QA: one training, Pass.
    expect(options('field')).toEqual([
      ['', 'reports.mentorProfile.allFields'],
      ['f-qa', 'QA'],
      ['f-web', 'Web'],
    ]);
    await user.selectOptions(select('field'), 'f-qa');
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('1'));
    expect(cards()['reports.mentorProfile.average']).toBe(G('Pass'));
    expect(reportCalls(fetchMock).at(-1)).toBe(
      '/api/hr/reports/mentor-profile?employeeId=e1&fieldId=f-qa',
    );

    // QA in the current year: nothing matches.
    await user.selectOptions(select('year'), String(CY));
    expect(await screen.findByText('reports.mentorProfile.noTrainings')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(document.querySelector('dl')).toBeNull();
    for (const name of ['reports.export.xlsx', 'reports.export.pdf']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }
    expect(router.state.location.search).toBe('?employee=e1&field=f-qa');
  });

  it('HR: changing the employee keeps the year (even one the new employee has no training in) and a field they share', async () => {
    api();
    const { router } = open('all', undefined, `?employee=e1&year=${CY - 2}&field=f-web`);
    const user = userEvent.setup();
    await screen
      .findByRole('table', { name: 'reports.mentorProfile.byYear' })
      .catch(() => undefined);
    await waitFor(() => expect(select('year')).toHaveValue(String(CY - 2)));
    // e2 trained in Web too, never in the year CY − 2.
    await user.selectOptions(select('employee'), 'e2');
    expect(await screen.findByText('reports.mentorProfile.noTrainings')).toBeInTheDocument();
    expect(select('year')).toHaveValue(String(CY - 2)); // kept and still offered
    expect(options('year').map(([v]) => v)).toContain(String(CY - 2));
    expect(select('field')).toHaveValue('f-web');
    expect(router.state.location.search).toBe(`?employee=e2&year=${CY - 2}&field=f-web`);
  });

  it('HR: a field the new employee never trained in falls back to all fields before anything is shown', async () => {
    const fetchMock = api();
    const { router } = open('all', undefined, '?employee=e1&year=all&field=f-qa');
    const user = userEvent.setup();
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('1'));
    await user.selectOptions(select('employee'), 'e2');
    await waitFor(() => expect(router.state.location.search).toBe('?employee=e2&year=all'));
    await waitFor(() => expect(cards()['reports.mentorProfile.employee']).toBe('Mentor Two'));
    expect(select('field')).toHaveValue('');
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/hr/reports/mentor-profile?employeeId=e2');
    // Trainings but no graded evaluation: the counts, "No grade", and exports stay available.
    expect(cards()).toMatchObject({
      'reports.mentorProfile.trainees': '1',
      'reports.mentorProfile.assignments': '1',
      'reports.mentorProfile.average': 'reports.mentorProfile.noGrade',
    });
    expect(tableRows('reports.mentorProfile.byYear')).toEqual([
      [String(CY - 1), '1', '1', 'reports.mentorProfile.noGrade'],
    ]);
    expect(screen.getByRole('button', { name: 'reports.export.xlsx' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('HR: while another choice loads only "loading" shows, never the previous figures; a failed choice shows the error; All employees brings the list back', async () => {
    const inner = api((url) =>
      url.includes('fieldId=f-qa') ? [500, { detail: 'Stack trace', code: 'internal' }] : null,
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/hr/reports/mentor-profile?employeeId=e1') await gate; // e1, all years
        return inner(url, init);
      }),
    );
    const { router } = open('all', undefined, '?employee=e1');
    const user = userEvent.setup();
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('3'));

    await user.selectOptions(select('year'), 'all');
    expect(await screen.findByRole('status')).toHaveTextContent('common.loading');
    expect(document.querySelector('dl')).toBeNull();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    release();
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('4'));

    await user.selectOptions(select('field'), 'f-qa');
    expect(await screen.findByRole('alert')).toHaveTextContent('reports.mentorProfile.loadFailed');
    expect(document.querySelector('dl')).toBeNull();
    expect(screen.queryByText(/Stack trace|internal|500/)).not.toBeInTheDocument();
    for (const name of ['reports.export.xlsx', 'reports.export.pdf']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }

    await user.selectOptions(select('field'), '');
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('4'));
    await user.selectOptions(select('employee'), '');
    await screen.findByRole('table', { name: 'reports.mentorProfile.title' });
    expect(router.state.location.search).toBe('?year=all');
    expect(tableRows('reports.mentorProfile.title').map((r) => r[0])).toEqual([
      'Mentor One',
      'Mentor Two',
      'New Mentor',
    ]);
    expect(document.querySelector('dl')).toBeNull();
  });

  it('Employee: their own profile with the same summary, years and filters (no employee choice)', async () => {
    const fetchMock = api();
    open('own');
    await screen.findByRole('table', { name: 'reports.mentorProfile.byYear' });
    expect(screen.queryByRole('combobox', { name: 'reports.mentorProfile.employee' })).toBeNull();
    expect(select('year')).toHaveValue(String(CY));
    expect(reportCalls(fetchMock)).toEqual([`/api/employee/reports/mentor-profile?year=${CY}`]);
    expect(cards()['reports.mentorProfile.average']).toBe(G('Excellent'));
    const user = userEvent.setup();
    await user.selectOptions(select('year'), 'all');
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('4'));
    expect(tableRows('reports.mentorProfile.byYear')).toHaveLength(2);
    await user.selectOptions(select('field'), 'f-qa');
    await waitFor(() => expect(cards()['reports.mentorProfile.assignments']).toBe('1'));
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/employee/reports/mentor-profile?fieldId=f-qa');
  });

  it('HR: says when there are no employees, or the chosen one is unknown', async () => {
    api((url) =>
      url.startsWith('/api/hr/') ? [200, { rows: [], options: { years: [], fields: [] } }] : null,
    );
    open('all');
    expect(await screen.findByText('reports.mentorProfile.empty')).toBeInTheDocument();
  });

  it('HR: an unknown employee in the address is kept as "—" and matches no employee', async () => {
    api();
    open('all', undefined, '?employee=e404');
    expect(await screen.findByText('reports.mentorProfile.noMatch')).toBeInTheDocument();
    await waitFor(() => expect(options('employee')).toContainEqual(['e404', '—']));
    expect(select('employee')).toHaveValue('e404');
    expect(document.querySelector('dl')).toBeNull();
  });

  it.each(['all', 'own'] as const)(
    '%s: says it is loading, then shows a load error without details',
    async (scope) => {
      api(() => [500, { detail: 'Stack trace', code: 'internal' }]);
      open(scope);
      expect(screen.getByRole('status')).toHaveTextContent('common.loading');
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'reports.mentorProfile.loadFailed',
      );
      expect(screen.queryByText(/Stack trace|internal|500/)).not.toBeInTheDocument();
    },
  );

  it.each([
    [
      'ar',
      arMessages,
      'ملف المدرّب',
      'معدل التقييم',
      'ممتاز',
      'دون تقدير',
      'كل السنوات',
      'السنة',
      'المجال',
    ],
    [
      'en',
      enMessages,
      'Mentor profile',
      'Average evaluation',
      'Excellent',
      'No grade',
      'All years',
      'Year',
      'Field',
    ],
  ] as const)(
    'reads in %s',
    async (language, raw, title, average, excellent, noGrade, allYears, year, field) => {
      const i18n = testI18n(JSON.parse(raw), language);
      api();
      open('all', i18n);
      expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
      const table = await screen.findByRole('table');
      expect(within(table).getByRole('columnheader', { name: average })).toBeInTheDocument();
      expect(within(table).getByText(excellent)).toBeInTheDocument();
      expect(within(table).getAllByText(noGrade).length).toBeGreaterThan(0);
      expect(
        within(screen.getByRole('combobox', { name: year })).getAllByRole('option')[0],
      ).toHaveTextContent(allYears);
      expect(screen.getByRole('combobox', { name: field })).toBeInTheDocument();
    },
  );

  it('lays out with logical (RTL/LTR-neutral) classes only', () => {
    expect(source).not.toMatch(/\b(ml|mr|pl|pr|left|right)-|text-(left|right)\b/);
  });
});

describe('reaching the mentor profile', () => {
  const signedIn = (role: UserRole): SessionUser => ({
    id: '01a181df-0000-7000-8000-000000000001',
    role,
    email: 'someone@stu.najah.edu',
    name: 'Someone',
  });

  it('HR: Reports → Mentor profile', async () => {
    const fetchMock = api();
    const { router } = renderRoutes(routes, {
      url: '/hr/reports',
      auth: fakeAuth({ user: signedIn('HR') }),
    });
    await userEvent
      .setup()
      .click(await screen.findByRole('link', { name: 'reports.mentorProfile.title' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/hr/reports/mentor-profile'));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(reportCalls(fetchMock).sort()).toEqual(
      ['/api/hr/reports/mentor-profile', `/api/hr/reports/mentor-profile?year=${CY}`].sort(),
    );
  });

  it('Employee: the My reports tab → Mentor profile, their own', async () => {
    const fetchMock = api();
    const { router } = renderRoutes(routes, {
      url: '/employee/available',
      auth: fakeAuth({ user: signedIn('Employee') }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: 'employee.nav.reports' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/employee/reports'));
    await user.click(await screen.findByRole('link', { name: 'reports.mentorProfile.title' }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/employee/reports/mentor-profile'),
    );
    expect(await screen.findByText('Mentor One')).toBeInTheDocument();
    expect(reportCalls(fetchMock)).toEqual([`/api/employee/reports/mentor-profile?year=${CY}`]);
  });

  it('Admin: not among the Admin reports (NEW-02)', async () => {
    api();
    renderRoutes(routes, { url: '/admin/reports', auth: fakeAuth({ user: signedIn('Admin') }) });
    expect(await screen.findByRole('link', { name: 'reports.monthly.title' })).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'reports.mentorProfile.title' }),
    ).not.toBeInTheDocument();
  });

  it.each(['Admin', 'Trainee', 'Employee', 'HR'] as const)(
    'is not opened for %s outside their own area',
    async (role) => {
      const fetchMock = api();
      const urls = ['/hr/reports/mentor-profile', '/employee/reports/mentor-profile'].filter(
        (url) =>
          !(role === 'HR' && url.startsWith('/hr')) &&
          !(role === 'Employee' && url.startsWith('/employee')),
      );
      for (const url of urls) {
        const { router, unmount } = renderRoutes(routes, {
          url,
          auth: fakeAuth({ user: signedIn(role) }),
        });
        await waitFor(() => expect(router.state.location.pathname).not.toBe(url));
        unmount();
      }
      expect(reportCalls(fetchMock)).toEqual([]);
    },
  );
});
