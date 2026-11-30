import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderRoutes } from '../../test/render';
import { SignaturePage } from './SignaturePage';
import {
  browserImageApis,
  prepareSignaturePng,
  SIGNATURE_LIMITS,
  SignatureFileError,
  type BrowserImageApis,
  type PngCanvas,
} from './signatureFile';
import { testPng } from './testPng';

/**
 * C8 / D2: the browser-side preparation of a signature (PNG as it is; JPEG and WebP decoded and converted to PNG).
 * jsdom has no image decoder or canvas: the browser features are **mocked** here (an injected or stubbed
 * `createImageBitmap` and canvas), so these tests check the logic and the limits, not a real browser's decoding.
 */
afterEach(() => vi.unstubAllGlobals());

const png = testPng;
const jpeg = (w: number, h: number, frame = true) =>
  new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe1,
    0x00,
    0x04,
    0x00,
    0x00, // an APP1 (EXIF) segment before the frame
    ...(frame
      ? [
          0xff,
          0xc0,
          0x00,
          0x11,
          0x08,
          h >> 8,
          h & 255,
          w >> 8,
          w & 255,
          0x03,
          1,
          0x22,
          0,
          2,
          0x11,
          1,
          3,
          0x11,
          1,
        ]
      : []),
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0x12,
    0x34,
    0xff,
    0xd9,
  ]);
const webp = (w: number, h: number) => {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  const body = [
    0x2f,
    bits & 255,
    (bits >> 8) & 255,
    (bits >> 16) & 255,
    (bits >>> 24) & 255,
    0,
    0,
    0,
    0,
    0,
  ];
  const chunk = [...'VP8L'].map((c) => c.charCodeAt(0)).concat([body.length, 0, 0, 0], body);
  const riff = [...'WEBP'].map((c) => c.charCodeAt(0)).concat(chunk);
  return new Uint8Array(
    [...'RIFF'].map((c) => c.charCodeAt(0)).concat([riff.length, 0, 0, 0], riff),
  );
};
const file = (bytes: Uint8Array<ArrayBuffer>, type: string, name = 'signature') =>
  new File([bytes], name, { type });

/** Mocked browser features: a bitmap of the given decoded size, a canvas producing a PNG of `output` bytes. */
function fakeApis(
  decoded: { width: number; height: number } | Error | DOMException,
  output: (w: number, h: number) => Blob | null = (w, h) =>
    new Blob([png(w, h, 100)], { type: 'image/png' }),
) {
  const log = { decoded: 0, closed: 0, released: 0, canvases: [] as [number, number][], drawn: 0 };
  const apis: BrowserImageApis = {
    decode: async () => {
      log.decoded++;
      if (!('width' in decoded)) throw decoded; // a DOMException is not an Error in jsdom
      return { ...decoded, close: () => void log.closed++ } as unknown as ImageBitmap;
    },
    canvas: (w, h): PngCanvas => {
      log.canvases.push([w, h]);
      return {
        draw: () => (log.drawn++, true),
        toPng: async () => output(w, h),
        release: () => void log.released++,
      };
    },
  };
  return { apis, log };
}
const problem = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    return error instanceof SignatureFileError ? error.problem : String(error);
  }
};

