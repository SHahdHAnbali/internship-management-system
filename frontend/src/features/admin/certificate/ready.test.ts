import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminPreviewSeed } from '../preview/adminPreviewData';
import { sampleData } from './model';
import { markCertificateReady } from './ready';
import { renderCertificateMarkup } from './renderCertificateMarkup';

/**
 * Phase 5.1.1 (M1): the PDF page is ready only when every image of the certificate has decoded, with a real size, and
 * the HR signature is laid out on the certificate. Fonts alone are not enough. jsdom decodes no image, so the browser's
 * answers (decode, natural size, layout box) are stubbed per image: the decision logic is what is tested here (the real
 * browser behaviour is checked separately with local Chrome).
 */
const SIGNATURE = 'data:image/png;base64,c2lnbmF0dXJl';
const LOGO = 'data:image/png;base64,bG9nbw==';
const box = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

interface ImageBehaviour {
  decode?: () => Promise<void>;
  natural?: [number, number];
  rect?: DOMRect;
}

function page(options: { signature?: string | null; logo?: string | null } = {}) {
  const settings = {
    ...adminPreviewSeed().certificateTemplate.defaultSettings,
    language: 'en' as const,
  };
  document.body.removeAttribute('data-ready');
  document.body.removeAttribute('data-render-failed');
  document.body.innerHTML = renderCertificateMarkup({
    settings,
    images: {
      logo: options.logo === undefined ? LOGO : options.logo,
      signature: options.signature === undefined ? SIGNATURE : options.signature,
    },
    data: sampleData('en'),
    verification: null,
  });
  const certificate = document.querySelector<HTMLElement>('[data-testid=certificate]')!;
  certificate.getBoundingClientRect = () => box(0, 0, 1123, 794);
  return { certificate };
}

function behave(img: HTMLImageElement, b: ImageBehaviour) {
  img.decode = b.decode ?? (() => Promise.resolve());
  const [w, h] = b.natural ?? [300, 100];
  Object.defineProperty(img, 'naturalWidth', { configurable: true, value: w });
  Object.defineProperty(img, 'naturalHeight', { configurable: true, value: h });
  img.getBoundingClientRect = () => b.rect ?? box(400, 600, 144, 48);
}

const signature = () => document.querySelector<HTMLImageElement>('img[data-certificate-signature]');
const logo = () => [...document.images].find((i) => !i.hasAttribute('data-certificate-signature'))!;
const fit = vi.fn();
const state = () =>
  document.body.hasAttribute('data-ready')
    ? 'ready'
    : (document.body.getAttribute('data-render-failed') ?? 'pending');

afterEach(() => {
  fit.mockReset();
  vi.useRealTimers();
});

describe('certificate PDF readiness (Phase 5.1.1, M1)', () => {
  it('the HR signature image is marked in the markup; the logo is not; the template preview has no image to mark', () => {
    page();
    expect(signature()?.getAttribute('src')).toBe(SIGNATURE);
    expect(document.querySelectorAll('img[data-certificate-signature]')).toHaveLength(1);
    expect(logo().getAttribute('src')).toBe(LOGO);
    page({ signature: null });
    expect(signature()).toBeNull();
    expect(document.querySelector('[data-signature-placeholder]')).not.toBeNull();
  });

  it('a valid signature (and logo) decoded with a real size: ready, after fitting the content', async () => {
    page();
    behave(signature()!, {});
    behave(logo(), { natural: [420, 120], rect: box(40, 40, 120, 34) });
    expect(await markCertificateReady(document, fit, 5000)).toBe('ready');
    expect(state()).toBe('ready');
    expect(fit).toHaveBeenCalledWith(document.querySelector('[data-certificate-content]'));
    expect(document.querySelector('[data-testid=certificate]')).not.toBeNull();
  });

  it('an already decoded (cached) signature is not a false failure', async () => {
    page();
    for (const img of document.images) {
      behave(img, {});
      Object.defineProperty(img, 'complete', { configurable: true, value: true });
    }
    expect(await markCertificateReady(document, fit, 5000)).toBe('ready');
  });

  it('a broken signature fails: never ready, the certificate is removed from the page', async () => {
    page();
    behave(signature()!, {
      decode: () => Promise.reject(new DOMException('cannot decode', 'EncodingError')),
    });
    behave(logo(), {});
    expect(await markCertificateReady(document, fit, 5000)).toBe('failed');
    expect(state()).toBe('image-decode-failed');
    expect(document.querySelector('[data-testid=certificate]')).toBeNull();
    expect(document.images).toHaveLength(0);
  });

  it('a signature that decodes to nothing (no natural size) fails', async () => {
    page();
    behave(signature()!, { natural: [0, 0] });
    behave(logo(), {});
    expect(await markCertificateReady(document, fit, 5000)).toBe('failed');
    expect(state()).toBe('image-decode-failed');
  });

  it('a missing signature fails, even when everything else is fine', async () => {
    page({ signature: null });
    behave(logo(), {});
    expect(await markCertificateReady(document, fit, 5000)).toBe('failed');
    expect(state()).toBe('signature-missing');
    expect(document.querySelector('[data-testid=certificate]')).toBeNull();
  });

  it('a signature that is not laid out on the certificate (no box, or outside it) fails', async () => {
    page();
    behave(signature()!, { rect: box(0, 0, 0, 0) });
    behave(logo(), {});
    expect(await markCertificateReady(document, fit, 5000)).toBe('failed');
    expect(state()).toBe('signature-not-rendered');
    page();
    behave(signature()!, { rect: box(1200, 900, 144, 48) });
    behave(logo(), {});
    expect(await markCertificateReady(document, fit, 5000)).toBe('failed');
    expect(state()).toBe('signature-not-rendered');
  });

  it('fonts alone are not enough: nothing is ready while an image is still decoding', async () => {
    page();
    let finish!: () => void;
    behave(signature()!, { decode: () => new Promise<void>((resolve) => (finish = resolve)) });
    behave(logo(), {});
    const result = markCertificateReady(document, fit, 5000);
    await Promise.resolve();
    await Promise.resolve();
    expect(state()).toBe('pending');
    expect(fit).not.toHaveBeenCalled();
    finish();
    expect(await result).toBe('ready');
  });

  it('a logo that fails to decode fails the page too (every certificate image must render)', async () => {
    page();
    behave(signature()!, {});
    behave(logo(), { decode: () => Promise.reject(new Error('broken')) });
    expect(await markCertificateReady(document, fit, 5000)).toBe('failed');
    expect(state()).toBe('image-decode-failed');
  });

  it('never waits unboundedly: an image still decoding after the limit fails the page', async () => {
    vi.useFakeTimers();
    page();
    behave(signature()!, { decode: () => new Promise<void>(() => {}) });
    behave(logo(), {});
    const result = markCertificateReady(document, fit, 5000);
    await vi.advanceTimersByTimeAsync(5001);
    expect(await result).toBe('failed');
    expect(state()).toBe('image-timeout');
  });

  it('is self-contained, so the PDF page script can embed it with toString()', () => {
    const source = markCertificateReady.toString();
    const rebuilt = new Function(`return (${source});`)() as typeof markCertificateReady;
    expect(typeof rebuilt).toBe('function');
  });
});
