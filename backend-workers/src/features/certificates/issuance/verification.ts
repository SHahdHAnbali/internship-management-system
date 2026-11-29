import qrcode from 'qrcode-generator';

/**
 * Certificates Phase 2F: the certificate's verification code and its QR code (AD-8, AD-75 C13; owner decision C79). The
 * public page itself (`/c/:code`) is a later phase; nothing here serves, publishes or logs anything.
 *
 * - **The code (C79): 128 bits from the platform's CSPRNG** (`crypto.getRandomValues`, Web Crypto; no dependency), and
 *   nothing else: never derived from an id, a trainee, a date, a time or a counter. It is written as 26 characters of
 *   Crockford's Base32 (digits and upper-case letters without I, L, O, U): 26 × 5 = 130 bits hold the 128 random bits
 *   exactly (the first character is therefore 0–7), so the encoding is one to one, safe in a URL path and in a QR code,
 *   and has no ambiguous letters. Assigned once per certificate, before its first PDF is rendered (its QR code is
 *   printed on it); the database guard refuses any later change, so corrections and reactivation keep it (C13), and a
 *   unique index keeps it unique.
 * - The QR code encodes exactly the approved public URL `https://progineer-ims.pages.dev/c/:code` (60 bytes: version 4,
 *   error correction M, 33 modules, the same size as before C79).
 */
export const VERIFICATION_URL_BASE = 'https://progineer-ims.pages.dev/c/';
/** Random bytes per code (128 bits, C79). */
export const VERIFICATION_CODE_RANDOM_BYTES = 16;
export const VERIFICATION_CODE_LENGTH = 26;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The canonical form: 26 Crockford Base32 characters encoding a 128-bit number. */
export const VERIFICATION_CODE_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/** `random`: the CSPRNG, replaceable in tests only. */
export function newVerificationCode(
  random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b),
): string {
  const bytes = random(new Uint8Array(VERIFICATION_CODE_RANDOM_BYTES));
  if (bytes.length !== VERIFICATION_CODE_RANDOM_BYTES) throw new Error('verification code: 16 random bytes required');
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  const chars = new Array<string>(VERIFICATION_CODE_LENGTH);
  for (let i = VERIFICATION_CODE_LENGTH - 1; i >= 0; i--) {
    chars[i] = ALPHABET[Number(value & 31n)]!;
    value >>= 5n;
  }
  return chars.join('');
}

export function isVerificationCode(value: unknown): value is string {
  return typeof value === 'string' && VERIFICATION_CODE_PATTERN.test(value);
}

export function verificationUrl(code: string): string {
  if (!isVerificationCode(code)) throw new Error('invalid verification code');
  return `${VERIFICATION_URL_BASE}${code}`;
}

/** The QR code of the certificate's verification URL, as its module matrix (`modules[y][x]`, dark = true). */
export function verificationModules(code: string): boolean[][] {
  const qr = qrcode(0, 'M');
  qr.addData(verificationUrl(code), 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  return Array.from({ length: n }, (_, y) => Array.from({ length: n }, (_, x) => qr.isDark(y, x)));
}
