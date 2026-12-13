import type { Database, Queryable } from '../../db';
import { calendarDate } from '../../domain/training';
import { uuidV7 } from '../../domain/uuid';
import { CURRENT_RESPONSIBLE_HR_ID } from '../training/responsibleHr';
import { SCHEDULER_ACTOR } from '../training/transfers';
import { notifyEmployee } from './notify';

/**
 * "Training ending soon" (R47; PDF §7 «اقتراب انتهاء التدريب (7 أيام)»; AD-66; owner decisions of the R47 Phase 2A
 * approval). The daily 09:00 Asia/Hebron check sends an **in-app** notice (no e-mail: AD-59, AD-66) about every **Active**
 * training whose planned end date is within the Admin's notice window:
 *
 *   0 <= planned end date − today (Asia/Hebron) <= `notification_settings.training_ending_notice_days`
 *
 * both ends included, so never after the planned end date. The interval is read at each check (never hard-coded).
 *
 * Recipients, read when the check runs (the current relationships; former recipients are never notified):
 * - the **current mentor** (the Active assignment's employee) only while they hold the Employee role; otherwise skipped,
 *   and nobody is notified in their place;
 * - the **current responsible HR** (AD-64) only while they hold the HR role; otherwise skipped.
 *
 * Each notice records the role it was addressed to (Employee for the mentor, HR for the responsible HR); the notification
 * is shown only while its recipient holds that role, so after a role change it is hidden and kept (C2, AD-50; routes.ts).
 *
 * At most once per training, recipient and planned end date: `training_ending_notices` is unique on (application,
 * recipient, planned end date) and the notification is written in the same transaction only when its notice row was
 * created. So a repeated or concurrent run, a changed Admin interval, a transfer back to an earlier mentor or a planned
 * end date seen before add nothing; a new planned end date (an extension) and a new current mentor or responsible HR are
 * notified once. Trainings already inside the window when the feature starts are included (no launch cutoff). A missed
 * run is caught up by the next daily check while the training is still inside the window.
 *
 * Each training is handled in its own short transaction (System actor, audited), its assignment row locked FOR SHARE so
 * an ending, extension or transfer cannot change it meanwhile; a failure is logged and the other trainings go on.
 */

/** The window's first and last planned end dates (`YYYY-MM-DD`) for `today` (Asia/Hebron) and `days`. */
export function noticeWindow(today: string, days: number): { first: string; last: string } {
  return { first: today, last: addCalendarDays(today, days) };
}

/** The calendar date `days` after `date` (`YYYY-MM-DD`; the official calendar has no time of day). */
export function addCalendarDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

export interface TrainingEndingNoticeSummary {
  /** The notice window used, Asia/Hebron dates. */
  windowFirst: string;
  windowLast: string;
  /** Active trainings in the window with at least one eligible recipient not yet notified for their date. */
  candidates: number;
  /** In-app notices created by this run. */
  notified: number;
  /** Trainings whose transaction failed (logged; retried by the next daily check while still in the window). */
  failed: number;
}

/** The trainings to look at: Active, in the window, with an eligible current recipient not yet notified for the date. */
const CANDIDATES = `
  SELECT s.id
    FROM assignments s
    JOIN training_applications a ON a.id = s.application_id
    JOIN employees m ON m.id = s.employee_id
    LEFT JOIN employees h ON h.id = ${CURRENT_RESPONSIBLE_HR_ID}
   WHERE s.status = 'Active' AND s.end_date BETWEEN $1::date AND $2::date
     AND ((m.role = 'Employee' AND NOT EXISTS (
            SELECT 1 FROM training_ending_notices x
             WHERE x.application_id = s.application_id AND x.recipient_id = m.id AND x.planned_end_date = s.end_date))
       OR (h.role = 'HR' AND NOT EXISTS (
            SELECT 1 FROM training_ending_notices x
             WHERE x.application_id = s.application_id AND x.recipient_id = h.id AND x.planned_end_date = s.end_date)))
   ORDER BY s.end_date, s.id`;

export async function noticeTrainingEndings(
  db: Database,
  options: { now: Date },
): Promise<TrainingEndingNoticeSummary> {
  const { now } = options;
  const { rows: settings } = await db.query<{ days: number }>(
    'SELECT training_ending_notice_days AS days FROM notification_settings WHERE id = 1',
  );
  const days = settings[0]?.days;
  if (!Number.isInteger(days) || days! < 1)
    throw new Error('notification_settings.training_ending_notice_days is missing');
  const window = noticeWindow(calendarDate(now), days!);

  const { rows: candidates } = await db.query<{ id: string }>(CANDIDATES, [window.first, window.last]);
  const summary: TrainingEndingNoticeSummary = {
    windowFirst: window.first,
    windowLast: window.last,
    candidates: candidates.length,
    notified: 0,
    failed: 0,
  };
  for (const { id } of candidates) {
    try {
      summary.notified += await db.transaction(SCHEDULER_ACTOR, (tx) => noticeTraining(tx, id, window, now));
    } catch (error) {
      summary.failed += 1;
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'Training ending notice failed',
          assignmentId: id,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      );
    }
  }
  return summary;
}

/**
 * One training, inside its transaction: everything is read again under the assignment's lock (it may have ended, been
 * extended or transferred, or its responsible HR may have changed since the candidates were read). Returns how many
 * notices were created.
 */
async function noticeTraining(
  tx: Queryable,
  assignmentId: string,
  window: { first: string; last: string },
  now: Date,
): Promise<number> {
  const { rows } = await tx.query<{
    application_id: string;
    end_date: string;
    mentor_id: string;
    mentor_role: string;
    hr_id: string | null;
    hr_role: string | null;
  }>(
    `SELECT s.application_id, s.end_date::text AS end_date, m.id AS mentor_id, m.role AS mentor_role,
            h.id AS hr_id, h.role AS hr_role
       FROM assignments s
       JOIN training_applications a ON a.id = s.application_id
       JOIN employees m ON m.id = s.employee_id
       LEFT JOIN employees h ON h.id = ${CURRENT_RESPONSIBLE_HR_ID}
      WHERE s.id = $1 AND s.status = 'Active' AND s.end_date BETWEEN $2::date AND $3::date
        FOR SHARE OF s`,
    [assignmentId, window.first, window.last],
  );
  const training = rows[0];
  if (!training) return 0; // no longer Active, or no longer in the window

  // Each recipient with the role the notice is addressed to (C2: shown only while they hold it).
  const recipients = new Map<string, 'Employee' | 'HR'>();
  if (training.mentor_role === 'Employee') recipients.set(training.mentor_id, 'Employee');
  if (training.hr_id && training.hr_role === 'HR') recipients.set(training.hr_id, 'HR');

  let created = 0;
  for (const [recipientId, role] of recipients) {
    const { rows: notice } = await tx.query<{ id: string }>(
      `INSERT INTO training_ending_notices
              (id, application_id, assignment_id, recipient_id, recipient_role, planned_end_date, notified_at)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7)
       ON CONFLICT (application_id, recipient_id, planned_end_date) DO NOTHING
       RETURNING id`,
      [uuidV7(now), training.application_id, assignmentId, recipientId, role, training.end_date, now],
    );
    if (notice[0]) {
      await notifyEmployee(tx, recipientId, 'TrainingEndingSoon', notice[0].id, now);
      created += 1;
    }
  }
  return created;
}
