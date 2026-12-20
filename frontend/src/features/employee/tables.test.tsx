import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { mockFetch, renderPage, testI18n } from '../../test/render';
import { AvailableTraineesPage } from './AvailableTraineesPage';
import { MyTraineesPage } from './MyTraineesPage';

/** Table UX of the Employee area: available trainees (T15) and my requests (T16). */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');
const available = (applicationId: string, fullName: string) => ({
  applicationId,
  trainee: { fullName, university: 'Example University', major: 'CS', studyYear: 'Fourth year' },
  field: { id: 'f1', name: 'Backend' },
  availableFrom: '2027-02-01',
  availableTo: '2027-04-30',
  hours: 240,
  mandatoryForUniversity: true,
  hasCv: false,
});
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('available trainees table (T15)', () => {
  it('loading, then a caption, the count and a request button named after each trainee', async () => {
    mockFetch((_m, url) =>
      url === '/api/employee/fields'
        ? [200, [{ id: 'f1', name: 'Backend' }]]
        : [200, [available('a1', 'Lina Haddad'), available('a2', 'Omar Saleh')]],
    );
    renderPage(<AvailableTraineesPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    const table = await screen.findByRole('table', { name: 'Available trainees' });
    expect(screen.getByText('Showing 2')).toHaveAttribute('role', 'status');
    expect(
      within(table).getByRole('button', { name: 'I want to train Lina Haddad' }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('button', { name: 'I want to train Omar Saleh' }),
    ).toBeInTheDocument();
  });

  it('while a search runs the old results are replaced by a loading state and the form is busy', async () => {
    let answer: (body: unknown) => void = () => undefined;
    const fetchMock = mockFetch((_m, url) =>
      url === '/api/employee/fields'
        ? [200, [{ id: 'f1', name: 'Backend' }]]
        : [200, [available('a1', 'Lina Haddad')]],
    );
    renderPage(<AvailableTraineesPage />, { i18n: en });
    const user = userEvent.setup();
    await screen.findByRole('table');
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (answer = (body) => resolve(json(body)))),
    );
    await user.selectOptions(screen.getByLabelText('Training field'), 'f1');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.getByRole('form')).toHaveAttribute('aria-busy', 'true');
    act(() => answer([available('a1', 'Lina Haddad')]));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('form')).toHaveAttribute('aria-busy', 'false');
  });

  it('no match for applied filters is not "no trainee at all"; Clear filters loads everyone again', async () => {
    const fetchMock = mockFetch((_m, url) =>
      url === '/api/employee/fields'
        ? [200, [{ id: 'f1', name: 'Backend' }]]
        : url.includes('?')
          ? [200, []]
          : [200, [available('a1', 'Lina Haddad')]],
    );
    renderPage(<AvailableTraineesPage />, { i18n: en });
    const user = userEvent.setup();
    await screen.findByRole('table');
    await user.type(screen.getByLabelText('University'), 'Nowhere');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(
      await screen.findByText('No available trainee matches these filters.'),
    ).toBeInTheDocument();
    expect(screen.queryByText(enMessagesEmpty())).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByLabelText('Training field')).toHaveFocus();
    expect(screen.getByLabelText('University')).toHaveValue('');
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/employee/available-trainees',
      expect.anything(),
    );
  });

  it('with no filter and nobody available, the original empty message is kept', async () => {
    mockFetch((_m, url) => (url === '/api/employee/fields' ? [200, []] : [200, []]));
    renderPage(<AvailableTraineesPage />, { i18n: en });
    expect(await screen.findByText(enMessagesEmpty())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('a failed load offers Try again with the same filters', async () => {
    const fetchMock = mockFetch((_m, url) =>
      url === '/api/employee/fields' ? [200, []] : [500, {}],
    );
    renderPage(<AvailableTraineesPage />, { i18n: en });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the data.');
    fetchMock.mockImplementation(async () => json([available('a1', 'Lina Haddad')]));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
  });

  it('reads in Arabic', async () => {
    mockFetch((_m, url) =>
      url === '/api/employee/fields' ? [200, []] : [200, [available('a1', 'لينا حداد')]],
    );
    renderPage(<AvailableTraineesPage />, { i18n: testI18n(JSON.parse(arMessages), 'ar') });
    expect(await screen.findByRole('table', { name: 'المتدربون المتاحون' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'بدي أدرّب لينا حداد' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('المعروض: 1')).toBeInTheDocument());
  });
});

function enMessagesEmpty(): string {
  return (JSON.parse(enMessages) as { employee: { available: { empty: string } } }).employee
    .available.empty;
}

describe('my requests table (T16)', () => {
  const request = (id: string, note: string, status = 'Pending') => ({
    id,
    applicationId: `app-${id}`,
    traineeName: 'Lina Haddad',
    fieldName: 'Backend',
    note,
    requestedAt: '2027-01-10T08:00:00Z',
    status,
    rejectionReason: null,
  });

  it('loading, then the requests table with a caption, long notes wrapped and an empty note marked', async () => {
    const long = 'A long note '.repeat(40).trim();
    mockFetch((_m, url) =>
      url.endsWith('/mentor-requests')
        ? [200, [request('r1', long), request('r2', '  ', 'Approved')]]
        : [200, []],
    );
    renderPage(<MyTraineesPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    const table = await screen.findByRole('table', { name: 'My requests' });
    const note = within(table).getByText(long);
    expect(note.closest('td')).toHaveClass('break-words');
    expect(within(table).getByText('Not recorded')).toBeInTheDocument();
  });
});
