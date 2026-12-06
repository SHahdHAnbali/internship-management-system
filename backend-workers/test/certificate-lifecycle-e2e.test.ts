/// <reference types="vite/client" />
import { env } from 'cloudflare:workers';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { calendarDate } from '../src/domain/training';
import * as activation from '../src/features/certificates/activation';
import { runCertificateOperations } from '../src/features/certificates/issuance/operations';
import type { BrowserRunBinding, CertificatePdfRequest } from '../src/features/certificates/pdf/browserRun';
import { imageSize } from '../src/features/certificates/pdf/imageSize';
import { decodePng } from '../src/features/certificates/pdf/pngPixels';
import { sha256Hex } from '../src/features/certificates/pdf/storage';
import { body, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { buildPdf, type PdfImage } from './pdf-fixtures';
import { newField, seedAssignment, submitApplication } from './seed';
import { uploadSignature } from './signature-fixtures';

/**
 * Phase 5.3-G9: the certificate lifecycle end to end, locally, through the application's own entry points: the API
 * routes (staff and trainee sessions of the test API), the real database (a PostgreSQL database of its own with every
 * constraint, guard, trigger, grant and the ims_app / ims_issuer roles), the evaluation submission that prepares the
 * certificate, the scheduled operations entry point `runCertificateOperations` (correction first, then issuance), the
 * snapshot, the PDF checks (`checkPdf`, the HR signature identity check), the test runtime's local R2 bucket, the
 * issuance and reactivation functions, the notification records, and the access routes.
 *
 * NOT real here, by necessity (see the G9 report): Browser Run. The Workers test runtime cannot start Chrome and the
 * installed Miniflare has no local `quickAction`, so a test double turns the page the application sends into a
 * Chrome-like PDF (pdf-fixtures.ts) that draws the page's real images with their real pixels; the application's own
 * checks then run on it. Real Chrome against the same production code is exercised outside the repository (the G9
 * report). R2 is the runtime's local bucket, not Cloudflare R2. The C8 code gate (HR_SIGNATURE_IMPLEMENTED, false)
 * is lifted for `runCertificateOperations` in this file only, every other activation prerequisite unchanged.
 */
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
const E2E_TIMEOUT = 300_000;
const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
let clock = Date.now();
/** The scheduled invocations' clock: never behind real time, at least 11 s apart (the 10 s rendering spacing). */
const tick = () => (clock = Math.max(clock + 11_000, Date.now()));

/** The Browser Run double (see above): a Chrome-like PDF of the page, its images drawn with their real pixels. */
function browser(): BrowserRunBinding & { pages: number } {
  const double = {
    pages: 0,
    async quickAction(action: 'pdf', request: CertificatePdfRequest): Promise<Response> {
      expect(action).toBe('pdf');
      expect(request.cacheTTL).toBe(0);
      double.pages++;
      const images: PdfImage[] = [];
      for (const m of request.html.matchAll(/<img[^>]*src="data:(image\/(?:png|jpeg));base64,([^"]+)"/g)) {
        const bytes = Uint8Array.from(atob(m[2]!), (c) => c.charCodeAt(0));
        const at = { x: 100 + images.length * 260, y: 500, w: 240, h: 48 };
        if (m[1] === 'image/png') {
          const decoded = await decodePng(bytes).catch(() => null);
          if (decoded) images.push({ width: decoded.width, height: decoded.height, rgba: decoded.rgba, at });
        } else {
          const size = imageSize({ contentType: 'image/jpeg', bytes });
          if (size) images.push({ ...size, jpeg: bytes, at });
        }
      }
      const pdf = await buildPdf({ orientation: request.pdfOptions.landscape ? 'landscape' : 'portrait', images });
      return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
    },
  };
  return double;
}

