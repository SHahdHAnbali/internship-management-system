import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderRoutes } from '../../test/render';
import { ProfileCompletePage } from './ProfileCompletePage';
import { TraineeHome } from './TraineeHome';

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const PROFILE = {
  email: 't@uni.example',
  fullName: 'Recorded Name',
  phone: '000-0000',
  university: 'Recorded University',
  major: 'Major',
  studyYear: 'Fourth year',
  recorded: true,
};
const APPLICATION = {
  id: 'a1',
  field: { id: 'f1', name: 'Backend' },
  status: 'Accepted',
  availableFrom: '2027-02-01',
  availableTo: '2027-04-30',
  hours: 240,
  mandatoryForUniversity: true,
  submittedAt: '2026-10-29T10:00:00Z',
  decidedAt: '2026-10-30T10:00:00Z',
  rejectionReason: null,
  attachments: [],
};

/** The trainee API with a profile that changes after a completion; records the completion requests. */
function api(
  initial: object,
  answer: (body: Record<string, string>) => Response = () => json(200, { completed: true }),
) {
  let profile = { ...PROFILE, ...initial };
  const sent: Record<string, string>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/trainee/profile') return json(200, profile);
      if (url === '/api/trainee/fields')
        return json(200, [{ id: 'f1', name: 'Backend', description: null }]);
      if (url === '/api/trainee/applications') return json(200, [APPLICATION]);
      if (url === '/api/trainee/certificates') return json(200, []);
      if (url === '/api/trainee/profile/complete') {
        const body = JSON.parse(String(init!.body)) as Record<string, string>;
        sent.push(body);
        const response = answer(body);
        if (response.ok) profile = { ...profile, ...body };
        return response;
      }
      return json(404, {});
    }),
  );
  return sent;
}

const renderPage = () =>
  renderRoutes(
    [
      { path: '/trainee', element: <TraineeHome /> },
      { path: '/trainee/profile/complete', element: <ProfileCompletePage /> },
    ],
    { url: '/trainee/profile/complete' },
  );

describe('personal-information completion (owner decision 2026-11-30)', () => {
  it('missing university only: shows only that field, empty, and never the recorded name', async () => {
    const sent = api({ university: null });
    renderPage();
    const user = userEvent.setup();
    const input = await screen.findByLabelText('training.profile.university');
    expect(input).toHaveValue('');
    expect(screen.queryByLabelText('training.profile.fullName')).not.toBeInTheDocument();
    expect(screen.queryByText('Recorded Name')).not.toBeInTheDocument();
    await user.type(input, 'New University');
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    await waitFor(() => expect(sent).toEqual([{ university: 'New University' }]));
    expect(await screen.findByText('trainee.complete.done')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'trainee.complete.back' })).toHaveAttribute(
      'href',
      '/trainee',
    );
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
  });

  it('both missing (whitespace counts as missing): both fields, both sent', async () => {
    const sent = api({ fullName: '   ', university: null });
    renderPage();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('training.profile.fullName'), 'Lina Haddad');
    await user.type(screen.getByLabelText('training.profile.university'), 'Example University');
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    await waitFor(() =>
      expect(sent).toEqual([{ fullName: 'Lina Haddad', university: 'Example University' }]),
    );
  });

  it('both complete: no form, the completed state only', async () => {
    api({});
    renderPage();
    expect(await screen.findByText('trainee.complete.done')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('a refusal (already recorded meanwhile, or invalid) is shown, linked to the inputs', async () => {
    let answer = json(409, { code: 'profile.field_already_set', status: 409 });
    api({ fullName: null }, () => answer);
    renderPage();
    const user = userEvent.setup();
    const input = await screen.findByLabelText('training.profile.fullName');
    await user.type(input, 'X');
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'trainee.complete.errors.alreadySet',
    );
    expect(input).toHaveAttribute('aria-invalid', 'true');
    answer = json(400, { status: 400 });
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('trainee.complete.errors.invalid'),
    );
  });

  it('the status board prompts only while a field is missing; the accepted application stays read-only', async () => {
    api({ university: null });
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee' });
    const link = await screen.findByRole('link', { name: 'trainee.complete.promptLink' });
    expect(link).toHaveAttribute('href', '/trainee/profile/complete');
    expect(screen.getByText('training.applicationStatus.Accepted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'trainee.edit.save' })).not.toBeInTheDocument();
  });

  it('before the first application: no completion form or prompt, a clear message and the way to apply', async () => {
    api({ fullName: null, university: null, recorded: false });
    renderPage();
    expect(await screen.findByText('trainee.complete.errors.notRecorded')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'trainee.applications.apply' })).toHaveAttribute(
      'href',
      '/trainee/apply',
    );
  });

  it('a 409 profile.not_recorded answer is explained', async () => {
    api({ university: null }, () => json(409, { code: 'profile.not_recorded', status: 409 }));
    renderPage();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('training.profile.university'), 'U');
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'trainee.complete.errors.notRecorded',
    );
  });

  it('no prompt when both fields are recorded', async () => {
    api({});
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee' });
    await screen.findByText('training.applicationStatus.Accepted');
    await screen.findByRole('form', { name: 'trainee.edit.formLabel' });
    expect(
      screen.queryByRole('link', { name: 'trainee.complete.promptLink' }),
    ).not.toBeInTheDocument();
  });
});
