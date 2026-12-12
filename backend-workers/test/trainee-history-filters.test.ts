import { describe, expect, it } from 'vitest';
import { body, createTestApi, signInStaff, signInTrainee, type TestClient, withDb } from './helpers';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Filters of the HR report «سجل المتدرب» (PDF §6 "every report is filtered by period and field"), on its trainings only:
 * a period keeps the assignments whose recorded dates overlap it (inclusive), a field those of applications in that
 * field. Every application and every contact note of the trainee is still returned. The Accepted-only eligibility
 * (owner decision 2026-11-02) is unchanged.
 */
const api = createTestApi();

interface History {
  totalTrainings: number;
  mentors: { id: string; fullName: string }[];
  trainee: { id: string };
  applications: {
    id: string;
    status: string;
    fieldId: string;
    fieldName: string;
    assignments: {
      id: string;
      employeeId: string;
      employeeName: string;
      startDate: string;
      endDate: string;
      status: string;
    }[];
    contactLogs: { id: string; summary: string }[];
  }[];
}

/**
 * One trainee with a long history: in field A an accepted application with two assignments (January, then March), in
 * field B an accepted application with one (February) and a rejected application without any; a contact note on each.
 */
async function history() {
  const admin = await signInStaff(api, 'Admin');
  const hr = await signInStaff(api, 'HR');
  const employee = await signInStaff(api, 'Employee');
  const fieldA = await newField(admin.client);
  const fieldB = await newField(admin.client);
  const trainee = await signInTrainee(api);

  const inA = await submitApplication(trainee.client, fieldA.id, 'History Trainee');
  const inB = await submitApplication(trainee.client, fieldB.id, 'History Trainee');
  const rejectedInB = await submitApplication(trainee.client, fieldB.id, 'History Trainee');
  expect((await hr.client.post(`/api/hr/applications/${inA}/accept`)).status).toBe(200);
  expect((await hr.client.post(`/api/hr/applications/${inB}/accept`)).status).toBe(200);
  expect((await hr.client.post(`/api/hr/applications/${rejectedInB}/reject`, { reason: 'Full' })).status).toBe(200);

  const january = await seedAssignment(inA, employee.user.id, '2031-01-01', '2031-01-31', 'Transferred');
  const march = await seedAssignment(inA, employee.user.id, '2031-03-01', '2031-03-31', 'Active');
  const february = await seedAssignment(inB, employee.user.id, '2031-02-10', '2031-02-20', 'Withdrawn');

  const notes: string[] = [];
  for (const [applicationId, summary] of [
    [inA, 'Note on A'],
    [inB, 'Note on B'],
    [rejectedInB, 'Note on the rejected one'],
  ] as const) {
    const added = await hr.client.post(`/api/hr/applications/${applicationId}/contact-logs`, {
      contactDate: '2030-12-15',
      method: 'Phone',
      summary,
    });
    expect(added.status).toBe(201);
    notes.push((await body<{ id: string }>(added)).id);
  }

  const read = async (query = '') => {
    const response = await hr.client.get(`/api/hr/trainees/${trainee.user.id}/history${query}`);
    expect(response.status, query).toBe(200);
    return body<History>(response);
  };
  return {
    admin,
    hr,
    employee,
    trainee,
    fieldA,
    fieldB,
    applications: { inA, inB, rejectedInB },
    assignments: { january, march, february },
    notes,
    read,
  };
}

const trainings = (h: History) => h.applications.flatMap((a) => a.assignments.map((s) => s.id));
const contactNotes = (h: History) => h.applications.flatMap((a) => a.contactLogs.map((l) => l.id)).sort();

