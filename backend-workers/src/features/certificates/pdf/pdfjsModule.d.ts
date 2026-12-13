// The two pdf.js build files, imported as text by pdfjsSources.ts (wrangler.issuer.jsonc `rules`: Text).
declare module 'pdfjs-dist/build/pdf.min.mjs' {
  const source: string;
  export default source;
}
declare module 'pdfjs-dist/build/pdf.worker.min.mjs' {
  const source: string;
  export default source;
}
