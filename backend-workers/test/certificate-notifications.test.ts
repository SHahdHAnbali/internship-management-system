import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import pg from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CERTIFICATE_SETTINGS } from '../src/domain/certificateTemplate';
import type { Bindings } from '../src/config';
import { EmailNotConfiguredError, EmailSendError } from '../src/domain/errors';
import { calendarDate } from '../src/domain/training';
import { Database, type Queryable } from '../src/db';
import type { EmailMessage } from '../src/email';
import { newVerificationCode } from '../src/features/certificates/issuance/verification';
import {
  CERTIFICATE_EMAIL_TEXTS_STATUS,
  CERTIFICATE_EMAILS_PER_RUN,
  deliverCertificateNotifications,
  renderCertificateEmail,
  RETRY_DELAYS_MS,
  TRAINEE_PROFILE_COMPLETION_PATH,
} from '../src/features/certificates/notifications';
import { CERTIFICATE_PDF_PREFIX, sha256Hex } from '../src/features/certificates/pdf/storage';
import { prepareCertificate } from '../src/features/certificates/preparation';
import { PENDING_REMINDER_CRON } from '../src/features/notifications/pendingRequestReminders';
import { createScheduledHandler, TRANSFER_CRON } from '../src/scheduled';
import { setRole, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { signatoryFor } from './signature-fixtures';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2I: certificate e-mails (C9, C20, C44–C49, C60–C62), recorded by database triggers inside the
 * business transactions and delivered by the dispatcher, on a database of its own with synthetic people only. No
 * real e-mail is sent: the sender is an in-memory double. The texts are COPY APPROVED BY OWNER — DELIVERY NOT ACTIVATED.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient; user: { id: string }; email: string };
