import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Dialog } from '../../components/Dialog';
import {
  LoadFailedState,
  LoadingState,
  NoResults,
  ResultCount,
} from '../../components/TableStates';
import { useToast } from '../../components/toastContext';
import { useI18n } from '../../i18n/context';
import { ApiError } from '../../lib/api';
import { errorMessageKey } from '../../lib/errorMessage';
import { matchesSearch, searchKey } from '../../lib/textSearch';
import { useFocusFallback } from '../../lib/useFocusFallback';
import { hrApi } from './hrApi';
import type { HrCertificate } from './models';

/**
 * Certificates Phase 2H (AD-75 C16, C18, C19, C24, C55): the certificates of the trainings this HR member is currently
 * responsible for, and the approved actions: revoke a Valid one with a mandatory reason, request the correction of an
 * Invalid one (a new PDF from the authoritative records), reactivate an Invalid one. The server decides which actions
 * apply (`actions`) and checks each again. The certificate's content is never shown here: no PDF, preview, grade or
 * comment, Private or Public (C24). There is no manual issuance.
 *
 * The list can be searched by trainee name and filtered by status in the browser (the API returns every certificate
 * this HR member manages), in the server's order. After an action the list is reloaded; if the focused button is gone
 * (the status changed, or the row left the status filter), the focus moves to that row's first action, or to the count.
 */
const STATUSES: HrCertificate['status'][] = ['Valid', 'Invalid'];

