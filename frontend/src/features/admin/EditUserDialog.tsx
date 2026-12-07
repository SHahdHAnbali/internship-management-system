import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../../components/Dialog';
import { useI18n } from '../../i18n/context';
import { adminApi } from './adminApi';
import { adminErrorKey } from './feedback';
import { STAFF_ROLES, type User, type UserRole } from './models';

/**
 * Admin: change one user's role (PDF §2, §4). The choice stays in this dialog until Save; Cancel, Esc or closing
 * discards it. Granting Admin to someone who is not an Admin asks for a second, explicit confirmation first. Exactly one
 * request is sent per confirmed save. The rules stay on the server (an Admin never changes their own role; the last
 * Admin cannot be removed): a refusal is explained here and the chosen role is kept so the Admin can change it.
 */
export function EditUserDialog({
  user,
  onSaved,
  onClose,
}: {
  user: User;
  onSaved: (updated: User) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [role, setRole] = useState<UserRole>(user.role);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const confirmText = useRef<HTMLParagraphElement>(null);
  const unchanged = role === user.role;
  const elevation = role === 'Admin' && user.role !== 'Admin';

  useEffect(() => {
    if (confirming) confirmText.current?.focus();
  }, [confirming]);

  const save = async () => {
    if (unchanged || sending.current) return;
    sending.current = true;
    setSaving(true);
    try {
      onSaved(await adminApi.changeUserRole(user.id, role));
    } catch (failure) {
      setError(adminErrorKey(failure));
      setConfirming(false);
      setSaving(false);
      sending.current = false;
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (unchanged || saving) return;
    if (elevation) setConfirming(true);
    else void save();
  };

  return (
    <Dialog
      open
      title={t('admin.users.editTitle', { name: user.fullName })}
      // While the request runs, Esc does not close: the outcome must be shown, not lost.
      onClose={saving ? () => undefined : onClose}
    >
      <div className="flex flex-col gap-4">
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div>
            <dt className="text-small text-muted">{t('admin.users.name')}</dt>
            <dd className="font-semibold">{user.fullName}</dd>
          </div>
          <div>
            <dt className="text-small text-muted">{t('admin.users.email')}</dt>
            <dd dir="ltr" className="text-start font-semibold">
              {user.email}
            </dd>
          </div>
          <div>
            <dt className="text-small text-muted">{t('admin.users.department')}</dt>
            <dd className="font-semibold">{user.department ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-small text-muted">{t('admin.users.currentRole')}</dt>
            <dd className="font-semibold">{t(`roles.${user.role}`)}</dd>
          </div>
        </dl>

        {!confirming ? (
          <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${id}-role`} className="ims-label">
                {t('admin.users.newRole')}
              </label>
              <select
                id={`${id}-role`}
                className="ims-input"
                value={role}
                disabled={saving}
                aria-invalid={!!error}
                aria-describedby={error ? `${id}-error` : undefined}
                onChange={(e) => {
                  setRole(e.target.value as UserRole);
                  setError(null);
                }}
              >
                {STAFF_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {t(`roles.${r}`)}
                  </option>
                ))}
              </select>
              {error && (
                <p id={`${id}-error`} className="ims-error" role="alert">
                  {t(error)}
                </p>
              )}
              {unchanged && !error && (
                <p id={`${id}-unchanged`} className="text-small text-muted">
                  {t('admin.users.unchanged')}
                </p>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className="ims-btn-outline" disabled={saving} onClick={onClose}>
                {t('admin.actions.cancel')}
              </button>
              <button
                type="submit"
                className="ims-btn-primary"
                aria-disabled={unchanged || saving}
                aria-describedby={unchanged && !error ? `${id}-unchanged` : undefined}
              >
                {t('admin.actions.save')}
              </button>
            </div>
          </form>
        ) : (
          <section className="flex flex-col gap-4" aria-labelledby={`${id}-confirm-title`}>
            <h3 id={`${id}-confirm-title`} className="font-semibold text-heading">
              {t('admin.users.confirmAdminTitle')}
            </h3>
            <p ref={confirmText} tabIndex={-1}>
              {t('admin.users.confirmAdminText', { name: user.fullName })}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="ims-btn-outline"
                disabled={saving}
                onClick={() => setConfirming(false)}
              >
                {t('admin.users.back')}
              </button>
              <button
                type="button"
                className="ims-btn-primary"
                aria-disabled={saving}
                onClick={() => void save()}
              >
                {t('admin.users.confirmAdmin')}
              </button>
            </div>
          </section>
        )}
      </div>
    </Dialog>
  );
}
