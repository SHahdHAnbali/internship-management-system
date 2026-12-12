import type { AuditActor, Queryable } from '../../../db';
import { uuidV7 } from '../../../domain/uuid';
import { CURRENT_RESPONSIBLE_HR_ID } from '../../training/responsibleHr';
import { refreshCertificate } from '../preparation';
import { CertificatePdfError, type CertificatePdfErrorCode } from '../pdf/errors';
import { generateCertificatePdf, type PdfGenerationDependencies, type RenderedSource } from '../pdf/generate';
import { newCertificatePdfKey, verifyStoredPdf, type StoredPdf } from '../pdf/storage';
import { buildIssuanceSnapshot, withSignatureImage, type IssuanceSnapshot, type SnapshotBlock } from './snapshot';
import { newVerificationCode } from './verification';

/**
 * Certificates Phase 2F: the automatic issuance of one certificate, Preparing → PDF generated → PDF stored privately →
 * final verification → Valid (AD-75 C4, C10, C13–C15, C23, C27). **Implemented, not activated:** nothing in the
 * deployed application imports this module (no route, no Cron entry, no Browser Run binding), and it refuses to run
 * until the owner decisions in `ISSUANCE_OPEN_DECISIONS` are made and passed in by its future caller.
 *
 * One certificate per call (one Browser Run request: the Workers Free CPU budget and the Quick Action limit), in three
 * steps, with no database transaction open across Browser Run or R2:
 * 1. **Claim** (short transaction, System actor, one at a time through an advisory lock): resolves claims older than the
 *    lease; refuses while another PDF is being rendered or the last one finished less than 10 s ago (the Quick Action
 *    limit is counted from the end of the previous request); re-validates a window of 25 Preparing records from their
 *    sources (`claimWindow`: apparently issuable first, then the least recently attempted; row locks, SKIP LOCKED); for
 *    the first one whose snapshot is not blocked, assigns its
 *    verification code if it has none and records a Pending attempt with the R2 key reserved for its PDF. That Pending
 *    attempt is the claim (at most one per certificate, unique index): a second run never renders the same record.
 * 2. **Generate and store** (no transaction): render through Browser Run, check the PDF, store it privately under the
 *    reserved key (never overwriting), verify it, and verify it again just before issuing (the database cannot see R2).
 * 3. **Issue** (short transaction, System actor, **as the issuance role `ims_issuer`**, Phase 2F.1): lock the record,
 *    check the attempt is still this claim for the verified key, re-check the record from the sources, rebuild the
 *    snapshot and compare its fingerprint with the rendered one (a changed source record or template means a stale PDF:
 *    not issued), then `ims_issue_certificate`, the only way to Valid, which re-checks the record and the attempt
 *    itself and refuses any session that is not `ims_issuer`. The general role `ims_app` (steps 1–2 and the recording
 *    of failures) cannot issue.
 * Every failure resolves the attempt with a reason: `Failed` when no object was written, `Unreferenced` when an object
 * exists or may exist under its key. An Unreferenced object is never deleted or published here (an owner decision). If
 * even that cannot be recorded, the attempt stays Pending and the next claim after the lease resolves it
 * (`lease.expired`). Nothing is logged and no e-mail is sent; results carry ids and codes only, never content.
 */
export const ISSUANCE_OPEN_DECISIONS = [
  /** AD-75 C8, Deferred 1: the responsible HR's signature (collection, storage, rendering). */
  'hrSignature',
  /** AD-75 C9, Deferred 3: the certificate-ready e-mail (copy approved 2026-11-30; delivery not authorized). */
  'certificateReadyEmail',
] as const;
export type IssuanceOpenDecision = (typeof ISSUANCE_OPEN_DECISIONS)[number];

export interface IssuanceActivation {
  /** The open decisions the owner has made, as recorded by the caller that activates the issuance. */
  ownerDecisions: readonly IssuanceOpenDecision[];
}

export interface IssuanceDatabase {
  transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T>;
}

export interface IssuanceDependencies extends PdfGenerationDependencies {
  /** The general Worker role (`ims_app`): the claim and the recording of failures. It cannot issue. */
  db: IssuanceDatabase;
  /**
   * The certificate issuance role (`ims_issuer`, Phase 2F.1): step 3 only. The only role with EXECUTE on
   * ims_issue_certificate; its credential belongs to the issuance entry point alone (scripts/ims-issuer-grants.sql).
   */
  issuerDb: IssuanceDatabase;
  /** Null (the default of every deployed configuration): the issuance is disabled. */
  activation: IssuanceActivation | null;
  /**
   * Told about a PDF once it is issued (or reactivated): what its LinkedIn preview image is made from, after the run
   * (operations.ts). Called only after the issuing transaction succeeded; never affects the outcome.
   */
  issued?: (artifact: IssuedArtifact) => void;
}