async function lifecycle() {
  const isolated: IsolatedDatabase = await createIsolatedDatabase();
  const api: TestApi = isolated.api();
  const admin = await signInStaff(api, 'Admin');
  const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);

  // Exactly two active criteria of this database (the R27 rules).
  const criteria: string[] = [];
  for (let i = 0; i < 2; i++) {
    const nameEn = `E2E criterion ${crypto.randomUUID().slice(0, 8)}`;
    const created = await admin.client.post('/api/admin/evaluation-criteria', { nameAr: `معيار ${nameEn}`, nameEn });
    expect(created.status).toBe(201);
    criteria.push((await body<{ id: string }>(created)).id);
  }

  /** A trainee's training through the routes: applied, accepted, ended early, evaluated Very Good and submitted. */
  async function evaluatedTraining(hr: { client: TestClient }, name: string) {
    const mentor = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(trainee.client, (await newField(admin.client)).id, name);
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
    await withDb(
      (c) => c.query('UPDATE trainees SET university = $2 WHERE id = $1', [trainee.user.id, 'جامعة تجريبية']),
      isolated.ownerUrl,
    );
    const saved = await mentor.client.put(`/api/evaluations/${applicationId}/draft`, {
      revision: 0,
      comment: 'تعليق تجريبي للشهادة.',
      hiringRecommendation: 'Yes',
      scores: Object.fromEntries(criteria.map((id) => [id, 4])),
    });
    expect(saved.status).toBe(200);
    const draft = await body<{ revision: number; criteriaVersion: string }>(saved);
    const submitted = await mentor.client.post(`/api/evaluations/${applicationId}/submit`, {
      revision: draft.revision,
      criteriaVersion: draft.criteriaVersion,
    });
    expect(submitted.status).toBe(200);
    const { rows } = await owner((c) =>
      c.query<{ id: string; status: string; eligible: boolean; missing_items: string[] }>(
        'SELECT id, status, eligible, missing_items FROM certificates WHERE application_id = $1',
        [applicationId],
      ),
    );
    return { applicationId, trainee, mentor, certificate: rows[0]! };
  }

  /** One scheduled invocation of the issuer's operations entry point, at the next test instant. */
  async function operations(b: BrowserRunBinding, files: R2Bucket = bucket) {
    const at = tick();
    const result = await runCertificateOperations(
      { CERTIFICATE_OPERATIONS: 'enabled', ISSUER_DATABASE_URL: isolated.issuerUrl, BROWSER: b, FILES: files },
      { certificateEmails: true, eventEmails: true, databaseUrl: isolated.appUrl },
      () => new Date(at),
    );
    if (result.outcome !== 'done') throw new Error(`operations refused: ${JSON.stringify(result)}`);
    return result;
  }

  const certificateRow = (id: string) =>
    owner((c) =>
      c.query<{
        status: string;
        visibility: string | null;
        verification_code: string | null;
        pdf_storage_key: string | null;
        pdf_sha256: string | null;
        pdf_size_bytes: number | null;
      }>(
        'SELECT status, visibility, verification_code, pdf_storage_key, pdf_sha256, pdf_size_bytes FROM certificates WHERE id = $1',
        [id],
      ),
    ).then((r) => r.rows[0]!);
  const attempts = (id: string) =>
    owner((c) =>
      c.query<{ status: string; reason: string | null; storage_key: string }>(
        'SELECT status, reason, storage_key FROM certificate_pdf_attempts WHERE certificate_id = $1 ORDER BY created_at, id',
        [id],
      ),
    ).then((r) => r.rows);
  const notices = (id: string) =>
    owner((c) =>
      c.query<{ kind: string }>(
        'SELECT kind FROM certificate_notifications WHERE certificate_id = $1 ORDER BY created_at, id',
        [id],
      ),
    ).then((r) => r.rows.map((n) => n.kind));
  /** The stored object matches what the database recorded (size, SHA-256), and it is a PDF. */
  async function storedPdf(key: string, sha256: string, size: number) {
    const object = await bucket.get(key);
    expect(object).not.toBeNull();
    const bytes = new Uint8Array(await object!.arrayBuffer());
    expect(bytes.length).toBe(size);
    expect(await sha256Hex(bytes)).toBe(sha256);
    expect(new TextDecoder('latin1').decode(bytes.subarray(0, 5))).toBe('%PDF-');
    return bytes;
  }
  return { api, admin, owner, evaluatedTraining, operations, certificateRow, attempts, notices, storedPdf };
}

const verify = (api: TestApi, code: string) =>
  api.client().get(`/api/public/certificate-verification?code=${encodeURIComponent(code)}`);

