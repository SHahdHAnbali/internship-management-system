import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { mockFetch, renderPage, renderRoutes, testI18n } from '../../test/render';
import { CertificatesPage } from './CertificatesPage';
import { TrainingsPage } from './TrainingsPage';

/** Table UX of HR trainings (T6, T7) and certificates (T8): search, filters, counts, states, focus. */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');

describe('HR trainings tables (T6, T7)', () => {
  const training = (
    id: string,
    status: string,
    trainee: string,
    mentor: string,
    fieldName: string,
  ) => ({
    id,
    applicationId: `app-${id}`,
    status,
    startDate: '2020-01-01',
    endDate: '2020-03-31',
    endReason: status === 'Active' ? null : 'Recorded reason',
    extensions: [] as never[],
    trainee: { id: `t-${id}`, fullName: trainee, email: `${id}@trainee.example` },
    employee: { id: `e-${mentor}`, fullName: mentor, email: 'mentor@company.example' },
    fieldName,
  });
  const all = [
    training('s1', 'Active', 'Lina Haddad', 'Mentor One', 'QA'),
    training('s2', 'Active', 'سارة أحمد', 'Mentor Two', 'Backend'),
    training('s3', 'Completed', 'Omar Saleh', 'Mentor One', 'Backend'),
  ];
  const region = (name: string) => screen.getByRole('region', { name });
  const namesIn = (name: string) =>
    within(region(name))
      .queryAllByRole('row')
      .slice(1)
      .map((r) => within(r).getAllByRole('cell')[0].textContent);

  it('says it is loading; then each table has a caption and its own count', async () => {
    mockFetch(() => [200, all]);
    renderPage(<TrainingsPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(await screen.findByRole('table', { name: 'Current trainings' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Previous trainings' })).toBeInTheDocument();
    expect(within(region('Current trainings')).getByText('Showing 2 of 2')).toBeInTheDocument();
    expect(within(region('Previous trainings')).getByText('Showing 1 of 1')).toBeInTheDocument();
  });

  it('one search (trainee, mentor, field) and the field filter apply to both tables, keeping the groups', async () => {
    mockFetch(() => [200, all]);
    renderPage(<TrainingsPage />, { i18n: en });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', {
      name: 'Search by trainee, mentor or field',
    });
    await user.type(search, ' mentor one ');
    expect(namesIn('Current trainings')).toEqual(['Lina Haddad']);
    expect(namesIn('Previous trainings')).toEqual(['Omar Saleh']);
    await user.clear(search);
    await user.type(search, 'سارة');
    expect(namesIn('Current trainings')).toEqual(['سارة أحمد']);
    expect(within(region('Previous trainings')).getByText('Showing 0 of 1')).toBeInTheDocument();
    expect(within(region('Previous trainings')).getByText(/Nothing matches/)).toBeInTheDocument();

    await user.clear(search);
    const field = screen.getByRole('combobox', { name: 'Training field' });
    expect(
      within(field)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All fields', 'Backend', 'QA']);
    await user.selectOptions(field, 'Backend');
    expect(namesIn('Current trainings')).toEqual(['سارة أحمد']);
    expect(namesIn('Previous trainings')).toEqual(['Omar Saleh']);
    await user.type(search, 'lina');
    expect(within(region('Current trainings')).getByText('Showing 0 of 2')).toBeInTheDocument();

    const clear = within(region('Current trainings')).getByRole('button', {
      name: 'Clear filters',
    });
    await user.click(clear);
    expect(search).toHaveFocus();
    expect(field).toHaveValue('');
    expect(namesIn('Current trainings')).toHaveLength(2);
  });

  it('searches only the trainee name, mentor and field: text found only in a trainee e-mail matches nothing', async () => {
    mockFetch(() => [200, all]);
    renderPage(<TrainingsPage />, { i18n: en });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', {
      name: 'Search by trainee, mentor or field',
    });
    const find = async (text: string) => {
      await user.clear(search);
      await user.type(search, text);
      return [namesIn('Current trainings'), namesIn('Previous trainings')];
    };
    expect(await find('lina')).toEqual([['Lina Haddad'], []]); // trainee name
    expect(await find('mentor two')).toEqual([['سارة أحمد'], []]); // mentor
    expect(await find('qa')).toEqual([['Lina Haddad'], []]); // field
    expect(await find('backend')).toEqual([['سارة أحمد'], ['Omar Saleh']]); // groups kept
    // Every trainee e-mail is `<id>@trainee.example`; none of these appears in a name, mentor or field.
    for (const emailOnly of ['s1@trainee', 'trainee.example', 's3@']) {
      expect(await find(emailOnly)).toEqual([[], []]);
      expect(within(region('Current trainings')).getByText('Showing 0 of 2')).toBeInTheDocument();
      expect(within(region('Previous trainings')).getByText('Showing 0 of 1')).toBeInTheDocument();
    }
    // The field filter still applies, with the search.
    await user.clear(search);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Training field' }), 'QA');
    expect([namesIn('Current trainings'), namesIn('Previous trainings')]).toEqual([
      ['Lina Haddad'],
      [],
    ]);
    expect(await find('s1@trainee')).toEqual([[], []]);
  });

  it('after ending a training it moves to the previous table under the same filters; the focus goes to the count', async () => {
    let ended = false;
    mockFetch((method) => {
      if (method === 'POST') {
        ended = true;
        return [200, {}];
      }
      return [200, ended ? [{ ...all[0], status: 'Completed' }, all[1], all[2]] : all];
    });
    renderPage(<TrainingsPage />);
    const user = userEvent.setup();
    await user.type(await screen.findByRole('searchbox'), 'mentor');
    const current = region('hr.trainings.current');
    await user.click(
      within(within(current).getByText('Lina Haddad').closest('tr')!).getByRole('button', {
        name: 'hr.trainings.endFor',
      }),
    );
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByLabelText('hr.trainings.kind.completion'));
    fireEvent.change(within(dialog).getByLabelText('hr.trainings.actualEndDate'), {
      target: { value: '2020-03-31' },
    });
    await user.click(within(dialog).getByRole('button', { name: 'hr.trainings.review' }));
    await user.click(within(dialog).getByRole('button', { name: 'hr.trainings.confirm' }));

    await waitFor(() =>
      expect(within(region('hr.trainings.previous')).getByText('Lina Haddad')).toBeInTheDocument(),
    );
    expect(within(region('hr.trainings.current')).queryByText('Lina Haddad')).toBeNull();
    expect(screen.getByRole('searchbox')).toHaveValue('mentor');
    expect(within(region('hr.trainings.current')).getByRole('status')).toHaveFocus();
  });

  it('a failed load is announced with Try again', async () => {
    const fetchMock = mockFetch(() => [500, {}]);
    renderPage(<TrainingsPage />, { i18n: en });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the data.');
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(all), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table', { name: 'Current trainings' })).toBeInTheDocument();
  });
});

