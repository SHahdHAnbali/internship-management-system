import { describe, expect, it } from 'vitest';
import { decodePng } from '../src/features/certificates/pdf/pngPixels';
import { buildPng } from './signature-fixtures';

/**
 * Phase 5.1.1-B: the expected HR signature's pixels (RGBA, 8 bits, not premultiplied), decoded from the signature version's
 * PNG bytes, so the PDF check can compare them with the image Chrome painted. The supported subset is exactly the one
 * the upload accepts (signatureImage.ts): 8-bit grey, RGB, grey + alpha, RGBA, palettes of 1, 2, 4 or 8 bits, not
 * interlaced; plus tRNS (a palette's alphas or a colour key), which browsers apply.
 */
/** Filters raw scanlines (each row: [filter, ...bytes]) as a PNG encoder would, for the given filter of every row. */
function filtered(rows: number[][], bpp: number, filters: number[]): Uint8Array {
  const out: number[] = [];
  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  rows.forEach((row, y) => {
    const prior = y > 0 ? rows[y - 1]! : row.map(() => 0);
    const f = filters[y % filters.length]!;
    out.push(f);
    row.forEach((x, i) => {
      const a = i >= bpp ? row[i - bpp]! : 0;
      const b = prior[i]!;
      const c = i >= bpp ? prior[i - bpp]! : 0;
      const predictor = [0, a, b, Math.floor((a + b) / 2), paeth(a, b, c)][f]!;
      out.push((x - predictor) & 255);
    });
  });
  return new Uint8Array(out);
}

const rgbaAt = (rgba: Uint8Array, width: number, x: number, y: number) =>
  Array.from(rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4));

describe('expected signature pixels (Phase 5.1.1-B)', () => {
  it('RGBA with every filter type (None, Sub, Up, Average, Paeth)', async () => {
    const width = 7;
    const height = 5;
    const rows = Array.from({ length: height }, (_, y) =>
      Array.from({ length: width * 4 }, (_, i) => (i * 37 + y * 91 + (i % 4 === 3 ? 0 : 13)) & 255),
    );
    const png = await buildPng({ width, height, colorType: 6, raw: filtered(rows, 4, [0, 1, 2, 3, 4]) });
    const decoded = await decodePng(png);
    expect([decoded.width, decoded.height]).toEqual([width, height]);
    expect(Array.from(decoded.rgba)).toEqual(rows.flat());
  });

  it('RGB (opaque), grey and grey + alpha are expanded to RGBA', async () => {
    const rgb = await decodePng(
      await buildPng({ width: 2, height: 1, colorType: 2, raw: filtered([[10, 20, 30, 40, 50, 60]], 3, [1]) }),
    );
    expect(Array.from(rgb.rgba)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    const grey = await decodePng(
      await buildPng({ width: 2, height: 1, colorType: 0, raw: filtered([[7, 200]], 1, [0]) }),
    );
    expect(Array.from(grey.rgba)).toEqual([7, 7, 7, 255, 200, 200, 200, 255]);
    const ga = await decodePng(
      await buildPng({ width: 2, height: 1, colorType: 4, raw: filtered([[9, 0, 90, 128]], 2, [2]) }),
    );
    expect(Array.from(ga.rgba)).toEqual([9, 9, 9, 0, 90, 90, 90, 128]);
  });

  it('palettes of 1, 2, 4 and 8 bits, with and without tRNS alphas', async () => {
    const plte = [0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255];
    const two = await decodePng(
      await buildPng({
        width: 4,
        height: 1,
        colorType: 3,
        bitDepth: 2,
        palette: false,
        raw: filtered([[0b00011011]], 1, [0]),
        before: [
          { type: 'PLTE', data: plte },
          { type: 'tRNS', data: [0, 255, 128] },
        ],
      }),
    );
    expect([0, 1, 2, 3].map((x) => rgbaAt(two.rgba, 4, x, 0))).toEqual([
      [0, 0, 0, 0],
      [255, 255, 255, 255],
      [255, 0, 0, 128],
      [0, 0, 255, 255],
    ]);
    const one = await decodePng(
      await buildPng({
        width: 9,
        height: 1,
        colorType: 3,
        bitDepth: 1,
        palette: false,
        raw: filtered([[0b10100000, 0b10000000]], 1, [0]),
        before: [{ type: 'PLTE', data: plte.slice(0, 6) }],
      }),
    );
    expect(Array.from({ length: 9 }, (_, x) => rgbaAt(one.rgba, 9, x, 0)[0])).toEqual([
      255, 0, 255, 0, 0, 0, 0, 0, 255,
    ]);
    const four = await decodePng(
      await buildPng({
        width: 3,
        height: 1,
        colorType: 3,
        bitDepth: 4,
        palette: false,
        raw: filtered([[0x23, 0x10]], 1, [0]),
        before: [{ type: 'PLTE', data: plte }],
      }),
    );
    expect([0, 1, 2].map((x) => rgbaAt(four.rgba, 3, x, 0))).toEqual([
      [255, 0, 0, 255],
      [0, 0, 255, 255],
      [255, 255, 255, 255],
    ]);
    const eight = await decodePng(
      await buildPng({
        width: 2,
        height: 1,
        colorType: 3,
        bitDepth: 8,
        palette: false,
        raw: filtered([[3, 0]], 1, [0]),
        before: [{ type: 'PLTE', data: plte }],
      }),
    );
    expect(Array.from(eight.rgba)).toEqual([0, 0, 255, 255, 0, 0, 0, 255]);
  });

  it('a tRNS colour key makes exactly that colour transparent (RGB and grey)', async () => {
    const rgb = await decodePng(
      await buildPng({
        width: 2,
        height: 1,
        colorType: 2,
        raw: filtered([[255, 255, 255, 1, 2, 3]], 3, [0]),
        before: [{ type: 'tRNS', data: [0, 255, 0, 255, 0, 255] }],
      }),
    );
    expect(Array.from(rgb.rgba)).toEqual([255, 255, 255, 0, 1, 2, 3, 255]);
    const grey = await decodePng(
      await buildPng({
        width: 2,
        height: 1,
        colorType: 0,
        raw: filtered([[0, 50]], 1, [0]),
        before: [{ type: 'tRNS', data: [0, 0] }],
      }),
    );
    expect(Array.from(grey.rgba)).toEqual([0, 0, 0, 0, 50, 50, 50, 255]);
  });

  it('anything outside the subset, or data that does not decode, is refused (never a guess)', async () => {
    await expect(decodePng(new Uint8Array([1, 2, 3]))).rejects.toThrow();
    await expect(decodePng(await buildPng({ width: 4, height: 4, interlace: 1 }))).rejects.toThrow();
    await expect(decodePng(await buildPng({ width: 4, height: 4, bitDepth: 16, colorType: 6 }))).rejects.toThrow();
    await expect(decodePng(await buildPng({ width: 4, height: 4, raw: new Uint8Array(3) }))).rejects.toThrow();
  });
});
