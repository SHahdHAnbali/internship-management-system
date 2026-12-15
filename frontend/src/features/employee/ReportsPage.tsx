import { useI18n } from '../../i18n/context';
import { ReportList } from '../../reports/ReportList';

/** Employee: their own reports (PDF §2 matrix «تقاريره فقط»; §6 the mentor profile "for the employee themself"). */
export function ReportsPage() {
  const { t } = useI18n();
  return (
    <>
      <h1 className="ims-page-title mb-8">{t('employee.reports.title')}</h1>
      <ReportList
        reports={[
          {
            to: '/employee/reports/mentor-profile',
            label: t('reports.mentorProfile.title'),
            icon: 'mentorProfile',
          },
        ]}
      />
    </>
  );
}