describe('trainee history: filters on the trainings (PDF §6)', () => {
  it('filters the trainings by period and field, and never the applications or contact notes', async () => {
    const h = await history();
    const { january, march, february } = h.assignments;

    // No filter: everything, as before; each application says its field.
    const all = await h.read();
    expect(all.applications.map((a) => [a.id, a.status, a.fieldId])).toEqual([
      [h.applications.inA, 'Accepted', h.fieldA.id],
      [h.applications.inB, 'Accepted', h.fieldB.id],
      [h.applications.rejectedInB, 'Rejected', h.fieldB.id],
    ]);
    expect(trainings(all)).toEqual([january, march, february]);
    expect(contactNotes(all)).toEqual([...h.notes].sort());

    const cases: [string, string[]][] = [
      // Period: overlap with the recorded dates, both ends included.
      ['?from=2031-02-01&to=2031-02-28', [february]],
      ['?from=2031-01-31&to=2031-03-01', [january, march, february]], // ends on the start, starts on the end
      ['?from=2031-02-01&to=2031-02-09', []], // between January and the February assignment
      ['?from=2031-02-21&to=2031-02-28', []],
      ['?from=2031-03-31', [march]], // only a start: from that day on
      ['?to=2031-01-01', [january]], // only an end: up to that day
      ['?from=2031-02-20&to=2031-02-20', [february]], // one day
      // Field: the field of each training's application.
      [`?fieldId=${h.fieldA.id}`, [january, march]],
      [`?fieldId=${h.fieldB.id}`, [february]],
      // Both.
      [`?fieldId=${h.fieldA.id}&from=2031-02-01&to=2031-03-15`, [march]],
      [`?fieldId=${h.fieldB.id}&from=2031-03-01`, []],
      // Empty values mean "no filter".
      ['?from=&to=&fieldId=', [january, march, february]],
    ];
    for (const [query, expected] of cases) {
      const filtered = await h.read(query);
      expect(trainings(filtered), query).toEqual(expected);
      // The rest of the report is unchanged: every application, and every contact note.
      expect(
        filtered.applications.map((a) => a.id),
        query,
      ).toEqual(all.applications.map((a) => a.id));
      expect(contactNotes(filtered), query).toEqual(contactNotes(all));
      // The total is every training of the trainee, never the filtered number.
      expect(filtered.totalTrainings, query).toBe(3);
    }
  });

  it('gives the total number of trainings of the trainee: none, one, then more', async () => {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const employee = await signInStaff(api, 'Employee');
    const field = await newField(admin.client);
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(trainee.client, field.id);
    expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
    const total = async (query = '') =>
      (await body<History>(await hr.client.get(`/api/hr/trainees/${trainee.user.id}/history${query}`))).totalTrainings;

    expect(await total()).toBe(0);
    await seedAssignment(applicationId, employee.user.id, '2031-01-01', '2031-01-31', 'Transferred');
    expect(await total()).toBe(1);
    await seedAssignment(applicationId, employee.user.id, '2031-02-01', '2031-02-28', 'Active');
    expect(await total()).toBe(2);
    expect(await total('?from=2031-02-01')).toBe(2); // not the filtered number
  });

  it('refuses malformed filters', async () => {
    const h = await history();
    for (const query of [
      '?from=2031-02-30',
      '?to=31-01-2031',
      '?from=x',
      '?fieldId=nope',
      '?employeeId=nope',
      "?employeeId=' OR 1=1 --",
      `?employeeId=${h.employee.user.id}x`,
      '?from=2031-03-01&to=2031-02-01',
    ]) {
      const response = await h.hr.client.get(`/api/hr/trainees/${h.trainee.user.id}/history${query}`);
      expect(response.status, query).toBe(400);
    }
  });

  it('keeps the Accepted-only eligibility and HR-only access, with or without filters', async () => {
    const h = await history();
    const field = h.fieldA.id;

    // A trainee whose only application is not accepted stays out of the report, filters or not.
    const waiting = await signInTrainee(api);
    await submitApplication(waiting.client, field, 'Waiting Trainee');
    for (const query of ['', `?fieldId=${field}`, '?from=2031-01-01&to=2031-12-31']) {
      expect((await h.hr.client.get(`/api/hr/trainees/${waiting.user.id}/history${query}`)).status).toBe(404);
    }
    const listed = await body<{ id: string }[]>(await h.hr.client.get('/api/hr/trainees'));
    expect(listed.map((t) => t.id)).toContain(h.trainee.user.id);
    expect(listed.map((t) => t.id)).not.toContain(waiting.user.id);

    const path = `/api/hr/trainees/${h.trainee.user.id}/history?fieldId=${field}&from=2031-01-01&employeeId=${h.employee.user.id}`;
    for (const client of [h.admin.client, h.employee.client, h.trainee.client] as TestClient[]) {
      expect((await client.get(path)).status).toBe(403);
    }
    expect((await api.client().get(path)).status).toBe(401);
  });

  it('changes nothing when read', async () => {
    const h = await history();
    const ids = [...Object.values(h.applications), ...Object.values(h.assignments), ...h.notes];
    const snapshot = () =>
      withDb(async (db) => ({
        rows: (
          await db.query(
            `SELECT id::text, xmin::text FROM training_applications WHERE id = ANY($1)
             UNION ALL SELECT id::text, xmin::text FROM assignments WHERE id = ANY($1)
             UNION ALL SELECT id::text, xmin::text FROM contact_logs WHERE id = ANY($1) ORDER BY 1`,
            [ids],
          )
        ).rows,
        audit: (await db.query('SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = ANY($1)', [ids])).rows,
      }));
    const before = await snapshot();
    expect(before.rows).toHaveLength(ids.length);
    await h.read(`?fieldId=${h.fieldA.id}&from=2031-01-01&to=2031-02-15`);
    await h.read(`?employeeId=${h.employee.user.id}`);
    expect(await snapshot()).toEqual(before);
  });
});

