import type { AuditActor, Queryable } from '../../db';
import type { EmailMessage, EmailSender } from '../../email';
import { renderBilingualHtml, renderBilingualText, type EmailSection } from '../../emailTemplate';
import { EmailNotConfiguredError, EmailSendError } from '../../domain/errors';
import { CURRENT_RESPONSIBLE_HR_ID } from '../training/responsibleHr';

/**
 * Certificates Phase 2I (AD-75 C9, C20, C44–C49, C60–C62; AD-60): the delivery of certificate e-mails recorded in
 * `certificate_notifications`. **Implemented, not activated:** nothing in the deployed application calls it (no route,
 * no Cron), and it refuses to run without an explicit delivery authorization (`CertificateEmailApproval`): the copy is
 * approved, sending is not.
 *
 * - **Recording** is the database's: triggers enqueue each notification inside the business transaction (issuance,
 *   reactivation, first detection of missing information), with a unique idempotency key; a rolled-back or failed
 *   operation records nothing, and repeating a call records nothing more.
 * - **Delivery** (this module) runs after the commit. A short transaction claims due notifications (`FOR UPDATE SKIP
 *   LOCKED`, a 10-minute lease), resolves the recipient **now** (the trainee; for official information, the training's
 *   current responsible HR holding the HR role, never the Admin or a previous HR) and checks the notice still applies;
 *   the e-mail is sent outside any transaction; the outcome is recorded. SMTP acceptance is recorded as Sent, which is
 *   not proof of inbox delivery. A definite refusal (or a sender that is not configured: nothing was transmitted) is
 *   retried on the AD-60 schedule (5 min, 15 min, 1 h, 6 h, 24 h after the first failed attempt), then Failed; an
 *   uncertain outcome (the server may have accepted it) is not retried (Uncertain: NEW-19 is open), so a business event
 *   never produces a second e-mail by itself. A claimed notice is marked in flight; if the Worker stops between the
 *   claim and recording the outcome, its lease expires and the next run records it Uncertain (`lease.expired`), never
 *   sending it again (it may or may not have been sent: the same NEW-19 case).
 * - **Content** (AD-60): one message in both languages, Arabic first; no attachment, no PDF, no storage key, no grade,
 *   comment or correction value, no name in the subject; links lead to the signed-in IMS pages, which apply their own
 *   access rules (a Private certificate is never exposed by a link). Every value is escaped by the e-mail template.
 *
 * Phase 2I.1 (owner, 2026-11-30): certificate e-mails stay bilingual in one message (AD-60); no per-user language.
 * - **Missing personal information** (to the trainee) links to the personal-information completion page
 *   (`TRAINEE_PROFILE_COMPLETION_PATH`, owner decision 2026-11-30: a trainee fills a genuinely missing full name or
 *   university, also after acceptance, never replacing a value). Only the items still missing at delivery are listed;
 *   none left: closed unsent (`no_longer_missing`).
 * - **Missing official information** (to the current responsible HR) waits when there is no such HR (Pending, reason
 *   `awaiting_responsible_hr`, never sent to the Admin or a previous HR) and becomes due again only when a database
 *   trigger sees an HR appointed for the training or a user gaining the HR role; never a reminder.
 *
 * The texts (A to D) are **COPY APPROVED BY OWNER — DELIVERY NOT ACTIVATED** (2026-11-30): approving the copy is not an
 * authorization to send (CERTIFICATE_EMAILS stays off).
 */
export const CERTIFICATE_EMAIL_TEXTS_STATUS = 'COPY APPROVED BY OWNER — DELIVERY NOT ACTIVATED' as const;

/**
 * The delivery authorization: passed only by the scheduled job when CERTIFICATE_EMAILS=enabled (the owner's separate
 * authorization to send; absent from every committed configuration).
 */
export interface CertificateEmailApproval {
  deliveryAuthorized: true;
}

