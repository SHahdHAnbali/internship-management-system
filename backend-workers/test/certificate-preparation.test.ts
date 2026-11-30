import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../src/db';
import { calendarDate } from '../src/domain/training';
import { prepareCertificate, revalidatePreparing } from '../src/features/certificates/preparation';
import { body, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2B: automatic preparation (AD-75 C1–C4, C42). A certificate record is created `Preparing` when a
 * submission (or a correction before issuance) makes a training eligible, in the same transaction; it is never issued,
 * and no e-mail or notification is sent. Real submissions need this file's own active criteria, so it runs on a database
 * of its own (test/isolated-database.ts). Its tests run in order.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient };

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
  admin = await signInStaff(api, 'Admin');
});
afterEach(() => vi.restoreAllMocks());

const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
/** The Worker's least-privilege role (`ims_app`) on this database. */
const asWorker = <T>(work: (q: Queryable & pg.Client) => Promise<T>) =>
  withDb((c) => work(c as Queryable & pg.Client), isolated.appUrl);
/** The PDF handoff as the future phase will call it: revalidated from the sources, in a System-audited transaction. */
const ready = () =>
  asWorker(async (q) => {
    await q.query('BEGIN');
    await q.query("SELECT set_config('ims.actor_type', 'System', true)");
    try {
      return (await revalidatePreparing(q, new Date(), 10_000)).ready;
    } finally {
      await q.query('COMMIT');
    }
  });
const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

interface CertificateRow {
  id: string;
  application_id: string;
  evaluation_id: string;
  status: string;
  eligible: boolean;
  missing_items: string[];
}
const certificates = (applicationId: string) =>
  owner((c) =>
    c.query<CertificateRow>(
      `SELECT id, application_id, evaluation_id, status, eligible, missing_items FROM certificates
        WHERE application_id = $1`,
      [applicationId],
    ),
  ).then((r) => r.rows);

/** Exactly `count` active criteria, this file's own (every other active criterion is deactivated first). */
async function criteria(count: number): Promise<string[]> {
  const { rows } = await owner((c) => c.query<{ id: string }>('SELECT id FROM evaluation_criteria WHERE is_active'));
  for (const { id } of rows) {
    const current = await owner((c) =>
      c.query<{ name_ar: string; name_en: string }>('SELECT name_ar, name_en FROM evaluation_criteria WHERE id = $1', [
        id,
      ]),
    );
    const { name_ar: nameAr, name_en: nameEn } = current.rows[0]!;
    expect(
      (await admin.client.put(`/api/admin/evaluation-criteria/${id}`, { nameAr, nameEn, isActive: false })).status,
    ).toBe(200);
  }
  const created: string[] = [];
  for (let i = 0; i < count; i++) {
    const nameEn = `Certificate criterion ${crypto.randomUUID().slice(0, 8)}`;
    const response = await admin.client.post('/api/admin/evaluation-criteria', { nameAr: `معيار ${nameEn}`, nameEn });
    expect(response.status).toBe(201);
    created.push((await body<{ id: string }>(response)).id);
  }
  return created;
}

/** A training ended by HR: EndedEarly today (planned end later), or Completed on its planned end date (today). */
async function endedTraining(ending: 'EndedEarly' | 'Completed' = 'EndedEarly') {
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const trainee = await signInTrainee(api);
  const applicationId = await submitApplication(trainee.client, (await newField(admin.client)).id, 'Prepared Trainee');
  expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  const plannedEnd = ending === 'Completed' ? today() : addDays(today(), 30);
  const assignmentId = await seedAssignment(
    applicationId,
    mentor.user.id,
    addDays(today(), -30),
    plannedEnd,
    'Active',
    isolated.ownerUrl,
  );
  const ended = await hr.client.post(
    `/api/hr/assignments/${assignmentId}/complete`,
    ending === 'Completed' ? { endDate: today() } : { endDate: today(), reason: 'Synthetic early end' },
  );
  expect(ended.status).toBe(200);
  const status = await owner((c) =>
    c.query<{ status: string }>('SELECT status FROM assignments WHERE id = $1', [assignmentId]),
  );
  expect(status.rows[0]!.status).toBe(ending);
  return { hr, mentor, trainee, applicationId, assignmentId };
}

