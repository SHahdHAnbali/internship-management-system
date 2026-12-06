/// <reference types="vite/client" />
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import arMessages from '../../frontend/public/i18n/ar.json';
import enMessages from '../../frontend/public/i18n/en.json';
import {
  ARABIC_FONTS,
  DEFAULT_CERTIFICATE_SETTINGS,
  ENGLISH_FONTS,
  type CertificateSettings,
} from '../src/domain/certificateTemplate';
import { BUNDLED_CERTIFICATE_ASSETS, type CertificateAssetSource } from '../src/features/certificates/pdf/assets';
import { BUNDLED_FONTS } from '../src/features/certificates/pdf/bundled/fonts/index.generated';
import {
  pdfOptions,
  renderPdf,
  type BrowserRunBinding,
  type CertificatePdfRequest,
} from '../src/features/certificates/pdf/browserRun';
import { CertificatePdfError } from '../src/features/certificates/pdf/errors';
import { generateCertificatePdf } from '../src/features/certificates/pdf/generate';
import {
  buildCertificateHtml,
  certificateFontFaces,
  resetCertificateAssetCache,
  warmUpCertificateRenderer,
} from '../src/features/certificates/pdf/html';
import { checkPdf, type RequiredImages } from '../src/features/certificates/pdf/pdfCheck';
import { GRADE_LABELS, validateSnapshot, type CertificateSnapshot } from '../src/features/certificates/pdf/snapshot';
import { CERTIFICATE_PDF_PREFIX, sha256Hex, storeCertificatePdf } from '../src/features/certificates/pdf/storage';
import { createTestApi } from './helpers';
import { buildPdf, solid, type PdfImage } from './pdf-fixtures';
import { buildPng, signaturePng } from './signature-fixtures';
import { decodePng } from '../src/features/certificates/pdf/pngPixels';

/**
 * Certificates Phase 2D: PDF generation and private storage, with synthetic data only. Browser Run and the font files
 * are test doubles; R2 is the test runtime's local bucket (never Production). Nothing here issues a certificate: there
 * is no database, status or e-mail in this code path.
 */
const bucket = (env as unknown as { FILES: R2Bucket }).FILES;
afterEach(() => vi.restoreAllMocks());
// The page builder caches public assets per isolate: every test starts without that cache.
beforeEach(() => resetCertificateAssetCache());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
/** A fake WOFF2 file per font and weight (the browser double never reads it). */
const assets = (missing: string[] = []): CertificateAssetSource & { requested: string[] } => {
  const requested: string[] = [];
  return {
    requested,
    font(id, weight) {
      requested.push(`${id}/${weight}`);
      return missing.includes(id) ? null : [{ unicodeRange: 'U+0000-00FF', base64: btoa(`wOF2${id}${weight}`) }];
    },
    defaultLogoPngBase64() {
      return btoa(String.fromCharCode(...PNG));
    },
  };
};

/** The three preset designs as the editor applies them (frontend PRESET_STYLES). */
function preset(name: 'classic' | 'modern' | 'elegant', orientation: 'landscape' | 'portrait'): CertificateSettings {
  const s = structuredClone(DEFAULT_CERTIFICATE_SETTINGS);
  s.layout.orientation = orientation;
  s.layout.preset = name;
  if (name === 'modern') {
    s.layout.alignment = 'start';
    s.typography.headingFont = { en: 'inter', ar: 'noto-sans-arabic' };
    s.typography.bodyFont = { en: 'inter', ar: 'noto-sans-arabic' };
    s.background = { style: 'tinted' };
    s.border = { style: 'none', width: 'thin' };
  } else if (name === 'elegant') {
    s.layout.detailsLayout = 'list';
    s.typography.headingFont = { en: 'cormorant-garamond', ar: 'amiri' };
    s.typography.bodyFont = { en: 'noto-serif', ar: 'noto-naskh-arabic' };
    s.background = { style: 'pattern' };
    s.border = { style: 'ornate', width: 'medium' };
  }
  return s;
}

/** A 300-character comment with a line break and a paragraph. */
const COMMENT = `${'أ'.repeat(120)}\n${'ب'.repeat(100)}\n\n${'ج'.repeat(77)}`;
const qr = () => ({
  modules: Array.from({ length: 21 }, (_, y) => Array.from({ length: 21 }, (_, x) => (x * 7 + y * 3) % 5 === 0)),
});

function snapshot(overrides: Partial<CertificateSnapshot> = {}, data: Partial<CertificateSnapshot['data']> = {}) {
  return {
    certificateId: crypto.randomUUID(),
    language: 'ar',
    settings: preset('classic', 'landscape'),
    data: {
      traineeName: 'عبد الرحمن بن محمد بن عبد الله الخطيب أبو زيد (تجريبي)',
      university: 'جامعة تجريبية للعلوم والتكنولوجيا التطبيقية',
      field: 'تطوير تطبيقات الويب والهواتف الذكية',
      startDate: '2026-07-01',
      endDate: '2026-08-31',
      agreedHours: 240,
      finalMentorName: 'محمد عبد العزيز إبراهيم الشريف (مرشد تجريبي)',
      grade: 'VeryGood',
      mentorComment: COMMENT,
      ...data,
    },
    logo: null,
    // C8: always a real HR signature version (any valid image here).
    signature: { contentType: 'image/png', bytes: signaturePng(160, 50) },
    verification: qr(),
    ...overrides,
  } satisfies CertificateSnapshot as CertificateSnapshot;
}

/** The HR signature of `snapshot()` and what the PDF check is given for it (Phase 5.1.1-B: the image itself). */
const SIGNATURE = signaturePng(160, 50);
const REQUIRED = { signature: { contentType: 'image/png' as const, bytes: SIGNATURE } };
const signaturePixels = decodePng(SIGNATURE).then((d) => d.rgba);

