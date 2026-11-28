import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, type Queryable } from '../src/db';
import { EmailNotConfiguredError, EmailSendError } from '../src/domain/errors';
import { calendarDate } from '../src/domain/training';
import type { EmailMessage, EmailSender } from '../src/email';
import { smtpFailureOutcome } from '../src/email';
import { advanceSchedule, remindLateEvaluations } from '../src/features/notifications/evaluationReminders';
import type { TransactionalDatabase } from '../src/features/training/transfers';
import { body, setRole, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * R28 (AD-66, AD-68, NEW-37, AD-74): the initial final-evaluation request when HR ends a training, and the daily
 * late-evaluation reminders. This file changes the Admin interval and staff roles, so it runs on a database of its own in
 * the disposable container (test/isolated-database.ts). E-mail is always a test double; the scheduled job is called
 * directly with explicit instants (no live Cron). Its tests run in order.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let apiNoEmails: TestApi;
let admin: { client: TestClient; user: { id: string }; email: string };
let jobDb: Database;

const SITE = 'http://localhost:4200';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api({}, { EVENT_EMAILS: 'enabled' });
  apiNoEmails = isolated.api({}, { EVENT_EMAILS: 'disabled' });
  admin = await signInStaff(api, 'Admin');
  jobDb = new Database(isolated.appUrl);
});
afterAll(async () => {
  await jobDb?.close();
});

