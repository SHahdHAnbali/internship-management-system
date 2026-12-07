import { describe, expect, it } from 'vitest';
import { body, createTestApi, signInStaff, signInTrainee, type TestClient, withDb } from './helpers';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * The fields report (PDF §6 «تقرير المجالات»): for each field, the number of applications, of Accepted applications
 * (AD-47) and of completed training periods (NEW-39); filtered by submission month in Asia/Hebron, by the final mentor
 * and by field (NEW-12). The tests run as `ims_app`, the Worker's least-privilege role.
 */
const api = createTestApi();

interface Row {
  field: { id: string; name: string };
  applications: number;
  accepted: number;
  completed: number;
}
interface FieldsReport {
  rows: Row[];
}

const fieldsReport = async (client: TestClient, query = '', area: 'hr' | 'admin' = 'hr') => {
  const response = await client.get(`/api/${area}/reports/fields${query}`);
  expect(response.status, query).toBe(200);
  return body<FieldsReport>(response);
};
const rowFor = (report: FieldsReport, fieldId: string) => report.rows.find((r) => r.field.id === fieldId);
/** The three counts of one field, for `query` (`fieldId` is added). */
const counts = async (client: TestClient, fieldId: string, query = '') => {
  const report = await fieldsReport(client, `?fieldId=${fieldId}${query ? `&${query}` : ''}`);
  expect(report.rows).toHaveLength(1);
  const { applications, accepted, completed } = report.rows[0]!;
  return { applications, accepted, completed };
};

async function accept(hr: TestClient, applicationId: string) {
  expect((await hr.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
}

/**
 * A training period as recorded: one assignment per mentor, each linked to the next by an executed transfer
 * (`transfer_decisions` + `assignment_transfers`, as the transfer job writes them). Every assignment but the last is
 * Transferred; the last has `finalStatus`. All of them start on the same day, so only the links tell the order.
 */
async function seedTraining(applicationId: string, mentors: string[], finalStatus: string, decidedBy: string) {
  const ids: string[] = [];
  for (const [index, mentor] of mentors.entries()) {
    const last = index === mentors.length - 1;
    ids.push(
      await seedAssignment(applicationId, mentor, '2031-02-01', '2031-04-30', last ? finalStatus : 'Transferred'),
    );
  }
  for (let i = 0; i + 1 < ids.length; i++) {
    await withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await db.query(
        `WITH d AS (
           INSERT INTO transfer_decisions (id, application_id, from_assignment_id, incoming_employee_id, effective_date,
                                           reason, decided_by_id, decided_at, status, resolved_at)
           VALUES (gen_random_uuid(), $1, $2, $4, '2031-03-01', 'Synthetic transfer', $5, now(), 'Executed', now())
           RETURNING id)
         INSERT INTO assignment_transfers (id, from_assignment_id, to_assignment_id, transferred_by_id, transferred_at,
                                           decision_id)
         SELECT gen_random_uuid(), $2, $3, $5, now(), d.id FROM d`,
        [applicationId, ids[i], ids[i + 1], mentors[i + 1], decidedBy],
      );
      await db.query('COMMIT');
    });
  }
  return ids;
}

/** Sets when an application was submitted (an instant; the report reads it in Asia/Hebron). */
async function submittedAt(applicationId: string, instant: string) {
  await withDb(async (db) => {
    await db.query('BEGIN');
    await db.query("SELECT set_config('ims.actor_type', 'System', true)");
    await db.query('UPDATE training_applications SET submitted_at = $2 WHERE id = $1', [applicationId, instant]);
    await db.query('COMMIT');
  });
}

async function cast() {
  const admin = await signInStaff(api, 'Admin');
  const hr = await signInStaff(api, 'HR');
  const m1 = await signInStaff(api, 'Employee');
  const m2 = await signInStaff(api, 'Employee');
  const m3 = await signInStaff(api, 'Employee');
  return { admin, hr, m1: m1.user.id, m2: m2.user.id, m3: m3.user.id };
}

