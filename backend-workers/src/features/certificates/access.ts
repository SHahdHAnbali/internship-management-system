import type { Context, Next } from 'hono';
import type { AppEnv } from '../../context';
import { normalizeVerificationCode, verificationUrl } from '../../domain/verificationCode';
import { bindJson, type RequestSchema } from '../../http/body';
import { errorProblem, json, statusProblem, validationProblem } from '../../http/problems';
import { routeId, routingPath, type Route } from '../../http/routes';
import { filesBucket } from '../training/files';

/**
 * Certificates Phase 2G (AD-75 C10–C13, C16–C17, C38, C50, C59, C63–C65): public verification, the trainee's own
 * Private ⇄ Public switch, and the PDF, read from the private R2 bucket only after the check, on every request.
 *
 * Privacy-response matrix of the public endpoints (anonymous or signed in: staff and other trainees get exactly what
 * an anonymous visitor gets; nobody overrides the trainee's choice):
 *
 * | Certificate                              | Verification (`/api/public/certificate-verification`) | PDF              |
 * |------------------------------------------|--------------------------------------------------------|------------------|
 * | Valid, Public                            | `valid`: code, URL, issue date, language               | current PDF only |
 * | Invalid, Public (no such state yet)      | `invalid`: code only                                   | 404              |
 * | Private (any state), Preparing, unknown, malformed code | `unavailable`, identical in body, status and headers | 404 (identical) |
 *
 * The answer never contains the trainee's name, university, training, grade, comment, a storage key, a hash, a record
 * id or anything else from the database. Its content is the PDF itself. Every response is `no-store`, so a Public →
 * Private change takes effect on the next request (C63); copies already taken by others are beyond IMS's control.
 * Only the certificate's current PDF is ever served (its key is read from the record, never from the request), so
 * earlier or unreferenced objects cannot be reached. Nothing here issues, logs or sends anything.
 */
export type VerificationState = 'valid' | 'invalid' | 'unavailable';

interface CertificateRow {
  id: string;
  application_id: string;
  status: string;
  visibility: string | null;
  verification_code: string | null;
  language: string | null;
  issued_at: Date | null;
  pdf_storage_key: string | null;
  pdf_sha256: string | null;
  pdf_size_bytes: number | null;
}

const COLUMNS = `c.id, c.application_id, c.status, c.visibility, c.verification_code, c.language, c.issued_at,
                 c.pdf_storage_key, c.pdf_sha256, c.pdf_size_bytes`;

/** What the public may know about a certificate (the matrix above). `Invalid` is a future state (C16). */
export function publicState(row: Pick<CertificateRow, 'status' | 'visibility'> | null): VerificationState {
  if (!row || row.visibility !== 'Public') return 'unavailable';
  if (row.status === 'Valid') return 'valid';
  if (row.status === 'Invalid') return 'invalid';
  return 'unavailable';
}

async function byCode(c: Context<AppEnv>, raw: string | undefined): Promise<CertificateRow | null> {
  const code = normalizeVerificationCode(raw);
  if (!code) return null;
  const { rows } = await c.var.db.query<CertificateRow>(
    `SELECT ${COLUMNS} FROM certificates c WHERE c.verification_code = $1`,
    [code],
  );
  return rows[0] ?? null;
}

/**
 * The trainee's own issued certificates (never another trainee's; Preparing ones have nothing to show or switch).
 * `statuses`: Valid only for the PDF (C17: no download while Invalid); Valid and Invalid for the list (Phase 2H: a
 * revoked certificate is shown as Invalid, not hidden).
 */
async function ownCertificates(
  c: Context<AppEnv>,
  certificateId?: string,
  statuses: readonly string[] = ['Valid'],
): Promise<CertificateRow[]> {
  const { rows } = await c.var.db.query<CertificateRow>(
    `SELECT ${COLUMNS} FROM certificates c JOIN training_applications a ON a.id = c.application_id
      WHERE a.trainee_id = $1 AND c.status = ANY($3::text[]) AND ($2::uuid IS NULL OR c.id = $2)
      ORDER BY c.issued_at, c.id`,
    [c.var.user!.id, certificateId ?? null, statuses],
  );
  return rows;
}

