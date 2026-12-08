import { useEffect, useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useI18n } from '../i18n/context';
import { ExportButtons } from './export/ExportButtons';
import { fileDate } from './export/files';
import type { ExportDocument } from './export/model';
import {
  mentorProfileApi,
  type MentorProfile,
  type MentorProfileDetail,
  type MentorProfileOptions,
  type VerbalGrade,
} from './mentorProfileApi';

const YEAR = /^[1-9]\d{3}$/;
const ALL = 'all';

/** The current year in Asia/Hebron (the official IMS day, AD-62): the year shown first. */
const currentYear = () =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hebron', year: 'numeric' }).format(new Date());

/** What the page shows for one choice of employee, year and field (never another choice's data). */
interface Loaded {
  key: string;
  failed: boolean;
  rows?: MentorProfile[];
  profile?: MentorProfileDetail;
  options?: MentorProfileOptions;
}

/**
 * The mentor profile (PDF §6 «ملف المدرّب», for HR and each employee for themself): how many trainees each employee has
 * had and how many assignment records, and the average of their final evaluations as a verbal grade (NEW-03, never a
 * number), per year (NEW-13: the year a training's first assignment began).
 *
 * Filters, kept in the address: the year (the current year by default; "all years" on request), the field (all by
 * default; only the employee's own fields are offered) and, for HR, the employee. Changing the employee keeps the year
 * (shown even when the new employee has no training in it) and keeps the field only when the new employee has trained in
 * it. HR without an employee sees every employee's figures; with one (or an employee for themself), the summary and the
 * table by year. The grade counts only the evaluations the viewer may see (AD-68 G4): the server decides.
 */
