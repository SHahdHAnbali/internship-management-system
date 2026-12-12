import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { TraineeHistoryReport } from '../../features/hr/TraineeHistoryReport';
import { mockFetch, renderRoutes, testI18n } from '../../test/render';
import { FieldsReport } from '../FieldsReport';
import { HiringPipelineReport } from '../HiringPipelineReport';
import { MentorProfileReport } from '../MentorProfileReport';
import { MonthlyReport } from '../MonthlyReport';
import type { ExportDocument } from './model';

/**
 * Exporting the four reports from their pages: what each one hands to the exporter is exactly what the page shows
 * (same columns, rows and filters), built from the data already loaded; exporting fetches nothing. The files themselves
 * are tested in export.test.ts. Synthetic data only.
 */
const files = vi.hoisted(() => ({
  exportFile: vi.fn(async (_doc: unknown, _format: string): Promise<Blob> => new Blob(['file'])),
  saveFile: vi.fn((_blob: Blob, _fileName: string): void => undefined),
}));
vi.mock('./files', async (original) => ({
  ...(await original<typeof import('./files')>()),
  ...files,
}));

beforeEach(() => {
  files.exportFile.mockClear();
  files.saveFile.mockClear();
  files.exportFile.mockImplementation(async () => new Blob(['file']));
});
afterEach(() => vi.unstubAllGlobals());

const en = () => testI18n(null, 'en');
const lastDocument = () => files.exportFile.mock.calls.at(-1)![0] as ExportDocument;
const lastFormat = () => files.exportFile.mock.calls.at(-1)![1] as string;
const savedName = () => files.saveFile.mock.calls.at(-1)![1] as string;
const tableRows = (table = screen.getByRole('table')) =>
  within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent));

async function exportAs(format: 'xlsx' | 'pdf') {
  await userEvent.setup().click(screen.getByRole('button', { name: `reports.export.${format}` }));
  await waitFor(() => expect(files.saveFile).toHaveBeenCalled());
}