const COMMENT = 'SECRET-CERTIFICATE-COMMENT line one.\n\nSecond paragraph.';

/** Saves a complete draft (`scores` for `ids`) and submits it as the mentor; returns the submit response. */
async function submit(t: { mentor: { client: TestClient }; applicationId: string }, ids: string[], scores: number[]) {
  const saved = await t.mentor.client.put(`/api/evaluations/${t.applicationId}/draft`, {
    revision: 0,
    comment: COMMENT,
    hiringRecommendation: 'Yes',
    scores: Object.fromEntries(ids.map((id, i) => [id, scores[i]])),
  });
  expect(saved.status).toBe(200);
  const draft = await body<{ revision: number; criteriaVersion: string }>(saved);
  return t.mentor.client.post(`/api/evaluations/${t.applicationId}/submit`, {
    revision: draft.revision,
    criteriaVersion: draft.criteriaVersion,
  });
}

/** Corrects the scores (the comment and recommendation unchanged) as the mentor. */
async function correctScores(
  t: { mentor: { client: TestClient }; applicationId: string },
  ids: string[],
  scores: number[],
) {
  const start = await body<{ revision: number }>(
    await t.mentor.client.get(`/api/evaluations/${t.applicationId}/correction`),
  );
  return t.mentor.client.post(`/api/evaluations/${t.applicationId}/corrections`, {
    revision: start.revision,
    comment: COMMENT,
    hiringRecommendation: 'Yes',
    scores: Object.fromEntries(ids.map((id, i) => [id, scores[i]])),
    reason: 'Synthetic correction',
  });
}

describe('automatic preparation on submission', () => {
  it('an EndedEarly training submitted with a Good-or-better grade gets one Preparing record; nothing is issued or sent', async () => {
    const ids = await criteria(2);
    const t = await endedTraining('EndedEarly');
    const emailsBefore = api.emails.sent.length;
    const logs = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];

    expect((await submit(t, ids, [4, 5])).status).toBe(200);

    const rows = await certificates(t.applicationId);
    expect(rows).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        application_id: t.applicationId,
        evaluation_id: expect.any(String),
        status: 'Preparing',
        eligible: true,
        missing_items: [],
      },
    ]);
    const evaluation = await owner((c) =>
      c.query<{ id: string }>('SELECT id FROM evaluations WHERE application_id = $1', [t.applicationId]),
    );
    expect(rows[0]!.evaluation_id).toBe(evaluation.rows[0]!.id);
    // No e-mail (no certificate-ready e-mail), no notification, and nothing logged about it.
    expect(api.emails.sent.length).toBe(emailsBefore);
    const notifications = await owner((c) =>
      c.query(
        "SELECT 1 FROM notifications WHERE created_at > now() - interval '1 minute' AND type ILIKE '%certificate%'",
      ),
    );
    expect(notifications.rowCount).toBe(0);
    for (const spy of logs) {
      for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain('SECRET-CERTIFICATE-COMMENT');
    }
    // Ready for the future PDF phase (ids only).
    expect(await ready()).toContainEqual({
      id: rows[0]!.id,
      applicationId: t.applicationId,
    });
  });

  it('a Completed training and a comment-only evaluation are prepared too', async () => {
    const ids = await criteria(1);
    const completed = await endedTraining('Completed');
    expect((await submit(completed, ids, [3])).status).toBe(200); // Good
    expect((await certificates(completed.applicationId)).map((r) => [r.status, r.eligible])).toEqual([
      ['Preparing', true],
    ]);

    await criteria(0);
    const commentOnly = await endedTraining('EndedEarly');
    expect((await submit(commentOnly, [], [])).status).toBe(200);
    expect((await certificates(commentOnly.applicationId)).map((r) => [r.eligible, r.missing_items])).toEqual([
      [true, []],
    ]);
  });

  it('a Pass or Poor grade prepares nothing', async () => {
    const ids = await criteria(1);
    for (const score of [2, 1]) {
      const t = await endedTraining();
      expect((await submit(t, ids, [score])).status).toBe(200);
      expect(await certificates(t.applicationId)).toEqual([]);
    }
  });

  it('missing certificate data keeps the record Preparing with the missing item identifiers, and nothing is filled in', async () => {
    const ids = await criteria(1);
    const t = await endedTraining();
    await owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query(
        'UPDATE trainees SET university = NULL WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)',
        [t.applicationId],
      );
      await c.query('COMMIT');
    });
    expect((await submit(t, ids, [5])).status).toBe(200);
    const [row] = await certificates(t.applicationId);
    expect(row).toMatchObject({ status: 'Preparing', eligible: true, missing_items: ['university'] });
    expect(await ready()).not.toContainEqual(expect.objectContaining({ id: row!.id }));
    const stored = await owner((c) =>
      c.query(
        'SELECT university FROM trainees WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)',
        [t.applicationId],
      ),
    );
    expect(stored.rows[0]).toEqual({ university: null });
  });
});

