import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { AreaShell } from '../../components/AreaShell';
import { useI18n } from '../../i18n/context';
import { hrApi } from './hrApi';
import { HrSignatureStatusContext, type HrSignatureStatus } from './signatureStatus';

/**
 * The HR area, so far: training applications (review, accept, reject), employees' mentor requests, the trainings
 * (read-only), the final evaluations it gives as the responsible HR (R27, read-only so far) and the reports, so far the
 * trainee history (PDF §4, §6). C8 / D3: a warning above every HR page while the HR user has no signature, with a link
 * to upload it (in the account only: no e-mail, notification or reminder).
 */
export function HrArea() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const [status, setStatus] = useState<HrSignatureStatus['status']>('unknown');
  const refresh = useCallback(() => {
    hrApi.signature().then(
      (s) =>
        setStatus(
          s && typeof s === 'object' && 'uploaded' in s
            ? s.uploaded
              ? 'present'
              : 'missing'
            : 'unknown',
        ),
      () => setStatus('unknown'),
    );
  }, []);
  // Read on entering the area and on every navigation inside it (and after an upload, by the signature page).
  useEffect(refresh, [refresh, pathname]);
  const value = useMemo(() => ({ status, refresh }), [status, refresh]);

  return (
    <HrSignatureStatusContext.Provider value={value}>
      <AreaShell
        tabs={[
          { to: '/hr/applications', label: 'hr.nav.applications' },
          { to: '/hr/mentor-requests', label: 'hr.nav.mentorRequests' },
          { to: '/hr/trainings', label: 'hr.nav.trainings' },
          { to: '/hr/evaluations', label: 'hr.nav.evaluations' },
          { to: '/hr/certificates', label: 'hr.nav.certificates' },
          { to: '/hr/signature', label: 'hr.nav.signature' },
          { to: '/hr/reports', label: 'hr.nav.reports' },
          { to: '/hr/profile', label: 'profile.nav' },
        ]}
      >
        {status === 'missing' && pathname !== '/hr/signature' && (
          <section
            aria-labelledby="hr-signature-missing"
            className="mb-6 flex flex-wrap items-center justify-between gap-4 rounded-card border border-primary bg-primary-soft px-4 py-3"
          >
            <p id="hr-signature-missing" className="text-heading">
              {t('hr.signature.missingWarning')}
            </p>
            <Link to="/hr/signature" className="ims-btn-outline">
              {t('hr.signature.upload')}
            </Link>
          </section>
        )}
        <Outlet />
      </AreaShell>
    </HrSignatureStatusContext.Provider>
  );
}
