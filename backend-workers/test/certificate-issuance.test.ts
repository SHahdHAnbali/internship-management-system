/// <reference types="vite/client" />
import { env } from 'cloudflare:workers';
import jsQR from 'jsqr';
import pg from 'pg';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Database, type AuditActor, type Queryable } from '../src/db';
import { DEFAULT_CERTIFICATE_SETTINGS, type CertificateSettings } from '../src/domain/certificateTemplate';
import { calendarDate } from '../src/domain/training';
import {
  ISSUANCE_LEASE_MS,
  ISSUANCE_OPEN_DECISIONS,
  issueNextCertificate,
  type IssuanceDependencies,
  type IssuanceResult,
} from '../src/features/certificates/issuance/issue';
import {
  isVerificationCode,
  newVerificationCode,
  verificationModules,
  VERIFICATION_CODE_RANDOM_BYTES,
  VERIFICATION_URL_BASE,
} from '../src/features/certificates/issuance/verification';
import type { CertificateAssetSource } from '../src/features/certificates/pdf/assets';
import type { BrowserRunBinding, CertificatePdfRequest } from '../src/features/certificates/pdf/browserRun';
import { imageSize } from '../src/features/certificates/pdf/imageSize';
import { decodePng } from '../src/features/certificates/pdf/pngPixels';
import { buildPdf, type PdfImage } from './pdf-fixtures';
import { makePreviews } from '../src/features/certificates/issuance/operations';
import type { IssuedArtifact } from '../src/features/certificates/issuance/issue';
import { PREVIEW_SPACING_MS, type PreviewDependencies } from '../src/features/certificates/pdf/previewImage';
import { CORRECTION_OPEN_DECISIONS, correctNextCertificate } from '../src/features/certificates/issuance/correct';
import { resetCertificateAssetCache } from '../src/features/certificates/pdf/html';
import { CERTIFICATE_PDF_PREFIX, sha256Hex } from '../src/features/certificates/pdf/storage';
import { prepareCertificate } from '../src/features/certificates/preparation';
import { signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import {
  buildPng,
  latestSignatureId,
  putSignature,
  signatoryFor,
  signaturePng,
  uploadSignature,
} from './signature-fixtures';
import { HR_SIGNATURE_IMPLEMENTED } from '../src/features/certificates/activation';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2F: the issuance, Preparing → PDF → private R2 → verification → Valid, end to end on a database of
 * its own (the claim looks at every certificate), with synthetic people only. Browser Run is a test double returning a
 * synthetic one-page PDF and recording the page it was given; R2 is the test runtime's local bucket (never Production);
 * the fonts are test doubles. A test clock moves 11 s per run (the Quick Action spacing). Tests run in order and each
 * leaves no certificate ready but unissued behind, except the blocked ones (skipped by every claim).
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient };
const bucket = (env as unknown as { FILES: R2Bucket }).FILES;
const AUDIT_URL = '/api/admin/audit-logs';

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
  admin = await signInStaff(api, 'Admin');
});
beforeEach(() => resetCertificateAssetCache());

const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
/** Runs `sql` as the owner with actor System (direct data changes, as a database fix would make them). */
const ownerWrite = (sql: string, params: unknown[] = []) =>
  owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(sql, params);
    await c.query('COMMIT');
  });
/** As the Worker (`ims_app`), one transaction audited as System. */
async function asWorker<T>(work: (q: Queryable) => Promise<T>): Promise<T> {
  return withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    try {
      const result = await work(c as unknown as Queryable);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    }
  }, isolated.appUrl);
}
/** As the certificate issuance role (`ims_issuer`, Phase 2F.1), one transaction audited as System. */
async function asIssuer<T>(work: (q: Queryable) => Promise<T>): Promise<T> {
  return withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    try {
      const result = await work(c as unknown as Queryable);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK');
      throw error;
    }
  }, isolated.issuerUrl);
}
/** A refused statement's SQLSTATE and constraint, or 'accepted'. */
async function attempt(url: string, sql: string, params: unknown[] = [], actor = 'System'): Promise<string> {
  try {
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', $1, true)", [actor]);
      await c.query(sql, params);
      await c.query('COMMIT');
    }, url);
    return 'accepted';
  } catch (error) {
    const e = error as { code?: string; constraint?: string };
    return `${e.code}${e.constraint ? ` ${e.constraint}` : ''}`;
  }
}

const today = () => calendarDate(new Date());
const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** The three preset designs as the editor applies them (frontend PRESET_STYLES). */
function design(
  preset: 'classic' | 'modern' | 'elegant',
  orientation: 'landscape' | 'portrait',
  language: 'ar' | 'en',
): CertificateSettings {
  const s = structuredClone(DEFAULT_CERTIFICATE_SETTINGS);
  s.language = language;
  s.layout.orientation = orientation;
  s.layout.preset = preset;
  if (preset === 'modern') {
    s.layout.alignment = 'start';
    s.typography.headingFont = { en: 'inter', ar: 'noto-sans-arabic' };
    s.typography.bodyFont = { en: 'inter', ar: 'noto-sans-arabic' };
    s.background = { style: 'tinted' };
    s.border = { style: 'none', width: 'thin' };
  } else if (preset === 'elegant') {
    s.layout.detailsLayout = 'list';
    s.typography.headingFont = { en: 'cormorant-garamond', ar: 'amiri' };
    s.typography.bodyFont = { en: 'noto-serif', ar: 'noto-naskh-arabic' };
    s.background = { style: 'pattern' };
    s.border = { style: 'ornate', width: 'medium' };
  }
  return s;
}
const saveTemplate = (settings: CertificateSettings) =>
  ownerWrite(
    `INSERT INTO certificate_templates (id, settings, updated_at) VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
    [JSON.stringify(settings)],
  );

/** A 300-character comment with a line break and a paragraph (code points, as R27 counts). */
const COMMENT_AR = (() => {
  const text = `${'أظهرت المتدربة التزامًا واضحًا. '.repeat(3)}\nأنجزت مهام React بجودة عالية.\n\n`;
  return text + 'ج'.repeat(300 - [...text].length);
})();

interface Training {
  applicationId: string;
  assignmentId: string;
  mentorId: string;
  traineeId: string;
  /** The responsible HR (who accepted the application): C8 signatory. */
  hr: { client: TestClient; user: { id: string } };
}

/** An eligible training (EndedEarly today) with its synthetic people; its evaluation comes from `submitted`. */
async function training(
  values: { name?: string; university?: string; mentor?: string; field?: string; signature?: boolean } = {},
) {
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const trainee = await signInTrainee(api);
  const field = await newField(admin.client);
  const applicationId = await submitApplication(trainee.client, field.id, values.name ?? 'سارة أحمد (تجريبي)');
  expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  if (values.signature !== false) await uploadSignature(hr.client); // C8: the responsible HR's own signature
  const assignmentId = await seedAssignment(
    applicationId,
    mentor.user.id,
    addDays(today(), -30),
    addDays(today(), 30),
    'Active',
    isolated.ownerUrl,
  );
  const ended = await hr.client.post(`/api/hr/assignments/${assignmentId}/complete`, {
    endDate: today(),
    reason: 'Synthetic early end',
  });
  expect(ended.status).toBe(200);
  await ownerWrite('UPDATE employees SET full_name = $2 WHERE id = $1', [
    mentor.user.id,
    values.mentor ?? 'محمد علي (مرشد تجريبي)',
  ]);
  await ownerWrite('UPDATE trainees SET university = $2 WHERE id = $1', [
    trainee.user.id,
    values.university ?? 'جامعة تجريبية',
  ]);
  if (values.field) await ownerWrite('UPDATE fields SET name = $2 WHERE id = $1', [field.id, values.field]);
  return { applicationId, assignmentId, mentorId: mentor.user.id, traineeId: trainee.user.id, hr } satisfies Training;
}

/** The submitted final evaluation (seeded as the owner; `scores` frozen on inactive criteria; [] = comment-only). */
async function submitted(t: Training, scores: number[], comment = COMMENT_AR) {
  const id = crypto.randomUUID();
  await owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(
      `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version,
                                created_at, updated_at)
       VALUES ($1, $2, $3, 'Draft', $4, 'Yes', 1, now(), now())`,
      [id, t.applicationId, t.assignmentId, comment],
    );
    for (const [i, score] of scores.entries()) {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO evaluation_criteria (id, name_ar, name_en, is_active) VALUES (gen_random_uuid(), 'معيار', $1, false)
         RETURNING id`,
        [`Issuance ${crypto.randomUUID()}`],
      );
      await c.query(
        `INSERT INTO evaluation_scores (id, evaluation_id, criterion_id, score, frozen_name_ar, frozen_name_en, frozen_sort_order)
         VALUES (gen_random_uuid(), $1, $2, $3, 'اسم', 'Name', $4)`,
        [id, rows[0]!.id, score, i + 1],
      );
    }
    await c.query(
      "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
      [id, t.mentorId],
    );
    await c.query('COMMIT');
  });
  expect(await asWorker((q) => prepareCertificate(q, t.applicationId, new Date()))).toBe('created');
  return id;
}

interface CertificateRow {
  id: string;
  signatory_hr_id: string | null;
  signature_id: string | null;
  status: string;
  eligible: boolean;
  verification_code: string | null;
  language: string | null;
  visibility: string | null;
  template_settings: CertificateSettings | null;
  template_logo_sha256: string | null;
  final_assignment_id: string | null;
  pdf_storage_key: string | null;
  pdf_sha256: string | null;
  pdf_size_bytes: number | null;
  issued_at: Date | null;
}
const certificate = (applicationId: string) =>
  owner((c) => c.query<CertificateRow>('SELECT * FROM certificates WHERE application_id = $1', [applicationId])).then(
    (r) => r.rows[0]!,
  );
const attempts = (certificateId: string) =>
  owner((c) =>
    c.query<{ id: string; status: string; reason: string | null; storage_key: string; pdf_sha256: string | null }>(
      'SELECT id, status, reason, storage_key, pdf_sha256 FROM certificate_pdf_attempts WHERE certificate_id = $1 ORDER BY created_at, id',
      [certificateId],
    ),
  ).then((r) => r.rows);
const objectsOf = async (certificateId: string) =>
  (await bucket.list({ prefix: `${CERTIFICATE_PDF_PREFIX}${certificateId}/` })).objects;

/**
 * A Chrome-like PDF (pdf-fixtures.ts) of the page it was asked to print: A4 in its orientation, one embedded font, and,
 * as Chrome does (Phase 5.1.1, 5.1.1-B), every image of the page drawn with its real pixels (a PNG decoded, a JPEG passed
 * through as it is); an image the browser could not decode (the test's placeholder logo) is not drawn.
 */
async function pdf(request: CertificatePdfRequest): Promise<Uint8Array> {
  const images: PdfImage[] = [];
  for (const m of request.html.matchAll(/<img[^>]*src="data:(image\/(?:png|jpeg|webp));base64,([^"]+)"/g)) {
    const bytes = Uint8Array.from(atob(m[2]!), (c) => c.charCodeAt(0));
    if (m[1] === 'image/png') {
      const decoded = await decodePng(bytes).catch(() => null);
      if (decoded)
        images.push({
          width: decoded.width,
          height: decoded.height,
          rgba: decoded.rgba,
          at: { x: 100 + images.length * 260, y: 500, w: 240, h: 48 },
        });
    } else if (m[1] === 'image/jpeg') {
      const size = imageSize({ contentType: 'image/jpeg', bytes });
      if (size) images.push({ ...size, jpeg: bytes, at: { x: 100 + images.length * 260, y: 500, w: 240, h: 48 } });
    }
  }
  return buildPdf({ orientation: request.pdfOptions.landscape ? 'landscape' : 'portrait', images });
}

/** A Browser Run double: a PDF in the page's orientation, or `respond`'s answer; records the pages it was given. */
function browser(
  respond?: (request: CertificatePdfRequest) => Response | Promise<Response>,
): BrowserRunBinding & { calls: CertificatePdfRequest[] } {
  const calls: CertificatePdfRequest[] = [];
  return {
    calls,
    async quickAction(action, options) {
      expect(action).toBe('pdf');
      calls.push(options);
      if (respond) return respond(options);
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    },
  };
}
/** Font doubles (the browser double never reads them). */
const assets: CertificateAssetSource = {
  font: (id, weight) => [{ unicodeRange: 'U+0000-FFFF', base64: btoa(`wOF2${id}${weight}`) }],
  defaultLogoPngBase64: () => btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
};

/** The test clock: 11 s later at every run, so the Quick Action spacing never blocks a test by accident. */
let clock = Date.now();
const DECIDED = { ownerDecisions: [...ISSUANCE_OPEN_DECISIONS] };
function deps(overrides: Partial<IssuanceDependencies> = {}): IssuanceDependencies & { close(): Promise<void> } {
  const db = new Database(isolated.appUrl);
  const issuerDb = new Database(isolated.issuerUrl);
  clock += 11_000;
  const at = clock;
  return {
    db,
    issuerDb,
    browser: browser(),
    bucket,
    assets,
    now: () => new Date(at),
    activation: DECIDED,
    close: async () => {
      await db.close();
      await issuerDb.close();
    },
    ...overrides,
  };
}
async function run(overrides: Partial<IssuanceDependencies> = {}): Promise<IssuanceResult> {
  const d = deps(overrides);
  try {
    return await issueNextCertificate(d);
  } finally {
    await d.close();
  }
}

/** Decodes the QR code the page draws (its SVG path, module by module) with an independent decoder. */
function decodePageQr(html: string): string | null {
  const svg = /data-verification-qr=""><rect width="(\d+)" height="\d+" fill="#ffffff"><\/rect><path d="([^"]*)"/.exec(
    html,
  );
  if (!svg) return null;
  const total = Number(svg[1]);
  const dark = Array.from({ length: total }, () => new Array<boolean>(total).fill(false));
  for (const m of svg[2]!.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let x = 0; x < Number(m[3]); x++) dark[Number(m[2])]![Number(m[1]) + x] = true;
  }
  const scale = 4;
  const size = total * scale;
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = dark[Math.floor(y / scale)]![Math.floor(x / scale)] ? 0 : 255;
      pixels.set([v, v, v, 255], (y * size + x) * 4);
    }
  }
  return jsQR(pixels, size, size)?.data ?? null;
}

