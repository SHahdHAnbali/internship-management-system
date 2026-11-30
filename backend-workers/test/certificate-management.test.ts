import { env } from 'cloudflare:workers';
import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CERTIFICATE_SETTINGS } from '../src/domain/certificateTemplate';
import { calendarDate } from '../src/domain/training';
import { newVerificationCode } from '../src/features/certificates/issuance/verification';
import { CERTIFICATE_PDF_PREFIX, sha256Hex } from '../src/features/certificates/pdf/storage';
import { prepareCertificate } from '../src/features/certificates/preparation';
import type { Queryable } from '../src/db';
import { setRole, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { signatoryFor } from './signature-fixtures';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2H: revocation, the correction request and reactivation by the current responsible HR, through
 * the API and as the real least-privilege roles, on a database of its own with synthetic people only. Certificates are
 * issued through the database path of the issuance (claim as ims_app, PDF in the local R2 test bucket, function as
 * ims_issuer); the correction's rendering is tested in certificate-issuance.test.ts.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let reactivating: TestApi;
let admin: { client: TestClient; user: { id: string } };
const bucket = (env as unknown as { FILES: R2Bucket }).FILES;
const VERIFY = '/api/public/certificate-verification';
const DECIDED = { certificateReactivation: { ownerDecisions: ['reactivationEmail'] } };

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
  // The same database with reactivation activated (as the owner decisions would): tests only.
  reactivating = isolated.api(DECIDED);
  admin = await signInStaff(api, 'Admin');
});

const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
const ownerWrite = (sql: string, params: unknown[] = []) =>
  owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(sql, params);
    await c.query('COMMIT');
  });
async function attempt(url: string, sql: string, params: unknown[], actor: [string, string] = ['System', '']) {
  try {
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', $1, true), set_config('ims.actor_id', $2, true)", actor);
      await c.query(sql, params);
      await c.query('COMMIT');
    }, url);
    return 'accepted';
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    return `${e.code}${e.constraint ? ` ${e.constraint}` : ''}`;
  }
}
const outcome = (url: string, sql: string, params: unknown[], actor: [string, string]) =>
  withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', $1, true), set_config('ims.actor_id', $2, true)", actor);
    const { rows } = await c.query<{ o: string }>(sql, params);
    await c.query('COMMIT');
    return rows[0]!.o;
  }, url);
const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

type Staff = Awaited<ReturnType<typeof signInStaff>>;
interface Issued {
  id: string;
  applicationId: string;
  code: string;
  trainee: Awaited<ReturnType<typeof signInTrainee>>;
  mentor: Staff;
  hr: Staff;
}

/** An issued certificate of an eligible training (synthetic), its PDF in the local R2 bucket. */
async function issued(): Promise<Issued> {
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const trainee = await signInTrainee(api);
  const applicationId = await submitApplication(
    trainee.client,
    (await newField(admin.client)).id,
    'PRIVATE-NAME Synthetic',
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
  expect(
    (await hr.client.post(`/api/hr/assignments/${assignmentId}/complete`, { endDate: today(), reason: 'Synthetic' }))
      .status,
  ).toBe(200);
  await ownerWrite("UPDATE employees SET full_name = 'Synthetic Mentor' WHERE id = $1", [mentor.user.id]);
  await owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    const id = crypto.randomUUID();
    await c.query(
      `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version, created_at, updated_at)
       VALUES ($1, $2, $3, 'Draft', 'PRIVATE-COMMENT synthetic', 'Yes', 1, now(), now())`,
      [id, applicationId, assignmentId],
    );
    await c.query(
      "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
      [id, mentor.user.id],
    );
    await c.query('COMMIT');
  });
  await withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    expect(await prepareCertificate(c as unknown as Queryable, applicationId, new Date())).toBe('created');
    await c.query('COMMIT');
  }, isolated.appUrl);
  const { rows } = await owner((c) =>
    c.query<{ id: string }>('SELECT id FROM certificates WHERE application_id = $1', [applicationId]),
  );
  const id = rows[0]!.id;
  const code = newVerificationCode();
  const attemptId = crypto.randomUUID();
  const key = `${CERTIFICATE_PDF_PREFIX}${id}/${crypto.randomUUID()}.pdf`;
  await withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [id, code]);
    await c.query(
      "INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at) VALUES ($1, $2, $3, 'Pending', now())",
      [attemptId, id, key],
    );
    await c.query('COMMIT');
  }, isolated.appUrl);
  const bytes = new TextEncoder().encode(`%PDF-1.4\n% synthetic ${id}\n${'x'.repeat(2048)}\n%%EOF`);
  const sha256 = await sha256Hex(bytes);
  await bucket.put(key, bytes, {
    sha256,
    httpMetadata: { contentType: 'application/pdf' },
    customMetadata: { certificateId: id, sha256 },
  });
  const [hrId, signatureId] = await signatoryFor(applicationId, isolated.ownerUrl);
  expect(
    await outcome(
      isolated.issuerUrl,
      'SELECT ims_issue_certificate($1, $2, $3, $4, NULL, $5, $6, $7, now(), $8, $9) AS o',
      [
        id,
        attemptId,
        'ar',
        JSON.stringify(DEFAULT_CERTIFICATE_SETTINGS),
        assignmentId,
        sha256,
        bytes.length,
        hrId,
        signatureId,
      ],
      ['System', ''],
    ),
  ).toBe('issued');
  return { id, applicationId, code, trainee, mentor, hr };
}

const record = (id: string) =>
  owner((c) => c.query('SELECT * FROM certificates WHERE id = $1', [id])).then(
    (r) => r.rows[0] as Record<string, unknown>,
  );
const events = (id: string) =>
  owner((c) =>
    c.query<{ kind: string; hr_id: string; reason: string | null; pdf_storage_key: string | null }>(
      'SELECT kind, hr_id, reason, pdf_storage_key FROM certificate_lifecycle_events WHERE certificate_id = $1 ORDER BY occurred_at, id',
      [id],
    ),
  ).then((r) => r.rows);
