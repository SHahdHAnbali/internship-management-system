import type { CertificateImage } from './snapshot';

/**
 * Phase 5.1.1 (M1): the intrinsic size of a certificate image (the HR signature, the logo), from its header only, so
 * the PDF check can look for the signature's own image in the PDF: Chrome embeds every image it paints at its intrinsic
 * pixel size, whatever its displayed size. PNG (IHDR), JPEG (the first frame header, SOFn) and WebP (VP8, VP8L, VP8X):
 * historical signature versions stored before D2 may be JPEG or WebP. Null when the header cannot be read: never a guess.
 */
export interface ImageSize {
  width: number;
  height: number;
}

export function imageSize(image: CertificateImage): ImageSize | null {
  const b = image.bytes;
  const u16be = (at: number) => (b[at]! << 8) | b[at + 1]!;
  const u32be = (at: number) => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
  const ascii = (at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
  const positive = (s: ImageSize) => (s.width > 0 && s.height > 0 ? s : null);

  if (image.contentType === 'image/png') {
    if (b.length < 24 || ascii(1, 3) !== 'PNG' || ascii(12, 4) !== 'IHDR') return null;
    return positive({ width: u32be(16), height: u32be(20) });
  }
  if (image.contentType === 'image/jpeg') {
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    for (let at = 2; at + 9 < b.length; ) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1]!;
      if (marker === 0xff) {
        at++;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return positive({ height: u16be(at + 5), width: u16be(at + 7) });
      }
      if (marker === 0xda || marker === 0xd9) return null; // image data or the end before any frame header
      const length = u16be(at + 2);
      if (length < 2) return null;
      at += 2 + length;
    }
    return null;
  }
  if (image.contentType === 'image/webp') {
    if (b.length < 25 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return null;
    const chunk = ascii(12, 4);
    if (chunk === 'VP8 ') {
      if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
      return positive({ width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff });
    }
    if (chunk === 'VP8L') {
      if (b[20] !== 0x2f) return null;
      const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') {
      if (b.length < 30) return null;
      return {
        width: (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1,
        height: (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1,
      };
    }
    return null;
  }
  return null;
}