describe('disabled unless activated (Phase 2F isolation)', () => {
  it('without the open owner decisions nothing runs, reads or writes', async () => {
    const t = await training();
    await submitted(t, [5]);
    const before = await certificate(t.applicationId);
    const b = browser();
    for (const activation of [null, { ownerDecisions: [] }, { ownerDecisions: ['hrSignature' as const] }]) {
      const result = await run({ activation, browser: b });
      expect(result.outcome).toBe('disabled');
    }
    expect(await run({ activation: null })).toEqual({ outcome: 'disabled', undecided: [...ISSUANCE_OPEN_DECISIONS] });
    expect(ISSUANCE_OPEN_DECISIONS).toEqual(['hrSignature', 'certificateReadyEmail']);
    expect(b.calls).toEqual([]);
    expect(await certificate(t.applicationId)).toEqual(before);
    expect(await attempts(before.id)).toEqual([]);
    expect(await objectsOf(before.id)).toEqual([]);
    // Issued now, so the following tests start from a clean state.
    expect(await run()).toMatchObject({ outcome: 'issued', certificateId: before.id });
  });

  it('only the dedicated issuer Worker entry reaches the issuance; no ims-api module, route or Cron does', () => {
    const sources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });
    const importers = Object.entries(sources)
      .filter(([path]) => !path.includes('/features/certificates/issuance/'))
      .filter(([, text]) => /certificates\/issuance|ims_issue_certificate|issueNextCertificate/.test(text as string))
      .map(([path]) => path);
    // Owner decision (option A, 2026-11-30): ims-certificate-issuer (src/issuer.ts, wrangler.issuer.jsonc) only.
    expect(importers).toEqual(['../src/issuer.ts']);
  });

  it('adds no certificate API: nothing is exposed to any role or anonymously', async () => {
    for (const path of ['/api/certificates', '/api/certificates/issue', '/api/admin/certificates/issue', '/c/ABC']) {
      expect((await admin.client.post(path, {})).status).toBe(404);
      expect((await admin.client.get(path)).status).toBe(404);
      expect((await api.client().get(path)).status).toBe(401); // secure by default: no anonymous route at all
    }
  });
});

describe('issuing (synthetic records, every design)', () => {
  for (const preset of ['classic', 'modern', 'elegant'] as const) {
    for (const orientation of ['landscape', 'portrait'] as const) {
      for (const language of ['ar', 'en'] as const) {
        it(`${preset}, ${orientation}, ${language}: one private PDF, verified, then Valid`, async () => {
          const settings = design(preset, orientation, language);
          await saveTemplate(settings);
          const t = await training();
          const evaluationId = await submitted(t, [4, 4]); // Very Good
          const record = await certificate(t.applicationId);
          const b = browser();
          const sentBefore = api.emails.sent.length;

          const result = await run({ browser: b });
          expect(result).toMatchObject({ outcome: 'issued', certificateId: record.id });

          // One Browser Run request, for this certificate's page, in the design's orientation.
          expect(b.calls).toHaveLength(1);
          expect(b.calls[0]!.pdfOptions.landscape).toBe(orientation === 'landscape');
          const html = b.calls[0]!.html;
          expect(html).toContain(`lang="${language}"`);

          const issued = await certificate(t.applicationId);
          expect(issued).toMatchObject({
            id: record.id,
            status: 'Valid',
            eligible: true,
            language,
            visibility: 'Private',
            template_logo_sha256: null,
            final_assignment_id: t.assignmentId,
          });
          expect(issued.template_settings).toEqual({ ...settings, language });
          expect(isVerificationCode(issued.verification_code)).toBe(true);
          expect(issued.issued_at).toBeInstanceOf(Date);

          // The stored object: private R2, under the certificate's prefix, exactly the recorded size and hash.
          const objects = await objectsOf(record.id);
          expect(objects.map((o) => o.key)).toEqual([issued.pdf_storage_key]);
          const object = (await bucket.get(issued.pdf_storage_key!))!;
          const bytes = new Uint8Array(await object.arrayBuffer());
          expect(bytes.length).toBe(issued.pdf_size_bytes);
          expect(await sha256Hex(bytes)).toBe(issued.pdf_sha256);
          expect(object.httpMetadata?.contentType).toBe('application/pdf');
          expect(await attempts(record.id)).toEqual([
            {
              id: expect.any(String),
              status: 'Issued',
              reason: null,
              storage_key: issued.pdf_storage_key,
              pdf_sha256: issued.pdf_sha256,
            },
          ]);
          // The QR code on the page is the real one: it decodes to the certificate's stable public URL.
          expect(decodePageQr(html)).toBe(`${VERIFICATION_URL_BASE}${issued.verification_code}`);
          expect(evaluationId).toBeTruthy();
          expect(api.emails.sent.length).toBe(sentBefore); // no e-mail of any kind
        });
      }
    }
  }

  it('prints the authoritative values exactly: mixed languages, the 300-character comment with its paragraphs', async () => {
    await saveTemplate(design('classic', 'landscape', 'en'));
    const t = await training({
      name: 'عبد الرحمن الخطيب (تجريبي)',
      university: 'Synthetic University of Applied Science',
      mentor: 'Omar Ali (synthetic)',
      field: 'تطوير الويب',
    });
    expect([...COMMENT_AR].length).toBe(300);
    await submitted(t, [5]); // Excellent
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    const html = b.calls[0]!.html;
    for (const value of [
      'عبد الرحمن الخطيب (تجريبي)',
      'Synthetic University of Applied Science',
      'Omar Ali (synthetic)',
      'تطوير الويب',
      'Excellent',
      '240',
    ]) {
      expect(html).toContain(value);
    }
    // Whole, never cut, line breaks and the paragraph kept (pre-line), in its own direction.
    expect(html).toContain(COMMENT_AR);
    expect(html).toMatch(/data-dynamic="trainerComment"[^>]*style="[^"]*white-space:pre-line/);
    expect((await certificate(t.applicationId)).language).toBe('en');
  });

  it('a comment-only evaluation (no active criterion) is issued without any grade item', async () => {
    await saveTemplate(design('modern', 'portrait', 'ar'));
    const t = await training();
    await submitted(t, []);
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    const html = b.calls[0]!.html;
    expect(html).not.toContain('data-dynamic="grade"');
    for (const label of ['ممتاز', 'جيد جدًا', 'Excellent', 'Very Good']) expect(html).not.toContain(label);
  });

  it('a template with an uploaded logo is issued with that logo, recorded by its hash', async () => {
    const settings = design('classic', 'landscape', 'ar');
    settings.logo.source = 'uploaded';
    await saveTemplate(settings);
    const logo = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    await ownerWrite("UPDATE certificate_templates SET logo_image = $1, logo_content_type = 'image/png' WHERE id = 1", [
      logo,
    ]);
    const t = await training();
    await submitted(t, [5]);
    expect((await run()).outcome).toBe('issued');
    expect((await certificate(t.applicationId)).template_logo_sha256).toBe(await sha256Hex(logo));
    await ownerWrite('UPDATE certificate_templates SET logo_image = NULL, logo_content_type = NULL WHERE id = 1');
    await saveTemplate(design('classic', 'landscape', 'ar'));
  });

  it('C79: the verification code is 128 bits from the CSPRNG, one to one, URL- and QR-safe, with a stable QR code', () => {
    // Exactly 16 random bytes from crypto.getRandomValues per code, and nothing else (no id, date or counter).
    const spy = vi.spyOn(crypto, 'getRandomValues');
    const code = newVerificationCode();
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0]![0] as Uint8Array).length).toBe(VERIFICATION_CODE_RANDOM_BYTES);
    spy.mockRestore();
    expect(VERIFICATION_CODE_RANDOM_BYTES * 8).toBeGreaterThanOrEqual(128);
    expect(code).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    // The encoding is one to one: 128 bits in, 128 bits back out (no bit of randomness is lost).
    for (const bytes of [
      new Uint8Array(16),
      new Uint8Array(16).fill(255),
      crypto.getRandomValues(new Uint8Array(16)),
    ]) {
      const encoded = newVerificationCode(() => bytes);
      let value = 0n;
      for (const c of encoded) value = value * 32n + BigInt('0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c));
      expect(value).toBe(bytes.reduce((v, b) => (v << 8n) | BigInt(b), 0n));
    }
    expect(newVerificationCode((b) => b.fill(0))).toBe('0'.repeat(26));
    expect(newVerificationCode((b) => b.fill(255))).toBe(`7${'Z'.repeat(25)}`);
    // Each bit of the input changes the code (no bit ignored).
    const base = newVerificationCode((b) => b.fill(0));
    for (let bit = 0; bit < 128; bit++) {
      const flipped = newVerificationCode((b) => {
        b.fill(0);
        b[bit >> 3] = 1 << (bit & 7);
        return b;
      });
      expect(flipped).not.toBe(base);
    }
    const codes = new Set(Array.from({ length: 5000 }, () => newVerificationCode()));
    expect(codes.size).toBe(5000);
    for (const c of codes) expect(isVerificationCode(c)).toBe(true);
    expect(isVerificationCode('8' + 'Z'.repeat(25))).toBe(false); // above 128 bits: not canonical
    expect(isVerificationCode('0'.repeat(25) + 'I')).toBe(false); // ambiguous letters never appear
    // The URL is the approved one, URL-safe as is; the QR code stays version 4 (33 modules) and is deterministic.
    const url = `${VERIFICATION_URL_BASE}${code}`;
    expect(encodeURIComponent(code)).toBe(code);
    expect(new URL(url).pathname).toBe(`/c/${code}`);
    expect(verificationModules(code).length).toBe(33);
    expect(verificationModules(code)).toEqual(verificationModules(code));
  });
});