/** The authoritative records a certificate is built from: never written by certificate management (C32–C34). */
const sources = (applicationId: string) =>
  owner((c) =>
    c.query(
      `SELECT to_jsonb(a) AS application, to_jsonb(t) AS trainee,
              (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM assignments s WHERE s.application_id = a.id) AS assignments,
              (SELECT to_jsonb(e) FROM evaluations e WHERE e.application_id = a.id) AS evaluation,
              (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.id) FROM evaluation_scores x JOIN evaluations e ON e.id = x.evaluation_id
                WHERE e.application_id = a.id) AS scores
         FROM training_applications a JOIN trainees t ON t.id = a.trainee_id WHERE a.id = $1`,
      [applicationId],
    ),
  ).then((r) => r.rows[0]);
const revoke = (client: TestClient, id: string, body: unknown = { reason: 'Synthetic error in the certificate' }) =>
  client.post(`/api/hr/certificates/${id}/revoke`, body);
const publish = (t: Issued) =>
  t.trainee.client.put(`/api/trainee/certificates/${t.id}/visibility`, { visibility: 'Public' });
const shape = async (response: Response) => {
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (body) delete body['traceId'];
  return { status: response.status, body };
};

describe('who may manage a certificate: the current responsible HR only (C16, C55)', () => {
  let t: Issued;
  beforeAll(async () => {
    t = await issued();
  });

  it('the responsible HR lists it without its content; other HR, the Admin, the mentor and the trainee cannot', async () => {
    const list = (await (await t.hr.client.get('/api/hr/certificates')).json()) as Record<string, unknown>[];
    const mine = list.find((x) => x['id'] === t.id)!;
    expect(Object.keys(mine).sort()).toEqual([
      'actions',
      'applicationId',
      'correctedFields',
      'correctionRequested',
      'fieldName',
      'id',
      'issuedAt',
      'lastEvent',
      'reactivationActive',
      'status',
      'traineeName',
    ]);
    expect(mine).toMatchObject({
      status: 'Valid',
      correctionRequested: false,
      lastEvent: null,
      actions: { revoke: true, requestCorrection: false, reactivate: false },
      reactivationActive: false,
    });
    expect(JSON.stringify(list)).not.toMatch(
      /PRIVATE-COMMENT|certificates\/|[0-9a-f]{64}|Private|Public|VeryGood|Excellent/,
    );
    expect(JSON.stringify(list)).not.toContain(t.code);
    const otherHr = await signInStaff(api, 'HR');
    expect(await (await otherHr.client.get('/api/hr/certificates')).json()).toEqual([]);
    for (const client of [admin.client, t.mentor.client, t.trainee.client]) {
      expect((await client.get('/api/hr/certificates')).status).toBe(403);
      expect((await revoke(client, t.id)).status).toBe(403);
    }
    expect((await api.client().get('/api/hr/certificates')).status).toBe(401);
    // Another HR: the same 404 as for a certificate that does not exist; forged ids in the body are refused.
    expect(await shape(await revoke(otherHr.client, t.id))).toEqual(
      await shape(await revoke(otherHr.client, crypto.randomUUID())),
    );
    expect((await revoke(otherHr.client, t.id, { reason: 'x', hrId: t.hr.user.id })).status).toBe(400);
    expect(
      (
        await otherHr.client.request(
          'POST',
          `/api/hr/certificates/${t.id}/revoke?hrId=${t.hr.user.id}`,
          { reason: 'x' },
          { 'x-user-id': t.hr.user.id, 'x-role': 'HR' },
        )
      ).status,
    ).toBe(404);
    expect((await record(t.id))['status']).toBe('Valid');
  });

  it('after an Admin appoints a new responsible HR, only the new one may act; the previous one gets 404', async () => {
    const next = await signInStaff(api, 'HR');
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, { hrId: next.user.id }))
        .status,
    ).toBeLessThan(300);
    expect((await revoke(t.hr.client, t.id)).status).toBe(404);
    expect(await (await t.hr.client.get('/api/hr/certificates')).json()).toEqual([]);
    expect((await revoke(next.client, t.id)).status).toBe(200);
    expect((await record(t.id))['status']).toBe('Invalid');
    // C55: a responsible HR who no longer holds the HR role cannot act, and nobody acts in their place.
    await setRole(next.email, 'Employee', isolated.ownerUrl);
    const asEmployee = await signInStaff(api, 'Employee', next.email);
    expect((await asEmployee.client.post(`/api/hr/certificates/${t.id}/correction`)).status).toBe(403);
    expect(
      await outcome(
        isolated.appUrl,
        'SELECT ims_request_certificate_correction($1, $2, now()) AS o',
        [t.id, next.user.id],
        ['Staff', next.user.id],
      ),
    ).toBe('not_found');
    expect((await events(t.id)).map((e) => e.kind)).toEqual(['Revoked']);
  });

  it('a responsibility change racing a revocation: the database serializes them; never both old and new HR', async () => {
    const u = await issued();
    const next = await signInStaff(api, 'HR');
    const [appointed, revoked] = await Promise.all([
      admin.client.put(`/api/admin/accepted-trainees/${u.applicationId}/responsible-hr`, { hrId: next.user.id }),
      revoke(u.hr.client, u.id),
    ]);
    expect(appointed.status).toBeLessThan(300);
    // Either the old HR revoked before the appointment, or the appointment came first and the old HR got 404.
    expect([200, 404]).toContain(revoked.status);
    const status = (await record(u.id))['status'];
    expect(status).toBe(revoked.status === 200 ? 'Invalid' : 'Valid');
    const history = await events(u.id);
    expect(history.length).toBe(revoked.status === 200 ? 1 : 0);
    if (history[0]) expect(history[0].hr_id).toBe(u.hr.user.id);
  });
});

