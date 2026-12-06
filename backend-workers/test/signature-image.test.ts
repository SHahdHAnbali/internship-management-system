import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors';
import { checkSignatureImage, SIGNATURE_MAX_BYTES } from '../src/domain/signatureImage';
import { buildPng, signaturePng } from './signature-fixtures';

/**
 * C8 / D2 (owner, 2026-11-30): a new signature is a **PNG only**, validated by the server on its own (the browser's
 * conversion of JPEG or WebP is never trusted): format, structure, limits and a complete, bounded decode.
 */
const code = async (bytes: Uint8Array, type: string) => {
  try {
    await checkSignatureImage(bytes, type);
    return 'accepted';
  } catch (error) {
    return error instanceof DomainError ? error.code : String(error);
  }
};

/** A minimal, structurally valid baseline JPEG (refused: not a PNG). */
const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x28, 0x00, 0x78, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00, 0x08,
  0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56, 0xff, 0xd9,
]);
/** A minimal, structurally valid lossless WebP (refused: not a PNG). */
const WEBP = (() => {
  const bits = 99 | (39 << 14);
  const body = [0x2f, bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255, 0, 0, 0, 0, 0];
  const chunk = [...'VP8L'].map((c) => c.charCodeAt(0)).concat([body.length, 0, 0, 0], body);
  const riff = [...'WEBP'].map((c) => c.charCodeAt(0)).concat(chunk);
  return new Uint8Array([...'RIFF'].map((c) => c.charCodeAt(0)).concat([riff.length, 0, 0, 0], riff));
})();

describe('signature image validation: PNG only (C8, D2)', () => {
  it('accepts a decodable PNG: RGBA, RGB, grey, grey + alpha and palettes (1, 2, 4, 8 bits)', async () => {
    expect(await checkSignatureImage(signaturePng(300, 90), 'image/png')).toEqual({
      contentType: 'image/png',
      width: 300,
      height: 90,
    });
    for (const [colorType, bitDepth] of [
      [6, 8],
      [2, 8],
      [0, 8],
      [4, 8],
      [3, 8],
      [3, 4],
      [3, 2],
      [3, 1],
    ] as const) {
      const png = await buildPng({ width: 37, height: 21, colorType, bitDepth });
      expect(await code(png, 'image/png'), `${colorType}/${bitDepth}`).toBe('accepted');
    }
  });

  it('JPEG, WebP, SVG and GIF are refused, also when declared as PNG (MIME spoofing)', async () => {
    expect(await code(JPEG, 'image/jpeg')).toBe('signature.invalid_image');
    expect(await code(WEBP, 'image/webp')).toBe('signature.invalid_image');
    expect(await code(JPEG, 'image/png')).toBe('signature.invalid_image');
    expect(await code(WEBP, 'image/png')).toBe('signature.invalid_image');
    expect(await code(signaturePng(), 'image/jpeg')).toBe('signature.invalid_image'); // a PNG declared otherwise
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(await code(svg, 'image/svg+xml')).toBe('signature.invalid_image');
    expect(await code(svg, 'image/png')).toBe('signature.invalid_image');
    expect(await code(new TextEncoder().encode('GIF89a\x10\x00\x10\x00'), 'image/png')).toBe('signature.invalid_image');
    expect(await code(new Uint8Array(), 'image/png')).toBe('signature.invalid_image');
  });

  it('structure: a bad chunk CRC, a truncated file or trailing content is refused', async () => {
    const good = signaturePng(64, 32);
    const flipped = good.slice();
    flipped[40] = flipped[40]! ^ 0xff;
    expect(await code(flipped, 'image/png')).toBe('signature.invalid_image');
    expect(await code(good.slice(0, good.length - 6), 'image/png')).toBe('signature.invalid_image');
    const trailing = new Uint8Array([...good, ...new TextEncoder().encode('<?php system($_GET[1]); ?>')]);
    expect(await code(trailing, 'image/png')).toBe('signature.invalid_image');
  });

  it('decoding: corrupt compressed data, or data that is not the image, are refused (valid structure and CRCs)', async () => {
    const corrupt = await buildPng({
      width: 64,
      height: 32,
      tamper: (z) => {
        const t = z.slice();
        t[t.length - 2] = t[t.length - 2]! ^ 0x55; // Adler-32
        return t;
      },
    });
    expect(await code(corrupt, 'image/png')).toBe('signature.invalid_image');
    const garbage = await buildPng({
      width: 64,
      height: 32,
      tamper: (z) => new Uint8Array([0x78, 0x01, ...z.slice(2).map(() => 0xff)]),
    });
    expect(await code(garbage, 'image/png')).toBe('signature.invalid_image');
    const row = 1 + 64 * 4;
    for (const raw of [new Uint8Array(row * 31), new Uint8Array(row * 33)]) {
      expect(await code(await buildPng({ width: 64, height: 32, raw }), 'image/png')).toBe('signature.invalid_image');
    }
    const badFilter = new Uint8Array(row * 32);
    badFilter[row * 5] = 9;
    expect(await code(await buildPng({ width: 64, height: 32, raw: badFilter }), 'image/png')).toBe(
      'signature.invalid_image',
    );
  });

  it('unsupported PNG variants are refused: interlaced, 16-bit, a palette without PLTE', async () => {
    for (const options of [{ interlace: 1 }, { bitDepth: 16 }, { colorType: 3 as const, palette: false }]) {
      expect(await code(await buildPng({ width: 40, height: 20, ...options }), 'image/png')).toBe(
        'signature.unsupported_image',
      );
    }
  });

  it('limits: 512 KB, 16 to 4096 pixels on each side, at most 2,000,000 pixels, bounded decompression', async () => {
    expect(await code(signaturePng(15, 40), 'image/png')).toBe('signature.invalid_dimensions');
    expect(await code(await buildPng({ width: 4097, height: 16, colorType: 0 }), 'image/png')).toBe(
      'signature.invalid_dimensions',
    );
    expect(await code(new Uint8Array(SIGNATURE_MAX_BYTES + 1), 'image/png')).toBe('signature.too_large');
    const bomb = await buildPng({ width: 4096, height: 4096, colorType: 0 });
    expect(bomb.length).toBeLessThan(SIGNATURE_MAX_BYTES);
    expect(await code(bomb, 'image/png')).toBe('signature.too_many_pixels'); // refused before inflating
    const overlong = await buildPng({ width: 1000, height: 1000, colorType: 0, raw: new Uint8Array(1001 * 1000 * 8) });
    expect(await code(overlong, 'image/png')).toBe('signature.invalid_image'); // cut off at the expected size
  });
});

