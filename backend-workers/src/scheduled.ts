import { productionDependencies } from './app';
import { loadSettings, type Bindings } from './config';
import type { Dependencies } from './context';
import { Database } from './db';
import { CERTIFICATE_EMAILS_PER_RUN, deliverCertificateNotifications } from './features/certificates/notifications';
import { deliverEventEmails, trainingTransferredEmails } from './features/notifications/eventEmails';
import {
  isPendingReminderRun,
  parseActivationCutoff,
  PENDING_REMINDER_CRON,
  remindPendingRequests,
} from './features/notifications/pendingRequestReminders';
import { remindLateEvaluations } from './features/notifications/evaluationReminders';
import { noticeTrainingEndings } from './features/notifications/trainingEndingNotices';
import { isWeeklySummaryRun, sendWeeklySummary } from './features/notifications/weeklySummary';
import { executeDueTransfers } from './features/training/transfers';

/**
 * The Worker's scheduled jobs (Cron Triggers, wrangler.jsonc `triggers.crons`), told apart by the trigger's cron
 * expression: `5 3,21,22 * * *` executes the due transfer decisions (AD-65, revised); `0 6,7 * * *` is the daily
 * pending-request reminder check (NEW-05, AD-61 items 4–17), which only acts on the run that falls at 09:xx
 * Asia/Hebron (06:00 UTC in summer, 07:00 UTC in winter); the other run of the day does nothing. An unknown cron does
 * nothing. Each job has its own connection and failures, so one never affects the other.
 *
 * Transfers:
 * Timing: Cron Triggers run in UTC and Asia/Hebron is UTC+2 in winter and UTC+3 in summer, so no single UTC time is
 * "just after midnight" all year. The job runs at 21:05 and 22:05 UTC (one of them is 00:05 Asia/Hebron in each season;
 * the other finds nothing new, or retries), plus 03:05 UTC (05:05 or 06:05 Asia/Hebron) as a catch-up run. Which
 * decisions are due never depends on the run time: every Pending decision dated today or earlier in Asia/Hebron
 * (computed from the clock, daylight saving included) is executed, so a missed run (an outage) is caught up by the next
 * one with the decision's own dates. Between midnight and the run, the gap guards refuse changes to the assignment.
 *
 * E-mail (AD-65): the incoming mentor of each transfer **this run** executed gets one e-mail, best effort, after its
 * transaction committed (the same delivery as every event e-mail: no delivery record, no retry). A decision executed by
 * a concurrent run, or whose commit failed, is not this run's, so no run e-mails a transfer twice.
 *
 * Training ending soon (R47, AD-66): an independent in-app job on the same daily 09:00 Asia/Hebron check
 * (trainingEndingNotices.ts); no e-mail.
 *
 * HR weekly summary (R48, AD-62): an independent e-mail job on the same trigger, acting only on the Thursday 09:00
 * Asia/Hebron run (weeklySummary.ts); off unless WEEKLY_SUMMARY_ACTIVATED_AT is set.
 *
 * Certificate e-mails (Phase 2I, A/B/D): an independent job on **every** run of both existing triggers (no trigger of
 * its own: Workers Free allows only a few), off unless CERTIFICATE_EMAILS=enabled (see runCertificateEmails).
 */
export const TRANSFER_CRON = '5 3,21,22 * * *';

type ScheduledDependencies = Pick<Dependencies, 'now' | 'emailSender'>;

export function createScheduledHandler(dependencies: ScheduledDependencies = productionDependencies) {
  return (controller: ScheduledController, env: Bindings, ctx: ExecutionContext): void => {
    ctx.waitUntil(runScheduledJobs(controller, env, dependencies, ctx));
  };
}

async function runScheduledJobs(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
  ctx: ExecutionContext,
): Promise<void> {
  if (controller.cron === TRANSFER_CRON) {
    return settle([
      runTransfers(controller, env, dependencies, ctx),
      runCertificateEmails(controller, env, dependencies),
    ]);
  }
  if (controller.cron === PENDING_REMINDER_CRON) {
    // Independent jobs on the same daily check: a failure of one never stops or changes the other (AD-74).
    return settle([
      runPendingReminders(controller, env, dependencies),
      runEvaluationReminders(controller, env, dependencies),
      runTrainingEndingNotices(controller, env, dependencies),
      runWeeklySummary(controller, env, dependencies),
      runCertificateEmails(controller, env, dependencies),
    ]);
  }
  console.warn(JSON.stringify({ level: 'warn', message: 'Unknown Cron Trigger; nothing run', cron: controller.cron }));
}

