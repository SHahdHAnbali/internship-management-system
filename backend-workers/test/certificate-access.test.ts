import { env } from 'cloudflare:workers';
import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../src/db';
import { DEFAULT_CERTIFICATE_SETTINGS } from '../src/domain/certificateTemplate';
import { calendarDate } from '../src/domain/training';
import { CERTIFICATE_NO_STORE, publicState } from '../src/features/certificates/access';
import { newVerificationCode } from '../src/features/certificates/issuance/verification';
import { CERTIFICATE_PDF_PREFIX, sha256Hex } from '../src/features/certificates/pdf/storage';
import { prepareCertificate } from '../src/features/certificates/preparation';
import { signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import qrcode from 'qrcode-generator';
import { Database } from '../src/db';
import { verificationUrl } from '../src/domain/verificationCode';
import {
  backfillMarkerKey,
  parseBackfillGate,
  runPreviewBackfill,
  type BackfillDependencies,
  type BackfillGate,
} from '../src/features/certificates/pdf/historicalPreview';
import { PREVIEW_SPACING_MS } from '../src/features/certificates/pdf/previewImage';
import { runPreviewBackfillJob } from '../src/issuer';
import { buildPng, signatoryFor } from './signature-fixtures';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { newField, seedAssignment, submitApplication } from './seed';

/**
 * Certificates Phase 2G: public verification, the trainee's Private ⇄ Public switch and PDF access, on a database of
 * its own with synthetic people only. Certificates are issued through the database path of the issuance (Phase 2F):
 * the claim as ims_app, a synthetic PDF stored in the test runtime's local R2 bucket (never Production) with its
 * checksum, and ims_issue_certificate as ims_issuer. The renderer itself is tested in the Phase 2D–2F files. Every privacy rule is checked through the API, and the
 * database protections as the real least-privilege roles.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
let admin: { client: TestClient; user: { id: string } };
const bucket = (env as unknown as { FILES: R2Bucket }).FILES;
const VERIFY = '/api/public/certificate-verification';

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
  admin = await signInStaff(api, 'Admin');
});

const owner = <T>(work: (c: pg.Client) => Promise<T>) => withDb(work, isolated.ownerUrl);
const ownerWrite = (sql: string, params: unknown[] = []) =>
  owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(sql, params);
    await c.query('COMMIT');
  });
async function attempt(url: string, sql: string, params: unknown[], actor: [string, string] = ['System', '']) {
  try {
    await withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', $1, true), set_config('ims.actor_id', $2, true)", actor);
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

interface Issued {
  id: string;
  applicationId: string;
  code: string;
  trainee: { client: TestClient; user: { id: string } };
  mentor: { client: TestClient; user: { id: string } };
  hr: { client: TestClient; user: { id: string } };
}

/** An eligible training with a submitted evaluation and its Preparing certificate (synthetic people). */
async function prepared(name = 'Synthetic Trainee PRIVATE-NAME') {
  const hr = await signInStaff(api, 'HR');
  const mentor = await signInStaff(api, 'Employee');
  const trainee = await signInTrainee(api);
  const applicationId = await submitApplication(trainee.client, (await newField(admin.client)).id, name);
  expect((await hr.client.post(`/api/hr/applications/${applicationId}/accept`)).status).toBe(200);
  const assignmentId = await seedAssignment(
    applicationId,
    mentor.user.id,
    addDays(today(), -30),
    addDays(today(), 30),
    'Active',
    isolated.ownerUrl,
  );
  expect(
    (await hr.client.post(`/api/hr/assignments/${assignmentId}/complete`, { endDate: today(), reason: 'Synthetic' }))
      .status,
  ).toBe(200);
  await ownerWrite("UPDATE employees SET full_name = 'Synthetic Mentor' WHERE id = $1", [mentor.user.id]);
  const evaluationId = crypto.randomUUID();
  await owner(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    await c.query(
      `INSERT INTO evaluations (id, application_id, assignment_id, status, comment, hiring_recommendation, version, created_at, updated_at)
       VALUES ($1, $2, $3, 'Draft', 'PRIVATE-COMMENT synthetic', 'Yes', 1, now(), now())`,
      [evaluationId, applicationId, assignmentId],
    );
    await c.query(
      "UPDATE evaluations SET status = 'Submitted', submitted_by_id = $2, submitted_at = now() WHERE id = $1",
      [evaluationId, mentor.user.id],
    );
    await c.query('COMMIT');
  });
  await withDb(async (c) => {
    await c.query('BEGIN');
    await c.query("SELECT set_config('ims.actor_type', 'System', true)");
    expect(await prepareCertificate(c as unknown as Queryable, applicationId, new Date())).toBe('created');
    await c.query('COMMIT');
  }, isolated.appUrl);
  return { applicationId, assignmentId, trainee, mentor, hr };
}

/** A small synthetic one-page PDF (its content does not matter here: access is what is tested). */
const pdf = (marker: string) =>
  new TextEncoder().encode(`%PDF-1.4\n% synthetic certificate ${marker}\n${'x'.repeat(2048)}\n%%EOF`);

/** Issues a prepared certificate through the database path of the issuance, with its PDF in the local R2 bucket. */
async function issueDirect(t: { applicationId: string; assignmentId: string }): Promise<string> {
  const { rows } = await owner((c) =>
    c.query<{ id: string }>('SELECT id FROM certificates WHERE application_id = $1', [t.applicationId]),
  );
  const id = rows[0]!.id;
  const attemptId = crypto.randomUUID();
  const key = `${CERTIFICATE_PDF_PREFIX}${id}/${crypto.randomUUID()}.pdf`;
  const as = (url: string, work: (c: pg.Client) => Promise<unknown>) =>
    withDb(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      await work(c);
      await c.query('COMMIT');
    }, url);
  await as(isolated.appUrl, async (c) => {
    await c.query('UPDATE certificates SET verification_code = $2 WHERE id = $1', [id, newVerificationCode()]);
    await c.query(
      `INSERT INTO certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)
       VALUES ($1, $2, $3, 'Pending', now())`,
      [attemptId, id, key],
    );
  });
  const bytes = pdf(id);
  const sha256 = await sha256Hex(bytes);
  await bucket.put(key, bytes, {
    onlyIf: new Headers({ 'If-None-Match': '*' }),
    sha256,
    httpMetadata: { contentType: 'application/pdf' },
    customMetadata: { certificateId: id, sha256 },
  });
  const [hrId, signatureId] = await signatoryFor(t.applicationId, isolated.ownerUrl);
  await as(isolated.issuerUrl, async (c) => {
    const { rows: outcome } = await c.query<{ o: string }>(
      'SELECT ims_issue_certificate($1, $2, $3, $4, NULL, $5, $6, $7, now(), $8, $9) AS o',
      [
        id,
        attemptId,
        'ar',
        JSON.stringify(DEFAULT_CERTIFICATE_SETTINGS),
        t.assignmentId,
        sha256,
        bytes.length,
        hrId,
        signatureId,
      ],
    );
    expect(outcome[0]!.o).toBe('issued');
  });
  return id;
}
async function issued(name?: string): Promise<Issued> {
  const t = await prepared(name);
  const id = await issueDirect(t);
  const { rows } = await owner((c) =>
    c.query<{ verification_code: string }>('SELECT verification_code FROM certificates WHERE id = $1', [id]),
  );
  return {
    id,
    applicationId: t.applicationId,
    code: rows[0]!.verification_code,
    trainee: t.trainee,
    mentor: t.mentor,
    hr: t.hr,
  };
}
const record = (id: string) =>
  owner((c) => c.query('SELECT * FROM certificates WHERE id = $1', [id])).then(
    (r) => r.rows[0] as Record<string, unknown>,
  );
