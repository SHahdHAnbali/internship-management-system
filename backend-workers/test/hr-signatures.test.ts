import { beforeAll, describe, expect, it, vi } from 'vitest';
import { body, signInStaff, signInTrainee, type TestApi, type TestClient, withDb } from './helpers';
import { createIsolatedDatabase, type IsolatedDatabase } from './isolated-database';
import { buildPng, putSignature, signaturePng } from './signature-fixtures';

/**
 * AD-75 C8 (owner approval 2026-11-30): an HR user uploads their own signature from their own account; each upload is a
 * new immutable version in the private database. Real PostgreSQL roles (ims_app, ims_issuer, the owner); synthetic only.
 */
let isolated: IsolatedDatabase;
let api: TestApi;
beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  api = isolated.api();
});

/** The same session from a new client address (the upload is rate-limited per address). */
const fresh = (client: TestClient) => {
  const next = api.client();
  for (const [k, v] of client.cookies) next.cookies.set(k, v);
  return next;
};
const put = (client: TestClient, bytes: Uint8Array, type = 'image/png') => putSignature(fresh(client), bytes, type);
const versions = (employeeId: string) =>
  withDb(
    (db) =>
      db.query<{ id: string; sha256: string; width: number; height: number }>(
        'SELECT id, sha256, width, height FROM hr_signatures WHERE employee_id = $1 ORDER BY uploaded_at, id',
        [employeeId],
      ),
    isolated.ownerUrl,
  ).then((r) => r.rows);
