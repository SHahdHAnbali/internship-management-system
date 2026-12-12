/**
 * The link preview of a certificate's public verification page (Open Graph; owner decisions OG-1 to OG-6, 2026-12-12),
 * served by the Pages Function `functions/c/[code].ts` to every client of `/c/:code` (LinkedIn's crawler runs no
 * JavaScript). Pages-side only: the public verification API stays the only source of truth.
 *
 * - **Only a Public, Valid certificate** gets a preview: the API must answer 200 with `state: 'valid'` and exactly the
 *   approved public URL of that code (AD-75 C13). Everything else (Invalid, Private, unknown, malformed code, an API
 *   error, a timeout, an unexpected answer) gets the page's own HTML unchanged: fail closed, and Private and unknown stay
 *   indistinguishable (C11).
 * - **Generic content (OG-1):** a fixed title and description, the canonical URL and one shared branded image (OG-2);
 *   never a name, field, date, grade, comment, identifier or the verification code in the text.
 * - **Language (OG-3):** the certificate's own language from the API (`ar` or `en`); English for anything else.
 * - The page is never stored by browsers or Cloudflare (`no-store`), so each request reads the current state; previews
 *   already fetched by LinkedIn or others are beyond IMS's control (OG-5).
 */
export const CERTIFICATE_URL_BASE = 'https://progineer-ims.pages.dev/c/';
export const PREVIEW_IMAGE_URL = 'https://progineer-ims.pages.dev/brand/certificate-og.png';
export const PREVIEW_IMAGE_SIZE = { width: 1200, height: 627 } as const;
/** How long the verification check may take before the page is served without a preview. */
export const API_TIMEOUT_MS = 3000;

/** The verification code's form (26 characters, Crockford base 32, as issued). */
const VERIFICATION_CODE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const TEXTS = {
  en: {
    title: 'Verified Training Certificate — ProGineer Technologies',
    description:
      'Verify the authenticity of this internship certificate issued by ProGineer Technologies.',
    imageAlt: 'ProGineer Technologies training certificate',
    locale: 'en_US',
  },
  ar: {
    title: 'شهادة تدريب موثّقة — ProGineer Technologies',
    description: 'تحقق من صحة شهادة التدريب الصادرة عن ProGineer Technologies.',
    imageAlt: 'شهادة تدريب من ProGineer Technologies',
    locale: 'ar_AR',
  },
} as const;

export interface CertificatePreview {
  url: string;
  language: keyof typeof TEXTS;
}

/** The preview a verification answer allows, or null (fail closed). */
export function previewFor(code: string, answer: unknown): CertificatePreview | null {
  if (!VERIFICATION_CODE.test(code) || typeof answer !== 'object' || answer === null) return null;
  const { state, code: answered, url, language } = answer as Record<string, unknown>;
  if (state !== 'valid' || answered !== code || url !== `${CERTIFICATE_URL_BASE}${code}`)
    return null;
  return { url, language: language === 'ar' || language === 'en' ? language : 'en' };
}

const escapeAttribute = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

/** The `<meta>` tags of a preview, every value escaped. */
export function openGraphTags(preview: CertificatePreview): string {
  const text = TEXTS[preview.language];
  const tags: [string, string, string][] = [
    ['property', 'og:type', 'website'],
    ['property', 'og:url', preview.url],
    ['property', 'og:title', text.title],
    ['property', 'og:description', text.description],
    ['property', 'og:image', PREVIEW_IMAGE_URL],
    ['property', 'og:image:width', String(PREVIEW_IMAGE_SIZE.width)],
    ['property', 'og:image:height', String(PREVIEW_IMAGE_SIZE.height)],
    ['property', 'og:image:alt', text.imageAlt],
    ['property', 'og:locale', text.locale],
    ['name', 'twitter:card', 'summary_large_image'],
  ];
  return tags
    .map(([kind, key, value]) => `<meta ${kind}="${key}" content="${escapeAttribute(value)}" />`)
    .join('');
}

export interface PageDependencies {
  /** The page's own HTML (the SPA's `index.html`, with its usual headers). */
  page(): Promise<Response>;
  /** The existing public verification API. */
  verify(code: string, signal: AbortSignal): Promise<Response>;
  /** Adds the tags at the end of `<head>` (HTMLRewriter in the Pages runtime). */
  inject(page: Response, tags: string): Response;
}

/** The HTML of `/c/:code`: the page itself, with a preview only for a Public, Valid certificate. */
export async function certificatePage(code: string, deps: PageDependencies): Promise<Response> {
  const [page, preview] = await Promise.all([deps.page(), checkedPreview(code, deps)]);
  const served = preview && page.ok ? deps.inject(page, openGraphTags(preview)) : page;
  const headers = new Headers(served.headers);
  headers.set('Cache-Control', 'no-store');
  headers.delete('Content-Length'); // the injected tags change the length
  headers.delete('ETag');
  return new Response(served.body, { status: served.status, headers });
}

async function checkedPreview(code: string, deps: PageDependencies) {
  if (!VERIFICATION_CODE.test(code)) return null; // never asks for a malformed code
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const answer = await Promise.race([
      deps.verify(code, controller.signal),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () => reject(new Error('timeout'))),
      ),
    ]);
    if (answer.status !== 200) return null;
    return previewFor(code, await answer.json());
  } catch {
    return null; // an unreachable, slow or broken check never gives a preview (nothing logged)
  } finally {
    clearTimeout(timer);
  }
}
