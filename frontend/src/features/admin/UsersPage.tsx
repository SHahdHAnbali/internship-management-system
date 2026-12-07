import { useId, useState } from 'react';
import { useAuth } from '../../auth/context';
import { useI18n } from '../../i18n/context';
import { PageHeader } from './AdminLayout';
import { adminApi } from './adminApi';
import { EditUserDialog } from './EditUserDialog';
import { useAdminFeedback } from './feedback';
import type { User } from './models';
import { useLoad } from './useLoad';

/**
 * Admin: users and their roles (PDF §2, §4). Staff accounts are created as Employee on first Google sign-in;
 * the Admin grants higher roles here, in a dialog that saves only on Save (EditUserDialog). An Admin cannot change their
 * own role (their own department they can, Phase 2B), and a change that would leave no Admin is refused (owner
 * decisions AUD-01, AUD-02, AUD-03). The API enforces both; this page only explains them.
 */
export function UsersPage() {
  const { t } = useI18n();
  const { user: signedIn } = useAuth();
  const ownRoleHint = useId();
  const feedback = useAdminFeedback();
  const {
    data: users,
    setData,
    loading,
    failed,
  } = useLoad('users', adminApi.listUsers, feedback.error);
  const [editing, setEditing] = useState<User | null>(null);

  const updated = (changed: User) =>
    setData((current) => current?.map((u) => (u.id === changed.id ? changed : u)) ?? null);
  const saved = (changed: User) => {
    updated(changed);
    setEditing(null);
    feedback.saved();
  };

  return (
    <>
      <PageHeader title={t('admin.users.title')} />

      {failed ? (
        <p className="ims-state">{t('admin.errors.loadFailed')}</p>
      ) : !loading && users?.length === 0 ? (
        <p className="ims-state">{t('admin.users.empty')}</p>
      ) : (
        users && (
          <div className="ims-table-card">
            <table className="ims-table">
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
                {users.map((user) => {
                  const own = user.id === signedIn?.id;
                  return (
                    <tr key={user.id}>
                      <td>{user.fullName}</td>
                      <td dir="ltr" className="text-start">
                        {user.email}
                      </td>
                      <td className="text-muted!">{user.department}</td>
                      <td>{t(`roles.${user.role}`)}</td>
                      <td className="text-end">
                        <button
                          type="button"
                          className="ims-btn-text"
                          aria-label={`${t('admin.actions.edit')}: ${user.fullName}`}
                          aria-describedby={own ? ownRoleHint : undefined}
                          onClick={() => setEditing(user)}
                        >
                          {t('admin.actions.edit')}
                        </button>
                        {own && (
                          <p id={ownRoleHint} className="mt-1 text-small text-muted">
                            {t('admin.users.ownRole')}
                          </p>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}

      {editing && (
        <EditUserDialog
          user={editing}
          self={editing.id === signedIn?.id}
          onUpdated={updated}
          onSaved={saved}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