/** An issued PDF and the HTML it was rendered from (for the preview image only). */
export interface IssuedArtifact extends RenderedSource {
  certificateId: string;
  pdfSha256: string;
}

export type AttemptReason =
  | CertificatePdfErrorCode
  | 'source.blocked'
  | 'source.stale'
  | 'source.not_ready'
  | 'certificate.already_issued'
  | 'issuance.refused'
  | 'issuance.failed';

export type IssuanceResult =
  | { outcome: 'disabled'; undecided: IssuanceOpenDecision[] }
  | { outcome: 'throttled'; retryAfterSeconds: number }
  | { outcome: 'idle'; blocked: Partial<Record<SnapshotBlock, number>> }
  | { outcome: 'issued'; certificateId: string; blocked: Partial<Record<SnapshotBlock, number>> }
  | {
      outcome: 'not_issued';
      certificateId: string;
      reason: AttemptReason;
      retryable: boolean;
      retryAfterSeconds: number | null;
      blocked: Partial<Record<SnapshotBlock, number>>;
    };

/** A claim older than this is abandoned (the run stopped): its attempt becomes Unreferenced `lease.expired`. */
export const ISSUANCE_LEASE_MS = 15 * 60_000;
/** Browser Run Quick Actions on Workers Free: one request per 10 s, counted from the end of the previous one. */
export const BROWSER_RUN_SPACING_MS = 10_000;
/** Ready records examined per claim (oldest first), so a blocked record never stops the others. */
export const CANDIDATES = 25;
export const SYSTEM: AuditActor = { type: 'System', id: null };

/** Failures before the upload: no object was written. */
export const BEFORE_UPLOAD: ReadonlySet<string> = new Set([
  'snapshot.invalid',
  'assets.font_unavailable',
  'assets.image_unavailable',
  'browser.unavailable',
  'browser.rate_limited',
  'browser.quota_exhausted',
  'render.failed',
  'pdf.invalid',
]);

interface Claim {
  kind: 'claimed';
  certificateId: string;
  applicationId: string;
  verificationCode: string;
  attemptId: string;
  key: string;
  snapshot: IssuanceSnapshot;
  blocked: Partial<Record<SnapshotBlock, number>>;
}
type ClaimResult =
  | Claim
  | { kind: 'throttled'; retryAfterSeconds: number }
  | { kind: 'idle'; blocked: Partial<Record<SnapshotBlock, number>> };

