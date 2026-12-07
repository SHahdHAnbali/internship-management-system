import { useCallback, useEffect, useRef } from 'react';

/**
 * Keeps the keyboard focus on the page when a change can remove the focused element (a row leaving the current filter,
 * a training moving to another table, an action button replaced after a status change). Call the returned `arm()` just
 * before the change; when `data` next changes, and only if the focus was lost (it is on the page body), `fallback()` is
 * focused (for example the result count or what remains of the row). Focus that is still somewhere is never moved.
 */
export function useFocusFallback(data: unknown, fallback: () => HTMLElement | null | undefined) {
  const armed = useRef(false);
  const latest = useRef(fallback);
  useEffect(() => {
    latest.current = fallback;
  });
  useEffect(() => {
    if (!armed.current) return;
    armed.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) latest.current()?.focus();
  }, [data]);
  return useCallback(() => {
    armed.current = true;
  }, []);
}
