import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { Database, type Queryable } from '../src/db';
import { calendarDate } from '../src/domain/training';
import { backfillCertificates } from '../src/features/certificates/backfill';
import { prepareCertificate, refreshCertificate, revalidatePreparing } from '../src/features/certificates/preparation';
import { signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2C: the disabled issuance transition, the historical backfill and the freshness of `Preparing`
 * records. Historical trainings are seeded as R27 stored them before automatic preparation (no certificate record). The
 * backfill counts every training of the database, so this file runs on a database of its own; its tests run in order.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient };

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
  admin = await signInStaff(api, 'Admin');
});

const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
/** As the Worker (`ims_app`), in one transaction audited as System; committed unless `rollback`. */
async function asWorker<T>(work: (q: Queryable) => Promise<T>, rollback = false): Promise<T> {
  return withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    try {
      const result = await work(c as unknown as Queryable);
      await c.query(rollback ? 'ROLLBACK' : 'COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    }
  }, isolated.appUrl);
}
/** The Worker's Database class on this database, as `ims_app`. */
async function workerDb<T>(work: (db: Database) => Promise<T>): Promise<T> {
  const db = new Database(isolated.appUrl);
  try {
    return await work(db);
  } finally {
    await db.close();
  }
}
const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Runs `sql` as the owner with actor System (direct data changes, as a database fix would make them). */
const ownerWrite = (sql: string, params: unknown[]) =>
  owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(sql, params);
    await c.query('COMMIT');
  });

/** A training ended by HR (EndedEarly today); its final evaluation is added by `evaluation`. */
async function training() {
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const trainee = await signInTrainee(api);
  const applicationId = await submitApplication(
    trainee.client,
    (await newField(admin.client)).id,
    'Historical Trainee',
  );
  expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  const assignmentId = await seedAssignment(
    applicationId,
    mentor.user.id,
    addDays(today(), -30),
    addDays(today(), 30),
    'Active',
    isolated.ownerUrl,
  );
  const ended = await hr.client.post(`/api/hr/assignments/${assignmentId}/complete`, {
    endDate: today(),
    reason: 'Synthetic early end',
  });
  expect(ended.status).toBe(200);
  return { hr, mentor, trainee, applicationId, assignmentId };
}

/**
 * The final evaluation as R27 stored it before Phase 2B (seeded as the owner, actor System): no certificate record.
 * `scores` are frozen on this file's own inactive criteria; `Draft` leaves it unsubmitted.
 */