const db = <T>(work: (client: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** An Active training of an Employee mentor, accepted by `hr` (its responsible HR). */
async function activeTraining(
  through: TestApi = api,
  mentorRole: 'Employee' | 'HR' | 'Admin' = 'Employee',
  traineeName = 'Reminder Trainee',
) {
  const hr = await signInStaff(through, 'HR');
  const mentor = await signInStaff(through, mentorRole);
  const trainee = await signInTrainee(through);
  const field = await newField(admin.client);
  const applicationId = await submitApplication(trainee.client, field.id, traineeName);
  expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  const today = calendarDate(through.clock.now());
  const assignmentId = await seedAssignment(
    applicationId,
    mentor.user.id,
    addDays(today, -30),
    addDays(today, 30),
    'Active',
    isolated.ownerUrl,
  );
  return { hr, mentor, trainee, field, applicationId, assignmentId, today };
}

/** Ends the training through HR's endpoint (Completed or EndedEarly: `complete`; Withdrawn: `withdraw`). */
async function end(
  t: Awaited<ReturnType<typeof activeTraining>>,
  action: 'complete' | 'withdraw' = 'complete',
  through: TestApi = api,
) {
  const response = await t.hr.client.post(`/api/hr/assignments/${t.assignmentId}/${action}`, {
    endDate: t.today,
    reason: action === 'withdraw' ? 'Synthetic withdrawal' : 'Synthetic early end',
  });
  expect(response.status).toBe(200);
  return through.clock.now();
}

interface Tracking {
  id: string;
  anchor_at: Date;
  interval_days: number;
  due_level: number;
  next_due_at: Date;
  current_level_due_at: Date | null;
  last_success_at: Date | null;
  last_success_level: number | null;
}
const tracking = (applicationId: string) =>
  db(
    async (c) =>
      (await c.query<Tracking>('SELECT * FROM evaluation_reminders WHERE application_id = $1', [applicationId])).rows,
  );
interface Attempt {
  level: number;
  primary_recipient_id: string;
  primary_basis: string;
  outcome: string;
  hr_copy_recipient_id: string | null;
  hr_copy_outcome: string | null;
  completed_at: Date | null;
}
const attempts = (reminderId: string) =>
  db(
    async (c) =>
      (
        await c.query<Attempt>('SELECT * FROM evaluation_reminder_attempts WHERE reminder_id = $1 ORDER BY level', [
          reminderId,
        ])
      ).rows,
  );
const notificationsOf = (recipientId: string) =>
  db(
    async (c) =>
      (
        await c.query<{ type: string; entity_id: string }>(
          'SELECT type, entity_id FROM notifications WHERE recipient_id = $1 ORDER BY created_at',
          [recipientId],
        )
      ).rows,
  );
const setInterval = (days: number) =>
  db((c) => c.query('UPDATE notification_settings SET late_evaluation_reminder_days = $1 WHERE id = 1', [days]));

/** A test SMTP double: records each message; `fail` decides the error thrown for a recipient (none: accepted). */
function smtp(fail: (to: string) => Error | null = () => null) {
  const sent: EmailMessage[] = [];
  const sender: EmailSender = {
    async send(message) {
      const error = fail(message.to);
      if (error) throw error;
      sent.push(message);
    },
  };
  return { sender, sent };
}

/** Runs the daily job on the isolated database (as ims_app) at `now`; `wrap` may change what the job reads. */
function run(
  now: Date,
  sender: EmailSender,
  options: { eventEmails?: boolean; wrap?: (inner: Queryable) => Queryable } = {},
) {
  const database: TransactionalDatabase = options.wrap
    ? {
        ...options.wrap(jobDb),
        transaction: (actor, work) => jobDb.transaction(actor, (tx) => work(options.wrap!(tx))),
      }
    : jobDb;
  return remindLateEvaluations(database, {
    now,
    eventEmails: options.eventEmails ?? true,
    sender: () => sender,
    siteBaseUrl: SITE,
  });
}

/** The job only ever handles this file's own training: every other tracking record is submitted or left out. */
const only =
  (reminderId: string) =>
  (inner: Queryable): Queryable => ({
    query: async (sql, params) => {
      const result = await inner.query(sql, params);
      if (sql.includes('SELECT r.id FROM evaluation_reminders r')) {
        const rows = result.rows.filter((row) => (row as { id: string }).id === reminderId);
        return { rows, rowCount: rows.length } as never;
      }
      return result as never;
    },
  });

const E1_AR = (name: string, trainee: string, field: string, date: string) => [
  `مرحبًا ${name}،`,
  `تم تسجيل انتهاء تدريب ${trainee} في مجال ${field} بتاريخ ${date}.`,
  'يرجى الدخول إلى نظام ProGineer وإكمال التقييم النهائي وإرساله. يمكنك حفظ التقييم كمسودة واستكماله لاحقًا.',
];
const E1_EN = (name: string, trainee: string, field: string, date: string) => [
  `Hello ${name},`,
  `HR has recorded the end of ${trainee}'s training in ${field}, with an actual end date of ${date}.`,
  'Please sign in to ProGineer to complete and submit the final evaluation. You can save a draft and finish it later.',
];
const VARIANT_A = [
  'المرشد النهائي لهذا التدريب يحمل دور المسؤول (Admin)، ولا يمكنه إجراء التقييم النهائي. لذلك، تم توجيه طلب التقييم إليك بصفتك مسؤول الموارد البشرية عن هذا التدريب.',
  'The final mentor for this training holds the Admin role and cannot complete the final evaluation. Therefore, this evaluation request has been directed to you as the responsible HR representative.',
];
const VARIANT_B = [
  'لا يمكن حاليًا توجيه تذكير التقييم النهائي إلى المرشد النهائي لهذا التدريب. لذلك، أُرسل إليك هذا التذكير بصفتك مسؤول الموارد البشرية لمتابعة استكمال التقييم.',
  'The final evaluation reminder cannot currently be directed to the final mentor for this training. Therefore, this reminder has been sent to you as the responsible HR representative to follow up on the evaluation.',
];
const E2 = (trainee: string, field: string, date: string) => [
  `نود تذكيرك بأن التقييم النهائي لتدريب ${trainee} في مجال ${field}، والمنتهي بتاريخ ${date}، لم يُرسل بعد.`,
  'يرجى استكمال التقييم وإرساله عبر نظام ProGineer.',
  `This is a reminder that the final evaluation for ${trainee}'s training in ${field}, which ended on ${date}, has not yet been submitted.`,
  'Please complete and submit the evaluation through ProGineer.',
];
const E3 = (trainee: string, field: string, date: string) => [
  `نود إعلامك بأن التقييم النهائي لتدريب ${trainee} في مجال ${field}، والمنتهي بتاريخ ${date}، ما زال غير مُرسل بعد تجاوز المدة المحددة للتقييم.`,
  'بصفتك مسؤول الموارد البشرية، يرجى متابعة استكمال التقييم مع المرشد النهائي أو إكماله بنفسك وفق صلاحياتك في النظام.',
  `The final evaluation for ${trainee}'s training in ${field}, which ended on ${date}, remains unsubmitted beyond the required evaluation period.`,
  'As the responsible HR representative, please follow up with the final mentor or complete the evaluation yourself, according to your permissions.',
];
const SIGN_OFF = ['مع تحيات فريق ProGineer.', 'Best regards,', 'ProGineer Team.'];
const lines = (m: EmailMessage) => m.textBody.split('\n');
const staffName = async (id: string) =>
  db(
    async (c) => (await c.query<{ n: string }>('SELECT full_name AS n FROM employees WHERE id = $1', [id])).rows[0]!.n,
  );

describe('the initial final-evaluation request (HR records the end)', () => {
  it('anchors the reminders at the ending, notifies the final mentor in-app and e-mails the exact text 1', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const before = api.emails.sent.length;
    const endedAt = await end(t);

    const [row] = await tracking(t.applicationId);
    expect(row).toBeDefined();
    expect(row!.interval_days).toBe(3);
    expect(row!.due_level).toBe(0);
    expect(Math.abs(new Date(row!.anchor_at).getTime() - endedAt.getTime())).toBeLessThan(5_000);
    expect(new Date(row!.next_due_at).getTime() - new Date(row!.anchor_at).getTime()).toBe(3 * DAY);
    expect(row!.last_success_at).toBeNull();

    expect(await notificationsOf(t.mentor.user.id)).toEqual([
      { type: 'EvaluationRequested', entity_id: t.applicationId },
    ]);
    expect((await notificationsOf(t.hr.user.id)).filter((n) => n.type === 'EvaluationRequested')).toEqual([]);

    const sent = api.emails.sent.slice(before);
    expect(sent.map((m) => m.to)).toEqual([t.mentor.email]);
    const mail = sent[0]!;
    expect(mail.subject).toBe('طلب إكمال التقييم النهائي / Final Evaluation Request');
    const name = await staffName(t.mentor.user.id);
    const text = lines(mail);
    for (const line of [
      ...E1_AR(name, 'Reminder Trainee', t.field.name, t.today),
      ...E1_EN(name, 'Reminder Trainee', t.field.name, t.today),
      ...SIGN_OFF,
      `${SITE}/employee/evaluations`,
    ]) {
      expect(text).toContain(line);
    }
    expect(mail.textBody).not.toContain(VARIANT_A[0]);
    expect(mail.htmlBody).toContain(`href="${SITE}/employee/evaluations"`);

    // The mentor sees it in their own inbox, about the training.
    const inbox = await body<{ notifications: { type: string; applicationId: string; traineeName: string }[] }>(
      await t.mentor.client.get('/api/notifications'),
    );
    expect(inbox.notifications[0]).toMatchObject({
      type: 'EvaluationRequested',
      applicationId: t.applicationId,
      traineeName: 'Reminder Trainee',
    });
  });

  it('an HR final mentor gets the request in the HR area', async () => {
    const t = await activeTraining(api, 'HR');
    const before = api.emails.sent.length;
    await end(t);
    const mail = api.emails.sent.slice(before).find((m) => m.to === t.mentor.email)!;
    expect(mail.textBody).toContain(`${SITE}/hr/evaluations`);
    expect(await notificationsOf(t.mentor.user.id)).toContainEqual({
      type: 'EvaluationRequested',
      entity_id: t.applicationId,
    });
    const inbox = await body<{ notifications: { type: string }[] }>(await t.mentor.client.get('/api/notifications'));
    expect(inbox.notifications.map((n) => n.type)).toContain('EvaluationRequested');
  });

  it('Q-C: a final mentor with the Admin role is replaced by the responsible HR, with variant A', async () => {
    const t = await activeTraining(api, 'Admin');
    const before = api.emails.sent.length;
    await end(t);
    expect(await notificationsOf(t.mentor.user.id)).toEqual([]);
    expect((await notificationsOf(t.hr.user.id)).filter((n) => n.type === 'EvaluationRequested')).toEqual([
      { type: 'EvaluationRequested', entity_id: t.applicationId },
    ]);
    const sent = api.emails.sent.slice(before);
    expect(sent.map((m) => m.to)).toEqual([t.hr.email]);
    const text = lines(sent[0]!);
    const hrName = await staffName(t.hr.user.id);
    for (const line of [
      ...E1_AR(hrName, 'Reminder Trainee', t.field.name, t.today),
      ...E1_EN(hrName, 'Reminder Trainee', t.field.name, t.today),
      ...VARIANT_A,
      `${SITE}/hr/evaluations`,
    ]) {
      expect(text).toContain(line);
    }
    // Variant A sits between the first approved paragraph and the second, in each language.
    expect(text.indexOf(VARIANT_A[0]!)).toBe(
      text.indexOf(E1_AR(hrName, 'Reminder Trainee', t.field.name, t.today)[1]!) + 1,
    );
  });

  it('a withdrawal has no evaluation: no tracking, no notice', async () => {
    const t = await activeTraining();
    const before = api.emails.sent.length;
    await end(t, 'withdraw');
    expect(await tracking(t.applicationId)).toEqual([]);
    expect(await notificationsOf(t.mentor.user.id)).toEqual([]);
    expect(api.emails.sent.slice(before).filter((m) => m.to === t.mentor.email)).toEqual([]);
  });

  it('with event e-mails off: the tracking and the in-app request only, no e-mail', async () => {
    const t = await activeTraining(apiNoEmails);
    const before = apiNoEmails.emails.sent.length;
    await end(t, 'complete', apiNoEmails);
    expect(await tracking(t.applicationId)).toHaveLength(1);
    expect(await notificationsOf(t.mentor.user.id)).toEqual([
      { type: 'EvaluationRequested', entity_id: t.applicationId },
    ]);
    expect(apiNoEmails.emails.sent.slice(before).filter((m) => m.to === t.mentor.email)).toEqual([]);
  });
});

describe('the daily late-evaluation reminders', () => {
  it('advances by elapsed intervals, sends one level at a time, escalates to HR from level 3, never repeats a level', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    const mentorName = await staffName(t.mentor.user.id);
    const hrName = await staffName(t.hr.user.id);

    // Before the first interval: nothing.
    let mail = smtp();
    let summary = await run(new Date(anchor.getTime() + 3 * DAY - HOUR), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(0);

    // Level 1: the final mentor, e-mail 2 exactly.
    const level1 = new Date(anchor.getTime() + 3 * DAY + HOUR);
    summary = await run(level1, mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1 });
    expect(mail.sent.map((m) => m.to)).toEqual([t.mentor.email]);
    expect(mail.sent[0]!.subject).toBe('تذكير بإرسال التقييم النهائي / Final Evaluation Reminder');
    for (const line of [
      `مرحبًا ${mentorName}،`,
      `Hello ${mentorName},`,
      ...E2('Reminder Trainee', t.field.name, t.today),
      ...SIGN_OFF,
      `${SITE}/employee/evaluations`,
    ]) {
      expect(lines(mail.sent[0]!)).toContain(line);
    }
    expect(mail.sent[0]!.textBody).not.toContain(VARIANT_B[0]);
    let state = (await tracking(t.applicationId))[0]!;
    expect(state).toMatchObject({ due_level: 1, last_success_level: 1 });
    expect(await attempts(row!.id)).toMatchObject([
      { level: 1, primary_basis: 'FinalMentor', outcome: 'Accepted', hr_copy_recipient_id: null },
    ]);

    // The same level is never attempted again, even by a second run at the same time.
    mail = smtp();
    summary = await run(new Date(level1.getTime() + HOUR), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);
    expect(mail.sent).toEqual([]);

    // A draft does not stop the reminders.
    await db((c) =>
      c.query(
        `INSERT INTO evaluations (id, application_id, assignment_id, status, version, created_at, updated_at)
         VALUES ($1, $2, $3, 'Draft', 0, now(), now())`,
        [crypto.randomUUID(), t.applicationId, t.assignmentId],
      ),
    );

    // Missed runs: at 3 intervals + 1 day the due level jumps to 3 and only that level is sent (one per run), with the
    // responsible HR's escalation copy (e-mail 3) beside the mentor's e-mail 2.
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 9 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1, hrCopies: 1 });
    expect(mail.sent.map((m) => m.to)).toEqual([t.mentor.email, t.hr.email]);
    const escalation = mail.sent[1]!;
    expect(escalation.subject).toBe('متابعة مطلوبة: تقييم نهائي متأخر / Follow-up Required: Overdue Final Evaluation');
    for (const line of [
      `مرحبًا ${hrName}،`,
      `Hello ${hrName},`,
      ...E3('Reminder Trainee', t.field.name, t.today),
      ...SIGN_OFF,
      `${SITE}/hr/evaluations`,
    ]) {
      expect(lines(escalation)).toContain(line);
    }
    state = (await tracking(t.applicationId))[0]!;
    expect(state).toMatchObject({ due_level: 3, last_success_level: 3 });
    expect(await attempts(row!.id)).toMatchObject([
      { level: 1, outcome: 'Accepted' },
      {
        level: 3,
        primary_basis: 'FinalMentor',
        outcome: 'Accepted',
        hr_copy_recipient_id: t.hr.user.id,
        hr_copy_outcome: 'Accepted',
      },
    ]);

    // The final submission stops them; a correction would not restart them (only the status is read).
    await db((c) =>
      c.query(
        `UPDATE evaluations SET status = 'Submitted', comment = 'Done', hiring_recommendation = 'Yes',
                submitted_by_id = $2, submitted_at = now()
          WHERE application_id = $1`,
        [t.applicationId, t.mentor.user.id],
      ),
    );
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 30 * DAY), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);
    expect(mail.sent).toEqual([]);
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(3); // not even advanced
  });

  it('B2 / edge 2 / edge 3: a failed or unknown level is never retried; an HR copy failure keeps the level sent', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);

    // Level 1: an explicit SMTP refusal.
    let mail = smtp(() => new EmailSendError('FAILED'));
    let summary = await run(new Date(anchor.getTime() + 3 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, failed: 1, accepted: 0 });
    expect((await tracking(t.applicationId))[0]).toMatchObject({ due_level: 1, last_success_at: null });
    // The next day, still level 1: no retry.
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 4 * DAY + HOUR), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);

    // Level 2: an unknown result (a dropped connection): recorded Unknown, never replayed.
    mail = smtp(() => new EmailSendError('UNKNOWN'));
    summary = await run(new Date(anchor.getTime() + 6 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, unknown: 1 });
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 7 * DAY + HOUR), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);

    // Level 3: the mentor accepted, the HR copy refused: the level counts as sent; the copy's result is its own.
    mail = smtp((to) => (to === t.hr.email ? new EmailSendError('FAILED') : null));
    summary = await run(new Date(anchor.getTime() + 9 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1, hrCopies: 1 });
    expect(await attempts(row!.id)).toMatchObject([
      { level: 1, outcome: 'Failed' },
      { level: 2, outcome: 'Unknown' },
      { level: 3, outcome: 'Accepted', hr_copy_outcome: 'Failed' },
    ]);
    expect((await tracking(t.applicationId))[0]).toMatchObject({ due_level: 3, last_success_level: 3 });
    // Never resent because the copy failed.
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 10 * DAY + HOUR), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);
  });

  it('edge 2: an attempt left Attempting (its result lost) is never replayed; the next level proceeds', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    // The outcome write fails: the attempt stays Attempting.
    const lose = (inner: Queryable): Queryable => ({
      query: async (sql, params) => {
        if (sql.includes('UPDATE evaluation_reminder_attempts SET outcome')) throw new Error('connection lost (test)');
        return only(row!.id)(inner).query(sql, params);
      },
    });
    let mail = smtp();
    let summary = await run(new Date(anchor.getTime() + 3 * DAY + HOUR), mail.sender, { wrap: lose });
    expect(summary).toMatchObject({ attempted: 1, errors: 1 });
    expect(await attempts(row!.id)).toMatchObject([{ level: 1, outcome: 'Attempting', completed_at: null }]);
    expect((await tracking(t.applicationId))[0]!.last_success_at).toBeNull();
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 4 * DAY + HOUR), mail.sender, { wrap: only(row!.id) });
    expect(summary.attempted).toBe(0);
    summary = await run(new Date(anchor.getTime() + 6 * DAY + HOUR), mail.sender, { wrap: only(row!.id) });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1 });
    expect((await attempts(row!.id)).map((a) => [a.level, a.outcome])).toEqual([
      [1, 'Attempting'],
      [2, 'Accepted'],
    ]);
  });

  it('Q-B and variant B: nobody eligible means no attempt; later the responsible HR gets e-mail 2 with variant B', async () => {
    await setInterval(3);
    const t = await activeTraining(api, 'Admin'); // the final mentor holds the Admin role
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    await setRole(t.hr.email, 'Employee', isolated.ownerUrl); // the responsible HR loses the HR role

    let mail = smtp();
    let summary = await run(new Date(anchor.getTime() + 3 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 0, noRecipient: 1 });
    expect(await attempts(row!.id)).toEqual([]);
    expect((await tracking(t.applicationId))[0]).toMatchObject({ due_level: 1, last_success_at: null });

    await setRole(t.hr.email, 'HR', isolated.ownerUrl);
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 4 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1 });
    expect(mail.sent.map((m) => m.to)).toEqual([t.hr.email]);
    const hrName = await staffName(t.hr.user.id);
    for (const line of [`مرحبًا ${hrName}،`, ...E2('Reminder Trainee', t.field.name, t.today), ...VARIANT_B]) {
      expect(lines(mail.sent[0]!)).toContain(line);
    }
    expect(await attempts(row!.id)).toMatchObject([
      { level: 1, primary_basis: 'ResponsibleHr', primary_recipient_id: t.hr.user.id, hr_copy_recipient_id: null },
    ]);

    // Level 3 with the HR as primary recipient: still e-mail 2 with variant B, and no copy to the same person.
    mail = smtp();
    summary = await run(new Date(anchor.getTime() + 9 * DAY + HOUR), mail.sender, { wrap });
    expect(mail.sent.map((m) => m.to)).toEqual([t.hr.email]);
    expect(mail.sent[0]!.textBody).toContain(VARIANT_B[1]);
  });

  it('Q-E: with event e-mails off nothing is reserved, the due level still advances; on resumption one catch-up only', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    const mail = smtp();
    let summary = await run(new Date(anchor.getTime() + 7 * DAY), mail.sender, { wrap, eventEmails: false });
    expect(summary).toMatchObject({ attempted: 0, paused: 1 });
    expect(await attempts(row!.id)).toEqual([]);
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(2);

    summary = await run(new Date(anchor.getTime() + 7 * DAY + HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1 });
    expect(mail.sent).toHaveLength(1);
    expect((await attempts(row!.id)).map((a) => a.level)).toEqual([2]);
  });

  it('never two successful reminders less than 24 hours apart (interval of 1 day, DST-short day)', async () => {
    await setInterval(1);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    const mail = smtp();
    const first = new Date(anchor.getTime() + DAY + HOUR);
    expect((await run(first, mail.sender, { wrap })).accepted).toBe(1);
    // 23 hours later the next level is due but the last success is too recent.
    const tooSoon = new Date(first.getTime() + 23 * HOUR);
    expect((await run(tooSoon, mail.sender, { wrap })).attempted).toBe(0);
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(2);
    // From 24 hours on it goes.
    expect((await run(new Date(first.getTime() + 24 * HOUR), mail.sender, { wrap })).accepted).toBe(1);
    expect(mail.sent).toHaveLength(2);
    await setInterval(3);
  });

  it('isolates errors: one training that cannot be checked does not stop the others', async () => {
    await setInterval(3);
    const a = await activeTraining();
    const b = await activeTraining();
    const anchorA = await end(a);
    await end(b);
    const [ra] = await tracking(a.applicationId);
    const [rb] = await tracking(b.applicationId);
    const wrap = (inner: Queryable): Queryable => ({
      query: async (sql, params) => {
        if (sql.includes('FROM evaluation_reminders WHERE id = $1 FOR UPDATE') && params?.[0] === ra!.id) {
          throw new Error('row unavailable (test)');
        }
        const result = await inner.query(sql, params);
        if (sql.includes('SELECT r.id FROM evaluation_reminders r')) {
          const rows = result.rows.filter((row) => [ra!.id, rb!.id].includes((row as { id: string }).id));
          return { rows, rowCount: rows.length } as never;
        }
        return result as never;
      },
    });
    const mail = smtp();
    const summary = await run(new Date(anchorA.getTime() + 3 * DAY + 2 * HOUR), mail.sender, { wrap });
    expect(summary).toMatchObject({ candidates: 2, errors: 1, attempted: 1, accepted: 1 });
    expect(mail.sent.map((m) => m.to)).toEqual([b.mentor.email]);
  });
});

