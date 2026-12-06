/**
 * Phase 5.1.1-B: the pixels of a PNG signature version (RGBA, 8 bits per channel, not premultiplied), for the PDF check
 * to compare with the image Chrome painted (pdfCheck.ts). Exactly the subset a signature upload accepts
 * (domain/signatureImage.ts): not interlaced, 8-bit grey, RGB, grey + alpha or RGBA, or a palette of 1, 2, 4 or 8 bits;
 * plus tRNS (a palette's alphas or a colour key), which browsers apply. The output is bounded by the dimensions (a
 * signature has at most 2,000,000 pixels). Anything else throws: never a guess. No dependency: the runtime's own
 * DecompressionStream inflates the image data.
 */
export interface DecodedImage {
  width: number;
  height: number;
  /** width × height × 4 bytes: R, G, B, A. */
  rgba: Uint8Array;
}

const MAX_PIXELS = 2_000_000;
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/**
 * Inflates a zlib stream (FlateDecode) to at most `max` bytes: reading stops as soon as more would come, so no more than
 * `max` bytes are ever held (Phase 5.1.2-Fix, F3). Corrupt or truncated data, or a stream that does not end, throws.
 */
export async function inflateAtMost(data: Uint8Array, max: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(max) || max < 0) throw new Error('bad limit');
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const written = writer
    .write(data)
    .then(() => writer.close())
    .catch(() => undefined);
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel().catch(() => undefined);
        throw new Error('inflates beyond its limit');
      }
      chunks.push(value);
    }
  } finally {
    await written;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export async function inflateExactly(data: Uint8Array, expected: number): Promise<Uint8Array> {
  const stream = new DecompressionStream('deflate');
  const writer = stream.writable.getWriter();
  const written = writer
    .write(data)
    .then(() => writer.close())
    .catch(() => undefined);
  const reader = stream.readable.getReader();
  const out = new Uint8Array(expected);
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > expected) {
        await reader.cancel().catch(() => undefined);
        throw new Error('more data than the dimensions allow');
      }
      out.set(value, total);
      total += value.length;
    }
  } finally {
    await written;
  }
  if (total !== expected) throw new Error('less data than the dimensions need');
  return out;
}

export async function decodePng(b: Uint8Array): Promise<DecodedImage> {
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

  // Undo the scanline filters in place (the filter byte is kept at the start of each row). Phase 5.3-D2: one loop per
  // filter type, chosen once per row, with the same arithmetic as the single loop before (a = left, up = above, c = above
  // left, each 0 outside the image); None (0) leaves the row as it is, as adding a predictor of 0 did.
  for (let y = 0; y < height; y++) {
    const row = y * (rowBytes + 1);
    const prior = row - (rowBytes + 1);
    const filter = raw[row]!;
    if (filter > 4) fail('scanline filter');
    if (filter === 1) {
      for (let i = bpp + 1; i <= rowBytes; i++) raw[row + i] = (raw[row + i]! + raw[row + i - bpp]!) & 255;
    } else if (filter === 2) {
      if (y > 0) for (let i = 1; i <= rowBytes; i++) raw[row + i] = (raw[row + i]! + raw[prior + i]!) & 255;
    } else if (filter === 3) {
      for (let i = 1; i <= rowBytes; i++) {
        const a = i > bpp ? raw[row + i - bpp]! : 0;
        const up = y > 0 ? raw[prior + i]! : 0;
        raw[row + i] = (raw[row + i]! + ((a + up) >> 1)) & 255;
      }
    } else if (filter === 4) {
      for (let i = 1; i <= rowBytes; i++) {
        const a = i > bpp ? raw[row + i - bpp]! : 0;
        const up = y > 0 ? raw[prior + i]! : 0;
        const c = y > 0 && i > bpp ? raw[prior + i - bpp]! : 0;
        const p = a + up - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - c);
        raw[row + i] = (raw[row + i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c)) & 255;
      }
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
