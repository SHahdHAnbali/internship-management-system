import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { mockFetch, renderPage, testI18n } from '../../test/render';
import { EvaluationsPage } from './EvaluationsPage';

/** Table UX of the evaluations list (T11), shared by the Employee and HR areas. */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');
const item = (applicationId: string, traineeName: string | null, status: string) => ({
  applicationId,
  traineeName,
  fieldName: 'QA',
  endStatus: 'Completed',
  endDate: '2031-03-01',
  capacities: ['FinalMentor'],
  status,
});
const list = [
  item('a1', 'Lina Haddad', 'NotStarted'),
  item('a2', 'سارة أحمد', 'Draft'),
  item('a3', 'Omar Saleh', 'Submitted'),
];
const names = () =>
  screen.queryByRole('table')
    ? within(screen.getByRole('table'))
        .getAllByRole('row')
        .slice(1)
        .map((r) => within(r).getAllByRole('cell')[0].textContent)
    : [];

describe('evaluations table (T11)', () => {
  it.each(['/employee/evaluations', '/hr/evaluations'])(
    'in %s: loading, caption, count and links into the same area; no score anywhere',
    async (base) => {
      mockFetch(() => [200, list]);
      renderPage(<EvaluationsPage base={base} />, { i18n: en });
      expect(screen.getByRole('status')).toHaveTextContent('Loading');
      expect(await screen.findByRole('table', { name: 'Evaluations' })).toBeInTheDocument();
      expect(screen.getByText('Showing 3 of 3')).toBeInTheDocument();
      expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', `${base}/a1`);
      expect(screen.queryAllByText(/%|average|grade|score/i)).toEqual([]);
    },
  );

  it('searches the trainee name and filters by status, alone and together; Clear filters', async () => {
    mockFetch(() => [200, list]);
    renderPage(<EvaluationsPage base="/hr/evaluations" />, { i18n: en });
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', { name: 'Search by trainee name' });
    await user.type(search, '  LINA ');
    expect(names()).toEqual(['Lina Haddad']);
    await user.clear(search);
    await user.type(search, 'سارة');
    expect(names()).toEqual(['سارة أحمد']);
    await user.clear(search);
    const status = screen.getByRole('combobox', { name: 'Evaluation' });
    expect(
      within(status)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All statuses', 'Not started', 'Draft', 'Submitted']);
    await user.selectOptions(status, 'Submitted');
    expect(names()).toEqual(['Omar Saleh']);
    await user.type(search, 'lina');
    expect(screen.getByText('Showing 0 of 3')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveFocus();
    expect(names()).toHaveLength(3);
  });

  it('a failed load offers Try again; reads in Arabic', async () => {
    const fetchMock = mockFetch(() => [500, {}]);
    renderPage(<EvaluationsPage base="/employee/evaluations" />, {
      i18n: testI18n(JSON.parse(arMessages), 'ar'),
    });
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(list), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await userEvent.setup().click(await screen.findByRole('button', { name: 'حاول مجدداً' }));
    expect(await screen.findByRole('table', { name: 'التقييمات' })).toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'ابحث باسم المتدرب' })).toBeInTheDocument();
  });
});