const setVisibility = (client: TestClient, id: string, visibility: unknown) =>
  client.put(`/api/trainee/certificates/${id}/visibility`, { visibility });

/** A response's status, body and privacy-relevant headers (the trace id, random per request, left out). */
async function shape(response: Response) {
  const text = await response.text();
  let body: unknown = text;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    delete parsed['traceId'];
    body = parsed;
  } catch {
    // not JSON
  }
  return {
    status: response.status,
    body,
    cacheControl: response.headers.get('cache-control'),
    contentType: response.headers.get('content-type'),
    headers: Object.fromEntries([...response.headers].filter(([name]) => name !== 'set-cookie')),
  };
}

describe('the privacy-response matrix (pure)', () => {
  it('only Public certificates are visible; Valid shows, Invalid shows as Invalid, everything else is unavailable', () => {
    expect(publicState(null)).toBe('unavailable');
    for (const status of ['Preparing', 'Valid', 'Invalid', 'Unknown']) {
      expect(publicState({ status, visibility: 'Private' })).toBe('unavailable');
      expect(publicState({ status, visibility: null })).toBe('unavailable');
    }
    expect(publicState({ status: 'Valid', visibility: 'Public' })).toBe('valid');
    expect(publicState({ status: 'Invalid', visibility: 'Public' })).toBe('invalid');
    expect(publicState({ status: 'Preparing', visibility: 'Public' })).toBe('unavailable');
  });
});

