import { inflateAtMost, inflateExactly } from './pngPixels';

/**
 * Phase 5.1.1-B: the images a certificate PDF actually **draws**, where, and how opaque. Chrome (Browser Run) writes the
 * page's object dictionaries uncompressed (pdfCheck.ts relies on that too), its content stream Flate-compressed, and
 * each painted image as an image XObject: PNG pixels losslessly (FlateDecode RGB or grey, 8 bits, with an SMask holding
 * the alpha), a JPEG passed through unchanged (DCTDecode). This reads the objects, the page's resources and content
 * stream, and interprets only what placement needs: q, Q, cm, gs (the fill opacity /ca) and Do, into Form XObjects (up
 * to 4 deep). An image only present in the file, never drawn, is not reported. Anything it cannot read throws: the
 * caller refuses the PDF rather than trusting it.
 *
 * Phase 5.1.2-Fix (F2): the objects are read only where the file's cross-reference table says they start (a classic
 * table, as Chrome and Browser Run write it), never by searching the text, so bytes inside a stream are never taken for
 * an object; each stream's direct /Length must end exactly at `endstream`. An xref stream, an object stream, an
 * incremental update (/Prev) or an indirect /Length is refused as unsupported. (F3): every inflation is bounded while it
 * runs: a content stream to CONTENT_STREAM_MAX, all of a page's content streams together to CONTENT_TOTAL_MAX, and an
 * image to exactly what its dimensions allow (at most MAX_IMAGE_PIXELS, the signature limit).
 */
/** A content stream's largest inflated size: a real certificate page measured about 20 KB (Browser Run, 2026-12-06). */
export const CONTENT_STREAM_MAX = 1024 * 1024;
/** All the content streams of a page (the page and its Form XObjects) together. */
export const CONTENT_TOTAL_MAX = 4 * 1024 * 1024;
/** The largest image whose pixels are decoded: the HR signature limit (2,000,000 pixels; at most 6 MB of RGB). */
export const MAX_IMAGE_PIXELS = 2_000_000;
/** Objects in a certificate PDF: Browser Run writes about 70. */
const MAX_OBJECTS = 100_000;
export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface DrawnImage {
  width: number;
  height: number;
  filter: string | null;
  /** The image's own stream, as stored (a JPEG's bytes for DCTDecode). */
  stream: Uint8Array;
  hasMask: boolean;
  /** Where it lands on the page, in PDF points (y up). */
  box: Box;
  /** The fill opacity in effect when drawn (ExtGState /ca), 0 to 1. */
  opacity: number;
  /** RGBA pixels (8 bits, not premultiplied) for a FlateDecode image of 1 or 3 channels; null otherwise. */
  pixels(): Promise<Uint8Array | null>;
}

interface PdfObject {
  dict: string;
  stream: Uint8Array | null;
}

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

const fail = (why: string): never => {
  throw new Error(`pdf: ${why}`);
};

function readObjects(bytes: Uint8Array, text: string): Map<string, PdfObject> {
  // startxref → the cross-reference table → each object at its recorded byte offset.
  const tail = text.slice(-1024);
  const start = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!start) fail('no cross-reference table');
  let at = Number(start![1]);
  if (!text.startsWith('xref', at)) fail('unsupported cross-reference (not a classic table)');
  at += 4;
  const offsets = new Map<string, number>();
  const line = /\s*(\d+)\s+(\d+)\s*?\r?\n|\s*trailer\b/y;
  for (;;) {
    line.lastIndex = at;
    const section = line.exec(text);
    if (!section) fail('malformed cross-reference table');
    if (!section![1]) {
      at = line.lastIndex;
      break;
    }
    const first = Number(section![1]);
    const count = Number(section![2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first + count > MAX_OBJECTS)
      fail('cross-reference size');
    at = line.lastIndex;
    for (let i = 0; i < count; i++) {
      const entry = /^(\d{10}) (\d{5}) ([nf])[ \r\n]{2}/.exec(text.slice(at, at + 20));
      if (!entry) fail('malformed cross-reference entry');
      if (entry![3] === 'n') offsets.set(String(first + i), Number(entry![1]));
      at += 20;
    }
  }
  while (/\s/.test(text[at] ?? '')) at++;
  if (!text.startsWith('<<', at)) fail('malformed trailer');
  const trailer = text.slice(at, balanced(text, at));
  if (value(trailer, 'Prev') !== null || value(trailer, 'XRefStm') !== null) fail('unsupported incremental update');

  const objects = new Map<string, PdfObject>();
  for (const [id, offset] of offsets) {
    const header = /(\d+)\s+(\d+)\s+obj\b/y;
    header.lastIndex = offset;
    const m = header.exec(text);
    if (!m || m[1] !== id) fail('malformed object at its cross-reference offset');
    at = header.lastIndex;
    while (/\s/.test(text[at] ?? '')) at++;
    let dict = '';
    if (text.startsWith('<<', at)) {
      const end = balanced(text, at);
      dict = text.slice(at, end);
      at = end;
    }
    if (/\/Type\s*\/(ObjStm|XRef)\b/.test(dict)) fail('unsupported object or cross-reference stream');
    let stream: Uint8Array | null = null;
    const after = /^\s*stream\r?\n/.exec(text.slice(at, at + 16));
    if (after) {
      const begin = at + after[0].length;
      const lengthValue = value(dict, 'Length');
      if (lengthValue === null || !/^\d+$/.test(lengthValue)) fail('stream length (missing or indirect)');
      const length = Number(lengthValue);
      if (begin + length > bytes.length) fail('stream length beyond the file');
      // Chrome writes an end-of-line before endstream (as the PDF specification recommends): required, so that a length
      // one byte too long (the end-of-line swallowed as data) is refused too.
      if (!/^(\r\n|\n|\r)endstream\b/.test(text.slice(begin + length, begin + length + 12)))
        fail('stream length does not end at endstream');
      stream = bytes.subarray(begin, begin + length);
    }
    objects.set(id, { dict, stream });
  }
  return objects;
}

