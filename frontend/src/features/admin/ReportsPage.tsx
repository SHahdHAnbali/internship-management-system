import { useI18n } from '../../i18n/context';
import { ReportList } from '../../reports/ReportList';
import { PageHeader } from './AdminLayout';

/** Admin: the reports the PDF gives the Admin (§6): the monthly report and the fields report. */
export function ReportsPage() {
  const { t } = useI18n();
  return (
    <>
      <PageHeader title={t('admin.reports.title')} />
      <ReportList
        reports={[
          { to: '/admin/reports/monthly', label: t('reports.monthly.title'), icon: 'monthly' },
          { to: '/admin/reports/fields', label: t('reports.fields.title'), icon: 'fields' },
        ]}
      />
    </>
  );
}
