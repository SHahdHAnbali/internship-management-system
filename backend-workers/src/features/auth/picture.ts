import type { Context } from 'hono';
import type { AppEnv, SessionUser } from '../../context';
import { statusProblem } from '../../http/problems';

/**
 * The signed-in user's own Google profile picture (owner decision 2026-12-15). Its address comes only from the verified
 * ID token (`googlePictureUrl`: one Google host, https) and lives only in the encrypted session ticket: nothing is
 * stored in the database, and the browser gets neither the address nor the token, so the site's CSP stays as it is.
 * Any failure is a plain 404 (the header then shows the initials); sign-in and the session never depend on Google here.
 */
const TIMEOUT_MS = 3_000;
const MAX_BYTES = 512 * 1024; // Google's address asks for a 96 px picture: a few KB

/**
 * Names one picture without revealing its address: another account, or a new picture, always has another address, so a
 * page never shows the previous one.
 */
export async function pictureVersion(url: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url)));
  return Array.from(digest.subarray(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** What the client is told about the signed-in user: the account, and the picture's version when there is one. */
export async function sessionAnswer(user: SessionUser, picture: string | null) {
  return picture === null ? user : { ...user, picture: await pictureVersion(picture) };
}

/** `GET /api/auth/me/picture?v=<version>`: the caller's current picture; any other version is unknown. */
export async function servePicture(c: Context<AppEnv>): Promise<Response> {
  const url = c.var.picture;
  const notFound = () => statusProblem(404, c.var.traceId, true, { 'Cache-Control': 'no-store' });
  if (url === null || c.req.query('v') !== (await pictureVersion(url))) return notFound();
  const image = await fetchImage(c.var.deps.fetchPicture, url);
  if (!image) return notFound();
  return new Response(image.bytes, {
    headers: {
      'Content-Type': image.type,
      // Never stored: after sign-out, or for another account on the same browser, the address must answer nothing.
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** The picture when Google answers in time, directly, with a real image of a sensible size; otherwise null. */
async function fetchImage(fetchPicture: (url: string, init: RequestInit) => Promise<Response>, url: string) {
  try {
    // No redirect is followed (it could lead to another host), and nothing about the user is sent.
    const response = await fetchPicture(url, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const bytes =
      response.status === 200 && Number(response.headers.get('content-length') ?? 0) <= MAX_BYTES
        ? await readLimited(response)
        : null;
    if (!bytes) {
      await response.body?.cancel();
      return null;
    }
    const type = imageType(bytes);
    return type && response.headers.get('content-type')?.toLowerCase().startsWith(type) ? { bytes, type } : null;
  } catch {
    return null; // unreachable, too slow or broken off
  }
}

/** The whole body, or null as soon as it is larger than allowed (whatever its declared length). */
async function readLimited(response: Response): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) return null; // leaving the loop cancels the rest
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** JPEG, PNG or WebP by its first bytes, never by what the response claims (SVG and HTML are never served). */
function imageType(bytes: Uint8Array): string | null {
  const at = (offset: number, ...expected: number[]) => expected.every((b, i) => bytes[offset + i] === b);
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}
