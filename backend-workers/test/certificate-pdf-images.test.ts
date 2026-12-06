import { describe, expect, it } from 'vitest';
import { drawnImages } from '../src/features/certificates/pdf/pdfImages';
import { CONTENT_STREAM_MAX, CONTENT_TOTAL_MAX, drawnImages as read } from '../src/features/certificates/pdf/pdfImages';
import { buildPdf, deflate, solid } from './pdf-fixtures';

/**
 * Phase 5.1.1-B: which images a Chrome-like PDF actually draws, where and how opaque: the page's content stream is
 * interpreted for its transforms (q, Q, cm), graphics states (gs: the fill opacity) and drawings (Do), into Form XObjects
 * too. An image that is only in the file, never drawn, is not reported. Positions are in PDF points (y up).
 */
describe('drawn images of a certificate PDF (Phase 5.1.1-B)', () => {
  it('reports each drawn image with its size, placement on the page and opacity', async () => {
    const pdf = await buildPdf({
      images: [
        { width: 300, height: 100, rgba: solid(300, 100, [10, 20, 30, 128]), at: { x: 100, y: 400, w: 240, h: 80 } },
        { width: 420, height: 160, at: { x: 40, y: 40, w: 120, h: 46 }, opacity: 0.5 },
      ],
    });
    const { page, drawn } = await drawnImages(pdf);
    expect(page).toEqual({ x0: 0, y0: 0, x1: 841.92, y1: 595.92 });
    expect(drawn).toHaveLength(2);
    const [signature, logo] = drawn;
    expect(signature).toMatchObject({ width: 300, height: 100, filter: 'FlateDecode', opacity: 1, hasMask: true });
    // CSS px (x 100..340, y 400..480 from the top) × 0.75, the page flipped: points from the bottom.
    expect(signature!.box.x0).toBeCloseTo(75, 3);
    expect(signature!.box.x1).toBeCloseTo(255, 3);
    expect(signature!.box.y0).toBeCloseTo(595.92 - 360, 3);
    expect(signature!.box.y1).toBeCloseTo(595.92 - 300, 3);
    expect(logo).toMatchObject({ width: 420, height: 160, opacity: 0.5, hasMask: false });
  });

  it('an image only present in the file (never drawn) is not reported', async () => {
    const { drawn } = await drawnImages(await buildPdf({ images: [{ width: 300, height: 100, at: null }] }));
    expect(drawn).toEqual([]);
  });

  it('an image drawn inside a Form XObject is reported with the combined placement', async () => {
    const { drawn } = await drawnImages(
      await buildPdf({ images: [{ width: 300, height: 100, inForm: true, at: { x: 100, y: 400, w: 240, h: 80 } }] }),
    );
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.box.x0).toBeCloseTo(75, 3);
    expect(drawn[0]!.box.x1).toBeCloseTo(255, 3);
  });

  it('gives the drawn image its pixels: RGB or grey, with the SMask as alpha', async () => {
    const rgba = solid(4, 2, [200, 100, 50, 255]);
    rgba.set([1, 2, 3, 0], 0);
    const { drawn } = await drawnImages(await buildPdf({ images: [{ width: 4, height: 2, rgba }] }));
    const pixels = await drawn[0]!.pixels();
    expect(Array.from(pixels!.subarray(0, 8))).toEqual([1, 2, 3, 0, 200, 100, 50, 255]);
    const grey = await drawnImages(
      await buildPdf({ images: [{ width: 2, height: 1, rgba: solid(2, 1, [77, 77, 77, 255]), grey: true }] }),
    );
    expect(Array.from((await grey.drawn[0]!.pixels())!)).toEqual([77, 77, 77, 255, 77, 77, 77, 255]);
  });

  it('a JPEG drawn as it is keeps its exact bytes; its pixels are not decoded', async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    const { drawn } = await drawnImages(await buildPdf({ images: [{ width: 400, height: 120, jpeg }] }));
    expect(drawn[0]!.filter).toBe('DCTDecode');
    expect(Array.from(drawn[0]!.stream)).toEqual(Array.from(jpeg));
    expect(await drawn[0]!.pixels()).toBeNull();
  });

  it('no page or no content: refused rather than trusted', async () => {
    await expect(drawnImages(new TextEncoder().encode('%PDF-1.4\n%%EOF'))).rejects.toThrow();
  });
});

/** Same-length text replacement in a PDF's bytes (byte offsets, hence the cross-reference table, stay valid). */
function patch(pdf: Uint8Array, from: string, to: string): Uint8Array {
  if (from.length !== to.length) throw new Error('same length only');
  const text = new TextDecoder('latin1').decode(pdf);
  const at = text.indexOf(from);
  if (at < 0) throw new Error(`not found: ${from}`);
  const out = pdf.slice();
  for (let i = 0; i < to.length; i++) out[at + i] = to.charCodeAt(i);
  return out;
}

