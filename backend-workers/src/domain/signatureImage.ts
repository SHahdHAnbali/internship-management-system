import { DomainError } from './errors';

/**
 * Validation of a **new** HR signature upload (AD-75 C8, owner decision D2, 2026-11-30): **PNG only**. The HR page
 * may let the user pick a PNG, JPEG or WebP file, but it decodes JPEG and WebP in the browser and uploads a PNG; this
 * server check never trusts that conversion and validates the PNG on its own, from the **bytes**: the declared type must
 * be `image/png` and match the file signature; every chunk is walked with its CRC (a truncated, corrupted or padded
 * file, or one with data after IEND, is refused); at most 512 KB, 16 to 4096 pixels on each side, at most 2,000,000
 * pixels; and the image data are **fully decoded**: inflated (zlib, Adler-32 checked) by the runtime's own
 * DecompressionStream, the output bounded by the dimensions, exactly the expected scanlines with valid filter bytes.
 * Supported PNGs: not interlaced, 8 bits per sample (grey, RGB, grey + alpha, RGBA) or a palette (1, 2, 4 or 8 bits
 * with its PLTE); static only: an APNG chunk or an unknown critical chunk is refused (Phase 5.1.1, M1/L1). The bytes
 * are stored unchanged (never re-encoded on the server).
 *
 * This is for new uploads only. A historical version stored earlier as JPEG or WebP (the database still accepts those
 * types for existing rows) is never re-validated here: the certificate pipeline reads it as stored, by its id and hash.
 */
export const SIGNATURE_MAX_BYTES = 512 * 1024;
export const SIGNATURE_MIN_DIMENSION = 16;
export const SIGNATURE_MAX_DIMENSION = 4096;
export const SIGNATURE_TYPES = ['image/png'] as const;
/** Bounds the decoded size of a PNG (at most 4 bytes per pixel): a decompression bomb is refused before inflating. */
export const SIGNATURE_MAX_PIXELS = 2_000_000;
export type SignatureType = (typeof SIGNATURE_TYPES)[number];

export interface SignatureImageFacts {
  contentType: SignatureType;
  width: number;
  height: number;
}

const invalid = () => new DomainError('signature.invalid_image', 'The file is not a valid PNG image.');

export async function checkSignatureImage(bytes: Uint8Array, declared: string): Promise<SignatureImageFacts> {
  if (bytes.length > SIGNATURE_MAX_BYTES) {
    throw new DomainError('signature.too_large', 'The signature image must be at most 512 KB.');
  }
  if (declared !== 'image/png') throw invalid();
  const parsed = png(bytes);
  if (parsed === UNSUPPORTED) {
    throw new DomainError('signature.unsupported_image', 'This kind of PNG image is not supported.');
  }
  if (!parsed) throw invalid();
  const { width, height } = parsed;
  if (
    width < SIGNATURE_MIN_DIMENSION ||
    height < SIGNATURE_MIN_DIMENSION ||
    width > SIGNATURE_MAX_DIMENSION ||
    height > SIGNATURE_MAX_DIMENSION
  ) {
    throw new DomainError(
      'signature.invalid_dimensions',
      `The signature image must be between ${SIGNATURE_MIN_DIMENSION} and ${SIGNATURE_MAX_DIMENSION} pixels on each side.`,
    );
  }
  if (width * height > SIGNATURE_MAX_PIXELS) {
    throw new DomainError(
      'signature.too_many_pixels',
      `The signature image must have at most ${SIGNATURE_MAX_PIXELS.toLocaleString('en')} pixels.`,
    );
  }
  const rowBytes = pngRowBytes(parsed);
  if (rowBytes === null) {
    throw new DomainError('signature.unsupported_image', 'This kind of PNG image is not supported.');
  }
  if (!(await inflatesExactly(parsed.data, height * rowBytes, rowBytes))) throw invalid();
  return { contentType: 'image/png', width, height };
}