const bucket = (env as unknown as { FILES: R2Bucket }).FILES;

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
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
async function issued(
  options: {
    beforePrepare?: (ids: { applicationId: string; traineeId: string; mentorId: string }) => Promise<void>;
    issue?: boolean;
  } = {},
): Promise<Issued> {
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
  await options.beforePrepare?.({ applicationId, traineeId: trainee.user.id, mentorId: mentor.user.id });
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
  if (options.issue === false) return { id, applicationId, code: '', trainee, mentor, hr };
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

/** The authoritative records a certificate is built from: never written by certificate management (C32–C34). */

const notifications = (certificateId: string) =>
  owner((c) =>
    c.query<{
      id: string;
      kind: string;
      idempotency_key: string;
      missing_fields: string[] | null;
      status: string;
      attempts: number;
      reason: string | null;
      recipient_id: string | null;
    }>(
      `SELECT id, kind, idempotency_key, missing_fields, status, attempts, reason, recipient_id
         FROM certificate_notifications WHERE certificate_id = $1 ORDER BY created_at, id`,
      [certificateId],
    ),
  ).then((r) => r.rows);

/** An in-memory sender: records every message; `fail` decides an outcome per call (none = accepted). */
function sender(fail?: (message: EmailMessage, call: number) => 'FAILED' | 'UNKNOWN' | null) {
  const sent: EmailMessage[] = [];
  let calls = 0;
  return {
    sent,
    async send(message: EmailMessage) {
      calls++;
      const outcome = fail?.(message, calls) ?? null;
      if (outcome) throw new EmailSendError(outcome);
      sent.push(message);
    },
  };
}
let clock = Date.now() + 365 * 24 * 60 * 60_000; // after every notification of this file
const APPROVED = { deliveryAuthorized: true as const };
async function deliver(
  s: ReturnType<typeof sender>,
  at = clock,
  approval: typeof APPROVED | null = APPROVED,
  limit = 50,
) {
  const db = new Database(isolated.appUrl);
  try {
    return await deliverCertificateNotifications({
      db,
      sender: s,
      siteBaseUrl: 'https://ims.example',
      now: () => new Date(at),
      approval,
      limit,
    });
  } finally {
    await db.close();
  }
}
/** Delivers only this certificate's notifications: closes every other Pending one first is not allowed, so filter. */
const forCertificate = (s: ReturnType<typeof sender>, to: string) => s.sent.filter((m) => m.to === to);

describe('recording: one notification per business event, inside its transaction', () => {
  it('issuance records one Ready notification; repeating the call records nothing more; nothing for a Preparing record', async () => {
    const pending = await issued({ issue: false });
    expect(await notifications(pending.id)).toEqual([]); // complete data: no missing-information notice either
    const t = await issued();
    expect((await notifications(t.id)).map((n) => [n.kind, n.idempotency_key, n.status, n.attempts])).toEqual([
      ['CertificateReady', `ready:${t.id}`, 'Pending', 0],
    ]);
  });

  it('a rolled-back issuance (or a failed one: never Valid) records nothing', async () => {
    const t = await issued({ issue: false });
    const attemptId = crypto.randomUUID();
    const key = `${CERTIFICATE_PDF_PREFIX}${t.id}/${crypto.randomUUID()}.pdf`;
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [t.id, newVerificationCode()]);
      await c.query(
        "INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at) VALUES ($1, $2, $3, 'Pending', now())",
        [attemptId, t.id, key],
      );
      await c.query('COMMIT');
    }, isolated.appUrl);
    const { rows } = await owner((c) =>
      c.query<{ final: string }>('SELECT final_assignment_id AS final FROM certificates WHERE id = $1', [t.id]),
    );
    const [hrId, signatureId] = await signatoryFor(t.applicationId, isolated.ownerUrl);
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      const { rows: a } = await c.query<{ id: string }>('SELECT id FROM assignments WHERE application_id = $1', [
        t.applicationId,
      ]);
      expect(
        (
          await c.query<{ o: string }>(
            'SELECT ims_issue_certificate($1, $2, $3, $4, NULL, $5, $6, 2048, now(), $7, $8) AS o',
            [
              t.id,
              attemptId,
              'ar',
              JSON.stringify(DEFAULT_CERTIFICATE_SETTINGS),
              a[0]!.id,
              'a'.repeat(64),
              hrId,
              signatureId,
            ],
          )
        ).rows[0]!.o,
      ).toBe('issued');
      await c.query('ROLLBACK');
    }, isolated.issuerUrl);
    void rows;
    expect(await notifications(t.id)).toEqual([]);
    // A failed rendering or storage never makes it Valid: still nothing.
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query(
        "UPDATE certificate_pdf_attempts SET status = 'Unreferenced', reason = 'storage.failed', resolved_at = now() WHERE id = $1",
        [attemptId],
      );
      await c.query('COMMIT');
    }, isolated.appUrl);
    expect(await notifications(t.id)).toEqual([]);
  });

  it('each reactivation is one Reactivated notification (by its event); a revocation records none', async () => {
    const t = await issued();
    const as = (sql: string, params: unknown[]) =>
      withDb(async (c) => {
        await c.query('BEGIN');
        await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
          t.hr.user.id,
        ]);
        const r = (await c.query<{ o: string }>(sql, params)).rows[0]!.o;
        await c.query('COMMIT');
        return r;
      }, isolated.appUrl);
    for (let i = 0; i < 2; i++) {
      expect(await as('SELECT ims_revoke_certificate($1, $2, $3, now()) AS o', [t.id, t.hr.user.id, 'Synthetic'])).toBe(
        'revoked',
      );
      expect(await as('SELECT ims_reactivate_certificate($1, $2, now()) AS o', [t.id, t.hr.user.id])).toBe(
        'reactivated',
      );
    }
    const { rows: events } = await owner((c) =>
      c.query<{ id: string }>(
        "SELECT id FROM certificate_lifecycle_events WHERE certificate_id = $1 AND kind = 'Reactivated' ORDER BY occurred_at, id",
        [t.id],
      ),
    );
    expect((await notifications(t.id)).map((n) => [n.kind, n.idempotency_key])).toEqual([
      ['CertificateReady', `ready:${t.id}`],
      ...events.map((e) => ['CertificateReactivated', `reactivated:${e.id}`]),
    ]);
  });

  it('missing information: personal and official are told apart, consolidated, recorded once ever', async () => {
    const t = await issued({
      issue: false,
      beforePrepare: async ({ traineeId, mentorId }) => {
        await ownerWrite('UPDATE trainees SET university = NULL, full_name = NULL WHERE id = $1', [traineeId]);
        await ownerWrite("UPDATE employees SET full_name = ' ' WHERE id = $1", [mentorId]);
      },
    });
    const recorded = await notifications(t.id);
    expect(recorded.map((n) => [n.kind, n.missing_fields])).toEqual([
      ['MissingPersonalInformation', ['traineeName', 'university']],
      ['MissingOfficialInformation', ['finalMentorName']],
    ]);
    // Refreshing again, concurrently, records nothing more (no reminder).
    await Promise.all(
      Array.from({ length: 5 }, () =>
        withDb(async (c) => {
          await c.query('BEGIN');
          await c.query("SELECT set_config('ims.actor_type', 'System', true)");
          await prepareCertificate(c as unknown as Queryable, t.applicationId, new Date());
          await c.query('COMMIT');
        }, isolated.appUrl),
      ),
    );
    expect((await notifications(t.id)).length).toBe(2);
  });

  it('R27: a comment-only evaluation (no active criterion) has no grade and never lists it; an unsubmitted evaluation gives no certificate and no notice', async () => {
    const commentOnly = await issued({ issue: false });
    const { rows } = await owner((c) =>
      c.query<{ missing: string[]; eligible: boolean }>(
        'SELECT missing_items AS missing, eligible FROM certificates WHERE id = $1',
        [commentOnly.id],
      ),
    );
    expect(rows[0]).toEqual({ missing: [], eligible: true });
    expect(await notifications(commentOnly.id)).toEqual([]);

    // A Draft (unsubmitted) evaluation: ineligible, so neither a certificate nor a missing-information notice.
    const hr = await signInStaff(api, 'HR');
    const mentor = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);
    const applicationId = await submitApplication(trainee.client, (await newField(admin.client)).id);
    expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
    const assignmentId = await seedAssignment(
      applicationId,
      mentor.user.id,
      addDays(today(), -30),
      addDays(today(), 30),
      'Active',
      isolated.ownerUrl,
    );
    await hr.client.post(`/api/hr/assignments/${assignmentId}/complete`, { endDate: today(), reason: 'Synthetic' });
    await ownerWrite(
      `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, 'Draft', NULL, NULL, 1, now(), now())`,
      [applicationId, assignmentId],
    );
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      expect(await prepareCertificate(c as unknown as Queryable, applicationId, new Date())).toBe('none');
      await c.query('COMMIT');
    }, isolated.appUrl);
    const { rows: none } = await owner((c) =>
      c.query(
        'SELECT n.id FROM certificate_notifications n JOIN certificates c ON c.id = n.certificate_id WHERE c.application_id = $1',
        [applicationId],
      ),
    );
    expect(none).toEqual([]);
  });

  it('an unrelated update records nothing; waking for an HR never issues, reactivates or sends', async () => {
    const t = await issued({ issue: false });
    await ownerWrite("UPDATE trainees SET phone = '000' WHERE id = $1", [t.trainee.user.id]);
    await ownerWrite('UPDATE certificates SET updated_at = now() WHERE id = $1', [t.id]);
    await setRole(t.mentor.email, 'HR', isolated.ownerUrl);
    expect(await notifications(t.id)).toEqual([]);
    const { rows } = await owner((c) =>
      c.query<{ status: string }>('SELECT status FROM certificates WHERE id = $1', [t.id]),
    );
    expect(rows[0]!.status).toBe('Preparing');
  });

  it('nothing can be inserted or rewritten directly; a closed notification never changes', async () => {
    const t = await issued();
    const [n] = await notifications(t.id);
    const insert =
      "INSERT INTO certificate_notifications (id, certificate_id, kind, idempotency_key, status, attempts, created_at) VALUES (gen_random_uuid(), $1, 'CertificateReady', 'x', 'Pending', 0, now())";
    expect(await attempt(isolated.appUrl, insert, [t.id])).toBe('42501');
    expect(await attempt(isolated.issuerUrl, insert, [t.id])).toBe('42501');
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE certificate_notifications SET kind = 'CertificateReactivated' WHERE id = $1",
        [n!.id],
      ),
    ).toBe('42501');
    expect(
      await attempt(isolated.ownerUrl, "UPDATE certificate_notifications SET idempotency_key = 'other' WHERE id = $1", [
        n!.id,
      ]),
    ).toBe('23001 certificate_notifications_identity_immutable');
    expect(await attempt(isolated.ownerUrl, 'DELETE FROM certificate_notifications WHERE id = $1', [n!.id])).toMatch(
      /^23001/,
    );
  });
});

