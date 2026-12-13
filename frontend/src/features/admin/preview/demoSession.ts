import { API_BASE_URL, type MockResponse } from '../../../lib/api';
import type { SessionUser } from '../../../auth/models';

/** The fictional Admin of the Interactive Admin Demo. No real account, token or cookie exists behind it. */
export const DEMO_ADMIN: SessionUser = {
  id: 'demo-admin',
  role: 'Admin',
  email: 'demo.admin@company.example',
  name: 'Demo Admin',
};

/**
 * Interactive Admin Demo only: answers the session requests in the browser with the fictional Admin. Signing out
 * ends the demo session until the page is reloaded. Every other `/auth/` request (sign-in, config) is left
 * unanswered, so `apiRequest` refuses it without touching the network.
 */
export class DemoSession {
  private signedIn = true;

  handle(method: string, url: string): Promise<MockResponse> | null {
    const path = url.split('?')[0];
    if (method === 'GET' && path === `${API_BASE_URL}/auth/me`) {
      return Promise.resolve(
        this.signedIn ? { status: 200, body: { ...DEMO_ADMIN } } : { status: 401, body: null },
      );
    }
    if (method === 'POST' && path === `${API_BASE_URL}/auth/sign-out`) {
      this.signedIn = false;
      return Promise.resolve({ status: 204 });
    }
    return null;
  }
}
