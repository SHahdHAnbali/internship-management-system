import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../src/db';
import {
  certificateEligibility,
  certificateReadiness,
  type CertificateFacts,
  type EligibilityFacts,
} from '../src/domain/certificateEligibility';
import { calendarDate } from '../src/domain/training';
import { assessCertificate } from '../src/features/certificates/eligibility';
import { createTestApi, signInStaff, signInTrainee, withDb } from './helpers';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2A: certificate eligibility (AD-75 C1–C3) and data readiness (C6, C7), separately. Pure rules first,
 * then the database reader on real trainings, read through the Worker's least-privilege role (`ims_app`), which also
 * proves it has the read rights it needs. Nothing is issued and the reader writes nothing.
 */
const api = createTestApi();

const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

describe('certificate eligibility (rules)', () => {
  const eligible: EligibilityFacts = {
    applicationStatus: 'Accepted',
    finalAssignmentStatus: 'Completed',
    evaluationStatus: 'Submitted',
    frozenScores: { sum: 9, count: 2 }, // mean 4.5: Excellent
  };

  it('is eligible for Completed and EndedEarly with a submitted evaluation graded Good or better', () => {
    for (const ending of ['Completed', 'EndedEarly']) {
      for (const [scores, grade] of [
        [{ sum: 9, count: 2 }, 'Excellent'],
        [{ sum: 8, count: 2 }, 'VeryGood'],
        [{ sum: 6, count: 2 }, 'Good'],
      ] as const) {
        expect(certificateEligibility({ ...eligible, finalAssignmentStatus: ending, frozenScores: scores })).toEqual({
          eligible: true,
          reasons: [],
          grade,
          commentOnly: false,
        });
      }
    }
  });

  it('uses the exact unrounded grade boundaries: never a rounded mean', () => {
    // 2.99 would round to 3.0 (Good), but the unrounded mean of 299/100 is Pass.
    expect(certificateEligibility({ ...eligible, frozenScores: { sum: 299, count: 100 } })).toMatchObject({
      eligible: false,
      grade: 'Pass',
      reasons: ['grade.not_eligible'],
    });
    expect(certificateEligibility({ ...eligible, frozenScores: { sum: 300, count: 100 } }).grade).toBe('Good');
  });

  it('refuses Pass and Poor grades', () => {
    for (const [scores, grade] of [
      [{ sum: 4, count: 2 }, 'Pass'],
      [{ sum: 2, count: 2 }, 'Poor'],
    ] as const) {
      expect(certificateEligibility({ ...eligible, frozenScores: scores })).toEqual({
        eligible: false,
        reasons: ['grade.not_eligible'],
        grade,
        commentOnly: false,
      });
    }
  });

  it('keeps a submitted comment-only evaluation (no active criterion, no grade) eligible', () => {
    expect(certificateEligibility({ ...eligible, frozenScores: { sum: 0, count: 0 } })).toEqual({
      eligible: true,
      reasons: [],
      grade: null,
      commentOnly: true,
    });
  });

  it('refuses Withdrawn, Transferred, Active and unassigned trainings', () => {
    for (const [ending, reason] of [
      ['Withdrawn', 'training.not_completed'],
      ['Transferred', 'training.not_completed'],
      ['Active', 'training.not_ended'],
      [null, 'training.not_assigned'],
    ] as const) {
      expect(certificateEligibility({ ...eligible, finalAssignmentStatus: ending }).reasons).toEqual([reason]);
    }
  });

  it('refuses a missing or draft-only evaluation, and a training that is not an accepted application', () => {
    expect(certificateEligibility({ ...eligible, evaluationStatus: null })).toEqual({
      eligible: false,
      reasons: ['evaluation.missing'],
      grade: null,
      commentOnly: false,
    });
    // A draft's scores are never graded.
    expect(certificateEligibility({ ...eligible, evaluationStatus: 'Draft' })).toEqual({
      eligible: false,
      reasons: ['evaluation.not_submitted'],
      grade: null,
      commentOnly: false,
    });
    expect(certificateEligibility({ ...eligible, applicationStatus: 'Rejected' }).reasons).toEqual([
      'training.not_accepted',
    ]);
  });

  it('lists every reason that applies', () => {
    expect(
      certificateEligibility({
        applicationStatus: 'Accepted',
        finalAssignmentStatus: 'Withdrawn',
        evaluationStatus: null,
        frozenScores: { sum: 0, count: 0 },
      }).reasons,
    ).toEqual(['training.not_completed', 'evaluation.missing']);
  });
});

