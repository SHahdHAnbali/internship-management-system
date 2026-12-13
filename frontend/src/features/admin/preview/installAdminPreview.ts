import { setApiMock } from '../../../lib/api';
import { demoActive, previewActive } from '../../../preview/mode';
import { installDemoNetworkGuard } from '../../../preview/demoNetworkGuard';
import { AdminPreviewStore } from './adminPreviewStore';
import { DemoSession } from './demoSession';

/**
 * Admin Preview Mode only (`npm run start:preview`, imported from main.tsx behind the `admin-preview` Vite mode).
 * Admin API calls are answered by an in-memory mock; every other request — and the real backend — is untouched.
 *
 * In the Interactive Admin Demo (`demo` mode) the same mock also answers the session with a fictional Admin, and the
 * network is closed: `apiRequest` refuses what the mock does not answer, and the browser guard refuses everything
 * but the demo's own static files.
 */
export function installAdminPreview(): void {
  if (!previewActive) return;
  const store = new AdminPreviewStore();
  if (demoActive) {
    installDemoNetworkGuard();
    const session = new DemoSession();
    setApiMock(
      (method, url, body) => session.handle(method, url) ?? store.handle(method, url, body),
    );
    console.warn('[IMS] Interactive Admin Demo: synthetic data only, no network access.');
    return;
  }
  setApiMock((method, url, body) => store.handle(method, url, body));
  console.warn(
    '[IMS] Admin Preview Mode: /api/admin is served by in-browser mock data. Nothing is saved.',
  );
}