/** The index just after the dictionary starting at `at` ("<<"), nested dictionaries and strings included. */
function balanced(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text.startsWith('<<', i)) {
      depth++;
      i++;
    } else if (text.startsWith('>>', i)) {
      depth--;
      i++;
      if (depth === 0) return i + 1;
    } else if (text[i] === '(') {
      i = skipString(text, i);
    }
  }
  return fail('unbalanced dictionary');
}

function skipString(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return i;
  }
  return text.length;
}

/** A top-level entry of a dictionary's text: a reference, a number, a name, an array or a nested dictionary. */
function value(dict: string, key: string): string | null {
  const inner = dict.startsWith('<<') ? dict.slice(2, -2) : dict;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (inner.startsWith('<<', i) || c === '[') {
      depth++;
      if (c !== '[') i++;
      continue;
    }
    if (inner.startsWith('>>', i) || c === ']') {
      depth--;
      if (c !== ']') i++;
      continue;
    }
    if (c === '(') {
      i = skipString(inner, i);
      continue;
    }
    if (depth !== 0 || c !== '/') continue;
    const name = /^\/([^\s/<>[\]()]+)/.exec(inner.slice(i))![1]!;
    if (name !== key) {
      i += name.length;
      continue;
    }
    let start = i + 1 + name.length;
    while (/\s/.test(inner[start] ?? '')) start++;
    if (inner.startsWith('<<', start)) return inner.slice(start, balanced(inner, start));
    if (inner[start] === '[') return inner.slice(start, inner.indexOf(']', start) + 1);
    return /^(\d+\s+\d+\s+R|[-+]?[\d.]+|\/[^\s/<>[\]()]+)/.exec(inner.slice(start))?.[1] ?? null;
  }
  return null;
}

const refId = (v: string | null) => (v ? (/^(\d+)\s+\d+\s+R$/.exec(v)?.[1] ?? null) : null);

/** A dictionary entry that may be inline or an indirect reference. */
function dictOf(objects: Map<string, PdfObject>, v: string | null): string {
  if (!v) return '';
  const id = refId(v);
  return id ? (objects.get(id)?.dict ?? '') : v;
}

/** The name → object id entries of a resource sub-dictionary (/XObject, /ExtGState). */
function names(dict: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of dict.matchAll(/\/([^\s/<>[\]()]+)\s+(\d+)\s+\d+\s+R/g)) out.set(m[1]!, m[2]!);
  return out;
}

/** A content stream's text, inflated within the per-stream cap and the page's remaining total (`budget`). */
async function content(obj: PdfObject, budget: { left: number }): Promise<string> {
  if (!obj.stream) return '';
  const filter = value(obj.dict, 'Filter');
  const cap = Math.min(CONTENT_STREAM_MAX, budget.left);
  let data: Uint8Array;
  if (filter === '/FlateDecode') {
    try {
      data = await inflateAtMost(obj.stream, cap);
    } catch {
      return fail('content stream (beyond its limit, or corrupt)');
    }
  } else if (filter === null) {
    if (obj.stream.length > cap) fail('content stream beyond its limit');
    data = obj.stream;
  } else return fail(`content filter ${filter}`);
  budget.left -= data.length;
  return new TextDecoder('latin1').decode(data);
}

