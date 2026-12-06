/**
 * The shared certificate renderer (frontend/src/features/admin/certificate/renderCertificateMarkup.ts), bundled into the
 * Worker through the `@ims/certificate-renderer` alias (vitest.config.ts; wrangler.jsonc when the PDF phase is
 * activated). Declared here so the Worker's type check does not compile the frontend (it has the DOM types); the frontend
 * build type-checks the module itself. Keep this declaration in step with that module.
 */
declare module '@ims/certificate-renderer' {
  import type { CertificateSettings } from '../../../domain/certificateTemplate';

  export interface CertificateRenderInput {
    settings: CertificateSettings;
    images: { logo: string | null; signature: string | null };
    data: {
      traineeName: string;
      field: string;
      university: string;
      periodStart: string;
      periodEnd: string;
      totalHours: number;
      trainerName: string;
      grade: string | null;
      trainerComment: string;
    };
    verification: { modules: readonly (readonly boolean[])[] } | null;
  }

  export function renderCertificateMarkup(input: CertificateRenderInput): string;
  export function certificateFonts(settings: CertificateSettings): { id: string; family: string }[];
  export const CERTIFICATE_PAGE: {
    landscape: { width: number; height: number };
    portrait: { width: number; height: number };
  };
  export const FIT_TO_PAGE_SOURCE: string;
  /** Phase 5.1.1 (M1): the PDF page readiness check (frontend ready.ts), serialized. */
  export const CERTIFICATE_READY_SOURCE: string;
}
