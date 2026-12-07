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
import { evaluationApi } from './evaluationApi';
import type { EvaluationStatus, EvaluationSummary } from './models';

const STATUSES: EvaluationStatus[] = ['NotStarted', 'Draft', 'Submitted'];

/**
 * Evaluations (R27, stage S2.1; AD-66): the ended trainings (Completed or Ended early) the signed-in Employee or HR user
 * evaluates, as the final mentor or the current responsible HR, with the evaluation status. Read-only. Shown in the
 * Employee and HR areas (`base` is the area's path); the Admin has no such page (AD-68 G2, G4). The list carries no
 * score: it is searched by trainee name and filtered by evaluation status in the browser, in the server's order.
 */
export function EvaluationsPage({ base }: { base: string }) {
  const { t, language } = useI18n();
  const id = useId();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ attempt: number; rows?: EvaluationSummary[] }>();
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<EvaluationStatus | ''>('');
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let current = true;
    evaluationApi.list().then(
      (list) => current && setResult({ attempt, rows: list }),
      () => current && setResult({ attempt }),
    );
    return () => {
      current = false;
    };
  }, [attempt]);

  const ready = result?.attempt === attempt ? result : undefined;
  const rows = ready?.rows;
  const key = searchKey(query);
  const shown =
    rows?.filter((r) => (!status || r.status === status) && matchesSearch(key, [r.traineeName])) ??
    [];
  const clear = () => {
    setQuery('');
    setStatus('');
    search.current?.focus();
  };

  const date = (value: string) => new Date(value).toLocaleDateString(language);
  const name = (r: EvaluationSummary) => r.traineeName ?? t('evaluation.traineeUnnamed');

  return (
    <>
      <h1 className="ims-page-title mb-2">{t('evaluation.title')}</h1>
      <p className="mb-8 text-muted">{t('evaluation.intro')}</p>
      {ready && !rows ? (
        <LoadFailedState
          message={t('training.errors.loadFailed')}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : !rows ? (
        <LoadingState />
      ) : rows.length === 0 ? (
        <p className="ims-state">{t('evaluation.empty')}</p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-4">
            <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1.5">
              <label className="ims-label" htmlFor={`${id}-search`}>
                {t('evaluation.search')}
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
            <div className="flex w-full flex-col gap-1.5 sm:w-48">
              <label className="ims-label" htmlFor={`${id}-status`}>
                {t('evaluation.status')}
              </label>
              <select
                id={`${id}-status`}
                className="ims-input"
                value={status}
                onChange={(e) => setStatus(e.target.value as EvaluationStatus | '')}
              >
                <option value="">{t('table.allStatuses')}</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(`evaluation.statuses.${s}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <ResultCount>{t('table.count', { shown: shown.length, total: rows.length })}</ResultCount>
          {shown.length === 0 ? (
            <NoResults onClear={clear} />
          ) : (
            <div className="ims-table-card">
              <table className="ims-table">
                <caption className="sr-only">{t('evaluation.title')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('evaluation.trainee')}</th>
                    <th scope="col">{t('training.fields.field')}</th>
                    <th scope="col">{t('evaluation.endStatus')}</th>
                    <th scope="col">{t('evaluation.endDate')}</th>
                    <th scope="col">{t('evaluation.capacity')}</th>
                    <th scope="col">{t('evaluation.status')}</th>
                    <th scope="col">
                      <span className="sr-only">{t('evaluation.open')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.applicationId}>
                      <td className="font-semibold text-heading">{name(r)}</td>
                      <td>{r.fieldName}</td>
                      <td>{t(`training.assignmentStatus.${r.endStatus}`)}</td>
                      <td>{date(r.endDate)}</td>
                      <td>
                        {r.capacities
                          .map((c) => t(`evaluation.capacities.${c}`))
                          .join(t('evaluation.listSeparator'))}
                      </td>
                      <td>
                        <span className="ims-badge whitespace-nowrap">
                          {t(`evaluation.statuses.${r.status}`)}
                        </span>
                      </td>
                      <td className="text-end">
                        <Link
                          to={`${base}/${r.applicationId}`}
                          className="ims-btn-text"
                          aria-label={`${t('evaluation.open')}: ${name(r)}`}
                        >
                          {t('evaluation.open')}
                        </Link>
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