describe('authorized corrections before issuance (C42)', () => {
  it('a correction that makes the training eligible prepares it; one that removes eligibility keeps the record, not eligible', async () => {
    const ids = await criteria(1);
    const t = await endedTraining();
    expect((await submit(t, ids, [2])).status).toBe(200); // Pass: nothing yet
    expect(await certificates(t.applicationId)).toEqual([]);

    expect((await correctScores(t, ids, [4])).status).toBe(200); // Very Good
    const [created] = await certificates(t.applicationId);
    expect(created).toMatchObject({ status: 'Preparing', eligible: true, missing_items: [] });

    expect((await correctScores(t, ids, [1])).status).toBe(200); // Poor: kept, never deleted, marked not eligible
    expect(await certificates(t.applicationId)).toEqual([{ ...created, eligible: false }]);
    expect(await ready()).not.toContainEqual(expect.objectContaining({ id: created!.id }));

    expect((await correctScores(t, ids, [5])).status).toBe(200); // eligible again: the same record (same id)
    expect(await certificates(t.applicationId)).toEqual([{ ...created, eligible: true }]);
  });
});

describe('idempotency, concurrency and rollback', () => {
  /** An eligible training whose record is then examined directly (submitted, prepared). */
  async function prepared() {
    const ids = await criteria(1);
    const t = await endedTraining();
    expect((await submit(t, ids, [5])).status).toBe(200);
    return t;
  }

  const auditCount = (applicationId: string) =>
    owner((c) =>
      c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_logs WHERE table_name = 'certificates' AND (new_values ->> 'application_id' = $1 OR old_values ->> 'application_id' = $1)",
        [applicationId],
      ),
    ).then((r) => r.rows[0]!.n);

  it('repeated preparation changes nothing and writes no audit entry', async () => {
    const t = await prepared();
    const before = await certificates(t.applicationId);
    const audits = await auditCount(t.applicationId);
    for (let i = 0; i < 3; i++) {
      expect(await asWorker((q) => prepareCertificate(q, t.applicationId, new Date()))).toBe('unchanged');
    }
    expect(await certificates(t.applicationId)).toEqual(before);
    expect(await auditCount(t.applicationId)).toBe(audits);
  });

  it('concurrent preparations of the same training create exactly one record', async () => {
    const ids = await criteria(1);
    // An eligible training whose evaluation was submitted without the hook (seeded), so it has no record yet.
    const other = await endedTraining();
    await owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      const id = crypto.randomUUID();
      await c.query(
        `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version, created_at, updated_at)
         VALUES ($1, $2, $3, 'Draft', 'Comment', 'Yes', 1, now(), now())`,
        [id, other.applicationId, other.assignmentId],
      );
      await c.query(
        `INSERT INTO evaluation_scores (id, evaluation_id, criterion_id, score, frozen_name_ar, frozen_name_en, frozen_sort_order)
         VALUES (gen_random_uuid(), $1, $2, 5, 'اسم', 'Name', 1)`,
        [id, ids[0]],
      );
      await c.query(
        "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
        [id, other.mentor.user.id],
      );
      await c.query('COMMIT');
    });
    expect(await certificates(other.applicationId)).toEqual([]);

    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => asWorker((q) => prepareCertificate(q, other.applicationId, new Date()))),
    );
    expect(outcomes.filter((o) => o === 'created')).toHaveLength(1);
    expect(outcomes.filter((o) => o !== 'created')).toEqual(Array(5).fill('unchanged'));
    expect(await certificates(other.applicationId)).toHaveLength(1);
  });

  it('a rolled-back transaction leaves neither the submission nor the certificate', async () => {
    const ids = await criteria(1);
    const t = await endedTraining();
    const saved = await t.mentor.client.put(`/api/evaluations/${t.applicationId}/draft`, {
      revision: 0,
      comment: COMMENT,
      hiringRecommendation: 'Yes',
      scores: { [ids[0]!]: 5 },
    });
    expect(saved.status).toBe(200);
    // The same writes as a submission (as the owner, actor System), then the preparation, then ROLLBACK.
    await owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      const { rows } = await c.query<{ id: string }>('SELECT id FROM evaluations WHERE application_id = $1', [
        t.applicationId,
      ]);
      await c.query(
        "UPDATE evaluation_scores SET frozen_name_ar = 'اسم', frozen_name_en = 'Name', frozen_sort_order = 1 WHERE evaluation_id = $1",
        [rows[0]!.id],
      );
      await c.query(
        "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
        [rows[0]!.id, t.mentor.user.id],
      );
      expect(await prepareCertificate(c as unknown as Queryable, t.applicationId, new Date())).toBe('created');
      await c.query('ROLLBACK');
    });
    expect(await certificates(t.applicationId)).toEqual([]);
    const status = await owner((c) =>
      c.query<{ status: string }>('SELECT status FROM evaluations WHERE application_id = $1', [t.applicationId]),
    );
    expect(status.rows[0]!.status).toBe('Draft');
  });

  it('a training without a submitted evaluation, or an unknown one, prepares nothing', async () => {
    const t = await endedTraining();
    expect(await asWorker((q) => prepareCertificate(q, t.applicationId, new Date()))).toBe('none');
    expect(await asWorker((q) => prepareCertificate(q, crypto.randomUUID(), new Date()))).toBe('none');
    expect(await certificates(t.applicationId)).toEqual([]);
  });
});

