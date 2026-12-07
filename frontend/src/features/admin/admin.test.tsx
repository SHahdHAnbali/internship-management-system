import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import arMessages from '../../../public/i18n/ar.json?raw';
import enMessages from '../../../public/i18n/en.json?raw';
import { ApiError } from '../../lib/api';
import { fakeAuth, mockFetch, renderPage, testI18n } from '../../test/render';
import { adminErrorKey } from './feedback';
import { FieldsPage } from './FieldsPage';
import { isValidDays } from './settingsValidation';
import { SettingsPage } from './SettingsPage';
import { UsersPage } from './UsersPage';

afterEach(() => vi.unstubAllGlobals());

describe('FieldsPage', () => {
  it('lists the fields and toggles one through the API', async () => {
    const fetchMock = mockFetch((method, url) =>
      method === 'GET'
        ? [
            200,
            [
              { id: '1', name: 'Backend', description: 'APIs', isActive: true },
              { id: '2', name: 'QA', description: null, isActive: false },
            ],
          ]
        : [200, { id: '1', name: 'Backend', description: 'APIs', isActive: false, url }],
    );
    renderPage(<FieldsPage />);

    const rows = await screen.findAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent('Backend');

    await userEvent.setup().click(within(rows[1]).getByRole('switch'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/fields/1',
        expect.objectContaining({ method: 'PUT' }),
      ),
    );
    const putBody = JSON.parse(
      String(fetchMock.mock.calls.find((c) => c[1]?.method === 'PUT')![1]!.body),
    );
    expect(putBody).toEqual({ name: 'Backend', description: 'APIs', isActive: false });
  });

  it('adds a field from the dialog', async () => {
    const fetchMock = mockFetch((method) =>
      method === 'GET'
        ? [200, []]
        : [201, { id: '9', name: 'Mobile', description: null, isActive: true }],
    );
    renderPage(<FieldsPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'admin.fields.add' }));
    await user.type(screen.getByLabelText(/admin.fields.name/), ' Mobile ');
    await user.click(screen.getByRole('button', { name: 'admin.actions.save' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/fields',
        expect.objectContaining({ method: 'POST', body: '{"name":"Mobile","description":null}' }),
      ),
    );
  });
});