describe('delivery (disabled until sending is separately authorized)', () => {
  it('without the approval nothing is read, sent or changed', async () => {
    const t = await issued();
    const s = sender();
    expect(await deliver(s, clock, null)).toEqual({ outcome: 'disabled' });
    expect(s.sent).toEqual([]);
    expect((await notifications(t.id))[0]).toMatchObject({ status: 'Pending', attempts: 0 });
    expect(CERTIFICATE_EMAIL_TEXTS_STATUS).toBe('COPY APPROVED BY OWNER — DELIVERY NOT ACTIVATED');
  });

  it('approved: bilingual (Arabic first) whatever the certificate language; signed-in link; no content, attachment or name in the subject', async () => {
    const t = await issued();
    await owner((c) =>
      c
        .query(
          "UPDATE certificate_notifications SET status = 'Unsent', reason = 'test' WHERE status = 'Pending' AND certificate_id <> $1",
          [t.id],
        )
        .catch(() => undefined),
    );
    const s = sender();
    clock += 60_000;
    expect(await deliver(s)).toMatchObject({ outcome: 'done' });
    const mine = forCertificate(s, t.trainee.email);
    expect(mine.length).toBe(1);
    const m = mine[0]!;
    expect(m.subject).toBe('شهادتك جاهزة / Your certificate is ready');
    expect(m.textBody.indexOf('شهادتك')).toBeLessThan(m.textBody.indexOf('Your certificate'));
    expect(m.textBody).toContain('https://ims.example/trainee');
    expect(Object.keys(m).sort()).toEqual(['htmlBody', 'subject', 'textBody', 'to']); // no attachment
    const { rows } = await owner((c) =>
      c.query<{ k: string; code: string }>(
        'SELECT pdf_storage_key AS k, verification_code AS code FROM certificates WHERE id = $1',
        [t.id],
      ),
    );
    for (const secret of [rows[0]!.k, rows[0]!.code, 'PRIVATE-COMMENT', 'PRIVATE-NAME', '/c/', 'r2', '.pdf']) {
      expect(m.textBody + m.htmlBody + m.subject).not.toContain(secret);
    }
    expect((await notifications(t.id))[0]).toMatchObject({
      status: 'Sent',
      attempts: 1,
      recipient_id: t.trainee.user.id,
    });
    // Delivered once: a second run sends nothing.
    const again = sender();
    clock += 60_000;
    await deliver(again);
    expect(forCertificate(again, t.trainee.email)).toEqual([]);
  });

  it('the official-information notice goes to the current responsible HR (after a reassignment), never to the Admin or a former HR', async () => {
    const a = await issued({
      issue: false,
      beforePrepare: async ({ mentorId }) =>
        ownerWrite("UPDATE employees SET full_name = ' ' WHERE id = $1", [mentorId]),
    });
    const next = await signInStaff(api, 'HR');
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${a.applicationId}/responsible-hr`, { hrId: next.user.id }))
        .status,
    ).toBeLessThan(300);
    // A forged recipient written by the Worker's role changes nothing: the recipient is resolved at delivery.
    const official = (await notifications(a.id)).find((n) => n.kind === 'MissingOfficialInformation')!;
    expect(
      await attempt(isolated.appUrl, 'UPDATE certificate_notifications SET recipient_id = $2 WHERE id = $1', [
        official.id,
        admin.user.id,
      ]),
    ).toBe('accepted');
    const s = sender();
    clock += 60_000;
    await deliver(s);
    const toNext = forCertificate(s, next.email);
    expect(toNext.length).toBe(1);
    expect(toNext[0]!.textBody).toContain(`https://ims.example/hr/applications/${a.applicationId}`);
    expect(toNext[0]!.textBody).not.toContain('/hr/evaluations/');
    expect(toNext[0]!.textBody).toContain('اسم المرشد النهائي');
    expect(toNext[0]!.textBody).toContain('Missing from the training record:');
    expect(forCertificate(s, a.hr.email)).toEqual([]);
    expect(forCertificate(s, admin.email)).toEqual([]);
    expect((await notifications(a.id)).find((n) => n.kind === 'MissingOfficialInformation')).toMatchObject({
      status: 'Sent',
      recipient_id: next.user.id,
    });
  });

  it('no responsible HR: the notice waits (not lost, never to the Admin) and is sent once when an HR is appointed or regains the role', async () => {
    const make = () =>
      issued({
        issue: false,
        beforePrepare: async ({ mentorId }) =>
          ownerWrite("UPDATE employees SET full_name = ' ' WHERE id = $1", [mentorId]),
      });
    const appointed = await make();
    const restored = await make();
    await setRole(appointed.hr.email, 'Employee', isolated.ownerUrl);
    await setRole(restored.hr.email, 'Employee', isolated.ownerUrl);
    const official = async (id: string) =>
      (await notifications(id)).find((n) => n.kind === 'MissingOfficialInformation')!;
    const s = sender();
    clock += 60_000;
    await deliver(s);
    for (const t of [appointed, restored]) {
      expect(await official(t.id)).toMatchObject({ status: 'Pending', attempts: 0, reason: 'awaiting_responsible_hr' });
    }
    expect(s.sent.some((m) => [admin.email, appointed.hr.email, restored.hr.email].includes(m.to))).toBe(false);
    // Waiting is not a reminder: later runs send nothing and record no attempt.
    clock += 24 * 60 * 60_000;
    await deliver(s);
    expect(await official(appointed.id)).toMatchObject({ status: 'Pending', attempts: 0 });

    // An Admin appoints a new responsible HR: due again, delivered once to that HR only.
    const next = await signInStaff(api, 'HR');
    expect(
      (
        await admin.client.put(`/api/admin/accepted-trainees/${appointed.applicationId}/responsible-hr`, {
          hrId: next.user.id,
        })
      ).status,
    ).toBeLessThan(300);
    clock += 60_000;
    await deliver(s);
    expect(forCertificate(s, next.email).length).toBe(1);
    expect(await official(appointed.id)).toMatchObject({ status: 'Sent', recipient_id: next.user.id });
    expect(await official(restored.id)).toMatchObject({ status: 'Pending', reason: 'awaiting_responsible_hr' });

    // The former HR regains the HR role (still the responsible HR): delivered once to them.
    await setRole(restored.hr.email, 'HR', isolated.ownerUrl);
    clock += 60_000;
    await deliver(s);
    expect(forCertificate(s, restored.hr.email).length).toBe(1);
    expect(await official(restored.id)).toMatchObject({ status: 'Sent', recipient_id: restored.hr.user.id });
    clock += 60_000;
    await deliver(s);
    expect(forCertificate(s, next.email).length + forCertificate(s, restored.hr.email).length).toBe(2);
    expect(forCertificate(s, admin.email)).toEqual([]);
  });

  it('race: an HR appointment still committing while the dispatcher runs is never lost (no lost wake-up)', async () => {
    const t = await issued({
      issue: false,
      beforePrepare: async ({ mentorId }) =>
        ownerWrite("UPDATE employees SET full_name = ' ' WHERE id = $1", [mentorId]),
    });
    await setRole(t.hr.email, 'Employee', isolated.ownerUrl);
    const next = await signInStaff(api, 'HR');
    const s = sender();
    // The appointment's transaction has run its trigger but not committed when the dispatcher looks for an HR.
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
        admin.user.id,
      ]);
      await c.query(
        `INSERT INTO responsible_hr_changes (id, application_id, sequence, hr_id, changed_by_id, changed_at)
         VALUES (gen_random_uuid(), $1, 1, $2, $3, now())`,
        [t.applicationId, next.user.id, admin.user.id],
      );
      clock += 60_000;
      await deliver(s);
      await c.query('COMMIT');
    }, isolated.ownerUrl);
    clock += 60_000;
    await deliver(s);
    expect(forCertificate(s, next.email).length).toBe(1);
    expect(forCertificate(s, t.hr.email)).toEqual([]);
    expect(forCertificate(s, admin.email)).toEqual([]);
    expect((await notifications(t.id)).find((n) => n.kind === 'MissingOfficialInformation')).toMatchObject({
      status: 'Sent',
      recipient_id: next.user.id,
    });
  });

  it('a waiting notice whose information was completed meanwhile is closed unsent when an HR appears', async () => {
    const t = await issued({
      issue: false,
      beforePrepare: async ({ mentorId }) =>
        ownerWrite("UPDATE employees SET full_name = ' ' WHERE id = $1", [mentorId]),
    });
    await setRole(t.hr.email, 'Employee', isolated.ownerUrl);
    clock += 60_000;
    await deliver(sender());
    await ownerWrite("UPDATE employees SET full_name = 'Synthetic Mentor' WHERE id = $1", [t.mentor.user.id]);
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await prepareCertificate(c as unknown as Queryable, t.applicationId, new Date());
      await c.query('COMMIT');
    }, isolated.appUrl);
    await setRole(t.hr.email, 'HR', isolated.ownerUrl);
    const s = sender();
    clock += 60_000;
    await deliver(s);
    expect(forCertificate(s, t.hr.email)).toEqual([]);
    expect((await notifications(t.id)).find((n) => n.kind === 'MissingOfficialInformation')).toMatchObject({
      status: 'Unsent',
      reason: 'no_longer_missing',
    });
  });

  it('C: one e-mail to the trainee with the completion page and only the still-missing labels; no values; once', async () => {
    expect(TRAINEE_PROFILE_COMPLETION_PATH).toBe('/trainee/profile/complete');
    const t = await issued({
      issue: false,
      beforePrepare: async ({ traineeId }) =>
        ownerWrite('UPDATE trainees SET university = NULL WHERE id = $1', [traineeId]),
    });
    const s = sender();
    clock += 60_000;
    await deliver(s);
    const mine = forCertificate(s, t.trainee.email);
    expect(mine.length).toBe(1);
    const m = mine[0]!;
    expect(m.subject).toBe('معلومات مطلوبة لإصدار شهادتك / Information needed for your certificate');
    expect(m.textBody).toContain('https://ims.example/trainee/profile/complete');
    expect(m.textBody).toContain('• الجامعة');
    expect(m.textBody).toContain('• University');
    expect(m.textBody).not.toContain('• الاسم الكامل');
    expect(m.textBody).toContain('استكمال هذه المعلومات ضروري لمتابعة إجراءات إصدار شهادتك.');
    for (const secret of ['PRIVATE-NAME', 'PRIVATE-COMMENT', '/c/', '.pdf'])
      expect(m.textBody + m.htmlBody).not.toContain(secret);
    expect(await notifications(t.id)).toMatchObject([
      { kind: 'MissingPersonalInformation', status: 'Sent', recipient_id: t.trainee.user.id },
    ]);
    const again = sender();
    clock += 60_000;
    await deliver(again);
    expect(forCertificate(again, t.trainee.email)).toEqual([]);
  });

  it('completion through the trainee page refreshes the Preparing certificate (nothing issued) and makes C obsolete', async () => {
    const t = await issued({
      issue: false,
      beforePrepare: async ({ traineeId }) =>
        ownerWrite('UPDATE trainees SET university = NULL, full_name = NULL WHERE id = $1', [traineeId]),
    });
    const certificate = () =>
      owner((c) =>
        c.query<{ status: string; missing_items: string[]; visibility: string; verification_code: string | null }>(
          'SELECT status, missing_items, visibility, verification_code FROM certificates WHERE id = $1',
          [t.id],
        ),
      ).then((r) => r.rows[0]!);
    expect((await certificate()).missing_items).toEqual(['traineeName', 'university']);
    // Only the university first: the certificate still lacks the name, the C notice still applies to it.
    expect(
      (await t.trainee.client.post('/api/trainee/profile/complete', { university: 'Completed University' })).status,
    ).toBe(200);
    expect(await certificate()).toMatchObject({ status: 'Preparing', missing_items: ['traineeName'] });
    expect((await t.trainee.client.post('/api/trainee/profile/complete', { fullName: 'Completed Name' })).status).toBe(
      200,
    );
    const after = await certificate();
    expect(after).toMatchObject({ status: 'Preparing', missing_items: [], verification_code: null });
    // Never issued by the completion: no PDF attempt, no Ready notice.
    const { rows: attempts } = await owner((c) =>
      c.query('SELECT 1 FROM certificate_pdf_attempts WHERE certificate_id = $1', [t.id]),
    );
    expect(attempts).toEqual([]);
    const s = sender();
    clock += 60_000;
    await deliver(s);
    expect(forCertificate(s, t.trainee.email)).toEqual([]);
    expect(await notifications(t.id)).toMatchObject([
      { kind: 'MissingPersonalInformation', status: 'Unsent', reason: 'no_longer_missing' },
    ]);
    // A completed value cannot be replaced afterwards.
    expect((await t.trainee.client.post('/api/trainee/profile/complete', { university: 'Replacement' })).status).toBe(
      409,
    );
  });

  it('completion leaves the C8 and C20 gates closed', async () => {
    const { ISSUANCE_OPEN_DECISIONS } = await import('../src/features/certificates/issuance/issue');
    const { CORRECTION_OPEN_DECISIONS } = await import('../src/features/certificates/issuance/correct');
    expect(ISSUANCE_OPEN_DECISIONS).toContain('hrSignature');
    expect(CORRECTION_OPEN_DECISIONS).toEqual(['hrSignature', 'reactivationEmail']);
  });

  it('SMTP: a definite refusal is retried on the AD-60 schedule, then Failed; an uncertain outcome is never retried', async () => {
    const refused = await issued();
    const uncertain = await issued();
    const s = sender((m) =>
      m.to === refused.trainee.email ? 'FAILED' : m.to === uncertain.trainee.email ? 'UNKNOWN' : null,
    );
    let at = clock + 60_000;
    await deliver(s, at);
    expect((await notifications(uncertain.id))[0]).toMatchObject({
      status: 'Uncertain',
      attempts: 1,
      reason: 'smtp.unknown',
    });
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      const n = (await notifications(refused.id))[0]!;
      expect(n).toMatchObject({ status: 'Pending', attempts: i + 1, reason: 'smtp.refused' });
      // Not before its time.
      await deliver(s, at + delay - 1000);
      expect((await notifications(refused.id))[0]!.attempts).toBe(i + 1);
      at += delay;
      await deliver(s, at);
    }
    expect((await notifications(refused.id))[0]).toMatchObject({ status: 'Failed', attempts: 6 });
    clock = at + 24 * 60 * 60_000;
    await deliver(s);
    expect((await notifications(refused.id))[0]!.attempts).toBe(6);
    expect((await notifications(uncertain.id))[0]!.attempts).toBe(1);
  });

  it('concurrent dispatchers send each notification once; a revoked certificate is never announced; invalid addresses are not used', async () => {
    const a = await issued();
    const b = await issued();
    const revoked = await issued();
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
        revoked.hr.user.id,
      ]);
      await c.query('SELECT ims_revoke_certificate($1, $2, $3, now())', [revoked.id, revoked.hr.user.id, 'Synthetic']);
      await c.query('COMMIT');
    }, isolated.appUrl);
    const badAddress = await issued();
    await ownerWrite(
      "UPDATE trainees SET email = 'not-an-address' WHERE id = (SELECT trainee_id FROM training_applications WHERE id = $1)",
      [badAddress.applicationId],
    );
    const s = sender();
    clock += 60_000;
    await Promise.all([deliver(s), deliver(s), deliver(s)]);
    for (const t of [a, b]) expect(forCertificate(s, t.trainee.email).length).toBe(1);
    expect(forCertificate(s, revoked.trainee.email)).toEqual([]);
    expect((await notifications(revoked.id))[0]).toMatchObject({ status: 'Unsent', reason: 'certificate_not_valid' });
    expect(s.sent.some((m) => m.to === 'not-an-address')).toBe(false);
    expect((await notifications(badAddress.id))[0]).toMatchObject({ status: 'Unsent', reason: 'no_recipient_address' });
  });

  it('logs carry the kind and record id only: no address, name or content', async () => {
    const t = await issued();
    const lines: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    try {
      clock += 60_000;
      await deliver(sender());
    } finally {
      vi.restoreAllMocks();
    }
    const text = lines.join('\n');
    expect(text).not.toContain(t.trainee.email);
    expect(text).not.toMatch(/PRIVATE|@|Synthetic/);
  });
});