const u32be = (b: Uint8Array, at: number) =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(b: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ b[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

interface PngInfo {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlace: number;
  compression: number;
  filter: number;
  palette: boolean;
  /** The concatenated IDAT data (the zlib stream). */
  data: Uint8Array;
}

/** The critical chunks of a static PNG; any other critical chunk is one a decoder must refuse (Chrome does). */
const KNOWN_CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);
/** APNG (animation) chunks: an animated signature could print another frame than the one validated (L1). */
const ANIMATION = new Set(['acTL', 'fcTL', 'fdAT']);
const UNSUPPORTED = 'unsupported' as const;

/**
 * PNG: the signature, IHDR first and once, every chunk within bounds with a correct CRC and a type of four letters, at
 * most one PLTE, before the image data and never in a grey image, the IDAT chunks consecutive, IEND last with nothing
 * after it. A static PNG only (Phase 5.1.1, M1 and L1): an unknown critical chunk (its first letter is upper case; a
 * browser refuses to decode the image, so the certificate would print no signature) or an APNG chunk is unsupported.
 * Unknown ancillary chunks (text, gamma, …) are still accepted: decoders ignore them.
 */
function png(b: Uint8Array): PngInfo | typeof UNSUPPORTED | null {
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 8 + 25 + 12 || !magic.every((v, i) => b[i] === v)) return null;
  let at = 8;
  let info: Omit<PngInfo, 'data'> | null = null;
  const parts: Uint8Array[] = [];
  let idatEnded = false;
  for (let index = 0; at + 12 <= b.length; index++) {
    const length = u32be(b, at);
    const type = ascii(b, at + 4, 4);
    const end = at + 12 + length;
    if (length > 0x7fffffff || end > b.length) return null;
    if (u32be(b, end - 4) !== crc32(b, at + 4, end - 4)) return null;
    if (!/^[A-Za-z]{4}$/.test(type)) return null;
    if (index > 0 && type === 'IHDR') return null; // IHDR once, first
    if (ANIMATION.has(type)) return UNSUPPORTED;
    if (type[0]! <= 'Z' && !KNOWN_CRITICAL.has(type)) return UNSUPPORTED; // an unknown critical chunk
    if (index === 0) {
      if (type !== 'IHDR' || length !== 13) return null;
      info = {
        width: u32be(b, at + 8),
        height: u32be(b, at + 12),
        bitDepth: b[at + 16]!,
        colorType: b[at + 17]!,
        compression: b[at + 18]!,
        filter: b[at + 19]!,
        interlace: b[at + 20]!,
        palette: false,
      };
    } else if (type === 'PLTE') {
      // Once, before the image data, and never in a grey image (colour types 0 and 4 have no palette).
      if (parts.length > 0 || info!.palette || info!.colorType === 0 || info!.colorType === 4) return null;
      info!.palette = true;
    } else if (type === 'IDAT') {
      if (idatEnded) return null; // the image data must be one consecutive run
      parts.push(b.subarray(at + 8, end - 4));
    } else if (parts.length > 0) {
      idatEnded = true;
    }
    if (type === 'IEND') {
      if (length !== 0 || end !== b.length || parts.length === 0 || !info) return null;
      const total = parts.reduce((n, p) => n + p.length, 0);
      const data = new Uint8Array(total);
      let offset = 0;
      for (const p of parts) {
        data.set(p, offset);
        offset += p.length;
      }
      return { ...info, data };
    }
    at = end;
  }
  return null;
}

/** The bytes of one scanline (filter byte included) of a supported PNG; null for an unsupported variant. */
function pngRowBytes(p: PngInfo): number | null {
  if (p.compression !== 0 || p.filter !== 0 || p.interlace !== 0) return null;
  const channels: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };
  let bits: number;
  if (p.colorType === 3) {
    if (![1, 2, 4, 8].includes(p.bitDepth) || !p.palette) return null;
    bits = p.bitDepth;
  } else if (p.colorType in channels) {
    if (p.bitDepth !== 8) return null;
    bits = 8 * channels[p.colorType]!;
  } else {
    return null;
  }
  return 1 + Math.ceil((p.width * bits) / 8);
}

/**
 * Inflates the zlib stream with the runtime's DecompressionStream (no dependency; the checksum is verified) and
 * requires exactly `expected` bytes with a valid filter type (0–4) at the start of every scanline. Stops as soon as the
 * output would exceed `expected`: the decoded size is bounded by the dimensions, never by the data.
 */
async function inflatesExactly(data: Uint8Array, expected: number, rowBytes: number): Promise<boolean> {
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const written = writer
    .write(data)
    .then(() => writer.close())
    .catch(() => undefined);
  const reader = stream.readable.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > expected) {
        await reader.cancel().catch(() => undefined);
        return false;
      }
      for (let row = Math.ceil(total / rowBytes) * rowBytes; row < total + value.length; row += rowBytes) {
        if (value[row - total]! > 4) {
          await reader.cancel().catch(() => undefined);
          return false;
        }
      }
      total += value.length;
    }
  } catch {
    return false;
  }
  await written;
  return total === expected;
}