/** Content-stream tokens: numbers, names and operators (strings, arrays, dictionaries and inline images skipped). */
function* tokens(text: string): Generator<string> {
  const re =
    /\s*(?:(\/[^\s/<>[\]()]*)|([-+]?(?:\d+\.?\d*|\.\d+))|(\()|(<<|>>|\[|\]|<[0-9A-Fa-f\s]*>)|([A-Za-z'"*]+)|(%[^\r\n]*)|(.))/gy;
  for (let m = re.exec(text); m && m[0] !== ''; m = re.exec(text)) {
    if (m[3]) {
      re.lastIndex = skipString(text, m.index + m[0].indexOf('(')) + 1;
      yield '()';
    } else if (m[5] === 'BI') {
      const end = text.indexOf('EI', re.lastIndex);
      re.lastIndex = end < 0 ? text.length : end + 2;
    } else if (m[1] || m[2] || m[5]) yield (m[1] ?? m[2] ?? m[5])!;
  }
}

/** A PDF's objects as its cross-reference table gives them (F2). Throws on anything outside the supported subset. */
export interface ParsedPdf {
  objects: Map<string, PdfObject>;
}

export function parsePdf(bytes: Uint8Array): ParsedPdf {
  return { objects: readObjects(bytes, new TextDecoder('latin1').decode(bytes)) };
}

const typeOf = (o: PdfObject) => value(o.dict, 'Type');

/**
 * The structural facts pdfCheck.ts verifies, from the parsed objects only (F2: never from text that could lie inside a
 * stream): the page objects, the first page's MediaBox, whether a font program is embedded, and the fonts' names.
 */
export function pdfStructure(parsed: ParsedPdf): {
  pages: number;
  mediaBox: Box | null;
  embeddedFont: boolean;
  fonts: string[];
} {
  const all = [...parsed.objects.values()];
  const pages = all.filter((o) => typeOf(o) === '/Page');
  const media = pages[0]
    ? /\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/.exec(value(pages[0].dict, 'MediaBox') ?? '')
    : null;
  const fonts = all
    .filter((o) => typeOf(o) === '/Font')
    .map((o) => value(o.dict, 'BaseFont'))
    .filter((name): name is string => !!name)
    .map((name) => name.slice(1).replace(/^[A-Z]{6}\+/, ''));
  return {
    pages: pages.length,
    mediaBox: media ? { x0: Number(media[1]), y0: Number(media[2]), x1: Number(media[3]), y1: Number(media[4]) } : null,
    embeddedFont: all.some(
      (o) =>
        typeOf(o) === '/FontDescriptor' &&
        ['FontFile', 'FontFile2', 'FontFile3'].some((k) => value(o.dict, k) !== null),
    ),
    fonts: [...new Set(fonts)],
  };
}

export async function drawnImages(input: Uint8Array | ParsedPdf): Promise<{ page: Box; drawn: DrawnImage[] }> {
  const { objects } = input instanceof Uint8Array ? parsePdf(input) : input;
  const page = [...objects.values()].find((o) => typeOf(o) === '/Page');
  if (!page) fail('no page');
  const media = /\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/.exec(value(page!.dict, 'MediaBox') ?? '');
  if (!media) fail('no page size');
  const box: Box = { x0: Number(media![1]), y0: Number(media![2]), x1: Number(media![3]), y1: Number(media![4]) };
  const contents = value(page!.dict, 'Contents');
  const ids = contents?.startsWith('[')
    ? [...contents.matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => m[1]!)
    : [refId(contents)];
  if (ids.length === 0 || ids.some((id) => !id || !objects.get(id))) fail('no content stream');
  const budget = { left: CONTENT_TOTAL_MAX };
  let pageContent = '';
  for (const id of ids) pageContent += (await content(objects.get(id!)!, budget)) + '\n';

  const drawn: DrawnImage[] = [];
  const run = async (stream: string, resources: string, start: Matrix, opacityIn: number, depth: number) => {
    const xobjects = names(dictOf(objects, value(resources, 'XObject')));
    const states = names(dictOf(objects, value(resources, 'ExtGState')));
    const stack: { m: Matrix; opacity: number }[] = [];
    let m = start;
    let opacity = opacityIn;
    const operands: string[] = [];
    for (const token of tokens(stream)) {
      if (/^[-+]?(\d|\.)/.test(token) || token.startsWith('/') || token === '()') {
        operands.push(token);
        continue;
      }
      if (token === 'q') stack.push({ m, opacity });
      else if (token === 'Q') ({ m, opacity } = stack.pop() ?? { m, opacity });
      else if (token === 'cm' && operands.length >= 6) {
        m = multiply(operands.slice(-6).map(Number) as Matrix, m);
      } else if (token === 'gs' && operands.length >= 1) {
        const state = objects.get(states.get(operands.at(-1)!.slice(1)) ?? '');
        const ca = state ? value(state.dict, 'ca') : null;
        if (ca !== null) opacity = opacityIn * Number(ca);
      } else if (token === 'Do' && operands.length >= 1) {
        const id = xobjects.get(operands.at(-1)!.slice(1));
        const x = id ? objects.get(id) : undefined;
        if (x && /\/Subtype\s*\/Image\b/.test(x.dict) && x.stream) drawn.push(image(objects, x, m, opacity));
        else if (x && /\/Subtype\s*\/Form\b/.test(x.dict) && depth < 4) {
          const matrix = /\[\s*([-\d.\s]+)\]/
            .exec(value(x.dict, 'Matrix') ?? '')?.[1]
            ?.trim()
            .split(/\s+/)
            .map(Number);
          const formMatrix = matrix?.length === 6 ? (matrix as Matrix) : IDENTITY;
          await run(
            await content(x, budget),
            dictOf(objects, value(x.dict, 'Resources')),
            multiply(formMatrix, m),
            opacity,
            depth + 1,
          );
        }
      }
      operands.length = 0;
    }
  };
  await run(pageContent, dictOf(objects, value(page!.dict, 'Resources')), IDENTITY, 1, 0);
  return { page: box, drawn };
}

function image(objects: Map<string, PdfObject>, x: PdfObject, m: Matrix, opacity: number): DrawnImage {
  const width = Number(value(x.dict, 'Width'));
  const height = Number(value(x.dict, 'Height'));
  const filter = value(x.dict, 'Filter')?.slice(1) ?? null;
  const mask = objects.get(refId(value(x.dict, 'SMask')) ?? '');
  const corners = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ].map(([u, v]) => [m[0] * u! + m[2] * v! + m[4], m[1] * u! + m[3] * v! + m[5]] as const);
  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  return {
    width,
    height,
    filter,
    stream: x.stream!,
    hasMask: !!mask,
    box: { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) },
    opacity,
    async pixels() {
      if (filter !== 'FlateDecode' || value(x.dict, 'BitsPerComponent') !== '8') return null;
      // Phase 5.1.2 review: what is displayed must be exactly what is decoded here. A /Decode array (inverted or remapped
      // colours) or a referenced SMask that is missing, not Flate-compressed or unreadable: not trusted (never written by
      // Chrome or Browser Run; never taken as opaque).
      if (value(x.dict, 'Decode') !== null) return null;
      const masked = value(x.dict, 'SMask') !== null;
      if (masked && !(mask && mask.stream && value(mask.dict, 'Filter') === '/FlateDecode')) return null;
      // F3: decoded only within the signature limit, never more than its dimensions allow (checked before inflating).
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return null;
      if (width > MAX_IMAGE_PIXELS || height > MAX_IMAGE_PIXELS || width * height > MAX_IMAGE_PIXELS) return null;
      const n = width * height;
      let colour: Uint8Array;
      let alpha: Uint8Array | null = null;
      try {
        colour = await inflateAtMost(x.stream!, n * 3);
        if (masked) alpha = await inflateExactly(mask!.stream!, n);
      } catch {
        return null; // beyond its dimensions (a bomb), corrupt or truncated
      }
      const channels = colour.length / n;
      if (channels !== 1 && channels !== 3) return null;
      const rgba = new Uint8Array(n * 4);
      for (let p = 0; p < n; p++) {
        if (channels === 1) rgba[p * 4] = rgba[p * 4 + 1] = rgba[p * 4 + 2] = colour[p]!;
        else {
          // Phase 5.3-D1: indexed copies (the same bytes as a per-pixel subarray + set, without a view per pixel).
          rgba[p * 4] = colour[p * 3]!;
          rgba[p * 4 + 1] = colour[p * 3 + 1]!;
          rgba[p * 4 + 2] = colour[p * 3 + 2]!;
        }
        rgba[p * 4 + 3] = alpha ? alpha[p]! : 255;
      }
      return rgba;
    },
  };
}