describe('destinations: signed-in pages with their own current authorization', () => {
  it('the HR evaluation page: the current responsible HR only; a former HR, the trainee and a signed-out visitor are refused', async () => {
    const t = await issued({ issue: false });
    const next = await signInStaff(api, 'HR');
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, { hrId: next.user.id }))
        .status,
    ).toBeLessThan(300);
    expect((await next.client.get(`/api/evaluations/${t.applicationId}`)).status).toBe(200);
    expect((await t.hr.client.get(`/api/evaluations/${t.applicationId}`)).status).toBe(404); // stale HR
    expect((await t.trainee.client.get(`/api/evaluations/${t.applicationId}`)).status).toBe(403);
    expect((await admin.client.get(`/api/evaluations/${t.applicationId}`)).status).toBe(403);
    expect((await api.client().get(`/api/evaluations/${t.applicationId}`)).status).toBe(401); // no session
    expect((await api.client().get(`/api/hr/applications/${t.applicationId}`)).status).toBe(401);
    expect((await t.trainee.client.get(`/api/hr/applications/${t.applicationId}`)).status).toBe(403);
  });
});

describe('templates (draft)', () => {
  const official = (missingFields: string[], extra: Partial<Parameters<typeof renderCertificateEmail>[1]> = {}) =>
    renderCertificateEmail(
      'hr@example.test',
      {
        kind: 'MissingOfficialInformation',
        applicationId: '00000000-0000-7000-8000-000000000001',
        missingFields,
        traineeName: 'Trainee',
        fieldName: 'Field',
        hrName: 'HR',
        ...extra,
      },
      'https://ims.example/',
    );

  it('every value is escaped: names cannot inject HTML; missing names fall back safely', () => {
    const m = official(['field', 'endDate'], {
      traineeName: '<script>alert(1)</script>',
      fieldName: null,
      hrName: null,
    });
    expect(m.htmlBody).not.toContain('<script>alert(1)</script>');
    expect(m.htmlBody).toContain('&lt;script&gt;');
    expect(m.textBody).toContain('مرحبًا،');
    expect(m.textBody).toContain('—');
    expect(m.textBody).toContain('https://ims.example/hr/applications/00000000-0000-7000-8000-000000000001');
    expect(m.subject).not.toContain('script');
    for (const kind of ['CertificateReady', 'CertificateReactivated'] as const) {
      const t = renderCertificateEmail(
        't@example.test',
        { kind, applicationId: 'x', missingFields: [], traineeName: null, fieldName: null, hrName: null },
        'https://ims.example',
      );
      expect(t.textBody).toContain('https://ims.example/trainee');
      expect(t.subject).toMatch(/ \/ /);
    }
  });

  it('D: training-record and evaluation items are told apart, each with its own authorized destination; no value shown', () => {
    const record = official(['agreedHours']);
    expect(record.subject).toBe(
      'معلومات ناقصة تمنع إصدار شهادة تدريب / Missing information is blocking a training certificate',
    );
    expect(record.textBody.indexOf('سجل التدريب')).toBeLessThan(
      record.textBody.indexOf('Missing from the training record:'),
    );
    expect(record.textBody).not.toContain('/hr/evaluations/');
    expect(record.textBody).not.toContain('التقييم النهائي');

    const evaluation = official(['mentorComment']);
    expect(evaluation.textBody).toContain('https://ims.example/hr/evaluations/00000000-0000-7000-8000-000000000001');
    expect(evaluation.textBody).not.toContain('/hr/applications/');
    expect(evaluation.textBody).toContain('• تعليق المرشد');
    expect(evaluation.textBody).toContain('authorized evaluators');
    expect(evaluation.textBody).not.toMatch(/edit|تعديل التقييم/i);

    const both = official(['endDate', 'grade']);
    expect(both.textBody).toContain('/hr/applications/00000000-0000-7000-8000-000000000001');
    expect(both.textBody).toContain('/hr/evaluations/00000000-0000-7000-8000-000000000001');
    expect(both.textBody).toContain('• Training end date');
    expect(both.textBody).toContain('• Final grade');
  });

  it('owner-approved copy: A does not assume Private; C promises no issuance; B and D unchanged', () => {
    const render = (kind: Parameters<typeof renderCertificateEmail>[1]['kind'], missingFields: string[] = []) =>
      renderCertificateEmail(
        'x@example.test',
        { kind, applicationId: 'app-1', missingFields, traineeName: 'T', fieldName: 'F', hrName: 'H' },
        'https://ims.example',
        '/future-completion-page',
      );
    const a = render('CertificateReady');
    expect(a.subject).toBe('شهادتك جاهزة / Your certificate is ready');
    expect(a.textBody).toContain('تم إصدار شهادة إتمام تدريبك لدى ProGineer.');
    expect(a.textBody).toContain(
      'شهادتك متاحة لك من خلال حسابك في النظام، ويمكنك التحكم في ظهورها للعامة من صفحة شهادتك.',
    );
    expect(a.textBody).toContain('Your certificate of training completion at ProGineer has been issued.');
    expect(a.textBody).toContain(
      'You can access your certificate through your account in the system and control whether it is publicly visible from your certificate page.',
    );
    expect(a.textBody).toContain('لعرض شهادتك، سجّل الدخول إلى النظام:');
    expect(a.textBody).toContain('To view your certificate, sign in to the system:');
    expect(a.textBody).toContain('https://ims.example/trainee');
    expect(a.textBody + a.htmlBody).not.toMatch(/خاصة|private/i);
    expect(a.textBody.indexOf('مرحبًا')).toBeLessThan(a.textBody.indexOf('Hello'));

    const c = render('MissingPersonalInformation', ['university']);
    expect(c.textBody).toContain('استكمال هذه المعلومات ضروري لمتابعة إجراءات إصدار شهادتك.');
    expect(c.textBody).toContain(
      'Completing this information is necessary to proceed with your certificate issuance process.',
    );
    expect(c.textBody).not.toContain('يمكن إصدار شهادتك');
    expect(c.textBody).not.toMatch(/can be issued/);

    const b = render('CertificateReactivated');
    expect(b.subject).toBe('أُعيد تفعيل شهادتك / Your certificate has been reactivated');
    for (const line of [
      'تمت إعادة تفعيل شهادة إتمام تدريبك لدى ProGineer، وهي صالحة من جديد.',
      'بقي إعداد ظهور شهادتك (خاصة أو عامة) كما اخترته.',
      'Your certificate of training completion at ProGineer has been reactivated and is valid again.',
      'Its visibility (private or public) is as you chose it.',
    ])
      expect(b.textBody).toContain(line);

    const d = render('MissingOfficialInformation', ['endDate', 'grade']);
    expect(d.subject).toBe(
      'معلومات ناقصة تمنع إصدار شهادة تدريب / Missing information is blocking a training certificate',
    );
    for (const line of [
      'لا يمكن إصدار شهادة تدريب T في مجال F بعد، لأن بعض المعلومات المطلوبة للشهادة غير مكتملة.',
      'يرجى مراجعة سجل التدريب وتنسيق استكمال هذه المعلومات عبر الإجراءات المعتمدة. لا يستطيع المتدرب تعديلها.',
      'يُستكمل التقييم النهائي من قِبل المقيّمين المخوّلين له فقط (المرشد النهائي أو مسؤول الموارد البشرية الحالي). يرجى مراجعة التقييم النهائي وتنسيق استكماله.',
      "The certificate for T's training in F cannot be issued yet because some information it requires is missing.",
      'Please review the training record and coordinate completing this information through the approved procedures. The trainee cannot change it.',
      'The final evaluation is completed only by its authorized evaluators (the final mentor or the current responsible HR). Please review the final evaluation and coordinate its completion.',
    ])
      expect(d.textBody).toContain(line);
  });

  it('C: only with a real completion page (the completion route); bilingual, Arabic first', () => {
    const content = {
      kind: 'MissingPersonalInformation' as const,
      applicationId: 'x',
      missingFields: ['university'],
      traineeName: null,
      fieldName: null,
      hrName: null,
    };
    expect(() => renderCertificateEmail('t@example.test', content, 'https://ims.example', null)).toThrow(
      'certificate.profile_completion_unavailable',
    );
    const m = renderCertificateEmail('t@example.test', content, 'https://ims.example');
    expect(m.subject).toBe('معلومات مطلوبة لإصدار شهادتك / Information needed for your certificate');
    expect(m.textBody).toContain('https://ims.example/trainee/profile/complete');
    expect(m.textBody).not.toMatch(/https:\/\/ims\.example\/trainee\s/);
    expect(m.textBody.indexOf('• الجامعة')).toBeLessThan(m.textBody.indexOf('• University'));
  });
});

