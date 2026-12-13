import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Bindings } from '../src/config';
import { Database } from '../src/db';
import { calendarDate } from '../src/domain/training';
import type { EmailMessage, EmailSender } from '../src/email';
import { PENDING_REMINDER_CRON } from '../src/features/notifications/pendingRequestReminders';
import { addCalendarDays } from '../src/features/notifications/trainingEndingNotices';
import {
  isWeeklySummaryRun,
  loadWeeklySummary,
  officialNineAm,
  renderWeeklySummary,
  reportingWindow,
  sendWeeklySummary,
} from '../src/features/notifications/weeklySummary';
import { createScheduledHandler } from '../src/scheduled';
import { setRole, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * R48 HR weekly summary (AD-62; owner decisions of the R48 Phase 2B approval, answering NEW-27, NEW-28 and NEW-31):
 * one organization-wide e-mail to every HR user, every Thursday 09:00 Asia/Hebron, at most one attempt per week and
 * recipient. Runs on databases of its own (it changes roles and counts every record). E-mail is always a test double:
 * nothing is sent. The job is called directly with explicit instants, and through the Cron handler for the schedule.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient; user: { id: string }; email: string };
let jobDb: Database;

const ACTIVATED = new Date('2020-01-01T00:00:00Z');
const SITE = 'http://localhost:4200';

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api({}, { EVENT_EMAILS: 'disabled' });
  admin = await signInStaff(api, 'Admin');
  jobDb = new Database(isolated.appUrl);
});
afterAll(async () => {
  await jobDb?.close();
});

/** A recording e-mail double (never sends anything); `fail` makes every send fail like a refused SMTP transaction. */
function mailbox(fail = false) {
  const sent: EmailMessage[] = [];
  const sender: EmailSender = {
    async send(message) {
      if (fail) throw new Error('SMTP refused (test double)');
      sent.push(message);
    },
  };
  return { sent, sender };
}

/** The first Thursday on or after `date` (YYYY-MM-DD). */
function thursdayFrom(date: string): string {
  for (let i = 0; i < 7; i++) {
    const day = addCalendarDays(date, i);
    if (new Date(`${day}T12:00:00Z`).getUTCDay() === 4) return day;
  }
  throw new Error('no Thursday');
}

const run = (
  now: Date,
  options: { db?: Database; fail?: boolean; eventEmails?: boolean; activatedAt?: Date | null } = {},
) => {
  const mail = mailbox(options.fail);
  return sendWeeklySummary(options.db ?? jobDb, {
    now,
    eventEmails: options.eventEmails ?? true,
    emailConfigured: true,
    activatedAt: options.activatedAt === undefined ? ACTIVATED : options.activatedAt,
    sender: () => mail.sender,
    siteBaseUrl: SITE,
  }).then((result) => ({ result, sent: mail.sent }));
};

const owner = <T>(work: (client: pg.Client) => Promise<T>, url = isolated.ownerUrl) => withDb(work, url);

async function deliveries(reportDate: string, url = isolated.ownerUrl) {
  return owner(async (db) => {
    const { rows } = await db.query<{ recipient_id: string; outcome: string }>(
      'SELECT recipient_id, outcome FROM weekly_summary_deliveries WHERE report_date = $1 ORDER BY recipient_id',
      [reportDate],
    );
    return rows;
  }, url);
}

async function hrUsers(url = isolated.ownerUrl) {
  return owner(async (db) => {
    const { rows } = await db.query<{ id: string; email: string }>(
      "SELECT id, email FROM employees WHERE role = 'HR' ORDER BY id",
    );
    return rows;
  }, url);
}

