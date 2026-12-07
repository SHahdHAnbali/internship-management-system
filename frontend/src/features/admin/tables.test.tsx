import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { mockFetch, renderPage, testI18n } from '../../test/render';
import { AcceptedTraineesPage } from './AcceptedTraineesPage';
import { AuditLogPage } from './AuditLogPage';
import { CriteriaPage } from './CriteriaPage';
import { FieldsPage } from './FieldsPage';

/** Table UX of the Admin area: fields (T1), criteria (T2), accepted trainees (T3), audit log (T4). */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('fields table (T1)', () => {
  const fields = [
    { id: 'f1', name: 'Backend', description: 'APIs', isActive: true },
    { id: 'f2', name: 'QA', description: null, isActive: false },
  ];

  it('loading, then a caption, "Not recorded" for no description and Edit buttons named after their field', async () => {
    mockFetch(() => [200, fields]);
    renderPage(<FieldsPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    const table = await screen.findByRole('table', { name: 'Fields' });
    const qa = within(table).getByText('QA').closest('tr')!;
    expect(within(qa).getByText('Not recorded')).toBeInTheDocument();
    expect(
      within(table).getByRole('button', { name: 'Edit the field Backend' }),
    ).toBeInTheDocument();
    expect(within(table).getByRole('switch', { name: /QA/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('a failed load offers Try again, which reloads', async () => {
    const fetchMock = mockFetch(() => [500, {}]);
    renderPage(<FieldsPage />, { i18n: en });
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fetchMock.mockImplementation(async () => json(fields));
    await userEvent.setup().click(retry);
    expect(await screen.findByRole('table', { name: 'Fields' })).toBeInTheDocument();
  });

  it('closing the edit dialog returns the focus to that row’s Edit button', async () => {
    mockFetch(() => [200, fields]);
    renderPage(<FieldsPage />, { i18n: en });
    const user = userEvent.setup();
    const edit = await screen.findByRole('button', { name: 'Edit the field QA' });
    await user.click(edit);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(edit).toHaveFocus();
  });
});

describe('accepted trainees table (T3)', () => {
  const accepted = (
    applicationId: string,
    fullName: string,
    university: string | null,
    major: string | null,
    fieldName: string,
    hr: { id: string; fullName: string; isHr: boolean },
  ) => ({
    applicationId,
    trainee: { fullName, university, major, studyYear: 'Fourth year' },
    fieldName,
    availableFrom: '2027-02-01',
    availableTo: '2027-04-30',
    hours: 240,
    mandatoryForUniversity: true,
    acceptedAt: null as string | null,
    assignments: [],
    responsibleHr: { acceptedBy: hr, current: hr, changes: [] as object[] },
  });
  const alpha = { id: 'hr-a', fullName: 'HR Alpha', isHr: true };
  const former = { id: 'hr-x', fullName: 'Former HR', isHr: false };
  const list = [
    accepted(
      'a1',
      'Lina Haddad',
      'An-Najah National University',
      'Computer Engineering',
      'QA',
      alpha,
    ),
    accepted('a2', 'سارة أحمد', 'جامعة بيرزيت', 'هندسة', 'Backend', former),
    accepted('a3', 'Omar Saleh', null, null, 'Backend', alpha),
  ];
  const names = () =>
    screen.queryByRole('table')
      ? within(screen.getByRole('table'))
          .getAllByRole('row')
          .slice(1)
          .map((r) => within(r).getAllByRole('cell')[0].textContent)
      : [];

  it('loading, caption, count and "Not recorded" for missing values', async () => {
    mockFetch(() => [200, list]);
    renderPage(<AcceptedTraineesPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(await screen.findByRole('table', { name: 'Accepted trainees' })).toBeInTheDocument();
    expect(screen.getByText('Showing 3 of 3')).toBeInTheDocument();
    const omar = screen.getByText('Omar Saleh').closest('tr')!;
    expect(within(omar).getAllByText('Not recorded')).toHaveLength(3); // university, major, accepted on
  });

  it('searches name, university and major; filters by field and "no longer HR", alone and together', async () => {
    mockFetch(() => [200, list]);
    renderPage(<AcceptedTraineesPage />, { i18n: en });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', {
      name: 'Search by name, university or major',
    });
    await user.type(search, ' najah ');
    expect(names()).toEqual(['Lina Haddad']);
    await user.clear(search);
    await user.type(search, 'هندسة');
    expect(names()).toEqual(['سارة أحمد']);
    await user.clear(search);

    const field = screen.getByRole('combobox', { name: 'Training field' });
    expect(
      within(field)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All fields', 'Backend', 'QA']);
    await user.selectOptions(field, 'Backend');
    expect(names()).toEqual(['سارة أحمد', 'Omar Saleh']);
    const notHr = screen.getByRole('checkbox', {
      name: 'Only those whose responsible person is no longer HR',
    });
    await user.click(notHr);
    expect(names()).toEqual(['سارة أحمد']);
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();
    await user.type(search, 'omar');
    expect(screen.getByText(/Nothing matches/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveFocus();
    expect(notHr).not.toBeChecked();
    expect(names()).toHaveLength(3);
  });

  it('after appointing an HR, a row under "no longer HR" leaves the filter; the focus goes to the count', async () => {
    const users = [
      { id: 'hr-a', fullName: 'HR Alpha', email: 'a@x', department: null, role: 'HR' },
    ];
    const replaced = { ...list[1], responsibleHr: { ...list[1].responsibleHr, current: alpha } };
    mockFetch((method, url) =>
      url === '/api/admin/users' ? [200, users] : method === 'PUT' ? [200, replaced] : [200, list],
    );
    renderPage(<AcceptedTraineesPage />, { i18n: en });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('checkbox', {
        name: 'Only those whose responsible person is no longer HR',
      }),
    );
    await user.click(screen.getByRole('button', { name: /سارة أحمد/ }));
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByRole('combobox');
    await waitFor(() => expect(select).toBeEnabled());
    await user.selectOptions(select, 'hr-a');
    await user.click(within(dialog).getAllByRole('button').at(-1)!); // review
    await user.click(within(dialog).getAllByRole('button').at(-1)!); // confirm
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 0 of 3')).toHaveFocus();
  });

  it('a failed load offers Try again; reads in Arabic', async () => {
    const fetchMock = mockFetch(() => [500, {}]);
    renderPage(<AcceptedTraineesPage />, { i18n: testI18n(JSON.parse(arMessages), 'ar') });
    fetchMock.mockImplementation(async () => json(list));
    await userEvent.setup().click(await screen.findByRole('button', { name: 'حاول مجدداً' }));
    expect(await screen.findByRole('table', { name: 'المتدربون المقبولون' })).toBeInTheDocument();
    expect(screen.getByText('المعروض: 3 من 3')).toBeInTheDocument();
    expect(
      screen.getByRole('checkbox', { name: 'فقط من لم يعد مسؤوله بدور HR' }),
    ).toBeInTheDocument();
  });
});

describe('evaluation criteria table (T2)', () => {
  const criteria = [
    { id: '2', nameAr: 'حضور وغياب', nameEn: 'Attendance', sortOrder: 1, isActive: true },
    { id: '1', nameAr: 'التزام بالمواعيد', nameEn: 'Punctuality', sortOrder: 2, isActive: false },
  ];

  it('loading, caption, the official order kept, Edit buttons named in the reader\u2019s language', async () => {
    mockFetch(() => [200, criteria]);
    renderPage(<CriteriaPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    const table = await screen.findByRole('table', { name: 'Evaluation criteria' });
    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getAllByRole('cell')[0].textContent),
    ).toEqual(['1', '2']);
    expect(
      within(table).getByRole('button', { name: 'Edit the criterion Punctuality' }),
    ).toBeInTheDocument();
  });

  it('a failed load offers Try again; in Arabic the Edit buttons use the Arabic name', async () => {
    const fetchMock = mockFetch(() => [500, {}]);
    renderPage(<CriteriaPage />, { i18n: testI18n(JSON.parse(arMessages), 'ar') });
    fetchMock.mockImplementation(async () => json(criteria));
    await userEvent.setup().click(await screen.findByRole('button', { name: 'حاول مجدداً' }));
    expect(
      await screen.findByRole('button', { name: 'تعديل المعيار حضور وغياب' }),
    ).toBeInTheDocument();
  });
});

describe('audit log table (T4)', () => {
  const entry = (n: number) => ({
    occurredAt: '2031-02-03T10:15:00Z',
    actorType: 'Staff',
    actorId: '01a181df-0000-7000-8000-000000000001',
    actorKnown: true,
    actorName: 'Synthetic Admin',
    actorCurrentRole: 'Admin',
    operation: 'UPDATE',
    table: 'fields',
    entityId: `01a1aaaa-0000-7000-8000-${String(n).padStart(12, '0')}`,
  });

  it('counts only the loaded entries (no total), announces Load more, and pages by cursor; no search box', async () => {
    let release: () => void = () => undefined;
    const fetchMock = mockFetch((_m, url) =>
      url.includes('cursor=')
        ? [200, { hasMore: false, nextCursor: null, entries: [entry(1)] }]
        : [200, { hasMore: true, nextCursor: 'c1.NEXT', entries: [entry(3), entry(2)] }],
    );
    renderPage(<AuditLogPage />, { i18n: en });
    expect(await screen.findByRole('table', { name: 'Audit log' })).toBeInTheDocument();
    expect(screen.getByText('Showing 2')).toHaveAttribute('role', 'status');
    expect(screen.queryByText(/of \d/)).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();

    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementationOnce(
      (url, init) =>
        new Promise<Response>((resolve) => (release = () => resolve(original(url, init)))),
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(screen.getByText('Loading more')).toHaveAttribute('role', 'status');
    release();
    await waitFor(() => expect(screen.getByText('Showing 3')).toBeInTheDocument());
    expect(screen.queryByText('Loading more')).toBeNull();
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('cursor=c1.NEXT');
    expect(screen.queryByText(/old_values|new_values|user agent|ip address/i)).toBeNull();
  });
});
