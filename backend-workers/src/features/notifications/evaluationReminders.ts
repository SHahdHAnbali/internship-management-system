import type { Queryable } from '../../db';
import { EmailNotConfiguredError, EmailSendError } from '../../domain/errors';
import { uuidV7 } from '../../domain/uuid';
import type { EmailSender } from '../../email';
import { EVALUATOR_ROLES } from '../evaluation/access';
import { SCHEDULER_ACTOR, type TransactionalDatabase } from '../training/transfers';
import { CURRENT_RESPONSIBLE_HR_ID } from '../training/responsibleHr';
import { renderEventEmail, type EvaluationEmailFacts, type EventEmail } from './eventEmails';
import { notifyEmployee } from './notify';

/**
 * Final-evaluation requests and late-evaluation reminders (R28; AD-66, AD-68, NEW-37, AD-74).
 *
 * **Initial request** (`startEvaluationTracking`, in HR's ending transaction): when HR records a training's end as
 * Completed or EndedEarly, the tracking record is created with the anchor = that moment (Q-A: only endings recorded from
 * now on; no backfill) and the interval in force; the recipient gets an in-app `EvaluationRequested` notification in the
 * same transaction and the e-mail 1 after the commit (best effort, like every event e-mail). The recipient is the final
 * mentor while they hold the Employee or HR role; a final mentor with the Admin role is replaced by the eligible current
 * responsible HR (Q-C, variant A); nobody eligible means no notice (the reminders still check later).
 *
 * **Reminders** (`remindLateEvaluations`, the daily 09:00 Asia/Hebron check, e-mail only): each tracking record whose
 * evaluation is not submitted is handled in its own short transaction (System actor) under its row lock:
 * 1. the evaluation's status is read again under lock (B4): a submitted evaluation stops the reminders; a draft does not;
 * 2. an interval change (the Admin setting) applies from the last successful send, or the anchor, and keeps the due level
 *    (NEW-37 b): the next due moment becomes the first `base + n × interval` after the latest accounted due moment,
 *    which is stored with each level (`current_level_due_at`), never estimated (owner option 1);
 * 3. the due level advances with every elapsed interval, whether or not anything was sent (edge 1);
 * 4. only the current due level can be attempted, once (unique per level: no replay of an unknown result, edge 2; no
 *    retry of an explicit failure, B2), at most one per training per run, never within 24 hours of the last success;
 * 5. nobody eligible (Q-B) or event e-mails disabled (Q-E): no attempt row, nothing counted, checked again later;
 * 6. the primary recipient is the final mentor while they hold the Employee or HR role (e-mail 2), otherwise the eligible
 *    responsible HR (e-mail 2 with variant B); from level 3, when the final mentor is the primary recipient, the
 *    responsible HR (a different person) gets a copy (e-mail 3).
 * The attempt is recorded `Attempting` and committed **before** any SMTP; each e-mail is then sent once and a second
 * transaction records what the server answered. Only the primary recipient's confirmed acceptance counts the level as sent
 * (Q-D, edge 3). If that second write is lost, the attempt stays `Attempting`: an unknown result, never replayed.
 * Errors are isolated per training and from the pending-request reminders; AD-61's rules do not apply here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type ReminderOutcome = 'Accepted' | 'Failed' | 'Unknown';

/** The Admin setting `late_evaluation_reminder_days` (default 3), read at each use. */
export async function lateEvaluationReminderDays(q: Queryable): Promise<number> {
  const { rows } = await q.query<{ days: number }>(
    'SELECT late_evaluation_reminder_days AS days FROM notification_settings WHERE id = 1',
  );
  return rows[0]?.days ?? 3;
}

interface TrainingFacts {
  application_id: string;
  trainee_name: string | null;
  field: string;
  end_date: string;
  mentor_id: string;
  mentor_name: string;
  mentor_email: string;
  mentor_role: string;
  hr_id: string | null;
  hr_name: string | null;
  hr_email: string | null;
}

/** The ended training of `assignmentId`: its final mentor (any role) and its eligible current responsible HR, if any. */
async function trainingFacts(q: Queryable, assignmentId: string): Promise<TrainingFacts | null> {
  const { rows } = await q.query<TrainingFacts>(
    `SELECT a.id AS application_id, t.full_name AS trainee_name, f.name AS field, s.end_date::text AS end_date,
            m.id AS mentor_id, m.full_name AS mentor_name, m.email AS mentor_email, m.role AS mentor_role,
            hr.id AS hr_id, hr.full_name AS hr_name, hr.email AS hr_email
       FROM assignments s
       JOIN training_applications a ON a.id = s.application_id
       JOIN trainees t ON t.id = a.trainee_id
       JOIN fields f ON f.id = a.field_id
       JOIN employees m ON m.id = s.employee_id
       LEFT JOIN employees hr ON hr.id = ${CURRENT_RESPONSIBLE_HR_ID} AND hr.role = 'HR' AND a.status = 'Accepted'
      WHERE s.id = $1`,
    [assignmentId],
  );
  return rows[0] ?? null;
}

