// Generates the certificate fonts bundled with the Worker (Certificates Phase 2E): every font of the certificate font
// catalogue (src/domain/certificateTemplate.ts: ENGLISH_FONTS, ARABIC_FONTS), weights 400 and 700, as WOFF2 from
// Google Fonts, with each family's own license text from the official google/fonts repository. English fonts keep
// their `latin` and `latin-ext` subsets, Arabic fonts their `arabic` subset (Latin letters and digits are drawn by the
// English font of the pair). Refuses to write anything unless every file and license is found and every license is the
// SIL Open Font License 1.1. Usage (from backend-workers/): node scripts/generate-certificate-fonts.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src/features/certificates/pdf/bundled');
const LOGO = join(ROOT, '../frontend/public/brand/progineer-logo.png');

/** id → [family, google/fonts directory, script]. Must list exactly the catalogue's ids. */
const CATALOGUE = {
  inter: ['Inter', 'inter', 'en'],
  montserrat: ['Montserrat', 'montserrat', 'en'],
  poppins: ['Poppins', 'poppins', 'en'],
  'noto-serif': ['Noto Serif', 'notoserif', 'en'],
  lora: ['Lora', 'lora', 'en'],
  merriweather: ['Merriweather', 'merriweather', 'en'],
  'libre-baskerville': ['Libre Baskerville', 'librebaskerville', 'en'],
  'eb-garamond': ['EB Garamond', 'ebgaramond', 'en'],
  'cormorant-garamond': ['Cormorant Garamond', 'cormorantgaramond', 'en'],
  'playfair-display': ['Playfair Display', 'playfairdisplay', 'en'],
  'noto-sans-arabic': ['Noto Sans Arabic', 'notosansarabic', 'ar'],
  'ibm-plex-sans-arabic': ['IBM Plex Sans Arabic', 'ibmplexsansarabic', 'ar'],
  cairo: ['Cairo', 'cairo', 'ar'],
  tajawal: ['Tajawal', 'tajawal', 'ar'],
  almarai: ['Almarai', 'almarai', 'ar'],
  'noto-naskh-arabic': ['Noto Naskh Arabic', 'notonaskharabic', 'ar'],
  amiri: ['Amiri', 'amiri', 'ar'],
  'reem-kufi': ['Reem Kufi', 'reemkufi', 'ar'],
};
const SUBSETS = { en: ['latin-ext', 'latin'], ar: ['arabic'] };
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// The catalogue in the domain module must match this list exactly.
const domain = readFileSync(join(ROOT, 'src/domain/certificateTemplate.ts'), 'utf8');
const listed = (name) =>
  [...new RegExp(`export const ${name} = \\[([^\\]]*)\\]`).exec(domain)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
const catalogue = [...listed('ENGLISH_FONTS'), ...listed('ARABIC_FONTS')];
if (catalogue.sort().join() !== Object.keys(CATALOGUE).sort().join())
  throw new Error('catalogue mismatch with certificateTemplate.ts');

async function get(url, kind) {
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return kind === 'text' ? res.text() : new Uint8Array(await res.arrayBuffer());
}

const generated = {};
for (const [id, [family, dir, script]] of Object.entries(CATALOGUE)) {
  const license = await get(`https://raw.githubusercontent.com/google/fonts/main/ofl/${dir}/OFL.txt`, 'text');
  if (!/SIL OPEN FONT LICENSE Version 1\.1/i.test(license)) throw new Error(`${id}: not the SIL OFL 1.1`);
  const faces = {};
  for (const weight of [400, 700]) {
    const css = await get(
      `https://fonts.googleapis.com/css2?family=${family.replace(/ /g, '+')}:wght@${weight}`,
      'text',
    );
    const blocks = Object.fromEntries(
      [...css.matchAll(/\/\*\s*([\w-]+)\s*\*\/\s*@font-face\s*{([^}]*)}/g)].map((m) => [m[1], m[2]]),
    );
    faces[weight] = [];
    for (const subset of SUBSETS[script]) {
      const block = blocks[subset];
      if (!block) throw new Error(`${id} ${weight}: no ${subset} subset`);
      if (!new RegExp(`font-weight:\\s*${weight}\\b`).test(block))
        throw new Error(`${id} ${weight}: weight not served`);
      const url = /src:\s*url\((https:[^)]+\.woff2)\)/.exec(block)?.[1];
      const range = /unicode-range:\s*([^;]+);/.exec(block)?.[1]?.trim();
      if (!url || !range) throw new Error(`${id} ${weight} ${subset}: no file or range`);
      const bytes = await get(url, 'bytes');
      if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'wOF2')
        throw new Error(`${id} ${weight} ${subset}: not WOFF2`);
      faces[weight].push({ subset, unicodeRange: range, base64: Buffer.from(bytes).toString('base64') });
    }
  }
  generated[id] = { family, dir, license, faces };
}