describe('repeated and concurrent processing', () => {
  it('nothing ready: idle; an issued certificate is never processed again', async () => {
    const b = browser();
    expect(await run({ browser: b })).toEqual({ outcome: 'idle', blocked: {} });
    expect(b.calls).toEqual([]);
  });

  it('the issuance function is idempotent: the same PDF again changes nothing, another PDF never replaces it', async () => {
    const t = await training();
    await submitted(t, [5]);
    expect((await run()).outcome).toBe('issued');
    const issued = await certificate(t.applicationId);
    const [done] = await attempts(issued.id);
    const call = (attemptId: string) =>
      asIssuer((q) =>
        q.query<{ outcome: string }>(
          'SELECT ims_issue_certificate($1, $2, $3, $4, NULL, $5, $6, $7, now(), $8, $9) AS outcome',
          [
            issued.id,
            attemptId,
            'ar',
            JSON.stringify(issued.template_settings),
            t.assignmentId,
            issued.pdf_sha256,
            issued.pdf_size_bytes,
            issued.signatory_hr_id,
            issued.signature_id,
          ],
        ),
      ).then((r) => r.rows[0]!.outcome);
    expect(await call(done!.id)).toBe('already_issued');
    expect(await certificate(t.applicationId)).toEqual(issued);
  });

  it('two runs at the same time: one renders and issues, the other is held back; one PDF, one issuance', async () => {
    const t = await training();
    await submitted(t, [4, 5]);
    const record = await certificate(t.applicationId);
    const b = browser(async (options) => {
      await new Promise((r) => setTimeout(r, 300)); // still rendering while the second run claims
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    const results = await Promise.all([run({ browser: b }), run({ browser: b })]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['issued', 'throttled']);
    expect(b.calls).toHaveLength(1);
    expect(await objectsOf(record.id)).toHaveLength(1);
    expect((await attempts(record.id)).map((a) => a.status)).toEqual(['Issued']);
  });

  it('the Quick Action spacing: no new rendering within 10 s of the last one', async () => {
    const t = await training();
    await submitted(t, [5]);
    const first = deps();
    const now = first.now();
    await first.close();
    // A run that just finished (resolved now) ...
    const ended = deps({ browser: browser(() => new Response('{}', { status: 503 })), now: () => now });
    expect((await issueNextCertificate(ended)).outcome).toBe('not_issued');
    await ended.close();
    // ... holds the next run 5 s later, and lets it through 11 s later.
    const soon = deps({ now: () => new Date(now.getTime() + 5_000) });
    expect(await issueNextCertificate(soon)).toEqual({ outcome: 'throttled', retryAfterSeconds: 5 });
    await soon.close();
    clock = now.getTime();
    expect((await run()).outcome).toBe('issued');
  });
});

describe('failures leave the certificate Preparing and every object known', () => {
  /** A ready certificate for the failure tests; retried successfully at the end of each test. */
  async function ready() {
    const t = await training();
    await submitted(t, [5]);
    return { t, record: await certificate(t.applicationId) };
  }

  it('Browser Run 429 and 5xx: retryable, nothing stored, attempt Failed; a later run issues', async () => {
    const { t, record } = await ready();
    const limited = await run({
      browser: browser(() => new Response('{"success":false}', { status: 429, headers: { 'retry-after': '12' } })),
    });
    expect(limited).toMatchObject({
      outcome: 'not_issued',
      reason: 'browser.rate_limited',
      retryable: true,
      retryAfterSeconds: 12,
    });
    const down = await run({ browser: browser(() => new Response('{}', { status: 503 })) });
    expect(down).toMatchObject({ outcome: 'not_issued', reason: 'browser.unavailable', retryable: true });
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    expect(await objectsOf(record.id)).toEqual([]);
    expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([
      ['Failed', 'browser.rate_limited'],
      ['Failed', 'browser.unavailable'],
    ]);
    // The verification code was assigned once and is kept through the failures.
    const code = (await certificate(t.applicationId)).verification_code;
    expect((await run()).outcome).toBe('issued');
    expect((await certificate(t.applicationId)).verification_code).toBe(code);
  });

  it('R2 write failure: Unreferenced (an object may exist), never issued', async () => {
    const { t, record } = await ready();
    const failing = {
      ...bucket,
      head: bucket.head.bind(bucket),
      put: async () => {
        throw new Error('r2 down');
      },
    } as unknown as R2Bucket;
    expect(await run({ bucket: failing })).toMatchObject({
      outcome: 'not_issued',
      reason: 'storage.failed',
      retryable: true,
    });
    expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([['Unreferenced', 'storage.failed']]);
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    expect((await run()).outcome).toBe('issued');
  });

  it('R2 integrity failure at the final verification: the object is kept, Unreferenced, never issued', async () => {
    const { t, record } = await ready();
    let heads = 0;
    const tampered = {
      put: bucket.put.bind(bucket),
      head: async (key: string) => {
        const head = (await bucket.head(key))!;
        return ++heads === 2 ? ({ ...head, size: head.size + 1 } as R2Object) : head; // the second check
      },
    } as unknown as R2Bucket;
    expect(await run({ bucket: tampered })).toMatchObject({
      outcome: 'not_issued',
      reason: 'storage.integrity_failed',
    });
    const [failed] = await attempts(record.id);
    expect(failed).toMatchObject({ status: 'Unreferenced', reason: 'storage.integrity_failed' });
    expect((await objectsOf(record.id)).map((o) => o.key)).toEqual([failed!.storage_key]); // kept, never deleted
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    expect((await run()).outcome).toBe('issued');
    expect(await objectsOf(record.id)).toHaveLength(2);
  });

  it('WP4-D1: the stored PDF missing at the final verification: Unreferenced, never issued; a later run retries and issues', async () => {
    const { t, record } = await ready();
    let heads = 0;
    const vanished = {
      put: bucket.put.bind(bucket),
      head: async (key: string) => (++heads === 2 ? null : bucket.head(key)), // gone at the second check
    } as unknown as R2Bucket;
    expect(await run({ bucket: vanished })).toMatchObject({ outcome: 'not_issued', reason: 'storage.missing' });
    const [missing] = await attempts(record.id);
    expect(missing).toMatchObject({ status: 'Unreferenced', reason: 'storage.missing' });
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    // Owner decision WP4-D1: retried automatically (no exclusion); the retry is checked again in full.
    expect((await run()).outcome).toBe('issued');
    expect(await objectsOf(record.id)).toHaveLength(2); // the first object stays, unreferenced (accepted)
  });

  it('WP4-D1 accepted limitation (characterization): after the daily Browser Run quota is exhausted, a later run the same day renders again', async () => {
    const { t, record } = await ready();
    const exhausted = browser(
      () => new Response('Browser time limit exceeded for today', { status: 429, headers: { 'retry-after': '60' } }),
    );
    const first = await run({ browser: exhausted });
    expect(first).toMatchObject({ outcome: 'not_issued', reason: 'browser.quota_exhausted', retryable: true });
    if (first.outcome === 'not_issued') expect(first.retryAfterSeconds).toBeGreaterThan(0); // reported (next UTC day)
    expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([
      ['Failed', 'browser.quota_exhausted'],
    ]);
    // Not enforced: the next run, 11 s later on the same day, renders again (no stored wait; accepted by the owner).
    const later = browser();
    expect((await run({ browser: later })).outcome).toBe('issued');
    expect(later.calls).toHaveLength(1);
    expect((await certificate(t.applicationId)).status).toBe('Valid');
  });

  it('the issuance transaction fails after the PDF is stored: rolled back, the orphan is recorded, a retry issues', async () => {
    const { t, record } = await ready();
    const real = new Database(isolated.issuerUrl);
    // The issuance (as ims_issuer): everything runs, the function included, then the commit fails (rolled back). The
    // first issuer transaction (reading the signature version before rendering, C8 / D1) is left to succeed.
    let issuerTransactions = 0;
    const issuerDb = {
      transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> {
        if (++issuerTransactions === 1) return real.transaction(actor, work);
        return real.transaction(actor, async (tx) => {
          await work(tx);
          throw new Error('connection lost before commit');
        });
      },
    };
    try {
      expect(await run({ issuerDb })).toMatchObject({
        outcome: 'not_issued',
        reason: 'issuance.failed',
        retryable: true,
      });
    } finally {
      await real.close();
    }
    const after = await certificate(t.applicationId);
    expect(after).toMatchObject({ status: 'Preparing', pdf_storage_key: null, issued_at: null });
    const [orphan] = await attempts(record.id);
    expect(orphan).toMatchObject({ status: 'Unreferenced', reason: 'issuance.failed' });
    expect((await objectsOf(record.id)).map((o) => o.key)).toEqual([orphan!.storage_key]);
    expect((await run()).outcome).toBe('issued');
  });

  it('a run that stops without recording anything leaves a Pending claim, resolved as lease.expired after the lease', async () => {
    const { t, record } = await ready();
    const real = new Database(isolated.appUrl);
    let transactions = 0;
    const db = {
      transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> {
        if (++transactions === 1) return real.transaction(actor, work);
        return Promise.reject(new Error('database unreachable'));
      },
    };
    const issuerDb = { transaction: () => Promise.reject(new Error('database unreachable')) };
    try {
      expect(await run({ db, issuerDb })).toMatchObject({ outcome: 'not_issued', reason: 'issuance.failed' });
    } finally {
      await real.close();
    }
    expect((await attempts(record.id)).map((a) => a.status)).toEqual(['Pending']);
    expect((await run()).outcome).toBe('throttled'); // the claim holds
    clock += ISSUANCE_LEASE_MS;
    expect((await run()).outcome).toBe('issued');
    expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([
      ['Unreferenced', 'lease.expired'],
      ['Issued', null],
    ]);
    // C8 / D1: the unreachable issuer is met when the signature version is read, before rendering: no Browser Run
    // request and no orphan object for the first run; only the issued PDF is stored.
    expect(await objectsOf(record.id)).toHaveLength(1);
    expect((await certificate(t.applicationId)).status).toBe('Valid');
  });
});

describe('Phase 5.1.1 (M1): a certificate is never issued without its HR signature painted', () => {
  it('a printed PDF without the signature image is not issued: Preparing kept, nothing stored, no Ready notice; nothing else changes', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const [, signatureId] = await signatoryFor(t.applicationId, isolated.ownerUrl);
    // As Chrome prints a page whose signature failed to decode: no image painted at all.
    const unsigned = browser(
      async (options) =>
        new Response(await pdf({ ...options, html: '' }), { headers: { 'content-type': 'application/pdf' } }),
    );
    expect(await run({ browser: unsigned })).toMatchObject({
      outcome: 'not_issued',
      reason: 'pdf.invalid',
      retryable: false,
    });
    expect(unsigned.calls).toHaveLength(1);
    expect(unsigned.calls[0]!.html).toMatch(/<img[^>]*data-certificate-signature=""/); // the page did ask for it
    const after = await certificate(t.applicationId);
    expect(after.status).toBe('Preparing');
    expect(await objectsOf(record.id)).toHaveLength(0);
    expect((await attempts(record.id)).map((a) => a.status)).not.toContain('Issued');
    const notices = await owner((c) =>
      c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM certificate_notifications WHERE certificate_id = $1 AND kind = 'CertificateReady'",
        [record.id],
      ),
    );
    expect(notices.rows[0]!.n).toBe(0);
    // The HR signature selection is untouched: the same latest version is still the one a later issuance would print.
    expect(
      await latestSignatureId((await signatoryFor(t.applicationId, isolated.ownerUrl))[0], isolated.ownerUrl),
    ).toBe(signatureId);
    // The normal claim and retry handling still applies: the next run renders again and issues, signed.
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect((await certificate(t.applicationId)).status).toBe('Valid');
    expect((await attempts(record.id)).at(-1)!.status).toBe('Issued');
  });
});

describe('Phase 5.1.2-Fix (F1): an opaque HR signature is checked pixel for pixel', () => {
  /** An opaque RGB signature as the HR page makes from a JPEG (white background, dark strokes). */
  async function opaquePng(width: number, height: number, ink: (x: number) => number): Promise<Uint8Array> {
    const raw = new Uint8Array((width * 3 + 1) * height);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        raw.set(Math.abs(y - ink(x)) < 3 ? [20, 30, 90] : [255, 255, 255], y * (width * 3 + 1) + 1 + x * 3);
    return buildPng({ width, height, colorType: 2, raw });
  }

  it('a blank white image, or another opaque signature, of the same size: not issued; the true one then is', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const [hr] = await signatoryFor(t.applicationId, isolated.ownerUrl);
    const mine = await opaquePng(200, 60, (x) => 30 + Math.round(12 * Math.sin(x / 13)));
    await withDb(async (db) => {
      await db.query('BEGIN');
      await db.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [hr]);
      await db.query(
        `INSERT INTO hr_signatures (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at)
         VALUES ($1, $2, $3, 'image/png', encode(sha256($3), 'hex'), $4, 200, 60, clock_timestamp())`,
        [crypto.randomUUID(), hr, Buffer.from(mine), mine.length],
      );
      await db.query('COMMIT');
    }, isolated.ownerUrl);
    const substitute = (fake: Uint8Array) =>
      browser(async (options) => {
        const src =
          /<img[^>]*data-certificate-signature=""[^>]*src="data:image\/png;base64,([^"]+)"|<img[^>]*src="data:image\/png;base64,([^"]+)"[^>]*data-certificate-signature=""/.exec(
            options.html,
          )!;
        const html = options.html.replace((src[1] ?? src[2])!, btoa(String.fromCharCode(...fake)));
        return new Response(await pdf({ ...options, html }), { headers: { 'content-type': 'application/pdf' } });
      });
    const blank = await opaquePng(200, 60, () => -100);
    const other = await opaquePng(200, 60, (x) => 10 + Math.round(x / 5));
    for (const fake of [blank, other]) {
      expect(await run({ browser: substitute(fake) })).toMatchObject({
        outcome: 'not_issued',
        reason: 'pdf.invalid',
        retryable: false,
      });
      expect((await certificate(t.applicationId)).status).toBe('Preparing');
      expect(await objectsOf(record.id)).toHaveLength(0);
    }
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain(btoa(String.fromCharCode(...mine)).slice(0, 40));
    expect((await certificate(t.applicationId)).status).toBe('Valid');
  });
});

describe('Phase 5.1.1-B: the HR signature is checked by identity, not by size', () => {
  it("a PDF that draws another picture of exactly the signature's size is not issued; the true signature then is", async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const substituted = browser(async (options) => {
      const sig = /<img[^>]*data-certificate-signature=""[^>]*>/.exec(options.html)![0];
      const src = /src="data:image\/png;base64,([^"]+)"/.exec(sig)![1]!;
      const real = await decodePng(Uint8Array.from(atob(src), (c) => c.charCodeAt(0)));
      const fake = signaturePng(real.width, real.height, 97); // same size, other pixels
      const html = options.html.replace(src, btoa(String.fromCharCode(...fake)));
      return new Response(await pdf({ ...options, html }), { headers: { 'content-type': 'application/pdf' } });
    });
    expect(await run({ browser: substituted })).toMatchObject({
      outcome: 'not_issued',
      reason: 'pdf.invalid',
      retryable: false,
    });
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    expect(await objectsOf(record.id)).toHaveLength(0);
    expect((await run({ browser: browser() })).outcome).toBe('issued');
    expect((await certificate(t.applicationId)).status).toBe('Valid');
  });
});

