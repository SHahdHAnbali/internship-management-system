import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../public/i18n/ar.json?raw';
import enMessages from '../../public/i18n/en.json?raw';
import source from './HiringPipelineReport.tsx?raw';
import type { SessionUser, UserRole } from '../auth/models';
import { routes } from '../routes';
import { fakeAuth, mockFetch, renderRoutes, testI18n } from '../test/render';
import { HiringPipelineReport } from './HiringPipelineReport';

afterEach(() => vi.unstubAllGlobals());

const CY = Number(
  new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(new Date()),
);
const FIELDS: Record<string, string> = { 'f-qa': 'QA', 'f-web': 'Web' };
const MENTORS: Record<string, string> = { m1: 'Mentor One', m2: 'Mentor Two' };
/** The candidates in the server's order (it ranks them): latest training's year, field and final mentor. */
const CANDIDATES = [
  { id: 't1', name: 'Lina', y: CY, f: 'f-web', m: 'm1', grade: 'Excellent' },
  { id: 't2', name: 'Omar', y: CY, f: 'f-qa', m: 'm2', grade: 'Excellent' },
  { id: 't3', name: 'Sara', y: CY - 1, f: 'f-web', m: 'm2', grade: 'VeryGood' },
  { id: 't4', name: 'Hadi', y: CY, f: 'f-web', m: 'm1', grade: null },
];

/** What the server answers: the candidates matching the filters, ranked again from 1, and every choice. */
function server(q: URLSearchParams) {
  const year = q.get('year') ? Number(q.get('year')) : null;
  const rows = CANDIDATES.filter(
    (c) =>
      (year === null || c.y === year) &&
      (!q.get('fieldId') || c.f === q.get('fieldId')) &&
      (!q.get('employeeId') || c.m === q.get('employeeId')),
  ).map((c, i) => ({
    rank: i + 1,
    trainee: { id: c.id, fullName: c.name },
    field: { id: c.f, name: FIELDS[c.f]! },
    mentor: { id: c.m, fullName: MENTORS[c.m]! },
    startDate: `${c.y}-02-01`,
    endDate: `${c.y}-05-31`,
    grade: c.grade,
    recommendation: 'Yes',
  }));
  return {
    rows,
    options: {
      years: [CY, CY - 1],
      fields: Object.entries(FIELDS).map(([id, name]) => ({ id, name })),
      mentors: Object.entries(MENTORS).map(([id, fullName]) => ({ id, fullName })),
    },
  };
}

function api(answer: (url: string) => [number, unknown?] | null = () => null) {
  return mockFetch((_method, url) => {
    const custom = answer(url);
    if (custom) return custom;
    const [path, search = ''] = url.split('?');
    if (path === '/api/hr/reports/hiring-pipeline')
      return [200, server(new URLSearchParams(search))];
    return [200, []];
  });
}
const reportCalls = (fetchMock: ReturnType<typeof mockFetch>) =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes('/hiring-pipeline'));

function open(i18n = testI18n(null, 'en'), query = '') {
  return renderRoutes(
    [{ path: '/hr/reports/hiring-pipeline', element: <HiringPipelineReport /> }],
    { url: `/hr/reports/hiring-pipeline${query}`, i18n },
  );
}
const select = (name: string) =>
  screen.getByRole('combobox', { name: `reports.hiringPipeline.${name}` });
const options = (name: string) =>
  within(select(name))
    .getAllByRole('option')
    .map((o) => [o.getAttribute('value'), o.textContent]);
const tableRows = () =>
  within(screen.getByRole('table', { name: 'reports.hiringPipeline.title' }))
    .getAllByRole('row')
    .slice(1)
    .map((r) => [
      within(r).getByRole('rowheader').textContent,
      ...within(r)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ]);
const names = () => tableRows().map((r) => r[0]);
const G = (g: string) => `evaluation.grades.${g}`;

