import { useEffect, useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useI18n } from '../i18n/context';
import { ExportButtons } from './export/ExportButtons';
import { fileDate } from './export/files';
import type { ExportDocument } from './export/model';
import {
  fieldsReportApi,
  type FieldsReportFilters,
  type FieldsReport as Report,
} from './fieldsReportApi';
import type { ReportArea } from './monthlyReportApi';

const MONTH = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;

/** The current year in Asia/Hebron (the official IMS day, AD-62), the year first offered when a month is chosen. */
const currentYear = () =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(new Date());

/**
 * The fields report (PDF §6 «تقرير المجالات», for HR and the Admin): for every field, the number of applications, of
 * accepted applications and of completed trainings (NEW-39: the training's final assignment is Completed or Ended
 * early). Filtered by submission month (NEW-12: in Asia/Hebron, on the server; no month means all time), by field and by
 * mentor (NEW-12: the mentor of the training's final assignment). The choices are kept in the address.
 */
export function FieldsReport({ area, backTo }: { area: ReportArea; backTo: string }) {
  const { t, language } = useI18n();
  const id = useId();
  const [params, setParams] = useSearchParams();
  const fieldId = params.get('field') ?? '';
  const month = MONTH.test(params.get('month') ?? '') ? params.get('month')! : '';
  const employeeId = params.get('employee') ?? '';
  const [year, monthNumber] = month ? (month.split('-') as [string, string]) : ['', ''];
  const filtered = Boolean(fieldId || month || employeeId);
  const key = `${fieldId}|${month}|${employeeId}`;

  // Every field without filters (also the field filter's choices), then the filtered report when a filter is chosen.
  const [all, setAll] = useState<{ data: Report | null; failed: boolean }>();
  const [one, setOne] = useState<{ key: string; data: Report | null; failed: boolean }>();
  const [mentors, setMentors] = useState<FieldsReportFilters | null>(null);
  const [mentorsFailed, setMentorsFailed] = useState(false);
  // What is typed in the year box while it is not (yet) a valid year; replaced once the chosen month changes.
  const [yearDraft, setYearDraft] = useState<{ base: string; text: string } | null>(null);
  const yearText = yearDraft?.base === year ? yearDraft.text : year;
  const yearValid = /^[1-9]\d{3}$/.test(yearText);

  useEffect(() => {
    fieldsReportApi.report(area).then(
      (data) => setAll({ data, failed: false }),
      () => setAll({ data: null, failed: true }),
    );
    fieldsReportApi.filters(area).then(setMentors, () => setMentorsFailed(true));
  }, [area]);

  useEffect(() => {
    if (!filtered) return;
    let current = true;
    fieldsReportApi.report(area, { fieldId, month, employeeId }).then(
      (data) => current && setOne({ key, data, failed: false }),
      () => current && setOne({ key, data: null, failed: true }),
    );
    return () => {
      current = false;
    };
  }, [area, filtered, key, fieldId, month, employeeId]);

  const shown = filtered ? (one?.key === key ? one : undefined) : all;

  const update = (changes: { field?: string; month?: string; employee?: string }) => {
    const next = { field: fieldId, month, employee: employeeId, ...changes };
    setParams(Object.fromEntries(Object.entries(next).filter(([, value]) => value)), {
      replace: true,
    });
  };
  const monthName = (m: number) =>
    new Intl.DateTimeFormat(language, { month: 'long', timeZone: 'UTC' }).format(
      Date.UTC(2000, m - 1, 1),
    );
  const monthLabel = month
    ? new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
        Date.UTC(Number(year), Number(monthNumber) - 1, 1),
      )
    : t('reports.fields.allMonths');

  /** Exactly what the table shows, with the filters in use. */
  const exportDocument = (): ExportDocument | null => {
    if (!shown?.data) return null;
    const fieldName = all?.data?.rows.find((r) => r.field.id === fieldId)?.field.name;
    const mentorName = mentors?.employees.find((e) => e.id === employeeId)?.fullName;
    return {
      title: t('reports.fields.title'),
      details: [
        `${t('reports.fields.month')}: ${monthLabel}`,
        `${t('reports.fields.field')}: ${fieldName ?? t('reports.fields.allFields')}`,
        `${t('reports.fields.mentor')}: ${mentorName ?? t('reports.fields.allMentors')}`,
      ],
      generated: t('reports.export.generated', { date: new Date().toLocaleString(language) }),
      direction: language === 'ar' ? 'rtl' : 'ltr',
      language,
      fileName: `ims-fields-report-${fileDate()}`,
      sections: [
        {
          columns: [
            { label: t('reports.fields.field'), width: 3 },
            { label: t('reports.fields.applications'), numeric: true },
            { label: t('reports.fields.accepted'), numeric: true },
            { label: t('reports.fields.completed'), numeric: true },
          ],
          rows: shown.data.rows.map((row) => [
            row.field.name,
            row.applications,
            row.accepted,
            row.completed,
          ]),
          empty: t(fieldId ? 'reports.fields.noMatch' : 'reports.fields.empty'),
        },
      ],
    };
  };

  return (
    <>
      <Link to={backTo} className="ims-btn-text mb-4 inline-flex">
        {t('reports.back')}
      </Link>
      <h1 className="ims-page-title mb-2">{t('reports.fields.title')}</h1>
      <p className="mb-8 text-muted">{t('reports.fields.description')}</p>

      <form
        role="search"
        aria-label={t('reports.fields.filters')}
        className="mb-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(event) => event.preventDefault()}
      >
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-month`}>
            {t('reports.fields.month')}
          </label>
          <select
            id={`${id}-month`}
            className="ims-input"
            value={monthNumber}
            onChange={(e) =>
              update({ month: e.target.value ? `${year || currentYear()}-${e.target.value}` : '' })
            }
          >
            <option value="">{t('reports.fields.allMonths')}</option>
            {Array.from({ length: 12 }, (_, i) => {
              const value = String(i + 1).padStart(2, '0');
              return (
                <option key={value} value={value}>
                  {monthName(i + 1)}
                </option>
              );
            })}
          </select>
        </div>

        {month && (
          <div className="flex flex-col gap-1">
            <label className="ims-label" htmlFor={`${id}-year`}>
              {t('reports.fields.year')}
            </label>
            <input
              id={`${id}-year`}
              className="ims-input"
              inputMode="numeric"
              maxLength={4}
              value={yearText}
              aria-invalid={!yearValid}
              aria-describedby={yearValid ? undefined : `${id}-year-error`}
              onChange={(e) => {
                const value = e.target.value.trim();
                setYearDraft({ base: year, text: value });
                if (/^[1-9]\d{3}$/.test(value)) update({ month: `${value}-${monthNumber}` });
              }}
            />
            {!yearValid && (
              <p id={`${id}-year-error`} className="ims-error">
                {t('reports.fields.yearInvalid')}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-field`}>
            {t('reports.fields.field')}
          </label>
          <select
            id={`${id}-field`}
            className="ims-input"
            value={fieldId}
            onChange={(e) => update({ field: e.target.value })}
          >
            <option value="">{t('reports.fields.allFields')}</option>
            {all?.data?.rows.map((row) => (
              <option key={row.field.id} value={row.field.id}>
                {row.field.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-mentor`}>
            {t('reports.fields.mentor')}
          </label>
          <select
            id={`${id}-mentor`}
            className="ims-input"
            value={employeeId}
            onChange={(e) => update({ employee: e.target.value })}
          >
            <option value="">{t('reports.fields.allMentors')}</option>
            {mentors?.employees.map((e) => (
              <option key={e.id} value={e.id}>
                {e.fullName}
              </option>
            ))}
          </select>
        </div>
      </form>

      {mentorsFailed && (
        <p role="alert" className="ims-error mb-4">
          {t('reports.fields.filtersFailed')}
        </p>
      )}

      <div className="mb-4 flex justify-end">
        <ExportButtons build={exportDocument} disabled={!shown?.data} />
      </div>

      {!shown ? (
        <p className="ims-state" role="status">
          {t('common.loading')}
        </p>
      ) : shown.failed ? (
        <p className="ims-state" role="alert">
          {t('reports.fields.loadFailed')}
        </p>
      ) : shown.data!.rows.length === 0 ? (
        <p className="ims-state">
          {t(fieldId ? 'reports.fields.noMatch' : 'reports.fields.empty')}
        </p>
      ) : (
        <div className="ims-table-card">
          <table className="ims-table">
            <caption className="sr-only">{t('reports.fields.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('reports.fields.field')}</th>
                <th scope="col">{t('reports.fields.applications')}</th>
                <th scope="col">{t('reports.fields.accepted')}</th>
                <th scope="col">{t('reports.fields.completed')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.data!.rows.map((row) => (
                <tr key={row.field.id}>
                  <th scope="row" className="font-semibold text-heading">
                    {row.field.name}
                  </th>
                  <td>{row.applications}</td>
                  <td>{row.accepted}</td>
                  <td>{row.completed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
