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

export async function buildIssuanceSnapshot(q: Queryable, certificate: CertificateRef): Promise<SnapshotResult> {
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

  const template = await readTemplate(q);
  let logo: CertificateImage | null = null;
  if (template.settings.logo.source === 'uploaded') {
    if (!template.logo) return { ok: false, block: 'template.logo_missing' };
    logo = template.logo;
  }
  const templateLogoSha256 = logo ? await sha256Hex(logo.bytes) : null;

  const snapshot: CertificateSnapshot = {
    certificateId: certificate.id,
    // C27: the template's one language, frozen for this certificate at issuance.
    language: template.settings.language,
    settings: template.settings,
    data: {
      traineeName: f.traineeName!,
      university: f.university!,
      field: f.field!,
      startDate: f.startDate!,
      endDate: f.endDate!,
      agreedHours: f.agreedHours!,
      finalMentorName: f.finalMentorName!,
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