describe('signature preparation in the browser (C8, D2; mocked browser features)', () => {
  it('a valid PNG is uploaded as it is: decoded only to check it, never re-encoded', async () => {
    const { apis, log } = fakeApis({ width: 300, height: 100 });
    const picked = file(png(300, 100), 'image/png');
    expect(await prepareSignaturePng(picked, apis)).toBe(picked);
    expect(log).toMatchObject({ decoded: 1, closed: 1, canvases: [] });
    // A PNG picked with a wrong type label is still sent as image/png (the server checks the bytes).
    const relabelled = await prepareSignaturePng(
      file(png(300, 100), 'application/octet-stream'),
      apis,
    );
    expect(relabelled.type).toBe('image/png');
  });

  it('a JPEG is decoded and converted 1:1 to PNG; the bitmap and canvas are released', async () => {
    const { apis, log } = fakeApis({ width: 400, height: 120 });
    const out = await prepareSignaturePng(file(jpeg(400, 120), 'image/jpeg'), apis);
    expect(out.type).toBe('image/png');
    expect(log.canvases).toEqual([[400, 120]]); // same size: no scaling, cropping or stretching
    expect(log).toMatchObject({ decoded: 1, drawn: 1, closed: 1, released: 1 });
  });

  it('EXIF orientation: the decoded (rotated) size is used for the canvas and checked against the PNG produced', async () => {
    const { apis, log } = fakeApis({ width: 120, height: 400 }); // a 400 × 120 JPEG rotated by its EXIF orientation
    const out = await prepareSignaturePng(file(jpeg(400, 120), 'image/jpeg'), apis);
    expect(out.type).toBe('image/png');
    expect(log.canvases).toEqual([[120, 400]]);
    // The real browser decoder is asked to apply the orientation and keep alpha unpremultiplied (transparent WebP).
    const createImageBitmap = vi.fn(async () => ({ width: 1, height: 1, close() {} }));
    vi.stubGlobal('createImageBitmap', createImageBitmap);
    await browserImageApis().decode!(new Blob([]));
    expect(createImageBitmap).toHaveBeenCalledWith(expect.any(Blob), {
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
    });
  });

  it('a WebP (transparent) is converted to PNG (which keeps the alpha channel)', async () => {
    const { apis, log } = fakeApis({ width: 256, height: 64 });
    const out = await prepareSignaturePng(file(webp(256, 64), 'image/webp'), apis);
    expect(out.type).toBe('image/png');
    expect(log.canvases).toEqual([[256, 64]]);
  });

  it('unsupported or unreadable files are refused before any decoding', async () => {
    const { apis, log } = fakeApis({ width: 100, height: 40 });
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(await problem(prepareSignaturePng(file(svg, 'image/svg+xml'), apis))).toBe(
      'unsupportedType',
    );
    expect(
      await problem(
        prepareSignaturePng(file(new TextEncoder().encode('GIF89a'), 'image/gif'), apis),
      ),
    ).toBe('unsupportedType');
    // A JPEG renamed .png (its bytes decide), and a JPEG whose header has no frame.
    expect(await problem(prepareSignaturePng(file(jpeg(100, 40, false), 'image/jpeg'), apis))).toBe(
      'invalidImage',
    );
    expect(log.decoded).toBe(0);
  });

  it('corrupt or undecodable images, and an interrupted decoding, are refused', async () => {
    for (const error of [new Error('EncodingError'), new DOMException('aborted', 'AbortError')]) {
      const { apis } = fakeApis(error);
      expect(await problem(prepareSignaturePng(file(jpeg(100, 40), 'image/jpeg'), apis))).toBe(
        'invalidImage',
      );
    }
  });

  it('limits from the header, before decoding or a canvas: dimensions and the 2,000,000-pixel bound', async () => {
    const { apis, log } = fakeApis({ width: 100, height: 40 });
    expect(await problem(prepareSignaturePng(file(jpeg(10, 100), 'image/jpeg'), apis))).toBe(
      'dimensions',
    );
    expect(await problem(prepareSignaturePng(file(jpeg(5000, 100), 'image/jpeg'), apis))).toBe(
      'dimensions',
    );
    expect(await problem(prepareSignaturePng(file(webp(2000, 1001), 'image/webp'), apis))).toBe(
      'tooManyPixels',
    );
    expect(await problem(prepareSignaturePng(file(png(15, 40), 'image/png'), apis))).toBe(
      'dimensions',
    );
    expect(log.decoded).toBe(0);
    expect(log.canvases).toEqual([]);
  });

  it('a PNG with a broken structure is refused before decoding (a bad CRC, truncated, data after IEND)', async () => {
    const { apis, log } = fakeApis({ width: 300, height: 100 });
    const good = png(300, 100, 40);
    const badCrc = good.slice();
    badCrc[40] = badCrc[40]! ^ 0xff;
    const truncated = good.slice(0, good.length - 6);
    const trailing = new Uint8Array([...good, 1, 2, 3]);
    for (const bytes of [badCrc, truncated, trailing]) {
      expect(await problem(prepareSignaturePng(file(bytes, 'image/png'), apis))).toBe(
        'invalidImage',
      );
    }
    expect(log.decoded).toBe(0);
  });

  it('a PNG the browser cannot decode, or whose decoded size differs from its header, is not sent', async () => {
    const broken = fakeApis(new Error('EncodingError'));
    expect(await problem(prepareSignaturePng(file(png(300, 100), 'image/png'), broken.apis))).toBe(
      'invalidImage',
    );
    const mismatch = fakeApis({ width: 299, height: 100 });
    expect(
      await problem(prepareSignaturePng(file(png(300, 100), 'image/png'), mismatch.apis)),
    ).toBe('invalidImage');
    expect(mismatch.log).toMatchObject({ closed: 1, canvases: [] });
    // Without a decoder in the browser, the PNG is sent as it is and the server's validation decides.
    const picked = file(png(300, 100), 'image/png');
    expect(await prepareSignaturePng(picked, { canvas: () => null })).toBe(picked);
  });

  it('a PNG over 512 KB, as picked or as converted from a small JPEG, is refused', async () => {
    const { apis } = fakeApis({ width: 300, height: 100 });
    expect(
      await problem(
        prepareSignaturePng(file(png(300, 100, SIGNATURE_LIMITS.maxBytes), 'image/png'), apis),
      ),
    ).toBe('tooLarge');
    const big = fakeApis(
      { width: 300, height: 100 },
      (w, h) => new Blob([png(w, h, SIGNATURE_LIMITS.maxBytes)], { type: 'image/png' }),
    );
    expect(await problem(prepareSignaturePng(file(jpeg(300, 100), 'image/jpeg'), big.apis))).toBe(
      'tooLarge',
    );
    expect(big.log).toMatchObject({ closed: 1, released: 1 });
  });

  it('a failed, empty or mismatching canvas output, or no decoder in this browser, is refused', async () => {
    const cases: [ReturnType<typeof fakeApis>, string][] = [
      [fakeApis({ width: 300, height: 100 }, () => null), 'decodeUnsupported'],
      [
        fakeApis({ width: 300, height: 100 }, () => new Blob([], { type: 'image/png' })),
        'decodeUnsupported',
      ],
      [
        fakeApis(
          { width: 300, height: 100 },
          () => new Blob([png(300, 100)], { type: 'image/jpeg' }),
        ),
        'decodeUnsupported',
      ],
      [
        fakeApis(
          { width: 300, height: 100 },
          () => new Blob([png(299, 100)], { type: 'image/png' }),
        ),
        'decodeUnsupported',
      ],
    ];
    for (const [fake, expected] of cases) {
      expect(
        await problem(prepareSignaturePng(file(jpeg(300, 100), 'image/jpeg'), fake.apis)),
      ).toBe(expected);
      expect(fake.log).toMatchObject({ closed: 1, released: 1 });
    }
    const noCanvas: BrowserImageApis = {
      ...fakeApis({ width: 300, height: 100 }).apis,
      canvas: () => null,
    };
    expect(await problem(prepareSignaturePng(file(jpeg(300, 100), 'image/jpeg'), noCanvas))).toBe(
      'decodeUnsupported',
    );
    expect(
      await problem(
        prepareSignaturePng(file(jpeg(300, 100), 'image/jpeg'), { canvas: () => null }),
      ),
    ).toBe('decodeUnsupported');
  });
});

