import { useI18n } from '../../i18n/context';
import { ReportList } from '../../reports/ReportList';

/**
 * HR: the reports (PDF §6 «السجلات والتقارير»): monthly, fields, mentor profile, hiring pipeline (R41) and trainee
 * history, each with its filters and Excel / PDF export.
 */
export function ReportsPage() {
  const { t } = useI18n();
  return (
    <>
      <h1 className="ims-page-title mb-8">{t('hr.reports.title')}</h1>
      <div className="flex flex-col gap-8">
        <ReportList
          title={t('reports.groups.training')}
          reports={[
            { to: '/hr/reports/monthly', label: t('reports.monthly.title'), icon: 'monthly' },
            { to: '/hr/reports/fields', label: t('reports.fields.title'), icon: 'fields' },
          ]}
        />
        <ReportList
          title={t('reports.groups.people')}
          reports={[
            {
              to: '/hr/reports/mentor-profile',
              label: t('reports.mentorProfile.title'),
              icon: 'mentorProfile',
            },
            {
              to: '/hr/reports/hiring-pipeline',
              label: t('reports.hiringPipeline.title'),
              icon: 'hiringPipeline',
            },
            {
              to: '/hr/reports/trainee-history',
              label: t('hr.reports.traineeHistory.title'),
              icon: 'traineeHistory',
            },
          ]}
        />
      </div>
    </>
  );
}
