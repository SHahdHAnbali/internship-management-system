import { Link } from 'react-router';
import { useI18n } from '../../i18n/context';

/**
 * HR: the reports (PDF §6 «السجلات والتقارير»): monthly, fields, mentor profile, hiring pipeline (R41) and trainee
 * history, each with its filters and Excel / PDF export.
 */
export function ReportsPage() {
  const { t } = useI18n();
  return (
    <>
      <h1 className="ims-page-title mb-8">{t('hr.reports.title')}</h1>
      <ul className="grid gap-4 sm:grid-cols-2">
        <li className="ims-card">
          <h2 className="mb-1 text-h3 font-semibold text-heading">
            <Link to="/hr/reports/monthly">{t('reports.monthly.title')}</Link>
          </h2>
          <p className="text-muted">{t('reports.monthly.description')}</p>
        </li>
        <li className="ims-card">
          <h2 className="mb-1 text-h3 font-semibold text-heading">
            <Link to="/hr/reports/fields">{t('reports.fields.title')}</Link>
          </h2>
          <p className="text-muted">{t('reports.fields.description')}</p>
        </li>
        <li className="ims-card">
          <h2 className="mb-1 text-h3 font-semibold text-heading">
            <Link to="/hr/reports/mentor-profile">{t('reports.mentorProfile.title')}</Link>
          </h2>
          <p className="text-muted">{t('reports.mentorProfile.description')}</p>
        </li>
        <li className="ims-card">
          <h2 className="mb-1 text-h3 font-semibold text-heading">
            <Link to="/hr/reports/hiring-pipeline">{t('reports.hiringPipeline.title')}</Link>
          </h2>
          <p className="text-muted">{t('reports.hiringPipeline.description')}</p>
        </li>
        <li className="ims-card">
          <h2 className="mb-1 text-h3 font-semibold text-heading">
            <Link to="/hr/reports/trainee-history">{t('hr.reports.traineeHistory.title')}</Link>
          </h2>
          <p className="text-muted">{t('hr.reports.traineeHistory.description')}</p>
        </li>
      </ul>
    </>
  );
}
