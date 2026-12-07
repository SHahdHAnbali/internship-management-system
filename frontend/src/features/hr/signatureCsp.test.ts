import headers from '../../../public/_headers?raw';

/**
 * The HR signature preview (hrApi.signatureImageUrl) shows the private image through a `blob:` object URL, which the
 * site's Content-Security-Policy must allow for images ('self' does not cover the blob: scheme); jsdom does not enforce
 * CSP, so the policy itself is checked here. Every other directive stays exactly as it was.
 */
const csp = /^\s*Content-Security-Policy:\s*(.+)$/m.exec(headers)?.[1] ?? '';
const directives = new Map(
  csp
    .split(';')
    .map((d) => d.trim().split(/\s+/))
    .filter((parts) => parts[0])
    .map(([name, ...sources]) => [name!, sources.join(' ')]),
);

describe('site Content-Security-Policy (public/_headers)', () => {
  it('allows blob: images for the HR signature preview', () => {
    expect(directives.get('img-src')).toBe("'self' data: blob:");
  });

  it('keeps every other directive unchanged', () => {
    expect(Object.fromEntries([...directives].filter(([name]) => name !== 'img-src'))).toEqual({
      'default-src': "'self'",
      'script-src': "'self' https://accounts.google.com/gsi/client",
      'style-src':
        "'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/style",
      'font-src': "'self' https://fonts.gstatic.com",
      'frame-src': 'https://accounts.google.com/gsi/',
      'connect-src': "'self' https://accounts.google.com/gsi/",
      'frame-ancestors': "'none'",
      'base-uri': "'self'",
      'form-action': "'self'",
      'object-src': "'none'",
    });
  });
});