describe('interval changes with the stored due moment of the current level (owner option 1, 2026-11-24)', () => {
  /** A run `days` after the anchor, 3 hours before that day's due moment (as 07:00 UTC against a 10:00 anchor). */
  const day = (anchor: Date, days: number) => new Date(anchor.getTime() + days * DAY - 3 * HOUR);
  const refused = () => smtp(() => new EmailSendError('FAILED'));

  it('A. 3 → 5 → 3 after level 2 without a success: still level 2, nothing due, no escalation', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    await run(day(anchor, 4), refused().sender, { wrap }); // level 1, refused
    await run(day(anchor, 7), refused().sender, { wrap }); // level 2, refused
    expect((await tracking(t.applicationId))[0]).toMatchObject({ due_level: 2, last_success_at: null });
    expect(new Date((await tracking(t.applicationId))[0]!.current_level_due_at!).getTime()).toBe(
      new Date(row!.anchor_at).getTime() + 6 * DAY,
    );

    await setInterval(5);
    const mail = smtp();
    expect((await run(day(anchor, 8), mail.sender, { wrap })).attempted).toBe(0);
    await setInterval(3);
    const summary = await run(day(anchor, 9), mail.sender, { wrap });
    expect(summary.attempted).toBe(0);
    expect(mail.sent).toEqual([]); // no reminder, no HR escalation copy
    const state = (await tracking(t.applicationId))[0]!;
    expect(state.due_level).toBe(2);
    expect(new Date(state.current_level_due_at!).getTime()).toBe(new Date(row!.anchor_at).getTime() + 6 * DAY);
    expect((await attempts(row!.id)).map((a) => [a.level, a.outcome])).toEqual([
      [1, 'Failed'],
      [2, 'Failed'],
    ]);
  });

  it('B. 3 → 5 → 2 from level 1: level 2 to the mentor only, no early third level or HR copy', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    await run(day(anchor, 4), refused().sender, { wrap });
    await setInterval(5);
    await run(day(anchor, 5), smtp().sender, { wrap });
    await setInterval(2);
    const mail = smtp();
    const summary = await run(day(anchor, 6), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1, hrCopies: 0 });
    expect(mail.sent.map((m) => m.to)).toEqual([t.mentor.email]);
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(2);
    expect((await attempts(row!.id)).map((a) => [a.level, a.hr_copy_recipient_id])).toEqual([
      [1, null],
      [2, null],
    ]);
    await setInterval(3);
  });

  it('C. missed runs, then successive changes: each due moment counted once, one attempt per run', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    // First run after 4 elapsed intervals: one catch-up attempt only, at level 4 (with the HR copy), refused.
    const first = await run(day(anchor, 13), refused().sender, { wrap });
    expect(first).toMatchObject({ attempted: 1, failed: 1 });
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(4);
    await setInterval(5);
    expect((await run(day(anchor, 14), smtp().sender, { wrap })).attempted).toBe(0);
    await setInterval(2);
    const mail = smtp();
    const summary = await run(day(anchor, 15), mail.sender, { wrap });
    expect(summary).toMatchObject({ attempted: 1, accepted: 1 });
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(5); // not 6
    expect((await attempts(row!.id)).map((a) => a.level)).toEqual([4, 5]);
    await setInterval(3);
  });

  it('D. changes while event e-mails are off: levels advance correctly, nothing reserved; one send on resumption', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    const mail = smtp();
    await run(day(anchor, 4), mail.sender, { wrap, eventEmails: false });
    await setInterval(5);
    await run(day(anchor, 5), mail.sender, { wrap, eventEmails: false });
    await setInterval(3);
    const paused = await run(day(anchor, 6), mail.sender, { wrap, eventEmails: false });
    expect(paused).toMatchObject({ attempted: 0, paused: 1 });
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(1); // the change back to 3 recounts nothing
    expect(await attempts(row!.id)).toEqual([]);
    expect(mail.sent).toEqual([]);

    const resumed = await run(day(anchor, 7), mail.sender, { wrap });
    expect(resumed).toMatchObject({ attempted: 1, accepted: 1 });
    expect((await tracking(t.applicationId))[0]!.due_level).toBe(2);
    expect((await attempts(row!.id)).map((a) => a.level)).toEqual([2]);
  });

  it('E. changes before and after the first accepted send: scheduled from it, no repeated level', async () => {
    await setInterval(5);
    const t = await activeTraining();
    const anchor = await end(t); // anchored with 5 days
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    await setInterval(3); // changed before the first level: counted from the anchor
    const mail = smtp();
    const firstRun = day(anchor, 4);
    expect((await run(firstRun, mail.sender, { wrap })).accepted).toBe(1);
    const afterFirst = (await tracking(t.applicationId))[0]!;
    expect(afterFirst).toMatchObject({ due_level: 1, last_success_level: 1 });
    expect(new Date(afterFirst.current_level_due_at!).getTime()).toBe(new Date(row!.anchor_at).getTime() + 3 * DAY);
    expect(new Date(afterFirst.last_success_at!).getTime()).toBe(firstRun.getTime());

    await setInterval(5); // longer after the first send: due 5 days after it, nothing now
    expect((await run(day(anchor, 5), mail.sender, { wrap })).attempted).toBe(0);
    await setInterval(2); // shorter: due 2 days after the send, which is this run
    const second = await run(new Date(firstRun.getTime() + 2 * DAY), mail.sender, { wrap });
    expect(second).toMatchObject({ attempted: 1, accepted: 1 });
    const state = (await tracking(t.applicationId))[0]!;
    expect(state).toMatchObject({ due_level: 2, last_success_level: 2 });
    expect(new Date(state.current_level_due_at!).getTime()).toBe(firstRun.getTime() + 2 * DAY);
    expect((await run(new Date(firstRun.getTime() + 2 * DAY + HOUR), mail.sender, { wrap })).attempted).toBe(0);
    expect((await attempts(row!.id)).map((a) => [a.level, a.outcome])).toEqual([
      [1, 'Accepted'],
      [2, 'Accepted'],
    ]);
    await setInterval(3);
  });
});

