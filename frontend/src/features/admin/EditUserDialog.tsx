import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../../components/Dialog';
import { useI18n } from '../../i18n/context';
import { ApiError } from '../../lib/api';
import { adminApi } from './adminApi';
import { adminErrorKey } from './feedback';
import { STAFF_ROLES, type User, type UserRole } from './models';

/** `employees.department`: at most 200 characters once trimmed (the API checks it again). */
const DEPARTMENT_MAX_LENGTH = 200;

const departmentOf = (user: User) => user.department?.trim() || null;

/**
 * Admin: change one user's department and role (PDF §2, §4; Phase 2B). The choices stay in this dialog until Save;
 * Cancel, Esc or closing discards them. Save sends only what changed, with the existing endpoints: the department first,
 * then the role. Granting Admin to someone who is not an Admin asks for a second, explicit confirmation first.
 *
 * On the Admin's own account (`self`) only the department can be changed: the role is shown but locked, and no role
 * request is ever sent (the API refuses it too). The other rules stay on the server (the last Admin cannot be removed):
 * a refusal is explained here and the choices are kept. If the department was saved but the role was not, the dialog
 * says so, stays open, and the saved department becomes the starting point (a new Save does not send it again).
 */
export function EditUserDialog({
  user,
  self = false,
  onUpdated,
  onSaved,
  onClose,
}: {
  user: User;
  /** The signed-in Admin's own account: the role is locked. */
  self?: boolean;
  /** A part was saved (the department) while the dialog stays open. */
  onUpdated: (updated: User) => void;
  /** Everything chosen was saved: the dialog closes. */
  onSaved: (updated: User) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [stored, setStored] = useState<User>(user);
  const [department, setDepartment] = useState(user.department ?? '');
  const [role, setRole] = useState<UserRole>(user.role);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [departmentError, setDepartmentError] = useState<string | null>(null);
  const [partial, setPartial] = useState(false);
  const sending = useRef(false);
  const confirmText = useRef<HTMLParagraphElement>(null);

  const departmentValue = department.trim() === '' ? null : department.trim();
  const departmentChanged = departmentValue !== departmentOf(stored);
  const roleChanged = !self && role !== stored.role;
  const unchanged = !departmentChanged && !roleChanged;
  const elevation = roleChanged && role === 'Admin' && stored.role !== 'Admin';
  const hasError = !!roleError || !!departmentError;

  useEffect(() => {
    if (confirming) confirmText.current?.focus();
  }, [confirming]);

  const done = () => {
    setSaving(false);
    sending.current = false;
  };

  const save = async () => {
    if (unchanged || sending.current) return;
    sending.current = true;
    setSaving(true);
    setRoleError(null);
    setDepartmentError(null);
    setPartial(false);
    let current = stored;
    if (departmentChanged) {
      try {
        current = await adminApi.changeUserDepartment(user.id, departmentValue);
      } catch (failure) {
        setDepartmentError(
          failure instanceof ApiError && failure.status === 400
            ? 'admin.users.departmentInvalid'
            : adminErrorKey(failure),
        );
        setConfirming(false);
        return done();
      }
    }
    if (roleChanged) {
      try {
        current = await adminApi.changeUserRole(user.id, role);
      } catch (failure) {
        if (departmentChanged) {
          // Saved: it becomes the starting point, the table shows it, and a new Save sends the role only.
          setStored(current);
          setDepartment(current.department ?? '');
          onUpdated(current);
          setPartial(true);
        }
        setRoleError(adminErrorKey(failure));
        setConfirming(false);
        return done();
      }
    }
    onSaved(current);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (unchanged || saving) return;
    if ((departmentValue ?? '').length > DEPARTMENT_MAX_LENGTH) {
      setDepartmentError('admin.users.departmentTooLong');
      return;
    }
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
            <dd className="font-semibold">{departmentOf(stored) ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-small text-muted">{t('admin.users.currentRole')}</dt>
            <dd className="font-semibold">{t(`roles.${stored.role}`)}</dd>
          </div>
        </dl>

        {partial && (
          <p className="ims-card text-small text-heading" role="status">
            {t('admin.users.partialSaved')}
          </p>
        )}

        {!confirming ? (
          <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${id}-department`} className="ims-label">
                {t('admin.users.newDepartment')}
              </label>
              <input
                id={`${id}-department`}
                type="text"
                className="ims-input"
                value={department}
                disabled={saving}
                autoComplete="off"
                aria-invalid={!!departmentError}
                aria-describedby={departmentError ? `${id}-department-error` : undefined}
                onChange={(e) => {
                  setDepartment(e.target.value);
                  setDepartmentError(null);
                }}
              />
              {departmentError && (
                <p id={`${id}-department-error`} className="ims-error" role="alert">
                  {t(departmentError, { max: DEPARTMENT_MAX_LENGTH })}
                </p>
              )}
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${id}-role`} className="ims-label">
                {t('admin.users.newRole')}
              </label>
              <select
                id={`${id}-role`}
                className="ims-input disabled:bg-surface-subtle disabled:text-muted"
                value={self ? stored.role : role}
                disabled={saving || self}
                aria-invalid={!!roleError}
                aria-describedby={
                  [roleError && `${id}-error`, self && `${id}-own-role`]
                    .filter(Boolean)
                    .join(' ') || undefined
                }
                onChange={(e) => {
                  setRole(e.target.value as UserRole);
                  setRoleError(null);
                }}
              >
                {STAFF_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {t(`roles.${r}`)}
                  </option>
                ))}
              </select>
              {self && (
                <p id={`${id}-own-role`} className="text-small text-muted">
                  {t('admin.users.ownRoleLocked')}
                </p>
              )}
              {roleError && (
                <p id={`${id}-error`} className="ims-error" role="alert">
                  {t(roleError)}
                </p>
              )}
            </div>

            {unchanged && !hasError && (
              <p id={`${id}-unchanged`} className="text-small text-muted">
                {t('admin.users.unchanged')}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className="ims-btn-outline" disabled={saving} onClick={onClose}>
                {t('admin.actions.cancel')}
              </button>
              <button
                type="submit"
                className="ims-btn-primary"
                aria-disabled={unchanged || saving}
                aria-describedby={unchanged && !hasError ? `${id}-unchanged` : undefined}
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
