import type { CertificateAssetSource } from './assets';
import { renderPdf, type BrowserRunBinding } from './browserRun';
import { CertificatePdfError, type CertificatePdfErrorCode } from './errors';
import { buildCertificateHtml } from './html';
import { validateSnapshot, type CertificateSnapshot } from './snapshot';
import { storeCertificatePdf, type StoredPdf } from './storage';

/**
 * Certificates Phase 2D: generates one certificate's PDF and stores it privately. It reads no database and writes none,
 * changes no certificate status, sends no e-mail and logs nothing: its result goes back to the caller, which (in a later
 * phase) records the issuance in a transaction after re-checking the certificate (docs/certificate-lifecycle.md). A
 * stored PDF is not an issued certificate. One attempt per call: the caller decides whether to retry, using `retryable`
 * and `retryAfterSeconds`; a retry stores a new object under a new key.
 */
export interface PdfGenerationDependencies {
  browser: BrowserRunBinding;
  bucket: R2Bucket;
  assets: CertificateAssetSource;
  now: () => Date;
}

export type PdfGenerationResult =
  | { ok: true; pdf: StoredPdf; browserMs: number | null }
  | { ok: false; error: { code: CertificatePdfErrorCode; retryable: boolean; retryAfterSeconds: number | null } };

/** What the LinkedIn preview image is rendered from (previewImage.ts): the PDF's own HTML, never returned or logged. */
export interface RenderedSource {
  html: string;
  orientation: 'landscape' | 'portrait';
  /** When the PDF's Browser Run request ended (the Quick Action spacing is counted from it). */
  renderedAt: Date;
}

/**
 * `options.key`: the R2 key reserved for this PDF (Phase 2F issuance); a new one otherwise. `options.rendered`: given the
 * HTML the stored PDF was rendered from (for its preview image, made only once the PDF is issued).
 */
export async function generateCertificatePdf(
  deps: PdfGenerationDependencies,
  snapshot: CertificateSnapshot,
  options: { key?: string; rendered?: (source: RenderedSource) => void } = {},
): Promise<PdfGenerationResult> {
  try {
    const settings = validateSnapshot(snapshot);
    const html = await buildCertificateHtml(snapshot, settings, deps.assets);
    // Phase 5.1.1 (M1, 5.1.1-B): the PDF must show this HR signature version drawn visibly (checkPdf), by identity.
    const rendered = await renderPdf(deps.browser, html, settings.layout.orientation, deps.now(), {
      signature: snapshot.signature!,
    });
    const renderedAt = deps.now();
    const pdf = await storeCertificatePdf(deps.bucket, snapshot.certificateId, rendered.bytes, deps.now(), options.key);
    options.rendered?.({ html, orientation: settings.layout.orientation, renderedAt });
    return { ok: true, pdf, browserMs: rendered.browserMs };
  } catch (error) {
    if (error instanceof CertificatePdfError) {
      return {
        ok: false,
        error: { code: error.code, retryable: error.retryable, retryAfterSeconds: error.retryAfterSeconds },
      };
    }
    // Anything unexpected is a rendering failure, without its message (it could quote content).
    return { ok: false, error: { code: 'render.failed', retryable: false, retryAfterSeconds: null } };
  }
}