describe('public verification and PDF (API)', () => {
  let a: Issued;
  let other: Awaited<ReturnType<typeof signInTrainee>>;
  beforeAll(async () => {
    a = await issued();
    other = await signInTrainee(api);
  });

  it('a new certificate is Private (C50): anonymous, staff and other trainees get the same answer as for an unknown code', async () => {
    expect((await record(a.id))['visibility']).toBe('Private');
    const anonymous = api.client();
    const unknown = await shape(await anonymous.get(`${VERIFY}?code=${'0'.repeat(26)}`));
    expect(unknown).toMatchObject({
      status: 200,
      body: { state: 'unavailable' },
      cacheControl: 'private, no-store, max-age=0',
      contentType: expect.stringContaining('application/json'),
    });
    for (const client of [anonymous, admin.client, a.hr.client, a.mentor.client, other.client]) {
      expect(await shape(await client.get(`${VERIFY}?code=${a.code}`))).toEqual(unknown);
    }
    for (const code of ['', 'x', 'I'.repeat(26), `8${'Z'.repeat(25)}`, 'A'.repeat(200), `${a.code}0`]) {
      expect(await shape(await anonymous.get(`${VERIFY}?code=${encodeURIComponent(code)}`))).toEqual(unknown);
    }
    expect(await shape(await anonymous.get(VERIFY))).toEqual(unknown);
    // The PDF: the same 404 for a Private certificate and for an unknown code, for everyone.
    const missing = await shape(await anonymous.get(`${VERIFY}/pdf?code=${'0'.repeat(26)}`));
    expect(missing.status).toBe(404);
    for (const client of [anonymous, admin.client, a.hr.client, a.mentor.client, other.client]) {
      expect(await shape(await client.get(`${VERIFY}/pdf?code=${a.code}`))).toEqual(missing);
    }
  });

  it('the owner reads their Private PDF; staff and other trainees cannot use the trainee routes', async () => {
    const own = await a.trainee.client.get(`/api/trainee/certificates/${a.id}/pdf`);
    expect(own.status).toBe(200);
    const stored = (await record(a.id)) as { pdf_sha256: string; pdf_storage_key: string };
    expect(await sha256Hex(new Uint8Array(await own.arrayBuffer()))).toBe(stored.pdf_sha256);
    expect(own.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    for (const client of [admin.client, a.hr.client, a.mentor.client]) {
      expect((await client.get(`/api/trainee/certificates/${a.id}/pdf`)).status).toBe(403);
      expect((await client.get('/api/trainee/certificates')).status).toBe(403);
      expect((await setVisibility(client, a.id, 'Public')).status).toBe(403);
    }
    // Another trainee: not listed, and the same 404 as for a certificate that does not exist.
    expect(await (await other.client.get('/api/trainee/certificates')).json()).toEqual([]);
    const none = await shape(await other.client.get(`/api/trainee/certificates/${crypto.randomUUID()}/pdf`));
    expect(await shape(await other.client.get(`/api/trainee/certificates/${a.id}/pdf`))).toEqual(none);
    expect(await shape(await setVisibility(other.client, a.id, 'Public'))).toEqual(
      await shape(await setVisibility(other.client, crypto.randomUUID(), 'Public')),
    );
    expect((await record(a.id))['visibility']).toBe('Private');
    expect((await api.client().get('/api/trainee/certificates')).status).toBe(401);
  });

  it('the owner lists their certificate: identifiers, code, URL, visibility and issue date only', async () => {
    const list = (await (await a.trainee.client.get('/api/trainee/certificates')).json()) as Record<string, unknown>[];
    expect(list).toEqual([
      {
        id: a.id,
        applicationId: a.applicationId,
        code: a.code,
        url: `https://progineer-ims.pages.dev/c/${a.code}`,
        status: 'Valid',
        visibility: 'Private',
        issuedAt: expect.any(String),
        language: 'ar',
      },
    ]);
  });

  it('Private → Public: anyone verifies it and gets the current PDF; nothing else of the certificate changes', async () => {
    const before = await record(a.id);
    const { rows: attemptsBefore } = await owner((c) =>
      c.query('SELECT count(*)::int AS n FROM certificate_pdf_attempts'),
    );
    const response = await setVisibility(a.trainee.client, a.id, 'Public');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: a.id, visibility: 'Public' });
    const after = await record(a.id);
    expect({ ...after, visibility: before['visibility'], updated_at: before['updated_at'] }).toEqual(before);
    expect(after['visibility']).toBe('Public');
    const { rows: attemptsAfter } = await owner((c) =>
      c.query('SELECT count(*)::int AS n FROM certificate_pdf_attempts'),
    );
    expect(attemptsAfter).toEqual(attemptsBefore); // nothing rendered or issued

    for (const client of [api.client(), admin.client, a.hr.client, other.client]) {
      const verification = await client.get(`${VERIFY}?code=${a.code}`);
      expect(verification.status).toBe(200);
      expect(verification.headers.get('cache-control')).toBe('private, no-store, max-age=0');
      const body = (await verification.json()) as Record<string, unknown>;
      expect(body).toEqual({
        state: 'valid',
        code: a.code,
        url: `https://progineer-ims.pages.dev/c/${a.code}`,
        issuedAt: (after['issued_at'] as Date).toISOString(),
        language: 'ar',
        preview: false,
      });
      expect(JSON.stringify(body)).not.toMatch(/PRIVATE|Synthetic|certificates\/|[0-9a-f]{64}/);
    }
    // Lower case is the same code (Crockford Base32 is case-insensitive).
    expect(
      ((await (await api.client().get(`${VERIFY}?code=${a.code.toLowerCase()}`)).json()) as { state: string }).state,
    ).toBe('valid');

    const inline = await api.client().get(`${VERIFY}/pdf?code=${a.code}`);
    expect(inline.status).toBe(200);
    expect(inline.headers.get('content-type')).toBe('application/pdf');
    expect(inline.headers.get('content-disposition')).toBe(`inline; filename="certificate-${a.code}.pdf"`);
    expect(inline.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect(inline.headers.get('cdn-cache-control')).toBe('no-store');
    expect(inline.headers.get('pragma')).toBe('no-cache');
    expect(inline.headers.get('x-content-type-options')).toBe('nosniff');
    expect(inline.headers.get('content-security-policy')).toMatch(/^sandbox;/);
    expect(inline.headers.get('etag')).toBeNull();
    expect(inline.headers.get('last-modified')).toBeNull();
    expect(await sha256Hex(new Uint8Array(await inline.arrayBuffer()))).toBe(after['pdf_sha256']);
    const download = await api.client().get(`${VERIFY}/pdf?code=${a.code}&download=1`);
    expect(download.headers.get('content-disposition')).toBe(`attachment; filename="certificate-${a.code}.pdf"`);
    await download.arrayBuffer();
    // Repeating the same choice changes nothing.
    expect((await setVisibility(a.trainee.client, a.id, 'Public')).status).toBe(200);
    expect((await record(a.id))['updated_at']).toEqual(after['updated_at']);
  });

  it('only the current PDF: an earlier object under the same certificate can never be reached', async () => {
    const current = (await record(a.id)) as { pdf_storage_key: string };
    const earlierKey = `${CERTIFICATE_PDF_PREFIX}${a.id}/${crypto.randomUUID()}.pdf`;
    const earlier = new TextEncoder().encode('%PDF-1.4 EARLIER-VERSION');
    await bucket.put(earlierKey, earlier);
    for (const query of [
      `key=${encodeURIComponent(earlierKey)}`,
      `version=1`,
      `object=${encodeURIComponent(earlierKey)}`,
    ]) {
      const response = await api.client().get(`${VERIFY}/pdf?code=${a.code}&${query}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(new TextDecoder().decode(bytes)).not.toContain('EARLIER-VERSION');
    }
    expect(current.pdf_storage_key).not.toBe(earlierKey);
  });

  it('Public → Private takes effect on the very next request (C63): nothing public remains', async () => {
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
    const anonymous = api.client();
    expect(await (await anonymous.get(`${VERIFY}?code=${a.code}`)).json()).toEqual({ state: 'unavailable' });
    expect((await anonymous.get(`${VERIFY}/pdf?code=${a.code}`)).status).toBe(404);
    expect((await a.trainee.client.get(`/api/trainee/certificates/${a.id}/pdf`)).status).toBe(200); // still the owner's
  });

  it('a stored PDF that no longer matches the issued one is never served', async () => {
    const b = await issued();
    expect((await setVisibility(b.trainee.client, b.id, 'Public')).status).toBe(200);
    const key = ((await record(b.id)) as { pdf_storage_key: string }).pdf_storage_key;
    await bucket.put(key, new TextEncoder().encode('%PDF-1.4 TAMPERED'.padEnd(2048, ' ')));
    const response = await api.client().get(`${VERIFY}/pdf?code=${b.code}`);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('TAMPERED');
    expect((await b.trainee.client.get(`/api/trainee/certificates/${b.id}/pdf`)).status).toBe(503);
  });

  it('visibility values are validated; the request body cannot carry anything else', async () => {
    for (const value of ['public', 'Hidden', '', null, 1]) {
      expect((await setVisibility(a.trainee.client, a.id, value)).status).toBe(400);
    }
    const extra = await a.trainee.client.put(`/api/trainee/certificates/${a.id}/visibility`, {
      visibility: 'Public',
      status: 'Invalid',
    });
    expect(extra.status).toBe(400);
    expect((await record(a.id))['visibility']).toBe('Private');
  });
});

describe('the LinkedIn preview image of a Public, Valid certificate (API)', () => {
  const IMAGE = `${VERIFY}/image`;
  /** Synthetic PNG-signed bytes: the endpoint serves the recorded object, it never decodes it. */
  const png = (marker: string) => {
    const bytes = new Uint8Array(4096).fill(0x2e);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    bytes.set(new TextEncoder().encode(marker), 16);
    return bytes;
  };
  const previewKey = (id: string) => `certificates/${id}/preview-${crypto.randomUUID()}.png`;
  /** Stores an image in the local R2 bucket and records it for the certificate's current PDF, as the issuer does. */
  async function addPreview(
    id: string,
    bytes: Uint8Array,
    options: { pdfSha256?: string; bypassGuard?: boolean } = {},
  ) {
    const key = previewKey(id);
    const sha256 = await sha256Hex(bytes);
    await bucket.put(key, bytes, { sha256, httpMetadata: { contentType: 'image/png' } });
    const pdfSha256 = options.pdfSha256 ?? ((await record(id)) as { pdf_sha256: string }).pdf_sha256;
    await owner(async (c) => {
      await c.query('BEGIN');
      await c.query("SELECT set_config('ims.actor_type', 'System', true)");
      if (options.bypassGuard) await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO certificate_preview_images (id, certificate_id, pdf_sha256, storage_key, image_sha256,
           image_size_bytes, created_at) VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp())`,
        [crypto.randomUUID(), id, pdfSha256, key, sha256, bytes.length],
      );
      await c.query('COMMIT');
    });
    return { key, sha256 };
  }
  const verification = async (code: string) =>
    (await (await api.client().get(`${VERIFY}?code=${code}`)).json()) as Record<string, unknown>;

  let a: Issued;
  let unknownImage: Awaited<ReturnType<typeof shape>>;
  beforeAll(async () => {
    a = await issued();
    unknownImage = await shape(await api.client().get(`${IMAGE}?code=${'0'.repeat(26)}`));
  });

  it('an unknown code: a neutral 404, no-store, nothing about any certificate', () => {
    expect(unknownImage.status).toBe(404);
    for (const [header, value] of Object.entries(CERTIFICATE_NO_STORE)) {
      expect(unknownImage.headers[header.toLowerCase()], header).toBe(value);
    }
    expect(JSON.stringify(unknownImage.body)).not.toMatch(/certificates\/|preview|[0-9a-f]{64}/);
  });

  it('Public and Valid without a recorded image: the flag is false and the image is the same 404 as an unknown code', async () => {
    expect((await setVisibility(a.trainee.client, a.id, 'Public')).status).toBe(200);
    expect(await verification(a.code)).toMatchObject({ state: 'valid', preview: false });
    expect(await shape(await api.client().get(`${IMAGE}?code=${a.code}`))).toEqual(unknownImage);
  });

  it('Public and Valid with an image of its current PDF: the exact PNG, never stored, sandboxed; the flag is true', async () => {
    const bytes = png('CURRENT-PREVIEW');
    const { key, sha256 } = await addPreview(a.id, bytes);
    const body = await verification(a.code);
    expect(body).toMatchObject({ state: 'valid', preview: true });
    expect(JSON.stringify(body)).not.toContain(key);
    for (const client of [api.client(), admin.client, a.hr.client, a.trainee.client]) {
      const response = await client.get(`${IMAGE}?code=${a.code}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('content-length')).toBe(String(bytes.length));
      for (const [header, value] of Object.entries(CERTIFICATE_NO_STORE)) {
        expect(response.headers.get(header), header).toBe(value);
      }
      expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      expect(response.headers.get('etag')).toBeNull();
      expect(response.headers.get('last-modified')).toBeNull();
      expect(response.headers.get('content-disposition')).toBeNull();
      expect([...response.headers].map(([, v]) => v).join(' ')).not.toContain(key);
      expect(await sha256Hex(new Uint8Array(await response.arrayBuffer()))).toBe(sha256);
    }
    // Lower case is the same code; query parameters cannot select another object.
    const lower = await api
      .client()
      .get(`${IMAGE}?code=${a.code.toLowerCase()}&key=${encodeURIComponent(previewKey(a.id))}`);
    expect(await sha256Hex(new Uint8Array(await lower.arrayBuffer()))).toBe(sha256);
  });

  it('the newest image of the current PDF wins', async () => {
    const { sha256 } = await addPreview(a.id, png('NEWER-PREVIEW'));
    const response = await api.client().get(`${IMAGE}?code=${a.code}`);
    expect(await sha256Hex(new Uint8Array(await response.arrayBuffer()))).toBe(sha256);
  });

  it('malformed codes: the same 404 as an unknown code', async () => {
    for (const code of ['', 'x', 'I'.repeat(26), 'A'.repeat(200), `${a.code}0`]) {
      expect(await shape(await api.client().get(`${IMAGE}?code=${encodeURIComponent(code)}`))).toEqual(unknownImage);
    }
    expect(await shape(await api.client().get(IMAGE))).toEqual(unknownImage);
  });

  it('Public → Private: the very next request is the same 404 as an unknown code, for everyone', async () => {
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
    expect(await verification(a.code)).toEqual({ state: 'unavailable' });
    for (const client of [api.client(), admin.client, a.hr.client, a.trainee.client]) {
      expect(await shape(await client.get(`${IMAGE}?code=${a.code}`))).toEqual(unknownImage);
    }
    expect((await setVisibility(a.trainee.client, a.id, 'Public')).status).toBe(200);
    expect((await api.client().get(`${IMAGE}?code=${a.code}`)).status).toBe(200);
  });

  it('a missing, resized or altered stored image is never served', async () => {
    const cases: [string, (key: string) => Promise<unknown>][] = [
      ['missing', (key) => bucket.delete(key)], // only the local test bucket; Production objects are never deleted
      ['altered', (key) => bucket.put(key, png('TAMPERED-PREVIEW'))],
      ['resized', (key) => bucket.put(key, new Uint8Array(2048).fill(1))],
    ];
    for (const [name, damage] of cases) {
      const b = await issued();
      expect((await setVisibility(b.trainee.client, b.id, 'Public')).status).toBe(200);
      const { key } = await addPreview(b.id, png(`ORIGINAL-${name}`));
      expect((await api.client().get(`${IMAGE}?code=${b.code}`)).status, name).toBe(200);
      await damage(key);
      const response = await shape(await api.client().get(`${IMAGE}?code=${b.code}`));
      expect(response, name).toEqual(unknownImage);
      expect(JSON.stringify(response.body)).not.toMatch(/TAMPERED|ORIGINAL|preview-/);
    }
  });

  it('an image bound to an earlier PDF of the certificate is never served (stale binding)', async () => {
    const b = await issued();
    expect((await setVisibility(b.trainee.client, b.id, 'Public')).status).toBe(200);
    // The guard refuses such a row; it can only exist from before a correction changed the PDF. Simulated here.
    await addPreview(b.id, png('EARLIER-PDF-PREVIEW'), { pdfSha256: 'c'.repeat(64), bypassGuard: true });
    expect(await verification(b.code)).toMatchObject({ state: 'valid', preview: false });
    expect(await shape(await api.client().get(`${IMAGE}?code=${b.code}`))).toEqual(unknownImage);
  });

  it('revoked (Invalid): the verification says invalid without the flag, and the image is the same 404', async () => {
    const b = await issued();
    expect((await setVisibility(b.trainee.client, b.id, 'Public')).status).toBe(200);
    await addPreview(b.id, png('REVOKED-PREVIEW'));
    expect((await api.client().get(`${IMAGE}?code=${b.code}`)).status).toBe(200);
    const revoked = await b.hr.client.post(`/api/hr/certificates/${b.id}/revoke`, {
      reason: 'Synthetic error in the certificate',
    });
    expect(revoked.status).toBe(200);
    const body = await verification(b.code);
    expect(body['state']).toBe('invalid');
    expect(body).not.toHaveProperty('preview');
    expect(await shape(await api.client().get(`${IMAGE}?code=${b.code}`))).toEqual(unknownImage);
  });

  it('ims_app may record and read images but never change one; the API changed nothing of the certificate', async () => {
    const before = await record(a.id);
    await api
      .client()
      .get(`${IMAGE}?code=${a.code}`)
      .then((r) => r.arrayBuffer());
    expect(await record(a.id)).toEqual(before);
    expect(
      await attempt(
        isolated.appUrl,
        'UPDATE certificate_preview_images SET image_size_bytes = 2048 WHERE certificate_id = $1',
        [a.id],
      ),
    ).toMatch(/^(42501|23001)/);
    expect(
      await attempt(isolated.appUrl, 'DELETE FROM certificate_preview_images WHERE certificate_id = $1', [a.id]),
    ).toMatch(/^(42501|23001|P0001)/);
  });
});

describe('Preparing certificates and the inactive Invalid state', () => {
  it('a Preparing certificate is unavailable publicly and has no trainee action', async () => {
    const t = await prepared();
    const { rows } = await owner((c) =>
      c.query<{ id: string }>('SELECT id FROM certificates WHERE application_id = $1', [t.applicationId]),
    );
    const id = rows[0]!.id;
    expect(await (await t.trainee.client.get('/api/trainee/certificates')).json()).toEqual([]);
    expect((await setVisibility(t.trainee.client, id, 'Public')).status).toBe(404);
    expect((await t.trainee.client.get(`/api/trainee/certificates/${id}/pdf`)).status).toBe(404);
    const after = await record(id);
    expect(after).toMatchObject({ status: 'Preparing', visibility: null, verification_code: null });
    // Issued afterwards: from then on it is listed (the Preparing state showed nothing).
    await issueDirect(t);
    expect(await (await t.trainee.client.get('/api/trainee/certificates')).json()).toHaveLength(1);
  });

  it('Invalid exists since Phase 2H, but only through the revocation function: a direct write is refused, even for the owner', async () => {
    const b = await issued();
    expect(await attempt(isolated.ownerUrl, "UPDATE certificates SET status = 'Invalid' WHERE id = $1", [b.id])).toBe(
      '23001 certificates_valid_immutable',
    );
    const { rows } = await owner((c) =>
      c.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ck_certificates_status'",
      ),
    );
    expect(rows[0]!.def).toContain('Invalid');
    expect((await record(b.id))['status']).toBe('Valid');
  });
});

describe('database protections of the visibility change', () => {
  let a: Issued;
  beforeAll(async () => {
    a = await issued();
  });
  const call = 'SELECT ims_set_certificate_visibility($1, $2, $3, now()) AS o';

  it('ims_app cannot write a visibility (or anything of an issued certificate) directly', async () => {
    for (const sql of [
      "UPDATE certificates SET visibility = 'Public' WHERE id = $1",
      "UPDATE certificates SET status = 'Preparing' WHERE id = $1",
    ]) {
      expect(await attempt(isolated.appUrl, sql, [a.id], ['Trainee', a.trainee.user.id])).toBe('42501');
    }
    // The schema owner neither, outside the function; and not even with the function's flag set for another column.
    expect(
      await attempt(isolated.ownerUrl, "UPDATE certificates SET visibility = 'Public' WHERE id = $1", [a.id]),
    ).toBe('23001 certificates_valid_immutable');
    const withFlag = await owner(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query("SELECT set_config('ims.actor_type', 'System', true)");
        await c.query("SELECT set_config('ims.certificate_visibility', $1::text, true)", [a.id]);
        await c.query("UPDATE certificates SET visibility = 'Public', language = 'en' WHERE id = $1", [a.id]);
        return 'accepted';
      } catch (error) {
        return (error as { constraint?: string }).constraint;
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(withFlag).toBe('certificates_valid_immutable');
    expect((await record(a.id))['language']).toBe('ar');
  });

  it('the function: only for the owner trainee as actor, only Valid, never another column; ims_issuer cannot call it', async () => {
    const owner_ = ['Trainee', a.trainee.user.id] as [string, string];
    const someone = await signInTrainee(api);
    // Another trainee (as themselves, or claiming the owner's id with their own actor): nothing changes.
    expect(await attempt(isolated.appUrl, call, [a.id, someone.user.id, 'Public'], ['Trainee', someone.user.id])).toBe(
      'accepted',
    );
    expect((await record(a.id))['visibility']).toBe('Private');
    expect(
      await attempt(isolated.appUrl, call, [a.id, a.trainee.user.id, 'Public'], ['Trainee', someone.user.id]),
    ).toBe('42501 certificates_visibility_by_trainee');
    for (const actor of [
      ['Staff', admin.user.id],
      ['System', ''],
      ['Anonymous', ''],
    ] as [string, string][]) {
      expect(await attempt(isolated.appUrl, call, [a.id, a.trainee.user.id, 'Public'], actor)).toBe(
        '42501 certificates_visibility_by_trainee',
      );
    }
    expect(await attempt(isolated.appUrl, call, [a.id, a.trainee.user.id, 'Invalid'], owner_)).toBe(
      '23001 certificates_visibility_values',
    );
    expect(await attempt(isolated.issuerUrl, call, [a.id, a.trainee.user.id, 'Public'], owner_)).toBe('42501');
    const { rows } = await owner((c) =>
      c.query(
        `SELECT p.prosecdef AS secdef, p.proconfig AS config,
                has_function_privilege('ims_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('ims_issuer', p.oid, 'EXECUTE') AS issuer,
                EXISTS (SELECT 1 FROM aclexplode(p.proacl) x WHERE x.grantee = 0) AS public
           FROM pg_proc p WHERE p.proname = 'ims_set_certificate_visibility'`,
      ),
    );
    expect(rows).toEqual([
      { secdef: true, config: ['search_path=pg_catalog, public, pg_temp'], app: true, issuer: false, public: false },
    ]);
    // The owner as actor: changed, audited as that trainee, with the visibility and time only.
    const before = await record(a.id);
    expect(await attempt(isolated.appUrl, call, [a.id, a.trainee.user.id, 'Public'], owner_)).toBe('accepted');
    const after = await record(a.id);
    expect({ ...after, visibility: before['visibility'], updated_at: before['updated_at'] }).toEqual(before);
    const { rows: audit } = await owner((c) =>
      c.query<{ actor_type: string; actor_id: string; changed: string[]; text: string }>(
        `SELECT actor_type, actor_id::text, ARRAY(SELECT jsonb_object_keys(new_values) ORDER BY 1) AS changed,
                coalesce(old_values::text, '') || new_values::text AS text
           FROM audit_logs WHERE table_name = 'certificates' AND entity_id = $1 AND operation = 'UPDATE'
          ORDER BY id DESC LIMIT 1`,
        [a.id],
      ),
    );
    expect(audit[0]).toMatchObject({
      actor_type: 'Trainee',
      actor_id: a.trainee.user.id,
      changed: ['updated_at', 'visibility'],
    });
    expect(audit[0]!.text).not.toMatch(/PRIVATE|Synthetic/);
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
  });
});

describe('final security review: identity only from the session, never from the request', () => {
  let a: Issued;
  let b: Awaited<ReturnType<typeof signInTrainee>>;
  beforeAll(async () => {
    a = await issued();
    b = await signInTrainee(api);
  });
  const FORGED_HEADERS = {
    'x-user-id': '',
    'x-trainee-id': '',
    'x-role': 'Admin',
    'x-ims-actor-id': '',
    'x-forwarded-user': '',
    authorization: 'Bearer forged',
  };
  const forged = () => Object.fromEntries(Object.entries(FORGED_HEADERS).map(([k, v]) => [k, v || a.trainee.user.id]));

  it("another trainee cannot change A's certificate with A's id in the body, the query or headers", async () => {
    const before = await record(a.id);
    const path = `/api/trainee/certificates/${a.id}/visibility`;
    // A body may carry only `visibility`: any other property is refused before anything is read.
    for (const extra of [
      { traineeId: a.trainee.user.id },
      { userId: a.trainee.user.id },
      { ownerId: a.trainee.user.id },
      { role: 'Admin' },
    ]) {
      expect((await b.client.put(path, { visibility: 'Public', ...extra })).status).toBe(400);
    }
    const notFound = await shape(
      await b.client.put(`/api/trainee/certificates/${crypto.randomUUID()}/visibility`, { visibility: 'Public' }),
    );
    expect(
      await shape(
        await b.client.put(
          `${path}?traineeId=${a.trainee.user.id}&userId=${a.trainee.user.id}&as=${a.trainee.user.id}`,
          { visibility: 'Public' },
        ),
      ),
    ).toEqual(notFound);
    expect(await shape(await b.client.request('PUT', path, { visibility: 'Public' }, forged()))).toEqual(notFound);
    expect(await record(a.id)).toEqual(before);
  });

  it("lists and PDFs follow the session's trainee only; forged ids and headers change nothing", async () => {
    expect(await (await b.client.get(`/api/trainee/certificates?traineeId=${a.trainee.user.id}`)).json()).toEqual([]);
    expect(await (await b.client.request('GET', '/api/trainee/certificates', undefined, forged())).json()).toEqual([]);
    const missing = await shape(await b.client.get(`/api/trainee/certificates/${crypto.randomUUID()}/pdf`));
    for (const response of [
      await b.client.get(`/api/trainee/certificates/${a.id}/pdf?traineeId=${a.trainee.user.id}`),
      await b.client.request('GET', `/api/trainee/certificates/${a.id}/pdf`, undefined, forged()),
    ]) {
      expect(await shape(response)).toEqual(missing);
    }
    // Staff with forged trainee headers: still refused by role; anonymous with them: still 401.
    for (const client of [admin.client, a.hr.client, a.mentor.client]) {
      expect(
        (
          await client.request(
            'PUT',
            `/api/trainee/certificates/${a.id}/visibility`,
            { visibility: 'Public' },
            forged(),
          )
        ).status,
      ).toBe(403);
      expect((await client.request('GET', `/api/trainee/certificates/${a.id}/pdf`, undefined, forged())).status).toBe(
        403,
      );
    }
    expect(
      (await api.client().request('GET', `/api/trainee/certificates/${a.id}/pdf`, undefined, forged())).status,
    ).toBe(401);
    // The public endpoints ignore every identity: a Private certificate stays unavailable even with A's headers.
    expect(await (await api.client().request('GET', `${VERIFY}?code=${a.code}`, undefined, forged())).json()).toEqual({
      state: 'unavailable',
    });
    expect((await api.client().request('GET', `${VERIFY}/pdf?code=${a.code}`, undefined, forged())).status).toBe(404);
  });

  it('a forged or expired session is no session: 401, and nothing changes', async () => {
    const before = await record(a.id);
    const fake = api.client();
    fake.cookies.set('ims.session', 'forged-session-value');
    expect((await fake.put(`/api/trainee/certificates/${a.id}/visibility`, { visibility: 'Public' })).status).toBe(401);
    const stolen = api.client();
    stolen.cookies.set('ims.session', `${a.trainee.client.cookies.get('ims.session')!.slice(0, -4)}AAAA`);
    expect((await stolen.get(`/api/trainee/certificates/${a.id}/pdf`)).status).toBe(401);
    // A signed-out session (revoked server-side) cannot be replayed either.
    const t = await signInTrainee(api);
    const cookie = t.client.cookies.get('ims.session')!;
    expect((await t.client.post('/api/auth/sign-out')).status).toBeLessThan(300);
    const replay = api.client();
    replay.cookies.set('ims.session', cookie);
    expect((await replay.get('/api/trainee/certificates')).status).toBe(401);
    expect(await record(a.id)).toEqual(before);
  });

  it('the real chain: the route passes the session trainee to the database function, which refuses anyone else', async () => {
    // A's own request through the API works (route → session → function), and is audited as A.
    expect((await setVisibility(a.trainee.client, a.id, 'Public')).status).toBe(200);
    const { rows } = await owner((c) =>
      c.query<{ actor_type: string; actor_id: string }>(
        `SELECT actor_type, actor_id::text FROM audit_logs WHERE table_name = 'certificates' AND entity_id = $1
          AND operation = 'UPDATE' ORDER BY id DESC LIMIT 1`,
        [a.id],
      ),
    );
    expect(rows[0]).toEqual({ actor_type: 'Trainee', actor_id: a.trainee.user.id });
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
    // As ims_app with B's actor and A's id (what a forged request would need the route to do): refused.
    expect(
      await attempt(
        isolated.appUrl,
        'SELECT ims_set_certificate_visibility($1, $2, $3, now())',
        [a.id, a.trainee.user.id, 'Public'],
        ['Trainee', b.user.id],
      ),
    ).toBe('42501 certificates_visibility_by_trainee');
    expect((await record(a.id))['visibility']).toBe('Private');
  });
});

describe('final security review: caching and logs', () => {
  let a: Issued;
  beforeAll(async () => {
    a = await issued();
  });
  afterEach(() => vi.restoreAllMocks());

  it('every certificate response, success or denial, is no-store for browsers, proxies and the CDN', async () => {
    const other = await signInTrainee(api);
    const unknownId = crypto.randomUUID();
    const responses: [string, Response][] = [
      ['verify unavailable', await api.client().get(`${VERIFY}?code=${a.code}`)],
      ['verify malformed', await api.client().get(`${VERIFY}?code=bad`)],
      ['pdf private 404', await api.client().get(`${VERIFY}/pdf?code=${a.code}`)],
      ['list 401', await api.client().get('/api/trainee/certificates')],
      ['list 403', await admin.client.get('/api/trainee/certificates')],
      ['list 200', await a.trainee.client.get('/api/trainee/certificates')],
      ['pdf owner 200', await a.trainee.client.get(`/api/trainee/certificates/${a.id}/pdf`)],
      ['pdf other 404', await other.client.get(`/api/trainee/certificates/${a.id}/pdf`)],
      ['pdf bad id', await other.client.get('/api/trainee/certificates/not-a-guid/pdf')],
      [
        'visibility 400',
        await a.trainee.client.put(`/api/trainee/certificates/${a.id}/visibility`, { visibility: 'x' }),
      ],
      [
        'visibility 404',
        await other.client.put(`/api/trainee/certificates/${unknownId}/visibility`, { visibility: 'Public' }),
      ],
      ['visibility 405', await a.trainee.client.request('DELETE', `/api/trainee/certificates/${a.id}/visibility`)],
      ['visibility 200', await setVisibility(a.trainee.client, a.id, 'Public')],
      ['verify valid', await api.client().get(`${VERIFY}?code=${a.code}`)],
      ['pdf public 200', await api.client().get(`${VERIFY}/pdf?code=${a.code}&download=1`)],
      ['upper-case path', await api.client().get(`/API/PUBLIC/CERTIFICATE-VERIFICATION?code=${a.code}`)],
    ];
    for (const [name, response] of responses) {
      for (const [header, value] of Object.entries(CERTIFICATE_NO_STORE)) {
        expect(response.headers.get(header), `${name}: ${header}`).toBe(value);
      }
      expect(response.headers.get('etag'), name).toBeNull();
      expect(response.headers.get('last-modified'), name).toBeNull();
      await response.arrayBuffer();
    }
    // Public → Private: the very next anonymous request is refused (nothing cacheable was ever served).
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
    expect((await api.client().get(`${VERIFY}/pdf?code=${a.code}`)).status).toBe(404);
  });

  it('an unknown and a Private code are indistinguishable: status, body and every header', async () => {
    const unknown = await shape(await api.client().get(`${VERIFY}?code=${'0'.repeat(26)}`));
    const privateOne = await shape(await api.client().get(`${VERIFY}?code=${a.code}`));
    expect(privateOne).toEqual(unknown);
    const unknownPdf = await shape(await api.client().get(`${VERIFY}/pdf?code=${'0'.repeat(26)}`));
    const privatePdf = await shape(await api.client().get(`${VERIFY}/pdf?code=${a.code}`));
    expect(privatePdf).toEqual(unknownPdf);
  });

  it('nothing is logged for denials, forged requests or downloads; no code, id or name reaches a log', async () => {
    const logs: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')));
    }
    const other = await signInTrainee(api);
    await (await api.client().get(`${VERIFY}?code=${a.code}`)).arrayBuffer();
    await (await api.client().get(`${VERIFY}/pdf?code=${a.code}`)).arrayBuffer();
    await (
      await other.client.put(`/api/trainee/certificates/${a.id}/visibility`, {
        visibility: 'Public',
        traineeId: a.trainee.user.id,
      })
    ).arrayBuffer();
    await (await other.client.get(`/api/trainee/certificates/${a.id}/pdf`)).arrayBuffer();
    await (await a.trainee.client.get(`/api/trainee/certificates/${a.id}/pdf`)).arrayBuffer();
    const text = logs.join('\n');
    expect(text).not.toContain(a.code);
    expect(text).not.toContain(a.id);
    expect(text).not.toMatch(/PRIVATE|Synthetic/);
  });

  it('no issuance side effect: the certificate tables change only by the visibility switch', async () => {
    const snapshot = () =>
      owner((c) =>
        c.query(`SELECT (SELECT count(*)::int FROM certificate_pdf_attempts) AS attempts,
                        (SELECT count(*)::int FROM certificates WHERE status = 'Valid') AS valid,
                        (SELECT count(*)::int FROM certificates WHERE status = 'Preparing') AS preparing`),
      ).then((r) => r.rows[0]);
    const before = await snapshot();
    expect((await setVisibility(a.trainee.client, a.id, 'Public')).status).toBe(200);
    await (await api.client().get(`${VERIFY}/pdf?code=${a.code}`)).arrayBuffer();
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
    expect(await snapshot()).toEqual(before);
  });
});

describe('final security review: function privileges', () => {
  it('beyond what PUBLIC may run: ims_app the trainee switch and the HR lifecycle; ims_issuer issuance and correction', async () => {
    const { rows } = await owner((c) =>
      c.query<{ role: string; functions: string[] | null }>(
        `SELECT r.role, (SELECT array_agg(p.proname::text ORDER BY p.proname) FROM pg_proc p
                           JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
                          WHERE has_function_privilege(r.role, p.oid, 'EXECUTE')
                            AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                                             WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')) AS functions
           FROM unnest(ARRAY['ims_app', 'ims_issuer']) AS r(role) ORDER BY 1`,
      ),
    );
    expect(rows).toEqual([
      {
        role: 'ims_app',
        functions: [
          'ims_hr_signature_own_image', // C8 / D1: the session's own HR actor's current signature only
          'ims_reactivate_certificate',
          'ims_request_certificate_correction',
          'ims_reset_certificate_correction',
          'ims_revoke_certificate',
          'ims_save_certificate_correction',
          'ims_set_certificate_visibility',
        ],
      },
      {
        role: 'ims_issuer',
        // C8 / D1: the bytes of the one signature version an active claim or correction needs.
        functions: ['ims_certificate_signature_image', 'ims_issue_certificate', 'ims_reactivate_certificate_with_pdf'],
      },
    ]);
  });
});

describe('the one-time preview image of a certificate issued before preview images (PREPARE, then CONFIRM)', () => {
  /** A 1200 × 627 grey PNG showing the QR of `text` (as the issuer draws it: qrcode-generator, level M) on light noise. */
  async function qrPng(text: string): Promise<Uint8Array> {
    const qr = qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();
    const [w, h, cell, at] = [1200, 627, 4, 120];
    const raw = new Uint8Array((w + 1) * h);
    let seed = 7;
    for (let y = 0; y < h; y++) {
      raw[y * (w + 1)] = 0;
      for (let x = 0; x < w; x++) {
        seed = (seed * 1103515245 + 12345) >>> 0;
        const mx = Math.floor((x - at) / cell);
        const my = Math.floor((y - at) / cell);
        const n = qr.getModuleCount();
        const dark = mx >= 0 && my >= 0 && mx < n && my < n && qr.isDark(my, mx);
        raw[y * (w + 1) + 1 + x] = dark ? 0 : 240 + (seed >>> 28);
      }
    }
    return buildPng({ width: w, height: h, colorType: 0, raw });
  }
  const png = (bytes: Uint8Array, status = 200) =>
    new Response(bytes, { status, headers: { 'content-type': 'image/png' } });
  function browser(answer: () => Response | Promise<Response>) {
    return { quickAction: vi.fn(async () => answer()) };
  }
  const sleeps: number[] = [];
  const deps = (
    b: { quickAction: (...a: never[]) => Promise<Response> },
    db: Database,
    extra: Partial<BackfillDependencies> = {},
  ) =>
    ({
      browser: b as unknown as BackfillDependencies['browser'],
      bucket,
      db,
      now: () => new Date(),
      sleep: async (ms: number) => void sleeps.push(ms),
      pdfjs: { library: 'export const GlobalWorkerOptions = {};', worker: 'self.onmessage = () => {};' },
      ...extra,
    }) satisfies BackfillDependencies;
  async function withApp<T>(work: (db: Database) => Promise<T>): Promise<T> {
    const db = new Database(isolated.appUrl);
    try {
      return await work(db);
    } finally {
      await db.close();
    }
  }
  const gate = (action: 'prepare' | 'confirm', certificateId: string, attempt = 1): BackfillGate => ({
    action,
    certificateId,
    attempt,
  });
  const marker = async (g: BackfillGate) => {
    const o = await bucket.get(backfillMarkerKey(g));
    return o ? ((await o.json()) as Record<string, unknown>) : null;
  };
  const previewRows = (id: string) =>
    owner((c) =>
      c.query<{ pdf_sha256: string; storage_key: string }>(
        'SELECT pdf_sha256, storage_key FROM certificate_preview_images WHERE certificate_id = $1',
        [id],
      ),
    ).then((r) => r.rows);
  const sideEffects = (id: string) =>
    owner((c) =>
      c.query<{ events: number; notices: number; attempts: number }>(
        `SELECT (SELECT count(*)::int FROM certificate_lifecycle_events WHERE certificate_id = $1) AS events,
                (SELECT count(*)::int FROM certificate_notifications WHERE certificate_id = $1) AS notices,
                (SELECT count(*)::int FROM certificate_pdf_attempts WHERE certificate_id = $1) AS attempts`,
        [id],
      ),
    ).then((r) => r.rows[0]!);
  async function publicCertificate() {
    const c = await issued();
    expect((await setVisibility(c.trainee.client, c.id, 'Public')).status).toBe(200);
    return c;
  }

  it('the gate: absent does nothing, anything but prepare|confirm:<uuid>:<1-99> is refused', async () => {
    const id = crypto.randomUUID();
    expect(parseBackfillGate(undefined)).toBeNull();
    for (const bad of [
      '',
      'prepare',
      `prepare:${id}`,
      `prepare:${id}:0`,
      `prepare:${id}:100`,
      `issue:${id}:1`,
      `prepare:${id.toUpperCase()}:1`,
      `prepare:${id}:1:x`,
    ])
      expect(parseBackfillGate(bad), bad).toBeNull();
    expect(parseBackfillGate(` confirm:${id}:12 `)).toEqual({ action: 'confirm', certificateId: id, attempt: 12 });
    const env = { DATABASE_URL: isolated.appUrl, FILES: bucket } as never;
    expect(await runPreviewBackfillJob(env, 0, () => new Date())).toBeNull();
    expect(
      await runPreviewBackfillJob({ ...(env as object), PREVIEW_BACKFILL: 'nonsense' } as never, 0, () => new Date()),
    ).toBe('backfill.gate_invalid');
    // A prepare waits for a run that made no preview image (one quick action per run).
    expect(
      await runPreviewBackfillJob(
        { ...(env as object), PREVIEW_BACKFILL: `prepare:${id}:1` } as never,
        1,
        () => new Date(),
      ),
    ).toBe('backfill.deferred');
  });

  it('PREPARE: Private, unknown or another certificate is not eligible, and nothing is attempted or written', async () => {
    const c = await issued(); // Private by default
    const b = browser(() => png(new Uint8Array(0)));
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id)))).toBe('backfill.not_eligible');
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', crypto.randomUUID())))).toBe(
      'backfill.not_eligible',
    );
    expect(b.quickAction).not.toHaveBeenCalled();
    expect(await marker(gate('prepare', c.id))).toBeNull();
  });

  it('PREPARE: renders the original PDF once, checks the FINAL PNG and its QR, stores it privately and records nothing', async () => {
    const c = await publicCertificate();
    const before = await record(c.id);
    const effects = await sideEffects(c.id);
    const image = await qrPng(verificationUrl(c.code));
    const b = browser(() => png(image));
    sleeps.length = 0;
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id)))).toBe('prepared');
    expect(b.quickAction).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([PREVIEW_SPACING_MS]);
    const [action, options] = b.quickAction.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(action).toBe('screenshot');
    expect(options).toMatchObject({
      viewport: { width: 1200, height: 627, deviceScaleFactor: 1 },
      waitForSelector: { selector: 'canvas[data-ready]', visible: true },
      screenshotOptions: { type: 'png' },
      cacheTTL: 0,
    });
    expect(options).not.toHaveProperty('rejectResourceTypes');
    const html = options['html'] as string;
    expect(html).toContain("default-src 'none'");
    expect(html).toContain('not A4 landscape');
    expect(html).not.toMatch(/https?:\/\//); // the page loads nothing; the code is not in it
    const m = (await marker(gate('prepare', c.id)))!;
    expect(m).toMatchObject({
      state: 'prepared',
      outcome: 'prepared',
      pdfSha256: before['pdf_sha256'],
      imageSize: image.length,
    });
    expect(JSON.stringify(m)).not.toContain(c.code);
    const stored = await bucket.head(m['imageKey'] as string);
    expect(stored?.size).toBe(image.length);
    expect(stored?.checksums.toJSON().sha256).toBe(await sha256Hex(image));
    // Nothing recorded: the image endpoint cannot serve it; the certificate and its history are unchanged.
    expect(await previewRows(c.id)).toEqual([]);
    expect((await api.client().get(`${VERIFY}/image?code=${c.code}`)).status).toBe(404);
    expect(await record(c.id)).toEqual(before);
    expect(await sideEffects(c.id)).toEqual(effects);
    // The same attempt never runs again, even with the gate still set.
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id)))).toBe(
      'backfill.already_attempted',
    );
    expect(b.quickAction).toHaveBeenCalledTimes(1);
  });

  it('PREPARE fails closed, once, on every bad source or result; no image is stored', async () => {
    const cases: [string, (c: Issued) => Promise<() => Response | Promise<Response>>, string][] = [
      ['rate limited', async () => () => new Response('{}', { status: 429 }), 'browser.rate_limited'],
      [
        'daily time',
        async () => () => new Response('Browser time limit exceeded', { status: 429 }),
        'browser.quota_exhausted',
      ],
      ['5xx', async () => () => new Response('', { status: 503 }), 'browser.unavailable'],
      ['timeout (no ready marker)', async () => () => new Response('{}', { status: 422 }), 'render.failed'],
      ['thrown', async () => () => Promise.reject(new Error('down')), 'browser.unavailable'],
      [
        'not a PNG',
        async () => () => new Response('<html>', { headers: { 'content-type': 'text/html' } }),
        'image.invalid',
      ],
      ['invalid PNG', async () => () => png(new Uint8Array(4096).fill(7)), 'image.invalid'],
      [
        'blank PNG',
        async () => {
          const blank = await qrPng('');
          return () => png(blank);
        },
        'image.qr_mismatch',
      ],
      [
        'QR of another code',
        async () => {
          const other = await qrPng(verificationUrl(newVerificationCode()));
          return () => png(other);
        },
        'image.qr_mismatch',
      ],
      [
        'PDF changed in R2',
        async (c) => {
          const key = ((await record(c.id)) as { pdf_storage_key: string }).pdf_storage_key;
          await bucket.put(key, new TextEncoder().encode('%PDF-1.4 TAMPERED'.padEnd(2048, ' ')));
          return () => png(new Uint8Array(0));
        },
        'backfill.source_mismatch',
      ],
      [
        'PDF missing in R2',
        async (c) => {
          await bucket.delete(((await record(c.id)) as { pdf_storage_key: string }).pdf_storage_key); // local test bucket only
          return () => png(new Uint8Array(0));
        },
        'backfill.source_missing',
      ],
    ];
    for (const [name, setup, expected] of cases) {
      const c = await publicCertificate();
      const b = browser(await setup(c));
      expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id))), name).toBe(expected);
      expect(await marker(gate('prepare', c.id)), name).toMatchObject({ state: 'failed', outcome: expected });
      const listed = await bucket.list({ prefix: `certificates/${c.id}/preview-` });
      expect(
        listed.objects.filter((o) => o.key.endsWith('.png')),
        name,
      ).toEqual([]);
      expect(await previewRows(c.id), name).toEqual([]);
      // Never retried by a later run: a new attempt number is needed.
      expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id))), name).toBe(
        'backfill.already_attempted',
      );
    }
  });

  it('PREPARE: an R2 upload that fails or does not verify stores no usable image and records nothing', async () => {
    for (const [name, put, expected] of [
      ['refused', async () => null, 'storage.failed'],
      [
        'throws',
        async () => {
          throw new Error('r2');
        },
        'storage.failed',
      ],
    ] as const) {
      const c = await publicCertificate();
      const image = await qrPng(verificationUrl(c.code));
      const wrapped = new Proxy(bucket, {
        get: (target, prop) =>
          prop === 'put'
            ? (key: string, value: unknown, o: R2PutOptions) =>
                key.endsWith('.png') ? put() : target.put(key, value as never, o)
            : (Reflect.get(target, prop) as (...a: unknown[]) => unknown).bind(target),
      });
      const outcome = await withApp((db) =>
        runPreviewBackfill(
          deps(
            browser(() => png(image)),
            db,
            { bucket: wrapped },
          ),
          gate('prepare', c.id),
        ),
      );
      expect(outcome, name).toBe(expected);
      expect(await previewRows(c.id), name).toEqual([]);
    }
  });

  it('CONFIRM: only a prepared image, only while still Public, Valid and with the same PDF; then exactly one row, served by the image endpoint', async () => {
    const c = await publicCertificate();
    const b = browser(async () => png(await qrPng(verificationUrl(c.code))));
    // Nothing prepared yet.
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('confirm', c.id)))).toBe('backfill.not_prepared');
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id, 2)))).toBe('prepared');
    const before = await record(c.id);
    const effects = await sideEffects(c.id);
    // The wrong attempt number has nothing prepared.
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('confirm', c.id, 3)))).toBe(
      'backfill.not_prepared',
    );
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('confirm', c.id, 2)))).toBe('confirmed');
    const rows = await previewRows(c.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.pdf_sha256).toBe(before['pdf_sha256']);
    expect(rows[0]!.storage_key).toBe((await marker(gate('prepare', c.id, 2)))!['imageKey']);
    expect(await record(c.id)).toEqual(before); // the certificate row is never written
    expect(await sideEffects(c.id)).toEqual(effects); // no issuance, e-mail or lifecycle event
    const served = await api.client().get(`${VERIFY}/image?code=${c.code}`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    await served.arrayBuffer();
    expect(((await (await api.client().get(`${VERIFY}?code=${c.code}`)).json()) as { preview: boolean }).preview).toBe(
      true,
    );
    // Once only.
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('confirm', c.id, 2)))).toBe(
      'backfill.already_attempted',
    );
    expect(await previewRows(c.id)).toHaveLength(1);
    // A later PREPARE sees the recorded image and does nothing.
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id, 4)))).toBe(
      'backfill.preview_exists',
    );
  });

  it('CONFIRM: two overlapping confirmations of two prepared images record one row', async () => {
    const c = await publicCertificate();
    const b = browser(async () => png(await qrPng(verificationUrl(c.code))));
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id, 1)))).toBe('prepared');
    expect(await withApp((db) => runPreviewBackfill(deps(b, db), gate('prepare', c.id, 2)))).toBe('prepared');
    const outcomes = await Promise.all(
      [1, 2].map((n) => withApp((db) => runPreviewBackfill(deps(b, db), gate('confirm', c.id, n)))),
    );
    expect(outcomes.sort()).toEqual(['backfill.preview_exists', 'confirmed']);
    expect(await previewRows(c.id)).toHaveLength(1);
  });

  it('CONFIRM refuses a changed certificate, a changed image or a failing database; nothing is recorded', async () => {
    // Became Private after PREPARE.
    const a = await publicCertificate();
    const ba = browser(async () => png(await qrPng(verificationUrl(a.code))));
    expect(await withApp((db) => runPreviewBackfill(deps(ba, db), gate('prepare', a.id)))).toBe('prepared');
    expect((await setVisibility(a.trainee.client, a.id, 'Private')).status).toBe(200);
    expect(await withApp((db) => runPreviewBackfill(deps(ba, db), gate('confirm', a.id)))).toBe(
      'backfill.not_eligible',
    );
    expect(await previewRows(a.id)).toEqual([]);
    // The prepared object changed.
    const b = await publicCertificate();
    const bb = browser(async () => png(await qrPng(verificationUrl(b.code))));
    expect(await withApp((db) => runPreviewBackfill(deps(bb, db), gate('prepare', b.id)))).toBe('prepared');
    await bucket.put((await marker(gate('prepare', b.id)))!['imageKey'] as string, await qrPng('tampered'));
    expect(await withApp((db) => runPreviewBackfill(deps(bb, db), gate('confirm', b.id)))).toBe(
      'storage.integrity_failed',
    );
    expect(await previewRows(b.id)).toEqual([]);
    // The database fails.
    const d = await publicCertificate();
    const bd = browser(async () => png(await qrPng(verificationUrl(d.code))));
    expect(await withApp((db) => runPreviewBackfill(deps(bd, db), gate('prepare', d.id)))).toBe('prepared');
    const failing = await withApp((db) =>
      runPreviewBackfill(
        deps(bd, db, {
          db: Object.assign(Object.create(db) as Database, {
            transaction: async () => {
              throw Object.assign(new Error('down'), { code: '08006' });
            },
          }),
        }),
        gate('confirm', d.id),
      ),
    );
    expect(failing).toBe('record.failed');
    expect(await previewRows(d.id)).toEqual([]);
  });
});
