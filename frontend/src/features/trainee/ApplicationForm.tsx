import { Fragment, useId, useRef, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n/context';
import { ApiError } from '../../lib/api';
import { errorMessageKey } from '../../lib/errorMessage';
import type { FieldOption, MyApplication, Profile } from './models';

const PROFILE = ['fullName', 'phone', 'university', 'major', 'studyYear'] as const;

/** Q34: the trainee may change an application only while it awaits HR's decision. */
const EDITABLE_STATUSES: readonly MyApplication['status'][] = ['Submitted', 'UnderReview'];

/** Maps the API's answer to the message shown above the form. */
function errorKey(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessageKey(error);
  if (error.status === 429) return 'training.errors.tooManyRequests';
  switch (error.code) {
    case 'application.cv_required':
      return 'trainee.apply.errors.cvRequired';
    case 'application.invalid_period':
      return 'trainee.apply.errors.period';
    case 'application.field_unavailable':
      return 'trainee.apply.errors.fieldUnavailable';
    case 'validation.range':
      return 'trainee.apply.errors.hours';
    case 'application.not_editable':
      return 'trainee.edit.errors.notEditable';
    case 'application.profile_locked':
      return 'trainee.edit.errors.profileLocked';
    default:
      return error.status === 400 ? 'trainee.apply.errors.invalid' : errorMessageKey(error);
  }
}

interface Props {
  fields: FieldOption[];
  profile: Profile;
  /**
   * Absent: a new application (PDF §4). Present: the trainee's submitted application, shown with its saved values;
   * editable only while it awaits HR's decision (Q34), read-only afterwards.
   */
  application?: MyApplication;
  /** Edit mode: whether the shared profile may change (no application of the trainee is Accepted). */
  profileEditable?: boolean;
  /** Sends the form (text fields; for a new application also `cv` and `letters`). Throws on refusal. */
  onSubmit: (form: FormData) => Promise<void>;
}

/**
 * The application form (PDF §4): name, phone, university, major, study year, requested field, available period,
 * number of hours, whether the training is mandatory for the university, the CV and any university letter. The same
 * form is used to apply and, after the submission, to show and edit the submitted application (Q34).
 */
export function ApplicationForm({
  fields,
  profile,
  application,
  profileEditable = false,
  onSubmit,
}: Props) {
  const { t } = useI18n();
  const id = useId();
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const cvInput = useRef<HTMLInputElement>(null);
  const lettersInput = useRef<HTMLInputElement>(null);
  const editing = application !== undefined;
  const readOnly = editing && !EDITABLE_STATUSES.includes(application.status);
  // A new application records the profile only when it is the trainee's first one.
  const profileInputs = editing ? profileEditable && !readOnly : !profile.recorded;
  // A field closed since the submission stays shown (and may be kept) on the trainee's own application.
  const options =
    application && !fields.some((f) => f.id === application.field.id)
      ? [...fields, { id: application.field.id, name: application.field.name, description: null }]
      : fields;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (readOnly) return;
    const form = new FormData(event.currentTarget);
    form.delete('cv');
    form.delete('letters');
    if (!editing) {
      const cv = [...(cvInput.current?.files ?? [])];
      if (cv.length === 0) {
        setError('trainee.apply.errors.cvRequired');
        return;
      }
      // The text fields from the form; the files explicitly from their inputs.
      cv.forEach((file) => form.append('cv', file));
      [...(lettersInput.current?.files ?? [])].forEach((file) => form.append('letters', file));
    }

    setError(null);
    setSending(true);
    try {
      await onSubmit(form);
    } catch (failure) {
      setError(errorKey(failure));
    } finally {
      setSending(false);
    }
  };

  const input = (name: string, label: string, props: Record<string, unknown> = {}) => (
    <div className="flex flex-col gap-1">
      <label className="ims-label" htmlFor={`${id}-${name}`}>
        {t(label)}
      </label>
      <input
        id={`${id}-${name}`}
        name={name}
        className="ims-input"
        required
        aria-describedby={error ? `${id}-error` : undefined}
        {...props}
      />
    </div>
  );

  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-6"
      aria-label={t(editing ? 'trainee.edit.formLabel' : 'trainee.apply.title')}
    >
      {error && (
        <p id={`${id}-error`} role="alert" className="ims-error">
          {t(error)}
        </p>
      )}
      {editing && (
        <p className={readOnly ? 'ims-state text-start' : 'text-small text-muted'}>
          {t(readOnly ? `trainee.edit.locked.${application.status}` : 'trainee.edit.intro')}
        </p>
      )}

      {/* A read-only application: every control disabled by the fieldset. */}
      <fieldset disabled={readOnly} className="flex flex-col gap-6">
        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 font-semibold text-heading">{t('trainee.apply.aboutYou')}</legend>
          {profileInputs ? (
            PROFILE.map((name) => (
              <Fragment key={name}>
                {input(name, `training.profile.${name}`, {
                  defaultValue: profile[name] ?? '',
                  autoComplete: name === 'fullName' ? 'name' : name === 'phone' ? 'tel' : 'off',
                  type: name === 'phone' ? 'tel' : 'text',
                })}
              </Fragment>
            ))
          ) : (
            <>
              <p className="text-small text-muted sm:col-span-2">
                {t(
                  editing && !readOnly
                    ? 'trainee.edit.profileLocked'
                    : editing
                      ? 'trainee.edit.profileReadOnly'
                      : 'trainee.apply.profileRecorded',
                )}
              </p>
              <dl className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
                {PROFILE.map((name) => (
                  <div key={name}>
                    <dt className="text-small text-muted">{t(`training.profile.${name}`)}</dt>
                    <dd className="text-heading">{profile[name]}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </fieldset>

        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 font-semibold text-heading">{t('trainee.apply.training')}</legend>
          <div className="flex flex-col gap-1 sm:col-span-2">
            <label className="ims-label" htmlFor={`${id}-fieldId`}>
              {t('training.fields.field')}
            </label>
            <select
              id={`${id}-fieldId`}
              name="fieldId"
              className="ims-input"
              required
              defaultValue={application?.field.id ?? ''}
            >
              <option value="" disabled>
                {t('trainee.apply.chooseField')}
              </option>
              {options.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </div>
          {input('availableFrom', 'training.fields.availableFrom', {
            type: 'date',
            defaultValue: application?.availableFrom,
          })}
          {input('availableTo', 'training.fields.availableTo', {
            type: 'date',
            defaultValue: application?.availableTo,
          })}
          {input('hours', 'training.fields.hours', {
            type: 'number',
            min: 1,
            step: 1,
            inputMode: 'numeric',
            defaultValue: application?.hours,
          })}
          <fieldset className="flex flex-col gap-1">
            <legend className="ims-label">{t('training.fields.mandatoryForUniversity')}</legend>
            <div className="flex gap-6 pt-2">
              {(['true', 'false'] as const).map((value) => (
                <label key={value} className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="mandatoryForUniversity"
                    value={value}
                    required
                    defaultChecked={
                      application ? String(application.mandatoryForUniversity) === value : undefined
                    }
                  />
                  {t(value === 'true' ? 'training.yes' : 'training.no')}
                </label>
              ))}
            </div>
          </fieldset>
        </fieldset>

        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-2 font-semibold text-heading">
            {t('trainee.apply.documents')}
          </legend>
          {editing ? (
            // Attachments are kept as submitted (opened from the status board); they are not changed here.
            <p className="text-small text-muted sm:col-span-2">{t('trainee.edit.attachments')}</p>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <label className="ims-label" htmlFor={`${id}-cv`}>
                  {t('training.attachmentKind.Cv')}
                </label>
                <input
                  ref={cvInput}
                  id={`${id}-cv`}
                  name="cv"
                  type="file"
                  className="ims-input"
                  aria-invalid={error === 'trainee.apply.errors.cvRequired' || undefined}
                  aria-describedby={error ? `${id}-error` : undefined}
                />
              </div>
              <div className="flex flex-col gap-1">
                <label className="ims-label" htmlFor={`${id}-letters`}>
                  {t('trainee.apply.letters')}
                </label>
                <input
                  ref={lettersInput}
                  id={`${id}-letters`}
                  name="letters"
                  type="file"
                  multiple
                  className="ims-input"
                />
              </div>
            </>
          )}
        </fieldset>
      </fieldset>

      {!readOnly && (
        <div className="flex justify-end">
          <button type="submit" className="ims-btn-primary" disabled={sending}>
            {t(editing ? 'trainee.edit.save' : 'trainee.apply.submit')}
          </button>
        </div>
      )}
    </form>
  );
}