describe('PDF objects are read from the cross-reference table (Phase 5.1.2-Fix, F2)', () => {
  it('object-like bytes inside a stream are never taken for an object of the file', async () => {
    const pdf = await buildPdf({
      spoofInStream: true,
      images: [{ width: 300, height: 100, at: { x: 100, y: 400, w: 240, h: 80 } }],
    });
    expect(new TextDecoder('latin1').decode(pdf)).toContain('100 0 obj\n<< /Type /XObject /Subtype /Image /Width 9');
    const { drawn } = await read(pdf);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ width: 300, height: 100 });
  });

  it('a stream whose declared length does not end at endstream (too long, too short) is refused', async () => {
    const pdf = await buildPdf({ images: [{ width: 30, height: 10 }] });
    await expect(read(patch(pdf, '/Length 900 >>', '/Length 999 >>'))).rejects.toThrow(/stream/);
    await expect(read(patch(pdf, '/Length 900 >>', '/Length 899 >>'))).rejects.toThrow(/stream/);
    // one byte too long: the end-of-line before endstream would be swallowed as data (Chrome always writes it)
    await expect(read(patch(pdf, '/Length 900 >>', '/Length 901 >>'))).rejects.toThrow(/stream/);
  });

  it('a malformed object declaration at a cross-reference offset is refused', async () => {
    const pdf = await buildPdf({ images: [{ width: 30, height: 10 }] });
    await expect(read(patch(pdf, '30 0 obj', '30 0 xbj'))).rejects.toThrow(/object/);
    await expect(read(patch(pdf, '\n6 0 obj', '\n7 0 obj'))).rejects.toThrow(/object/);
  });

  it('a missing cross-reference table, or an unsupported structure (an incremental update), is refused', async () => {
    const pdf = await buildPdf({ images: [{ width: 30, height: 10 }] });
    await expect(read(patch(pdf, 'startxref', 'startxreg'))).rejects.toThrow(/cross-reference/);
    await expect(read(patch(pdf, '<< /Size', '<< /Prev'))).rejects.toThrow(/unsupported/);
  });
});

describe('decompression is bounded (Phase 5.1.2-Fix, F3)', () => {
  it('a normal page and image are read; a large valid signature too', async () => {
    const { drawn } = await read(
      await buildPdf({ images: [{ width: 2000, height: 600, rgba: solid(2000, 600, [9, 9, 9, 255]) }] }),
    );
    expect((await drawn[0]!.pixels())!.length).toBe(2000 * 600 * 4);
  });

  it('a content stream inflating beyond its cap is refused', async () => {
    await expect(read(await buildPdf({ contentPadding: CONTENT_STREAM_MAX + 1 }))).rejects.toThrow(/content/);
  });

  it("content streams each within the cap but beyond the page's total are refused", async () => {
    const each = CONTENT_STREAM_MAX - 1024;
    const count = Math.ceil(CONTENT_TOTAL_MAX / each) + 1;
    await expect(read(await buildPdf({ paddedForms: Array(count).fill(each) }))).rejects.toThrow(/content/);
  });

  it('image data inflating beyond its dimensions (a bomb), corrupt or truncated: no pixels', async () => {
    const bomb = await deflate(new Uint8Array(50 * 1024 * 1024));
    const corrupt = new Uint8Array([0x78, 0x9c, 1, 2, 3, 4, 5, 6, 7, 8]);
    const full = await deflate(new Uint8Array(30 * 10 * 3));
    for (const data of [bomb, corrupt, full.subarray(0, full.length - 6)]) {
      const { drawn } = await read(await buildPdf({ images: [{ width: 30, height: 10, data }] }));
      expect(await drawn[0]!.pixels()).toBeNull();
    }
  });

  it('unrealistic declared dimensions: no allocation, no pixels', async () => {
    const { drawn } = await read(
      await buildPdf({ images: [{ width: 30, height: 10, declared: { width: 4294967295, height: 4294967295 } }] }),
    );
    expect(await drawn[0]!.pixels()).toBeNull();
  });
});

describe('an image whose display cannot be read exactly is not trusted (Phase 5.1.2 review)', () => {
  it('an SMask that is missing, not Flate-compressed, or unreadable, and a /Decode array: no pixels', async () => {
    const translucent = solid(4, 2, [10, 20, 30, 128]);
    const pdf = await buildPdf({ images: [{ width: 4, height: 2, rgba: translucent }] });
    expect(await (await read(pdf)).drawn[0]!.pixels()).not.toBeNull();
    const text = new TextDecoder('latin1').decode(pdf);
    const mask = /\/SMask (\d+) 0 R/.exec(text)![1]!;
    const missing = patch(pdf, `/SMask ${mask} 0 R`, `/SMask 9${mask.slice(1)} 0 R`);
    expect(await (await read(missing)).drawn[0]!.pixels()).toBeNull();
    const maskObject = new RegExp(`\\n${mask} 0 obj\\n<<[^>]*?/Filter /FlateDecode`).exec(text)![0];
    const notFlate = patch(pdf, maskObject, maskObject.replace('/Filter /FlateDecode', '/Filter /DCTDecodeXY'));
    expect(await (await read(notFlate)).drawn[0]!.pixels()).toBeNull();
    const opaque = await buildPdf({ images: [{ width: 4, height: 2, rgba: solid(4, 2, [10, 20, 30, 255]) }] });
    // /Decode in place of the optional /Type /XObject (same length): BitsPerComponent 8 and the filter are kept
    const inverted = patch(opaque, '/Type /XObject /Subtype /Image', '/Decode [1 0] /Subtype /Image ');
    expect(new TextDecoder('latin1').decode(inverted)).toContain('/BitsPerComponent 8');
    expect(await (await read(inverted)).drawn[0]!.pixels()).toBeNull();
  });
});

