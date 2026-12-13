/// <reference types="vitest/config" />
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';

/**
 * Interactive Admin Demo (`vite build --mode demo`, docs/admin-demo.md): the static site may load only its own files.
 * The same policy is set twice: in the page (<meta>, also for `vite preview`) and as a header for static hosting.
 */
export const DEMO_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

const DEMO_HEADERS = `# Interactive Admin Demo: static files only, synthetic data, no API (docs/admin-demo.md).
/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  Content-Security-Policy: ${DEMO_CSP}; frame-ancestors 'none'

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`;

/** The app's Arabic font from the local files in public/fonts (the normal build loads it from Google Fonts). */
const DEMO_FONT_FACES = [400, 700]
  .map(
    (weight) =>
      `@font-face{font-family:'Noto Sans Arabic';font-weight:${weight};font-display:swap;` +
      `src:url('/fonts/NotoSansArabic-${weight === 400 ? 'Regular' : 'Bold'}.ttf') format('truetype')}`,
  )
  .join('');

function demoSite(): Plugin {
  let outDir = '';
  return {
    name: 'ims-demo-site',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml(html) {
      // No request to another origin: drop the Google Fonts links, add the policy and the local font.
      const page = html.replace(
        /\s*<link[^>]+(fonts\.googleapis\.com|fonts\.gstatic\.com)[^>]*\/>/g,
        '',
      );
      return page.replace(
        '<meta charset="UTF-8" />',
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${DEMO_CSP}" />` +
          `\n    <meta name="robots" content="noindex" />\n    <style>${DEMO_FONT_FACES}</style>`,
      );
    },
    closeBundle() {
      // Replaces the copied production public/_headers with the demo's own policy.
      writeFileSync(resolve(outDir, '_headers'), DEMO_HEADERS);
    },
  };
}

// Port 4200 and the /api proxy match the backend's CORS origin, the e-mailed sign-in link base
// (Authentication:Trainee:SignInLinkBaseUrl) and the Google OAuth "authorized JavaScript origin" for development.
// The demo mode has no proxy (also for `vite preview`, which reuses it) and builds into its own folder.
export default defineConfig(({ mode }) => {
  const demo = mode === 'demo';
  return {
    plugins: [react(), tailwindcss(), ...(demo ? [demoSite()] : [])],
    server: {
      port: 4200,
      strictPort: true,
      proxy: demo
        ? undefined
        : { '/api': { target: 'http://localhost:5106', changeOrigin: false } },
    },
    preview: demo ? { port: 4300, strictPort: true, proxy: undefined } : undefined,
    build: { sourcemap: false, outDir: demo ? 'dist-demo' : 'dist' },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test/setup.ts'],
      css: false,
    },
  };
});
