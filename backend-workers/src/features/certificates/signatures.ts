import type { Context } from 'hono';
import type { AppEnv } from '../../context';
import { DomainError, NotFoundError } from '../../domain/errors';
import { checkSignatureImage, SIGNATURE_MAX_BYTES } from '../../domain/signatureImage';
import { uuidV7 } from '../../domain/uuid';
import { json, statusProblem } from '../../http/problems';
import type { Route } from '../../http/routes';
import { sha256Hex } from './pdf/storage';

/**
 * AD-75 C8 (owner approval 2026-11-30): an HR user's own signature, from their own account. The signed-in HR user only
 * (policy `HR`; the id is the session's, never a request value): no route takes another user's id, the Admin, mentors
 * and trainees are refused by the policy, and the database refuses an insert for anyone but the acting HR user.
 *
 * - `GET /api/hr/signature`: whether a signature is uploaded (type, size, dimensions, upload time); no id, hash or key.
 * - `GET /api/hr/signature/image`: the HR user's own current image (private, no-store, sandboxed); never another's.
 * - `PUT /api/hr/signature`: a new immutable version (a raw **PNG** body only, D2; at most 512 KB, fully decoded and
 *   validated from its bytes before anything is stored). The earlier versions stay, unchanged: certificates already
 *   issued keep theirs (historical signatory), and only future issuances use the new one. There is no delete.
 *
 * The image lives in the private database (as the template images): no public URL, no R2 object to guess; the audit
 * log records its size and hash only. Nothing here reads or exposes a certificate.
 */
interface StatusRow {
  content_type: string;
  size_bytes: number;
  width: number;
  height: number;
  uploaded_at: Date;
}

async function status(c: Context<AppEnv>) {
  const { rows } = await c.var.db.query<StatusRow>(
    `SELECT content_type, size_bytes, width, height, uploaded_at FROM hr_signatures
      WHERE employee_id = $1 ORDER BY uploaded_at DESC, id DESC LIMIT 1`,
    [c.var.user!.id],
  );
  const r = rows[0];
  return r
    ? {
        uploaded: true,
        contentType: r.content_type,
        sizeBytes: r.size_bytes,
        width: r.width,
        height: r.height,
        uploadedAt: r.uploaded_at,
      }
    : { uploaded: false };
}

/** Reads at most `limit` bytes of the body; more is refused without reading further. */
async function readLimited(request: Request, limit: number): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new DomainError('signature.too_large', 'The signature image must be at most 512 KB.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export const hrSignatureRoutes: Route[] = [
  {
    method: 'GET',
    path: '/api/hr/signature',
    policy: 'HR',
    handle: async (c) => json(await status(c)),
  },
  {
    method: 'GET',
    path: '/api/hr/signature/image',
    policy: 'HR',
    async handle(c) {
      // D1: the bytes only through ims_hr_signature_own_image (the session's own Staff actor, HR role now).
      const { rows } = await c.var.db.transaction(c.var.actor, (tx) =>
        tx.query<{ image: Uint8Array; content_type: string }>(
          'SELECT image, content_type FROM ims_hr_signature_own_image()',
        ),
      );
      const row = rows[0];
      if (!row) throw new NotFoundError('No signature was uploaded.');
      return new Response(new Uint8Array(row.image), {
        headers: {
          'Content-Type': row.content_type,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox",
        },
      });
    },
  },
  {
    method: 'PUT',
    path: '/api/hr/signature',
    policy: 'HR',
    rateLimited: true,
    async handle(c) {
      const declared = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      // D2: a new version is a PNG only (the HR page converts JPEG and WebP to PNG in the browser first).
      if (declared !== 'image/png') return statusProblem(415, c.var.traceId, true);
      if (Number(c.req.header('content-length') ?? '0') > SIGNATURE_MAX_BYTES) {
        throw new DomainError('signature.too_large', 'The signature image must be at most 512 KB.');
      }
      const bytes = await readLimited(c.req.raw, SIGNATURE_MAX_BYTES);
      const facts = await checkSignatureImage(bytes, declared); // decoded before anything is stored
      const now = c.var.deps.now();
      const sha256 = await sha256Hex(bytes);
      await c.var.db.transaction(c.var.actor, (tx) =>
        tx.query(
          `INSERT INTO hr_signatures (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            uuidV7(now),
            c.var.user!.id,
            Buffer.from(bytes),
            facts.contentType,
            sha256,
            bytes.length,
            facts.width,
            facts.height,
            now,
          ],
        ),
      );
      return json(await status(c));
    },
  },
];
