#!/usr/bin/env node
/**
 * Safety check of the Interactive Admin Demo build (`npm run build:demo`, docs/admin-demo.md). Fails (exit 1) unless
 * dist-demo/ is a plain static site with synthetic data only and no way to reach a real service:
 * - no Pages Functions, `_worker.js` or `_routes.json` (nothing can proxy to the API);
 * - the demo Content-Security-Policy in the page and in `_headers`, and no Google Fonts or other external links;
 * - no production host, API path of the real services, certificate verification, or secret-looking value;
 * - every e-mail address in the bundle on a reserved `.example` domain;
 * - the demo code itself present (fail-closed `apiRequest` and the network guard).
 * This is the static half of the check; the runtime half is the browser test in docs/admin-demo.md.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, process.argv[2] ?? 'dist-demo');
const failures = [];
const fail = (message) => failures.push(message);

if (!existsSync(join(out, 'index.html'))) {
  console.error('check-demo-build: dist-demo/index.html is missing. Run `npm run build:demo`.');
  process.exit(1);
}

// 1. A static site only.
for (const name of ['_worker.js', '_routes.json', 'functions']) {
  if (existsSync(join(out, name))) fail(`${name} must not be in the demo build`);
}

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else files.push(path);
  }
})(out);
const textFiles = files.filter((f) => /\.(html|js|mjs|css|json|txt|map)$|_headers$/.test(f));
if (files.some((f) => f.endsWith('.map'))) fail('source maps must not be in the demo build');

// 2. The policy is in place, and the page links nothing from another origin.
const html = readFileSync(join(out, 'index.html'), 'utf8');
const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
for (const directive of [
  "default-src 'self'",
  "script-src 'self'",
  "connect-src 'self' blob: data:",
  "frame-src 'none'",
]) {
  if (!csp.includes(directive)) fail(`index.html CSP lacks "${directive}"`);
}
if (/https?:\/\//.test(csp)) fail('index.html CSP allows another origin');
for (const match of html.matchAll(/<(script|link)\b[^>]*\b(src|href)="([^"]+)"/g)) {
  if (/^(https?:)?\/\//.test(match[3]))
    fail(`index.html loads an external ${match[1]}: ${match[3]}`);
}
const headers = existsSync(join(out, '_headers'))
  ? readFileSync(join(out, '_headers'), 'utf8')
  : '';
if (
  !headers.includes('Interactive Admin Demo') ||
  !headers.includes(`Content-Security-Policy: ${csp}`)
) {
  fail('_headers is not the demo policy');
}

// 3. Nothing that points at a real service or looks like a secret.
const forbidden = [
  [/progineer-ims\.pages\.dev/i, 'production site host'],
  [/\.workers\.dev/i, 'Workers host'],
  [/\bims-api\b/, 'production Worker name'],
  [/neon\.tech|postgres(ql)?:\/\//i, 'database connection'],
  [/r2\.cloudflarestorage\.com|r2\.dev/i, 'R2 storage host'],
  [/smtp\.|gmail\.com/i, 'mail server'],
  [/certificate-verification|\/api\/public\//, 'certificate verification API'],
  [/\/hr\/signature/, 'HR signature API'],
  [/accounts\.google\.com\/o\/oauth2|oauth2\.googleapis\.com/, 'Google OAuth endpoint'],
  [/apps\.googleusercontent\.com/, 'Google OAuth client id'],
  [
    /GOCSPX-|-----BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|sk_live_|xox[bp]-/,
    'secret-looking value',
  ],
  [/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./, 'JSON Web Token'],
];
const emails = new Set();
for (const file of textFiles) {
  const text = readFileSync(file, 'utf8');
  const name = relative(out, file);
  for (const [pattern, label] of forbidden) {
    if (pattern.test(text)) fail(`${name}: contains a ${label} (${pattern})`);
  }
  for (const match of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g))
    emails.add(match[0]);
}
const realEmails = [...emails].filter(
  (e) => !/\.example$/i.test(e) && !/\.(js|css|png|svg|ttf|woff2?)$/i.test(e),
);
if (realEmails.length)
  fail(`e-mail addresses not on a reserved .example domain: ${realEmails.length} found`);

// 4. The demo build really is the demo (its fail-closed guard is compiled in).
const js = textFiles
  .filter((f) => f.endsWith('.js'))
  .map((f) => readFileSync(f, 'utf8'))
  .join('\n');
for (const marker of ['Demo mode: network request blocked', 'demo.admin@company.example']) {
  if (!js.includes(marker)) fail(`the demo code is missing from the bundle ("${marker}")`);
}

if (failures.length) {
  console.error(`check-demo-build: FAILED (${failures.length})`);
  for (const message of failures) console.error(`  - ${message}`);
  process.exit(1);
}
console.log(
  `check-demo-build: OK (${files.length} files, ${textFiles.length} scanned, ${emails.size} e-mail addresses, all .example)`,
);