/**
 * Phase 5.3-D1: the RGBA assembly of pixels() uses indexed copies instead of a per-pixel subarray + set. `original` is
 * the assembly loop as it was at commit 1744f30, kept verbatim as the reference: for every supported layout (RGB or
 * grey, with or without an SMask) and size, pixels() must return exactly its bytes, compared in full.
 */
describe('RGBA assembly of the drawn pixels is unchanged (Phase 5.3-D1)', () => {
  function original(colour: Uint8Array, alpha: Uint8Array | null, n: number): Uint8Array | null {
    const channels = colour.length / n;
    if (channels !== 1 && channels !== 3) return null;
    const rgba = new Uint8Array(n * 4);
    for (let p = 0; p < n; p++) {
      if (channels === 1) rgba[p * 4] = rgba[p * 4 + 1] = rgba[p * 4 + 2] = colour[p]!;
      else rgba.set(colour.subarray(p * 3, p * 3 + 3), p * 4);
      rgba[p * 4 + 3] = alpha ? alpha[p]! : 255;
    }
    return rgba;
  }
  /** Every byte different from its neighbours (position-dependent), so a shifted or swapped channel cannot match. */
  function varied(width: number, height: number, translucent: boolean): Uint8Array {
    const out = new Uint8Array(width * height * 4);
    for (let p = 0; p < width * height; p++) {
      out[p * 4] = (p * 7 + 1) & 255;
      out[p * 4 + 1] = (p * 13 + 101) & 255;
      out[p * 4 + 2] = (p * 29 + 211) & 255;
      out[p * 4 + 3] = translucent ? (p * 31 + 5) & 255 : 255;
    }
    if (translucent) out[3] = 0; // an SMask is written only when some alpha is below 255
    return out;
  }
  /** The colour and SMask bytes buildPdf writes for these pixels (as pixels() inflates them). */
  function streams(rgba: Uint8Array, grey: boolean): { colour: Uint8Array; alpha: Uint8Array | null } {
    const n = rgba.length / 4;
    const colour = new Uint8Array(n * (grey ? 1 : 3));
    const alpha = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
      if (grey) colour[p] = rgba[p * 4]!;
      else colour.set(rgba.subarray(p * 4, p * 4 + 3), p * 3);
      alpha[p] = rgba[p * 4 + 3]!;
    }
    return { colour, alpha: alpha.some((a) => a < 255) ? alpha : null };
  }

  const cases: [string, number, number, boolean, boolean][] = [
    ['RGB opaque 1×1', 1, 1, false, false],
    ['RGB with SMask 1×1', 1, 1, true, false],
    ['grey opaque 1×1', 1, 1, false, true],
    ['RGB opaque, non-square 7×3', 7, 3, false, false],
    ['RGB with SMask, non-square 3×7', 3, 7, true, false],
    ['grey opaque 5×2', 5, 2, false, true],
    ['grey with SMask 5×2', 5, 2, true, true],
    ['RGB opaque 300×100', 300, 100, false, false],
    ['RGB with SMask 300×100', 300, 100, true, false],
    ['RGB opaque 2000×600 (the largest signature)', 2000, 600, false, false],
    ['RGB with SMask 2000×600', 2000, 600, true, false],
  ];
  it.each(cases)('%s: byte for byte the original assembly', async (_name, width, height, translucent, grey) => {
    const rgba = varied(width, height, translucent);
    const { drawn } = await read(await buildPdf({ images: [{ width, height, rgba, grey }] }));
    expect(drawn[0]!.hasMask).toBe(translucent);
    const actual = await drawn[0]!.pixels();
    const { colour, alpha } = streams(rgba, grey);
    const expected = original(colour, alpha, width * height)!;
    expect(actual).not.toBeNull();
    expect(actual!.length).toBe(width * height * 4);
    expect(Buffer.compare(Buffer.from(actual!), Buffer.from(expected))).toBe(0);
    // first and last pixel explicitly (the boundaries)
    expect(Array.from(actual!.subarray(0, 4))).toEqual(Array.from(expected.subarray(0, 4)));
    expect(Array.from(actual!.subarray(-4))).toEqual(Array.from(expected.subarray(-4)));
  });

  it('decoded data of another layout (2 bytes per pixel, a byte short of RGB): no pixels, as before', async () => {
    const n = 6 * 4;
    for (const length of [n * 2, n * 3 - 1]) {
      const raw = new Uint8Array(length).map((_, i) => (i * 11) & 255);
      expect(original(raw, null, n)).toBeNull(); // the reference refuses these layouts too
      const { drawn } = await read(await buildPdf({ images: [{ width: 6, height: 4, data: await deflate(raw) }] }));
      expect(await drawn[0]!.pixels()).toBeNull();
    }
  });
});
