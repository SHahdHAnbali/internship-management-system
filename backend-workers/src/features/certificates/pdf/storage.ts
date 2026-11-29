import { uuidV7 } from '../../../domain/uuid';
import { CertificatePdfError } from './errors';

/**
 * Certificates Phase 2D: private storage of generated PDFs in the existing private R2 bucket (`FILES`; R2 buckets are
 * never public unless a public domain is enabled, and none is). Every PDF gets a new key that is never reused
 * (`certificates/<certificate id>/<uuid v7>.pdf`) and is written only if that key is free, with its SHA-256 checked by
 * R2 on upload and verified again afterwards. No object is ever overwritten or deleted here, and no link to it is
 * created: a stored PDF is not an issued certificate until the issuance transaction of a later phase references it.
 */
export const CERTIFICATE_PDF_PREFIX = 'certificates/';

export interface StoredPdf {
  key: string;
  size: number;
  /** Lower-case hexadecimal SHA-256 of the stored bytes. */
  sha256: string;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A new object key for a certificate's PDF: never reused (a UUID v7 under the certificate's own prefix). */
export function newCertificatePdfKey(certificateId: string, now: Date): string {
  return `${CERTIFICATE_PDF_PREFIX}${certificateId}/${uuidV7(now)}.pdf`;
}

/**
 * Stores the PDF under `key` (Phase 2F: the key reserved by the issuance before the upload; a new key otherwise), only
 * if the key is free, then verifies it.
 */
export async function storeCertificatePdf(
  bucket: R2Bucket,
  certificateId: string,
  bytes: Uint8Array,
  now: Date,
  key: string = newCertificatePdfKey(certificateId, now),
): Promise<StoredPdf> {
  if (!key.startsWith(`${CERTIFICATE_PDF_PREFIX}${certificateId}/`))
    throw new CertificatePdfError('storage.failed', 'key');
  const sha256 = await sha256Hex(bytes);
  let stored: R2Object | null;
  try {
    stored = await bucket.put(key, bytes, {
      onlyIf: new Headers({ 'If-None-Match': '*' }), // never overwrite an existing object
      sha256,
      httpMetadata: { contentType: 'application/pdf', contentDisposition: 'attachment' },
      customMetadata: { certificateId, sha256 },
    });
  } catch {
    throw new CertificatePdfError('storage.failed', 'put');
  }
  if (stored === null) throw new CertificatePdfError('storage.key_exists', 'key in use');

  await verifyStoredPdf(bucket, { key, size: bytes.length, sha256 });
  return { key, size: bytes.length, sha256 };
}

/**
 * Verifies that the object `expected.key` exists in the bucket with exactly the expected size and SHA-256 (R2's own
 * checksum and the stored metadata) and is a PDF. Used after the upload and again (Phase 2F) just before the issuance
 * records it: the database cannot see R2, so the Worker's check is what the issuance relies on. Throws
 * `storage.missing`, `storage.integrity_failed` or (R2 unreachable) `storage.failed`; the object is never changed.
 */
export async function verifyStoredPdf(bucket: R2Bucket, expected: StoredPdf): Promise<void> {
  let head: R2Object | null;
  try {
    head = await bucket.head(expected.key);
  } catch {
    throw new CertificatePdfError('storage.failed', 'head');
  }
  if (!head) throw new CertificatePdfError('storage.missing', 'verification');
  const checksum = head.checksums.sha256;
  const storedHash = checksum
    ? [...new Uint8Array(checksum)].map((b) => b.toString(16).padStart(2, '0')).join('')
    : null;
  if (
    head.size !== expected.size ||
    storedHash !== expected.sha256 ||
    head.customMetadata?.['sha256'] !== expected.sha256 ||
    head.httpMetadata?.contentType !== 'application/pdf'
  ) {
    // The object is left as it is (no delete; what happens to unreferenced objects is an owner decision).
    throw new CertificatePdfError('storage.integrity_failed', 'verification');
  }
}