describe('revocation (C16, C17, C24, C36, C64)', () => {
  it('needs a reason; revokes atomically, once; keeps every PDF, the code, the design and the visibility; blocks every download', async () => {
    const t = await issued();
    expect((await publish(t)).status).toBe(200);
    const before = await record(t.id);
    const sourcesBefore = await sources(t.applicationId);
    for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 'x'.repeat(2001) }, null]) {
      expect((await revoke(t.hr.client, t.id, body)).status).toBe(400);
    }
    expect((await record(t.id))['status']).toBe('Valid');

    const results = await Promise.all(Array.from({ length: 5 }, () => revoke(t.hr.client, t.id)));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]); // idempotent answers
    const after = await record(t.id);
    expect({ ...after, status: before['status'], updated_at: before['updated_at'] }).toEqual(before);
    expect(after['status']).toBe('Invalid');
    expect(after['visibility']).toBe('Public');
    const history = await events(t.id);
    expect(history).toEqual([
      { kind: 'Revoked', hr_id: t.hr.user.id, reason: 'Synthetic error in the certificate', pdf_storage_key: null },
    ]);
    expect(await bucket.head(after['pdf_storage_key'] as string)).not.toBeNull(); // the PDF stays stored
    expect(await sources(t.applicationId)).toEqual(sourcesBefore);

    // Public verification: Invalid, code only, no PDF; the trainee sees Invalid and cannot download or switch.
    const verification = await api.client().get(`${VERIFY}?code=${t.code}`);
    expect(await verification.json()).toEqual({ state: 'invalid', code: t.code });
    expect(verification.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect((await api.client().get(`${VERIFY}/pdf?code=${t.code}`)).status).toBe(404);
    expect((await t.trainee.client.get(`/api/trainee/certificates/${t.id}/pdf`)).status).toBe(404);
    const list = (await (await t.trainee.client.get('/api/trainee/certificates')).json()) as { status: string }[];
    expect(list.map((x) => x.status)).toEqual(['Invalid']);
    expect(
      (await t.trainee.client.put(`/api/trainee/certificates/${t.id}/visibility`, { visibility: 'Private' })).status,
    ).toBe(404);
    // A Private, Invalid certificate stays unavailable to the public (C16: revocation does not override C11).
    const p = await issued();
    expect((await revoke(p.hr.client, p.id)).status).toBe(200);
    expect(await (await api.client().get(`${VERIFY}?code=${p.code}`)).json()).toEqual({ state: 'unavailable' });
    // No e-mail of any kind.
    expect(api.emails.sent.filter((m) => /certificate|شهادة/i.test(`${m.subject} ${m.textBody}`))).toEqual([]);
  });
});

describe('correction request and reactivation (C18, C19, C20, C32–C35)', () => {
  it('a correction is requested only for an Invalid certificate, once; no source record is written', async () => {
    const t = await issued();
    const sourcesBefore = await sources(t.applicationId);
    expect((await t.hr.client.post(`/api/hr/certificates/${t.id}/correction`)).status).toBe(409); // still Valid
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect((await t.hr.client.post(`/api/hr/certificates/${t.id}/correction`, { grade: 'Excellent' })).status).toBe(
      400,
    );
    expect((await t.hr.client.post(`/api/hr/certificates/${t.id}/correction`)).status).toBe(200);
    const again = await t.hr.client.post(`/api/hr/certificates/${t.id}/correction`);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe('certificate.already_requested');
    expect((await events(t.id)).map((e) => e.kind)).toEqual(['Revoked', 'CorrectionRequested']);
    expect(await sources(t.applicationId)).toEqual(sourcesBefore);
    const listed = ((await (await t.hr.client.get('/api/hr/certificates')).json()) as Record<string, unknown>[]).find(
      (x) => x['id'] === t.id,
    );
    expect(listed).toMatchObject({ status: 'Invalid', correctionRequested: true });
    // While a correction is requested, a reactivation without it is refused (it completes with the corrected PDF).
    const hr = reactivating.client();
    hr.cookies.set('ims.session', t.hr.client.cookies.get('ims.session')!);
    const refused = await hr.post(`/api/hr/certificates/${t.id}/reactivate`);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe('certificate.correction_pending');
    expect((await record(t.id))['status']).toBe('Invalid');
  });

  it('reactivation is refused while not activated (C20), whoever asks', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    const response = await t.hr.client.post(`/api/hr/certificates/${t.id}/reactivate`);
    expect(response.status).toBe(503);
    expect(((await response.json()) as { code: string }).code).toBe('certificate.reactivation_disabled');
    expect((await record(t.id))['status']).toBe('Invalid');
  });

  it('activated: reactivation without a correction keeps the same id, code, PDF, design, language and visibility', async () => {
    const t = await issued();
    expect((await publish(t)).status).toBe(200);
    const issuedRecord = await record(t.id);
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    const hr = reactivating.client();
    hr.cookies.set('ims.session', t.hr.client.cookies.get('ims.session')!);
    const response = await hr.post(`/api/hr/certificates/${t.id}/reactivate`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: t.id, status: 'Valid' });
    const after = await record(t.id);
    expect({ ...after, updated_at: issuedRecord['updated_at'] }).toEqual(issuedRecord);
    expect((await events(t.id)).map((e) => [e.kind, e.hr_id, e.pdf_storage_key])).toEqual([
      ['Revoked', t.hr.user.id, null],
      ['Reactivated', t.hr.user.id, issuedRecord['pdf_storage_key']],
    ]);
    // C65: the next public request shows Valid again, with the same PDF.
    expect(((await (await api.client().get(`${VERIFY}?code=${t.code}`)).json()) as { state: string }).state).toBe(
      'valid',
    );
    expect((await api.client().get(`${VERIFY}/pdf?code=${t.code}`)).status).toBe(200);
    expect((await hr.post(`/api/hr/certificates/${t.id}/reactivate`)).status).toBe(200); // repeated: no change
    expect((await events(t.id)).length).toBe(2);
  });

  it('activated: a reactivation whose stored PDF no longer matches is refused and nothing changes', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    await bucket.put((await record(t.id))['pdf_storage_key'] as string, new TextEncoder().encode('%PDF-1.4 TAMPERED'));
    const hr = reactivating.client();
    hr.cookies.set('ims.session', t.hr.client.cookies.get('ims.session')!);
    const response = await hr.post(`/api/hr/certificates/${t.id}/reactivate`);
    expect(response.status).toBe(503);
    expect((await record(t.id))['status']).toBe('Invalid');
  });
});