describe('certificate readiness (rules)', () => {
  const complete: CertificateFacts = {
    traineeName: 'سارة (تجريبي)',
    university: 'Synthetic University',
    field: 'Web',
    startDate: '2026-07-01',
    endDate: '2026-08-31',
    agreedHours: 240,
    finalMentorName: 'Synthetic Mentor',
    mentorComment: 'Clear commitment.\n\nGood work.',
  };
  const graded = certificateEligibility({
    applicationStatus: 'Accepted',
    finalAssignmentStatus: 'Completed',
    evaluationStatus: 'Submitted',
    frozenScores: { sum: 5, count: 1 },
  });
  const commentOnly = certificateEligibility({
    applicationStatus: 'Accepted',
    finalAssignmentStatus: 'EndedEarly',
    evaluationStatus: 'Submitted',
    frozenScores: { sum: 0, count: 0 },
  });

  it('is ready when every mandatory item is available; a comment-only certificate needs no grade', () => {
    expect(certificateReadiness(complete, graded)).toEqual({ ready: true, missing: [] });
    expect(certificateReadiness(complete, commentOnly)).toEqual({ ready: true, missing: [] });
  });

  it('names every missing item and fills in nothing (blank text counts as missing)', () => {
    const missing = certificateReadiness(
      {
        traineeName: '  ',
        university: null,
        field: '',
        startDate: null,
        endDate: null,
        agreedHours: 0,
        finalMentorName: null,
        mentorComment: '\n \t',
      },
      certificateEligibility({
        applicationStatus: 'Accepted',
        finalAssignmentStatus: 'Completed',
        evaluationStatus: 'Draft',
        frozenScores: { sum: 0, count: 0 },
      }),
    );
    expect(missing).toEqual({
      ready: false,
      missing: [
        'traineeName',
        'university',
        'field',
        'startDate',
        'endDate',
        'agreedHours',
        'finalMentorName',
        'grade',
        'mentorComment',
      ],
    });
  });

  it('separates eligibility from readiness: an eligible training can have incomplete data', () => {
    expect(graded.eligible).toBe(true);
    expect(certificateReadiness({ ...complete, university: null }, graded)).toEqual({
      ready: false,
      missing: ['university'],
    });
  });
});