/** An RGBA PNG of these exact pixels (filter None rows), for a signature version built from known pixels. */
function pngOf(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  return buildPng({ width, height, colorType: 6, raw });
}

/** A Chrome-like PDF (pdf-fixtures.ts) drawing the HR signature of `snapshot()` with its real pixels, plus `extra`. */
async function signed(
  orientation: 'landscape' | 'portrait' = 'landscape',
  pages = 1,
  extra: PdfImage[] = [],
): Promise<Uint8Array> {
  return buildPdf({ orientation, pages, images: [{ width: 160, height: 50, rgba: await signaturePixels }, ...extra] });
}

/** A Browser Run binding double answering `respond` and recording the options it received. */
function browser(respond: () => Response | Promise<Response>): BrowserRunBinding & { calls: CertificatePdfRequest[] } {
  const calls: CertificatePdfRequest[] = [];
  return {
    calls,
    async quickAction(action, options) {
      expect(action).toBe('pdf');
      calls.push(options);
      return respond();
    },
  };
}
const pdfResponse = async (orientation: 'landscape' | 'portrait' = 'landscape') =>
  new Response(await signed(orientation), {
    headers: { 'content-type': 'application/pdf', 'x-browser-ms-used': '1234' },
  });

const objectsOf = async (certificateId: string) =>
  (await bucket.list({ prefix: `${CERTIFICATE_PDF_PREFIX}${certificateId}/` })).objects;

describe('the certificate snapshot', () => {
  it('accepts a complete snapshot, and renders in the certificate’s language', () => {
    const s = snapshot({ language: 'en', settings: { ...preset('modern', 'portrait'), language: 'ar' } });
    expect(validateSnapshot(s)).toMatchObject({
      language: 'en',
      layout: { preset: 'modern', orientation: 'portrait' },
    });
  });

  it('accepts a 300-character comment and refuses 301, a blank comment or a missing required value', () => {
    expect(() => validateSnapshot(snapshot({}, { mentorComment: `  ${'😀'.repeat(300)}\n` }))).not.toThrow();
    const refused = (data: Partial<CertificateSnapshot['data']>, overrides: Partial<CertificateSnapshot> = {}) => {
      try {
        validateSnapshot(snapshot(overrides, data));
        return 'accepted';
      } catch (error) {
        return (error as CertificatePdfError).detail;
      }
    };
    expect(refused({ mentorComment: 'ع'.repeat(301) })).toBe('data.mentorComment.length');
    expect(refused({ mentorComment: ' \n ' })).toBe('data.mentorComment');
    expect(refused({ finalMentorName: '  ' })).toBe('data.finalMentorName'); // the mentor's name is mandatory (C7)
    expect(refused({ university: '' })).toBe('data.university');
    expect(refused({ grade: 'Pass' as never })).toBe('data.grade');
    expect(refused({ endDate: '2026-06-30' })).toBe('data.endDate');
    expect(refused({ agreedHours: 0 })).toBe('data.agreedHours');
    expect(refused({}, { certificateId: 'x' })).toBe('certificateId');
    expect(refused({}, { language: 'bilingual' as never })).toBe('language');
    expect(refused({}, { verification: { modules: [[true]] } })).toBe('verification');
    expect(refused({}, { signature: { contentType: 'image/png', bytes: new Uint8Array([1, 2, 3]) } })).toBe(
      'signature',
    );
    // C8: never an unsigned PDF.
    expect(refused({}, { signature: null as never })).toBe('signature');
    const uploaded = preset('classic', 'landscape');
    uploaded.logo.source = 'uploaded';
    expect(refused({}, { settings: uploaded, logo: null })).toBe('logo');
    expect(refused({ grade: null })).toBe('accepted'); // comment-only: no grade
  });

  it('uses the app’s own R27 grade words in both languages', () => {
    for (const grade of ['Excellent', 'VeryGood', 'Good'] as const) {
      expect(GRADE_LABELS[grade].en).toBe(enMessages.evaluation.grades[grade]);
      expect(GRADE_LABELS[grade].ar).toBe(arMessages.evaluation.grades[grade]);
    }
  });
});

