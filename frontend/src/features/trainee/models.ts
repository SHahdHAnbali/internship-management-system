/** Trainee area data (`/api/trainee/...`). */
export type ApplicationStatus = 'Submitted' | 'UnderReview' | 'Accepted' | 'Rejected';

export interface FieldOption {
  id: string;
  name: string;
  description: string | null;
}

export interface Profile {
  email: string;
  fullName: string | null;
  phone: string | null;
  university: string | null;
  major: string | null;
  studyYear: string | null;
  /** Recorded by a first application (later forms never record it). */
  recorded: boolean;
}

/** The personal fields a trainee may complete when genuinely missing (null or only whitespace). */
export const COMPLETABLE_PERSONAL_FIELDS = ['fullName', 'university'] as const;
export type CompletablePersonalField = (typeof COMPLETABLE_PERSONAL_FIELDS)[number];

export function missingPersonalFields(profile: Profile): CompletablePersonalField[] {
  return COMPLETABLE_PERSONAL_FIELDS.filter((name) => (profile[name] ?? '').trim() === '');
}

export interface Attachment {
  id: string;
  kind: 'Cv' | 'UniversityLetter';
  fileName: string;
  sizeBytes: number;
}

export interface MyApplication {
  id: string;
  field: { id: string; name: string };
  status: ApplicationStatus;
  availableFrom: string;
  availableTo: string;
  hours: number;
  mandatoryForUniversity: boolean;
  submittedAt: string;
  decidedAt: string | null;
  /** The reason HR recorded, only for a Rejected application (AD-61); otherwise null. */
  rejectionReason: string | null;
  attachments: Attachment[];
  /**
   * Only once the final evaluation is submitted (S2.5): its verbal grade (null for an evaluation without criteria) and
   * the original submission time. Absent before the submission.
   */
  finalEvaluation?: { submittedAt: string; grade: VerbalGrade | null };
}

export type VerbalGrade = 'Excellent' | 'VeryGood' | 'Good' | 'Pass' | 'Poor';

/**
 * One of the trainee's own issued certificates (Certificates Phase 2G, `GET /api/trainee/certificates`): identifiers,
 * its public verification code and URL, the trainee's visibility choice and the issue date. Its content is the PDF.
 */
export interface MyCertificate {
  id: string;
  applicationId: string;
  code: string;
  url: string;
  /** Phase 2H: Invalid after a revocation (no PDF, no visibility change while Invalid). */
  status: 'Valid' | 'Invalid';
  visibility: 'Private' | 'Public';
  issuedAt: string;
  language: 'ar' | 'en';
}
