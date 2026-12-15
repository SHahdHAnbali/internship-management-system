import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, onForbidden } from '../lib/api';
import { authApi } from './authApi';
import { AuthContext, type Auth } from './context';
import type { SessionUser } from './models';

/** Waits between session checks while the API cannot be reached (the last one repeats). */
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** At most one identity check per this interval after a refused request (403), whatever the number of refusals. */
export const FORBIDDEN_RECHECK_MS = 10_000;
/** A tab that becomes visible again checks the identity only if the last check is at least this old. */
export const VISIBLE_RECHECK_MS = 30_000;

const sameUser = (a: SessionUser | null | undefined, b: SessionUser | null) =>
  !!a &&
  !!b &&
  a.id === b.id &&
  a.role === b.role &&
  a.email === b.email &&
  a.name === b.name &&
  a.picture === b.picture;

/**
 * Mirrors who is signed in (from `GET /api/auth/me`). Nothing secret is stored in the browser: the session is an
 * HttpOnly cookie, and the API re-checks the account and its role on every request.
 * Only the API's answer 401/403 means "signed out". A network or server failure says nothing about the session, so
 * what is known is kept, `unavailable` is set and the check is repeated until the API answers.
 *
 * The role can change while the app is open (an Admin edits it; the API applies it to the very next request). The
 * identity is therefore checked again, at most once per interval and one check at a time, when another request is
 * refused with 403 and when the tab becomes visible again after a while. If the role changed, the route guards move
 * the user to the right area; if nothing changed, the same user object is kept and nothing re-renders. The API stays
 * the authority: this only keeps the navigation in step with it.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [unavailable, setUnavailable] = useState(false);
  const loading = useRef<Promise<SessionUser | null> | null>(null);
  const retry = useRef<{ attempt: number; timer?: ReturnType<typeof setTimeout> }>({ attempt: 0 });
  const lastCheck = useRef(0);
  const recheckInFlight = useRef<Promise<SessionUser | null> | null>(null);
  const signedIn = useRef(false);
  useEffect(() => {
    signedIn.current = !!user;
  }, [user]);

  const refresh = useCallback(async function check(): Promise<SessionUser | null> {
    clearTimeout(retry.current.timer);
    lastCheck.current = Date.now();
    try {
      const me = await authApi.me();
      retry.current.attempt = 0;
      setUnavailable(false);
      setUser((current) => (sameUser(current, me) ? current : me));
      return me;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        retry.current.attempt = 0;
        setUnavailable(false);
        setUser(null);
        return null;
      }

      loading.current = null;
      setUnavailable(true);
      const delay = RETRY_DELAYS_MS[Math.min(retry.current.attempt++, RETRY_DELAYS_MS.length - 1)];
      retry.current.timer = setTimeout(() => void check(), delay);
      return null;
    }
  }, []);

  useEffect(() => {
    loading.current ??= refresh();
  }, [refresh]);

  // Check again as soon as the device is back online, and stop retrying when the app goes away.
  useEffect(() => {
    if (!unavailable) return;
    const online = () => void refresh();
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [unavailable, refresh]);
  useEffect(() => () => clearTimeout(retry.current.timer), []);

  // A refused request or a tab shown again: check whether the role changed (signed-in users only; throttled).
  useEffect(() => {
    const recheck = (minAgeMs: number) => {
      if (!signedIn.current || recheckInFlight.current) return;
      if (Date.now() - lastCheck.current < minAgeMs) return;
      recheckInFlight.current = refresh().finally(() => {
        recheckInFlight.current = null;
      });
    };
    const stopForbidden = onForbidden(() => recheck(FORBIDDEN_RECHECK_MS));
    const visible = () => {
      if (document.visibilityState === 'visible') recheck(VISIBLE_RECHECK_MS);
    };
    document.addEventListener('visibilitychange', visible);
    return () => {
      stopForbidden();
      document.removeEventListener('visibilitychange', visible);
    };
  }, [refresh]);

  const accept = useCallback((account: SessionUser) => {
    clearTimeout(retry.current.timer);
    lastCheck.current = Date.now();
    setUnavailable(false);
    setUser(account);
    loading.current = Promise.resolve(account);
    return account;
  }, []);

  const value = useMemo<Auth>(
    () => ({
      user,
      unavailable,
      refresh,
      signInWithGoogle: async (idToken) => accept(await authApi.signInWithGoogle(idToken)),
      requestTraineeCode: (email) => authApi.requestTraineeCode(email),
      verifyTraineeCode: async (email, code) =>
        accept(await authApi.verifyTraineeCode(email, code)),
      verifyTraineeLink: async (token) => accept(await authApi.verifyTraineeLink(token)),
      signOut: async () => {
        clearTimeout(retry.current.timer);
        try {
          await authApi.signOut();
        } finally {
          setUnavailable(false);
          setUser(null);
          loading.current = Promise.resolve(null);
        }
      },
    }),
    [user, unavailable, refresh, accept],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
