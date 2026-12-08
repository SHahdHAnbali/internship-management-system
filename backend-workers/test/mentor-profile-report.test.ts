import { describe, expect, it } from 'vitest';
import { body, createTestApi, setRole, signInStaff, signInTrainee, type TestClient, withDb } from './helpers';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * The mentor profile (PDF §6 «ملف المدرّب»), the part that is defined: per employee, the number of trainees they have had
 * (distinct) and of assignment records, over every stored status. HR sees every employee; an employee only themself.
 */
const api = createTestApi();

interface Mentor {
  employee: { id: string; fullName: string };
  trainees: number;
  assignments: number;
  /** The verbal grade (NEW-03) or null: never a number. */
  grade: string | null;
}
interface YearRow {
  year: number;
  trainees: number;
  assignments: number;
  grade: string | null;
}
interface Profile extends Mentor {
  years: YearRow[];
  options: { years: number[]; fields: { id: string; name: string }[] };
}

const allMentors = async (hr: TestClient) => {
  const response = await hr.get('/api/hr/reports/mentor-profile');
  expect(response.status).toBe(200);
  return (await body<{ rows: Mentor[] }>(response)).rows;
};
const ownProfile = async (employee: TestClient, query = '') => {
  const response = await employee.get(`/api/employee/reports/mentor-profile${query}`);
  expect(response.status).toBe(200);
  return body<Profile>(response);
};

async function cast() {
  const admin = await signInStaff(api, 'Admin');
  const hr = await signInStaff(api, 'HR');
  const field = await newField(admin.client);
  return { admin, hr, field };
}

/** An accepted application of a (new or given) trainee. */
async function accepted(hr: TestClient, fieldId: string, trainee?: Awaited<ReturnType<typeof signInTrainee>>) {
  const who = trainee ?? (await signInTrainee(api));
  const id = await submitApplication(who.client, fieldId);
  expect((await hr.post(`/api/hr/applications/${id}/accept`)).status).toBe(200);
  return { trainee: who, applicationId: id };
}

