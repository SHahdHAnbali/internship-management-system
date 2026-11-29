import { verbalGrade, type VerbalGrade } from './evaluation';
import { isNullOrWhiteSpace } from './text';

/**
 * Certificate eligibility and readiness (AD-75 C1–C3, C6, C7; Certificates Phase 2A). Pure rules over facts read from the
 * database (see features/certificates/eligibility.ts); nothing here issues a certificate.
 *
 * - **Eligibility** answers whether the training qualifies for a certificate at all.
 * - **Readiness** answers whether every mandatory item of the certificate is available. A training can be eligible while
 *   its certificate data are incomplete; nothing here invents or fills a missing value.
 *
 * Hours (C1): IMS does not track training hours (AD-63: they are recorded on the university's platform). By the owner's
 * decision C1, `Completed` and `EndedEarly` both mean that **all agreed training hours were completed** (HR ends the
 * training only then, AD-63 D1/D2), so the final assignment's ending status is the authoritative record of completed
 * hours; there is no hours data in IMS that could contradict it.
 */
export const CERTIFICATE_ENDINGS = ['Completed', 'EndedEarly'] as const;
/** C3: the grades that qualify. Pass and Poor do not. */
export const CERTIFICATE_GRADES: readonly VerbalGrade[] = ['Excellent', 'VeryGood', 'Good'];

/** What eligibility is decided on. */
export interface EligibilityFacts {
  /** `training_applications.status`: only an `Accepted` application is a training. */
  applicationStatus: string;
  /**
   * The status of the training's final assignment (the latest one nothing was transferred out of, AD-65), or null when
   * it was never assigned.
   */
  finalAssignmentStatus: string | null;
  /** The training's one final evaluation (AD-66), or null when none was started. */
  evaluationStatus: 'Draft' | 'Submitted' | null;
  /** The submitted evaluation's frozen scores: their sum and count (0 = comment-only, no active criterion). */
  frozenScores: { sum: number; count: number };
}

export type IneligibilityReason =
  | 'training.not_accepted'
  | 'training.not_assigned'
  | 'training.not_ended'
  | 'training.not_completed'
  | 'evaluation.missing'
  | 'evaluation.not_submitted'
  | 'grade.not_eligible';

export interface Eligibility {
  eligible: boolean;
  /** Every reason that applies, in a fixed order; empty when eligible. */
  reasons: IneligibilityReason[];
  /** The verbal grade of the submitted evaluation (never the mean, AD-68 G8); null when comment-only or not submitted. */
  grade: VerbalGrade | null;
  /** A submitted evaluation without any frozen score (no active criterion at submission): eligible without a grade. */
  commentOnly: boolean;
}

export function certificateEligibility(facts: EligibilityFacts): Eligibility {
  const reasons: IneligibilityReason[] = [];
  if (facts.applicationStatus !== 'Accepted') reasons.push('training.not_accepted');

  const ending = facts.finalAssignmentStatus;
  if (ending === null) reasons.push('training.not_assigned');
  else if (ending === 'Active') reasons.push('training.not_ended');
  // Withdrawn, Transferred or any other status: not a completed training (C1).
  else if (!(CERTIFICATE_ENDINGS as readonly string[]).includes(ending)) reasons.push('training.not_completed');

  const submitted = facts.evaluationStatus === 'Submitted';
  if (facts.evaluationStatus === null) reasons.push('evaluation.missing');
  else if (!submitted) reasons.push('evaluation.not_submitted');

  // The grade exactly as R27 derives it from the frozen scores (unrounded, AD-66, AD-68 G3/G8).
  const grade = submitted ? verbalGrade(facts.frozenScores.sum, facts.frozenScores.count) : null;
  const commentOnly = submitted && facts.frozenScores.count === 0;
  if (submitted && !commentOnly && !CERTIFICATE_GRADES.includes(grade!)) reasons.push('grade.not_eligible');

  return { eligible: reasons.length === 0, reasons, grade, commentOnly };
}

/** The certificate's mandatory items (C6, C7), as stored; null or blank when not available. */
export interface CertificateFacts {
  traineeName: string | null;
  university: string | null;
  field: string | null;
  /** Actual start: the training's earliest assignment start date (yyyy-mm-dd). */
  startDate: string | null;
  /** Actual end: the final assignment's end date, replaced by the actual end date when HR ended it (AD-63 L3). */
  endDate: string | null;
  /** The agreed hours of the trainee's application (C6). */
  agreedHours: number | null;
  /** The final mentor's name (C7: mandatory on the certificate). */
  finalMentorName: string | null;
  mentorComment: string | null;
}

export type CertificateItem =
  | 'traineeName'
  | 'university'
  | 'field'
  | 'startDate'
  | 'endDate'
  | 'agreedHours'
  | 'finalMentorName'
  | 'grade'
  | 'mentorComment';

export interface Readiness {
  ready: boolean;
  /** The mandatory items that are missing, in a fixed order; empty when ready. */
  missing: CertificateItem[];
}

/**
 * Whether every mandatory certificate item is available. The verbal grade is required except for a comment-only
 * evaluation (C3); the mentor's comment is always required. Values are only checked, never changed or filled in.
 */
export function certificateReadiness(facts: CertificateFacts, eligibility: Eligibility): Readiness {
  const missing: CertificateItem[] = [];
  const text = (key: CertificateItem, value: string | null) => {
    if (isNullOrWhiteSpace(value)) missing.push(key);
  };
  text('traineeName', facts.traineeName);
  text('university', facts.university);
  text('field', facts.field);
  text('startDate', facts.startDate);
  text('endDate', facts.endDate);
  if (facts.agreedHours === null || !Number.isInteger(facts.agreedHours) || facts.agreedHours <= 0) {
    missing.push('agreedHours');
  }
  text('finalMentorName', facts.finalMentorName);
  if (eligibility.grade === null && !eligibility.commentOnly) missing.push('grade');
  text('mentorComment', facts.mentorComment);
  return { ready: missing.length === 0, missing };
}
