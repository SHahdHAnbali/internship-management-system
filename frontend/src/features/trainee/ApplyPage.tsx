import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuth } from '../../auth/context';
import { useToast } from '../../components/toastContext';
import { useI18n } from '../../i18n/context';
import { ApplicationForm } from './ApplicationForm';
import type { FieldOption, Profile } from './models';
import { traineeApi } from './traineeApi';

/** A new application (PDF §4), with the shared application form. */
export function ApplyPage() {
  const { t } = useI18n();
  const toast = useToast();
  const { refresh } = useAuth();
  const navigate = useNavigate();
  const [fields, setFields] = useState<FieldOption[] | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    Promise.all([traineeApi.fields(), traineeApi.profile()]).then(
      ([f, p]) => {
        setFields(f);
        setProfile(p);
      },
      () => setFailed(true),
    );
  }, []);

  if (failed) return <p className="ims-state">{t('training.errors.loadFailed')}</p>;
  if (!fields || !profile) return null;

  return (
    <>
      <h1 className="ims-page-title mb-2">{t('trainee.apply.title')}</h1>
      <p className="mb-8 max-w-3xl text-muted">{t('trainee.apply.intro')}</p>

      {fields.length === 0 ? (
        <p className="ims-state">{t('trainee.apply.noFields')}</p>
      ) : (
        <div className="ims-card max-w-3xl">
          <ApplicationForm
            fields={fields}
            profile={profile}
            onSubmit={async (form) => {
              await traineeApi.submit(form);
              void refresh(); // the header shows the name registered with the first application
              toast('trainee.apply.sent');
              navigate('/trainee');
            }}
          />
        </div>
      )}
    </>
  );
}