describe('monthly report export (HR and Admin)', () => {
  const filters = {
    fields: [{ id: 'f-qa', name: 'QA' }],
    employees: [{ id: 'e-1', fullName: 'Mentor One' }],
  };
  const report = (rows: unknown[]) => ({
    month: '2031-02',
    monthStart: '2031-02-01',
    monthEnd: '2031-02-28',
    rows,
  });
  const row = {
    assignmentId: 's1',
    traineeName: 'Synthetic Trainee',
    employee: { id: 'e-1', fullName: 'Mentor One' },
    field: { id: 'f-qa', name: 'QA' },
    startDate: '2031-01-10',
    endDate: '2031-02-14',
  };
  const open = (area: 'hr' | 'admin', answer: (url: string) => [number, unknown?], i18n = en()) => {
    const fetchMock = mockFetch((_m, url) =>
      url.includes('/filters') ? [200, filters] : answer(url),
    );
    renderRoutes(
      [
        {
          path: `/${area}/reports/monthly`,
          element: <MonthlyReport area={area} backTo={`/${area}/reports`} />,
        },
      ],
      { url: `/${area}/reports/monthly?month=2031-02&field=f-qa&employee=e-1`, i18n },
    );
    return fetchMock;
  };

  it.each(['hr', 'admin'] as const)(
    '%s: exports exactly the shown rows, with the month and filters, without fetching',
    async (area) => {
      const fetchMock = open(area, () => [200, report([row])]);
      await screen.findByRole('table');
      await waitFor(() =>
        expect(screen.getByLabelText('reports.monthly.employee')).toHaveValue('e-1'),
      );
      const calls = fetchMock.mock.calls.length;

      await exportAs('xlsx');
      const doc = lastDocument();
      expect(lastFormat()).toBe('xlsx');
      expect(savedName()).toBe('ims-monthly-report-2031-02.xlsx');
      expect(doc.sections[0]!.columns.map((c) => c.label)).toEqual([
        'reports.monthly.trainee',
        'reports.monthly.employee',
        'reports.monthly.field',
        'reports.monthly.from',
        'reports.monthly.to',
      ]);
      expect(doc.sections[0]!.rows).toEqual(tableRows());
      expect(doc.details).toEqual([
        expect.stringContaining('February 2031'),
        'reports.monthly.field: QA',
        'reports.monthly.employee: Mentor One',
      ]);
      expect(fetchMock.mock.calls.length).toBe(calls); // nothing new was fetched

      await exportAs('pdf');
      expect(lastFormat()).toBe('pdf');
      expect(savedName()).toBe('ims-monthly-report-2031-02.pdf');
    },
  );

  it('exports an empty month with the page’s empty message', async () => {
    open('hr', () => [200, report([])]);
    await screen.findByText('reports.monthly.empty');
    await exportAs('xlsx');
    expect(lastDocument().sections[0]).toMatchObject({ rows: [], empty: 'reports.monthly.empty' });
  });

  it('cannot export while the report is loading or failed', async () => {
    open('hr', () => [500]);
    expect(await screen.findByRole('alert')).toHaveTextContent('reports.monthly.loadFailed');
    const button = screen.getByRole('button', { name: 'reports.export.xlsx' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(button);
    expect(files.exportFile).not.toHaveBeenCalled();
  });

  it('says so when the file cannot be prepared', async () => {
    files.exportFile.mockImplementation(async () => {
      throw new Error('font missing');
    });
    open('hr', () => [200, report([row])]);
    await screen.findByRole('table');
    await userEvent.setup().click(screen.getByRole('button', { name: 'reports.export.pdf' }));
    expect(await screen.findByText('reports.export.failed')).toBeInTheDocument();
    expect(files.saveFile).not.toHaveBeenCalled();
    expect(screen.queryByText(/font missing/)).not.toBeInTheDocument();
  });

  it.each([
    ['ar', arMessages, 'التقرير الشهري', 'rtl', 'تصدير Excel', 'المتدرب'],
    ['en', enMessages, 'Monthly report', 'ltr', 'Export Excel', 'Trainee'],
  ] as const)(
    'exports in %s, with the page’s own labels and direction',
    async (language, raw, title, direction, button, trainee) => {
      open('hr', () => [200, report([row])], testI18n(JSON.parse(raw), language));
      await screen.findByRole('table');
      await userEvent.setup().click(screen.getByRole('button', { name: button }));
      await waitFor(() => expect(files.saveFile).toHaveBeenCalled());
      const doc = lastDocument();
      expect(doc).toMatchObject({ title, direction, language });
      expect(doc.sections[0]!.columns[0]!.label).toBe(trainee);
    },
  );
});

describe('fields report export (HR and Admin)', () => {
  const rows = [
    { field: { id: 'f-be', name: 'Backend' }, applications: 5, accepted: 2, completed: 1 },
    { field: { id: 'f-qa', name: 'QA' }, applications: 1, accepted: 1, completed: 1 },
  ];
  const mentors = { employees: [{ id: 'm-1', fullName: 'Mentor One' }] };

  it.each([
    ['hr', 'xlsx'],
    ['admin', 'pdf'],
    ['hr', 'pdf'],
    ['admin', 'xlsx'],
  ] as const)(
    '%s (%s): exports the three counts as numbers, as shown, with the month, field and mentor in use',
    async (area, format) => {
      mockFetch((_m, url) =>
        url.includes('/filters')
          ? [200, mentors]
          : [200, { rows: url.includes('fieldId=f-qa') ? [rows[1]] : rows }],
      );
      renderRoutes(
        [
          {
            path: `/${area}/reports/fields`,
            element: <FieldsReport area={area} backTo={`/${area}/reports`} />,
          },
        ],
        { url: `/${area}/reports/fields?field=f-qa&month=2031-02&employee=m-1`, i18n: en() },
      );
      await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2));
      await waitFor(() =>
        expect(screen.getByLabelText('reports.fields.mentor')).toHaveValue('m-1'),
      );
      await exportAs(format);
      expect(lastFormat()).toBe(format);
      const doc = lastDocument();
      expect(doc.sections[0]!.columns.map((c) => c.label)).toEqual([
        'reports.fields.field',
        'reports.fields.applications',
        'reports.fields.accepted',
        'reports.fields.completed',
      ]);
      expect(doc.sections[0]!.rows).toEqual([['QA', 1, 1, 1]]); // exactly the table's row
      expect(doc.sections[0]!.columns.map((c) => Boolean(c.numeric))).toEqual([
        false,
        true,
        true,
        true,
      ]);
      expect(doc.details).toEqual([
        'reports.fields.month: February 2031',
        'reports.fields.field: QA',
        'reports.fields.mentor: Mentor One',
      ]);
      expect(savedName()).toMatch(
        new RegExp(`^ims-fields-report-\\d{4}-\\d{2}-\\d{2}\\.${format}$`),
      );
    },
  );

  it('without filters: all months, fields and mentors', async () => {
    mockFetch((_m, url) => (url.includes('/filters') ? [200, mentors] : [200, { rows }]));
    renderRoutes(
      [{ path: '/hr/reports/fields', element: <FieldsReport area="hr" backTo="/hr/reports" /> }],
      { url: '/hr/reports/fields', i18n: en() },
    );
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(3));
    await exportAs('xlsx');
    const doc = lastDocument();
    expect(doc.details).toEqual([
      'reports.fields.month: reports.fields.allMonths',
      'reports.fields.field: reports.fields.allFields',
      'reports.fields.mentor: reports.fields.allMentors',
    ]);
    expect(doc.sections[0]!.rows).toEqual([
      ['Backend', 5, 2, 1],
      ['QA', 1, 1, 1],
    ]);
  });
});