// Everything was found and checked: write the files (replacing the previous generation).
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'fonts'), { recursive: true });
mkdirSync(join(OUT, 'licenses'), { recursive: true });
const ident = (id) => id.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
for (const [id, { family, dir, license, faces }] of Object.entries(generated)) {
  writeFileSync(join(OUT, 'licenses', `${id}-OFL.txt`), license);
  const face = (f) =>
    `      {\n        subset: '${f.subset}',\n        unicodeRange: '${f.unicodeRange}',\n        base64:\n          '${f.base64}',\n      },\n`;
  writeFileSync(
    join(OUT, 'fonts', `${id}.generated.ts`),
    `// Generated by scripts/generate-certificate-fonts.mjs: do not edit. ${family}, SIL Open Font License 1.1\n` +
      `// (licenses/${id}-OFL.txt; source: Google Fonts, github.com/google/fonts/tree/main/ofl/${dir}).\n` +
      `import type { BundledFont } from '../types';\n\n` +
      `const font: BundledFont = {\n  id: '${id}',\n  family: '${family}',\n  license: 'OFL-1.1',\n  faces: {\n` +
      `    400: [\n${faces[400].map(face).join('')}    ],\n    700: [\n${faces[700].map(face).join('')}    ],\n  },\n};\n\nexport default font;\n`,
  );
}
writeFileSync(
  join(OUT, 'fonts', 'index.generated.ts'),
  `// Generated by scripts/generate-certificate-fonts.mjs: do not edit. The certificate font catalogue, bundled.\n` +
    `import type { BundledFont } from '../types';\n` +
    Object.keys(generated)
      .map((id) => `import ${ident(id)} from './${id}.generated';\n`)
      .join('') +
    `\nexport const BUNDLED_FONTS: readonly BundledFont[] = [\n${Object.keys(generated)
      .map((id) => `  ${ident(id)},\n`)
      .join('')}];\n`,
);
writeFileSync(
  join(OUT, 'logo.generated.ts'),
  `// Generated by scripts/generate-certificate-fonts.mjs: do not edit. The default ProGineer logo\n` +
    `// (frontend/public/brand/progineer-logo.png), for the certificate PDF.\n` +
    `export const DEFAULT_LOGO_PNG_BASE64 =\n  '${readFileSync(LOGO).toString('base64')}';\n`,
);
writeFileSync(
  join(OUT, 'types.ts'),
  `/** A catalogue font bundled with the Worker (generated by scripts/generate-certificate-fonts.mjs). */\n` +
    `export interface BundledFontFile {\n  subset: string;\n  unicodeRange: string;\n  /** WOFF2, base64. */\n  base64: string;\n}\n\n` +
    `export interface BundledFont {\n  id: string;\n  family: string;\n  license: 'OFL-1.1';\n  faces: Record<400 | 700, readonly BundledFontFile[]>;\n}\n`,
);
// The repository's code style for the generated modules.
execFileSync(
  process.execPath,
  [join(ROOT, 'node_modules/prettier/bin/prettier.cjs'), '--write', '--log-level', 'warn', OUT],
  {
    stdio: 'inherit',
  },
);
const total = Object.values(generated).reduce(
  (s, g) => s + [400, 700].reduce((t, w) => t + g.faces[w].reduce((u, f) => u + f.base64.length, 0), 0),
  0,
);
console.log(`fonts: ${Object.keys(generated).length}, base64 total: ${(total / 1024 / 1024).toFixed(2)} MiB`);