/** Notices delivered per scheduled run at most (Workers Free: CPU and one SMTP connection per e-mail). */
export const CERTIFICATE_EMAILS_PER_RUN = 3;
/** A claimed notice whose outcome is not recorded yet. */
const IN_FLIGHT = 'delivery.in_flight';

/**
 * The signed-in page where a trainee completes missing personal information (owner decision 2026-11-30;
 * `POST /api/trainee/profile/complete`). Null would make the missing-personal-information notices undeliverable again.
 */
export const TRAINEE_PROFILE_COMPLETION_PATH: string | null = '/trainee/profile/complete';

/** A Pending official-information notice waiting for a current responsible HR (see the module comment). */
export const AWAITING_RESPONSIBLE_HR = 'awaiting_responsible_hr';

/** Missing items kept in the training record (application, assignments, field, mentor), reviewed by HR. */
export const TRAINING_RECORD_ITEMS = ['field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName'] as const;
/**
 * Missing items of the submitted R27 evaluation: completed only by its authorized evaluators (the final mentor and the
 * current responsible HR, AD-70 to AD-72), never edited as certificate data. A comment-only evaluation (no active
 * criterion) legitimately has no grade and never lists it (C3); an unsubmitted or missing evaluation makes the training
 * ineligible, so no certificate (and no notice) exists for it.
 */
export const EVALUATION_ITEMS = ['grade', 'mentorComment'] as const;

export type CertificateNotificationKind =
  | 'CertificateReady'
  | 'CertificateReactivated'
  | 'MissingPersonalInformation'
  | 'MissingOfficialInformation';

export interface CertificateNotificationDependencies {
  db: { transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> };
  sender: EmailSender;
  /** The site the links lead to (the configured sign-in link base URL). */
  siteBaseUrl: string;
  now: () => Date;
  approval: CertificateEmailApproval | null;
  /** Notifications per run (default 10). */
  limit?: number;
}

export type DeliveryResult =
  | { outcome: 'disabled' }
  | {
      outcome: 'done';
      sent: number;
      retrying: number;
      failed: number;
      uncertain: number;
      unsent: number;
      awaiting: number;
    };

/** AD-60 item 6: the delays of the five retries after the initial failed attempt. */
export const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
/** How long a claimed notification is reserved for its attempt. */
export const DELIVERY_LEASE_MS = 10 * 60_000;
const SYSTEM: AuditActor = { type: 'System', id: null };
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

/** Field labels of the readiness codes, in both languages (labels only: never a value). */
export const FIELD_LABELS: Record<string, { ar: string; en: string }> = {
  traineeName: { ar: 'الاسم الكامل', en: 'Full name' },
  university: { ar: 'الجامعة', en: 'University' },
  field: { ar: 'مجال التدريب', en: 'Training field' },
  startDate: { ar: 'تاريخ بداية التدريب', en: 'Training start date' },
  endDate: { ar: 'تاريخ نهاية التدريب', en: 'Training end date' },
  agreedHours: { ar: 'ساعات التدريب المتفق عليها', en: 'Agreed training hours' },
  finalMentorName: { ar: 'اسم المرشد النهائي', en: 'Final mentor name' },
  grade: { ar: 'التقدير النهائي', en: 'Final grade' },
  mentorComment: { ar: 'تعليق المرشد', en: "Mentor's comment" },
};

/** What a notification's e-mail is built from (resolved at delivery time). */
export interface NotificationContent {
  kind: CertificateNotificationKind;
  applicationId: string;
  /** For the missing-information notices: the codes still missing. */
  missingFields: string[];
  /** For the HR notice only: the training it is about (the HR's own application data). */
  traineeName: string | null;
  fieldName: string | null;
  hrName: string | null;
}

/**
 * The e-mail of a notification. **COPY APPROVED BY OWNER — DELIVERY NOT ACTIVATED.** Subjects carry no name or value; the destination
 * is always a signed-in IMS page: the trainee's area (`/trainee`, where the trainee sees the certificate and its
 * Private/Public setting) or, for HR, the training application (`/hr/applications/<id>`).
 */