describe('mentor profile export', () => {
  const CY = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(
      new Date(),
    ),
  );
  const options = { years: [CY, CY - 1], fields: [{ id: 'f-web', name: 'Web' }] };
  const one = {
    employee: { id: 'e1', fullName: 'Mentor One' },
    trainees: 2,
    assignments: 3,
    grade: 'VeryGood',
  };
  const profile = (overrides: object = {}) => ({
    ...one,
    years: [
      { year: CY, trainees: 2, assignments: 2, grade: 'Excellent' },
      { year: CY - 1, trainees: 1, assignments: 1, grade: null },
    ],
    options,
    ...overrides,
  });
  const openAt = (scope: 'all' | 'own', query = '', i18n = en()) => {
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
  };

  it.each(['xlsx', 'pdf'] as const)(
    'HR, one employee (%s): the employee and filters, then the summary, then one table by year; grades as words',
    async (format) => {
      mockFetch((_m, url) => [
        200,
        { rows: [one], options, ...(url.includes('employeeId=e1') ? { profile: profile() } : {}) },
      ]);
      openAt('all', '?employee=e1&year=all&field=f-web');
      await screen.findByRole('table', { name: 'reports.mentorProfile.byYear' });
      await waitFor(() =>
        expect(screen.getByLabelText('reports.mentorProfile.employee')).toHaveValue('e1'),
      );
      await exportAs(format);
      expect(lastFormat()).toBe(format);
      const doc = lastDocument();
      expect(doc.details).toEqual([
        'reports.mentorProfile.employee: Mentor One',
        'reports.mentorProfile.year: reports.mentorProfile.allYears',
        'reports.mentorProfile.field: Web',
      ]);
      expect(doc.sections.map((s) => s.heading)).toEqual([
        'reports.mentorProfile.summary',
        'reports.mentorProfile.byYear',
      ]);
      expect(doc.sections[0]!.rows).toEqual([[2, 3, 'evaluation.grades.VeryGood']]);
      expect(doc.sections[1]!.columns.map((c) => c.label)).toEqual([
        'reports.mentorProfile.year',
        'reports.mentorProfile.trainees',
        'reports.mentorProfile.assignments',
        'reports.mentorProfile.average',
      ]);
      expect(doc.sections[1]!.rows).toEqual([
        [String(CY), 2, 2, 'evaluation.grades.Excellent'],
        [String(CY - 1), 1, 1, 'reports.mentorProfile.noGrade'],
      ]);
      // No number stands for an average: every numeric cell is a whole count, and the grades are words.
      const cells = doc.sections.flatMap((s) => s.rows.flat());
      expect(cells.filter((c) => typeof c === 'number').every((c) => Number.isInteger(c))).toBe(
        true,
      );
      expect(doc.sections.flatMap((s) => s.rows.map((r) => r.at(-1)))).toEqual(
        expect.arrayContaining(['evaluation.grades.VeryGood', 'reports.mentorProfile.noGrade']),
      );
      expect(doc.sections.flatMap((s) => s.rows.map((r) => typeof r.at(-1)))).not.toContain(
        'number',
      );
      expect(savedName()).toMatch(
        new RegExp(`^ims-mentor-profile-\\d{4}-\\d{2}-\\d{2}\\.${format}$`),
      );
    },
  );

  it('HR, every employee: the list with the average column, and the filters in use', async () => {
    mockFetch(() => [
      200,
      {
        rows: [one, { ...one, employee: { id: 'e2', fullName: 'Mentor Two' }, grade: null }],
        options,
      },
    ]);
    openAt('all');
    await screen.findByRole('table', { name: 'reports.mentorProfile.title' });
    await exportAs('xlsx');
    const doc = lastDocument();
    expect(doc.details).toEqual([
      'reports.mentorProfile.employee: reports.mentorProfile.allEmployees',
      `reports.mentorProfile.year: ${CY}`,
      'reports.mentorProfile.field: reports.mentorProfile.allFields',
    ]);
    expect(doc.sections[0]!.rows).toEqual([
      ['Mentor One', 2, 3, 'evaluation.grades.VeryGood'],
      ['Mentor Two', 2, 3, 'reports.mentorProfile.noGrade'],
    ]);
  });

  it.each(['xlsx', 'pdf'] as const)(
    'HR (%s): no employees at all, or an unknown employee: an empty list that says so, as the page',
    async (format) => {
      mockFetch(() => [200, { rows: [], options: { years: [], fields: [] } }]);
      const first = openAt('all');
      await screen.findByText('reports.mentorProfile.empty');
      await exportAs(format);
      expect(lastFormat()).toBe(format);
      expect(lastDocument().sections).toEqual([
        expect.objectContaining({ rows: [], empty: 'reports.mentorProfile.empty' }),
      ]);
      expect(lastDocument().details[0]).toBe(
        'reports.mentorProfile.employee: reports.mentorProfile.allEmployees',
      );
      first.unmount();

      files.exportFile.mockClear();
      mockFetch((_m, url) => [
        200,
        { rows: url.includes('employeeId=') ? [] : [one], options: { years: [], fields: [] } },
      ]);
      openAt('all', '?employee=e404');
      await screen.findByText('reports.mentorProfile.noMatch');
      await waitFor(() =>
        expect(screen.getByLabelText('reports.mentorProfile.employee')).toHaveValue('e404'),
      );
      await exportAs(format);
      expect(lastDocument().sections).toEqual([
        expect.objectContaining({ rows: [], empty: 'reports.mentorProfile.noMatch' }),
      ]);
      expect(lastDocument().details[0]).toBe('reports.mentorProfile.employee: —'); // as the selector
    },
  );

  it('Employee: their own profile, named; no trainings matching: both exports are disabled and nothing is built', async () => {
    let empty = false;
    mockFetch(() => [
      200,
      empty ? profile({ trainees: 0, assignments: 0, grade: null, years: [] }) : profile(),
    ]);
    const first = openAt('own');
    await screen.findByRole('table', { name: 'reports.mentorProfile.byYear' });
    await exportAs('pdf');
    expect(lastDocument().details[0]).toBe('reports.mentorProfile.employee: Mentor One');
    expect(savedName()).toMatch(/^ims-my-mentor-profile-/);
    first.unmount();

    empty = true;
    files.exportFile.mockClear();
    openAt('own');
    expect(await screen.findByText('reports.mentorProfile.noTrainings')).toBeInTheDocument();
    for (const name of ['reports.export.xlsx', 'reports.export.pdf']) {
      const button = screen.getByRole('button', { name });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await userEvent.setup().click(button);
    }
    expect(files.exportFile).not.toHaveBeenCalled();
  });

  it.each([
    ['ar', arMessages, 'ملف المدرّب', 'معدل التقييم', 'جيد جدًا', 'دون تقدير'],
    ['en', enMessages, 'Mentor profile', 'Average evaluation', 'Very Good', 'No grade'],
  ] as const)(
    'exports in %s with the page’s own words',
    async (language, raw, title, average, veryGood, noGrade) => {
      mockFetch(() => [200, profile()]);
      const messages = JSON.parse(raw);
      openAt('own', '', testI18n(messages, language));
      await screen.findByRole('table');
      await userEvent
        .setup()
        .click(screen.getByRole('button', { name: messages.reports.export.xlsx as string }));
      await waitFor(() => expect(files.saveFile).toHaveBeenCalled());
      const doc = lastDocument();
      expect(doc).toMatchObject({ title, language, direction: language === 'ar' ? 'rtl' : 'ltr' });
      expect(doc.sections[0]!.columns.at(-1)!.label).toBe(average);
      expect(doc.sections[0]!.rows[0]!.at(-1)).toBe(veryGood);
      expect(doc.sections[1]!.rows[1]!.at(-1)).toBe(noGrade);
    },
  );
});

