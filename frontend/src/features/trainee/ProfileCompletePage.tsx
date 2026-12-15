import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../auth/context';
import { useToast } from '../../components/toastContext';
import { useI18n } from '../../i18n/context';
import { ApiError } from '../../lib/api';
import { errorMessageKey } from '../../lib/errorMessage';
import { missingPersonalFields, type Profile } from './models';
import { traineeApi } from './traineeApi';

/** Maps the API's answer to the message shown above the form. */
function errorKey(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessageKey(error);
  if (error.status === 429) return 'training.errors.tooManyRequests';
  if (error.code === 'profile.field_already_set') return 'trainee.complete.errors.alreadySet';
  if (error.code === 'profile.not_recorded') return 'trainee.complete.errors.notRecorded';
  return error.status === 400 ? 'trainee.complete.errors.invalid' : errorMessageKey(error);
}

/**
 * Personal-information completion (owner decision 2026-11-30): the trainee fills only a genuinely missing full name
 * and/or university, also after an application was decided. Only the missing fields are shown, empty (a recorded
 * value is never shown here or offered for replacement); applications stay as they are (Q34).
 */
export function ProfileCompletePage() {
  const { t } = useI18n();
  const toast = useToast();
  const { refresh } = useAuth();
  const id = useId();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const load = () => traineeApi.profile().then(setProfile, () => setFailed(true));
  useEffect(() => {
    void load();
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body: { fullName?: string; university?: string } = {};
    for (const name of missingPersonalFields(profile!)) body[name] = String(form.get(name) ?? '');
    setError(null);
    setSending(true);
    try {
      await traineeApi.completeProfile(body);
      void refresh(); // the header shows the completed name
      toast('trainee.complete.saved');
      await load();
    } catch (failure) {
      setError(errorKey(failure));
    } finally {
      setSending(false);
    }
  };

  if (failed) return <p className="ims-state">{t('training.errors.loadFailed')}</p>;
  if (!profile) return null;
  const missing = missingPersonalFields(profile);

  return (
    <>
      <h1 className="ims-page-title mb-2">{t('trainee.complete.title')}</h1>
      {!profile.recorded ? (
        // Owner decision: the first application records the profile; completion comes after it.
        <div className="ims-card flex max-w-3xl flex-col gap-4">
          <p className="ims-state text-start">{t('trainee.complete.errors.notRecorded')}</p>
          <div>
            <Link to="/trainee/apply" className="ims-btn-primary">
              {t('trainee.applications.apply')}
            </Link>
          </div>
        </div>
      ) : missing.length === 0 ? (
        <div className="ims-card flex max-w-3xl flex-col gap-4">
          <p className="ims-state text-start">{t('trainee.complete.done')}</p>
          <div>
            <Link to="/trainee" className="ims-btn-primary">
              {t('trainee.complete.back')}
            </Link>
          </div>
        </div>
      ) : (
        <>
          <p className="mb-8 max-w-3xl text-muted">{t('trainee.complete.intro')}</p>
          <form
            onSubmit={(e) => void submit(e)}
            className="ims-card flex max-w-3xl flex-col gap-6"
            aria-label={t('trainee.complete.title')}
          >
            {error && (
              <p id={`${id}-error`} role="alert" className="ims-error">
                {t(error)}
              </p>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              {missing.map((name) => (
                <div key={name} className="flex flex-col gap-1">
                  <label className="ims-label" htmlFor={`${id}-${name}`}>
                    {t(`training.profile.${name}`)}
                  </label>
                  <input
                    id={`${id}-${name}`}
                    name={name}
                    className="ims-input"
                    required
                    maxLength={200}
                    autoComplete={name === 'fullName' ? 'name' : 'off'}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? `${id}-error` : undefined}
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end">
              <button type="submit" className="ims-btn-primary" disabled={sending}>
                {t('trainee.complete.save')}
              </button>
            </div>
          </form>
        </>
      )}
    </>
  );
}