async function attempt(url: string, sql: string, params: unknown[], actor: [string, string]) {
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

describe('HR signature upload (own account only)', () => {
  it('an HR user uploads, sees and replaces their own signature; every version is kept, unchanged', async () => {
    const hr = await signInStaff(api, 'HR');
    expect(await body(await hr.client.get('/api/hr/signature'))).toEqual({ uploaded: false });
    expect((await hr.client.get('/api/hr/signature/image')).status).toBe(404);

    const first = signaturePng(300, 100, 1);
    const saved = await put(hr.client, first);
    expect(saved.status).toBe(200);
    expect(await body(saved)).toMatchObject({ uploaded: true, contentType: 'image/png', width: 300, height: 100 });
    const status = await body<Record<string, unknown>>(await hr.client.get('/api/hr/signature'));
    expect(Object.keys(status).sort()).toEqual([
      'contentType',
      'height',
      'sizeBytes',
      'uploaded',
      'uploadedAt',
      'width',
    ]);

    const image = await hr.client.get('/api/hr/signature/image');
    expect(image.status).toBe(200);
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(first);
    expect(image.headers.get('cache-control')).toBe('private, no-store');
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    expect(image.headers.get('content-security-policy')).toContain('sandbox');

    const [v1] = await versions(hr.user.id);
    const second = signaturePng(200, 60, 2);
    expect((await put(hr.client, second)).status).toBe(200);
    expect(new Uint8Array(await (await hr.client.get('/api/hr/signature/image')).arrayBuffer())).toEqual(second);
    const all = await versions(hr.user.id);
    expect(all).toHaveLength(2);
    expect(all[0]).toEqual(v1); // the first version is untouched (certificates issued with it keep it)
    expect(all[1]).toMatchObject({ width: 200, height: 60 });
  });

  it('nobody else: Admin, mentor and trainee are refused; signed out 401; HR users never see each other', async () => {
    const hrA = await signInStaff(api, 'HR');
    const hrB = await signInStaff(api, 'HR');
    expect((await put(hrA.client, signaturePng(120, 40, 3))).status).toBe(200);
    for (const other of [
      await signInStaff(api, 'Admin'),
      await signInStaff(api, 'Employee'),
      await signInTrainee(api),
    ]) {
      expect((await put(other.client, signaturePng())).status).toBe(403);
      expect((await other.client.get('/api/hr/signature')).status).toBe(403);
      expect((await other.client.get('/api/hr/signature/image')).status).toBe(403);
    }
    expect((await put(api.client(), signaturePng())).status).toBe(401);
    expect((await api.client().get('/api/hr/signature/image')).status).toBe(401);
    // HR B has none, and nothing in the request can name HR A.
    expect(await body(await hrB.client.get('/api/hr/signature'))).toEqual({ uploaded: false });
    expect((await hrB.client.get('/api/hr/signature/image')).status).toBe(404);
    expect((await hrB.client.get(`/api/hr/signature/image?employeeId=${hrA.user.id}`)).status).toBe(404);
    expect((await hrB.client.get(`/api/hr/signatures/${hrA.user.id}`)).status).toBe(404);
    expect(await versions(hrB.user.id)).toEqual([]);
  });

  it('D2: PNG only, fully validated before anything is stored: JPEG, WebP, SVG, GIF, spoofing, corruption, limits', async () => {
    const hr = await signInStaff(api, 'HR');
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 40, 0, 120, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0xff,
      0xd9,
    ]);
    const webp = new TextEncoder().encode('RIFF\u0016\u0000\u0000\u0000WEBPVP8L\u000a\u0000\u0000\u0000\u002f');
    const corrupted = signaturePng();
    corrupted[40] = corrupted[40]! ^ 0xff; // a chunk CRC no longer matches
    const badData = await buildPng({
      width: 64,
      height: 32,
      tamper: (z) => {
        const t = z.slice();
        t[t.length - 2] = t[t.length - 2]! ^ 0x55; // Adler-32 (the chunk CRCs are recomputed: valid structure)
        return t;
      },
    });
    const badFilter = new Uint8Array((1 + 64 * 4) * 32);
    badFilter[0] = 7;
    const cases: [Uint8Array, string, number, string | null][] = [
      // Only image/png is accepted: other formats are converted to PNG in the browser before upload.
      [jpeg, 'image/jpeg', 415, null],
      [webp, 'image/webp', 415, null],
      [svg, 'image/svg+xml', 415, null],
      [new TextEncoder().encode('GIF89a'), 'image/gif', 415, null],
      [signaturePng(), 'text/plain', 415, null],
      // Spoofed: declared PNG, not a PNG.
      [jpeg, 'image/png', 400, 'signature.invalid_image'],
      [svg, 'image/png', 400, 'signature.invalid_image'],
      [corrupted, 'image/png', 400, 'signature.invalid_image'],
      [badData, 'image/png', 400, 'signature.invalid_image'],
      [await buildPng({ width: 64, height: 32, raw: badFilter }), 'image/png', 400, 'signature.invalid_image'],
      [await buildPng({ width: 40, height: 20, interlace: 1 }), 'image/png', 400, 'signature.unsupported_image'],
      // Phase 5.1.1 (M1, L1): a direct PUT bypassing the page: an unknown critical chunk (Chrome cannot decode it) or an
      // APNG chunk (another frame could print) is refused by the server itself.
      [
        await buildPng({ width: 64, height: 32, before: [{ type: 'ZZZZ', data: [1] }] }),
        'image/png',
        400,
        'signature.unsupported_image',
      ],
      [
        await buildPng({ width: 64, height: 32, before: [{ type: 'acTL', data: [0, 0, 0, 2, 0, 0, 0, 0] }] }),
        'image/png',
        400,
        'signature.unsupported_image',
      ],
      [signaturePng(8, 8), 'image/png', 400, 'signature.invalid_dimensions'],
      [await buildPng({ width: 4096, height: 4096, colorType: 0 }), 'image/png', 400, 'signature.too_many_pixels'],
      [new Uint8Array(512 * 1024 + 1), 'image/png', 400, 'signature.too_large'],
    ];
    for (const [bytes, type, status, code] of cases) {
      const r = await put(hr.client, bytes, type);
      expect(r.status, `${type} ${code}`).toBe(status);
      if (code) expect((await body<{ code: string }>(r)).code, type).toBe(code);
    }
    expect(await versions(hr.user.id)).toEqual([]); // nothing was inserted
    // A valid PNG is accepted as a new immutable version.
    expect((await put(hr.client, signaturePng(120, 40, 5))).status).toBe(200);
    expect(await versions(hr.user.id)).toHaveLength(1);
  });

  it('D2 in the database: a new version must be a PNG, also for a direct insert by the acting HR user', async () => {
    const hr = await signInStaff(api, 'HR');
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    expect(
      await attempt(
        isolated.appUrl,
        `INSERT INTO hr_signatures (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at)
         VALUES (gen_random_uuid(), $1, $2, 'image/jpeg', encode(sha256($2), 'hex'), $3, 120, 40, now())`,
        [hr.user.id, image, image.length],
        ['Staff', hr.user.id],
      ),
    ).toBe('23001 hr_signatures_png_only');
  });

  it('the database enforces it too: own versions only, by an HR user; never changed or deleted, also by the owner', async () => {
    const hrA = await signInStaff(api, 'HR');
    const hrB = await signInStaff(api, 'HR');
    const employee = await signInStaff(api, 'Employee');
    const image = Buffer.from(signaturePng());
    const insert = `INSERT INTO hr_signatures (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at)
                    VALUES (gen_random_uuid(), $1, $2, 'image/png', encode(sha256($2), 'hex'), $3, 120, 40, now())`;
    // ims_app acting as HR A cannot write HR B's signature, nor a mentor's; the actor must be the signatory.
    expect(await attempt(isolated.appUrl, insert, [hrB.user.id, image, image.length], ['Staff', hrA.user.id])).toBe(
      '42501 hr_signatures_own_only',
    );
    expect(
      await attempt(isolated.appUrl, insert, [employee.user.id, image, image.length], ['Staff', employee.user.id]),
    ).toBe('42501 hr_signatures_own_only');
    expect(await attempt(isolated.appUrl, insert, [hrA.user.id, image, image.length], ['System', ''])).toBe(
      '42501 hr_signatures_own_only',
    );
    // A hash that does not match the bytes.
    expect(
      await attempt(
        isolated.appUrl,
        insert.replace("encode(sha256($2), 'hex')", "repeat('a', 64)"),
        [hrA.user.id, image, image.length],
        ['Staff', hrA.user.id],
      ),
    ).toBe('23001 hr_signatures_sha256_matches');
    expect((await put(hrA.client, signaturePng())).status).toBe(200);
    const [v] = await versions(hrA.user.id);
    // No UPDATE or DELETE grant for the Worker; the owner is refused by the guard and the no-delete trigger.
    expect(
      await attempt(
        isolated.appUrl,
        "UPDATE hr_signatures SET content_type = 'image/png' WHERE id = $1",
        [v!.id],
        ['Staff', hrA.user.id],
      ),
    ).toBe('42501');
    expect(
      await attempt(isolated.ownerUrl, 'UPDATE hr_signatures SET width = 121 WHERE id = $1', [v!.id], ['System', '']),
    ).toBe('23001 hr_signatures_immutable');
    expect(
      await attempt(isolated.ownerUrl, 'DELETE FROM hr_signatures WHERE id = $1', [v!.id], ['System', '']),
    ).toMatch(/^23001/);
    // The issuance role reads, never writes.
    expect(await attempt(isolated.issuerUrl, insert, [hrA.user.id, image, image.length], ['Staff', hrA.user.id])).toBe(
      '42501',
    );
  });

  it('D1 least privilege: no application role reads signature bytes from the table; own image only via its function', async () => {
    const hrA = await signInStaff(api, 'HR');
    const hrB = await signInStaff(api, 'HR');
    const employee = await signInStaff(api, 'Employee');
    const bytes = signaturePng(130, 45, 71);
    expect((await put(hrA.client, bytes)).status).toBe(200);
    const rows = async (url: string, sql: string, actor: [string, string] = ['System', '']) => {
      try {
        return await withDb(async (c) => {
          await c.query('BEGIN');
          await c.query("SELECT set_config('ims.actor_type', $1, true), set_config('ims.actor_id', $2, true)", actor);
          const r = await c.query<Record<string, unknown>>(sql);
          await c.query('COMMIT');
          return r.rows;
        }, url);
      } catch (error) {
        const e = error as { code?: string; constraint?: string };
        return `${e.code}${e.constraint ? ` ${e.constraint}` : ''}`;
      }
    };
    for (const url of [isolated.appUrl, isolated.issuerUrl]) {
      // The bytes: never from the table (no SELECT on the column), whatever the query or the actor.
      expect(await rows(url, 'SELECT image FROM hr_signatures')).toBe('42501');
      expect(await rows(url, 'SELECT * FROM hr_signatures')).toBe('42501');
      expect(await rows(url, "SELECT encode(image, 'base64') FROM hr_signatures", ['Staff', hrA.user.id])).toBe(
        '42501',
      );
      // The metadata only (status, snapshot fingerprint): readable.
      expect(
        Array.isArray(await rows(url, 'SELECT id, employee_id, content_type, sha256, size_bytes FROM hr_signatures')),
      ).toBe(true);
    }
    // ims_app: the own image of the session's Staff actor only, holding the HR role now.
    const own = await rows(isolated.appUrl, 'SELECT image FROM ims_hr_signature_own_image()', ['Staff', hrA.user.id]);
    expect(Array.isArray(own) && new Uint8Array(own[0]!.image as Uint8Array)).toEqual(bytes);
    expect(
      await rows(isolated.appUrl, 'SELECT image FROM ims_hr_signature_own_image()', ['Staff', hrB.user.id]),
    ).toEqual([]);
    expect(await rows(isolated.appUrl, 'SELECT * FROM ims_hr_signature_own_image()', ['Staff', employee.user.id])).toBe(
      '42501 hr_signatures_own_only',
    );
    expect(await rows(isolated.appUrl, 'SELECT * FROM ims_hr_signature_own_image()', ['System', ''])).toBe(
      '42501 hr_signatures_own_only',
    );
    // Neither role may call the other's function.
    expect(await rows(isolated.issuerUrl, 'SELECT * FROM ims_hr_signature_own_image()', ['Staff', hrA.user.id])).toBe(
      '42501',
    );
    expect(
      await rows(
        isolated.appUrl,
        `SELECT * FROM ims_certificate_signature_image(gen_random_uuid(), (SELECT id FROM hr_signatures LIMIT 1))`,
      ),
    ).toBe('42501');
  });

  it('audited without the image: the audit row has its size and hash only; nothing is logged', async () => {
    const hr = await signInStaff(api, 'HR');
    const lines: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    const bytes = signaturePng(150, 50, 9);
    try {
      expect((await put(hr.client, bytes)).status).toBe(200);
    } finally {
      vi.restoreAllMocks();
    }
    const { rows } = await withDb(
      (db) =>
        db.query<{ actor_id: string; image: unknown; text: string }>(
          `SELECT actor_id, new_values -> 'image' AS image, new_values::text AS text FROM audit_logs
            WHERE table_name = 'hr_signatures' AND new_values ->> 'employee_id' = $1`,
          [hr.user.id],
        ),
      isolated.ownerUrl,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actor_id).toBe(hr.user.id);
    expect(typeof rows[0]!.image).toBe('object'); // the binary summary, never the bytes
    const base64 = Buffer.from(bytes).toString('base64');
    const hex = Buffer.from(bytes).toString('hex');
    expect(rows[0]!.text).not.toContain(base64.slice(0, 40));
    expect(rows[0]!.text).not.toContain(hex.slice(0, 80));
    expect(lines.join('\n')).not.toContain(base64.slice(0, 40));
  });
});
