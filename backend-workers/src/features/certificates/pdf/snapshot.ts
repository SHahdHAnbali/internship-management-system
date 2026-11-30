import { validateCertificateSettings, type CertificateSettings } from '../../../domain/certificateTemplate';
import { EVALUATION_COMMENT_MAX_LENGTH } from '../../../domain/evaluation';
import { isNullOrWhiteSpace } from '../../../domain/text';
import { parseGuid } from '../../../domain/uuid';
import { CertificatePdfError } from './errors';

/**
 * Certificates Phase 2D: the data one certificate PDF is rendered from, already read by the caller (a later phase builds
 * it from the database at issuance; how some values are chosen is still an owner decision, e.g. the printed start date
 * after a transfer). Validated here before anything is rendered: no value is filled in or changed.
 */
export type CertificateGrade = 'Excellent' | 'VeryGood' | 'Good';

export interface CertificateImage {
  contentType: 'image/png' | 'image/jpeg' | 'image/webp';
  bytes: Uint8Array;
}

export interface CertificateSnapshot {
  certificateId: string;
  /** The certificate's one language, frozen at issuance (AD-75 C25, C27). */
  language: 'ar' | 'en';
  /** The template design to use (validated like a saved template). */
  settings: CertificateSettings;
  data: {
    traineeName: string;
    university: string;
    field: string;
    /** yyyy-mm-dd */
    startDate: string;
    endDate: string;
    agreedHours: number;
    finalMentorName: string;
    /** The verbal grade; null for a submitted evaluation without a grade (comment-only): the item is left out (C37). */
    grade: CertificateGrade | null;
    mentorComment: string;
  };
  /** The template's uploaded logo when `settings.logo.source` is `uploaded`; null otherwise (default: from the assets). */
  logo: CertificateImage | null;
  /**
   * C8 (owner, 2026-11-30): the HR signature version bound to the certificate, always printed. Required: a PDF is never
   * rendered without it (no empty line, no generic or placeholder image).
   */
  signature: CertificateImage;
  /** The verification QR code's module matrix; null until the verification phase. */
  verification: { modules: readonly (readonly boolean[])[] } | null;
}

/** Verbal grade labels in the certificate's language: the same words as the app's R27 grades (i18n evaluation.grades). */
export const GRADE_LABELS: Record<CertificateGrade, { ar: string; en: string }> = {
  Excellent: { ar: 'ممتاز', en: 'Excellent' },
  VeryGood: { ar: 'جيد جدًا', en: 'Very Good' },
  Good: { ar: 'جيد', en: 'Good' },
};

const IMAGE_MAX_BYTES = 512 * 1024;
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const invalid = (detail: string) => new CertificatePdfError('snapshot.invalid', detail);

/** Validates the snapshot; returns the settings to render (the template's, in the certificate's language). */
export function validateSnapshot(snapshot: CertificateSnapshot): CertificateSettings {
  if (!parseGuid(snapshot.certificateId)) throw invalid('certificateId');
  if (snapshot.language !== 'ar' && snapshot.language !== 'en') throw invalid('language');
  let settings: CertificateSettings;
  try {
    settings = validateCertificateSettings(snapshot.settings);
  } catch {
    throw invalid('settings');
  }

  const d = snapshot.data;
  for (const key of ['traineeName', 'university', 'field', 'finalMentorName'] as const) {
    if (typeof d[key] !== 'string' || isNullOrWhiteSpace(d[key])) throw invalid(`data.${key}`);
  }
  if (!DATE.test(d.startDate)) throw invalid('data.startDate');
  if (!DATE.test(d.endDate) || d.endDate < d.startDate) throw invalid('data.endDate');
  if (!Number.isInteger(d.agreedHours) || d.agreedHours <= 0) throw invalid('data.agreedHours');
  if (d.grade !== null && !(d.grade in GRADE_LABELS)) throw invalid('data.grade');
  // The mentor's comment: required, at most 300 characters after trimming (code points), never cut (C26 as superseded).
  if (typeof d.mentorComment !== 'string' || isNullOrWhiteSpace(d.mentorComment)) throw invalid('data.mentorComment');
  if ([...d.mentorComment.trim()].length > EVALUATION_COMMENT_MAX_LENGTH) throw invalid('data.mentorComment.length');

  // An uploaded logo comes with the snapshot (from the template); the default logo from the assets; `none` has none.
  if (settings.logo.source === 'uploaded' ? !validImage(snapshot.logo) : snapshot.logo !== null) throw invalid('logo');
  if (!validImage(snapshot.signature)) throw invalid('signature');
  if (snapshot.verification !== null && !validMatrix(snapshot.verification.modules)) throw invalid('verification');

  return { ...settings, language: snapshot.language };
}

function validImage(image: CertificateImage | null): boolean {
  if (!image || !(image.bytes instanceof Uint8Array) || image.bytes.length === 0) return false;
  if (image.bytes.length > IMAGE_MAX_BYTES) return false;
  const b = image.bytes;
  const starts = (sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
  switch (image.contentType) {
    case 'image/png':
      return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg':
      return starts([0xff, 0xd8, 0xff]);
    case 'image/webp':
      return starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8);
    default:
      return false;
  }
}

/** A QR module matrix: square, 21 to 177 modules (versions 1–40), booleans only. */
function validMatrix(modules: readonly (readonly boolean[])[]): boolean {
  const n = Array.isArray(modules) ? modules.length : 0;
  if (n < 21 || n > 177 || (n - 17) % 4 !== 0) return false;
  return modules.every((row) => Array.isArray(row) && row.length === n && row.every((m) => typeof m === 'boolean'));
}
