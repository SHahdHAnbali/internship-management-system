/**
 * Certificates Phase 2D: the structured failures of PDF generation and storage. A failure never marks a certificate
 * issued and never sends an e-mail; `retryable` and `retryAfterSeconds` let the caller decide whether and when to try
 * again (there is no automatic retry loop). Messages carry no certificate content.
 */
export type CertificatePdfErrorCode =
  | 'snapshot.invalid'
  | 'assets.font_unavailable'
  | 'assets.image_unavailable'
  | 'browser.unavailable'
  | 'browser.rate_limited'
  | 'browser.quota_exhausted'
  | 'render.failed'
  | 'pdf.invalid'
  | 'storage.failed'
  | 'storage.key_exists'
  | 'storage.integrity_failed'
  | 'storage.missing';

const RETRYABLE: ReadonlySet<CertificatePdfErrorCode> = new Set([
  'browser.unavailable',
  'browser.rate_limited',
  'browser.quota_exhausted',
  'storage.failed',
  'storage.key_exists',
]);

export class CertificatePdfError extends Error {
  readonly retryable: boolean;

  constructor(
    readonly code: CertificatePdfErrorCode,
    /** A short technical detail (a field name, a limit), never certificate content. */
    readonly detail: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'CertificatePdfError';
    this.retryable = RETRYABLE.has(code);
  }
}
