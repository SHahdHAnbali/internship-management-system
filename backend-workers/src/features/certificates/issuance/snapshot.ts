import type { AuditActor, Queryable } from '../../../db';
import {
  DEFAULT_CERTIFICATE_SETTINGS,
  signatureConflict,
  validateCertificateSettings,
  type CertificateSettings,
} from '../../../domain/certificateTemplate';
import { EVALUATION_COMMENT_MAX_LENGTH } from '../../../domain/evaluation';
import { CURRENT_RESPONSIBLE_HR_ID } from '../../training/responsibleHr';
import { readCertificateSources } from '../eligibility';
import type { CertificateGrade, CertificateImage, CertificateSnapshot } from '../pdf/snapshot';
import { sha256Hex } from '../pdf/storage';
import { isVerificationCode, verificationModules } from './verification';

/**
 * Certificates Phase 2F: the certificate snapshot of the issuance, built from the authoritative records inside the
 * caller's transaction (AD-75 C6, C7, C27, C28, C37): the trainee's name and university as stored, the field's name, the
 * training's actual dates and the application's agreed hours, the final mentor's name (AD-65), the verbal grade of the
 * submitted final evaluation (none for a comment-only evaluation), the mentor's comment exactly as stored (paragraphs
 * kept, never cut), the current certificate template (the saved one, or the default when none was saved, as the
 * editor shows it) in its one language, and the QR code of the certificate's verification URL. Nothing is translated,
 * inferred or filled in.
 *
 * The same function runs when a PDF is claimed and again in the issuance transaction: the PDF is issued only if both
 * give the same `fingerprint` (no changed source record or template since the PDF was rendered).
 *
 * Blocked (not issued, nothing written here; each needs an owner decision first):
 * - `transfer.start_date_undecided`: a training with a mentor transfer. Its printed start date is undecided
 *   (decisions.md AD-75 Deferred 6).
 * - `comment.over_limit`: a stored comment over 300 characters (submitted before the limit): never cut (C26), so
 *   left for owner review (Deferred 11).
 * - `template.logo_missing`: the template asks for an uploaded logo that is not there.
 * - `source.not_ready`: not eligible or incomplete now (the stored metadata is never trusted alone).
 * - `verification.missing`: no verification code yet (assigned by the claim, before the first PDF).
 * - `signature.no_responsible_hr`: no current responsible HR holding the HR role (C8, C55: nobody signs instead).
 * - `signature.missing`: that HR has uploaded no signature (C8: never a default, never another HR's).
 * - `signature.unavailable`: a correction's historical signature version cannot be read (fail closed, never replaced).
 * - `template.signature_conflict`: a legacy design whose (formerly hidden) signature shares its place with the QR code;
 *   the signature is always printed now, and neither is moved silently: the Admin chooses another place first.
 *
 * C8 (owner approval 2026-11-30): an issuance prints the signature of the training's current responsible HR (the
 * AD-64 rule, HR role now), their latest immutable version; the signatory and the version are bound into the
 * fingerprint and recorded by `ims_issue_certificate`. A correction (C35) prints the certificate's **historical**
 * signatory and version, never the current HR's or the latest upload.
 */
export type SnapshotBlock =
  | 'source.not_ready'
  | 'template.logo_changed'
  | 'transfer.start_date_undecided'
  | 'comment.over_limit'
  | 'template.logo_missing'
  | 'verification.missing'
  | 'signature.no_responsible_hr'
  | 'signature.missing'
  | 'signature.unavailable'
  | 'template.signature_conflict';

export interface IssuanceSnapshot {
  snapshot: CertificateSnapshot;
  /** SHA-256 (hex) over every value the PDF is rendered from (the logo by its hash): equal means the same PDF content. */
  fingerprint: string;
  finalAssignmentId: string;
  /** SHA-256 (hex) of the uploaded logo the PDF shows, or null. */
  templateLogoSha256: string | null;
  /** C8: the HR user whose signature the PDF shows, and the exact immutable version (and its SHA-256). */
  signatoryHrId: string;
  signatureId: string;
  signatureSha256: string;
}

export type SnapshotResult = { ok: true; value: IssuanceSnapshot } | { ok: false; block: SnapshotBlock };

export interface CertificateRef {
  id: string;
  applicationId: string;
  verificationCode: string | null;
}

/**
 * Phase 2H (C35): the design a correction is rendered with: the certificate's own stored design and language, never the
 * current template. An uploaded logo is taken from the template only if it is still the very image issued (same
 * SHA-256); otherwise the correction is blocked (`template.logo_changed`): the original cannot be reproduced.
 */
export interface StoredDesign {
  settings: CertificateSettings;
  language: 'ar' | 'en';
  templateLogoSha256: string | null;
  /** C8: the certificate's historical signatory and signature version (fixed at issuance). */
  signatoryHrId: string;
  signatureId: string;
}

