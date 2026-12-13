/**
 * Interactive Admin Demo only: a fail-closed network policy for the browser. The demo is served as static files with
 * synthetic data, so it may load only its own static assets; every other request — any API path, any other origin,
 * WebSocket, EventSource, beacons — is refused before it leaves the browser. The demo build's Content-Security-Policy
 * (vite.config.ts) enforces the same rule a second time, including for <script>, <link> and <img> elements.
 * Application API calls never reach this guard: `apiRequest` answers them from the mock or refuses them itself.
 */

/** Same-origin paths of the demo's own static files (the Vite build output and `public/`). */
const STATIC_PREFIXES = ['/assets/', '/i18n/', '/fonts/', '/brand/'] as const;
const STATIC_FILES = new Set(['/favicon.ico']);

export class DemoNetworkBlockedError extends TypeError {
  constructor(url: string) {
    super(`Demo mode: network request blocked (${url})`);
    this.name = 'DemoNetworkBlockedError';
  }
}

/** True only for a same-origin GET of one of the demo's static files, or for blob:/data: URLs (in-browser data). */
export function isDemoRequestAllowed(
  rawUrl: string,
  method = 'GET',
  origin = location.origin,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl, origin);
  } catch {
    return false;
  }
  if (url.protocol === 'blob:' || url.protocol === 'data:') return true;
  if (url.origin !== origin || method.toUpperCase() !== 'GET') return false;
  const path = url.pathname;
  return STATIC_FILES.has(path) || STATIC_PREFIXES.some((prefix) => path.startsWith(prefix));
}

const guarded = new WeakSet<object>();

/** Replaces the browser's network entry points with guarded versions. Idempotent. */
export function installDemoNetworkGuard(target: typeof globalThis = globalThis): void {
  if (guarded.has(target)) return;
  guarded.add(target);

  const realFetch = target.fetch?.bind(target);
  if (realFetch) {
    target.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (!isDemoRequestAllowed(url, method)) {
        console.warn(`[IMS demo] blocked ${method} ${url}`);
        return Promise.reject(new DemoNetworkBlockedError(url));
      }
      return realFetch(input, init);
    };
  }

  const Xhr = target.XMLHttpRequest;
  if (Xhr) {
    const open = Xhr.prototype.open;
    Xhr.prototype.open = function guardedOpen(
      this: XMLHttpRequest,
      method: string,
      url: string | URL,
      ...rest: unknown[]
    ) {
      if (!isDemoRequestAllowed(String(url), method))
        throw new DemoNetworkBlockedError(String(url));
      return (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
    } as typeof open;
  }

  const refuse = (name: string) =>
    function Blocked(url: string | URL) {
      throw new DemoNetworkBlockedError(`${name} ${String(url)}`);
    };
  target.WebSocket = refuse('WebSocket') as unknown as typeof WebSocket;
  target.EventSource = refuse('EventSource') as unknown as typeof EventSource;
  if (target.navigator?.sendBeacon) target.navigator.sendBeacon = () => false;
}
