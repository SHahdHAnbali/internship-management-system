import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { ToastProvider } from '../components/Toast';
import { I18nContext } from '../i18n/context';
import { routes } from '../routes';
import { testI18n } from '../test/render';
import { AuthProvider } from './AuthProvider';
import type { SessionUser } from './models';

/**
 * The identity in the header follows the registered name without a new sign-in (owner decision 2026-12-15): the first
 * application, the completion of a missing name and an edited application. The real session provider and routes.
 */
const PROFILE = {
  email: 'lina.s@mail.example',
  phone: '000-0000',
  university: 'Example University',
  major: 'Major',
  studyYear: 'Fourth year',
};
const application = (status: string) => ({
  id: 'a1',
  field: { id: 'f1', name: 'Backend' },
  status,
  availableFrom: '2027-02-01',
  availableTo: '2027-04-30',
  hours: 240,
  mandatoryForUniversity: true,
  submittedAt: '2026-10-29T10:00:00Z',
  decidedAt: null,
  rejectionReason: null,
  attachments: [],
});

let name: string | null;
let applications: object[];
let picture: string | undefined;
let meFails: boolean;

beforeEach(() => {
  name = null;
  applications = [];
  picture = undefined;
  meFails = false;
});
afterEach(() => vi.unstubAllGlobals());

async function open(url: string) {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const registered = (body: FormData | { fullName?: string }) => {
    const value = body instanceof FormData ? body.get('fullName') : body.fullName;
    if (typeof value === 'string') name = value;
  };
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === '/api/auth/me') {
      if (meFails) throw new TypeError('offline');
      const me: SessionUser = { id: 't1', role: 'Trainee', email: PROFILE.email, name };
      return json(200, picture ? { ...me, picture } : me);
    }
    if (path === '/api/trainee/fields')
      return json(200, [{ id: 'f1', name: 'Backend', description: null }]);
    if (path === '/api/trainee/profile')
      return json(200, { ...PROFILE, fullName: name, recorded: applications.length > 0 });
    if (path === '/api/trainee/profile/complete') {
      registered(JSON.parse(String(init!.body)) as { fullName?: string });
      return json(200, { completed: true });
    }
    if (path === '/api/trainee/applications/a1') {
      registered(init!.body as FormData);
      return json(200, { id: 'a1' });
    }
    if (path === '/api/trainee/applications' && init?.method === 'POST') {
      registered(init.body as FormData);
      applications = [application('Submitted')];
      return json(201, { id: 'a1' });
    }
    if (path === '/api/trainee/applications') return json(200, applications);
    return json(200, []);
  });
  vi.stubGlobal('fetch', fetchMock);
  const router = createMemoryRouter(routes, { initialEntries: [url] });
  render(
    <I18nContext.Provider value={testI18n()}>
      <AuthProvider>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </AuthProvider>
    </I18nContext.Provider>,
  );
  await screen.findByTestId('user-identity');
  return { router, fetchMock };
}
const identity = () => within(screen.getByTestId('user-identity'));

describe('the header follows the registered name', () => {
  it('the first application: the e-mail, then the name at once', async () => {
    await open('/trainee/apply');
    expect(identity().getByText(PROFILE.email)).toBeInTheDocument();
    const user = userEvent.setup();
    const type = async (label: string, value: string) =>
      user.type(await screen.findByLabelText(label), value);
    await type('training.profile.fullName', 'Lina Saleh');
    await type('training.profile.phone', '000-0000');
    await type('training.profile.university', 'Example University');
    await type('training.profile.major', 'Major');
    await type('training.profile.studyYear', 'Fourth year');
    await user.selectOptions(screen.getByLabelText('training.fields.field'), 'f1');
    await type('training.fields.availableFrom', '2027-02-01');
    await type('training.fields.availableTo', '2027-04-30');
    await type('training.fields.hours', '240');
    await user.click(screen.getByLabelText('training.yes'));
    await user.upload(
      document.querySelector<HTMLInputElement>('input[type=file]')!,
      new File(['%PDF-'], 'cv.pdf', { type: 'application/pdf' }),
    );
    await user.click(screen.getByRole('button', { name: 'trainee.apply.submit' }));
    expect(await identity().findByText('Lina Saleh')).toBeInTheDocument();
    expect(identity().getByText('LS')).toBeInTheDocument();
    expect(identity().queryByText(PROFILE.email)).not.toBeInTheDocument();
  });

  it('completing a missing name, then My profile shows it too', async () => {
    applications = [application('Accepted')];
    const { router } = await open('/trainee/profile/complete');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('training.profile.fullName'), 'Lina Saleh');
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    expect(await identity().findByText('Lina Saleh')).toBeInTheDocument();
    await router.navigate('/trainee/profile');
    await screen.findByRole('heading', { level: 1, name: 'profile.title' });
    expect(within(screen.getByRole('main')).getByText('Lina Saleh')).toBeInTheDocument();
  });

  it('editing the name on an application that is still open', async () => {
    name = 'Lina Saleh';
    applications = [application('Submitted')];
    await open('/trainee');
    const user = userEvent.setup();
    const field = await screen.findByLabelText('training.profile.fullName');
    await user.clear(field);
    await user.type(field, 'Lina Omar Saleh');
    fireEvent.submit(field.closest('form')!);
    expect(await identity().findByText('Lina Omar Saleh')).toBeInTheDocument();
  });

  it('a failed check after saving keeps the session and the saved message', async () => {
    applications = [application('Accepted')];
    await open('/trainee/profile/complete');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('training.profile.fullName'), 'Lina Saleh');
    meFails = true;
    await user.click(screen.getByRole('button', { name: 'trainee.complete.save' }));
    expect(await screen.findByText('trainee.complete.done')).toBeInTheDocument();
    expect(identity().getByText(PROFILE.email)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a picture that cannot be loaded changes nothing: still signed in, no further requests', async () => {
    name = 'Lina Saleh';
    picture = '0123456789abcdef';
    const { router, fetchMock } = await open('/trainee');
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([path]) => path === '/api/trainee/applications')).toBe(
        true,
      ),
    );
    const before = fetchMock.mock.calls.length;
    fireEvent.error(screen.getByTestId('user-identity').querySelector('img')!);
    expect(identity().getByText('LS')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/trainee');
    expect(fetchMock.mock.calls).toHaveLength(before);
  });
});
