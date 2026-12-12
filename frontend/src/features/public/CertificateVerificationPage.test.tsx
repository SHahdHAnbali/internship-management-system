import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import enMessages from '../../../public/i18n/en.json?raw';
import arMessages from '../../../public/i18n/ar.json?raw';
import { mockFetch, renderRoutes, testI18n } from '../../test/render';
import { CertificateVerificationPage } from './CertificateVerificationPage';

/** Certificates Phase 2G: the public `/c/:code` page shows only what the API returns, in Arabic and English. */
afterEach(() => vi.unstubAllGlobals());

const CODE = '3J8Q0M2XKZ7P4T9C1V6W5R8N0B';
const en = testI18n(JSON.parse(enMessages), 'en');
const ar = testI18n(JSON.parse(arMessages), 'ar');
const open = (i18n = en, code = CODE) =>
  renderRoutes([{ path: '/c/:code', element: <CertificateVerificationPage /> }], {
    url: `/c/${code}`,
    i18n,
  });

describe('certificate verification page', () => {
  it('a Public, Valid certificate: its status, code, date and language, and links to its PDF (no other data)', async () => {
    const fetchMock = mockFetch(() => [
      200,
      {
        state: 'valid',
        code: CODE,
        url: `https://progineer-ims.pages.dev/c/${CODE}`,
        issuedAt: '2026-11-29T10:00:00Z',
        language: 'ar',
      },
    ]);
    open();
    expect(screen.getByRole('status')).toHaveTextContent('Checking the certificate');
    expect(
      await screen.findByRole('heading', { name: 'This certificate is valid' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Valid')).toBeInTheDocument();
    expect(screen.getByText(CODE)).toBeInTheDocument();
    expect(screen.getByText('Arabic')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/public/certificate-verification?code=${CODE}`,
      expect.objectContaining({ method: 'GET' }),
    );
    const view = screen.getByRole('link', { name: 'View certificate (PDF)' });
    expect(view).toHaveAttribute('href', `/api/public/certificate-verification/pdf?code=${CODE}`);
    expect(view).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name: 'Download PDF' })).toHaveAttribute(
      'href',
      `/api/public/certificate-verification/pdf?code=${CODE}&download=1`,
    );
    // The page never embeds or frames anything (the site CSP allows neither), and shows no image of a certificate
    // (the only image is the site logo in the header).
    expect(document.querySelector('main')!.querySelector('iframe, object, embed, img')).toBeNull();
  });

  it('unavailable (unknown, malformed or Private alike): one neutral message, no code, no PDF', async () => {
    mockFetch(() => [200, { state: 'unavailable' }]);
    open(en, 'not-a-code');
    expect(
      await screen.findByRole('heading', { name: 'Certificate not available' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /PDF/ })).toBeNull();
    expect(screen.queryByText('not-a-code')).toBeNull();
    expect(screen.queryByText('Valid')).toBeNull();
  });

  it('Invalid: says so plainly, with no PDF and nothing that looks like a valid certificate', async () => {
    mockFetch(() => [200, { state: 'invalid', code: CODE }]);
    open();
    expect(
      await screen.findByRole('heading', { name: 'This certificate is not valid' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Invalid')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /PDF/ })).toBeNull();
    expect(screen.queryByText('This certificate is valid')).toBeNull();
  });

  it('a failed check: an error with a retry that asks again', async () => {
    let calls = 0;
    mockFetch(() => (++calls === 1 ? [500, { status: 500 }] : [200, { state: 'unavailable' }]));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Verification could not be completed',
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(
      await screen.findByRole('heading', { name: 'Certificate not available' }),
    ).toBeInTheDocument();
    expect(calls).toBe(2);
  });

  it('in Arabic', async () => {
    mockFetch(() => [
      200,
      {
        state: 'valid',
        code: CODE,
        url: `https://progineer-ims.pages.dev/c/${CODE}`,
        issuedAt: '2026-11-29T10:00:00Z',
        language: 'en',
      },
    ]);
    open(ar);
    expect(await screen.findByRole('heading', { name: 'هذه الشهادة صالحة' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'التحقق من الشهادة' }),
    ).toBeInTheDocument();
    expect(screen.getByText('الإنجليزية')).toBeInTheDocument();
    // The code stays left-to-right inside the Arabic page.
    expect(screen.getByText(CODE)).toHaveAttribute('dir', 'ltr');
    await waitFor(() => expect(document.title).toContain('التحقق من الشهادة'));
  });

  describe('sharing on LinkedIn (R33, C22)', () => {
    const valid = {
      state: 'valid',
      code: CODE,
      url: `https://progineer-ims.pages.dev/c/${CODE}`,
      issuedAt: '2026-11-29T10:00:00Z',
      language: 'ar',
    };

    it('a Public, Valid certificate: a share link with the approved public URL of this certificate, in a new tab', async () => {
      mockFetch(() => [200, valid]);
      open();
      const share = await screen.findByRole('link', { name: 'Share on LinkedIn' });
      const href = new URL(share.getAttribute('href')!);
      expect(href.origin + href.pathname).toBe('https://www.linkedin.com/sharing/share-offsite/');
      expect(href.searchParams.get('url')).toBe(`https://progineer-ims.pages.dev/c/${CODE}`);
      expect([...href.searchParams.keys()]).toEqual(['url']);
      expect(share).toHaveAttribute('target', '_blank');
      expect(share).toHaveAttribute('rel', 'noopener noreferrer');
      // The private hint belongs to the trainee's own page only.
      expect(screen.queryByText(/Make your certificate public/)).toBeNull();
      // The PDF links stay as they were.
      expect(screen.getByRole('link', { name: 'View certificate (PDF)' })).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Download PDF' })).toBeInTheDocument();
    });

    it.each([
      ['Invalid (revoked)', { state: 'invalid', code: CODE }],
      ['unavailable (unknown or Private alike)', { state: 'unavailable' }],
    ])('%s: no share link, no hint, nothing about LinkedIn', async (_name, answer) => {
      mockFetch(() => [200, answer]);
      open();
      await screen.findByRole('heading', {
        name:
          answer.state === 'invalid'
            ? 'This certificate is not valid'
            : 'Certificate not available',
      });
      expect(screen.queryByRole('link', { name: 'Share on LinkedIn' })).toBeNull();
      expect(screen.queryByText(/LinkedIn/)).toBeNull();
      expect(document.body.innerHTML).not.toContain('linkedin.com');
    });

    it('a valid answer whose URL is not the approved one shares nothing', async () => {
      mockFetch(() => [
        200,
        { ...valid, url: `https://preview.progineer-ims.pages.dev/c/${CODE}` },
      ]);
      open();
      await screen.findByRole('heading', { name: 'This certificate is valid' });
      expect(screen.queryByRole('link', { name: 'Share on LinkedIn' })).toBeNull();
    });

    it('in Arabic', async () => {
      mockFetch(() => [200, valid]);
      open(ar);
      expect(await screen.findByRole('link', { name: 'مشاركة على LinkedIn' })).toBeInTheDocument();
    });
  });
});
