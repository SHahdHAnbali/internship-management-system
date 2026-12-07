import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockFetch, renderPage, renderRoutes, testI18n } from '../../../test/render';
import { adminPreviewSeed } from '../preview/adminPreviewData';
import { CertificateTemplatePage } from './CertificateTemplatePage';
import { CertificateView } from './CertificateView';
import {
  certificateFonts,
  FIT_TO_PAGE_SOURCE,
  renderCertificateMarkup,
} from './renderCertificateMarkup';
import {
  CERTIFICATE_OPTIONS,
  PRESET_STYLES,
  sampleData,
  validateSettings,
  withDefaultTexts,
  type CertificateData,
  type CertificateSettings,
  type CertificateTemplate,
} from './model';

afterEach(() => vi.unstubAllGlobals());

const seed = (): CertificateTemplate => adminPreviewSeed().certificateTemplate;
const defaults = (): CertificateSettings => seed().defaultSettings;
const images = { logo: '/brand/progineer-logo.png', signature: null };

/** Synthetic trainee data entered in Arabic (C28), with line breaks and a paragraph in the comment (C39). */
const arabicData = (overrides: Partial<CertificateData> = {}): CertificateData => ({
  traineeName: 'سارة أحمد (تجريبي)',
  field: 'تطوير الويب',
  university: 'جامعة تجريبية',
  periodStart: '2026-07-01',
  periodEnd: '2026-08-31',
  totalHours: 240,
  trainerName: 'محمد علي (تجريبي)',
  grade: 'جيد جدًا',
  trainerComment: 'التزام واضح بالمواعيد.\nعمل جيد على React.\n\nأتمنى لها التوفيق.',
  ...overrides,
});

