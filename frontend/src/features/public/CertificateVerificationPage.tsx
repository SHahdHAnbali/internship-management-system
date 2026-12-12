import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { Logo } from '../../components/Logo';
import { useI18n } from '../../i18n/context';
import { linkedInShareUrl } from '../../lib/linkedInShare';
import {
  certificateVerificationApi,
  type CertificateVerification,
} from './certificateVerificationApi';

/**
 * `/c/:code`, the public verification page of a certificate (AD-75 C12, C13, C59; Certificates Phase 2G), for anyone,
 * signed in or not. It shows only what the API returns: for a Public, Valid certificate its status, code, issue date
 * and language, with links to its PDF (the certificate's content); for an Invalid one its status only (no PDF, nothing
 * that looks like a valid certificate, C64–C65); otherwise one neutral "not available" message, the same for an
 * unknown link and a Private certificate, so nothing is revealed. The PDF is linked, not embedded: the site's content
 * security policy allows no frames or objects.
 */
type PageState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'done'; result: CertificateVerification };

export function CertificateVerificationPage() {
  const { code = '' } = useParams();
  const { t, language } = useI18n();
  const [state, setState] = useState<PageState>({ kind: 'loading' });

  // Only asynchronous results set state from the effect; the retry button shows "checking" again itself.
  const check = useCallback(
    () =>
      certificateVerificationApi.verify(code).then(
        (result) => setState({ kind: 'done', result }),
        () => setState({ kind: 'error' }),
      ),
    [code],
  );

  useEffect(() => {
    void check();
  }, [check]);

  const retry = () => {
    setState({ kind: 'loading' });
    void check();
  };

  useEffect(() => {
    document.title = `${t('certificateVerification.title')} · ${t('app.title')}`;
  }, [t]);

  return (
    <div className="flex min-h-dvh flex-col bg-surface">
      <header className="border-b border-divider bg-surface">
        <div className="mx-auto flex min-h-header max-w-content items-center justify-between gap-2 px-gutter sm:gap-4">
          <Link to="/" className="flex-none py-2" aria-label={t('home.logoAlt')}>
            <Logo />
          </Link>
          <LanguageSwitch />
        </div>
      </header>

      <main className="flex flex-1 items-start">
        <section
          className="mx-auto w-full max-w-2xl px-gutter py-10 sm:py-16"
          aria-labelledby="verification-title"
        >
          <h1 id="verification-title" className="ims-page-title mb-6">
            {t('certificateVerification.title')}
          </h1>
          <div aria-live="polite">
            {state.kind === 'loading' && (
              <p className="ims-state" role="status">
                {t('certificateVerification.checking')}
              </p>
            )}
            {state.kind === 'error' && (
              <div className="ims-card flex flex-col items-start gap-3" role="alert">
                <h2 className="text-h3 font-semibold text-heading">
                  {t('certificateVerification.error.title')}
                </h2>
                <p className="text-muted">{t('certificateVerification.error.description')}</p>
                <button type="button" className="ims-btn-outline" onClick={retry}>
                  {t('certificateVerification.retry')}
                </button>
              </div>
            )}
            {state.kind === 'done' && state.result.state === 'valid' && (
              <Valid result={state.result} locale={language} />
            )}
            {state.kind === 'done' && state.result.state === 'invalid' && (
              <div className="ims-card flex flex-col items-start gap-3" role="status">
                <span className="ims-badge">{t('certificateVerification.invalid.badge')}</span>
                <h2 className="text-h3 font-semibold text-heading">
                  {t('certificateVerification.invalid.title')}
                </h2>
                <p className="text-muted">{t('certificateVerification.invalid.description')}</p>
                <Code code={state.result.code} />
              </div>
            )}
            {state.kind === 'done' && state.result.state === 'unavailable' && (
              <div className="ims-card flex flex-col items-start gap-3" role="status">
                <h2 className="text-h3 font-semibold text-heading">
                  {t('certificateVerification.unavailable.title')}
                </h2>
                <p className="text-muted">{t('certificateVerification.unavailable.description')}</p>
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}

function Code({ code }: { code: string }) {
  const { t } = useI18n();
  return (
    <dl className="text-small">
      <dt className="text-muted">{t('certificateVerification.code')}</dt>
      <dd dir="ltr" className="break-all font-mono text-heading">
        {code}
      </dd>
    </dl>
  );
}

function Valid({
  result,
  locale,
}: {
  result: Extract<CertificateVerification, { state: 'valid' }>;
  locale: string;
}) {
  const { t } = useI18n();
  const share = linkedInShareUrl(result);
  return (
    <div className="ims-card flex flex-col gap-4" role="status">
      <div className="flex flex-col items-start gap-2">
        <span className="ims-badge">{t('certificateVerification.valid.badge')}</span>
        <h2 className="text-h3 font-semibold text-heading">
          {t('certificateVerification.valid.title')}
        </h2>
        <p className="text-muted">{t('certificateVerification.valid.description')}</p>
      </div>
      <dl className="grid gap-x-6 gap-y-3 text-small sm:grid-cols-2">
        <div className="sm:col-span-2">
          <dt className="text-muted">{t('certificateVerification.code')}</dt>
          <dd dir="ltr" className="break-all text-start font-mono text-heading">
            {result.code}
          </dd>
        </div>
        <div>
          <dt className="text-muted">{t('certificateVerification.issuedAt')}</dt>
          <dd className="text-heading">{new Date(result.issuedAt).toLocaleDateString(locale)}</dd>
        </div>
        <div>
          <dt className="text-muted">{t('certificateVerification.language')}</dt>
          <dd className="text-heading">
            {t(`certificateVerification.languages.${result.language}`)}
          </dd>
        </div>
      </dl>
      <div className="flex flex-col gap-2 sm:flex-row">
        <a
          className="ims-btn-primary"
          href={certificateVerificationApi.pdfUrl(result.code)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('certificateVerification.viewPdf')}
        </a>
        <a className="ims-btn-outline" href={certificateVerificationApi.pdfUrl(result.code, true)}>
          {t('certificateVerification.downloadPdf')}
        </a>
        {/* R33 (C22): this state is a Public, Valid certificate; only its approved public URL is shared. */}
        {share && (
          <a className="ims-btn-outline" href={share} target="_blank" rel="noopener noreferrer">
            {t('certificateVerification.shareLinkedIn')}
          </a>
        )}
      </div>
    </div>
  );
}