describe('certificate lifecycle end to end (local; Browser Run is a test double)', () => {
  it(
    'A + D: evaluation submitted → Preparing → issued Valid with a verified stored PDF → private, then public, access',
    async () => {
      expect(activation.HR_SIGNATURE_IMPLEMENTED).toBe(false); // the production gate itself is unchanged
      const l = await lifecycle();
      const hr = await signInStaff(l.api, 'HR');
      await uploadSignature(hr.client); // C8: the responsible HR's own signature, through the HR route
      const t = await l.evaluatedTraining(hr, 'متدربة تجريبية (E2E)');
      expect(t.certificate).toMatchObject({ status: 'Preparing', eligible: true, missing_items: [] }); // C1–C3

      const b = browser();
      const run = await l.operations(b);
      expect(run.correction.outcome).toBe('idle'); // no correction pending: the issuance proceeds in the same run
      expect(run.issuance).toMatchObject({ outcome: 'issued', certificateId: t.certificate.id });
      expect(b.pages).toBe(1);

      const issued = await l.certificateRow(t.certificate.id);
      expect(issued).toMatchObject({ status: 'Valid', visibility: 'Private' });
      expect(await l.attempts(t.certificate.id)).toEqual([
        { status: 'Issued', reason: null, storage_key: issued.pdf_storage_key },
      ]);
      const pdf = await l.storedPdf(issued.pdf_storage_key!, issued.pdf_sha256!, issued.pdf_size_bytes!);
      expect(await l.notices(t.certificate.id)).toEqual(['CertificateReady']); // once
      expect((await l.operations(browser())).issuance.outcome).toBe('idle'); // never issued twice

      // D: Private (C11). The owner reads it; the public, staff and another trainee do not.
      const own = await t.trainee.client.get(`/api/trainee/certificates/${t.certificate.id}/pdf`);
      expect(own.status).toBe(200);
      expect(new Uint8Array(await own.arrayBuffer())).toEqual(pdf);
      expect(await body(await verify(l.api, issued.verification_code!))).toEqual({ state: 'unavailable' });
      const stranger = await signInTrainee(l.api);
      expect((await stranger.client.get(`/api/trainee/certificates/${t.certificate.id}/pdf`)).status).toBe(404);
      expect((await hr.client.get(`/api/trainee/certificates/${t.certificate.id}/pdf`)).status).toBe(403);

      // D: Public (C10, C12): verification and the same stored PDF, without signing in; no private detail exposed.
      const published = await t.trainee.client.put(`/api/trainee/certificates/${t.certificate.id}/visibility`, {
        visibility: 'Public',
      });
      expect(published.status).toBe(200);
      const publicView = await body<Record<string, unknown>>(await verify(l.api, issued.verification_code!));
      expect(publicView).toMatchObject({ state: 'valid', code: issued.verification_code });
      expect(JSON.stringify(publicView)).not.toMatch(/pdf_storage_key|storageKey|sha256|signature|hr_id/i);
      const publicPdf = await l.api
        .client()
        .get(`/api/public/certificate-verification/pdf?code=${encodeURIComponent(issued.verification_code!)}`);
      expect(publicPdf.status).toBe(200);
      expect(new Uint8Array(await publicPdf.arrayBuffer())).toEqual(pdf);
    },
    E2E_TIMEOUT,
  );

  it(
    'B + D: revoked and corrected by the responsible HR; the correction renders before a ready issuance; reactivated once',
    async () => {
      const l = await lifecycle();
      const hr = await signInStaff(l.api, 'HR');
      await uploadSignature(hr.client);
      const k = await l.evaluatedTraining(hr, 'متدرب للتصحيح (E2E)');
      expect((await l.operations(browser())).issuance).toMatchObject({
        outcome: 'issued',
        certificateId: k.certificate.id,
      });
      const before = await l.certificateRow(k.certificate.id);
      await k.trainee.client.put(`/api/trainee/certificates/${k.certificate.id}/visibility`, { visibility: 'Public' });

      // D: only the current responsible HR may revoke or request a correction.
      const otherHr = await signInStaff(l.api, 'HR');
      expect(
        (await otherHr.client.post(`/api/hr/certificates/${k.certificate.id}/revoke`, { reason: 'x' })).status,
      ).toBe(404);
      expect((await k.trainee.client.post(`/api/hr/certificates/${k.certificate.id}/correction`)).status).toBe(403);

      const revoked = await hr.client.post(`/api/hr/certificates/${k.certificate.id}/revoke`, { reason: 'خطأ تجريبي' });
      expect(revoked.status).toBe(200);
      expect((await l.certificateRow(k.certificate.id)).status).toBe('Invalid');
      expect(await body(await verify(l.api, before.verification_code!))).toMatchObject({ state: 'invalid' }); // C16
      expect((await k.trainee.client.get(`/api/trainee/certificates/${k.certificate.id}/pdf`)).status).not.toBe(200); // C17
      expect((await hr.client.post(`/api/hr/certificates/${k.certificate.id}/correction`)).status).toBe(200);
      const { rows: events } = await l.owner((c) =>
        c.query<{ kind: string }>(
          'SELECT kind FROM certificate_lifecycle_events WHERE certificate_id = $1 ORDER BY occurred_at, id',
          [k.certificate.id],
        ),
      );
      expect(events.map((e) => e.kind)).toEqual(['Revoked', 'CorrectionRequested']);

      // A new certificate becomes ready meanwhile: the correction gets the run's rendering first (WP3).
      const i = await l.evaluatedTraining(hr, 'متدرب جديد (E2E)');
      const b = browser();
      const first = await l.operations(b);
      expect(first.correction).toEqual({ outcome: 'reactivated', certificateId: k.certificate.id });
      expect(first.issuance).toEqual({ outcome: 'throttled', retryAfterSeconds: 10 }); // the 10 s spacing kept
      expect(b.pages).toBe(1);

      const after = await l.certificateRow(k.certificate.id);
      expect(after).toMatchObject({
        status: 'Valid',
        verification_code: before.verification_code,
        visibility: 'Public',
      });
      expect(after.pdf_storage_key).not.toBe(before.pdf_storage_key);
      await l.storedPdf(after.pdf_storage_key!, after.pdf_sha256!, after.pdf_size_bytes!);
      expect(await bucket.head(before.pdf_storage_key!)).not.toBeNull(); // C36: the earlier PDF is kept
      expect((await l.attempts(k.certificate.id)).map((a) => a.status)).toEqual(['Issued', 'Issued']);
      expect(await l.notices(k.certificate.id)).toEqual(['CertificateReady', 'CertificateReactivated']); // once each
      expect(await body(await verify(l.api, before.verification_code!))).toMatchObject({ state: 'valid' });

      const second = await l.operations(browser());
      expect(second.correction.outcome).toBe('idle');
      expect(second.issuance).toMatchObject({ outcome: 'issued', certificateId: i.certificate.id });
    },
    E2E_TIMEOUT,
  );

  it(
    'C: the stored PDF missing at the final verification: nothing published, retried by a later run (WP4-D1), issued once',
    async () => {
      const l = await lifecycle();
      const hr = await signInStaff(l.api, 'HR');
      await uploadSignature(hr.client);
      const t = await l.evaluatedTraining(hr, 'متدرب لإعادة المحاولة (E2E)');
      let heads = 0;
      const vanishing = {
        put: bucket.put.bind(bucket),
        get: bucket.get.bind(bucket),
        head: async (key: string) => (++heads === 2 ? null : bucket.head(key)), // gone at the final check
      } as unknown as R2Bucket;
      const failed = await l.operations(browser(), vanishing);
      expect(failed.issuance).toMatchObject({ outcome: 'not_issued', reason: 'storage.missing' });
      const pending = await l.certificateRow(t.certificate.id);
      expect(pending).toMatchObject({
        status: 'Preparing',
        pdf_storage_key: null,
        verification_code: expect.any(String),
      });
      expect(await body(await verify(l.api, pending.verification_code!))).toEqual({ state: 'unavailable' }); // nothing public
      expect(await l.notices(t.certificate.id)).toEqual([]);

      const retried = await l.operations(browser());
      expect(retried.issuance).toMatchObject({ outcome: 'issued', certificateId: t.certificate.id });
      const issued = await l.certificateRow(t.certificate.id);
      await l.storedPdf(issued.pdf_storage_key!, issued.pdf_sha256!, issued.pdf_size_bytes!);
      const history = await l.attempts(t.certificate.id);
      expect(history.map((a) => [a.status, a.reason])).toEqual([
        ['Unreferenced', 'storage.missing'],
        ['Issued', null],
      ]);
      expect(history[1]!.storage_key).toBe(issued.pdf_storage_key);
      expect(await l.notices(t.certificate.id)).toEqual(['CertificateReady']);
    },
    E2E_TIMEOUT,
  );
});
