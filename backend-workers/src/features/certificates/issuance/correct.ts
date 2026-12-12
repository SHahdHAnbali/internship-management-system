import type { Queryable } from '../../../db';
import { uuidV7 } from '../../../domain/uuid';
import type { CertificateSettings } from '../../../domain/certificateTemplate';
import { CURRENT_RESPONSIBLE_HR_ID } from '../../training/responsibleHr';
import { CertificatePdfError } from '../pdf/errors';
import { generateCertificatePdf, type RenderedSource } from '../pdf/generate';
import { newCertificatePdfKey, verifyStoredPdf, type StoredPdf } from '../pdf/storage';
import {
  BEFORE_UPLOAD,
  CANDIDATES,
  reserveRenderingSlot,
  resolveAttempt,
  SYSTEM,
  tell,
  type AttemptReason,
  type IssuanceDependencies,
} from './issue';
import {
  buildIssuanceSnapshot,
  withSignatureImage,
  type IssuanceSnapshot,
  type SnapshotBlock,
  type StoredDesign,
} from './snapshot';

/**
 * Certificates Phase 2H (AD-75 C18, C19, C32–C36, C41, C55): completing a correction requested by the current
 * responsible HR of an Invalid certificate. **Implemented, not activated**: nothing in the deployed application imports
 * this module, and it refuses to run until the owner decisions in `CORRECTION_OPEN_DECISIONS` are made.
 *
 * The correction is a new PDF of the same certificate (same id and verification code, so the same QR code), rendered
 * from the authoritative records as they are now (the R27 grade and comment included: never a value typed in, and no
 * source record is written), with the certificate's own stored design and language (never the current template).
 * Then, as `ims_issuer`, `ims_reactivate_certificate_with_pdf` makes it the current PDF and the certificate Valid
 * again; the earlier PDF stays stored (C36). The same rendering slot, steps and failure handling as the issuance
 * (issue.ts): no transaction across Browser Run or R2, a Pending attempt as the claim, verification after the upload and
 * again before the transition, stale snapshots refused, every failure recorded on the attempt, nothing deleted.
 */
export const CORRECTION_OPEN_DECISIONS = [
  /** AD-75 C8, Deferred 1: the responsible HR's signature on the PDF. */
  'hrSignature',
  /** AD-75 C20: the reactivation e-mail (copy approved 2026-11-30; delivery not authorized). */
  'reactivationEmail',
] as const;
export type CorrectionOpenDecision = (typeof CORRECTION_OPEN_DECISIONS)[number];

export interface CorrectionDependencies extends Omit<IssuanceDependencies, 'activation'> {
  activation: { ownerDecisions: readonly CorrectionOpenDecision[] } | null;
}

export type CorrectionResult =
  | { outcome: 'disabled'; undecided: CorrectionOpenDecision[] }
  | { outcome: 'throttled'; retryAfterSeconds: number }
  | { outcome: 'idle'; blocked: Partial<Record<SnapshotBlock, number>> }
  | { outcome: 'reactivated'; certificateId: string }
  | {
      outcome: 'not_reactivated';
      certificateId: string;
      reason: AttemptReason;
      retryable: boolean;
      retryAfterSeconds: number | null;
    };

interface Claim {
  certificateId: string;
  applicationId: string;
  verificationCode: string;
  design: StoredDesign;
  attemptId: string;
  key: string;
  snapshot: IssuanceSnapshot;
}

interface Row {
  id: string;
  application_id: string;
  verification_code: string;
  template_settings: CertificateSettings;
  template_logo_sha256: string | null;
  language: 'ar' | 'en';
  signatory_hr_id: string;
  signature_id: string;
}

/**
 * Invalid certificates whose latest event is a correction request made by the training's current responsible HR (who
 * still holds the HR role). A request from an HR who is no longer responsible is never completed (C41, C55): the
 * current responsible HR decides again.
 */
const PENDING_CORRECTIONS = `
  SELECT c.id, c.application_id, c.verification_code, c.template_settings, c.template_logo_sha256, c.language,
         c.signatory_hr_id, c.signature_id
    FROM certificates c
    JOIN training_applications a ON a.id = c.application_id
    JOIN LATERAL (SELECT e.kind, e.hr_id, e.occurred_at FROM certificate_lifecycle_events e WHERE e.certificate_id = c.id
                   ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) le ON le.kind = 'CorrectionRequested'
    JOIN employees hr ON hr.id = ${CURRENT_RESPONSIBLE_HR_ID} AND hr.role = 'HR' AND hr.id = le.hr_id
   WHERE c.status = 'Invalid' AND a.status = 'Accepted'`;