describe('database protections (real roles)', () => {
  let t: Issued;
  beforeAll(async () => {
    t = await issued();
  });

  it('no direct write: not the status, not an event, not by the owner outside a function; events never change', async () => {
    const hr: [string, string] = ['Staff', t.hr.user.id];
    for (const sql of [
      "UPDATE certificates SET status = 'Invalid' WHERE id = $1",
      `INSERT INTO certificate_lifecycle_events (id, certificate_id, kind, hr_id, reason, occurred_at)
       SELECT gen_random_uuid(), c.id, 'Revoked', a.decided_by_id, 'x', now() FROM certificates c
         JOIN training_applications a ON a.id = c.application_id WHERE c.id = $1`,
    ]) {
      expect(await attempt(isolated.appUrl, sql, [t.id], hr)).toBe('42501');
      expect(await attempt(isolated.issuerUrl, sql, [t.id])).toBe('42501');
    }
    expect(await attempt(isolated.ownerUrl, "UPDATE certificates SET status = 'Invalid' WHERE id = $1", [t.id])).toBe(
      '23001 certificates_valid_immutable',
    );
    const withFlag = await owner(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query("SELECT set_config('ims.certificate_lifecycle', $1::text, true)", [t.id]);
        await c.query("UPDATE certificates SET status = 'Invalid', language = 'en' WHERE id = $1", [t.id]);
        return 'accepted';
      } catch (error) {
        return (error as { constraint?: string }).constraint;
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(withFlag).toBe('certificates_valid_immutable');
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect(
      await attempt(
        isolated.ownerUrl,
        "UPDATE certificate_lifecycle_events SET reason = 'changed' WHERE certificate_id = $1",
        [t.id],
      ),
    ).toBe('23001 certificate_lifecycle_events_immutable');
    expect(
      await attempt(isolated.ownerUrl, 'DELETE FROM certificate_lifecycle_events WHERE certificate_id = $1', [t.id]),
    ).toMatch(/^23001/);
    // A Preparing certificate can never be revoked; an Invalid one can never be issued over.
    expect(await attempt(isolated.ownerUrl, "UPDATE certificates SET status = 'Valid' WHERE id = $1", [t.id])).toBe(
      '23001 certificates_valid_immutable',
    );
  });

  it('the functions: actor must be the HR passed (audit), the HR must be responsible; roles and PUBLIC cannot overreach', async () => {
    const u = await issued();
    const other = await signInStaff(api, 'HR');
    const revokeSql = 'SELECT ims_revoke_certificate($1, $2, $3, now()) AS o';
    // ims_app claiming the responsible HR's id with another actor: refused; as another HR: not_found.
    expect(await attempt(isolated.appUrl, revokeSql, [u.id, u.hr.user.id, 'x'], ['Staff', other.user.id])).toBe(
      '42501 certificates_management_actor',
    );
    expect(await attempt(isolated.appUrl, revokeSql, [u.id, u.hr.user.id, 'x'], ['System', ''])).toBe(
      '42501 certificates_management_actor',
    );
    expect(await outcome(isolated.appUrl, revokeSql, [u.id, other.user.id, 'x'], ['Staff', other.user.id])).toBe(
      'not_found',
    );
    expect(await attempt(isolated.appUrl, revokeSql, [u.id, u.hr.user.id, '  '], ['Staff', u.hr.user.id])).toBe(
      '23001 certificates_revocation_values',
    );
    // ims_issuer cannot revoke or manage; ims_app cannot complete a correction.
    expect(await attempt(isolated.issuerUrl, revokeSql, [u.id, u.hr.user.id, 'x'], ['Staff', u.hr.user.id])).toBe(
      '42501',
    );
    expect(
      await attempt(
        isolated.appUrl,
        'SELECT ims_reactivate_certificate_with_pdf($1, gen_random_uuid(), $2, 2048, now())',
        [u.id, 'a'.repeat(64)],
      ),
    ).toBe('42501');
    expect((await record(u.id))['status']).toBe('Valid');

    const { rows } = await owner((c) =>
      c.query<{ role: string; functions: string[] | null }>(
        `SELECT r.role, (SELECT array_agg(p.proname::text ORDER BY p.proname) FROM pg_proc p
                           JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
                          WHERE has_function_privilege(r.role, p.oid, 'EXECUTE')
                            AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                                             WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS functions
           FROM unnest(ARRAY['ims_app', 'ims_issuer']) AS r(role) ORDER BY 1`,
      ),
    );
    expect(rows).toEqual([
      {
        role: 'ims_app',
        functions: [
          'ims_hr_signature_own_image', // C8 / D1: the session's own HR actor's current signature only
          'ims_reactivate_certificate',
          'ims_request_certificate_correction',
          'ims_reset_certificate_correction',
          'ims_revoke_certificate',
          'ims_save_certificate_correction',
          'ims_set_certificate_visibility',
        ],
      },
      {
        role: 'ims_issuer',
        // C8 / D1: the bytes of the one signature version an active claim or correction needs.
        functions: ['ims_certificate_signature_image', 'ims_issue_certificate', 'ims_reactivate_certificate_with_pdf'],
      },
    ]);
    const { rows: internal } = await owner((c) =>
      c.query<{ proname: string; prosecdef: boolean; config: string[] }>(
        `SELECT proname, prosecdef, proconfig AS config FROM pg_proc
          WHERE proname IN ('ims_revoke_certificate', 'ims_request_certificate_correction', 'ims_reactivate_certificate',
                            'ims_reactivate_certificate_with_pdf', 'ims_certificate_responsible_hr', 'ims_certificate_lock_for_hr')
          ORDER BY proname`,
      ),
    );
    for (const f of internal) expect(f.config, f.proname).toEqual(['search_path=pg_catalog, public, pg_temp']);
    expect(internal.filter((f) => f.prosecdef).map((f) => f.proname)).toEqual([
      'ims_reactivate_certificate',
      'ims_reactivate_certificate_with_pdf',
      'ims_request_certificate_correction',
      'ims_revoke_certificate',
    ]);
  });
});

describe('audit (C23): the operation, actor and time; never the reason or any content', () => {
  it('the Admin viewer shows each management event by kind and actor only', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id, { reason: 'PRIVATE-REASON synthetic detail' })).status).toBe(200);
    expect((await t.hr.client.post(`/api/hr/certificates/${t.id}/correction`)).status).toBe(200);
    const response = await admin.client.get('/api/admin/audit-logs?table=certificate_lifecycle_events');
    expect(response.status).toBe(200);
    const page = (await response.json()) as {
      entries: { actorType: string; actorId: string; description: { event: string } }[];
    };
    const mine = page.entries.filter((e) => e.actorId === t.hr.user.id);
    expect(mine.map((e) => [e.actorType, e.description.event]).sort()).toEqual([
      ['Staff', 'certificateLifecycle.correctionRequested'],
      ['Staff', 'certificateLifecycle.revoked'],
    ]);
    const text = JSON.stringify(page);
    expect(text).not.toMatch(/PRIVATE-REASON|PRIVATE-COMMENT|PRIVATE-NAME|certificates\//);
    expect(text).not.toContain(t.code);
    // The certificate records themselves stay hidden from the Admin viewer.
    expect((await admin.client.get('/api/admin/audit-logs?table=certificates')).status).toBe(400);
  });
});