async function evaluation(
  t: { applicationId: string; assignmentId: string; mentor: { user: { id: string } } },
  status: 'Draft' | 'Submitted',
  scores: number[],
) {
  const id = crypto.randomUUID();
  await owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(
      `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version,
                                created_at, updated_at)
       VALUES ($1, $2, $3, 'Draft', 'HISTORICAL-SECRET-COMMENT', 'Yes', 1, now(), now())`,
      [id, t.applicationId, t.assignmentId],
    );
    for (const [i, score] of scores.entries()) {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO evaluation_criteria (id, name_ar, name_en, is_active) VALUES (gen_random_uuid(), 'معيار', $1, false)
         RETURNING id`,
        [`Historical ${crypto.randomUUID()}`],
      );
      await c.query(
        `INSERT INTO evaluation_scores (id, evaluation_id, criterion_id, score, frozen_name_ar, frozen_name_en, frozen_sort_order)
         VALUES (gen_random_uuid(), $1, $2, $3, 'اسم', 'Name', $4)`,
        [id, rows[0]!.id, score, i + 1],
      );
    }
    if (status === 'Submitted') {
      await c.query(
        "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
        [id, t.mentor.user.id],
      );
    }
    await c.query('COMMIT');
  });
}

const certificate = (applicationId: string) =>
  owner((c) =>
    c.query<{ id: string; status: string; eligible: boolean; missing_items: string[] }>(
      'SELECT id, status, eligible, missing_items FROM certificates WHERE application_id = $1',
      [applicationId],
    ),
  ).then((r) => r.rows);
const counts = () =>
  owner((c) =>
    c.query<{ certificates: number; audits: number }>(
      `SELECT (SELECT count(*)::int FROM certificates) AS certificates,
              (SELECT count(*)::int FROM audit_logs WHERE table_name = 'certificates') AS audits`,
    ),
  ).then((r) => r.rows[0]!);
/** The source rows a certificate is assessed from, to prove they are never written. */
const sources = (applicationId: string) =>
  owner((c) =>
    c.query(
      `SELECT to_jsonb(e) AS evaluation, to_jsonb(t) AS trainee, to_jsonb(a) AS application,
              (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM assignments s WHERE s.application_id = a.id) AS assignments
         FROM training_applications a JOIN trainees t ON t.id = a.trainee_id
         LEFT JOIN evaluations e ON e.application_id = a.id WHERE a.id = $1`,
      [applicationId],
    ),
  ).then((r) => r.rows[0]);

describe('no direct issuance (Phase 2C, issue 1; Phase 2F: only through ims_issue_certificate)', () => {
  it('no role can make a certificate Valid directly; the only issuing function is ims_issue_certificate', async () => {
    const t = await training();
    await evaluation(t, 'Submitted', [5]);
    expect(await asWorker((q) => prepareCertificate(q, t.applicationId, new Date()))).toBe('created');
    const [row] = await certificate(t.applicationId);

    const attempt = async (url: string, sql: string) => {
      try {
        await withDb(async (c) => {
          await c.query('BEGIN');
          await c.query("SELECT set_config('ims.actor_type', 'System', true)");
          await c.query(sql, [row!.id]);
          await c.query('COMMIT');
        }, url);
        return 'accepted';
      } catch (error) {
        const e = error as { code?: string; constraint?: string };
        return `${e.code}${e.constraint ? ` ${e.constraint}` : ''}`;
      }
    };
    // Even the schema owner: Valid only inside ims_issue_certificate (tested in certificate-issuance.test.ts).
    expect(await attempt(isolated.ownerUrl, "UPDATE certificates SET status = 'Valid' WHERE id = $1")).toBe(
      '23001 certificates_issued_by_function',
    );
    // The Worker has no UPDATE on status at all, whatever the value.
    for (const value of ['Valid', 'Preparing']) {
      expect(await attempt(isolated.appUrl, `UPDATE certificates SET status = '${value}' WHERE id = $1`)).toBe('42501');
    }
    const functions = await owner((c) =>
      c.query<{ proname: string }>(
        `SELECT proname FROM pg_proc WHERE proname ILIKE '%certificate%'
          AND proname NOT IN ('ims_certificates_guard', 'ims_certificate_pdf_attempts_guard',
                              'ims_certificate_lifecycle_events_guard', 'ims_certificate_corrections_guard',
                              'ims_certificate_notifications_guard', 'ims_certificate_preview_images_guard')
          ORDER BY 1`,
      ),
    );
    // Phase 2G adds the trainee's visibility switch (never a status); Phase 2H the lifecycle functions (Valid ⇄ Invalid
    // only, and Valid again only after a revocation) and their internal helpers; Phase 2I the notification triggers,
    // which only record a pending notice. None makes a Preparing record Valid.
    expect(functions.rows.map((r) => r.proname)).toEqual([
      'ims_certificate_corrected_date',
      'ims_certificate_correction_requester',
      'ims_certificate_lock_for_hr',
      'ims_certificate_notifications_wake',
      'ims_certificate_notify_missing',
      'ims_certificate_notify_reactivated',
      'ims_certificate_notify_ready',
      'ims_certificate_responsible_hr',
      'ims_certificate_signature_image', // C8 / D1: reads a signature version, never a status
      'ims_issue_certificate',
      'ims_reactivate_certificate',
      'ims_reactivate_certificate_with_pdf',
      'ims_request_certificate_correction',
      'ims_reset_certificate_correction',
      'ims_revoke_certificate',
      'ims_save_certificate_correction',
      'ims_set_certificate_visibility',
    ]);
    expect((await certificate(t.applicationId))[0]!.status).toBe('Preparing');
  });
});

describe('historical backfill (Phase 2C, issue 2)', () => {
  // One of each case, all without a record (as before Phase 2B).
  let eligible: Awaited<ReturnType<typeof training>>;
  let missingUniversity: Awaited<ReturnType<typeof training>>;
  let commentOnly: Awaited<ReturnType<typeof training>>;
  beforeAll(async () => {
    eligible = await training();
    await evaluation(eligible, 'Submitted', [4, 5]);
    missingUniversity = await training();
    await evaluation(missingUniversity, 'Submitted', [3]);
    await ownerWrite(
      'UPDATE trainees SET university = NULL WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)',
      [missingUniversity.applicationId],
    );
    commentOnly = await training();
    await evaluation(commentOnly, 'Submitted', []);
    await evaluation(await training(), 'Submitted', [2]); // Pass
    await evaluation(await training(), 'Submitted', [1, 1]); // Poor
    await evaluation(await training(), 'Draft', [5]); // never submitted: not a candidate
    await training(); // no evaluation: not a candidate
  });

  it('a dry run reports every case, writes nothing and changes no source record', async () => {
    const before = await counts();
    const source = await sources(eligible.applicationId);
    const emails = api.emails.sent.length;

    const report = await workerDb((db) => backfillCertificates(db, { now: new Date() }));

    expect(report).toMatchObject({
      dryRun: true,
      eligible: 3,
      eligibleWithMissingData: 1,
      ineligible: 2,
      ineligibleReasons: { 'grade.not_eligible': 2 },
      created: 0,
    });
    expect(report.candidates).toBe(report.alreadyPrepared + report.eligible + report.ineligible);
    expect(await counts()).toEqual(before);
    expect(await sources(eligible.applicationId)).toEqual(source);
    expect(api.emails.sent.length).toBe(emails);
    // Counts only: no name, id, grade or comment in the report.
    const text = JSON.stringify(report);
    expect(text).not.toContain('HISTORICAL-SECRET-COMMENT');
    expect(text).not.toContain(eligible.applicationId);
    expect(text).not.toMatch(/Historical Trainee|Excellent|VeryGood/);
  });

  it('a dry run cannot write even if asked to: its reads run in a read-only transaction', async () => {
    const db = new Database(isolated.appUrl);
    try {
      await db.query('BEGIN READ ONLY');
      await expect(prepareCertificate(db, eligible.applicationId, new Date())).rejects.toMatchObject({ code: '25006' });
      await db.query('ROLLBACK');
    } finally {
      await db.close();
    }
    expect(await certificate(eligible.applicationId)).toEqual([]);
  });

  it('applied, it prepares the eligible trainings only, Preparing, with their missing items; nothing is issued or sent', async () => {
    const emails = api.emails.sent.length;
    const source = await sources(missingUniversity.applicationId);

    const report = await workerDb((db) => backfillCertificates(db, { now: new Date(), apply: true }));

    expect(report).toMatchObject({ dryRun: false, eligible: 3, created: 3 });
    expect(await certificate(eligible.applicationId)).toMatchObject([
      { status: 'Preparing', eligible: true, missing_items: [] },
    ]);
    expect(await certificate(missingUniversity.applicationId)).toMatchObject([
      { status: 'Preparing', eligible: true, missing_items: ['university'] },
    ]);
    expect(await certificate(commentOnly.applicationId)).toMatchObject([{ status: 'Preparing', eligible: true }]);
    expect(await sources(missingUniversity.applicationId)).toEqual(source);
    expect(api.emails.sent.length).toBe(emails);
    const audit = await owner((c) =>
      c.query<{ actor_type: string; n: number }>(
        "SELECT actor_type, count(*)::int AS n FROM audit_logs WHERE table_name = 'certificates' AND operation = 'INSERT' GROUP BY actor_type",
      ),
    );
    expect(audit.rows.find((r) => r.actor_type === 'System')!.n).toBeGreaterThanOrEqual(3);
  });

  it('a repeated run creates nothing and writes nothing', async () => {
    const before = await counts();
    const report = await workerDb((db) => backfillCertificates(db, { now: new Date(), apply: true }));
    expect(report).toMatchObject({ eligible: 0, created: 0 });
    expect(report.alreadyPrepared).toBeGreaterThanOrEqual(3);
    expect(await counts()).toEqual(before);
  });

  it('concurrent runs prepare each training once', async () => {
    const fresh = [await training(), await training()];
    for (const t of fresh) await evaluation(t, 'Submitted', [5]);
    const reports = await Promise.all(
      Array.from({ length: 4 }, () => workerDb((db) => backfillCertificates(db, { now: new Date(), apply: true }))),
    );
    expect(reports.reduce((sum, r) => sum + r.created, 0)).toBe(2);
    for (const t of fresh) expect(await certificate(t.applicationId)).toHaveLength(1);
  });
});

describe('concurrent creation (both unique indexes)', () => {
  it('many simultaneous preparations of several trainings: one record each, and no request fails', async () => {
    const trainings = [];
    for (let i = 0; i < 3; i++) {
      const t = await training();
      await evaluation(t, 'Submitted', [5]);
      trainings.push(t);
    }
    // A concurrent creation can collide on the training's or on the evaluation's unique index; both must be absorbed.
    const outcomes = await Promise.all(
      trainings.flatMap((t) =>
        Array.from({ length: 4 }, () => asWorker((q) => prepareCertificate(q, t.applicationId, new Date()))),
      ),
    );
    expect(outcomes.filter((o) => o === 'created')).toHaveLength(3);
    expect(outcomes.filter((o) => o !== 'created').every((o) => o === 'unchanged')).toBe(true);
    for (const t of trainings) expect(await certificate(t.applicationId)).toHaveLength(1);
  });
});

describe('freshness while Preparing (Phase 2C, issue 3)', () => {
  /** An eligible training with its record, prepared now. */
  async function prepared(scores = [5]) {
    const t = await training();
    await evaluation(t, 'Submitted', scores);
    expect(await asWorker((q) => prepareCertificate(q, t.applicationId, new Date()))).toBe('created');
    return t;
  }
  const setUniversity = (applicationId: string, value: string | null) =>
    ownerWrite(
      'UPDATE trainees SET university = $2 WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)',
      [applicationId, value],
    );
  const handoff = (rollback = false) => asWorker((q) => revalidatePreparing(q, new Date(), 10_000), rollback);

  it('a university that becomes available is picked up, and the record becomes ready', async () => {
    const t = await training();
    await evaluation(t, 'Submitted', [5]);
    await setUniversity(t.applicationId, null);
    await asWorker((q) => prepareCertificate(q, t.applicationId, new Date()));
    const [before] = await certificate(t.applicationId);
    expect(before!.missing_items).toEqual(['university']);
    expect((await handoff()).ready).not.toContainEqual(expect.objectContaining({ id: before!.id }));

    await setUniversity(t.applicationId, 'Synthetic University');
    const result = await handoff();
    expect(result.ready).toContainEqual({ id: before!.id, applicationId: t.applicationId });
    expect(await certificate(t.applicationId)).toMatchObject([{ missing_items: [], eligible: true }]);
  });

  it('data that becomes incomplete is never trusted from the stale record', async () => {
    const t = await prepared();
    const [row] = await certificate(t.applicationId);
    expect(row!.missing_items).toEqual([]); // complete when prepared
    await setUniversity(t.applicationId, null);

    const result = await handoff();
    expect(result.ready).not.toContainEqual(expect.objectContaining({ id: row!.id }));
    expect(await certificate(t.applicationId)).toMatchObject([{ missing_items: ['university'] }]);
  });

  it('eligibility that changes before issuance is re-read (for example a training returned to Active)', async () => {
    const t = await prepared();
    const [row] = await certificate(t.applicationId);
    await ownerWrite("UPDATE assignments SET status = 'Active' WHERE id = $1", [t.assignmentId]);

    expect(await asWorker((q) => refreshCertificate(q, t.applicationId, new Date()))).toBe('updated');
    expect(await certificate(t.applicationId)).toEqual([{ ...row, eligible: false }]); // kept, same id, never deleted
    expect((await handoff()).ready).not.toContainEqual(expect.objectContaining({ id: row!.id }));
  });

  it('a refresh never creates a record and never writes a source record', async () => {
    const t = await training();
    await evaluation(t, 'Submitted', [5]);
    const source = await sources(t.applicationId);
    expect(await asWorker((q) => refreshCertificate(q, t.applicationId, new Date()))).toBe('none');
    expect(await certificate(t.applicationId)).toEqual([]);
    await asWorker((q) => revalidatePreparing(q, new Date(), 10_000));
    expect(await sources(t.applicationId)).toEqual(source);
  });

  it('nothing changed: no write and no audit entry', async () => {
    await prepared();
    await handoff(); // brings every record up to date
    const before = await counts();
    const result = await handoff();
    expect(result.updated).toBe(0);
    expect(result.checked).toBeGreaterThan(0);
    expect(await counts()).toEqual(before);
  });

  it('a rolled-back handoff leaves the record as it was', async () => {
    const t = await prepared();
    const [row] = await certificate(t.applicationId);
    await setUniversity(t.applicationId, null);
    const result = await handoff(true);
    expect(result.updated).toBeGreaterThan(0);
    expect(await certificate(t.applicationId)).toEqual([row]);
  });

  it('concurrent handoffs never take the same record (SKIP LOCKED)', async () => {
    const t = await prepared();
    const [row] = await certificate(t.applicationId);
    // One transaction holds the record; a concurrent handoff skips it instead of waiting or taking it.
    const holder = new pg.Client({ connectionString: isolated.appUrl });
    holder.on('error', () => undefined); // pg-cloudflare reports its socket shutdown after end() (as withDb)
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM certificates WHERE id = $1 FOR UPDATE', [row!.id]);
      const result = await handoff();
      expect(result.ready).not.toContainEqual(expect.objectContaining({ id: row!.id }));
      await holder.query('ROLLBACK');
    } finally {
      await holder.end();
    }
    expect((await handoff()).ready).toContainEqual({ id: row!.id, applicationId: t.applicationId });
  });

  it('only identifiers are stored and audited, and the handoff returns ids only', async () => {
    await prepared();
    const result = await handoff();
    expect(Object.keys(result.ready[0]!).sort()).toEqual(['applicationId', 'id']);
    const audit = await owner((c) =>
      c.query<{ text: string }>(
        "SELECT string_agg(coalesce(new_values::text, ''), ' ') AS text FROM audit_logs WHERE table_name = 'certificates'",
      ),
    );
    expect(audit.rows[0]!.text).not.toContain('HISTORICAL-SECRET-COMMENT');
    expect(audit.rows[0]!.text).not.toContain('Historical Trainee');
  });
});
