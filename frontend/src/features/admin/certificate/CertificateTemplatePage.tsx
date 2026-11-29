import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useBlocker } from 'react-router';
import { useAuth } from '../../../auth/context';
import { Dialog } from '../../../components/Dialog';
import { Switch } from '../../../components/Switch';
import { useI18n } from '../../../i18n/context';
import { API_BASE_URL, ApiError } from '../../../lib/api';
import { PageHeader } from '../AdminLayout';
import { adminApi } from '../adminApi';
import { adminCache } from '../adminCache';
import { useAdminFeedback } from '../feedback';
import { useToast } from '../../../components/toastContext';
import {
  CertificatePreview,
  type CertificateEditing,
  type CertificateImages,
} from './CertificateView';
import { Choice, ColorField, FontField, Section } from './controls';
import {
  CERTIFICATE_OPTIONS as O,
  IMAGE_MAX_BYTES,
  IMAGE_TYPES,
  PRESET_STYLES,
  TEXT_LIMITS,
  validateSettings,
  withDefaultTexts,
  type CertificateImageKind,
  type CertificateSettings,
  type CertificateTemplate,
  type CertificateTextKey,
} from './model';

const DEFAULT_LOGO = '/brand/progineer-logo.png';
const SECTIONS = [
  'language',
  'design',
  'typography',
  'colors',
  'logo',
  'signature',
  'elements',
] as const;

/** An image change waiting for "Save changes": a new image (base64 and a preview), or null to remove the saved one. */
type StagedImage = { contentType: string; data: string; preview: string } | null;

/**
 * Admin: the certificate template editor (PDF §4, §5; AD-43, redesigned by AD-75 C5). The Admin edits the static texts
 * directly on the certificate preview, in the certificate's language, and switches the design (Classic, Modern,
 * Elegant) and the preview language (Arabic, English) above it at once, without a warning and without saving. The
 * preview language only chooses which texts are shown and edited; the language of issued certificates is a separate,
 * explicit setting (C27). The texts are shared by the three designs and kept separately per language. The other design
 * settings stay in the sections beside the preview. Every change is pending until "Save changes", including image
 * uploads and removals, which are staged in the page: the save sends the settings and the image changes in one request,
 * written in one transaction, so a failed save or "Cancel" never changes the saved template or its images. "Reset to
 * default" restores only the default texts, as a pending change. The page layout shows at once; until the saved
 * template has loaded its sections cannot be opened and the preview is a blank page.
 */
