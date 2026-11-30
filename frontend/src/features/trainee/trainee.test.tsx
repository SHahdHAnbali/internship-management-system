import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import enMessages from '../../../public/i18n/en.json?raw';
import arMessages from '../../../public/i18n/ar.json?raw';
import { mockFetch, renderPage, renderRoutes, testI18n } from '../../test/render';
import { ApplyPage } from './ApplyPage';
import { TraineeHome } from './TraineeHome';

afterEach(() => vi.unstubAllGlobals());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A fetch that answers the form's data, and records the multipart submission. */
const NO_PROFILE = {
  email: 't@uni.example',
  fullName: null,
  phone: null,
  university: null,
  major: null,
  studyYear: null,
  recorded: false,
};
const RECORDED = {
  email: 't@uni.example',
  fullName: 'Lina Haddad',
  phone: '000-0000',
  university: 'Example University',
  major: 'Computer Engineering',
  studyYear: 'Fourth year',
  recorded: true,
};

function formApi(submission: (form: FormData) => Response, profile: object = NO_PROFILE) {
  const sent: FormData[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/trainee/fields')
        return json(200, [{ id: 'f1', name: 'Backend', description: null }]);
      if (url === '/api/trainee/profile') return json(200, profile);
      sent.push(init!.body as FormData);
      return submission(init!.body as FormData);
    }),
  );
  return sent;
}

/** The board without the form's data (these tests are about the board; the form has its own tests). */
const boardOnly = (handler: Parameters<typeof mockFetch>[0]) =>
  mockFetch((method, url, body) =>
    url === '/api/trainee/fields' || url === '/api/trainee/profile'
      ? [404]
      : handler(method, url, body),
  );