export function renderCertificateEmail(
  to: string,
  content: NotificationContent,
  siteBaseUrl: string,
  profileCompletionPath: string | null = TRAINEE_PROFILE_COMPLETION_PATH,
): EmailMessage {
  const site = siteBaseUrl.replace(/\/+$/, '');
  const trainee = `${site}/trainee`;
  const list = (codes: readonly string[], lang: 'ar' | 'en') =>
    content.missingFields.filter((f) => codes.includes(f)).map((f) => `• ${FIELD_LABELS[f]?.[lang] ?? f}`);
  const fields = (lang: 'ar' | 'en') => list(content.missingFields, lang);
  const arSign = ['مع تحيات فريق ProGineer.'];
  const enSign = ['Best regards,', 'ProGineer Team.'];
  let ar: EmailSection;
  let en: EmailSection;
  switch (content.kind) {
    case 'CertificateReady':
      ar = {
        heading: 'شهادتك جاهزة',
        intro: [
          'مرحبًا،',
          'تم إصدار شهادة إتمام تدريبك لدى ProGineer.',
          'شهادتك متاحة لك من خلال حسابك في النظام، ويمكنك التحكم في ظهورها للعامة من صفحة شهادتك.',
        ],
        action: { lead: 'لعرض شهادتك، سجّل الدخول إلى النظام:', label: 'شهادتي', url: trainee },
        notes: arSign,
      };
      en = {
        heading: 'Your certificate is ready',
        intro: [
          'Hello,',
          'Your certificate of training completion at ProGineer has been issued.',
          'You can access your certificate through your account in the system and control whether it is publicly visible from your certificate page.',
        ],
        action: { lead: 'To view your certificate, sign in to the system:', label: 'My certificate', url: trainee },
        notes: enSign,
      };
      break;
    case 'CertificateReactivated':
      ar = {
        heading: 'أُعيد تفعيل شهادتك',
        intro: [
          'مرحبًا،',
          'تمت إعادة تفعيل شهادة إتمام تدريبك لدى ProGineer، وهي صالحة من جديد.',
          'بقي إعداد ظهور شهادتك (خاصة أو عامة) كما اخترته.',
        ],
        action: { lead: 'لعرض شهادتك، سجّل الدخول إلى النظام:', label: 'شهادتي', url: trainee },
        notes: arSign,
      };
      en = {
        heading: 'Your certificate has been reactivated',
        intro: [
          'Hello,',
          'Your certificate of training completion at ProGineer has been reactivated and is valid again.',
          'Its visibility (private or public) is as you chose it.',
        ],
        action: { lead: 'To view your certificate, sign in to the system:', label: 'My certificate', url: trainee },
        notes: enSign,
      };
      break;
    case 'MissingPersonalInformation': {
      // Only to a page where the trainee can actually complete the information (none exists yet: Q34).
      if (!profileCompletionPath) throw new Error('certificate.profile_completion_unavailable');
      const url = `${site}${profileCompletionPath}`;
      ar = {
        heading: 'معلومات مطلوبة لإصدار شهادتك',
        intro: [
          'مرحبًا،',
          'لا يمكن إصدار شهادة إتمام تدريبك بعد، لأن المعلومات الشخصية التالية غير مكتملة في ملفك الشخصي:',
          ...fields('ar'),
        ],
        action: { lead: 'يمكنك استكمالها من صفحة ملفك الشخصي بعد تسجيل الدخول:', label: 'استكمال معلوماتي', url },
        notes: ['استكمال هذه المعلومات ضروري لمتابعة إجراءات إصدار شهادتك.', ...arSign],
      };
      en = {
        heading: 'Information needed for your certificate',
        intro: [
          'Hello,',
          'Your certificate of training completion cannot be issued yet because the following personal information is missing from your profile:',
          ...fields('en'),
        ],
        action: {
          lead: 'You can complete it on your profile page after signing in:',
          label: 'Complete my information',
          url,
        },
        notes: [
          'Completing this information is necessary to proceed with your certificate issuance process.',
          ...enSign,
        ],
      };
      break;
    }
    case 'MissingOfficialInformation': {
      // Two kinds of action, by two authorized routes: HR reviews the training record; the final evaluation is completed
      // only by its authorized evaluators (R27). Neither page is promised to edit everything; no value is shown.
      const record = `${site}/hr/applications/${content.applicationId}`;
      const evaluation = `${site}/hr/evaluations/${content.applicationId}`;
      const who = content.traineeName ?? '—';
      const field = content.fieldName ?? '—';
      const recordAr = list(TRAINING_RECORD_ITEMS, 'ar');
      const recordEn = list(TRAINING_RECORD_ITEMS, 'en');
      const evaluationAr = list(EVALUATION_ITEMS, 'ar');
      const evaluationEn = list(EVALUATION_ITEMS, 'en');
      const both = recordAr.length > 0 && evaluationAr.length > 0;
      ar = {
        heading: 'معلومات ناقصة تمنع إصدار شهادة تدريب',
        intro: [
          content.hrName ? `مرحبًا ${content.hrName}،` : 'مرحبًا،',
          `لا يمكن إصدار شهادة تدريب ${who} في مجال ${field} بعد، لأن بعض المعلومات المطلوبة للشهادة غير مكتملة.`,
          ...(recordAr.length
            ? [
                'معلومات ناقصة في سجل التدريب:',
                ...recordAr,
                'يرجى مراجعة سجل التدريب وتنسيق استكمال هذه المعلومات عبر الإجراءات المعتمدة. لا يستطيع المتدرب تعديلها.',
              ]
            : []),
          ...(evaluationAr.length
            ? [
                'متطلبات ناقصة في التقييم النهائي:',
                ...evaluationAr,
                'يُستكمل التقييم النهائي من قِبل المقيّمين المخوّلين له فقط (المرشد النهائي أو مسؤول الموارد البشرية الحالي). يرجى مراجعة التقييم النهائي وتنسيق استكماله.',
              ]
            : []),
        ],
        ...(both ? { details: [{ label: 'التقييم النهائي', value: evaluation }] } : {}),
        action: recordAr.length
          ? { lead: 'لمراجعة سجل التدريب، سجّل الدخول إلى النظام:', label: 'سجل التدريب', url: record }
          : { lead: 'لمراجعة التقييم النهائي، سجّل الدخول إلى النظام:', label: 'التقييم النهائي', url: evaluation },
        notes: arSign,
      };
      en = {
        heading: 'Missing information is blocking a training certificate',
        intro: [
          content.hrName ? `Hello ${content.hrName},` : 'Hello,',
          `The certificate for ${who}'s training in ${field} cannot be issued yet because some information it requires is missing.`,
          ...(recordEn.length
            ? [
                'Missing from the training record:',
                ...recordEn,
                'Please review the training record and coordinate completing this information through the approved procedures. The trainee cannot change it.',
              ]
            : []),
          ...(evaluationEn.length
            ? [
                'Missing from the final evaluation:',
                ...evaluationEn,
                'The final evaluation is completed only by its authorized evaluators (the final mentor or the current responsible HR). Please review the final evaluation and coordinate its completion.',
              ]
            : []),
        ],
        ...(both ? { details: [{ label: 'Final evaluation', value: evaluation }] } : {}),
        action: recordEn.length
          ? { lead: 'To review the training record, sign in to the system:', label: 'Training record', url: record }
          : {
              lead: 'To review the final evaluation, sign in to the system:',
              label: 'Final evaluation',
              url: evaluation,
            },
        notes: enSign,
      };
      break;
    }
  }
  const subject = `${ar.heading} / ${en.heading}`;
  return { to, subject, textBody: renderBilingualText(ar, en), htmlBody: renderBilingualHtml(subject, ar, en) };
}