describe('the certificate page (shared renderer)', () => {
  const build = (s: CertificateSnapshot, source = assets()) => buildCertificateHtml(s, validateSnapshot(s), source);

  it('renders the three designs, both orientations and both languages from the editor’s component', async () => {
    for (const name of ['classic', 'modern', 'elegant'] as const) {
      for (const orientation of ['landscape', 'portrait'] as const) {
        for (const language of ['ar', 'en'] as const) {
          const s = snapshot({ language, settings: preset(name, orientation) });
          const html = await build(s);
          const label = `${name} ${orientation} ${language}`;
          expect(html, label).toContain('data-testid="certificate"');
          expect(html, label).toContain(`width:${orientation === 'landscape' ? 1123 : 794}px`);
          expect(html, label).toContain(`dir="${language === 'ar' ? 'rtl' : 'ltr'}"`);
          expect(html, label).toContain(`@page{size:A4 ${orientation};margin:0}`);
          expect(html, label).toContain(language === 'ar' ? 'شهادة إتمام تدريب' : 'Certificate of Training Completion');
          expect(html, label).toContain(s.data.finalMentorName);
          if (name === 'elegant') expect(html, label).toContain('rotate(45deg)'); // its ornate corners
        }
      }
    }
  });

  it('keeps the whole 300-character comment with its line breaks, and shows dynamic values in their own direction', async () => {
    const html = await build(snapshot({ language: 'en' }));
    expect(html).toContain(`white-space:pre-line`);
    expect(html).toContain(`“${COMMENT}”`); // not cut, line breaks kept (C39)
    // Arabic values on an English certificate (C28): as entered, each in its own direction.
    expect(html).toContain('unicode-bidi:plaintext');
    expect(html).toContain('عبد الرحمن بن محمد بن عبد الله الخطيب أبو زيد (تجريبي)');
    expect(html).toContain('University'); // fixed labels in the certificate's language
  });

  it('shows the verbal grade, and leaves the grade item out entirely without one (C37)', async () => {
    const graded = await build(snapshot({ language: 'en' }));
    expect(graded).toContain('Overall grade');
    expect(graded).toContain('Very Good');
    const none = await build(snapshot({ language: 'en' }, { grade: null }));
    expect(none).not.toContain('Overall grade');
    expect(none).not.toMatch(/Very Good|Excellent/);
    expect(none).toContain('Trainer'); // the mentor's name stays (C7)
  });

  it('draws the verification QR in the template’s QR place, from the module matrix, without the placeholder', async () => {
    const s = snapshot({ language: 'en' });
    const html = await build(s);
    const dark = s.verification!.modules.flat().filter(Boolean).length;
    const svg = /<svg[^>]*data-verification-qr=""[^>]*>([\s\S]*?)<\/svg>/.exec(html);
    expect(svg).not.toBeNull();
    expect(svg![0]).toContain('viewBox="0 0 29 29"'); // 21 modules + the 4-module quiet zone on each side
    const d = /<path d="([^"]+)"/.exec(svg![1]!)![1]!;
    const covered = [...d.matchAll(/h(\d+)v1/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(covered).toBe(dark); // one path covering exactly the dark modules
    expect(html).not.toContain('QR code placeholder');
    // The QR code is drawn in the template's position (bottom row, `end` by default) at its size (80 px ≈ 21.2 mm).
    expect(svg![0]).toContain('width="80"');
  });

  it('embeds exactly the font faces it draws, from the private assets only, and refuses to render without one', async () => {
    const source = assets();
    const s = snapshot({ settings: preset('elegant', 'portrait') });
    const html = await build(s, source);
    // Headings are always bold (title, name); body text regular and bold: no regular heading face is embedded.
    expect(source.requested.sort()).toEqual(
      [
        'amiri/700',
        'cormorant-garamond/700',
        'noto-naskh-arabic/400',
        'noto-naskh-arabic/700',
        'noto-serif/400',
        'noto-serif/700',
      ].sort(),
    );
    expect(html.match(/@font-face\{/g)).toHaveLength(6);
    expect(html).toContain("font-family:'Cormorant Garamond';font-style:normal;font-weight:700");
    expect(html).not.toContain("font-family:'Cormorant Garamond';font-style:normal;font-weight:400");
    expect(html).toContain("format('woff2')");
    resetCertificateAssetCache();
    await expect(build(s, assets(['amiri']))).rejects.toMatchObject({ code: 'assets.font_unavailable' });
  });

  it('lists the faces per design: a family used for headings and body text is embedded once per weight', () => {
    const faces = (name: 'classic' | 'modern' | 'elegant') =>
      certificateFontFaces(preset(name, 'landscape'))
        .map((f) => `${f.id}/${f.weight}`)
        .sort();
    expect(faces('modern')).toEqual(['inter/400', 'inter/700', 'noto-sans-arabic/400', 'noto-sans-arabic/700']);
    expect(faces('classic')).toEqual([
      'inter/400',
      'inter/700',
      'noto-naskh-arabic/700',
      'noto-sans-arabic/400',
      'noto-sans-arabic/700',
      'noto-serif/700',
    ]);
  });

  it('prepares the public assets once per isolate, never the certificate’s own data', async () => {
    const source = assets();
    const logoReads = vi.spyOn(source, 'defaultLogoPngBase64');
    const first = await build(snapshot(), source);
    const requested = source.requested.length;
    const second = await build(snapshot({}, { traineeName: 'سارة (اسم آخر تجريبي)' }), source);
    expect(source.requested).toHaveLength(requested); // no font read the second time
    expect(logoReads).toHaveBeenCalledTimes(1);
    expect(second).toContain('سارة (اسم آخر تجريبي)'); // the data are always this certificate's
    expect(second).not.toContain('عبد الرحمن بن محمد');
    expect(first).not.toBe(second);

    // An uploaded logo is the template's, read for each certificate: never cached.
    const uploaded = preset('classic', 'landscape');
    uploaded.logo.source = 'uploaded';
    const logoA = { contentType: 'image/png' as const, bytes: new Uint8Array([...PNG, 1, 2, 3]) };
    const logoB = { contentType: 'image/png' as const, bytes: new Uint8Array([...PNG, 9, 9, 9]) };
    const a = await build(snapshot({ settings: uploaded, logo: logoA }), source);
    const b = await build(snapshot({ settings: uploaded, logo: logoB }), source);
    expect(a).toContain(btoa(String.fromCharCode(...logoA.bytes)));
    expect(b).toContain(btoa(String.fromCharCode(...logoB.bytes)));
  });

  it('never caches a missing font: it is read again until it exists', async () => {
    const s = snapshot();
    await expect(build(s, assets(['noto-serif']))).rejects.toMatchObject({ code: 'assets.font_unavailable' });
    const later = assets();
    await build(s, later);
    expect(later.requested).toContain('noto-serif/700');
  });

  it('loads nothing from the network: data URIs only, a strict policy, and one script allowed by its hash', async () => {
    const html = await build(snapshot());
    const urls = [...html.matchAll(/(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"')]*/gi)].map((m) => m[0]);
    expect(urls).toEqual([]);
    expect(html).not.toMatch(/fonts\.googleapis|gstatic/);
    expect(html).toContain('img-src data:');
    expect(html).toContain("default-src 'none'");
    expect(html.match(/<script/g)).toHaveLength(1);
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    const hash = btoa(
      String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)))),
    );
    expect(html).toContain(`script-src 'sha256-${hash}'`);
    expect(html).toMatch(/src="data:image\/png;base64,/); // the default logo, embedded
  });

  it('escapes every value: no markup or script can be injected through the data', async () => {
    const attack = `<img src=x onerror="alert(1)"><script>alert(2)</script>`;
    const html = await build(
      snapshot(
        { language: 'en' },
        { traineeName: attack, university: `"><svg onload=alert(3)>`, mentorComment: `</p><script>x()</script>` },
      ),
    );
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(2)');
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(html.match(/<script/g)).toHaveLength(1);
  });
});

describe('the PDF check', () => {
  it('accepts one A4 page in the right orientation with embedded fonts', async () => {
    expect(await checkPdf(await signed('landscape'), 'landscape', REQUIRED)).toMatchObject({
      pages: 1,
      fonts: ['NotoSerif-Bold'],
    });
    expect((await checkPdf(await signed('portrait'), 'portrait', REQUIRED)).pages).toBe(1);
  });

  it('refuses anything else', async () => {
    const refused = async (bytes: Uint8Array, orientation: 'landscape' | 'portrait' = 'landscape') => {
      try {
        await checkPdf(bytes, orientation, REQUIRED);
        return 'accepted';
      } catch (error) {
        return (error as CertificatePdfError).detail;
      }
    };
    expect(await refused(await signed('portrait'), 'landscape')).toBe('not A4 in the orientation');
    expect(await refused(await signed('landscape', 2))).toBe('2 pages');
    expect(await refused(new TextEncoder().encode(`<html>${'x'.repeat(2000)}</html>`))).toBe('not a PDF');
    const good = await signed();
    expect(await refused(good.subarray(0, good.length - 5))).toBe('truncated');
    expect(await refused(new TextEncoder().encode('%PDF-1.4'))).toBe('too small');
    const noFont = await buildPdf({ font: false, images: [{ width: 160, height: 50, rgba: await signaturePixels }] });
    expect(await refused(noFont)).toBe('no embedded font');
  });
});

describe('the PDF check: the HR signature, by identity (Phase 5.1.1 M1, 5.1.1-B)', () => {
  const detail = async (bytes: Uint8Array, required: RequiredImages = REQUIRED) => {
    try {
      await checkPdf(bytes, 'landscape', required);
      return 'accepted';
    } catch (error) {
      return (error as CertificatePdfError).code + ': ' + (error as CertificatePdfError).detail;
    }
  };
  const signature = async (overrides: Partial<PdfImage> = {}): Promise<PdfImage> => ({
    width: 160,
    height: 50,
    rgba: await signaturePixels,
    ...overrides,
  });
  /** A same-size image with other pixels (another picture, or a logo of the same size). */
  const other = (seed: number) => {
    const rgba = new Uint8Array(160 * 50 * 4);
    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 7919 * seed + seed) & 255;
    return rgba;
  };

  it('F2: object-like bytes inside a stream (a fake page, a fake image) change nothing: one page, the true signature', async () => {
    const pdf = await buildPdf({ spoofInStream: true, images: [await signature()] });
    expect(new TextDecoder('latin1').decode(pdf)).toContain('<< /Type /Page /MediaBox [0 0 10 10]');
    expect(await detail(pdf)).toBe('accepted');
  });

  it('the right signature, drawn with its pixels (scaled, beside a logo, or inside a Form): accepted', async () => {
    expect(await detail(await buildPdf({ images: [await signature()] }))).toBe('accepted');
    expect(await detail(await buildPdf({ images: [await signature({ at: { x: 400, y: 600, w: 96, h: 30 } })] }))).toBe(
      'accepted',
    );
    const logo = { width: 420, height: 160, rgba: solid(420, 160, [200, 40, 40, 255]) };
    expect(await detail(await buildPdf({ images: [logo, await signature()] }))).toBe('accepted');
    expect(await detail(await buildPdf({ images: [await signature({ inForm: true })] }))).toBe('accepted');
  });

  it('a same-size unrelated image in place of the signature: refused (identity, not size)', async () => {
    expect(await detail(await buildPdf({ images: [await signature({ rgba: other(3) })] }))).toBe(
      'pdf.invalid: HR signature image does not match',
    );
  });

  it('a logo of the same size as the signature does not stand in for it', async () => {
    const logo = await signature({ rgba: other(5), at: { x: 40, y: 40, w: 160, h: 50 } });
    expect(await detail(await buildPdf({ images: [logo] }))).toBe('pdf.invalid: HR signature image does not match');
    expect(await detail(await buildPdf({ images: [logo, await signature()] }))).toBe('accepted');
  });

  it('no signature at all, or only a differently sized logo: refused (the M1 reproduction)', async () => {
    expect(await detail(await buildPdf({ images: [] }))).toBe('pdf.invalid: no HR signature image');
    expect(await detail(await buildPdf({ images: [{ width: 420, height: 160 }] }))).toBe(
      'pdf.invalid: no HR signature image',
    );
  });

  it('the signature in the file but never drawn: refused', async () => {
    expect(await detail(await buildPdf({ images: [await signature({ at: null })] }))).toBe(
      'pdf.invalid: no HR signature image',
    );
  });

  it('drawn outside the printable page, or fully transparent (opacity 0): refused', async () => {
    expect(
      await detail(await buildPdf({ images: [await signature({ at: { x: 1200, y: 300, w: 160, h: 50 } })] })),
    ).toBe('pdf.invalid: HR signature not visible');
    expect(await detail(await buildPdf({ images: [await signature({ opacity: 0 })] }))).toBe(
      'pdf.invalid: HR signature not visible',
    );
  });

  it('a signature with no visible pixel at all (alpha 0 everywhere): refused, even when drawn', async () => {
    const clear = solid(160, 50, [0, 0, 0, 0]);
    const required = { signature: { contentType: 'image/png' as const, bytes: await pngOf(160, 50, clear) } };
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: clear }] }), required)).toBe(
      'pdf.invalid: HR signature has no visible pixel',
    );
  });

  it('a transparent-background signature with visible strokes: accepted; its alpha dropped: refused', async () => {
    const strokes = solid(160, 50, [0, 0, 0, 0]);
    for (let x = 10; x < 150; x++)
      strokes.set([20, 30, 120, 255], ((25 + Math.round(10 * Math.sin(x / 9))) * 160 + x) * 4);
    const required = { signature: { contentType: 'image/png' as const, bytes: await pngOf(160, 50, strokes) } };
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: strokes }] }), required)).toBe(
      'accepted',
    );
    const flattened = Uint8Array.from(strokes, (v, i) => (i % 4 === 3 ? 255 : v));
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: flattened }] }), required)).toBe(
      'pdf.invalid: HR signature image does not match',
    );
  });

  it('colours changed after rendering (another picture with the same alpha) are refused: Chrome never converts them', async () => {
    const pixels = await signaturePixels;
    const gamma = Uint8Array.from(pixels, (v, i) => (i % 4 === 3 ? v : Math.round(255 * (v / 255) ** (1 / 2.2))));
    expect(await detail(await buildPdf({ images: [await signature({ rgba: gamma })] }))).toBe(
      'pdf.invalid: HR signature image does not match',
    );
  });

  /** An opaque signature as the HR page makes from a JPEG: a white background, dark strokes (Phase 5.1.2-Fix, F1). */
  const opaque = (wave: (x: number) => number) => {
    const rgba = solid(160, 50, [255, 255, 255, 255]);
    for (let x = 8; x < 152; x++)
      for (let t = -2; t <= 2; t++) rgba.set([20, 30, 90, 255], ((wave(x) + t) * 160 + x) * 4);
    return rgba;
  };
  const opaqueSignature = opaque((x) => 25 + Math.round(12 * Math.sin(x / 11)));
  const opaqueRequired = async () => ({
    signature: { contentType: 'image/png' as const, bytes: await pngOf(160, 50, opaqueSignature) },
  });

  it('F1: an opaque signature (white background) is accepted as itself', async () => {
    expect(
      await detail(
        await buildPdf({ images: [{ width: 160, height: 50, rgba: opaqueSignature }] }),
        await opaqueRequired(),
      ),
    ).toBe('accepted');
  });

  it('F1: a blank white image of the same size in place of an opaque signature is refused', async () => {
    const blank = solid(160, 50, [255, 255, 255, 255]);
    expect(
      await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: blank }] }), await opaqueRequired()),
    ).toBe('pdf.invalid: HR signature image does not match');
  });

  it('F1: a different opaque signature of the same size is refused', async () => {
    const other = opaque((x) => 10 + Math.round(x / 5));
    expect(
      await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: other }] }), await opaqueRequired()),
    ).toBe('pdf.invalid: HR signature image does not match');
  });

  it('F1: a different transparent signature of the same size (same ink colour) is refused', async () => {
    const strokes = (wave: (x: number) => number) => {
      const rgba = solid(160, 50, [0, 0, 0, 0]);
      for (let x = 8; x < 152; x++) rgba.set([20, 30, 90, 255], (wave(x) * 160 + x) * 4);
      return rgba;
    };
    const mine = strokes((x) => 25 + Math.round(10 * Math.sin(x / 9)));
    const required = { signature: { contentType: 'image/png' as const, bytes: await pngOf(160, 50, mine) } };
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: mine }] }), required)).toBe(
      'accepted',
    );
    const theirs = strokes((x) => 25 + Math.round(10 * Math.cos(x / 9)));
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: theirs }] }), required)).toBe(
      'pdf.invalid: HR signature image does not match',
    );
  });

  it('F1: a colour-managed PNG (gAMA, iCCP) is drawn with its own pixels and accepted (measured: Chrome keeps them)', async () => {
    const raw = new Uint8Array((160 * 4 + 1) * 50);
    for (let y = 0; y < 50; y++) raw.set(opaqueSignature.subarray(y * 640, (y + 1) * 640), y * 641 + 1);
    const managed = await buildPng({
      width: 160,
      height: 50,
      colorType: 6,
      raw,
      before: [{ type: 'gAMA', data: [0, 1, 134, 160] }],
    });
    const required = { signature: { contentType: 'image/png' as const, bytes: managed } };
    expect(
      await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: opaqueSignature }] }), required),
    ).toBe('accepted');
  });

  it('F1: grey and palette signatures are accepted as themselves', async () => {
    const greyRaw = new Uint8Array(161 * 50);
    for (let y = 0; y < 50; y++)
      for (let x = 0; x < 160; x++)
        greyRaw[y * 161 + 1 + x] = Math.abs(y - 25 - Math.round(8 * Math.sin(x / 7))) < 3 ? 30 : 255;
    const grey = await buildPng({ width: 160, height: 50, colorType: 0, raw: greyRaw });
    const greyPixels = (await decodePng(grey)).rgba;
    expect(
      await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: greyPixels, grey: true }] }), {
        signature: { contentType: 'image/png', bytes: grey },
      }),
    ).toBe('accepted');
    const paletteRaw = new Uint8Array(161 * 50);
    for (let y = 0; y < 50; y++)
      for (let x = 0; x < 160; x++)
        paletteRaw[y * 161 + 1 + x] = Math.abs(y - 25 - Math.round(8 * Math.sin(x / 7))) < 3 ? 1 : 0;
    const palette = await buildPng({
      width: 160,
      height: 50,
      colorType: 3,
      bitDepth: 8,
      palette: false,
      raw: paletteRaw,
      before: [
        { type: 'PLTE', data: [255, 255, 255, 20, 30, 90] },
        { type: 'tRNS', data: [0] },
      ],
    });
    const palettePixels = (await decodePng(palette)).rgba;
    expect(
      await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: palettePixels }] }), {
        signature: { contentType: 'image/png', bytes: palette },
      }),
    ).toBe('accepted');
  });

  it('F1: the colour of a faint pixel may differ only by premultiplied-alpha rounding (measured bound), no more', async () => {
    const faint = solid(160, 50, [0, 0, 0, 0]);
    for (let x = 0; x < 160; x++) faint.set([200, 100, 50, 10], (25 * 160 + x) * 4);
    for (let x = 0; x < 160; x++) faint.set([20, 30, 90, 255], (30 * 160 + x) * 4);
    const required = { signature: { contentType: 'image/png' as const, bytes: await pngOf(160, 50, faint) } };
    // alpha 10: the bound is ceil(127.5 / 10) + 1 = 14
    const within = Uint8Array.from(faint, (v, i) =>
      Math.floor(i / 4) < 160 * 26 && Math.floor(i / 4) >= 160 * 25 && i % 4 === 0 ? v + 14 : v,
    );
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: within }] }), required)).toBe(
      'accepted',
    );
    const beyond = Uint8Array.from(faint, (v, i) =>
      Math.floor(i / 4) < 160 * 26 && Math.floor(i / 4) >= 160 * 25 && i % 4 === 0 ? v + 15 : v,
    );
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: beyond }] }), required)).toBe(
      'pdf.invalid: HR signature image does not match',
    );
    const opaqueOff = Uint8Array.from(faint, (v, i) => (Math.floor(i / 4) === 30 * 160 + 5 && i % 4 === 0 ? v + 3 : v));
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, rgba: opaqueOff }] }), required)).toBe(
      'pdf.invalid: HR signature image does not match',
    );
  });

  it('a historical JPEG version: its exact bytes must be drawn; another JPEG of the same size is refused', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 50, 0, 160, 1, 1, 0x11, 0, 0xff, 0xd9]);
    const required = { signature: { contentType: 'image/jpeg' as const, bytes: jpeg } };
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, jpeg }] }), required)).toBe('accepted');
    const another = jpeg.slice();
    another[another.length - 3] = 0x12;
    expect(await detail(await buildPdf({ images: [{ width: 160, height: 50, jpeg: another }] }), required)).toBe(
      'pdf.invalid: HR signature image does not match',
    );
  });
});