describe('fields report (PDF §6)', () => {
  it('counts applications and Accepted applications per field, including fields without any', async () => {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const busy = await newField(admin.client);
    const quiet = await newField(admin.client);
    const empty = await newField(admin.client);

    // One trainee with three applications in the busy field: each counts.
    const lina = await signInTrainee(api);
    await submitApplication(lina.client, busy.id);
    const underReview = await submitApplication(lina.client, busy.id);
    const accepted = await submitApplication(lina.client, busy.id);
    expect((await hr.client.post(`/api/hr/applications/${underReview}/review`)).status).toBe(200);
    await accept(hr.client, accepted);
    // Another trainee: one rejected and one accepted application in the busy field.
    const omar = await signInTrainee(api);
    const rejected = await submitApplication(omar.client, busy.id);
    const acceptedToo = await submitApplication(omar.client, busy.id);
    expect((await hr.client.post(`/api/hr/applications/${rejected}/reject`, { reason: 'Full' })).status).toBe(200);
    await accept(hr.client, acceptedToo);
    // One submitted application in the quiet field.
    await submitApplication(omar.client, quiet.id);

    const statuses = await withDb((db) =>
      db.query<{ status: string }>('SELECT status FROM training_applications WHERE field_id = $1 ORDER BY status', [
        busy.id,
      ]),
    );
    expect(statuses.rows.map((r) => r.status)).toEqual([
      'Accepted',
      'Accepted',
      'Rejected',
      'Submitted',
      'UnderReview',
    ]);

    const report = await fieldsReport(hr.client);
    expect(rowFor(report, busy.id)).toEqual({
      field: { id: busy.id, name: busy.name },
      applications: 5,
      accepted: 2,
      completed: 0,
    });
    expect(rowFor(report, quiet.id)).toEqual({
      field: { id: quiet.id, name: quiet.name },
      applications: 1,
      accepted: 0,
      completed: 0,
    });
    expect(rowFor(report, empty.id)).toEqual({
      field: { id: empty.id, name: empty.name },
      applications: 0,
      accepted: 0,
      completed: 0,
    });
    // Every field is listed once.
    expect(new Set(report.rows.map((r) => r.field.id)).size).toBe(report.rows.length);

    // The field filter keeps that field's row only.
    expect(await fieldsReport(hr.client, `?fieldId=${busy.id}`)).toEqual({
      rows: [{ field: { id: busy.id, name: busy.name }, applications: 5, accepted: 2, completed: 0 }],
    });
    expect(await fieldsReport(hr.client, `?fieldId=${empty.id}`)).toEqual({
      rows: [{ field: { id: empty.id, name: empty.name }, applications: 0, accepted: 0, completed: 0 }],
    });
    expect(await fieldsReport(hr.client, `?fieldId=${crypto.randomUUID()}`)).toEqual({ rows: [] });
    expect(rowFor(await fieldsReport(hr.client, '?fieldId='), busy.id)).toEqual(rowFor(report, busy.id)); // empty = all
    expect((await hr.client.get('/api/hr/reports/fields?fieldId=x')).status).toBe(400);

    // The Admin gets the same report.
    expect(rowFor(await fieldsReport(admin.client, `?fieldId=${busy.id}`, 'admin'), busy.id)).toEqual(
      rowFor(report, busy.id),
    );
  });

  it('counts completed training periods by their final assignment (NEW-39): once per period, transfers included', async () => {
    const { admin, hr, m1, m2, m3 } = await cast();
    const field = await newField(admin.client);
    const lina = await signInTrainee(api); // one trainee with several applications: each is its own period
    const omar = await signInTrainee(api);
    const app = async (trainee: TestClient, acceptIt = true) => {
      const id = await submitApplication(trainee, field.id);
      if (acceptIt) await accept(hr.client, id);
      return id;
    };
    const hrId = hr.user.id;
    await seedTraining(await app(lina.client), [m1], 'Completed', hrId); // 1
    await seedTraining(await app(lina.client), [m2], 'EndedEarly', hrId); // 1
    await seedTraining(await app(lina.client), [m1, m2], 'Completed', hrId); // 1, final mentor m2
    await seedTraining(await app(omar.client), [m1, m2, m3], 'EndedEarly', hrId); // 1, final mentor m3
    await seedTraining(await app(omar.client), [m1, m2], 'Active', hrId); // 0, final mentor m2
    await seedTraining(await app(omar.client), [m1], 'Withdrawn', hrId); // 0
    await app(omar.client); // accepted, never assigned
    await app(omar.client, false); // submitted only

    // 10 assignments in all, but each application is counted once.
    const assignments = await withDb((db) =>
      db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM assignments s JOIN training_applications a ON a.id = s.application_id
          WHERE a.field_id = $1`,
        [field.id],
      ),
    );
    expect(assignments.rows[0]!.n).toBe(10);
    expect(await counts(hr.client, field.id)).toEqual({ applications: 8, accepted: 7, completed: 4 });

    // The final mentor only: earlier mentors of a transferred training get nothing; unassigned applications are left out.
    expect(await counts(hr.client, field.id, `employeeId=${m1}`)).toEqual({
      applications: 2,
      accepted: 2,
      completed: 1,
    });
    expect(await counts(hr.client, field.id, `employeeId=${m2}`)).toEqual({
      applications: 3,
      accepted: 3,
      completed: 2,
    });
    expect(await counts(hr.client, field.id, `employeeId=${m3}`)).toEqual({
      applications: 1,
      accepted: 1,
      completed: 1,
    });
    expect(await counts(hr.client, field.id, `employeeId=${hrId}`)).toEqual({
      applications: 0,
      accepted: 0,
      completed: 0,
    });
    // The Admin's report is the same.
    const adminRow = rowFor(
      await fieldsReport(admin.client, `?fieldId=${field.id}&employeeId=${m2}`, 'admin'),
      field.id,
    );
    expect(adminRow).toMatchObject({ applications: 3, accepted: 3, completed: 2 });

    // Never more completed than accepted, in any row of the report.
    for (const row of (await fieldsReport(hr.client)).rows) expect(row.completed).toBeLessThanOrEqual(row.accepted);
  });

  it('filters by submission month in Asia/Hebron (NEW-12), counting the current state, alone and with the other filters', async () => {
    const { admin, hr, m1, m2 } = await cast();
    const field = await newField(admin.client);
    const other = await newField(admin.client);
    const trainee = await signInTrainee(api);
    const app = async (fieldId: string, instant: string, mentors: string[] = [], status = 'Completed') => {
      const id = await submitApplication(trainee.client, fieldId);
      await accept(hr.client, id);
      if (mentors.length) await seedTraining(id, mentors, status, hr.user.id);
      await submittedAt(id, instant);
      return id;
    };
    // Winter: Asia/Hebron is UTC+2, so January starts at 2030-12-31T22:00Z and ends before 2031-01-31T22:00Z.
    await app(field.id, '2030-12-31T21:59:59Z'); // 23:59:59 on 31 December in Hebron: December
    await app(field.id, '2030-12-31T22:00:00Z', [m1]); // 00:00 on 1 January in Hebron: January, completed later
    await app(field.id, '2031-01-31T21:59:59Z', [m1, m2]); // the last second of January in Hebron
    await app(field.id, '2031-01-31T22:00:00Z'); // 00:00 on 1 February in Hebron: February
    // Summer: UTC+3, so July starts at 2031-06-30T21:00Z.
    await app(field.id, '2031-06-30T20:59:59Z'); // June in Hebron (it would be July at UTC+2)
    await app(field.id, '2031-06-30T21:00:00Z', [m2], 'Active'); // July in Hebron
    await app(other.id, '2031-01-15T10:00:00Z', [m1]); // January, another field

    expect(await counts(hr.client, field.id, 'month=2030-12')).toEqual({ applications: 1, accepted: 1, completed: 0 });
    // January: two applications, both completed although their training ended after January (as recorded now).
    expect(await counts(hr.client, field.id, 'month=2031-01')).toEqual({ applications: 2, accepted: 2, completed: 2 });
    expect(await counts(hr.client, field.id, 'month=2031-02')).toEqual({ applications: 1, accepted: 1, completed: 0 });
    expect(await counts(hr.client, field.id, 'month=2031-06')).toEqual({ applications: 1, accepted: 1, completed: 0 });
    expect(await counts(hr.client, field.id, 'month=2031-07')).toEqual({ applications: 1, accepted: 1, completed: 0 });
    expect(await counts(hr.client, field.id, 'month=2031-03')).toEqual({ applications: 0, accepted: 0, completed: 0 });
    // No month: all time.
    expect(await counts(hr.client, field.id)).toEqual({ applications: 6, accepted: 6, completed: 2 });
    expect(await counts(hr.client, field.id, 'month=')).toEqual({ applications: 6, accepted: 6, completed: 2 });

    // Month and mentor together; then all three filters on the whole report.
    expect(await counts(hr.client, field.id, `month=2031-01&employeeId=${m1}`)).toEqual({
      applications: 1,
      accepted: 1,
      completed: 1,
    });
    expect(await counts(hr.client, field.id, `month=2031-01&employeeId=${m2}`)).toEqual({
      applications: 1,
      accepted: 1,
      completed: 1,
    });
    expect(await counts(hr.client, field.id, `month=2031-07&employeeId=${m1}`)).toEqual({
      applications: 0,
      accepted: 0,
      completed: 0,
    });
    const january = await fieldsReport(hr.client, `?month=2031-01&employeeId=${m1}`);
    expect(rowFor(january, field.id)).toMatchObject({ applications: 1, completed: 1 });
    expect(rowFor(january, other.id)).toMatchObject({ applications: 1, completed: 1 });
    expect(await fieldsReport(hr.client, `?month=2031-01&employeeId=${m1}&fieldId=${other.id}`)).toEqual({
      rows: [{ field: { id: other.id, name: other.name }, applications: 1, accepted: 1, completed: 1 }],
    });
  });

  it('rejects malformed filters as invalid; empty values mean all', async () => {
    const hr = await signInStaff(api, 'HR');
    for (const query of [
      'month=2031-13',
      'month=2031-1',
      'month=2031-00',
      'month=0999-01',
      'month=x',
      'employeeId=x',
    ]) {
      const response = await hr.client.get(`/api/hr/reports/fields?${query}`);
      expect(response.status, query).toBe(400);
    }
    expect((await hr.client.get('/api/hr/reports/fields?month=&employeeId=&fieldId=')).status).toBe(200);
  });

  it('offers as mentor choices only the employees who mentor a final assignment', async () => {
    const { admin, hr, m1, m2, m3 } = await cast();
    const field = await newField(admin.client);
    const trainee = await signInTrainee(api);
    const id = await submitApplication(trainee.client, field.id);
    await accept(hr.client, id);
    await seedTraining(id, [m1, m2], 'Completed', hr.user.id); // m1 only before a transfer

    for (const [client, area] of [
      [hr.client, 'hr'],
      [admin.client, 'admin'],
    ] as const) {
      const response = await client.get(`/api/${area}/reports/fields/filters`);
      expect(response.status).toBe(200);
      const { employees } = await body<{ employees: { id: string; fullName: string }[] }>(response);
      const ids = employees.map((e) => e.id);
      expect(ids).toContain(m2);
      expect(ids).not.toContain(m1);
      expect(ids).not.toContain(m3);
    }
  });

  it('changes nothing when read', async () => {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const mentor = await signInStaff(api, 'Employee');
    const field = await newField(admin.client);
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(trainee.client, field.id);
    await accept(hr.client, applicationId);
    const [assignmentId] = await seedTraining(applicationId, [mentor.user.id], 'Completed', hr.user.id);
    const snapshot = () =>
      withDb(async (db) => ({
        application: (await db.query('SELECT *, xmin::text FROM training_applications WHERE id = $1', [applicationId]))
          .rows,
        assignment: (await db.query('SELECT *, xmin::text FROM assignments WHERE id = $1', [assignmentId])).rows,
        field: (await db.query('SELECT *, xmin::text FROM fields WHERE id = $1', [field.id])).rows,
        audit: (
          await db.query('SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = ANY($1)', [
            [applicationId, field.id, assignmentId],
          ])
        ).rows,
      }));

    const before = await snapshot();
    await fieldsReport(hr.client);
    await fieldsReport(hr.client, `?month=2031-01&employeeId=${mentor.user.id}&fieldId=${field.id}`);
    await fieldsReport(admin.client, `?fieldId=${field.id}`, 'admin');
    expect((await hr.client.get('/api/hr/reports/fields/filters')).status).toBe(200);
    expect(await snapshot()).toEqual(before);
    for (const [client, path] of [
      [hr.client, '/api/hr/reports/fields'],
      [admin.client, '/api/admin/reports/fields'],
      [hr.client, '/api/hr/reports/fields/filters'],
      [admin.client, '/api/admin/reports/fields/filters'],
    ] as const) {
      expect((await client.post(path, {})).status).toBe(405);
      expect((await client.put(path, {})).status).toBe(405);
    }
  });

  it('is for HR and the Admin, each in their own area; employees, trainees and anonymous callers are refused', async () => {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const employee = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);

    for (const suffix of ['', '/filters']) {
      expect((await admin.client.get(`/api/admin/reports/fields${suffix}`)).status).toBe(200);
      expect((await hr.client.get(`/api/hr/reports/fields${suffix}`)).status).toBe(200);
      expect((await admin.client.get(`/api/hr/reports/fields${suffix}`)).status).toBe(403);
      expect((await hr.client.get(`/api/admin/reports/fields${suffix}`)).status).toBe(403);
      for (const client of [employee.client, trainee.client]) {
        for (const path of [`/api/hr/reports/fields${suffix}`, `/api/admin/reports/fields${suffix}`]) {
          expect((await client.get(path)).status, path).toBe(403);
        }
      }
      for (const path of [`/api/hr/reports/fields${suffix}`, `/api/admin/reports/fields${suffix}`]) {
        expect((await api.client().get(path)).status, path).toBe(401);
      }
    }
  });
});
