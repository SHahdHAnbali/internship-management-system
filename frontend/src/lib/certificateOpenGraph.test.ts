import {
  API_TIMEOUT_MS,
  certificatePage,
  openGraphTags,
  previewFor,
  type PageDependencies,
} from './certificateOpenGraph';

/**
 * The `/c/:code` link preview (owner decisions OG-1 to OG-6): a generic preview only for a Public, Valid certificate;
 * every other case (Invalid, Private, unknown, malformed, any failure) is the page's own HTML, unchanged.
 */
const CODE = '3J8Q0M2XKZ7P4T9C1V6W5R8N0B';
const URL_ = `https://progineer-ims.pages.dev/c/${CODE}`;
const INDEX =
  '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="UTF-8" /><title>IMS</title>' +
  '<script type="module" crossorigin src="/assets/index-abc.js"></script>' +
  '<link rel="stylesheet" crossorigin href="/assets/index-abc.css"></head><body><div id="root"></div></body></html>';
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};
const valid = (language: string = 'en') => ({
  state: 'valid',
  code: CODE,
  url: URL_,
  issuedAt: '2026-12-01T07:00:00Z',
  language,
});

function deps(verify: PageDependencies['verify']): PageDependencies & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    page: async () =>
      new Response(INDEX, {
        status: 200,
        headers: {
          ...SECURITY,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(INDEX.length),
          ETag: '"abc"',
        },
      }),
    verify: (code, signal) => {
      asked.push(code);
      return verify(code, signal);
    },
    inject: injectByString,
  };
}
/** Stands in for HTMLRewriter (Pages runtime only): the tags at the end of `<head>`. */
function injectByString(page: Response, tags: string): Response {
  const stream = new ReadableStream({
    async start(controller) {
      controller.enqueue(
        new TextEncoder().encode((await page.text()).replace('</head>', `${tags}</head>`)),
      );
      controller.close();
    },
  });
  return new Response(stream, page);
}
const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
  );