describe('application form (PDF §4)', () => {
  async function fill(
    user: ReturnType<typeof userEvent.setup>,
    { cv = true, profile = true } = {},
  ) {
    if (profile) {
      await user.type(screen.getByLabelText('training.profile.fullName'), 'Lina Haddad');
      await user.type(screen.getByLabelText('training.profile.phone'), '000-0000');
      await user.type(screen.getByLabelText('training.profile.university'), 'Example University');
      await user.type(screen.getByLabelText('training.profile.major'), 'Computer Engineering');
      await user.type(screen.getByLabelText('training.profile.studyYear'), 'Fourth year');
    }
    await user.selectOptions(screen.getByLabelText('training.fields.field'), 'f1');
    await user.type(screen.getByLabelText('training.fields.availableFrom'), '2027-02-01');
    await user.type(screen.getByLabelText('training.fields.availableTo'), '2027-04-30');
    await user.type(screen.getByLabelText('training.fields.hours'), '240');
    await user.click(screen.getByLabelText('training.yes'));
    if (cv)
      await user.upload(
        screen.getByLabelText('training.attachmentKind.Cv'),
        new File(['%PDF'], 'cv.pdf', { type: 'application/pdf' }),
      );
  }

  it('sends every PDF field, the CV and any letters as one multipart form, then shows the status board', async () => {
    const sent = formApi(() => json(201, { id: 'a1', status: 'Submitted' }));
    const { router } = renderPage(<ApplyPage />, { url: '/trainee/apply' });
    const user = userEvent.setup();
    expect(await screen.findByLabelText('training.profile.fullName')).toHaveValue(''); // first application
    await fill(user);
    await user.upload(
      screen.getByLabelText('trainee.apply.letters'),
      new File(['letter'], 'letter.pdf', { type: 'application/pdf' }),
    );

    await user.click(screen.getByRole('button', { name: 'trainee.apply.submit' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/trainee'));
    const form = sent[0]!;
    expect(
      Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === 'string')),
    ).toEqual({
      fullName: 'Lina Haddad',
      phone: '000-0000',
      university: 'Example University',
      major: 'Computer Engineering',
      studyYear: 'Fourth year',
      fieldId: 'f1',
      availableFrom: '2027-02-01',
      availableTo: '2027-04-30',
      hours: '240',
      mandatoryForUniversity: 'true',
    });
    expect((form.get('cv') as File).name).toBe('cv.pdf');
    expect((form.getAll('letters') as File[]).map((f) => f.name)).toEqual(['letter.pdf']);
  });

  it('after the first application, shows the recorded profile without sending or changing it', async () => {
    const sent = formApi(() => json(201, { id: 'a2', status: 'Submitted' }), RECORDED);
    renderPage(<ApplyPage />);
    const user = userEvent.setup();
    expect(await screen.findByText('trainee.apply.profileRecorded')).toBeInTheDocument();
    expect(screen.getByText('Example University')).toBeInTheDocument();
    expect(screen.queryByLabelText('training.profile.fullName')).not.toBeInTheDocument(); // not editable
    await fill(user, { profile: false });
    await user.click(screen.getByRole('button', { name: 'trainee.apply.submit' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(
      ['fullName', 'phone', 'university', 'major', 'studyYear'].filter((name) =>
        sent[0]!.has(name),
      ),
    ).toEqual([]);
  });

  it('asks for the CV before sending anything', async () => {
    const sent = formApi(() => json(201, { id: 'a1' }));
    renderPage(<ApplyPage />);
    const user = userEvent.setup();
    await screen.findByLabelText('training.profile.fullName');
    await fill(user, { cv: false });
    await user.click(screen.getByRole('button', { name: 'trainee.apply.submit' }));
    expect(screen.getByRole('alert')).toHaveTextContent('trainee.apply.errors.cvRequired');
    expect(screen.getByLabelText('training.attachmentKind.Cv')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(sent).toHaveLength(0);
  });

  it('shows the reason when the API refuses the application', async () => {
    formApi(() => json(400, { status: 400, code: 'application.invalid_period' }));
    renderPage(<ApplyPage />);
    const user = userEvent.setup();
    await screen.findByLabelText('training.profile.fullName');
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'trainee.apply.submit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('trainee.apply.errors.period');
  });

  it('says so when no training field is open', async () => {
    mockFetch((_m, url) =>
      url === '/api/trainee/fields' ? [200, []] : [200, { email: 't@uni.example' }],
    );
    renderPage(<ApplyPage />);
    expect(await screen.findByText('trainee.apply.noFields')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'trainee.apply.submit' })).not.toBeInTheDocument();
  });
});

describe('status board', () => {
  it("lists the trainee's own applications with their status, and opens a file through a temporary link", async () => {
    const fetchMock = boardOnly((method) => {
      if (method === 'POST')
        return [200, { url: '/api/files?token=abc', expiresAt: '2027-01-01T00:00:00Z' }];
      return [
        200,
        [
          {
            id: 'a1',
            field: { id: 'f1', name: 'Backend' },
            status: 'UnderReview',
            availableFrom: '2027-02-01',
            availableTo: '2027-04-30',
            hours: 240,
            mandatoryForUniversity: true,
            submittedAt: '2026-10-29T10:00:00Z',
            decidedAt: null,
            rejectionReason: null,
            attachments: [{ id: 'x1', kind: 'Cv', fileName: 'cv.pdf', sizeBytes: 4 }],
          },
        ],
      ];
    });
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() };
    vi.stubGlobal(
      'open',
      vi.fn(() => tab),
    );
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee' });
    const user = userEvent.setup();

    const card = (await screen.findByText('Backend')).closest('li')!;
    expect(within(card).getByText('training.applicationStatus.UnderReview')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: /cv\.pdf/ }));
    await waitFor(() => expect(tab.location.href).toBe('/api/files?token=abc'));
    expect(tab.opener).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/trainee/attachments/x1/link',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('rejection reason on the status board (AD-61)', () => {
  const HOSTILE =
    '<img src=x onerror="alert(1)"><script>alert("x")</script> & \'السبب\'\nThe period is full';
  const application = (
    id: string,
    field: string,
    status: string,
    rejectionReason: string | null,
  ) => ({
    id,
    field: { id: `f-${id}`, name: field },
    status,
    availableFrom: '2027-02-01',
    availableTo: '2027-04-30',
    hours: 240,
    mandatoryForUniversity: false,
    submittedAt: '2026-10-29T10:00:00Z',
    decidedAt: status === 'Rejected' || status === 'Accepted' ? '2026-11-01T10:00:00Z' : null,
    rejectionReason,
    attachments: [],
  });
  const board = [
    application('r', 'Rejected field', 'Rejected', HOSTILE),
    application('s', 'Submitted field', 'Submitted', null),
    application('u', 'Under review field', 'UnderReview', null),
    application('a', 'Accepted field', 'Accepted', null),
  ];

  it.each([
    ['ar', arMessages, 'سبب الرفض', 'مرفوض'],
    ['en', enMessages, 'Rejection reason', 'Rejected'],
  ] as const)(
    'in %s: shows the reason as plain text under a rejected application only',
    async (language, raw, label, rejected) => {
      boardOnly(() => [200, board]);
      const { container } = renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], {
        url: '/trainee',
        i18n: testI18n(JSON.parse(raw), language),
      });

      const card = (await screen.findByText('Rejected field')).closest('li')!;
      expect(within(card).getByText(rejected)).toBeInTheDocument();
      const term = within(card).getByText(label);
      expect(term.tagName).toBe('DT');
      const reason = term.nextElementSibling as HTMLElement;
      expect(reason.tagName).toBe('DD');
      expect(reason.textContent).toBe(HOSTILE); // exactly as recorded, line break included
      expect(reason).toHaveClass('whitespace-pre-line');

      // Rendered as text: no element was created from the reason.
      expect(container.querySelector('script, img')).toBeNull();
      expect(reason.children).toHaveLength(0);

      for (const other of ['Submitted field', 'Under review field', 'Accepted field']) {
        const otherCard = screen.getByText(other).closest('li')!;
        expect(within(otherCard).queryByText(label)).not.toBeInTheDocument();
      }
      expect(screen.getAllByText(label)).toHaveLength(1);
    },
  );

  it('never shows a reason for an application that is not Rejected, even if one were sent', async () => {
    boardOnly(() => [
      200,
      [application('u', 'Under review field', 'UnderReview', 'Should not appear')],
    ]);
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee' });
    await screen.findByText('Under review field');
    expect(screen.queryByText('Should not appear')).not.toBeInTheDocument();
    expect(screen.queryByText('trainee.applications.rejectionReason')).not.toBeInTheDocument();
  });
});

