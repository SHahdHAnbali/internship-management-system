import type { AuditActor, Queryable } from '../../../db';
import { uuidV7 } from '../../../domain/uuid';
import { CERTIFICATE_PDF_PREFIX, sha256Hex } from './storage';

/**
 * The LinkedIn link-preview image of an issued certificate (owner decision 2026-12-12; Phase 1/1B proofs of concept):
 * one 1200 × 627 PNG of the **complete** certificate, rendered by Browser Run's screenshot Quick Action from **the same
 * HTML as its PDF**, framed (never cropped or stretched) on a quiet background, and stored privately in R2 next to the
 * PDF. Bound to that PDF (its SHA-256) in `certificate_preview_images`; served by ims-api only while the certificate is
 * Public and Valid and still has that PDF (features/certificates/access.ts).
 *
 * **A secondary artifact.** It is made only after the certificate's PDF is issued (or reactivated), in the same
 * scheduled run, and nothing here can fail or undo that: every failure is returned as an outcome code (no throw, no
 * retry, nothing logged beyond the code). Browser Run's Free Quick Action limit (one request every 10 s) is respected by
 * waiting until 11 s after the PDF request ended; the issuer renders at most one PDF per run and its runs are hours
 * apart, so this request competes with nothing (operations.ts).
 */
export const PREVIEW_SIZE = { width: 1200, height: 627 } as const;
/** The Quick Action spacing (10 s) plus a margin, counted from the end of the PDF request. */
export const PREVIEW_SPACING_MS = 11_000;
const RENDER_TIMEOUT_MS = 30_000;
const MIN_IMAGE_BYTES = 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** The A4 page in CSS pixels at 96 dpi, as the PDF renders it. */
const A4 = { landscape: { w: 1123, h: 794 }, portrait: { w: 794, h: 1123 } } as const;

/**
 * The framing style: the unchanged A4 page scaled to fit inside a 1200 × 627 frame with a 24 px margin, centred.
 * `position: absolute; left: 0; top: 0` pins the fixed-width page before the transform: in a right-to-left document a
 * fixed-width body is otherwise laid out against the right edge, and an Arabic certificate would be pushed 77 px right
 * (found in the Phase 1B cloud test).
 */
export function previewFrameCss(orientation: 'landscape' | 'portrait'): string {
  const page = A4[orientation];
  const scale = Math.min((PREVIEW_SIZE.width - 48) / page.w, (PREVIEW_SIZE.height - 48) / page.h);
  const x = (PREVIEW_SIZE.width - page.w * scale) / 2;
  const y = (PREVIEW_SIZE.height - page.h * scale) / 2;
  return (
    `html{background:linear-gradient(135deg,#f7f4f2,#fff1ec)!important;width:${PREVIEW_SIZE.width}px;` +
    `height:${PREVIEW_SIZE.height}px;overflow:hidden}` +
    `body{position:absolute!important;left:0!important;top:0!important;width:${page.w}px!important;` +
    `height:${page.h}px!important;margin:0!important;transform-origin:0 0;` +
    `transform:translate(${x}px,${y}px) scale(${scale});box-shadow:0 6px 24px rgba(15,18,23,.18);background:#fff}`
  );
}

/** The screenshot request: the certificate HTML as for the PDF (print media, its ready signal), in the frame. */
export function previewScreenshotOptions(html: string, orientation: 'landscape' | 'portrait') {
  return {
    html,
    viewport: { width: PREVIEW_SIZE.width, height: PREVIEW_SIZE.height, deviceScaleFactor: 1 },
    emulateMediaType: 'print',
    gotoOptions: { waitUntil: 'load' as const, timeout: RENDER_TIMEOUT_MS },
    waitForSelector: { selector: 'body[data-ready], body[data-render-failed]', timeout: RENDER_TIMEOUT_MS },
    addStyleTag: [{ content: previewFrameCss(orientation) }],
    screenshotOptions: { type: 'png' as const },
    rejectResourceTypes: ['media', 'websocket', 'eventsource', 'xhr', 'fetch', 'manifest', 'texttrack'] as (
      | 'media'
      | 'websocket'
      | 'eventsource'
      | 'xhr'
      | 'fetch'
      | 'manifest'
      | 'texttrack'
    )[],
    // The image shows the certificate: never kept in Browser Run's response cache.
    cacheTTL: 0,
  };
}

export type PreviewOutcome =
  | 'stored'
  | 'browser.unavailable'
  | 'browser.rate_limited'
  | 'browser.quota_exhausted'
  | 'render.failed'
  | 'image.invalid'
  | 'storage.failed'
  | 'storage.integrity_failed'
  | 'record.refused'
  | 'record.failed';

