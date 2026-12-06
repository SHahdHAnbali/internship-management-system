import { expect } from 'vitest';
import { type TestClient, withDb } from './helpers';

/**
 * C8 test fixtures: a structurally valid PNG signature (real chunks with correct CRCs and a stored zlib stream, any
 * size), uploaded through the HR user's own route, and the id of an HR user's latest signature version. Synthetic only.
 */
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
function chunk(type: string, data: number[] | Uint8Array): number[] {
  const body = new Uint8Array([...type].map((ch) => ch.charCodeAt(0)).concat([...data]));
  return [...u32(data.length), ...body, ...u32(crc32(body))];
}

/** A valid RGBA PNG of `width` × `height` pixels (a distinct `seed` gives distinct bytes, hence a distinct hash). */
export function signaturePng(width = 120, height = 40, seed = 1): Uint8Array {
  const row = 1 + width * 4;
  const raw = new Uint8Array(row * height);
  for (let i = 0; i < raw.length; i++) raw[i] = i % row === 0 ? 0 : (i * seed) & 0xff;
  // zlib: stored deflate blocks of at most 65535 bytes, then Adler-32.
  const out: number[] = [0x78, 0x01];
  for (let at = 0; at < raw.length || at === 0; at += 65535) {
    const part = raw.subarray(at, Math.min(at + 65535, raw.length));
    const last = at + 65535 >= raw.length;
    out.push(
      last ? 1 : 0,
      part.length & 255,
      part.length >>> 8,
      ~part.length & 255,
      (~part.length >>> 8) & 255,
      ...part,
    );
    if (last) break;
  }
  let a = 1;
  let b = 0;
  for (const x of raw) {
    a = (a + x) % 65521;
    b = (b + a) % 65521;
  }
  out.push(...u32(((b << 16) | a) >>> 0));
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk('IHDR', [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
    ...chunk('IDAT', out),
    ...chunk('IEND', []),
  ]);
}

/** Uploads a signature as the signed-in HR user (their own account); returns the response. */
export function putSignature(client: TestClient, bytes: Uint8Array = signaturePng(), type = 'image/png') {
  return client.request('PUT', '/api/hr/signature', new Blob([bytes]), { 'content-type': type });
}

/** Uploads a signature and asserts it was accepted. */
export async function uploadSignature(client: TestClient, bytes?: Uint8Array) {
  const response = await putSignature(client, bytes);
  expect(response.status).toBe(200);
}

/** The id of an HR user's latest signature version (read as the schema owner of `url`). */
export async function latestSignatureId(employeeId: string, url?: string): Promise<string> {
  const { rows } = await withDb(
    (db) =>
      db.query<{ id: string }>(
        'SELECT id FROM hr_signatures WHERE employee_id = $1 ORDER BY uploaded_at DESC, id DESC LIMIT 1',
        [employeeId],
      ),
    url,
  );
  return rows[0]!.id;
}

/**
 * The training's current responsible HR (AD-64) and their latest signature version, creating one (as that HR user, the
 * only actor the database accepts) when they have none: for fixtures that issue through the database function directly.
 */
export async function signatoryFor(applicationId: string, ownerUrl: string): Promise<[string, string]> {
  return withDb(async (db) => {
    const { rows } = await db.query<{ hr: string }>(
      `SELECT coalesce((SELECT r.hr_id FROM responsible_hr_changes r WHERE r.application_id = a.id
                          ORDER BY r.sequence DESC LIMIT 1), a.decided_by_id) AS hr
         FROM training_applications a WHERE a.id = $1`,
      [applicationId],
    );
    const hr = rows[0]!.hr;
    const existing = await db.query<{ id: string }>(
      'SELECT id FROM hr_signatures WHERE employee_id = $1 ORDER BY uploaded_at DESC, id DESC LIMIT 1',
      [hr],
    );
    if (existing.rows[0]) return [hr, existing.rows[0].id];
    const id = crypto.randomUUID();
    const image = signaturePng();
    await db.query('BEGIN');
    await db.query("SELECT set_config('ims.actor_type', 'Staff', true), set_config('ims.actor_id', $1, true)", [hr]);
    await db.query(
      `INSERT INTO hr_signatures (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at)
       VALUES ($1, $2, $3, 'image/png', encode(sha256($3), 'hex'), $4, 120, 40, clock_timestamp())`,
      [id, hr, Buffer.from(image), image.length],
    );
    await db.query('COMMIT');
    return [hr, id];
  }, ownerUrl);
}

/** Options of a PNG built for the decoding tests (C8, D2). */
export interface PngOptions {
  width: number;
  height: number;
  colorType?: 0 | 2 | 3 | 4 | 6;
  bitDepth?: number;
  interlace?: number;
  /** Include a PLTE chunk (palette images need one); default: only for colour type 3. */
  palette?: boolean;
  /** The decoded scanlines (filter byte + samples); default: valid zero rows. */
  raw?: Uint8Array;
  /** Changes the compressed stream before the (correctly recomputed) chunk CRC: valid structure, bad data. */
  tamper?: (zlib: Uint8Array) => Uint8Array;
  /** Extra chunks (correct CRCs) after IHDR/PLTE and before IDAT, and after IDAT before IEND (M1/L1 tests). */
  before?: { type: string; data?: number[] }[];
  after?: { type: string; data?: number[] }[];
}

/** A PNG compressed with the runtime's real deflate (so large dimensions stay small), chunk CRCs always correct. */
export async function buildPng(o: PngOptions): Promise<Uint8Array> {
  const colorType = o.colorType ?? 6;
  const bitDepth = o.bitDepth ?? 8;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const row = 1 + Math.ceil((o.width * channels * bitDepth) / 8);
  const raw = o.raw ?? new Uint8Array(row * o.height);
  const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'));
  let zlib: Uint8Array = new Uint8Array(await new Response(stream).arrayBuffer());
  if (o.tamper) zlib = o.tamper(zlib);
  const palette = o.palette ?? colorType === 3;
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk('IHDR', [...u32(o.width), ...u32(o.height), bitDepth, colorType, 0, 0, o.interlace ?? 0]),
    ...(palette ? chunk('PLTE', [0, 0, 0, 255, 255, 255]) : []),
    ...(o.before ?? []).flatMap((c) => chunk(c.type, c.data ?? [])),
    ...chunk('IDAT', zlib),
    ...(o.after ?? []).flatMap((c) => chunk(c.type, c.data ?? [])),
    ...chunk('IEND', []),
  ]);
}
