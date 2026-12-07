import { useEffect, useId, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useI18n } from '../i18n/context';
import { ExportButtons } from './export/ExportButtons';
import { fileDate } from './export/files';
import type { ExportDocument } from './export/model';
import { mentorProfileApi, type MentorProfile } from './mentorProfileApi';

type Loaded = { rows: MentorProfile[] | null; failed: boolean };

/**
 * The mentor profile (PDF §6 «ملف المدرّب», for HR and each employee for themself), as far as it is defined: how many
 * trainees each employee has had and how many assignment records, over every stored status. HR sees every employee and
 * can filter by one of them (PDF §6 employee filter; the choice is kept in the address, as in the monthly report); an
 * employee only sees their own profile. The average evaluation and the breakdown over time are not shown: neither is
 * defined yet, and the page says so instead of showing a number.
 */
export function MentorProfileReport({ scope, backTo }: { scope: 'all' | 'own'; backTo: string }) {
  const { t, language } = useI18n();
  const id = useId();
  const [params, setParams] = useSearchParams();
  const employeeId = scope === 'all' ? (params.get('employee') ?? '') : '';
  // Every employee (HR) or the employee's own row, loaded once. For HR it is also the list of employees to choose from.
  const [state, setState] = useState<Loaded>();
  // HR with an employee chosen: that employee's row from the API, kept with the choice it was loaded for.
  const [filtered, setFiltered] = useState<Loaded & { employeeId: string }>();

  useEffect(() => {
    const load =
      scope === 'all'
        ? mentorProfileApi.all().then((r) => r.rows)
        : mentorProfileApi.own().then((own) => [own]);
    load.then(
      (rows) => setState({ rows, failed: false }),
      () => setState({ rows: null, failed: true }),
    );
  }, [scope]);

  useEffect(() => {
    if (!employeeId) return; // "All employees" is the list already loaded: nothing to fetch
    let current = true;
    mentorProfileApi.all(employeeId).then(
      (r) => current && setFiltered({ employeeId, rows: r.rows, failed: false }),
      () => current && setFiltered({ employeeId, rows: null, failed: true }),
    );
    return () => {
      current = false;
    };
  }, [employeeId]);

  // What the page shows: never a previous choice's rows while the current one loads.
  const shown = !employeeId ? state : filtered?.employeeId === employeeId ? filtered : undefined;
  const employees = scope === 'all' ? (state?.rows ?? []).map((row) => row.employee) : [];
  const chosenName = employees.find((e) => e.id === employeeId)?.fullName;
  // The empty message of the page and of its export: nobody to list at all, or no row for the chosen employee.
  const emptyMessage = t(
    employeeId ? 'reports.mentorProfile.noMatch' : 'reports.mentorProfile.empty',
  );

  const choose = (value: string) => setParams(value ? { employee: value } : {}, { replace: true });

  /** Exactly what the page shows: every employee or the chosen one (HR), or the employee's own row, with the notes. */
  const exportDocument = (): ExportDocument | null => {
    if (!shown?.rows) return null;
    return {
      title: t('reports.mentorProfile.title'),
      details: [
        ...(scope === 'all'
          ? [
              `${t('reports.mentorProfile.employee')}: ${
                employeeId ? (chosenName ?? '—') : t('reports.mentorProfile.allEmployees')
              }`,
            ]
          : []),
        t('reports.mentorProfile.countsHint'),
        t('reports.mentorProfile.notShown'),
      ],
      generated: t('reports.export.generated', { date: new Date().toLocaleString(language) }),
      direction: language === 'ar' ? 'rtl' : 'ltr',
      language,
      fileName: `ims-${scope === 'own' ? 'my-' : ''}mentor-profile-${fileDate()}`,
      sections: [
        {
          columns: [
            { label: t('reports.mentorProfile.employee'), width: 3 },
            { label: t('reports.mentorProfile.trainees'), numeric: true },
            { label: t('reports.mentorProfile.assignments'), numeric: true },
          ],
          rows: shown.rows.map((row) => [row.employee.fullName, row.trainees, row.assignments]),
          empty: emptyMessage,
        },
      ],
    };
  };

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

      {scope === 'all' && (
        <form
          role="search"
          aria-label={t('reports.mentorProfile.filters')}
          className="mb-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4"
          onSubmit={(event) => event.preventDefault()}
        >
          <div className="flex flex-col gap-1">
            <label className="ims-label" htmlFor={`${id}-employee`}>
              {t('reports.mentorProfile.employee')}
            </label>
            <select
              id={`${id}-employee`}
              className="ims-input"
              value={employeeId}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="">{t('reports.mentorProfile.allEmployees')}</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.fullName}
                </option>
              ))}
              {/* A choice from the address that is not (or no longer) in the list: kept, shown as unknown. */}
              {employeeId && state?.rows && !chosenName && <option value={employeeId}>—</option>}
            </select>
          </div>
        </form>
      )}

      <div className="mb-4 flex justify-end">
        <ExportButtons build={exportDocument} disabled={!shown?.rows} />
      </div>

      {!shown ? (
        <p className="ims-state" role="status">
          {t('common.loading')}
        </p>
      ) : shown.failed ? (
        <p className="ims-state" role="alert">
          {t('reports.mentorProfile.loadFailed')}
        </p>
      ) : scope === 'own' ? (
        <dl className="ims-card grid max-w-md gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <dt className="text-small text-muted">{t('reports.mentorProfile.employee')}</dt>
            <dd className="text-h3 font-semibold text-heading">
              {shown.rows![0]!.employee.fullName}
            </dd>
          </div>
          <div>
            <dt className="text-small text-muted">{t('reports.mentorProfile.trainees')}</dt>
            <dd className="text-h3 font-semibold text-heading">{shown.rows![0]!.trainees}</dd>
          </div>
          <div>
            <dt className="text-small text-muted">{t('reports.mentorProfile.assignments')}</dt>
            <dd className="text-h3 font-semibold text-heading">{shown.rows![0]!.assignments}</dd>
          </div>
        </dl>
      ) : shown.rows!.length === 0 ? (
        <p className="ims-state">{emptyMessage}</p>
      ) : (
        <div className="ims-table-card">
          <table className="ims-table">
            <caption className="sr-only">{t('reports.mentorProfile.title')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('reports.mentorProfile.employee')}</th>
                <th scope="col">{t('reports.mentorProfile.trainees')}</th>
                <th scope="col">{t('reports.mentorProfile.assignments')}</th>
              </tr>
            </thead>
            <tbody>
              {shown.rows!.map((row) => (
                <tr key={row.employee.id}>
                  <th scope="row" className="font-semibold text-heading">
                    {row.employee.fullName}
                  </th>
                  <td>{row.trainees}</td>
                  <td>{row.assignments}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-4 text-small text-muted">{t('reports.mentorProfile.countsHint')}</p>
      <p className="mt-1 text-small text-muted">{t('reports.mentorProfile.notShown')}</p>
    </>
  );
}