describe('the signature page with the conversion (mocked browser features)', () => {
  const UPLOADED = {
    uploaded: true,
    contentType: 'image/png',
    sizeBytes: 1200,
    width: 300,
    height: 100,
    uploadedAt: '2026-11-30T10:00:00Z',
  };
  function api(initial: object) {
    const puts: Blob[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:own', revokeObjectURL: () => {} }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/hr/signature' && init?.method === 'PUT') {
          puts.push(init.body as Blob);
          return new Response(JSON.stringify(UPLOADED), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === '/api/hr/signature') {
          return new Response(JSON.stringify(puts.length ? UPLOADED : initial), {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === '/api/hr/signature/image') return new Response(new Uint8Array([1, 2, 3]));
        return new Response('{}', { status: 404 });
      }),
    );
    return puts;
  }
  /** Stubs the browser's decoder and OffscreenCanvas (jsdom has neither). */
  function stubBrowser(decoded: { width: number; height: number } | null) {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        if (!decoded) throw new Error('EncodingError');
        return { ...decoded, close() {} };
      }),
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        width: number;
        height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { drawImage() {} };
        }
        async convertToBlob() {
          return new Blob([png(this.width, this.height, 50)], { type: 'image/png' });
        }
      },
    );
  }
  const render = () =>
    renderRoutes([{ path: '/hr/signature', element: <SignaturePage /> }], { url: '/hr/signature' });

  it('a JPEG is converted and exactly one PNG is uploaded; status and preview are refreshed', async () => {
    const puts = api({ uploaded: false });
    stubBrowser({ width: 400, height: 120 });
    render();
    const user = userEvent.setup();
    await user.upload(
      await screen.findByLabelText('hr.signature.file'),
      file(jpeg(400, 120), 'image/jpeg', 's.jpg'),
    );
    await user.click(screen.getByRole('button', { name: 'hr.signature.upload' }));
    expect(await screen.findByText('hr.signature.saved')).toBeInTheDocument();
    expect(puts).toHaveLength(1);
    expect(puts[0]!.type).toBe('image/png');
    expect(await screen.findByRole('img', { name: 'hr.signature.previewAlt' })).toBeInTheDocument();
  });

  it('a failed conversion sends nothing, explains why, and leaves the current signature as it was', async () => {
    const puts = api(UPLOADED);
    stubBrowser(null); // the browser cannot decode the file
    render();
    const user = userEvent.setup({ applyAccept: false }); // the picker filter can be bypassed: the bytes decide
    await screen.findByRole('img', { name: 'hr.signature.previewAlt' });
    await user.upload(
      screen.getByLabelText('hr.signature.file'),
      file(jpeg(400, 120), 'image/jpeg', 's.jpg'),
    );
    await user.click(screen.getByRole('button', { name: 'hr.signature.replace' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('hr.signature.errors.invalidImage');
    expect(puts).toEqual([]);
    expect(screen.getByRole('img', { name: 'hr.signature.previewAlt' })).toBeInTheDocument(); // still the old one
    await user.upload(
      screen.getByLabelText('hr.signature.file'),
      file(new TextEncoder().encode('GIF89a'), 'image/gif'),
    );
    await user.click(screen.getByRole('button', { name: 'hr.signature.replace' }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('hr.signature.errors.unsupportedType'),
    );
    expect(puts).toEqual([]);
  });

  it('the button is disabled while preparing and uploading: a double click sends once', async () => {
    const puts = api({ uploaded: false });
    stubBrowser({ width: 400, height: 120 });
    render();
    const user = userEvent.setup();
    await user.upload(
      await screen.findByLabelText('hr.signature.file'),
      file(jpeg(400, 120), 'image/jpeg', 's.jpg'),
    );
    const button = screen.getByRole('button', { name: 'hr.signature.upload' });
    await user.dblClick(button);
    expect(await screen.findByText('hr.signature.saved')).toBeInTheDocument();
    expect(puts).toHaveLength(1);
  });
});
