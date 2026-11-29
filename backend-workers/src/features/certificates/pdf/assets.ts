import { CertificatePdfError } from './errors';

/**
 * Certificates Phase 2D: the static files a certificate PDF embeds (fonts, the default company logo). They are read from
 * the private R2 bucket under `certificate-assets/` (never from the internet at render time), so the rendered page
 * makes no network request. Uploading them (the SIL OFL font files of the catalogue, weights 400 and 700, and the
 * ProGineer logo) is a setup step of the activation, not done in this phase.
 */
export interface CertificateAssetSource {
  /** The font file (WOFF2, WOFF, TTF or OTF) of a catalogue font id at a weight, or null when missing. */
  font(id: string, weight: 400 | 700): Promise<Uint8Array | null>;
  /** The default ProGineer logo (PNG), or null when missing. */
  defaultLogo(): Promise<Uint8Array | null>;
}

export const CERTIFICATE_ASSETS_PREFIX = 'certificate-assets/';
const FONT_ID = /^[a-z0-9-]{1,40}$/;

export class R2CertificateAssets implements CertificateAssetSource {
  constructor(private readonly bucket: R2Bucket) {}

  font(id: string, weight: 400 | 700): Promise<Uint8Array | null> {
    if (!FONT_ID.test(id)) throw new CertificatePdfError('assets.font_unavailable', 'font id');
    return this.#read(`${CERTIFICATE_ASSETS_PREFIX}fonts/${id}/${weight}`);
  }

  defaultLogo(): Promise<Uint8Array | null> {
    return this.#read(`${CERTIFICATE_ASSETS_PREFIX}brand/progineer-logo.png`);
  }

  async #read(key: string): Promise<Uint8Array | null> {
    const object = await this.bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }
}

/** The font format from the file's signature, or null when it is not a font file. */
export function fontFormat(bytes: Uint8Array): { mime: string; format: string } | null {
  const tag = String.fromCharCode(...bytes.subarray(0, 4));
  if (tag === 'wOF2') return { mime: 'font/woff2', format: 'woff2' };
  if (tag === 'wOFF') return { mime: 'font/woff', format: 'woff' };
  if (tag === 'OTTO') return { mime: 'font/otf', format: 'opentype' };
  if (tag === '\u0000\u0001\u0000\u0000' || tag === 'true') return { mime: 'font/ttf', format: 'truetype' };
  return null;
}
