import { CertificatePdfError } from './errors';
import { checkPdf, type PdfFacts, type RequiredImages } from './pdfCheck';

/**
 * Certificates Phase 2D: PDF rendering with Cloudflare Browser Run (Free plan, C53) through the Workers `browser`
 * binding's PDF quick action (`env.BROWSER.quickAction('pdf', …)`, compatibility date 2026-03-24 or later; no API token).
 * Contract (the runtime's own type definitions, `wrangler types` 4.153 for compatibility date 2026-10-01, `BrowserRun`):
 * `quickAction(action: 'pdf', options: BrowserRunPDFOptions): Promise<Response>`: 200 with `application/pdf`, or a
 * `BrowserRunErrorResponse` JSON (`{ success: false, errors: [{ message, code?, ... }] }`) with status 400, 422, 429, 500
 * or 503; `X-Browser-Ms-Used` when the status is below 500. This adapter accepts only a PDF `Response` and maps
 * everything else (a thrown call included) to a structured failure. One call per invocation: retries are the caller's.
 *
 * The binding is not configured yet (wrangler.jsonc): adding it, and verifying the call live, belong to the activation.
 * `BrowserRunBinding` is the subset of the runtime's `BrowserRun` type this adapter uses (the binding is assignable to it).
 */
export interface BrowserRunBinding {
  quickAction(action: 'pdf', options: CertificatePdfRequest): Promise<Response>;
}

/** The PDF request this adapter sends: a subset of the runtime's `BrowserRunPDFOptions` (checked against it). */
export interface CertificatePdfRequest {
  html: string;
  pdfOptions: {
    format: 'a4';
    landscape: boolean;
    printBackground: boolean;
    preferCSSPageSize: boolean;
    margin: { top: string; right: string; bottom: string; left: string };
  };
  gotoOptions: { waitUntil: 'load'; timeout: number };
  waitForSelector: { selector: string; timeout: number };
  rejectResourceTypes: ('media' | 'websocket' | 'eventsource' | 'xhr' | 'fetch' | 'manifest' | 'texttrack')[];
  cacheTTL: number;
}

export interface RenderedPdf extends PdfFacts {
  bytes: Uint8Array;
  /** Browser time used, from `X-Browser-Ms-Used`, when reported. */
  browserMs: number | null;
}

const RENDER_TIMEOUT_MS = 30_000;

export function pdfOptions(html: string, orientation: 'landscape' | 'portrait'): CertificatePdfRequest {
  return {
    html,
    pdfOptions: {
      format: 'a4',
      landscape: orientation === 'landscape',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0', right: '0', bottom: '0', left: '0' },
    },
    gotoOptions: { waitUntil: 'load', timeout: RENDER_TIMEOUT_MS },
    // The page marks itself ready once its embedded fonts are loaded, every image has decoded and the HR signature is
    // laid out (Phase 5.1.1, M1: ready.ts), or failed at once (no waiting out the timeout); a failed page has no
    // certificate left on it, so its PDF is refused by checkPdf (pdf.invalid), never stored as a certificate.
    waitForSelector: { selector: 'body[data-ready], body[data-render-failed]', timeout: RENDER_TIMEOUT_MS },
    // Defence in depth with the page's content security policy: no network resource is ever needed.
    rejectResourceTypes: ['media', 'websocket', 'eventsource', 'xhr', 'fetch', 'manifest', 'texttrack'],
    // A certificate PDF is private: never kept in Browser Run's response cache (the default keeps it 5 s).
    cacheTTL: 0,
  };
}

export async function renderPdf(
  browser: BrowserRunBinding,
  html: string,
  orientation: 'landscape' | 'portrait',
  now: Date,
  images: RequiredImages,
): Promise<RenderedPdf> {
  let response: unknown;
  try {
    response = await browser.quickAction('pdf', pdfOptions(html, orientation));
  } catch {
    throw new CertificatePdfError('browser.unavailable', 'quick action failed');
  }
  if (!(response instanceof Response)) throw new CertificatePdfError('browser.unavailable', 'unexpected result');

  const used = Number(response.headers.get('x-browser-ms-used'));
  const browserMs = Number.isFinite(used) && response.headers.has('x-browser-ms-used') ? used : null;
  if (response.status === 429) {
    const body = await response.text().catch(() => '');
    const retryAfter = Number(response.headers.get('retry-after'));
    // The daily Free allowance (10 browser-minutes) resets at the next UTC day; the request rate limit after Retry-After.
    if (/time limit/i.test(body)) {
      const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      throw new CertificatePdfError(
        'browser.quota_exhausted',
        'daily browser time',
        Math.ceil((nextDay - now.getTime()) / 1000),
      );
    }
    throw new CertificatePdfError('browser.rate_limited', 'too many requests', retryAfter > 0 ? retryAfter : 10);
  }
  if (response.status >= 500) throw new CertificatePdfError('browser.unavailable', `status ${response.status}`);
  if (!response.ok) throw new CertificatePdfError('render.failed', `status ${response.status}`);

  if (!(response.headers.get('content-type') ?? '').toLowerCase().startsWith('application/pdf')) {
    throw new CertificatePdfError('pdf.invalid', 'not a PDF response');
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, browserMs, ...(await checkPdf(bytes, orientation, images)) };
}