export async function issueNextCertificate(deps: IssuanceDependencies): Promise<IssuanceResult> {
  const undecided = ISSUANCE_OPEN_DECISIONS.filter((d) => !deps.activation?.ownerDecisions.includes(d));
  if (undecided.length > 0) return { outcome: 'disabled', undecided };

  const claimed = await deps.db.transaction(SYSTEM, (tx) => claim(tx, deps.now()));
  if (claimed.kind === 'throttled') return { outcome: 'throttled', retryAfterSeconds: claimed.retryAfterSeconds };
  if (claimed.kind === 'idle') return { outcome: 'idle', blocked: claimed.blocked };

  /**
   * `nothingWritten`: the failure happened before rendering (the signature version could not be read), so no object
   * exists: `Failed`, as for the other before-upload failures, whatever the reason code (C8 / D1 review).
   */
  const notIssued = async (
    reason: AttemptReason,
    retryable: boolean,
    retryAfterSeconds: number | null,
    pdf: StoredPdf | null,
    nothingWritten = false,
  ): Promise<IssuanceResult> => {
    const status = nothingWritten || BEFORE_UPLOAD.has(reason) ? 'Failed' : 'Unreferenced';
    try {
      await deps.db.transaction(SYSTEM, (tx) => resolveAttempt(tx, claimed.attemptId, status, reason, pdf, deps.now()));
    } catch {
      // Left Pending: the next claim after the lease records it as Unreferenced (lease.expired).
    }
    return {
      outcome: 'not_issued',
      certificateId: claimed.certificateId,
      reason,
      retryable,
      retryAfterSeconds,
      blocked: claimed.blocked,
    };
  };

  // 2. Generate and store (no transaction open). C8 / D1: the signature bytes through the issuance role only.
  let signed: Awaited<ReturnType<typeof withSignatureImage>>;
  try {
    signed = await withSignatureImage(deps.issuerDb, claimed.certificateId, claimed.snapshot);
  } catch {
    return notIssued('issuance.failed', true, null, null, true); // nothing rendered or stored: Failed
  }
  if (!signed) return notIssued('source.stale', true, null, null, true); // nothing rendered or stored: Failed
  let source: RenderedSource | null = null;
  const generated = await generateCertificatePdf(deps, signed, {
    key: claimed.key,
    rendered: (s) => (source = s),
  });
  if (!generated.ok) {
    const { code, retryable, retryAfterSeconds } = generated.error;
    return notIssued(code, retryable, retryAfterSeconds, null);
  }
  const pdf = generated.pdf;
  try {
    await verifyStoredPdf(deps.bucket, pdf); // again, just before the issuance relies on it
  } catch (error) {
    const code = error instanceof CertificatePdfError ? error.code : 'storage.failed';
    return notIssued(code, code === 'storage.failed', null, pdf);
  }

  // 3. Issue.
  let issued: { ok: true } | { ok: false; reason: AttemptReason; retryable: boolean };
  try {
    issued = await deps.issuerDb.transaction(SYSTEM, (tx) => issue(tx, claimed, pdf, deps.now()));
  } catch {
    return notIssued('issuance.failed', true, null, pdf);
  }
  if (issued.ok) {
    if (source)
      tell(deps.issued, { ...(source as RenderedSource), certificateId: claimed.certificateId, pdfSha256: pdf.sha256 });
    return { outcome: 'issued', certificateId: claimed.certificateId, blocked: claimed.blocked };
  }
  return {
    outcome: 'not_issued',
    certificateId: claimed.certificateId,
    reason: issued.reason,
    retryable: issued.retryable,
    retryAfterSeconds: null,
    blocked: claimed.blocked,
  };
}

/**
 * The rendering slot shared by the issuance and the correction (Phase 2H): one claim at a time across every Worker
 * isolate (advisory lock, released at commit), no new rendering while one is in progress or within 10 s of the last
 * one, and abandoned claims resolved as `lease.expired`. Returns the throttling answer, or null when a claim may follow.
 */
export async function reserveRenderingSlot(
  tx: Queryable,
  now: Date,
): Promise<{ kind: 'throttled'; retryAfterSeconds: number } | null> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('ims.certificate_issuance'))");
  const { rows: busy } = await tx.query<{ pending: number; last: Date | null }>(
    `SELECT (SELECT count(*)::int FROM certificate_pdf_attempts WHERE status = 'Pending' AND created_at >= $1) AS pending,
            (SELECT max(resolved_at) FROM certificate_pdf_attempts
              WHERE resolved_at IS NOT NULL AND reason IS DISTINCT FROM 'lease.expired') AS last`,
    [new Date(now.getTime() - ISSUANCE_LEASE_MS)],
  );
  if (busy[0]!.pending > 0) return { kind: 'throttled', retryAfterSeconds: BROWSER_RUN_SPACING_MS / 1000 };
  const last = busy[0]!.last;
  if (last && now.getTime() - last.getTime() < BROWSER_RUN_SPACING_MS) {
    return {
      kind: 'throttled',
      retryAfterSeconds: Math.ceil((BROWSER_RUN_SPACING_MS - (now.getTime() - last.getTime())) / 1000),
    };
  }
  await tx.query(
    `UPDATE certificate_pdf_attempts SET status = 'Unreferenced', reason = 'lease.expired', resolved_at = $1
      WHERE status = 'Pending' AND created_at < $2`,
    [now, new Date(now.getTime() - ISSUANCE_LEASE_MS)],
  );
  return null;
}

/**
 * Phase 5.3-G6 / WP2 (owner decision G5C, option B; F-02 mitigation): a Preparing record `c` that LOOKS issuable from
 * the database alone: stored readiness, a current responsible HR (the one rule, CURRENT_RESPONSIBLE_HR_ID) who still
 * holds the HR role and has a signature (metadata only), and no recorded mentor transfer. The same checks as the
 * snapshot's `source.not_ready`, `signature.no_responsible_hr`, `signature.missing` and `transfer.start_date_undecided`
 * (test WP2-T11). A prioritization hint only, never an authorization: the snapshot stays mandatory, and it still blocks
 * what this does not see (the stored comment's length, the template): the accepted residual risk R1.
 */