describe('stale data: a PDF is issued only for the records and template it was rendered from', () => {
  async function changingDuringRender(change: (t: Training) => Promise<void>) {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const b = browser(async (options) => {
      await change(t);
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    return { t, record, b, result: await run({ browser: b }) };
  }

  it('a source record changed while rendering (a corrected name): stale, kept Unreferenced; the retry prints the new value', async () => {
    const { t, record, result } = await changingDuringRender((x) =>
      ownerWrite('UPDATE trainees SET full_name = $2 WHERE id = $1', [x.traineeId, 'Corrected Name (synthetic)']),
    );
    expect(result).toMatchObject({ outcome: 'not_issued', reason: 'source.stale', retryable: true });
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain('Corrected Name (synthetic)');
    expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([
      ['Unreferenced', 'source.stale'],
      ['Issued', null],
    ]);
  });

  it('the evaluation corrected while rendering (another grade and comment): stale, never issued with the old ones', async () => {
    const { t, result } = await changingDuringRender((x) =>
      ownerWrite('UPDATE evaluations SET comment = $2 WHERE application_id = $1', [
        x.applicationId,
        'Corrected comment.',
      ]).catch(() =>
        // A submitted evaluation changes only through an authorized correction (database guards): record one.
        owner(async (c) => {
          await c.query('BEGIN');
          await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [
            x.mentorId,
          ]);
          const { rows } = await c.query<{ id: string }>('SELECT id FROM evaluations WHERE application_id = $1', [
            x.applicationId,
          ]);
          await c.query(
            `INSERT INTO evaluation_corrections (id, evaluation_id, corrected_by_id, corrected_at, reason)
               VALUES (gen_random_uuid(), $1, $2, now(), NULL)`,
            [rows[0]!.id, x.mentorId],
          );
          await c.query("UPDATE evaluations SET comment = 'Corrected comment.', version = version + 1 WHERE id = $1", [
            rows[0]!.id,
          ]);
          await c.query('COMMIT');
        }),
      ),
    );
    expect(result).toMatchObject({ outcome: 'not_issued', reason: 'source.stale' });
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain('Corrected comment.');
    expect((await certificate(t.applicationId)).status).toBe('Valid');
  });

  it('the template changed while rendering: stale, the object kept Unreferenced; a retry uses the new template', async () => {
    await saveTemplate(design('classic', 'landscape', 'ar'));
    const { t, record, result } = await changingDuringRender(() => saveTemplate(design('elegant', 'portrait', 'ar')));
    expect(result).toMatchObject({ outcome: 'not_issued', reason: 'source.stale', retryable: true });
    const [stale] = await attempts(record.id);
    expect(stale).toMatchObject({ status: 'Unreferenced', reason: 'source.stale' });
    expect((await objectsOf(record.id)).map((o) => o.key)).toEqual([stale!.storage_key]);
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.pdfOptions.landscape).toBe(false);
    expect((await certificate(t.applicationId)).template_settings?.layout.preset).toBe('elegant');
    await saveTemplate(design('classic', 'landscape', 'ar'));
  });

  it('eligibility lost while rendering (the training returned to Active): not ready, not issued, stays Preparing', async () => {
    let assignmentId = '';
    const t = await training();
    assignmentId = t.assignmentId;
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const b = browser(async (options) => {
      await ownerWrite("UPDATE assignments SET status = 'Active' WHERE id = $1", [assignmentId]);
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    expect(await run({ browser: b })).toMatchObject({
      outcome: 'not_issued',
      reason: 'source.not_ready',
      retryable: false,
    });
    expect(await certificate(t.applicationId)).toMatchObject({ status: 'Preparing', eligible: false });
    expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([
      ['Unreferenced', 'source.not_ready'],
    ]);
    expect(await run()).toEqual({ outcome: 'idle', blocked: {} }); // never picked again while not eligible
  });
});

describe('cases that need an owner decision are blocked, never decided here', () => {
  it('a training with a mentor transfer (printed start date undecided) and a stored comment over 300 characters', async () => {
    const transferred = await training();
    const earlier = await seedAssignment(
      transferred.applicationId,
      transferred.mentorId,
      addDays(today(), -40),
      addDays(today(), -31),
      'Transferred',
      isolated.ownerUrl,
    );
    await ownerWrite(
      `WITH d AS (
         INSERT INTO transfer_decisions (id, application_id, from_assignment_id, incoming_employee_id, effective_date, reason,
                                         decided_by_id, decided_at, status, resolved_at, resolved_by_id)
         VALUES (gen_random_uuid(), $4, $1, $3, current_date - 31, 'Synthetic transfer', $3, now(), 'Executed', now(), $3)
         RETURNING id)
       INSERT INTO assignment_transfers (id, from_assignment_id, to_assignment_id, transferred_by_id, transferred_at, decision_id)
       SELECT gen_random_uuid(), $1, $2, $3, now(), d.id FROM d`,
      [earlier, transferred.assignmentId, transferred.mentorId, transferred.applicationId],
    );
    await submitted(transferred, [5]);
    const long = await training();
    await submitted(long, [5], 'ت'.repeat(301));

    const b = browser();
    expect(await run({ browser: b })).toEqual({
      outcome: 'idle',
      blocked: { 'transfer.start_date_undecided': 1, 'comment.over_limit': 1 },
    });
    expect(b.calls).toEqual([]);
    for (const t of [transferred, long]) {
      const record = await certificate(t.applicationId);
      expect(record).toMatchObject({ status: 'Preparing', eligible: true });
      expect(await attempts(record.id)).toEqual([]);
    }
  });
});

describe('database protections (ims_app and the schema owner)', () => {
  let issued: CertificateRow;
  beforeAll(async () => {
    const a = await training();
    await submitted(a, [5]);
    expect((await run()).outcome).toBe('issued');
    issued = await certificate(a.applicationId);
  });

  it('the Worker cannot write a status or an issuance column, and cannot delete', async () => {
    for (const sql of [
      "UPDATE certificates SET status = 'Valid' WHERE id = $1",
      "UPDATE certificates SET visibility = 'Private' WHERE id = $1",
      "UPDATE certificates SET pdf_storage_key = 'certificates/x.pdf' WHERE id = $1",
      'UPDATE certificates SET issued_at = now() WHERE id = $1',
      "UPDATE certificates SET language = 'en' WHERE id = $1",
      'DELETE FROM certificates WHERE id = $1',
      'DELETE FROM certificate_pdf_attempts WHERE certificate_id = $1',
    ]) {
      expect(await attempt(isolated.appUrl, sql, [issued.id])).toBe('42501');
    }
  });

  it('only ims_issue_certificate issues, even for the schema owner; an issued certificate never changes', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    // Even a complete, consistent direct write by the schema owner: only the function may issue.
    expect(
      await attempt(
        isolated.ownerUrl,
        `UPDATE certificates SET status = 'Valid', verification_code = '0WNERD1RECT10000000000000A', language = 'ar', visibility = 'Private',
                template_settings = '{}', final_assignment_id = $2, pdf_storage_key = 'certificates/' || id || '/' || gen_random_uuid() || '.pdf',
                pdf_sha256 = repeat('a', 64), pdf_size_bytes = 2048, issued_at = now()
          WHERE id = $1`,
        [record.id, t.assignmentId],
      ),
    ).toBe('23001 certificates_issued_by_function');
    for (const sql of [
      "UPDATE certificates SET status = 'Preparing' WHERE id = $1",
      "UPDATE certificates SET pdf_sha256 = repeat('0', 64) WHERE id = $1",
      "UPDATE certificates SET language = 'en' WHERE id = $1",
      'UPDATE certificates SET updated_at = now() WHERE id = $1',
    ]) {
      expect(await attempt(isolated.ownerUrl, sql, [issued.id])).toBe('23001 certificates_valid_immutable');
    }
    // Issue it, so no ready certificate is left behind.
    expect((await run()).outcome).toBe('issued');
  });

  it('a record is created Preparing without a code; a verification code is set once and never changes', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const set = (code: string) =>
      attempt(isolated.appUrl, 'UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, code]);
    expect(await set('lowercase-no')).toBe('23514 ck_certificates_verification_code');
    expect(await set('0ABCDEFGHJKMNPQRSTVWXYZ012')).toBe('accepted');
    expect(await set('0ABCDEFGHJKMNPQRSTVWXYZ013')).toBe('23001 certificates_verification_code_immutable');
    expect(
      await attempt(isolated.ownerUrl, 'UPDATE certificates SET verification_code = NULL WHERE id = $1', [record.id]),
    ).toBe('23001 certificates_verification_code_immutable');
    const other = await training();
    await submitted(other, [5]);
    const otherRecord = await certificate(other.applicationId);
    expect(
      await attempt(isolated.appUrl, 'UPDATE certificates SET verification_code = $2 WHERE id = $1', [
        otherRecord.id,
        '0ABCDEFGHJKMNPQRSTVWXYZ012',
      ]),
    ).toBe('23505 ux_certificates_verification_code');
    expect((await run()).outcome).toBe('issued');
    expect((await run()).outcome).toBe('issued');
    expect((await certificate(t.applicationId)).verification_code).toBe('0ABCDEFGHJKMNPQRSTVWXYZ012');
  });

  it('the function: SECURITY DEFINER owned by the schema owner, fixed search path, EXECUTE for ims_issuer only', async () => {
    const { rows } = await owner((c) =>
      c.query(
        `SELECT p.prosecdef AS secdef, p.proconfig AS config,
                pg_get_userbyid(p.proowner) = (SELECT tableowner FROM pg_tables WHERE tablename = 'certificates') AS owned_by_schema_owner,
                EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS public_exec,
                has_function_privilege('ims_app', p.oid, 'EXECUTE') AS app_exec,
                has_function_privilege('ims_issuer', p.oid, 'EXECUTE') AS issuer_exec,
                (SELECT array_agg(pg_get_userbyid(x.grantee)::text ORDER BY 1) FROM aclexplode(p.proacl) x
                  WHERE x.privilege_type = 'EXECUTE' AND x.grantee <> p.proowner) AS grantees,
                pg_has_role('ims_app', 'ims_issuer', 'MEMBER') AS app_is_issuer,
                pg_has_role('ims_issuer', 'ims_app', 'MEMBER') AS issuer_is_app
           FROM pg_proc p WHERE p.proname = 'ims_issue_certificate'`,
      ),
    );
    expect(rows).toEqual([
      {
        secdef: true,
        config: ['search_path=pg_catalog, public, pg_temp'],
        owned_by_schema_owner: true,
        public_exec: false,
        app_exec: false,
        issuer_exec: true,
        grantees: ['ims_issuer'],
        app_is_issuer: false,
        issuer_is_app: false,
      },
    ]);
  });

  it('ims_app cannot issue: not with a forged System actor, not with its own claim and fabricated PDF metadata', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    // Everything ims_app may legitimately do for a claim, then a fabricated hash and size for an object never written.
    const attemptId = crypto.randomUUID();
    await asWorker(async (q) => {
      await q.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, newVerificationCode()]);
      await q.query(
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
         VALUES ($1, $2, $3, 'Pending', now())`,
        [attemptId, record.id, `${CERTIFICATE_PDF_PREFIX}${record.id}/${crypto.randomUUID()}.pdf`],
      );
    });
    const settings = JSON.stringify({ ...design('classic', 'landscape', 'ar') });
    const sig = await signatoryFor(t.applicationId, isolated.ownerUrl);
    const args = [record.id, attemptId, 'ar', settings, null, t.assignmentId, 'f'.repeat(64), 4096, ...sig];
    const call = 'SELECT ims_issue_certificate($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10)';
    for (const actor of ['System', 'Staff', '']) {
      expect(await attempt(isolated.appUrl, call, args, actor)).toBe('42501'); // permission denied for function
    }
    // Nor directly, nor by pretending the attempt was issued.
    expect(await attempt(isolated.appUrl, "UPDATE certificates SET status = 'Valid' WHERE id = $1", [record.id])).toBe(
      '42501',
    );
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE certificate_pdf_attempts SET status = 'Issued', pdf_sha256 = repeat('f', 64), pdf_size_bytes = 4096, resolved_at = now() WHERE id = $1",
        [attemptId],
      ),
    ).toBe('23001 certificate_pdf_attempts_issued_matches');

    // Even if EXECUTE were granted to ims_app by mistake, the function refuses every session that is not ims_issuer.
    await owner((c) =>
      c.query(
        'GRANT EXECUTE ON FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid) TO ims_app',
      ),
    );
    try {
      expect(await attempt(isolated.appUrl, call, args, 'System')).toBe('42501 certificates_issuer_role');
    } finally {
      await owner((c) =>
        c.query(
          'REVOKE EXECUTE ON FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid) FROM ims_app',
        ),
      );
    }
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    // Release the hand-made claim through the lease, then issue normally.
    clock += ISSUANCE_LEASE_MS;
    expect((await run()).outcome).toBe('issued');
  });

  it('ims_issuer: System actor required (audit), and every record, attempt and source check holds', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const attemptId = crypto.randomUUID();
    await asWorker(async (q) => {
      await q.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, newVerificationCode()]);
      await q.query(
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
         VALUES ($1, $2, $3, 'Pending', now())`,
        [attemptId, record.id, `${CERTIFICATE_PDF_PREFIX}${record.id}/${crypto.randomUUID()}.pdf`],
      );
    });
    const settings = JSON.stringify(design('classic', 'landscape', 'ar'));
    const call = 'SELECT ims_issue_certificate($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10) AS o';
    const sig = await signatoryFor(t.applicationId, isolated.ownerUrl);
    const args = [record.id, attemptId, 'ar', settings, null, t.assignmentId, 'a'.repeat(64), 4096, ...sig];
    for (const actor of ['Staff', 'Trainee', 'Anonymous', '']) {
      expect(await attempt(isolated.issuerUrl, call, args, actor)).toBe('42501 certificates_issued_by_system');
    }
    const outcome = (values: unknown[]) =>
      asIssuer((q) => q.query<{ o: string }>(call, values)).then((r) => r.rows[0]!.o);
    expect(await outcome([record.id, crypto.randomUUID(), ...args.slice(2)])).toBe('attempt_invalid'); // made up
    const [issuedAttempt] = await attempts(issued.id);
    expect(await outcome([record.id, issuedAttempt!.id, ...args.slice(2)])).toBe('attempt_invalid'); // another's
    expect(await attempt(isolated.issuerUrl, call, [record.id, attemptId, 'en', ...args.slice(3)])).toBe(
      '23001 certificates_issuance_values', // the language must be the template's
    );
    // Another training's assignment, or an earlier (not the current final) assignment: not ready.
    const other = await training();
    expect(
      await outcome([record.id, attemptId, 'ar', settings, null, other.assignmentId, 'a'.repeat(64), 4096, ...sig]),
    ).toBe('not_ready');
    const earlier = await seedAssignment(
      t.applicationId,
      t.mentorId,
      addDays(today(), -60),
      addDays(today(), -45),
      'Completed',
      isolated.ownerUrl,
    );
    // Made the earlier one (it was seeded last); the training's final assignment stays t.assignmentId.
    await ownerWrite("UPDATE assignments SET created_at = created_at - interval '1 day' WHERE id = $1", [earlier]);
    expect(await outcome([record.id, attemptId, 'ar', settings, null, earlier, 'a'.repeat(64), 4096, ...sig])).toBe(
      'not_ready',
    );
    // The issuer role cannot create a claim, a code or a certificate, nor write a status directly.
    for (const sql of [
      "UPDATE certificates SET status = 'Valid' WHERE id = $1",
      'UPDATE certificates SET verification_code = NULL WHERE id = $1',
      `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
       SELECT gen_random_uuid(), c.id, 'certificates/' || c.id || '/' || gen_random_uuid() || '.pdf', 'Pending', now()
         FROM certificates c WHERE c.id = $1`,
      'DELETE FROM certificate_pdf_attempts WHERE certificate_id = $1',
      'DELETE FROM certificates WHERE id = $1',
    ]) {
      expect(await attempt(isolated.issuerUrl, sql, [record.id])).toBe('42501');
    }
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    clock += ISSUANCE_LEASE_MS;
    expect((await run()).outcome).toBe('issued');
  });

  it('trust boundary (documented, not a defect): the database cannot see R2, so it records what ims_issuer declares', async () => {
    // ims_issuer, given a genuine claim, can declare a hash and size for an object that was never written: PostgreSQL
    // has no access to R2. The issuance code verifies the object (twice) before calling; nothing else can.
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const attemptId = crypto.randomUUID();
    const key = `${CERTIFICATE_PDF_PREFIX}${record.id}/${crypto.randomUUID()}.pdf`;
    await asWorker(async (q) => {
      await q.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, newVerificationCode()]);
      await q.query(
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
         VALUES ($1, $2, $3, 'Pending', now())`,
        [attemptId, record.id, key],
      );
    });
    const sig = await signatoryFor(t.applicationId, isolated.ownerUrl);
    const outcome = await asIssuer((q) =>
      q.query<{ o: string }>('SELECT ims_issue_certificate($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10) AS o', [
        record.id,
        attemptId,
        'ar',
        JSON.stringify(design('classic', 'landscape', 'ar')),
        null,
        t.assignmentId,
        'b'.repeat(64),
        4096,
        ...sig,
      ]),
    ).then((r) => r.rows[0]!.o);
    expect(outcome).toBe('issued');
    expect(await bucket.head(key)).toBeNull(); // recorded, never stored: only the issuance code's R2 check prevents this
    expect((await certificate(t.applicationId)).pdf_storage_key).toBe(key); // the key is the attempt's, never chosen
  });

  it('ims_issuer: exactly the privileges of the issuance transaction', async () => {
    const { rows } = await owner((c) =>
      c.query<{ table: string; privilege: string }>(
        `SELECT t AS table, p AS privilege FROM unnest($1::text[]) AS t,
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) AS p
          WHERE has_table_privilege('ims_issuer', format('public.%I', t), p) ORDER BY 1, 2`,
        [
          [
            'audit_logs',
            'assignment_transfers',
            'assignments',
            'certificate_pdf_attempts',
            'certificate_templates',
            'certificates',
            'employees',
            'evaluation_scores',
            'evaluations',
            'fields',
            'trainees',
            'training_applications',
            'user_sessions',
            'notifications',
            'application_attachments',
            'roles',
          ],
        ],
      ),
    );
    expect(rows.map((r) => `${r.table}:${r.privilege}`)).toEqual([
      'assignment_transfers:SELECT',
      'assignments:SELECT',
      'audit_logs:INSERT',
      'certificate_pdf_attempts:SELECT',
      'certificate_templates:SELECT',
      'certificates:SELECT',
      'employees:SELECT',
      'evaluation_scores:SELECT',
      'evaluations:SELECT',
      'fields:SELECT',
      'trainees:SELECT',
      'training_applications:SELECT',
    ]);
    const { rows: columns } = await owner((c) =>
      c.query<{ table: string; columns: string[] }>(
        `SELECT table_name AS table, array_agg(column_name::text ORDER BY column_name) AS columns
           FROM information_schema.column_privileges
          WHERE grantee = 'ims_issuer' AND privilege_type IN ('UPDATE', 'INSERT') AND table_name <> 'audit_logs'
          GROUP BY 1 ORDER BY 1`,
      ),
    );
    expect(columns).toEqual([
      {
        table: 'certificate_pdf_attempts',
        columns: ['pdf_sha256', 'pdf_size_bytes', 'reason', 'resolved_at', 'status'],
      },
      { table: 'certificates', columns: ['eligible', 'missing_items', 'updated_at'] },
    ]);
    const { rows: role } = await owner((c) =>
      c.query(
        `SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication,
                has_database_privilege('ims_issuer', current_database(), 'TEMPORARY') AS temp,
                has_schema_privilege('ims_issuer', 'public', 'CREATE') AS create
           FROM pg_roles WHERE rolname = 'ims_issuer'`,
      ),
    );
    expect(role).toEqual([
      {
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
        rolreplication: false,
        temp: false,
        create: false,
      },
    ]);
  });

  it('PDF attempts: created Pending for a Preparing record only, resolved once, Issued only as the issued PDF', async () => {
    const key = (id: string) => `${CERTIFICATE_PDF_PREFIX}${id}/${crypto.randomUUID()}.pdf`;
    const insert = (certificateId: string, status = 'Pending') =>
      attempt(
        isolated.appUrl,
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, now())`,
        [certificateId, key(certificateId), status],
      );
    expect(await insert(issued.id)).toBe('23001 certificate_pdf_attempts_certificate_preparing');
    const [done] = await attempts(issued.id);
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE certificate_pdf_attempts SET status = 'Pending', resolved_at = NULL WHERE id = $1",
        [done!.id],
      ),
    ).toBe('23001 certificate_pdf_attempts_resolved_immutable');
    expect(
      await attempt(isolated.appUrl, 'UPDATE certificate_pdf_attempts SET storage_key = $2 WHERE id = $1', [
        done!.id,
        key(issued.id),
      ]),
    ).toBe('42501');

    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    await asWorker((q) =>
      q.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, newVerificationCode()]),
    );
    expect(await insert(record.id, 'Issued')).toBe('23001 certificate_pdf_attempts_created_pending');
    expect(await insert(record.id)).toBe('accepted');
    expect(await insert(record.id)).toBe('23505 ux_certificate_pdf_attempts_certificate_id'); // one claim at a time
    const [pending] = await attempts(record.id);
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE certificate_pdf_attempts SET status = 'Issued', pdf_sha256 = repeat('a', 64), pdf_size_bytes = 2048, resolved_at = now() WHERE id = $1",
        [pending!.id],
      ),
    ).toBe('23001 certificate_pdf_attempts_issued_matches');
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE certificate_pdf_attempts SET status = 'Unreferenced', reason = 'made.up', resolved_at = now() WHERE id = $1",
        [pending!.id],
      ),
    ).toBe('23514 ck_certificate_pdf_attempts_reason');
    // Hand-made claim: released through the lease, then issued normally.
    clock += ISSUANCE_LEASE_MS;
    expect((await run()).outcome).toBe('issued');
  });

  it('column-level privileges exactly as granted', async () => {
    const { rows } = await owner((c) =>
      c.query<{ table: string; privilege: string; columns: string[] }>(
        `SELECT table_name AS table, privilege_type AS privilege, array_agg(column_name::text ORDER BY column_name) AS columns
           FROM information_schema.column_privileges
          WHERE grantee = 'ims_app' AND table_name IN ('certificates', 'certificate_pdf_attempts')
            AND privilege_type IN ('INSERT', 'UPDATE')
          GROUP BY 1, 2 ORDER BY 1, 2`,
      ),
    );
    expect(rows).toEqual([
      {
        table: 'certificate_pdf_attempts',
        privilege: 'INSERT',
        columns: ['certificate_id', 'created_at', 'id', 'status', 'storage_key'],
      },
      {
        table: 'certificate_pdf_attempts',
        privilege: 'UPDATE',
        columns: ['pdf_sha256', 'pdf_size_bytes', 'reason', 'resolved_at', 'status'],
      },
      {
        table: 'certificates',
        privilege: 'INSERT',
        columns: [
          'application_id',
          'created_at',
          'eligible',
          'evaluation_id',
          'id',
          'missing_items',
          'status',
          'updated_at',
        ],
      },
      {
        table: 'certificates',
        privilege: 'UPDATE',
        columns: ['eligible', 'missing_items', 'updated_at', 'verification_code'],
      },
    ]);
  });
});

