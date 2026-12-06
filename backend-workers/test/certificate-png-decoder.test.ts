import { describe, expect, it } from 'vitest';
import { checkSignatureImage } from '../src/domain/signatureImage';
import { decodePng, inflateExactly, type DecodedImage } from '../src/features/certificates/pdf/pngPixels';

/**
 * Phase 5.3-D2: decodePng reconstructs the scanline filters with one loop per filter type instead of one loop that
 * computes every predictor for every byte. `originalDecodePng` below is decodePng exactly as it was before (commit
 * 1744f30, unchanged by D1), kept verbatim as the reference: for every supported PNG the new decoder must return the
 * same dimensions and the same RGBA bytes (compared in full), and for every unsupported or malformed one the same error.
 */
const MAX_PIXELS = 2_000_000;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- reference: decodePng before Phase 5.3-D2, verbatim (only renamed) ----
async function originalDecodePng(b: Uint8Array): Promise<DecodedImage> {
  const fail = (why: string): never => {
    throw new Error(`png: ${why}`);
  };
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 45 || !magic.every((v, i) => b[i] === v)) fail('not a PNG');
  const u32 = (at: number) => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
  const type = (at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

  let width = 0;
  let height = 0;
  let depth = 0;
  let color = -1;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const parts: Uint8Array[] = [];
  for (let at = 8; at + 12 <= b.length; ) {
    const length = u32(at);
    const kind = type(at + 4);
    const data = b.subarray(at + 8, at + 8 + length);
    if (at + 12 + length > b.length) fail('truncated chunk');
    if (kind === 'IHDR') {
      width = u32(at + 8);
      height = u32(at + 12);
      depth = b[at + 16]!;
      color = b[at + 17]!;
      if (b[at + 18] !== 0 || b[at + 19] !== 0) fail('unsupported compression or filter method');
      if (b[at + 20] !== 0) fail('interlaced');
    } else if (kind === 'PLTE') palette = data;
    else if (kind === 'tRNS') transparency = data;
    else if (kind === 'IDAT') parts.push(data);
    else if (kind === 'IEND') break;
    at += 12 + length;
  }
  if (width < 1 || height < 1 || width * height > MAX_PIXELS) fail('dimensions');
  const channels = CHANNELS[color];
  if (channels === undefined) fail('colour type');
  if (color === 3 ? ![1, 2, 4, 8].includes(depth) || !palette : depth !== 8) fail('bit depth');

  const bits = depth * channels!;
  const rowBytes = Math.ceil((width * bits) / 8);
  const bpp = Math.max(1, bits >> 3); // the filter's byte distance
  const compressed = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    compressed.set(p, offset);
    offset += p.length;
  }
  let raw: Uint8Array;
  try {
    raw = await inflateExactly(compressed, height * (rowBytes + 1));
  } catch (error) {
    return fail(`image data: ${(error as Error).message}`);
  }

  // Undo the scanline filters in place (the filter byte is kept at the start of each row).
  for (let y = 0; y < height; y++) {
    const row = y * (rowBytes + 1);
    const prior = row - (rowBytes + 1);
    const filter = raw[row]!;
    if (filter > 4) fail('scanline filter');
    for (let i = 1; i <= rowBytes; i++) {
      const a = i > bpp ? raw[row + i - bpp]! : 0;
      const up = y > 0 ? raw[prior + i]! : 0;
      const c = y > 0 && i > bpp ? raw[prior + i - bpp]! : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (a + up) >> 1;
      else if (filter === 4) {
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      raw[row + i] = (raw[row + i]! + predictor) & 255;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  const key = (i: number) =>
    transparency && transparency.length >= i + 2 ? (transparency[i]! << 8) | transparency[i + 1]! : -1;
  for (let y = 0; y < height; y++) {
    const row = y * (rowBytes + 1) + 1;
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      if (color === 3) {
        const perByte = 8 / depth;
        const byte = raw[row + Math.floor(x / perByte)]!;
        const index = (byte >> (8 - depth * ((x % perByte) + 1))) & ((1 << depth) - 1);
        if (index * 3 + 2 >= palette!.length) fail('palette index');
        rgba[out] = palette![index * 3]!;
        rgba[out + 1] = palette![index * 3 + 1]!;
        rgba[out + 2] = palette![index * 3 + 2]!;
        rgba[out + 3] = transparency && index < transparency.length ? transparency[index]! : 255;
      } else {
        const at = row + x * channels!;
        if (color === 0 || color === 4) {
          rgba[out] = rgba[out + 1] = rgba[out + 2] = raw[at]!;
          rgba[out + 3] = color === 4 ? raw[at + 1]! : raw[at] === key(0) ? 0 : 255;
        } else {
          rgba[out] = raw[at]!;
          rgba[out + 1] = raw[at + 1]!;
          rgba[out + 2] = raw[at + 2]!;
          rgba[out + 3] =
            color === 6
              ? raw[at + 3]!
              : raw[at] === key(0) && raw[at + 1] === key(2) && raw[at + 2] === key(4)
                ? 0
                : 255;
        }
      }
    }
  }
  return { width, height, rgba };
}
// ---- end of the reference ----

/** Deterministic pseudo-random bytes (mulberry32). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) & 255;
  };
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]!) & 255]! ^ (c >>> 8);
  view.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}
async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

interface Png {
  width: number;
  height: number;
  colorType: number;
  bitDepth: number;
  /** The decoded scanlines (filter byte + samples). */
  raw: Uint8Array;
  palette?: Uint8Array;
  trns?: Uint8Array;
  /** The compressed stream split over this many IDAT chunks (default 1). */
  idats?: number;
  /** Ancillary (or other) chunks written before the image data. */
  extra?: { type: string; data: Uint8Array }[];
  zlib?: (z: Uint8Array) => Uint8Array;
  ihdr?: Partial<{ compression: number; filter: number; interlace: number }>;
}
async function png(o: Png): Promise<Uint8Array> {
  let z = await deflate(o.raw);
  if (o.zlib) z = o.zlib(z);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, o.width);
  view.setUint32(4, o.height);
  ihdr.set([o.bitDepth, o.colorType, o.ihdr?.compression ?? 0, o.ihdr?.filter ?? 0, o.ihdr?.interlace ?? 0], 8);
  const n = o.idats ?? 1;
  const size = Math.ceil(z.length / n);
  const idats = Array.from({ length: n }, (_, i) => chunk('IDAT', z.subarray(i * size, (i + 1) * size)));
  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    ...(o.extra ?? []).map((c) => chunk(c.type, c.data)),
    ...(o.palette ? [chunk('PLTE', o.palette)] : []),
    ...(o.trns ? [chunk('tRNS', o.trns)] : []),
    ...idats,
    chunk('IEND', new Uint8Array(0)),
  ]);
}