describe('HiringPipelineReport', () => {
  it('opens on the current year, all fields and all mentors: the ranked candidates, seven columns, words only', async () => {
    const fetchMock = api();
    open();
    await screen.findByRole('table', { name: 'reports.hiringPipeline.title' });
    expect(reportCalls(fetchMock)).toEqual([`/api/hr/reports/hiring-pipeline?year=${CY}`]);
    expect(select('year')).toHaveValue(String(CY));
    expect(select('field')).toHaveValue('');
    expect(select('mentor')).toHaveValue('');
    expect(
      within(screen.getByRole('table'))
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual([
      'reports.hiringPipeline.rank',
      'reports.hiringPipeline.trainee',
      'reports.hiringPipeline.field',
      'reports.hiringPipeline.mentor',
      'reports.hiringPipeline.period',
      'reports.hiringPipeline.grade',
      'reports.hiringPipeline.recommendation',
    ]);
    // Row header first in the accessible order: the trainee, then the rank and the other cells.
    expect(tableRows()).toEqual([
      [
        'Lina',
        '1',
        'Web',
        'Mentor One',
        'reports.hiringPipeline.periodValue',
        G('Excellent'),
        'evaluation.draft.recommendations.Yes',
      ],
      [
        'Omar',
        '2',
        'QA',
        'Mentor Two',
        'reports.hiringPipeline.periodValue',
        G('Excellent'),
        'evaluation.draft.recommendations.Yes',
      ],
      [
        'Hadi',
        '3',
        'Web',
        'Mentor One',
        'reports.hiringPipeline.periodValue',
        'reports.hiringPipeline.noGrade',
        'evaluation.draft.recommendations.Yes',
      ],
    ]);
    expect(options('year')).toEqual([
      ['all', 'reports.hiringPipeline.allYears'],
      [String(CY), String(CY)],
      [String(CY - 1), String(CY - 1)],
    ]);
    expect(options('mentor')).toEqual([
      ['', 'reports.hiringPipeline.allMentors'],
      ['m1', 'Mentor One'],
      ['m2', 'Mentor Two'],
    ]);
    // No number stands for an evaluation, and no link to one.
    expect(document.body.textContent).not.toMatch(/\d\.\d/);
    expect(within(screen.getByRole('table')).queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: /edit|hire|decision/i })).toBeNull();
  });

  it('filters by all years, field and final mentor together, in the address, with ranks from the server', async () => {
    const fetchMock = api();
    const { router } = open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.selectOptions(select('year'), 'all');
    await waitFor(() => expect(names()).toEqual(['Lina', 'Omar', 'Sara', 'Hadi']));
    expect(reportCalls(fetchMock).at(-1)).toBe('/api/hr/reports/hiring-pipeline');
    expect(router.state.location.search).toBe('?year=all');

    await user.selectOptions(select('field'), 'f-web');
    await waitFor(() => expect(names()).toEqual(['Lina', 'Sara', 'Hadi']));
    await user.selectOptions(select('mentor'), 'm2');
    await waitFor(() => expect(names()).toEqual(['Sara']));
    expect(tableRows()[0]![1]).toBe('1');
    expect(reportCalls(fetchMock).at(-1)).toBe(
      '/api/hr/reports/hiring-pipeline?fieldId=f-web&employeeId=m2',
    );
    expect(router.state.location.search).toBe('?year=all&field=f-web&employee=m2');

    // The current year again: nothing matches; the empty list says so.
    await user.selectOptions(select('year'), String(CY));
    expect(await screen.findByText('reports.hiringPipeline.empty')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(router.state.location.search).toBe('?field=f-web&employee=m2');

    // Back to everything of the current year.
    await user.selectOptions(select('field'), '');
    await user.selectOptions(select('mentor'), '');
    await waitFor(() => expect(names()).toEqual(['Lina', 'Omar', 'Hadi']));
    expect(router.state.location.search).toBe('');
  });

  it('opens on the filters kept in the address; an unknown choice is kept as "—"', async () => {
    const fetchMock = api();
    open(undefined, `?year=${CY - 1}&field=f-web&employee=m9`);
    expect(await screen.findByText('reports.hiringPipeline.empty')).toBeInTheDocument();
    expect(reportCalls(fetchMock)).toEqual([
      `/api/hr/reports/hiring-pipeline?year=${CY - 1}&fieldId=f-web&employeeId=m9`,
    ]);
    expect(select('year')).toHaveValue(String(CY - 1));
    expect(select('field')).toHaveValue('f-web');
    expect(options('mentor')).toContainEqual(['m9', '—']);
    expect(select('mentor')).toHaveValue('m9');
  });

  it('while another choice loads only "loading" shows, never the previous rows; a later answer never overwrites a newer one', async () => {
    const inner = api();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/hr/reports/hiring-pipeline') await gate; // all years: slow
        return inner(url, init);
      }),
    );
    open();
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.selectOptions(select('year'), 'all');
    expect(await screen.findByRole('status')).toHaveTextContent('common.loading');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    // A newer choice answers first; the slow, older answer arrives afterwards and is ignored.
    await user.selectOptions(select('year'), String(CY - 1));
    await waitFor(() => expect(names()).toEqual(['Sara']));
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(names()).toEqual(['Sara']);
  });

  it('says when the report cannot load, without details, and disables the exports', async () => {
    api(() => [500, { detail: 'Stack trace', code: 'internal' }]);
    open();
    expect(screen.getByRole('status')).toHaveTextContent('common.loading');
    expect(await screen.findByRole('alert')).toHaveTextContent('reports.hiringPipeline.loadFailed');
    expect(screen.queryByText(/Stack trace|internal|500/)).not.toBeInTheDocument();
    for (const name of ['reports.export.xlsx', 'reports.export.pdf']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true');
    }
  });

  it.each([
    ['ar', arMessages, 'خط التوظيف', 'التقدير النهائي', 'ممتاز', 'دون تقدير', 'نعم', 'كل السنوات'],
    [
      'en',
      enMessages,
      'Hiring pipeline',
      'Final grade',
      'Excellent',
      'No grade',
      'Yes',
      'All years',
    ],
  ] as const)(
    'reads in %s',
    async (language, raw, title, grade, excellent, noGrade, yes, allYears) => {
      api();
      open(testI18n(JSON.parse(raw), language));
      expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
      const table = await screen.findByRole('table');
      expect(within(table).getByRole('columnheader', { name: grade })).toBeInTheDocument();
      expect(within(table).getAllByText(excellent)).toHaveLength(2);
      expect(within(table).getByText(noGrade)).toBeInTheDocument();
      expect(within(table).getAllByText(yes)).toHaveLength(3);
      expect(
        within(screen.getAllByRole('combobox')[0]!).getAllByRole('option')[0],
      ).toHaveTextContent(allYears);
      // The training period: both dates, in the page's language.
      const period = within(table).getAllByRole('row')[1]!.textContent!;
      expect(period).toContain(
        new Date(`${CY}-02-01T00:00:00Z`).toLocaleDateString(language, { timeZone: 'UTC' }),
      );
      expect(period).toContain(
        new Date(`${CY}-05-31T00:00:00Z`).toLocaleDateString(language, { timeZone: 'UTC' }),
      );
    },
  );

  it('lays out with logical (RTL/LTR-neutral) classes only', () => {
    expect(source).not.toMatch(/\b(ml|mr|pl|pr|left|right)-|text-(left|right)\b/);
  });
});

