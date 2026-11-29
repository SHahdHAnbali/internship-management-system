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

export async function storeCertificatePdf(
  bucket: R2Bucket,
  certificateId: string,
  bytes: Uint8Array,
  now: Date,
): Promise<StoredPdf> {
  const sha256 = await sha256Hex(bytes);
  const key = `${CERTIFICATE_PDF_PREFIX}${certificateId}/${uuidV7(now)}.pdf`;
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

  let head: R2Object | null;
  try {
    head = await bucket.head(key);
  } catch {
    throw new CertificatePdfError('storage.failed', 'head');
  }
  const checksum = head?.checksums.sha256;
  const storedHash = checksum
    ? [...new Uint8Array(checksum)].map((b) => b.toString(16).padStart(2, '0')).join('')
    : null;
  if (
    !head ||
    head.size !== bytes.length ||
    storedHash !== sha256 ||
    head.customMetadata?.['sha256'] !== sha256 ||
    head.httpMetadata?.contentType !== 'application/pdf'
  ) {
    // The object is left as it is (no delete; what happens to unreferenced objects is an owner decision).
    throw new CertificatePdfError('storage.integrity_failed', 'verification');
  }
  return { key, size: bytes.length, sha256 };
}