/**
 * Phase 5.1.1 (M1, L1): a PNG that Chrome cannot decode, or an animated PNG, must never become a signature version. The
 * server decides alone (a direct PUT bypasses the HR page): only the chunks a static PNG of the supported subset uses.
 */
describe('signature image validation: only a static PNG Chrome renders (M1, L1)', () => {
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const fcTL = (sequence: number) => [...u32(sequence), ...u32(32), ...u32(32), ...u32(0), ...u32(0), 0, 1, 0, 1, 0, 0];

  it('M1: an unknown critical chunk is refused, before or after the image data', async () => {
    expect(
      await code(await buildPng({ width: 32, height: 32, before: [{ type: 'ZZZZ', data: [1] }] }), 'image/png'),
    ).toBe('signature.unsupported_image');
    expect(
      await code(await buildPng({ width: 32, height: 32, after: [{ type: 'QQQQ', data: [] }] }), 'image/png'),
    ).toBe('signature.unsupported_image');
  });

  it('unknown or ordinary ancillary chunks are still accepted (text, gamma, physical size)', async () => {
    const png = await buildPng({
      width: 32,
      height: 32,
      before: [
        { type: 'gAMA', data: u32(45455) },
        { type: 'pHYs', data: [...u32(2835), ...u32(2835), 1] },
        { type: 'zzZz', data: [7] },
      ],
      after: [{ type: 'tEXt', data: [...new TextEncoder().encode('Comment'), 0, 0x41] }],
    });
    expect(await code(png, 'image/png')).toBe('accepted');
  });

  it('L1: APNG chunks are refused: acTL, fcTL and fdAT each, and a complete animation', async () => {
    const acTL = { type: 'acTL', data: [...u32(2), ...u32(0)] };
    expect(await code(await buildPng({ width: 32, height: 32, before: [acTL] }), 'image/png')).toBe(
      'signature.unsupported_image',
    );
    expect(
      await code(await buildPng({ width: 32, height: 32, before: [{ type: 'fcTL', data: fcTL(0) }] }), 'image/png'),
    ).toBe('signature.unsupported_image');
    expect(
      await code(
        await buildPng({ width: 32, height: 32, after: [{ type: 'fdAT', data: [...u32(1), 0x78, 0x01] }] }),
        'image/png',
      ),
    ).toBe('signature.unsupported_image');
    const animation = await buildPng({
      width: 32,
      height: 32,
      before: [acTL, { type: 'fcTL', data: fcTL(0) }],
      after: [
        { type: 'fcTL', data: fcTL(1) },
        { type: 'fdAT', data: [...u32(2), 0x78, 0x01] },
      ],
    });
    expect(await code(animation, 'image/png')).toBe('signature.unsupported_image');
  });

  it('malformed chunk order or combinations are refused: a second IHDR or PLTE, a palette in a grey image', async () => {
    const ihdr = [...u32(32), ...u32(32), 8, 6, 0, 0, 0];
    expect(
      await code(await buildPng({ width: 32, height: 32, before: [{ type: 'IHDR', data: ihdr }] }), 'image/png'),
    ).toBe('signature.invalid_image');
    expect(
      await code(
        await buildPng({ width: 16, height: 16, colorType: 3, before: [{ type: 'PLTE', data: [9, 9, 9] }] }),
        'image/png',
      ),
    ).toBe('signature.invalid_image');
    expect(await code(await buildPng({ width: 16, height: 16, colorType: 0, palette: true }), 'image/png')).toBe(
      'signature.invalid_image',
    );
    expect(await code(await buildPng({ width: 16, height: 16, colorType: 4, palette: true }), 'image/png')).toBe(
      'signature.invalid_image',
    );
  });

  it('the existing refusals still hold next to the new rules: MIME spoofing, a bad CRC, over 512 KB', async () => {
    const good = await buildPng({ width: 32, height: 32, after: [{ type: 'tEXt', data: [0x41, 0, 0x42] }] });
    expect(await code(good, 'image/png')).toBe('accepted');
    expect(await code(good, 'image/jpeg')).toBe('signature.invalid_image');
    const flipped = good.slice();
    flipped[30] = flipped[30]! ^ 0xff;
    expect(await code(flipped, 'image/png')).toBe('signature.invalid_image');
    const large = await buildPng({
      width: 32,
      height: 32,
      after: [{ type: 'tEXt', data: Array(SIGNATURE_MAX_BYTES).fill(0x41) }],
    });
    expect(await code(large, 'image/png')).toBe('signature.too_large');
  });
});
