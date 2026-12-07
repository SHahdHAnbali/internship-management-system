import type { ReactNode, Ref } from 'react';
import { useI18n } from '../i18n/context';

/**
 * The shared states of a data table (docs/design-system.md, "Data tables"), in the order a page shows them: loading,
 * failed (with Try again when the page can reload), the result count once filters exist, and no results (with Clear
 * filters). Truly empty data keeps each page's own message.
 */

/** Nothing to show yet: announced politely, in the same dashed box as the other states. */
export function LoadingState() {
  const { t } = useI18n();
  return (
    <p className="ims-state" role="status">
      {t('common.loading')}
    </p>
  );
}

/** Loading failed: the reason is announced; Try again reloads when the page offers it. */
export function LoadFailedState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="ims-state flex flex-col items-center gap-4">
      <p role="alert">{message}</p>
      {onRetry && (
        <button type="button" className="ims-btn-outline" onClick={onRetry}>
          {t('table.retry')}
        </button>
      )}
    </div>
  );
}

/**
 * How many rows are shown, as one complete sentence announced without moving the focus. It can receive the focus
 * (`tabIndex=-1`, not a Tab stop), so a page can move the focus here when the focused row disappears.
 */
export function ResultCount({
  ref,
  children,
}: {
  ref?: Ref<HTMLParagraphElement>;
  children: ReactNode;
}) {
  return (
    <p
      ref={ref}
      tabIndex={-1}
      role="status"
      aria-atomic="true"
      className="mb-3 text-small text-muted"
    >
      {children}
    </p>
  );
}

/** Rows exist but none matches the search or filters: says so, with Clear filters when something can be cleared. */
export function NoResults({ message, onClear }: { message?: string; onClear?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="ims-state flex flex-col items-center gap-4">
      <p>{message ?? t('table.noResults')}</p>
      {onClear && (
        <button type="button" className="ims-btn-outline" onClick={onClear}>
          {t('table.clearFilters')}
        </button>
      )}
    </div>
  );
}
