import { CERTIFICATE_URL_BASE, linkedInShareUrl } from './linkedInShare';

/** R33 (AD-75 C22): the LinkedIn share link carries only the certificate's approved public URL, encoded once. */
const CODE = '3J8Q0M2XKZ7P4T9C1V6W5R8N0B';
const URL_OF = (code: string) => `https://progineer-ims.pages.dev/c/${code}`;

describe('linkedInShareUrl', () => {
  it('shares exactly the approved public verification URL, encoded once', () => {
    const link = linkedInShareUrl({ code: CODE, url: URL_OF(CODE) })!;
    expect(link).toBe(
      `https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fprogineer-ims.pages.dev%2Fc%2F${CODE}`,
    );
    const shared = new URL(link);
    expect(shared.origin).toBe('https://www.linkedin.com');
    expect([...shared.searchParams.keys()]).toEqual(['url']); // nothing else travels
    expect(shared.searchParams.get('url')).toBe(`${CERTIFICATE_URL_BASE}${CODE}`); // decodes to the exact URL
    expect(link).not.toMatch(/%25/); // never encoded twice
  });

  it.each([
    ['a local site', { code: CODE, url: `http://localhost:4200/c/${CODE}` }],
    [
      'a preview deployment',
      { code: CODE, url: `https://1e6dbcb6.progineer-ims.pages.dev/c/${CODE}` },
    ],
    ['the PDF', { code: CODE, url: `/api/public/certificate-verification/pdf?code=${CODE}` }],
    ['another certificate', { code: CODE, url: URL_OF('7ZZZZZZZZZZZZZZZZZZZZZZZZZ') }],
    ['extra data', { code: CODE, url: `${URL_OF(CODE)}?id=c1&token=x` }],
    ['a malformed code', { code: 'X7K2P9', url: URL_OF('X7K2P9') }],
    ['no code', { code: '', url: CERTIFICATE_URL_BASE }],
  ])('gives no link for %s', (_name, certificate) => {
    expect(linkedInShareUrl(certificate)).toBeNull();
  });
});