describe('final evaluation on the status board (S2.5)', () => {
  const card = (
    id: string,
    field: string,
    finalEvaluation?: { submittedAt: string; grade: string | null } & Record<string, unknown>,
  ) => ({
    id,
    field: { id: `f-${id}`, name: field },
    status: 'Accepted',
    availableFrom: '2027-02-01',
    availableTo: '2027-04-30',
    hours: 240,
    mandatoryForUniversity: false,
    submittedAt: '2026-10-29T10:00:00Z',
    decidedAt: '2026-11-01T10:00:00Z',
    rejectionReason: null,
    attachments: [],
    ...(finalEvaluation && { finalEvaluation }),
  });
  const GRADED_AT = '2026-11-20T12:00:00Z';
  const UNGRADED_AT = '2026-11-21T12:00:00Z';
  const POOR_AT = '2026-11-22T12:00:00Z';
  const board = [
    card('g', 'Graded field', { submittedAt: GRADED_AT, grade: 'VeryGood' }),
    card('p', 'Second graded field', { submittedAt: POOR_AT, grade: 'Poor' }),
    card('n', 'Ungraded field', { submittedAt: UNGRADED_AT, grade: null }),
    card('w', 'Waiting field'),
  ];

  it.each([
    [
      'ar',
      arMessages,
      'التقدير النهائي',
      'تاريخ تقديم التقييم النهائي',
      'تم تقديم التقييم النهائي دون تقدير.',
      'جيد جدًا',
      'ضعيف',
    ],
    [
      'en',
      enMessages,
      'Final grade',
      'Final evaluation submitted on',
      'The final evaluation was submitted without a grade.',
      'Very Good',
      'Poor',
    ],
  ] as const)(
    'in %s: each card shows its own grade and original submission date; no grade label without a grade; nothing before submission',
    async (language, raw, gradeLabel, dateLabel, noGrade, veryGood, poor) => {
      boardOnly(() => [200, board]);
      renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], {
        url: '/trainee',
        i18n: testI18n(JSON.parse(raw), language),
      });
      const date = (value: string) => new Date(value).toLocaleDateString(language);
      const pair = (scope: HTMLElement, label: string) => {
        const term = within(scope).getByText(label);
        expect(term.tagName).toBe('DT');
        const value = term.nextElementSibling as HTMLElement;
        expect(value.tagName).toBe('DD');
        return value.textContent;
      };

      const graded = (await screen.findByText('Graded field')).closest('li')!;
      expect(pair(graded, gradeLabel)).toBe(veryGood);
      expect(pair(graded, dateLabel)).toBe(date(GRADED_AT));
      expect(within(graded).queryByText(noGrade)).not.toBeInTheDocument();

      const second = screen.getByText('Second graded field').closest('li')!;
      expect(pair(second, gradeLabel)).toBe(poor);
      expect(pair(second, dateLabel)).toBe(date(POOR_AT));

      const ungraded = screen.getByText('Ungraded field').closest('li')!;
      expect(within(ungraded).getByText(noGrade)).toBeInTheDocument();
      expect(pair(ungraded, dateLabel)).toBe(date(UNGRADED_AT));
      expect(within(ungraded).queryByText(gradeLabel)).not.toBeInTheDocument();
      for (const name of [veryGood, poor])
        expect(within(ungraded).queryByText(name)).not.toBeInTheDocument();

      const waiting = screen.getByText('Waiting field').closest('li')!;
      for (const text of [gradeLabel, dateLabel, noGrade])
        expect(within(waiting).queryByText(text)).not.toBeInTheDocument();

      expect(screen.getAllByText(gradeLabel)).toHaveLength(2);
      expect(screen.getAllByText(dateLabel)).toHaveLength(3);
      expect(screen.getAllByText(noGrade)).toHaveLength(1);
    },
  );

  it('renders only the grade and date even if more were sent; no left/right layout classes', async () => {
    boardOnly(() => [
      200,
      [
        card('g', 'Graded field', {
          submittedAt: GRADED_AT,
          grade: 'Good',
          comment: 'Secret evaluator comment',
          hiringRecommendation: 'Maybe',
          scores: { c1: 3 },
          submittedBy: { name: 'Secret Mentor' },
          average: 3.25,
        }),
      ],
    ]);
    const { container } = renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], {
      url: '/trainee',
    });
    const graded = (await screen.findByText('Graded field')).closest('li')!;
    expect(within(graded).getByText('evaluation.grades.Good')).toBeInTheDocument();
    for (const hidden of ['Secret evaluator comment', 'Maybe', 'Secret Mentor', '3.25'])
      expect(within(graded).queryByText(hidden, { exact: false })).not.toBeInTheDocument();
    for (const element of container.querySelectorAll('[class]'))
      expect(element.getAttribute('class')).not.toMatch(/\b(ml|mr|pl|pr|left|right)-/);
  });
});