describe('future revocation, correction and reactivation: compatible, not implemented', () => {
  it('Phase 2H: Invalid only through the lifecycle functions; no direct change of an issued certificate', async () => {
    const t = await training();
    await submitted(t, [5]);
    expect((await run()).outcome).toBe('issued');
    const issued = await certificate(t.applicationId);
    const { rows: functions } = await owner((c) =>
      c.query<{ proname: string }>(
        `SELECT proname FROM pg_proc WHERE proname ~ '(revoke|reactivat|correct|invalid)' AND proname ILIKE '%certificate%'
          ORDER BY proname`,
      ),
    );
    // Phase 2H added the lifecycle functions (tested in certificate-management.test.ts and below); Phase 2I the trigger
    // that records the "reactivated" notice (certificate-notifications.test.ts).
    expect(functions.map((f) => f.proname)).toEqual([
      'ims_certificate_corrected_date',
      'ims_certificate_correction_requester',
      'ims_certificate_corrections_guard',
      'ims_certificate_notify_reactivated',
      'ims_reactivate_certificate',
      'ims_reactivate_certificate_with_pdf',
      'ims_request_certificate_correction',
      'ims_reset_certificate_correction',
      'ims_revoke_certificate',
      'ims_save_certificate_correction',
    ]);
    // Valid → Invalid only through ims_revoke_certificate: a direct write is refused, also for the owner, and no
    // other change of an issued certificate is possible.
    for (const sql of [
      "UPDATE certificates SET status = 'Invalid' WHERE id = $1",
      "UPDATE certificates SET status = 'Preparing' WHERE id = $1",
      'UPDATE certificates SET verification_code = $2 WHERE id = $1',
    ]) {
      expect(
        await attempt(isolated.ownerUrl, sql, sql.includes('$2') ? [issued.id, newVerificationCode()] : [issued.id]),
      ).toBe('23001 certificates_valid_immutable');
    }
    expect(
      await attempt(isolated.ownerUrl, 'ALTER TABLE certificates VALIDATE CONSTRAINT ck_certificates_status'),
    ).toBe('accepted');
  });

  it('what the later lifecycle relies on already holds: one code forever, every PDF key kept, history immutable', async () => {
    const t = await training();
    await submitted(t, [5]);
    // Two renderings (one refused, one issued): both keys stay recorded, the certificate points to the latest valid one.
    expect((await run({ browser: browser(() => new Response('{}', { status: 503 })) })).outcome).toBe('not_issued');
    expect((await run()).outcome).toBe('issued');
    const record = await certificate(t.applicationId);
    const history = await attempts(record.id);
    expect(history.map((a) => a.status)).toEqual(['Failed', 'Issued']);
    expect(history[1]!.storage_key).toBe(record.pdf_storage_key);
    // The code is stable (C13) and unique: a later reactivation keeps it by construction (the guard).
    expect(isVerificationCode(record.verification_code)).toBe(true);
    const { rows } = await owner((c) =>
      c.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE indexname = 'ux_certificates_verification_code'",
      ),
    );
    expect(rows[0]!.indexdef).toMatch(/UNIQUE INDEX/);
  });
});

describe('privacy', () => {
  it('audit entries and results hold identifiers and codes only: no name, comment or grade; hidden from the Admin viewer', async () => {
    const t = await training({ name: 'PRIVATE-NAME (synthetic)' });
    await submitted(t, [5], 'PRIVATE-COMMENT synthetic');
    const result = await run();
    expect(result.outcome).toBe('issued');
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|Excellent/);
    const { rows } = await owner((c) =>
      c.query<{ text: string; actor: string }>(
        `SELECT coalesce(old_values::text, '') || coalesce(new_values::text, '') AS text, actor_type AS actor
           FROM audit_logs WHERE table_name IN ('certificates', 'certificate_pdf_attempts')`,
      ),
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.text).not.toMatch(/PRIVATE|ممتاز|Excellent|مرشد|سارة/);
      expect(row.actor).toBe('System');
    }
    // The Admin viewer refuses these tables like tables that do not exist, and never lists their entries.
    for (const table of ['certificates', 'certificate_pdf_attempts']) {
      expect((await admin.client.get(`${AUDIT_URL}?table=${table}`)).status).toBe(400);
    }
    const page = JSON.stringify(await (await admin.client.get(AUDIT_URL)).json());
    expect(page).not.toMatch(/certificate_pdf_attempts|"table":"certificates"/);
  });
});

