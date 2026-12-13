// Checks the BUILT ims-certificate-issuer bundle (dist-issuer/issuer.js), not the TypeScript source: run after
// `wrangler deploy --dry-run --config wrangler.issuer.jsonc` (npm run build:issuer does). Offline, no Cloudflare service.
//
// Why: the issuer bundles the frontend's certificate renderer (CertificateView.tsx). Without an explicit JSX setting,
// esbuild compiled it with the classic `React.createElement` transform (frontend/tsconfig.json has no compilerOptions;
// its `jsx: react-jsx` lives in a referenced file esbuild does not follow), and `React` is never declared, so the first
// PDF failed with `ReferenceError: React is not defined`. The Vitest setup forces the automatic runtime, so the tests
// did not show it. Fixed by tsconfig.issuer.json; this check keeps it fixed.
//
// 1. Static: no `React.createElement` without a declared `React`; the automatic JSX runtime is used.
// 2. Runtime: the bundle is run, unchanged, in workerd (Miniflare, the issuer's compatibility date and flags): module
//    initialisation, the empty 404, C8 recorded as implemented, and a scheduled run with no configuration refused for
//    the operator's authorization (nothing runs by default). A copy with one appended test-only `export { … }` line (the
//    emitted code itself is byte-identical) renders a synthetic certificate to HTML with the bundled renderer.
// Nothing is deployed, no database or R2 is used, no Browser Run request is made.
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_readConfig } from 'wrangler';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUNDLE = resolve(ROOT, process.argv[2] ?? 'dist-issuer/issuer.js');
const config = unstable_readConfig({ config: join(ROOT, 'wrangler.issuer.jsonc') });
const source = readFileSync(BUNDLE, 'utf8');
const failures = [];
const fail = (message) => failures.push(message);

