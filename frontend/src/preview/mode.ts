const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Interactive Admin Demo (`npm run build:demo`): a separate static build in the `demo` Vite mode, with synthetic data
 * only and no network access to any API (src/preview/demoNetworkGuard.ts). In every other build
 * `import.meta.env.MODE` is a different constant, so this is `false` and the demo code is removed from the bundle.
 * See docs/admin-demo.md.
 */
export const demoActive: boolean = import.meta.env.MODE === 'demo';

/**
 * Admin Preview Mode (`npm run start:preview`) is compiled only into the `admin-preview` Vite mode, and is active only
 * on a dev server on this machine. In every other build `import.meta.env.MODE` is a different constant, so this is
 * `false` and the preview code is removed from the bundle. See docs/admin-preview.md.
 * The demo build reuses the same preview pages and mock data, so it counts as preview too.
 */
export const previewActive: boolean =
  demoActive ||
  (import.meta.env.MODE === 'admin-preview' &&
    import.meta.env.DEV &&
    typeof location !== 'undefined' &&
    LOCAL_HOSTS.has(location.hostname));
