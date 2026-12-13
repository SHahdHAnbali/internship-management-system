import { createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Bindings } from '../src/config';
import { Database } from '../src/db';
import { calendarDate } from '../src/domain/training';
import type { EmailSender } from '../src/email';
import { isPendingReminderRun, PENDING_REMINDER_CRON } from '../src/features/notifications/pendingRequestReminders';
import {
  addCalendarDays,
  noticeTrainingEndings,
  noticeWindow,
} from '../src/features/notifications/trainingEndingNotices';
import { createScheduledHandler, TRANSFER_CRON } from '../src/scheduled';
import { body, setRole, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * R47 "training ending soon" (AD-66; owner decisions of the R47 Phase 2A approval): the daily in-app notice to the
 * current mentor (Employee role) and the current responsible HR (HR role) of every Active training whose planned end date
 * is within the Admin's notice window, at most once per training, recipient and planned end date. This file changes the
 * Admin interval and staff roles, so it runs on a database of its own (test/isolated-database.ts). The job is called
 * directly with explicit instants, and through the Cron handler for the 09:00 Asia/Hebron rule; no e-mail is involved.
 * Every assertion is about the trainings each test creates (other tests' trainings may share the window).
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient; user: { id: string }; email: string };
let jobDb: Database;

/** 09:00 Asia/Hebron on `date` (07:00 UTC in winter, 06:00 UTC in summer). */
function nineAm(date: string): Date {
  for (const hour of ['06', '07']) {
    const at = new Date(`${date}T${hour}:00:00Z`);
    if (isPendingReminderRun(at) && calendarDate(at) === date) return at;
  }
  throw new Error(`no 09:00 Asia/Hebron run on ${date}`);
}

let TODAY: string;
let NOW: Date;

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api({}, { EVENT_EMAILS: 'disabled' });
  admin = await signInStaff(api, 'Admin');
  jobDb = new Database(isolated.appUrl);
  // The endpoints (extension, transfer) use the API's clock; the job runs at 09:00 on the same Asia/Hebron day.
  TODAY = calendarDate(api.clock.now());
  NOW = nineAm(TODAY);
});
afterAll(async () => {
  await jobDb?.close();
});

