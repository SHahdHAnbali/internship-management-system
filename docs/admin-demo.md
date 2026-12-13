# Interactive Admin Demo

A static build of the real IMS Admin pages with **synthetic data only** and **no network access to any service**.
It reuses Admin Preview Mode ([admin-preview.md](admin-preview.md)): the same pages, components and in-memory mock
data. Status: local only, not deployed, not linked from the README.

## Run it locally (from `frontend/`, Node 22)

```bash
npm run build:demo     # tsc + vite build --mode demo → dist-demo/, then scripts/check-demo-build.mjs
npm run preview:demo   # serves dist-demo/ on http://localhost:4300 (no /api proxy)
```

The site opens as the fictional Admin "Demo Admin" (`demo.admin@company.example`) on `/admin/fields`. Every change
(fields, criteria, roles, departments, settings, certificate template) lives in browser memory; a reload restores the
sample data. Signing out shows the public homepage; a reload signs the demo Admin in again.

## Isolation (fail closed, three layers)

1. **`apiRequest`** (`src/lib/api.ts`): in the `demo` mode a request the mock does not answer throws a 503
   `api_unavailable` and never calls `fetch`. The mock answers only `/api/admin/*` (synthetic store),
   `GET /api/auth/me` and `POST /api/auth/sign-out` (fictional session, no token or cookie).
2. **Browser guard** (`src/preview/demoNetworkGuard.ts`): `fetch` and `XMLHttpRequest` may only GET the demo's own
   static files (`/assets/`, `/i18n/`, `/fonts/`, `/brand/`, `/favicon.ico`, `blob:`, `data:`); `WebSocket`,
   `EventSource` and `sendBeacon` are disabled. This covers direct `fetch` calls such as the HR signature image.
3. **Content-Security-Policy** (`vite.config.ts`, in the page and in `dist-demo/_headers`): `default-src 'self'`, no
   other origin for scripts, styles, fonts, images, frames or connections. Google Fonts are removed from the page (the
   Arabic font is served from `public/fonts`); the certificate designer's font loader is off in the demo.

The demo build also leaves out the public certificate verification page and the Trainee, Employee and HR areas
(`src/routes.tsx`), so their code is not in `dist-demo/`. In every other build the `demo` branches are constant
`false` and removed: the production bundle is byte-identical to the build without the demo.

## Checks

- `scripts/check-demo-build.mjs` (run by `build:demo`): no Functions, `_worker.js` or `_routes.json`; the demo CSP in the
  page and `_headers`; no external links; no production host, API path of the real services, certificate
  verification, Google OAuth value or secret-looking string; every e-mail address on a `.example` domain. Run against
  the production build (`node scripts/check-demo-build.mjs dist`) it fails, as it should.
- `src/preview/demo.test.tsx` and `demoNetworkGuard.test.ts`: demo-only activation, fail-closed requests, the synthetic
  session, blocked direct fetch/XHR/WebSocket/EventSource, reset on reload, Admin navigation, the field dialog, the
  English and Arabic banner, and the excluded routes.
- A real-browser smoke test (headless Chrome over the DevTools protocol, recording every request) is the runtime half
  of the check; it is a local script, not part of the repository.

## Limitations

- Admin only. The accepted trainees, the monthly and fields reports and the audit log are derived from invented
  records (`src/features/admin/preview/adminPreviewRecords.ts`, dated relative to today); changes made in the demo are
  added to the audit log as the demo Admin. The audit log pages by 10 (the API by 50) so Load More can be tried.
- Certificate designer fonts other than the app's own fall back to system fonts (no Google Fonts).
- The sign-in page cannot sign in (Google and the trainee code are refused); reload to return as the demo Admin.

## Future deployment (not done; needs the owner's approval)

A **separate** static Cloudflare Pages project (never `progineer-ims`): upload `dist-demo/` only, with no Functions,
no service binding, no secrets, no environment variables. Deploy from a directory that has no `functions/` folder and
no `wrangler.toml` (e.g. `dist-demo/` itself), because `frontend/` holds the production project's Functions and
configuration.

## Removing the demo

The demo is the `demo` Vite mode and nothing else. To remove it, revert the demo changes (listed in the change that
added this file) and delete `dist-demo/`. The Admin Preview Mode and the production build are unaffected.
