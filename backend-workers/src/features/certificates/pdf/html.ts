import { Buffer } from 'node:buffer';
import {
  certificateFonts,
  FIT_TO_PAGE_SOURCE,
  renderCertificateMarkup,
  type CertificateRenderInput,
} from '@ims/certificate-renderer';
import type { CertificateSettings } from '../../../domain/certificateTemplate';
import { fontFormat, type CertificateAssetSource } from './assets';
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

/** The page script: fit the content to the page once the embedded fonts are ready, then mark the page ready. */
const FIT_SCRIPT = `(function () {
  var fit = ${FIT_TO_PAGE_SOURCE};
  var done = function () {
    fit(document.querySelector('[data-certificate-content]'));
    document.body.setAttribute('data-ready', '1');
  };
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(done, done);
  else done();
})();`;

export async function buildCertificateHtml(
  snapshot: CertificateSnapshot,
  settings: CertificateSettings,
  assets: CertificateAssetSource,
): Promise<string> {
  const faces: string[] = [];
  for (const font of certificateFonts(settings)) {
    for (const weight of [400, 700] as const) {
      const bytes = await assets.font(font.id, weight);
      const format = bytes ? fontFormat(bytes) : null;
      if (!bytes || !format) throw new CertificatePdfError('assets.font_unavailable', `${font.id} ${weight}`);
      faces.push(
        `@font-face{font-family:'${font.family}';font-style:normal;font-weight:${weight};font-display:block;` +
          `src:url(data:${format.mime};base64,${base64(bytes)}) format('${format.format}');}`,
      );
    }
  }

  let logo: string | null = null;
  if (settings.logo.source === 'default') {
    const bytes = await assets.defaultLogo();
    if (!bytes) throw new CertificatePdfError('assets.image_unavailable', 'default logo');
    logo = dataUri({ contentType: 'image/png', bytes });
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

  const scriptHash = await sha256Base64(FIT_SCRIPT);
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
