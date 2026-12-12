import { describe, expect, it } from 'vitest';
import { body, createTestApi, signInStaff, signInTrainee, type TestClient, withDb } from './helpers';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * The hiring pipeline (PDF §6 «خط التوظيف», R41 / D-43, owner decisions of 2026-12-08, AD-76): per trainee, the latest
 * training period decides (before any filter); a candidate needs that period's Submitted final evaluation with the hiring
 * recommendation Yes; ranked by the evaluation's exact mean, never exposed. HR only, every HR user alike (the narrow
 * AD-68 G4 exception of this report). The database is shared by the whole suite, so each test reads its own fields.
 */
const api = createTestApi();

interface Row {
  rank: number;
  trainee: { id: string; fullName: string | null };
  field: { id: string; name: string };
  mentor: { id: string; fullName: string };
  startDate: string;
  endDate: string;
  grade: string | null;
  recommendation: 'Yes';
}
interface Report {
  rows: Row[];
  options: { years: number[]; fields: { id: string; name: string }[]; mentors: { id: string; fullName: string }[] };
}
type Trainee = Awaited<ReturnType<typeof signInTrainee>>;

const owner = (work: (db: import('pg').Client) => Promise<unknown>) =>
  withDb(async (db) => {
    await db.query('BEGIN');
    await db.query("SELECT set_config('ims.actor_type', 'System', true)");
    await work(db);
    await db.query('COMMIT');
  });

const report = async (hr: TestClient, query = '') => {
  const response = await hr.get(`/api/hr/reports/hiring-pipeline${query}`);
  expect(response.status).toBe(200);
  return body<Report>(response);
};
const rowsOf = async (hr: TestClient, query: string) => (await report(hr, query)).rows;
const ids = (rows: Row[]) => rows.map((r) => r.trainee.id);

async function cast() {
  const admin = await signInStaff(api, 'Admin');
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const field = await newField(admin.client);
  return { admin, hr, mentor, field };
}

/**
 * A training period of a new application of `trainee`: one assignment per mentor (linked by executed transfers), the
 * first starting at `starts[0]` (the original one), the last ending at `end` with `status`.
 */
