import { CertificatePdfError } from './errors';

/**
 * Certificates Phase 2D: structural checks of a generated PDF before it is stored: a PDF file, within the size bounds,
 * exactly one page, A4 in the certificate's orientation, and fonts embedded. (Chrome's PDFs keep their page and font
 * dictionaries uncompressed; a PDF in which they cannot be found is refused rather than trusted.)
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

export function checkPdf(bytes: Uint8Array, orientation: 'landscape' | 'portrait'): PdfFacts {
  const fail = (detail: string) => new CertificatePdfError('pdf.invalid', detail);
  if (bytes.length < PDF_MIN_BYTES) throw fail('too small');
  if (bytes.length > PDF_MAX_BYTES) throw fail('too large');
  const text = new TextDecoder('latin1').decode(bytes);
  if (!text.startsWith('%PDF-')) throw fail('not a PDF');
  if (!text.slice(-1024).includes('%%EOF')) throw fail('truncated');

  const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  if (pages !== 1) throw fail(`${pages} pages`);
  const box = /\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/.exec(text);
  if (!box) throw fail('no page size');
  const width = Number(box[3]) - Number(box[1]);
  const height = Number(box[4]) - Number(box[2]);
  const [w, h] = orientation === 'landscape' ? [A4.long, A4.short] : [A4.short, A4.long];
  if (Math.abs(width - w) > TOLERANCE || Math.abs(height - h) > TOLERANCE) throw fail('not A4 in the orientation');

  if (!/\/FontFile[23]?\b/.test(text)) throw fail('no embedded font');
  const fonts = [...new Set([...text.matchAll(/\/BaseFont\s*\/(?:[A-Z]{6}\+)?([^\s/\]>[(]+)/g)].map((m) => m[1]!))];
  return { pages, width, height, fonts };
}
