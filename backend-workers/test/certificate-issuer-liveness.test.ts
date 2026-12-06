/// <reference types="vite/client" />
import { env } from 'cloudflare:workers';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { Database, type Queryable } from '../src/db';
import { calendarDate } from '../src/domain/training';
import * as activation from '../src/features/certificates/activation';
import { CORRECTION_OPEN_DECISIONS, correctNextCertificate } from '../src/features/certificates/issuance/correct';
import {
  APPARENTLY_ISSUABLE,
  CANDIDATES,
  ISSUANCE_OPEN_DECISIONS,
  issueNextCertificate,
  type IssuanceDependencies,
  type IssuanceResult,
} from '../src/features/certificates/issuance/issue';
import { runCertificateOperations } from '../src/features/certificates/issuance/operations';
import type { CertificateAssetSource } from '../src/features/certificates/pdf/assets';
import type { BrowserRunBinding, CertificatePdfRequest } from '../src/features/certificates/pdf/browserRun';
import { imageSize } from '../src/features/certificates/pdf/imageSize';
import { decodePng } from '../src/features/certificates/pdf/pngPixels';
import { newCertificatePdfKey } from '../src/features/certificates/pdf/storage';
import { newVerificationCode } from '../src/features/certificates/issuance/verification';
import { buildIssuanceSnapshot } from '../src/features/certificates/issuance/snapshot';
import { prepareCertificate } from '../src/features/certificates/preparation';
import { signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { buildPdf, type PdfImage } from './pdf-fixtures';
import { newField, seedAssignment, submitApplication } from './seed';
import { uploadSignature } from './signature-fixtures';

/**
 * Phase 5.3-G3 / WP0 (tests only; no production change): executable evidence of the certificate issuer's liveness
 * defects found by the Phase 5.3-G2 audit, BEFORE any fix.
 *
 * - F-01: a certificate that keeps failing is selected first again and again (`revalidatePreparing` orders by creation;
 *   earlier attempts never influence the choice), so the ready certificates behind it never progress.
 * - F-02: the claim looks at the 25 oldest Preparing records only, and readiness / the snapshot are evaluated inside that
 *   window, so older records that cannot be issued hide a newer ready one.
 * - F-03: one invocation runs the issuance first, then the correction, on one rendering slot with a 10 s spacing: while
 *   issuance work exists, an eligible correction is throttled in every invocation.
 * - F-08: the same weakness among corrections (ordered by `updated_at`, which a failure does not change).
 *
 * The tests marked **LIVENESS (expected RED until fixed)** assert the DESIRED property, so they fail against the current
 * implementation, at their last assertion, with the observed selection as the failure message. They must not be
 * weakened, skipped or rewritten to the current behaviour: they are the acceptance tests of the later fixes. The
 * horizons (number of invocations) are observation horizons of these tests, NOT approved retry policies: no retry
 * ceiling, backoff, exclusion or correction priority is decided here (owner decisions D1–D13 of Phase 5.3-G1/G2); a
 * horizon is to be revisited once a policy is approved. Every invariant checked before the final assertion (one
 * Pending attempt, no duplicate Valid, one Ready notice, attempt history) holds today and must keep holding.
 *
 * Real: the production claim, `revalidatePreparing`, the snapshot, the PDF check, R2 (the test runtime's local bucket),
 * the database (each scenario on a PostgreSQL database of its own, with every constraint, trigger, guard and the
 * `ims_app` / `ims_issuer` roles) and `runCertificateOperations`. Test doubles: Browser Run (a synthetic Chrome-like
 * PDF, pdf-fixtures.ts) and, for issueNextCertificate / correctNextCertificate called directly, the fonts. Synthetic
 * people only. The only substitution of production logic: the C8 gate (`HR_SIGNATURE_IMPLEMENTED`, a code constant that
 * stays false) is lifted for `runCertificateOperations` in this file, every other activation prerequisite unchanged.
 */

// The one test-only substitution: `certificateOperationsReadiness` with the `hrSignature` prerequisite (the C8 code
// constant) removed and every other prerequisite computed by the production function. HR_SIGNATURE_IMPLEMENTED itself
// is not changed (asserted below).
vi.mock('../src/features/certificates/activation', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/features/certificates/activation')>();
  return {
    ...original,
    certificateOperationsReadiness: (...args: Parameters<typeof original.certificateOperationsReadiness>) => {
      const readiness = original.certificateOperationsReadiness(...args);
      const missing = readiness.missing.filter((m) => m !== 'hrSignature');
      return { ready: missing.length === 0, missing };
    },
  };
});

const bucket = (env as unknown as { FILES: R2Bucket }).FILES;
const LIVENESS_TIMEOUT = 300_000;

