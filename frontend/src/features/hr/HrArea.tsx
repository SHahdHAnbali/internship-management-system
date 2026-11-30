import { Outlet } from 'react-router';
import { AreaShell } from '../../components/AreaShell';

/**
 * The HR area, so far: training applications (review, accept, reject), employees' mentor requests, the trainings
 * (read-only), the final evaluations it gives as the responsible HR (R27, read-only so far) and the reports, so far the
 * trainee history (PDF §4, §6).
 */
export function HrArea() {
  return (
    <AreaShell
      tabs={[
        { to: '/hr/applications', label: 'hr.nav.applications' },
        { to: '/hr/mentor-requests', label: 'hr.nav.mentorRequests' },
        { to: '/hr/trainings', label: 'hr.nav.trainings' },
        { to: '/hr/evaluations', label: 'hr.nav.evaluations' },
        { to: '/hr/certificates', label: 'hr.nav.certificates' },
        { to: '/hr/reports', label: 'hr.nav.reports' },
      ]}
    >
      <Outlet />
    </AreaShell>
  );
}
