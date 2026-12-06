import { describe, expect, it } from 'vitest';
import { imageSize } from '../src/features/certificates/pdf/imageSize';
import { signaturePng } from './signature-fixtures';

/**
 * Phase 5.1.1 (M1): the intrinsic size of a certificate image, read from its header, so the PDF check can look for the
 * HR signature's own image in the PDF (Chrome embeds every painted image at its intrinsic size). Historical signature
 * versions may be JPEG or WebP (before D2), so all three formats are read. Nothing is decoded.
 */
const bytes = (...parts: (number[] | string)[]) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];

describe('certificate image size (Phase 5.1.1, M1)', () => {
  it('PNG: from IHDR', () => {
    expect(imageSize({ contentType: 'image/png', bytes: signaturePng(160, 50) })).toEqual({ width: 160, height: 50 });
  });

  it('JPEG: from the first frame header, after other segments', () => {
    const jpeg = bytes(
      [0xff, 0xd8],
      [0xff, 0xe0, 0x00, 0x04, 0x00, 0x00],
      [0xff, 0xc2, 0x00, 0x0b, 0x08, 0x01, 0x90, 0x04, 0xb0, 0x01, 0x01, 0x11, 0x00],
      [0xff, 0xd9],
    );
    expect(imageSize({ contentType: 'image/jpeg', bytes: jpeg })).toEqual({ width: 1200, height: 400 });
  });

  it('WebP: lossy (VP8), lossless (VP8L) and extended (VP8X)', () => {
    const vp8 = bytes(
      'RIFF',
      [0, 0, 0, 0],
      'WEBP',
      'VP8 ',
      [0, 0, 0, 0],
      [0, 0, 0, 0x9d, 0x01, 0x2a],
      [0x2c, 0x01, 0x64, 0x00],
    );
    expect(imageSize({ contentType: 'image/webp', bytes: vp8 })).toEqual({ width: 300, height: 100 });
    const bits = 299 | (99 << 14);
    const vp8l = bytes(
      'RIFF',
      [0, 0, 0, 0],
      'WEBP',
      'VP8L',
      [0, 0, 0, 0],
      [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255],
    );
    expect(imageSize({ contentType: 'image/webp', bytes: vp8l })).toEqual({ width: 300, height: 100 });
    const vp8x = bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0], [0, 0, 0, 0], le24(255), le24(63));
    expect(imageSize({ contentType: 'image/webp', bytes: vp8x })).toEqual({ width: 256, height: 64 });
  });

  it('unreadable, truncated or mismatching headers: unknown (null), never a guess', () => {
    expect(
      imageSize({ contentType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }),
    ).toBeNull();
    expect(imageSize({ contentType: 'image/jpeg', bytes: signaturePng() })).toBeNull();
    expect(imageSize({ contentType: 'image/jpeg', bytes: bytes([0xff, 0xd8], [0xff, 0xda, 0, 2]) })).toBeNull();
    expect(imageSize({ contentType: 'image/webp', bytes: bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'ZZZZ') })).toBeNull();
    expect(imageSize({ contentType: 'image/png', bytes: new Uint8Array() })).toBeNull();
  });
});