export function MentorProfileReport({ scope, backTo }: { scope: 'all' | 'own'; backTo: string }) {
  const { t, language } = useI18n();
  const id = useId();
  const [params, setParams] = useSearchParams();
  const employeeId = scope === 'all' ? (params.get('employee') ?? '') : '';
  const yearParam = params.get('year') ?? '';
  const year = yearParam === ALL ? ALL : YEAR.test(yearParam) ? yearParam : currentYear();
  const fieldId = params.get('field') ?? '';
  const key = `${employeeId}|${year}|${fieldId}`;

  // HR: every employee, once (the employee choices).
  const [employees, setEmployees] = useState<MentorProfile['employee'][]>([]);
  const [loaded, setLoaded] = useState<Loaded>();
  // The last choices received, kept while the next result loads.
  const [options, setOptions] = useState<MentorProfileOptions>({ years: [], fields: [] });

  useEffect(() => {
    if (scope !== 'all') return;
    mentorProfileApi.all().then(
      (r) => setEmployees(r.rows.map((row) => row.employee)),
      () => undefined,
    );
  }, [scope]);

  useEffect(() => {
    let current = true;
    const filters = { year: year === ALL ? undefined : year, fieldId: fieldId || undefined };
    const request =
      scope === 'all'
        ? mentorProfileApi
            .all({ ...filters, employeeId: employeeId || undefined })
            .then((r) => ({ rows: r.rows, profile: r.profile, options: r.options }))
        : mentorProfileApi.own(filters).then((p) => ({ profile: p, options: p.options }));
    request.then(
      (data) => {
        if (!current) return;
        setOptions(data.options);
        setLoaded({ key, failed: false, ...data });
      },
      () => current && setLoaded({ key, failed: true }),
    );
    return () => {
      current = false;
    };
  }, [scope, key, employeeId, year, fieldId]);

  const update = (changes: { employee?: string; year?: string; field?: string }) => {
    const next = {
      employee: employeeId,
      year: yearParam && year !== currentYear() ? year : '',
      field: fieldId,
      ...changes,
    };
    if (next.year === currentYear()) next.year = ''; // the default stays out of the address
    setParams(Object.fromEntries(Object.entries(next).filter(([, value]) => value)), {
      replace: true,
    });
  };

  // A field the (new) employee never trained in is dropped before anything is shown for it.
  const fieldInvalid =
    !!fieldId &&
    loaded?.key === key &&
    !loaded.failed &&
    !loaded.options?.fields.some((f) => f.id === fieldId);
  useEffect(() => {
    if (fieldInvalid) update({ field: '' });
  });

  const shown = loaded?.key === key && !fieldInvalid ? loaded : undefined;
  const profile = scope === 'own' || employeeId ? shown?.profile : undefined;
  const noTrainings = !!profile && profile.assignments === 0;

  const yearChoices = [
    ...new Set([currentYear(), ...options.years.map(String), ...(year === ALL ? [] : [year])]),
  ].sort((x, y) => Number(y) - Number(x));
  const fieldName = options.fields.find((f) => f.id === fieldId)?.name;
  const chosenName =
    scope === 'own'
      ? profile?.employee.fullName
      : employees.find((e) => e.id === employeeId)?.fullName;
  const gradeText = (grade: VerbalGrade | null) =>
    grade ? t(`evaluation.grades.${grade}`) : t('reports.mentorProfile.noGrade');
  const yearText = year === ALL ? t('reports.mentorProfile.allYears') : year;

  /** Exactly what the page shows: the employee and filters, then the summary and the table by year (or HR's list). */
  const exportDocument = (): ExportDocument | null => {
    if (!shown || shown.failed) return null;
    const details = [
      `${t('reports.mentorProfile.employee')}: ${
        scope === 'own' || employeeId
          ? (chosenName ?? '—')
          : t('reports.mentorProfile.allEmployees')
      }`,
      `${t('reports.mentorProfile.year')}: ${yearText}`,
      `${t('reports.mentorProfile.field')}: ${fieldName ?? t('reports.mentorProfile.allFields')}`,
    ];
    const base = {
      title: t('reports.mentorProfile.title'),
      details,
      generated: t('reports.export.generated', { date: new Date().toLocaleString(language) }),
      direction: language === 'ar' ? ('rtl' as const) : ('ltr' as const),
      language,
      fileName: `ims-${scope === 'own' ? 'my-' : ''}mentor-profile-${fileDate()}`,
    };
    const counts = [
      { label: t('reports.mentorProfile.trainees'), numeric: true },
      { label: t('reports.mentorProfile.assignments'), numeric: true },
      { label: t('reports.mentorProfile.average'), width: 1.5 },
    ];
    if (profile) {
      if (noTrainings) return null;
      return {
        ...base,
        sections: [
          {
            heading: t('reports.mentorProfile.summary'),
            columns: counts,
            rows: [[profile.trainees, profile.assignments, gradeText(profile.grade)]],
            empty: t('reports.mentorProfile.noTrainings'),
          },
          {
            heading: t('reports.mentorProfile.byYear'),
            columns: [{ label: t('reports.mentorProfile.year') }, ...counts],
            rows: profile.years.map((y) => [
              String(y.year),
              y.trainees,
              y.assignments,
              gradeText(y.grade),
            ]),
            empty: t('reports.mentorProfile.noTrainings'),
          },
        ],
      };
    }
    if (!shown.rows) return null;
    return {
      ...base,
      sections: [
        {
          columns: [{ label: t('reports.mentorProfile.employee'), width: 3 }, ...counts],
          rows: shown.rows.map((row) => [
            row.employee.fullName,
            row.trainees,
            row.assignments,
            gradeText(row.grade),
          ]),
          empty: t(employeeId ? 'reports.mentorProfile.noMatch' : 'reports.mentorProfile.empty'),
        },
      ],
    };
  };

  const figures = (p: MentorProfileDetail) => (
    <>
      <dl className="ims-card mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <dt className="text-small text-muted">{t('reports.mentorProfile.employee')}</dt>
          <dd className="text-h3 font-semibold text-heading">{p.employee.fullName}</dd>
        </div>
        <div>
          <dt className="text-small text-muted">{t('reports.mentorProfile.trainees')}</dt>
          <dd className="text-h3 font-semibold text-heading">{p.trainees}</dd>
        </div>
        <div>
          <dt className="text-small text-muted">{t('reports.mentorProfile.assignments')}</dt>
          <dd className="text-h3 font-semibold text-heading">{p.assignments}</dd>
        </div>
        <div>
          <dt className="text-small text-muted">{t('reports.mentorProfile.average')}</dt>
          <dd className="text-h3 font-semibold text-heading">{gradeText(p.grade)}</dd>
        </div>
      </dl>
      <h2 className="mb-3 text-h3 font-semibold text-heading">
        {t('reports.mentorProfile.byYear')}
      </h2>
      <div className="ims-table-card">
        <table className="ims-table">
          <caption className="sr-only">{t('reports.mentorProfile.byYear')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('reports.mentorProfile.year')}</th>
              <th scope="col">{t('reports.mentorProfile.trainees')}</th>
              <th scope="col">{t('reports.mentorProfile.assignments')}</th>
              <th scope="col">{t('reports.mentorProfile.average')}</th>
            </tr>
          </thead>
          <tbody>
            {p.years.map((y) => (
              <tr key={y.year}>
                <th scope="row" className="font-semibold text-heading">
                  {y.year}
                </th>
                <td>{y.trainees}</td>
                <td>{y.assignments}</td>
                <td>{gradeText(y.grade)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );

  return (
    <>
      <Link to={backTo} className="ims-btn-text mb-4 inline-flex">
        {t('reports.back')}
      </Link>
      <h1 className="ims-page-title mb-2">{t('reports.mentorProfile.title')}</h1>
      <p className="mb-8 text-muted">
        {t(
          scope === 'all'
            ? 'reports.mentorProfile.description'
            : 'reports.mentorProfile.ownDescription',
        )}
      </p>

      <form
        role="search"
        aria-label={t('reports.mentorProfile.filters')}
        className="mb-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
        onSubmit={(event) => event.preventDefault()}
      >
        {scope === 'all' && (
          <div className="flex flex-col gap-1">
            <label className="ims-label" htmlFor={`${id}-employee`}>
              {t('reports.mentorProfile.employee')}
            </label>
            <select
              id={`${id}-employee`}
              className="ims-input"
              value={employeeId}
              onChange={(e) => update({ employee: e.target.value })}
            >
              <option value="">{t('reports.mentorProfile.allEmployees')}</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.fullName}
                </option>
              ))}
              {/* A choice from the address that is not (or no longer) in the list: kept, shown as unknown. */}
              {employeeId && employees.length > 0 && !chosenName && (
                <option value={employeeId}>—</option>
              )}
            </select>
          </div>
        )}
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-year`}>
            {t('reports.mentorProfile.year')}
          </label>
          <select
            id={`${id}-year`}
            className="ims-input"
            value={year}
            onChange={(e) => update({ year: e.target.value })}
          >
            <option value={ALL}>{t('reports.mentorProfile.allYears')}</option>
            {yearChoices.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-field`}>
            {t('reports.mentorProfile.field')}
          </label>
          <select
            id={`${id}-field`}
            className="ims-input"
            value={fieldInvalid ? '' : fieldId}
            onChange={(e) => update({ field: e.target.value })}
          >
            <option value="">{t('reports.mentorProfile.allFields')}</option>
            {options.fields.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
      </form>

      <div className="mb-4 flex justify-end">
        <ExportButtons build={exportDocument} disabled={!shown || shown.failed || noTrainings} />
      </div>

      {!shown ? (
        <p className="ims-state" role="status">
          {t('common.loading')}
        </p>
      ) : shown.failed ? (
        <p className="ims-state" role="alert">
          {t('reports.mentorProfile.loadFailed')}
        </p>
      ) : profile ? (
        noTrainings ? (
          <p className="ims-state">{t('reports.mentorProfile.noTrainings')}</p>
        ) : (
          figures(profile)
        )
      ) : !shown.rows || shown.rows.length === 0 ? (
        <p className="ims-state">
          {t(employeeId ? 'reports.mentorProfile.noMatch' : 'reports.mentorProfile.empty')}
        </p>
      ) : (
        <div className="ims-table-card">
          <table className="ims-table">
            <caption className="sr-only">{t('reports.mentorProfile.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('reports.mentorProfile.employee')}</th>
                <th scope="col">{t('reports.mentorProfile.trainees')}</th>
                <th scope="col">{t('reports.mentorProfile.assignments')}</th>
                <th scope="col">{t('reports.mentorProfile.average')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.rows.map((row) => (
                <tr key={row.employee.id}>
                  <th scope="row" className="font-semibold text-heading">
                    {row.employee.fullName}
                  </th>
                  <td>{row.trainees}</td>
                  <td>{row.assignments}</td>
                  <td>{gradeText(row.grade)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-4 text-small text-muted">{t('reports.mentorProfile.countsHint')}</p>
      <p className="mt-1 text-small text-muted">{t('reports.mentorProfile.gradeHint')}</p>
    </>
  );
}