export async function buildIssuanceSnapshot(
  q: Queryable,
  certificate: CertificateRef,
  design: StoredDesign | null = null,
): Promise<SnapshotResult> {
  const sources = await readCertificateSources(q, certificate.applicationId);
  if (!sources) return { ok: false, block: 'source.not_ready' };
  const { eligibility, readiness } = sources.assessment;
  if (!eligibility.eligible || !readiness.ready || !sources.finalAssignmentId) {
    return { ok: false, block: 'source.not_ready' };
  }
  if (sources.transfers > 0) return { ok: false, block: 'transfer.start_date_undecided' };
  const f = sources.facts;
  const comment = f.mentorComment!;
  if ([...comment.trim()].length > EVALUATION_COMMENT_MAX_LENGTH) return { ok: false, block: 'comment.over_limit' };
  if (!isVerificationCode(certificate.verificationCode)) return { ok: false, block: 'verification.missing' };

  const corrections = await readCorrections(q, certificate.id);
  const template = await readTemplate(q);
  const settings = design
    ? validateCertificateSettings({ ...design.settings, language: design.language })
    : template.settings;
  if (signatureConflict(settings)) return { ok: false, block: 'template.signature_conflict' };
  let logo: CertificateImage | null = null;
  if (settings.logo.source === 'uploaded') {
    if (!template.logo) return { ok: false, block: design ? 'template.logo_changed' : 'template.logo_missing' };
    logo = template.logo;
  }
  const templateLogoSha256 = logo ? await sha256Hex(logo.bytes) : null;
  if (design && templateLogoSha256 !== design.templateLogoSha256) return { ok: false, block: 'template.logo_changed' };

  // C8: the signature version (historical for a correction; the current responsible HR's latest for an issuance).
  const signed = design
    ? await readSignature(q, design.signatureId, design.signatoryHrId)
    : await currentSignature(q, certificate.applicationId);
  if ('block' in signed) return { ok: false, block: signed.block };

  const snapshot: CertificateSnapshot = {
    certificateId: certificate.id,
    // C27: the template's one language, frozen for this certificate at issuance (a correction keeps it, C35).
    language: settings.language,
    settings,
    // C80: the certificate-only corrections (if any) replace their printed values; every other value, and always the
    // grade and the mentor's comment (R27), comes from the authoritative records, which are never changed.
    data: {
      traineeName: corrections.traineeName ?? f.traineeName!,
      university: corrections.university ?? f.university!,
      field: corrections.field ?? f.field!,
      startDate: corrections.startDate ?? f.startDate!,
      endDate: corrections.endDate ?? f.endDate!,
      agreedHours: corrections.agreedHours ?? f.agreedHours!,
      finalMentorName: corrections.finalMentorName ?? f.finalMentorName!,
      // C37: a comment-only evaluation has no grade, and the grade item is left out of the certificate.
      grade: eligibility.commentOnly ? null : (eligibility.grade as CertificateGrade),
      mentorComment: comment,
    },
    logo,
    // C8 / D1: the snapshot carries the version (fingerprinted by its hash), not its bytes: those are read through the
    // issuance role just before rendering (`withSignatureImage`). Empty here, so a PDF is never rendered without them.
    signature: { contentType: signed.contentType, bytes: new Uint8Array() },
    verification: { modules: verificationModules(certificate.verificationCode) },
  };
  const fingerprint = await sha256Hex(
    new TextEncoder().encode(
      JSON.stringify({
        certificateId: certificate.id,
        evaluationId: sources.assessment.evaluationId,
        finalAssignmentId: sources.finalAssignmentId,
        verificationCode: certificate.verificationCode,
        language: snapshot.language,
        settings: snapshot.settings,
        data: snapshot.data,
        templateLogoSha256,
        signatoryHrId: signed.signatoryHrId,
        signatureId: signed.signatureId,
        signatureSha256: signed.sha256,
      }),
    ),
  );
  return {
    ok: true,
    value: {
      snapshot,
      fingerprint,
      finalAssignmentId: sources.finalAssignmentId,
      templateLogoSha256,
      signatoryHrId: signed.signatoryHrId,
      signatureId: signed.signatureId,
      signatureSha256: signed.sha256,
    },
  };
}

/** The printed values replaced by C80 corrections: per value, its latest operation (a saved value, or a reset to the official value). */
export interface CertificateCorrections {
  traineeName: string | null;
  university: string | null;
  field: string | null;
  startDate: string | null;
  endDate: string | null;
  agreedHours: number | null;
  finalMentorName: string | null;
}