describe('delivery robustness (Phase 2I operational integration)', () => {
  it('a claimed notice is in flight while it is sent; an expired lease is recorded Uncertain and never resent (NEW-19)', async () => {
    const t = await issued();
    let seen: string | null = null;
    const s = {
      sent: [] as EmailMessage[],
      async send(message: EmailMessage) {
        if (message.to === t.trainee.email) seen = (await notifications(t.id))[0]!.reason;
        this.sent.push(message);
      },
    };
    clock += 60_000;
    await deliver(s as ReturnType<typeof sender>);
    expect(seen).toBe('delivery.in_flight');
    expect((await notifications(t.id))[0]).toMatchObject({ status: 'Sent', reason: null });

    // A run that claimed and then stopped (no outcome recorded): after the lease, Uncertain, not sent again.
    const crashed = await issued();
    const [n] = await notifications(crashed.id);
    await ownerWrite(
      "UPDATE certificate_notifications SET attempts = 1, last_attempt_at = now(), next_attempt_at = to_timestamp($2 / 1000.0), recipient_id = $3, reason = 'delivery.in_flight' WHERE id = $1",
      [n!.id, clock, crashed.trainee.user.id],
    );
    const again = sender();
    clock += 11 * 60_000;
    await deliver(again);
    expect(forCertificate(again, crashed.trainee.email)).toEqual([]);
    expect((await notifications(crashed.id))[0]).toMatchObject({
      status: 'Uncertain',
      reason: 'lease.expired',
      attempts: 1,
    });
  });

  it('a sender that is not configured transmits nothing: retried on the AD-60 schedule, never Uncertain', async () => {
    const t = await issued();
    const s = sender();
    const failing = {
      sent: s.sent,
      async send(message: EmailMessage) {
        if (message.to === t.trainee.email) throw new EmailNotConfiguredError();
        s.sent.push(message);
      },
    };
    clock += 60_000;
    await deliver(failing as ReturnType<typeof sender>);
    expect((await notifications(t.id))[0]).toMatchObject({ status: 'Pending', attempts: 1, reason: 'smtp.refused' });
  });
});

