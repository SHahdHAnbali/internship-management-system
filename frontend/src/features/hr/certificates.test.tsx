import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import enMessages from '../../../public/i18n/en.json?raw';
import arMessages from '../../../public/i18n/ar.json?raw';
import { mockFetch, renderRoutes, testI18n } from '../../test/render';
import { CertificatesPage } from './CertificatesPage';

/** Certificates Phase 2H: the responsible HR's certificate management, without the certificate's content (C24). */
afterEach(() => vi.unstubAllGlobals());

const en = testI18n(JSON.parse(enMessages), 'en');
const ar = testI18n(JSON.parse(arMessages), 'ar');
const valid = {
  id: 'c1',
  applicationId: 'a1',
  traineeName: 'Sara Ahmad (synthetic)',
  fieldName: 'Web Development',
  status: 'Valid',
  issuedAt: '2026-11-29T10:00:00Z',
  correctionRequested: false,
  lastEvent: null,
  correctedFields: [] as string[],
  actions: { revoke: true, correct: false, requestCorrection: false, reactivate: false },
  reactivationActive: false,
};
const invalid = {
  ...valid,
  id: 'c2',
  traineeName: 'Omar Ali (synthetic)',
  status: 'Invalid',
  lastEvent: { kind: 'Revoked', at: '2026-11-30T10:00:00Z' },
  actions: { revoke: false, correct: true, requestCorrection: true, reactivate: false },
};
const open = (i18n = en) =>
  renderRoutes([{ path: '/hr/certificates', element: <CertificatesPage /> }], {
    url: '/hr/certificates',
    i18n,
  });