const designOf = (row: Row): StoredDesign => ({
  settings: row.template_settings,
  language: row.language,
  templateLogoSha256: row.template_logo_sha256,
  // C8: the historical signatory and version, never the current responsible HR's signature.
  signatoryHrId: row.signatory_hr_id,
  signatureId: row.signature_id,
});

export async function correctNextCertificate(deps: CorrectionDependencies): Promise<CorrectionResult> {
  const undecided = CORRECTION_OPEN_DECISIONS.filter((d) => !deps.activation?.ownerDecisions.includes(d));
  if (undecided.length > 0) return { outcome: 'disabled', undecided };

  const claimed = await deps.db.transaction(SYSTEM, (tx) => claim(tx, deps.now()));
  if ('kind' in claimed) {
    return claimed.kind === 'throttled'
      ? { outcome: 'throttled', retryAfterSeconds: claimed.retryAfterSeconds }
      : { outcome: 'idle', blocked: claimed.blocked };
  }

  /**
   * `nothingWritten`: the failure happened before rendering (the signature version could not be read), so no object
   * exists: `Failed`, as for the other before-upload failures, whatever the reason code (C8 / D1 review).
   */
  const notReactivated = async (
    reason: AttemptReason,
    retryable: boolean,
    retryAfterSeconds: number | null,
    pdf: StoredPdf | null,
    nothingWritten = false,
  ): Promise<CorrectionResult> => {
    const status = nothingWritten || BEFORE_UPLOAD.has(reason) ? 'Failed' : 'Unreferenced';
    try {
      await deps.db.transaction(SYSTEM, (tx) => resolveAttempt(tx, claimed.attemptId, status, reason, pdf, deps.now()));
    } catch {
      // Left Pending: the next claim after the lease records it as Unreferenced (lease.expired).
    }
    return { outcome: 'not_reactivated', certificateId: claimed.certificateId, reason, retryable, retryAfterSeconds };
  };

  // C8 / D1: the historical signature version's bytes, through the issuance role only.
  let signed: Awaited<ReturnType<typeof withSignatureImage>>;
  try {
    signed = await withSignatureImage(deps.issuerDb, claimed.certificateId, claimed.snapshot);
  } catch {
    return notReactivated('issuance.failed', true, null, null, true); // nothing rendered or stored: Failed
  }
  if (!signed) return notReactivated('source.stale', true, null, null, true); // nothing rendered or stored: Failed
  let source: RenderedSource | null = null;
  const generated = await generateCertificatePdf(deps, signed, {
    key: claimed.key,
    rendered: (s) => (source = s),
  });
  if (!generated.ok) {
    const { code, retryable, retryAfterSeconds } = generated.error;
    return notReactivated(code, retryable, retryAfterSeconds, null);
  }
  const pdf = generated.pdf;
  try {
    await verifyStoredPdf(deps.bucket, pdf);
  } catch (error) {
    const code = error instanceof CertificatePdfError ? error.code : 'storage.failed';
    return notReactivated(code, code === 'storage.failed', null, pdf);
  }

  let done: { ok: true } | { ok: false; reason: AttemptReason; retryable: boolean };
  try {
    done = await deps.issuerDb.transaction(SYSTEM, (tx) => complete(tx, claimed, pdf, deps.now()));
  } catch {
    return notReactivated('issuance.failed', true, null, pdf);
  }
  if (done.ok) {
    if (source)
      tell(deps.issued, { ...(source as RenderedSource), certificateId: claimed.certificateId, pdfSha256: pdf.sha256 });
    return { outcome: 'reactivated', certificateId: claimed.certificateId };
  }
  return {
    outcome: 'not_reactivated',
    certificateId: claimed.certificateId,
    reason: done.reason,
    retryable: done.retryable,
    retryAfterSeconds: null,
  };
}

async function claim(
  tx: Queryable,
  now: Date,
): Promise<
  | Claim
  | { kind: 'throttled'; retryAfterSeconds: number }
  | { kind: 'idle'; blocked: Partial<Record<SnapshotBlock, number>> }