async function period(
  hr: TestClient,
  fieldId: string,
  trainee: Trainee,
  mentors: string[],
  starts: string[],
  end: string,
  status: string,
) {
  const applicationId = await submitApplication(trainee.client, fieldId);
  expect((await hr.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  const assignments: string[] = [];
  for (const [i, mentor] of mentors.entries()) {
    const last = i === mentors.length - 1;
    assignments.push(
      await seedAssignment(
        applicationId,
        mentor,
        starts[i]!,
        last ? end : starts[i + 1]!,
        last ? status : 'Transferred',
      ),
    );
  }
  for (let i = 0; i + 1 < assignments.length; i++) {
    await owner((db) =>
      db.query(
        `WITH d AS (
           INSERT INTO transfer_decisions (id, application_id, from_assignment_id, incoming_employee_id, effective_date,
                                           reason, decided_by_id, decided_at, status, resolved_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4, 'Synthetic transfer', $3, now(), 'Executed', now()) RETURNING id)
         INSERT INTO assignment_transfers (id, from_assignment_id, to_assignment_id, transferred_by_id, transferred_at,
                                           decision_id)
         SELECT gen_random_uuid(), $2, $5, $3, now(), d.id FROM d`,
        [applicationId, assignments[i], mentors[i + 1], starts[i + 1], assignments[i + 1]],
      ),
    );
  }
  return { applicationId, final: assignments.at(-1)! };
}

/** The final evaluation with these frozen scores (none: comment-only) and recommendation; Submitted unless `draft`. */
async function evaluate(
  p: { applicationId: string; final: string },
  submitter: string,
  scores: number[],
  recommendation: 'Yes' | 'Maybe' | 'No' = 'Yes',
  draft = false,
) {
  const id = crypto.randomUUID();
  await owner(async (db) => {
    await db.query(
      `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version,
                                created_at, updated_at)
       VALUES ($1, $2, $3, 'Draft', 'Private synthetic comment', $4, 1, now(), now())`,
      [id, p.applicationId, p.final, recommendation],
    );
    for (const [i, score] of scores.entries()) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO evaluation_criteria (id, name_ar, name_en, is_active) VALUES (gen_random_uuid(), 'معيار', $1, false)
         RETURNING id`,
        [`Hiring pipeline ${crypto.randomUUID()}`],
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
}

/** A correction by an evaluator (AD-72): the new recommendation, and new scores in criterion order when given. */
async function correct(
  evaluator: TestClient,
  applicationId: string,
  revision: number,
  recommendation: 'Yes' | 'Maybe' | 'No',
  scores?: number[],
) {
  const { rows } = await withDb((db) =>
    db.query<{ criterion_id: string; score: number }>(
      `SELECT s.criterion_id, s.score FROM evaluation_scores s JOIN evaluations e ON e.id = s.evaluation_id
        WHERE e.application_id = $1 ORDER BY s.frozen_sort_order`,
      [applicationId],
    ),
  );
  const response = await evaluator.post(`/api/evaluations/${applicationId}/corrections`, {
    revision,
    comment: 'Private synthetic comment',
    hiringRecommendation: recommendation,
    scores: Object.fromEntries(rows.map((r, i) => [r.criterion_id, scores?.[i] ?? r.score])),
    reason: 'Synthetic correction',
  });
  expect(response.status).toBe(200);
}

const named = (trainee: Trainee, name: string) =>
  owner((db) => db.query('UPDATE trainees SET full_name = $2 WHERE id = $1', [trainee.user.id, name]));

describe('hiring pipeline: the latest training period decides (R41, AD-76)', () => {
  it('uses each trainee’s latest period only, by end date, then original start, submission and id', async () => {
    const { hr, mentor, field } = await cast();
    const q = `?fieldId=${field.id}`;
    const m = [mentor.user.id];

    const single = await signInTrainee(api);
    await evaluate(await period(hr.client, field.id, single, m, ['2030-01-01'], '2030-03-31', 'Completed'), m[0]!, [5]);

    // Two periods: the later end decides (Good), the earlier one (Excellent) is not used.
    const twice = await signInTrainee(api);
    await evaluate(await period(hr.client, field.id, twice, m, ['2030-01-01'], '2030-03-31', 'Completed'), m[0]!, [5]);
    await evaluate(await period(hr.client, field.id, twice, m, ['2030-05-01'], '2030-07-31', 'Completed'), m[0]!, [3]);

    // An older Yes is never reused when the latest says No.
    const olderYes = await signInTrainee(api);
    await evaluate(
      await period(hr.client, field.id, olderYes, m, ['2030-01-01'], '2030-03-31', 'Completed'),
      m[0]!,
      [5],
    );
    await evaluate(
      await period(hr.client, field.id, olderYes, m, ['2030-05-01'], '2030-07-31', 'Completed'),
      m[0]!,
      [5],
      'No',
    );

    // Equal end dates: the later original start decides (No here, so excluded) …
    const byStart = await signInTrainee(api);
    await evaluate(
      await period(hr.client, field.id, byStart, m, ['2030-01-01'], '2030-06-30', 'Completed'),
      m[0]!,
      [5],
    );
    await evaluate(
      await period(hr.client, field.id, byStart, m, ['2030-03-01'], '2030-06-30', 'Completed'),
      m[0]!,
      [5],
      'No',
    );
    // … and the other way round (Yes, included).
    const byStartYes = await signInTrainee(api);
    await evaluate(
      await period(hr.client, field.id, byStartYes, m, ['2030-01-01'], '2030-06-30', 'Completed'),
      m[0]!,
      [5],
      'No',
    );
    await evaluate(
      await period(hr.client, field.id, byStartYes, m, ['2030-03-01'], '2030-06-30', 'Completed'),
      m[0]!,
      [2],
    );

    // Equal end and start: the later application submission decides.
    const bySubmission = await signInTrainee(api);
    const late = await period(hr.client, field.id, bySubmission, m, ['2030-01-01'], '2030-06-30', 'Completed');
    const early = await period(hr.client, field.id, bySubmission, m, ['2030-01-01'], '2030-06-30', 'Completed');
    await owner((db) =>
      db.query(
        "UPDATE training_applications SET submitted_at = CASE WHEN id = $1 THEN '2029-12-02Z'::timestamptz ELSE '2029-12-01Z'::timestamptz END WHERE id IN ($1, $2)",
        [late.applicationId, early.applicationId],
      ),
    );
    await evaluate(late, m[0]!, [4]);
    await evaluate(early, m[0]!, [4], 'No');

    // Everything equal: the highest application id decides (Pass), deterministically.
    const byId = await signInTrainee(api);
    const one = await period(hr.client, field.id, byId, m, ['2030-01-01'], '2030-06-30', 'Completed');
    const two = await period(hr.client, field.id, byId, m, ['2030-01-01'], '2030-06-30', 'Completed');
    await owner((db) =>
      db.query("UPDATE training_applications SET submitted_at = '2029-12-01Z' WHERE id IN ($1, $2)", [
        one.applicationId,
        two.applicationId,
      ]),
    );
    const [high, low] = one.applicationId > two.applicationId ? [one, two] : [two, one];
    await evaluate(high, m[0]!, [2]);
    await evaluate(low, m[0]!, [5]);

    // A later application without an assignment is no training period; nor is a rejected or pending one.
    const unassigned = await signInTrainee(api);
    await evaluate(
      await period(hr.client, field.id, unassigned, m, ['2030-01-01'], '2030-03-31', 'Completed'),
      m[0]!,
      [4],
    );
    const accepted = await submitApplication(unassigned.client, field.id);
    expect((await hr.client.post(`/api/hr/applications/${accepted}/accept`)).status).toBe(200);
    await submitApplication(unassigned.client, field.id);

    const rows = await rowsOf(hr.client, q);
    const grade = (t: Trainee) => rows.find((r) => r.trainee.id === t.user.id)?.grade;
    expect(grade(single)).toBe('Excellent');
    expect(grade(twice)).toBe('Good');
    expect(grade(olderYes)).toBeUndefined();
    expect(grade(byStart)).toBeUndefined();
    expect(grade(byStartYes)).toBe('Pass');
    expect(grade(bySubmission)).toBe('VeryGood');
    expect(grade(byId)).toBe('Pass');
    expect(grade(unassigned)).toBe('VeryGood');
    // Each trainee at most once.
    expect(new Set(ids(rows)).size).toBe(rows.length);
    expect(rows).toHaveLength(6);
    // The period shown is the latest one.
    expect(rows.find((r) => r.trainee.id === twice.user.id)).toMatchObject({
      startDate: '2030-05-01',
      endDate: '2030-07-31',
    });
  });

  it('excludes a trainee whose latest period is Withdrawn, Active, unevaluated, a Draft, Maybe or No', async () => {
    const { hr, mentor, field } = await cast();
    const m = [mentor.user.id];
    const withOlderYes = async (end: string, status: string) => {
      const trainee = await signInTrainee(api);
      await evaluate(
        await period(hr.client, field.id, trainee, m, ['2030-01-01'], '2030-03-31', 'Completed'),
        m[0]!,
        [5],
      );
      return { trainee, latest: await period(hr.client, field.id, trainee, m, ['2030-05-01'], end, status) };
    };
    const withdrawn = await withOlderYes('2030-06-30', 'Withdrawn'); // permanent: never evaluated (AD-66)
    const active = await withOlderYes('2031-12-31', 'Active'); // planned end, the latest
    const unevaluated = await withOlderYes('2030-07-31', 'Completed');
    const draft = await withOlderYes('2030-07-31', 'Completed');
    await evaluate(draft.latest, m[0]!, [5], 'Yes', true);
    const maybe = await withOlderYes('2030-07-31', 'Completed');
    await evaluate(maybe.latest, m[0]!, [5], 'Maybe');
    const no = await withOlderYes('2030-07-31', 'EndedEarly');
    await evaluate(no.latest, m[0]!, [5], 'No');
    const endedEarlyYes = await withOlderYes('2030-07-31', 'EndedEarly');
    await evaluate(endedEarlyYes.latest, m[0]!, [4]);

    const rows = await rowsOf(hr.client, `?fieldId=${field.id}`);
    expect(ids(rows)).toEqual([endedEarlyYes.trainee.user.id]);
    for (const excluded of [withdrawn, active, unevaluated, draft, maybe, no]) {
      expect(ids(rows)).not.toContain(excluded.trainee.user.id); // although an older period says Yes, Excellent
    }
    expect(rows[0]!.grade).toBe('VeryGood');
  });

  it('shows "no grade" for a comment-only Yes after every graded candidate; corrections apply at once', async () => {
    const { hr, mentor, field } = await cast();
    const m = [mentor.user.id];
    const q = `?fieldId=${field.id}`;
    const make = async (scores: number[], recommendation: 'Yes' | 'No' = 'Yes') => {
      const trainee = await signInTrainee(api);
      const p = await period(hr.client, field.id, trainee, m, ['2030-01-01'], '2030-03-31', 'Completed');
      await evaluate(p, m[0]!, scores, recommendation);
      return { trainee, p };
    };
    const commentOnly = await make([]);
    const low = await make([2]);
    const high = await make([4, 4]);
    const turnsYes = await make([5], 'No');
    const turnsNo = await make([5, 5]);

    expect(ids(await rowsOf(hr.client, q))).toEqual([
      turnsNo.trainee.user.id,
      high.trainee.user.id,
      low.trainee.user.id,
      commentOnly.trainee.user.id,
    ]);
    expect((await rowsOf(hr.client, q)).at(-1)).toMatchObject({ grade: null, recommendation: 'Yes' });

    await correct(mentor.client, turnsNo.p.applicationId, 1, 'No'); // Yes → No: removed
    await correct(mentor.client, turnsYes.p.applicationId, 1, 'Yes'); // No → Yes: added
    await correct(mentor.client, low.p.applicationId, 1, 'Yes', [5]); // 2 → 5: first
    const rows = await rowsOf(hr.client, q);
    // Both 5 now (an equal mean: their order is the name's, tested below); then 4, then the ungraded.
    expect(ids(rows).slice(0, 2).sort()).toEqual([low.trainee.user.id, turnsYes.trainee.user.id].sort());
    expect(ids(rows).slice(2)).toEqual([high.trainee.user.id, commentOnly.trainee.user.id]);
    expect(rows.map((r) => [r.rank, r.grade])).toEqual([
      [1, 'Excellent'],
      [2, 'Excellent'],
      [3, 'VeryGood'],
      [4, null],
    ]);
  });

  it('credits the final mentor of the transfer chain and the year the original assignment began', async () => {
    const { hr, field } = await cast();
    const [a, b, c] = [
      await signInStaff(api, 'Employee'),
      await signInStaff(api, 'Employee'),
      await signInStaff(api, 'Employee'),
    ];
    const solo = await signInTrainee(api);
    await evaluate(
      await period(hr.client, field.id, solo, [a.user.id], ['2030-02-01'], '2030-04-30', 'Completed'),
      a.user.id,
      [4],
    );
    const moved = await signInTrainee(api);
    await evaluate(
      await period(
        hr.client,
        field.id,
        moved,
        [a.user.id, b.user.id],
        ['2030-03-01', '2030-04-01'],
        '2030-05-31',
        'Completed',
      ),
      b.user.id,
      [4],
    );
    // A → B → C across a year boundary: original start 2029, final mentor C.
    const chain = await signInTrainee(api);
    await evaluate(
      await period(
        hr.client,
        field.id,
        chain,
        [a.user.id, b.user.id, c.user.id],
        ['2029-11-01', '2030-01-10', '2030-02-01'],
        '2030-04-30',
        'Completed',
      ),
      c.user.id,
      [4],
    );

    const rows = await rowsOf(hr.client, `?fieldId=${field.id}`);
    const row = (t: Trainee) => rows.find((r) => r.trainee.id === t.user.id)!;
    expect(row(solo).mentor.id).toBe(a.user.id);
    expect(row(moved).mentor.id).toBe(b.user.id);
    expect(row(chain)).toMatchObject({ mentor: { id: c.user.id }, startDate: '2029-11-01', endDate: '2030-04-30' });

    expect(ids(await rowsOf(hr.client, `?fieldId=${field.id}&year=2029`))).toEqual([chain.user.id]);
    expect(ids(await rowsOf(hr.client, `?fieldId=${field.id}&year=2030`)).sort()).toEqual(
      [solo.user.id, moved.user.id].sort(),
    );
    // Only the final mentor: an earlier mentor of the chain does not match.
    expect(ids(await rowsOf(hr.client, `?fieldId=${field.id}&employeeId=${c.user.id}`))).toEqual([chain.user.id]);
    expect(ids(await rowsOf(hr.client, `?fieldId=${field.id}&employeeId=${b.user.id}`))).toEqual([moved.user.id]);
    expect(ids(await rowsOf(hr.client, `?fieldId=${field.id}&employeeId=${a.user.id}`))).toEqual([solo.user.id]);
  });
});

describe('hiring pipeline: ranking (R41, AD-76)', () => {
  it('ranks by the exact unrounded mean, then name, then id; ungraded last by name; ranks follow the filters', async () => {
    const { hr, field } = await cast();
    const [m1, m2] = [await signInStaff(api, 'Employee'), await signInStaff(api, 'Employee')];
    const add = async (name: string, scores: number[], mentor = m1) => {
      const trainee = await signInTrainee(api);
      await evaluate(
        await period(hr.client, field.id, trainee, [mentor.user.id], ['2030-01-01'], '2030-03-31', 'Completed'),
        mentor.user.id,
        scores,
      );
      await named(trainee, name); // after the first application, which sets the name from the profile
      return trainee;
    };
    const a = await add('Zaid', [5, 5, 4]); // 14/3 ≈ 4.667, Excellent
    const b = await add('Yara', [5, 4]); // 9/2 = 4.5, Excellent (same grade, lower)
    const c = await add('Xena', [4, 4, 5]); // 13/3 ≈ 4.333, Very Good
    const d = await add('Wael', [5, 4, 4, 4], m2); // 17/4 = 4.25, Very Good
    const e = await add('Bassam', [4]); // 4, tie with Amal
    const f = await add('Amal', [5, 3], m2); // 8/2 = 4
    const g1 = await add('Same Name', [3]);
    const g2 = await add('Same Name', [3]);
    const n1 = await add('Nour', []);
    const n2 = await add('Hadi', [], m2);

    const rows = await rowsOf(hr.client, `?fieldId=${field.id}`);
    const [same1, same2] = [g1.user.id, g2.user.id].sort();
    expect(ids(rows)).toEqual([
      a.user.id,
      b.user.id,
      c.user.id,
      d.user.id,
      f.user.id,
      e.user.id,
      same1,
      same2,
      n2.user.id,
      n1.user.id,
    ]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(rows.map((r) => r.grade)).toEqual([
      'Excellent',
      'Excellent',
      'VeryGood',
      'VeryGood',
      'VeryGood',
      'VeryGood',
      'Good',
      'Good',
      null,
      null,
    ]);
    // Positions after the filter.
    const second = await rowsOf(hr.client, `?fieldId=${field.id}&employeeId=${m2.user.id}`);
    expect(second.map((r) => [r.rank, r.trainee.id])).toEqual([
      [1, d.user.id],
      [2, f.user.id],
      [3, n2.user.id],
    ]);
  });
});

describe('hiring pipeline: filters (R41, AD-76)', () => {
  it('filters the latest period by year, field and final mentor, never an older one; empty when nothing matches', async () => {
    const { admin, hr, field: web } = await cast();
    const qa = await newField(admin.client);
    const [m1, m2] = [await signInStaff(api, 'Employee'), await signInStaff(api, 'Employee')];
    // Latest: Web 2031 with m1; older: QA 2030 with m2, also Yes.
    const trainee = await signInTrainee(api);
    await evaluate(
      await period(hr.client, qa.id, trainee, [m2.user.id], ['2030-01-01'], '2030-03-31', 'Completed'),
      m2.user.id,
      [5],
    );
    await evaluate(
      await period(hr.client, web.id, trainee, [m1.user.id], ['2031-01-01'], '2031-03-31', 'Completed'),
      m1.user.id,
      [3],
    );
    const other = await signInTrainee(api);
    await evaluate(
      await period(hr.client, qa.id, other, [m2.user.id], ['2030-02-01'], '2030-04-30', 'Completed'),
      m2.user.id,
      [4],
    );

    const at = (query: string) => rowsOf(hr.client, query).then(ids);
    // No filter: all years, every field and mentor; the trainee once, with the latest period.
    const all = await report(hr.client);
    const mine = all.rows.filter((r) => [trainee.user.id, other.user.id].includes(r.trainee.id));
    expect(mine).toHaveLength(2);
    expect(mine.map((r) => [r.trainee.id, r.field.id, r.mentor.id, r.grade])).toEqual(
      expect.arrayContaining([
        [other.user.id, qa.id, m2.user.id, 'VeryGood'],
        [trainee.user.id, web.id, m1.user.id, 'Good'],
      ]),
    );
    expect(all.options.years).toEqual(expect.arrayContaining([2030, 2031]));
    expect(all.options.fields.map((f) => f.id)).toEqual(expect.arrayContaining([web.id, qa.id]));
    expect(all.options.mentors.map((x) => x.id)).toEqual(expect.arrayContaining([m1.user.id, m2.user.id]));

    // The older QA / 2030 / m2 period never brings the trainee back.
    expect(await at(`?fieldId=${qa.id}`)).toEqual([other.user.id]);
    expect(await at(`?fieldId=${qa.id}&year=2030`)).toEqual([other.user.id]);
    expect(await at(`?employeeId=${m2.user.id}`)).toEqual([other.user.id]);
    expect(await at(`?fieldId=${web.id}&year=2031&employeeId=${m1.user.id}`)).toEqual([trainee.user.id]);
    expect(await at(`?fieldId=${web.id}&year=2030`)).toEqual([]);
    expect(await at(`?fieldId=${qa.id}&employeeId=${m1.user.id}`)).toEqual([]);
  });

  it.each([
    ['year=26', 400],
    ['year=abcd', 400],
    ['fieldId=not-an-id', 400],
    ['employeeId=123', 400],
  ])('refuses an invalid filter (%s)', async (query, status) => {
    const hr = await signInStaff(api, 'HR');
    expect((await hr.client.get(`/api/hr/reports/hiring-pipeline?${query}`)).status).toBe(status);
  });
});

describe('hiring pipeline: access and privacy (R41, AD-76, AD-68 G4 exception)', () => {
  it('shows every HR user the same limited rows; nothing else of the evaluation; G4 unchanged elsewhere', async () => {
    const { admin, hr: responsible, mentor, field } = await cast();
    const otherHr = await signInStaff(api, 'HR');
    const trainee = await signInTrainee(api);
    const p = await period(
      responsible.client,
      field.id,
      trainee,
      [mentor.user.id],
      ['2030-01-01'],
      '2030-03-31',
      'Completed',
    );
    await evaluate(p, mentor.user.id, [5, 4]);

    const q = `?fieldId=${field.id}`;
    const mine = await rowsOf(responsible.client, q);
    const theirs = await rowsOf(otherHr.client, q);
    expect(theirs).toEqual(mine);
    expect(theirs).toEqual([
      {
        rank: 1,
        trainee: { id: trainee.user.id, fullName: expect.any(String) },
        field: { id: field.id, name: expect.any(String) },
        mentor: { id: mentor.user.id, fullName: expect.any(String) },
        startDate: '2030-01-01',
        endDate: '2030-03-31',
        grade: 'Excellent',
        recommendation: 'Yes',
      },
    ]);

    // No number of the evaluation, no comment, no evaluation id or status, anywhere in the response.
    const text = await (await otherHr.client.get(`/api/hr/reports/hiring-pipeline${q}`)).text();
    expect(text).not.toMatch(
      /"(sum|count|score|scores|mean|average|comment|status|evaluation|evaluationId|applicationId|correction)"/i,
    );
    expect(text).not.toContain('Private synthetic comment');
    expect(text).not.toMatch(/4\.5|\b9\b/);
    const keys = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.flatMap(keys)
        : value && typeof value === 'object'
          ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v)])
          : [];
    expect([...new Set(keys(JSON.parse(text)))].sort()).toEqual(
      [
        'endDate',
        'field',
        'fields',
        'fullName',
        'grade',
        'id',
        'mentor',
        'mentors',
        'name',
        'options',
        'rank',
        'recommendation',
        'rows',
        'startDate',
        'trainee',
        'years',
      ].sort(),
    );

    // The evaluation itself stays the evaluators' only (AD-68 G4): the other HR user cannot open it.
    expect((await responsible.client.get(`/api/evaluations/${p.applicationId}`)).status).toBe(200);
    expect((await otherHr.client.get(`/api/evaluations/${p.applicationId}`)).status).toBe(404);

    // HR only.
    expect((await admin.client.get('/api/hr/reports/hiring-pipeline')).status).toBe(403);
    expect((await mentor.client.get('/api/hr/reports/hiring-pipeline')).status).toBe(403);
    expect((await trainee.client.get('/api/hr/reports/hiring-pipeline')).status).toBe(403);
    expect((await api.client().get('/api/hr/reports/hiring-pipeline')).status).toBe(401);
    for (const path of ['/api/admin/reports/hiring-pipeline', '/api/employee/reports/hiring-pipeline']) {
      expect((await admin.client.get(path)).status).toBe(404);
      expect((await mentor.client.get(path)).status).toBe(404);
    }
  });
});
