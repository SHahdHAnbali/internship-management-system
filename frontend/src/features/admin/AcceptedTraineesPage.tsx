import { useCallback, useId, useRef, useState } from 'react';
import {
  LoadFailedState,
  LoadingState,
  NoResults,
  ResultCount,
} from '../../components/TableStates';
import { useI18n } from '../../i18n/context';
import { matchesSearch, searchKey } from '../../lib/textSearch';
import { useFocusFallback } from '../../lib/useFocusFallback';
import { PageHeader } from './AdminLayout';
import { adminApi } from './adminApi';
import { useAdminFeedback } from './feedback';
import type { AcceptedTrainee } from './models';
import { ResponsibleHrDialog } from './ResponsibleHrDialog';
import { useLoad } from './useLoad';

/**
 * Admin: the accepted trainees (PDF §2). Each accepted application with the trainee's profile, the requested period and
 * the assignments recorded for it, exactly as stored, and its responsible HR (AD-64): the Admin may appoint a
 * replacement, for example when the responsible HR no longer holds the HR role.
 *
 * The list is searched (name, university, major) and filtered by field and by "responsible person no longer HR" (the
 * `isHr` flag the API already returns) in the browser, in the server's order. A row that leaves the filters after a
 * change of responsible HR disappears at once; the focus then moves to the count.
 */
export function AcceptedTraineesPage() {
  const { t, language } = useI18n();
  const id = useId();
  const feedback = useAdminFeedback();
  const {
    data: trainees,
    setData,
    loading,
    failed,
    reload,
  } = useLoad('accepted-trainees', adminApi.listAcceptedTrainees, feedback.error);
  const [changing, setChanging] = useState<AcceptedTrainee | null>(null);
  const [query, setQuery] = useState('');
  const [field, setField] = useState('');
  const [notHrOnly, setNotHrOnly] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const count = useRef<HTMLParagraphElement>(null);
  const armFocus = useFocusFallback(trainees, () => count.current);
  const date = (value: string) => new Date(value).toLocaleDateString(language);

  const key = searchKey(query);
  const shown =
    trainees?.filter(
      (a) =>
        (!field || a.fieldName === field) &&
        (!notHrOnly || !a.responsibleHr.current.isHr) &&
        matchesSearch(key, [a.trainee.fullName, a.trainee.university, a.trainee.major]),
    ) ?? [];
  const fields = [...new Set((trainees ?? []).map((a) => a.fieldName))].sort((x, y) =>
    x.localeCompare(y),
  );
  const clear = () => {
    setQuery('');
    setField('');
    setNotHrOnly(false);
    search.current?.focus();
  };

  const saved = (updated: AcceptedTrainee) => {
    armFocus();
    setData(
      (current) =>
        current?.map((a) => (a.applicationId === updated.applicationId ? updated : a)) ?? null,
    );
    setChanging(null);
    feedback.saved();
  };
  const failedToSave = useCallback(
    (error: unknown) => {
      setChanging(null);
      feedback.error(error);
      void reload();
    },
    [feedback, reload],
  );

  return (
    <>
      <PageHeader title={t('admin.acceptedTrainees.title')} />

      {failed ? (
        <LoadFailedState message={t('admin.errors.loadFailed')} onRetry={() => void reload()} />
      ) : loading && !trainees ? (
        <LoadingState />
      ) : !trainees || trainees.length === 0 ? (
        <p className="ims-state">{t('admin.acceptedTrainees.empty')}</p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-4">
            <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1.5">
              <label className="ims-label" htmlFor={`${id}-search`}>
                {t('admin.acceptedTrainees.search')}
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
            <div className="flex w-full flex-col gap-1.5 sm:w-56">
              <label className="ims-label" htmlFor={`${id}-field`}>
                {t('training.fields.field')}
              </label>
              <select
                id={`${id}-field`}
                className="ims-input"
                value={field}
                onChange={(e) => setField(e.target.value)}
              >
                <option value="">{t('table.allFields')}</option>
                {fields.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-heading">
              <input
                type="checkbox"
                checked={notHrOnly}
                onChange={(e) => setNotHrOnly(e.target.checked)}
              />
              {t('admin.acceptedTrainees.notHrOnly')}
            </label>
          </div>
          <ResultCount ref={count}>
            {t('table.count', { shown: shown.length, total: trainees.length })}
          </ResultCount>
          {shown.length === 0 ? (
            <NoResults onClear={clear} />
          ) : (
            <div className="ims-table-card">
              <table className="ims-table">
                <caption className="sr-only">{t('admin.acceptedTrainees.title')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('training.profile.fullName')}</th>
                    <th scope="col">{t('training.fields.field')}</th>
                    <th scope="col">{t('training.profile.university')}</th>
                    <th scope="col">{t('training.profile.major')}</th>
                    <th scope="col">{t('training.fields.period')}</th>
                    <th scope="col">{t('admin.acceptedTrainees.hours')}</th>
                    <th scope="col">{t('admin.acceptedTrainees.acceptedAt')}</th>
                    <th scope="col">{t('admin.acceptedTrainees.assignments')}</th>
                    <th scope="col">{t('admin.acceptedTrainees.responsibleHr')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((a) => (
                    <tr key={a.applicationId}>
                      <td className="font-semibold">{a.trainee.fullName}</td>
                      <td>{a.fieldName}</td>
                      <td>
                        {a.trainee.university ?? (
                          <span className="text-muted">{t('table.notRecorded')}</span>
                        )}
                      </td>
                      <td>
                        {a.trainee.major ?? (
                          <span className="text-muted">{t('table.notRecorded')}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap">
                        {date(a.availableFrom)} – {date(a.availableTo)}
                      </td>
                      <td>{a.hours}</td>
                      <td className="whitespace-nowrap">
                        {a.acceptedAt ? (
                          date(a.acceptedAt)
                        ) : (
                          <span className="text-muted">{t('table.notRecorded')}</span>
                        )}
                      </td>
                      <td>
                        {a.assignments.length === 0 ? (
                          <span className="text-muted">
                            {t('admin.acceptedTrainees.noAssignment')}
                          </span>
                        ) : (
                          <ul className="flex flex-col gap-1">
                            {a.assignments.map((s) => (
                              <li key={`${s.employeeName}-${s.startDate}`}>
                                {s.employeeName}{' '}
                                <span className="ims-badge whitespace-nowrap">
                                  {t(`training.assignmentStatus.${s.status}`)}
                                </span>
                                <span className="block text-small text-muted">
                                  {date(s.startDate)} – {date(s.endDate)}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td>
                        <span className="block">
                          {a.responsibleHr.current.fullName}{' '}
                          {!a.responsibleHr.current.isHr && (
                            <span className="ims-badge whitespace-nowrap">
                              {t('admin.acceptedTrainees.notHr')}
                            </span>
                          )}
                        </span>
                        <button
                          type="button"
                          className="ims-btn-text"
                          aria-label={t('admin.acceptedTrainees.changeFor', {
                            name: a.trainee.fullName ?? '',
                          })}
                          onClick={() => setChanging(a)}
                        >
                          {t('admin.acceptedTrainees.change')}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {changing && (
        <ResponsibleHrDialog
          trainee={changing}
          onSaved={saved}
          onFailed={failedToSave}
          onClose={() => setChanging(null)}
        />
      )}
    </>
  );
}