describe('database protections', () => {
  async function preparedRow() {
    const ids = await criteria(1);
    const t = await endedTraining();
    expect((await submit(t, ids, [5])).status).toBe(200);
    return { t, row: (await certificates(t.applicationId))[0]! };
  }
  const refusal = async (url: string, sql: string, params: unknown[]) => {
    try {
      await withDb(async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('ims.actor_type', 'System', true)");
        await c.query(sql, params);
        await c.query('COMMIT');
      }, url);
      return 'accepted';
    } catch (error) {
      const e = error as { code?: string; constraint?: string };
      return `${e.code}${e.constraint ? ` ${e.constraint}` : ''}`;
    }
  };
  const insert = `INSERT INTO certificates (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)
                  VALUES (gen_random_uuid(), $1, $2, 'Preparing', $3, '{}', now(), now())`;

  it('refuses a duplicate record for the same training or evaluation, even as the owner', async () => {
    const { row } = await preparedRow();
    expect(await refusal(isolated.ownerUrl, insert, [row.application_id, row.evaluation_id, true])).toBe(
      '23505 ux_certificates_application_id',
    );
  });

  it('creates a record only for an eligible training with its own submitted evaluation', async () => {
    const { row } = await preparedRow();
    const other = await endedTraining();
    // Not eligible at creation.
    expect(await refusal(isolated.ownerUrl, insert, [other.applicationId, row.evaluation_id, false])).toBe(
      '23001 certificates_created_eligible',
    );
    // Another training's evaluation.
    expect(await refusal(isolated.ownerUrl, insert, [other.applicationId, row.evaluation_id, true])).toBe(
      '23001 certificates_submitted_evaluation',
    );
    // A draft evaluation.
    await other.mentor.client.put(`/api/evaluations/${other.applicationId}/draft`, {
      revision: 0,
      comment: 'Draft',
      hiringRecommendation: null,
      scores: {},
    });
    const draft = await owner((c) =>
      c.query<{ id: string }>('SELECT id FROM evaluations WHERE application_id = $1', [other.applicationId]),
    );
    expect(await refusal(isolated.ownerUrl, insert, [other.applicationId, draft.rows[0]!.id, true])).toBe(
      '23001 certificates_submitted_evaluation',
    );
    // Created Preparing only (Phase 2F: Valid exists, but only ims_issue_certificate reaches it), and no unknown status.
    for (const status of ['Valid', 'Revoked']) {
      expect(
        await refusal(isolated.ownerUrl, insert.replace("'Preparing'", `'${status}'`), [
          row.application_id,
          row.evaluation_id,
          true,
        ]),
      ).toBe('23001 certificates_created_preparing');
    }
  });

  it('keeps a record’s identity, never deletes it, and the Worker cannot change its status', async () => {
    const { row } = await preparedRow();
    const other = await endedTraining();
    expect(
      await refusal(isolated.ownerUrl, 'UPDATE certificates SET application_id = $2 WHERE id = $1', [
        row.id,
        other.applicationId,
      ]),
    ).toBe('23001 certificates_identity_immutable');
    expect(await refusal(isolated.ownerUrl, 'DELETE FROM certificates WHERE id = $1', [row.id])).toMatch(/^23001/);
    expect(
      await refusal(isolated.ownerUrl, "UPDATE certificates SET missing_items = '{nickname}' WHERE id = $1", [row.id]),
    ).toBe('23514 ck_certificates_missing_items');
    // ims_app: no status change (no issuance), no delete.
    expect(await refusal(isolated.appUrl, "UPDATE certificates SET status = 'Preparing' WHERE id = $1", [row.id])).toBe(
      '42501',
    );
    expect(await refusal(isolated.appUrl, 'DELETE FROM certificates WHERE id = $1', [row.id])).toBe('42501');
  });

  it('stores and audits identifiers only: no name, grade or comment', async () => {
    const { t } = await preparedRow();
    const audit = await owner((c) =>
      c.query<{ values: Record<string, unknown> }>(
        "SELECT new_values AS values FROM audit_logs WHERE table_name = 'certificates' AND new_values ->> 'application_id' = $1",
        [t.applicationId],
      ),
    );
    expect(audit.rows).toHaveLength(1);
    expect(Object.keys(audit.rows[0]!.values).sort()).toEqual(
      [
        'application_id',
        'created_at',
        'eligible',
        'evaluation_id',
        'id',
        'missing_items',
        'status',
        'updated_at',
        // Phase 2F issuance columns: all empty while Preparing (and still no name, grade or comment once issued).
        'final_assignment_id',
        'issued_at',
        'language',
        'pdf_sha256',
        'pdf_size_bytes',
        'pdf_storage_key',
        'template_logo_sha256',
        'template_settings',
        'verification_code',
        'visibility',
        // C8: the signatory and signature version, empty while Preparing.
        'signatory_hr_id',
        'signature_id',
      ].sort(),
    );
    const issuance = Object.entries(audit.rows[0]!.values).filter(
      ([key]) =>
        ![
          'application_id',
          'created_at',
          'eligible',
          'evaluation_id',
          'id',
          'missing_items',
          'status',
          'updated_at',
        ].includes(key),
    );
    expect(issuance.every(([, value]) => value === null)).toBe(true);
    expect(JSON.stringify(audit.rows[0])).not.toContain('SECRET-CERTIFICATE-COMMENT');
  });

  it('a Preparing record is exposed by no API, to any role or anonymously', async () => {
    const { t } = await preparedRow();
    const paths = ['/api/certificates', `/api/certificates/${t.applicationId}`];
    for (const path of paths) expect((await api.client().get(path)).status, path).toBe(401); // signed out
    for (const client of [t.trainee.client, t.hr.client, t.mentor.client, admin.client]) {
      for (const path of paths) expect((await client.get(path)).status, path).toBe(404);
    }
    // Phase 2G: the trainee's certificate list shows issued certificates only; staff cannot use it.
    expect(await (await t.trainee.client.get('/api/trainee/certificates')).json()).toEqual([]);
    for (const client of [t.hr.client, t.mentor.client, admin.client]) {
      expect((await client.get('/api/trainee/certificates')).status).toBe(403);
    }
  });
});
