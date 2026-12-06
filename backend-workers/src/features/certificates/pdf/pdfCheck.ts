import { CertificatePdfError } from './errors';
import { imageSize } from './imageSize';
import { drawnImages, parsePdf, pdfStructure, type DrawnImage, type ParsedPdf } from './pdfImages';
import { decodePng } from './pngPixels';
import type { CertificateImage } from './snapshot';
import { sha256Hex } from './storage';

/**
 * Certificates Phase 2D: structural checks of a generated PDF before it is stored: a PDF file, within the size bounds,
 * exactly one page, A4 in the certificate's orientation, and fonts embedded. (Chrome's PDFs keep their page, font and
 * image dictionaries uncompressed; a PDF in which they cannot be found is refused rather than trusted.)
 *
 * Phase 5.1.1 (M1) and 5.1.1-B: and **the HR signature version itself, drawn visibly** (C8: always printed), by
 * identity rather than by size. Chrome writes every image it paints as an image XObject at its intrinsic size and draws
 * it with `Do` in the page's content stream; a PNG's pixels are written losslessly (RGB or grey, 8 bits) with an SMask
 * holding its alpha, a JPEG's bytes are passed through unchanged (both measured with Chrome 158). The check
 * (pdfImages.ts reads the drawings):
 * - among the images **drawn** (an image only present in the file does not count), those of the signature's size;
 * - drawn **visibly**: inside the page (±1 pt), at least 1 pt wide and high, with a fill opacity above 0;
 * - **the same image**, pixel for pixel (Phase 5.1.2-Fix, F1; samePicture below): a PNG's alpha exactly, and every
 *   visible pixel's colour within the rounding of premultiplied alpha only (Chrome applies no colour management to it);
 *   a JPEG's exact bytes (SHA-256);
 * - a signature with no visible pixel at all (alpha 0 everywhere) is refused: C8 requires it visible.
 * A historical WebP version (none can exist in production: the database has accepted PNG only since the table was
 * created) is not decoded here: for it only the drawn, visible image of its size is checked. This is evidence of the
 * signature version being drawn, not a rendering of the printed page: what is painted over it (another element) is not
 * seen here; the page itself prints only once the signature has decoded and is laid out (ready.ts).
 */
export const PDF_MIN_BYTES = 1024;
export const PDF_MAX_BYTES = 20 * 1024 * 1024;
/** A4 in PDF points (1/72 in): 595.28 × 841.89; Chrome rounds slightly. */
const A4 = { short: 595.28, long: 841.89 };
const TOLERANCE = 2;

export interface PdfFacts {
  pages: number;
  width: number;
  height: number;
  /** Embedded font names (subset prefix removed), e.g. `NotoSerif-Bold`. */
  fonts: string[];
}

/** What the page draws that the PDF must show: the HR signature version bound to the certificate (its exact bytes). */
export interface RequiredImages {
  signature: CertificateImage;
}

export async function checkPdf(
  bytes: Uint8Array,
  orientation: 'landscape' | 'portrait',
  images: RequiredImages,
): Promise<PdfFacts> {
  const fail = (detail: string) => new CertificatePdfError('pdf.invalid', detail);
  if (bytes.length < PDF_MIN_BYTES) throw fail('too small');
  if (bytes.length > PDF_MAX_BYTES) throw fail('too large');
  const text = new TextDecoder('latin1').decode(bytes);
  if (!text.startsWith('%PDF-')) throw fail('not a PDF');
  if (!text.slice(-1024).includes('%%EOF')) throw fail('truncated');

  // Phase 5.1.2-Fix (F2): the structure from the objects of the cross-reference table, never from text in a stream.
  let parsed: ParsedPdf;
  try {
    parsed = parsePdf(bytes);
  } catch {
    throw fail('unreadable structure');
  }
  const structure = pdfStructure(parsed);
  const pages = structure.pages;
  if (pages !== 1) throw fail(`${pages} pages`);
  const box = structure.mediaBox;
  if (!box) throw fail('no page size');
  const width = box.x1 - box.x0;
  const height = box.y1 - box.y0;
  const [w, h] = orientation === 'landscape' ? [A4.long, A4.short] : [A4.short, A4.long];
  if (Math.abs(width - w) > TOLERANCE || Math.abs(height - h) > TOLERANCE) throw fail('not A4 in the orientation');

  if (!structure.embeddedFont) throw fail('no embedded font');
  const fonts = structure.fonts;

  await checkSignature(parsed, images.signature, fail);
  return { pages, width, height, fonts };
}