describe('HR certificate management', () => {
  it('lists the certificates with status and actions only: no PDF, preview, grade or comment', async () => {
    mockFetch(() => [200, [valid, invalid]]);
    open();
    const row = (await screen.findByText('Sara Ahmad (synthetic)')).closest('tr')!;
    expect(within(row).getByText('Valid')).toBeInTheDocument();
    expect(
      within(row).getByRole('button', { name: /^Revoke the certificate of/ }),
    ).toBeInTheDocument();
    const other = screen.getByText('Omar Ali (synthetic)').closest('tr')!;
    expect(within(other).getByText('Invalid')).toBeInTheDocument();
    expect(
      within(other).getByRole('button', { name: /^Correct the certificate of/ }),
    ).not.toHaveAttribute('aria-disabled');
    // Reactivation is shown, but clearly unavailable, with the reason linked to the button.
    const reactivate = within(other).getByRole('button', {
      name: /^Reactivate the certificate of/,
    });
    expect(reactivate).toHaveAttribute('aria-disabled', 'true');
    expect(reactivate).toHaveAccessibleDescription('Reactivation is not available yet.');
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('iframe, object, embed, img')).toBeNull();
    expect(screen.queryByRole('button', { name: /issue/i })).toBeNull();
  });

  it('revocation needs a reason; it is sent trimmed, then the list is read again', async () => {
    const sent: unknown[] = [];
    let revoked = false;
    const fetchMock = mockFetch((method, url, body) => {
      if (method === 'POST') {
        sent.push([url, body]);
        revoked = true;
        return [200, { id: 'c1', status: 'Invalid' }];
      }
      return [200, [revoked ? { ...valid, status: 'Invalid', actions: invalid.actions } : valid]];
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Revoke the certificate of/ }));
    const dialog = screen.getByRole('dialog', { name: 'Revoke certificate' });
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    const reason = within(dialog).getByLabelText('Reason for revocation');
    expect(reason).toHaveAttribute('aria-invalid', 'true');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Enter the reason for revocation.');
    expect(sent).toEqual([]);
    await user.type(reason, '  Wrong field name on the certificate  ');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }));
    await waitFor(() =>
      expect(sent).toEqual([
        ['/api/hr/certificates/c1/revoke', { reason: 'Wrong field name on the certificate' }],
      ]),
    );
    expect(await screen.findByText('The certificate was revoked.')).toBeInTheDocument();
    await waitFor(() =>
      expect(within(screen.getByRole('table')).getByText('Invalid')).toBeInTheDocument(),
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/hr/certificates', expect.anything());
  });

  it('corrections: only the filled printed values are sent; nothing is prefilled; a disabled reactivation sends nothing', async () => {
    const posted: [string, unknown][] = [];
    mockFetch((method, url, body) => {
      if (method === 'POST') {
        posted.push([url, body]);
        return [
          200,
          { id: 'c2', status: 'Invalid', correctedFields: ['traineeName', 'agreedHours'] },
        ];
      }
      return [200, [invalid]];
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Reactivate the certificate of/ }));
    expect(posted).toEqual([]);
    await user.click(screen.getByRole('button', { name: /^Correct the certificate of/ }));
    const dialog = screen.getByRole('dialog', { name: 'Correct certificate' });
    expect(
      within(dialog).getByText(/never the training, the profile or the evaluation records/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Saving does not reactivate the certificate/),
    ).toBeInTheDocument();
    const labels = [
      'Trainee name',
      'University',
      'Specialization / training field',
      'Training start date',
      'Training end date',
      'Agreed training hours',
      'Final mentor name',
    ];
    for (const label of labels) expect(within(dialog).getByLabelText(label)).toHaveValue('');
    // Exactly the seven inputs: never a grade, comment, language, design or visibility input.
    expect(dialog.querySelectorAll('input, textarea, select').length).toBe(7);
    await user.type(within(dialog).getByLabelText('Agreed training hours'), '0');
    await user.click(within(dialog).getByRole('button', { name: 'Save correction' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('greater than zero');
    expect(posted).toEqual([]);
    await user.clear(within(dialog).getByLabelText('Agreed training hours'));
    await user.type(within(dialog).getByLabelText('Agreed training hours'), '180');
    await user.type(within(dialog).getByLabelText('Trainee name'), '  سارة Ahmad  ');
    await user.click(within(dialog).getByRole('button', { name: 'Save correction' }));
    await waitFor(() =>
      expect(posted).toEqual([
        ['/api/hr/certificates/c2/corrections', { traineeName: 'سارة Ahmad', agreedHours: 180 }],
      ]),
    );
    expect(await screen.findByText(/The correction was saved/)).toBeInTheDocument();
  });

  it('with no value at all, a correction from the current records is requested; corrected fields are named, not shown', async () => {
    const posted: [string, unknown][] = [];
    mockFetch((method, url, body) => {
      if (method === 'POST') {
        posted.push([url, body]);
        return [200, { id: 'c2', status: 'Invalid' }];
      }
      return [200, [{ ...invalid, correctedFields: ['university', 'endDate'] }]];
    });
    open();
    expect(
      await screen.findByText('Corrected on the certificate: University, Training end date'),
    ).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /^Correct the certificate of/ }));
    await user.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(posted).toEqual([['/api/hr/certificates/c2/correction', null]]));
    expect(await screen.findByText('The correction was requested.')).toBeInTheDocument();
  });

  it('removes one correction after a confirmation: the official value is used again; the others stay; no value shown', async () => {
    const posted: [string, unknown][] = [];
    mockFetch((method, url, body) => {
      if (method === 'POST') {
        posted.push([url, body]);
        return [200, { id: 'c2', status: 'Invalid', field: 'university', removed: true }];
      }
      return [200, [{ ...invalid, correctedFields: ['university', 'agreedHours'] }]];
    });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^Correct the certificate of/ }));
    const dialog = screen.getByRole('dialog', { name: 'Correct certificate' });
    // The action is offered only beside the corrected values.
    expect(
      within(dialog)
        .getAllByRole('button', { name: /^Remove the correction of/ })
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual([
      'Remove the correction of University and use the official value',
      'Remove the correction of Agreed training hours and use the official value',
    ]);
    await user.click(
      within(dialog).getByRole('button', {
        name: 'Remove the correction of University and use the official value',
      }),
    );
    const confirm = within(dialog).getByRole('alertdialog');
    expect(confirm).toHaveTextContent('it will use the official value from the IMS records again');
    expect(posted).toEqual([]);
    await user.click(within(confirm).getByRole('button', { name: 'Remove correction' }));
    await waitFor(() =>
      expect(posted).toEqual([
        ['/api/hr/certificates/c2/corrections/reset', { field: 'university' }],
      ]),
    );
    expect(
      await screen.findByText('The correction was removed: the official value will be used.'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(dialog)
          .getAllByRole('button', { name: /^Remove the correction of/ })
          .map((b) => b.getAttribute('aria-label')),
      ).toEqual(['Remove the correction of Agreed training hours and use the official value']),
    );
    for (const input of dialog.querySelectorAll('input')) expect(input).toHaveValue('');
  });

  it('in Arabic: the removal action and its confirmation', async () => {
    mockFetch(() => [200, [{ ...invalid, correctedFields: ['traineeName'] }]]);
    open(ar);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /^تصحيح شهادة/ }));
    expect(screen.getByText('إلغاء التصحيح والرجوع للقيمة الرسمية')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'إلغاء تصحيح اسم المتدرب والرجوع للقيمة الرسمية' }),
    );
    expect(screen.getByRole('alertdialog')).toHaveTextContent('ستُستخدم القيمة الرسمية');
  });

  it('in Arabic, Latin names and fields stay aligned with their column (the cell keeps the page direction)', async () => {
    mockFetch(() => [200, [valid]]);
    open(ar);
    const name = await screen.findByText('Sara Ahmad (synthetic)');
    const field = screen.getByText('Web Development');
    for (const text of [name, field]) {
      // The text is isolated in its own direction, but the cell is not: `text-start` stays the column's side.
      expect(text).toHaveAttribute('dir', 'auto');
      expect(text.closest('td')).not.toHaveAttribute('dir');
    }
  });

  it('in Arabic, with an empty state', async () => {
    mockFetch(() => [200, []]);
    open(ar);
    expect(await screen.findByRole('heading', { level: 1, name: 'الشهادات' })).toBeInTheDocument();
    expect(
      screen.getByText('لا توجد شهادة صادرة للتدريبات التي أنت مسؤول عنها.'),
    ).toBeInTheDocument();
  });
});
