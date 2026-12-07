import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { mockFetch, renderPage, testI18n } from '../../test/render';
import { ApplicationsPage } from './ApplicationsPage';

/** HR applications list (T5): server status filter, browser search, states, in the server's order. */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');
const application = (
  id: string,
  fullName: string | null,
  email: string,
  university: string | null,
  field: string,
  status = 'Submitted',
) => ({
  id,
  status,
  submittedAt: '2027-01-10T08:00:00Z',
  field: { id: `f-${field}`, name: field },
  trainee: { email, fullName, university },
});
const submitted = [
  application('a1', 'Lina Haddad', 'lina@trainee.example', 'Example University', 'Backend'),
  application('a2', 'سارة أحمد', 'sara@trainee.example', 'جامعة النجاح', 'QA'),
  application('a3', null, 'omar@trainee.example', null, 'Backend'),
];
const names = () =>
  screen.queryByRole('table')
    ? within(screen.getByRole('table'))
        .getAllByRole('link')
        .map((l) => l.textContent)
    : [];

describe('HR applications list', () => {
  it('loads the Submitted ones first, in the server order, with a caption, a count and the detail links', async () => {
    const fetchMock = mockFetch(() => [200, submitted]);
    renderPage(<ApplicationsPage />, { i18n: en });
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(await screen.findByRole('table', { name: 'Training applications' })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/hr/applications?status=Submitted',
      expect.anything(),
    );
    expect(names()).toEqual(['Lina Haddad', 'سارة أحمد', 'omar@trainee.example']);
    expect(screen.getByRole('link', { name: 'Lina Haddad' })).toHaveAttribute(
      'href',
      '/hr/applications/a1',
    );
    expect(screen.getByText('Showing 3 of 3')).toHaveAttribute('role', 'status');
    expect(screen.getByText('Not recorded')).toBeInTheDocument(); // no university
  });

  it('searches the name or e-mail, university and field (trimmed, any case, Arabic too), keeping the order', async () => {
    mockFetch(() => [200, submitted]);
    renderPage(<ApplicationsPage />, { i18n: en });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', {
      name: 'Search by name, email, university or field',
    });
    await user.type(search, '  LINA ');
    expect(names()).toEqual(['Lina Haddad']);
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'OMAR@');
    expect(names()).toEqual(['omar@trainee.example']);
    await user.clear(search);
    await user.type(search, 'النجاح');
    expect(names()).toEqual(['سارة أحمد']);
    await user.clear(search);
    await user.type(search, 'backend');
    expect(names()).toEqual(['Lina Haddad', 'omar@trainee.example']);
  });

  it('no match: says so; Clear filters shows them all and returns to the search', async () => {
    mockFetch(() => [200, submitted]);
    renderPage(<ApplicationsPage />, { i18n: en });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox');
    await user.type(search, 'nobody');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByText(/Nothing matches the search/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveFocus();
    expect(names()).toHaveLength(3);
  });

  it('changing the status hides the previous list while the new one loads, then names the empty status', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const fetchMock = mockFetch((_m, url) =>
      url.endsWith('Submitted') ? [200, submitted] : [200, []],
    );
    renderPage(<ApplicationsPage />, { i18n: en });
    const user = userEvent.setup();
    await screen.findByRole('table');

    // The Rejected request is held until `answer` is called.
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          answer = () =>
            resolve(
              new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
            );
        }),
    );
    await user.selectOptions(screen.getByLabelText('Status'), 'Rejected');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    act(() => answer(null));
    expect(
      await screen.findByText('No applications with the status “Rejected”.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      '/api/hr/applications?status=Rejected',
      expect.anything(),
    );

    await user.selectOptions(screen.getByLabelText('Status'), '');
    await waitFor(() => expect(screen.getByText('No applications.')).toBeInTheDocument());
  });

  it('a failed load is announced and Try again asks again', async () => {
    const fetchMock = mockFetch(() => [500, { detail: 'Stack trace' }]);
    renderPage(<ApplicationsPage />, { i18n: en });
    expect(await screen.findByRole('alert')).toHaveTextContent(/./);
    expect(screen.queryByText(/Stack trace/)).not.toBeInTheDocument();
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(submitted), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reads in Arabic', async () => {
    mockFetch(() => [200, submitted]);
    renderPage(<ApplicationsPage />, { i18n: testI18n(JSON.parse(arMessages), 'ar') });
    expect(await screen.findByRole('table', { name: 'طلبات التدريب' })).toBeInTheDocument();
    expect(
      screen.getByRole('searchbox', { name: 'ابحث بالاسم أو الإيميل أو الجامعة أو المجال' }),
    ).toBeInTheDocument();
    expect(screen.getByText('المعروض: 3 من 3')).toBeInTheDocument();
  });
});