describe('certificate assessment (database)', () => {
  /** The Worker's least-privilege connection (`ims_app`). */
  const asWorker = <T>(work: (q: Queryable) => Promise<T>) =>
    withDb((client) => work(client as unknown as Queryable), (env as unknown as { DATABASE_URL: string }).DATABASE_URL);
  const assess = (applicationId: string) => asWorker((q) => assessCertificate(q, applicationId));

  /** An accepted training (responsible HR = the accepting HR) with one assignment of the given status. */
  async function training(status: string, start = addDays(today(), -30), end = today()) {
    const admin = await signInStaff(api, 'Admin');
    const hr = await signInStaff(api, 'HR');
    const mentor = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(
      trainee.client,
      (await newField(admin.client)).id,
      'Synthetic Graduate',
    );
    expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
    const assignmentId = await seedAssignment(applicationId, mentor.user.id, start, end, status);
    return { admin, hr, mentor, trainee, applicationId, assignmentId, start, end };
  }

  /** Criteria of this file only, created inactive, so the active set other test files see is unchanged. */
  async function criteria(count: number) {
    return withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO evaluation_criteria (id, name_ar, name_en, is_active)
           VALUES (gen_random_uuid(), 'معيار', $1, false) RETURNING id`,
          [`Eligibility ${crypto.randomUUID()}`],
        );
        ids.push(rows[0]!.id);
      }
      await db.query('COMMIT');
      return ids;
    });
  }

  /** The final evaluation as R27 stores it (seeded as the owner, actor System): frozen scores first, then submitted. */
  async function evaluation(
    t: { applicationId: string; assignmentId: string; mentor: { user: { id: string } } },
    status: 'Draft' | 'Submitted',
    scores: number[],
    comment = 'Synthetic comment.\n\nSecond paragraph.',
  ) {
    const ids = await criteria(scores.length);
    const id = crypto.randomUUID();
    await withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await db.query(
        `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version,
                                  created_at, updated_at)
         VALUES ($1, $2, $3, 'Draft', $4, 'Yes', 1, now(), now())`,
        [id, t.applicationId, t.assignmentId, comment],
      );
      for (const [i, score] of scores.entries()) {
        await db.query(
          `INSERT INTO evaluation_scores (id, evaluation_id, criterion_id, score, frozen_name_ar, frozen_name_en,
                                          frozen_sort_order)
           VALUES (gen_random_uuid(), $1, $2, $3, 'اسم', 'Name', $4)`,
          [id, ids[i], score, i + 1],
        );
      }
      if (status === 'Submitted') {
        await db.query(
          "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
          [id, t.mentor.user.id],
        );
      }
      await db.query('COMMIT');
    });
  }

  it('an EndedEarly training with a submitted, Good-or-better evaluation is eligible and ready, with stored values', async () => {
    const t = await training('Active', addDays(today(), -30), addDays(today(), 30));
    const ended = await t.hr.client.post(`/api/hr/assignments/${t.assignmentId}/complete`, {
      endDate: today(),
      reason: 'Synthetic early end',
    });
    expect(ended.status).toBe(200);
    await evaluation(t, 'Submitted', [4, 4]);

    const result = await assess(t.applicationId);
    expect(result).toEqual({
      applicationId: t.applicationId,
      evaluationId: expect.any(String),
      eligibility: { eligible: true, reasons: [], grade: 'VeryGood', commentOnly: false },
      readiness: { ready: true, missing: [] },
    });
  });

  it('a Completed training is eligible for Excellent, Very Good and Good, and not for Pass or Poor', async () => {
    for (const [scores, grade, eligible] of [
      [[5, 4], 'Excellent', true],
      [[4], 'VeryGood', true],
      [[3, 4], 'Good', true],
      [[2, 3], 'Pass', false],
      [[1], 'Poor', false],
    ] as const) {
      const t = await training('Completed');
      await evaluation(t, 'Submitted', [...scores]);
      const { eligibility } = (await assess(t.applicationId))!;
      expect(eligibility, grade).toEqual({
        eligible,
        reasons: eligible ? [] : ['grade.not_eligible'],
        grade,
        commentOnly: false,
      });
    }
  });

  it('a submitted comment-only evaluation (no grade) is eligible and ready', async () => {
    const t = await training('Completed');
    await evaluation(t, 'Submitted', []);
    expect(await assess(t.applicationId)).toMatchObject({
      eligibility: { eligible: true, grade: null, commentOnly: true },
      readiness: { ready: true, missing: [] },
    });
  });

  it('a draft or missing evaluation is not eligible, and a draft is never graded or read', async () => {
    const draft = await training('Completed');
    await evaluation(draft, 'Draft', [5]);
    expect(await assess(draft.applicationId)).toMatchObject({
      eligibility: { eligible: false, reasons: ['evaluation.not_submitted'], grade: null },
      readiness: { ready: false, missing: ['grade', 'mentorComment'] }, // a draft's comment is not certificate data
    });

    const none = await training('EndedEarly');
    expect((await assess(none.applicationId))!.eligibility.reasons).toEqual(['evaluation.missing']);
  });

  it('Withdrawn, Transferred and Active trainings are not eligible', async () => {
    for (const [status, reason] of [
      ['Withdrawn', 'training.not_completed'],
      ['Transferred', 'training.not_completed'],
      ['Active', 'training.not_ended'],
    ] as const) {
      const t = await training(status);
      expect((await assess(t.applicationId))!.eligibility.reasons, status).toEqual([reason, 'evaluation.missing']);
    }
  });

  it('after a transfer, the final mentor and assignment decide, and the actual start is the first assignment', async () => {
    const start = addDays(today(), -30);
    const t = await training('Active', start, addDays(today(), 30));
    const next = await signInStaff(api, 'Employee');
    const transferred = await t.hr.client.post(`/api/hr/assignments/${t.assignmentId}/transfer`, {
      employeeId: next.user.id,
      transferDate: today(),
      reason: 'Synthetic transfer',
    });
    expect(transferred.status).toBeLessThan(300);
    const final = await withDb((db) =>
      db.query<{ id: string }>("SELECT id FROM assignments WHERE application_id = $1 AND status = 'Active'", [
        t.applicationId,
      ]),
    );
    const finalId = final.rows[0]!.id;
    expect(
      (
        await t.hr.client.post(`/api/hr/assignments/${finalId}/complete`, {
          endDate: today(),
          reason: 'Synthetic early end',
        })
      ).status,
    ).toBe(200);
    await evaluation({ applicationId: t.applicationId, assignmentId: finalId, mentor: next }, 'Submitted', [5]);

    const facts = await asWorker((q) =>
      q.query<{ start: string; mentor: string }>(
        `SELECT (SELECT min(start_date) FROM assignments WHERE application_id = $1)::text AS start,
                (SELECT full_name FROM employees WHERE id = $2) AS mentor`,
        [t.applicationId, next.user.id],
      ),
    );
    expect(facts.rows[0]!.start).toBe(start);
    expect(await assess(t.applicationId)).toMatchObject({
      eligibility: { eligible: true, grade: 'Excellent' },
      readiness: { ready: true },
    });
  });

  it('an eligible training with incomplete data is eligible but not ready; nothing is written or filled in', async () => {
    const t = await training('Completed');
    await evaluation(t, 'Submitted', [5]);
    await withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await db.query(
        'UPDATE trainees SET university = NULL, full_name = $2 WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)',
        [t.applicationId, '   '],
      );
      await db.query('COMMIT');
    });
    // Read-only: inside one transaction, the assessment never makes PostgreSQL assign a transaction id (no write).
    const { result, writeId } = await asWorker(async (q) => {
      await q.query('BEGIN');
      try {
        const result = await assessCertificate(q, t.applicationId);
        const { rows } = await q.query<{ id: string | null }>('SELECT txid_current_if_assigned()::text AS id');
        return { result, writeId: rows[0]!.id };
      } finally {
        await q.query('ROLLBACK');
      }
    });
    expect(writeId).toBeNull();
    expect(result).toMatchObject({
      eligibility: { eligible: true },
      readiness: { ready: false, missing: ['traineeName', 'university'] },
    });
    const stored = await withDb((db) =>
      db.query(
        'SELECT t.university, t.full_name FROM trainees t JOIN training_applications a ON a.trainee_id = t.id WHERE a.id = $1',
        [t.applicationId],
      ),
    );
    expect(stored.rows[0]).toEqual({ university: null, full_name: '   ' });
  });

  it('reads the agreed hours of the application and the stored dates; an unknown training has no assessment', async () => {
    const t = await training('Completed', '2026-07-01', '2026-08-31');
    await evaluation(t, 'Submitted', [5]);
    const hours = await asWorker((q) =>
      q.query<{ hours: number }>('SELECT hours FROM training_applications WHERE id = $1', [t.applicationId]),
    );
    expect(hours.rows[0]!.hours).toBe(240);
    expect((await assess(t.applicationId))!.readiness).toEqual({ ready: true, missing: [] });
    expect(await assess(crypto.randomUUID())).toBeNull();
  });
});