export const APPARENTLY_ISSUABLE = `(c.eligible AND cardinality(c.missing_items) = 0
  AND EXISTS (SELECT 1 FROM training_applications a JOIN employees e ON e.id = ${CURRENT_RESPONSIBLE_HR_ID}
               WHERE a.id = c.application_id AND a.status = 'Accepted' AND e.role = 'HR'
                 AND EXISTS (SELECT 1 FROM hr_signatures s WHERE s.employee_id = e.id))
  AND NOT EXISTS (SELECT 1 FROM assignment_transfers x JOIN assignments p ON p.id = x.from_assignment_id
                   WHERE p.application_id = c.application_id))`;

/**
 * The claim's order (G5C over WP1): the apparently issuable records first; then, as owner decisions G4-D1 and G4-D10
 * (WP1, F-01) require, a record never attempted before one attempted, and the least recently attempted first (from the
 * existing attempt history: every attempt of a Preparing record is an issuance attempt, an issued certificate never
 * returning to Preparing); then the oldest record and its id. Nothing is excluded: a record that keeps failing, or that
 * cannot be issued yet, only waits behind the others.
 */
const CLAIM_ORDER = `${APPARENTLY_ISSUABLE} DESC,
  (SELECT max(t.created_at) FROM certificate_pdf_attempts t WHERE t.certificate_id = c.id) ASC NULLS FIRST,
  c.created_at, c.id`;

/**
 * The claim's window: at most `CANDIDATES` Preparing records in the claim's order (row locks, SKIP LOCKED, so concurrent
 * runs never take the same record), each refreshed from its sources, then those ready now in the same order. The same
 * work as `revalidatePreparing` (left unchanged; the claim no longer uses it), with a different choice of the 25. The
 * accepted residual risks (owner, G5C): R1, 25 or more apparently issuable records the snapshot blocks fill the window;
 * R2, a record whose stored readiness is stale stays behind 25 apparently issuable ones (docs/certificate-lifecycle.md).
 */
async function claimWindow(tx: Queryable, now: Date): Promise<{ id: string; applicationId: string }[]> {
  const { rows } = await tx.query<{ id: string; application_id: string }>(
    `SELECT c.id, c.application_id FROM certificates c WHERE c.status = 'Preparing'
      ORDER BY ${CLAIM_ORDER} LIMIT $1 FOR UPDATE SKIP LOCKED`,
    [CANDIDATES],
  );
  if (rows.length === 0) return [];
  for (const row of rows) await refreshCertificate(tx, row.application_id, now);
  const { rows: ready } = await tx.query<{ id: string; application_id: string }>(
    `SELECT c.id, c.application_id FROM certificates c
      WHERE c.id = ANY($1::uuid[]) AND c.status = 'Preparing' AND c.eligible AND cardinality(c.missing_items) = 0
      ORDER BY ${CLAIM_ORDER}`,
    [rows.map((row) => row.id)],
  );
  return ready.map((row) => ({ id: row.id, applicationId: row.application_id }));
}

async function claim(tx: Queryable, now: Date): Promise<ClaimResult> {
  const slot = await reserveRenderingSlot(tx, now);
  if (slot) return slot;

  const blocked: Partial<Record<SnapshotBlock, number>> = {};
  for (const record of await claimWindow(tx, now)) {
    const { rows } = await tx.query<{ verification_code: string | null }>(
      'SELECT verification_code FROM certificates WHERE id = $1',
      [record.id],
    );
    const ref = { id: record.id, applicationId: record.applicationId, verificationCode: rows[0]!.verification_code };
    let snapshot = await buildIssuanceSnapshot(tx, ref);
    if (!snapshot.ok && snapshot.block === 'verification.missing') {
      // Assigned once, before the first PDF (its QR code is printed on it); the guard refuses any later change.
      ref.verificationCode = newVerificationCode();
      await tx.query('UPDATE certificates SET verification_code = $2 WHERE id = $1 AND verification_code IS NULL', [
        ref.id,
        ref.verificationCode,
      ]);
      snapshot = await buildIssuanceSnapshot(tx, ref);
    }
    if (!snapshot.ok) {
      blocked[snapshot.block] = (blocked[snapshot.block] ?? 0) + 1;
      continue;
    }
    const attemptId = uuidV7(now);
    const key = newCertificatePdfKey(ref.id, now);
    await tx.query(
      `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
       VALUES ($1, $2, $3, 'Pending', $4)`,
      [attemptId, ref.id, key, now],
    );
    return {
      kind: 'claimed',
      certificateId: ref.id,
      applicationId: ref.applicationId,
      verificationCode: ref.verificationCode!,
      attemptId,
      key,
      snapshot: snapshot.value,
      blocked,
    };
  }
  return { kind: 'idle', blocked };
}