// ---------- 1. Static inspection ----------
const reactDeclared = /^(?:var|let|const|function|class)\s+React\b|^import\s[^;]*\bReact\b/m.test(source);
if (/\bReact\.createElement\(/.test(source) && !reactDeclared) {
  fail('classic JSX: React.createElement is called but React is never declared (expected the automatic JSX runtime)');
}
if (!/\.jsxs?\)\(/.test(source)) fail('the automatic JSX runtime (jsx/jsxs calls) is not in the bundle');

// The names the runtime check exports from the copy (esbuild may suffix a name with a number to avoid a clash).
const names = {};
for (const [key, pattern] of Object.entries({
  buildCertificateHtml: /^async function (buildCertificateHtml\d*)\(/m,
  validateSnapshot: /^function (validateSnapshot\d*)\(/m,
  defaultSettings: /^var (DEFAULT_CERTIFICATE_SETTINGS\d*) =/m,
  assets: /^var (BUNDLED_CERTIFICATE_ASSETS\d*) =/m,
  gate: /^var (HR_SIGNATURE_IMPLEMENTED\d*) =/m,
})) {
  const match = pattern.exec(source);
  if (match) names[key] = match[1];
  else fail(`${key} not found in the bundle`);
}

/** A synthetic 64 × 24 RGBA signature PNG (a dark stroke on transparency), with real CRCs. */
function signaturePngBase64() {
  const width = 64;
  const height = 24;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (Math.abs(y - 12 - Math.round(6 * Math.sin(x / 6))) <= 1)
        raw.writeUInt32BE(0x202020ff, y * (width * 4 + 1) + 1 + x * 4);
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

// ---------- 2. Runtime in workerd ----------
if (Object.keys(names).length === 5) {
  const dir = mkdtempSync(join(tmpdir(), 'ims-issuer-bundle-'));
  try {
    writeFileSync(join(dir, 'issuer.js'), source); // unchanged
    // The text modules wrangler emits next to the bundle (wrangler.issuer.jsonc `rules`: the two pdf.js build files of
    // the one-time historical preview), copied unchanged and loaded as Text, as they are uploaded with it.
    const textModules = readdirSync(dirname(BUNDLE)).filter((name) => /-pdf(\.worker)?\.min\.mjs$/.test(name));
    if (textModules.length !== 2)
      fail(`expected the 2 pdf.js text modules next to the bundle, found ${textModules.length}`);
    for (const name of textModules) copyFileSync(join(dirname(BUNDLE), name), join(dir, name));
    const exported = Object.entries(names)
      .map(([key, name]) => `${name} as __${key}`)
      .join(', ');
    writeFileSync(join(dir, 'issuer-exports.js'), `${source}\nexport { ${exported} };\n`);
    writeFileSync(join(dir, 'smoke.js'), smokeModule());
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        modulesRoot: dir,
        modules: [
          ...['smoke.js', 'issuer.js', 'issuer-exports.js'].map((name) => ({
            type: 'ESModule',
            path: join(dir, name),
          })),
          ...textModules.map((name) => ({ type: 'Text', path: join(dir, name) })),
        ],
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags,
      }),
    );
    try {
      const response = await mf.dispatchFetch('http://check.local/');
      const result = await response.json();
      if (!result.ok) fail(`runtime: ${result.error}`);
      else {
        if (result.fetchStatus !== 404) fail(`runtime: the issuer's fetch answered ${result.fetchStatus}, not 404`);
        if (result.gate !== true) fail('runtime: HR_SIGNATURE_IMPLEMENTED is not true in the bundle');
        if (!result.skippedWithoutAuthorization) {
          fail('runtime: a scheduled run with no configuration was not refused for operatorAuthorization');
        }
        for (const [check, ok] of Object.entries(result.html)) if (!ok) fail(`runtime: rendered HTML: ${check}`);
      }
    } finally {
      await mf.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  console.error(`Issuer bundle check FAILED (${BUNDLE}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(
  'Issuer bundle check passed: automatic JSX runtime; the built bundle initialises, renders and stays gated.',
);

/** The workerd module that runs the check (synthetic data only). */
function smokeModule() {
  return `
import issuer from './issuer.js';
import * as built from './issuer-exports.js';

const SIGNATURE = Uint8Array.from(atob('${signaturePngBase64()}'), (c) => c.charCodeAt(0));

export default {
  async fetch() {
    try {
      const fetchStatus = (await issuer.fetch(new Request('http://issuer.local/'))).status;
      // A scheduled run with no configuration: refused by the fail-closed gates (logged), nothing else happens.
      const logs = [];
      const log = console.log;
      console.log = (line) => logs.push(String(line));
      const waits = [];
      try {
        issuer.scheduled({ cron: '5 3,21,22 * * *' }, {}, { waitUntil: (p) => waits.push(p) });
        await Promise.all(waits);
      } finally {
        console.log = log;
      }
      const skipped = logs.map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .find((l) => l && l.message === 'Certificate operations skipped');
      // The bundled renderer, on a synthetic certificate (Arabic, Elegant, landscape).
      const settings = structuredClone(built.__defaultSettings);
      settings.layout.preset = 'elegant';
      settings.layout.orientation = 'landscape';
      const snapshot = {
        certificateId: crypto.randomUUID(),
        language: 'ar',
        settings,
        data: {
          traineeName: 'متدرب تجريبي', university: 'جامعة تجريبية', field: 'تطوير الويب',
          startDate: '2026-07-01', endDate: '2026-08-31', agreedHours: 240,
          finalMentorName: 'مرشد تجريبي', grade: 'VeryGood', mentorComment: 'تعليق تجريبي.',
        },
        logo: null,
        signature: { contentType: 'image/png', bytes: SIGNATURE },
        verification: { modules: Array.from({ length: 21 }, (_, y) => Array.from({ length: 21 }, (_, x) => (x + y) % 3 === 0)) },
      };
      const html = await built.__buildCertificateHtml(snapshot, built.__validateSnapshot(snapshot), built.__assets);
      return Response.json({
        ok: true,
        fetchStatus,
        gate: built.__gate,
        skippedWithoutAuthorization: !!skipped && Array.isArray(skipped.missing) && skipped.missing.includes('operatorAuthorization'),
        html: {
          'is a document': html.startsWith('<!DOCTYPE html>') || html.startsWith('<!doctype html>'),
          'Arabic, right to left': /<html[^>]*lang="ar"[^>]*dir="rtl"|<html[^>]*dir="rtl"[^>]*lang="ar"/.test(html),
          'trainee name': html.includes('متدرب تجريبي'),
          'HR signature image': html.includes('data:image/png;base64,'),
          'embedded fonts': (html.match(/@font-face/g) ?? []).length >= 2,
          'readiness marker script': html.includes('data-ready'),
          // Phase 5.1.1 (M1): the page script is serialized source (fitToPage, markCertificateReady). A bundler helper in
          // it (esbuild keepNames wraps named inner functions in __name(...)) does not exist in the page: the script would
          // throw and the page would never be ready or failed (every PDF a 30 s timeout). The built script must use none.
          'page script uses no bundler helper': !/\\b__[A-Za-z]+\\(/.test((/<script>([\\s\\S]*?)<\\/script>/.exec(html) ?? [])[1] ?? '__missing('),
          'HR signature marked for the readiness check': /<img[^>]*data-certificate-signature=""/.test(html),
        },
      });
    } catch (error) {
      return Response.json({ ok: false, error: String(error && error.stack || error).slice(0, 600) });
    }
  },
};
`;
}