describe('advanceSchedule (NEW-37 b: an interval change applies from the last successful send)', () => {
  const anchor = new Date('2027-01-01T10:00:00Z');
  const at = (days: number) => new Date(anchor.getTime() + days * DAY);

  it('counts every elapsed interval', () => {
    expect(
      advanceSchedule(
        {
          anchor_at: anchor,
          interval_days: 3,
          due_level: 0,
          next_due_at: at(3),
          current_level_due_at: null,
          last_success_at: null,
        },
        3,
        at(10),
      ),
    ).toEqual({ intervalDays: 3, dueLevel: 3, nextDueAt: at(12), currentLevelDueAt: at(9) });
  });

  it('a shorter interval restarts from the last success and keeps the level; nothing already counted is recounted', () => {
    // Level 2 (due at day 6) counted, last success at day 3; changed to 2 days on day 7: next due at day 7 (3 + 2·2).
    expect(
      advanceSchedule(
        {
          anchor_at: anchor,
          interval_days: 3,
          due_level: 2,
          next_due_at: at(9),
          current_level_due_at: at(6),
          last_success_at: at(3),
        },
        2,
        at(6.5),
      ),
    ).toEqual({ intervalDays: 2, dueLevel: 2, nextDueAt: at(7), currentLevelDueAt: at(6) });
  });

  it('a longer interval also counts from the last success (or the anchor) and keeps the level', () => {
    expect(
      advanceSchedule(
        {
          anchor_at: anchor,
          interval_days: 3,
          due_level: 1,
          next_due_at: at(6),
          current_level_due_at: at(3),
          last_success_at: null,
        },
        5,
        at(4),
      ),
    ).toEqual({ intervalDays: 5, dueLevel: 1, nextDueAt: at(5), currentLevelDueAt: at(3) });
  });

  /** Applies the runs in turn, as the daily job stores its result: [instant, interval read at that run]. */
  const replay = (runs: [Date, number][], start = 3) => {
    let row = {
      anchor_at: anchor,
      interval_days: start,
      due_level: 0,
      next_due_at: at(start),
      current_level_due_at: null as Date | null,
      last_success_at: null as Date | null,
    };
    return runs.map(([now, interval]) => {
      const s = advanceSchedule(row, interval, now);
      row = {
        ...row,
        interval_days: s.intervalDays,
        due_level: s.dueLevel,
        next_due_at: s.nextDueAt,
        current_level_due_at: s.currentLevelDueAt,
      };
      return s.dueLevel;
    });
  };

  it('regression: 3 → 5 → 3 after level 2 without a success never counts an elapsed level twice', () => {
    // The investigation's reference (anchor + 3 days = level 1, + 6 = level 2; runs 3 hours before each 10:00).
    expect(
      replay([
        [at(3.875), 3],
        [at(6.875), 3],
        [at(7.875), 5],
        [at(8.875), 3],
      ]),
    ).toEqual([1, 2, 2, 2]);
  });

  it('regression: 3 → 5 → 2 from level 1 reaches level 2, not an early third (escalation) level', () => {
    expect(
      replay([
        [at(3.875), 3],
        [at(4.875), 5],
        [at(5.875), 2],
      ]),
    ).toEqual([1, 1, 2]);
  });

  it('regression: missed runs, then 3 → 5 → 2, counts each due moment once', () => {
    expect(
      replay([
        [at(12.875), 3],
        [at(13.875), 5],
        [at(14.875), 2],
      ]),
    ).toEqual([4, 4, 5]);
  });

  it('a change that is not observed by a run (two changes between runs) is the last value read', () => {
    expect(
      replay([
        [at(3.875), 3],
        [at(6.875), 3],
        [at(8.875), 3],
      ]),
    ).toEqual([1, 2, 2]);
  });
});

