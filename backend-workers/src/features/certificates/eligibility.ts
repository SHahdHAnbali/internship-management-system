import type { Queryable } from '../../db';
import {
  certificateEligibility,
  certificateReadiness,
  type CertificateFacts,
  type Eligibility,
  type Readiness,
} from '../../domain/certificateEligibility';

/**
 * Certificates Phase 2A: whether a training (one training application) qualifies for a certificate, and whether its
 * certificate data are complete. Backend-only and read-only: no route, no certificate is issued, nothing is written,
 * and the evaluation's mean is never read or returned. The training's final assignment is the R27 one (AD-65: the
 * latest assignment nothing was transferred out of, as in features/evaluation/access.ts). The values are the stored
 * ones, never derived or filled in: the trainee's name and university from their profile, the field, the agreed hours
 * of the application, the earliest assignment start, the final assignment's end date and mentor, and the submitted
 * evaluation's comment and frozen scores.
 */
export interface CertificateAssessment {
  applicationId: string;
  /** The training's final evaluation (any status), or null when none was started. */
  evaluationId: string | null;
  eligibility: Eligibility;
  readiness: Readiness;
}

interface Row {
  application_status: string;
  final_assignment_id: string | null;
  transfers: number;
  trainee_name: string | null;
  university: string | null;
  field_name: string | null;
  agreed_hours: number | null;
  start_date: string | null;
  end_date: string | null;
  final_assignment_status: string | null;
  final_mentor_name: string | null;
  evaluation_id: string | null;
  evaluation_status: 'Draft' | 'Submitted' | null;
  mentor_comment: string | null;
  score_sum: number;
  score_count: number;
}

/** The assessment of one training, or null when the application does not exist. */
export async function assessCertificate(q: Queryable, applicationId: string): Promise<CertificateAssessment | null> {
  const sources = await readCertificateSources(q, applicationId);
  return sources && { applicationId, ...sources.assessment };
}

/**
 * Certificates Phase 2F: the assessment together with the stored values it was made from, for the certificate snapshot
 * of the issuance (read in the caller's transaction). Values are as stored; nothing is filled in.
 */
export interface CertificateSources {
  assessment: Omit<CertificateAssessment, 'applicationId'>;
  facts: CertificateFacts;
  /** The training's final assignment (AD-65), or null when it was never assigned. */
  finalAssignmentId: string | null;
  /** Mentor transfers recorded for the training (AD-65). */
  transfers: number;
}

export async function readCertificateSources(q: Queryable, applicationId: string): Promise<CertificateSources | null> {
  const { rows } = await q.query<Row>(
    `SELECT a.status AS application_status, t.full_name AS trainee_name, t.university, f.name AS field_name,
            a.hours AS agreed_hours,
            (SELECT min(p.start_date) FROM assignments p WHERE p.application_id = a.id)::text AS start_date,
            s.end_date::text AS end_date, s.status AS final_assignment_status, m.full_name AS final_mentor_name,
            s.id AS final_assignment_id,
            (SELECT count(*)::int FROM assignment_transfers x JOIN assignments p ON p.id = x.from_assignment_id
              WHERE p.application_id = a.id) AS transfers,
            ev.id AS evaluation_id, ev.status AS evaluation_status,
            CASE WHEN ev.status = 'Submitted' THEN ev.comment END AS mentor_comment,
            coalesce(sc.total, 0) AS score_sum, coalesce(sc.scored, 0) AS score_count
       FROM training_applications a
       JOIN trainees t ON t.id = a.trainee_id
       LEFT JOIN fields f ON f.id = a.field_id
       LEFT JOIN LATERAL (
              SELECT s.id, s.employee_id, s.status, s.end_date FROM assignments s
               WHERE s.application_id = a.id
                 AND NOT EXISTS (SELECT 1 FROM assignment_transfers x WHERE x.from_assignment_id = s.id)
               ORDER BY s.created_at DESC, s.id DESC LIMIT 1) s ON true
       LEFT JOIN employees m ON m.id = s.employee_id
       LEFT JOIN evaluations ev ON ev.application_id = a.id
       LEFT JOIN LATERAL (
              SELECT sum(x.score)::int AS total, count(*)::int AS scored FROM evaluation_scores x
               WHERE x.evaluation_id = ev.id AND x.frozen_sort_order IS NOT NULL AND ev.status = 'Submitted') sc ON true
      WHERE a.id = $1`,
    [applicationId],
  );
  const row = rows[0];
  if (!row) return null;

  const eligibility = certificateEligibility({
    applicationStatus: row.application_status,
    finalAssignmentStatus: row.final_assignment_status,
    evaluationStatus: row.evaluation_status,
    frozenScores: { sum: row.score_sum, count: row.score_count },
  });
  const facts: CertificateFacts = {
    traineeName: row.trainee_name,
    university: row.university,
    field: row.field_name,
    startDate: row.start_date,
    endDate: row.end_date,
    agreedHours: row.agreed_hours,
    finalMentorName: row.final_mentor_name,
    mentorComment: row.mentor_comment,
  };
  return {
    assessment: { evaluationId: row.evaluation_id, eligibility, readiness: certificateReadiness(facts, eligibility) },
    facts,
    finalAssignmentId: row.final_assignment_id,
    transfers: row.transfers,
  };
}