describe('trainee history export (HR)', () => {
  const trainees = [
    { id: 't1', email: 'synthetic@trainee.example', fullName: 'Synthetic Trainee' },
  ];
  const application = (
    id: string,
    fieldId: string,
    fieldName: string,
    assignments: unknown[],
    contactLogs: unknown[],
  ) => ({
    id,
    status: 'Accepted',
    fieldId,
    fieldName,
    availableFrom: '2031-01-01',
    availableTo: '2031-06-30',
    hours: 240,
    submittedAt: '2030-12-01T10:00:00Z',
    decidedAt: '2030-12-02T10:00:00Z',
    rejectionReason: null,
    assignments,
    contactLogs,
  });
  const assignment = (id: string, mentor: [string, string], start: string, end: string) => ({
    id,
    employeeId: mentor[0],
    employeeName: mentor[1],
    status: 'Completed',
    startDate: start,
    endDate: end,
    endReason: null,
  });
  const note = (id: string, summary: string) => ({
    id,
    contactDate: '2031-02-15',
    method: 'Phone',
    summary,
    recordedAt: '2031-02-15T10:00:00Z',
    authorName: 'HR Person',
  });
  const ONE: [string, string] = ['e1', 'Mentor One'];
  const TWO: [string, string] = ['e2', 'Mentor Two'];
  /** The API: the field and employee filters narrow the assignment segments only. */
  const server = () =>
    mockFetch((_m, url) => {
      if (url === '/api/hr/trainees') return [200, trainees];
      const q = new URLSearchParams(url.split('?')[1] ?? '');
      const keep = (fieldId: string, s: ReturnType<typeof assignment>) =>
        (!q.get('fieldId') || q.get('fieldId') === fieldId) &&
        (!q.get('employeeId') || q.get('employeeId') === s.employeeId);
      const qa = [assignment('s1', ONE, '2031-01-01', '2031-01-31')];
      const backend = [assignment('s2', TWO, '2031-03-01', '2031-03-31')];
      return [
        200,
        {
          totalTrainings: 2,
          mentors: [
            { id: 'e1', fullName: 'Mentor One' },
            { id: 'e2', fullName: 'Mentor Two' },
          ],
          trainee: {
            id: 't1',
            email: 'synthetic@trainee.example',
            fullName: 'Synthetic Trainee',
            phone: '+000-SYNTHETIC',
          },
          applications: [
            application(
              'a1',
              'f-qa',
              'QA',
              qa.filter((s) => keep('f-qa', s)),
              [note('c1', 'First call.')],
            ),
            application(
              'a2',
              'f-be',
              'Backend',
              backend.filter((s) => keep('f-be', s)),
              [note('c2', 'Second call.')],
            ),
          ],
        },
      ];
    });
  const openAt = (query: string, i18n = en()) =>
    renderRoutes([{ path: '/hr/reports/trainee-history', element: <TraineeHistoryReport /> }], {
      url: `/hr/reports/trainee-history${query}`,
      i18n,
    });

  it('exports the trainings as filtered and every contact note, with the filters in use, and no contact details', async () => {
    const fetchMock = server();
    renderRoutes([{ path: '/hr/reports/trainee-history', element: <TraineeHistoryReport /> }], {
      url: '/hr/reports/trainee-history?trainee=t1&field=f-be',
      i18n: en(),
    });
    const trainings = await screen.findByRole('region', {
      name: 'hr.reports.traineeHistory.trainings',
    });
    await waitFor(() => expect(within(trainings).getAllByRole('row')).toHaveLength(2));
    const calls = fetchMock.mock.calls.length;

    await exportAs('xlsx');
    const doc = lastDocument();
    const [shownTrainings, shownNotes] = doc.sections;
    expect(shownTrainings!.rows).toEqual(tableRows(within(trainings).getByRole('table')));
    expect(shownTrainings!.rows).toHaveLength(1);
    // Every contact note, as the page shows them (never filtered).
    const notesTable = within(
      screen.getByRole('region', { name: 'hr.reports.traineeHistory.contactNotes' }),
    ).getByRole('table');
    expect(shownNotes!.rows).toEqual(tableRows(notesTable));
    expect(shownNotes!.rows.map((r) => r[2]).sort()).toEqual(['First call.', 'Second call.']);
    expect(doc.details).toEqual(
      expect.arrayContaining([
        'hr.reports.traineeHistory.trainee: Synthetic Trainee',
        'training.fields.field: Backend',
      ]),
    );
    expect(savedName()).toMatch(/^ims-trainee-history-Synthetic-Trainee-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const text = JSON.stringify(doc);
    expect(text).not.toContain('synthetic@trainee.example');
    expect(text).not.toContain('+000-SYNTHETIC');
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it.each(['xlsx', 'pdf'] as const)(
    '%s: the employee filter (NEW-14) narrows the trainings, names the employee, and keeps every note',
    async (format) => {
      server();
      openAt('?trainee=t1&employee=e2');
      const trainings = await screen.findByRole('region', {
        name: 'hr.reports.traineeHistory.trainings',
      });
      await waitFor(() => expect(within(trainings).getAllByRole('row')).toHaveLength(2));
      await exportAs(format);
      expect(lastFormat()).toBe(format);
      const doc = lastDocument();
      expect(doc.details).toEqual([
        'hr.reports.traineeHistory.trainee: Synthetic Trainee',
        'hr.reports.traineeHistory.employee: Mentor Two',
        'hr.reports.traineeHistory.filtersHint',
      ]);
      expect(doc.sections[0]!.rows.map((r) => r[1])).toEqual(['Mentor Two']);
      expect(doc.sections[1]!.rows.map((r) => r[2]).sort()).toEqual([
        'First call.',
        'Second call.',
      ]);
      expect(JSON.stringify(doc)).not.toMatch(/"e2"|"e1"/); // a name, never an id
    },
  );

  it('with the field too, an empty selection exports the no-match message and every note', async () => {
    server();
    openAt('?trainee=t1&field=f-qa&employee=e2');
    expect(
      await screen.findByText('hr.reports.traineeHistory.noMatchingTrainings'),
    ).toBeInTheDocument();
    await exportAs('pdf');
    const doc = lastDocument();
    expect(doc.details).toEqual(
      expect.arrayContaining([
        'training.fields.field: QA',
        'hr.reports.traineeHistory.employee: Mentor Two',
      ]),
    );
    expect(doc.sections[0]).toMatchObject({
      rows: [],
      empty: 'hr.reports.traineeHistory.noMatchingTrainings',
    });
    expect(doc.sections[1]!.rows).toHaveLength(2);
  });

  it.each([
    ['ar', arMessages, 'الموظف: Mentor Two', 'rtl'],
    ['en', enMessages, 'Employee: Mentor Two', 'ltr'],
  ] as const)('exports the employee in %s', async (language, raw, line, direction) => {
    server();
    const messages = JSON.parse(raw);
    openAt('?trainee=t1&employee=e2', testI18n(messages, language));
    const trainings = await screen.findByRole('region', {
      name: messages.hr.reports.traineeHistory.trainings as string,
    });
    await waitFor(() => expect(within(trainings).getAllByRole('row')).toHaveLength(2));
    await userEvent
      .setup()
      .click(screen.getByRole('button', { name: messages.reports.export.xlsx as string }));
    await waitFor(() => expect(files.saveFile).toHaveBeenCalled());
    expect(lastDocument().details).toContain(line);
    expect(lastDocument().direction).toBe(direction);
  });
});

describe('hiring pipeline export (R41)', () => {
  const CY = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(
      new Date(),
    ),
  );
  const candidate = (rank: number, name: string, grade: string | null) => ({
    rank,
    trainee: { id: `t${rank}`, fullName: name },
    field: { id: 'f-web', name: 'Web' },
    mentor: { id: 'm1', fullName: 'Mentor One' },
    startDate: '2030-02-01',
    endDate: '2030-05-31',
    grade,
    recommendation: 'Yes',
  });
  const options = {
    years: [CY],
    fields: [{ id: 'f-web', name: 'Web' }],
    mentors: [{ id: 'm1', fullName: 'Mentor One' }],
  };
  const openAt = (query = '', i18n = en()) =>
    renderRoutes([{ path: '/hr/reports/hiring-pipeline', element: <HiringPipelineReport /> }], {
      url: `/hr/reports/hiring-pipeline${query}`,
      i18n,
    });

  it.each(['xlsx', 'pdf'] as const)(
    '%s: the filters in use, then the seven columns in the page’s order; the rank is the only number',
    async (format) => {
      mockFetch(() => [
        200,
        { rows: [candidate(1, 'Lina', 'Excellent'), candidate(2, 'Hadi', null)], options },
      ]);
      openAt();
      await screen.findByRole('table');
      await exportAs(format);
      expect(lastFormat()).toBe(format);
      const doc = lastDocument();
      expect(doc.title).toBe('reports.hiringPipeline.title');
      expect(doc.details).toEqual([
        `reports.hiringPipeline.year: ${CY}`,
        'reports.hiringPipeline.field: reports.hiringPipeline.allFields',
        'reports.hiringPipeline.mentor: reports.hiringPipeline.allMentors',
      ]);
      expect(doc.sections).toHaveLength(1);
      expect(doc.sections[0]!.columns.map((c) => c.label)).toEqual([
        'reports.hiringPipeline.rank',
        'reports.hiringPipeline.trainee',
        'reports.hiringPipeline.field',
        'reports.hiringPipeline.mentor',
        'reports.hiringPipeline.period',
        'reports.hiringPipeline.grade',
        'reports.hiringPipeline.recommendation',
      ]);
      expect(doc.sections[0]!.rows).toEqual([
        [
          1,
          'Lina',
          'Web',
          'Mentor One',
          'reports.hiringPipeline.periodValue',
          'evaluation.grades.Excellent',
          'evaluation.draft.recommendations.Yes',
        ],
        [
          2,
          'Hadi',
          'Web',
          'Mentor One',
          'reports.hiringPipeline.periodValue',
          'reports.hiringPipeline.noGrade',
          'evaluation.draft.recommendations.Yes',
        ],
      ]);
      // Only the rank is a number; no evaluation value, comment or id travels into the file.
      const cells = doc.sections[0]!.rows.flat();
      expect(cells.filter((c) => typeof c === 'number')).toEqual([1, 2]);
      expect(JSON.stringify(doc)).not.toMatch(/t1|t2|f-web|m1|score|mean|comment/);
      expect(savedName()).toMatch(
        new RegExp(`^ims-hiring-pipeline-\\d{4}-\\d{2}-\\d{2}\\.${format}$`),
      );
    },
  );

  it('names the field and mentor in use, and all years; an empty list exports its message', async () => {
    mockFetch((_m, url) => [
      200,
      { rows: url.includes('fieldId') ? [] : [candidate(1, 'Lina', 'Good')], options },
    ]);
    openAt('?year=all&field=f-web&employee=m1');
    expect(await screen.findByText('reports.hiringPipeline.empty')).toBeInTheDocument();
    await exportAs('pdf');
    expect(lastDocument().details).toEqual([
      'reports.hiringPipeline.year: reports.hiringPipeline.allYears',
      'reports.hiringPipeline.field: Web',
      'reports.hiringPipeline.mentor: Mentor One',
    ]);
    expect(lastDocument().sections[0]).toMatchObject({
      rows: [],
      empty: 'reports.hiringPipeline.empty',
    });
  });

  it.each([
    ['ar', arMessages, 'خط التوظيف', 'التقدير النهائي', 'جيد جدًا', 'نعم'],
    ['en', enMessages, 'Hiring pipeline', 'Final grade', 'Very Good', 'Yes'],
  ] as const)(
    'exports in %s with the page’s own words',
    async (language, raw, title, grade, veryGood, yes) => {
      mockFetch(() => [200, { rows: [candidate(1, 'Lina', 'VeryGood')], options }]);
      const messages = JSON.parse(raw);
      openAt('', testI18n(messages, language));
      await screen.findByRole('table');
      await userEvent
        .setup()
        .click(screen.getByRole('button', { name: messages.reports.export.xlsx as string }));
      await waitFor(() => expect(files.saveFile).toHaveBeenCalled());
      const doc = lastDocument();
      expect(doc).toMatchObject({ title, language, direction: language === 'ar' ? 'rtl' : 'ltr' });
      expect(doc.sections[0]!.columns[5]!.label).toBe(grade);
      expect(doc.sections[0]!.rows[0]!.slice(5)).toEqual([veryGood, yes]);
      const from = new Date('2030-02-01T00:00:00Z').toLocaleDateString(language, {
        timeZone: 'UTC',
      });
      expect(doc.sections[0]!.rows[0]![4]).toContain(from);
    },
  );
});