interface Recipient {
  id: string;
  name: string;
  email: string;
  role: string;
}

const isEvaluator = (role: string) => (EVALUATOR_ROLES as readonly string[]).includes(role);
const mentorOf = (f: TrainingFacts): Recipient => ({
  id: f.mentor_id,
  name: f.mentor_name,
  email: f.mentor_email,
  role: f.mentor_role,
});
const hrOf = (f: TrainingFacts): Recipient | null =>
  f.hr_id && f.hr_name && f.hr_email ? { id: f.hr_id, name: f.hr_name, email: f.hr_email, role: 'HR' } : null;

function evaluationEmail(
  f: TrainingFacts,
  recipient: Recipient,
  content:
    | { kind: 'EvaluationRequested'; redirectedFromAdmin: boolean }
    | { kind: 'EvaluationReminder'; redirectedToHr: boolean }
    | { kind: 'EvaluationEscalation' },
): EventEmail {
  const facts: EvaluationEmailFacts = {
    recipientName: recipient.name,
    traineeName: f.trainee_name,
    field: f.field,
    endDate: f.end_date,
    area: recipient.role === 'HR' ? 'hr' : 'employee',
  };
  return {
    content: { ...content, ...facts },
    entityId: f.application_id,
    recipient: { type: 'Employee', id: recipient.id, email: recipient.email },
  };
}

/**
 * In HR's ending transaction, for a training ended as Completed or EndedEarly: creates the tracking record (anchor `now`)
 * and the in-app request, and returns the e-mail 1 to send after the commit (none when nobody is eligible).
 */
export async function startEvaluationTracking(tx: Queryable, assignmentId: string, now: Date): Promise<EventEmail[]> {
  const f = await trainingFacts(tx, assignmentId);
  if (!f) return [];
  const interval = await lateEvaluationReminderDays(tx);
  const { rowCount } = await tx.query(
    `INSERT INTO evaluation_reminders
            (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 0, $6, $4, $4)
     ON CONFLICT (application_id) DO NOTHING`,
    [uuidV7(now), f.application_id, assignmentId, now, interval, new Date(now.getTime() + interval * DAY_MS)],
  );
  if (rowCount !== 1) return [];
  const mentor = mentorOf(f);
  const hr = hrOf(f);
  // Q-C: the Admin never evaluates (AD-68 G2), so the request goes to the eligible responsible HR instead.
  const recipient = isEvaluator(mentor.role) ? mentor : mentor.role === 'Admin' ? hr : null;
  if (!recipient) return [];
  await notifyEmployee(tx, recipient.id, 'EvaluationRequested', f.application_id, now);
  return [evaluationEmail(f, recipient, { kind: 'EvaluationRequested', redirectedFromAdmin: recipient !== mentor })];
}

interface ReminderRow {
  id: string;
  assignment_id: string;
  application_id: string;
  anchor_at: Date;
  interval_days: number;
  due_level: number;
  next_due_at: Date;
  current_level_due_at: Date | null;
  last_success_at: Date | null;
}

/**
 * The schedule after an interval change (NEW-37 b) and the elapsed intervals (edge 1). Pure; exported for tests.
 *
 * The latest accounted due moment is the stored `current_level_due_at` (the anchor at level 0), never an estimate from
 * `next_due_at - interval_days`, which is wrong after an earlier change without a new level and could count an elapsed
 * level twice. After a change, the next reminder is due the new interval after the last successful send (or the anchor);
 * when that moment is not after the latest accounted due moment (a longer interval, or a send older than the latest level),
 * it is the first `base + n × interval` after it (owner option 1, 2026-11-24): a change never makes a level due again
 * by itself, so no immediate reminder and no early escalation. Each new level stores its own due moment.
 */