const owner = <T>(work: (client: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
const run = (now: Date = NOW, db: Database = jobDb) => noticeTrainingEndings(db, { now });

async function setInterval(days: number) {
  await owner((db) =>
    db.query('UPDATE notification_settings SET training_ending_notice_days = $1 WHERE id = 1', [days]),
  );
}

/** An Active training accepted by `hr` (its responsible HR) with an Employee mentor, ending `endInDays` after `today`. */
async function training(endInDays: number, options: { today?: string; status?: string } = {}) {
  const today = options.today ?? TODAY;
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const trainee = await signInTrainee(api);
  const field = await newField(admin.client);
  const traineeName = `Ending ${crypto.randomUUID().slice(0, 8)}`;
  const applicationId = await submitApplication(trainee.client, field.id, traineeName);
  expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  const plannedEnd = addCalendarDays(today, endInDays);
  const assignmentId = await seedAssignment(
    applicationId,
    mentor.user.id,
    addCalendarDays(today, -30),
    plannedEnd,
    options.status ?? 'Active',
    isolated.ownerUrl,
  );
  return { hr, mentor, field, traineeName, applicationId, assignmentId, plannedEnd };
}

/** The notices of a training: who was notified for which planned end date. */
async function notices(applicationId: string) {
  return owner(async (db) => {
    const { rows } = await db.query<{
      id: string;
      recipient_id: string;
      planned_end_date: string;
      assignment_id: string;
    }>(
      `SELECT id, recipient_id, planned_end_date::text, assignment_id FROM training_ending_notices
        WHERE application_id = $1 ORDER BY notified_at, recipient_id`,
      [applicationId],
    );
    return rows;
  });
}

/** The TrainingEndingSoon notifications of a training, per recipient (through its notices). */
async function notifications(applicationId: string) {
  return owner(async (db) => {
    const { rows } = await db.query<{ recipient_id: string; planned_end_date: string; is_read: boolean }>(
      `SELECT n.recipient_id, x.planned_end_date::text, n.is_read
         FROM notifications n JOIN training_ending_notices x ON x.id = n.entity_id
        WHERE n.type = 'TrainingEndingSoon' AND x.application_id = $1
        ORDER BY x.notified_at, n.recipient_id`,
      [applicationId],
    );
    return rows;
  });
}

const pairs = (rows: { recipient_id: string; planned_end_date: string }[]) =>
  rows.map((r) => `${r.recipient_id}@${r.planned_end_date}`).sort();

/** A transfer recorded directly (the outgoing assignment ends, a new Active one for `employeeId` keeps the end date). */
async function transferDirectly(assignmentId: string, employeeId: string) {
  return owner(async (db) => {
    await db.query('BEGIN');
    await db.query("SELECT set_config('ims.actor_type', 'System', true)");
    const { rows } = await db.query<{ application_id: string; end_date: string }>(
      `SELECT application_id, end_date::text FROM assignments WHERE id = $1 AND status = 'Active' FOR UPDATE`,
      [assignmentId],
    );
    await db.query(
      `UPDATE assignments SET status = 'Transferred', end_date = GREATEST(start_date, $2::date - 1) WHERE id = $1`,
      [assignmentId, TODAY],
    );
    const incoming = crypto.randomUUID();
    await db.query(
      `INSERT INTO assignments (id, application_id, employee_id, start_date, end_date, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'Active', now())`,
      [incoming, rows[0]!.application_id, employeeId, TODAY, rows[0]!.end_date],
    );
    await db.query('COMMIT');
    return incoming;
  });
}

describe('the notice window (Admin interval, both ends included)', () => {
  it('computes the window from today in Asia/Hebron and the interval', () => {
    expect(noticeWindow('2027-01-28', 7)).toEqual({ first: '2027-01-28', last: '2027-02-04' });
    expect(noticeWindow('2028-02-25', 5)).toEqual({ first: '2028-02-25', last: '2028-03-01' }); // leap year
    expect(addCalendarDays('2026-12-31', 1)).toBe('2027-01-01');
  });

  it('notifies a training ending today and one ending in exactly N days; not N+1 days, nor yesterday', async () => {
    await setInterval(7);
    const today = await training(0);
    const inN = await training(7);
    const afterN = await training(8);
    const yesterday = await training(-1);

    await run();

    for (const t of [today, inN]) {
      expect(pairs(await notices(t.applicationId))).toEqual(
        [`${t.mentor.user.id}@${t.plannedEnd}`, `${t.hr.user.id}@${t.plannedEnd}`].sort(),
      );
      expect(pairs(await notifications(t.applicationId))).toEqual(pairs(await notices(t.applicationId)));
    }
    expect(await notices(afterN.applicationId)).toEqual([]);
    expect(await notices(yesterday.applicationId)).toEqual([]);
  });

  it('uses the Admin interval as it is at each check (never a fixed 7 days)', async () => {
    await setInterval(3);
    const inFive = await training(5);
    const inThree = await training(3);
    await run();
    expect(await notices(inFive.applicationId)).toEqual([]);
    expect(await notices(inThree.applicationId)).toHaveLength(2);

    await setInterval(10);
    const inTen = await training(10);
    await run();
    expect(await notices(inFive.applicationId)).toHaveLength(2); // now inside the wider window
    expect(await notices(inTen.applicationId)).toHaveLength(2);
    await setInterval(7);
  });

  it('changing the interval never re-notifies an unchanged planned end date', async () => {
    await setInterval(7);
    const t = await training(2);
    await run();
    const first = await notices(t.applicationId);
    expect(first).toHaveLength(2);
    for (const days of [3, 14, 2, 7]) {
      await setInterval(days);
      await run();
    }
    expect(await notices(t.applicationId)).toEqual(first);
    expect(await notifications(t.applicationId)).toHaveLength(2);
  });
});

describe('the training state', () => {
  it('notifies Active trainings only (Completed, EndedEarly, Withdrawn and Transferred are never notified)', async () => {
    await setInterval(7);
    const active = await training(3);
    const ended = await Promise.all(
      ['Completed', 'EndedEarly', 'Withdrawn', 'Transferred'].map((status) => training(3, { status })),
    );
    await run();
    expect(await notices(active.applicationId)).toHaveLength(2);
    for (const t of ended) expect(await notices(t.applicationId)).toEqual([]);
  });

  it('includes trainings already inside the window on the first run (no launch cutoff)', async () => {
    const t = await training(1);
    // Created "before the feature": nothing exists for it yet; the first check notifies it.
    expect(await notices(t.applicationId)).toEqual([]);
    await run();
    expect(await notices(t.applicationId)).toHaveLength(2);
  });
});

describe('the recipients', () => {
  it('skips a mentor who no longer holds the Employee role and still notifies the responsible HR', async () => {
    const t = await training(4);
    await setRole(t.mentor.email, 'HR', isolated.ownerUrl);
    await run();
    expect(pairs(await notices(t.applicationId))).toEqual([`${t.hr.user.id}@${t.plannedEnd}`]);

    // Nobody is notified in the mentor's place; restoring the role later lets the mentor be notified once.
    await setRole(t.mentor.email, 'Employee', isolated.ownerUrl);
    await run();
    expect(pairs(await notices(t.applicationId))).toEqual(
      [`${t.hr.user.id}@${t.plannedEnd}`, `${t.mentor.user.id}@${t.plannedEnd}`].sort(),
    );
  });

  it('skips a responsible HR who no longer holds the HR role and still notifies the mentor', async () => {
    const t = await training(4);
    await setRole(t.hr.email, 'Employee', isolated.ownerUrl);
    await run();
    expect(pairs(await notices(t.applicationId))).toEqual([`${t.mentor.user.id}@${t.plannedEnd}`]);
  });

  it('a transfer inside the window notifies the new mentor only (the previous mentor and the HR are not re-notified)', async () => {
    const t = await training(5);
    await run();
    expect(await notices(t.applicationId)).toHaveLength(2);

    const newMentor = await signInStaff(api, 'Employee');
    const response = await t.hr.client.post(`/api/hr/assignments/${t.assignmentId}/transfer`, {
      employeeId: newMentor.user.id,
      transferDate: TODAY,
      reason: 'Synthetic transfer',
    });
    expect(response.status).toBe(200);
    await run();
    await run();

    expect(pairs(await notices(t.applicationId))).toEqual(
      [
        `${t.mentor.user.id}@${t.plannedEnd}`,
        `${t.hr.user.id}@${t.plannedEnd}`,
        `${newMentor.user.id}@${t.plannedEnd}`,
      ].sort(),
    );
    expect(await notifications(t.applicationId)).toHaveLength(3);
  });

  it('a mentor who returns after a transfer is not notified again for the same planned end date', async () => {
    const t = await training(5);
    await run();
    const other = await signInStaff(api, 'Employee');
    const second = await transferDirectly(t.assignmentId, other.user.id);
    await run();
    await transferDirectly(second, t.mentor.user.id); // back to the first mentor, same planned end date
    await run();
    expect(pairs(await notices(t.applicationId))).toEqual(
      [
        `${t.mentor.user.id}@${t.plannedEnd}`,
        `${t.hr.user.id}@${t.plannedEnd}`,
        `${other.user.id}@${t.plannedEnd}`,
      ].sort(),
    );
  });

  it('a new responsible HR is notified; the previous one is not notified again', async () => {
    const t = await training(5);
    await run();
    const newHr = await signInStaff(api, 'HR');
    const appointed = await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, {
      hrId: newHr.user.id,
    });
    expect(appointed.status).toBe(200);
    await run();
    await run();
    expect(pairs(await notices(t.applicationId))).toEqual(
      [
        `${t.mentor.user.id}@${t.plannedEnd}`,
        `${t.hr.user.id}@${t.plannedEnd}`,
        `${newHr.user.id}@${t.plannedEnd}`,
      ].sort(),
    );
  });
});

describe('at most one notice per training, recipient and planned end date', () => {
  it('a repeated run adds nothing', async () => {
    const t = await training(6);
    const first = await run();
    expect(first.notified).toBeGreaterThanOrEqual(2);
    const before = await notices(t.applicationId);
    await run();
    await run();
    expect(await notices(t.applicationId)).toEqual(before);
    expect(await notifications(t.applicationId)).toHaveLength(2);
  });

  it('concurrent runs notify each recipient once', async () => {
    const t = await training(6);
    const other = new Database(isolated.appUrl);
    const third = new Database(isolated.appUrl);
    try {
      await Promise.all([run(NOW, jobDb), run(NOW, other), run(NOW, third)]);
    } finally {
      await other.close();
      await third.close();
    }
    expect(await notices(t.applicationId)).toHaveLength(2);
    expect(await notifications(t.applicationId)).toHaveLength(2);
  });

  it('each extension to a new planned end date is notified once more; the earlier notices stay', async () => {
    const t = await training(2);
    await run();
    const extend = async (endDate: string) =>
      expect(
        (
          await t.hr.client.post(`/api/hr/assignments/${t.assignmentId}/extend`, {
            endDate,
            reason: 'Synthetic extension',
          })
        ).status,
      ).toBe(200);

    const second = addCalendarDays(TODAY, 4);
    await extend(second);
    await run();
    await run();
    const third = addCalendarDays(TODAY, 6);
    await extend(third);
    await run();

    const recipients = [t.mentor.user.id, t.hr.user.id];
    expect(pairs(await notices(t.applicationId))).toEqual(
      [t.plannedEnd, second, third].flatMap((date) => recipients.map((r) => `${r}@${date}`)).sort(),
    );
    expect(await notifications(t.applicationId)).toHaveLength(6);
  });

  it('an extension beyond the window is notified only once it is inside it', async () => {
    const t = await training(3);
    await run();
    const later = addCalendarDays(TODAY, 20);
    const response = await t.hr.client.post(`/api/hr/assignments/${t.assignmentId}/extend`, {
      endDate: later,
      reason: 'Synthetic extension',
    });
    expect(response.status).toBe(200);
    await run();
    expect(await notices(t.applicationId)).toHaveLength(2); // only the earlier date
    await run(nineAm(addCalendarDays(TODAY, 14)));
    expect(pairs(await notices(t.applicationId))).toContain(`${t.hr.user.id}@${later}`);
    expect(await notices(t.applicationId)).toHaveLength(4);
  });

  it('a planned end date that comes back to one already notified is not notified again', async () => {
    const t = await training(2);
    await run();
    const changed = addCalendarDays(TODAY, 5);
    const restore = async (date: string) =>
      owner(async (db) => {
        await db.query('BEGIN');
        await db.query("SELECT set_config('ims.actor_type', 'System', true)");
        await db.query('UPDATE assignments SET end_date = $2 WHERE id = $1', [t.assignmentId, date]);
        await db.query('COMMIT');
      });
    await restore(changed);
    await run();
    await restore(t.plannedEnd); // back to the first date (not possible through the API; checked at the database level)
    await run();
    await restore(changed);
    await run();
    expect(await notices(t.applicationId)).toHaveLength(4); // two dates × two recipients
    expect(await notifications(t.applicationId)).toHaveLength(4);
  });

  it('the database refuses a second notice for the same training, recipient and date', async () => {
    const t = await training(2);
    await run();
    const [existing] = await notices(t.applicationId);
    await expect(
      owner((db) =>
        db.query(
          `INSERT INTO training_ending_notices
                  (id, application_id, assignment_id, recipient_id, recipient_role, planned_end_date, notified_at)
           VALUES ($1, $2, $3, $4, 'HR', $5, now())`,
          [crypto.randomUUID(), t.applicationId, t.assignmentId, existing!.recipient_id, existing!.planned_end_date],
        ),
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });
});

describe('the records', () => {
  it('audits the notice and its notification as the System actor; the Worker cannot change or delete them', async () => {
    const t = await training(1);
    await run();
    const [notice] = await notices(t.applicationId);
    const audit = await owner(async (db) => {
      const { rows } = await db.query<{ table_name: string; operation: string; actor_type: string }>(
        `SELECT table_name, operation, actor_type FROM audit_logs
          WHERE table_name IN ('training_ending_notices', 'notifications') AND entity_id = ANY($1::text[])
          ORDER BY id`,
        [[notice!.id, ...(await notificationIds(notice!.id))]],
      );
      return rows;
    });
    expect(audit).toEqual(
      expect.arrayContaining([
        { table_name: 'training_ending_notices', operation: 'INSERT', actor_type: 'System' },
        { table_name: 'notifications', operation: 'INSERT', actor_type: 'System' },
      ]),
    );
    await expect(
      jobDb.query('UPDATE training_ending_notices SET planned_end_date = planned_end_date WHERE id = $1', [notice!.id]),
    ).rejects.toThrow();
    await expect(jobDb.query('DELETE FROM training_ending_notices WHERE id = $1', [notice!.id])).rejects.toThrow();
  });

  it('the notifications list shows the notice to its recipients in their role, with the trainee, field and date', async () => {
    const t = await training(3);
    await run();
    for (const who of [t.mentor, t.hr]) {
      const inbox = await body<{
        notifications: {
          type: string;
          applicationId: string;
          traineeName: string;
          fieldName: string;
          plannedEndDate: string | null;
        }[];
      }>(await who.client.get('/api/notifications'));
      const notice = inbox.notifications.find(
        (n) => n.type === 'TrainingEndingSoon' && n.applicationId === t.applicationId,
      );
      expect(notice).toMatchObject({
        traineeName: t.traineeName,
        fieldName: t.field.name,
        plannedEndDate: t.plannedEnd,
      });
    }
    // Other types keep their shape (no planned end date).
    const hrInbox = await body<{ notifications: { type: string; plannedEndDate: string | null }[] }>(
      await t.hr.client.get('/api/notifications'),
    );
    const submitted = hrInbox.notifications.find((n) => n.type === 'ApplicationSubmitted');
    expect(submitted?.plannedEndDate ?? null).toBeNull();
  });
});

describe("C2: after a role change the previous role's notices are hidden, and kept", () => {
  type Inbox = {
    unreadCount: number;
    notifications: { id: string; type: string; applicationId: string | null; isRead: boolean }[];
  };
  const inbox = async (client: TestClient) => body<Inbox>(await client.get('/api/notifications'));
  const endingSoon = (box: Inbox, applicationId: string) =>
    box.notifications.filter((n) => n.type === 'TrainingEndingSoon' && n.applicationId === applicationId);

  it('records the role each notice was addressed to: Employee for the mentor, HR for the responsible HR', async () => {
    const t = await training(2);
    await run();
    const roles = await owner(async (db) => {
      const { rows } = await db.query<{ recipient_id: string; recipient_role: string }>(
        'SELECT recipient_id, recipient_role FROM training_ending_notices WHERE application_id = $1',
        [t.applicationId],
      );
      return Object.fromEntries(rows.map((r) => [r.recipient_id, r.recipient_role]));
    });
    expect(roles).toEqual({ [t.mentor.user.id]: 'Employee', [t.hr.user.id]: 'HR' });
  });

  it('Employee → HR: the mentor notice is hidden from the list, the unread count and marking read; shown again as Employee', async () => {
    const t = await training(2);
    await run();
    const before = await inbox(t.mentor.client);
    const [notice] = endingSoon(before, t.applicationId);
    expect(notice).toBeDefined();

    await setRole(t.mentor.email, 'HR', isolated.ownerUrl);
    const asHr = await inbox(t.mentor.client);
    expect(endingSoon(asHr, t.applicationId)).toEqual([]);
    expect(asHr.unreadCount).toBe(before.unreadCount - 1);
    expect((await t.mentor.client.post(`/api/notifications/${notice!.id}/read`)).status).toBe(404);
    expect(await notifications(t.applicationId)).toHaveLength(2); // kept in the database

    await setRole(t.mentor.email, 'Employee', isolated.ownerUrl);
    expect(endingSoon(await inbox(t.mentor.client), t.applicationId)).toHaveLength(1);
    expect((await t.mentor.client.post(`/api/notifications/${notice!.id}/read`)).status).toBe(204);
  });

  it('HR → Employee: the responsible HR notice is hidden, and shown again as HR', async () => {
    const t = await training(2);
    await run();
    const [notice] = endingSoon(await inbox(t.hr.client), t.applicationId);
    expect(notice).toBeDefined();

    await setRole(t.hr.email, 'Employee', isolated.ownerUrl);
    expect(endingSoon(await inbox(t.hr.client), t.applicationId)).toEqual([]);
    expect((await t.hr.client.post(`/api/notifications/${notice!.id}/read`)).status).toBe(404);

    await setRole(t.hr.email, 'HR', isolated.ownerUrl);
    expect(endingSoon(await inbox(t.hr.client), t.applicationId)).toHaveLength(1);
  });

  it('a later notice addressed in the new role is shown in it (an extension after the role change)', async () => {
    const t = await training(2);
    await run();
    // The mentor becomes HR and is appointed responsible HR of the same training, which is then extended.
    await setRole(t.mentor.email, 'HR', isolated.ownerUrl);
    const appointed = await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, {
      hrId: t.mentor.user.id,
    });
    expect(appointed.status).toBe(200);
    const later = addCalendarDays(TODAY, 5);
    await owner(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'System', true)");
      await db.query('UPDATE assignments SET end_date = $2 WHERE id = $1', [t.assignmentId, later]);
      await db.query('COMMIT');
    });
    await run();
    const shown = endingSoon(await inbox(t.mentor.client), t.applicationId);
    expect(shown).toHaveLength(1); // the HR notice for the new date; the earlier Employee notice stays hidden
    expect(await notices(t.applicationId)).toHaveLength(3);
  });

  it('leaves the other notification types as they were (each role sees only its own types)', async () => {
    const t = await training(2);
    const hrBox = await inbox(t.hr.client);
    expect(
      hrBox.notifications.some((n) => n.type === 'ApplicationSubmitted' && n.applicationId === t.applicationId),
    ).toBe(true);
    await setRole(t.hr.email, 'Employee', isolated.ownerUrl);
    const asEmployee = await inbox(t.hr.client);
    expect(asEmployee.notifications.some((n) => n.type === 'ApplicationSubmitted')).toBe(false);
    await setRole(t.hr.email, 'HR', isolated.ownerUrl);
    expect(
      (await inbox(t.hr.client)).notifications.some(
        (n) => n.type === 'ApplicationSubmitted' && n.applicationId === t.applicationId,
      ),
    ).toBe(true);
  });
});

