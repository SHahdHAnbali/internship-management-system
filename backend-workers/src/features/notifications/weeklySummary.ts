import type { Queryable } from '../../db';
import { calendarDate, OFFICIAL_TIME_ZONE } from '../../domain/training';
import { uuidV7 } from '../../domain/uuid';
import type { EmailMessage, EmailSender } from '../../email';
import { renderBilingualHtml, renderBilingualText, type EmailSection } from '../../emailTemplate';
import { SCHEDULER_ACTOR, type TransactionalDatabase } from '../training/transfers';
import { isPendingReminderRun } from './pendingRequestReminders';
import { addCalendarDays } from './trainingEndingNotices';

/**
 * The HR weekly summary (R48; PDF §7 «ملخص أسبوعي»; AD-62; owner decisions of the R48 Phase 2B approval, answering
 * NEW-27, NEW-28 and NEW-31). **E-mail only** (no in-app notice), every **Thursday at 09:00 Asia/Hebron**, on the existing
 * daily Cron Trigger (`0 6,7 * * *`): only the run that falls at 09:xx Asia/Hebron on a Thursday acts.
 *
 * Reporting window (AD-62): from the previous Thursday 09:00 to this Thursday 09:00 Asia/Hebron, start included, end
 * excluded; both boundaries are the scheduled instants (daylight saving included), never the processing time.
 *
 * One organization-wide summary, the same for every recipient, with exactly six sections:
 * 1. training applications **submitted** in the window (`submitted_at`), whatever their status now;
 * 2. mentor requests **created** in the window (`requested_at`), whatever their status now;
 * 3. assignments **Active** when the summary is generated;
 * 4. trainings that **became Completed** in the window, and 5. that **became EndedEarly** in the window: the moment of
 *    the status change is the one the database audit trail recorded (`audit_logs`: an UPDATE of `assignments` from
 *    `Active` to that status; written by the protected audit trigger with `clock_timestamp()`), never the actual end date
 *    HR entered, which may lie in the past; EndedEarly is never counted as Completed;
 * 6. Active trainings whose planned end date falls within the next seven calendar days including today (Asia/Hebron),
 *    a fixed lookahead independent of the Admin's R47 setting, listed with the trainee, field, current mentor and
 *    planned end date, and their number.
 * An empty week is still sent, with zeros.
 *
 * Recipients: every user whose current role is HR (Admins only if they hold the HR role, which the role model makes
 * exclusive), at a well-formed address; the role is read again under the claim's lock.
 *
 * At most one attempt per week and recipient: `weekly_summary_deliveries` is unique on (report date, recipient). Each
 * recipient is claimed in its own short transaction (System actor, audited) as `Attempting`, committed **before** the
 * e-mail; the e-mail is attempted once, then a second short transaction records the SMTP server's answer (Accepted or
 * Failed; acceptance is not inbox delivery). No retry, and a row left Attempting (the run stopped) is never resent.
 *
 * Missed runs (NEW-31): only that Thursday 09:00 run acts; a missed week is skipped, never caught up later.
 * EVENT_EMAILS disabled or no e-mail provider: nothing is read, claimed or sent (no attempt consumed).
 * Activation: `WEEKLY_SUMMARY_ACTIVATED_AT`, a UTC timestamp; missing or invalid: nothing happens (fail closed); a run is
 * acted on only when its scheduled instant is at or after it.
 */

/** The fixed lookahead of section 6: today and the next six calendar days (AD-62: "within the next seven days"). */
export const APPROACHING_END_DAYS = 7;

/** The weekday of `instant` in Asia/Hebron (`Thu` for a Thursday). */
export function officialWeekday(instant: Date): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: OFFICIAL_TIME_ZONE, weekday: 'short' }).format(instant);
}

/** Whether the daily trigger's run at `instant` is the weekly summary's: 09:xx Asia/Hebron on a Thursday. */
export function isWeeklySummaryRun(instant: Date): boolean {
  return isPendingReminderRun(instant) && officialWeekday(instant) === 'Thu';
}

/** 09:00 Asia/Hebron on `date` (`YYYY-MM-DD`) as an instant, daylight saving included. */
export function officialNineAm(date: string): Date {
  for (let hour = 4; hour <= 9; hour += 1) {
    const at = new Date(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);
    if (calendarDate(at) === date && isPendingReminderRun(at)) return at;
  }
  throw new Error(`09:00 ${OFFICIAL_TIME_ZONE} cannot be found on ${date}`);
}