describe('mentor profile (PDF §6)', () => {
  it('counts each employee’s trainees and assignments, over every stored status', async () => {
    const { hr, field } = await cast();
    const none = await signInStaff(api, 'Employee');
    const one = await signInStaff(api, 'Employee');
    const many = await signInStaff(api, 'Employee');
    const receiving = await signInStaff(api, 'Employee');

    // One assignment.
    await seedAssignment(
      (await accepted(hr.client, field.id)).applicationId,
      one.user.id,
      '2031-01-01',
      '2031-03-31',
      'Active',
    );

    // Several, every status, and the same trainee twice (two applications, both with this employee).
    const lina = await signInTrainee(api);
    const linaFirst = await accepted(hr.client, field.id, lina);
    const linaAgain = await accepted(hr.client, field.id, lina);
    await seedAssignment(linaFirst.applicationId, many.user.id, '2030-01-01', '2030-03-31', 'Completed');
    await seedAssignment(linaAgain.applicationId, many.user.id, '2031-01-01', '2031-03-31', 'Active');
    await seedAssignment(
      (await accepted(hr.client, field.id)).applicationId,
      many.user.id,
      '2031-01-01',
      '2031-01-31',
      'EndedEarly',
    );
    await seedAssignment(
      (await accepted(hr.client, field.id)).applicationId,
      many.user.id,
      '2031-02-01',
      '2031-02-28',
      'Withdrawn',
    );

    // A trainee moved from `many` to `receiving`: one record each, the trainee counted for both.
    const moved = await accepted(hr.client, field.id);
    await seedAssignment(moved.applicationId, many.user.id, '2031-04-01', '2031-04-15', 'Transferred');
    await seedAssignment(moved.applicationId, receiving.user.id, '2031-04-16', '2031-06-30', 'Active');

    const statuses = await withDb((db) =>
      db.query<{ status: string }>('SELECT DISTINCT status FROM assignments WHERE employee_id = $1 ORDER BY status', [
        many.user.id,
      ]),
    );
    expect(statuses.rows.map((r) => r.status)).toEqual([
      'Active',
      'Completed',
      'EndedEarly',
      'Transferred',
      'Withdrawn',
    ]);

    const rows = await allMentors(hr.client);
    const row = (id: string) => rows.find((r) => r.employee.id === id);
    expect(row(none.user.id)).toEqual({
      employee: { id: none.user.id, fullName: expect.any(String) },
      trainees: 0,
      assignments: 0,
      grade: null,
    });
    expect(row(one.user.id)).toMatchObject({ trainees: 1, assignments: 1 });
    expect(row(many.user.id)).toMatchObject({ trainees: 4, assignments: 5 }); // Lina twice: one trainee, two records
    expect(row(receiving.user.id)).toMatchObject({ trainees: 1, assignments: 1 });
    // Exactly these fields: no e-mail or department; of the evaluations only the verbal grade.
    expect(Object.keys(row(many.user.id)!).sort()).toEqual(['assignments', 'employee', 'grade', 'trainees']);
    expect(Object.keys(row(many.user.id)!.employee).sort()).toEqual(['fullName', 'id']);

    // Each employee sees the same numbers for themself.
    expect(await ownProfile(none.client)).toMatchObject(row(none.user.id)!);
    expect(await ownProfile(one.client)).toMatchObject(row(one.user.id)!);
    expect(await ownProfile(many.client)).toMatchObject(row(many.user.id)!);
    expect(await ownProfile(receiving.client)).toMatchObject(row(receiving.user.id)!);
  });

  it('lists for HR the employees, and staff with another role only when they have assignments', async () => {
    const { admin, hr, field } = await cast();
    const mentor = await signInStaff(api, 'Employee');
    const formerMentor = await signInStaff(api, 'Employee');
    await seedAssignment(
      (await accepted(hr.client, field.id)).applicationId,
      formerMentor.user.id,
      '2030-01-01',
      '2030-01-31',
      'Completed',
    );
    await setRole(formerMentor.email, 'HR'); // given another role later: their record stays in the report

    const ids = (await allMentors(hr.client)).map((r) => r.employee.id);
    expect(ids).toContain(mentor.user.id);
    expect(ids).toContain(formerMentor.user.id);
    expect(ids).not.toContain(hr.user.id); // HR and Admin without assignments are not mentors
    expect(ids).not.toContain(admin.user.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('filters HR’s list by employee (PDF §6): one row, the same counts; unknown ids give none; bad ids are a 400', async () => {
    const { hr, field } = await cast();
    const chosen = await signInStaff(api, 'Employee');
    const other = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);
    for (const end of ['2031-01-31', '2031-03-31']) {
      // The same trainee twice with the chosen employee: 1 trainee, 2 assignments.
      await seedAssignment(
        (await accepted(hr.client, field.id, trainee)).applicationId,
        chosen.user.id,
        '2031-01-01',
        end,
        'Active',
      );
    }
    await seedAssignment(
      (await accepted(hr.client, field.id)).applicationId,
      other.user.id,
      '2031-01-01',
      '2031-01-31',
      'Active',
    );

    const everyone = await allMentors(hr.client);
    expect(everyone.map((r) => r.employee.id)).toEqual(expect.arrayContaining([chosen.user.id, other.user.id]));
    const filtered = async (query: string) => {
      const response = await hr.client.get(`/api/hr/reports/mentor-profile${query}`);
      return {
        status: response.status,
        rows: response.status === 200 ? (await body<{ rows: Mentor[] }>(response)).rows : null,
      };
    };

    // The chosen employee's row only, exactly as in the full list.
    const one = await filtered(`?employeeId=${chosen.user.id}`);
    expect(one).toEqual({ status: 200, rows: [everyone.find((r) => r.employee.id === chosen.user.id)] });
    expect(one.rows![0]).toMatchObject({ trainees: 1, assignments: 2 });
    // Upper-case GUIDs are the same id.
    expect((await filtered(`?employeeId=${chosen.user.id.toUpperCase()}`)).rows).toEqual(one.rows);
    // An empty value means every employee (other test files add employees meanwhile, so only this test's are compared).
    const unfiltered = await filtered('?employeeId=');
    expect(unfiltered.status).toBe(200);
    const mine = (rows: Mentor[]) => rows.filter((r) => [chosen.user.id, other.user.id].includes(r.employee.id));
    expect(mine(unfiltered.rows!)).toEqual(mine(everyone));
    expect(mine(unfiltered.rows!)).toHaveLength(2);
    // A valid id that is not in the list (unknown, or staff who are not mentors such as HR itself): no rows, no data.
    expect(await filtered(`?employeeId=${crypto.randomUUID()}`)).toEqual({ status: 200, rows: [] });
    expect(await filtered(`?employeeId=${hr.user.id}`)).toEqual({ status: 200, rows: [] });
    // Not a GUID: 400, as the monthly report.
    for (const bad of ['not-a-guid', '123', `${chosen.user.id}x`]) {
      expect((await filtered(`?employeeId=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
    }
    // Still HR only: an employee cannot use it to read another employee's row.
    expect((await chosen.client.get(`/api/hr/reports/mentor-profile?employeeId=${other.user.id}`)).status).toBe(403);
  });

  it('shows an employee only themself, whatever the request says', async () => {
    const { hr, field } = await cast();
    const me = await signInStaff(api, 'Employee');
    const other = await signInStaff(api, 'Employee');
    await seedAssignment(
      (await accepted(hr.client, field.id)).applicationId,
      other.user.id,
      '2031-01-01',
      '2031-01-31',
      'Active',
    );

    for (const query of ['', `?employeeId=${other.user.id}`, `?id=${other.user.id}`]) {
      const own = await ownProfile(me.client, query);
      expect(own).toEqual({
        employee: { id: me.user.id, fullName: expect.any(String) },
        trainees: 0,
        assignments: 0,
        grade: null,
        years: [],
        options: { years: [], fields: [] },
      });
    }
    // No route takes another employee's id, and the HR list is not theirs.
    expect((await me.client.get(`/api/employee/reports/mentor-profile/${other.user.id}`)).status).toBe(404);
    expect((await me.client.get('/api/hr/reports/mentor-profile')).status).toBe(403);
  });

  it('is for HR and employees only: Admin and trainees are refused, anonymous callers too', async () => {
    const { admin, hr } = await cast();
    const employee = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);

    expect((await hr.client.get('/api/employee/reports/mentor-profile')).status).toBe(403); // HR has the full list
    for (const client of [admin.client, trainee.client]) {
      for (const path of ['/api/hr/reports/mentor-profile', '/api/employee/reports/mentor-profile']) {
        expect((await client.get(path)).status, path).toBe(403);
      }
    }
    // No Admin route (NEW-02).
    expect((await admin.client.get('/api/admin/reports/mentor-profile')).status).toBe(404);
    for (const path of [
      '/api/hr/reports/mentor-profile',
      '/api/employee/reports/mentor-profile',
      '/api/admin/reports/mentor-profile',
    ]) {
      expect((await api.client().get(path)).status, path).toBe(401);
    }
    expect((await employee.client.get('/api/employee/reports/mentor-profile')).status).toBe(200);
  });

  it('changes nothing when read', async () => {
    const { hr, field } = await cast();
    const employee = await signInStaff(api, 'Employee');
    const { applicationId } = await accepted(hr.client, field.id);
    const assignmentId = await seedAssignment(applicationId, employee.user.id, '2031-01-01', '2031-01-31', 'Active');
    const ids = [employee.user.id, applicationId, assignmentId];
    const snapshot = () =>
      withDb(async (db) => ({
        rows: (
          await db.query(
            `SELECT id::text, xmin::text FROM employees WHERE id = ANY($1)
             UNION ALL SELECT id::text, xmin::text FROM training_applications WHERE id = ANY($1)
             UNION ALL SELECT id::text, xmin::text FROM assignments WHERE id = ANY($1) ORDER BY 1`,
            [ids],
          )
        ).rows,
        audit: (await db.query('SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = ANY($1)', [ids])).rows,
      }));

    const before = await snapshot();
    expect(before.rows).toHaveLength(3);
    await allMentors(hr.client);
    await ownProfile(employee.client);
    expect(await snapshot()).toEqual(before);
    for (const [client, path] of [
      [hr.client, '/api/hr/reports/mentor-profile'],
      [employee.client, '/api/employee/reports/mentor-profile'],
    ] as const) {
      expect((await client.post(path, {})).status).toBe(405);
    }
  });
});

/** NEW-03 (average as a verbal grade) and NEW-13 (years, year and field filters), owner decisions of 2026-12-08. */
describe('mentor profile: average grade and years (NEW-03, NEW-13)', () => {
  const GRADES = ['Excellent', 'VeryGood', 'Good', 'Pass', 'Poor'];

  /** As the database owner, inside one transaction recorded as the System. */
  const owner = (work: (db: import('pg').Client) => Promise<unknown>) =>
    withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await work(db);
      await db.query('COMMIT');
    });

  /**
   * A training period of a new application: one assignment per mentor, linked by executed transfers; `starts` are their
   * start dates (the first is the original one). Every assignment but the last is Transferred.
   */
  async function period(
    hr: TestClient,
    fieldId: string,
    mentors: string[],
    starts: string[],
    finalStatus: string,
    trainee?: Awaited<ReturnType<typeof signInTrainee>>,
  ) {
    const { applicationId, trainee: who } = await accepted(hr, fieldId, trainee);
    const ids: string[] = [];
    for (const [i, mentor] of mentors.entries()) {
      const last = i === mentors.length - 1;
      ids.push(
        await seedAssignment(applicationId, mentor, starts[i]!, '2031-12-31', last ? finalStatus : 'Transferred'),
      );
    }
    for (let i = 0; i + 1 < ids.length; i++) {
      await owner((db) =>
        db.query(
          `WITH d AS (
             INSERT INTO transfer_decisions (id, application_id, from_assignment_id, incoming_employee_id, effective_date,
                                             reason, decided_by_id, decided_at, status, resolved_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Synthetic transfer', $3, now(), 'Executed', now())
             RETURNING id)
           INSERT INTO assignment_transfers (id, from_assignment_id, to_assignment_id, transferred_by_id, transferred_at,
                                             decision_id)
           SELECT gen_random_uuid(), $2, $5, $3, now(), d.id FROM d`,
          [applicationId, ids[i], mentors[i + 1], starts[i + 1], ids[i + 1]],
        ),
      );
    }
    return { applicationId, trainee: who, final: ids.at(-1)! };
  }

  /** A final evaluation with these frozen scores (none: comment-only), Submitted unless `draft`. */
  async function evaluate(
    p: { applicationId: string; final: string },
    submitter: string,
    scores: number[],
    draft = false,
  ) {
    const id = crypto.randomUUID();
    await owner(async (db) => {
      await db.query(
        `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version,
                                  created_at, updated_at)
         VALUES ($1, $2, $3, 'Draft', 'Synthetic comment', 'Yes', 1, now(), now())`,
        [id, p.applicationId, p.final],
      );
      for (const [i, score] of scores.entries()) {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO evaluation_criteria (id, name_ar, name_en, is_active) VALUES (gen_random_uuid(), 'معيار', $1, false)
           RETURNING id`,
          [`Mentor profile ${crypto.randomUUID()}`],
        );
        await db.query(
          `INSERT INTO evaluation_scores (id, evaluation_id, criterion_id, score, frozen_name_ar, frozen_name_en,
                                          frozen_sort_order)
           VALUES (gen_random_uuid(), $1, $2, $3, 'اسم', 'Name', $4)`,
          [id, rows[0]!.id, score, i + 1],
        );
      }
      if (!draft) {
        await db.query(
          "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
          [id, submitter],
        );
      }
    });
    return id;
  }

  const profileFor = async (hr: TestClient, employeeId: string, query = '') => {
    const response = await hr.get(`/api/hr/reports/mentor-profile?employeeId=${employeeId}${query}`);
    expect(response.status, query).toBe(200);
    const data = await body<{ rows: Mentor[]; profile: Profile }>(response);
    return data.profile;
  };
  const summary = (p: Profile) => ({ trainees: p.trainees, assignments: p.assignments, grade: p.grade });
  const years = (p: Profile) => p.years.map((y) => [y.year, y.trainees, y.assignments, y.grade]);

  it('grades each final mentor from their Submitted evaluations, equally weighted, after transfers; others keep counts', async () => {
    const { hr, field } = await cast();
    const [a, b, c] = [
      await signInStaff(api, 'Employee'),
      await signInStaff(api, 'Employee'),
      await signInStaff(api, 'Employee'),
    ];
    // A → B → C, three criteria all 5 (mean 5); C alone, one criterion 3 (mean 3). Same dates: only links decide.
    const chain = await period(
      hr.client,
      field.id,
      [a.user.id, b.user.id, c.user.id],
      ['2030-03-01', '2030-03-01', '2030-03-01'],
      'Completed',
    );
    await evaluate(chain, c.user.id, [5, 5, 5]);
    const alone = await period(hr.client, field.id, [c.user.id], ['2030-05-01'], 'EndedEarly');
    await evaluate(alone, c.user.id, [3]);
    // Not counted in the grade, but in the counts: a draft, a comment-only evaluation, no evaluation.
    await evaluate(await period(hr.client, field.id, [c.user.id], ['2030-06-01'], 'Completed'), c.user.id, [1], true);
    await evaluate(await period(hr.client, field.id, [c.user.id], ['2030-07-01'], 'Completed'), c.user.id, []);
    await period(hr.client, field.id, [c.user.id], ['2030-08-01'], 'Active');

    // (5 + 3) / 2 = 4: Very Good (pooled, (5+5+5+3)/4 = 4.5 would be Excellent).
    expect(summary(await profileFor(hr.client, c.user.id, '&year=2030'))).toEqual({
      trainees: 5,
      assignments: 5,
      grade: 'VeryGood',
    });
    // The earlier mentors keep the training in their counts, without its grade.
    expect(summary(await profileFor(hr.client, a.user.id, '&year=2030'))).toEqual({
      trainees: 1,
      assignments: 1,
      grade: null,
    });
    expect(summary(await profileFor(hr.client, b.user.id, '&year=2030'))).toEqual({
      trainees: 1,
      assignments: 1,
      grade: null,
    });
    // The HR list shows the same grade in C's row.
    const list = await body<{ rows: Mentor[] }>(await hr.client.get('/api/hr/reports/mentor-profile?year=2030'));
    expect(list.rows.find((r) => r.employee.id === c.user.id)).toMatchObject({ grade: 'VeryGood', trainees: 5 });
    expect(list.rows.find((r) => r.employee.id === a.user.id)).toMatchObject({ grade: null, trainees: 1 });
  });

  it('only counts evaluations the HR viewer may see (AD-68 G4): two HR users can see different grades', async () => {
    const field = await newField((await signInStaff(api, 'Admin')).client);
    const responsible = await signInStaff(api, 'HR');
    const other = await signInStaff(api, 'HR');
    const mentor = await signInStaff(api, 'Employee');
    const mine = await period(responsible.client, field.id, [mentor.user.id], ['2029-02-01'], 'Completed');
    await evaluate(mine, mentor.user.id, [5]);
    const theirs = await period(other.client, field.id, [mentor.user.id], ['2029-03-01'], 'Completed');
    await evaluate(theirs, mentor.user.id, [2]);

    // Each HR user is the responsible HR of one application only.
    expect(summary(await profileFor(responsible.client, mentor.user.id, '&year=2029'))).toEqual({
      trainees: 2,
      assignments: 2,
      grade: 'Excellent',
    });
    expect(summary(await profileFor(other.client, mentor.user.id, '&year=2029'))).toEqual({
      trainees: 2,
      assignments: 2,
      grade: 'Pass',
    });
    // An HR user responsible for neither sees the counts and no grade.
    const third = await signInStaff(api, 'HR');
    const seen = await profileFor(third.client, mentor.user.id, '&year=2029');
    expect(summary(seen)).toEqual({ trainees: 2, assignments: 2, grade: null });
    expect(years(seen)).toEqual([[2029, 2, 2, null]]);
    // The mentor sees both (they are the final mentor of both): (5 + 2) / 2 = 3.5, Good.
    expect((await ownProfile(mentor.client, '?year=2029')).grade).toBe('Good');
    // Nothing about the evaluations themselves is in any response.
    for (const client of [responsible.client, third.client]) {
      const text = await (
        await client.get(`/api/hr/reports/mentor-profile?employeeId=${mentor.user.id}&year=2029`)
      ).text();
      expect(text).not.toMatch(/"(sum|count|score|scores|mean|average|evaluationId|evaluations)"/);
      expect(text).not.toContain(mine.applicationId);
    }
  });

  it('dates a period by its original assignment (via the links), whatever the transfer, end or evaluation dates', async () => {
    const { hr, field } = await cast();
    const [a, b] = [await signInStaff(api, 'Employee'), await signInStaff(api, 'Employee')];
    // Starts in November 2025 with A, moves to B in January 2026, evaluated by B (now).
    const p = await period(hr.client, field.id, [a.user.id, b.user.id], ['2025-11-10', '2026-01-15'], 'Completed');
    await evaluate(p, b.user.id, [4]);
    // The replacement's start date is earlier than the original's: still the original (linked) one decides.
    const odd = await period(hr.client, field.id, [a.user.id, b.user.id], ['2027-03-01', '2026-12-01'], 'Completed');
    await evaluate(odd, b.user.id, [2]);

    const bAll = await profileFor(hr.client, b.user.id, '');
    expect(years(bAll)).toEqual([
      [2027, 1, 1, 'Pass'],
      [2025, 1, 1, 'VeryGood'],
    ]);
    expect(years(await profileFor(hr.client, a.user.id, ''))).toEqual([
      [2027, 1, 1, null],
      [2025, 1, 1, null],
    ]);
    expect(summary(await profileFor(hr.client, b.user.id, '&year=2026'))).toEqual({
      trainees: 0,
      assignments: 0,
      grade: null,
    });
    expect(bAll.options.years).toEqual([2027, 2025]); // newest first, only years with training
  });

  it('counts a trainee once per year and once over all years; assignments and evaluations each count', async () => {
    const { hr, field } = await cast();
    const mentor = await signInStaff(api, 'Employee');
    const lina = await signInTrainee(api);
    // Two periods with the same mentor in 2026, one in 2024.
    await evaluate(
      await period(hr.client, field.id, [mentor.user.id], ['2026-02-01'], 'Completed', lina),
      mentor.user.id,
      [5],
    );
    await evaluate(
      await period(hr.client, field.id, [mentor.user.id], ['2026-06-01'], 'Completed', lina),
      mentor.user.id,
      [4],
    );
    await evaluate(
      await period(hr.client, field.id, [mentor.user.id], ['2024-03-01'], 'Completed', lina),
      mentor.user.id,
      [2],
    );

    const all = await profileFor(hr.client, mentor.user.id, '');
    expect(years(all)).toEqual([
      [2026, 1, 2, 'Excellent'], // (5 + 4) / 2 = 4.5: both of Lina's evaluations count
      [2024, 1, 1, 'Pass'],
    ]);
    // All years: Lina once (not 1 + 1), three assignments, (5 + 4 + 2) / 3 ≈ 3.67 → Good (from the evaluations, not
    // from the yearly grades).
    expect(summary(all)).toEqual({ trainees: 1, assignments: 3, grade: 'Good' });
    // One year: that year's figures and only that year's row.
    const y2026 = await profileFor(hr.client, mentor.user.id, '&year=2026');
    expect(summary(y2026)).toEqual({ trainees: 1, assignments: 2, grade: 'Excellent' });
    expect(years(y2026)).toEqual([[2026, 1, 2, 'Excellent']]);
  });

  it('filters by field and year together; the choices are the mentor’s own fields and years', async () => {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const web = await newField(admin.client);
    const qa = await newField(admin.client);
    const unrelated = await newField(admin.client);
    const mentor = await signInStaff(api, 'Employee');
    const other = await signInStaff(api, 'Employee');
    await evaluate(await period(hr.client, web.id, [mentor.user.id], ['2028-01-10'], 'Completed'), mentor.user.id, [5]);
    await evaluate(await period(hr.client, qa.id, [mentor.user.id], ['2028-02-10'], 'Completed'), mentor.user.id, [3]);
    await evaluate(await period(hr.client, qa.id, [mentor.user.id], ['2027-02-10'], 'Completed'), mentor.user.id, [1]);
    await period(hr.client, unrelated.id, [other.user.id], ['2028-01-01'], 'Active');

    expect(summary(await profileFor(hr.client, mentor.user.id, `&fieldId=${qa.id}`))).toEqual({
      trainees: 2,
      assignments: 2,
      grade: 'Pass', // (3 + 1) / 2 = 2
    });
    expect(summary(await profileFor(hr.client, mentor.user.id, `&fieldId=${qa.id}&year=2028`))).toEqual({
      trainees: 1,
      assignments: 1,
      grade: 'Good',
    });
    expect(summary(await profileFor(hr.client, mentor.user.id, `&fieldId=${unrelated.id}`))).toEqual({
      trainees: 0,
      assignments: 0,
      grade: null,
    });
    // The choices ignore the filters: every year and field of this mentor, never another field.
    const p = await profileFor(hr.client, mentor.user.id, `&fieldId=${qa.id}&year=2027`);
    expect(p.options.years).toEqual([2028, 2027]);
    expect(p.options.fields.map((f) => f.id).sort()).toEqual([web.id, qa.id].sort());
    expect(p.options.fields.map((f) => f.id)).not.toContain(unrelated.id);
  });

  it('uses the current (corrected) scores', async () => {
    const { hr, field } = await cast();
    const mentor = await signInStaff(api, 'Employee');
    const p = await period(hr.client, field.id, [mentor.user.id], ['2023-04-01'], 'Completed');
    await evaluate(p, mentor.user.id, [3]);
    expect((await profileFor(hr.client, mentor.user.id, '&year=2023')).grade).toBe('Good');

    const criterion = await withDb((db) =>
      db.query<{ criterion_id: string }>(
        'SELECT s.criterion_id FROM evaluation_scores s JOIN evaluations e ON e.id = s.evaluation_id WHERE e.application_id = $1',
        [p.applicationId],
      ),
    );
    const corrected = await mentor.client.post(`/api/evaluations/${p.applicationId}/corrections`, {
      revision: 1,
      comment: 'Synthetic comment',
      hiringRecommendation: 'Yes',
      scores: { [criterion.rows[0]!.criterion_id]: 5 },
      reason: 'Synthetic correction',
    });
    expect(corrected.status).toBe(200);
    expect((await profileFor(hr.client, mentor.user.id, '&year=2023')).grade).toBe('Excellent');
  });

  it('gives an employee their own profile with grades and years, whatever the request says', async () => {
    const { hr, field } = await cast();
    const me = await signInStaff(api, 'Employee');
    const other = await signInStaff(api, 'Employee');
    await evaluate(await period(hr.client, field.id, [me.user.id], ['2022-05-01'], 'Completed'), me.user.id, [4]);
    await evaluate(await period(hr.client, field.id, [other.user.id], ['2022-05-01'], 'Completed'), other.user.id, [1]);

    for (const query of ['?year=2022', `?year=2022&employeeId=${other.user.id}`]) {
      const own = await ownProfile(me.client, query);
      expect(own.employee.id).toBe(me.user.id);
      expect(summary(own)).toEqual({ trainees: 1, assignments: 1, grade: 'VeryGood' });
      expect(years(own)).toEqual([[2022, 1, 1, 'VeryGood']]);
      expect(own.options.fields.map((f) => f.id)).toEqual([field.id]);
    }
    // Every grade anywhere is one of the five words (or none).
    const own = await ownProfile(me.client);
    for (const g of [own.grade, ...own.years.map((y) => y.grade)]) {
      expect(g === null || GRADES.includes(g)).toBe(true);
    }
  });

  it('refuses malformed year and field filters; empty means all', async () => {
    const hr = await signInStaff(api, 'HR');
    const me = await signInStaff(api, 'Employee');
    for (const query of ['year=25', 'year=2026x', 'year=all', 'year=0999', 'fieldId=x']) {
      expect((await hr.client.get(`/api/hr/reports/mentor-profile?${query}`)).status, query).toBe(400);
      expect((await me.client.get(`/api/employee/reports/mentor-profile?${query}`)).status, query).toBe(400);
    }
    expect((await hr.client.get('/api/hr/reports/mentor-profile?year=&fieldId=')).status).toBe(200);
  });
});
