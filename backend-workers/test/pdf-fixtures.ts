/**
 * Synthetic PDFs shaped like Chrome's (Phase 5.1.1-B, 5.1.2-Fix): A4, one embedded font, and images written as Chrome
 * writes them, with real compressed streams: an image XObject of RGB (or grey) pixels with an SMask of its alpha, or a
 * JPEG passed through unchanged (DCTDecode); a content stream that flips the page as Chrome does (CSS pixels, y down)
 * and draws each image with `q w 0 0 -h x y cm /Gn gs /Xn Do Q`; every object at the byte offset its cross-reference
 * table gives, direct stream lengths, a trailer and startxref (as in Chrome's and Browser Run's PDFs). Options inject
 * the faults the parser tests need. Synthetic data only.
 */
export interface PdfImage {
  width: number;
  height: number;
  /** width × height × 4 (RGBA): written as RGB (or grey when `grey`) plus an SMask when any alpha is below 255. */
  rgba?: Uint8Array;
  grey?: boolean;
  /** A JPEG embedded as it is (DCTDecode). */
  jpeg?: Uint8Array;
  /** Where it is drawn, in CSS pixels from the page's top left; null: in the file but never drawn. */
  at?: { x: number; y: number; w: number; h: number } | null;
  /** The fill opacity of the drawing (ExtGState /ca); default 1. */
  opacity?: number;
  /** Draw it inside a Form XObject (Chrome sometimes does) instead of directly on the page. */
  inForm?: boolean;
  /** Replaces the image's compressed data (a decompression bomb, corrupt or truncated data). */
  data?: Uint8Array;
  /** Writes these Width and Height in its dictionary instead of the real ones. */
  declared?: { width: number; height: number };
}

export interface PdfOptions {
  orientation?: 'landscape' | 'portrait';
  pages?: number;
  images?: PdfImage[];
  font?: boolean;
  /** After every other object, an uncompressed stream whose bytes spell a fake image object `100 0 obj …`. */
  spoofInStream?: boolean;
  /** Bytes of padding (spaces) added to the page's content stream before it is compressed. */
  contentPadding?: number;
  /** Extra Form XObjects drawn on the page, each with a content stream of this many padding bytes. */
  paddedForms?: number[];
}

export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Opaque RGBA filled with one colour. */
export function solid(width: number, height: number, rgba: [number, number, number, number]): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) out.set(rgba, i);
  return out;
}

const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0) & 255);

