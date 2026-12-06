import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CertificateView, type CertificateImages } from './CertificateView';
import { fitToPage } from './fit';
import { markCertificateReady } from './ready';
import { FONTS, type ArabicFontId, type EnglishFontId } from './fonts';
import {
  CERTIFICATE_PAGE,
  type CertificateData,
  type CertificateSettings,
  type CertificateVerification,
} from './model';

/**
 * Server-side rendering of the certificate for its PDF (Certificates Phase 2D). It renders the **same** component as the
 * template editor's preview (CertificateView), so the PDF has the editor's design: no second copy of the layout or its
 * styles. Used by the Worker (backend-workers/src/features/certificates/pdf) through a bundler alias; it lives here so
 * that it and the component resolve one copy of React. Static markup only: React escapes every text value, and the
 * component inserts no HTML from its inputs.
 */
export interface CertificateRenderInput {
  settings: CertificateSettings;
  /** Image URLs: for the PDF, `data:` URIs only. */
  images: CertificateImages;
  data: CertificateData;
  verification: CertificateVerification | null;
}

export function renderCertificateMarkup(input: CertificateRenderInput): string {
  return renderToStaticMarkup(
    createElement(CertificateView, {
      settings: input.settings,
      images: input.images,
      data: input.data,
      verification: input.verification,
    }),
  );
}

/** The fonts the certificate uses (headings and body text, English and Arabic), each once, with its CSS family. */
export function certificateFonts(
  settings: CertificateSettings,
): { id: EnglishFontId | ArabicFontId; family: string }[] {
  const { headingFont, bodyFont } = settings.typography;
  const ids = [...new Set([headingFont.en, headingFont.ar, bodyFont.en, bodyFont.ar])];
  return ids.map((id) => ({ id, family: FONTS[id].family }));
}

export { CERTIFICATE_PAGE };

/** The source of the preview's fit-to-page function, for the PDF page script (self-contained, see fit.ts). */
export const FIT_TO_PAGE_SOURCE: string = fitToPage.toString();

/** Phase 5.1.1 (M1): the source of the PDF page's readiness check (self-contained, see ready.ts). */
export const CERTIFICATE_READY_SOURCE: string = markCertificateReady.toString();
