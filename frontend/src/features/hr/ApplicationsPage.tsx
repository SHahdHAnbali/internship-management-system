import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  LoadFailedState,
  LoadingState,
  NoResults,
  ResultCount,
} from '../../components/TableStates';
import { useI18n } from '../../i18n/context';
import { matchesSearch, searchKey } from '../../lib/textSearch';
import { hrApi } from './hrApi';
import type { ApplicationStatus, HrApplication } from './models';

const STATUSES: ApplicationStatus[] = ['Submitted', 'UnderReview', 'Accepted', 'Rejected'];

/**
 * HR: training applications, filtered by status on the server (owner decision 2026-10-29), in the server's order: the
 * oldest submitted first, so the longest-waiting applications come first. Changing the status hides the previous list
 * while the new one loads. The loaded list can also be searched in the browser (name or e-mail, university, field); the
 * search keeps the server's order.
 */
export function ApplicationsPage() {
  const { t, language } = useI18n();
  const id = useId();
  const [status, setStatus] = useState<ApplicationStatus | ''>('Submitted');
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  // Results belong to the request that produced them, so a list is never shown under another status.
  const request = `${status}#${attempt}`;
  const [result, setResult] = useState<{
    request: string;
    list?: HrApplication[];
    failed?: boolean;
  }>();

  useEffect(() => {
    let current = true;
    hrApi.applications(status).then(
      (list) => current && setResult({ request, list }),
      () => current && setResult({ request, failed: true }),
    );
    return () => {
      current = false;
    };
  }, [status, request]);

  const ready = result?.request === request ? result : undefined;
  const applications = ready?.list;
  const key = searchKey(query);
  const shown =
    applications?.filter((a) =>
      matchesSearch(key, [a.trainee.fullName, a.trainee.email, a.trainee.university, a.field.name]),
    ) ?? [];
  const clear = () => {
    setQuery('');
    search.current?.focus();
  };

  return (
    <>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <h1 className="ims-page-title">{t('hr.applications.title')}</h1>
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-status`}>
            {t('hr.applications.status')}
          </label>
          <select
            id={`${id}-status`}
            className="ims-input"
            value={status}
            onChange={(e) => setStatus(e.target.value as ApplicationStatus | '')}
          >
            <option value="">{t('hr.applications.all')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`training.applicationStatus.${s}`)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {ready?.failed ? (
        <LoadFailedState
          message={t('training.errors.loadFailed')}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : !applications ? (
        <LoadingState />
      ) : applications.length === 0 ? (
        <p className="ims-state">
          {status
            ? t('hr.applications.emptyStatus', {
                status: t(`training.applicationStatus.${status}`),
              })
            : t('hr.applications.empty')}
        </p>
      ) : (
        <>
          <div className="mb-4 flex max-w-xl flex-col gap-1.5">
            <label className="ims-label" htmlFor={`${id}-search`}>
              {t('hr.applications.search')}
            </label>
            <input
              ref={search}
              id={`${id}-search`}
              type="search"
              className="ims-input"
              autoComplete="off"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <ResultCount>
            {t('table.count', { shown: shown.length, total: applications.length })}
          </ResultCount>
          {shown.length === 0 ? (
            <NoResults onClear={clear} />
          ) : (
            <div className="ims-table-card">
              <table className="ims-table">
                <caption className="sr-only">{t('hr.applications.title')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('training.profile.fullName')}</th>
                    <th scope="col">{t('training.fields.field')}</th>
                    <th scope="col">{t('training.profile.university')}</th>
                    <th scope="col">{t('training.fields.submittedAt')}</th>
                    <th scope="col">{t('hr.applications.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((a) => (
                    <tr key={a.id}>
                      <td>
                        <Link to={`/hr/applications/${a.id}`} className="font-semibold">
                          {a.trainee.fullName ?? a.trainee.email}
                        </Link>
                      </td>
                      <td>{a.field.name}</td>
                      <td>
                        {a.trainee.university ?? (
                          <span className="text-muted">{t('table.notRecorded')}</span>
                        )}
                      </td>
                      <td>{new Date(a.submittedAt).toLocaleDateString(language)}</td>
                      <td>
                        <span className="ims-badge whitespace-nowrap">
                          {t(`training.applicationStatus.${a.status}`)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </>
  );
}
