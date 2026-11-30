import type { Queryable } from '../../../db';
import {
  DEFAULT_CERTIFICATE_SETTINGS,
  validateCertificateSettings,
  type CertificateSettings,
} from '../../../domain/certificateTemplate';
import { EVALUATION_COMMENT_MAX_LENGTH } from '../../../domain/evaluation';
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
 * The HR signature (C8) is deferred: the snapshot carries none, and the issuance stays disabled until the owner decides
 * (see `ISSUANCE_OPEN_DECISIONS`): an empty signature is never treated as approved.
 */
export type SnapshotBlock =
  | 'source.not_ready'
  | 'template.logo_changed'
  | 'transfer.start_date_undecided'
  | 'comment.over_limit'
  | 'template.logo_missing'
  | 'verification.missing';

export interface IssuanceSnapshot {
  snapshot: CertificateSnapshot;
  /** SHA-256 (hex) over every value the PDF is rendered from (the logo by its hash): equal means the same PDF content. */
  fingerprint: string;
  finalAssignmentId: string;
  /** SHA-256 (hex) of the uploaded logo the PDF shows, or null. */
  templateLogoSha256: string | null;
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
  let logo: CertificateImage | null = null;
  if (settings.logo.source === 'uploaded') {
    if (!template.logo) return { ok: false, block: design ? 'template.logo_changed' : 'template.logo_missing' };
    logo = template.logo;
  }
  const templateLogoSha256 = logo ? await sha256Hex(logo.bytes) : null;
  if (design && templateLogoSha256 !== design.templateLogoSha256) return { ok: false, block: 'template.logo_changed' };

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
    signature: null,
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
      }),
    ),
  );
  return {
    ok: true,
    value: { snapshot, fingerprint, finalAssignmentId: sources.finalAssignmentId, templateLogoSha256 },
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