> {
  const slot = await reserveRenderingSlot(tx, now);
  if (slot) return slot;
  // Phase 5.3-G7 / WP3 (fair correction selection, F-08): the correction never attempted in its current cycle first,
  // then the least recently attempted in it, then the existing order (updated_at, id). The current cycle starts at the
  // latest CorrectionRequested event (`le`): the attempt guard allows a correction attempt only while that event is the
  // latest, so the original issuance's attempt and those of an earlier correction cycle are older and never count.
  // Nothing is excluded: a correction that keeps failing only waits behind the others (no backoff, no ceiling).
  const { rows } = await tx.query<Row>(
    `${PENDING_CORRECTIONS}
     ORDER BY (SELECT max(t.created_at) FROM certificate_pdf_attempts t
                WHERE t.certificate_id = c.id AND t.created_at >= le.occurred_at) ASC NULLS FIRST,
              c.updated_at, c.id
     LIMIT $1 FOR UPDATE OF c SKIP LOCKED`,
    [CANDIDATES],
  );
  const blocked: Partial<Record<SnapshotBlock, number>> = {};
  for (const row of rows) {
    const ref = { id: row.id, applicationId: row.application_id, verificationCode: row.verification_code };
    const design = designOf(row);
    const snapshot = await buildIssuanceSnapshot(tx, ref, design);
    if (!snapshot.ok) {
      blocked[snapshot.block] = (blocked[snapshot.block] ?? 0) + 1;
      continue;
    }
    const attemptId = uuidV7(now);
    const key = newCertificatePdfKey(row.id, now);
    await tx.query(
      `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
       VALUES ($1, $2, $3, 'Pending', $4)`,
      [attemptId, row.id, key, now],
    );
    return {
      certificateId: row.id,
      applicationId: row.application_id,
      verificationCode: row.verification_code,
      design,
      attemptId,
      key,
      snapshot: snapshot.value,
    };
  }
  return { kind: 'idle', blocked };
}

async function complete(
  tx: Queryable,
  claimed: Claim,
  pdf: StoredPdf,
  now: Date,
): Promise<{ ok: true } | { ok: false; reason: AttemptReason; retryable: boolean }> {
  const refuse = async (reason: AttemptReason, retryable: boolean) => {
    await resolveAttempt(tx, claimed.attemptId, 'Unreferenced', reason, pdf, now);
    return { ok: false as const, reason, retryable };
  };
  const { rows } = await tx.query<Row & { status: string }>(
    `SELECT c.id, c.application_id, c.verification_code, c.template_settings, c.template_logo_sha256, c.language,
            c.signatory_hr_id, c.signature_id, c.status
       FROM certificates c WHERE c.id = $1 FOR UPDATE`,
    [claimed.certificateId],
  );
  const record = rows[0];
  if (!record) return refuse('issuance.refused', false);
  const { rows: claim } = await tx.query<{ status: string; storage_key: string }>(
    'SELECT status, storage_key FROM certificate_pdf_attempts WHERE id = $1',
    [claimed.attemptId],
  );
  if (claim[0]?.status !== 'Pending' || claim[0].storage_key !== pdf.key) return refuse('issuance.refused', false);
  if (record.status === 'Invalid') {
    // The authoritative records and the stored design again, in this transaction: the very same content.
    const again = await buildIssuanceSnapshot(
      tx,
      { id: record.id, applicationId: record.application_id, verificationCode: record.verification_code },
      designOf(record),
    );
    if (!again.ok) return refuse(again.block === 'source.not_ready' ? 'source.not_ready' : 'source.blocked', false);
    if (again.value.fingerprint !== claimed.snapshot.fingerprint) return refuse('source.stale', true);
  }
  const { rows: result } = await tx.query<{ outcome: string }>(
    'SELECT ims_reactivate_certificate_with_pdf($1, $2, $3, $4, $5) AS outcome',
    [claimed.certificateId, claimed.attemptId, pdf.sha256, pdf.size, now],
  );
  switch (result[0]!.outcome) {
    case 'reactivated':
    case 'already_reactivated':
      return { ok: true };
    case 'not_responsible':
      // The HR who asked is no longer the training's current responsible HR (C41, C55): nothing is reactivated.
      return refuse('issuance.refused', false);
    default:
      return refuse('issuance.refused', false);
  }
}