describe('Browser Run', () => {
  const now = new Date('2026-12-01T21:00:00Z');

  it('asks for an A4 PDF of the page, waiting for it to fit, with network resources refused', async () => {
    const b = browser(() => pdfResponse());
    const result = await renderPdf(b, '<html></html>', 'landscape', now, REQUIRED);
    expect(result).toMatchObject({ pages: 1, browserMs: 1234 });
    expect(b.calls[0]).toEqual(pdfOptions('<html></html>', 'landscape'));
    expect(b.calls[0]).toMatchObject({
      pdfOptions: { format: 'a4', landscape: true, printBackground: true, preferCSSPageSize: true },
      waitForSelector: { selector: 'body[data-ready], body[data-render-failed]' },
      cacheTTL: 0, // a private PDF is never kept in Browser Run's response cache
    });
  });

  it('accepts only a PDF response, as the binding contract states (200, application/pdf)', async () => {
    const asText = browser(async () => new Response(await signed(), { headers: { 'content-type': 'text/plain' } }));
    await expect(renderPdf(asText, '<html></html>', 'landscape', now, REQUIRED)).rejects.toMatchObject({
      code: 'pdf.invalid',
    });
    // The documented error body of the binding (BrowserRunErrorResponse) with a 422 is a rendering refusal.
    const refused = browser(
      () =>
        new Response(JSON.stringify({ success: false, errors: [{ message: 'Invalid options', code: 2002 }] }), {
          status: 422,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(renderPdf(refused, '<html></html>', 'landscape', now, REQUIRED)).rejects.toMatchObject({
      code: 'render.failed',
      retryable: false,
    });
  });

  it('can warm the renderer up synchronously, with no I/O and no real data', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(() => warmUpCertificateRenderer(preset('elegant', 'landscape'))).not.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maps the daily quota, the rate limit, outages and refusals to structured, retry-aware failures', async () => {
    const failure = async (respond: () => Response | Promise<Response>) => {
      try {
        await renderPdf(browser(respond), '<html></html>', 'landscape', now, REQUIRED);
        return null;
      } catch (error) {
        const e = error as CertificatePdfError;
        return { code: e.code, retryable: e.retryable, retryAfter: e.retryAfterSeconds };
      }
    };
    const limit =
      (message: string, headers: Record<string, string> = {}) =>
      () =>
        new Response(JSON.stringify({ success: false, errors: [{ code: 2001, message }] }), { status: 429, headers });
    // The daily allowance: until the next UTC day (3 hours from 21:00 UTC).
    expect(await failure(limit('Browser time limit exceeded for today'))).toEqual({
      code: 'browser.quota_exhausted',
      retryable: true,
      retryAfter: 3 * 3600,
    });
    expect(await failure(limit('Rate limit exceeded', { 'retry-after': '10' }))).toEqual({
      code: 'browser.rate_limited',
      retryable: true,
      retryAfter: 10,
    });
    expect(await failure(() => new Response('down', { status: 503 }))).toMatchObject({
      code: 'browser.unavailable',
      retryable: true,
    });
    expect(
      await failure(() => {
        throw new Error('binding failure');
      }),
    ).toMatchObject({ code: 'browser.unavailable', retryable: true });
    expect(await failure(() => new Response('bad', { status: 400 }))).toMatchObject({
      code: 'render.failed',
      retryable: false,
    });
    expect(await failure(() => new Response('<html>not a pdf</html>'.repeat(100)))).toMatchObject({
      code: 'pdf.invalid',
      retryable: false,
    });
    expect(await failure(() => pdfResponse('portrait'))).toMatchObject({ code: 'pdf.invalid' });
  });
});

describe('private storage', () => {
  it('stores under a new key every time, with its type and SHA-256, verified, never public', async () => {
    const id = crypto.randomUUID();
    const bytes = await signed();
    const first = await storeCertificatePdf(bucket, id, bytes, new Date());
    const second = await storeCertificatePdf(bucket, id, bytes, new Date());
    expect(first.key).toMatch(new RegExp(`^certificates/${id}/[0-9a-f-]{36}\\.pdf$`));
    expect(second.key).not.toBe(first.key);
    expect(first.sha256).toBe(await sha256Hex(bytes));
    const head = (await bucket.head(first.key))!;
    expect(head.size).toBe(bytes.length);
    expect(head.httpMetadata?.contentType).toBe('application/pdf');
    expect(head.customMetadata).toEqual({ certificateId: id, sha256: first.sha256 });
    expect((await objectsOf(id)).map((o) => o.key).sort()).toEqual([first.key, second.key].sort());
  });

  it('never overwrites an existing object (conditional write)', async () => {
    const id = crypto.randomUUID();
    const stored = await storeCertificatePdf(bucket, id, await signed(), new Date());
    const again = await bucket.put(stored.key, new TextEncoder().encode('replacement'), {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
    });
    expect(again).toBeNull();
    expect((await bucket.head(stored.key))!.size).toBe(stored.size);
  });

  it('reports a failed write, an occupied key and an object that does not match', async () => {
    const id = crypto.randomUUID();
    const bytes = await signed();
    const fake = (overrides: Partial<R2Bucket>) =>
      ({ ...bucket, put: bucket.put.bind(bucket), head: bucket.head.bind(bucket), ...overrides }) as R2Bucket;
    await expect(
      storeCertificatePdf(
        fake({
          put: async () => {
            throw new Error('r2 down');
          },
        }),
        id,
        bytes,
        new Date(),
      ),
    ).rejects.toMatchObject({ code: 'storage.failed', retryable: true });
    await expect(
      storeCertificatePdf(fake({ put: async () => null as never }), id, bytes, new Date()),
    ).rejects.toMatchObject({
      code: 'storage.key_exists',
    });
    await expect(
      storeCertificatePdf(
        fake({ head: async (key: string) => ({ ...(await bucket.head(key))!, size: 1 }) as R2Object }),
        id,
        bytes,
        new Date(),
      ),
    ).rejects.toMatchObject({ code: 'storage.integrity_failed', retryable: false });
  });
});

describe('generating a certificate PDF', () => {
  const deps = (b: BrowserRunBinding, source = assets()) => ({
    browser: b,
    bucket,
    assets: source,
    now: () => new Date(),
  });

  it('renders, checks and stores one PDF, and returns only its key, size and hash', async () => {
    const s = snapshot();
    const b = browser(() => pdfResponse());
    const result = await generateCertificatePdf(deps(b), s);
    expect(result).toMatchObject({ ok: true, browserMs: 1234, pdf: { size: (await signed()).length } });
    if (!result.ok) throw new Error('expected success');
    expect(await objectsOf(s.certificateId)).toHaveLength(1);
    expect(result.pdf.key.startsWith(`certificates/${s.certificateId}/`)).toBe(true);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.html).toContain(s.data.finalMentorName);
  });

  it('M1: a rendered PDF without the HR signature image is refused and nothing is stored (not retried)', async () => {
    const s = snapshot();
    const unsigned = browser(
      async () =>
        new Response(await buildPdf({ images: [{ width: 420, height: 120 }] }), {
          headers: { 'content-type': 'application/pdf' },
        }),
    );
    expect(await generateCertificatePdf(deps(unsigned), s)).toEqual({
      ok: false,
      error: { code: 'pdf.invalid', retryable: false, retryAfterSeconds: null },
    });
    expect(await objectsOf(s.certificateId)).toHaveLength(0);
  });

  it('M1: the page script waits for the images and the signature after the fonts, within the Browser Run limit', async () => {
    const s = snapshot();
    const b = browser(() => pdfResponse());
    await generateCertificatePdf(deps(b), s);
    const sent = b.calls[0]!;
    const script = /<script>([\s\S]*?)<\/script>/.exec(sent.html)![1]!;
    expect(script).toContain('data-certificate-signature');
    expect(script).toContain('data-render-failed');
    expect(script).toContain('.decode()');
    expect(script).toMatch(/document\.fonts\.ready\.then/);
    expect(sent.html).toMatch(/<img[^>]*data-certificate-signature=""/);
    expect(sent.waitForSelector.selector).toBe('body[data-ready], body[data-render-failed]');
    const hash = btoa(
      String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)))),
    );
    expect(sent.html).toContain(`script-src 'sha256-${hash}'`);
  });

  it('a failure stores nothing, never retries by itself, and says whether the caller may retry', async () => {
    const s = snapshot();
    const limited = browser(() => new Response('{"errors":[{"message":"Rate limit exceeded"}]}', { status: 429 }));
    expect(await generateCertificatePdf(deps(limited), s)).toEqual({
      ok: false,
      error: { code: 'browser.rate_limited', retryable: true, retryAfterSeconds: 10 },
    });
    expect(limited.calls).toHaveLength(1);
    const noFont = browser(() => pdfResponse());
    resetCertificateAssetCache(); // the first call above cached the fonts
    expect(await generateCertificatePdf(deps(noFont, assets(['noto-serif'])), s)).toMatchObject({
      ok: false,
      error: { code: 'assets.font_unavailable', retryable: false },
    });
    expect(noFont.calls).toHaveLength(0); // nothing rendered without its fonts
    expect(await generateCertificatePdf(deps(noFont), snapshot({}, { mentorComment: 'x'.repeat(301) }))).toMatchObject({
      ok: false,
      error: { code: 'snapshot.invalid' },
    });
    expect(await objectsOf(s.certificateId)).toEqual([]);
    // A retry after a success stores a second PDF under a new key; the first is kept.
    await generateCertificatePdf(deps(browser(() => pdfResponse())), s);
    await generateCertificatePdf(deps(browser(() => pdfResponse())), s);
    expect(await objectsOf(s.certificateId)).toHaveLength(2);
  });

  it('logs nothing, so no certificate content or comment can reach the logs', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m));
    await generateCertificatePdf(deps(browser(() => pdfResponse())), snapshot());
    await generateCertificatePdf(deps(browser(() => new Response('x', { status: 500 }))), snapshot());
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('adds no route: nothing generates, lists or serves certificate PDFs over HTTP', async () => {
    const api = createTestApi();
    for (const path of ['/api/certificates/pdf', '/api/admin/certificates/generate', '/api/certificates/x/pdf']) {
      for (const method of ['GET', 'POST']) {
        expect((await api.client().request(method, path)).status, `${method} ${path}`).toBe(401); // signed out
      }
    }
  });
});