export function advanceSchedule(
  r: Pick<
    ReminderRow,
    'anchor_at' | 'interval_days' | 'due_level' | 'next_due_at' | 'current_level_due_at' | 'last_success_at'
  >,
  interval: number,
  now: Date,
): { intervalDays: number; dueLevel: number; nextDueAt: Date; currentLevelDueAt: Date | null } {
  let next = new Date(r.next_due_at).getTime();
  let level = r.due_level;
  let levelDue = r.current_level_due_at ? new Date(r.current_level_due_at).getTime() : null;
  if (interval !== r.interval_days) {
    const latestDue = levelDue ?? new Date(r.anchor_at).getTime();
    const base = r.last_success_at ? new Date(r.last_success_at).getTime() : new Date(r.anchor_at).getTime();
    next = base + interval * DAY_MS;
    while (next <= latestDue) next += interval * DAY_MS;
  }
  while (next <= now.getTime()) {
    level += 1;
    levelDue = next;
    next += interval * DAY_MS;
  }
  return {
    intervalDays: interval,
    dueLevel: level,
    nextDueAt: new Date(next),
    currentLevelDueAt: levelDue === null ? null : new Date(levelDue),
  };
}

export interface EvaluationReminderSummary {
  candidates: number;
  attempted: number;
  accepted: number;
  failed: number;
  unknown: number;
  hrCopies: number;
  noRecipient: number;
  paused: number;
  errors: number;
}

type Claim =
  | { result: 'skipped' | 'no_recipient' | 'paused' }
  | {
      result: 'claimed';
      attemptId: string;
      level: number;
      reminderId: string;
      primary: EventEmail;
      copy: EventEmail | null;
    };

/** One training, in its claim transaction, under the tracking record's row lock. */
async function claimLevel(tx: Queryable, reminderId: string, now: Date, eventEmails: boolean): Promise<Claim> {
  const { rows } = await tx.query<ReminderRow>(
    `SELECT id, assignment_id, application_id, anchor_at, interval_days, due_level, next_due_at, current_level_due_at,
            last_success_at
       FROM evaluation_reminders WHERE id = $1 FOR UPDATE`,
    [reminderId],
  );
  const r = rows[0];
  if (!r) return { result: 'skipped' };
  // B4: the submission is checked again under lock, before any reservation (a submission in progress is waited for).
  const { rows: evaluation } = await tx.query<{ status: string }>(
    'SELECT status FROM evaluations WHERE application_id = $1 FOR SHARE',
    [r.application_id],
  );
  if (evaluation[0]?.status === 'Submitted') return { result: 'skipped' };

  const schedule = advanceSchedule(r, await lateEvaluationReminderDays(tx), now);
  if (
    schedule.intervalDays !== r.interval_days ||
    schedule.dueLevel !== r.due_level ||
    schedule.nextDueAt.getTime() !== new Date(r.next_due_at).getTime()
  ) {
    await tx.query(
      `UPDATE evaluation_reminders
          SET interval_days = $2, due_level = $3, next_due_at = $4, current_level_due_at = $5, updated_at = $6
        WHERE id = $1`,
      [r.id, schedule.intervalDays, schedule.dueLevel, schedule.nextDueAt, schedule.currentLevelDueAt, now],
    );
  }
  const level = schedule.dueLevel;
  if (level === 0) return { result: 'skipped' };
  const { rows: attempted } = await tx.query(
    'SELECT 1 FROM evaluation_reminder_attempts WHERE reminder_id = $1 AND level = $2',
    [r.id, level],
  );
  if (attempted.length > 0) return { result: 'skipped' }; // accepted, failed (B2) or unknown (edge 2): never again
  if (r.last_success_at && now.getTime() - new Date(r.last_success_at).getTime() < DAY_MS) return { result: 'skipped' };
  if (!eventEmails) return { result: 'paused' }; // Q-E

  const f = await trainingFacts(tx, r.assignment_id);
  if (!f) return { result: 'skipped' };
  const mentor = mentorOf(f);
  const hr = hrOf(f);
  const basis = isEvaluator(mentor.role) ? 'FinalMentor' : hr ? 'ResponsibleHr' : null;
  if (!basis) return { result: 'no_recipient' }; // Q-B
  const primaryRecipient = basis === 'FinalMentor' ? mentor : hr!;
  const copyRecipient = basis === 'FinalMentor' && level >= 3 && hr && hr.id !== mentor.id ? hr : null;

  const attemptId = uuidV7(now);
  const { rowCount } = await tx.query(
    `INSERT INTO evaluation_reminder_attempts
            (id, reminder_id, level, attempted_at, primary_recipient_id, primary_basis, outcome,
             hr_copy_recipient_id, hr_copy_outcome)
     VALUES ($1, $2, $3, $4, $5, $6, 'Attempting', $7, $8)
     ON CONFLICT DO NOTHING`,
    [
      attemptId,
      r.id,
      level,
      now,
      primaryRecipient.id,
      basis,
      copyRecipient?.id ?? null,
      copyRecipient ? 'Attempting' : null,
    ],
  );
  if (rowCount !== 1) return { result: 'skipped' };
  return {
    result: 'claimed',
    attemptId,
    level,
    reminderId: r.id,
    primary: evaluationEmail(f, primaryRecipient, {
      kind: 'EvaluationReminder',
      redirectedToHr: basis === 'ResponsibleHr',
    }),
    copy: copyRecipient ? evaluationEmail(f, copyRecipient, { kind: 'EvaluationEscalation' }) : null,
  };
}

