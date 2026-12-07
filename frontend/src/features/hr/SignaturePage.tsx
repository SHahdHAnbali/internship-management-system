import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useToast } from '../../components/toastContext';
import { useI18n } from '../../i18n/context';
import { ApiError } from '../../lib/api';
import { errorMessageKey } from '../../lib/errorMessage';
import { hrApi, type HrSignatureStatus } from './hrApi';
import { prepareSignaturePng, SignatureFileError } from './signatureFile';
import { useHrSignatureStatus } from './signatureStatus';

/** Maps the API's answer to the message shown above the form. */
function errorKey(error: unknown): string {
  if (error instanceof SignatureFileError) return `hr.signature.errors.${error.problem}`;
  if (!(error instanceof ApiError)) return errorMessageKey(error);
  if (error.status === 415) return 'hr.signature.errors.invalidImage';
  if (error.status === 429) return 'training.errors.tooManyRequests';
  switch (error.code) {
    case 'signature.invalid_image':
      return 'hr.signature.errors.invalidImage';
    case 'signature.invalid_dimensions':
      return 'hr.signature.errors.dimensions';
    case 'signature.too_large':
      return 'hr.signature.errors.tooLarge';
    case 'signature.unsupported_image':
      return 'hr.signature.errors.unsupported';
    case 'signature.too_many_pixels':
      return 'hr.signature.errors.tooManyPixels';
    default:
      return errorMessageKey(error);
  }
}

/**
 * AD-75 C8: the signed-in HR user's own signature, printed on the certificates they issue as the responsible HR. Each
 * upload is a new version for future certificates; issued certificates keep the signature they were issued with.
 */
export function SignaturePage() {
  const { t, language } = useI18n();
  const toast = useToast();
  const area = useHrSignatureStatus();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<HrSignatureStatus | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const show = async (next: HrSignatureStatus) => {
    const url = next.uploaded ? await hrApi.signatureImageUrl() : null;
    setStatus(next);
    setPreview((old) => {
      if (old) URL.revokeObjectURL(old);
      return url;
    });
  };
  const load = () => hrApi.signature().then(show, () => setFailed(true));
  useEffect(() => {
    hrApi.signature().then(show, () => setFailed(true));
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending) return; // one upload at a time
    const file = input.current?.files?.[0];
    if (!file) {
      setError('hr.signature.errors.required');
      return;
    }
    setError(null);
    setSending(true);
    try {
      // D2: a PNG as it is, or a JPEG/WebP decoded and converted to PNG by the browser; nothing is sent on failure.
      const png = await prepareSignaturePng(file);
      await hrApi.uploadSignature(png);
      toast('hr.signature.saved');
      area.refresh(); // the HR area's warning goes away once the upload is confirmed
      if (input.current) input.current.value = '';
      await load();
    } catch (failure) {
      setError(errorKey(failure));
    } finally {
      setSending(false);
    }
  };

  if (failed) return <p className="ims-state">{t('training.errors.loadFailed')}</p>;
  if (!status) return null;

  return (
    <>
      <h1 className="ims-page-title mb-2">{t('hr.signature.title')}</h1>
      <p className="mb-8 max-w-3xl text-muted">{t('hr.signature.intro')}</p>

      <section
        className="ims-card mb-6 flex max-w-3xl flex-col gap-4"
        aria-labelledby={`${id}-current`}
      >
        <h2 id={`${id}-current`} className="text-h3 font-semibold text-heading">
          {t('hr.signature.current')}
        </h2>
        {status.uploaded ? (
          <>
            {preview && (
              <img
                src={preview}
                alt={t('hr.signature.previewAlt')}
                className="max-h-24 max-w-full self-start rounded-control border border-border bg-surface p-2"
              />
            )}
            <p className="text-small text-muted">
              {t('hr.signature.uploadedAt', {
                date: new Date(status.uploadedAt).toLocaleString(language),
              })}
            </p>
          </>
        ) : (
          <p className="ims-state text-start">{t('hr.signature.none')}</p>
        )}
        <p className="text-small text-muted">{t('hr.signature.history')}</p>
      </section>

      <form
        onSubmit={(e) => void submit(e)}
        className="ims-card flex max-w-3xl flex-col gap-4"
        aria-label={t('hr.signature.upload')}
      >
        {error && (
          <p id={`${id}-error`} role="alert" className="ims-error">
            {t(error)}
          </p>
        )}
        <div className="flex flex-col gap-1">
          <label className="ims-label" htmlFor={`${id}-file`}>
            {t('hr.signature.file')}
          </label>
          <input
            ref={input}
            id={`${id}-file`}
            name="signature"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="ims-input"
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-hint${error ? ` ${id}-error` : ''}`}
          />
          <p id={`${id}-hint`} className="text-small text-muted">
            {t('hr.signature.hint')}
          </p>
        </div>
        <div className="flex justify-end">
          <button type="submit" className="ims-btn-primary" disabled={sending}>
            {t(status.uploaded ? 'hr.signature.replace' : 'hr.signature.upload')}
          </button>
        </div>
      </form>
    </>
  );
}