const rowBytesOf = (width: number, colorType: number, bitDepth: number) =>
  Math.ceil((width * bitDepth * CHANNELS[colorType]!) / 8);

/** Scanlines of random samples; each row's filter byte from `filters` (cycled) or random 0–4 when 'random'. */
function rows(
  width: number,
  height: number,
  colorType: number,
  bitDepth: number,
  filters: number[] | 'random',
  seed: number,
) {
  const next = random(seed);
  const rb = rowBytesOf(width, colorType, bitDepth);
  const raw = new Uint8Array(height * (rb + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (rb + 1)] = filters === 'random' ? next() % 5 : filters[y % filters.length]!;
    for (let i = 1; i <= rb; i++) raw[y * (rb + 1) + i] = next();
  }
  return raw;
}

type Outcome = { ok: true; width: number; height: number; rgba: Uint8Array } | { ok: false; error: string };
async function outcome(run: () => Promise<DecodedImage>): Promise<Outcome> {
  try {
    const d = await run();
    return { ok: true, width: d.width, height: d.height, rgba: d.rgba };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
/** Both decoders on the same bytes: identical dimensions and RGBA bytes (in full), or the identical error. */
async function same(bytes: Uint8Array): Promise<Outcome> {
  const before = await outcome(() => originalDecodePng(bytes));
  const after = await outcome(() => decodePng(bytes));
  expect(after.ok).toBe(before.ok);
  if (before.ok && after.ok) {
    expect([after.width, after.height]).toEqual([before.width, before.height]);
    expect(after.rgba.length).toBe(before.width * before.height * 4);
    expect(Buffer.compare(Buffer.from(after.rgba), Buffer.from(before.rgba))).toBe(0);
  } else if (!before.ok && !after.ok) {
    expect(after.error).toBe(before.error);
  }
  return after;
}
const fullPalette = (depth: number, seed: number) => {
  const next = random(seed);
  return Uint8Array.from({ length: 3 * (1 << depth) }, next);
};

describe('PNG decoding is unchanged: every supported layout and filter (Phase 5.3-D2)', () => {
  const layouts: [string, number, number, { palette?: boolean; trns?: (seed: number) => Uint8Array }?][] = [
    ['grey 8', 0, 8],
    ['grey 8 + tRNS colour key', 0, 8, { trns: (s) => Uint8Array.of(0, random(s)()) }],
    ['RGB 8', 2, 8],
    [
      'RGB 8 + tRNS colour key',
      2,
      8,
      {
        trns: (s) => {
          const n = random(s);
          return Uint8Array.of(0, n(), 0, n(), 0, n());
        },
      },
    ],
    ['grey + alpha 8', 4, 8],
    ['RGBA 8', 6, 8],
    ['palette 1', 3, 1, { palette: true }],
    ['palette 2', 3, 2, { palette: true }],
    ['palette 4', 3, 4, { palette: true }],
    ['palette 8', 3, 8, { palette: true }],
    ['palette 2 + tRNS (partial alphas)', 3, 2, { palette: true, trns: () => Uint8Array.of(0, 7, 128) }],
    [
      'palette 8 + tRNS (partial alphas)',
      3,
      8,
      { palette: true, trns: (s) => Uint8Array.from({ length: 100 }, random(s)) },
    ],
  ];
  const sizes: [number, number][] = [
    [1, 1],
    [2, 1],
    [1, 3],
    [3, 2],
    [7, 5],
    [13, 4],
    [33, 3],
    [5, 17],
  ];
  const filterSets: (number[] | 'random')[] = [[0], [1], [2], [3], [4], [0, 1, 2, 3, 4], [4, 3, 2, 1, 0], 'random'];

  it.each(layouts)(
    '%s: all sizes × all filters, byte for byte the original decoder',
    async (_name, colorType, bitDepth, extra) => {
      let seed = colorType * 1000 + bitDepth;
      for (const [width, height] of sizes) {
        for (const filters of filterSets) {
          seed++;
          const bytes = await png({
            width,
            height,
            colorType,
            bitDepth,
            raw: rows(width, height, colorType, bitDepth, filters, seed),
            palette: extra?.palette ? fullPalette(bitDepth, seed) : undefined,
            trns: extra?.trns?.(seed),
            idats: seed % 3 === 0 ? 3 : 1,
          });
          const result = await same(bytes);
          expect(result.ok).toBe(true);
        }
      }
    },
  );

  it('Paeth and Average ties (constant and stepped rows), every row filter, every colour type', async () => {
    for (const [colorType, bitDepth] of [
      [0, 8],
      [2, 8],
      [4, 8],
      [6, 8],
      [3, 4],
    ] as const) {
      const width = 9;
      const height = 6;
      const rb = rowBytesOf(width, colorType, bitDepth);
      for (const pattern of [
        () => 100,
        (i: number) => (i % 3) * 5,
        (i: number, y: number) => (y * 3 + (i >> 1)) & 255,
      ]) {
        for (const f of [0, 1, 2, 3, 4]) {
          const raw = new Uint8Array(height * (rb + 1));
          for (let y = 0; y < height; y++) {
            raw[y * (rb + 1)] = f;
            for (let i = 1; i <= rb; i++) raw[y * (rb + 1) + i] = pattern(i, y);
          }
          const palette = colorType === 3 ? fullPalette(4, 9) : undefined;
          expect((await same(await png({ width, height, colorType, bitDepth, raw, palette }))).ok).toBe(true);
        }
      }
    }
  });

  it('alpha values 0, 1, 7, 8, 31, 32, 127, 128, 254, 255 (first and last pixels too), through every filter', async () => {
    const alphas = [0, 1, 7, 8, 31, 32, 127, 128, 254, 255];
    const width = alphas.length;
    for (const f of [0, 1, 2, 3, 4]) {
      // Filtered as an encoder would, so the decoded samples are exactly these RGBA values on every row.
      const samples = Array.from({ length: 3 }, (_, y) =>
        alphas.flatMap((a, x) => [x * 20 + y, 255 - x * 9, (x * 37 + y) & 255, a]),
      );
      const raw: number[] = [];
      samples.forEach((row, y) => {
        raw.push(f);
        row.forEach((v, i) => {
          const a = i >= 4 ? row[i - 4]! : 0;
          const up = y > 0 ? samples[y - 1]![i]! : 0;
          const c = y > 0 && i >= 4 ? samples[y - 1]![i - 4]! : 0;
          const p = a + up - c;
          const paeth =
            Math.abs(p - a) <= Math.abs(p - up) && Math.abs(p - a) <= Math.abs(p - c)
              ? a
              : Math.abs(p - up) <= Math.abs(p - c)
                ? up
                : c;
          raw.push((v - [0, a, up, (a + up) >> 1, paeth][f]!) & 255);
        });
      });
      const result = await same(await png({ width, height: 3, colorType: 6, bitDepth: 8, raw: Uint8Array.from(raw) }));
      expect(result.ok).toBe(true);
      if (result.ok) expect(Array.from(result.rgba)).toEqual(samples.flat());
    }
  });

  it('ancillary colour-management chunks (gAMA, iCCP, sRGB) are ignored as before, by the decoder and the upload check', async () => {
    const raw = rows(16, 16, 6, 8, 'random', 77);
    const extra = [
      { type: 'gAMA', data: Uint8Array.of(0, 1, 134, 160) },
      { type: 'sRGB', data: Uint8Array.of(0) },
      {
        type: 'iCCP',
        data: Uint8Array.of(...Array.from('icc', (c) => c.charCodeAt(0)), 0, 0, 120, 156, 3, 0, 0, 0, 0, 1),
      },
    ];
    const bytes = await png({ width: 16, height: 16, colorType: 6, bitDepth: 8, raw, extra });
    expect((await same(bytes)).ok).toBe(true);
    await expect(checkSignatureImage(bytes, 'image/png')).resolves.toMatchObject({ width: 16, height: 16 });
  });

  it('the largest signatures, 2000×600 RGB and RGBA with random filters, three IDAT chunks', async () => {
    for (const colorType of [2, 6]) {
      const bytes = await png({
        width: 2000,
        height: 600,
        colorType,
        bitDepth: 8,
        raw: rows(2000, 600, colorType, 8, 'random', 600 + colorType),
        idats: 3,
      });
      expect((await same(bytes)).ok).toBe(true);
    }
  });
});

describe('malformed or unsupported PNGs fail exactly as before (Phase 5.3-D2)', () => {
  const base = { width: 6, height: 4, colorType: 2, bitDepth: 8 };
  const valid = () => rows(6, 4, 2, 8, 'random', 5);

  it('truncated files, truncated or corrupt image data, too much or too little data: the same error', async () => {
    const good = await png({ ...base, raw: valid() });
    const cases: Uint8Array[] = [
      good.subarray(0, 40), // not even a whole IHDR
      good.subarray(0, good.length - 20), // the IDAT chunk cut
      await png({ ...base, raw: valid(), zlib: (z) => z.subarray(0, z.length - 4) }), // zlib stream truncated
      await png({ ...base, raw: valid(), zlib: (z) => z.map((v, i) => (i > 2 && i < 8 ? v ^ 0x55 : v)) }), // corrupt
      await png({ ...base, raw: rows(6, 5, 2, 8, 'random', 6) }), // one row too many
      await png({ ...base, raw: rows(6, 3, 2, 8, 'random', 7) }), // one row short
      Uint8Array.of(1, 2, 3, 4),
    ];
    for (const bytes of cases) expect((await same(bytes)).ok).toBe(false);
  });

  it('an invalid filter type (5, 255) on the first, a middle or the last row: the same error', async () => {
    for (const row of [0, 2, 3]) {
      for (const bad of [5, 255]) {
        const raw = valid();
        raw[row * (rowBytesOf(6, 2, 8) + 1)] = bad;
        const result = await same(await png({ ...base, raw }));
        expect(result).toEqual({ ok: false, error: 'png: scanline filter' });
      }
    }
  });

  it('palette faults: an index beyond the palette, a missing PLTE; odd tRNS uses are handled as before', async () => {
    const raw = rows(6, 4, 3, 8, [0], 8); // indexes 0–255
    expect(
      await same(
        await png({ width: 6, height: 4, colorType: 3, bitDepth: 8, raw, palette: Uint8Array.of(1, 2, 3, 4, 5, 6) }),
      ),
    ).toEqual({ ok: false, error: 'png: palette index' });
    expect(await same(await png({ width: 6, height: 4, colorType: 3, bitDepth: 8, raw }))).toEqual({
      ok: false,
      error: 'png: bit depth',
    });
    // tRNS on RGBA, a too-short colour key, a tRNS longer than the palette: accepted or refused exactly as before.
    await same(
      await png({
        width: 6,
        height: 4,
        colorType: 6,
        bitDepth: 8,
        raw: rows(6, 4, 6, 8, 'random', 9),
        trns: Uint8Array.of(1, 2),
      }),
    );
    await same(await png({ width: 6, height: 4, colorType: 2, bitDepth: 8, raw: valid(), trns: Uint8Array.of(0, 9) }));
    await same(
      await png({
        width: 6,
        height: 4,
        colorType: 3,
        bitDepth: 2,
        raw: rows(6, 4, 3, 2, 'random', 10),
        palette: fullPalette(2, 1),
        trns: Uint8Array.from({ length: 40 }, random(3)),
      }),
    );
  });

  it('unsupported colour types and bit depths, interlacing, other methods, bad or excessive dimensions: the same error', async () => {
    const cases: Png[] = [
      { ...base, colorType: 1, raw: valid() },
      { ...base, colorType: 5, raw: valid() },
      { ...base, colorType: 7, raw: valid() },
      { ...base, bitDepth: 16, raw: rows(6, 4, 2, 16, 'random', 11) },
      { ...base, colorType: 0, bitDepth: 4, raw: rows(6, 4, 0, 4, 'random', 12) },
      { ...base, colorType: 3, bitDepth: 3, raw: valid(), palette: fullPalette(2, 1) },
      { ...base, raw: valid(), ihdr: { interlace: 1 } },
      { ...base, raw: valid(), ihdr: { compression: 1 } },
      { ...base, raw: valid(), ihdr: { filter: 1 } },
      { ...base, width: 0, raw: valid() },
      { ...base, height: 0, raw: valid() },
      { ...base, width: 2001, height: 1000, raw: valid() },
    ];
    for (const o of cases) expect((await same(await png(o))).ok).toBe(false);
  });

  it('a decompression bomb (far more data than the dimensions): the same error, never decoded', async () => {
    const raw = new Uint8Array(4 * 1024 * 1024); // zero rows with filter 0, ~170× the 6×4 image
    expect(await same(await png({ ...base, raw }))).toMatchObject({ ok: false });
  });

  it('chunk-level faults are refused by the upload check (signatureImage.ts), not by the decoder, as before', async () => {
    const raw = rows(16, 16, 6, 8, 'random', 13);
    const good = await png({ width: 16, height: 16, colorType: 6, bitDepth: 8, raw });
    const badCrc = good.slice();
    badCrc[29] = badCrc[29]! ^ 1; // the IHDR CRC
    const late = concat([
      good.subarray(0, good.length - 12),
      chunk('PLTE', Uint8Array.of(1, 2, 3)),
      good.subarray(good.length - 12),
    ]);
    const critical = await png({
      width: 16,
      height: 16,
      colorType: 6,
      bitDepth: 8,
      raw,
      extra: [{ type: 'ABCD', data: Uint8Array.of(1) }],
    });
    const apng = await png({
      width: 16,
      height: 16,
      colorType: 6,
      bitDepth: 8,
      raw,
      extra: [{ type: 'acTL', data: new Uint8Array(8) }],
    });
    for (const bytes of [badCrc, late, critical, apng]) await same(bytes); // the decoder alone: unchanged behaviour
    await expect(checkSignatureImage(badCrc, 'image/png')).rejects.toMatchObject({ code: 'signature.invalid_image' });
    await expect(checkSignatureImage(late, 'image/png')).rejects.toMatchObject({ code: 'signature.invalid_image' });
    await expect(checkSignatureImage(critical, 'image/png')).rejects.toMatchObject({
      code: 'signature.unsupported_image',
    });
    await expect(checkSignatureImage(apng, 'image/png')).rejects.toMatchObject({ code: 'signature.unsupported_image' });
  });
});