/** What the SMTP server answered: only a send that returned counts as accepted (Q-D). */
async function sendOnce(sender: EmailSender, email: EventEmail, siteBaseUrl: string): Promise<ReminderOutcome> {
  try {
    await sender.send(renderEventEmail(email, siteBaseUrl));
    return 'Accepted';
  } catch (error) {
    if (error instanceof EmailSendError) return error.outcome === 'FAILED' ? 'Failed' : 'Unknown';
    if (error instanceof EmailNotConfiguredError) return 'Failed'; // nothing was handed to any server
    return 'Unknown';
  }
}

export async function remindLateEvaluations(
  db: TransactionalDatabase,
  options: { now: Date; eventEmails: boolean; sender: () => EmailSender; siteBaseUrl: string },
): Promise<EvaluationReminderSummary> {
  const { now } = options;
  const summary: EvaluationReminderSummary = {
    candidates: 0,
    attempted: 0,
    accepted: 0,
    failed: 0,
    unknown: 0,
    hrCopies: 0,
    noRecipient: 0,
    paused: 0,
    errors: 0,
  };
  const interval = await lateEvaluationReminderDays(db);
  // Due, or with an interval change to apply, or a current level not attempted yet (Q-B, Q-E, the 24-hour rule).
  const { rows: candidates } = await db.query<{ id: string }>(
    `SELECT r.id FROM evaluation_reminders r
      WHERE NOT EXISTS (SELECT 1 FROM evaluations e WHERE e.application_id = r.application_id AND e.status = 'Submitted')
        AND (r.next_due_at <= $1 OR r.interval_days <> $2
             OR (r.due_level >= 1 AND NOT EXISTS (SELECT 1 FROM evaluation_reminder_attempts x
                                                    WHERE x.reminder_id = r.id AND x.level = r.due_level)))
      ORDER BY r.anchor_at, r.id`,
    [now, interval],
  );
  summary.candidates = candidates.length;
  let sender: EmailSender | null = null;
  for (const candidate of candidates) {
    let claim: Claim;
    try {
      claim = await db.transaction(SCHEDULER_ACTOR, (tx) => claimLevel(tx, candidate.id, now, options.eventEmails));
    } catch (error) {
      summary.errors += 1;
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'Evaluation reminder could not be checked; nothing was reserved',
          reminderId: candidate.id,
          error: error instanceof Error ? error.name : 'Error',
        }),
      );
      continue;
    }
    if (claim.result === 'no_recipient') summary.noRecipient += 1;
    if (claim.result === 'paused') summary.paused += 1;
    if (claim.result !== 'claimed') continue;

    summary.attempted += 1;
    sender ??= options.sender();
    const outcome = await sendOnce(sender, claim.primary, options.siteBaseUrl);
    const copyOutcome = claim.copy ? await sendOnce(sender, claim.copy, options.siteBaseUrl) : null;
    if (outcome === 'Accepted') summary.accepted += 1;
    else if (outcome === 'Failed') summary.failed += 1;
    else summary.unknown += 1;
    if (copyOutcome) summary.hrCopies += 1;
    try {
      await db.transaction(SCHEDULER_ACTOR, async (tx) => {
        await tx.query(
          `UPDATE evaluation_reminder_attempts SET outcome = $2, hr_copy_outcome = $3, completed_at = $4
            WHERE id = $1 AND outcome = 'Attempting'`,
          [claim.attemptId, outcome, copyOutcome, now],
        );
        if (outcome === 'Accepted') {
          await tx.query(
            `UPDATE evaluation_reminders SET last_success_at = $2, last_success_level = $3, updated_at = $2
              WHERE id = $1 AND (last_success_level IS NULL OR last_success_level < $3)`,
            [claim.reminderId, now, claim.level],
          );
        }
      });
    } catch {
      // The e-mails were attempted; only their record is missing. The attempt stays Attempting (unknown, edge 2).
      summary.errors += 1;
      console.error(
        JSON.stringify({
          level: 'error',
          message: 'Evaluation reminder outcome could not be recorded; it stays Attempting and is not resent',
          reminderId: claim.reminderId,
          dueLevel: claim.level,
        }),
      );
    }
  }
  return summary;
}
