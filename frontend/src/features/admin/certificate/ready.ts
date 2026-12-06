/**
 * Phase 5.1.1 (M1): when the certificate PDF page may be printed. Serialized with `toString()` into the PDF page script
 * (renderCertificateMarkup → the Worker's pdf/html.ts), like fitToPage, so it must stay self-contained: no reference to
 * anything outside it. It also declares **no named inner function** (only anonymous callbacks passed directly): a
 * bundler keeping names (esbuild keepNames) wraps a named one in a `__name(...)` helper that does not exist in the page,
 * and the script would throw (checked on the built issuer bundle by scripts/check-issuer-bundle.mjs). The page script
 * calls it once the embedded fonts are ready: fonts alone are not enough.
 *
 * Ready (`body[data-ready]`) only when:
 * - every image of the certificate has decoded (`HTMLImageElement.decode()`, which also settles at once for an image
 *   already decoded) with a natural size above zero: the logo and the HR signature alike;
 * - there is exactly one HR signature image (`img[data-certificate-signature]`, C8: always printed), and once the content
 *   is fitted to the page it has a visible box inside the certificate.
 *
 * Otherwise the page fails (`body[data-render-failed]` with the reason: `signature-missing`, `image-decode-failed`,
 * `image-timeout`, `signature-not-rendered`) and the certificate is removed from the page, so whatever is printed then
 * is an empty page that the PDF checks refuse: an unsigned certificate is never produced. Bounded: when the images have
 * not all decoded within `timeoutMs`, the page fails (`image-timeout`).
 */
export function markCertificateReady(
  doc: Document,
  fit: (element: HTMLElement | null) => void,
  timeoutMs: number,
): Promise<'ready' | 'failed'> {
  const signatures = doc.querySelectorAll<HTMLImageElement>('img[data-certificate-signature]');
  const images = Array.prototype.slice.call(doc.images) as HTMLImageElement[];
  let timer: ReturnType<typeof setTimeout> | undefined;

  return Promise.race([
    signatures.length !== 1
      ? Promise.resolve<string | null>('signature-missing')
      : Promise.all(
          images.map((image) =>
            image.decode().then(() => {
              if (!(image.naturalWidth > 0 && image.naturalHeight > 0))
                throw new Error('empty image');
            }),
          ),
        ).then(
          () => null,
          () => 'image-decode-failed',
        ),
    new Promise<string | null>((resolve) => {
      timer = setTimeout(() => resolve('image-timeout'), timeoutMs);
    }),
  ]).then((problem) => {
    clearTimeout(timer);
    let reason = problem;
    if (reason === null) {
      fit(doc.querySelector<HTMLElement>('[data-certificate-content]'));
      const certificate = doc.querySelector('[data-testid=certificate]');
      const at = signatures[0]!.getBoundingClientRect();
      const page = certificate ? certificate.getBoundingClientRect() : null;
      const inside =
        page !== null &&
        at.width > 0 &&
        at.height > 0 &&
        at.left >= page.left - 1 &&
        at.top >= page.top - 1 &&
        at.right <= page.right + 1 &&
        at.bottom <= page.bottom + 1;
      const style = doc.defaultView ? doc.defaultView.getComputedStyle(signatures[0]!) : null;
      const shown =
        !style ||
        (style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0');
      if (!inside || !shown) reason = 'signature-not-rendered';
    }
    if (reason !== null) {
      const removed =
        doc.querySelector('[data-testid=certificate]') ??
        doc.querySelector('[data-certificate-content]');
      if (removed) removed.remove();
      doc.body.setAttribute('data-render-failed', reason);
      return 'failed';
    }
    doc.body.setAttribute('data-ready', '1');
    return 'ready';
  });
}