describe('the schedule (Thursday 09:00 Asia/Hebron)', () => {
  it('converts 09:00 Asia/Hebron to UTC in winter (UTC+2) and summer (UTC+3)', () => {
    expect(officialNineAm('2031-01-16').toISOString()).toBe('2031-01-16T07:00:00.000Z');
    expect(officialNineAm('2031-07-17').toISOString()).toBe('2031-07-17T06:00:00.000Z');
  });

  it('acts only on the 09:xx run of a Thursday', () => {
    expect(isWeeklySummaryRun(new Date('2031-01-16T07:00:00Z'))).toBe(true); // Thursday, winter
    expect(isWeeklySummaryRun(new Date('2031-01-16T06:00:00Z'))).toBe(false); // 08:00 local
    expect(isWeeklySummaryRun(new Date('2031-07-17T06:00:00Z'))).toBe(true); // Thursday, summer
    expect(isWeeklySummaryRun(new Date('2031-07-17T07:00:00Z'))).toBe(false); // 10:00 local
    for (const day of ['2031-01-15', '2031-01-17', '2031-01-20']) {
      expect(isWeeklySummaryRun(officialNineAm(day))).toBe(false); // Wednesday, Friday, Monday
    }
  });

  it('takes both window boundaries at 09:00 local, also across a change of the clocks (start included, end excluded)', () => {
    const days = Array.from({ length: 365 }, (_, i) => addCalendarDays('2031-01-01', i));
    const changes = days.filter(
      (d, i) => i > 0 && officialNineAm(d).getUTCHours() !== officialNineAm(days[i - 1]!).getUTCHours(),
    );
    expect(changes).toHaveLength(2);
    for (const change of changes) {
      const thursday = thursdayFrom(change);
      const window = reportingWindow(officialNineAm(thursday));
      expect(window.reportDate).toBe(thursday);
      expect(window.startDate).toBe(addCalendarDays(thursday, -7));
      expect(window.start).toEqual(officialNineAm(window.startDate));
      expect(window.end).toEqual(officialNineAm(thursday));
      expect(calendarDate(window.start)).toBe(window.startDate);
      // The week that contains the change is 167 or 169 hours long, not 168.
      if (window.start.getUTCHours() !== window.end.getUTCHours()) {
        expect([167, 169]).toContain((window.end.getTime() - window.start.getTime()) / 3_600_000);
      }
    }
  });
});

