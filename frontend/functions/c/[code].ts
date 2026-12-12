/**
 * Cloudflare Pages Function for `/c/:code`, the public certificate verification page: serves the SPA's own HTML, and
 * adds the Open Graph link preview only for a Public, Valid certificate (owner decisions OG-1 to OG-6, 2026-12-12; the
 * rules are in `src/lib/certificateOpenGraph.ts`). The certificate's state comes from the existing public verification
 * API through the `API` service binding (the same route the page itself calls); nothing else is read.
 */
import { certificatePage } from '../../src/lib/certificateOpenGraph';

interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

interface Env {
  API: Fetcher;
  ASSETS: Fetcher;
}

export const onRequest = ({
  request,
  env,
  params,
}: {
  request: Request;
  env: Env;
  params: { code?: string | string[] };
}): Promise<Response> => {
  if (request.method !== 'GET') return env.ASSETS.fetch(request);
  const code = typeof params.code === 'string' ? params.code : '';
  return certificatePage(code, {
    // The SPA's index.html from the static assets (never this Function again).
    page: () => env.ASSETS.fetch(new Request(new URL('/', request.url), { method: 'GET' })),
    verify: (value, signal) =>
      env.API.fetch(
        new Request(
          new URL(
            `/api/public/certificate-verification?code=${encodeURIComponent(value)}`,
            request.url,
          ),
          { method: 'GET', headers: { Accept: 'application/json' }, signal },
        ),
      ),
    inject: (page, tags) =>
      new HTMLRewriter()
        .on('head', { element: (head) => head.append(tags, { html: true }) })
        .transform(page),
  });
};
