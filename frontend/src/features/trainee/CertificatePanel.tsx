import { useState } from 'react';
import { Link } from 'react-router';
import { Switch } from '../../components/Switch';
import { useToast } from '../../components/toastContext';
import { useI18n } from '../../i18n/context';
import { linkedInShareUrl } from '../../lib/linkedInShare';
import type { MyCertificate } from './models';
import { traineeApi } from './traineeApi';

/**
 * The trainee's issued certificate in their training's card (AD-75 C10–C13, C21, C63; Certificates Phase 2G): its PDF,
 * its public verification page and the trainee's own Private ⇄ Public switch. Shown only for an issued certificate.
 * Sharing on LinkedIn (R33, C22): offered only while it is Public and Valid; a Private one says how to make it shareable
 * (the visibility only ever changes through the switch); an Invalid one offers neither.
 */
export function CertificatePanel({ certificate }: { certificate: MyCertificate }) {
  const { t, language } = useI18n();
  const toast = useToast();
  const [visibility, setVisibility] = useState(certificate.visibility);
  const [saving, setSaving] = useState(false);
  const isPublic = visibility === 'Public';
  // Phase 2H: a revoked certificate is shown as Invalid; no PDF and no visibility change while Invalid (C17).
  const invalid = certificate.status === 'Invalid';
  const share = isPublic && !invalid ? linkedInShareUrl(certificate) : null;

  const change = (makePublic: boolean) => {
    if (saving) return;
    setSaving(true);
    traineeApi
      .setCertificateVisibility(certificate.id, makePublic ? 'Public' : 'Private')
      .then(
        (result) => {
          setVisibility(result.visibility);
          toast('trainee.certificate.changed');
        },
        () => toast('trainee.certificate.changeFailed'),
      )
      .finally(() => setSaving(false));
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-control border border-border bg-surface-subtle p-3 text-small"
      aria-labelledby={`certificate-${certificate.id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`certificate-${certificate.id}`} className="font-semibold text-heading">
          {t('trainee.certificate.title')}
        </h3>
        <span className="ims-badge">
          {t(
            invalid
              ? 'trainee.certificate.stateInvalid'
              : isPublic
                ? 'trainee.certificate.statePublic'
                : 'trainee.certificate.statePrivate',
          )}
        </span>
      </div>
      <dl>
        <dt className="text-muted">{t('trainee.certificate.issuedAt')}</dt>
        <dd>{new Date(certificate.issuedAt).toLocaleDateString(language)}</dd>
      </dl>
      {invalid ? (
        <p className="text-muted">{t('trainee.certificate.invalidHint')}</p>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <Switch
              checked={isPublic}
              label={t('trainee.certificate.makePublic')}
              onChange={change}
            />
            <span aria-hidden="true">{t('trainee.certificate.makePublic')}</span>
          </div>
          <p className="text-muted">
            {t(isPublic ? 'trainee.certificate.publicHint' : 'trainee.certificate.privateHint')}
          </p>
          <div className="flex flex-wrap gap-2">
            <a
              className="ims-btn-outline"
              href={traineeApi.certificatePdfUrl(certificate.id)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('trainee.certificate.viewPdf')}
            </a>
            {share && (
              <a className="ims-btn-outline" href={share} target="_blank" rel="noopener noreferrer">
                {t('trainee.certificate.shareLinkedIn')}
              </a>
            )}
          </div>
          {!isPublic && <p className="text-muted">{t('trainee.certificate.shareHint')}</p>}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Link className="ims-btn-text" to={`/c/${certificate.code}`}>
          {t('trainee.certificate.verificationPage')}
        </Link>
      </div>
    </section>
  );
}
