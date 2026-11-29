import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import arMessages from '../../frontend/public/i18n/ar.json';
import enMessages from '../../frontend/public/i18n/en.json';
import { DEFAULT_CERTIFICATE_SETTINGS, type CertificateSettings } from '../src/domain/certificateTemplate';
import type { CertificateAssetSource } from '../src/features/certificates/pdf/assets';
import { pdfOptions, renderPdf, type BrowserRunBinding } from '../src/features/certificates/pdf/browserRun';
import { CertificatePdfError } from '../src/features/certificates/pdf/errors';
import { generateCertificatePdf } from '../src/features/certificates/pdf/generate';
import { buildCertificateHtml } from '../src/features/certificates/pdf/html';
import { checkPdf } from '../src/features/certificates/pdf/pdfCheck';
import { GRADE_LABELS, validateSnapshot, type CertificateSnapshot } from '../src/features/certificates/pdf/snapshot';
import { CERTIFICATE_PDF_PREFIX, sha256Hex, storeCertificatePdf } from '../src/features/certificates/pdf/storage';
import { createTestApi } from './helpers';

/**
 * Certificates Phase 2D: PDF generation and private storage, with synthetic data only. Browser Run and the font files
 * are test doubles; R2 is the test runtime's local bucket (never Production). Nothing here issues a certificate: there
 * is no database, status or e-mail in this code path.
 */
const bucket = (env as unknown as { FILES: R2Bucket }).FILES;
afterEach(() => vi.restoreAllMocks());

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
/** A fake WOFF2 file per font and weight (the browser double never reads it). */
const assets = (missing: string[] = []): CertificateAssetSource & { requested: string[] } => {
  const requested: string[] = [];
  return {
    requested,
    async font(id, weight) {
      requested.push(`${id}/${weight}`);
      return missing.includes(id) ? null : new TextEncoder().encode(`wOF2${id}${weight}`);
    },
    async defaultLogo() {
      return PNG;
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
    signature: null,
    verification: qr(),
    ...overrides,
  } satisfies CertificateSnapshot as CertificateSnapshot;
}

/** A small, structurally valid one-page PDF like Chrome's (synthetic): A4 in the given orientation, one embedded font. */
function pdf(orientation: 'landscape' | 'portrait' = 'landscape', pages = 1): Uint8Array {
  const box = orientation === 'landscape' ? '0 0 841.92 595.92' : '0 0 595.92 841.92';
  const page = `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Resources << /Font << /F1 4 0 R >> >> >>`;
  const text = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    `2 0 obj << /Type /Pages /Count ${pages} >> endobj`,
    ...Array.from({ length: pages }, (_, i) => `${3 + i * 10} 0 obj ${page} endobj`),
    '4 0 obj << /Type /Font /Subtype /TrueType /BaseFont /AAAAAA+NotoSerif-Bold /FontDescriptor 5 0 R >> endobj',
    '5 0 obj << /Type /FontDescriptor /FontFile2 6 0 R >> endobj',
    `6 0 obj << /Length 900 >> stream\n${'x'.repeat(900)}\nendstream endobj`,
    'trailer << /Root 1 0 R >>',
    '%%EOF',
  ].join('\n');
  return new TextEncoder().encode(text);
}