async function issue(
  tx: Queryable,
  claimed: Claim,
  pdf: StoredPdf,
  now: Date,
): Promise<{ ok: true } | { ok: false; reason: AttemptReason; retryable: boolean }> {
  const refuse = async (reason: AttemptReason, retryable: boolean) => {
    await resolveAttempt(tx, claimed.attemptId, 'Unreferenced', reason, pdf, now);
    return { ok: false as const, reason, retryable };
  };
  const { rows } = await tx.query<{ status: string; verification_code: string | null }>(
    'SELECT status, verification_code FROM certificates WHERE id = $1 FOR UPDATE',
    [claimed.certificateId],
  );
  const record = rows[0];
  if (!record) return refuse('issuance.refused', false);
  // The attempt is still this run's claim, for exactly the object that was verified (the function re-checks it too).
  const { rows: claim } = await tx.query<{ status: string; storage_key: string; certificate_id: string }>(
    'SELECT status, storage_key, certificate_id FROM certificate_pdf_attempts WHERE id = $1',
    [claimed.attemptId],
  );
  if (
    claim[0]?.status !== 'Pending' ||
    claim[0].storage_key !== pdf.key ||
    claim[0].certificate_id !== claimed.certificateId
  ) {
    return refuse('issuance.refused', false);
  }
  if (record.status === 'Preparing') {
    // The authoritative records again, in this transaction: eligibility, completeness, and the very same content.
    await refreshCertificate(tx, claimed.applicationId, now);
    const again = await buildIssuanceSnapshot(tx, {
      id: claimed.certificateId,
      applicationId: claimed.applicationId,
      verificationCode: record.verification_code,
    });
    if (!again.ok) return refuse(again.block === 'source.not_ready' ? 'source.not_ready' : 'source.blocked', false);
    if (again.value.fingerprint !== claimed.snapshot.fingerprint) return refuse('source.stale', true);
  }

  const s = claimed.snapshot;
  const { rows: result } = await tx.query<{ outcome: string }>(
    'SELECT ims_issue_certificate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS outcome',
    [
      claimed.certificateId,
      claimed.attemptId,
      s.snapshot.language,
      JSON.stringify(s.snapshot.settings),
      s.templateLogoSha256,
      s.finalAssignmentId,
      pdf.sha256,
      pdf.size,
      now,
      s.signatoryHrId,
      s.signatureId,
    ],
  );
  switch (result[0]!.outcome) {
    case 'issued':
    case 'already_issued':
      return { ok: true };
    case 'issued_with_other_pdf':
      return refuse('certificate.already_issued', false);
    case 'signatory_invalid':
    case 'signature_invalid':
      // C8: the responsibility or the HR's latest signature changed since the rendering: stale, rendered again.
      return refuse('source.stale', true);
    default:
      return refuse('issuance.refused', false);
  }
}

export async function resolveAttempt(
  tx: Queryable,
  attemptId: string,
  status: 'Failed' | 'Unreferenced',
  reason: AttemptReason,
  pdf: StoredPdf | null,
  now: Date,
): Promise<void> {
  // Only a Pending attempt is resolved (once); the verified object's hash and size are kept to identify it.
  await tx.query(
    `UPDATE certificate_pdf_attempts SET status = $2, reason = $3, pdf_sha256 = $4, pdf_size_bytes = $5, resolved_at = $6
      WHERE id = $1 AND status = 'Pending'`,
    [attemptId, status, reason, pdf?.sha256 ?? null, pdf?.size ?? null, now],
  );
}

/** Tells the preview hook about an issued PDF; a failing hook never changes the issuance. */
export function tell(hook: ((artifact: IssuedArtifact) => void) | undefined, artifact: IssuedArtifact): void {
  try {
    hook?.(artifact);
  } catch {
    // The preview is a secondary artifact: nothing to undo.
  }
}