describe('HR certificates table (T8)', () => {
  const certificate = (id: string, traineeName: string | null, status: 'Valid' | 'Invalid') => ({
    id,
    applicationId: `a-${id}`,
    traineeName,
    fieldName: 'QA',
    status,
    issuedAt: '2026-11-29T10:00:00Z',
    correctionRequested: false,
    lastEvent: null,
    correctedFields: [] as string[],
    actions:
      status === 'Valid'
        ? { revoke: true, correct: false, requestCorrection: false, reactivate: false }
        : { revoke: false, correct: true, requestCorrection: true, reactivate: false },
    reactivationActive: false,
  });
  const list = [
    certificate('c1', 'Sara Ahmad', 'Valid'),
    certificate('c2', 'سارة أحمد', 'Valid'),
    certificate('c3', 'Omar Ali', 'Invalid'),
  ];
  const open = (i18n = en) =>
    renderRoutes([{ path: '/hr/certificates', element: <CertificatesPage /> }], {
      url: '/hr/certificates',
      i18n,
    });
  const names = () =>
    screen.queryByRole('table')
      ? within(screen.getByRole('table'))
          .getAllByRole('row')
          .slice(1)
          .map((r) => within(r).getAllByRole('cell')[0].textContent)
      : [];

  it('loading, caption, count, and actions named after their trainee; no certificate content', async () => {
    mockFetch(() => [200, list]);
    open();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    const table = await screen.findByRole('table', { name: 'Certificates' });
    expect(screen.getByText('Showing 3 of 3')).toBeInTheDocument();
    expect(
      within(table).getByRole('button', { name: 'Revoke the certificate of Sara Ahmad' }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('button', { name: 'Correct the certificate of Omar Ali' }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('button', { name: 'Reactivate the certificate of Omar Ali' }),
    ).toHaveAttribute('aria-disabled', 'true');
    expect(screen.queryByRole('link')).toBeNull(); // no PDF or preview link
    expect(screen.queryByText(/grade/i)).toBeNull();
  });

  it('searches the trainee name and filters by status, alone and together; Clear filters', async () => {
    mockFetch(() => [200, list]);
    open();
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', { name: 'Search by trainee name' });
    await user.type(search, '  SARA ');
    expect(names()).toEqual(['Sara Ahmad']);
    await user.clear(search);
    await user.type(search, 'سارة');
    expect(names()).toEqual(['سارة أحمد']);
    await user.clear(search);
    const status = screen.getByRole('combobox', { name: 'Status' });
    expect(
      within(status)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All statuses', 'Valid', 'Invalid']);
    await user.selectOptions(status, 'Invalid');
    expect(names()).toEqual(['Omar Ali']);
    await user.type(search, 'sara');
    expect(screen.getByText('Showing 0 of 3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveFocus();
    expect(names()).toHaveLength(3);
  });

  it('a revoked certificate leaves the "Valid" filter at once; the focus goes to the count', async () => {
    let revoked = false;
    mockFetch((method) => {
      if (method === 'POST') {
        revoked = true;
        return [200, { id: 'c1', status: 'Invalid' }];
      }
      return [200, revoked ? [{ ...list[0], status: 'Invalid' }, list[1], list[2]] : list];
    });
    open();
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Status' }), 'Valid');
    await user.click(screen.getByRole('button', { name: 'Revoke the certificate of Sara Ahmad' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason for revocation'), 'Wrong name');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(names()).toEqual(['سارة أحمد']));
    expect(screen.getByText('Showing 1 of 3')).toHaveFocus();
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('Valid');
  });

  it('without a filter, the revoked row stays and the focus moves to its new first action', async () => {
    let revoked = false;
    mockFetch((method) => {
      if (method === 'POST') {
        revoked = true;
        return [200, { id: 'c1', status: 'Invalid' }];
      }
      return [
        200,
        revoked
          ? [{ ...list[0], status: 'Invalid', actions: list[2].actions }, list[1], list[2]]
          : list,
      ];
    });
    open();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: 'Revoke the certificate of Sara Ahmad' }),
    );
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Reason for revocation'), 'Wrong name');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Correct the certificate of Sara Ahmad' }),
      ).toHaveFocus(),
    );
  });

  it('a failed load offers Try again; reads in Arabic', async () => {
    const fetchMock = mockFetch(() => [500, {}]);
    open(testI18n(JSON.parse(arMessages), 'ar'));
    await userEvent.setup().click(await screen.findByRole('button', { name: 'حاول مجدداً' }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(list), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await userEvent.setup().click(await screen.findByRole('button', { name: 'حاول مجدداً' }));
    expect(await screen.findByRole('table', { name: 'الشهادات' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'إلغاء شهادة Sara Ahmad' })).toBeInTheDocument();
  });
});