/** A Browser Run binding double answering `respond` and recording the options it received. */
function browser(
  respond: () => Response | Promise<Response>,
): BrowserRunBinding & { calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    async quickAction(action, options) {
      expect(action).toBe('pdf');
      calls.push(options);
      return respond();
    },
  };
}
const pdfResponse = (orientation: 'landscape' | 'portrait' = 'landscape') =>
  new Response(pdf(orientation), { headers: { 'content-type': 'application/pdf', 'x-browser-ms-used': '1234' } });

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

  it('embeds every font it uses, from the private assets only, and refuses to render without one', async () => {
    const source = assets();
    const s = snapshot({ settings: preset('elegant', 'portrait') });
    const html = await build(s, source);
    expect(source.requested.sort()).toEqual(
      [
        'amiri/400',
        'amiri/700',
        'cormorant-garamond/400',
        'cormorant-garamond/700',
        'noto-naskh-arabic/400',
        'noto-naskh-arabic/700',
        'noto-serif/400',
        'noto-serif/700',
      ].sort(),
    );
    expect(html.match(/@font-face\{/g)).toHaveLength(8);
    expect(html).toContain("font-family:'Cormorant Garamond'");
    expect(html).toContain("format('woff2')");
    await expect(build(s, assets(['amiri']))).rejects.toMatchObject({ code: 'assets.font_unavailable' });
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
  it('accepts one A4 page in the right orientation with embedded fonts', () => {
    expect(checkPdf(pdf('landscape'), 'landscape')).toMatchObject({ pages: 1, fonts: ['NotoSerif-Bold'] });
    expect(checkPdf(pdf('portrait'), 'portrait').pages).toBe(1);
  });

  it('refuses anything else', () => {
    const refused = (bytes: Uint8Array, orientation: 'landscape' | 'portrait' = 'landscape') => {
      try {
        checkPdf(bytes, orientation);
        return 'accepted';
      } catch (error) {
        return (error as CertificatePdfError).detail;
      }
    };
    expect(refused(pdf('portrait'), 'landscape')).toBe('not A4 in the orientation');
    expect(refused(pdf('landscape', 2))).toBe('2 pages');
    expect(refused(new TextEncoder().encode(`<html>${'x'.repeat(2000)}</html>`))).toBe('not a PDF');
    expect(refused(pdf().subarray(0, pdf().length - 5))).toBe('truncated');
    expect(refused(new TextEncoder().encode('%PDF-1.4'))).toBe('too small');
    const noFont = new TextDecoder().decode(pdf()).replace('/FontFile2 6 0 R', '');
    expect(refused(new TextEncoder().encode(noFont))).toBe('no embedded font');
  });
});

describe('Browser Run', () => {
  const now = new Date('2026-12-01T21:00:00Z');

  it('asks for an A4 PDF of the page, waiting for it to fit, with network resources refused', async () => {
    const b = browser(() => pdfResponse());
    const result = await renderPdf(b, '<html></html>', 'landscape', now);
    expect(result).toMatchObject({ pages: 1, browserMs: 1234 });
    expect(b.calls[0]).toEqual(pdfOptions('<html></html>', 'landscape'));
    expect(b.calls[0]).toMatchObject({
      pdfOptions: { format: 'a4', landscape: true, printBackground: true, preferCSSPageSize: true },
      waitForSelector: { selector: 'body[data-ready]' },
    });
  });

  it('maps the daily quota, the rate limit, outages and refusals to structured, retry-aware failures', async () => {
    const failure = async (respond: () => Response | Promise<Response>) => {
      try {
        await renderPdf(browser(respond), '<html></html>', 'landscape', now);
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
    const bytes = pdf();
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
    const stored = await storeCertificatePdf(bucket, id, pdf(), new Date());
    const again = await bucket.put(stored.key, new TextEncoder().encode('replacement'), {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
    });
    expect(again).toBeNull();
    expect((await bucket.head(stored.key))!.size).toBe(stored.size);
  });

  it('reports a failed write, an occupied key and an object that does not match', async () => {
    const id = crypto.randomUUID();
    const bytes = pdf();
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
    expect(result).toMatchObject({ ok: true, browserMs: 1234, pdf: { size: pdf().length } });
    if (!result.ok) throw new Error('expected success');
    expect(await objectsOf(s.certificateId)).toHaveLength(1);
    expect(result.pdf.key.startsWith(`certificates/${s.certificateId}/`)).toBe(true);
    expect(b.calls).toHaveLength(1);
    expect(String(b.calls[0]!['html'])).toContain(s.data.finalMentorName);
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