async function checkSignature(
  parsed: ParsedPdf,
  signature: CertificateImage,
  fail: (detail: string) => CertificatePdfError,
): Promise<void> {
  const size = imageSize(signature);
  if (!size) throw fail('HR signature unreadable');
  let read: Awaited<ReturnType<typeof drawnImages>>;
  try {
    read = await drawnImages(parsed);
  } catch {
    throw fail('drawings unreadable');
  }
  const { page, drawn } = read;
  const sized = drawn.filter(
    (d) =>
      (d.width === size.width && d.height === size.height) ||
      (signature.contentType === 'image/jpeg' && d.width === size.height && d.height === size.width),
  );
  if (sized.length === 0) throw fail('no HR signature image');
  const visible = sized.filter(
    (d) =>
      d.opacity > 0 &&
      d.box.x1 - d.box.x0 >= 1 &&
      d.box.y1 - d.box.y0 >= 1 &&
      d.box.x0 >= page.x0 - 1 &&
      d.box.y0 >= page.y0 - 1 &&
      d.box.x1 <= page.x1 + 1 &&
      d.box.y1 <= page.y1 + 1,
  );
  if (visible.length === 0) throw fail('HR signature not visible');

  if (signature.contentType === 'image/png') {
    let expected: Uint8Array;
    try {
      expected = (await decodePng(signature.bytes)).rgba;
    } catch {
      throw fail('HR signature unreadable');
    }
    let anyVisible = false;
    for (let a = 3; a < expected.length; a += 4) {
      if (expected[a]! > 0) {
        anyVisible = true;
        break;
      }
    }
    if (!anyVisible) throw fail('HR signature has no visible pixel');
    for (const d of visible) if (await samePicture(d, expected)) return;
    throw fail('HR signature image does not match');
  }
  if (signature.contentType === 'image/jpeg') {
    const digest = await sha256Hex(signature.bytes);
    for (const d of visible) if (d.filter === 'DCTDecode' && (await sha256Hex(d.stream)) === digest) return;
    throw fail('HR signature image does not match');
  }
  // image/webp (historical only; see above): the drawn, visible image of its size.
}

/**
 * Phase 5.1.2-Fix (F1): the drawn image is the expected picture, pixel for pixel. Measured with Chrome 158 (and the
 * Browser Run PDFs of 2026-12-06): Chrome writes a PNG's pixels into the PDF unchanged (no colour management is applied,
 * even with gAMA, sRGB or an ICC profile), its alpha unchanged, and only the colour of a translucent pixel moves, by the
 * rounding of premultiplied alpha: c' = round(round(c·a/255)·255/a), at most 255/(2a) + ½ away. So:
 * - every pixel's alpha must be equal (none differed in any measurement);
 * - every visible pixel's (alpha > 0) channels must be within ceil(127.5 / a) + 1 of the signature's (measured maxima:
 *   126 below alpha 8, 16 for 8–31, 4 for 32–127, 1 for 128–255; all within the bound), so an opaque pixel within 2;
 * - an invisible pixel's colour (alpha 0) does not count.
 * No proportion of pixels may differ: a blank or another signature of the same size, opaque or transparent, differs in
 * its strokes and is refused.
 */
async function samePicture(d: DrawnImage, expected: Uint8Array): Promise<boolean> {
  const actual = await d.pixels();
  if (!actual || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 4) {
    const alpha = expected[i + 3]!;
    if (actual[i + 3] !== alpha) return false;
    if (alpha === 0) continue;
    const tolerance = Math.ceil(127.5 / alpha) + 1;
    if (
      Math.abs(actual[i]! - expected[i]!) > tolerance ||
      Math.abs(actual[i + 1]! - expected[i + 1]!) > tolerance ||
      Math.abs(actual[i + 2]! - expected[i + 2]!) > tolerance
    ) {
      return false;
    }
  }
  return true;
}