/** Waits for every job; the first failure is rethrown only after all of them have finished. */
async function settle(jobs: Promise<void>[]): Promise<void> {
  const results = await Promise.allSettled(jobs);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

/**
 * Certificate e-mails (Phase 2I: A ready, B reactivated, C missing personal information with its completion page, D
 * missing official information). **Off by default**: unless CERTIFICATE_EMAILS=enabled, EVENT_EMAILS=enabled and an e-mail
 * provider is configured, nothing is read, claimed or sent (no database connection). When on, at most
 * CERTIFICATE_EMAILS_PER_RUN notices per run (Workers Free CPU; one SMTP connection each), awaited inside this run; the
 * dispatcher claims with SKIP LOCKED and a lease, so overlapping runs never send one notice twice. A failure here never
 * affects a certificate's state (the notices are recorded by the business transactions themselves).
 */
async function runCertificateEmails(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
): Promise<void> {
  const settings = loadSettings(env);
  const skip = !settings.certificateEmails
    ? 'CERTIFICATE_EMAILS is not enabled'
    : !settings.eventEmails
      ? 'EVENT_EMAILS is not enabled'
      : settings.emailProvider === 'none'
        ? 'no e-mail provider is configured'
        : settings.trainee.signInLinkBaseUrl === ''
          ? 'TRAINEE_SIGN_IN_LINK_BASE_URL is not set'
          : null;
  if (skip) {
    console.log(
      JSON.stringify({ level: 'info', message: `Certificate e-mails skipped: ${skip}`, cron: controller.cron }),
    );
    return;
  }
  const db = new Database(settings.databaseUrl);
  try {
    const summary = await deliverCertificateNotifications({
      db,
      sender: dependencies.emailSender(settings),
      siteBaseUrl: settings.trainee.signInLinkBaseUrl,
      now: dependencies.now,
      approval: { deliveryAuthorized: true },
      limit: CERTIFICATE_EMAILS_PER_RUN,
    });
    console.log(
      JSON.stringify({ level: 'info', message: 'Certificate e-mails run', cron: controller.cron, ...summary }),
    );
  } catch (error) {
    // Nothing claimed stays lost: a claim that was not recorded is resolved by the next run (lease).
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Certificate e-mails run failed',
        cron: controller.cron,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    );
    throw error;
  } finally {
    await db.close();
  }
}

async function runTransfers(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
  ctx: ExecutionContext,
): Promise<void> {
  const settings = loadSettings(env);
  const db = new Database(settings.databaseUrl);
  try {
    const { summary, executedTransferIds } = await executeDueTransfers(db, dependencies.now());
    console.log(
      JSON.stringify({ level: 'info', message: 'Scheduled transfers run', cron: controller.cron, ...summary }),
    );
    // Loaded and rendered here, before the connection closes; each send then runs in waitUntil. Never throws.
    await deliverEventEmails(
      {
        settings,
        db,
        sender: () => dependencies.emailSender(settings),
        waitUntil: (promise) => ctx.waitUntil(promise),
      },
      (q) => trainingTransferredEmails(q, executedTransferIds),
    );
  } catch (error) {
    // The database was unreachable, for example: nothing was changed, and the next run picks everything up.
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Scheduled transfers run failed',
        cron: controller.cron,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    );
    throw error;
  } finally {
    await db.close();
  }
}

/**
 * The daily pending-request reminder check (NEW-05). The e-mails are awaited inside this run (it already runs in
 * `waitUntil`), so each outcome is known before it is recorded; no transaction is open while they are sent.
 */
async function runPendingReminders(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
): Promise<void> {
  const now = dependencies.now();
  if (!isPendingReminderRun(now)) return; // the other UTC hour of the day: not 09:xx Asia/Hebron
  const settings = loadSettings(env);
  if (!settings.eventEmails) {
    // AD-61 item 16: nothing attempted or recorded; the overdue requests are caught up once e-mails are enabled.
    console.log(
      JSON.stringify({
        level: 'info',
        message: 'Pending-request reminders skipped: event e-mails are disabled',
        cron: controller.cron,
      }),
    );
    return;
  }
  const activatedAt = parseActivationCutoff(env.PENDING_REMINDERS_ACTIVATED_AT);
  if (!activatedAt) {
    // AD-61 item 18: without the launch cutoff no request can be told apart from a pre-launch one, so fail closed:
    // no database access, nothing claimed or sent. Set it once (wrangler.jsonc) at the first production activation.
    console.error(
      JSON.stringify({
        level: 'error',
        message:
          'Pending-request reminders skipped: PENDING_REMINDERS_ACTIVATED_AT is missing or invalid (a UTC timestamp such as 2026-11-20T10:15:00Z); nothing was claimed or sent',
        cron: controller.cron,
      }),
    );
    return;
  }
  const db = new Database(settings.databaseUrl);
  try {
    const summary = await remindPendingRequests(db, {
      now,
      eventEmails: settings.eventEmails,
      activatedAt,
      sender: () => dependencies.emailSender(settings),
      siteBaseUrl: settings.trainee.signInLinkBaseUrl,
    });
    console.log(
      JSON.stringify({ level: 'info', message: 'Pending-request reminders run', cron: controller.cron, ...summary }),
    );
  } catch (error) {
    // The settings or the candidates could not be read: nothing was claimed, and the next daily check retries.
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Pending-request reminders run failed',
        cron: controller.cron,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    );
    throw error;
  } finally {
    await db.close();
  }
}