export async function readCorrections(q: Queryable, certificateId: string): Promise<CertificateCorrections> {
  // Each value's latest operation by sequence: a saved value, or a reset (NULL: the official value again).
  const latest = (field: string, column: string) =>
    `(SELECT x.${column} FROM certificate_corrections x
       WHERE x.certificate_id = $1 AND (x.${column} IS NOT NULL OR '${field}' = ANY (coalesce(x.reset_fields, ARRAY[]::text[])))
       ORDER BY x.sequence DESC LIMIT 1)`;
  const { rows } = await q.query<CertificateCorrections>(
    `SELECT ${latest('traineeName', 'trainee_name')} AS "traineeName", ${latest('university', 'university')} AS university,
            ${latest('field', 'field_name')} AS field, ${latest('startDate', 'start_date')}::text AS "startDate",
            ${latest('endDate', 'end_date')}::text AS "endDate", ${latest('agreedHours', 'agreed_hours')} AS "agreedHours",
            ${latest('finalMentorName', 'final_mentor_name')} AS "finalMentorName"`,
    [certificateId],
  );
  return rows[0]!;
}

interface SignatureVersion {
  signatoryHrId: string;
  signatureId: string;
  contentType: CertificateImage['contentType'];
  sha256: string;
}

/** The version's metadata only (D1: no application role reads signature bytes from the table). */
interface SignatureRow {
  id: string;
  employee_id: string;
  content_type: CertificateImage['contentType'];
  sha256: string;
}

const versionOf = (row: SignatureRow): SignatureVersion => ({
  signatoryHrId: row.employee_id,
  signatureId: row.id,
  contentType: row.content_type,
  sha256: row.sha256,
});

/** An issuance: the current responsible HR (HR role now, AD-64) and their latest signature version. */
async function currentSignature(
  q: Queryable,
  applicationId: string,
): Promise<SignatureVersion | { block: SnapshotBlock }> {
  const { rows: hr } = await q.query<{ id: string }>(
    `SELECT e.id FROM training_applications a JOIN employees e ON e.id = ${CURRENT_RESPONSIBLE_HR_ID}
      WHERE a.id = $1 AND a.status = 'Accepted' AND e.role = 'HR'`,
    [applicationId],
  );
  if (!hr[0]) return { block: 'signature.no_responsible_hr' };
  const { rows } = await q.query<SignatureRow>(
    `SELECT id, employee_id, content_type, sha256 FROM hr_signatures
      WHERE employee_id = $1 ORDER BY uploaded_at DESC, id DESC LIMIT 1`,
    [hr[0].id],
  );
  return rows[0] ? versionOf(rows[0]) : { block: 'signature.missing' };
}

/** A correction: exactly the historical version of the historical signatory; unreadable means blocked, never replaced. */
async function readSignature(
  q: Queryable,
  signatureId: string,
  signatoryHrId: string,
): Promise<SignatureVersion | { block: SnapshotBlock }> {
  const { rows } = await q.query<SignatureRow>(
    'SELECT id, employee_id, content_type, sha256 FROM hr_signatures WHERE id = $1 AND employee_id = $2',
    [signatureId, signatoryHrId],
  );
  return rows[0] ? versionOf(rows[0]) : { block: 'signature.unavailable' };
}

/**
 * C8 / D1: the snapshot with the signature bytes of its exact version, read through the issuance role
 * (`ims_certificate_signature_image`, which returns them only for this certificate's active claim or authorized
 * correction) and checked against the fingerprinted hash. Null: not available now (a newer version, another
 * responsible HR, no active claim, or altered bytes): the PDF is not rendered (stale; a later run tries again).
 */
export async function withSignatureImage(
  issuerDb: { transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> },
  certificateId: string,
  value: IssuanceSnapshot,
): Promise<CertificateSnapshot | null> {
  const { rows } = await issuerDb.transaction({ type: 'System', id: null }, (tx) =>
    tx.query<{ image: Uint8Array; content_type: CertificateImage['contentType']; sha256: string }>(
      'SELECT image, content_type, sha256 FROM ims_certificate_signature_image($1, $2)',
      [certificateId, value.signatureId],
    ),
  );
  const row = rows[0];
  if (!row) return null;
  const bytes = new Uint8Array(row.image);
  if (row.sha256 !== value.signatureSha256 || (await sha256Hex(bytes)) !== value.signatureSha256) return null;
  return { ...value.snapshot, signature: { contentType: row.content_type, bytes } };
}

async function readTemplate(q: Queryable): Promise<{ settings: CertificateSettings; logo: CertificateImage | null }> {
  const { rows } = await q.query<{
    settings: unknown;
    logo_image: Uint8Array | null;
    logo_content_type: CertificateImage['contentType'] | null;
  }>('SELECT settings, logo_image, logo_content_type FROM certificate_templates WHERE id = 1');
  const row = rows[0];
  // As the template editor reads it: a saved template is upgraded on read (same look); none saved means the default.
  const settings = row ? validateCertificateSettings(row.settings) : DEFAULT_CERTIFICATE_SETTINGS;
  const logo =
    row?.logo_image && row.logo_content_type
      ? { contentType: row.logo_content_type, bytes: new Uint8Array(row.logo_image) }
      : null;
  return { settings, logo };
}
