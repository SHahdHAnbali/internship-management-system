import jsQR from 'jsqr';
import { sqlState, type Queryable } from '../../../db';
import { uuidV7 } from '../../../domain/uuid';
import { verificationUrl } from '../../../domain/verificationCode';
import { decodePng } from './pngPixels';
import { isPreviewPng, PREVIEW_SIZE, PREVIEW_SPACING_MS, previewImageKey } from './previewImage';
import { CERTIFICATE_PDF_PREFIX, sha256Hex } from './storage';

/**
 * The LinkedIn preview image of ONE certificate issued before preview images existed (owner request 2026-12-13), made
 * once from its original, already-issued PDF: never a new PDF, never an issuance, correction, e-mail or lifecycle
 * event, and the certificate row is never written. Two separate one-time actions, both off unless the issuer's
 * `PREVIEW_BACKFILL` secret names them:
 *
 * - `prepare:<certificateId>:<attempt>`: the certificate must be Valid, Public and A4 landscape. Its stored PDF is read
 *   from private R2 and checked against the recorded size and SHA-256, rendered by pdf.js inside Browser Run to a
 *   1200 × 627 PNG, and the FINAL PNG is decoded here: it must show the certificate's own verification QR exactly.
 *   The PNG is stored privately (If-None-Match, R2 SHA-256 checked by `head`). Nothing is recorded in the database, so
 *   the public image endpoint cannot serve it: the owner reviews it first.
 * - `confirm:<certificateId>:<attempt>`: after that review, records the prepared image (one row of the insert-only
 *   `certificate_preview_images`) if the certificate is still Valid and Public with the same PDF, the object is
 *   unchanged and no image is recorded yet (under a transaction-level advisory lock; the table's guard checks again).
 *
 * Each action runs at most once per attempt number: its first step creates a private marker object
 * (`certificates/<id>/preview-<action>-<attempt>.json`, If-None-Match) that a later scheduled run finds, so a failure
 * is never retried automatically; a new attempt needs a new number (owner decision). The marker holds outcome codes,
 * hashes, sizes and the image key only: never a name or a verification code. Nothing here logs a value.
 */

export type BackfillAction = 'prepare' | 'confirm';
export interface BackfillGate {
  action: BackfillAction;
  certificateId: string;
  attempt: number;
}

export type BackfillOutcome =
  | 'prepared'
  | 'confirmed'
  | 'backfill.gate_invalid'
  | 'backfill.deferred'
  | 'backfill.already_attempted'
  | 'backfill.not_eligible'
  | 'backfill.preview_exists'
  | 'backfill.not_prepared'
  | 'backfill.source_missing'
  | 'backfill.source_mismatch'
  | 'browser.unavailable'
  | 'browser.rate_limited'
  | 'browser.quota_exhausted'
  | 'render.failed'
  | 'image.invalid'
  | 'image.qr_mismatch'
  | 'storage.failed'
  | 'storage.integrity_failed'
  | 'record.refused'
  | 'record.failed';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The gate, or null (anything not exactly `prepare|confirm:<uuid>:<1–99>` does nothing). */
export function parseBackfillGate(value: string | undefined): BackfillGate | null {
  const match = /^(prepare|confirm):([0-9a-f-]{36}):([1-9][0-9]?)$/.exec(value?.trim() ?? '');
  if (!match || !UUID.test(match[2]!)) return null;
  return { action: match[1] as BackfillAction, certificateId: match[2]!, attempt: Number(match[3]) };
}

export const backfillMarkerKey = (gate: BackfillGate) =>
  `${CERTIFICATE_PDF_PREFIX}${gate.certificateId}/preview-${gate.action}-${gate.attempt}.json`;

/** pdf.js 4.10.38 (`pdf.min.mjs` and `pdf.worker.min.mjs`), as source text: bundled into the issuer only. */
export interface PdfjsSources {
  library: string;
  worker: string;
}

/** The issuer's Browser Run binding, as this capture uses it. */
export interface BackfillBrowser {
  quickAction(action: 'screenshot', options: ReturnType<typeof backfillScreenshotOptions>): Promise<Response>;
}

export interface BackfillDependencies {
  browser: BackfillBrowser;
  bucket: R2Bucket;
  /** The issuer's `ims_app` connection (SELECT, and INSERT on certificate_preview_images only). */
  db: Queryable & {
    transaction<T>(actor: { type: 'System'; id: null }, work: (tx: Queryable) => Promise<T>): Promise<T>;
  };
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
  pdfjs: PdfjsSources;
}

interface PrepareMarker {
  state: 'started' | 'prepared' | 'failed';
  outcome?: BackfillOutcome;
  pdfSha256?: string;
  imageKey?: string;
  imageSha256?: string;
  imageSize?: number;
  at: string;
}