describe('C80: certificate-only manual corrections of the seven printed values', () => {
  const correct = (client: TestClient, id: string, body: unknown) =>
    client.post(`/api/hr/certificates/${id}/corrections`, body);
  const ALL = {
    traineeName: '  سارة Ahmad المُصحَّحة (synthetic)  ',
    university: 'Synthetic University — Corrected',
    field: 'تطوير الويب Corrected',
    startDate: '2026-06-02',
    endDate: '2026-08-30',
    agreedHours: 180,
    finalMentorName: 'Corrected Mentor (synthetic)',
  };
  const corrections = (id: string) =>
    owner((c) =>
      c.query(
        'SELECT trainee_name, university, field_name, start_date::text, end_date::text, agreed_hours, final_mentor_name, hr_id FROM certificate_corrections WHERE certificate_id = $1 ORDER BY created_at, id',
        [id],
      ),
    ).then((r) => r.rows);

  it('only while Invalid; all seven in one save, stored apart, trimmed and exact; nothing rendered; the source records untouched', async () => {
    const t = await issued();
    expect((await correct(t.hr.client, t.id, ALL)).status).toBe(409); // still Valid
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    const sourcesBefore = await sources(t.applicationId);
    const { rows: attemptsBefore } = await owner((c) =>
      c.query('SELECT count(*)::int AS n FROM certificate_pdf_attempts WHERE certificate_id = $1', [t.id]),
    );
    const objectsBefore = (await bucket.list({ prefix: `${CERTIFICATE_PDF_PREFIX}${t.id}/` })).objects.length;
    const response = await correct(t.hr.client, t.id, ALL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: t.id,
      status: 'Invalid',
      correctedFields: ['traineeName', 'university', 'field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName'],
    });
    expect(await corrections(t.id)).toEqual([
      {
        trainee_name: 'سارة Ahmad المُصحَّحة (synthetic)',
        university: 'Synthetic University — Corrected',
        field_name: 'تطوير الويب Corrected',
        start_date: '2026-06-02',
        end_date: '2026-08-30',
        agreed_hours: 180,
        final_mentor_name: 'Corrected Mentor (synthetic)',
        hr_id: t.hr.user.id,
      },
    ]);
    expect(await sources(t.applicationId)).toEqual(sourcesBefore);
    expect((await record(t.id))['status']).toBe('Invalid');
    const { rows: attemptsAfter } = await owner((c) =>
      c.query('SELECT count(*)::int AS n FROM certificate_pdf_attempts WHERE certificate_id = $1', [t.id]),
    );
    expect(attemptsAfter).toEqual(attemptsBefore);
    expect((await bucket.list({ prefix: `${CERTIFICATE_PDF_PREFIX}${t.id}/` })).objects.length).toBe(objectsBefore);
    // The correction is the Phase 2H request: a reactivation without it is refused, the list says so (names only).
    expect((await events(t.id)).map((e) => e.kind)).toEqual(['Revoked', 'CorrectionRequested']);
    const listed = ((await (await t.hr.client.get('/api/hr/certificates')).json()) as Record<string, unknown>[]).find(
      (x) => x['id'] === t.id,
    )!;
    expect(listed['correctedFields']).toEqual([
      'traineeName',
      'university',
      'field',
      'startDate',
      'endDate',
      'agreedHours',
      'finalMentorName',
    ]);
    expect(listed['correctionRequested']).toBe(true);
    expect(JSON.stringify(listed)).not.toMatch(/Corrected|سارة|2026-06-02|180/);
    const hr = reactivating.client();
    hr.cookies.set('ims.session', t.hr.client.cookies.get('ims.session')!);
    expect((await hr.post(`/api/hr/certificates/${t.id}/reactivate`)).status).toBe(409);
  });

  it('later saves change single values (the latest value of each counts); the printed period stays coherent', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect((await correct(t.hr.client, t.id, { agreedHours: 200 })).status).toBe(200);
    expect(
      (await correct(t.hr.client, t.id, { finalMentorName: 'Another Mentor (synthetic)', agreedHours: 210 })).status,
    ).toBe(200);
    expect((await corrections(t.id)).map((r) => [r.agreed_hours, r.final_mentor_name])).toEqual([
      [200, null],
      [210, 'Another Mentor (synthetic)'],
    ]);
    // In the request, or merged with the training's own dates (its end is today): start after end is refused.
    expect((await correct(t.hr.client, t.id, { startDate: '2026-09-01', endDate: '2026-08-01' })).status).toBe(400);
    const merged = await correct(t.hr.client, t.id, { startDate: addDays(today(), 10) });
    expect(merged.status).toBe(400);
    expect(JSON.stringify(await merged.json())).not.toMatch(new RegExp(today()));
    expect((await corrections(t.id)).length).toBe(2);
  });

  it('only the seven values: any other property or an invalid value is refused, and nothing is saved', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    for (const forbidden of [
      { grade: 'Excellent' },
      { mentorComment: 'x' },
      { verificationCode: '0'.repeat(26) },
      { language: 'en' },
      { visibility: 'Public' },
      { templateSettings: {} },
      { signatory: 'x' },
      { hrId: t.hr.user.id },
      { status: 'Valid' },
    ]) {
      expect(
        (await correct(t.hr.client, t.id, { traineeName: 'X', ...forbidden })).status,
        JSON.stringify(forbidden),
      ).toBe(400);
    }
    for (const invalid of [
      {},
      { traineeName: '   ' },
      { agreedHours: 0 },
      { agreedHours: -5 },
      { agreedHours: 'many' },
      { agreedHours: 1.5 },
      { startDate: '2026-02-30' },
      { endDate: '30/08/2026' },
      { traineeName: 'x'.repeat(201) },
      { field: 'x'.repeat(101) },
    ]) {
      expect((await correct(t.hr.client, t.id, invalid)).status, JSON.stringify(invalid)).toBe(400);
    }
    expect(await corrections(t.id)).toEqual([]);
  });

  it('the current responsible HR only: other HR, the former HR, the Admin, the mentor and the trainee cannot', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    const otherHr = await signInStaff(api, 'HR');
    expect(await shape(await correct(otherHr.client, t.id, ALL))).toEqual(
      await shape(await correct(otherHr.client, crypto.randomUUID(), ALL)),
    );
    for (const client of [admin.client, t.mentor.client, t.trainee.client])
      expect((await correct(client, t.id, ALL)).status).toBe(403);
    expect((await api.client().post(`/api/hr/certificates/${t.id}/corrections`, ALL)).status).toBe(401);
    const next = await signInStaff(api, 'HR');
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, { hrId: next.user.id }))
        .status,
    ).toBeLessThan(300);
    expect((await correct(t.hr.client, t.id, ALL)).status).toBe(404);
    expect((await correct(next.client, t.id, { agreedHours: 150 })).status).toBe(200);
    await setRole(next.email, 'Employee', isolated.ownerUrl);
    expect(
      await attempt(
        isolated.appUrl,
        'SELECT ims_save_certificate_correction($1, $2, NULL, NULL, NULL, NULL, NULL, 120, NULL, now())',
        [t.id, next.user.id],
        ['Staff', next.user.id],
      ),
    ).toBe('accepted'); // runs, but changes nothing: not_found (checked below)
    expect((await corrections(t.id)).map((r) => r.agreed_hours)).toEqual([150]);
  });

  it('concurrent saves are each recorded once; the certificate stays Invalid', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    const results = await Promise.all([1, 2, 3, 4, 5].map((n) => correct(t.hr.client, t.id, { agreedHours: 100 + n })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect((await corrections(t.id)).length).toBe(5);
    expect((await record(t.id))['status']).toBe('Invalid');
  });

  it('database: no direct write for ims_app or ims_issuer, history immutable, actor must be the HR; nothing in the Admin viewer', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id, { reason: 'Synthetic' })).status).toBe(200);
    expect((await correct(t.hr.client, t.id, { traineeName: 'PRIVATE-CORRECTED-NAME' })).status).toBe(200);
    const insert = `INSERT INTO certificate_corrections (id, certificate_id, hr_id, trainee_name, created_at)
                    VALUES (gen_random_uuid(), $1, $2, 'x', now())`;
    expect(await attempt(isolated.appUrl, insert, [t.id, t.hr.user.id], ['Staff', t.hr.user.id])).toBe('42501');
    expect(await attempt(isolated.issuerUrl, insert, [t.id, t.hr.user.id])).toBe('42501');
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE certificate_corrections SET trainee_name = 'y' WHERE certificate_id = $1",
        [t.id],
        ['Staff', t.hr.user.id],
      ),
    ).toBe('42501');
    expect(
      await attempt(
        isolated.ownerUrl,
        "UPDATE certificate_corrections SET trainee_name = 'y' WHERE certificate_id = $1",
        [t.id],
      ),
    ).toBe('23001 certificate_corrections_immutable');
    const save = "SELECT ims_save_certificate_correction($1, $2, 'x', NULL, NULL, NULL, NULL, NULL, NULL, now())";
    const other = await signInStaff(api, 'HR');
    expect(await attempt(isolated.appUrl, save, [t.id, t.hr.user.id], ['Staff', other.user.id])).toBe(
      '42501 certificates_management_actor',
    );
    expect(await attempt(isolated.issuerUrl, save, [t.id, t.hr.user.id], ['Staff', t.hr.user.id])).toBe('42501');
    expect((await admin.client.get('/api/admin/audit-logs?table=certificate_corrections')).status).toBe(400);
    const page = JSON.stringify(
      await (await admin.client.get('/api/admin/audit-logs?table=certificate_lifecycle_events')).json(),
    );
    expect(page).toContain('certificateLifecycle.correctionRequested');
    expect(page).not.toContain('PRIVATE-CORRECTED-NAME');
  });
});