describe('Q34: the submitted application form on the board (editable until HR decides)', () => {
  const application = (overrides: object = {}) => ({
    id: 'a1',
    field: { id: 'f1', name: 'Backend' },
    status: 'Submitted',
    availableFrom: '2027-02-01',
    availableTo: '2027-04-30',
    hours: 240,
    mandatoryForUniversity: true,
    submittedAt: '2026-10-29T10:00:00Z',
    decidedAt: null,
    rejectionReason: null,
    attachments: [{ id: 'x1', kind: 'Cv', fileName: 'cv.pdf', sizeBytes: 4 }],
    ...overrides,
  });

  /** The board's API; `put` answers the edit and records it. */
  function boardApi(
    board: () => object[],
    put: (form: FormData) => Response = () => json(200, { id: 'a1' }),
  ) {
    const sent: { url: string; form: FormData }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/trainee/fields')
          return json(200, [
            { id: 'f1', name: 'Backend', description: null },
            { id: 'f2', name: 'Frontend', description: null },
          ]);
        if (url === '/api/trainee/profile') return json(200, RECORDED);
        if (url === '/api/trainee/applications') return json(200, board());
        if (url === '/api/trainee/certificates') return json(200, []);
        if (init?.method === 'PUT') {
          sent.push({ url, form: init.body as FormData });
          return put(init.body as FormData);
        }
        return json(404, {});
      }),
    );
    return sent;
  }

  const renderBoard = () =>
    renderRoutes([{ path: '/trainee', element: <TraineeHome /> }], { url: '/trainee' });

  it('shows the existing form with the saved values next to the unchanged status, and saves an edit before the decision', async () => {
    let hours = 240;
    const sent = boardApi(
      () => [application({ hours })],
      (form) => {
        hours = Number(form.get('hours'));
        return json(200, { id: 'a1' });
      },
    );
    renderBoard();
    const user = userEvent.setup();
    const form = await screen.findByRole('form', { name: 'trainee.edit.formLabel' });
    expect(screen.getByText('training.applicationStatus.Submitted')).toBeInTheDocument();
    expect(within(form).getByLabelText('training.fields.field')).toHaveValue('f1');
    expect(within(form).getByLabelText('training.fields.availableFrom')).toHaveValue('2027-02-01');
    expect(within(form).getByLabelText('training.fields.availableTo')).toHaveValue('2027-04-30');
    expect(within(form).getByLabelText('training.fields.hours')).toHaveValue(240);
    expect(within(form).getByLabelText('training.yes')).toBeChecked();
    // No accepted application: the shared profile is editable, with its recorded values.
    expect(within(form).getByLabelText('training.profile.university')).toHaveValue(
      'Example University',
    );
    // Attachments are not re-uploaded here.
    expect(within(form).queryByLabelText('training.attachmentKind.Cv')).not.toBeInTheDocument();

    const hoursInput = within(form).getByLabelText('training.fields.hours');
    await user.clear(hoursInput);
    await user.type(hoursInput, '300');
    await user.click(within(form).getByRole('button', { name: 'trainee.edit.save' }));

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.url).toBe('/api/trainee/applications/a1');
    expect(sent[0]!.form.get('hours')).toBe('300');
    expect(sent[0]!.form.get('fieldId')).toBe('f1');
    expect(sent[0]!.form.get('university')).toBe('Example University');
    expect(sent[0]!.form.has('cv')).toBe(false);
    expect(await screen.findByText('trainee.edit.saved')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(screen.getByRole('form', { name: 'trainee.edit.formLabel' })).getByLabelText(
          'training.fields.hours',
        ),
      ).toHaveValue(300),
    );
  });

  it('after acceptance: the saved form stays visible, read-only, with no save action and a clear message', async () => {
    const sent = boardApi(() => [application({ status: 'Accepted' })]);
    renderBoard();
    const form = await screen.findByRole('form', { name: 'trainee.edit.formLabel' });
    expect(within(form).getByText('trainee.edit.locked.Accepted')).toBeInTheDocument();
    expect(within(form).getByLabelText('training.fields.hours')).toBeDisabled();
    expect(within(form).getByLabelText('training.fields.hours')).toHaveValue(240);
    expect(within(form).getByLabelText('training.fields.field')).toBeDisabled();
    expect(
      within(form).queryByRole('button', { name: 'trainee.edit.save' }),
    ).not.toBeInTheDocument();
    expect(within(form).queryByLabelText('training.profile.fullName')).not.toBeInTheDocument();
    expect(within(form).getByText('Lina Haddad')).toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('Rejected (owner decision): the saved form stays visible, prefilled and read-only, next to the status and the reason', async () => {
    const sent = boardApi(() => [
      application({
        status: 'Rejected',
        rejectionReason: 'Synthetic reason',
        mandatoryForUniversity: false,
      }),
    ]);
    renderBoard();
    const form = await screen.findByRole('form', { name: 'trainee.edit.formLabel' });
    expect(screen.getByText('training.applicationStatus.Rejected')).toBeInTheDocument();
    expect(screen.getByText('Synthetic reason')).toBeInTheDocument();
    expect(within(form).getByText('trainee.edit.locked.Rejected')).toBeInTheDocument();
    expect(within(form).getByLabelText('training.fields.field')).toHaveValue('f1');
    expect(within(form).getByLabelText('training.fields.availableFrom')).toHaveValue('2027-02-01');
    expect(within(form).getByLabelText('training.fields.hours')).toHaveValue(240);
    expect(within(form).getByLabelText('training.no')).toBeChecked();
    for (const control of within(form)
      .getAllByRole('spinbutton')
      .concat(within(form).getAllByRole('radio'))) {
      expect(control).toBeDisabled();
    }
    expect(
      within(form).queryByRole('button', { name: 'trainee.edit.save' }),
    ).not.toBeInTheDocument();
    expect(within(form).queryByRole('button')).not.toBeInTheDocument();
    expect(sent).toEqual([]);
  });

  it('UnderReview stays editable', async () => {
    boardApi(() => [application({ status: 'UnderReview' })]);
    renderBoard();
    const form = await screen.findByRole('form', { name: 'trainee.edit.formLabel' });
    expect(within(form).getByLabelText('training.fields.hours')).toBeEnabled();
    expect(within(form).getByRole('button', { name: 'trainee.edit.save' })).toBeEnabled();
  });

  it('a pending application of a trainee with an accepted one: the request is editable, the shared profile is not', async () => {
    boardApi(() => [
      application(),
      application({ id: 'a0', status: 'Accepted', field: { id: 'f2', name: 'Frontend' } }),
    ]);
    renderBoard();
    const forms = await screen.findAllByRole('form', { name: 'trainee.edit.formLabel' });
    const pending = forms[0]!;
    expect(within(pending).getByLabelText('training.fields.hours')).toBeEnabled();
    expect(within(pending).queryByLabelText('training.profile.university')).not.toBeInTheDocument();
    expect(within(pending).getByText('trainee.edit.profileLocked')).toBeInTheDocument();
  });

  it('shows the refusal when HR decided meanwhile (409), and the validation messages of the form', async () => {
    let answer = json(409, { code: 'application.not_editable', status: 409 });
    boardApi(
      () => [application()],
      () => answer,
    );
    renderBoard();
    const user = userEvent.setup();
    const form = await screen.findByRole('form', { name: 'trainee.edit.formLabel' });
    await user.click(within(form).getByRole('button', { name: 'trainee.edit.save' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      'trainee.edit.errors.notEditable',
    );
    answer = json(400, { code: 'application.invalid_period', status: 400 });
    await user.click(within(form).getByRole('button', { name: 'trainee.edit.save' }));
    await waitFor(() =>
      expect(within(form).getByRole('alert')).toHaveTextContent('trainee.apply.errors.period'),
    );
  });
});
