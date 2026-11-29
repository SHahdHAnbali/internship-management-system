import type { Queryable } from '../../db';
import { uuidV7 } from '../../domain/uuid';
import { assessCertificate } from './eligibility';

/**
 * Certificates Phase 2B: automatic preparation (AD-75 C1–C4). Called inside the transaction of every workflow that can
 * make a training eligible (the final evaluation's submission, and an authorized correction before issuance, C42), so
 * the certificate record and the change that caused it commit together, or neither does.
 *
 * - **Eligible:** the training's certificate record is created in `Preparing` (once: the unique application index and
 *   `ON CONFLICT` make repeated and concurrent calls converge on one record), or its eligibility and missing items are
 *   brought up to date. A certificate is never issued here: the PDF phase takes records that are eligible with nothing
 *   missing (see `readyForGeneration`).
 * - **Not eligible:** no record is created; an existing record (eligible earlier, for example before a correction) is
 *   kept and marked not eligible. What should happen to it is not decided (no deletion: records are never deleted).
 *
 * Only identifiers are stored (no names, grade or comment) and nothing is logged. A call that changes nothing writes
 * nothing (no audit entry for a repeated event).
 */
export type PreparationOutcome = 'created' | 'updated' | 'unchanged' | 'none';

export async function prepareCertificate(tx: Queryable, applicationId: string, now: Date): Promise<PreparationOutcome> {
  const assessment = await assessCertificate(tx, applicationId);
  if (!assessment) return 'none';
  const missing = assessment.readiness.missing;

  if (assessment.eligibility.eligible) {
    // `xmax = 0` tells a newly inserted row from an updated one.
    const { rows } = await tx.query<{ inserted: boolean }>(
      `INSERT INTO certificates (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)
       VALUES ($1, $2, $3, 'Preparing', true, $4::text[], $5, $5)
       ON CONFLICT (application_id) DO UPDATE
          SET eligible = true, missing_items = EXCLUDED.missing_items, updated_at = EXCLUDED.updated_at
        WHERE certificates.eligible IS DISTINCT FROM true OR certificates.missing_items <> EXCLUDED.missing_items
       RETURNING (xmax = 0) AS inserted`,
      [uuidV7(now), applicationId, assessment.evaluationId, missing, now],
    );
    if (rows.length === 0) return 'unchanged';
    return rows[0]!.inserted ? 'created' : 'updated';
  }

  const { rowCount } = await tx.query(
    `UPDATE certificates SET eligible = false, missing_items = $2::text[], updated_at = $3
      WHERE application_id = $1 AND (eligible OR missing_items <> $2::text[])`,
    [applicationId, missing, now],
  );
  return rowCount ? 'updated' : 'none';
}

/**
 * The handoff to the future PDF phase: the certificate records (ids only) that are still `Preparing`, eligible and have
 * no missing item, oldest first. Their content is read from its sources when the PDF is generated; nothing here is
 * returned to a user.
 */
export async function readyForGeneration(q: Queryable, limit = 50): Promise<{ id: string; applicationId: string }[]> {
  const { rows } = await q.query<{ id: string; application_id: string }>(
    `SELECT id, application_id FROM certificates
      WHERE status = 'Preparing' AND eligible AND cardinality(missing_items) = 0
      ORDER BY created_at, id LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({ id: r.id, applicationId: r.application_id }));
}
