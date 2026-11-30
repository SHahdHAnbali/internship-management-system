import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import enMessages from '../../../public/i18n/en.json?raw';
import { mockFetch, renderRoutes, testI18n } from '../../test/render';
import { TraineeHome } from './TraineeHome';

/** Certificates Phase 2G: the trainee's own certificate in the training's card, with the Private ⇄ Public switch. */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');
const CODE = '3J8Q0M2XKZ7P4T9C1V6W5R8N0B';
const application = (id: string, status: string) => ({
  id,
  field: { id: 'f1', name: `Field ${id}` },
  status,
  availableFrom: '2026-07-01',
  availableTo: '2026-08-31',
  hours: 240,
  mandatoryForUniversity: true,
  submittedAt: '2026-06-01T10:00:00Z',
  decidedAt: null,
  rejectionReason: null,
  attachments: [],
});
const certificate = {
  id: 'c1',
  applicationId: 'a1',
  code: CODE,
  url: `https://progineer-ims.pages.dev/c/${CODE}`,
  status: 'Valid',
  visibility: 'Private',
  issuedAt: '2026-11-29T10:00:00Z',
  language: 'ar',
};

describe('trainee certificate', () => {
  it('shows the issued certificate in its own training, Private by default, and switches it to Public and back', async () => {
    const sent: unknown[] = [];
    const fetchMock = mockFetch((method, url, body) => {
      if (url === '/api/trainee/applications')
        return [200, [application('a1', 'Accepted'), application('a2', 'Accepted')]];
      if (url === '/api/trainee/certificates') return [200, [certificate]];
      if (method === 'PUT') {
        sent.push(body);
        return [200, { id: 'c1', visibility: (body as { visibility: string }).visibility }];
      }
      return [404];
    });
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee', i18n: en });
    const card = (await screen.findByText('Field a1')).closest('li')!;
    const panel = await within(card).findByRole('region', { name: 'Certificate' });
    expect(within(panel).getByText('Private')).toBeInTheDocument();
    expect(within(panel).getByText(/only you can view/)).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'View certificate (PDF)' })).toHaveAttribute(
      'href',
      '/api/trainee/certificates/c1/pdf',
    );
    expect(within(panel).getByRole('link', { name: 'Verification page' })).toHaveAttribute(
      'href',
      `/c/${CODE}`,
    );
    // The other training has no certificate.
    const other = screen.getByText('Field a2').closest('li')!;
    expect(within(other).queryByRole('region', { name: 'Certificate' })).toBeNull();

    const toggle = within(panel).getByRole('switch', { name: 'Make my certificate public' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    const user = userEvent.setup();
    await user.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(within(panel).getByText('Public')).toBeInTheDocument();
    expect(
      within(panel).getByText(/copies others already saved are not affected/),
    ).toBeInTheDocument();
    await user.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(sent).toEqual([{ visibility: 'Public' }, { visibility: 'Private' }]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/trainee/certificates/c1/visibility',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('a refused change keeps the shown visibility', async () => {
    mockFetch((_method, url) => {
      if (url === '/api/trainee/applications') return [200, [application('a1', 'Accepted')]];
      if (url === '/api/trainee/certificates') return [200, [certificate]];
      return [404, { status: 404 }];
    });
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee', i18n: en });
    const toggle = await screen.findByRole('switch', { name: 'Make my certificate public' });
    await userEvent.setup().click(toggle);
    expect(
      await screen.findByText('The certificate visibility could not be changed.'),
    ).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });

  it('asks for certificates only when a training was accepted, and the board works if they cannot be read', async () => {
    const fetchMock = mockFetch((_m, url) => {
      if (url === '/api/trainee/applications') return [200, [application('a1', 'UnderReview')]];
      return [500, { status: 500 }];
    });
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee', i18n: en });
    expect(await screen.findByText('Field a1')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/trainee/certificates', expect.anything());
  });

  it('a revoked certificate shows Invalid, with no PDF link and no visibility switch (C17)', async () => {
    mockFetch((_m, url) => {
      if (url === '/api/trainee/applications') return [200, [application('a1', 'Accepted')]];
      if (url === '/api/trainee/certificates')
        return [200, [{ ...certificate, status: 'Invalid', visibility: 'Public' }]];
      return [404];
    });
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee', i18n: en });
    const panel = await screen.findByRole('region', { name: 'Certificate' });
    expect(within(panel).getByText('Invalid')).toBeInTheDocument();
    expect(within(panel).getByText(/was revoked/)).toBeInTheDocument();
    expect(within(panel).queryByRole('switch')).toBeNull();
    expect(within(panel).queryByRole('link', { name: /PDF/ })).toBeNull();
    expect(within(panel).getByRole('link', { name: 'Verification page' })).toBeInTheDocument();
  });
});