interface Claimed {
  id: string;
  attempts: number;
  to: string;
  recipientId: string;
  content: NotificationContent;
}

interface Row {
  id: string;
  kind: CertificateNotificationKind;
  attempts: number;
  missing_fields: string[] | null;
  reason: string | null;
  certificate_status: string;
  current_missing: string[];
  application_id: string;
  trainee_id: string;
  trainee_email: string;
  trainee_name: string | null;
  field_name: string | null;
  hr_id: string | null;
  hr_email: string | null;
  hr_name: string | null;
}

export async function deliverCertificateNotifications(
  deps: CertificateNotificationDependencies,
): Promise<DeliveryResult> {
  if (!deps.approval?.deliveryAuthorized) return { outcome: 'disabled' };
  const result = { sent: 0, retrying: 0, failed: 0, uncertain: 0, unsent: 0, awaiting: 0 };
  const claimed = await deps.db.transaction(SYSTEM, (tx) => claim(tx, deps.now(), deps.limit ?? 10, result));

  for (const item of claimed) {
    let outcome: 'Sent' | 'FAILED' | 'UNKNOWN';
    try {
      await deps.sender.send(renderCertificateEmail(item.to, item.content, deps.siteBaseUrl));
      outcome = 'Sent';
    } catch (error) {
      // Not configured: nothing was transmitted (a definite non-delivery). Anything else unexpected: unknown.
      outcome =
        error instanceof EmailSendError
          ? error.outcome
          : error instanceof EmailNotConfiguredError
            ? 'FAILED'
            : 'UNKNOWN';
    }
    const now = deps.now();
    await deps.db.transaction(SYSTEM, async (tx) => {
      if (outcome === 'Sent') {
        result.sent++;
        await tx.query(
          "UPDATE certificate_notifications SET status = 'Sent', sent_at = $2, next_attempt_at = NULL, reason = NULL WHERE id = $1 AND status = 'Pending'",
          [item.id, now],
        );
      } else if (outcome === 'UNKNOWN') {
        result.uncertain++;
        await tx.query(
          "UPDATE certificate_notifications SET status = 'Uncertain', next_attempt_at = NULL, reason = 'smtp.unknown' WHERE id = $1 AND status = 'Pending'",
          [item.id],
        );
      } else if (item.attempts > RETRY_DELAYS_MS.length) {
        result.failed++;
        await tx.query(
          "UPDATE certificate_notifications SET status = 'Failed', next_attempt_at = NULL, reason = 'smtp.refused' WHERE id = $1 AND status = 'Pending'",
          [item.id],
        );
      } else {
        result.retrying++;
        await tx.query(
          "UPDATE certificate_notifications SET next_attempt_at = $2, reason = 'smtp.refused' WHERE id = $1 AND status = 'Pending'",
          [item.id, new Date(now.getTime() + RETRY_DELAYS_MS[item.attempts - 1]!)],
        );
      }
    });
    // Kind and record id only: no address, name or content.
    console.log(
      JSON.stringify({
        level: 'info',
        message: 'Certificate e-mail attempt',
        kind: item.content.kind,
        notificationId: item.id,
        outcome,
      }),
    );
  }
  return { outcome: 'done', ...result };
}

