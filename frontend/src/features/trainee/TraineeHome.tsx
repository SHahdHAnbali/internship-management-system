import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../auth/context';
import { useToast } from '../../components/toastContext';
import { useI18n } from '../../i18n/context';
import { openFileLink } from '../../lib/fileLinks';
import { ApplicationForm } from './ApplicationForm';
import { CertificatePanel } from './CertificatePanel';
import {
  missingPersonalFields,
  type FieldOption,
  type MyApplication,
  type MyCertificate,
  type Profile,
} from './models';
import { traineeApi } from './traineeApi';

/**
 * The status board (PDF §4): where each of the trainee's own applications stands; no other trainee is visible. A rejected
 * application shows the reason HR recorded (AD-61). Q34: each application also shows the application form with its
 * submitted values, editable until HR decides it and read-only afterwards.
 */
export function TraineeHome() {
  const { t, language } = useI18n();
  const toast = useToast();
  const { refresh } = useAuth();
  const [applications, setApplications] = useState<MyApplication[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [certificates, setCertificates] = useState<MyCertificate[]>([]);
  // The form's data; without it the board still works (the forms are just not shown).
  const [form, setForm] = useState<{ fields: FieldOption[]; profile: Profile } | null>(null);

  const loadForm = () =>
    Promise.all([traineeApi.fields(), traineeApi.profile()]).then(
      ([fields, profile]) => setForm({ fields, profile }),
      () => setForm(null),
    );

  useEffect(() => {
    traineeApi.applications().then(
      (list) => {
        setApplications(list);
        if (list.length > 0) void loadForm();
        // Certificates exist only for accepted trainings; the board works without them if they cannot be read.
        if (list.some((a) => a.status === 'Accepted')) {
          traineeApi.certificates().then(setCertificates, () => undefined);
        }
      },
      () => setFailed(true),
    );
  }, []);

  const date = (value: string) => new Date(value).toLocaleDateString(language);

  return (
    <>
      <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <h1 className="ims-page-title">{t('trainee.applications.title')}</h1>
        <Link to="/trainee/apply" className="ims-btn-primary">
          {t('trainee.applications.apply')}
        </Link>
      </div>

      {form && form.profile.recorded && missingPersonalFields(form.profile).length > 0 && (
        // Owner decision 2026-11-30: a genuinely missing full name or university can be completed (never replaced).
        <div className="ims-card mb-6 flex flex-wrap items-center justify-between gap-4">
          <p className="text-heading">{t('trainee.complete.prompt')}</p>
          <Link to="/trainee/profile/complete" className="ims-btn-outline">
            {t('trainee.complete.promptLink')}
          </Link>
        </div>
      )}

      {failed ? (
        <p className="ims-state">{t('training.errors.loadFailed')}</p>
      ) : applications?.length === 0 ? (
        <p className="ims-state">{t('trainee.applications.empty')}</p>
      ) : (
        applications && (
          <ul className="flex flex-col gap-4">
            {applications.map((a) => (
              <li key={a.id} className="ims-card flex flex-col gap-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-h3 font-semibold text-heading">{a.field.name}</h2>
                  <span className="ims-badge">{t(`training.applicationStatus.${a.status}`)}</span>
                </div>
                <dl className="grid gap-x-6 gap-y-2 text-small sm:grid-cols-3">
                  <div>
                    <dt className="text-muted">{t('training.fields.period')}</dt>
                    <dd>
                      {date(a.availableFrom)} – {date(a.availableTo)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted">{t('training.fields.hours')}</dt>
                    <dd>{a.hours}</dd>
                  </div>
                  <div>
                    <dt className="text-muted">{t('training.fields.submittedAt')}</dt>
                    <dd>{date(a.submittedAt)}</dd>
                  </div>
                </dl>
                {a.status === 'Rejected' && a.rejectionReason && (
                  <dl className="rounded-control border border-border bg-surface-subtle p-3 text-small">
                    <dt className="text-muted">{t('trainee.applications.rejectionReason')}</dt>
                    {/* Plain text from HR, rendered as text (never as HTML); line breaks kept; direction from the text itself. */}
                    <dd dir="auto" className="mt-1 whitespace-pre-line break-words text-heading">
                      {a.rejectionReason}
                    </dd>
                  </dl>
                )}
                {a.finalEvaluation && (
                  // S2.5: only the verbal grade and the original submission date; nothing before the submission.
                  <div className="flex flex-col gap-2 rounded-control border border-border bg-surface-subtle p-3 text-small">
                    {!a.finalEvaluation.grade && (
                      <p className="text-heading">
                        {t('trainee.applications.finalEvaluationNoGrade')}
                      </p>
                    )}
                    <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                      {a.finalEvaluation.grade && (
                        <div>
                          <dt className="text-muted">{t('trainee.applications.finalGrade')}</dt>
                          <dd className="font-semibold text-heading">
                            {t(`evaluation.grades.${a.finalEvaluation.grade}`)}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="text-muted">
                          {t('trainee.applications.finalEvaluationDate')}
                        </dt>
                        <dd>{date(a.finalEvaluation.submittedAt)}</dd>
                      </div>
                    </dl>
                  </div>
                )}
                {certificates
                  .filter((c) => c.applicationId === a.id)
                  .map((c) => (
                    <CertificatePanel key={c.id} certificate={c} />
                  ))}
                {form && (
                  <details open className="rounded-control border border-border p-3">
                    <summary className="cursor-pointer font-semibold text-heading">
                      {t('trainee.edit.formLabel')}
                    </summary>
                    <div className="mt-4">
                      <ApplicationForm
                        // Remounted after a save so the fields show the saved values.
                        key={`${a.id}-${a.status}-${a.availableFrom}-${a.availableTo}-${a.hours}-${a.field.id}-${String(a.mandatoryForUniversity)}-${form.profile.fullName}-${form.profile.university}`}
                        fields={form.fields}
                        profile={form.profile}
                        application={a}
                        profileEditable={!applications.some((x) => x.status === 'Accepted')}
                        onSubmit={async (data) => {
                          await traineeApi.update(a.id, data);
                          void refresh(); // the header shows an edited name
                          toast('trainee.edit.saved');
                          setApplications(await traineeApi.applications());
                          await loadForm();
                        }}
                      />
                    </div>
                  </details>
                )}
                {a.attachments.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {a.attachments.map((file) => (
                      <button
                        key={file.id}
                        type="button"
                        className="ims-btn-text"
                        onClick={() =>
                          openFileLink(() => traineeApi.fileLink(file.id)).catch(() =>
                            toast('training.errors.fileUnavailable'),
                          )
                        }
                      >
                        {t(`training.attachmentKind.${file.kind}`)}: {file.fileName}
                      </button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )
      )}
    </>
  );
}
