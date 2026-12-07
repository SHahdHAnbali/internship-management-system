import { useEffect, useId, useRef, useState } from 'react';
import { useAuth } from '../../auth/context';
import { useI18n } from '../../i18n/context';
import { PageHeader } from './AdminLayout';
import { adminApi } from './adminApi';
import { EditUserDialog } from './EditUserDialog';
import { useAdminFeedback } from './feedback';
import type { User, UserRole } from './models';
import { useLoad } from './useLoad';

/** The role filter's choices, after "All roles". */
const FILTER_ROLES: readonly UserRole[] = ['Admin', 'HR', 'Employee'];

type Filters = { query: string; role: UserRole | '' };

/** Name or e-mail contains the trimmed query (case ignored), and the role is the chosen one (if any). */
const matches = (user: User, { query, role }: Filters) => {
  const q = query.trim().toLocaleLowerCase();
  return (
    (!role || user.role === role) &&
    (!q ||
      user.fullName.toLocaleLowerCase().includes(q) ||
      user.email.toLocaleLowerCase().includes(q))
  );
};

/**
 * Admin: users and their roles (PDF §2, §4). Staff accounts are created as Employee on first Google sign-in;
 * the Admin grants higher roles here, in a dialog that saves only on Save (EditUserDialog). An Admin cannot change their
 * own role (their own department they can, Phase 2B), and a change that would leave no Admin is refused (owner
 * decisions AUD-01, AUD-02, AUD-03). The API enforces both; the dialog explains them.
 *
 * The list is searched (name, e-mail) and filtered by role in the browser: the API returns every user, sorted by name.
 * The filters always apply to the saved data, so a user whose role was just changed leaves a filter that no longer
 * matches (owner decision); the focus then moves to the result count instead of being lost.
 */
export function UsersPage() {
  const { t } = useI18n();
  const { user: signedIn } = useAuth();
  const id = useId();
  const feedback = useAdminFeedback();
  const {
    data: users,
    setData,
    loading,
    failed,
  } = useLoad('users', adminApi.listUsers, feedback.error);
  const [editing, setEditing] = useState<User | null>(null);
  const [filters, setFilters] = useState<Filters>({ query: '', role: '' });
  const search = useRef<HTMLInputElement>(null);
  const count = useRef<HTMLParagraphElement>(null);
  /** Where the focus goes once the dialog has closed: that user's Edit button, or the count if it is filtered out. */
  const returnFocus = useRef<string | null>(null);

  const shown = users?.filter((user) => matches(user, filters)) ?? [];
  const filtered = filters.query.trim() !== '' || filters.role !== '';

  useEffect(() => {
    if (editing || !returnFocus.current) return;
    const target = document.getElementById(`${id}-edit-${returnFocus.current}`) ?? count.current;
    returnFocus.current = null;
    target?.focus();
  });

  const updated = (changed: User) =>
    setData((current) => current?.map((u) => (u.id === changed.id ? changed : u)) ?? null);
  const close = () => {
    returnFocus.current = editing?.id ?? null;
    setEditing(null);
  };
  const saved = (changed: User) => {
    updated(changed);
    close();
    feedback.saved();
  };
  const clear = () => {
    setFilters({ query: '', role: '' });
    search.current?.focus();
  };

  return (
    <>
      <PageHeader title={t('admin.users.title')} />

      {failed ? (
        <p className="ims-state">{t('admin.errors.loadFailed')}</p>
      ) : loading && !users ? (
        <p className="ims-state" role="status">
          {t('common.loading')}
        </p>
      ) : !users || users.length === 0 ? (
        <p className="ims-state">{t('admin.users.empty')}</p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-4">
            <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1.5">
              <label className="ims-label" htmlFor={`${id}-search`}>
                {t('admin.users.search')}
              </label>
              <input
                ref={search}
                id={`${id}-search`}
                type="search"
                className="ims-input"
                autoComplete="off"
                value={filters.query}
                onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
              />
            </div>
            <div className="flex w-full flex-col gap-1.5 sm:w-48">
              <label className="ims-label" htmlFor={`${id}-role`}>
                {t('admin.users.role')}
              </label>
              <select
                id={`${id}-role`}
                className="ims-input"
                value={filters.role}
                onChange={(e) =>
                  setFilters((f) => ({ ...f, role: e.target.value as Filters['role'] }))
                }
              >
                <option value="">{t('admin.users.allRoles')}</option>
                {FILTER_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {t(`roles.${r}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <p
            ref={count}
            tabIndex={-1}
            role="status"
            aria-atomic="true"
            className="mb-3 text-small text-muted"
          >
            {t('admin.users.count', { shown: shown.length, total: users.length })}
          </p>

          {shown.length === 0 ? (
            <div className="ims-state flex flex-col items-center gap-4">
              <p>{t('admin.users.noResults')}</p>
              {filtered && (
                <button type="button" className="ims-btn-outline" onClick={clear}>
                  {t('admin.users.clearFilters')}
                </button>
              )}
            </div>
          ) : (
            // `relative`: the visually hidden texts (caption, Edit column) stay inside the scrolling card, so on a
            // narrow screen only the table scrolls, not the page.
            <div className="ims-table-card relative">
              <table className="ims-table">
                <caption className="sr-only">{t('admin.users.title')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('admin.users.name')}</th>
                    <th scope="col">{t('admin.users.email')}</th>
                    <th scope="col">{t('admin.users.department')}</th>
                    <th scope="col">{t('admin.users.role')}</th>
                    <th scope="col">
                      <span className="sr-only">{t('admin.actions.edit')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((user) => (
                    <tr key={user.id}>
                      <td>
                        {user.fullName}
                        {user.id === signedIn?.id && (
                          <span className="ms-2 whitespace-nowrap text-small text-muted">
                            ({t('admin.users.you')})
                          </span>
                        )}
                      </td>
                      <td dir="ltr" className="text-start">
                        <span className="block max-w-48 truncate sm:max-w-none" title={user.email}>
                          {user.email}
                        </span>
                      </td>
                      <td>
                        {user.department?.trim() || (
                          <span className="text-muted">{t('profile.notSet')}</span>
                        )}
                      </td>
                      <td>
                        <span className="ims-badge whitespace-nowrap">
                          {t(`roles.${user.role}`)}
                        </span>
                      </td>
                      <td className="text-end">
                        <button
                          id={`${id}-edit-${user.id}`}
                          type="button"
                          className="ims-btn-text"
                          aria-label={`${t('admin.actions.edit')}: ${user.fullName}`}
                          onClick={() => setEditing(user)}
                        >
                          {t('admin.actions.edit')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {editing && (
        <EditUserDialog
          user={editing}
          self={editing.id === signedIn?.id}
          onUpdated={updated}
          onSaved={saved}
          onClose={close}
        />
      )}
    </>
  );
}