async function claim(
  tx: Queryable,
  now: Date,
  limit: number,
  result: { unsent: number; awaiting: number; uncertain: number },
): Promise<Claimed[]> {
  // Kinds with no working destination are not claimed at all: they stay Pending, untouched.
  const blocked = TRAINEE_PROFILE_COMPLETION_PATH ? [] : ['MissingPersonalInformation'];
  const { rows } = await tx.query<Row>(
    `SELECT n.id, n.kind, n.attempts, n.missing_fields, n.reason, c.status AS certificate_status, c.missing_items AS current_missing,
            a.id AS application_id, t.id AS trainee_id, t.email AS trainee_email, t.full_name AS trainee_name,
            f.name AS field_name, hr.id AS hr_id, hr.email AS hr_email, hr.full_name AS hr_name
       FROM certificate_notifications n
       JOIN certificates c ON c.id = n.certificate_id
       JOIN training_applications a ON a.id = c.application_id
       JOIN trainees t ON t.id = a.trainee_id
       LEFT JOIN fields f ON f.id = a.field_id
       LEFT JOIN employees hr ON hr.id = ${CURRENT_RESPONSIBLE_HR_ID} AND hr.role = 'HR' AND a.status = 'Accepted'
      WHERE n.status = 'Pending' AND (n.next_attempt_at IS NULL OR n.next_attempt_at <= $1)
        AND n.reason IS DISTINCT FROM '${AWAITING_RESPONSIBLE_HR}' AND n.kind <> ALL($3::text[])
      ORDER BY n.created_at, n.id
      LIMIT $2
      FOR UPDATE OF n SKIP LOCKED`,
    [now, limit, blocked],
  );
  const claimed: Claimed[] = [];
  for (const r of rows) {
    const unsent = async (reason: string) => {
      result.unsent++;
      await tx.query(
        "UPDATE certificate_notifications SET status = 'Unsent', reason = $2, next_attempt_at = NULL WHERE id = $1",
        [r.id, reason],
      );
    };
    if (r.reason === IN_FLIGHT) {
      // Claimed by a run that never recorded the outcome (its lease expired): it may have been sent. Never resent.
      result.uncertain++;
      await tx.query(
        "UPDATE certificate_notifications SET status = 'Uncertain', reason = 'lease.expired', next_attempt_at = NULL WHERE id = $1",
        [r.id],
      );
      continue;
    }
    const toHr = r.kind === 'MissingOfficialInformation';
    let missing: string[] = [];
    if (r.kind === 'CertificateReady' || r.kind === 'CertificateReactivated') {
      // Never announce a certificate that is not Valid now (revoked in the meantime).
      if (r.certificate_status !== 'Valid') {
        await unsent('certificate_not_valid');
        continue;
      }
    } else {
      // Only what is still missing now, on a certificate still being prepared.
      missing = (r.missing_fields ?? []).filter((f) => r.current_missing.includes(f));
      if (r.certificate_status !== 'Preparing' || missing.length === 0) {
        await unsent('no_longer_missing');
        continue;
      }
    }
    if (toHr && !r.hr_id) {
      // C55-like rule: nobody else (no Admin, no previous HR) receives it. It is not lost: it waits, unsent and without
      // an attempt, until a trigger sees an HR appointed for the training or a user gaining the HR role.
      result.awaiting++;
      await tx.query('UPDATE certificate_notifications SET reason = $2, next_attempt_at = NULL WHERE id = $1', [
        r.id,
        AWAITING_RESPONSIBLE_HR,
      ]);
      continue;
    }
    const to = toHr ? r.hr_email : r.trainee_email;
    if (!to || !EMAIL.test(to)) {
      await unsent('no_recipient_address');
      continue;
    }
    const recipientId = toHr ? r.hr_id! : r.trainee_id;
    await tx.query(
      `UPDATE certificate_notifications
          SET attempts = attempts + 1, last_attempt_at = $2, next_attempt_at = $3, recipient_id = $4, reason = $5
        WHERE id = $1`,
      [r.id, now, new Date(now.getTime() + DELIVERY_LEASE_MS), recipientId, IN_FLIGHT],
    );
    claimed.push({
      id: r.id,
      attempts: r.attempts + 1,
      to,
      recipientId,
      content: {
        kind: r.kind,
        applicationId: r.application_id,
        missingFields: missing,
        traineeName: toHr ? r.trainee_name : null,
        fieldName: toHr ? r.field_name : null,
        hrName: toHr ? r.hr_name : null,
      },
    });
  }
  return claimed;
}
