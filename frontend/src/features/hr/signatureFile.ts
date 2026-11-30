/**
 * C8 / D2 (owner, 2026-11-30): the HR user may pick a PNG, JPEG or WebP file; the server accepts **PNG only**. A PNG is
 * uploaded as it is (decoded by the browser only to check it; the server decodes and validates it again). A JPEG or WebP is decoded by the browser itself
 * (`createImageBitmap`, with the file's EXIF orientation applied) and drawn 1:1 on a canvas of the same size (no
 * scaling, cropping or stretching; transparency kept), then exported as PNG. The limits are checked from the file's
 * header **before** decoding or allocating a canvas, then again on the decoded image and on the PNG produced:
 * 16–4096 pixels on each side, at most 2,000,000 pixels, a PNG of at most 512 KB. Nothing is fetched from the network,
 * stored locally or rendered as markup; the bitmap and the canvas are released in every case. The server never trusts
 * this conversion and validates the PNG bytes on its own.
 */
export const SIGNATURE_LIMITS = {
  maxBytes: 512 * 1024,
  minSide: 16,
  maxSide: 4096,
  maxPixels: 2_000_000,
} as const;

export type SignatureFileProblem =
  | 'unsupportedType'
  | 'invalidImage'
  | 'decodeUnsupported'
  | 'dimensions'
  | 'tooManyPixels'
  | 'tooLarge';

export class SignatureFileError extends Error {
  readonly problem: SignatureFileProblem;

  constructor(problem: SignatureFileProblem) {
    super(problem);
    this.problem = problem;
  }
}

/** A canvas the converted image is drawn on (OffscreenCanvas or a detached <canvas>). */
export interface PngCanvas {
  draw(image: ImageBitmap): boolean;
  toPng(): Promise<Blob | null>;
  release(): void;
}

/** The browser features the conversion uses (injected in tests). */
export interface BrowserImageApis {
  decode?: (file: Blob) => Promise<ImageBitmap>;
  canvas: (width: number, height: number) => PngCanvas | null;
}

export function browserImageApis(): BrowserImageApis {
  return {
    decode:
      typeof createImageBitmap === 'function'
        ? (file) =>
            createImageBitmap(file, { imageOrientation: 'from-image', premultiplyAlpha: 'none' })
        : undefined,
    canvas: (width, height) => {
      if (typeof OffscreenCanvas === 'function') {
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');
        if (!context) return null;
        return {
          draw: (image) => (context.drawImage(image, 0, 0), true),
          toPng: () => canvas.convertToBlob({ type: 'image/png' }).catch(() => null),
          release: () => {
            canvas.width = 0;
            canvas.height = 0;
          },
        };
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return null;
      return {
        draw: (image) => (context.drawImage(image, 0, 0), true),
        toPng: () => new Promise((resolve) => canvas.toBlob(resolve, 'image/png')),
        release: () => {
          canvas.width = 0;
          canvas.height = 0;
        },
      };
    },
  };
}

type Kind = 'png' | 'jpeg' | 'webp';
interface Size {
  width: number;
  height: number;
}

async function bytesOf(blob: Blob, end = blob.size): Promise<Uint8Array> {
  const part = blob.slice(0, end);
  if (typeof part.arrayBuffer === 'function') return new Uint8Array(await part.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(part);
  });
}

const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, at: number, n: number) =>
  String.fromCharCode(...b.subarray(at, at + n));
const u32be = (b: Uint8Array, at: number) =>
  ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (b: Uint8Array, start: number, end: number) => {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ b[i]!) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/**
 * The PNG's chunk structure, as the server checks it: IHDR first, an IDAT, every chunk CRC, IEND last and nothing after
 * it. Browsers' decoders differ here (Firefox decodes a truncated PNG or one with a bad CRC), so the page checks it
 * itself, and such a file is never sent.
 */
function pngStructureValid(b: Uint8Array): boolean {
  let at = 8;
  let idat = false;
  while (at + 12 <= b.length) {
    const end = at + 12 + u32be(b, at);
    if (end > b.length || u32be(b, end - 4) !== crc32(b, at + 4, end - 4)) return false;
    const type = ascii(b, at + 4, 4);
    if (at === 8 && type !== 'IHDR') return false;
    if (type === 'IDAT') idat = true;
    if (type === 'IEND') return idat && end === b.length;
    at = end;
  }
  return false;
}

