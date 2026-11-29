import { BUNDLED_FONTS } from './bundled/fonts/index.generated';
import { DEFAULT_LOGO_PNG_BASE64 } from './bundled/logo.generated';

/**
 * Certificates Phase 2E: the static files a certificate PDF embeds. The whole font catalogue (18 families, weights 400
 * and 700, SIL Open Font License 1.1, see bundled/licenses) and the default company logo are bundled with the Worker as
 * generated modules (scripts/generate-certificate-fonts.mjs), already base64-encoded: generating a PDF reads nothing from
 * R2 or the internet for them and decodes nothing. English fonts carry their `latin` and `latin-ext` subsets, Arabic
 * fonts their `arabic` subset, each with its `unicode-range`. The files are never served to anyone: they are only
 * embedded, as fonts, in the PDF a certificate's own trainee receives.
 */
export interface CertificateFontFile {
  /** CSS `unicode-range` of this subset file. */
  unicodeRange: string;
  /** The WOFF2 file, base64. */
  base64: string;
}

export interface CertificateAssetSource {
  /** The subset files of a catalogue font at a weight, or null when the font or weight is not available. */
  font(id: string, weight: 400 | 700): readonly CertificateFontFile[] | null;
  /** The default ProGineer logo (PNG), base64, or null when not available. */
  defaultLogoPngBase64(): string | null;
}

const byId = new Map(BUNDLED_FONTS.map((font) => [font.id, font]));

export const BUNDLED_CERTIFICATE_ASSETS: CertificateAssetSource = {
  font(id, weight) {
    const files = byId.get(id)?.faces[weight];
    return files && files.length > 0 ? files : null;
  },
  defaultLogoPngBase64: () => DEFAULT_LOGO_PNG_BASE64,
};