export function CertificateTemplatePage() {
  const { t } = useI18n();
  const feedback = useAdminFeedback();
  const toast = useToast();
  const statusId = useId();
  const summaryRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  const cacheKey = adminCache.key(useAuth().user?.id, 'certificate-template');
  // The template loaded earlier in this session shows at once and is refreshed in the background (see `load`).
  const [template, setTemplate] = useState<CertificateTemplate | null>(
    () => adminCache.get<CertificateTemplate>(cacheKey) ?? null,
  );
  const [settings, setSettings] = useState<CertificateSettings | null>(
    () => adminCache.get<CertificateTemplate>(cacheKey)?.settings ?? null,
  );
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [activeText, setActiveText] = useState<CertificateTextKey | null>(null);
  // Previews of images saved in this visit (shown without downloading them again).
  const [localImages, setLocalImages] = useState<Partial<Record<CertificateImageKind, string>>>({});
  const [pendingImages, setPendingImages] = useState<
    Partial<Record<CertificateImageKind, StagedImage>>
  >({});
  // The language shown and edited in the preview; it starts as the saved certificate language and is never saved.
  const [previewLanguage, setPreviewLanguage] = useState<'ar' | 'en'>(
    () => adminCache.get<CertificateTemplate>(cacheKey)?.settings.language ?? 'ar',
  );

  const current = useRef({ template, settings, pendingImages });
  useEffect(() => {
    current.current = { template, settings, pendingImages };
  });

  /** A saved template from the API: shown, and remembered for the next visit in this session. */
  const accept = (loaded: CertificateTemplate) => {
    adminCache.set(cacheKey, loaded);
    setTemplate(loaded);
  };

  /**
   * Loads the template. The fresh copy replaces what is shown unless the Admin has already started editing; then a
   * newer saved version is reported as a conflict instead of silently replacing (or being overwritten by) their work.
   * `force` (Reload, Retry) always replaces.
   */
  const load = async ({ force = false } = {}) => {
    try {
      const loaded = await adminApi.getCertificateTemplate();
      const shown = current.current;
      const editing =
        !!shown.template &&
        (JSON.stringify(shown.settings) !== JSON.stringify(shown.template.settings) ||
          Object.keys(shown.pendingImages).length > 0);
      if (force || !editing) {
        if (force || !shown.template) setPreviewLanguage(loaded.settings.language);
        accept(loaded);
        setSettings(loaded.settings);
        setConflict(false);
        setLocalImages({});
        setPendingImages({});
      } else {
        adminCache.set(cacheKey, loaded);
        if (loaded.version !== shown.template?.version) setConflict(true);
      }

      setFailed(false);
    } catch (error) {
      if (!current.current.template) setFailed(true);
      feedback.error(error);
    }
  };

  // Loads once; `load` only uses stable setters and the memoised feedback.
  const loadRef = useRef(load);
  useEffect(() => {
    void loadRef.current();
  }, []);

  const dirty =
    !!template &&
    !!settings &&
    (JSON.stringify(settings) !== JSON.stringify(template.settings) ||
      Object.keys(pendingImages).length > 0);
  /** Whether the template will have this image after saving (the saved one, unless a change is staged). */
  const hasImage = (kind: CertificateImageKind) =>
    pendingImages[kind] === undefined ? !!template?.[kind] : pendingImages[kind] !== null;
  const hasLogo = hasImage('logo');
  const errors = useMemo(
    () => (settings ? validateSettings(settings, { logo: hasLogo }) : {}),
    [settings, hasLogo],
  );
  const visibleErrors = showErrors ? errors : {};

  // Unsaved changes: confirm before leaving the page inside the app, and before closing or reloading the tab. Switching
  // the design or the language stays on the page, so it never asks (C74).
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      dirty && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const update = (change: (s: CertificateSettings) => CertificateSettings) =>
    setSettings((current) => (current ? change(current) : current));

  const save = async () => {
    if (!settings || !template) return;
    if (Object.keys(errors).length > 0) {
      setShowErrors(true);
      toast('admin.certificate.errors.fix');
      requestAnimationFrame(() => summaryRef.current?.focus());
      return;
    }

    setSaving(true);
    try {
      // The whole template (both languages' texts, the certificate language, the design, every setting and the staged
      // image changes) in one request, written in one transaction.
      const staged = Object.entries(pendingImages) as [CertificateImageKind, StagedImage][];
      const saved = await adminApi.saveCertificateTemplate(
        settings,
        template.version,
        staged.length
          ? Object.fromEntries(
              staged.map(([kind, image]) => [
                kind,
                image && { contentType: image.contentType, data: image.data },
              ]),
            )
          : undefined,
      );
      accept(saved);
      setSettings(saved.settings);
      setLocalImages((images) => {
        const next = { ...images };
        for (const [kind, image] of staged) {
          if (image) next[kind] = image.preview;
          else delete next[kind];
        }
        return next;
      });
      setPendingImages({});
      setShowErrors(false);
      feedback.saved();
    } catch (error) {
      // Nothing was saved: the pending changes stay as they are, to retry.
      if (error instanceof ApiError && error.status === 409) setConflict(true);
      else feedback.error(error);
    } finally {
      setSaving(false);
    }
  };

  /** Stages a new image (checked here and again by the API); nothing is sent before "Save changes". */
  const upload = async (kind: CertificateImageKind, file: File) => {
    if (!IMAGE_TYPES.includes(file.type)) return toast('admin.certificate.errors.imageType');
    if (file.size > IMAGE_MAX_BYTES) return toast('admin.certificate.errors.imageSize');
    try {
      const preview = await readAsDataUrl(file);
      const data = preview.slice(preview.indexOf(',') + 1);
      setPendingImages((images) => ({
        ...images,
        [kind]: { contentType: file.type, data, preview },
      }));
      if (kind === 'logo') update((s) => ({ ...s, logo: { ...s.logo, source: 'uploaded' } }));
      toast('admin.certificate.messages.imageStaged');
    } catch (error) {
      feedback.error(error);
    }
  };

  /** Stages the removal of the image (or drops a staged one that was never saved). */
  const remove = (kind: CertificateImageKind) => {
    setPendingImages((images) => {
      const next = { ...images };
      if (template?.[kind]) next[kind] = null;
      else delete next[kind];
      return next;
    });
    if (kind === 'logo')
      update((s) =>
        s.logo.source === 'uploaded' ? { ...s, logo: { ...s.logo, source: 'default' } } : s,
      );
    toast('admin.certificate.messages.imageRemovalStaged');
  };

  const imageUrl = (kind: CertificateImageKind) => {
    const staged = pendingImages[kind];
    if (staged !== undefined) return staged?.preview ?? null;
    return (
      localImages[kind] ??
      (template?.[kind]
        ? `${API_BASE_URL}/admin/certificate-template/${kind}?v=${template.version ?? ''}`
        : null)
    );
  };

  const images: CertificateImages = settings
    ? {
        logo:
          settings.logo.source === 'default'
            ? DEFAULT_LOGO
            : settings.logo.source === 'uploaded'
              ? imageUrl('logo')
              : null,
        signature: imageUrl('signature'),
      }
    : { logo: null, signature: null };

  const option = (group: string) => (value: string) =>
    t(`admin.certificate.options.${group}.${value}`);
  const fieldName = (key: CertificateTextKey, lang: 'ar' | 'en') =>
    t('admin.certificate.editor.fieldLabel', {
      field: t(`admin.certificate.text.${key}`),
      language: t(`admin.certificate.languages.${lang}`),
    });
  const language = previewLanguage;
  const previewSettings = settings && { ...settings, language };
  const textError = (key: CertificateTextKey, lang: 'ar' | 'en') => {
    const error = errors[`text.${key}.${lang}`];
    // Too long is shown while typing; a missing text after a save attempt (validated on save, like the API).
    return error === 'admin.certificate.errors.tooLong' || showErrors ? error : undefined;
  };

  const editing: CertificateEditing | undefined =
    settings && template
      ? {
          label: (key) => fieldName(key, language),
          placeholder: (key) =>
            key === 'footer' ? t('admin.certificate.editor.footerPlaceholder') : '',
          invalid: (key) => !!textError(key, language),
          describedBy: statusId,
          onActive: setActiveText,
          onChange: (key, value) =>
            update((s) => ({
              ...s,
              text: { ...s.text, [key]: { ...s.text[key], [language]: value } },
            })),
        }
      : undefined;

  const summary = Object.entries(visibleErrors).filter(
    (entry): entry is [string, string] => !!entry[1],
  );
  const activeError = activeText ? textError(activeText, language) : undefined;

  return (
    <>
      <PageHeader title={t('admin.certificate.title')}>
        <div className="flex flex-wrap items-center gap-2">
          {dirty && <span className="ims-badge">{t('admin.certificate.unsaved')}</span>}
          <button
            type="button"
            className="ims-btn-text"
            disabled={!settings || !template || saving}
            onClick={() => setConfirmReset(true)}
          >
            {t('admin.certificate.reset')}
          </button>
          <button
            type="button"
            className="ims-btn-outline"
            disabled={!dirty || saving}
            onClick={() => setConfirmCancel(true)}
          >
            {t('admin.actions.cancel')}
          </button>
          <button
            type="button"
            className="ims-btn-primary"
            disabled={!dirty || saving}
            aria-busy={saving || undefined}
            onClick={() => void save()}
          >
            {t(saving ? 'admin.certificate.saving' : 'admin.certificate.save')}
          </button>
        </div>
      </PageHeader>
      <p className="-mt-4 mb-6 max-w-3xl text-muted">{t('admin.certificate.intro')}</p>

      {failed && !settings && (
        <div className="ims-state flex flex-col items-center gap-3">
          {t('admin.errors.loadFailed')}
          <button
            type="button"
            className="ims-btn-outline"
            onClick={() => void load({ force: true })}
          >
            {t('admin.certificate.retry')}
          </button>
        </div>
      )}

      {conflict && (
        <div
          role="alert"
          className="ims-card mb-6 flex flex-wrap items-center justify-between gap-3 border-primary"
        >
          <p>{t('admin.certificate.errors.conflict')}</p>
          <button
            type="button"
            className="ims-btn-outline"
            onClick={() => void load({ force: true })}
          >
            {t('admin.certificate.reload')}
          </button>
        </div>
      )}

      {summary.length > 0 && (
        <div
          ref={summaryRef}
          tabIndex={-1}
          role="alert"
          aria-labelledby={`${statusId}-summary`}
          className="ims-card mb-6 flex flex-col gap-2 border-primary"
        >
          <h2 id={`${statusId}-summary`} className="font-semibold text-heading">
            {t('admin.certificate.errors.summary')}
          </h2>
          <ul className="flex flex-col gap-1">
            {summary.map(([path, error]) => {
              const [kind, key, lang] = path.split('.') as [
                string,
                CertificateTextKey,
                'ar' | 'en',
              ];
              const message = t(error, { max: kind === 'text' ? TEXT_LIMITS[key].max : 0 });
              return (
                <li key={path}>
                  {kind === 'text' ? (
                    <button
                      type="button"
                      className="text-start text-primary underline underline-offset-2"
                      onClick={() => {
                        // Shown in its language first, then focused, so the Admin lands on the text itself.
                        flushSync(() => setPreviewLanguage(lang));
                        previewRef.current
                          ?.querySelector<HTMLElement>(`[data-static-text="${key}"]`)
                          ?.focus();
                      }}
                    >
                      {fieldName(key, lang)}: {message}
                    </button>
                  ) : (
                    <span className="text-primary">{message}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {!(failed && !settings) && (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          <div className="flex flex-col gap-3">
            {!settings || !template ? (
              SECTIONS.map((key) => (
                <Section key={key} title={t(`admin.certificate.sections.${key}`)} disabled />
              ))
            ) : (
              <>
                <Section title={t('admin.certificate.sections.language')}>
                  <Choice
                    legend={t('admin.certificate.fields.language')}
                    value={settings.language}
                    options={O.language}
                    label={option('language')}
                    hint={t('admin.certificate.hints.language')}
                    onChange={(lang) => update((s) => ({ ...s, language: lang }))}
                  />
                </Section>

                <Section title={t('admin.certificate.sections.design')}>
                  <Choice
                    legend={t('admin.certificate.fields.orientation')}
                    value={settings.layout.orientation}
                    options={O.orientation}
                    label={option('orientation')}
                    onChange={(orientation) =>
                      update((s) => ({ ...s, layout: { ...s.layout, orientation } }))
                    }
                  />
                  <Choice
                    legend={t('admin.certificate.fields.alignment')}
                    value={settings.layout.alignment}
                    options={O.alignment}
                    label={option('alignment')}
                    onChange={(alignment) =>
                      update((s) => ({ ...s, layout: { ...s.layout, alignment } }))
                    }
                  />
                  <Choice
                    legend={t('admin.certificate.fields.spacing')}
                    value={settings.layout.spacing}
                    options={O.spacing}
                    label={option('spacing')}
                    onChange={(spacing) =>
                      update((s) => ({ ...s, layout: { ...s.layout, spacing } }))
                    }
                  />
                  <Choice
                    legend={t('admin.certificate.fields.detailsLayout')}
                    value={settings.layout.detailsLayout}
                    options={O.detailsLayout}
                    label={option('detailsLayout')}
                    onChange={(detailsLayout) =>
                      update((s) => ({ ...s, layout: { ...s.layout, detailsLayout } }))
                    }
                  />
                </Section>
                <Section title={t('admin.certificate.sections.typography')}>
                  {(['headingFont', 'bodyFont'] as const).map((role) => (
                    <fieldset key={role} className="flex flex-col gap-3">
                      <legend className="ims-label mb-1">
                        {t(`admin.certificate.fields.${role}`)}
                      </legend>
                      {/* Both scripts: a certificate can hold values entered in either (C28). */}
                      {(['en', 'ar'] as const).map((lang) => (
                        <FontField
                          key={lang}
                          label={t(`admin.certificate.languages.${lang}`)}
                          script={lang}
                          value={settings.typography[role][lang]}
                          categoryLabel={(category) =>
                            t(`admin.certificate.fontCategories.${category}`)
                          }
                          onChange={(font) =>
                            update((s) => ({
                              ...s,
                              typography: {
                                ...s.typography,
                                [role]: { ...s.typography[role], [lang]: font },
                              },
                            }))
                          }
                        />
                      ))}
                    </fieldset>
                  ))}
                  {(['titleSize', 'nameSize', 'bodySize'] as const).map((key) => (
                    <Choice
                      key={key}
                      legend={t(`admin.certificate.fields.${key}`)}
                      value={settings.typography[key]}
                      options={O.size}
                      label={option('size')}
                      onChange={(size) =>
                        update((s) => ({ ...s, typography: { ...s.typography, [key]: size } }))
                      }
                    />
                  ))}
                </Section>

                <Section title={t('admin.certificate.sections.colors')}>
                  {(['primary', 'secondary', 'heading', 'text', 'background'] as const).map(
                    (key) => (
                      <ColorField
                        key={key}
                        label={t(`admin.certificate.colors.${key}`)}
                        value={settings.colors[key]}
                        onChange={(value) =>
                          update((s) => ({ ...s, colors: { ...s.colors, [key]: value } }))
                        }
                      />
                    ),
                  )}
                  <Choice
                    legend={t('admin.certificate.fields.backgroundStyle')}
                    value={settings.background.style}
                    options={O.backgroundStyle}
                    label={option('backgroundStyle')}
                    onChange={(style) => update((s) => ({ ...s, background: { style } }))}
                  />
                  <Choice
                    legend={t('admin.certificate.fields.borderStyle')}
                    value={settings.border.style}
                    options={O.borderStyle}
                    label={option('borderStyle')}
                    onChange={(style) => update((s) => ({ ...s, border: { ...s.border, style } }))}
                  />
                  {settings.border.style !== 'none' && (
                    <Choice
                      legend={t('admin.certificate.fields.borderWidth')}
                      value={settings.border.width}
                      options={O.borderWidth}
                      label={option('borderWidth')}
                      onChange={(width) =>
                        update((s) => ({ ...s, border: { ...s.border, width } }))
                      }
                    />
                  )}
                </Section>

                <Section title={t('admin.certificate.sections.logo')}>
                  <Choice
                    legend={t('admin.certificate.fields.logoSource')}
                    value={settings.logo.source}
                    options={O.logoSource}
                    label={option('logoSource')}
                    disabled={hasLogo ? [] : ['uploaded']}
                    error={visibleErrors['logo.source'] && t(visibleErrors['logo.source'])}
                    onChange={(source) => update((s) => ({ ...s, logo: { ...s.logo, source } }))}
                  />
                  <ImageControls
                    kind="logo"
                    uploaded={hasLogo}
                    onUpload={(file) => void upload('logo', file)}
                    onRemove={() => remove('logo')}
                  />
                  {settings.logo.source !== 'none' && (
                    <>
                      <Choice
                        legend={t('admin.certificate.fields.size')}
                        value={settings.logo.size}
                        options={O.size}
                        label={option('size')}
                        onChange={(size) => update((s) => ({ ...s, logo: { ...s.logo, size } }))}
                      />
                      <Choice
                        legend={t('admin.certificate.fields.position')}
                        value={settings.logo.position}
                        options={O.position}
                        label={option('position')}
                        onChange={(position) =>
                          update((s) => ({ ...s, logo: { ...s.logo, position } }))
                        }
                      />
                    </>
                  )}
                </Section>

                <Section title={t('admin.certificate.sections.signature')}>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-body">
                      {t('admin.certificate.fields.signatureVisible')}
                    </span>
                    <Switch
                      checked={settings.signature.visible}
                      label={t('admin.certificate.fields.signatureVisible')}
                      onChange={(visible) =>
                        update((s) => ({ ...s, signature: { ...s.signature, visible } }))
                      }
                    />
                  </div>
                  <ImageControls
                    kind="signature"
                    uploaded={hasImage('signature')}
                    onUpload={(file) => void upload('signature', file)}
                    onRemove={() => remove('signature')}
                  />
                  {settings.signature.visible && (
                    <>
                      <Choice
                        legend={t('admin.certificate.fields.size')}
                        value={settings.signature.size}
                        options={O.size}
                        label={option('size')}
                        onChange={(size) =>
                          update((s) => ({ ...s, signature: { ...s.signature, size } }))
                        }
                      />
                      <Choice
                        legend={t('admin.certificate.fields.bottomPosition')}
                        value={settings.signature.position}
                        options={O.position}
                        label={option('position')}
                        disabled={[settings.qrCode.position]}
                        onChange={(position) =>
                          update((s) => ({ ...s, signature: { ...s.signature, position } }))
                        }
                      />
                    </>
                  )}
                </Section>

                <Section title={t('admin.certificate.sections.elements')}>
                  <p className="ims-hint">{t('admin.certificate.hints.trainerName')}</p>
                  <Choice
                    legend={t('admin.certificate.fields.qrSize')}
                    value={settings.qrCode.size}
                    options={O.size}
                    label={option('size')}
                    onChange={(size) => update((s) => ({ ...s, qrCode: { ...s.qrCode, size } }))}
                  />
                  <Choice
                    legend={t('admin.certificate.fields.qrPosition')}
                    value={settings.qrCode.position}
                    options={O.position}
                    label={option('position')}
                    disabled={settings.signature.visible ? [settings.signature.position] : []}
                    hint={t('admin.certificate.hints.qr')}
                    error={visibleErrors['qrCode.position'] && t(visibleErrors['qrCode.position'])}
                    onChange={(position) =>
                      update((s) => ({ ...s, qrCode: { ...s.qrCode, position } }))
                    }
                  />
                </Section>
              </>
            )}
          </div>

          <section
            ref={previewRef}
            aria-labelledby="certificate-preview-title"
            className="ims-card order-first flex min-w-0 flex-col gap-4 lg:sticky lg:top-24 lg:order-none"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="certificate-preview-title" className="text-h3 font-semibold text-heading">
                {t('admin.certificate.previewTitle')}
              </h2>
              <span className="ims-badge">{t('admin.certificate.sampleBadge')}</span>
            </div>
            <p className="ims-hint -mt-2">{t('admin.certificate.previewNote')}</p>
            {settings && template && (
              <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                <Choice
                  legend={t('admin.certificate.fields.preset')}
                  value={settings.layout.preset}
                  options={O.preset}
                  label={option('preset')}
                  hint={t('admin.certificate.hints.preset')}
                  onChange={(preset) => update(PRESET_STYLES[preset])}
                />
                <div className="flex flex-col gap-2">
                  <Choice
                    legend={t('admin.certificate.fields.previewLanguage')}
                    value={previewLanguage}
                    options={O.language}
                    label={option('language')}
                    hint={t('admin.certificate.hints.previewLanguage')}
                    onChange={setPreviewLanguage}
                  />
                  <p className="text-small font-medium text-heading" data-testid="issued-language">
                    {t('admin.certificate.editor.issuedIn', {
                      language: t(`admin.certificate.languages.${settings.language}`),
                    })}
                  </p>
                </div>
              </div>
            )}
            <div className="overflow-hidden rounded-control bg-surface-subtle p-3 sm:p-5">
              <CertificatePreview
                settings={previewSettings}
                images={images}
                label={t('admin.certificate.previewLabel')}
                placeholder={t('admin.certificate.loadingTemplate')}
                editing={editing}
              />
            </div>
            <div id={statusId} aria-live="polite" className="min-h-6 text-small">
              {settings && activeText ? (
                <p className="flex flex-wrap gap-x-3">
                  <span className="font-medium text-heading">
                    {t('admin.certificate.editor.editing', {
                      field: fieldName(activeText, language),
                    })}
                  </span>
                  <span className={activeError ? 'text-primary' : 'text-muted'}>
                    {t('admin.certificate.editor.count', {
                      count: settings.text[activeText][language].trim().length,
                      max: TEXT_LIMITS[activeText].max,
                    })}
                  </span>
                  {activeError && (
                    <span className="ims-error">
                      {t(activeError, { max: TEXT_LIMITS[activeText].max })}
                    </span>
                  )}
                </p>
              ) : (
                <p className="text-muted">{t('admin.certificate.editor.legend')}</p>
              )}
            </div>
          </section>
        </div>
      )}

      <Dialog
        open={confirmReset}
        title={t('admin.certificate.resetTitle')}
        onClose={() => setConfirmReset(false)}
      >
        <p>{t('admin.certificate.resetConfirm')}</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="ims-btn-text" onClick={() => setConfirmReset(false)}>
            {t('admin.actions.cancel')}
          </button>
          <button
            type="button"
            className="ims-btn-primary"
            onClick={() => {
              if (template) update((s) => withDefaultTexts(s, template.defaultSettings));
              setConfirmReset(false);
            }}
          >
            {t('admin.certificate.resetAction')}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={confirmCancel}
        title={t('admin.certificate.cancelTitle')}
        onClose={() => setConfirmCancel(false)}
      >
        <p>{t('admin.certificate.cancelConfirm')}</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="ims-btn-text" onClick={() => setConfirmCancel(false)}>
            {t('admin.certificate.keepEditing')}
          </button>
          <button
            type="button"
            className="ims-btn-primary"
            onClick={() => {
              if (template) setSettings(template.settings);
              setPendingImages({});
              setShowErrors(false);
              setConfirmCancel(false);
            }}
          >
            {t('admin.certificate.cancelAction')}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={blocker.state === 'blocked'}
        title={t('admin.certificate.leaveTitle')}
        onClose={() => blocker.reset?.()}
      >
        <p>{t('admin.certificate.leaveMessage')}</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="ims-btn-text" onClick={() => blocker.reset?.()}>
            {t('admin.certificate.stay')}
          </button>
          <button type="button" className="ims-btn-primary" onClick={() => blocker.proceed?.()}>
            {t('admin.certificate.leave')}
          </button>
        </div>
      </Dialog>
    </>
  );
}

function ImageControls({
  kind,
  uploaded,
  onUpload,
  onRemove,
}: {
  kind: CertificateImageKind;
  uploaded: boolean;
  onUpload: (file: File) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="ims-btn-outline" onClick={() => input.current?.click()}>
          {t(uploaded ? 'admin.certificate.replaceImage' : `admin.certificate.upload.${kind}`)}
        </button>
        {uploaded && (
          <button type="button" className="ims-btn-text" onClick={onRemove}>
            {t('admin.certificate.removeImage')}
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept={IMAGE_TYPES.join(',')}
          className="sr-only"
          tabIndex={-1}
          aria-label={t(`admin.certificate.upload.${kind}`)}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) onUpload(file);
          }}
        />
      </div>
      <p className="ims-hint">{t('admin.certificate.hints.image')}</p>
    </div>
  );
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
