/**
 * Scales the certificate's content column down (never up) when it is taller than the page; 1 when it fits. Used by the
 * preview (CertificateView) and, serialized with `toString()`, by the PDF page script (renderCertificateMarkup), so the
 * PDF fits the page exactly as the preview does. It must stay self-contained: no reference to anything outside it.
 */
export function fitToPage(element: HTMLElement | null): void {
  if (!element) return;
  element.style.transform = '';
  const available = element.clientHeight;
  const needed = element.scrollHeight;
  if (available > 0 && needed > available + 1) {
    element.style.transformOrigin = 'top center';
    element.style.transform = 'scale(' + Math.max(available / needed, 0.5) + ')';
  }
}