describe('the Cron Trigger (0 6,7 * * *)', () => {
  async function cron(at: Date, extra: Record<string, string> = {}, fail = false) {
    const mail = mailbox(fail);
    const ctx = createExecutionContext();
    createScheduledHandler({ now: () => at, emailSender: () => mail.sender })(
      createScheduledController({ scheduledTime: at.getTime(), cron: PENDING_REMINDER_CRON }),
      {
        ...(env as unknown as Bindings),
        DATABASE_URL: isolated.appUrl,
        EVENT_EMAILS: 'enabled',
        EMAIL_PROVIDER: 'log',
        PENDING_REMINDERS_ACTIVATED_AT: '2100-01-01T00:00:00Z', // the pending-request reminders find nothing to do
        WEEKLY_SUMMARY_ACTIVATED_AT: '2020-01-01T00:00:00Z',
        ...extra,
      },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return mail.sent.filter((m) => m.subject.includes('HR Weekly Summary'));
  }

  it('sends once per HR user on the Thursday 09:00 run (winter and summer); other runs and days send nothing', async () => {
    await signInStaff(api, 'HR');
    for (const thursday of ['2032-01-15', '2032-07-15']) {
      const nine = officialNineAm(thursday);
      const other = new Date(nine.getTime() + (nine.getUTCHours() === 7 ? -1 : 1) * 3_600_000);
      expect(await cron(other)).toEqual([]); // the other UTC hour of that Thursday
      expect(await cron(officialNineAm(addCalendarDays(thursday, -1)))).toEqual([]); // Wednesday 09:00
      const sent = await cron(nine);
      const hr = await hrUsers();
      expect(sent.map((m) => m.to).sort()).toEqual(hr.map((h) => h.email).sort());
      expect(await deliveries(thursday)).toHaveLength(hr.length);
    }
  });

  it('a missed Thursday is skipped: no catch-up later that day, the next day or at the next Thursday (NEW-31)', async () => {
    const missed = '2032-02-05';
    const nine = officialNineAm(missed);
    expect(await cron(new Date(nine.getTime() + 3_600_000))).toEqual([]); // 10:00 the same Thursday
    expect(await cron(officialNineAm(addCalendarDays(missed, 1)))).toEqual([]); // Friday 09:00
    const next = await cron(officialNineAm(addCalendarDays(missed, 7)));
    expect(next.length).toBeGreaterThan(0);
    expect(next.every((m) => m.subject.includes(`${missed} – ${addCalendarDays(missed, 7)}`))).toBe(true);
    expect(await deliveries(missed)).toEqual([]);
  });

  it('repeated and overlapping invocations of the same run send to each HR user once', async () => {
    const thursday = '2032-02-19';
    const nine = officialNineAm(thursday);
    const all = (await Promise.all([cron(nine), cron(nine), cron(nine)])).flat();
    const again = await cron(nine);
    const hr = await hrUsers();
    expect(all.map((m) => m.to).sort()).toEqual(hr.map((h) => h.email).sort());
    expect(again).toEqual([]);
    expect(await deliveries(thursday)).toHaveLength(hr.length);
  });

  it('does nothing without a valid activation, before the activation, or with e-mails disabled (nothing consumed)', async () => {
    const thursday = '2032-03-04';
    const nine = officialNineAm(thursday);
    for (const value of ['', '   ', 'not-a-date', '2032-03-04', '2032-03-04T09:00:00+02:00']) {
      expect(await cron(nine, { WEEKLY_SUMMARY_ACTIVATED_AT: value })).toEqual([]);
    }
    expect(await cron(nine, { WEEKLY_SUMMARY_ACTIVATED_AT: '2032-03-04T07:00:01Z' })).toEqual([]); // after this run
    expect(await cron(nine, { EVENT_EMAILS: 'disabled' })).toEqual([]);
    expect(await cron(nine, { EMAIL_PROVIDER: '' })).toEqual([]); // no provider configured
    expect(await deliveries(thursday)).toEqual([]);

    // The same run, once enabled and activated: the week was never consumed.
    const sent = await cron(nine, { WEEKLY_SUMMARY_ACTIVATED_AT: '2032-03-04T07:00:00Z' });
    expect(sent.length).toBe((await hrUsers()).length);
  });
});

describe('the recipients', () => {
  it('every current HR user, and nobody else (Admin, Employee, Trainee never), with the same organization-wide summary', async () => {
    const hrA = await signInStaff(api, 'HR');
    const hrB = await signInStaff(api, 'HR');
    const employee = await signInStaff(api, 'Employee');
    const trainee = await signInTrainee(api);
    const { sent } = await run(officialNineAm('2032-04-01'));
    const to = sent.map((m) => m.to);
    expect(to).toEqual(expect.arrayContaining([hrA.email, hrB.email]));
    expect(to.sort()).toEqual((await hrUsers()).map((h) => h.email).sort());
    for (const other of [admin.email, employee.email, trainee.email]) expect(to).not.toContain(other.toLowerCase());
    // Organization-wide: the same text for every recipient.
    expect(new Set(sent.map((m) => m.textBody)).size).toBe(1);
    expect(new Set(sent.map((m) => m.subject)).size).toBe(1);
  });

  it('follows role changes made before the send', async () => {
    const leaving = await signInStaff(api, 'HR');
    const joining = await signInStaff(api, 'Employee');
    await setRole(leaving.email, 'Employee', isolated.ownerUrl);
    await setRole(joining.email, 'HR', isolated.ownerUrl);
    const { sent } = await run(officialNineAm('2032-04-08'));
    const to = sent.map((m) => m.to);
    expect(to).toContain(joining.email.toLowerCase());
    expect(to).not.toContain(leaving.email.toLowerCase());
  });

  it('skips an HR user whose address is not valid (logged, no attempt recorded), and still sends to the others', async () => {
    const broken = await signInStaff(api, 'HR');
    const original = broken.email.toLowerCase();
    await owner((db) => db.query("UPDATE employees SET email = 'not-an-address' WHERE id = $1", [broken.user.id]));
    try {
      const thursday = '2032-04-15';
      const { result, sent } = await run(officialNineAm(thursday));
      expect(result?.invalidAddresses).toBe(1);
      expect(sent.map((m) => m.to)).not.toContain('not-an-address');
      expect((await deliveries(thursday)).map((d) => d.recipient_id)).not.toContain(broken.user.id);
      expect(sent.length).toBe((await hrUsers()).length - 1);
    } finally {
      await owner((db) => db.query('UPDATE employees SET email = $2 WHERE id = $1', [broken.user.id, original]));
    }
  });
});

describe('delivery: at most one attempt per week and recipient', () => {
  it('an SMTP failure is recorded as Failed and never retried', async () => {
    const thursday = '2032-05-06';
    const failed = await run(officialNineAm(thursday), { fail: true });
    const hr = await hrUsers();
    expect(failed.result?.emailsFailed).toBe(hr.length);
    expect((await deliveries(thursday)).map((d) => d.outcome)).toEqual(hr.map(() => 'Failed'));
    const retry = await run(officialNineAm(thursday));
    expect(retry.sent).toEqual([]);
    expect(retry.result?.skipped).toBe(hr.length);
  });

  it('an attempt whose outcome is unknown (left Attempting) is never resent', async () => {
    const thursday = '2032-05-13';
    const [first, ...others] = await hrUsers();
    await owner(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await db.query(
        `INSERT INTO weekly_summary_deliveries (id, report_date, recipient_id, attempted_at, outcome)
         VALUES ($1, $2, $3, now(), 'Attempting')`,
        [crypto.randomUUID(), thursday, first!.id],
      );
      await db.query('COMMIT');
    });
    const { sent } = await run(officialNineAm(thursday));
    expect(sent.map((m) => m.to).sort()).toEqual(others.map((h) => h.email).sort());
    const rows = await deliveries(thursday);
    expect(rows.find((r) => r.recipient_id === first!.id)?.outcome).toBe('Attempting');
  });

  it('concurrent runs (separate connections) send to each recipient once and record Accepted', async () => {
    const thursday = '2032-05-20';
    const dbs = [new Database(isolated.appUrl), new Database(isolated.appUrl)];
    try {
      const results = await Promise.all([
        run(officialNineAm(thursday)),
        ...dbs.map((db) => run(officialNineAm(thursday), { db })),
      ]);
      const hr = await hrUsers();
      expect(results.flatMap((r) => r.sent.map((m) => m.to)).sort()).toEqual(hr.map((h) => h.email).sort());
      expect((await deliveries(thursday)).map((d) => d.outcome)).toEqual(hr.map(() => 'Accepted'));
    } finally {
      await Promise.all(dbs.map((db) => db.close()));
    }
  });

  it('with EVENT_EMAILS disabled nothing is read or recorded; the same run sends once enabled', async () => {
    const thursday = '2032-05-27';
    expect((await run(officialNineAm(thursday), { eventEmails: false })).result).toBeNull();
    expect(await deliveries(thursday)).toEqual([]);
    expect((await run(officialNineAm(thursday))).sent.length).toBe((await hrUsers()).length);
  });

  it('the database refuses a second delivery for the same week and recipient, and the Worker cannot delete one', async () => {
    const thursday = '2032-06-03';
    await run(officialNineAm(thursday));
    const [first] = await deliveries(thursday);
    await expect(
      owner((db) =>
        db.query(
          `INSERT INTO weekly_summary_deliveries (id, report_date, recipient_id, attempted_at, outcome)
           VALUES ($1, $2, $3, now(), 'Attempting')`,
          [crypto.randomUUID(), thursday, first!.recipient_id],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      jobDb.query('DELETE FROM weekly_summary_deliveries WHERE report_date = $1', [thursday]),
    ).rejects.toThrow();
    await expect(
      jobDb.query("UPDATE weekly_summary_deliveries SET report_date = '2032-06-10' WHERE report_date = $1", [thursday]),
    ).rejects.toThrow();
  });
});

describe('the six sections (a database of their own, exact counts)', () => {
  let metrics: IsolatedDatabase;
  let mApi: TestApi;
  let mDb: Database;
  let mAdmin: { client: TestClient; user: { id: string }; email: string };

  beforeAll(async () => {
    metrics = await createIsolatedDatabase();
    mApi = metrics.api({}, { EVENT_EMAILS: 'disabled' });
    mAdmin = await signInStaff(mApi, 'Admin');
    mDb = new Database(metrics.appUrl);
  });
  afterAll(async () => {
    await mDb?.close();
  });

  const mOwner = <T>(work: (client: pg.Client) => Promise<T>) => withDb(work, metrics.ownerUrl);
  const asSystem = (sql: string, params: unknown[]) =>
    mOwner(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      const result = await db.query(sql, params);
      await db.query('COMMIT');
      return result;
    });

  it('counts each section from its authoritative records, with start-included / end-excluded boundaries', async () => {
    // The week whose window contains the present moment (the endings below are recorded now).
    const now = mApi.clock.now();
    let report = thursdayFrom(calendarDate(now));
    if (officialNineAm(report) <= now) report = addCalendarDays(report, 7);
    const at = officialNineAm(report);
    const window = reportingWindow(at);
    expect(window.start <= now && now < window.end).toBe(true);

    const hr = await signInStaff(mApi, 'HR');
    const mentor = await signInStaff(mApi, 'Employee');
    const field = await newField(mAdmin.client);
    const trainee = async (name: string) => {
      const t = await signInTrainee(mApi);
      return submitApplication(t.client, field.id, name);
    };
    const accepted = async (name: string) => {
      const id = await trainee(name);
      expect((await hr.client.post(`/api/hr/applications/${id}/accept`)).status).toBe(200);
      return id;
    };

    // 1. Applications by submission time: 2 now + 1 exactly at the start are in; at the end and just before are out.
    const apps = await Promise.all(['A now', 'B now', 'C start', 'D end', 'E before'].map((n) => trainee(n)));
    const setSubmitted = (id: string, when: Date) =>
      asSystem('UPDATE training_applications SET submitted_at = $2 WHERE id = $1', [id, when]);
    await setSubmitted(apps[2]!, window.start);
    await setSubmitted(apps[3]!, window.end);
    await setSubmitted(apps[4]!, new Date(window.start.getTime() - 1));

    // 2. Mentor requests by creation time, whatever their status.
    const requestFor = async (applicationId: string, status: string, when: Date) =>
      asSystem(
        `INSERT INTO mentor_requests (id, employee_id, application_id, note, status, requested_at, decided_at, decided_by_id)
         VALUES ($1, $2, $3, 'Synthetic', $4, $5, $6, $7)`,
        [
          crypto.randomUUID(),
          mentor.user.id,
          applicationId,
          status,
          when,
          status === 'Pending' ? null : now,
          status === 'Pending' ? null : hr.user.id,
        ],
      );
    const available = await accepted('F available');
    await requestFor(available, 'Pending', now);
    await requestFor(available, 'Rejected', window.start);
    await requestFor(available, 'Approved', window.end); // out (end excluded)

    // 3–5. Trainings: some ended now through HR's endpoints, the rest Active or in other states.
    const today = calendarDate(now);
    const assignment = async (name: string, planned: string, status = 'Active') =>
      seedAssignment(
        await accepted(name),
        mentor.user.id,
        addCalendarDays(today, -20),
        planned,
        status,
        metrics.ownerUrl,
      );
    const completed = await assignment('G completed', today);
    const endedEarly = await assignment('H ended early', addCalendarDays(today, 30));
    const withdrawn = await assignment('I withdrawn', addCalendarDays(today, 30));
    expect((await hr.client.post(`/api/hr/assignments/${completed}/complete`, { endDate: today })).status).toBe(200);
    expect(
      (
        await hr.client.post(`/api/hr/assignments/${endedEarly}/complete`, {
          endDate: today,
          reason: 'Synthetic early end',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await hr.client.post(`/api/hr/assignments/${withdrawn}/withdraw`, {
          endDate: today,
          reason: 'Synthetic withdrawal',
        })
      ).status,
    ).toBe(200);
    await assignment('J transferred', addCalendarDays(today, 10), 'Transferred');
    await assignment('K completed earlier', addCalendarDays(today, -1), 'Completed'); // inserted as Completed: no transition

    // 6. Approaching end: today … today + 6 of the report date are listed; + 7 and yesterday are not.
    const reportToday = window.reportDate;
    await mOwner((db) => db.query('UPDATE notification_settings SET training_ending_notice_days = 1 WHERE id = 1'));
    await assignment('L ends today', reportToday);
    await assignment('M ends in 6', addCalendarDays(reportToday, 6));
    await assignment('N ends in 7', addCalendarDays(reportToday, 7));
    await assignment('O ended yesterday', addCalendarDays(reportToday, -1));

    const { result, sent } = await run(at, { db: mDb });
    expect(result).toMatchObject({ recipients: 1, attempted: 1, emailsAccepted: 1 });
    const [mail] = sent;
    expect(mail!.to).toBe(hr.email.toLowerCase());
    const text = mail!.textBody;
    // A, B (now) and C (at the start), plus the ten applications F–O created below for the trainings: all submitted now.
    expect(text).toContain('New training applications: 13');
    expect(text).toContain('New requests to train a trainee: 2');
    // Active now: F has no assignment; L, M, N, O are Active (G, H, I ended; J Transferred; K Completed).
    expect(text).toContain('Active trainings now: 4');
    expect(text).toContain('Trainings completed this week: 1'); // G (K was inserted as Completed: no transition)
    expect(text).toContain('Trainings ended early this week: 1'); // H (I is Withdrawn, J Transferred: not counted)
    expect(text).toContain('Trainings ending within 7 days: 2');
    expect(text).toContain(`L ends today — ${field.name} — Mentor: `);
    expect(text).toContain(`Planned end date: ${reportToday}`);
    expect(text).toContain(`M ends in 6 — ${field.name} — Mentor: `);
    expect(text).not.toContain('N ends in 7');
    expect(text).not.toContain('O ended yesterday');
    expect(text).toContain('طلبات التدريب الجديدة: 13');
    expect(text).toContain('التدريبات المكتملة هذا الأسبوع: 1');
    expect(text).toContain('التدريبات المنتهية مبكرًا هذا الأسبوع: 1');
    expect(text).toContain('تدريبات تقترب من نهايتها خلال 7 أيام: 2');
    // No personal data beyond the approved fields: no e-mail address of anyone, no CV or attachment link.
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]+/);
    expect(mail!.htmlBody).not.toMatch(/mailto:|\/api\/files|attachment/i);
  });

  it('counts a transition at its audited moment: a window starting at it includes it, one ending at it does not', async () => {
    const moments = await mOwner(async (db) => {
      const { rows } = await db.query<{ status: string; occurred_at: Date }>(
        `SELECT new_values ->> 'status' AS status, occurred_at FROM audit_logs
          WHERE table_name = 'assignments' AND operation = 'UPDATE'
            AND new_values ->> 'status' IN ('Completed', 'EndedEarly') AND old_values ->> 'status' = 'Active'`,
      );
      return rows;
    });
    expect(moments.map((m) => m.status).sort()).toEqual(['Completed', 'EndedEarly']);
    const base = reportingWindow(officialNineAm('2033-03-03'));
    for (const { status, occurred_at } of moments) {
      const at = new Date(occurred_at);
      const key = status === 'Completed' ? 'completedThisWeek' : 'endedEarlyThisWeek';
      const startingAt = await loadWeeklySummary(mDb, { ...base, start: at, end: new Date(at.getTime() + 1) });
      const endingAt = await loadWeeklySummary(mDb, { ...base, start: new Date(at.getTime() - 86_400_000), end: at });
      expect(startingAt[key]).toBe(1);
      expect(endingAt[key]).toBe(0);
    }
  });

  it('an empty week is still sent, with zeros, and the current state of the trainings', async () => {
    const thursday = '2033-03-03';
    const { sent } = await run(officialNineAm(thursday), { db: mDb });
    expect(sent).toHaveLength(1);
    const text = sent[0]!.textBody;
    expect(text).toContain('New training applications: 0');
    expect(text).toContain('New requests to train a trainee: 0');
    expect(text).toContain('Trainings completed this week: 0');
    expect(text).toContain('Trainings ended early this week: 0');
    expect(text).toContain('Active trainings now: 4');
    expect(text).toContain('Trainings ending within 7 days: 0');
    expect(text).toContain('No trainings are ending within the next 7 days.');
  });
});

describe('the e-mail', () => {
  const window = reportingWindow(officialNineAm('2031-01-16'));
  const data = {
    newApplications: 3,
    newMentorRequests: 1,
    activeTrainings: 5,
    completedThisWeek: 2,
    endedEarlyThisWeek: 1,
    approaching: [
      { traineeName: 'Maya <b>Khalil</b>', field: 'Backend', mentorName: 'Omar Khaled', plannedEndDate: '2031-01-20' },
      { traineeName: null, field: 'QA', mentorName: 'لينا حداد', plannedEndDate: '2031-01-21' },
    ],
  };
  const mail = renderWeeklySummary(data, window, `${SITE}/`, 'hr@company.example');

  it('has a bilingual subject with the reporting period, Arabic first', () => {
    expect(mail.to).toBe('hr@company.example');
    expect(mail.subject).toBe(
      'الملخص الأسبوعي للموارد البشرية: 2031-01-09 – 2031-01-16 / HR Weekly Summary: 2031-01-09 – 2031-01-16',
    );
  });

  it('has the same content in HTML (Arabic RTL, then English LTR, escaped) and plain text', () => {
    const html = mail.htmlBody;
    expect(html.indexOf('dir="rtl" lang="ar"')).toBeGreaterThan(-1);
    expect(html.indexOf('dir="rtl" lang="ar"')).toBeLessThan(html.indexOf('dir="ltr" lang="en"'));
    expect(html).toContain('Maya &lt;b&gt;Khalil&lt;/b&gt;');
    expect(html).not.toContain('<b>Khalil</b>');
    expect(html).toContain(`href="${SITE}/hr/trainings"`);
    const text = mail.textBody;
    expect(text.indexOf('فترة التقرير')).toBeLessThan(text.indexOf('Reporting period'));
    expect(text).toContain(
      'Reporting period: from Thursday 2031-01-09 at 09:00 to Thursday 2031-01-16 at 09:00 (Palestine time).',
    );
    expect(text).toContain('— — QA — Mentor: لينا حداد — Planned end date: 2031-01-21'); // a trainee without a name
    for (const line of [
      'New training applications: 3',
      'New requests to train a trainee: 1',
      'Active trainings now: 5',
      'Trainings completed this week: 2',
      'Trainings ended early this week: 1',
      'Trainings ending within 7 days: 2',
    ]) {
      expect(text).toContain(line);
    }
    expect(text).not.toContain('No trainings are ending');
  });
});
