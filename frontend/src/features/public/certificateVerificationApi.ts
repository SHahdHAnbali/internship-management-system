import { API_BASE_URL, apiRequest } from '../../lib/api';

/**
 * Public certificate verification (Certificates Phase 2G; anonymous, `/api/public/...`). The API answers `unavailable`
 * for an unknown, malformed or Private code alike, and never sends the certificate's content: that is in its PDF.
 */
export type CertificateVerification =
  | { state: 'valid'; code: string; url: string; issuedAt: string; language: 'ar' | 'en' }
  | { state: 'invalid'; code: string }
  | { state: 'unavailable' };

export const certificateVerificationApi = {
  verify: (code: string) =>
    apiRequest<CertificateVerification>(
      'GET',
      `/public/certificate-verification?code=${encodeURIComponent(code)}`,
    ),
  /** The PDF of a Public, Valid certificate (checked again by the API on every request). */
  pdfUrl: (code: string, download = false) =>
    `${API_BASE_URL}/public/certificate-verification/pdf?code=${encodeURIComponent(code)}${download ? '&download=1' : ''}`,
};