export function CertificatesPage() {
  const { t, language } = useI18n();
  const uid = useId();
  const toast = useToast();
  const [certificates, setCertificates] = useState<HrCertificate[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [revoking, setRevoking] = useState<HrCertificate | null>(null);
  const [correcting, setCorrecting] = useState<HrCertificate | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<HrCertificate['status'] | ''>('');
  const search = useRef<HTMLInputElement>(null);
  const count = useRef<HTMLParagraphElement>(null);
  const acted = useRef<string | null>(null);

  const load = useCallback(
    () => hrApi.certificates().then(setCertificates, () => setFailed(true)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const armFocus = useFocusFallback(
    certificates,
    () =>
      (acted.current &&
        document.getElementById(`${uid}-actions-${acted.current}`)?.querySelector('button')) ||
      count.current,
  );
  const key = searchKey(query);
  const shown =
    certificates?.filter(
      (c) => (!status || c.status === status) && matchesSearch(key, [c.traineeName]),
    ) ?? [];
  const clear = () => {
    setQuery('');
    setStatus('');
    search.current?.focus();
  };
  const nameOf = (c: HrCertificate) => c.traineeName ?? '—';

  const date = (value: string) => new Date(value).toLocaleDateString(language);
  const run = (id: string, action: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(id);
    action()
      .then(
        () => {
          toast(done);
          acted.current = id;
          armFocus();
          return load();
        },
        (error: unknown) =>
          toast(
            error instanceof ApiError && error.code === 'certificate.reactivation_disabled'
              ? 'hr.certificates.errors.reactivationDisabled'
              : errorMessageKey(error),
          ),
      )
      .finally(() => setBusy(null));
  };

  return (
    <>
      <h1 className="ims-page-title mb-2">{t('hr.certificates.title')}</h1>
      <p className="mb-8 text-muted">{t('hr.certificates.description')}</p>
      {failed ? (
        <LoadFailedState
          message={t('training.errors.loadFailed')}
          onRetry={() => {
            setFailed(false);
            void load();
          }}
        />
      ) : !certificates ? (
        <LoadingState />
      ) : certificates.length === 0 ? (
        <p className="ims-state">{t('hr.certificates.empty')}</p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-4">
            <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1.5">
              <label className="ims-label" htmlFor={`${uid}-search`}>
                {t('hr.certificates.search')}
              </label>
              <input
                ref={search}
                id={`${uid}-search`}
                type="search"
                className="ims-input"
                autoComplete="off"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <div className="flex w-full flex-col gap-1.5 sm:w-48">
              <label className="ims-label" htmlFor={`${uid}-status`}>
                {t('hr.certificates.status')}
              </label>
              <select
                id={`${uid}-status`}
                className="ims-input"
                value={status}
                onChange={(e) => setStatus(e.target.value as HrCertificate['status'] | '')}
              >
                <option value="">{t('table.allStatuses')}</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {t(`hr.certificates.statuses.${s}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <ResultCount ref={count}>
            {t('table.count', { shown: shown.length, total: certificates.length })}
          </ResultCount>
          {shown.length === 0 ? (
            <NoResults onClear={clear} />
          ) : (
            <div className="ims-table-card">
              <table className="ims-table">
                <caption className="sr-only">{t('hr.certificates.title')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('hr.trainings.trainee')}</th>
                    <th scope="col">{t('training.fields.field')}</th>
                    <th scope="col">{t('hr.certificates.issuedAt')}</th>
                    <th scope="col">{t('hr.certificates.status')}</th>
                    <th scope="col">{t('hr.trainings.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((c) => (
                    <tr key={c.id}>
                      {/* The name and field keep their own direction (a Latin name in Arabic), but the cell keeps
                          the page's, so they stay aligned with their column header. */}
                      <td className="font-semibold">
                        <span dir="auto">{c.traineeName ?? '—'}</span>
                      </td>
                      <td>
                        <span dir="auto">{c.fieldName ?? '—'}</span>
                      </td>
                      <td>{date(c.issuedAt)}</td>
                      <td>
                        <span className="ims-badge whitespace-nowrap">
                          {t(`hr.certificates.statuses.${c.status}`)}
                        </span>
                        {c.correctedFields.length > 0 && (
                          <span className="mt-1 block text-small text-muted">
                            {t('hr.certificates.correctedFields', {
                              fields: c.correctedFields
                                .map((f) => t(`hr.certificates.fields.${f}`))
                                .join(t('hr.certificates.listSeparator')),
                            })}
                          </span>
                        )}
                        {c.correctionRequested && (
                          <span className="mt-1 block text-small text-muted">
                            {t('hr.certificates.correctionRequested')}
                          </span>
                        )}
                      </td>
                      <td>
                        <div id={`${uid}-actions-${c.id}`} className="flex flex-wrap gap-2">
                          {c.status === 'Valid' && (
                            <button
                              type="button"
                              className="ims-btn-outline"
                              aria-label={t('hr.certificates.revokeFor', { name: nameOf(c) })}
                              aria-disabled={!c.actions.revoke || busy !== null || undefined}
                              onClick={() => c.actions.revoke && !busy && setRevoking(c)}
                            >
                              {t('hr.certificates.revoke')}
                            </button>
                          )}
                          {c.status === 'Invalid' && (
                            <>
                              <button
                                type="button"
                                className="ims-btn-outline"
                                aria-label={t('hr.certificates.correctFor', { name: nameOf(c) })}
                                aria-disabled={!c.actions.correct || busy !== null || undefined}
                                onClick={() => c.actions.correct && !busy && setCorrecting(c)}
                              >
                                {t('hr.certificates.correct')}
                              </button>
                              <button
                                type="button"
                                className="ims-btn-outline"
                                aria-label={t('hr.certificates.reactivateFor', { name: nameOf(c) })}
                                aria-disabled={!c.actions.reactivate || busy !== null || undefined}
                                aria-describedby={
                                  !c.reactivationActive ? `reactivation-${c.id}` : undefined
                                }
                                onClick={() =>
                                  c.actions.reactivate &&
                                  run(
                                    c.id,
                                    () => hrApi.reactivateCertificate(c.id),
                                    'hr.certificates.messages.reactivated',
                                  )
                                }
                              >
                                {t('hr.certificates.reactivate')}
                              </button>
                              {!c.reactivationActive && (
                                <span
                                  id={`reactivation-${c.id}`}
                                  className="w-full text-small text-muted"
                                >
                                  {t('hr.certificates.reactivationUnavailable')}
                                </span>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
      {correcting && (
        <CorrectionDialog
          certificate={correcting}
          onClose={() => setCorrecting(null)}
          onReset={async (field) => {
            // C80 removal: back to the official value; the dialog stays open and only drops that indicator.
            try {
              await hrApi.resetCertificateCorrection(correcting.id, field);
              toast('hr.certificates.messages.correctionRemoved');
              void load();
              return true;
            } catch (error) {
              toast(
                error instanceof ApiError && error.status === 400
                  ? 'hr.certificates.errors.removePeriod'
                  : errorMessageKey(error),
              );
              return false;
            }
          }}
          onSubmit={(values) => {
            const id = correcting.id;
            setCorrecting(null);
            // No value: regenerate from the current records (Phase 2H); values: certificate-only corrections (C80).
            run(
              id,
              () =>
                Object.keys(values).length === 0
                  ? hrApi.requestCertificateCorrection(id)
                  : hrApi.saveCertificateCorrection(id, values),
              Object.keys(values).length === 0
                ? 'hr.certificates.messages.correctionRequested'
                : 'hr.certificates.messages.correctionSaved',
            );
          }}
        />
      )}
      {revoking && (
        <RevokeDialog
          certificate={revoking}
          onClose={() => setRevoking(null)}
          onRevoke={(reason) => {
            const id = revoking.id;
            setRevoking(null);
            run(id, () => hrApi.revokeCertificate(id, reason), 'hr.certificates.messages.revoked');
          }}
        />
      )}
    </>
  );
}

const REASON_MAX_LENGTH = 2000;

function RevokeDialog({
  certificate,
  onClose,
  onRevoke,
}: {
  certificate: HrCertificate;
  onClose: () => void;
  onRevoke: (reason: string) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [reason, setReason] = useState('');
  const [tried, setTried] = useState(false);
  const trimmed = reason.trim();
  const error =
    trimmed.length === 0 ? 'required' : [...trimmed].length > REASON_MAX_LENGTH ? 'tooLong' : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (!error) onRevoke(trimmed);
  };

  return (
    <Dialog open title={t('hr.certificates.revokeTitle')} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <p className="text-muted">
          {t('hr.certificates.revokeExplain', { name: certificate.traineeName ?? '—' })}
        </p>
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-reason`}>
            {t('hr.certificates.reason')}
          </label>
          <textarea
            id={`${id}-reason`}
            className="ims-input min-h-24"
            dir="auto"
            required
            value={reason}
            aria-invalid={(tried && error !== null) || undefined}
            aria-describedby={tried && error ? `${id}-error` : undefined}
            onChange={(e) => setReason(e.target.value)}
          />
        </div>
        {tried && error && (
          <p id={`${id}-error`} role="alert" className="ims-error">
            {t(`hr.certificates.errors.reason.${error}`, { max: REASON_MAX_LENGTH })}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="ims-btn-text" onClick={onClose}>
            {t('training.cancel')}
          </button>
          <button type="submit" className="ims-btn-primary">
            {t('hr.certificates.revoke')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

type CorrectionKey =
  | 'traineeName'
  | 'university'
  | 'field'
  | 'startDate'
  | 'endDate'
  | 'agreedHours'
  | 'finalMentorName';
const CORRECTION_FIELDS: { key: CorrectionKey; type: 'text' | 'date' | 'number'; max?: number }[] =
  [
    { key: 'traineeName', type: 'text', max: 200 },
    { key: 'university', type: 'text', max: 200 },
    { key: 'field', type: 'text', max: 100 },
    { key: 'startDate', type: 'date' },
    { key: 'endDate', type: 'date' },
    { key: 'agreedHours', type: 'number' },
    { key: 'finalMentorName', type: 'text', max: 200 },
  ];

/**
 * C80: the seven printed values HR may replace on this certificate only. Write-only (C24): the current and the saved
 * values are never shown; HR types each replacement. Empty inputs leave a value unchanged; with no value at all, the
 * certificate is regenerated from the current records. Saving never reactivates and renders nothing by itself.
 */
function CorrectionDialog({
  certificate,
  onClose,
  onReset,
  onSubmit,
}: {
  certificate: HrCertificate;
  onClose: () => void;
  onReset: (field: CorrectionKey) => Promise<boolean>;
  onSubmit: (values: Partial<Record<CorrectionKey, string | number>>) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  // Which values carry an active correction (names only; the values themselves are never shown, C24).
  const [corrected, setCorrected] = useState<string[]>(certificate.correctedFields);
  const [confirming, setConfirming] = useState<CorrectionKey | null>(null);
  const [removing, setRemoving] = useState(false);
  const remove = async (field: CorrectionKey) => {
    setRemoving(true);
    const ok = await onReset(field);
    setRemoving(false);
    setConfirming(null);
    if (ok) setCorrected((list) => list.filter((f) => f !== field));
  };
  const [values, setValues] = useState<Record<CorrectionKey, string>>({
    traineeName: '',
    university: '',
    field: '',
    startDate: '',
    endDate: '',
    agreedHours: '',
    finalMentorName: '',
  });
  const [tried, setTried] = useState(false);
  const hours = values.agreedHours.trim();
  const errors: Partial<Record<CorrectionKey, string>> = {};
  if (hours && !(/^\d+$/.test(hours) && Number(hours) > 0)) errors.agreedHours = 'hours';
  if (values.startDate && values.endDate && values.startDate > values.endDate)
    errors.endDate = 'period';

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (Object.keys(errors).length > 0) return;
    const out: Partial<Record<CorrectionKey, string | number>> = {};
    for (const { key } of CORRECTION_FIELDS) {
      const value = values[key].trim();
      if (value) out[key] = key === 'agreedHours' ? Number(value) : value;
    }
    onSubmit(out);
  };

  return (
    <Dialog open title={t('hr.certificates.correctTitle')} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-4" noValidate>
        <p className="text-muted">
          {t('hr.certificates.correctExplain', { name: certificate.traineeName ?? '—' })}
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          {CORRECTION_FIELDS.map(({ key, type, max }) => (
            <div key={key} className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="ims-label" htmlFor={`${id}-${key}`}>
                  {t(`hr.certificates.fields.${key}`)}
                </label>
                {corrected.includes(key) && confirming !== key && (
                  <span className="flex items-center gap-2">
                    <span className="ims-badge">{t('hr.certificates.corrected')}</span>
                    <button
                      type="button"
                      className="ims-btn-text"
                      aria-label={t('hr.certificates.removeCorrectionFor', {
                        field: t(`hr.certificates.fields.${key}`),
                      })}
                      onClick={() => setConfirming(key)}
                    >
                      {t('hr.certificates.removeCorrection')}
                    </button>
                  </span>
                )}
              </div>
              {confirming === key && (
                <div
                  role="alertdialog"
                  aria-labelledby={`${id}-${key}-confirm`}
                  className="ims-card flex flex-col gap-2 text-small"
                >
                  <p id={`${id}-${key}-confirm`}>
                    {t('hr.certificates.removeCorrectionConfirm', {
                      field: t(`hr.certificates.fields.${key}`),
                    })}
                  </p>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      className="ims-btn-text"
                      onClick={() => setConfirming(null)}
                    >
                      {t('training.cancel')}
                    </button>
                    <button
                      type="button"
                      className="ims-btn-outline"
                      aria-disabled={removing || undefined}
                      onClick={() => !removing && void remove(key)}
                    >
                      {t('hr.certificates.removeCorrectionConfirmAction')}
                    </button>
                  </div>
                </div>
              )}
              <input
                id={`${id}-${key}`}
                type={type === 'number' ? 'text' : type}
                inputMode={type === 'number' ? 'numeric' : undefined}
                className="ims-input"
                dir={type === 'text' ? 'auto' : undefined}
                maxLength={max}
                value={values[key]}
                aria-invalid={(tried && errors[key] !== undefined) || undefined}
                aria-describedby={tried && errors[key] ? `${id}-${key}-error` : undefined}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
              />
              {tried && errors[key] && (
                <p id={`${id}-${key}-error`} role="alert" className="ims-error">
                  {t(`hr.certificates.errors.correction.${errors[key]}`)}
                </p>
              )}
            </div>
          ))}
        </div>
        <p className="text-small text-muted">{t('hr.certificates.correctHint')}</p>
        <div className="flex justify-end gap-2">
          <button type="button" className="ims-btn-text" onClick={onClose}>
            {t('training.cancel')}
          </button>
          <button type="submit" className="ims-btn-primary">
            {t('hr.certificates.saveCorrection')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
