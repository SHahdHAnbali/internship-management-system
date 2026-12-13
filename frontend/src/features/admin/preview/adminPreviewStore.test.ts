import { AdminPreviewStore } from './adminPreviewStore';

describe('AdminPreviewStore (Admin Preview Mode mock)', () => {
  let store: AdminPreviewStore;
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z')); // the sample records are dated relative to now
    store = new AdminPreviewStore();
  });
  afterEach(() => vi.useRealTimers());

  const send = (method: string, url: string, body: unknown = null) =>
    store.handle(method, url, body)!;

  it('ignores requests outside the Admin API', () => {
    expect(store.handle('GET', '/api/auth/me', null)).toBeNull();
    expect(store.handle('GET', '/i18n/ar.json', null)).toBeNull();
  });

  it('serves realistic sample data for every Admin page', async () => {
    expect(((await send('GET', '/api/admin/fields')).body as unknown[]).length).toBeGreaterThan(0);
    expect(((await send('GET', '/api/admin/users')).body as unknown[]).length).toBeGreaterThan(0);
    expect((await send('GET', '/api/admin/settings/notifications')).body).toEqual({
      trainingEndingNoticeDays: 7,
      lateEvaluationReminderDays: 3,
      pendingRequestAlertDays: 5,
    });
  });

  it('reports the monthly trainings from the sample assignments (and refuses a bad month like the API)', async () => {
    const report = (await send('GET', '/api/admin/reports/monthly?month=2026-12')).body as {
      monthStart: string;
      monthEnd: string;
      rows: { traineeName: string; employee: { id: string }; field: { id: string } }[];
    };
    expect(report.monthStart).toBe('2026-12-01');
    expect(report.monthEnd).toBe('2026-12-31');
    expect(report.rows.map((r) => r.traineeName)).toEqual(['Maya Khalil', 'Tala Amer', 'جود سمير']);
    const november = (await send('GET', '/api/admin/reports/monthly?month=2026-11')).body as {
      rows: unknown[];
    };
    expect(november.rows).toHaveLength(5);
    const rama = (
      (await send('GET', '/api/admin/reports/monthly?month=2026-12&employeeId=pv-user-5')).body as {
        rows: { employee: { id: string } }[];
      }
    ).rows;
    expect(rama.map((r) => r.employee.id)).toEqual(['pv-user-5', 'pv-user-5']);
    const backend = (
      (await send('GET', '/api/admin/reports/monthly?month=2026-12&fieldId=pv-field-1')).body as {
        rows: unknown[];
      }
    ).rows;
    expect(backend).toHaveLength(1);
    expect((await send('GET', '/api/admin/reports/monthly/filters')).body).toEqual({
      fields: [
        { id: 'pv-field-1', name: 'Backend' },
        { id: 'pv-field-2', name: 'Frontend' },
        { id: 'pv-field-3', name: 'QA' },
        { id: 'pv-field-4', name: 'تصميم واجهات (UI/UX)' },
      ],
      employees: [
        { id: 'pv-user-2', fullName: 'Omar Khaled' },
        { id: 'pv-user-5', fullName: 'Rama Saleh' },
        { id: 'pv-user-3', fullName: 'لينا حداد' },
      ],
    });
    expect((await send('GET', '/api/admin/reports/monthly?month=2031-13')).status).toBe(400);
    expect((await send('GET', '/api/admin/reports/other')).status).toBe(404);
  });

  it('counts the fields report from the same applications and final assignments', async () => {
    type Row = { field: { id: string }; applications: number; accepted: number; completed: number };
    const rows = ((await send('GET', '/api/admin/reports/fields')).body as { rows: Row[] }).rows;
    const fields = (await send('GET', '/api/admin/fields')).body as { id: string }[];
    expect(rows.map((r) => r.field.id).sort()).toEqual(fields.map((f) => f.id).sort());
    const byField = Object.fromEntries(rows.map((r) => [r.field.id, r]));
    expect(byField['pv-field-1']).toMatchObject({ applications: 3, accepted: 2, completed: 1 });
    expect(byField['pv-field-2']).toMatchObject({ applications: 3, accepted: 2, completed: 0 });
    expect(byField['pv-field-3']).toMatchObject({ applications: 2, accepted: 1, completed: 1 });
    expect(byField['pv-field-4']).toMatchObject({ applications: 1, accepted: 1, completed: 0 });
    expect(byField['pv-field-5']).toMatchObject({ applications: 0, accepted: 0, completed: 0 });

    // The accepted total is the accepted trainees list; Omar counts only where he is the final mentor (not Tala).
    const accepted = (await send('GET', '/api/admin/accepted-trainees')).body as unknown[];
    expect(rows.reduce((sum, r) => sum + r.accepted, 0)).toBe(accepted.length);
    const omar = (
      (await send('GET', '/api/admin/reports/fields?employeeId=pv-user-2')).body as { rows: Row[] }
    ).rows;
    expect(omar.find((r) => r.field.id === 'pv-field-1')).toMatchObject({
      applications: 2,
      completed: 1,
    });
    expect(omar.find((r) => r.field.id === 'pv-field-4')).toMatchObject({ applications: 0 });
    const december = (
      (await send('GET', '/api/admin/reports/fields?month=2026-12')).body as { rows: Row[] }
    ).rows;
    expect(december.reduce((sum, r) => sum + r.applications, 0)).toBe(1);
    expect((await send('GET', '/api/admin/reports/fields/filters')).body).toEqual({
      employees: [
        { id: 'pv-user-2', fullName: 'Omar Khaled' },
        { id: 'pv-user-5', fullName: 'Rama Saleh' },
        { id: 'pv-user-3', fullName: 'لينا حداد' },
      ],
    });
  });

  it('lists the accepted trainees with their assignments and responsible HR, consistent with the users', async () => {
    type Trainee = {
      applicationId: string;
      trainee: { fullName: string };
      assignments: { employeeName: string; status: string; startDate: string; endDate: string }[];
      availableFrom: string;
      acceptedAt: string;
      responsibleHr: {
        acceptedBy: { id: string };
        current: { id: string; isHr: boolean };
        changes: unknown[];
      };
    };
    const list = async () => (await send('GET', '/api/admin/accepted-trainees')).body as Trainee[];
    const trainees = await list();
    expect(trainees.map((t) => t.trainee.fullName)).toEqual([
      'ريم عادل',
      'جود سمير',
      'Tala Amer',
      'Maya Khalil',
      'Zaid Hamdan',
      'Karim Aziz',
    ]);
    for (const t of trainees) {
      expect(Date.parse(t.acceptedAt)).toBeLessThan(Date.now());
      for (const a of t.assignments) expect(a.startDate <= a.endDate).toBe(true);
    }
    const tala = trainees.find((t) => t.trainee.fullName === 'Tala Amer')!;
    expect(tala.assignments.map((a) => [a.employeeName, a.status])).toEqual([
      ['Omar Khaled', 'Transferred'],
      ['Rama Saleh', 'Active'],
    ]);
    // Accepted by Yousef while HR; he is Admin now, so the page flags it.
    expect(tala.responsibleHr.current).toMatchObject({ id: 'pv-user-4', isHr: false });
    const maya = trainees.find((t) => t.trainee.fullName === 'Maya Khalil')!;
    expect(maya.responsibleHr.current).toMatchObject({ id: 'pv-user-6', isHr: true });
    expect(maya.responsibleHr.changes).toHaveLength(1);

    // Appointing works like the API: an HR user only, recorded once, and the flag follows the users' roles.
    const url = `/api/admin/accepted-trainees/${tala.applicationId}/responsible-hr`;
    expect((await send('PUT', url, { hrId: 'pv-user-2' })).status).toBe(400);
    expect(
      (
        await send('PUT', '/api/admin/accepted-trainees/pv-app-7/responsible-hr', {
          hrId: 'pv-user-1',
        })
      ).status,
    ).toBe(400);
    const appointed = (await send('PUT', url, { hrId: 'pv-user-1' })).body as Trainee;
    expect(appointed.responsibleHr.current).toMatchObject({ id: 'pv-user-1', isHr: true });
    expect(appointed.responsibleHr.changes).toHaveLength(1);
    await send('PUT', '/api/admin/users/pv-user-1/role', { role: 'Employee' });
    expect(
      (await list()).find((t) => t.applicationId === tala.applicationId)!.responsibleHr.current
        .isHr,
    ).toBe(false);
  });

  it('serves the audit log newest first, a page at a time, filtered like the API', async () => {
    type Page = {
      hasMore: boolean;
      nextCursor: string | null;
      entries: {
        occurredAt: string;
        table: string;
        actorType: string;
        actorName: string | null;
        actorCurrentRole: string | null;
        actorId: string | null;
        description?: { event: string };
      }[];
    };
    const get = async (query = '') =>
      (await send('GET', `/api/admin/audit-logs${query}`)).body as Page;
    const first = await get();
    expect(first.entries).toHaveLength(10);
    expect(first.hasMore).toBe(true);
    const times = first.entries.map((e) => e.occurredAt);
    expect([...times].sort().reverse()).toEqual(times);
    const second = await get(`?cursor=${first.nextCursor}`);
    expect(second.entries[0]!.occurredAt <= times.at(-1)!).toBe(true);

    expect((await get('?table=fields')).entries).toHaveLength(5);
    const trainees = (await get('?actorType=Trainee')).entries;
    expect(trainees.length).toBeGreaterThan(0);
    expect(trainees.every((e) => e.actorType === 'Trainee' && e.actorName)).toBe(true);
    const all: Page['entries'] = [];
    for (let cursor: string | null = ''; cursor !== null; ) {
      const page: Page = await get(cursor ? `?cursor=${cursor}` : '');
      all.push(...page.entries);
      cursor = page.nextCursor;
    }
    // Staff names and roles are today's: Yousef acted as HR earlier and is Admin now.
    const yousef = all.filter((e) => e.actorId === 'pv-user-4');
    expect(yousef.length).toBeGreaterThan(0);
    expect(
      yousef.every((e) => e.actorName === 'Yousef Nasser' && e.actorCurrentRole === 'Admin'),
    ).toBe(true);
    expect(all.every((e) => Date.parse(e.occurredAt) < Date.now())).toBe(true);
    const december = await get('?from=2026-12-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z');
    expect(december.entries.length).toBeGreaterThan(0);
    expect(december.entries.every((e) => e.occurredAt.startsWith('2026-12'))).toBe(true);

    // A change made in the preview is logged as the demo Admin.
    await send('POST', '/api/admin/fields', { name: 'Cloud' });
    expect((await get()).entries[0]).toMatchObject({
      table: 'fields',
      actorName: 'Demo Admin',
      actorCurrentRole: 'Admin',
      description: { event: 'field.createdActive' },
    });
    await send('PUT', '/api/admin/fields/pv-field-3', {
      name: 'QA',
      description: 'Manual and automated testing',
      isActive: false,
    });
    expect((await get()).entries[0]!.description).toEqual({ event: 'field.deactivated' });
    await send('PUT', '/api/admin/fields/pv-field-3', {
      name: 'Quality',
      description: null,
      isActive: true,
    });
    expect((await get()).entries[0]!.description).toEqual({ event: 'field.updatedActivated' });
  });

  it('manages criteria like the real API: both names, a new one active and numbered next, its order kept (AD-66, G7)', async () => {
    const before = (await send('GET', '/api/admin/evaluation-criteria')).body as {
      sortOrder: number;
    }[];
    const created = await send('POST', '/api/admin/evaluation-criteria', {
      nameAr: ' الانضباط ',
      nameEn: ' Discipline ',
    });
    expect(created.status).toBe(201);
    const criterion = created.body as { id: string; sortOrder: number };
    expect(created.body).toEqual({
      id: criterion.id,
      nameAr: 'الانضباط',
      nameEn: 'Discipline',
      sortOrder: Math.max(...before.map((c) => c.sortOrder)) + 1,
      isActive: true,
    });

    const updated = await send('PUT', `/api/admin/evaluation-criteria/${criterion.id}`, {
      nameAr: 'الانضباط',
      nameEn: 'Discipline',
      isActive: false,
    });
    expect(updated.body).toEqual({ ...criterion, isActive: false });
    const list = (await send('GET', '/api/admin/evaluation-criteria')).body as { id: string }[];
    expect(list.find((c) => c.id === criterion.id)).toEqual(updated.body);
    expect(list.every((c) => !('weight' in c))).toBe(true);
  });

  it.each([1, 0, null, '2'])(
    'refuses a request that sets the order (%s), like the real API',
    async (sortOrder) => {
      const body = { nameAr: 'الترتيب', nameEn: 'Order', sortOrder };
      expect((await send('POST', '/api/admin/evaluation-criteria', body)).status).toBe(400);
      expect(
        (await send('PUT', '/api/admin/evaluation-criteria/pv-crit-1', { ...body, isActive: true }))
          .status,
      ).toBe(400);
    },
  );

  it('validates like the real API and forgets everything on reset', async () => {
    expect((await send('POST', '/api/admin/fields', { name: 'Mobile' })).status).toBe(201);
    expect((await send('POST', '/api/admin/fields', { name: 'mobile' })).status).toBe(409);
    expect(
      (
        await send('POST', '/api/admin/evaluation-criteria', {
          nameAr: 'الانضباط',
        })
      ).status,
    ).toBe(400);
    expect((await send('PUT', '/api/admin/users/pv-user-2/role', { role: 'Trainee' })).status).toBe(
      400,
    );
    store.reset();
    expect(
      ((await send('GET', '/api/admin/fields')).body as { name: string }[]).some(
        (f) => f.name === 'Mobile',
      ),
    ).toBe(false);
  });
});