export interface ReportingWindow {
  /** The Thursday (Asia/Hebron) whose 09:00 ends the window: the week's identity. */
  reportDate: string;
  /** The previous Thursday (Asia/Hebron). */
  startDate: string;
  /** Previous Thursday 09:00 Asia/Hebron (included). */
  start: Date;
  /** This Thursday 09:00 Asia/Hebron (excluded). */
  end: Date;
}

/** The reporting window of the Thursday run at `instant`, from the scheduled boundaries. */
export function reportingWindow(instant: Date): ReportingWindow {
  const reportDate = calendarDate(instant);
  const startDate = addCalendarDays(reportDate, -7);
  return { reportDate, startDate, start: officialNineAm(startDate), end: officialNineAm(reportDate) };
}

export interface ApproachingTraining {
  traineeName: string | null;
  field: string;
  mentorName: string;
  plannedEndDate: string;
}

export interface WeeklySummaryData {
  newApplications: number;
  newMentorRequests: number;
  activeTrainings: number;
  completedThisWeek: number;
  endedEarlyThisWeek: number;
  approaching: ApproachingTraining[];
}

/** The six sections, read once for the whole organization. `today` is the report date (Asia/Hebron). */
export async function loadWeeklySummary(q: Queryable, window: ReportingWindow): Promise<WeeklySummaryData> {
  const counts = await q.query<{
    applications: number;
    mentor_requests: number;
    active: number;
    completed: number;
    ended_early: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM training_applications WHERE submitted_at >= $1 AND submitted_at < $2) AS applications,
       (SELECT count(*)::int FROM mentor_requests WHERE requested_at >= $1 AND requested_at < $2) AS mentor_requests,
       (SELECT count(*)::int FROM assignments WHERE status = 'Active') AS active,
       (SELECT count(DISTINCT entity_id)::int FROM audit_logs
         WHERE table_name = 'assignments' AND operation = 'UPDATE' AND occurred_at >= $1 AND occurred_at < $2
           AND old_values ->> 'status' = 'Active' AND new_values ->> 'status' = 'Completed') AS completed,
       (SELECT count(DISTINCT entity_id)::int FROM audit_logs
         WHERE table_name = 'assignments' AND operation = 'UPDATE' AND occurred_at >= $1 AND occurred_at < $2
           AND old_values ->> 'status' = 'Active' AND new_values ->> 'status' = 'EndedEarly') AS ended_early`,
    [window.start, window.end],
  );
  const { rows: approaching } = await q.query<{
    trainee_name: string | null;
    field: string;
    mentor_name: string;
    planned_end_date: string;
  }>(
    `SELECT t.full_name AS trainee_name, f.name AS field, e.full_name AS mentor_name, s.end_date::text AS planned_end_date
       FROM assignments s
       JOIN training_applications a ON a.id = s.application_id
       JOIN trainees t ON t.id = a.trainee_id
       JOIN fields f ON f.id = a.field_id
       JOIN employees e ON e.id = s.employee_id
      WHERE s.status = 'Active' AND s.end_date BETWEEN $1::date AND $2::date
      ORDER BY s.end_date, t.full_name, s.id`,
    [window.reportDate, addCalendarDays(window.reportDate, APPROACHING_END_DAYS - 1)],
  );
  const c = counts.rows[0]!;
  return {
    newApplications: c.applications,
    newMentorRequests: c.mentor_requests,
    activeTrainings: c.active,
    completedThisWeek: c.completed,
    endedEarlyThisWeek: c.ended_early,
    approaching: approaching.map((r) => ({
      traineeName: r.trainee_name,
      field: r.field,
      mentorName: r.mentor_name,
      plannedEndDate: r.planned_end_date,
    })),
  };
}

/** The e-mail (subject Arabic then English, HTML and the equivalent plain text, AD-60). Values are plain text. */
export function renderWeeklySummary(
  data: WeeklySummaryData,
  window: ReportingWindow,
  siteBaseUrl: string,
  to: string,
): EmailMessage {
  const url = `${siteBaseUrl.replace(/\/+$/, '')}/hr/trainings`;
  const period = `${window.startDate} – ${window.reportDate}`;
  const n = (value: number) => String(value);
  const ar: EmailSection = {
    heading: `الملخص الأسبوعي للموارد البشرية: ${period}`,
    intro: [
      'فيما يلي ملخص نشاط التدريب للأسبوع الماضي.',
      `فترة التقرير: من يوم الخميس ${window.startDate} الساعة 09:00 حتى يوم الخميس ${window.reportDate} الساعة 09:00 (بتوقيت فلسطين).`,
    ],
    details: [
      { label: 'طلبات التدريب الجديدة:', value: n(data.newApplications) },
      { label: 'طلبات الموظفين الجديدة لتدريب متدربين:', value: n(data.newMentorRequests) },
      { label: 'التدريبات النشطة حاليًا:', value: n(data.activeTrainings) },
      { label: 'التدريبات المكتملة هذا الأسبوع:', value: n(data.completedThisWeek) },
      { label: 'التدريبات المنتهية مبكرًا هذا الأسبوع:', value: n(data.endedEarlyThisWeek) },
      { label: 'تدريبات تقترب من نهايتها خلال 7 أيام:', value: n(data.approaching.length) },
      // The description in the label (it follows the paragraph's direction); the value is the date alone, as every
      // date value of the IMS e-mails (a value takes its own direction, so mixed Arabic and Latin text stays in order).
      ...data.approaching.map((t) => ({
        label: `${t.traineeName ?? '—'} — ${t.field} — المرشد: ${t.mentorName} — تاريخ الانتهاء المخطط:`,
        value: t.plannedEndDate,
      })),
    ],
    action: { lead: 'لعرض التدريبات:', label: 'التدريبات', url },
    notes: [
      ...(data.approaching.length === 0 ? ['لا توجد تدريبات تقترب من نهايتها خلال الأيام السبعة القادمة.'] : []),
      'هذا ملخص أسبوعي آلي من نظام ProGineer.',
    ],
  };
  const en: EmailSection = {
    heading: `HR Weekly Summary: ${period}`,
    intro: [
      'Here is the summary of training activity for the past week.',
      `Reporting period: from Thursday ${window.startDate} at 09:00 to Thursday ${window.reportDate} at 09:00 (Palestine time).`,
    ],
    details: [
      { label: 'New training applications:', value: n(data.newApplications) },
      { label: 'New requests to train a trainee:', value: n(data.newMentorRequests) },
      { label: 'Active trainings now:', value: n(data.activeTrainings) },
      { label: 'Trainings completed this week:', value: n(data.completedThisWeek) },
      { label: 'Trainings ended early this week:', value: n(data.endedEarlyThisWeek) },
      { label: 'Trainings ending within 7 days:', value: n(data.approaching.length) },
      ...data.approaching.map((t) => ({
        label: `${t.traineeName ?? '—'} — ${t.field} — Mentor: ${t.mentorName} — Planned end date:`,
        value: t.plannedEndDate,
      })),
    ],
    action: { lead: 'To view the trainings:', label: 'Trainings', url },
    notes: [
      ...(data.approaching.length === 0 ? ['No trainings are ending within the next 7 days.'] : []),
      'This is an automated weekly summary from ProGineer.',
    ],
  };
  const subject = `${ar.heading} / ${en.heading}`;
  return {
    to,
    subject,
    textBody: renderBilingualText(ar, en),
    htmlBody: renderBilingualHtml(subject, ar, en),
  };
}

/** A well-formed address (one `@`, no spaces); anything else is never sent to. */
const ADDRESS = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface WeeklySummaryRun {
  reportDate: string;
  windowStart: string;
  windowEnd: string;
  /** Users holding the HR role with a well-formed address when the run started. */
  recipients: number;
  /** HR users skipped for an address that is not well formed (logged without the address). */
  invalidAddresses: number;
  /** Deliveries claimed and attempted by this run. */
  attempted: number;
  /** Already attempted for this week (a concurrent or earlier run), or no longer HR when claimed. */
  skipped: number;
  /** Claims that failed (nothing sent; never retried by a later run: the week's run is over). */
  failed: number;
  emailsAccepted: number;
  emailsFailed: number;
}

/**
 * The weekly run. Returns null when it does not act: not the Thursday 09:00 run, e-mails off or not configured, or no
 * valid activation, or a run scheduled before the activation instant. Never sends twice to one recipient for one week.
 */
export async function sendWeeklySummary(
  db: TransactionalDatabase,
  options: {
    now: Date;
    eventEmails: boolean;
    emailConfigured: boolean;
    activatedAt: Date | null;
    sender: () => EmailSender;
    siteBaseUrl: string;
  },
): Promise<WeeklySummaryRun | null> {
  const { now } = options;
  if (!isWeeklySummaryRun(now) || !options.eventEmails || !options.emailConfigured) return null;
  const activatedAt = options.activatedAt;
  if (!(activatedAt instanceof Date) || Number.isNaN(activatedAt.getTime())) return null; // fail closed
  const window = reportingWindow(now);
  if (window.end < activatedAt) return null;

  const data = await loadWeeklySummary(db, window);
  const { rows: hr } = await db.query<{ id: string; email: string }>(
    "SELECT id, email FROM employees WHERE role = 'HR' ORDER BY id",
  );
  const valid = hr.filter((r) => ADDRESS.test(r.email));
  for (const r of hr.filter((x) => !ADDRESS.test(x.email))) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Weekly summary skipped: the HR address is not valid',
        recipientId: r.id,
      }),
    );
  }
  const run: WeeklySummaryRun = {
    reportDate: window.reportDate,
    windowStart: window.start.toISOString(),
    windowEnd: window.end.toISOString(),
    recipients: valid.length,
    invalidAddresses: hr.length - valid.length,
    attempted: 0,
    skipped: 0,
    failed: 0,
    emailsAccepted: 0,
    emailsFailed: 0,
  };

  let sender: EmailSender | null = null;
  for (const recipient of valid) {
    let claimed: { deliveryId: string; email: string } | null;
    try {
      claimed = await db.transaction(SCHEDULER_ACTOR, (tx) => claim(tx, recipient.id, window.reportDate, now));
    } catch (error) {
      run.failed += 1;
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'Weekly summary could not be claimed; nothing was sent',
          recipientId: recipient.id,
          error: error instanceof Error ? error.name : 'Error',
        }),
      );
      continue;
    }
    if (!claimed) {
      run.skipped += 1;
      continue;
    }

    // Committed: this run's attempt. The e-mail is attempted once, outside any transaction.
    run.attempted += 1;
    let accepted = false;
    try {
      sender ??= options.sender();
      await sender.send(renderWeeklySummary(data, window, options.siteBaseUrl, claimed.email));
      accepted = true;
      run.emailsAccepted += 1;
    } catch {
      run.emailsFailed += 1;
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'Weekly summary was not accepted by the SMTP server (no retry)',
          recipientId: recipient.id,
        }),
      );
    }
    try {
      await db.transaction(SCHEDULER_ACTOR, (tx) =>
        tx.query(
          `UPDATE weekly_summary_deliveries SET outcome = $2, completed_at = $3
            WHERE id = $1 AND outcome = 'Attempting'`,
          [claimed.deliveryId, accepted ? 'Accepted' : 'Failed', now],
        ),
      );
    } catch {
      // The e-mail was attempted; only its record is missing. The row stays Attempting and is never resent.
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'Weekly summary outcome could not be recorded; it stays Attempting and is not resent',
          recipientId: recipient.id,
        }),
      );
    }
  }
  return run;
}

/**
 * One recipient: still HR with a well-formed address (read under the row lock), then the week's delivery recorded
 * Attempting. Null when not claimed (no longer HR, or already attempted for this week).
 */
async function claim(
  tx: Queryable,
  recipientId: string,
  reportDate: string,
  now: Date,
): Promise<{ deliveryId: string; email: string } | null> {
  const { rows } = await tx.query<{ email: string }>(
    "SELECT email FROM employees WHERE id = $1 AND role = 'HR' FOR SHARE",
    [recipientId],
  );
  if (!rows[0] || !ADDRESS.test(rows[0].email)) return null;
  const id = uuidV7(now);
  const { rowCount } = await tx.query(
    `INSERT INTO weekly_summary_deliveries (id, report_date, recipient_id, attempted_at, outcome)
     VALUES ($1, $2::date, $3, $4, 'Attempting')
     ON CONFLICT (report_date, recipient_id) DO NOTHING`,
    [id, reportDate, recipientId, now],
  );
  return rowCount === 1 ? { deliveryId: id, email: rows[0].email } : null;
}