async function notificationIds(noticeId: string): Promise<string[]> {
  return owner(async (db) => {
    const { rows } = await db.query<{ id: string }>(
      "SELECT id FROM notifications WHERE type = 'TrainingEndingSoon' AND entity_id = $1",
      [noticeId],
    );
    return rows.map((r) => r.id);
  });
}

describe('the Cron Trigger (0 6,7 * * *)', () => {
  const noEmail: EmailSender = {
    send() {
      throw new Error('R47 sends no e-mail');
    },
  };
  async function cron(expression: string, at: Date) {
    const ctx = createExecutionContext();
    createScheduledHandler({ now: () => at, emailSender: () => noEmail })(
      createScheduledController({ scheduledTime: at.getTime(), cron: expression }),
      { ...(env as unknown as Bindings), DATABASE_URL: isolated.appUrl, EVENT_EMAILS: 'disabled' },
      ctx,
    );
    await waitOnExecutionContext(ctx);
  }

  it('acts only on the run at 09:00 Asia/Hebron, in winter (07:00 UTC) and summer (06:00 UTC), with e-mails disabled', async () => {
    await setInterval(7);
    const seasons = [
      { today: '2031-01-15', acts: new Date('2031-01-15T07:00:00Z'), idle: new Date('2031-01-15T06:00:00Z') }, // UTC+2
      { today: '2031-07-16', acts: new Date('2031-07-16T06:00:00Z'), idle: new Date('2031-07-16T07:00:00Z') }, // UTC+3
    ];
    for (const season of seasons) {
      const t = await training(3, { today: season.today });
      await cron(PENDING_REMINDER_CRON, season.idle);
      await cron(TRANSFER_CRON, season.acts);
      expect(await notices(t.applicationId)).toEqual([]);
      await cron(PENDING_REMINDER_CRON, season.acts);
      expect(await notices(t.applicationId)).toHaveLength(2);
    }
  });

  it('uses the Asia/Hebron date across the daylight-saving changes of the official calendar', async () => {
    await setInterval(1);
    // The days around each change of the clocks in 2031 (found from the time zone data, not assumed): the 09:00 run
    // moves between 07:00 and 06:00 UTC and "today" is always the Asia/Hebron date.
    const days = Array.from({ length: 365 }, (_, i) => addCalendarDays('2031-01-01', i));
    const changes = days.filter((d, i) => i > 0 && nineAm(d).getUTCHours() !== nineAm(days[i - 1]!).getUTCHours());
    expect(changes).toHaveLength(2);
    const around = changes.flatMap((d) => [addCalendarDays(d, -1), d]);
    expect(new Set(around.map((d) => nineAm(d).getUTCHours()))).toEqual(new Set([6, 7]));
    for (const date of around) {
      const at = nineAm(date);
      expect(calendarDate(at)).toBe(date);
      const t = await training(1, { today: date });
      await cron(PENDING_REMINDER_CRON, at);
      expect(pairs(await notices(t.applicationId))).toEqual(
        [`${t.mentor.user.id}@${t.plannedEnd}`, `${t.hr.user.id}@${t.plannedEnd}`].sort(),
      );
    }
    await setInterval(7);
  });
});