describe('CertificateView', () => {
  it('has no SAMPLE / نموذج watermark, while the sample data stay labelled as samples', () => {
    for (const language of ['ar', 'en'] as const) {
      const { unmount } = render(
        <CertificateView settings={{ ...defaults(), language }} images={images} />,
      );
      const certificate = screen.getByTestId('certificate');
      expect(within(certificate).queryByText(/^(SAMPLE|نموذج)( · (SAMPLE|نموذج))?$/)).toBeNull();
      expect(
        [...certificate.querySelectorAll<HTMLElement>('*')].some((e) =>
          e.style.transform.includes('rotate(-24deg)'),
        ),
      ).toBe(false);
      expect(within(certificate).getAllByText(/\(sample\)|\(نموذج\)/).length).toBeGreaterThan(0);
      unmount();
    }
  });

  it('shows every PDF §5 item with labelled sample data and a QR placeholder', () => {
    render(<CertificateView settings={{ ...defaults(), language: 'en' }} images={images} />);
    const certificate = screen.getByTestId('certificate');
    for (const text of [
      'Certificate of Training Completion',
      'Trainee Name (sample)',
      'Web Development (sample)',
      'University Name (sample)',
      'Training period',
      'Total training hours',
      'Trainer Name (sample)',
      'Excellent (sample)',
      "Trainer's comment",
      'QR code placeholder (not a verification code)',
    ]) {
      expect(within(certificate).getAllByText(text, { exact: false }).length).toBeGreaterThan(0);
    }

    expect(certificate).toHaveAttribute('dir', 'ltr');
  });

  it("always shows the mentor's name, even for a saved template that had hidden it (AD-75 C7)", () => {
    const legacy = { ...defaults(), language: 'en', elements: { showTrainerName: false } };
    render(<CertificateView settings={legacy as unknown as CertificateSettings} images={images} />);
    expect(screen.getByText('Trainer Name (sample)')).toBeInTheDocument();
    expect(screen.getByText('Trainer')).toBeInTheDocument();
  });

  it('renders one language only: Arabic right-to-left, English left-to-right (AD-75 C25)', () => {
    const { unmount } = render(
      <CertificateView settings={{ ...defaults(), language: 'ar' }} images={images} />,
    );
    expect(screen.getByTestId('certificate')).toHaveAttribute('dir', 'rtl');
    expect(screen.getByText('شهادة إتمام تدريب')).toBeInTheDocument();
    expect(screen.queryByText('Certificate of Training Completion')).not.toBeInTheDocument();
    expect(screen.queryByText('Training period')).not.toBeInTheDocument();
    unmount();

    render(<CertificateView settings={{ ...defaults(), language: 'en' }} images={images} />);
    expect(screen.getByTestId('certificate')).toHaveAttribute('dir', 'ltr');
    expect(screen.queryByText('شهادة إتمام تدريب')).not.toBeInTheDocument();
    expect(CERTIFICATE_OPTIONS.language).toEqual(['ar', 'en']);
  });

  it('leaves the grade item out entirely when the evaluation has no grade (C3)', () => {
    const { unmount } = render(
      <CertificateView settings={defaults()} images={images} data={arabicData({ grade: null })} />,
    );
    const certificate = screen.getByTestId('certificate');
    expect(within(certificate).queryByText('التقدير العام')).not.toBeInTheDocument();
    expect(certificate.querySelectorAll('dl > div')).toHaveLength(4);
    expect(certificate.querySelector('dl')!.style.gridTemplateColumns).toBe(
      'repeat(4, minmax(0, 1fr))',
    );
    expect(within(certificate).getByText('محمد علي (تجريبي)')).toBeInTheDocument();
    unmount();

    render(<CertificateView settings={defaults()} images={images} data={arabicData()} />);
    expect(screen.getByText('التقدير العام')).toBeInTheDocument();
    expect(screen.getByText('جيد جدًا')).toBeInTheDocument();
  });

  it("keeps the mentor's comment whole, with its line breaks and paragraphs (C39), up to 300 characters", () => {
    const comment = `${'أ'.repeat(120)}\n${'ب'.repeat(100)}\n\n${'ج'.repeat(77)}`;
    expect([...comment].length).toBe(300);
    render(
      <CertificateView
        settings={defaults()}
        images={images}
        data={arabicData({ trainerComment: comment })}
      />,
    );
    const paragraph = screen
      .getByTestId('certificate')
      .querySelector<HTMLElement>('[data-dynamic="trainerComment"]')!;
    expect(paragraph.style.whiteSpace).toBe('pre-line');
    expect(paragraph.textContent).toBe(`“${comment}”`); // not truncated, line breaks kept
  });

  it('wraps a very long unbroken word in any dynamic value instead of letting it run off the page', () => {
    const word = 'x'.repeat(300);
    render(
      <CertificateView
        settings={{ ...defaults(), language: 'en' }}
        images={images}
        data={arabicData({ trainerComment: word, traineeName: 'N'.repeat(120) })}
      />,
    );
    const dynamic = [
      ...screen.getByTestId('certificate').querySelectorAll<HTMLElement>('[data-dynamic]'),
    ];
    expect(dynamic).toHaveLength(6);
    for (const element of dynamic) expect(element.style.overflowWrap).toBe('anywhere');
    const comment = dynamic.find((e) => e.dataset['dynamic'] === 'trainerComment')!;
    expect(comment.textContent).toBe(`“${word}”`); // whole
    expect(comment.style.whiteSpace).toBe('pre-line');
  });

  it('shows dynamic values as entered, each in its own direction, on a certificate of the other language (C28)', () => {
    render(
      <CertificateView
        settings={{ ...defaults(), language: 'en' }}
        images={images}
        data={arabicData()}
      />,
    );
    const certificate = screen.getByTestId('certificate');
    expect(certificate).toHaveAttribute('dir', 'ltr');
    expect(within(certificate).getByText('University')).toBeInTheDocument(); // fixed labels: certificate language
    const dynamic = [...certificate.querySelectorAll<HTMLElement>('[data-dynamic]')];
    expect(dynamic.map((e) => e.dataset['dynamic'])).toEqual([
      'traineeName',
      'field',
      'university',
      'trainer',
      'grade',
      'trainerComment',
    ]);
    for (const element of dynamic) expect(element.style.unicodeBidi).toBe('plaintext');
    expect(within(certificate).getByText('سارة أحمد (تجريبي)')).toBeInTheDocument(); // never translated
    expect(within(certificate).getByText('جامعة تجريبية')).toBeInTheDocument();
  });

  it('keeps the three preset designs in both orientations, and is not editable outside the editor', () => {
    expect(Object.keys(PRESET_STYLES)).toEqual(['classic', 'modern', 'elegant']);
    for (const preset of CERTIFICATE_OPTIONS.preset) {
      for (const orientation of CERTIFICATE_OPTIONS.orientation) {
        const base = PRESET_STYLES[preset](defaults());
        const settings = { ...base, layout: { ...base.layout, orientation } };
        const { unmount } = render(<CertificateView settings={settings} images={images} />);
        const certificate = screen.getByTestId('certificate');
        expect(certificate.style.width).toBe(orientation === 'landscape' ? '1123px' : '794px');
        expect(screen.queryAllByRole('textbox')).toHaveLength(0);
        expect(certificate.querySelector('[contenteditable]')).toBeNull();
        unmount();
      }
    }

    expect(PRESET_STYLES.elegant(defaults()).border.style).toBe('ornate');
    expect(PRESET_STYLES.modern(defaults()).background.style).toBe('tinted');
  });
});

