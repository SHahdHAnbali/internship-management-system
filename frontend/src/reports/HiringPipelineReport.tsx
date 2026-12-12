import { useEffect, useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useI18n } from '../i18n/context';
import { ExportButtons } from './export/ExportButtons';
import { fileDate } from './export/files';
import type { ExportDocument } from './export/model';
import {
  hiringPipelineApi,
  type HiringCandidate,
  type HiringPipelineOptions,
} from './hiringPipelineApi';
import type { VerbalGrade } from './mentorProfileApi';

const YEAR = /^[1-9]\d{3}$/;
const ALL = 'all';

/** The current year in Asia/Hebron (the official IMS day, AD-62): the default year. */
const currentYear = () =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(new Date());

/** A calendar date (`YYYY-MM-DD`) in the viewer's language, as the other reports show dates. */
const formatDate = (value: string, language: string) =>
  new Date(`${value}T00:00:00Z`).toLocaleDateString(language, { timeZone: 'UTC' });

/** What the page shows for one choice of filters (never another choice's rows). */
interface Loaded {
  key: string;
  failed: boolean;
  rows?: HiringCandidate[];
}

/**
 * The hiring pipeline (PDF §6 «خط التوظيف», R41, AD-76; HR only): the trainees recommended for hiring by the final
 * evaluation of their latest training, ranked by that evaluation (the server ranks; only the verbal grade is shown).
 * Filters in the address: the year the training began (the current year by default; "all years" on request), the field
 * and the final mentor, all applied by the server to each trainee's latest training. Read-only: no link to an evaluation.
 */