describe('the bundled font catalogue (Phase 2E)', () => {
  const licenses = import.meta.glob('../src/features/certificates/pdf/bundled/licenses/*-OFL.txt', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>;
  const decodedHead = (base64: string) =>
    String.fromCharCode(...Uint8Array.from(atob(base64.slice(0, 8)), (c) => c.charCodeAt(0)).subarray(0, 4));

  it('bundles every catalogue font, regular and bold, as WOFF2, each under its own SIL OFL 1.1 license', () => {
    expect(BUNDLED_FONTS.map((f) => f.id).sort()).toEqual([...ENGLISH_FONTS, ...ARABIC_FONTS].sort());
    for (const font of BUNDLED_FONTS) {
      expect(font.license, font.id).toBe('OFL-1.1');
      const license = licenses[`../src/features/certificates/pdf/bundled/licenses/${font.id}-OFL.txt`];
      expect(license, font.id).toMatch(/SIL OPEN FONT LICENSE Version 1\.1/i);
      for (const weight of [400, 700] as const) {
        const files = font.faces[weight];
        expect(files.length, `${font.id} ${weight}`).toBeGreaterThan(0);
        for (const file of files) expect(decodedHead(file.base64), `${font.id} ${weight}`).toBe('wOF2');
      }
    }
  });

  it('carries the Latin subsets of the English fonts and the Arabic subset of the Arabic fonts', () => {
    for (const font of BUNDLED_FONTS) {
      const subsets = font.faces[400].map((f) => f.subset).sort();
      const arabic = (ARABIC_FONTS as readonly string[]).includes(font.id);
      expect(subsets, font.id).toEqual(arabic ? ['arabic'] : ['latin', 'latin-ext']);
      const ranges = font.faces[700].map((f) => f.unicodeRange).join(',');
      expect(ranges, font.id).toContain(arabic ? 'U+0600-06FF' : 'U+0000-00FF');
    }
    expect(BUNDLED_CERTIFICATE_ASSETS.font('comic-sans', 400)).toBeNull();
    expect(BUNDLED_CERTIFICATE_ASSETS.defaultLogoPngBase64()!.startsWith('iVBORw0KGgo')).toBe(true); // a PNG
  });

  it('embeds, from the bundle, exactly the subset files of the faces each design draws', async () => {
    for (const name of ['classic', 'modern', 'elegant'] as const) {
      const settings = preset(name, 'landscape');
      const s = snapshot({ settings });
      const html = await buildCertificateHtml(s, validateSnapshot(s), BUNDLED_CERTIFICATE_ASSETS);
      const expected = certificateFontFaces(settings).reduce(
        (sum, face) => sum + BUNDLED_CERTIFICATE_ASSETS.font(face.id, face.weight)!.length,
        0,
      );
      expect(html.match(/@font-face\{/g), name).toHaveLength(expected);
      expect(html.match(/unicode-range:/g), name).toHaveLength(expected);
    }
  });

  it('renders with every catalogue font in the heading and the body role', async () => {
    for (const en of ENGLISH_FONTS) {
      for (const ar of ARABIC_FONTS) {
        const settings = preset('classic', 'portrait');
        settings.typography.headingFont = { en, ar };
        settings.typography.bodyFont = { en, ar };
        const s = snapshot({ settings, language: 'en' });
        await expect(
          buildCertificateHtml(s, validateSnapshot(s), BUNDLED_CERTIFICATE_ASSETS),
          `${en}+${ar}`,
        ).resolves.toContain(`font-family:'${BUNDLED_FONTS.find((f) => f.id === ar)!.family}'`);
      }
    }
  });

  it('generates without reading any font or logo from R2', async () => {
    const noReads = { ...bucket, put: bucket.put.bind(bucket), head: bucket.head.bind(bucket) } as R2Bucket;
    noReads.get = async () => {
      throw new Error('R2 read');
    };
    const result = await generateCertificatePdf(
      {
        browser: browser(() => pdfResponse()),
        bucket: noReads,
        assets: BUNDLED_CERTIFICATE_ASSETS,
        now: () => new Date(),
      },
      snapshot(),
    );
    expect(result).toMatchObject({ ok: true });
  });

  it('wraps every dynamic value, even one very long unbroken word, without cutting it', async () => {
    const word = 'x'.repeat(300);
    const build = (s: CertificateSnapshot) => buildCertificateHtml(s, validateSnapshot(s), BUNDLED_CERTIFICATE_ASSETS);
    const html = await build(snapshot({ language: 'en' }, { mentorComment: word, traineeName: 'N'.repeat(150) }));
    const dynamic = [...html.matchAll(/<[^>]+data-dynamic="([^"]+)"[^>]*style="([^"]*)"/g)];
    expect(dynamic.map((m) => m[1]).sort()).toEqual(
      ['field', 'grade', 'trainer', 'trainerComment', 'traineeName', 'university'].sort(),
    );
    for (const [, name, style] of dynamic) {
      expect(style, name).toContain('overflow-wrap:anywhere');
      expect(style, name).toContain('unicode-bidi:plaintext');
    }
    expect(html).toContain(`“${word}”`); // whole, never shortened
    expect(html).toMatch(/data-dynamic="trainerComment"[^>]*white-space:pre-line/);
  });
});
