import { useCallback, useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../auth/context';
import { useI18n } from '../../i18n/context';
import { errorMessageKey } from '../../lib/errorMessage';
import { previewActive } from '../../preview/mode';
import { profileApi } from './profileApi';

type Department =
  | { state: 'loading' }
  | { state: 'failed'; error: string }
  | { state: 'ready'; value: string | null };
const STAFF = ['Admin', 'HR', 'Employee'];

/** The signed-in staff member's own department (nothing is requested for others, or in Admin Preview Mode). */
function useStaffDepartment(staff: boolean, userId: string | undefined) {
  const [department, setDepartment] = useState<Department>(
    previewActive ? { state: 'ready', value: null } : { state: 'loading' },
  );
  const request = useCallback(
    (isActive: () => boolean) =>
      profileApi.staffProfile().then(
        (profile) =>
          isActive() &&
          setDepartment({ state: 'ready', value: profile.department?.trim() || null }),
        (error: unknown) =>
          isActive() && setDepartment({ state: 'failed', error: errorMessageKey(error) }),
      ),
    [],
  );
  useEffect(() => {
    if (!staff || !userId || previewActive) return;
    let active = true;
    void request(() => active);
    return () => {
      active = false;
    };
  }, [staff, userId, request]);
  const retry = () => {
    setDepartment({ state: 'loading' });
    void request(() => true);
  };
  return { department, retry };
}

/**
 * My profile (Phase 2A): the signed-in user's own account, read-only, in every role's area. Only what the session check
 * (`GET /api/auth/me`) returns is shown (name, e-mail, current role); nothing is fetched by id, so no one can see another
 * account here. It follows the session: a role changed by an Admin shows as soon as the identity is checked again (the
 * area guards then move the user to their new area). A trainee's personal and study details are not repeated here:
 * they stay where they are managed today (My applications, and the completion of missing details).
 *
 * Phase 2B: a staff member (Admin, HR, Employee) also sees their department, read only (set by Admins), from
 * `GET /api/staff/profile` (their own account only). Trainees never request it. In Admin Preview Mode (no server) it is
 * shown as not set.
 */

export function ProfilePage() {
  const { t } = useI18n();
  const { user } = useAuth();
  const id = useId();
  const staff = !!user?.role && STAFF.includes(user.role);
  const { department, retry } = useStaffDepartment(staff, user?.id);
  if (!user) return null;
  const trainee = user.role === 'Trainee';
  const notRecorded = <span className="text-muted">{t('profile.notRecorded')}</span>;

  return (
    <>
      <h1 className="ims-page-title mb-8">{t('profile.title')}</h1>

      <section className="ims-card flex flex-col gap-4" aria-labelledby={`${id}-account`}>
        <h2 id={`${id}-account`} className="text-h3 font-semibold text-heading">
          {t('profile.account')}
        </h2>
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-small text-muted">{t('profile.name')}</dt>
            <dd className="break-words font-semibold text-heading">{user.name ?? notRecorded}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-small text-muted">{t('profile.email')}</dt>
            <dd dir="ltr" className="break-all text-start font-semibold text-heading">
              {user.email}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-small text-muted">{t('profile.role')}</dt>
            <dd className="font-semibold text-heading">
              {user.role ? t(`roles.${user.role}`) : notRecorded}
            </dd>
          </div>
          {staff && (
            <div className="min-w-0">
              <dt className="text-small text-muted">{t('profile.department')}</dt>
              <dd className="break-words font-semibold text-heading" aria-live="polite">
                {department.state === 'loading' ? (
                  <span className="text-muted">{t('common.loading')}</span>
                ) : department.state === 'failed' ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span role="alert" className="ims-error">
                      {t(department.error)}
                    </span>
                    <button type="button" className="ims-btn-text" onClick={retry}>
                      {t('profile.retry')}
                    </button>
                  </span>
                ) : (
                  (department.value ?? <span className="text-muted">{t('profile.notSet')}</span>)
                )}
              </dd>
            </div>
          )}
        </dl>
        <p className="text-small text-muted">
          {t(trainee ? 'profile.readOnlyTrainee' : 'profile.readOnlyStaff')}
        </p>
      </section>

      {trainee && (
        <section className="ims-card mt-6 flex flex-col gap-3" aria-labelledby={`${id}-details`}>
          <h2 id={`${id}-details`} className="text-h3 font-semibold text-heading">
            {t('profile.traineeDetailsTitle')}
          </h2>
          <p>{t('profile.traineeDetails')}</p>
          <Link to="/trainee" className="ims-btn-outline self-start">
            {t('profile.traineeDetailsLink')}
          </Link>
        </section>
      )}
    </>
  );
}