describe('the scheduled job (off unless CERTIFICATE_EMAILS=enabled)', () => {
  async function run(cron: string, settings: Record<string, string>, s = sender(), at = clock) {
    const ctx = createExecutionContext();
    createScheduledHandler({
      now: () => new Date(at),
      emailSender: () => s,
    })(
      createScheduledController({ scheduledTime: at, cron }),
      {
        ...(env as unknown as Bindings),
        DATABASE_URL: isolated.appUrl,
        HYPERDRIVE: undefined,
        EMAIL_PROVIDER: 'smtp',
        SMTP_USER: 'synthetic@example.test',
        SMTP_APP_PASSWORD: 'synthetic-password',
        EVENT_EMAILS: 'enabled',
        PENDING_REMINDERS_ACTIVATED_AT: '2099-01-01T00:00:00Z',
        ...settings,
      } as unknown as Bindings,
      ctx,
    );
    await waitOnExecutionContext(ctx).catch(() => undefined);
    return { s };
  }

  it('by default (and with EVENT_EMAILS off) nothing is read, claimed or sent', async () => {
    const t = await issued();
    clock += 60_000;
    const variants: Record<string, string>[] = [
      {},
      { CERTIFICATE_EMAILS: 'disabled' },
      { CERTIFICATE_EMAILS: 'enabled', EVENT_EMAILS: 'disabled' },
    ];
    for (const settings of variants) {
      for (const cron of [TRANSFER_CRON, PENDING_REMINDER_CRON]) {
        // The other jobs of these triggers may run; the certificate job reads and sends nothing.
        const { s } = await run(cron, settings);
        expect(s.sent).toEqual([]);
      }
    }
    expect((await notifications(t.id))[0]).toMatchObject({ status: 'Pending', attempts: 0 });
  });

  it('enabled: each run of either trigger delivers at most the per-run limit; overlapping runs never send a notice twice', async () => {
    const certificates = [await issued(), await issued(), await issued(), await issued()];
    const personal = await issued({
      issue: false,
      beforePrepare: async ({ traineeId }) =>
        ownerWrite('UPDATE trainees SET university = NULL WHERE id = $1', [traineeId]),
    });
    const s = sender();
    clock += 60_000;
    await run(TRANSFER_CRON, { CERTIFICATE_EMAILS: 'enabled' }, s);
    expect(s.sent.length).toBeLessThanOrEqual(CERTIFICATE_EMAILS_PER_RUN);
    // Keep running both triggers, two at a time, until nothing is left.
    for (let i = 0; i < 40; i++) {
      const before = s.sent.length;
      clock += 60_000;
      await Promise.all([
        run(PENDING_REMINDER_CRON, { CERTIFICATE_EMAILS: 'enabled' }, s),
        run(TRANSFER_CRON, { CERTIFICATE_EMAILS: 'enabled' }, s),
      ]);
      expect(s.sent.length - before).toBeLessThanOrEqual(2 * CERTIFICATE_EMAILS_PER_RUN);
      if (s.sent.length === before) break;
    }
    for (const t of certificates) {
      expect(forCertificate(s, t.trainee.email).length).toBe(1);
      expect((await notifications(t.id))[0]).toMatchObject({ status: 'Sent', attempts: 1 });
    }
    // C is delivered like the others now that its completion page exists: once.
    expect(forCertificate(s, personal.trainee.email).length).toBe(1);
    expect(await notifications(personal.id)).toMatchObject([
      { kind: 'MissingPersonalInformation', status: 'Sent', attempts: 1 },
    ]);
    const tos = s.sent.map((m) => `${m.to}|${m.subject}`);
    expect(new Set(tos).size).toBe(tos.length);
  });
});