describe('certificate PDF rendering (shared with the Worker, Phase 2D)', () => {
  const modules = Array.from({ length: 21 }, (_, y) =>
    Array.from({ length: 21 }, (_, x) => (x + y) % 3 === 0),
  );

  it('draws a verification QR in the QR place instead of the placeholder, black on white', () => {
    render(
      <CertificateView
        settings={{ ...defaults(), language: 'en' }}
        images={images}
        verification={{ modules }}
      />,
    );
    const certificate = screen.getByTestId('certificate');
    const qr = certificate.querySelector('svg[data-verification-qr]')!;
    expect(qr.getAttribute('viewBox')).toBe('0 0 29 29');
    // One path covering exactly the dark modules (runs of `h<length>` per row).
    const d = qr.querySelector('path')!.getAttribute('d')!;
    const covered = [...d.matchAll(/h(\d+)v1/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(covered).toBe(modules.flat().filter(Boolean).length);
    expect(qr.querySelectorAll('rect')).toHaveLength(1); // the white background
    expect(within(certificate).queryByText(/QR code placeholder/)).toBeNull();
  });

  it('renders the same component to static markup, with the fonts it uses listed once', () => {
    const settings = { ...defaults(), language: 'en' as const };
    const markup = renderCertificateMarkup({
      settings,
      images: { logo: null, signature: null },
      data: { ...sampleData('en'), grade: null },
      verification: null,
    });
    expect(markup).toContain('data-testid="certificate"');
    expect(markup).toContain('data-certificate-content=""');
    expect(markup).not.toContain('Overall grade');
    expect(markup).not.toContain('contenteditable');
    expect(certificateFonts(settings).map((f) => f.family)).toEqual([
      'Noto Serif',
      'Noto Naskh Arabic',
      'Inter',
      'Noto Sans Arabic',
    ]);
  });

  it('serializes the fit-to-page function so it works alone, as in the PDF page', () => {
    // Rebuilt from its source text only (no closure), exactly as the PDF page script uses it.
    const fit = new Function(`return ${FIT_TO_PAGE_SOURCE}`)() as (e: unknown) => void;
    const element = {
      style: { transform: '', transformOrigin: '' },
      clientHeight: 400,
      scrollHeight: 500,
    };
    fit(element);
    expect(element.style).toEqual({ transform: 'scale(0.8)', transformOrigin: 'top center' });
    const fits = {
      style: { transform: 'scale(0.5)', transformOrigin: '' },
      clientHeight: 500,
      scrollHeight: 500,
    };
    fit(fits);
    expect(fits.style.transform).toBe('');
  });
});

describe('certificate fonts', () => {
  const loaded = () =>
    [...document.head.querySelectorAll<HTMLLinkElement>('link[data-certificate-font]')].map(
      (l) => l.dataset['certificateFont'],
    );

  it('draws headings and text with the selected English and Arabic fonts, loading only those', () => {
    const settings = defaults();
    settings.typography.headingFont = { en: 'playfair-display', ar: 'reem-kufi' };
    settings.typography.bodyFont = { en: 'lora', ar: 'cairo' };
    render(<CertificateView settings={settings} images={images} />);

    const title = screen.getByRole('heading', { level: 2 });
    expect(title.style.fontFamily).toContain('Playfair Display');
    expect(title.style.fontFamily).toContain('Reem Kufi');
    expect(screen.getByTestId('certificate').style.fontFamily).toContain('Lora');
    expect(screen.getByTestId('certificate').style.fontFamily).toContain('Cairo');
    expect(loaded()).toEqual(
      expect.arrayContaining(['playfair-display', 'reem-kufi', 'lora', 'cairo']),
    );
    expect(loaded()).not.toContain('montserrat');
    expect(loaded()).not.toContain('inter'); // already loaded by the app
    const link = document.head.querySelector<HTMLLinkElement>(
      'link[data-certificate-font="reem-kufi"]',
    )!;
    expect(link.href).toBe(
      'https://fonts.googleapis.com/css2?family=Reem+Kufi:wght@400;700&display=swap',
    );
  });

  it('offers every font in the editor, with a sample in the selected font, and applies it to the preview', async () => {
    mockFetch(() => [200, seed()]);
    renderPage(<CertificateTemplatePage />);
    const user = userEvent.setup();
    await screen.findAllByTestId('font-sample-en');
    const selects = screen.getAllByRole('combobox');
    const englishHeading = selects.find((s) =>
      within(s).queryByRole('option', { name: /Playfair Display/ }),
    )!;
    const arabicHeading = selects.find((s) =>
      within(s).queryByRole('option', { name: /Reem Kufi/ }),
    )!;
    expect(within(englishHeading).getAllByRole('option')).toHaveLength(10);
    expect(within(arabicHeading).getAllByRole('option')).toHaveLength(8);

    await user.selectOptions(englishHeading, 'playfair-display');
    await user.selectOptions(arabicHeading, 'reem-kufi');

    expect(screen.getAllByTestId('font-sample-en')[0]!.style.fontFamily).toContain(
      'Playfair Display',
    );
    const title = within(screen.getByTestId('certificate')).getByRole('heading', { level: 2 });
    expect(title.style.fontFamily).toContain('Playfair Display');
    expect(title.style.fontFamily).toContain('Reem Kufi');
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
  });

  it('offers the English and the Arabic fonts for a certificate of either language (values may be in either script, C28)', async () => {
    for (const language of ['ar', 'en'] as const) {
      const template = seed();
      template.settings = { ...template.settings, language };
      mockFetch(() => [200, template]);
      const { unmount } = renderPage(<CertificateTemplatePage />);
      await waitFor(() => expect(screen.getAllByTestId('font-sample-en')).toHaveLength(2));
      expect(screen.getAllByTestId('font-sample-ar')).toHaveLength(2);
      unmount();
    }
  });
});

describe('validateSettings', () => {
  it('checks text lengths, required texts per language, positions and the uploaded logo', () => {
    const settings = defaults();
    expect(validateSettings(settings, { logo: false })).toEqual({});

    settings.text.title.en = 'x'.repeat(81); // too long in either language
    settings.text.intro.ar = '  '; // required in the certificate language
    settings.text.intro.en = '';
    settings.qrCode.position = settings.signature.position;
    settings.logo.source = 'uploaded';
    expect(validateSettings(settings, { logo: false })).toEqual({
      'text.title.en': 'admin.certificate.errors.tooLong',
      'text.intro.ar': 'admin.validation.required',
      'qrCode.position': 'admin.certificate.errors.samePosition',
      'logo.source': 'admin.certificate.errors.logoMissing',
    });

    expect(validateSettings({ ...settings, language: 'en' }, { logo: true })).not.toHaveProperty(
      'text.intro.ar',
    );
    expect(validateSettings({ ...settings, language: 'en' }, { logo: true })).toHaveProperty(
      'text.intro.en',
    );
  });

  it('reset to default restores only the default texts, in both languages', () => {
    const settings = PRESET_STYLES.elegant({ ...defaults(), language: 'en' });
    settings.colors.primary = '#225588';
    settings.text.title = { ar: 'عنوان', en: 'Title' };
    settings.text.footer = { ar: 'تذييل', en: 'Footer' };
    const reset = withDefaultTexts(settings, defaults());
    expect(reset.text).toEqual(defaults().text);
    expect({ ...reset, text: null }).toEqual({ ...settings, text: null });
  });
});

describe('CertificateTemplatePage', () => {
  /** Real names for the editable texts, so they can be found by their label ("Title (English)"). */
  const i18n = testI18n({
    admin: {
      certificate: {
        editor: { fieldLabel: '{{field}} ({{language}})' },
        text: {
          title: 'Title',
          intro: 'Opening line',
          completion: 'Completion line',
          signatureLabel: 'Signature caption',
          footer: 'Footer',
        },
        languages: { ar: 'Arabic', en: 'English' },
      },
    },
  });
  const page = () => renderPage(<CertificateTemplatePage />, { i18n });
  const certificate = () => screen.getByTestId('certificate');
  const editable = (name: string) => within(certificate()).getByRole('textbox', { name });
  const button = (name: string) => screen.getByRole('button', { name });
  const choose = (name: string) => userEvent.setup().click(screen.getByRole('radio', { name }));
  /** The language shown and edited in the preview (not saved). */
  const previewIn = (lang: 'ar' | 'en') =>
    userEvent
      .setup()
      .click(
        within(
          screen.getByRole('group', { name: 'admin.certificate.fields.previewLanguage' }),
        ).getByRole('radio', { name: `admin.certificate.options.language.${lang}` }),
      );
  /** The language of issued certificates (C27): an explicit, saved setting. */
  const issuedIn = (lang: 'ar' | 'en') =>
    within(screen.getByRole('group', { name: 'admin.certificate.fields.language' })).getByRole(
      'radio',
      { name: `admin.certificate.options.language.${lang}` },
    );
  const puts = (fetchMock: ReturnType<typeof mockFetch>) =>
    fetchMock.mock.calls.filter((c) => c[1]?.method === 'PUT');
  /** Replaces the text of an inline text by typing, as the Admin does. */
  async function retype(user: ReturnType<typeof userEvent.setup>, name: string, text: string) {
    const element = editable(name);
    await user.clear(element);
    await user.type(element, text);
    await user.keyboard('{Enter}');
  }

  const SECTION_TITLES = [
    'language',
    'design',
    'typography',
    'colors',
    'logo',
    'signature',
    'elements',
  ].map((key) => `admin.certificate.sections.${key}`);
  const summary = (title: string) => screen.getByText(title).closest('summary')!;
  const isOpen = (title: string) => summary(title).closest('details')!.open;

  /** A fetch whose responses are released by hand, to look at the page while the template is loading. */
  function slowFetch() {
    const pending: ((response: Response) => void)[] = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => pending.push(resolve)));
    vi.stubGlobal('fetch', fetchMock);
    return {
      fetchMock,
      respond: (body: unknown, status = 200) =>
        pending.shift()!(
          new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    };
  }

  /** The API: a saved template; PUT stores what it receives with a new version (or answers `putStatus`). */
  function api(initial: CertificateTemplate = { ...seed(), isDefault: false, version: '41' }) {
    const state = { template: initial, putStatus: 200 };
    const fetchMock = mockFetch((method, _url, body) => {
      if (method === 'GET') return [200, state.template];
      if (state.putStatus !== 200) return [state.putStatus, { status: state.putStatus }];
      state.template = {
        ...state.template,
        settings: (body as { settings: CertificateSettings }).settings,
        version: String(Number(state.template.version ?? 0) + 1),
      };
      return [200, state.template];
    });
    return { state, fetchMock };
  }

  it('shows the editor and the preview page at once, with nothing to edit or save until the saved template arrives', async () => {
    const api = slowFetch();
    const saved = seed();
    saved.settings.text.title.en = 'Saved title';
    saved.settings.language = 'en';
    page();
    const user = userEvent.setup();

    for (const title of SECTION_TITLES) {
      expect(summary(title)).toHaveAttribute('aria-disabled', 'true');
      await user.click(summary(title));
      expect(isOpen(title)).toBe(false);
    }
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
    expect(button('admin.certificate.save')).toBeDisabled();
    expect(button('admin.actions.cancel')).toBeDisabled();
    expect(button('admin.certificate.reset')).toBeDisabled();
    expect(screen.getByText('admin.certificate.loadingTemplate')).toBeInTheDocument();
    expect(screen.queryByTestId('certificate')).not.toBeInTheDocument(); // no design that was not saved

    api.respond(saved);
    expect(await screen.findByRole('textbox', { name: 'Title (English)' })).toHaveTextContent(
      'Saved title',
    );
    for (const title of SECTION_TITLES) expect(summary(title)).not.toHaveAttribute('aria-disabled');
    expect(screen.queryByText('admin.certificate.unsaved')).not.toBeInTheDocument();
    expect(api.fetchMock).toHaveBeenCalledTimes(1); // only the GET: nothing was saved
  });

  it('when the first load fails, shows the error and a retry instead of the editor', async () => {
    const api = slowFetch();
    page();
    expect(summary(SECTION_TITLES[0]!)).toHaveAttribute('aria-disabled', 'true');

    api.respond({ status: 500 }, 500);
    expect(await screen.findByText('admin.errors.loadFailed')).toBeInTheDocument();
    expect(screen.queryByText(SECTION_TITLES[0]!)).not.toBeInTheDocument();
    expect(button('admin.certificate.retry')).toBeInTheDocument();
    expect(button('admin.certificate.save')).toBeDisabled();
  });

  it('starts with every section closed; each opens and closes on its own, by mouse', async () => {
    mockFetch(() => [200, seed()]);
    page();
    const user = userEvent.setup();
    await screen.findByTestId('certificate');

    expect(SECTION_TITLES.map(isOpen)).toEqual(SECTION_TITLES.map(() => false));
    await user.click(summary('admin.certificate.sections.design'));
    await user.click(summary('admin.certificate.sections.colors'));
    expect(SECTION_TITLES.filter(isOpen)).toEqual([
      'admin.certificate.sections.design',
      'admin.certificate.sections.colors',
    ]);
    await user.click(summary('admin.certificate.sections.design'));
    expect(SECTION_TITLES.filter(isOpen)).toEqual(['admin.certificate.sections.colors']);
  });

  it('edits only the five static texts, in place on the certificate, and updates it immediately', async () => {
    api();
    page();
    const user = userEvent.setup();
    const title = await screen.findByRole('textbox', { name: 'Title (Arabic)' });

    // Static texts are editable in place; the trainee's data are not (C5).
    const texts = within(certificate()).getAllByRole('textbox');
    expect(texts.map((t) => t.dataset['staticText'])).toEqual([
      'title',
      'intro',
      'completion',
      'signatureLabel',
      'footer',
    ]);
    for (const element of certificate().querySelectorAll('[data-dynamic]')) {
      expect(element.closest('[contenteditable]')).toBeNull();
      expect(element.querySelector('[contenteditable]')).toBeNull();
    }
    expect(screen.queryByRole('textbox', { name: /trainee|name/i })).toBeNull();
    expect(screen.queryByText('admin.certificate.fields.showTrainerName')).toBeNull();

    await user.click(title);
    expect(screen.getByText('admin.certificate.editor.editing')).toBeInTheDocument();
    await user.clear(title);
    await user.type(title, 'شهادة تدريب');
    expect(title).toHaveTextContent('شهادة تدريب');
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
    expect(title.closest('h2')).toBe(within(certificate()).getByRole('heading', { level: 2 })); // same place

    // Enter ends the editing; Escape restores the text it had when the editing started.
    await user.keyboard('{Enter}');
    expect(title).not.toHaveFocus();
    await user.click(title);
    await user.type(title, ' مؤقت');
    expect(title).toHaveTextContent('شهادة تدريب مؤقت');
    await user.keyboard('{Escape}');
    expect(title).toHaveTextContent('شهادة تدريب');
    expect(title.textContent).toBe('شهادة تدريب');
  });

  it('shares the texts across the three designs and switches design and language at once, without a warning (C69, C74)', async () => {
    const { fetchMock } = api();
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await retype(user, 'Title (Arabic)', 'عنوان مشترك');

    for (const preset of ['modern', 'elegant', 'classic']) {
      await choose(`admin.certificate.options.preset.${preset}`);
      expect(editable('Title (Arabic)')).toHaveTextContent('عنوان مشترك');
    }
    await choose('admin.certificate.options.preset.modern');
    expect(
      screen.getByRole('radio', { name: 'admin.certificate.options.preset.modern' }),
    ).toBeChecked();
    // The preset's own look is applied (no band without the modern preset), the text is the same.
    expect(certificate().style.background).toContain('linear-gradient');
    await previewIn('en');
    await previewIn('ar');
    expect(editable('Title (Arabic)')).toHaveTextContent('عنوان مشترك');

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('admin.certificate.leaveMessage')).toBeNull();
    expect(puts(fetchMock)).toHaveLength(0); // switching never saves
  });

  it('keeps Arabic and English texts apart, with unsaved edits in both surviving the switch (C71)', async () => {
    api();
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await retype(user, 'Title (Arabic)', 'عنوان عربي');

    await previewIn('en');
    expect(certificate()).toHaveAttribute('dir', 'ltr');
    expect(editable('Title (English)')).toHaveTextContent('Certificate of Training Completion');
    await retype(user, 'Title (English)', 'English title');
    await retype(user, 'Footer (English)', 'Footer EN');

    await previewIn('ar');
    expect(editable('Title (Arabic)')).toHaveTextContent('عنوان عربي');
    expect(editable('Footer (Arabic)')).toHaveTextContent('');
    await previewIn('en');
    expect(editable('Title (English)')).toHaveTextContent('English title');
    expect(editable('Footer (English)')).toHaveTextContent('Footer EN');
  });

  it('the preview language never changes the language of issued certificates, which is chosen explicitly (C27)', async () => {
    const { fetchMock } = api();
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    expect(issuedIn('ar')).toBeChecked();
    expect(screen.getByTestId('issued-language')).toHaveTextContent(
      'admin.certificate.editor.issuedIn',
    );

    // Previewing English and editing its text: the certificate language stays Arabic.
    await previewIn('en');
    expect(certificate()).toHaveAttribute('dir', 'ltr');
    await retype(user, 'Title (English)', 'English title');
    expect(issuedIn('ar')).toBeChecked();
    await user.click(button('admin.certificate.save'));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
    let sent = JSON.parse(String(puts(fetchMock)[0]![1]!.body));
    expect(sent.settings.language).toBe('ar');
    expect(sent.settings.text.title.en).toBe('English title');
    await waitFor(() => expect(screen.queryByText('admin.certificate.unsaved')).toBeNull());
    expect(certificate()).toHaveAttribute('dir', 'ltr'); // the preview stays where the Admin left it

    // Changing the certificate language explicitly is a pending change; the preview language is unchanged.
    await user.click(summary('admin.certificate.sections.language'));
    await user.click(issuedIn('en'));
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
    await previewIn('ar');
    expect(issuedIn('en')).toBeChecked();
    await user.click(button('admin.certificate.save'));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(2));
    sent = JSON.parse(String(puts(fetchMock)[1]![1]!.body));
    expect(sent.settings.language).toBe('en');
    expect(sent.settings.text.title).toEqual({ ar: 'شهادة إتمام تدريب', en: 'English title' });
  });

  it('saves both languages, the design and the settings together in one request (C68, C75)', async () => {
    const { fetchMock, state } = api();
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await retype(user, 'Title (Arabic)', 'عنوان محفوظ');
    await choose('admin.certificate.options.preset.elegant');
    await previewIn('en');
    await retype(user, 'Title (English)', 'Saved title');
    await user.click(summary('admin.certificate.sections.design'));
    await choose('admin.certificate.options.orientation.portrait');
    await user.click(summary('admin.certificate.sections.language'));
    await user.click(issuedIn('en'));

    await user.click(button('admin.certificate.save'));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
    const [url, init] = puts(fetchMock)[0]!;
    expect(url).toBe('/api/admin/certificate-template');
    const sent = JSON.parse(String(init!.body));
    expect(sent.version).toBe('41');
    expect(sent.settings.text.title).toEqual({ ar: 'عنوان محفوظ', en: 'Saved title' });
    expect(sent.settings.layout.preset).toBe('elegant');
    expect(sent.settings.layout.orientation).toBe('portrait');
    expect(sent.settings.language).toBe('en'); // chosen explicitly
    expect(sent.settings.border.style).toBe('ornate');
    expect(sent).not.toHaveProperty('images'); // no image change staged
    await waitFor(() =>
      expect(screen.queryByText('admin.certificate.unsaved')).not.toBeInTheDocument(),
    );
    expect(state.template.version).toBe('42');
    expect(button('admin.certificate.save')).toBeDisabled();
  });

  it('keeps every pending change after a failed save, to retry (C68)', async () => {
    const { fetchMock, state } = api();
    state.putStatus = 500;
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await retype(user, 'Title (Arabic)', 'عنوان');
    await choose('admin.certificate.options.preset.modern');

    await user.click(button('admin.certificate.save'));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
    expect(await screen.findByText('errors.generic')).toBeInTheDocument();
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
    expect(editable('Title (Arabic)')).toHaveTextContent('عنوان');
    expect(
      screen.getByRole('radio', { name: 'admin.certificate.options.preset.modern' }),
    ).toBeChecked();

    state.putStatus = 200;
    await user.click(button('admin.certificate.save'));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(2));
    expect(JSON.parse(String(puts(fetchMock)[1]![1]!.body)).settings.text.title.ar).toBe('عنوان');
    await waitFor(() => expect(screen.queryByText('admin.certificate.unsaved')).toBeNull());
  });

  it('cancel asks first, then restores the last saved template in both languages (C73)', async () => {
    const saved = { ...seed(), isDefault: false, version: '7' };
    saved.settings.text.title = { ar: 'عنوان محفوظ', en: 'Saved title' };
    const { fetchMock } = api(saved);
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    expect(button('admin.actions.cancel')).toBeDisabled(); // nothing to discard

    await retype(user, 'Title (Arabic)', 'تعديل');
    await choose('admin.certificate.options.preset.elegant');
    await previewIn('en');
    await retype(user, 'Title (English)', 'Edited');
    await user.click(issuedIn('en'));

    await user.click(button('admin.actions.cancel'));
    expect(screen.getByText('admin.certificate.cancelConfirm')).toBeInTheDocument();
    await user.click(button('admin.certificate.keepEditing'));
    expect(editable('Title (English)')).toHaveTextContent('Edited');

    await user.click(button('admin.actions.cancel'));
    await user.click(button('admin.certificate.cancelAction'));
    expect(screen.queryByText('admin.certificate.unsaved')).toBeNull();
    expect(editable('Title (English)')).toHaveTextContent('Saved title'); // still previewing English
    expect(issuedIn('ar')).toBeChecked(); // the saved certificate language
    expect(
      screen.getByRole('radio', { name: 'admin.certificate.options.preset.classic' }),
    ).toBeChecked();
    await previewIn('ar');
    expect(editable('Title (Arabic)')).toHaveTextContent('عنوان محفوظ');
    expect(puts(fetchMock)).toHaveLength(0);
  });

  it('reset restores the default texts in both languages only, as an unsaved change that cancel undoes (C66–C72)', async () => {
    const custom = { ...seed(), isDefault: false, version: '3' };
    custom.settings = PRESET_STYLES.modern(custom.settings);
    custom.settings.colors.primary = '#225588';
    custom.settings.layout.orientation = 'portrait';
    custom.settings.text.title = { ar: 'عنوان مخصص', en: 'Custom title' };
    custom.settings.text.footer = { ar: 'تذييل', en: 'Custom footer' };
    const { fetchMock } = api(custom);
    page();
    const user = userEvent.setup();
    expect(await screen.findByRole('textbox', { name: 'Title (Arabic)' })).toHaveTextContent(
      'عنوان مخصص',
    );

    await user.click(button('admin.certificate.reset'));
    expect(screen.getByText('admin.certificate.resetConfirm')).toBeInTheDocument();
    await user.click(button('admin.certificate.resetAction'));

    expect(editable('Title (Arabic)')).toHaveTextContent('شهادة إتمام تدريب');
    expect(editable('Footer (Arabic)')).toHaveTextContent('');
    await previewIn('en');
    expect(editable('Title (English)')).toHaveTextContent('Certificate of Training Completion');
    // The design is kept: preset, colour, orientation.
    expect(
      screen.getByRole('radio', { name: 'admin.certificate.options.preset.modern' }),
    ).toBeChecked();
    expect(certificate().style.width).toBe('794px');
    expect(within(certificate()).getByRole('heading', { level: 2 }).style.color).toBe(
      'rgb(34, 85, 136)',
    );
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
    expect(puts(fetchMock)).toHaveLength(0); // not saved

    await user.click(button('admin.actions.cancel'));
    await user.click(button('admin.certificate.cancelAction'));
    await previewIn('ar'); // the preview language is not part of the template: Cancel keeps it
    expect(editable('Title (Arabic)')).toHaveTextContent('عنوان مخصص');
    await previewIn('en');
    expect(editable('Footer (English)')).toHaveTextContent('Custom footer');
  });

  it('does not save invalid texts: lists them, and takes the Admin to each one, in its language', async () => {
    const { fetchMock } = api();
    page();
    const user = userEvent.setup();
    const title = await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await user.clear(title);
    await user.keyboard('{Enter}');
    await previewIn('en');
    await retype(user, 'Signature caption (English)', 'x'.repeat(81));
    expect(editable('Signature caption (English)')).toHaveAttribute('aria-invalid', 'true'); // while typing
    await previewIn('ar');

    await user.click(button('admin.certificate.save'));
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveFocus()); // the summary takes the focus first (requestAnimationFrame)
    expect(within(alert).getByText('admin.certificate.errors.summary')).toBeInTheDocument();
    expect(editable('Title (Arabic)')).toHaveAttribute('aria-invalid', 'true');
    expect(puts(fetchMock)).toHaveLength(0);

    await user.click(within(alert).getByRole('button', { name: /Signature caption \(English\)/ }));
    await waitFor(() => expect(editable('Signature caption (English)')).toHaveFocus());
    expect(certificate()).toHaveAttribute('dir', 'ltr');
  });

  it('explains a conflicting change and reloads on request', async () => {
    let gets = 0;
    mockFetch((method) => {
      if (method === 'GET') {
        gets++;
        return [200, { ...seed(), version: String(gets) }];
      }

      return [409, { status: 409, code: 'conflict.concurrent_update' }];
    });
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await user.type(editable('Title (Arabic)'), '!');
    await user.click(button('admin.certificate.save'));

    expect(await screen.findByRole('alert')).toHaveTextContent('admin.certificate.errors.conflict');
    await user.click(button('admin.certificate.reload'));
    await waitFor(() => expect(gets).toBe(2));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  const png = (name = 'logo.png') =>
    new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], name, {
      type: 'image/png',
    });
  const pngBase64 = 'iVBORw0KGgo=';

  it('stages image uploads and removals until Save changes, and refuses files that are too large or of another type', async () => {
    const saved = { ...seed(), isDefault: false, version: '5' };
    const { fetchMock } = api(saved);
    page();
    const user = userEvent.setup({ applyAccept: false });
    const input = await screen.findByLabelText('admin.certificate.upload.logo');

    await user.upload(input, new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }));
    await user.upload(
      input,
      new File([new Uint8Array(512 * 1024 + 1)], 'big.png', { type: 'image/png' }),
    );
    expect(screen.queryByText('admin.certificate.unsaved')).toBeNull();

    await user.upload(input, png());
    await waitFor(() =>
      expect(
        screen.getByRole('radio', { name: 'admin.certificate.options.logoSource.uploaded' }),
      ).toBeChecked(),
    );
    const logo = within(certificate()).getAllByRole('presentation')[0] as HTMLImageElement;
    expect(logo.src).toMatch(/^data:image\/png;base64,/); // the staged image, shown before saving
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
    expect(puts(fetchMock)).toHaveLength(0); // nothing sent yet: no upload, no removal

    await user.click(button('admin.certificate.save'));
    await waitFor(() => expect(puts(fetchMock)).toHaveLength(1));
    const [url, init] = puts(fetchMock)[0]!;
    expect(url).toBe('/api/admin/certificate-template');
    const sent = JSON.parse(String(init!.body));
    expect(sent.images).toEqual({ logo: { contentType: 'image/png', data: pngBase64 } }); // C8: never a signature
    expect(sent.settings.logo.source).toBe('uploaded');
    expect(fetchMock.mock.calls.some((c) => /\/(logo|signature)$/.test(String(c[0])))).toBe(false);
  });

  it('C8: the signature section sets only size and place; no switch to hide it, no image to upload; a neutral placeholder', async () => {
    api({ ...seed(), isDefault: false, version: '5' });
    page();
    const user = userEvent.setup();
    await screen.findByLabelText('admin.certificate.upload.logo');
    await user.click(summary('admin.certificate.sections.signature'));
    const section = screen.getByText('admin.certificate.sections.signature').closest('details')!;
    expect(within(section).queryByRole('switch')).toBeNull();
    expect(
      within(section).queryByRole('button', { name: 'admin.certificate.removeImage' }),
    ).toBeNull();
    expect(within(section).queryByLabelText(/admin\.certificate\.upload/)).toBeNull();
    expect(within(section).getByText('admin.certificate.hints.signature')).toBeInTheDocument();
    expect(within(section).getAllByRole('radio').length).toBeGreaterThanOrEqual(6); // size and place
    // The preview always shows the signature place, as a placeholder (never an image).
    const placeholder = certificate().querySelector('[data-signature-placeholder]');
    expect(placeholder?.textContent).toMatch(/توقيع الموارد البشرية|HR Signature/);
  });

  it('cancel and a failed save never change the saved images', async () => {
    const saved = {
      ...seed(),
      isDefault: false,
      version: '5',
      logo: { contentType: 'image/jpeg' },
    };
    saved.settings = { ...saved.settings, logo: { ...saved.settings.logo, source: 'uploaded' } };
    const { fetchMock, state } = api(saved);
    state.putStatus = 500;
    page();
    const user = userEvent.setup({ applyAccept: false });
    await user.upload(
      await screen.findByLabelText('admin.certificate.upload.logo'),
      png('new.png'),
    );
    await waitFor(() => expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument());

    // A failed save keeps the staged image for a retry; the saved logo is untouched.
    await user.click(button('admin.certificate.save'));
    expect(await screen.findByText('errors.generic')).toBeInTheDocument();
    expect(state.template.logo).toEqual({ contentType: 'image/jpeg' });
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
    const logo = () => within(certificate()).getAllByRole('presentation')[0] as HTMLImageElement;
    expect(logo().src).toMatch(/^data:image\/png/);

    // Cancel discards the staged image: the saved logo is shown again, and nothing else was sent.
    await user.click(button('admin.actions.cancel'));
    await user.click(button('admin.certificate.cancelAction'));
    expect(screen.queryByText('admin.certificate.unsaved')).toBeNull();
    expect(logo().src).toContain('/api/admin/certificate-template/logo?v=5');
    expect(
      screen.getByRole('radio', { name: 'admin.certificate.options.logoSource.uploaded' }),
    ).toBeChecked();

    // A staged removal is discarded by Cancel too.
    await user.click(summary('admin.certificate.sections.logo'));
    const logoSection = screen.getByText('admin.certificate.sections.logo').closest('details')!;
    await user.click(
      within(logoSection).getByRole('button', { name: 'admin.certificate.removeImage' }),
    );
    expect(
      screen.getByRole('radio', { name: 'admin.certificate.options.logoSource.default' }),
    ).toBeChecked();
    await user.click(button('admin.actions.cancel'));
    await user.click(button('admin.certificate.cancelAction'));
    expect(logo().src).toContain('/api/admin/certificate-template/logo?v=5');
    expect(puts(fetchMock)).toHaveLength(1); // only the failed save
    expect(state.template.logo).toEqual({ contentType: 'image/jpeg' });
  });

  it('a conflicting save explains that reloading discards the unsaved changes, and keeps them until then', async () => {
    const { state } = api();
    state.putStatus = 409;
    page();
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await retype(user, 'Title (Arabic)', 'تعديل');
    await user.click(button('admin.certificate.save'));
    expect(await screen.findByRole('alert')).toHaveTextContent('admin.certificate.errors.conflict');
    expect(editable('Title (Arabic)')).toHaveTextContent('تعديل');
    expect(screen.getByText('admin.certificate.unsaved')).toBeInTheDocument();
  });

  it('asks before leaving the page with unsaved changes, and not without them', async () => {
    mockFetch(() => [200, seed()]);
    const { router } = renderRoutes(
      [
        { path: '/admin/certificate', element: <CertificateTemplatePage /> },
        { path: '/admin/fields', element: <p>fields page</p> },
      ],
      { url: '/admin/certificate', i18n },
    );
    const user = userEvent.setup();
    await screen.findByRole('textbox', { name: 'Title (Arabic)' });
    await choose('admin.certificate.options.preset.elegant');
    await choose('admin.certificate.options.preset.classic'); // back to the saved design: nothing pending
    await router.navigate('/admin/fields');
    expect(await screen.findByText('fields page')).toBeInTheDocument();
    expect(screen.queryByText('admin.certificate.leaveMessage')).toBeNull();

    await router.navigate('/admin/certificate');
    await user.type(await screen.findByRole('textbox', { name: 'Title (Arabic)' }), '!');
    await router.navigate('/admin/fields');
    expect(await screen.findByText('admin.certificate.leaveMessage')).toBeInTheDocument();
    await user.click(
      await screen.findByRole('button', {
        name: 'admin.certificate.stay',
      }),
    );
    expect(router.state.location.pathname).toBe('/admin/certificate');

    await router.navigate('/admin/fields');
    await user.click(await screen.findByRole('button', { name: 'admin.certificate.leave' }));
    expect(await screen.findByText('fields page')).toBeInTheDocument();
  });
});