const hex = (buffer: ArrayBuffer | undefined) =>
  buffer ? [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('') : null;

/**
 * The certificate's current PDF, after the caller's authorization check. The stored object must still be exactly the
 * one the issuance recorded (size and R2's own SHA-256 checksum); otherwise nothing is served.
 */
async function servePdf(c: Context<AppEnv>, row: CertificateRow, download: boolean): Promise<Response> {
  if (!row.pdf_storage_key || !row.verification_code) return statusProblem(404, c.var.traceId, true);
  const object = await filesBucket(c).get(row.pdf_storage_key);
  if (!object) return pdfUnavailable(c);
  if (object.size !== row.pdf_size_bytes || hex(object.checksums.sha256) !== row.pdf_sha256) {
    await object.body.cancel();
    return pdfUnavailable(c);
  }
  return new Response(object.body, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(object.size),
      // A fixed ASCII name: the code is already in the URL; no name or other content of the certificate.
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="certificate-${row.verification_code}.pdf"`,
      // Never stored by a browser, proxy or CDN: visibility is checked again on every request (C63).
      ...CERTIFICATE_NO_STORE,
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

/**
 * Phase 2G security review: every response of the certificate endpoints, success or denial (401, 403, 404, 405, 503,
 * validation errors and unexpected errors included), is never stored by a browser, a shared proxy or Cloudflare's CDN,
 * whatever any other layer set: visibility is decided again on every request (C63), and an "unavailable" answer must
 * not be served from a cache either. `CDN-Cache-Control` / `Cloudflare-CDN-Cache-Control` (RFC 9213) address the CDN
 * explicitly. A Cloudflare Cache Rule set to ignore origin headers could still override them: none exists for the
 * Worker today (no route, no zone; it is reached only through the Pages Function), to be verified at deployment.
 */
export const CERTIFICATE_NO_STORE: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store, max-age=0',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
  Pragma: 'no-cache',
  Expires: '0',
};
const CERTIFICATE_PATHS = ['/api/public/certificate-verification', '/api/trainee/certificates', '/api/hr/certificates'];

export function isCertificatePath(pathname: string): boolean {
  const path = routingPath(pathname);
  return CERTIFICATE_PATHS.some((p) => path === p || path.startsWith(`${p}/`));
}

/** Registered as the outermost middleware (app.ts), so it has the last word on these paths. */
export async function certificateNoStore(c: Context<AppEnv>, next: Next) {
  await next();
  if (!isCertificatePath(new URL(c.req.url).pathname)) return;
  for (const [name, value] of Object.entries(CERTIFICATE_NO_STORE)) c.res.headers.set(name, value);
}

/**
 * The LinkedIn preview image of a certificate's current PDF (owner decision 2026-12-12): the latest recorded image bound
 * to exactly that PDF (a corrected or reactivated PDF never shows an older image). Metadata only, never returned.
 */
async function currentPreview(
  c: Context<AppEnv>,
  row: CertificateRow,
): Promise<{ storage_key: string; image_sha256: string; image_size_bytes: number } | null> {
  if (!row.pdf_sha256) return null;
  const { rows } = await c.var.db.query<{ storage_key: string; image_sha256: string; image_size_bytes: number }>(
    `SELECT storage_key, image_sha256, image_size_bytes FROM certificate_preview_images
      WHERE certificate_id = $1 AND pdf_sha256 = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [row.id, row.pdf_sha256],
  );
  return rows[0] ?? null;
}

/**
 * The preview image of a Public, Valid certificate, after the caller's check: only the recorded object, only if R2 still
 * holds exactly those bytes (size and SHA-256). Anything else is the same neutral 404 as an unknown code.
 */
async function servePreview(c: Context<AppEnv>, row: CertificateRow): Promise<Response> {
  const preview = await currentPreview(c, row);
  if (!preview) return statusProblem(404, c.var.traceId, true);
  const object = await filesBucket(c).get(preview.storage_key);
  if (!object) return statusProblem(404, c.var.traceId, true);
  if (object.size !== preview.image_size_bytes || hex(object.checksums.sha256) !== preview.image_sha256) {
    await object.body.cancel();
    return statusProblem(404, c.var.traceId, true);
  }
  return new Response(object.body, {
    headers: {
      'Content-Type': 'image/png',
      'Content-Length': String(object.size),
      // Never stored: visibility and validity are checked again on every request (C63).
      ...CERTIFICATE_NO_STORE,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

const pdfUnavailable = (c: Context<AppEnv>) =>
  errorProblem(503, 'certificate.pdf_unavailable', 'The certificate PDF is not available right now.', c.var.traceId);

const visibilityRequest: RequestSchema = {
  typeName: 'Ims.Api.Certificates.CertificateVisibilityRequest',
  properties: [{ name: 'Visibility', kind: 'string', required: true, maxLength: 16 }],
  rejectUnmapped: true,
};

export const certificateAccessRoutes: Route[] = [
  {
    // Public verification (C12, C13, C59): anyone, no sign-in; the code never expires.
    method: 'GET',
    path: '/api/public/certificate-verification',
    policy: 'anonymous',
    async handle(c) {
      const row = await byCode(c, c.req.query('code'));
      const state = publicState(row);
      if (state === 'valid') {
        return json({
          state,
          code: row!.verification_code,
          url: verificationUrl(row!.verification_code!),
          issuedAt: row!.issued_at!.toISOString(),
          language: row!.language,
          // Whether its LinkedIn preview image exists (the link preview uses it, or the generic image): a flag only.
          preview: (await currentPreview(c, row!)) !== null,
        });
      }
      if (state === 'invalid') return json({ state, code: row!.verification_code });
      return json({ state: 'unavailable' });
    },
  },
  {
    // The current PDF of a Public, Valid certificate (C38); nothing else, for anyone.
    method: 'GET',
    path: '/api/public/certificate-verification/pdf',
    policy: 'anonymous',
    async handle(c) {
      const row = await byCode(c, c.req.query('code'));
      if (publicState(row) !== 'valid') return statusProblem(404, c.var.traceId, true);
      return servePdf(c, row!, c.req.query('download') === '1');
    },
  },
  {
    // The LinkedIn preview image of a Public, Valid certificate's current PDF (owner decision 2026-12-12): the complete
    // certificate, so its personal content is exactly the public PDF's. Nothing for anyone otherwise (same 404).
    method: 'GET',
    path: '/api/public/certificate-verification/image',
    policy: 'anonymous',
    async handle(c) {
      const row = await byCode(c, c.req.query('code'));
      if (publicState(row) !== 'valid') return statusProblem(404, c.var.traceId, true);
      return servePreview(c, row!);
    },
  },
  {
    // The signed-in trainee's own issued certificates (C21): ids, code, visibility and issue date only.
    method: 'GET',
    path: '/api/trainee/certificates',
    policy: 'Trainee',
    async handle(c) {
      const rows = await ownCertificates(c, undefined, ['Valid', 'Invalid']);
      return json(
        rows.map((r) => ({
          id: r.id,
          applicationId: r.application_id,
          code: r.verification_code,
          url: verificationUrl(r.verification_code!),
          status: r.status,
          visibility: r.visibility,
          issuedAt: r.issued_at!.toISOString(),
          language: r.language,
        })),
      );
    },
  },
  {
    // The trainee's own Private ⇄ Public switch (C10, C63), reversible; never issues or changes anything else.
    method: 'PUT',
    path: '/api/trainee/certificates/:id/visibility',
    policy: 'Trainee',
    async handle(c) {
      const body = await bindJson<{ visibility: string }>(c.req.raw, visibilityRequest, c.var.traceId);
      if (!body.ok) return body.response;
      const visibility = body.value.visibility;
      if (visibility !== 'Private' && visibility !== 'Public') {
        return validationProblem({ Visibility: ['The visibility must be Private or Public.'] }, c.var.traceId);
      }
      const outcome = await c.var.db.transaction(c.var.actor, async (tx) => {
        const { rows } = await tx.query<{ outcome: string }>(
          'SELECT ims_set_certificate_visibility($1, $2, $3, $4) AS outcome',
          [routeId(c), c.var.user!.id, visibility, c.var.deps.now()],
        );
        return rows[0]!.outcome;
      });
      // Someone else's, unknown or not issued: the same answer (no existence or content is revealed).
      if (outcome === 'not_found') return statusProblem(404, c.var.traceId, true);
      return json({ id: routeId(c), visibility });
    },
  },
  {
    // The trainee's own certificate PDF, Private or Public (C11, C38).
    method: 'GET',
    path: '/api/trainee/certificates/:id/pdf',
    policy: 'Trainee',
    async handle(c) {
      const [row] = await ownCertificates(c, routeId(c));
      if (!row) return statusProblem(404, c.var.traceId, true);
      return servePdf(c, row, c.req.query('download') === '1');
    },
  },
];