const render = async (code: string, verify: PageDependencies['verify']) => {
  const d = deps(verify);
  const response = await certificatePage(code, d);
  return { response, html: await response.text(), asked: d.asked };
};
const ogTags = (html: string) =>
  Object.fromEntries(
    [...html.matchAll(/<meta (?:property|name)="([^"]+)" content="([^"]*)" \/>/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );

describe('certificate link preview: Public and Valid (OG-1 to OG-3)', () => {
  it('English: generic title, description, canonical URL, shared image, website type', async () => {
    const { response, html, asked } = await render(CODE, () => json(valid('en')));
    expect(asked).toEqual([CODE]);
    expect(response.status).toBe(200);
    expect(ogTags(html)).toEqual({
      'og:type': 'website',
      'og:url': URL_,
      'og:title': 'Verified Training Certificate — ProGineer Technologies',
      'og:description':
        'This is a verified training certificate issued by ProGineer Technologies. Open the link to confirm its authenticity and current status on the official verification page.',
      'og:image': 'https://progineer-ims.pages.dev/brand/certificate-og.png',
      'og:image:secure_url': 'https://progineer-ims.pages.dev/brand/certificate-og.png',
      'og:image:type': 'image/png',
      'og:image:width': '1200',
      'og:image:height': '627',
      'og:image:alt': 'ProGineer Technologies training certificate',
      'og:locale': 'en_US',
      'twitter:card': 'summary_large_image',
    });
    // The page itself is intact: its scripts, styles and root; the tags are in <head>, once each.
    expect(html).toContain(
      '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
    );
    expect(html).toContain('<link rel="stylesheet" crossorigin href="/assets/index-abc.css">');
    expect(html).toContain('<div id="root"></div>');
    expect(html.indexOf('og:title')).toBeLessThan(html.indexOf('</head>'));
    expect(html.match(/og:title/g)).toHaveLength(1);
  });

  it('Arabic: the certificate language decides the texts, never the browser or crawler', async () => {
    const { html } = await render(CODE, () => json(valid('ar')));
    expect(ogTags(html)).toMatchObject({
      'og:title': 'شهادة تدريب موثّقة — ProGineer Technologies',
      'og:description':
        'هذه شهادة تدريب موثّقة صادرة عن ProGineer Technologies. افتح الرابط للتحقق من صحة الشهادة وحالتها الحالية عبر صفحة التحقق الرسمية.',
      'og:locale': 'ar_AR',
      'og:url': URL_,
    });
  });

  it.each(['en', 'ar'])(
    '%s: the description has at least 100 characters (LinkedIn)',
    async (lang) => {
      const { html } = await render(CODE, () => json(valid(lang)));
      expect(ogTags(html)['og:description'].length).toBeGreaterThanOrEqual(100);
    },
  );

  it('an unexpected language falls back to English', () => {
    expect(previewFor(CODE, valid('fr'))).toEqual({
      url: URL_,
      language: 'en',
      certificateImage: false,
    });
  });

  it('carries nothing personal: no code in the texts, no name, date, grade, id or token', async () => {
    const { html } = await render(CODE, () =>
      json({
        ...valid(),
        traineeName: 'Lina Haddad',
        grade: 'Excellent',
        id: 'c1',
        token: 'secret',
      }),
    );
    const tags = ogTags(html);
    for (const [key, value] of Object.entries(tags)) {
      if (key !== 'og:url') expect(value).not.toContain(CODE);
    }
    expect(html).not.toMatch(/Lina|Excellent|secret|2026-12-01|"c1"/);
  });
});

describe("certificate link preview: the certificate's own image (owner decision 2026-12-12)", () => {
  const CERT_IMAGE = `https://progineer-ims.pages.dev/api/public/certificate-verification/image?code=${CODE}&amp;v=2`; // as escaped in the HTML
  const GENERIC = 'https://progineer-ims.pages.dev/brand/certificate-og.png';

  it.each(['en', 'ar'])(
    '%s: the API says the image exists: og:image is the protected image endpoint',
    async (lang) => {
      const { html } = await render(CODE, () => json({ ...valid(lang), preview: true }));
      const tags = ogTags(html);
      expect(tags['og:image']).toBe(CERT_IMAGE);
      expect(tags['og:image:secure_url']).toBe(CERT_IMAGE);
      expect(tags['og:image:type']).toBe('image/png');
      expect(tags['og:image:width']).toBe('1200');
      expect(tags['og:image:height']).toBe('627');
      expect(tags['og:url']).toBe(URL_); // canonical URL unchanged
      expect(tags['og:title']).toBe(
        lang === 'ar'
          ? 'شهادة تدريب موثّقة — ProGineer Technologies'
          : 'Verified Training Certificate — ProGineer Technologies',
      );
    },
  );

  it.each([
    ['no flag (an earlier certificate)', valid()],
    ['preview false (no image yet, or it failed)', { ...valid(), preview: false }],
    ['a truthy non-boolean', { ...valid(), preview: 'true' }],
  ])('%s: the generic image, never an unavailable image URL', async (_name, answer) => {
    const { html } = await render(CODE, () => json(answer));
    expect(ogTags(html)['og:image']).toBe(GENERIC);
    expect(html).not.toContain('/certificate-verification/image');
  });

  it('the image URL carries only the validated code and the fixed version marker', () => {
    const tags = openGraphTags({ url: URL_, language: 'en', certificateImage: true });
    expect(tags).toContain(`content="${CERT_IMAGE}"`);
  });
});

describe('certificate link preview: fail closed (OG-4)', () => {
  const unchanged = async (code: string, verify: PageDependencies['verify']) => {
    const { response, html } = await render(code, verify);
    expect(response.status).toBe(200);
    expect(html).toBe(INDEX); // the page itself, byte for byte
    expect(html).not.toContain('og:');
  };

  it.each([
    ['Invalid (revoked)', () => json({ state: 'invalid', code: CODE })],
    [
      'Invalid even with a preview flag',
      () => json({ state: 'invalid', code: CODE, preview: true }),
    ],
    ['Private or unknown (one answer for both)', () => json({ state: 'unavailable' })],
    ['an unexpected state', () => json({ ...valid(), state: 'Valid' })],
    [
      'another certificate in the answer',
      () => json({ ...valid(), code: '7ZZZZZZZZZZZZZZZZZZZZZZZZZ' }),
    ],
    [
      'a non-canonical URL',
      () => json({ ...valid(), url: `https://preview.progineer-ims.pages.dev/c/${CODE}` }),
    ],
    ['a missing URL', () => json({ state: 'valid', code: CODE, language: 'en' })],
    ['a non-200 answer', () => json(valid(), 500)],
    ['a 404', () => json({ title: 'Not Found' }, 404)],
    ['malformed JSON', () => Promise.resolve(new Response('{not json', { status: 200 }))],
    ['an empty body', () => Promise.resolve(new Response('', { status: 200 }))],
    ['a network error', () => Promise.reject(new Error('down'))],
  ])('%s: the page unchanged, no preview', async (_name, verify) => {
    await unchanged(CODE, verify);
  });

  it.each(['not-a-code', '', 'x'.repeat(200), `${CODE.toLowerCase()}`, `${CODE}<script>`])(
    'malformed code %#: never asks the API, the page unchanged',
    async (code) => {
      const { html, asked } = await render(code, () => json(valid()));
      expect(asked).toEqual([]);
      expect(html).toBe(INDEX);
    },
  );

  it('a slow API: served without a preview after the timeout, never waiting longer', async () => {
    vi.useFakeTimers();
    try {
      const d = deps(() => new Promise<Response>(() => undefined));
      const pending = certificatePage(CODE, d);
      await vi.advanceTimersByTimeAsync(API_TIMEOUT_MS + 10);
      const response = await pending;
      expect(await response.text()).toBe(INDEX);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Private and unknown are indistinguishable: identical HTML and headers', async () => {
    const a = await render(CODE, () => json({ state: 'unavailable' }));
    const b = await render('7ZZZZZZZZZZZZZZZZZZZZZZZZZ', () => json({ state: 'unavailable' }));
    expect(a.html).toBe(b.html);
    expect([...a.response.headers]).toEqual([...b.response.headers]);
  });
});

describe('certificate link preview: headers and escaping', () => {
  it.each([
    ['with a preview', () => json(valid())],
    ['without one', () => json({ state: 'unavailable' })],
  ])(
    '%s: the page security headers are kept, never cached, no stale length or ETag',
    async (_n, verify) => {
      const { response } = await render(CODE, verify);
      for (const [name, value] of Object.entries(SECURITY)) {
        expect(response.headers.get(name)).toBe(value);
      }
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Content-Length')).toBeNull();
      expect(response.headers.get('ETag')).toBeNull();
    },
  );

  it('escapes every attribute value', () => {
    const tags = openGraphTags({
      url: 'https://x.test/"><script>alert(1)</script>&\'',
      language: 'en',
      certificateImage: false,
    });
    expect(tags).not.toContain('<script>');
    expect(tags).toContain(
      'content="https://x.test/&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&amp;&#39;"',
    );
  });
});