export function HiringPipelineReport() {
  const { t, language } = useI18n();
  const id = useId();
  const [params, setParams] = useSearchParams();
  const yearParam = params.get('year') ?? '';
  const year = yearParam === ALL ? ALL : YEAR.test(yearParam) ? yearParam : currentYear();
  const fieldId = params.get('field') ?? '';
  const employeeId = params.get('employee') ?? '';
  const key = `${year}|${fieldId}|${employeeId}`;

  const [loaded, setLoaded] = useState<Loaded>();
  // The last choices received, kept while the next result loads.
  const [options, setOptions] = useState<HiringPipelineOptions>({
    years: [],
    fields: [],
    mentors: [],
  });

  useEffect(() => {
    let current = true;
    hiringPipelineApi
      .get({
        year: year === ALL ? undefined : year,
        fieldId: fieldId || undefined,
        employeeId: employeeId || undefined,
      })
      .then(
        (data) => {
          if (!current) return;
          setOptions(data.options);
          setLoaded({ key, failed: false, rows: data.rows });
        },
        () => current && setLoaded({ key, failed: true }),
      );
    return () => {
      current = false;
    };
  }, [key, year, fieldId, employeeId]);

  const update = (changes: { year?: string; field?: string; employee?: string }) => {
    const next = {
      year: yearParam && year !== currentYear() ? year : '',
      field: fieldId,
      employee: employeeId,
      ...changes,
    };
    if (next.year === currentYear()) next.year = ''; // the default stays out of the address
    setParams(Object.fromEntries(Object.entries(next).filter(([, value]) => value)), {
      replace: true,
    });
  };

  const shown = loaded?.key === key ? loaded : undefined;
  const rows = shown && !shown.failed ? (shown.rows ?? []) : undefined;

  const yearChoices = [
    ...new Set([currentYear(), ...options.years.map(String), ...(year === ALL ? [] : [year])]),
  ].sort((x, y) => Number(y) - Number(x));
  const fieldName = options.fields.find((f) => f.id === fieldId)?.name;
  const mentorName = options.mentors.find((m) => m.id === employeeId)?.fullName;

  const gradeText = (grade: VerbalGrade | null) =>
    grade ? t(`evaluation.grades.${grade}`) : t('reports.hiringPipeline.noGrade');
  const periodText = (row: HiringCandidate) =>
    t('reports.hiringPipeline.periodValue', {
      from: formatDate(row.startDate, language),
      to: formatDate(row.endDate, language),
    });
  const cells = (row: HiringCandidate) => [
    row.trainee.fullName ?? '—',
    row.field.name,
    row.mentor.fullName,
    periodText(row),
    gradeText(row.grade),
    t('evaluation.draft.recommendations.Yes'),
  ];

  /** Exactly what the page shows: the filters in use, then the ranked candidates (the empty list says so). */
  const exportDocument = (): ExportDocument | null => {
    if (!rows) return null;
    return {
      title: t('reports.hiringPipeline.title'),
      details: [
        `${t('reports.hiringPipeline.year')}: ${year === ALL ? t('reports.hiringPipeline.allYears') : year}`,
        `${t('reports.hiringPipeline.field')}: ${
          fieldId ? (fieldName ?? '—') : t('reports.hiringPipeline.allFields')
        }`,
        `${t('reports.hiringPipeline.mentor')}: ${
          employeeId ? (mentorName ?? '—') : t('reports.hiringPipeline.allMentors')
        }`,
      ],
      generated: t('reports.export.generated', { date: new Date().toLocaleString(language) }),
      direction: language === 'ar' ? 'rtl' : 'ltr',
      language,
      fileName: `ims-hiring-pipeline-${fileDate()}`,
      sections: [
        {
          columns: [
            { label: t('reports.hiringPipeline.rank'), numeric: true, width: 0.6 },
            { label: t('reports.hiringPipeline.trainee'), width: 2 },
            { label: t('reports.hiringPipeline.field'), width: 1.5 },
            { label: t('reports.hiringPipeline.mentor'), width: 1.8 },
            { label: t('reports.hiringPipeline.period'), width: 2 },
            { label: t('reports.hiringPipeline.grade'), width: 1.2 },
            { label: t('reports.hiringPipeline.recommendation'), width: 1.2 },
          ],
          rows: rows.map((row) => [row.rank, ...cells(row)]),
          empty: t('reports.hiringPipeline.empty'),
        },
      ],
    };
  };

  /** A filter choice from the address that is not (or no longer) offered: kept, shown as unknown. */
  const unknown = (value: string, known: boolean) =>
    value && !known && shown ? <option value={value}>—</option> : null;

  return (
    <>
      <Link to="/hr/reports" className="ims-btn-text mb-4 inline-flex">
        {t('reports.back')}
      </Link>
      <h1 className="ims-page-title mb-2">{t('reports.hiringPipeline.title')}</h1>
      <p className="mb-8 text-muted">{t('reports.hiringPipeline.description')}</p>

      <form
        role="search"
        aria-label={t('reports.hiringPipeline.filters')}
        className="mb-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(event) => event.preventDefault()}
      >
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-year`}>
            {t('reports.hiringPipeline.year')}
          </label>
          <select
            id={`${id}-year`}
            className="ims-input"
            value={year}
            onChange={(e) => update({ year: e.target.value })}
          >
            <option value={ALL}>{t('reports.hiringPipeline.allYears')}</option>
            {yearChoices.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-field`}>
            {t('reports.hiringPipeline.field')}
          </label>
          <select
            id={`${id}-field`}
            className="ims-input"
            value={fieldId}
            onChange={(e) => update({ field: e.target.value })}
          >
            <option value="">{t('reports.hiringPipeline.allFields')}</option>
            {options.fields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
            {unknown(fieldId, !!fieldName)}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-mentor`}>
            {t('reports.hiringPipeline.mentor')}
          </label>
          <select
            id={`${id}-mentor`}
            className="ims-input"
            value={employeeId}
            onChange={(e) => update({ employee: e.target.value })}
          >
            <option value="">{t('reports.hiringPipeline.allMentors')}</option>
            {options.mentors.map((m) => (
              <option key={m.id} value={m.id}>
                {m.fullName}
              </option>
            ))}
            {unknown(employeeId, !!mentorName)}
          </select>
        </div>
      </form>

      <div className="mb-4 flex justify-end">
        <ExportButtons build={exportDocument} disabled={!rows} />
      </div>

      {!shown ? (
        <p className="ims-state" role="status">
          {t('common.loading')}
        </p>
      ) : shown.failed ? (
        <p className="ims-state" role="alert">
          {t('reports.hiringPipeline.loadFailed')}
        </p>
      ) : !rows || rows.length === 0 ? (
        <p className="ims-state">{t('reports.hiringPipeline.empty')}</p>
      ) : (
        <div className="ims-table-card">
          <table className="ims-table">
            <caption className="sr-only">{t('reports.hiringPipeline.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('reports.hiringPipeline.rank')}</th>
                <th scope="col">{t('reports.hiringPipeline.trainee')}</th>
                <th scope="col">{t('reports.hiringPipeline.field')}</th>
                <th scope="col">{t('reports.hiringPipeline.mentor')}</th>
                <th scope="col">{t('reports.hiringPipeline.period')}</th>
                <th scope="col">{t('reports.hiringPipeline.grade')}</th>
                <th scope="col">{t('reports.hiringPipeline.recommendation')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const [trainee, ...rest] = cells(row);
                return (
                  <tr key={row.trainee.id}>
                    <td>{row.rank}</td>
                    {/* The trainee names the row (second column, after the rank): drawn like the other cells. */}
                    <th
                      scope="row"
                      className="border-t border-divider bg-transparent font-semibold text-heading"
                    >
                      {trainee}
                    </th>
                    {rest.map((text, i) => (
                      <td key={i}>{text}</td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-4 text-small text-muted">{t('reports.hiringPipeline.hint')}</p>
    </>
  );
}