/** A4 in PDF points; Chrome rounds slightly (pdfCheck.ts uses the same tolerance). */
const A4_LANDSCAPE = { w: 841.89, h: 595.28, tolerance: 2 };
const RENDER_TIMEOUT_MS = 30_000;
const READY = 'canvas[data-ready]';

/**
 * The page Browser Run captures: the PDF (base64) and pdf.js as inert text, loaded from blob URLs, so the page needs
 * no network at all (its CSP allows nothing else). The canvas is marked ready only after a one-page A4 landscape PDF
 * was rendered completely; on any failure a visible message appears and the ready marker never does, so the capture
 * times out and fails (fail closed). The certificate is fitted whole inside the 1200 × 627 frame (contain), as the
 * issuance's own preview (previewImage.ts) frames the HTML.
 */
export function buildPdfjsPreviewPage(pdf: Uint8Array, pdfjs: PdfjsSources): string {
  // The sources sit inside <script type="text/plain">: a closing tag in them would end it early.
  if (/<\/script/i.test(pdfjs.library) || /<\/script/i.test(pdfjs.worker))
    throw new Error('pdf.js source not embeddable');
  let binary = '';
  for (let i = 0; i < pdf.length; i += 0x8000) binary += String.fromCharCode(...pdf.subarray(i, i + 0x8000));
  const { width, height } = PREVIEW_SIZE;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; worker-src blob:; style-src 'unsafe-inline'; font-src data: blob:; img-src data: blob:">
<style>html{background:linear-gradient(135deg,#f7f4f2,#fff1ec);width:${width}px;height:${height}px;margin:0;overflow:hidden}
body{margin:0;width:${width}px;height:${height}px}canvas{position:absolute;box-shadow:0 6px 24px rgba(15,18,23,.18);background:#fff}
#failed{position:absolute;left:0;top:0;padding:8px;background:#c00;color:#fff;font:14px sans-serif}</style></head><body>
<script type="text/plain" id="pdf">${btoa(binary)}</script>
<script type="text/plain" id="lib">${pdfjs.library}</script>
<script type="text/plain" id="wrk">${pdfjs.worker}</script>
<script type="module">
const text = (id) => document.getElementById(id).textContent;
const url = (id) => URL.createObjectURL(new Blob([text(id)], { type: 'text/javascript' }));
try {
  const pdfjs = await import(url('lib'));
  pdfjs.GlobalWorkerOptions.workerSrc = url('wrk');
  const data = Uint8Array.from(atob(text('pdf')), (c) => c.charCodeAt(0));
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false }).promise;
  if (doc.numPages !== 1) throw new Error('not one page');
  const page = await doc.getPage(1);
  const v1 = page.getViewport({ scale: 1 });
  if (Math.abs(v1.width - ${A4_LANDSCAPE.w}) > ${A4_LANDSCAPE.tolerance} || Math.abs(v1.height - ${A4_LANDSCAPE.h}) > ${A4_LANDSCAPE.tolerance}) throw new Error('not A4 landscape');
  const vp = page.getViewport({ scale: Math.min(${width - 48} / v1.width, ${height - 48} / v1.height) });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  c.style.left = Math.round((${width} - c.width) / 2) + 'px'; c.style.top = Math.round((${height} - c.height) / 2) + 'px';
  document.body.append(c);
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  c.dataset.ready = '1';
} catch (e) {
  const d = document.createElement('div'); d.id = 'failed'; d.textContent = 'Preview failed'; document.body.append(d);
}
</script></body></html>`;
}

/**
 * The capture: the page above, the preview size, PNG. No `rejectResourceTypes` (unlike the issuance's preview): the
 * page loads pdf.js and its worker from blob URLs, and its own CSP already forbids every network request.
 */
export function backfillScreenshotOptions(html: string) {
  return {
    html,
    viewport: { width: PREVIEW_SIZE.width, height: PREVIEW_SIZE.height, deviceScaleFactor: 1 },
    gotoOptions: { waitUntil: 'load' as const, timeout: RENDER_TIMEOUT_MS },
    waitForSelector: { selector: READY, timeout: RENDER_TIMEOUT_MS, visible: true as const },
    screenshotOptions: { type: 'png' as const },
    cacheTTL: 0,
  };
}

/** The final PNG: valid, exactly the preview size, not blank, and showing exactly `expectedQr`. */
export async function checkFinalPng(bytes: Uint8Array, expectedQr: string): Promise<BackfillOutcome | null> {
  if (!isPreviewPng(bytes)) return 'image.invalid';
  let image;
  try {
    image = await decodePng(bytes);
  } catch {
    return 'image.invalid';
  }
  if (image.width !== PREVIEW_SIZE.width || image.height !== PREVIEW_SIZE.height) return 'image.invalid';
  let dark = 0;
  for (let i = 0; i < image.rgba.length; i += 4 * 3) {
    if (image.rgba[i]! < 96 && image.rgba[i + 1]! < 96 && image.rgba[i + 2]! < 96) dark++;
  }
  if (dark < 500) return 'image.invalid'; // a blank or background-only capture
  const pixels = new Uint8ClampedArray(image.rgba.buffer, image.rgba.byteOffset, image.rgba.byteLength);
  const found = jsQR(pixels, image.width, image.height, { inversionAttempts: 'dontInvert' });
  return found && found.data === expectedQr ? null : 'image.qr_mismatch';
}

interface CertificateFacts {
  status: string;
  visibility: string | null;
  verification_code: string | null;
  pdf_storage_key: string | null;
  pdf_sha256: string | null;
  pdf_size_bytes: number | null;
  orientation: string | null;
  previews: number;
}

async function certificateFacts(q: Queryable, id: string): Promise<CertificateFacts | null> {
  const { rows } = await q.query<CertificateFacts>(
    `SELECT c.status, c.visibility, c.verification_code, c.pdf_storage_key, c.pdf_sha256, c.pdf_size_bytes,
            c.template_settings -> 'layout' ->> 'orientation' AS orientation,
            (SELECT count(*)::int FROM certificate_preview_images p WHERE p.certificate_id = c.id) AS previews
       FROM certificates c WHERE c.id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

const hexOf = (buffer: ArrayBuffer | undefined) =>
  buffer ? [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('') : null;

async function writeMarker(bucket: R2Bucket, key: string, marker: object, firstTime: boolean): Promise<boolean> {
  const stored = await bucket.put(key, JSON.stringify(marker), {
    ...(firstTime ? { onlyIf: new Headers({ 'If-None-Match': '*' }) } : {}),
    httpMetadata: { contentType: 'application/json' },
  });
  return stored !== null;
}

/** Runs the gated action once. Never throws; never writes the certificate. */
export async function runPreviewBackfill(deps: BackfillDependencies, gate: BackfillGate): Promise<BackfillOutcome> {
  return gate.action === 'prepare' ? prepare(deps, gate) : confirm(deps, gate);
}

async function prepare(deps: BackfillDependencies, gate: BackfillGate): Promise<BackfillOutcome> {
  const markerKey = backfillMarkerKey(gate);
  let facts: CertificateFacts | null;
  try {
    facts = await certificateFacts(deps.db, gate.certificateId);
  } catch {
    return 'record.failed';
  }
  if (
    !facts ||
    facts.status !== 'Valid' ||
    facts.visibility !== 'Public' ||
    facts.orientation !== 'landscape' ||
    !facts.verification_code ||
    !facts.pdf_storage_key ||
    !facts.pdf_sha256 ||
    !facts.pdf_size_bytes
  )
    return 'backfill.not_eligible';
  if (facts.previews > 0) return 'backfill.preview_exists';

  // The one attempt starts here: from now on a later run finds the marker and does nothing.
  const started: PrepareMarker = { state: 'started', pdfSha256: facts.pdf_sha256, at: deps.now().toISOString() };
  try {
    if (!(await writeMarker(deps.bucket, markerKey, started, true))) return 'backfill.already_attempted';
  } catch {
    return 'storage.failed';
  }
  const outcome = await prepareOnce(deps, gate, facts);
  const done: PrepareMarker =
    typeof outcome === 'string'
      ? { state: 'failed', outcome, pdfSha256: facts.pdf_sha256, at: deps.now().toISOString() }
      : {
          state: 'prepared',
          outcome: 'prepared',
          pdfSha256: facts.pdf_sha256,
          ...outcome,
          at: deps.now().toISOString(),
        };
  try {
    await writeMarker(deps.bucket, markerKey, done, false);
  } catch {
    // The image (if any) is stored; without the final marker CONFIRM refuses (not_prepared): a new attempt is needed.
  }
  return typeof outcome === 'string' ? outcome : 'prepared';
}

async function prepareOnce(
  deps: BackfillDependencies,
  gate: BackfillGate,
  facts: CertificateFacts,
): Promise<BackfillOutcome | { imageKey: string; imageSha256: string; imageSize: number }> {
  try {
    // The original PDF, exactly as issued (size and SHA-256 of the bytes against the immutable record).
    let pdf: Uint8Array;
    try {
      const object = await deps.bucket.get(facts.pdf_storage_key!);
      if (!object) return 'backfill.source_missing';
      pdf = new Uint8Array(await object.arrayBuffer());
    } catch {
      return 'storage.failed';
    }
    if (pdf.length !== facts.pdf_size_bytes || (await sha256Hex(pdf)) !== facts.pdf_sha256)
      return 'backfill.source_mismatch';
    if (String.fromCharCode(...pdf.subarray(0, 5)) !== '%PDF-') return 'backfill.source_mismatch';

    // One quick action, spaced from anything this run rendered (Browser Run Free: one every 10 s).
    const options = backfillScreenshotOptions(buildPdfjsPreviewPage(pdf, deps.pdfjs)); // throws only on bad sources
    await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(PREVIEW_SPACING_MS);
    let response: unknown;
    try {
      response = await deps.browser.quickAction('screenshot', options);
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
    const png = new Uint8Array(await response.arrayBuffer());
    const bad = await checkFinalPng(png, verificationUrl(facts.verification_code!));
    if (bad) return bad;

    // Stored privately; not recorded, so nothing can serve it before CONFIRM.
    const imageKey = previewImageKey(gate.certificateId, deps.now());
    const imageSha256 = await sha256Hex(png);
    try {
      const stored = await deps.bucket.put(imageKey, png, {
        onlyIf: new Headers({ 'If-None-Match': '*' }),
        sha256: imageSha256,
        httpMetadata: { contentType: 'image/png' },
      });
      if (stored === null) return 'storage.failed';
      const head = await deps.bucket.head(imageKey);
      if (!head || head.size !== png.length || hexOf(head.checksums.sha256) !== imageSha256)
        return 'storage.integrity_failed';
    } catch {
      return 'storage.failed';
    }
    return { imageKey, imageSha256, imageSize: png.length };
  } catch {
    return 'render.failed';
  }
}

async function confirm(deps: BackfillDependencies, gate: BackfillGate): Promise<BackfillOutcome> {
  let prepared: PrepareMarker | null = null;
  try {
    const object = await deps.bucket.get(backfillMarkerKey({ ...gate, action: 'prepare' }));
    prepared = object ? ((await object.json()) as PrepareMarker) : null;
  } catch {
    return 'storage.failed';
  }
  if (
    !prepared ||
    prepared.state !== 'prepared' ||
    !prepared.imageKey ||
    !prepared.imageSha256 ||
    !prepared.imageSize ||
    !prepared.pdfSha256 ||
    !prepared.imageKey.startsWith(`${CERTIFICATE_PDF_PREFIX}${gate.certificateId}/preview-`)
  )
    return 'backfill.not_prepared';

  const markerKey = backfillMarkerKey(gate);
  try {
    if (!(await writeMarker(deps.bucket, markerKey, { state: 'started', at: deps.now().toISOString() }, true)))
      return 'backfill.already_attempted';
  } catch {
    return 'storage.failed';
  }
  const outcome = await confirmOnce(deps, gate, prepared);
  try {
    await writeMarker(
      deps.bucket,
      markerKey,
      { state: outcome === 'confirmed' ? 'confirmed' : 'failed', outcome, at: deps.now().toISOString() },
      false,
    );
  } catch {
    // The database row (if any) is the record; the marker is only a trace.
  }
  return outcome;
}

async function confirmOnce(
  deps: BackfillDependencies,
  gate: BackfillGate,
  prepared: PrepareMarker,
): Promise<BackfillOutcome> {
  try {
    const head = await deps.bucket.head(prepared.imageKey!);
    if (!head) return 'backfill.not_prepared';
    if (head.size !== prepared.imageSize || hexOf(head.checksums.sha256) !== prepared.imageSha256)
      return 'storage.integrity_failed';
  } catch {
    return 'storage.failed';
  }
  try {
    return await deps.db.transaction({ type: 'System', id: null }, async (tx) => {
      // One confirmation at a time; with the count below, at most one row however many runs overlap.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('ims.certificate_preview_backfill'))");
      const facts = await certificateFacts(tx, gate.certificateId);
      if (
        !facts ||
        facts.status !== 'Valid' ||
        facts.visibility !== 'Public' ||
        facts.pdf_sha256 !== prepared.pdfSha256
      )
        return 'backfill.not_eligible' as const;
      if (facts.previews > 0) return 'backfill.preview_exists' as const;
      const now = deps.now();
      await tx.query(
        `INSERT INTO certificate_preview_images (id, certificate_id, pdf_sha256, storage_key, image_sha256,
                                                 image_size_bytes, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          uuidV7(now),
          gate.certificateId,
          prepared.pdfSha256,
          prepared.imageKey,
          prepared.imageSha256,
          prepared.imageSize,
          now,
        ],
      );
      return 'confirmed' as const;
    });
  } catch (error) {
    return sqlState(error) === '23001' ? 'record.refused' : 'record.failed';
  }
}
