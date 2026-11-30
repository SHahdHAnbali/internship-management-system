import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { fakeAuth, renderRoutes, testI18n } from '../../test/render';
import { HrArea } from './HrArea';
import { SignaturePage } from './SignaturePage';

afterEach(() => vi.unstubAllGlobals());

/** The header of a PNG of the given size (signature and IHDR): what the page reads before upload (synthetic). */
function pngBytes(width: number, height: number, padding = 0) {
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32(13),
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32(width),
    ...u32(height),
    8,
    6,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...new Array<number>(padding).fill(0),
  ]);
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const UPLOADED = {
  uploaded: true,
  contentType: 'image/png',
  sizeBytes: 1200,
  width: 300,
  height: 100,
  uploadedAt: '2026-11-30T10:00:00Z',
};

/** The HR signature API; `put` answers the upload and records what was sent. */
function api(initial: object, put: () => Response = () => json(200, UPLOADED)) {
  let status = initial;
  const sent: { body: unknown; type: string | null }[] = [];
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: () => 'blob:own-signature', revokeObjectURL: () => {} }),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/hr/signature' && (!init?.method || init.method === 'GET'))
        return json(200, status);
      if (url === '/api/hr/signature/image')
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200 });
      if (url === '/api/hr/signature' && init?.method === 'PUT') {
        sent.push({ body: init.body, type: (init.body as Blob).type });
        const response = put();
        if (response.ok) status = UPLOADED;
        return response;
      }
      return json(404, {});
    }),
  );
  return sent;
}

const render = () =>
  renderRoutes([{ path: '/hr/signature', element: <SignaturePage /> }], { url: '/hr/signature' });

describe('HR signature (C8)', () => {
  it('none yet: says so, explains the history rule, and uploads the chosen image file as is', async () => {
    const sent = api({ uploaded: false });
    render();
    const user = userEvent.setup();
    expect(await screen.findByText('hr.signature.none')).toBeInTheDocument();
    expect(screen.getByText('hr.signature.history')).toBeInTheDocument();
    const input = screen.getByLabelText('hr.signature.file');
    expect(input).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp');
    const file = new File([pngBytes(300, 100)], 'signature.png', { type: 'image/png' });
    await user.upload(input, file);
    await user.click(screen.getByRole('button', { name: 'hr.signature.upload' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toBe(file);
    expect(sent[0]!.type).toBe('image/png');
    expect(await screen.findByText('hr.signature.saved')).toBeInTheDocument();
    expect(await screen.findByRole('img', { name: 'hr.signature.previewAlt' })).toHaveAttribute(
      'src',
      'blob:own-signature',
    );
    expect(screen.getByRole('button', { name: 'hr.signature.replace' })).toBeInTheDocument();
  });

  it('uploaded: shows the own preview (a local object URL, never a public link) and offers a replacement', async () => {
    api(UPLOADED);
    render();
    const img = await screen.findByRole('img', { name: 'hr.signature.previewAlt' });
    expect(img.getAttribute('src')).toBe('blob:own-signature');
    expect(screen.getByRole('button', { name: 'hr.signature.replace' })).toBeInTheDocument();
  });

  it('refusals are explained and linked to the input; nothing chosen asks for a file', async () => {
    let answer = json(400, { code: 'signature.invalid_dimensions', status: 400 });
    api({ uploaded: false }, () => answer);
    render();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'hr.signature.upload' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('hr.signature.errors.required');
    const input = screen.getByLabelText('hr.signature.file');
    await user.upload(input, new File([pngBytes(120, 40)], 's.png', { type: 'image/png' }));
    await user.click(screen.getByRole('button', { name: 'hr.signature.upload' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('hr.signature.errors.dimensions'),
    );
    expect(input).toHaveAttribute('aria-invalid', 'true');
    answer = json(400, { code: 'signature.invalid_image', status: 400 });
    await user.click(screen.getByRole('button', { name: 'hr.signature.upload' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('hr.signature.errors.invalidImage'),
    );
  });
});

describe('HR missing-signature warning (C8, D3: in the account only)', () => {
  const HR = fakeAuth({ user: { id: 'h1', role: 'HR', email: 'hr@company.example', name: null } });
  const area = (url: string, i18n = testI18n()) =>
    renderRoutes(
      [
        {
          path: '/hr',
          element: <HrArea />,
          children: [
            { path: 'applications', element: <p>applications page</p> },
            { path: 'signature', element: <SignaturePage /> },
          ],
        },
      ],
      { url, auth: HR, i18n },
    );
  const calls = () =>
    (fetch as unknown as { mock: { calls: [string, RequestInit?][] } }).mock.calls;

  it('without a signature: a warning above the HR pages with a link to the signature page; nothing else requested', async () => {
    api({ uploaded: false });
    area('/hr/applications');
    const warning = await screen.findByText('hr.signature.missingWarning');
    const section = warning.closest('section')!;
    expect(section).toHaveAttribute('aria-labelledby', warning.id);
    const link = screen.getByRole('link', { name: 'hr.signature.upload' });
    expect(link).toHaveAttribute('href', '/hr/signature');
    expect(screen.getByText('applications page')).toBeInTheDocument();
    // Reads only: the HR user's own status (and the shell's existing notification list); nothing is written, no
    // notification or e-mail is created.
    for (const [url, init] of calls()) {
      expect(['/api/hr/signature', '/api/notifications']).toContain(url);
      expect(init?.method ?? 'GET').toBe('GET');
    }
  });

  it('with a signature: no warning', async () => {
    api(UPLOADED);
    area('/hr/applications');
    await screen.findByText('applications page');
    await waitFor(() => expect(calls().length).toBeGreaterThan(0));
    expect(screen.queryByText('hr.signature.missingWarning')).not.toBeInTheDocument();
  });

  it('the warning goes away once the upload is confirmed (no toast loop, no dialog)', async () => {
    api({ uploaded: false });
    area('/hr/applications');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: 'hr.signature.upload' }));
    // On the signature page itself the area warning is not repeated (the page says it).
    expect(await screen.findByText('hr.signature.none')).toBeInTheDocument();
    expect(screen.queryByText('hr.signature.missingWarning')).not.toBeInTheDocument();
    await user.upload(
      screen.getByLabelText('hr.signature.file'),
      new File([pngBytes(120, 40)], 's.png', { type: 'image/png' }),
    );
    await user.click(screen.getByRole('button', { name: 'hr.signature.upload' }));
    expect(await screen.findByText('hr.signature.saved')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'hr.nav.applications' }));
    expect(await screen.findByText('applications page')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText('hr.signature.missingWarning')).not.toBeInTheDocument(),
    );
  });

  it.each([
    [
      'ar',
      arMessages,
      'لم تقم برفع توقيعك بعد. يجب رفع توقيعك حتى يتمكن النظام من إصدار شهادات التدريبات التي تقع ضمن مسؤوليتك.',
    ],
    [
      'en',
      enMessages,
      'You have not uploaded your signature yet. Upload your signature so the system can issue certificates for trainings under your responsibility.',
    ],
  ])('in %s: the approved text', async (language, messages, text) => {
    api({ uploaded: false });
    area('/hr/applications', testI18n(JSON.parse(messages), language as 'ar' | 'en'));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });
});