describe('C80 removal: back to the official value (append-only)', () => {
  const correct = (client: TestClient, id: string, body: unknown) =>
    client.post(`/api/hr/certificates/${id}/corrections`, body);
  const reset = (client: TestClient, id: string, field: unknown) =>
    client.post(`/api/hr/certificates/${id}/corrections/reset`, { field });
  const FIELDS = ['traineeName', 'university', 'field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName'];
  // Removal order: the end first (the corrected end is before the official start, so removing the start first would
  // make the printed period incoherent and is refused).
  const REMOVAL = ['traineeName', 'university', 'field', 'endDate', 'startDate', 'agreedHours', 'finalMentorName'];
  const ALL = {
    traineeName: 'Corrected Name',
    university: 'Corrected University',
    field: 'Corrected Field',
    startDate: '2026-06-02',
    endDate: '2026-08-30',
    agreedHours: 180,
    finalMentorName: 'Corrected Mentor',
  };
  const active = async (t: Issued, client: TestClient = t.hr.client) =>
    ((await (await client.get('/api/hr/certificates')).json()) as Record<string, unknown>[]).find(
      (x) => x['id'] === t.id,
    )!['correctedFields'] as string[];
  const rows = (id: string) =>
    owner((c) =>
      c.query<{ reset_fields: string[] | null; trainee_name: string | null }>(
        'SELECT reset_fields, trainee_name FROM certificate_corrections WHERE certificate_id = $1 ORDER BY sequence',
        [id],
      ),
    ).then((r) => r.rows);

  it('each of the seven values can be removed; the others stay; history is kept; nothing rendered, still Invalid', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect((await correct(t.hr.client, t.id, ALL)).status).toBe(200);
    const sourcesBefore = await sources(t.applicationId);
    const objectsBefore = (await bucket.list({ prefix: `${CERTIFICATE_PDF_PREFIX}${t.id}/` })).objects.length;
    const remaining = [...FIELDS];
    for (const field of REMOVAL) {
      const response = await reset(t.hr.client, t.id, field);
      expect(response.status, field).toBe(200);
      expect(await response.json()).toEqual({ id: t.id, status: 'Invalid', field, removed: true });
      remaining.splice(remaining.indexOf(field), 1);
      expect(await active(t)).toEqual(remaining);
    }
    // Append-only: the save is kept, followed by one reset row per value.
    const history = await rows(t.id);
    expect(history.length).toBe(8);
    expect(history[0]).toMatchObject({ reset_fields: null, trainee_name: 'Corrected Name' });
    expect(history.slice(1).map((r) => r.reset_fields)).toEqual(REMOVAL.map((f) => [f]));
    expect(await sources(t.applicationId)).toEqual(sourcesBefore);
    expect((await record(t.id))['status']).toBe('Invalid');
    expect((await bucket.list({ prefix: `${CERTIFICATE_PDF_PREFIX}${t.id}/` })).objects.length).toBe(objectsBefore);
    // Removing again changes nothing (idempotent, no new row); a new correction after a removal is active again.
    expect(await (await reset(t.hr.client, t.id, 'university')).json()).toMatchObject({ removed: false });
    expect((await rows(t.id)).length).toBe(8);
    expect((await correct(t.hr.client, t.id, { university: 'New University' })).status).toBe(200);
    expect(await active(t)).toEqual(['university']);
  });

  it('an older value never comes back: removal hides every earlier save of that value; the latest operation counts', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect((await correct(t.hr.client, t.id, { agreedHours: 100 })).status).toBe(200);
    expect((await correct(t.hr.client, t.id, { agreedHours: 200, traineeName: 'Kept Name' })).status).toBe(200);
    expect((await reset(t.hr.client, t.id, 'agreedHours')).status).toBe(200);
    expect(await active(t)).toEqual(['traineeName']);
    const { rows: effective } = await withDb(
      (c) =>
        c.query<{ hours: number | null; name: string | null }>(
          `SELECT (SELECT x.agreed_hours FROM certificate_corrections x WHERE x.certificate_id = $1
                     AND (x.agreed_hours IS NOT NULL OR 'agreedHours' = ANY (coalesce(x.reset_fields, ARRAY[]::text[])))
                   ORDER BY x.sequence DESC LIMIT 1) AS hours,
                  (SELECT x.trainee_name FROM certificate_corrections x WHERE x.certificate_id = $1
                     AND (x.trainee_name IS NOT NULL OR 'traineeName' = ANY (coalesce(x.reset_fields, ARRAY[]::text[])))
                   ORDER BY x.sequence DESC LIMIT 1) AS name`,
          [t.id],
        ),
      isolated.appUrl,
    );
    expect(effective).toEqual([{ hours: null, name: 'Kept Name' }]);
  });

  it('the printed period stays coherent: a removal that would put the start after the end is refused', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    // The training ends today; a corrected end before the official start, with a corrected start before it.
    expect(
      (await correct(t.hr.client, t.id, { startDate: addDays(today(), -60), endDate: addDays(today(), -50) })).status,
    ).toBe(200);
    expect((await reset(t.hr.client, t.id, 'startDate')).status).toBe(400); // official start (today - 30) > corrected end
    expect(await active(t)).toEqual(['startDate', 'endDate']);
    expect((await reset(t.hr.client, t.id, 'endDate')).status).toBe(200); // the official end is after the corrected start
  });

  it('only the current responsible HR, only while Invalid; unknown values refused; concurrent operations each recorded', async () => {
    const t = await issued();
    expect((await reset(t.hr.client, t.id, 'traineeName')).status).toBe(409); // Valid
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect((await correct(t.hr.client, t.id, ALL)).status).toBe(200);
    for (const field of ['grade', 'mentorComment', 'language', 'visibility', '', 'TRAINEENAME']) {
      expect((await reset(t.hr.client, t.id, field)).status, field).toBe(400);
    }
    expect(
      (
        await t.hr.client.post(`/api/hr/certificates/${t.id}/corrections/reset`, {
          field: 'university',
          hrId: t.hr.user.id,
        })
      ).status,
    ).toBe(400);
    const otherHr = await signInStaff(api, 'HR');
    expect(await shape(await reset(otherHr.client, t.id, 'university'))).toEqual(
      await shape(await reset(otherHr.client, crypto.randomUUID(), 'university')),
    );
    for (const client of [admin.client, t.mentor.client, t.trainee.client])
      expect((await reset(client, t.id, 'university')).status).toBe(403);
    expect(
      (await api.client().post(`/api/hr/certificates/${t.id}/corrections/reset`, { field: 'university' })).status,
    ).toBe(401);
    const next = await signInStaff(api, 'HR');
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, { hrId: next.user.id }))
        .status,
    ).toBeLessThan(300);
    expect((await reset(t.hr.client, t.id, 'university')).status).toBe(404); // the former HR
    const results = await Promise.all([
      reset(next.client, t.id, 'university'),
      reset(next.client, t.id, 'university'),
      correct(next.client, t.id, { field: 'Concurrent Field' }),
      reset(next.client, t.id, 'traineeName'),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const universityResets = (await rows(t.id)).filter((r) => r.reset_fields?.includes('university')).length;
    expect(universityResets).toBe(1); // the second one found nothing left to remove
    expect(await active(t, next.client)).toEqual(['field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName']);
    expect((await record(t.id))['status']).toBe('Invalid');
  });

  it('database: ims_app cannot write a reset row; the function needs the HR as actor; no value in any answer or the Admin viewer', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    expect((await correct(t.hr.client, t.id, { traineeName: 'PRIVATE-CORRECTED-NAME' })).status).toBe(200);
    expect(
      await attempt(
        isolated.appUrl,
        "INSERT INTO certificate_corrections (id, certificate_id, hr_id, reset_fields, created_at) VALUES (gen_random_uuid(), $1, $2, ARRAY['traineeName'], now())",
        [t.id, t.hr.user.id],
        ['Staff', t.hr.user.id],
      ),
    ).toBe('42501');
    const other = await signInStaff(api, 'HR');
    expect(
      await attempt(
        isolated.appUrl,
        'SELECT ims_reset_certificate_correction($1, $2, $3, now())',
        [t.id, t.hr.user.id, 'traineeName'],
        ['Staff', other.user.id],
      ),
    ).toBe('42501 certificates_management_actor');
    expect(
      await attempt(
        isolated.issuerUrl,
        'SELECT ims_reset_certificate_correction($1, $2, $3, now())',
        [t.id, t.hr.user.id, 'traineeName'],
        ['Staff', t.hr.user.id],
      ),
    ).toBe('42501');
    expect(
      await attempt(isolated.ownerUrl, 'DELETE FROM certificate_corrections WHERE certificate_id = $1', [t.id]),
    ).toMatch(/^23001/);
    const response = await reset(t.hr.client, t.id, 'traineeName');
    expect(JSON.stringify(await response.json())).not.toContain('PRIVATE');
    const page = JSON.stringify(
      await (await admin.client.get('/api/admin/audit-logs?table=certificate_lifecycle_events')).json(),
    );
    expect(page).not.toContain('PRIVATE');
  });
});

