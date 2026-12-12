/**
 * Sharing a certificate on LinkedIn (R33, AD-75 C22, owner decisions 2026-12-12): only a user-initiated LinkedIn post of
 * the certificate's public verification page, through LinkedIn's share link. No LinkedIn API, OAuth, profile
 * certification ("Add to profile") or automatic post.
 *
 * The only address ever shared is the approved public URL (C13), as the API gives it for the certificate: it must be
 * exactly `https://progineer-ims.pages.dev/c/<code>` with a well-formed verification code, so neither the browser's own
 * origin (a local or preview site), a PDF link nor anything else can be shared. Anything else gives no share link.
 */
export const CERTIFICATE_URL_BASE = 'https://progineer-ims.pages.dev/c/';

/** The verification code's form (26 characters, Crockford base 32, as the API issues it). */
const VERIFICATION_CODE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function linkedInShareUrl(certificate: { code: string; url: string }): string | null {
  const { code, url } = certificate;
  if (!VERIFICATION_CODE.test(code) || url !== `${CERTIFICATE_URL_BASE}${code}`) return null;
  return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`;
}
