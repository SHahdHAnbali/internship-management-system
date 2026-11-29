import type { AuditActor, Queryable } from '../../db';
import type { IneligibilityReason } from '../../domain/certificateEligibility';
import { assessCertificate } from './eligibility';
import { prepareCertificate } from './preparation';

/**
 * Certificates Phase 2C: the historical backfill. Trainings whose final evaluation was submitted before automatic
 * preparation existed (Phase 2B) have no certificate record. This finds them, judges each with the Phase 2A rules and,
 * only when asked (`apply`), prepares the eligible ones with the Phase 2B logic, one System-audited transaction per
 * training. It never changes an evaluation or a training record, never issues a certificate, generates a PDF or sends
 * an e-mail, and reports counts only (no names, ids, grades or comments).
 *
 * The default is a dry run inside a `READ ONLY` transaction: PostgreSQL refuses any write. There is no route, Cron entry
 * or script that runs it: a run on a real database needs a separate, explicit owner authorization and entry point.
 * Repeated and concurrent runs are safe: an existing record is never touched here (refreshing is `refreshCertificate`'s
 * job) and creation converges on one record per training (unique index, `ON CONFLICT`).
 */
export interface BackfillDatabase extends Queryable {
  transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T>;
}

export interface BackfillReport {
  dryRun: boolean;
  /** Accepted trainings with a submitted final evaluation (the only ones that can be eligible). */
  candidates: number;
  /** Candidates that already have a certificate record (left as they are). */
  alreadyPrepared: number;
  /** Candidates without a record that are eligible now: prepared when applied. */
  eligible: number;
  /** Of `eligible`, those whose certificate data are incomplete (prepared `Preparing` with their missing items). */
  eligibleWithMissingData: number;
  /** Candidates without a record that are not eligible, by reason (a training can count under several reasons). */
  ineligible: number;
  ineligibleReasons: Partial<Record<IneligibilityReason, number>>;
  /** Records created by this run (0 for a dry run, or when another run created them first). */
  created: number;
}

const SYSTEM: AuditActor = { type: 'System', id: null };

export async function backfillCertificates(
  db: BackfillDatabase,
  options: { now: Date; apply?: boolean },
): Promise<BackfillReport> {
  const apply = options.apply === true;
  const report: BackfillReport = {
    dryRun: !apply,
    candidates: 0,
    alreadyPrepared: 0,
    eligible: 0,
    eligibleWithMissingData: 0,
    ineligible: 0,
    ineligibleReasons: {},
    created: 0,
  };

  // The assessment, read-only by construction (also in apply mode: the writes happen afterwards, one per training).
  const toPrepare: string[] = [];
  await db.query('BEGIN READ ONLY');
  try {
    const { rows } = await db.query<{ application_id: string; prepared: boolean }>(
      `SELECT a.id AS application_id, (c.id IS NOT NULL) AS prepared
         FROM training_applications a
         JOIN evaluations e ON e.application_id = a.id AND e.status = 'Submitted'
         LEFT JOIN certificates c ON c.application_id = a.id
        WHERE a.status = 'Accepted'
        ORDER BY a.id`,
    );
    report.candidates = rows.length;
    for (const row of rows) {
      if (row.prepared) {
        report.alreadyPrepared++;
        continue;
      }
      const assessment = await assessCertificate(db, row.application_id);
      if (!assessment) continue;
      if (assessment.eligibility.eligible) {
        report.eligible++;
        if (!assessment.readiness.ready) report.eligibleWithMissingData++;
        toPrepare.push(row.application_id);
      } else {
        report.ineligible++;
        for (const reason of assessment.eligibility.reasons) {
          report.ineligibleReasons[reason] = (report.ineligibleReasons[reason] ?? 0) + 1;
        }
      }
    }
  } finally {
    await db.query('ROLLBACK');
  }

  if (!apply) return report;
  for (const applicationId of toPrepare) {
    // Judged again inside its own transaction, from the sources as they are then (never from the dry-run's result).
    const outcome = await db.transaction(SYSTEM, (tx) => prepareCertificate(tx, applicationId, options.now));
    if (outcome === 'created') report.created++;
  }
  return report;
}