/**
 * NEW-14 (owner 2026-12-12, A1/B1/C1): the employee filter keeps the assignment segments whose own mentor is that
 * employee (an original, intermediate or final mentor of a transfer chain alike, never the period's final mentor); it
 * never filters the applications or the contact notes (written by HR), and works inside one trainee's history only.
 */
describe('trainee history: the employee filter (NEW-14)', () => {
  const owner = (work: (db: import('pg').Client) => Promise<unknown>) =>
    withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await work(db);
      await db.query('COMMIT');
    });
  /** An executed transfer from one assignment to the next (AD-65), as the transfer feature records it. */
  const link = (applicationId: string, from: string, to: string, incoming: string, effective: string) =>
    owner((db) =>
      db.query(
        `WITH d AS (
           INSERT INTO transfer_decisions (id, application_id, from_assignment_id, incoming_employee_id, effective_date,
                                           reason, decided_by_id, decided_at, status, resolved_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Synthetic transfer', $3, now(), 'Executed', now()) RETURNING id)
         INSERT INTO assignment_transfers (id, from_assignment_id, to_assignment_id, transferred_by_id, transferred_at,
                                           decision_id)
         SELECT gen_random_uuid(), $2, $5, $3, now(), d.id FROM d`,
        [applicationId, from, incoming, effective, to],
      ),
    );

  /**
   * One trainee: in field A a period moved A → B → C (Completed) and a Withdrawn one with A; in field B one with B that
   * ended early and an accepted application never assigned; contact notes by two HR users.
   */
  async function chain() {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const otherHr = await signInStaff(api, 'HR');
    const [a, b, c] = [
      await signInStaff(api, 'Employee'),
      await signInStaff(api, 'Employee'),
      await signInStaff(api, 'Employee'),
    ];
    await owner(async (db) => {
      for (const [id, name] of [
        [a.user.id, 'Mentor A'],
        [b.user.id, 'Mentor B'],
        [c.user.id, 'Mentor C'],
      ]) {
        await db.query('UPDATE employees SET full_name = $2 WHERE id = $1', [id, name]);
      }
    });
    const fieldA = await newField(admin.client);
    const fieldB = await newField(admin.client);
    const trainee = await signInTrainee(api);
    const apps: string[] = [];
    for (const field of [fieldA, fieldB, fieldA, fieldB]) {
      const id = await submitApplication(trainee.client, field.id, 'Chain Trainee');
      expect((await hr.client.post(`/api/hr/applications/${id}/accept`)).status).toBe(200);
      apps.push(id);
    }
    const [moved, endedEarly, withdrawn, unassigned] = apps as [string, string, string, string];
    const segA = await seedAssignment(moved, a.user.id, '2031-01-01', '2031-01-31', 'Transferred');
    const segB = await seedAssignment(moved, b.user.id, '2031-02-01', '2031-02-28', 'Transferred');
    const segC = await seedAssignment(moved, c.user.id, '2031-03-01', '2031-03-31', 'Completed');
    await link(moved, segA, segB, b.user.id, '2031-02-01');
    await link(moved, segB, segC, c.user.id, '2031-03-01');
    const early = await seedAssignment(endedEarly, b.user.id, '2031-05-01', '2031-05-20', 'EndedEarly');
    const gone = await seedAssignment(withdrawn, a.user.id, '2031-07-01', '2031-07-10', 'Withdrawn');

    const notes: string[] = [];
    for (const [author, applicationId] of [
      [hr, moved],
      [otherHr, unassigned],
      [hr, endedEarly],
    ] as const) {
      const added = await author.client.post(`/api/hr/applications/${applicationId}/contact-logs`, {
        contactDate: '2030-12-20',
        method: 'Phone',
        summary: 'Synthetic note',
      });
      expect(added.status).toBe(201);
      notes.push((await body<{ id: string }>(added)).id);
    }
    const read = async (client: TestClient, query = '') => {
      const response = await client.get(`/api/hr/trainees/${trainee.user.id}/history${query}`);
      expect(response.status, query).toBe(200);
      return body<History>(response);
    };
    return {
      admin,
      hr,
      otherHr,
      a,
      b,
      c,
      fieldA,
      fieldB,
      trainee,
      apps,
      notes,
      read,
      segments: { segA, segB, segC, early, gone },
    };
  }

  it('keeps each assignment segment of the chosen mentor, never the period or its final mentor; notes stay complete', async () => {
    const h = await chain();
    const { segA, segB, segC, early, gone } = h.segments;
    const all = await h.read(h.hr.client);
    expect(trainings(all)).toEqual([segA, segB, segC, early, gone]);
    // Each segment names its own mentor, by id.
    expect(all.applications.flatMap((x) => x.assignments.map((s) => [s.id, s.employeeId, s.status]))).toEqual([
      [segA, h.a.user.id, 'Transferred'],
      [segB, h.b.user.id, 'Transferred'],
      [segC, h.c.user.id, 'Completed'],
      [early, h.b.user.id, 'EndedEarly'],
      [gone, h.a.user.id, 'Withdrawn'],
    ]);
    // The choices: every mentor of the trainee's history, once, by name.
    expect(all.mentors).toEqual([
      { id: h.a.user.id, fullName: 'Mentor A' },
      { id: h.b.user.id, fullName: 'Mentor B' },
      { id: h.c.user.id, fullName: 'Mentor C' },
    ]);
    expect(contactNotes(all)).toEqual([...h.notes].sort());

    const unknown = '01a2c000-0000-7000-8000-000000000999';
    const cases: [string, string[]][] = [
      [`?employeeId=${h.a.user.id}`, [segA, gone]], // the original mentor, and a Withdrawn period
      [`?employeeId=${h.b.user.id}`, [segB, early]], // the intermediate segment only, not C's
      [`?employeeId=${h.c.user.id}`, [segC]], // the final mentor: their own segment only
      [`?employeeId=${h.b.user.id}&fieldId=${h.fieldA.id}`, [segB]],
      [`?employeeId=${h.b.user.id}&from=2031-04-01`, [early]],
      [`?employeeId=${h.a.user.id}&fieldId=${h.fieldA.id}&from=2031-06-01&to=2031-12-31`, [gone]],
      [`?employeeId=${h.c.user.id}&fieldId=${h.fieldB.id}`, []],
      [`?employeeId=${unknown}`, []], // a valid id of nobody: nothing matches
      ['?employeeId=', [segA, segB, segC, early, gone]], // empty: no filter
    ];
    for (const [query, expected] of cases) {
      const filtered = await h.read(h.hr.client, query);
      expect(trainings(filtered), query).toEqual(expected);
      expect(
        filtered.applications.map((x) => x.id),
        query,
      ).toEqual(all.applications.map((x) => x.id));
      expect(contactNotes(filtered), query).toEqual(contactNotes(all)); // B1: never filtered
      expect(filtered.totalTrainings, query).toBe(5);
      expect(filtered.mentors, query).toEqual(all.mentors);
    }
    // The application never assigned is listed, with no training, whatever the filter.
    const withB = await h.read(h.hr.client, `?employeeId=${h.b.user.id}`);
    expect(withB.applications.find((x) => x.id === h.apps[3])!.assignments).toEqual([]);
    // Another HR user reads the same history (HR-wide report, unchanged).
    expect(await h.read(h.otherHr.client, `?employeeId=${h.b.user.id}`)).toEqual(withB);
  });

  it('one assignment: the matching employee keeps it, another gives none', async () => {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const [mentor, other] = [await signInStaff(api, 'Employee'), await signInStaff(api, 'Employee')];
    const field = await newField(admin.client);
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(trainee.client, field.id);
    expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
    const only = await seedAssignment(applicationId, mentor.user.id, '2031-01-01', '2031-03-31', 'Active');
    const read = async (employeeId: string) =>
      body<History>(await hr.client.get(`/api/hr/trainees/${trainee.user.id}/history?employeeId=${employeeId}`));
    expect(trainings(await read(mentor.user.id))).toEqual([only]);
    expect(trainings(await read(other.user.id))).toEqual([]);
    expect((await read(other.user.id)).totalTrainings).toBe(1);
  });

  it("leaves the trainee list (the report's first choice) unchanged (C1)", async () => {
    const h = await chain();
    const plain = await h.hr.client.get('/api/hr/trainees');
    const asked = await h.hr.client.get(`/api/hr/trainees?employeeId=${h.c.user.id}`);
    expect(await body(asked)).toEqual(await body(plain));
  });
});