describe('SMTP result classification (Q-D, B2, edge 2)', () => {
  it.each([
    [null, 550, 'FAILED'],
    [null, 421, 'FAILED'],
    ['EAUTH', null, 'FAILED'],
    ['EENVELOPE', null, 'FAILED'],
    ['EDNS', null, 'FAILED'],
    ['ECONNREFUSED', null, 'FAILED'],
    ['ETIMEDOUT', null, 'UNKNOWN'],
    ['ESOCKET', null, 'UNKNOWN'],
    [null, null, 'UNKNOWN'],
  ])('%s / %s → %s', (code, responseCode, outcome) => {
    expect(smtpFailureOutcome(code, responseCode)).toBe(outcome);
  });

  it('an unconfigured provider is a definite failure; any other error is unknown', async () => {
    await setInterval(3);
    const t = await activeTraining();
    const anchor = await end(t);
    const [row] = await tracking(t.applicationId);
    const wrap = only(row!.id);
    await run(new Date(anchor.getTime() + 3 * DAY + HOUR), smtp(() => new EmailNotConfiguredError()).sender, { wrap });
    await run(new Date(anchor.getTime() + 6 * DAY + HOUR), smtp(() => new Error('boom')).sender, { wrap });
    expect((await attempts(row!.id)).map((a) => a.outcome)).toEqual(['Failed', 'Unknown']);
  });
});

