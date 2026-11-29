import type { Queryable } from '../../db';
import { uuidV7 } from '../../domain/uuid';
import { assessCertificate } from './eligibility';

/**
 * Certificates Phase 2B/2C: automatic preparation and refresh (AD-75 C1–C4, C42). Every function reads eligibility and
 * readiness from the source records (assessCertificate) at the moment it runs and stores only the result's metadata on
 * the certificate record: `eligible` and the missing item identifiers. Source records are never written.
 *
 * - `prepareCertificate` (called inside the transaction of the final evaluation's submission and of an authorized
 *   correction before issuance): an eligible training's record is created in `Preparing` (once: the unique application
 *   index and `ON CONFLICT` make repeated and concurrent calls converge on one record), or brought up to date.
 * - `refreshCertificate`: brings an existing record up to date; never creates one.
 * - `revalidatePreparing`: the handoff to the future PDF phase; refreshes a batch of `Preparing` records from their
 *   sources and returns only those ready now, so a stale `missing_items` or `eligible` is never trusted.
 *
 * Only records still `Preparing` are ever written here: a later state (issued, Phase PDF) is never touched. A training
 * that is not eligible gets no record; an existing one is kept and marked not eligible (what then happens to it is not
 * decided; records are never deleted). Only identifiers are stored (no names, grade or comment) and nothing is logged.
 * A call that changes nothing writes nothing (no audit entry).
 */
export type PreparationOutcome = 'created' | 'updated' | 'unchanged' | 'none';

export function prepareCertificate(tx: Queryable, applicationId: string, now: Date): Promise<PreparationOutcome> {
  return record(tx, applicationId, now, true);
}

export function refreshCertificate(tx: Queryable, applicationId: string, now: Date): Promise<PreparationOutcome> {
  return record(tx, applicationId, now, false);
}

async function record(tx: Queryable, applicationId: string, now: Date, create: boolean): Promise<PreparationOutcome> {
  const assessment = await assessCertificate(tx, applicationId);
  if (!assessment) return 'none';
  const { eligible } = assessment.eligibility;
  const missing = assessment.readiness.missing;

  if (eligible && create) {
    // No conflict target: a concurrent creation may collide on either unique index (training or evaluation, one to
    // one); every such collision means the record exists, and the update below brings it up to date.
    const { rowCount: inserted } = await tx.query(
      `INSERT INTO certificates (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)
       VALUES ($1, $2, $3, 'Preparing', true, $4::text[], $5, $5)
       ON CONFLICT DO NOTHING`,
      [uuidV7(now), applicationId, assessment.evaluationId, missing, now],
    );
    if (inserted) return 'created';
  }

  const { rowCount } = await tx.query(
    `UPDATE certificates SET eligible = $2, missing_items = $3::text[], updated_at = $4
      WHERE application_id = $1 AND status = 'Preparing' AND (eligible <> $2 OR missing_items <> $3::text[])`,
    [applicationId, eligible, missing, now],
  );
  if (rowCount) return 'updated';
  const { rowCount: exists } = await tx.query('SELECT 1 FROM certificates WHERE application_id = $1', [applicationId]);
  return exists ? 'unchanged' : 'none';
}

export interface Revalidation {
  /** `Preparing` records checked against their sources. */
  checked: number;
  /** Records whose eligibility or missing items changed (written). */
  updated: number;
  /** Records eligible with nothing missing after the check, oldest first (ids only). */
  ready: { id: string; applicationId: string }[];
}

/**
 * The handoff to the future PDF phase. Must run inside the caller's transaction: it locks up to `limit` `Preparing`
 * records (oldest first; `SKIP LOCKED`, so concurrent runs never take the same record), refreshes each from its sources
 * and returns those ready now. The PDF phase is to generate only these, and re-check again (in the same way) in the
 * transaction that records the issuance (docs/certificate-lifecycle.md). Nothing here is returned to a user.
 */
export async function revalidatePreparing(tx: Queryable, now: Date, limit = 25): Promise<Revalidation> {
  const { rows } = await tx.query<{ id: string; application_id: string }>(
    `SELECT id, application_id FROM certificates WHERE status = 'Preparing'
      ORDER BY created_at, id LIMIT $1 FOR UPDATE SKIP LOCKED`,
    [limit],
  );
  const result: Revalidation = { checked: rows.length, updated: 0, ready: [] };
  for (const row of rows) {
    if ((await refreshCertificate(tx, row.application_id, now)) === 'updated') result.updated++;
  }
  if (rows.length > 0) {
    const { rows: ready } = await tx.query<{ id: string; application_id: string }>(
      `SELECT id, application_id FROM certificates
        WHERE id = ANY($1::uuid[]) AND status = 'Preparing' AND eligible AND cardinality(missing_items) = 0
        ORDER BY created_at, id`,
      [rows.map((r) => r.id)],
    );
    result.ready = ready.map((r) => ({ id: r.id, applicationId: r.application_id }));
  }
  return result;
}