export async function buildPdf(options: PdfOptions = {}): Promise<Uint8Array> {
  const orientation = options.orientation ?? 'landscape';
  const [pw, ph] = orientation === 'landscape' ? [841.92, 595.92] : [595.92, 841.92];
  const objects = new Map<number, Uint8Array[]>();
  const obj = (id: number, dict: string, stream?: Uint8Array) => {
    objects.set(
      id,
      stream
        ? [
            latin1(`${id} 0 obj\n${dict.replace(/>>\s*$/, `/Length ${stream.length} >>`)}\nstream\n`),
            stream,
            latin1('\nendstream\nendobj\n'),
          ]
        : [latin1(`${id} 0 obj\n${dict}\nendobj\n`)],
    );
  };
  const xobjects: string[] = [];
  const states: string[] = [];
  const ops: string[] = ['q .75 0 0 -.75 0 ' + ph + ' cm'];
  let id = 100;
  for (const [i, image] of (options.images ?? []).entries()) {
    const imageId = id++;
    const size = image.declared ?? { width: image.width, height: image.height };
    let dict: string;
    let data: Uint8Array;
    if (image.jpeg) {
      dict = `<< /Type /XObject /Subtype /Image /Width ${size.width} /Height ${size.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>`;
      data = image.jpeg;
    } else {
      const rgba = image.rgba ?? solid(image.width, image.height, [0, 0, 0, 255]);
      const n = image.width * image.height;
      const colour = new Uint8Array(n * (image.grey ? 1 : 3));
      const alpha = new Uint8Array(n);
      let translucent = false;
      for (let p = 0; p < n; p++) {
        if (image.grey) colour[p] = rgba[p * 4]!;
        else colour.set(rgba.subarray(p * 4, p * 4 + 3), p * 3);
        alpha[p] = rgba[p * 4 + 3]!;
        if (alpha[p]! < 255) translucent = true;
      }
      let smask = '';
      if (translucent) {
        const maskId = id++;
        obj(
          maskId,
          `<< /Type /XObject /Subtype /Image /Width ${size.width} /Height ${size.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode >>`,
          await deflate(alpha),
        );
        smask = ` /SMask ${maskId} 0 R`;
      }
      dict = `<< /Type /XObject /Subtype /Image /Width ${size.width} /Height ${size.height} /ColorSpace /${image.grey ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8${smask} /Filter /FlateDecode >>`;
      data = image.data ?? (await deflate(colour));
    }
    obj(imageId, dict, data);
    const gsId = id++;
    obj(gsId, `<< /Type /ExtGState /ca ${image.opacity ?? 1} /CA 1 >>`);
    states.push(`/G${i} ${gsId} 0 R`);
    if (image.at === null) {
      xobjects.push(`/X${i} ${imageId} 0 R`); // listed, never drawn
      continue;
    }
    const at = image.at ?? { x: 100, y: 400, w: Math.min(image.width, 240), h: Math.min(image.height, 48) };
    if (image.inForm) {
      const formId = id++;
      obj(
        formId,
        `<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Matrix [1 0 0 1 0 0] /Resources << /XObject << /X${i} ${imageId} 0 R >> >> /Filter /FlateDecode >>`,
        await deflate(latin1(`/X${i} Do`)),
      );
      xobjects.push(`/F${i} ${formId} 0 R`);
      ops.push(`q ${at.w} 0 0 -${at.h} ${at.x} ${at.y + at.h} cm /G${i} gs /F${i} Do Q`);
    } else {
      xobjects.push(`/X${i} ${imageId} 0 R`);
      ops.push(`q ${at.w} 0 0 -${at.h} ${at.x} ${at.y + at.h} cm /G${i} gs /X${i} Do Q`);
    }
  }
  for (const [i, padding] of (options.paddedForms ?? []).entries()) {
    const formId = id++;
    obj(
      formId,
      '<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Filter /FlateDecode >>',
      await deflate(latin1(' '.repeat(padding))),
    );
    xobjects.push(`/P${i} ${formId} 0 R`);
    ops.push(`/P${i} Do`);
  }
  ops.push('BT /F1 12 Tf (Synthetic certificate) Tj ET', 'Q', ' '.repeat(options.contentPadding ?? 0));
  const resources = `<< /Font << /F1 4 0 R >> /XObject << ${xobjects.join(' ')} >> /ExtGState << ${states.join(' ')} >> >>`;
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const pages = options.pages ?? 1;
  obj(2, `<< /Type /Pages /Count ${pages} >>`);
  for (let p = 0; p < pages; p++) {
    obj(
      3 + p * 10,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources ${resources} /Contents 30 0 R >>`,
    );
  }
  obj(4, '<< /Type /Font /Subtype /TrueType /BaseFont /AAAAAA+NotoSerif-Bold /FontDescriptor 5 0 R >>');
  obj(5, `<< /Type /FontDescriptor${options.font === false ? '' : ' /FontFile2 6 0 R'} >>`);
  obj(6, '<< >>', latin1('x'.repeat(900)));
  obj(30, '<< /Filter /FlateDecode >>', await deflate(latin1(ops.join('\n'))));
  if (options.spoofInStream) {
    // Object-like bytes inside a stream: never an object of the file (a parser searching the text would take them).
    const fake =
      '\n100 0 obj\n<< /Type /XObject /Subtype /Image /Width 9 /Height 9 /BitsPerComponent 8 /Length 4 >>\nstream\nxxxx\nendstream\nendobj\n' +
      '\n3 0 obj\n<< /Type /Page /MediaBox [0 0 10 10] /Contents 999 0 R >>\nendobj\n';
    obj(id++, '<< >>', latin1(fake));
  }

  // Serialize in id order, every offset recorded for the cross-reference table.
  const parts: Uint8Array[] = [latin1('%PDF-1.4\n')];
  let offset = parts[0]!.length;
  const offsets = new Map<number, number>();
  for (const key of [...objects.keys()].sort((a, b) => a - b)) {
    offsets.set(key, offset);
    for (const part of objects.get(key)!) {
      parts.push(part);
      offset += part.length;
    }
  }
  const size = Math.max(...objects.keys()) + 1;
  const xref = [`xref\n0 ${size}\n0000000000 65535 f \n`];
  for (let n = 1; n < size; n++) {
    const at = offsets.get(n);
    xref.push(at === undefined ? '0000000000 65535 f \n' : `${String(at).padStart(10, '0')} 00000 n \n`);
  }
  parts.push(latin1(`${xref.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`));
  const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of parts) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
