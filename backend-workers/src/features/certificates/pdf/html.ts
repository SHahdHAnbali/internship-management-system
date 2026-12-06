import { Buffer } from 'node:buffer';
import {
  CERTIFICATE_READY_SOURCE,
  certificateFonts,
  FIT_TO_PAGE_SOURCE,
  renderCertificateMarkup,
  type CertificateRenderInput,
} from '@ims/certificate-renderer';
import { DEFAULT_CERTIFICATE_SETTINGS, type CertificateSettings } from '../../../domain/certificateTemplate';
import type { CertificateAssetSource } from './assets';
import { CertificatePdfError } from './errors';
import { GRADE_LABELS, type CertificateImage, type CertificateSnapshot } from './snapshot';

/**
 * Certificates Phase 2D: the self-contained HTML page of one certificate, for Browser Run. The certificate itself is the
 * template editor's component (shared renderer): this module adds only the page frame: the A4 page size, the embedded
 * fonts, the content security policy and the fit-to-page script. Every resource is a `data:` URI; the policy forbids
 * any other source, and the only script is the fixed fit script, allowed by its hash. Text values are escaped by React.
 */
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const dataUri = (image: CertificateImage) => `data:${image.contentType};base64,${base64(image.bytes)}`;

/** How long the page waits for its images to decode before failing (below Browser Run's 30 s render timeout). */
const IMAGE_READY_TIMEOUT_MS = 20_000;

/**
 * The page script: once the embedded fonts are ready, wait for every image to decode and the HR signature to be laid
 * out, fit the content to the page and mark it ready; or fail the page (Phase 5.1.1, M1: see the shared ready.ts).
 */
const FIT_SCRIPT = `(function () {
  var fit = ${FIT_TO_PAGE_SOURCE};
  var ready = ${CERTIFICATE_READY_SOURCE};
  var done = function () {
    ready(document, fit, ${IMAGE_READY_TIMEOUT_MS});
  };
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(done, done);
  else done();
})();`;

/**
 * Renders a small synthetic certificate once, synchronously, so the renderer's code is compiled before the first real
 * certificate (measured in workerd: about 17 ms the first time, 1–2 ms afterwards). Called at module load (below): the
 * live Phase 2E.2 tests showed Worker startup is not charged to the request's CPU (docs/certificate-lifecycle.md). Uses
 * no I/O, no randomness and no real data.
 */
export function warmUpCertificateRenderer(settings: CertificateSettings): void {
  renderCertificateMarkup({
    settings,
    images: { logo: null, signature: null },
    data: {
      traineeName: 'Warm-up',
      field: 'Warm-up',
      university: 'Warm-up',
      periodStart: '2026-01-01',
      periodEnd: '2026-01-02',
      totalHours: 1,
      trainerName: 'Warm-up',
      grade: 'Good',
      trainerComment: 'Warm-up',
    },
    verification: {
      modules: Array.from({ length: 21 }, (_, y) => Array.from({ length: 21 }, (_, x) => (x + y) % 2 === 0)),
    },
  });
}

/**
 * Certificates Phase 2E (CPU on Workers Free): the static, public assets of the page are prepared once per isolate:
 * each embedded font face (its finished `@font-face` rules) and the default logo's data URI. They hold no certificate
 * data: the trainee's values, the uploaded logo and the signature are never cached. The assets are bundled with the
 * Worker (assets.ts), so they cannot change while an isolate lives. A missing font is never cached.
 */
const fontFaceCache = new Map<string, string>();
let defaultLogoCache: string | null = null;
let scriptHashCache: Promise<string> | null = null;

/** Empties the per-isolate asset caches (tests). */
export function resetCertificateAssetCache(): void {
  fontFaceCache.clear();
  defaultLogoCache = null;
}

/**
 * The font faces the certificate actually draws: the heading font only bold (the title and the trainee's name are
 * weight 700), the body font regular and bold (its 600 labels use the bold face). A face it never draws is not embedded.
 */