describe('Admin audit-log privacy (AD-74 B3)', () => {
  it('never returns EvaluationRequested notification entries, while other notification entries stay visible', async () => {
    const t = await activeTraining();
    await end(t);
    const recorded = await db(
      async (c) =>
        (
          await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM audit_logs
            WHERE table_name = 'notifications' AND new_values ->> 'type' = 'EvaluationRequested'`,
          )
        ).rows[0]!.n,
    );
    expect(recorded).toBeGreaterThan(0); // recorded internally

    const seen: { table: string; description: unknown }[] = [];
    let cursor: string | null = null;
    do {
      const response = await admin.client.get(
        `/api/admin/audit-logs?table=notifications${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(response.status).toBe(200);
      const page = await body<{ entries: { table: string; description: unknown }[]; nextCursor: string | null }>(
        response,
      );
      seen.push(...page.entries);
      cursor = page.nextCursor;
    } while (cursor);
    const visible = await db(
      async (c) =>
        (
          await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM audit_logs
            WHERE table_name = 'notifications'
              AND entity_id NOT IN (SELECT id::text FROM notifications WHERE type = 'EvaluationRequested')`,
          )
        ).rows[0]!.n,
    );
    expect(seen).toHaveLength(visible);
    expect(visible).toBeGreaterThan(0);
    expect(JSON.stringify(seen)).not.toContain('EvaluationRequested');

    // The read of the notification by its recipient is hidden too.
    const inbox = await body<{ notifications: { id: string; type: string }[] }>(
      await t.mentor.client.get('/api/notifications'),
    );
    const request = inbox.notifications.find((n) => n.type === 'EvaluationRequested')!;
    expect((await t.mentor.client.post(`/api/notifications/${request.id}/read`)).status).toBe(204);
    const after = await body<{ entries: unknown[] }>(
      await admin.client.get('/api/admin/audit-logs?table=notifications&operation=UPDATE'),
    );
    expect(JSON.stringify(after.entries)).not.toContain(request.id);
    expect(JSON.stringify(after.entries)).not.toContain('EvaluationRequested');
  });
});

describe('EvaluationRequested visibility follows the current right to evaluate (R28/C2, owner option 2)', () => {
  interface Inbox {
    unreadCount: number;
    notifications: { id: string; type: string; applicationId: string | null; isRead: boolean }[];
  }
  const inbox = async (client: TestClient) => {
    const response = await client.get('/api/notifications');
    expect(response.status).toBe(200);
    return body<Inbox>(response);
  };
  const requestsIn = (box: Inbox, applicationId: string) =>
    box.notifications.filter((n) => n.type === 'EvaluationRequested' && n.applicationId === applicationId);
  const stored = (recipientId: string, applicationId: string) =>
    db(
      async (c) =>
        (
          await c.query<{ id: string; is_read: boolean }>(
            "SELECT id, is_read FROM notifications WHERE recipient_id = $1 AND type = 'EvaluationRequested' AND entity_id = $2",
            [recipientId, applicationId],
          )
        ).rows,
    );
  const evaluationStatus = async (client: TestClient, applicationId: string) =>
    (await client.get(`/api/evaluations/${applicationId}`)).status;

  it('Employee → Admin: hidden (no notifications for an Admin, C4); the record stays', async () => {
    const t = await activeTraining();
    await end(t);
    const [record] = await stored(t.mentor.user.id, t.applicationId);
    expect(requestsIn(await inbox(t.mentor.client), t.applicationId)).toHaveLength(1);

    await setRole(t.mentor.email, 'Admin', isolated.ownerUrl);
    expect((await t.mentor.client.get('/api/notifications')).status).toBe(403);
    expect((await t.mentor.client.post(`/api/notifications/${record!.id}/read`)).status).toBe(403);
    expect(await stored(t.mentor.user.id, t.applicationId)).toEqual([{ id: record!.id, is_read: false }]);
    await setRole(t.mentor.email, 'Employee', isolated.ownerUrl);
  });

  it('Employee → HR while still the final mentor: still visible, countable and markable', async () => {
    const t = await activeTraining();
    await end(t);
    await setRole(t.mentor.email, 'HR', isolated.ownerUrl);
    const box = await inbox(t.mentor.client);
    const [request] = requestsIn(box, t.applicationId);
    expect(request).toBeDefined();
    expect(box.unreadCount).toBeGreaterThanOrEqual(1);
    expect(await evaluationStatus(t.mentor.client, t.applicationId)).toBe(200); // R27 rights unchanged
    expect((await t.mentor.client.post(`/api/notifications/${request!.id}/read`)).status).toBe(204);
    expect(await stored(t.mentor.user.id, t.applicationId)).toEqual([{ id: request!.id, is_read: true }]);
  });

  it('HR → Employee while still the final mentor: still visible', async () => {
    const t = await activeTraining(api, 'HR'); // an HR user who is the final mentor
    await end(t);
    await setRole(t.mentor.email, 'Employee', isolated.ownerUrl);
    expect(requestsIn(await inbox(t.mentor.client), t.applicationId)).toHaveLength(1);
    expect(await evaluationStatus(t.mentor.client, t.applicationId)).toBe(200);
  });

  it('HR → Employee and no longer eligible: hidden from the list, the count and marking read; the record stays', async () => {
    const t = await activeTraining(api, 'Admin'); // Q-C: the request went to the responsible HR
    await end(t);
    const [record] = await stored(t.hr.user.id, t.applicationId);
    expect(record).toBeDefined();
    const before = await inbox(t.hr.client);
    expect(requestsIn(before, t.applicationId)).toHaveLength(1);

    await setRole(t.hr.email, 'Employee', isolated.ownerUrl);
    const after = await inbox(t.hr.client);
    expect(requestsIn(after, t.applicationId)).toEqual([]);
    const unreadVisible = after.notifications.filter((n) => !n.isRead).length;
    expect(after.unreadCount).toBe(unreadVisible); // the hidden request is not counted
    expect(after.notifications.some((n) => n.id === record!.id)).toBe(false);
    expect((await t.hr.client.post(`/api/notifications/${record!.id}/read`)).status).toBe(404);
    expect(await stored(t.hr.user.id, t.applicationId)).toEqual([{ id: record!.id, is_read: false }]);
    expect(await evaluationStatus(t.hr.client, t.applicationId)).toBe(404); // R27 rights unchanged

    // Back to HR (still the responsible HR): visible again, the same record.
    await setRole(t.hr.email, 'HR', isolated.ownerUrl);
    expect(requestsIn(await inbox(t.hr.client), t.applicationId).map((n) => n.id)).toEqual([record!.id]);
  });

  it('the responsible HR replaced: their request is hidden, the new HR has none; other types are unaffected', async () => {
    const t = await activeTraining(api, 'Admin');
    await end(t);
    const [record] = await stored(t.hr.user.id, t.applicationId);
    const beforeBox = await inbox(t.hr.client);
    const beforeUnread = beforeBox.unreadCount;
    const otherBefore = beforeBox.notifications.filter((n) => n.type !== 'EvaluationRequested');
    expect(otherBefore.length).toBeGreaterThan(0); // e.g. ApplicationSubmitted, as HR

    const successor = await signInStaff(api, 'HR');
    const replaced = await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, {
      hrId: successor.user.id,
    });
    expect(replaced.status).toBe(200);

    const after = await inbox(t.hr.client);
    expect(requestsIn(after, t.applicationId)).toEqual([]);
    expect(after.notifications.filter((n) => n.type !== 'EvaluationRequested').map((n) => n.id)).toEqual(
      otherBefore.map((n) => n.id),
    );
    expect(after.unreadCount).toBe((await inbox(t.hr.client)).unreadCount);
    expect(after.unreadCount).toBe(beforeUnread - 1); // the hidden, unread request is no longer counted
    expect((await t.hr.client.post(`/api/notifications/${record!.id}/read`)).status).toBe(404);
    expect(await stored(t.hr.user.id, t.applicationId)).toEqual([{ id: record!.id, is_read: false }]);
    expect(await evaluationStatus(t.hr.client, t.applicationId)).toBe(404);
    // No notification is created for the successor by the replacement (no new notification is introduced).
    expect(await stored(successor.user.id, t.applicationId)).toEqual([]);
    expect(await evaluationStatus(successor.client, t.applicationId)).toBe(200);
  });
});
