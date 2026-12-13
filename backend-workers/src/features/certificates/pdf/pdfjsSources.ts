import library from 'pdfjs-dist/build/pdf.min.mjs';
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs';
import type { PdfjsSources } from './historicalPreview';

/**
 * pdf.js 4.10.38 as source text (wrangler.issuer.jsonc `rules`: Text), for the one-time historical preview only
 * (historicalPreview.ts). Imported lazily by the issuer when its `PREVIEW_BACKFILL` gate is set: never by ims-api.
 */
export const PDFJS_SOURCES: PdfjsSources = { library, worker };