describe('C80 sequencing under real concurrency (final review)', () => {
  it('concurrent saves and removals are serialized: unique sequences in commit order; the latest one alone counts; rollback leaves nothing', async () => {
    const t = await issued();
    expect((await revoke(t.hr.client, t.id)).status).toBe(200);
    const correct = (body: unknown) => t.hr.client.post(`/api/hr/certificates/${t.id}/corrections`, body);
    const reset = () => t.hr.client.post(`/api/hr/certificates/${t.id}/corrections/reset`, { field: 'agreedHours' });
    expect((await correct({ agreedHours: 1 })).status).toBe(200);
    // 24 operations at once on the same value: saves of distinct hours, and removals.
    const responses = await Promise.all(
      Array.from({ length: 24 }, (_, i) => (i % 3 === 2 ? reset() : correct({ agreedHours: 100 + i }))),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);

    const { rows } = await owner((c) =>
      c.query<{
        id: string;
        sequence: string;
        agreed_hours: number | null;
        reset_fields: string[] | null;
        audit_id: string;
      }>(
        `SELECT x.id, x.sequence::text, x.agreed_hours, x.reset_fields,
                (SELECT a.id::text FROM audit_logs a WHERE a.table_name = 'certificate_corrections' AND a.operation = 'INSERT'
                   AND a.entity_id = x.id::text) AS audit_id
           FROM certificate_corrections x WHERE x.certificate_id = $1 ORDER BY x.sequence`,
        [t.id],
      ),
    );
    // Unique, strictly increasing, and in the order the operations really happened (audit rows are written in each
    // operation's own transaction, under the certificate lock).
    const sequences = rows.map((r) => BigInt(r.sequence));
    expect(new Set(sequences.map(String)).size).toBe(rows.length);
    expect(sequences.every((s, i) => i === 0 || s > sequences[i - 1]!)).toBe(true);
    const auditOrder = rows.map((r) => BigInt(r.audit_id));
    expect(auditOrder.every((s, i) => i === 0 || s > auditOrder[i - 1]!)).toBe(true);
    // The effective state is the latest operation by sequence, never an older saved value.
    const last = rows.filter((r) => r.agreed_hours !== null || r.reset_fields?.includes('agreedHours')).at(-1)!;
    const listed = ((await (await t.hr.client.get('/api/hr/certificates')).json()) as Record<string, unknown>[]).find(
      (x) => x['id'] === t.id,
    )!['correctedFields'] as string[];
    expect(listed.includes('agreedHours')).toBe(last.agreed_hours !== null);
    const { rows: effective } = await owner((c) =>
      c.query<{ hours: number | null }>(
        `SELECT (SELECT x.agreed_hours FROM certificate_corrections x WHERE x.certificate_id = $1
                   AND (x.agreed_hours IS NOT NULL OR 'agreedHours' = ANY (coalesce(x.reset_fields, ARRAY[]::text[])))
                 ORDER BY x.sequence DESC LIMIT 1) AS hours`,
        [t.id],
      ),
    );
    expect(effective[0]!.hours).toBe(last.agreed_hours);

    // A save whose transaction rolls back leaves no row and no effect (the identity value is simply skipped).
    const before = rows.length;
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
        t.hr.user.id,
      ]);
      await c.query('SELECT ims_save_certificate_correction($1, $2, NULL, NULL, NULL, NULL, NULL, 999, NULL, now())', [
        t.id,
        t.hr.user.id,
      ]);
      await c.query('ROLLBACK');
    }, isolated.appUrl);
    const { rows: after } = await owner((c) =>
      c.query<{ n: number; hours999: number }>(
        `SELECT count(*)::int AS n, count(*) FILTER (WHERE agreed_hours = 999)::int AS hours999
           FROM certificate_corrections WHERE certificate_id = $1`,
        [t.id],
      ),
    );
    expect(after[0]).toEqual({ n: before, hours999: 0 });
    // Nobody can supply a sequence: it is generated always.
    expect(
      await attempt(
        isolated.ownerUrl,
        'INSERT INTO certificate_corrections (id, certificate_id, hr_id, agreed_hours, sequence, created_at) VALUES (gen_random_uuid(), $1, $2, 5, 1, now())',
        [t.id, t.hr.user.id],
      ),
    ).toBe('428C9');
  });
});