describe('UsersPage', () => {
  const person = (id: string, fullName: string, role: string) => ({
    id,
    fullName,
    email: `${id}@company.example`,
    department: null,
    role,
  });
  const signedInAs = (id: string) =>
    fakeAuth({ user: { id, role: 'Admin', email: `${id}@company.example`, name: 'Me' } });
  const everyone = [
    person('me', 'Me', 'Admin'),
    person('u2', 'Other Admin', 'Admin'),
    person('u3', 'Sara', 'Employee'),
  ];
  const puts = (fetchMock: ReturnType<typeof mockFetch>) =>
    fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
  const editButton = (name: string) =>
    screen.findByRole('button', { name: `admin.actions.edit: ${name}` });
  /** Renders the page signed in as "me" and opens the edit dialog of `name`. */
  async function openEdit(name: string, fetchMock = mockFetch(() => [200, everyone])) {
    renderPage(<UsersPage />, { auth: signedInAs('me') });
    const user = userEvent.setup();
    await user.click(await editButton(name));
    const dialog = await screen.findByRole('dialog');
    const select = within(dialog).getByLabelText('admin.users.newRole');
    const save = within(dialog).getByRole('button', { name: 'admin.actions.save' });
    return { user, dialog, select, save, fetchMock };
  }

  it('shows each role as text and opens a dialog with the user read-only and only the staff roles', async () => {
    const { dialog, select, fetchMock } = await openEdit('Sara');
    expect(screen.getAllByText('roles.Employee').length).toBeGreaterThan(0);
    expect(screen.queryByRole('combobox', { name: /admin.users.role/ })).not.toBeInTheDocument();
    expect(within(dialog).getByText('admin.users.editTitle')).toBeInTheDocument();
    expect(within(dialog).getByText('u3@company.example')).toBeInTheDocument();
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.getAttribute('value')),
    ).toEqual(['Employee', 'HR', 'Admin']);
    expect(select).toHaveValue('Employee');
    expect(puts(fetchMock)).toEqual([]);
  });

  it('choosing a role sends nothing; Save then sends exactly one request and closes', async () => {
    const fetchMock = mockFetch((method) =>
      method === 'GET' ? [200, everyone] : [200, person('u3', 'Sara', 'HR')],
    );
    const { user, select, save } = await openEdit('Sara', fetchMock);
    await user.selectOptions(select, 'HR');
    expect(puts(fetchMock)).toEqual([]);

    await user.dblClick(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([
      ['/api/admin/users/u3/role', expect.objectContaining({ body: '{"role":"HR"}' })],
    ]);
    const row = screen.getByText('Sara').closest('tr')!;
    expect(within(row).getByText('roles.HR')).toBeInTheDocument();
    expect(screen.getByText('admin.messages.saved')).toBeInTheDocument();
  });

  it('an unchanged role cannot be saved', async () => {
    const { user, select, save, fetchMock } = await openEdit('Sara');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toHaveAccessibleDescription('admin.users.unchanged');
    await user.click(save);
    await user.selectOptions(select, 'HR');
    expect(save).toHaveAttribute('aria-disabled', 'false');
    await user.selectOptions(select, 'Employee');
    await user.click(save);
    expect(puts(fetchMock)).toEqual([]);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('Cancel and Esc discard the choice and send nothing', async () => {
    const { user, dialog, select, fetchMock } = await openEdit('Sara');
    await user.selectOptions(select, 'Admin');
    await user.click(within(dialog).getByRole('button', { name: 'admin.actions.cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await user.click(await editButton('Sara'));
    const again = await screen.findByRole('dialog');
    expect(within(again).getByLabelText('admin.users.newRole')).toHaveValue('Employee');
    await user.selectOptions(within(again).getByLabelText('admin.users.newRole'), 'HR');
    // Esc on a native <dialog> fires its cancel event (jsdom has no key handling for it).
    act(() => {
      again.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(puts(fetchMock)).toEqual([]);
    expect(
      within(screen.getByText('Sara').closest('tr')!).getByText('roles.Employee'),
    ).toBeInTheDocument();
  });

  it('granting Admin asks for a second confirmation; Back returns without sending', async () => {
    const fetchMock = mockFetch((method) =>
      method === 'GET' ? [200, everyone] : [200, person('u3', 'Sara', 'Admin')],
    );
    const { user, dialog, select, save } = await openEdit('Sara', fetchMock);
    await user.selectOptions(select, 'Admin');
    await user.click(save);
    expect(puts(fetchMock)).toEqual([]);
    expect(within(dialog).getByText('admin.users.confirmAdminTitle')).toBeInTheDocument();
    const text = within(dialog).getByText('admin.users.confirmAdminText');
    expect(text).toHaveFocus();

    await user.click(within(dialog).getByRole('button', { name: 'admin.users.back' }));
    expect(within(dialog).getByLabelText('admin.users.newRole')).toHaveValue('Admin');
    expect(puts(fetchMock)).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: 'admin.actions.save' }));
    await user.click(within(dialog).getByRole('button', { name: 'admin.users.confirmAdmin' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([
      ['/api/admin/users/u3/role', expect.objectContaining({ body: '{"role":"Admin"}' })],
    ]);
  });

  it('no confirmation step for changes that do not grant Admin (another Admin made Employee)', async () => {
    const fetchMock = mockFetch((method) =>
      method === 'GET' ? [200, everyone] : [200, person('u2', 'Other Admin', 'Employee')],
    );
    const { user, select, save } = await openEdit('Other Admin', fetchMock);
    await user.selectOptions(select, 'Employee');
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([
      [
        '/api/admin/users/u2/role',
        expect.objectContaining({ method: 'PUT', body: '{"role":"Employee"}' }),
      ],
    ]);
  });

  it('the signed-in Admin edits their OWN department; their role stays locked and is never sent', async () => {
    const fetchMock = mockFetch((method, url, body) =>
      method === 'GET'
        ? [200, everyone]
        : url.endsWith('/department')
          ? [
              200,
              {
                ...person('me', 'Me', 'Admin'),
                department: (body as { department: string }).department,
              },
            ]
          : [500, {}],
    );
    renderPage(<UsersPage />, { auth: signedInAs('me') });
    const user = userEvent.setup();
    const own = await editButton('Me');
    expect(own).not.toHaveAttribute('aria-disabled', 'true');
    expect(own).toHaveAccessibleDescription('admin.users.ownRole');
    await user.click(own);
    const dialog = await screen.findByRole('dialog');
    const role = within(dialog).getByLabelText('admin.users.newRole');
    expect(role).toBeDisabled();
    expect(role).toHaveValue('Admin');
    expect(role).toHaveAccessibleDescription('admin.users.ownRoleLocked');

    await user.type(within(dialog).getByLabelText('admin.users.newDepartment'), 'Board');
    await user.dblClick(within(dialog).getByRole('button', { name: 'admin.actions.save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([
      [
        '/api/admin/users/me/department',
        expect.objectContaining({ body: '{"department":"Board"}' }),
      ],
    ]);
    expect(within(screen.getByRole('table')).getByText('Board')).toBeInTheDocument();

    const other = await editButton('Other Admin');
    expect(other).not.toHaveAttribute('aria-describedby');
    expect(screen.getAllByText('admin.users.ownRole')).toHaveLength(1);
  });

  it.each([
    [409, 'employee.last_admin', 'admin.users.lastAdmin'],
    [403, 'employee.self_role_change', 'admin.users.ownRole'],
    [500, 'unexpected', 'errors.generic'],
  ])(
    'a %i %s is explained in the dialog, which stays open with the chosen role',
    async (status, code, message) => {
      const fetchMock = mockFetch((method) =>
        method === 'GET' ? [200, everyone] : [status, { status, code, detail: 'technical detail' }],
      );
      const { user, dialog, select, save } = await openEdit('Other Admin', fetchMock);
      await user.selectOptions(select, 'Employee');
      await user.click(save);
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
      expect(screen.queryByText('technical detail')).not.toBeInTheDocument();
      expect(select).toHaveValue('Employee');
      expect(select).toHaveAttribute('aria-invalid', 'true');
      expect(puts(fetchMock)).toHaveLength(1);
      // The table still shows the stored role.
      expect(
        within(within(screen.getByRole('table')).getByText('Other Admin').closest('tr')!).getByText(
          'roles.Admin',
        ),
      ).toBeInTheDocument();
    },
  );

  it.each([
    ['en', enMessages, "You can't change your own role", 'no Admin', 'Grant Admin access?'],
    ['ar', arMessages, 'لا يمكنك تغيير دورك بنفسك', 'بلا مدير', 'منح صلاحيات المدير؟'],
  ] as const)('reads in %s', async (language, raw, own, last, confirm) => {
    mockFetch((method) =>
      method === 'GET'
        ? [200, everyone]
        : [409, { status: 409, code: 'employee.last_admin', detail: 'x' }],
    );
    const messages = JSON.parse(raw);
    renderPage(<UsersPage />, { auth: signedInAs('me'), i18n: testI18n(messages, language) });
    expect(await screen.findByText(new RegExp(own))).toBeInTheDocument();
    const user = userEvent.setup();
    const edit = `${messages.admin.actions.edit}: `;
    await user.click(await screen.findByRole('button', { name: `${edit}Sara` }));
    let dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByRole('combobox'), 'Admin');
    await user.click(within(dialog).getByRole('button', { name: messages.admin.actions.save }));
    expect(within(dialog).getByText(confirm)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: messages.admin.users.back }));

    await user.click(within(dialog).getByRole('button', { name: messages.admin.actions.cancel }));
    await user.click(await screen.findByRole('button', { name: `${edit}Other Admin` }));
    dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByRole('combobox'), 'Employee');
    await user.click(within(dialog).getByRole('button', { name: messages.admin.actions.save }));
    expect(await within(dialog).findByText(new RegExp(last))).toBeInTheDocument();
  });
});

describe('SettingsPage', () => {
  it('loads the intervals and saves changes, refusing values below one day', async () => {
    const fetchMock = mockFetch((method, _url, body) =>
      method === 'GET'
        ? [
            200,
            {
              trainingEndingNoticeDays: 7,
              lateEvaluationReminderDays: 3,
              pendingRequestAlertDays: 5,
            },
          ]
        : [200, body],
    );
    renderPage(<SettingsPage />);
    const user = userEvent.setup();
    const first = await screen.findByLabelText('admin.settings.trainingEndingNoticeDays');
    await waitFor(() => expect(first).toHaveValue(7));

    await user.clear(first);
    await user.type(first, '0');
    await user.click(screen.getByRole('button', { name: 'admin.actions.save' }));
    expect(screen.getByText('admin.validation.days')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false);

    await user.clear(first);
    await user.type(first, '10');
    await user.click(screen.getByRole('button', { name: 'admin.actions.save' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/settings/notifications',
        expect.objectContaining({
          method: 'PUT',
          body: '{"trainingEndingNoticeDays":10,"lateEvaluationReminderDays":3,"pendingRequestAlertDays":5}',
        }),
      ),
    );
  });

  it.each([
    ['1', true],
    ['365', true],
    ['0', false],
    ['366', false],
    ['2.5', false],
    ['', false],
  ])('isValidDays(%s) = %s', (value, valid) => {
    expect(isValidDays(value)).toBe(valid);
  });
});

describe('UsersPage: department (Phase 2B)', () => {
  const person = (
    id: string,
    fullName: string,
    role: string,
    department: string | null = null,
  ) => ({
    id,
    fullName,
    email: `${id}@company.example`,
    department,
    role,
  });
  const signedInAs = (id: string) =>
    fakeAuth({ user: { id, role: 'Admin', email: `${id}@company.example`, name: 'Me' } });
  const everyone = [
    person('me', 'Me', 'Admin'),
    person('u2', 'Other Admin', 'Admin'),
    person('u3', 'Sara', 'Employee', 'Sales'),
  ];
  const puts = (fetchMock: ReturnType<typeof mockFetch>) =>
    fetchMock.mock.calls
      .filter(([, init]) => init?.method === 'PUT')
      .map(([url, init]) => [url, init?.body]);
  /** The API: department and role answers given by `department` and `role` (default: success). */
  function api(
    department: (body: unknown) => [number, unknown] = (body) => [
      200,
      {
        ...person('u3', 'Sara', 'Employee'),
        department: (body as { department: string | null }).department,
      },
    ],
    role: (body: unknown) => [number, unknown] = (body) => [
      200,
      { ...person('u3', 'Sara', (body as { role: string }).role), department: 'Engineering' },
    ],
  ) {
    return mockFetch((method, url, body) =>
      method === 'GET'
        ? [200, everyone]
        : url.endsWith('/department')
          ? department(body)
          : role(body),
    );
  }
  async function open(name = 'Sara') {
    renderPage(<UsersPage />, { auth: signedInAs('me') });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: `admin.actions.edit: ${name}` }));
    const dialog = await screen.findByRole('dialog');
    const department = within(dialog).getByLabelText('admin.users.newDepartment');
    const role = within(dialog).getByLabelText('admin.users.newRole');
    const save = within(dialog).getByRole('button', { name: 'admin.actions.save' });
    return { user, dialog, department, role, save };
  }
  const row = (name: string) =>
    within(within(screen.getByRole('table')).getByText(name).closest('tr')!);

  it('shows the current department in the field; a department-only Save sends one request and never a role', async () => {
    const fetchMock = api();
    const { user, department, save } = await open();
    expect(department).toHaveValue('Sales');
    await user.clear(department);
    await user.type(department, '  Engineering ');
    await user.dblClick(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([
      ['/api/admin/users/u3/department', '{"department":"Engineering"}'],
    ]);
    expect(row('Sara').getByText('Engineering')).toBeInTheDocument();
  });

  it('clearing the department sends null', async () => {
    const fetchMock = api();
    const { user, department, save } = await open();
    await user.clear(department);
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([['/api/admin/users/u3/department', '{"department":null}']]);
  });

  it('a role-only Save sends the role only, as before', async () => {
    const fetchMock = api();
    const { user, role, save } = await open();
    await user.selectOptions(role, 'HR');
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([['/api/admin/users/u3/role', '{"role":"HR"}']]);
  });

  it('department and role together: the department first, then the role; nothing else', async () => {
    const fetchMock = api();
    const { user, department, role, save } = await open();
    await user.clear(department);
    await user.type(department, 'Engineering');
    await user.selectOptions(role, 'HR');
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock)).toEqual([
      ['/api/admin/users/u3/department', '{"department":"Engineering"}'],
      ['/api/admin/users/u3/role', '{"role":"HR"}'],
    ]);
  });

  it('with a department change, granting Admin still asks first, and nothing is sent before the confirmation', async () => {
    const fetchMock = api();
    const { user, dialog, department, role, save } = await open();
    await user.clear(department);
    await user.type(department, 'Board');
    await user.selectOptions(role, 'Admin');
    await user.click(save);
    expect(within(dialog).getByText('admin.users.confirmAdminTitle')).toBeInTheDocument();
    expect(puts(fetchMock)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'admin.users.confirmAdmin' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts(fetchMock).map(([url]) => url)).toEqual([
      '/api/admin/users/u3/department',
      '/api/admin/users/u3/role',
    ]);
  });

  it('partial success: the department saved, the role refused; said so, kept open, and not sent again', async () => {
    const fetchMock = api(undefined, () => [
      409,
      { status: 409, code: 'employee.last_admin', detail: 'x' },
    ]);
    const { user, dialog, department, role, save } = await open();
    await user.clear(department);
    await user.type(department, 'Engineering');
    await user.selectOptions(role, 'HR');
    await user.click(save);

    expect(await within(dialog).findByRole('status')).toHaveTextContent('admin.users.partialSaved');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('admin.users.lastAdmin');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(role).toHaveValue('HR'); // the unsaved choice is kept
    expect(department).toHaveValue('Engineering');
    expect(row('Sara').getByText('Engineering')).toBeInTheDocument(); // the table shows what was saved
    expect(screen.queryByText('admin.messages.saved')).not.toBeInTheDocument(); // never "all saved"

    await user.click(save); // again: the role only
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(3));
    expect(puts(fetchMock).map(([url]) => url)).toEqual([
      '/api/admin/users/u3/department',
      '/api/admin/users/u3/role',
      '/api/admin/users/u3/role',
    ]);

    await user.click(within(dialog).getByRole('button', { name: 'admin.actions.cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row('Sara').getByText('Engineering')).toBeInTheDocument();
  });

  it('a department over 200 characters is explained on the field, and nothing is sent', async () => {
    const fetchMock = api();
    const { user, dialog, department, save } = await open();
    await user.clear(department);
    await user.click(department);
    await user.paste('d'.repeat(201));
    await user.click(save);
    expect(within(dialog).getByRole('alert')).toHaveTextContent('admin.users.departmentTooLong');
    expect(department).toHaveAttribute('aria-invalid', 'true');
    expect(department).toHaveAccessibleDescription('admin.users.departmentTooLong');
    expect(puts(fetchMock)).toEqual([]);
  });

  it('a refusal of the department (400) is explained on the field; the role is not sent', async () => {
    const fetchMock = api(() => [400, { status: 400, errors: { Department: ['x'] } }]);
    const { user, dialog, department, role, save } = await open();
    await user.clear(department);
    await user.type(department, 'Engineering');
    await user.selectOptions(role, 'HR');
    await user.click(save);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'admin.users.departmentInvalid',
    );
    expect(department).toHaveAttribute('aria-invalid', 'true');
    expect(puts(fetchMock).map(([url]) => url)).toEqual(['/api/admin/users/u3/department']);
  });

  it('Cancel discards an edited department', async () => {
    const fetchMock = api();
    const { user, dialog, department } = await open();
    await user.clear(department);
    await user.type(department, 'Something else');
    await user.click(within(dialog).getByRole('button', { name: 'admin.actions.cancel' }));
    await user.click(await screen.findByRole('button', { name: 'admin.actions.edit: Sara' }));
    expect(
      within(await screen.findByRole('dialog')).getByLabelText('admin.users.newDepartment'),
    ).toHaveValue('Sales');
    expect(puts(fetchMock)).toEqual([]);
  });

  it('only spaces added around the same department is no change: Save stays disabled', async () => {
    const fetchMock = api();
    const { user, department, save } = await open();
    await user.type(department, '  ');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await user.click(save);
    expect(puts(fetchMock)).toEqual([]);
  });

  it.each([
    ['en', enMessages, 'The department was saved, but the role was not changed.'],
    ['ar', arMessages, 'حُفظ القسم، لكن الدور لم يتغير.'],
  ] as const)('reads in %s', async (language, raw, partial) => {
    api(undefined, () => [409, { status: 409, code: 'employee.last_admin' }]);
    const messages = JSON.parse(raw);
    renderPage(<UsersPage />, { auth: signedInAs('me'), i18n: testI18n(messages, language) });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole('button', { name: `${messages.admin.actions.edit}: Sara` }),
    );
    const dialog = await screen.findByRole('dialog');
    const department = within(dialog).getByLabelText(messages.admin.users.newDepartment);
    await user.clear(department);
    await user.type(department, 'Engineering');
    await user.selectOptions(within(dialog).getByLabelText(messages.admin.users.newRole), 'HR');
    await user.click(within(dialog).getByRole('button', { name: messages.admin.actions.save }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent(partial);
  });
});

describe('adminErrorKey', () => {
  it.each([
    [400, 'errors.invalid'],
    [401, 'errors.unauthorized'],
    [403, 'errors.forbidden'],
    [404, 'errors.notFound'],
    [409, 'admin.errors.conflict'],
    [500, 'errors.generic'],
    [0, 'errors.network'],
    [503, 'errors.unavailable'],
  ])('maps HTTP %i to %s', (status, key) => {
    expect(adminErrorKey(new ApiError(status, null))).toBe(key);
  });

  it('gives the role rules their own message; another 409 stays as it was', () => {
    const error = (status: number, code: string) => new ApiError(status, { code });
    expect(adminErrorKey(error(409, 'employee.last_admin'))).toBe('admin.users.lastAdmin');
    expect(adminErrorKey(error(403, 'employee.self_role_change'))).toBe('admin.users.ownRole');
    expect(adminErrorKey(error(409, 'conflict.duplicate'))).toBe('admin.errors.conflict');
  });
});