export interface PreviewBrowser {
  quickAction(action: 'screenshot', options: ReturnType<typeof previewScreenshotOptions>): Promise<Response>;
}

export interface PreviewDependencies {
  browser: PreviewBrowser;
  bucket: R2Bucket;
  /** The general `ims_app` connection (INSERT on certificate_preview_images only). */
  db: { transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> };
  now: () => Date;
  /** Waits (bounded by PREVIEW_SPACING_MS); injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface PreviewInput {
  certificateId: string;
  /** The issued PDF the image shows (the row is accepted only while it is the certificate's current PDF). */
  pdfSha256: string;
  html: string;
  orientation: 'landscape' | 'portrait';
  /** When the PDF's Browser Run request ended. */
  pdfRenderedAt: Date;
}

/** A PNG of exactly 1200 × 627 (signature and IHDR), within the stored size bounds. */
export function isPreviewPng(bytes: Uint8Array): boolean {
  if (bytes.length < MIN_IMAGE_BYTES || bytes.length > MAX_IMAGE_BYTES) return false;
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!signature.every((b, i) => bytes[i] === b)) return false;
  if (String.fromCharCode(...bytes.slice(12, 16)) !== 'IHDR') return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(16) === PREVIEW_SIZE.width && view.getUint32(20) === PREVIEW_SIZE.height;
}

export const previewImageKey = (certificateId: string, now: Date) =>
  `${CERTIFICATE_PDF_PREFIX}${certificateId}/preview-${uuidV7(now)}.png`;

/**
 * Renders, stores and records the preview image of an issued certificate's PDF. Never throws: the certificate is
 * already issued, and a missing image only means the generic link preview is used. An object stored but not recorded
 * (the record refused or failed) stays private and unreferenced: it is never served (the endpoint reads only recorded
 * rows) and never deleted here, like an unreferenced PDF.
 */
export async function generateAndRecordPreview(
  deps: PreviewDependencies,
  input: PreviewInput,
): Promise<PreviewOutcome> {
  try {
    const wait = PREVIEW_SPACING_MS - (deps.now().getTime() - input.pdfRenderedAt.getTime());
    if (wait > 0)
      await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(Math.min(wait, PREVIEW_SPACING_MS));

    let response: unknown;
    try {
      response = await deps.browser.quickAction('screenshot', previewScreenshotOptions(input.html, input.orientation));
    } catch {
      return 'browser.unavailable';
    }
    if (!(response instanceof Response)) return 'browser.unavailable';
    if (response.status === 429) {
      const body = await response.text().catch(() => '');
      return /time limit/i.test(body) ? 'browser.quota_exhausted' : 'browser.rate_limited';
    }
    if (response.status >= 500) return 'browser.unavailable';
    if (!response.ok) return 'render.failed';
    if (!(response.headers.get('content-type') ?? '').toLowerCase().startsWith('image/png')) return 'image.invalid';
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!isPreviewPng(bytes)) return 'image.invalid';

    const key = previewImageKey(input.certificateId, deps.now());
    const sha256 = await sha256Hex(bytes);
    try {
      const stored = await deps.bucket.put(key, bytes, {
        onlyIf: new Headers({ 'If-None-Match': '*' }), // never overwrite
        sha256,
        httpMetadata: { contentType: 'image/png' },
        customMetadata: { certificateId: input.certificateId, sha256 },
      });
      if (stored === null) return 'storage.failed';
      const head = await deps.bucket.head(key);
      const checksum = head?.checksums.sha256;
      const storedHash = checksum
        ? [...new Uint8Array(checksum)].map((b) => b.toString(16).padStart(2, '0')).join('')
        : null;
      if (!head || head.size !== bytes.length || storedHash !== sha256) return 'storage.integrity_failed';
    } catch {
      return 'storage.failed';
    }

    try {
      await deps.db.transaction({ type: 'System', id: null }, (tx) =>
        tx.query(
          `INSERT INTO certificate_preview_images (id, certificate_id, pdf_sha256, storage_key, image_sha256,
                                                   image_size_bytes, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [uuidV7(deps.now()), input.certificateId, input.pdfSha256, key, sha256, bytes.length, deps.now()],
        ),
      );
    } catch (error) {
      // The guard refuses a row for a PDF that is no longer the certificate's current one (revoked or reissued meanwhile).
      return (error as { code?: string }).code === '23001' ? 'record.refused' : 'record.failed';
    }
    return 'stored';
  } catch {
    return 'render.failed';
  }
}