/**
 * The daily late-evaluation reminders (R28; AD-66, NEW-37, AD-74), on the pending-reminder trigger's 09:00 Asia/Hebron
 * run. Event e-mails disabled (Q-E): the due levels still advance with elapsed time, nothing is reserved or sent.
 */
async function runEvaluationReminders(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
): Promise<void> {
  const now = dependencies.now();
  if (!isPendingReminderRun(now)) return; // the other UTC hour of the day: not 09:xx Asia/Hebron
  const settings = loadSettings(env);
  const db = new Database(settings.databaseUrl);
  try {
    const summary = await remindLateEvaluations(db, {
      now,
      eventEmails: settings.eventEmails,
      sender: () => dependencies.emailSender(settings),
      siteBaseUrl: settings.trainee.signInLinkBaseUrl,
    });
    console.log(
      JSON.stringify({ level: 'info', message: 'Evaluation reminders run', cron: controller.cron, ...summary }),
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Evaluation reminders run failed',
        cron: controller.cron,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    );
    throw error;
  } finally {
    await db.close();
  }
}

/**
 * The daily "training ending soon" in-app notices (R47; AD-66), on the pending-reminder trigger's 09:00 Asia/Hebron run.
 * In-app only: independent of the e-mail settings (EVENT_EMAILS) and of the other daily jobs.
 */
async function runTrainingEndingNotices(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
): Promise<void> {
  const now = dependencies.now();
  if (!isPendingReminderRun(now)) return; // the other UTC hour of the day: not 09:xx Asia/Hebron
  const settings = loadSettings(env);
  const db = new Database(settings.databaseUrl);
  try {
    const summary = await noticeTrainingEndings(db, { now });
    console.log(
      JSON.stringify({ level: 'info', message: 'Training ending notices run', cron: controller.cron, ...summary }),
    );
  } catch (error) {
    // The settings or the candidates could not be read: nothing was written, and the next daily check retries.
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Training ending notices run failed',
        cron: controller.cron,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    );
    throw error;
  } finally {
    await db.close();
  }
}

/**
 * The HR weekly summary (R48; AD-62), on the pending-reminder trigger's Thursday 09:00 Asia/Hebron run only (a missed
 * week is skipped, never caught up: NEW-31). E-mails are awaited inside this run, outside any transaction, so each
 * outcome is known before it is recorded.
 */
async function runWeeklySummary(
  controller: ScheduledController,
  env: Bindings,
  dependencies: ScheduledDependencies,
): Promise<void> {
  const now = dependencies.now();
  if (!isWeeklySummaryRun(now)) return; // not 09:xx Asia/Hebron on a Thursday: nothing read or sent
  const settings = loadSettings(env);
  const skip = !settings.eventEmails
    ? 'event e-mails are disabled'
    : settings.emailProvider === 'none'
      ? 'no e-mail provider is configured'
      : null;
  if (skip) {
    // Nothing read, claimed or sent: no attempt is consumed.
    console.log(JSON.stringify({ level: 'info', message: `Weekly summary skipped: ${skip}`, cron: controller.cron }));
    return;
  }
  const activatedAt = parseActivationCutoff(env.WEEKLY_SUMMARY_ACTIVATED_AT);
  if (!activatedAt) {
    console.error(
      JSON.stringify({
        level: 'error',
        message:
          'Weekly summary skipped: WEEKLY_SUMMARY_ACTIVATED_AT is missing or invalid (a UTC timestamp such as 2027-01-07T07:00:00Z); nothing was read or sent',
        cron: controller.cron,
      }),
    );
    return;
  }
  const db = new Database(settings.databaseUrl);
  try {
    const run = await sendWeeklySummary(db, {
      now,
      eventEmails: settings.eventEmails,
      emailConfigured: settings.emailProvider !== 'none',
      activatedAt,
      sender: () => dependencies.emailSender(settings),
      siteBaseUrl: settings.trainee.signInLinkBaseUrl,
    });
    console.log(JSON.stringify({ level: 'info', message: 'Weekly summary run', cron: controller.cron, ...run }));
  } catch (error) {
    // The summary or the recipients could not be read: nothing was claimed or sent; the week is skipped (NEW-31).
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'Weekly summary run failed',
        cron: controller.cron,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }),
    );
    throw error;
  } finally {
    await db.close();
  }
}