const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** A scenario: its own database and API, synthetic staff, and the helpers bound to that database. */
async function scenario() {
  const isolated: IsolatedDatabase = await createIsolatedDatabase();
  const api: TestApi = isolated.api();
  const admin = await signInStaff(api, 'Admin');
  const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
  const ownerWrite = (sql: string, params: unknown[] = []) =>
    owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query(sql, params);
      await c.query('COMMIT');
    });
  const asWorker = <T>(work: (q: Queryable) => Promise<T>) =>
    withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      try {
        const result = await work(c as unknown as Queryable);
        await c.query('COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    }, isolated.appUrl);

  const hrWithSignature = async () => {
    const hr = await signInStaff(api, 'HR');
    await uploadSignature(hr.client);
    return hr;
  };
  const hrWithoutSignature = () => signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const field = await newField(admin.client);

  /**
   * A training ended early today (eligible, C1), accepted by `hr`, with its submitted Very Good evaluation (C2, C3), and
   * its Preparing certificate created by the production `prepareCertificate`. `university: null` leaves the trainee's
   * university genuinely missing (a supported state, C44–C49): the record is then not ready.
   */
  async function preparedCertificate(
    hr: { client: TestClient },
    name: string,
    university: string | null = 'جامعة تجريبية',
    // WP2 fixtures (test only): a stored comment (default: a short one), and a recorded mentor transfer (AD-65), seeded
    // as certificate-issuance.test.ts seeds one (an earlier Transferred assignment, its decision and its transfer).
    options: { comment?: string; transferred?: boolean } = {},
  ) {
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(trainee.client, field.id, name);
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
    await ownerWrite('UPDATE employees SET full_name = $2 WHERE id = $1', [mentor.user.id, 'محمد علي (مرشد تجريبي)']);
    await ownerWrite('UPDATE trainees SET university = $2 WHERE id = $1', [trainee.user.id, university]);
    if (options.transferred) {
      const earlier = await seedAssignment(
        applicationId,
        mentor.user.id,
        addDays(today(), -40),
        addDays(today(), -31),
        'Transferred',
        isolated.ownerUrl,
      );
      await ownerWrite(
        `WITH d AS (
           INSERT INTO transfer_decisions (id, application_id, from_assignment_id, incoming_employee_id, effective_date,
                                           reason, decided_by_id, decided_at, status, resolved_at, resolved_by_id)
           VALUES (gen_random_uuid(), $4, $1, $3, current_date - 31, 'Synthetic transfer', $3, now(), 'Executed', now(), $3)
           RETURNING id)
         INSERT INTO assignment_transfers (id, from_assignment_id, to_assignment_id, transferred_by_id, transferred_at, decision_id)
         SELECT gen_random_uuid(), $1, $2, $3, now(), d.id FROM d`,
        [earlier, assignmentId, mentor.user.id, applicationId],
      );
    }
    const evaluationId = crypto.randomUUID();
    await owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query(
        `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version,
                                  created_at, updated_at)
         VALUES ($1, $2, $3, 'Draft', $4, 'Yes', 1, now(), now())`,
        [evaluationId, applicationId, assignmentId, options.comment ?? 'تعليق تجريبي قصير.'],
      );
      for (const [i, score] of [4, 4].entries()) {
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO evaluation_criteria (id, name_ar, name_en, is_active) VALUES (gen_random_uuid(), 'معيار', $1, false)
           RETURNING id`,
          [`Liveness ${crypto.randomUUID()}`],
        );
        await c.query(
          `INSERT INTO evaluation_scores (id, evaluation_id, criterion_id, score, frozen_name_ar, frozen_name_en, frozen_sort_order)
           VALUES (gen_random_uuid(), $1, $2, $3, 'اسم', 'Name', $4)`,
          [evaluationId, rows[0]!.id, score, i + 1],
        );
      }
      await c.query(
        "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
        [evaluationId, mentor.user.id],
      );
      await c.query('COMMIT');
    });
    expect(await asWorker((q) => prepareCertificate(q, applicationId, new Date()))).toBe('created');
    const row = await owner((c) =>
      c.query<{ id: string; created_at: Date }>('SELECT id, created_at FROM certificates WHERE application_id = $1', [
        applicationId,
      ]),
    );
    return { id: row.rows[0]!.id, applicationId, name, createdAt: row.rows[0]!.created_at };
  }

  const status = (id: string) =>
    owner((c) => c.query<{ status: string }>('SELECT status FROM certificates WHERE id = $1', [id])).then(
      (r) => r.rows[0]!.status,
    );
  const attempts = (id: string) =>
    owner((c) =>
      c.query<{ status: string; reason: string | null }>(
        'SELECT status, reason FROM certificate_pdf_attempts WHERE certificate_id = $1 ORDER BY created_at, id',
        [id],
      ),
    ).then((r) => r.rows);
  /** Database-wide invariants that hold today and must keep holding after any fix. */
  async function invariants() {
    const { rows } = await owner((c) =>
      c.query<{ pending: number; doubly_issued: number; ready_dupes: number; issued_without_pdf: number }>(
        `SELECT (SELECT count(*)::int FROM certificate_pdf_attempts WHERE status = 'Pending') AS pending,
                (SELECT count(*)::int FROM (SELECT certificate_id FROM certificate_pdf_attempts
                   JOIN certificates c ON c.id = certificate_id AND c.status = 'Valid'
                  WHERE certificate_pdf_attempts.status = 'Issued' AND certificate_pdf_attempts.storage_key = c.pdf_storage_key
                  GROUP BY certificate_id HAVING count(*) > 1) d) AS doubly_issued,
                (SELECT count(*)::int FROM (SELECT certificate_id FROM certificate_notifications WHERE kind = 'CertificateReady'
                  GROUP BY certificate_id HAVING count(*) > 1) d) AS ready_dupes,
                (SELECT count(*)::int FROM certificates WHERE status = 'Valid' AND pdf_storage_key IS NULL) AS issued_without_pdf`,
      ),
    );
    expect(rows[0]).toEqual({ pending: 0, doubly_issued: 0, ready_dupes: 0, issued_without_pdf: 0 });
  }
  return {
    isolated,
    api,
    owner,
    ownerWrite,
    asWorker,
    hrWithSignature,
    hrWithoutSignature,
    preparedCertificate,
    status,
    attempts,
    invariants,
  };
}

/** A Chrome-like PDF of the page, drawing every image with its real pixels (as certificate-issuance.test.ts). */
async function chromeLikePdf(request: CertificatePdfRequest, drawImages = true): Promise<Uint8Array> {
  const images: PdfImage[] = [];
  for (const m of request.html.matchAll(/<img[^>]*src="data:(image\/(?:png|jpeg|webp));base64,([^"]+)"/g)) {
    if (!drawImages) break;
    const bytes = Uint8Array.from(atob(m[2]!), (c) => c.charCodeAt(0));
    if (m[1] === 'image/png') {
      const decoded = await decodePng(bytes).catch(() => null);
      if (decoded)
        images.push({
          width: decoded.width,
          height: decoded.height,
          rgba: decoded.rgba,
          at: { x: 100 + images.length * 260, y: 500, w: 240, h: 48 },
        });
    } else if (m[1] === 'image/jpeg') {
      const size = imageSize({ contentType: 'image/jpeg', bytes });
      if (size) images.push({ ...size, jpeg: bytes, at: { x: 100 + images.length * 260, y: 500, w: 240, h: 48 } });
    }
  }
  return buildPdf({ orientation: request.pdfOptions.landscape ? 'landscape' : 'portrait', images });
}

/**
 * The Browser Run double: a correct Chrome-like PDF, except for a page printing one of `failing` (by trainee name):
 * a deterministic `pdf.invalid` (the HR signature is not painted), or a 503 (`browser.unavailable`) when `transient`.
 * Records the trainee name of every page it renders, in order.
 */
function browser(failing: string[] = [], transient = false): BrowserRunBinding & { rendered: string[] } {
  const rendered: string[] = [];
  return {
    rendered,
    async quickAction(action, options) {
      expect(action).toBe('pdf');
      const name = /LIVENESS-[A-Z0-9-]+/.exec(options.html)?.[0] ?? '?';
      rendered.push(name);
      const fails = failing.includes(name);
      if (fails && transient) return new Response('{}', { status: 503 });
      return new Response(await chromeLikePdf(options, !fails), { headers: { 'content-type': 'application/pdf' } });
    },
  };
}
const fonts: CertificateAssetSource = {
  font: (id, weight) => [{ unicodeRange: 'U+0000-FFFF', base64: btoa(`wOF2${id}${weight}`) }],
  defaultLogoPngBase64: () => btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
};

/** One scheduled invocation's issuance (issueNextCertificate), on its own connections, at the next test instant. */
function issuer(isolated: IsolatedDatabase) {
  return async (b: BrowserRunBinding): Promise<IssuanceResult> => {
    const at = tick();
    const d: IssuanceDependencies = {
      db: new Database(isolated.appUrl),
      issuerDb: new Database(isolated.issuerUrl),
      browser: b,
      bucket,
      assets: fonts,
      now: () => new Date(at),
      activation: { ownerDecisions: [...ISSUANCE_OPEN_DECISIONS] },
    };
    try {
      return await issueNextCertificate(d);
    } finally {
      await Promise.allSettled([(d.db as Database).close(), (d.issuerDb as Database).close()]);
    }
  };
}

/**
 * One test clock for the whole file, never behind the real time: every scheduled invocation is at least 11 s after the
 * previous one (the Quick Action spacing is 10 s), and close enough to the real time that the lifecycle functions called
 * with the database's now() (revocation, correction request) stay after the issuance they follow.
 */
let clock = Date.now();
const tick = () => (clock = Math.max(clock + 11_000, Date.now()));

const evidence = (o: unknown) => `observed: ${JSON.stringify(o)}`;

describe('F-01: a certificate that keeps failing must not starve the ready certificates behind it', () => {
  it(
    'T-Q1 LIVENESS (expected RED until fixed): A fails deterministically every time; B and C still get issued',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const a = await s.preparedCertificate(hr, 'LIVENESS-A');
      const b = await s.preparedCertificate(hr, 'LIVENESS-B');
      const c = await s.preparedCertificate(hr, 'LIVENESS-C');
      expect(a.createdAt.getTime()).toBeLessThan(b.createdAt.getTime());
      expect(b.createdAt.getTime()).toBeLessThan(c.createdAt.getTime());

      const run = issuer(s.isolated);
      const double = browser(['LIVENESS-A']); // A: deterministic pdf.invalid (its signature is never painted)
      const outcomes: string[] = [];
      const HORIZON = 6; // observation horizon (twice the ready certificates), NOT a retry policy
      for (let i = 0; i < HORIZON; i++) {
        const r = await run(double);
        outcomes.push(r.outcome === 'not_issued' ? `not_issued:${r.reason}` : r.outcome);
      }
      // Invariants (hold today): every attempt resolved, A Failed pdf.invalid each time it was rendered, A never Valid.
      await s.invariants();
      const aAttempts = await s.attempts(a.id);
      expect(aAttempts.length).toBeGreaterThan(0);
      expect(aAttempts.every((x) => x.status === 'Failed' && x.reason === 'pdf.invalid')).toBe(true);
      expect(await s.status(a.id)).toBe('Preparing');

      const observed = {
        rendered: double.rendered,
        outcomes,
        attempts: { A: aAttempts.length, B: (await s.attempts(b.id)).length, C: (await s.attempts(c.id)).length },
        status: { B: await s.status(b.id), C: await s.status(c.id) },
      };
      // The desired liveness property: within the horizon, B and C are issued while A keeps failing.
      expect([observed.status.B, observed.status.C], evidence(observed)).toEqual(['Valid', 'Valid']);
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'T-Q2-OBS (observation, GREEN): a transient failure of A; A stays recoverable and every certificate is issued once',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const a = await s.preparedCertificate(hr, 'LIVENESS-A');
      const b = await s.preparedCertificate(hr, 'LIVENESS-B');
      const run = issuer(s.isolated);

      const first = await run(browser(['LIVENESS-A'], true)); // Browser Run 503 for A only
      expect(first).toMatchObject({
        outcome: 'not_issued',
        certificateId: a.id,
        reason: 'browser.unavailable',
        retryable: true,
      });
      expect(await s.attempts(a.id)).toEqual([{ status: 'Failed', reason: 'browser.unavailable' }]);
      expect(await s.status(a.id)).toBe('Preparing');

      const healthy = browser();
      for (let i = 0; i < 2; i++) await run(healthy);
      // Observation only (no policy asserted): the order in which the healthy runs chose the two certificates.
      console.info(
        `[T-Q2-OBS] runs after the transient failure rendered, in order: ${JSON.stringify(healthy.rendered)}`,
      );
      expect(await s.status(a.id)).toBe('Valid');
      expect(await s.status(b.id)).toBe('Valid');
      expect((await s.attempts(a.id)).map((x) => x.status)).toEqual(['Failed', 'Issued']);
      expect((await s.attempts(b.id)).map((x) => x.status)).toEqual(['Issued']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );
});

describe('F-02: older records that cannot be issued must not hide a newer ready certificate', () => {
  it(
    'T-Q3 LIVENESS (expected RED until fixed): 26 older not-ready records (university missing); the newer Z is issued',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const older: string[] = [];
      for (let i = 0; i < 26; i++) older.push((await s.preparedCertificate(hr, `LIVENESS-OLD-${i}`, null)).id);
      const z = await s.preparedCertificate(hr, 'LIVENESS-Z');
      // Fixture checks: the older records are Preparing and not ready (a missing item); Z is ready.
      const { rows } = await s.owner((c) =>
        c.query<{ id: string; ready: boolean }>(
          `SELECT id, (eligible AND cardinality(missing_items) = 0) AS ready FROM certificates
            WHERE status = 'Preparing' ORDER BY created_at, id`,
        ),
      );
      expect(rows.length).toBe(27);
      expect(rows.slice(0, 26).every((r) => !r.ready)).toBe(true);
      expect(rows[26]).toEqual({ id: z.id, ready: true });

      const double = browser();
      const result = await issuer(s.isolated)(double);
      await s.invariants();
      const observed = {
        result,
        rendered: double.rendered,
        zAttempts: await s.attempts(z.id),
        zStatus: await s.status(z.id),
      };
      // The desired property: the one ready certificate is issued although 26 older records cannot be.
      expect(result, evidence(observed)).toMatchObject({ outcome: 'issued', certificateId: z.id });
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'T-Q4 LIVENESS (expected RED until fixed): 25 older records blocked by signature.missing; the newer Z is issued',
    async () => {
      const s = await scenario();
      const unsigned = await s.hrWithoutSignature(); // an HR who has not uploaded a signature yet (C8)
      const signed = await s.hrWithSignature();
      for (let i = 0; i < 25; i++) await s.preparedCertificate(unsigned, `LIVENESS-NOSIG-${i}`);
      const z = await s.preparedCertificate(signed, 'LIVENESS-Z');
      // Fixture checks: all 26 are ready in the database (eligible, nothing missing); Z is the newest.
      const { rows } = await s.owner((c) =>
        c.query<{ id: string; ready: boolean }>(
          `SELECT id, (eligible AND cardinality(missing_items) = 0) AS ready FROM certificates
            WHERE status = 'Preparing' ORDER BY created_at, id`,
        ),
      );
      expect(rows.length).toBe(26);
      expect(rows.every((r) => r.ready)).toBe(true);
      expect(rows[25]!.id).toBe(z.id);

      const double = browser();
      const result = await issuer(s.isolated)(double);
      await s.invariants();
      const observed = {
        result,
        rendered: double.rendered,
        zAttempts: await s.attempts(z.id),
        zStatus: await s.status(z.id),
      };
      // The 25 older ones are skipped by their snapshot (signature.missing), as today; the desired property: Z is issued.
      expect(result, evidence(observed)).toMatchObject({ outcome: 'issued', certificateId: z.id });
    },
    LIVENESS_TIMEOUT,
  );
});

describe('F-03 / F-08: corrections must progress', () => {
  /** An issued certificate, revoked by its responsible HR, with a correction requested (the Phase 2H functions). */
  async function correctionRequested(
    s: Awaited<ReturnType<typeof scenario>>,
    hr: { user: { id: string } } & { client: TestClient },
    name: string,
  ) {
    const k = await s.preparedCertificate(hr, name);
    const issued = await issuer(s.isolated)(browser());
    expect(issued).toMatchObject({ outcome: 'issued', certificateId: k.id });
    const asHr = (sql: string, params: unknown[]) =>
      withDb(async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
          hr.user.id,
        ]);
        const { rows } = await c.query<{ o: string }>(sql, params);
        await c.query('COMMIT');
        return rows[0]!.o;
      }, s.isolated.appUrl);
    expect(
      await asHr('SELECT ims_revoke_certificate($1, $2, $3, now()) AS o', [k.id, hr.user.id, 'Synthetic error']),
    ).toBe('revoked');
    expect(await asHr('SELECT ims_request_certificate_correction($1, $2, now()) AS o', [k.id, hr.user.id])).toBe(
      'requested',
    );
    expect(await s.status(k.id)).toBe('Invalid');
    return k;
  }

  it(
    'T-C1 LIVENESS: runCertificateOperations with issuance work in every invocation; the correction completes',
    async () => {
      // The production gate is unchanged: C8 is still a closed code constant, and it is the only prerequisite lifted.
      expect(activation.HR_SIGNATURE_IMPLEMENTED).toBe(false);
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const k = await correctionRequested(s, hr, 'LIVENESS-K');

      const double = browser();
      const opsEnv = {
        CERTIFICATE_OPERATIONS: 'enabled',
        ISSUER_DATABASE_URL: s.isolated.issuerUrl,
        BROWSER: double,
        FILES: bucket,
      };
      const settings = { certificateEmails: true, eventEmails: true, databaseUrl: s.isolated.appUrl };
      expect(activation.certificateOperationsReadiness(opsEnv, settings)).toEqual({ ready: true, missing: [] });

      const HORIZON = 3; // observation horizon (invocations), NOT a correction policy
      const runs: { issuance: string; correction: string }[] = [];
      for (let i = 0; i < HORIZON; i++) {
        await s.preparedCertificate(hr, `LIVENESS-I${i}`); // new issuance work before every invocation
        const at = tick();
        const r = await runCertificateOperations(opsEnv, settings, () => new Date(at));
        expect(r.outcome).toBe('done');
        if (r.outcome === 'done') runs.push({ issuance: r.issuance.outcome, correction: r.correction.outcome });
      }
      await s.invariants();
      const observed = {
        runs,
        rendered: double.rendered,
        kStatus: await s.status(k.id),
        kAttempts: await s.attempts(k.id),
      };
      // The desired property: the eligible correction completes within the horizon although issuance work keeps arriving.
      expect(observed.kStatus, evidence(observed)).toBe('Valid');
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'T-C2 LIVENESS (F-08): correction A fails deterministically every time; correction B completes',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const ka = await correctionRequested(s, hr, 'LIVENESS-KA');
      const kb = await correctionRequested(s, hr, 'LIVENESS-KB');

      const double = browser(['LIVENESS-KA']); // KA's corrected PDF never paints its signature: pdf.invalid
      const outcomes: string[] = [];
      const HORIZON = 4; // observation horizon (twice the corrections), NOT a correction retry policy
      for (let i = 0; i < HORIZON; i++) {
        const at = tick();
        const d = {
          db: new Database(s.isolated.appUrl),
          issuerDb: new Database(s.isolated.issuerUrl),
          browser: double,
          bucket,
          assets: fonts,
          now: () => new Date(at),
          activation: { ownerDecisions: [...CORRECTION_OPEN_DECISIONS] },
        };
        try {
          const r = await correctNextCertificate(d as never);
          outcomes.push(r.outcome === 'not_reactivated' ? `not_reactivated:${r.reason}` : r.outcome);
        } finally {
          await Promise.allSettled([d.db.close(), d.issuerDb.close()]);
        }
      }
      await s.invariants();
      expect(await s.status(ka.id)).toBe('Invalid');
      const observed = { rendered: double.rendered, outcomes, kbStatus: await s.status(kb.id) };
      // The desired property: the other eligible correction completes within the horizon.
      expect(observed.kbStatus, evidence(observed)).toBe('Valid');
    },
    LIVENESS_TIMEOUT,
  );
});

/**
 * Phase 5.3-G4 / WP1 (owner decisions G4-D1, G4-D10): fair issuance selection. Among the ready certificates the claim
 * examines (the existing window of `CANDIDATES` oldest Preparing records, unchanged: F-02 is WP2), a certificate never
 * attempted comes first, then the one whose latest issuance attempt is the oldest; ties keep the existing order (creation
 * time, then id). The priority is derived from `certificate_pdf_attempts` alone (no new column, no migration). No retry
 * ceiling, backoff, exclusion or quarantine: a certificate that failed stays a candidate and is chosen again once every
 * other ready certificate has been attempted more recently.
 */
describe('WP1: fair issuance selection (least recently attempted first)', () => {
  type S = Awaited<ReturnType<typeof scenario>>;
  /** Resolved (Failed `pdf.invalid`) attempts written as a database fix would, at the given creation times. */
  async function history(s: S, certificateId: string, at: Date[]) {
    await s.owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query('UPDATE certificates SET verification_code = $2 WHERE id = $1 AND verification_code IS NULL', [
        certificateId,
        newVerificationCode(),
      ]);
      for (const when of at) {
        const id = crypto.randomUUID();
        await c.query(
          `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
           VALUES ($1, $2, $3, 'Pending', $4)`,
          [id, certificateId, newCertificatePdfKey(certificateId, when), when],
        );
        await c.query(
          `UPDATE certificate_pdf_attempts SET status = 'Failed', reason = 'pdf.invalid', resolved_at = $2 WHERE id = $1`,
          [id, new Date(when.getTime() + 1_000)],
        );
      }
      await c.query('COMMIT');
    });
  }
  const allAttempts = (s: S) =>
    s
      .owner((c) =>
        c.query<{
          id: string;
          certificate_id: string;
          status: string;
          reason: string | null;
          created_at: Date;
          resolved_at: Date | null;
          storage_key: string;
        }>(
          `SELECT id, certificate_id, status, reason, created_at, resolved_at, storage_key FROM certificate_pdf_attempts
            ORDER BY created_at, id`,
        ),
      )
      .then((r) => r.rows);
  const past = (minutes: number) => new Date(Date.now() - 86_400_000 + minutes * 60_000);

  it(
    'WP1-T1/T4/T6/T7: never-attempted B and C before a failed A; A is chosen again afterwards; A is never issued; history unchanged',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const a = await s.preparedCertificate(hr, 'LIVENESS-A');
      const b = await s.preparedCertificate(hr, 'LIVENESS-B');
      const c = await s.preparedCertificate(hr, 'LIVENESS-C');
      const run = issuer(s.isolated);
      const double = browser(['LIVENESS-A']);

      const first = await run(double); // nothing attempted yet: creation order, A first; A fails (pdf.invalid)
      expect(first).toMatchObject({ outcome: 'not_issued', certificateId: a.id, reason: 'pdf.invalid' });
      const afterFirst = await allAttempts(s);
      expect(afterFirst.map((x) => [x.certificate_id, x.status, x.reason])).toEqual([[a.id, 'Failed', 'pdf.invalid']]);

      const second = await run(double); // T1: B, never attempted, before A
      const third = await run(double); // T1: C, never attempted, before A
      const fourth = await run(double); // T4: A again, now the least recently attempted ready certificate
      expect([second, third], evidence({ rendered: double.rendered })).toMatchObject([
        { outcome: 'issued', certificateId: b.id },
        { outcome: 'issued', certificateId: c.id },
      ]);
      expect(fourth).toMatchObject({ outcome: 'not_issued', certificateId: a.id, reason: 'pdf.invalid' });
      expect(double.rendered).toEqual(['LIVENESS-A', 'LIVENESS-B', 'LIVENESS-C', 'LIVENESS-A']);

      // T6: the fairness never bypasses the PDF check: A (its signature never painted) is never issued.
      expect(await s.status(a.id)).toBe('Preparing');
      expect((await s.attempts(a.id)).every((x) => x.status === 'Failed' && x.reason === 'pdf.invalid')).toBe(true);
      // T7: the first attempt is exactly as it was; only new attempts were added, through the normal flow.
      const later = await allAttempts(s);
      expect(later.find((x) => x.id === afterFirst[0]!.id)).toEqual(afterFirst[0]);
      expect(later.length).toBe(4);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP1-T2: every candidate attempted before: the one whose LATEST attempt is the oldest comes first, not the oldest record',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const a = await s.preparedCertificate(hr, 'LIVENESS-A');
      const b = await s.preparedCertificate(hr, 'LIVENESS-B');
      const c = await s.preparedCertificate(hr, 'LIVENESS-C');
      // Latest attempts: C at 0 min (oldest), A at 20 min, B at 30 min; A also has an older attempt (5 min) and B one at 1 min.
      await history(s, c.id, [past(0)]);
      await history(s, a.id, [past(5), past(20)]);
      await history(s, b.id, [past(1), past(30)]);
      const run = issuer(s.isolated);
      const double = browser(['LIVENESS-A', 'LIVENESS-B', 'LIVENESS-C']); // all keep failing: the order is visible
      for (let i = 0; i < 3; i++) await run(double);
      expect(double.rendered, evidence({ rendered: double.rendered })).toEqual([
        'LIVENESS-C',
        'LIVENESS-A',
        'LIVENESS-B',
      ]);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP1-T3: identical latest attempt times keep the existing order (creation time, then id)',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const a = await s.preparedCertificate(hr, 'LIVENESS-A');
      const b = await s.preparedCertificate(hr, 'LIVENESS-B');
      const c = await s.preparedCertificate(hr, 'LIVENESS-C');
      const tie = past(10);
      await history(s, b.id, [tie]);
      await history(s, a.id, [tie]);
      await history(s, c.id, [past(2)]); // C: the oldest latest attempt, first
      const run = issuer(s.isolated);
      const double = browser(['LIVENESS-A', 'LIVENESS-B', 'LIVENESS-C']);
      for (let i = 0; i < 3; i++) await run(double);
      expect(a.createdAt.getTime()).toBeLessThan(b.createdAt.getTime());
      expect(double.rendered, evidence({ rendered: double.rendered })).toEqual([
        'LIVENESS-C',
        'LIVENESS-A',
        'LIVENESS-B',
      ]);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP1-T5: two claims at the same instant with several ready certificates: one renders, the other is held back',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      for (const name of ['LIVENESS-A', 'LIVENESS-B', 'LIVENESS-C']) await s.preparedCertificate(hr, name);
      const at = tick();
      const double = browser();
      const one = () => {
        const d: IssuanceDependencies = {
          db: new Database(s.isolated.appUrl),
          issuerDb: new Database(s.isolated.issuerUrl),
          browser: double,
          bucket,
          assets: fonts,
          now: () => new Date(at),
          activation: { ownerDecisions: [...ISSUANCE_OPEN_DECISIONS] },
        };
        return issueNextCertificate(d).finally(() =>
          Promise.allSettled([(d.db as Database).close(), (d.issuerDb as Database).close()]),
        );
      };
      const outcomes = (await Promise.all([one(), one()])).map((r) => r.outcome).sort();
      expect(outcomes).toEqual(['issued', 'throttled']);
      expect(double.rendered.length).toBe(1);
      const rows = await allAttempts(s);
      expect(rows.map((x) => x.status)).toEqual(['Issued']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it('WP1-T8: the candidate window is unchanged (25 oldest Preparing records; F-02 is left to WP2)', () => {
    expect(CANDIDATES).toBe(25);
  });
});

/**
 * Phase 5.3-G6 / WP2 (owner decision G5C, option B): a mitigation of F-02 for ProGineer's scale, NOT a universal liveness
 * guarantee. The claim's window of `CANDIDATES` (25) Preparing records is chosen with the apparently issuable records
 * first (stored readiness, a current responsible HR who still holds the HR role and has a signature, no mentor transfer),
 * then by WP1 (never attempted, then least recently attempted), then creation time and id. Nothing is excluded: the other
 * records fill the rest of the window and are refreshed as before; the snapshot stays the authority. The owner accepted
 * two residual risks (R1, R2), characterized below as what they are, not as desired behaviour.
 */
describe('WP2: apparently issuable certificates first in the claim window (G5C, F-02 mitigation)', () => {
  type S = Awaited<ReturnType<typeof scenario>>;
  const LONG_COMMENT = 'ت'.repeat(301); // a stored comment over 300 characters: snapshot-only block (comment.over_limit)
  /** An HR who signed and then lost the HR role (an Admin role change): their trainings have no current responsible HR. */
  async function formerHr(s: S) {
    const hr = await s.hrWithSignature();
    return {
      hr,
      demote: () => s.ownerWrite("UPDATE employees SET role = 'Employee' WHERE id = $1", [hr.user.id]),
    };
  }

  it(
    'WP2-T1: mixed older blocked records (not ready, signature missing, HR role lost) never hide the newer issuable Z',
    async () => {
      const s = await scenario();
      const unsigned = await s.hrWithoutSignature();
      const former = await formerHr(s);
      const signed = await s.hrWithSignature();
      for (let i = 0; i < 9; i++) await s.preparedCertificate(signed, `LIVENESS-NOTREADY-${i}`, null);
      for (let i = 0; i < 9; i++) await s.preparedCertificate(unsigned, `LIVENESS-NOSIG-${i}`);
      for (let i = 0; i < 8; i++) await s.preparedCertificate(former.hr, `LIVENESS-FORMER-${i}`);
      await former.demote();
      const z = await s.preparedCertificate(signed, 'LIVENESS-Z');
      const double = browser();
      const result = await issuer(s.isolated)(double);
      await s.invariants();
      expect(result, evidence({ result, rendered: double.rendered })).toMatchObject({
        outcome: 'issued',
        certificateId: z.id,
      });
      expect(double.rendered).toEqual(['LIVENESS-Z']);
    },
    LIVENESS_TIMEOUT,
  );

  // WP2-T2 (25 older records blocked by signature.missing, then Z) is exactly T-Q4 above: not duplicated.

  it(
    'WP2-T3: 25 older records whose responsible HR signed but lost the HR role do not outrank the newer issuable Z',
    async () => {
      const s = await scenario();
      const former = await formerHr(s);
      const signed = await s.hrWithSignature();
      for (let i = 0; i < 25; i++) await s.preparedCertificate(former.hr, `LIVENESS-FORMER-${i}`);
      await former.demote();
      const z = await s.preparedCertificate(signed, 'LIVENESS-Z');
      const result = await issuer(s.isolated)(browser());
      await s.invariants();
      expect(result, evidence({ result })).toMatchObject({ outcome: 'issued', certificateId: z.id });
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP2-T4: 25 older records with a mentor transfer (start date undecided, Deferred 6) do not outrank the newer issuable Z',
    async () => {
      const s = await scenario();
      const signed = await s.hrWithSignature();
      for (let i = 0; i < 25; i++)
        await s.preparedCertificate(signed, `LIVENESS-TRANSFER-${i}`, 'جامعة تجريبية', { transferred: true });
      const z = await s.preparedCertificate(signed, 'LIVENESS-Z');
      const result = await issuer(s.isolated)(browser());
      await s.invariants();
      expect(result, evidence({ result })).toMatchObject({ outcome: 'issued', certificateId: z.id });
      // The transfer rule itself is unchanged: those records stay Preparing, blocked by the snapshot, never attempted.
      const { rows } = await s.owner((c) =>
        c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM certificates c WHERE c.status = 'Preparing' AND NOT EXISTS (SELECT 1 FROM certificate_pdf_attempts a WHERE a.certificate_id = c.id)",
        ),
      );
      expect(rows[0]!.n).toBe(25);
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP2-T5: WP1 inside the apparently issuable class: never attempted B before previously failed A; both before older blocked records',
    async () => {
      const s = await scenario();
      const unsigned = await s.hrWithoutSignature();
      const signed = await s.hrWithSignature();
      for (let i = 0; i < 25; i++) await s.preparedCertificate(unsigned, `LIVENESS-NOSIG-${i}`);
      const a = await s.preparedCertificate(signed, 'LIVENESS-A');
      const b = await s.preparedCertificate(signed, 'LIVENESS-B');
      const run = issuer(s.isolated);
      const double = browser(['LIVENESS-A']);
      // A has been attempted once already (it failed); B never.
      await s.owner(async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('ims.actor_type', 'System', true)");
        await c.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [a.id, newVerificationCode()]);
        const id = crypto.randomUUID();
        const when = new Date(Date.now() - 3_600_000);
        await c.query(
          `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at) VALUES ($1, $2, $3, 'Pending', $4)`,
          [id, a.id, newCertificatePdfKey(a.id, when), when],
        );
        await c.query(
          "UPDATE certificate_pdf_attempts SET status = 'Failed', reason = 'pdf.invalid', resolved_at = $2 WHERE id = $1",
          [id, new Date(when.getTime() + 1_000)],
        );
        await c.query('COMMIT');
      });
      const first = await run(double);
      const second = await run(double);
      expect([first, second], evidence({ rendered: double.rendered })).toMatchObject([
        { outcome: 'issued', certificateId: b.id },
        { outcome: 'not_issued', certificateId: a.id, reason: 'pdf.invalid' },
      ]);
      expect(double.rendered).toEqual(['LIVENESS-B', 'LIVENESS-A']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP2-T6: every record blocked: all stay Preparing, no attempt, nothing excluded; a later signature upload lets one be issued',
    async () => {
      const s = await scenario();
      const unsigned = await s.hrWithoutSignature();
      const records = [];
      for (let i = 0; i < 3; i++) records.push(await s.preparedCertificate(unsigned, `LIVENESS-NOSIG-${i}`));
      const run = issuer(s.isolated);
      const double = browser();
      expect(await run(double)).toEqual({ outcome: 'idle', blocked: { 'signature.missing': 3 } });
      expect(double.rendered).toEqual([]);
      for (const r of records) {
        expect(await s.status(r.id)).toBe('Preparing');
        expect(await s.attempts(r.id)).toEqual([]);
      }
      await uploadSignature(unsigned.client); // the existing workflow resolves the block
      expect(await run(double)).toMatchObject({ outcome: 'issued', certificateId: records[0]!.id });
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it('WP2-T7: the window stays 25 records per claim (also observed in the R1 characterization below)', () => {
    expect(CANDIDATES).toBe(25);
  });

  it(
    'WP2-T8: an apparently issuable record that the snapshot blocks is never issued (the snapshot stays the authority)',
    async () => {
      const s = await scenario();
      const signed = await s.hrWithSignature();
      const long = await s.preparedCertificate(signed, 'LIVENESS-LONG', 'جامعة تجريبية', { comment: LONG_COMMENT });
      const double = browser();
      expect(await issuer(s.isolated)(double)).toEqual({ outcome: 'idle', blocked: { 'comment.over_limit': 1 } });
      expect(double.rendered).toEqual([]);
      expect(await s.status(long.id)).toBe('Preparing');
      expect(await s.attempts(long.id)).toEqual([]);
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP2-T9 RESIDUAL R1 (accepted by the owner; characterization, not desired behaviour): 25 apparently issuable but snapshot-blocked records hide Z',
    async () => {
      const s = await scenario();
      const signed = await s.hrWithSignature();
      for (let i = 0; i < 25; i++) {
        await s.preparedCertificate(signed, `LIVENESS-LONG-${i}`, 'جامعة تجريبية', { comment: LONG_COMMENT });
      }
      const z = await s.preparedCertificate(signed, 'LIVENESS-Z');
      const double = browser();
      const result = await issuer(s.isolated)(double);
      // The accepted limitation, exactly: the window (25) is filled by apparently issuable records the snapshot blocks;
      // Z is not examined in this run. If this ever changes, R1 is gone and this test and the documentation are updated.
      expect(result).toEqual({ outcome: 'idle', blocked: { 'comment.over_limit': 25 } });
      expect(double.rendered).toEqual([]);
      expect(await s.attempts(z.id)).toEqual([]);
      expect(await s.status(z.id)).toBe('Preparing');
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP2-T10 RESIDUAL R2 (accepted by the owner; characterization): a stale "not ready" record stays outside the window behind 25 higher-priority records',
    async () => {
      const s = await scenario();
      const signed = await s.hrWithSignature();
      // S, the oldest: prepared with the university missing, then given one by a direct source change that does not
      // refresh the certificate (stored readiness stale: missing 'university' although the source is now complete).
      const stale = await s.preparedCertificate(signed, 'LIVENESS-STALE', null);
      await s.ownerWrite(
        'UPDATE trainees SET university = $2 WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)',
        [stale.applicationId, 'جامعة لاحقة'],
      );
      for (let i = 0; i < 25; i++) {
        await s.preparedCertificate(signed, `LIVENESS-LONG-${i}`, 'جامعة تجريبية', { comment: LONG_COMMENT });
      }
      const result = await issuer(s.isolated)(browser());
      expect(result).toEqual({ outcome: 'idle', blocked: { 'comment.over_limit': 25 } });
      const { rows } = await s.owner((c) =>
        c.query<{ missing_items: string[] }>('SELECT missing_items FROM certificates WHERE id = $1', [stale.id]),
      );
      expect(rows[0]!.missing_items).toContain('university'); // never refreshed: outside the window
      expect(await s.attempts(stale.id)).toEqual([]);
      expect(await s.status(stale.id)).toBe('Preparing');
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP2-T11: the SQL condition agrees with the snapshot on HR responsibility, HR role, signature and transfers (a hint, never an authorization)',
    async () => {
      const s = await scenario();
      const signed = await s.hrWithSignature();
      const unsigned = await s.hrWithoutSignature();
      const former = await formerHr(s);
      const cases = {
        valid: await s.preparedCertificate(signed, 'LIVENESS-VALID'),
        signatureMissing: await s.preparedCertificate(unsigned, 'LIVENESS-NOSIG'),
        hrRoleLost: await s.preparedCertificate(former.hr, 'LIVENESS-FORMER'),
        transferred: await s.preparedCertificate(signed, 'LIVENESS-TRANSFER', 'جامعة تجريبية', { transferred: true }),
        notReady: await s.preparedCertificate(signed, 'LIVENESS-NOTREADY', null),
        longComment: await s.preparedCertificate(signed, 'LIVENESS-LONG', 'جامعة تجريبية', { comment: LONG_COMMENT }),
      };
      await former.demote();
      const observed: Record<string, { sql: boolean; snapshot: string }> = {};
      await s.asWorker(async (q) => {
        for (const [name, r] of Object.entries(cases)) {
          const { rows } = await q.query<{ issuable: boolean }>(
            `SELECT ${APPARENTLY_ISSUABLE} AS issuable FROM certificates c WHERE c.id = $1`,
            [r.id],
          );
          const snapshot = await buildIssuanceSnapshot(q, {
            id: r.id,
            applicationId: r.applicationId,
            verificationCode: newVerificationCode(),
          });
          observed[name] = { sql: rows[0]!.issuable, snapshot: snapshot.ok ? 'ok' : snapshot.block };
        }
      });
      expect(observed).toEqual({
        valid: { sql: true, snapshot: 'ok' },
        signatureMissing: { sql: false, snapshot: 'signature.missing' },
        hrRoleLost: { sql: false, snapshot: 'signature.no_responsible_hr' },
        transferred: { sql: false, snapshot: 'transfer.start_date_undecided' },
        notReady: { sql: false, snapshot: 'source.not_ready' },
        longComment: { sql: true, snapshot: 'comment.over_limit' }, // R1: a block SQL does not see (by decision)
      });
    },
    LIVENESS_TIMEOUT,
  );
});

/**
 * Phase 5.3-G7 / WP3 (owner decisions WP3-D9 and fair correction selection; F-03, F-08). One scheduled invocation runs
 * the correction first, then the issuance, on the one rendering slot (10 s spacing unchanged): a correction that is
 * actually ready gets the first rendering; with none, the issuance proceeds as before. Among the corrections, the one
 * never attempted in its CURRENT correction cycle comes first, then the least recently attempted in that cycle, then
 * the existing order (`updated_at`, id). The cycle starts at the certificate's latest CorrectionRequested event: the
 * guard allows a correction attempt only while that event is the latest, so the original issuance's attempt and the
 * attempts of an earlier correction cycle are older and never count.
 */
describe('WP3: correction first, and fair correction selection', () => {
  type S = Awaited<ReturnType<typeof scenario>>;
  /**
   * Revocation and correction request by the responsible HR (the Phase 2H functions), at the test clock's next instants,
   * as the routes pass the Worker's clock: the lifecycle events stay in the order they happen, after the issuance or
   * reactivation that preceded them (the test clock may run ahead of the database's now()).
   */
  async function requestCorrection(s: S, hr: { user: { id: string } }, certificateId: string) {
    const revokedAt = new Date(tick());
    const correctionRequestedAt = new Date(revokedAt.getTime() + 1);
    const asHr = (sql: string, params: unknown[]) =>
      withDb(async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
          hr.user.id,
        ]);
        const { rows } = await c.query<{ o: string }>(sql, params);
        await c.query('COMMIT');
        return rows[0]!.o;
      }, s.isolated.appUrl);
    expect(
      await asHr('SELECT ims_revoke_certificate($1, $2, $3, $4) AS o', [
        certificateId,
        hr.user.id,
        'Synthetic error',
        revokedAt,
      ]),
    ).toBe('revoked');
    expect(
      await asHr('SELECT ims_request_certificate_correction($1, $2, $3) AS o', [
        certificateId,
        hr.user.id,
        correctionRequestedAt,
      ]),
    ).toBe('requested');
  }
  /** An issued certificate (issued now, through the production issuance). */
  async function issued(s: S, hr: { client: TestClient }, name: string) {
    const k = await s.preparedCertificate(hr, name);
    expect(await issuer(s.isolated)(browser())).toMatchObject({ outcome: 'issued', certificateId: k.id });
    return k;
  }
  /** One correction run (correctNextCertificate), at the next test instant. */
  async function correctOnce(s: S, b: BrowserRunBinding) {
    const at = tick();
    const d = {
      db: new Database(s.isolated.appUrl),
      issuerDb: new Database(s.isolated.issuerUrl),
      browser: b,
      bucket,
      assets: fonts,
      now: () => new Date(at),
      activation: { ownerDecisions: [...CORRECTION_OPEN_DECISIONS] },
    };
    try {
      return await correctNextCertificate(d as never);
    } finally {
      await Promise.allSettled([d.db.close(), d.issuerDb.close()]);
    }
  }
  /** One scheduled invocation (runCertificateOperations, the C8 gate lifted as in T-C1). */
  async function operationsOnce(s: S, b: BrowserRunBinding) {
    const at = tick();
    const r = await runCertificateOperations(
      { CERTIFICATE_OPERATIONS: 'enabled', ISSUER_DATABASE_URL: s.isolated.issuerUrl, BROWSER: b, FILES: bucket },
      { certificateEmails: true, eventEmails: true, databaseUrl: s.isolated.appUrl },
      () => new Date(at),
    );
    expect(r.outcome).toBe('done');
    return r.outcome === 'done' ? r : (null as never);
  }
  const requestedAt = (s: S, id: string) =>
    s
      .owner((c) =>
        c.query<{ at: Date }>(
          `SELECT occurred_at AS at FROM certificate_lifecycle_events WHERE certificate_id = $1 AND kind = 'CorrectionRequested'
            ORDER BY occurred_at DESC, id DESC LIMIT 1`,
          [id],
        ),
      )
      .then((r) => r.rows[0]!.at);
  /** A Failed correction attempt in the current cycle, written as a database fix would (Invalid, correction requested). */
  const correctionAttempt = (s: S, id: string, when: Date) =>
    s.owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      const attemptId = crypto.randomUUID();
      await c.query(
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at) VALUES ($1, $2, $3, 'Pending', $4)`,
        [attemptId, id, newCertificatePdfKey(id, when), when],
      );
      await c.query(
        "UPDATE certificate_pdf_attempts SET status = 'Failed', reason = 'pdf.invalid', resolved_at = $2 WHERE id = $1",
        [attemptId, new Date(when.getTime() + 500)],
      );
      await c.query('COMMIT');
    });
  const reactivatedNotices = (s: S, id: string) =>
    s
      .owner((c) =>
        c.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM certificate_notifications WHERE certificate_id = $1 AND kind = 'CertificateReactivated'",
          [id],
        ),
      )
      .then((r) => r.rows[0]!.n);

  it(
    'WP3-T1/T8/T9: a ready correction and a ready issuance: the correction renders first, the issuance waits for the 10 s spacing, then proceeds',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const k = await issued(s, hr, 'LIVENESS-K');
      await requestCorrection(s, hr, k.id);
      const i = await s.preparedCertificate(hr, 'LIVENESS-I');
      const double = browser();
      const first = await operationsOnce(s, double);
      expect(
        { correction: first.correction.outcome, issuance: first.issuance },
        evidence({ rendered: double.rendered }),
      ).toEqual({
        correction: 'reactivated',
        issuance: { outcome: 'throttled', retryAfterSeconds: 10 }, // T8: the spacing is kept, nothing renders concurrently
      });
      expect(double.rendered).toEqual(['LIVENESS-K']);
      expect(await s.status(k.id)).toBe('Valid');
      expect(await s.status(i.id)).toBe('Preparing');
      const second = await operationsOnce(s, double);
      expect([second.correction.outcome, second.issuance.outcome]).toEqual(['idle', 'issued']);
      expect(double.rendered).toEqual(['LIVENESS-K', 'LIVENESS-I']);
      // T9: one Reactivated notice, one issuance, no Pending left, nothing doubly issued.
      expect(await reactivatedNotices(s, k.id)).toBe(1);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP3-T2/T11: no correction ready (a blocked one included): the issuance proceeds normally in the same invocation',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const blockedHr = await s.hrWithSignature();
      // T10: a requested correction whose requesting HR has since lost the HR role is not a candidate (C41, C55).
      const k = await issued(s, blockedHr, 'LIVENESS-K');
      await requestCorrection(s, blockedHr, k.id);
      await s.ownerWrite("UPDATE employees SET role = 'Employee' WHERE id = $1", [blockedHr.user.id]);
      const i = await s.preparedCertificate(hr, 'LIVENESS-I');
      const double = browser();
      const r = await operationsOnce(s, double);
      expect([r.correction.outcome, r.issuance.outcome]).toEqual(['idle', 'issued']);
      expect(double.rendered).toEqual(['LIVENESS-I']);
      expect(await s.status(i.id)).toBe('Valid');
      expect(await s.status(k.id)).toBe('Invalid'); // never completed by anyone else
      expect((await s.attempts(k.id)).map((x) => x.status)).toEqual(['Issued']); // no correction attempt
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP3-T3/T4: correction KA keeps failing; KB is completed next; KA is attempted again afterwards (not excluded)',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const ka = await issued(s, hr, 'LIVENESS-KA');
      const kb = await issued(s, hr, 'LIVENESS-KB');
      await requestCorrection(s, hr, ka.id);
      await requestCorrection(s, hr, kb.id);
      const double = browser(['LIVENESS-KA']);
      const outcomes = [];
      for (let n = 0; n < 3; n++) outcomes.push((await correctOnce(s, double)).outcome);
      expect(double.rendered, evidence({ outcomes })).toEqual(['LIVENESS-KA', 'LIVENESS-KB', 'LIVENESS-KA']);
      expect(outcomes).toEqual(['not_reactivated', 'reactivated', 'not_reactivated']);
      expect(await s.status(kb.id)).toBe('Valid');
      expect(await s.status(ka.id)).toBe('Invalid');
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP3-T5a: the original issuance attempt does not count as a correction attempt (the cycle starts at the request)',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const ky = await issued(s, hr, 'LIVENESS-KY'); // issued first: the OLDER issuance attempt
      const kx = await issued(s, hr, 'LIVENESS-KX');
      await requestCorrection(s, hr, kx.id); // KX revoked and requested first
      await requestCorrection(s, hr, ky.id);
      const double = browser(['LIVENESS-KX', 'LIVENESS-KY']);
      await correctOnce(s, double);
      // Neither has a correction attempt in its cycle: the existing order (KX revoked first) applies. Counting the
      // issuance attempts would wrongly put KY (older issuance attempt) first.
      expect(double.rendered).toEqual(['LIVENESS-KX']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP3-T5b: the attempts of an earlier correction cycle do not count in a new cycle',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const l = await issued(s, hr, 'LIVENESS-L'); // issued first
      const k = await issued(s, hr, 'LIVENESS-K');
      await requestCorrection(s, hr, k.id);
      expect((await correctOnce(s, browser())).outcome).toBe('reactivated'); // K's first cycle, completed
      await requestCorrection(s, hr, k.id); // K's second cycle, requested before L's
      await requestCorrection(s, hr, l.id);
      const double = browser(['LIVENESS-K', 'LIVENESS-L']);
      await correctOnce(s, double);
      // K's latest attempt (its first cycle's correction) is newer than L's (its issuance), but neither has one in its
      // CURRENT cycle: the existing order applies and K, revoked first, is chosen.
      expect(double.rendered).toEqual(['LIVENESS-K']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP3-T6: the correction whose latest attempt in its cycle is the oldest comes first',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const ka = await issued(s, hr, 'LIVENESS-KA');
      const kb = await issued(s, hr, 'LIVENESS-KB');
      const kc = await issued(s, hr, 'LIVENESS-KC');
      for (const k of [ka, kb, kc]) await requestCorrection(s, hr, k.id);
      const base = (await requestedAt(s, kc.id)).getTime();
      await correctionAttempt(s, kc.id, new Date(base + 1_000)); // oldest
      await correctionAttempt(s, ka.id, new Date(base + 2_000));
      await correctionAttempt(s, kb.id, new Date(base + 3_000)); // newest
      for (let n = 0; n < 3; n++) tick(); // beyond the 10 s spacing after the written attempts
      const double = browser(['LIVENESS-KA', 'LIVENESS-KB', 'LIVENESS-KC']);
      for (let n = 0; n < 3; n++) await correctOnce(s, double);
      expect(double.rendered).toEqual(['LIVENESS-KC', 'LIVENESS-KA', 'LIVENESS-KB']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );

  it(
    'WP3-T7: identical latest attempt times keep the existing order (updated_at, then id)',
    async () => {
      const s = await scenario();
      const hr = await s.hrWithSignature();
      const ka = await issued(s, hr, 'LIVENESS-KA');
      const kb = await issued(s, hr, 'LIVENESS-KB');
      const kc = await issued(s, hr, 'LIVENESS-KC');
      for (const k of [ka, kb, kc]) await requestCorrection(s, hr, k.id);
      const base = (await requestedAt(s, kc.id)).getTime();
      await correctionAttempt(s, kb.id, new Date(base + 2_000));
      await correctionAttempt(s, ka.id, new Date(base + 2_000));
      await correctionAttempt(s, kc.id, new Date(base + 1_000));
      for (let n = 0; n < 3; n++) tick();
      const double = browser(['LIVENESS-KA', 'LIVENESS-KB', 'LIVENESS-KC']);
      for (let n = 0; n < 3; n++) await correctOnce(s, double);
      expect(double.rendered).toEqual(['LIVENESS-KC', 'LIVENESS-KA', 'LIVENESS-KB']);
      await s.invariants();
    },
    LIVENESS_TIMEOUT,
  );
});