describe('correction with a new PDF (Phase 2H; implemented, disabled unless activated)', () => {
  const ACTIVE = { ownerDecisions: [...CORRECTION_OPEN_DECISIONS] };
  async function correct(overrides: Record<string, unknown> = {}) {
    const d = deps();
    try {
      return await correctNextCertificate({ ...d, activation: ACTIVE, ...overrides } as never);
    } finally {
      await d.close();
    }
  }
  const responsibleHr = (applicationId: string) =>
    owner((c) =>
      c.query<{ id: string }>('SELECT decided_by_id AS id FROM training_applications WHERE id = $1', [applicationId]),
    ).then((r) => r.rows[0]!.id);
  /** As ims_app with the HR as audit actor: what the HR routes do after the session check. */
  const asHr = (hrId: string, sql: string, params: unknown[]) =>
    withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [hrId]);
      const { rows } = await c.query<{ o: string }>(sql, params);
      await c.query('COMMIT');
      return rows[0]!.o;
    }, isolated.appUrl);
  /** An issued certificate, revoked by its responsible HR, with a correction requested. */
  async function revokedForCorrection(values: Parameters<typeof training>[0] = {}) {
    await saveTemplate(design('classic', 'landscape', 'ar'));
    const t = await training(values);
    await submitted(t, [4, 4]); // Very Good
    expect((await run()).outcome).toBe('issued');
    const before = await certificate(t.applicationId);
    const hr = await responsibleHr(t.applicationId);
    expect(
      await asHr(hr, 'SELECT ims_revoke_certificate($1, $2, $3, now()) AS o', [before.id, hr, 'Synthetic error']),
    ).toBe('revoked');
    expect(await asHr(hr, 'SELECT ims_request_certificate_correction($1, $2, now()) AS o', [before.id, hr])).toBe(
      'requested',
    );
    return { t, before, hr };
  }
  const events = (id: string) =>
    owner((c) =>
      c.query<{ kind: string; pdf_storage_key: string | null }>(
        'SELECT kind, pdf_storage_key FROM certificate_lifecycle_events WHERE certificate_id = $1 ORDER BY occurred_at, id',
        [id],
      ),
    ).then((r) => r.rows);

  it('refuses to run until the HR signature (C8) and the reactivation e-mail (C20) are decided', async () => {
    const { t } = await revokedForCorrection();
    const b = browser();
    for (const activation of [null, { ownerDecisions: ['hrSignature'] }]) {
      expect(await correct({ activation, browser: b })).toMatchObject({ outcome: 'disabled' });
    }
    expect(CORRECTION_OPEN_DECISIONS).toEqual(['hrSignature', 'reactivationEmail']);
    expect(b.calls).toEqual([]);
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    // Completed now with the decisions passed, so later tests start clean.
    expect((await correct()).outcome).toBe('reactivated');
  });

  it('a corrected source value, the original design and language, a new PDF; the earlier PDF stays stored', async () => {
    const { t, before, hr } = await revokedForCorrection();
    // The source record is fixed (not by certificate management), and the template changes meanwhile.
    await ownerWrite('UPDATE trainees SET full_name = $2 WHERE id = $1', [t.traineeId, 'Corrected Name (synthetic)']);
    await saveTemplate(design('elegant', 'portrait', 'en'));
    const b = browser();
    expect(await correct({ browser: b })).toEqual({ outcome: 'reactivated', certificateId: before.id });
    await saveTemplate(design('classic', 'landscape', 'ar'));

    const html = b.calls[0]!.html;
    expect(html).toContain('Corrected Name (synthetic)');
    expect(html).toContain('lang="ar"'); // the original language (C35), not the current template's
    expect(b.calls[0]!.pdfOptions.landscape).toBe(true); // the original design (classic landscape)
    expect(html).toContain('جيد جدًا'); // the R27 grade, re-read (Very Good), never typed in
    expect(decodePageQr(html)).toBe(`${VERIFICATION_URL_BASE}${before.verification_code}`); // same code and QR

    const after = await certificate(t.applicationId);
    expect(after).toMatchObject({
      id: before.id,
      status: 'Valid',
      verification_code: before.verification_code,
      language: before.language,
      visibility: before.visibility,
      final_assignment_id: before.final_assignment_id,
      issued_at: before.issued_at,
    });
    expect(after.template_settings).toEqual(before.template_settings);
    expect(after.pdf_storage_key).not.toBe(before.pdf_storage_key);
    expect(await bucket.head(before.pdf_storage_key!)).not.toBeNull(); // C36: the earlier version is kept
    const head = (await bucket.head(after.pdf_storage_key!))!;
    expect(head.size).toBe(after.pdf_size_bytes);
    expect((await attempts(before.id)).map((a) => a.status)).toEqual(['Issued', 'Issued']);
    expect(await events(before.id)).toEqual([
      { kind: 'Revoked', pdf_storage_key: null },
      { kind: 'CorrectionRequested', pdf_storage_key: null },
      { kind: 'Reactivated', pdf_storage_key: after.pdf_storage_key },
    ]);
    expect(hr).toBeTruthy();
  });

  it('the HR who asked is no longer responsible: nothing is rendered or reactivated until the new HR decides', async () => {
    const { t, before } = await revokedForCorrection();
    const next = await signInStaff(api, 'HR');
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, { hrId: next.user.id }))
        .status,
    ).toBeLessThan(300);
    const b = browser();
    expect(await correct({ browser: b })).toEqual({ outcome: 'idle', blocked: {} });
    expect(b.calls).toEqual([]);
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    // The new responsible HR asks again; then it is completed.
    expect(
      await asHr(next.user.id, 'SELECT ims_request_certificate_correction($1, $2, now()) AS o', [
        before.id,
        next.user.id,
      ]),
    ).toBe('requested');
    expect((await correct()).outcome).toBe('reactivated');
  });

  it('the responsibility changes while rendering: the completion refuses (C41, C55); the object is kept', async () => {
    const { t, before } = await revokedForCorrection();
    const next = await signInStaff(api, 'HR');
    const b = browser(async (options) => {
      expect(
        (
          await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, {
            hrId: next.user.id,
          })
        ).status,
      ).toBeLessThan(300);
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    expect(await correct({ browser: b })).toMatchObject({ outcome: 'not_reactivated', reason: 'issuance.refused' });
    const after = await certificate(t.applicationId);
    expect(after).toMatchObject({ status: 'Invalid', pdf_storage_key: before.pdf_storage_key });
    const [, refused] = await attempts(before.id);
    expect(refused).toMatchObject({ status: 'Unreferenced', reason: 'issuance.refused' });
    expect(await bucket.head(refused!.storage_key)).not.toBeNull();
    expect(
      await asHr(next.user.id, 'SELECT ims_request_certificate_correction($1, $2, now()) AS o', [
        before.id,
        next.user.id,
      ]),
    ).toBe('requested');
    expect((await correct()).outcome).toBe('reactivated');
  });

  it('Browser Run 429 and a source changed while rendering: not reactivated, Invalid kept; a later run completes', async () => {
    const { t, before } = await revokedForCorrection();
    expect(
      await correct({ browser: browser(() => new Response('{}', { status: 429, headers: { 'retry-after': '11' } })) }),
    ).toMatchObject({
      outcome: 'not_reactivated',
      reason: 'browser.rate_limited',
      retryable: true,
    });
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    const stale = browser(async (options) => {
      await ownerWrite('UPDATE trainees SET full_name = $2 WHERE id = $1', [t.traineeId, 'Changed While Rendering']);
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    expect(await correct({ browser: stale })).toMatchObject({ outcome: 'not_reactivated', reason: 'source.stale' });
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    expect((await correct()).outcome).toBe('reactivated');
    expect((await attempts(before.id)).map((a) => [a.status, a.reason])).toEqual([
      ['Issued', null],
      ['Failed', 'browser.rate_limited'],
      ['Unreferenced', 'source.stale'],
      ['Issued', null],
    ]);
  });

  it('Phase 5.1.1 (M1): a corrected PDF without the historical signature painted is refused: Invalid kept; a later run completes', async () => {
    const { t, before } = await revokedForCorrection();
    const unsigned = browser(
      async (options) =>
        new Response(await pdf({ ...options, html: '' }), { headers: { 'content-type': 'application/pdf' } }),
    );
    expect(await correct({ browser: unsigned })).toMatchObject({
      outcome: 'not_reactivated',
      reason: 'pdf.invalid',
      retryable: false,
    });
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    const b = browser();
    expect((await correct({ browser: b })).outcome).toBe('reactivated');
    expect(b.calls[0]!.html).toMatch(/<img[^>]*data-certificate-signature=""/);
    const statuses = (await attempts(before.id)).map((a) => [a.status, a.reason]);
    expect(statuses[0]).toEqual(['Issued', null]); // the original issuance
    expect(statuses.at(-1)).toEqual(['Issued', null]); // the completed correction
    expect(statuses.slice(1, -1).map(([status]) => status)).not.toContain('Issued'); // the refused PDF never counted
  });

  const saveCorrection = (
    hr: string,
    id: string,
    values: Partial<Record<'name' | 'university' | 'field' | 'start' | 'end' | 'hours' | 'mentor', unknown>>,
  ) =>
    asHr(hr, 'SELECT ims_save_certificate_correction($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) AS o', [
      id,
      hr,
      values.name ?? null,
      values.university ?? null,
      values.field ?? null,
      values.start ?? null,
      values.end ?? null,
      values.hours ?? null,
      values.mentor ?? null,
    ]);

  it('C80: the corrected PDF prints the saved values; grade and comment stay R27; design, language and QR unchanged', async () => {
    const { t, before, hr } = await revokedForCorrection();
    const sourcesBefore = await owner((c) =>
      c.query(
        'SELECT to_jsonb(a) AS a, (SELECT to_jsonb(e) FROM evaluations e WHERE e.application_id = a.id) AS e FROM training_applications a WHERE a.id = $1',
        [t.applicationId],
      ),
    ).then((r) => r.rows[0]);
    expect(
      await saveCorrection(hr, before.id, {
        name: 'Corrected Trainee (synthetic)',
        university: 'جامعة مصحّحة Synthetic',
        field: 'Corrected Field',
        start: '2026-05-03',
        end: '2026-07-04',
        hours: 123,
        mentor: 'Corrected Mentor (synthetic)',
      }),
    ).toBe('saved');
    await saveTemplate(design('modern', 'portrait', 'en')); // the current template changes: never used for a correction
    const b = browser();
    expect(await correct({ browser: b })).toEqual({ outcome: 'reactivated', certificateId: before.id });
    await saveTemplate(design('classic', 'landscape', 'ar'));
    const html = b.calls[0]!.html;
    for (const value of [
      'Corrected Trainee (synthetic)',
      'جامعة مصحّحة Synthetic',
      'Corrected Field',
      'Corrected Mentor (synthetic)',
      '123',
    ]) {
      expect(html).toContain(value);
    }
    expect(html).toContain('جيد جدًا'); // the authoritative R27 grade (Very Good)
    expect(html).toContain(COMMENT_AR); // the authoritative R27 comment, whole
    expect(html).toContain('lang="ar"');
    expect(b.calls[0]!.pdfOptions.landscape).toBe(true);
    expect(decodePageQr(html)).toBe(`${VERIFICATION_URL_BASE}${before.verification_code}`);
    const after = await certificate(t.applicationId);
    expect(after).toMatchObject({
      status: 'Valid',
      verification_code: before.verification_code,
      language: before.language,
      visibility: before.visibility,
    });
    expect(after.template_settings).toEqual(before.template_settings);
    expect(after.pdf_storage_key).not.toBe(before.pdf_storage_key);
    expect(await bucket.head(before.pdf_storage_key!)).not.toBeNull();
    // The authoritative records are exactly as before (only certificate-only values were corrected).
    expect(
      await owner((c) =>
        c.query(
          'SELECT to_jsonb(a) AS a, (SELECT to_jsonb(e) FROM evaluations e WHERE e.application_id = a.id) AS e FROM training_applications a WHERE a.id = $1',
          [t.applicationId],
        ),
      ).then((r) => r.rows[0]),
    ).toEqual(sourcesBefore);
  });

  it('C80: a correction saved while rendering makes that PDF stale; R2 and Browser Run failures keep it Invalid', async () => {
    const { t, before, hr } = await revokedForCorrection();
    expect(await saveCorrection(hr, before.id, { hours: 111 })).toBe('saved');
    const changing = browser(async (options) => {
      expect(await saveCorrection(hr, before.id, { hours: 222 })).toBe('saved');
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    expect(await correct({ browser: changing })).toMatchObject({ outcome: 'not_reactivated', reason: 'source.stale' });
    const failingBucket = {
      ...bucket,
      head: bucket.head.bind(bucket),
      put: async () => {
        throw new Error('r2 down');
      },
    } as unknown as R2Bucket;
    expect(await correct({ bucket: failingBucket })).toMatchObject({
      outcome: 'not_reactivated',
      reason: 'storage.failed',
    });
    expect(await correct({ browser: browser(() => new Response('{}', { status: 503 })) })).toMatchObject({
      outcome: 'not_reactivated',
      reason: 'browser.unavailable',
    });
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    const b = browser();
    expect((await correct({ browser: b })).outcome).toBe('reactivated');
    expect(b.calls[0]!.html).toContain('222'); // the latest saved value
  });

  const resetCorrection = (hr: string, id: string, field: string) =>
    asHr(hr, 'SELECT ims_reset_certificate_correction($1, $2, $3, now()) AS o', [id, hr, field]);

  it('C80 removal: the corrected PDF prints the official value again; the other corrections stay', async () => {
    const { t, before, hr } = await revokedForCorrection({ name: 'Official Name (synthetic)' });
    expect(await saveCorrection(hr, before.id, { name: 'Corrected Name (synthetic)', hours: 123 })).toBe('saved');
    expect(await resetCorrection(hr, before.id, 'traineeName')).toBe('reset');
    expect(await resetCorrection(hr, before.id, 'traineeName')).toBe('not_corrected');
    const b = browser();
    expect((await correct({ browser: b })).outcome).toBe('reactivated');
    const html = b.calls[0]!.html;
    expect(html).toContain('Official Name (synthetic)');
    expect(html).not.toContain('Corrected Name (synthetic)');
    expect(html).toContain('123'); // the hours correction is still active
    expect((await certificate(t.applicationId)).status).toBe('Valid');
  });

  it('C80 removal while rendering makes that PDF stale; the next run prints the official value', async () => {
    const { t, before, hr } = await revokedForCorrection({ name: 'Official Name Two (synthetic)' });
    expect(await saveCorrection(hr, before.id, { name: 'Temporary Name (synthetic)' })).toBe('saved');
    const removing = browser(async (options) => {
      expect(await resetCorrection(hr, before.id, 'traineeName')).toBe('reset');
      return new Response(await pdf(options), {
        headers: { 'content-type': 'application/pdf' },
      });
    });
    expect(await correct({ browser: removing })).toMatchObject({ outcome: 'not_reactivated', reason: 'source.stale' });
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    const b = browser();
    expect((await correct({ browser: b })).outcome).toBe('reactivated');
    expect(b.calls[0]!.html).toContain('Official Name Two (synthetic)');
  });

  it('C80: a missing official value is never invented: readiness stays authoritative, with or without the correction', async () => {
    const { t, before, hr } = await revokedForCorrection();
    await ownerWrite('UPDATE trainees SET university = NULL WHERE id = $1', [t.traineeId]);
    expect(await saveCorrection(hr, before.id, { university: 'Corrected University (synthetic)' })).toBe('saved');
    const b = browser();
    expect(await correct({ browser: b })).toEqual({ outcome: 'idle', blocked: { 'source.not_ready': 1 } });
    expect(await resetCorrection(hr, before.id, 'university')).toBe('reset');
    expect(await correct({ browser: b })).toEqual({ outcome: 'idle', blocked: { 'source.not_ready': 1 } });
    expect(b.calls).toEqual([]);
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    // Restored at the source (not by certificate management), the correction completes.
    await ownerWrite("UPDATE trainees SET university = 'Synthetic University' WHERE id = $1", [t.traineeId]);
    expect((await correct()).outcome).toBe('reactivated');
  });

  it('the issuance can never issue over an Invalid certificate, and ims_app cannot complete a correction', async () => {
    const { t, before } = await revokedForCorrection();
    const attemptId = crypto.randomUUID();
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await c.query(
        "INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at) VALUES ($1, $2, $3, 'Pending', now())",
        [attemptId, before.id, `${CERTIFICATE_PDF_PREFIX}${before.id}/${crypto.randomUUID()}.pdf`],
      );
      await c.query('COMMIT');
    }, isolated.appUrl);
    const issue = await attempt(
      isolated.issuerUrl,
      'SELECT ims_issue_certificate($1, $2, $3, $4, NULL, $5, $6, 2048, now(), $7, $8)',
      [
        before.id,
        attemptId,
        before.language,
        JSON.stringify(before.template_settings),
        before.final_assignment_id,
        'a'.repeat(64),
        before.signatory_hr_id,
        before.signature_id,
      ],
    );
    expect(issue).toBe('23001 certificates_valid_immutable');
    expect(
      await attempt(isolated.appUrl, 'SELECT ims_reactivate_certificate_with_pdf($1, $2, $3, 2048, now())', [
        before.id,
        attemptId,
        'a'.repeat(64),
      ]),
    ).toBe('42501');
    expect((await certificate(t.applicationId)).status).toBe('Invalid');
    clock += ISSUANCE_LEASE_MS;
    expect((await correct()).outcome).toBe('reactivated');
  });

  // C8 (owner approval 2026-11-30): the responsible HR's own signature, fixed at issuance, historical forever.
  const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
  const fresh = (client: TestClient) => {
    const next = api.client();
    for (const [k, v] of client.cookies) next.cookies.set(k, v);
    return next;
  };
  const sign = async (client: TestClient, bytes: Uint8Array) =>
    expect((await putSignature(fresh(client), bytes)).status).toBe(200);

  it('C8: no signature, no issuance; then the latest version of the responsible HR is printed and recorded', async () => {
    await saveTemplate(design('classic', 'landscape', 'ar'));
    const t = await training({ signature: false });
    await submitted(t, [5]);
    const b = browser();
    expect(await run({ browser: b })).toMatchObject({ outcome: 'idle', blocked: { 'signature.missing': 1 } });
    expect(b.calls).toEqual([]);
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    const v1 = signaturePng(200, 70, 11);
    await sign(t.hr.client, v1);
    const v2 = signaturePng(220, 70, 12);
    await sign(t.hr.client, v2); // the latest version is the one printed
    expect(await run({ browser: b })).toMatchObject({ outcome: 'issued' });
    expect(b.calls[0]!.html).toContain(base64(v2));
    expect(b.calls[0]!.html).not.toContain(base64(v1));
    const issued = await certificate(t.applicationId);
    expect(issued.signatory_hr_id).toBe(t.hr.user.id);
    expect(issued.signature_id).toBe(await latestSignatureId(t.hr.user.id, isolated.ownerUrl));
  });

  it('C8: without a current responsible HR (role lost) nobody signs: blocked, never another signature', async () => {
    const t = await training();
    await submitted(t, [5]);
    await ownerWrite("UPDATE employees SET role = 'Employee' WHERE id = $1", [t.hr.user.id]);
    expect(await run()).toMatchObject({ outcome: 'idle', blocked: { 'signature.no_responsible_hr': 1 } });
    await ownerWrite("UPDATE employees SET role = 'HR' WHERE id = $1", [t.hr.user.id]);
    expect((await run()).outcome).toBe('issued');
  });

  it('C8: a new signature or a new responsible HR while rendering makes that PDF stale; the retry prints the right one', async () => {
    const t = await training();
    await submitted(t, [5]);
    const replaced = signaturePng(180, 60, 21);
    const stale = await run({
      browser: browser(async (request) => {
        await sign(t.hr.client, replaced); // a new version committed while rendering
        return new Response(await pdf(request), {
          headers: { 'content-type': 'application/pdf' },
        });
      }),
    });
    expect(stale).toMatchObject({ outcome: 'not_issued', reason: 'source.stale', retryable: true });
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain(base64(replaced));

    const u = await training();
    await submitted(u, [5]);
    const next = await signInStaff(api, 'HR');
    const nextSignature = signaturePng(160, 50, 22);
    await sign(next.client, nextSignature);
    const moved = await run({
      browser: browser(async (request) => {
        const r = await admin.client.put(`/api/admin/accepted-trainees/${u.applicationId}/responsible-hr`, {
          hrId: next.user.id,
        });
        expect(r.status).toBeLessThan(300);
        return new Response(await pdf(request), {
          headers: { 'content-type': 'application/pdf' },
        });
      }),
    });
    expect(moved).toMatchObject({ outcome: 'not_issued', reason: 'source.stale' });
    const c = browser();
    expect((await run({ browser: c })).outcome).toBe('issued');
    expect(c.calls[0]!.html).toContain(base64(nextSignature));
    expect((await certificate(u.applicationId)).signatory_hr_id).toBe(next.user.id);
  });

  it('C8 historical: a later version and a new responsible HR never replace the issued signatory; the corrected PDF keeps it', async () => {
    await saveTemplate(design('classic', 'landscape', 'ar'));
    const t = await training({ signature: false });
    await submitted(t, [4, 4]);
    const v1 = signaturePng(210, 70, 31);
    await sign(t.hr.client, v1);
    expect((await run()).outcome).toBe('issued');
    const before = await certificate(t.applicationId);
    const v1Id = before.signature_id;
    expect(before.signatory_hr_id).toBe(t.hr.user.id);
    // HR A uploads version 2; responsibility moves to HR B (with a signature of their own).
    const v2 = signaturePng(230, 70, 32);
    await sign(t.hr.client, v2);
    const hrB = await signInStaff(api, 'HR');
    const hrBSignature = signaturePng(190, 60, 33);
    await sign(hrB.client, hrBSignature);
    expect(
      (await admin.client.put(`/api/admin/accepted-trainees/${t.applicationId}/responsible-hr`, { hrId: hrB.user.id }))
        .status,
    ).toBeLessThan(300);
    // HR B (now responsible) revokes and asks for a correction; the correction prints HR A's version 1.
    expect(
      await asHr(hrB.user.id, 'SELECT ims_revoke_certificate($1, $2, $3, now()) AS o', [
        before.id,
        hrB.user.id,
        'Synthetic',
      ]),
    ).toBe('revoked');
    expect(
      await asHr(hrB.user.id, 'SELECT ims_request_certificate_correction($1, $2, now()) AS o', [
        before.id,
        hrB.user.id,
      ]),
    ).toBe('requested');
    const b = browser();
    expect((await correct({ browser: b })).outcome).toBe('reactivated');
    const html = b.calls[0]!.html;
    expect(html).toContain(base64(v1));
    expect(html).not.toContain(base64(v2));
    expect(html).not.toContain(base64(hrBSignature));
    const after = await certificate(t.applicationId);
    expect(after).toMatchObject({ status: 'Valid', signatory_hr_id: t.hr.user.id, signature_id: v1Id });
    expect(after.verification_code).toBe(before.verification_code);
    expect(after.pdf_storage_key).not.toBe(before.pdf_storage_key);
    expect(await bucket.head(before.pdf_storage_key!)).not.toBeNull(); // the earlier PDF stays stored (C36)
    // The issued signatory and version can never be changed, also by the owner.
    expect(
      await attempt(isolated.ownerUrl, 'UPDATE certificates SET signature_id = NULL WHERE id = $1', [before.id]),
    ).toMatch(/^23/);
  });

  it('C8 in the database: only the current responsible HR, with their latest version, can be recorded', async () => {
    const t = await training();
    await submitted(t, [5]);
    const record = await certificate(t.applicationId);
    const attemptId = crypto.randomUUID();
    await asWorker(async (q) => {
      await q.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, newVerificationCode()]);
      await q.query(
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
         VALUES ($1, $2, $3, 'Pending', now())`,
        [attemptId, record.id, `${CERTIFICATE_PDF_PREFIX}${record.id}/${crypto.randomUUID()}.pdf`],
      );
    });
    const settings = JSON.stringify(design('classic', 'landscape', 'ar'));
    const call = 'SELECT ims_issue_certificate($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10) AS o';
    const outcome = (hrId: string | null, signatureId: string | null) =>
      asIssuer((q) =>
        q.query<{ o: string }>(call, [
          record.id,
          attemptId,
          'ar',
          settings,
          null,
          t.assignmentId,
          'c'.repeat(64),
          4096,
          hrId,
          signatureId,
        ]),
      ).then((r) => r.rows[0]!.o);
    const old = await latestSignatureId(t.hr.user.id, isolated.ownerUrl);
    await sign(t.hr.client, signaturePng(140, 40, 41));
    const latest = await latestSignatureId(t.hr.user.id, isolated.ownerUrl);
    const other = await signInStaff(api, 'HR');
    await sign(other.client, signaturePng(140, 40, 42));
    const otherSignature = await latestSignatureId(other.user.id, isolated.ownerUrl);
    expect(
      await attempt(isolated.issuerUrl, call, [
        record.id,
        attemptId,
        'ar',
        settings,
        null,
        t.assignmentId,
        'c'.repeat(64),
        4096,
        null,
        latest,
      ]),
    ).toBe('23001 certificates_issuance_values');
    expect(await outcome(t.hr.user.id, old)).toBe('signature_invalid'); // an older version
    expect(await outcome(t.hr.user.id, otherSignature)).toBe('signature_invalid'); // another HR's version
    expect(await outcome(other.user.id, otherSignature)).toBe('signatory_invalid'); // not the responsible HR
    expect((await certificate(t.applicationId)).status).toBe('Preparing');
    expect(await outcome(t.hr.user.id, latest)).toBe('issued');
    expect(await certificate(t.applicationId)).toMatchObject({ signatory_hr_id: t.hr.user.id, signature_id: latest });
  });

  it('C8 legacy template: a stored hidden signature never prints an unsigned certificate; a legacy QR clash blocks', async () => {
    // Written as an earlier editor stored it (the API refuses `visible: false` now).
    const legacy = {
      ...design('modern', 'portrait', 'en'),
      signature: { visible: false, size: 'small', position: 'end' },
    };
    legacy.qrCode.position = 'start';
    await ownerWrite(
      `INSERT INTO certificate_templates (id, settings, updated_at) VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`,
      [JSON.stringify(legacy)],
    );
    const t = await training({ signature: false });
    await submitted(t, [5]);
    const own = signaturePng(170, 60, 51);
    await sign(t.hr.client, own);
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain(base64(own)); // printed despite the legacy `visible: false`
    expect(b.calls[0]!.html).not.toContain('data-signature-placeholder');
    const issued = await certificate(t.applicationId);
    expect((issued.template_settings as unknown as { signature: unknown }).signature).toEqual({
      size: 'small',
      position: 'end',
    }); // the design recorded on the certificate has no hidden signature
    // The stored template itself is not rewritten.
    const { rows } = await owner((c) =>
      c.query<{ v: string }>(
        "SELECT settings -> 'signature' ->> 'visible' AS v FROM certificate_templates WHERE id = 1",
      ),
    );
    expect(rows[0]!.v).toBe('false');

    // A legacy template whose hidden signature shared the QR code's place: blocked, nothing moved silently.
    legacy.signature.position = 'start';
    await ownerWrite('UPDATE certificate_templates SET settings = $1 WHERE id = 1', [JSON.stringify(legacy)]);
    const u = await training();
    await submitted(u, [5]);
    const c = browser();
    expect(await run({ browser: c })).toMatchObject({ outcome: 'idle', blocked: { 'template.signature_conflict': 1 } });
    expect(c.calls).toEqual([]);
    await saveTemplate(design('classic', 'landscape', 'ar'));
    expect((await run()).outcome).toBe('issued');
  });

  it('C8: a generic template signature image is never printed: only the HR version bound to the certificate', async () => {
    const generic = signaturePng(300, 90, 61);
    await saveTemplate(design('classic', 'landscape', 'ar'));
    await ownerWrite(
      "UPDATE certificate_templates SET signature_image = $1, signature_content_type = 'image/png' WHERE id = 1",
      [Buffer.from(generic)],
    );
    const t = await training({ signature: false });
    await submitted(t, [5]);
    const own = signaturePng(150, 50, 62);
    await sign(t.hr.client, own);
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain(base64(own));
    expect(b.calls[0]!.html).not.toContain(base64(generic));
  });

  it('D1: the issuance role reads only the exact version an active claim needs, and nothing after issuance', async () => {
    const t = await training({ signature: false });
    await submitted(t, [5]);
    const v1 = signaturePng(150, 50, 81);
    await sign(t.hr.client, v1);
    const v1Id = await latestSignatureId(t.hr.user.id, isolated.ownerUrl);
    const record = await certificate(t.applicationId);
    const image = (signatureId: string) =>
      asIssuer((q) =>
        q.query<{ image: Uint8Array }>('SELECT image FROM ims_certificate_signature_image($1, $2)', [
          record.id,
          signatureId,
        ]),
      ).then((r) => r.rows.map((x) => new Uint8Array(x.image)));
    expect(await image(v1Id)).toEqual([]); // no active claim yet
    await asWorker(async (q) => {
      await q.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [record.id, newVerificationCode()]);
      await q.query(
        `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
         VALUES ($1, $2, $3, 'Pending', now())`,
        [crypto.randomUUID(), record.id, `${CERTIFICATE_PDF_PREFIX}${record.id}/${crypto.randomUUID()}.pdf`],
      );
    });
    expect(await image(v1Id)).toEqual([v1]); // the claimed certificate's responsible HR, latest version
    const other = await signInStaff(api, 'HR');
    await sign(other.client, signaturePng(150, 50, 82));
    expect(await image(await latestSignatureId(other.user.id, isolated.ownerUrl))).toEqual([]); // another HR's
    const v2 = signaturePng(150, 50, 83);
    await sign(t.hr.client, v2);
    expect(await image(v1Id)).toEqual([]); // no longer the latest
    expect(await image(await latestSignatureId(t.hr.user.id, isolated.ownerUrl))).toEqual([v2]);
    // Through the pipeline (the hand-made claim released by the lease): issued with v2, then nothing is readable.
    clock += ISSUANCE_LEASE_MS;
    expect((await run()).outcome).toBe('issued');
    expect(await image((await certificate(t.applicationId)).signature_id!)).toEqual([]);
  });

  it('failure classification: an unreadable or replaced signature version is Failed (nothing written), never Unreferenced', async () => {
    const real = new Database(isolated.issuerUrl);
    try {
      // 1. The issuance role cannot read the version (a database error): no Browser Run, no object; Failed.
      const t = await training();
      await submitted(t, [5]);
      const record = await certificate(t.applicationId);
      const b = browser();
      let reads = 0;
      const failingRead = {
        transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> {
          if (++reads === 1) return Promise.reject(new Error('issuer unreachable'));
          return real.transaction(actor, work);
        },
      };
      expect(await run({ browser: b, issuerDb: failingRead })).toMatchObject({
        outcome: 'not_issued',
        reason: 'issuance.failed',
        retryable: true,
      });
      expect(b.calls).toEqual([]);
      expect(await objectsOf(record.id)).toEqual([]);
      expect((await attempts(record.id)).map((a) => [a.status, a.reason])).toEqual([['Failed', 'issuance.failed']]);
      // Retry: issued, one object only.
      expect((await run()).outcome).toBe('issued');
      expect(await objectsOf(record.id)).toHaveLength(1);

      // 2. A new version uploaded between the claim and the read: the claimed version is refused, Failed source.stale.
      const u = await training();
      await submitted(u, [5]);
      const recordU = await certificate(u.applicationId);
      const replaced = signaturePng(140, 45, 91);
      const replacing = {
        async transaction<T>(actor: AuditActor, work: (tx: Queryable) => Promise<T>): Promise<T> {
          if (++reads === 3) await sign(u.hr.client, replaced);
          return real.transaction(actor, work);
        },
      };
      reads = 2;
      const c = browser();
      expect(await run({ browser: c, issuerDb: replacing })).toMatchObject({
        outcome: 'not_issued',
        reason: 'source.stale',
        retryable: true,
      });
      expect(c.calls).toEqual([]);
      expect((await attempts(recordU.id)).map((a) => [a.status, a.reason])).toEqual([['Failed', 'source.stale']]);
      const d = browser();
      expect((await run({ browser: d })).outcome).toBe('issued');
      expect(d.calls[0]!.html).toContain(base64(replaced)); // the retry prints the new version
      expect(await objectsOf(recordU.id)).toHaveLength(1); // no duplicate, no orphan
    } finally {
      await real.close();
    }
    // A failure after the upload is still Unreferenced (an object exists): covered by the R2 and stale tests above.
  });

  it('historical compatibility: a JPEG version stored before D2 is still read and printed as stored', async () => {
    const t = await training({ signature: false });
    await submitted(t, [5]);
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x28, 0x00, 0x78, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08,
      0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56, 0xff, 0xd9,
    ]);
    // Written as an earlier upload stored it (the guard refuses a new JPEG now; replica mode skips it for this seed).
    await owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(
        `INSERT INTO hr_signatures (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at)
         VALUES (gen_random_uuid(), $1, $2, 'image/jpeg', encode(sha256($2), 'hex'), $3, 120, 40, now())`,
        [t.hr.user.id, Buffer.from(jpeg), jpeg.length],
      );
      await c.query('COMMIT');
    });
    const b = browser();
    expect((await run({ browser: b })).outcome).toBe('issued');
    expect(b.calls[0]!.html).toContain(`data:image/jpeg;base64,${base64(jpeg)}`);
  });

  it('C8 is implemented, and the pipelines still require the explicit owner decisions, hrSignature included', () => {
    expect(HR_SIGNATURE_IMPLEMENTED).toBe(true);
    expect(ISSUANCE_OPEN_DECISIONS).toContain('hrSignature');
    expect(CORRECTION_OPEN_DECISIONS).toEqual(['hrSignature', 'reactivationEmail']);
  });
});

/**
 * The LinkedIn preview image (owner decision 2026-12-12): made after the PDF is issued, from the same HTML, framed
 * 1200 × 627; stored privately and recorded only for the certificate's current PDF; never able to fail the certificate.
 */
describe('the LinkedIn preview image of an issued certificate', () => {
  /** A real 1200 × 627 grey PNG (patterned rows, so it is more than a few hundred bytes). */
  async function previewPng(width = 1200, height = 627): Promise<Uint8Array> {
    const row = 1 + width;
    const raw = new Uint8Array(row * height);
    for (let i = 0; i < raw.length; i++) raw[i] = i % row === 0 ? 0 : (i * 31 + (i >> 7)) & 0xff;
    return buildPng({ width, height, colorType: 0, raw });
  }
  type Shot = { action: string; options: Record<string, unknown> };
  function screenshots(respond: (o: Record<string, unknown>) => Response | Promise<Response>) {
    const calls: Shot[] = [];
    return {
      calls,
      async quickAction(action: string, options: Record<string, unknown>) {
        calls.push({ action, options });
        return respond(options);
      },
    };
  }
  const owner = <T>(sql: string, params: unknown[] = []) =>
    withDb((c) => c.query(sql, params), isolated.ownerUrl).then((r) => r.rows as T[]);
  const previewsOf = (id: string) =>
    owner<{ pdf_sha256: string; storage_key: string; image_sha256: string; image_size_bytes: number }>(
      'SELECT pdf_sha256, storage_key, image_sha256, image_size_bytes FROM certificate_preview_images WHERE certificate_id = $1 ORDER BY created_at',
      [id],
    );
  const current = (id: string) =>
    owner<{ status: string; pdf_sha256: string; pdf_storage_key: string }>(
      'SELECT status, pdf_sha256, pdf_storage_key FROM certificates WHERE id = $1',
      [id],
    ).then((r) => r[0]!);

  /** A certificate issued by the real pipeline, with the artifact the preview is made from. */
  async function issuedWithArtifact(): Promise<IssuedArtifact> {
    const t = await training();
    await submitted(t, [5]);
    const told: IssuedArtifact[] = [];
    const result = await run({ issued: (a) => void told.push(a) });
    expect(result.outcome).toBe('issued');
    expect(told).toHaveLength(1);
    return told[0]!;
  }
  function previewDeps(browser: ReturnType<typeof screenshots>, overrides: Partial<PreviewDependencies> = {}) {
    const db = new Database(isolated.appUrl);
    const slept: number[] = [];
    return {
      slept,
      db,
      deps: {
        browser: browser as unknown as PreviewDependencies['browser'],
        bucket,
        db,
        now: () => new Date(),
        sleep: async (ms: number) => void slept.push(ms),
        ...overrides,
      } satisfies PreviewDependencies,
    };
  }

  it('renders the same HTML as the PDF, framed 1200 × 627 (RTL-safe), stores it privately and records it for that PDF', async () => {
    const artifact = await issuedWithArtifact();
    const before = await current(artifact.certificateId);
    expect(artifact.pdfSha256).toBe(before.pdf_sha256);
    const png = await previewPng();
    const b = screenshots(() => new Response(png, { headers: { 'content-type': 'image/png' } }));
    const { deps: d, db, slept } = previewDeps(b);
    try {
      expect(await makePreviews(d, [{ ...artifact, renderedAt: new Date() }])).toEqual(['stored']);
    } finally {
      await db.close();
    }
    // One screenshot, of the PDF's own HTML, after the Quick Action spacing.
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0]!.action).toBe('screenshot');
    const o = b.calls[0]!.options;
    expect(o['html']).toBe(artifact.html);
    expect(o).toMatchObject({
      viewport: { width: 1200, height: 627, deviceScaleFactor: 1 },
      emulateMediaType: 'print',
      waitForSelector: { selector: 'body[data-ready], body[data-render-failed]' },
      screenshotOptions: { type: 'png' },
      cacheTTL: 0,
    });
    const css = (o['addStyleTag'] as { content: string }[])[0]!.content;
    expect(css).toContain('position:absolute!important;left:0!important;top:0!important'); // the RTL fix
    expect(slept).toHaveLength(1);
    expect(slept[0]!).toBeGreaterThan(10_000);
    expect(slept[0]!).toBeLessThanOrEqual(PREVIEW_SPACING_MS);
    // Recorded once, bound to the PDF; the object is private, intact, a PNG.
    const rows = await previewsOf(artifact.certificateId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pdf_sha256: before.pdf_sha256,
      image_size_bytes: png.length,
      image_sha256: await sha256Hex(png),
    });
    expect(rows[0]!.storage_key).toMatch(
      new RegExp(`^certificates/${artifact.certificateId}/preview-[0-9a-f-]{36}\\.png$`),
    );
    const object = await bucket.get(rows[0]!.storage_key);
    expect(object?.httpMetadata?.contentType).toBe('image/png');
    expect(new Uint8Array(await object!.arrayBuffer())).toEqual(png);
    // The certificate itself is exactly as issued.
    expect(await current(artifact.certificateId)).toEqual(before);
  });

  it.each([
    ['429 (the Quick Action rate)', () => new Response('Rate limit exceeded', { status: 429 }), 'browser.rate_limited'],
    [
      '429 (the daily browser time)',
      () => new Response('Browser time limit exceeded for today', { status: 429 }),
      'browser.quota_exhausted',
    ],
    ['a 500', () => new Response('x', { status: 500 }), 'browser.unavailable'],
    ['a 400', () => new Response('x', { status: 400 }), 'render.failed'],
    [
      'no screenshot (JSON)',
      () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
      'image.invalid',
    ],
    [
      'a malformed PNG',
      () => new Response(new Uint8Array(2048), { headers: { 'content-type': 'image/png' } }),
      'image.invalid',
    ],
    [
      'a timeout (the binding throws)',
      () => {
        throw new Error('timeout');
      },
      'browser.unavailable',
    ],
  ] as const)('%s: no image, and the issued certificate is untouched', async (_name, respond, outcome) => {
    const artifact = await issuedWithArtifact();
    const before = await current(artifact.certificateId);
    const objects = (await objectsOf(artifact.certificateId)).length;
    const { deps: d, db } = previewDeps(screenshots(respond as never));
    try {
      expect(await makePreviews(d, [artifact])).toEqual([outcome]);
    } finally {
      await db.close();
    }
    expect(await previewsOf(artifact.certificateId)).toEqual([]);
    expect((await objectsOf(artifact.certificateId)).length).toBe(objects); // nothing stored
    expect(await current(artifact.certificateId)).toEqual(before);
  });

  it('a wrong size, a storage failure or a refused record: no served image, the certificate untouched', async () => {
    const artifact = await issuedWithArtifact();
    const before = await current(artifact.certificateId);
    const png = await previewPng();
    const ok = () => new Response(png, { headers: { 'content-type': 'image/png' } });
    const run1 = async (
      b: ReturnType<typeof screenshots>,
      overrides: Partial<PreviewDependencies> = {},
      which: IssuedArtifact = artifact,
    ) => {
      const { deps: d, db } = previewDeps(b, overrides);
      try {
        return await makePreviews(d, [which]);
      } finally {
        await db.close();
      }
    };
    const wrongSize = await previewPng(1200, 630);
    expect(
      await run1(screenshots(() => new Response(wrongSize, { headers: { 'content-type': 'image/png' } }))),
    ).toEqual(['image.invalid']);
    const failing = {
      put: () => Promise.reject(new Error('R2 down')),
      head: () => Promise.resolve(null),
    } as unknown as R2Bucket;
    expect(await run1(screenshots(ok), { bucket: failing })).toEqual(['storage.failed']);
    const lying = {
      put: () => Promise.resolve({}),
      head: () => Promise.resolve({ size: 1, checksums: {} }),
    } as unknown as R2Bucket;
    expect(await run1(screenshots(ok), { bucket: lying })).toEqual(['storage.integrity_failed']);
    // The PDF changed meanwhile (here: an image for another PDF): the guard refuses the record.
    expect(await run1(screenshots(ok), {}, { ...artifact, pdfSha256: 'a'.repeat(64) })).toEqual(['record.refused']);
    const unreachable = { transaction: () => Promise.reject(new Error('database unreachable')) };
    expect(await run1(screenshots(ok), { db: unreachable })).toEqual(['record.failed']);
    expect((await previewsOf(artifact.certificateId)).every((r) => r.pdf_sha256 === before.pdf_sha256)).toBe(true);
    expect(await current(artifact.certificateId)).toEqual(before);
  });

  it('waits only what the Quick Action spacing needs, and spaces two previews of one run', async () => {
    const a = await issuedWithArtifact();
    const png = await previewPng();
    const b = screenshots(() => new Response(png, { headers: { 'content-type': 'image/png' } }));
    let t = Date.now();
    const { deps: d, db, slept } = previewDeps(b, { now: () => new Date(t) });
    try {
      // The PDF ended 20 s ago: no wait; then a second preview right after the first: a full wait.
      expect(await makePreviews(d, [{ ...a, renderedAt: new Date(t - 20_000) }])).toEqual(['stored']);
      expect(slept).toEqual([]);
      t += 1_000;
      expect(
        await makePreviews({ ...d, sleep: async (ms) => void slept.push(ms) }, [
          { ...a, renderedAt: new Date(t - 1_000) },
        ]),
      ).toEqual(['stored']);
      expect(slept).toEqual([PREVIEW_SPACING_MS - 1_000]);
    } finally {
      await db.close();
    }
  });

  it('a failing preview hook never changes the issuance', async () => {
    const t = await training();
    await submitted(t, [5]);
    const result = await run({
      issued: () => {
        throw new Error('hook failure');
      },
    });
    expect(result.outcome).toBe('issued');
  });

  it('the database keeps preview rows insert-only and bound to the current PDF of a Valid certificate', async () => {
    const artifact = await issuedWithArtifact();
    const png = await previewPng();
    const { deps: d, db } = previewDeps(
      screenshots(() => new Response(png, { headers: { 'content-type': 'image/png' } })),
    );
    try {
      expect(await makePreviews(d, [artifact])).toEqual(['stored']);
    } finally {
      await db.close();
    }
    const [row] = await previewsOf(artifact.certificateId);
    // As the Worker role: no UPDATE, no DELETE (privileges), and the guard refuses any UPDATE even for the owner.
    await expect(
      asWorker((q) => q.query('UPDATE certificate_preview_images SET image_size_bytes = 2000')),
    ).rejects.toThrow();
    await expect(asWorker((q) => q.query('DELETE FROM certificate_preview_images'))).rejects.toThrow();
    await expect(
      owner('UPDATE certificate_preview_images SET image_size_bytes = 2000 WHERE storage_key = $1', [row!.storage_key]),
    ).rejects.toThrow(/never changed/);
    await expect(
      owner('DELETE FROM certificate_preview_images WHERE storage_key = $1', [row!.storage_key]),
    ).rejects.toThrow();
    // A row for a Preparing certificate is refused.
    const t = await training();
    await submitted(t, [5]);
    const [preparing] = await owner<{ id: string }>('SELECT id FROM certificates WHERE application_id = $1', [
      t.applicationId,
    ]);
    await expect(
      asWorker((q) =>
        q.query(
          `INSERT INTO certificate_preview_images (id, certificate_id, pdf_sha256, storage_key, image_sha256, image_size_bytes, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $2, 2048, now())`,
          [preparing!.id, 'b'.repeat(64), `certificates/${preparing!.id}/preview-${crypto.randomUUID()}.png`],
        ),
      ),
    ).rejects.toThrow(/current PDF of a Valid certificate/);
  });
});