describe('reaching the hiring pipeline', () => {
  const signedIn = (role: UserRole): SessionUser => ({
    id: '01a181df-0000-7000-8000-000000000001',
    role,
    email: 'someone@stu.najah.edu',
    name: 'Someone',
  });

  it('HR: Reports → Hiring pipeline', async () => {
    const fetchMock = api();
    const { router } = renderRoutes(routes, {
      url: '/hr/reports',
      auth: fakeAuth({ user: signedIn('HR') }),
    });
    await userEvent
      .setup()
      .click(await screen.findByRole('link', { name: 'reports.hiringPipeline.title' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/hr/reports/hiring-pipeline'));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(reportCalls(fetchMock)).toEqual([`/api/hr/reports/hiring-pipeline?year=${CY}`]);
  });

  it('Admin and Employee: not among their reports', async () => {
    api();
    const admin = renderRoutes(routes, {
      url: '/admin/reports',
      auth: fakeAuth({ user: signedIn('Admin') }),
    });
    expect(await screen.findByRole('link', { name: 'reports.monthly.title' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'reports.hiringPipeline.title' })).toBeNull();
    admin.unmount();
    renderRoutes(routes, {
      url: '/employee/reports',
      auth: fakeAuth({ user: signedIn('Employee') }),
    });
    expect(
      await screen.findByRole('link', { name: 'reports.mentorProfile.title' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'reports.hiringPipeline.title' })).toBeNull();
  });

  it.each(['Admin', 'Trainee', 'Employee'] as const)('is not opened for %s', async (role) => {
    const fetchMock = api();
    const url = '/hr/reports/hiring-pipeline';
    const { router } = renderRoutes(routes, { url, auth: fakeAuth({ user: signedIn(role) }) });
    await waitFor(() => expect(router.state.location.pathname).not.toBe(url));
    expect(reportCalls(fetchMock)).toEqual([]);
  });
});