/** The format from the file's own bytes (the name and the picker's `accept` are not trusted). */
function kindOf(b: Uint8Array): Kind | null {
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (starts(b, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'webp';
  return null;
}

/** The dimensions from the header, without decoding (null when the header cannot be read). */
function headerSize(kind: Kind, b: Uint8Array): Size | null {
  if (kind === 'png') {
    return b.length >= 24 && ascii(b, 12, 4) === 'IHDR'
      ? { width: u32be(b, 16), height: u32be(b, 20) }
      : null;
  }
  if (kind === 'webp') {
    const chunk = ascii(b, 12, 4);
    if (chunk === 'VP8 ' && b.length >= 30)
      return {
        width: (b[26]! | (b[27]! << 8)) & 0x3fff,
        height: (b[28]! | (b[29]! << 8)) & 0x3fff,
      };
    if (chunk === 'VP8L' && b.length >= 25) {
      const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X' && b.length >= 30)
      return {
        width: (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1,
        height: (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1,
      };
    return null;
  }
  // JPEG: the first frame header (SOFn) among the marker segments, within the bytes read (bounded walk).
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    const length = (b[at + 2]! << 8) | b[at + 3]!;
    if (length < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: (b[at + 5]! << 8) | b[at + 6]!, width: (b[at + 7]! << 8) | b[at + 8]! };
    }
    if (marker === 0xda) return null;
    at += 2 + length;
  }
  return null;
}

/** The approved limits (orientation does not matter: they are the same for both sides). */
function checkSize({ width, height }: Size): void {
  const { minSide, maxSide, maxPixels } = SIGNATURE_LIMITS;
  if (width < minSide || height < minSide || width > maxSide || height > maxSide) {
    throw new SignatureFileError('dimensions');
  }
  if (width * height > maxPixels) throw new SignatureFileError('tooManyPixels');
}

/**
 * The PNG to upload for a picked file, or a `SignatureFileError` (nothing is uploaded then). A PNG is returned as it is;
 * a JPEG or WebP is converted. `apis` defaults to the browser's own features.
 */
export async function prepareSignaturePng(
  file: Blob,
  apis: BrowserImageApis = browserImageApis(),
): Promise<Blob> {
  const head = await bytesOf(file, 256 * 1024);
  const kind = kindOf(head);
  if (!kind) throw new SignatureFileError('unsupportedType');
  const declared = headerSize(kind, head);
  if (!declared) throw new SignatureFileError('invalidImage');
  checkSize(declared); // before any decoding or canvas

  if (kind === 'png') {
    if (file.size > SIGNATURE_LIMITS.maxBytes) throw new SignatureFileError('tooLarge');
    if (!pngStructureValid(await bytesOf(file))) throw new SignatureFileError('invalidImage');
    // A PNG the browser cannot decode (damaged or truncated data) is not sent. It is only decoded to check it: the
    // original bytes are uploaded. Without a decoder, the server's own validation decides.
    if (apis.decode) {
      let check: ImageBitmap;
      try {
        check = await apis.decode(file);
      } catch {
        throw new SignatureFileError('invalidImage');
      }
      const matches = check.width === declared.width && check.height === declared.height;
      check.close();
      if (!matches) throw new SignatureFileError('invalidImage');
    }
    return file.type === 'image/png' ? file : new Blob([file], { type: 'image/png' });
  }

  if (!apis.decode) throw new SignatureFileError('decodeUnsupported');
  let bitmap: ImageBitmap;
  try {
    bitmap = await apis.decode(file);
  } catch {
    throw new SignatureFileError('invalidImage'); // corrupt, truncated or not decodable by this browser
  }
  let canvas: PngCanvas | null = null;
  try {
    const decoded = { width: bitmap.width, height: bitmap.height }; // after the EXIF orientation
    checkSize(decoded);
    canvas = apis.canvas(decoded.width, decoded.height);
    if (!canvas || !canvas.draw(bitmap)) throw new SignatureFileError('decodeUnsupported');
    const png = await canvas.toPng();
    if (!png || png.size === 0 || png.type !== 'image/png')
      throw new SignatureFileError('decodeUnsupported');
    if (png.size > SIGNATURE_LIMITS.maxBytes) throw new SignatureFileError('tooLarge');
    const out = await bytesOf(png, 32);
    const size = kindOf(out) === 'png' ? headerSize('png', out) : null;
    if (!size || size.width !== decoded.width || size.height !== decoded.height) {
      throw new SignatureFileError('decodeUnsupported');
    }
    return png;
  } finally {
    bitmap.close();
    canvas?.release();
  }
}
