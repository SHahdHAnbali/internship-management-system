import { CertificatePdfError } from './errors';
import { checkPdf, type PdfFacts } from './pdfCheck';

/**
 * Certificates Phase 2D: PDF rendering with Cloudflare Browser Run (Free plan, C53) through the Workers `browser`
 * binding's PDF quick action (`env.BROWSER.quickAction('pdf', …)`, compatibility date 2026-03-24 or later; no API token).
 * The binding's return type and error behaviour are not documented; this adapter accepts only a PDF `Response` and maps
 * everything else to a structured failure. One call per invocation: retries are the caller's decision.
 *
 * The binding is not configured yet (wrangler.jsonc): adding it, and verifying the call live, belong to the activation.
 */
export interface BrowserRunBinding {
  quickAction(action: 'pdf', options: Record<string, unknown>): Promise<Response>;
}

export interface RenderedPdf extends PdfFacts {
  bytes: Uint8Array;
  /** Browser time used, from `X-Browser-Ms-Used`, when reported. */
  browserMs: number | null;
}

const RENDER_TIMEOUT_MS = 30_000;

export function pdfOptions(html: string, orientation: 'landscape' | 'portrait'): Record<string, unknown> {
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
    // The page marks itself ready once its embedded fonts are loaded and the content fits the page.
    waitForSelector: { selector: 'body[data-ready]', timeout: RENDER_TIMEOUT_MS },
    // Defence in depth with the page's content security policy: no network resource is ever needed.
    rejectResourceTypes: ['media', 'websocket', 'eventsource', 'xhr', 'fetch', 'manifest', 'texttrack'],
  };
}

export async function renderPdf(
  browser: BrowserRunBinding,
  html: string,
  orientation: 'landscape' | 'portrait',
  now: Date,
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

  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, browserMs, ...checkPdf(bytes, orientation) };
}