export function certificateFontFaces(
  settings: CertificateSettings,
): { id: string; family: string; weight: 400 | 700 }[] {
  const families = new Map(certificateFonts(settings).map((f) => [f.id, f.family]));
  const { headingFont, bodyFont } = settings.typography;
  const faces = new Map<string, { id: string; family: string; weight: 400 | 700 }>();
  const add = (id: string, weight: 400 | 700) =>
    faces.set(`${id}/${weight}`, { id, family: families.get(id)!, weight });
  for (const id of [bodyFont.en, bodyFont.ar]) {
    add(id, 400);
    add(id, 700);
  }
  for (const id of [headingFont.en, headingFont.ar]) add(id, 700);
  return [...faces.values()];
}

function fontFace(assets: CertificateAssetSource, face: { id: string; family: string; weight: 400 | 700 }): string {
  const key = `${face.id}/${face.weight}`;
  const cached = fontFaceCache.get(key);
  if (cached) return cached;
  const files = assets.font(face.id, face.weight);
  if (!files) throw new CertificatePdfError('assets.font_unavailable', key);
  const rule = files
    .map(
      (file) =>
        `@font-face{font-family:'${face.family}';font-style:normal;font-weight:${face.weight};font-display:block;` +
        `src:url(data:font/woff2;base64,${file.base64}) format('woff2');unicode-range:${file.unicodeRange};}`,
    )
    .join('\n');
  fontFaceCache.set(key, rule);
  return rule;
}

export async function buildCertificateHtml(
  snapshot: CertificateSnapshot,
  settings: CertificateSettings,
  assets: CertificateAssetSource,
): Promise<string> {
  const faces: string[] = [];
  for (const face of certificateFontFaces(settings)) faces.push(fontFace(assets, face));

  let logo: string | null = null;
  if (settings.logo.source === 'default') {
    if (!defaultLogoCache) {
      const base64Png = assets.defaultLogoPngBase64();
      if (!base64Png) throw new CertificatePdfError('assets.image_unavailable', 'default logo');
      defaultLogoCache = `data:image/png;base64,${base64Png}`;
    }
    logo = defaultLogoCache;
  } else if (settings.logo.source === 'uploaded' && snapshot.logo) {
    logo = dataUri(snapshot.logo);
  }

  const language = snapshot.language;
  const d = snapshot.data;
  const input: CertificateRenderInput = {
    settings,
    images: { logo, signature: snapshot.signature ? dataUri(snapshot.signature) : null },
    data: {
      traineeName: d.traineeName,
      field: d.field,
      university: d.university,
      periodStart: d.startDate,
      periodEnd: d.endDate,
      totalHours: d.agreedHours,
      trainerName: d.finalMentorName,
      grade: d.grade === null ? null : GRADE_LABELS[d.grade][language],
      trainerComment: d.mentorComment.trim(),
    },
    verification: snapshot.verification,
  };
  const markup = renderCertificateMarkup(input);

  const scriptHash = await (scriptHashCache ??= sha256Base64(FIT_SCRIPT));
  const policy = [
    "default-src 'none'",
    'img-src data:',
    'font-src data:',
    "style-src 'unsafe-inline'",
    `script-src 'sha256-${scriptHash}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  const orientation = settings.layout.orientation;
  return `<!doctype html>
<html lang="${language}" dir="${language === 'ar' ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<style>
${faces.join('\n')}
@page{size:A4 ${orientation};margin:0}
html,body{margin:0;padding:0;background:#ffffff}
*{box-sizing:border-box}
[data-testid=certificate]{-webkit-print-color-adjust:exact;print-color-adjust:exact}
</style>
</head>
<body>${markup}<script>${FIT_SCRIPT}</script></body>
</html>`;
}

async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Buffer.from(digest).toString('base64');
}

// Certificates Phase 2E: the renderer is compiled at module load (Worker startup), not by the first certificate: one
// synthetic render of the default template, without I/O or real data (measured live: the first page then costs what a
// warm one does). It never prevents the module from loading.
try {
  warmUpCertificateRenderer(DEFAULT_CERTIFICATE_SETTINGS);
} catch {
  // a warm-up failure only costs the first certificate the compilation time
}
