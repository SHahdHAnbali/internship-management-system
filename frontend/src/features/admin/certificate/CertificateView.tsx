import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { fitToPage } from './fit';
import { fontStack, loadFonts } from './fonts';
import {
  CERTIFICATE_PAGE as PAGE,
  sampleData,
  type CertificateData,
  type CertificateSettings,
  type CertificateTextKey,
  type CertificateVerification,
  type LocalizedText,
  type Option,
} from './model';

/**
 * Renders a certificate from the template settings at A4 size (96 dpi), scaled to the available width. Colours, fonts
 * and sizes come from the Admin's settings, so they are applied as inline styles. The certificate has one language,
 * Arabic or English (AD-75 C25): its fixed wording and labels use it, while the trainee's data are shown exactly as
 * entered, in their own direction (C28: `unicode-bidi: plaintext`). The data shown are the clearly labelled sample
 * values unless `data` is given: real certificates are issued in a later module. If a combination of settings makes
 * the content taller than the page, it is scaled down to fit, so every valid template prints on one page.
 */

const TITLE_SIZE = { small: 30, medium: 38, large: 46 };
const NAME_SIZE = { small: 30, medium: 36, large: 44 };
const BODY_SIZE = { small: 14, medium: 16, large: 18 };
const LOGO_HEIGHT = { small: 44, medium: 60, large: 80 };
const SIGNATURE_HEIGHT = { small: 36, medium: 48, large: 64 };
const QR_SIZE = { small: 64, medium: 80, large: 100 };
const PADDING = { compact: 48, comfortable: 60, spacious: 76 };
const GAP = { compact: 7, comfortable: 11, spacious: 16 };
const BORDER = { thin: 2, medium: 4, thick: 7 };

/** Labels of the PDF §5 data, in the certificate's language (not the app's). */
const LABELS: Record<string, LocalizedText> = {
  university: { ar: 'الجامعة', en: 'University' },
  period: { ar: 'فترة التدريب', en: 'Training period' },
  hours: { ar: 'إجمالي ساعات التدريب', en: 'Total training hours' },
  trainer: { ar: 'المدرّب', en: 'Trainer' },
  grade: { ar: 'التقدير العام', en: 'Overall grade' },
  comment: { ar: 'ملاحظة المدرّب', en: "Trainer's comment" },
  hoursUnit: { ar: 'ساعة', en: 'hours' },
  qrPlaceholder: {
    ar: 'مكان رمز QR (ليس رمز تحقق)',
    en: 'QR code placeholder (not a verification code)',
  },
  // C8: the template preview has no signature; each certificate prints its responsible HR's own.
  signaturePlaceholder: { ar: 'توقيع الموارد البشرية', en: 'HR Signature' },
};

/**
 * A trainee's value: shown as entered, its direction taken from its own text (C28), and wrapped even inside a very long
 * unbroken word, so nothing ever runs past the page (it is never cut or shortened).
 */
const DYNAMIC: CSSProperties = { unicodeBidi: 'plaintext', overflowWrap: 'anywhere' };

export interface CertificateImages {
  /** Company logo URL (the default ProGineer logo, an uploaded one), or null for none. */
  logo: string | null;
  /**
   * C8: the certificate's HR signature image (data URI), always shown. Null only in the template preview, which shows a
   * neutral "HR Signature" placeholder (an issued certificate never renders without its signature).
   */
  signature: string | null;
}

/**
 * Inline editing of the static texts on the certificate (AD-75 C5). Only the five static texts of the template are
 * editable, in the certificate's current language; the trainee's data never are, and no element moves.
 */
export interface CertificateEditing {
  /** Accessible name of an editable text, e.g. "Title (English)". */
  label: (key: CertificateTextKey) => string;
  /** Shown in an empty optional text (the footer), so it can still be clicked. */
  placeholder: (key: CertificateTextKey) => string;
  invalid: (key: CertificateTextKey) => boolean;
  /** Id of the element describing the text being edited (its character count and any error). */
  describedBy?: string;
  onChange: (key: CertificateTextKey, value: string) => void;
  /** The text being edited, or null when the editing ends. */
  onActive?: (key: CertificateTextKey | null) => void;
}

/**
 * The certificate scaled to the available width. `settings` null: the saved template has not loaded yet, so a blank
 * page of the usual size stands in with `placeholder` as its text, rather than a design the Admin did not save. With
 * `editing`, the page is an editable group (not an image) whose static texts can be edited in place.
 */
export function CertificatePreview({
  settings,
  images,
  label,
  placeholder,
  editing,
}: {
  settings: CertificateSettings | null;
  images: CertificateImages;
  label: string;
  placeholder?: string;
  editing?: CertificateEditing;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const page = PAGE[settings?.layout.orientation ?? 'landscape'];

  // Measured before the first paint (so the page never shows at a provisional size), then kept up to date.
  useLayoutEffect(() => {
    const element = host.current;
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const scale = width > 0 ? Math.min(width / page.width, 1) : 0.3;
  const size = { width: page.width * scale, height: page.height * scale };
  const role = settings
    ? { role: editing ? 'group' : 'img', 'aria-label': label }
    : { 'aria-busy': true };
  // One host element in both states, so its size is tracked across the switch.
  return (
    <div ref={host} className="w-full" {...role}>
      {settings ? (
        <div className="mx-auto overflow-hidden shadow-raised" style={size}>
          <div style={{ zoom: scale }}>
            <CertificateView settings={settings} images={images} editing={editing} />
          </div>
        </div>
      ) : (
        <div
          className="mx-auto flex items-center justify-center bg-surface p-4 text-center text-small text-muted shadow-raised"
          style={size}
        >
          {placeholder}
        </div>
      )}
    </div>
  );
}

export function CertificateView({
  settings: s,
  images,
  data: given,
  editing,
  verification,
}: {
  settings: CertificateSettings;
  images: CertificateImages;
  /** The trainee's data; the sample data in the certificate's language when omitted. */
  data?: CertificateData;
  editing?: CertificateEditing;
  /** An issued certificate's verification QR code; the visual placeholder when omitted (the template preview). */
  verification?: CertificateVerification | null;
}) {
  const page = PAGE[s.layout.orientation];
  // Arabic unless English (a template still marked bilingual by an older API is drawn in Arabic, as the API reads it).
  const language = s.language === 'en' ? 'en' : 'ar';
  const data = given ?? sampleData(language);
  const centered = s.layout.alignment === 'center';
  const gap = GAP[s.layout.spacing];
  const body = BODY_SIZE[s.typography.bodySize];
  const pad = PADDING[s.layout.spacing] + (s.layout.preset === 'modern' ? 18 : 0);

  /** A static text of the template, in the certificate's language; editable in place in the editor. */
  const staticText = (key: CertificateTextKey): ReactNode =>
    editing ? (
      <InlineText
        key={`${key}-${language}`}
        textKey={key}
        value={s.text[key][language]}
        editing={editing}
      />
    ) : (
      s.text[key][language]
    );
  const label = (key: string) => LABELS[key]![language];

  const { headingFont, bodyFont } = s.typography;
  useEffect(() => {
    // Only the four selected families are downloaded (once each).
    loadFonts([headingFont.en, headingFont.ar, bodyFont.en, bodyFont.ar]);
  }, [headingFont.en, headingFont.ar, bodyFont.en, bodyFont.ar]);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const fit = () => fitToPage(content.current);
    fit();
    document.fonts?.addEventListener('loadingdone', fit);
    return () => document.fonts?.removeEventListener('loadingdone', fit);
  });

  // The mentor's name is always shown (C7); the grade is left out when the evaluation has none (C3).
  const details: { key: string; value: string; dynamic: boolean }[] = [
    { key: 'university', value: data.university, dynamic: true },
    { key: 'period', value: formatPeriod(language, data), dynamic: false },
    { key: 'hours', value: `${data.totalHours} ${label('hoursUnit')}`, dynamic: false },
    { key: 'trainer', value: data.trainerName, dynamic: true },
    ...(data.grade === null ? [] : [{ key: 'grade', value: data.grade, dynamic: true }]),
  ];

  const root: CSSProperties = {
    width: page.width,
    height: page.height,
    position: 'relative',
    boxSizing: 'border-box',
    padding: pad,
    overflow: 'hidden',
    background: background(s),
    color: s.colors.text,
    fontFamily: fontStack(s.typography.bodyFont),
    fontSize: body,
    lineHeight: 1.45,
    display: 'flex',
    flexDirection: 'column',
  };
  const column: CSSProperties = {
    flex: 1,
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    gap,
    textAlign: centered ? 'center' : 'start',
    alignItems: centered ? 'center' : 'stretch',
  };
  const detailColumns =
    s.layout.detailsLayout === 'grid'
      ? Math.min(details.length, s.layout.orientation === 'landscape' ? 5 : 3)
      : 1;
  const footer = s.text.footer[language];

  return (
    <div
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      style={root}
      data-testid="certificate"
    >
      <Frame settings={s} />
      <div ref={content} style={column} data-certificate-content="">
        {images.logo && (
          <div
            style={{
              display: 'flex',
              width: '100%',
              justifyContent: flexPosition(s.logo.position),
            }}
          >
            <img
              src={images.logo}
              alt=""
              style={{ height: LOGO_HEIGHT[s.logo.size], width: 'auto', maxWidth: 320 }}
            />
          </div>
        )}

        <h2
          style={{
            margin: 0,
            fontFamily: fontStack(s.typography.headingFont),
            fontSize: TITLE_SIZE[s.typography.titleSize],
            fontWeight: 700,
            lineHeight: 1.2,
            color: s.colors.primary,
          }}
        >
          {staticText('title')}
        </h2>
        <div
          style={{
            width: 120,
            height: 3,
            background: s.colors.secondary,
            alignSelf: centered ? 'center' : 'flex-start',
          }}
        />

        <p style={{ margin: 0 }}>{staticText('intro')}</p>
        <p
          data-dynamic="traineeName"
          style={{
            ...DYNAMIC,
            margin: 0,
            fontFamily: fontStack(s.typography.headingFont),
            fontSize: NAME_SIZE[s.typography.nameSize],
            fontWeight: 700,
            lineHeight: 1.2,
            color: s.colors.heading,
          }}
        >
          {data.traineeName}
        </p>
        <p style={{ margin: 0 }}>
          {staticText('completion')}
          <strong
            data-dynamic="field"
            style={{ ...DYNAMIC, display: 'block', color: s.colors.primary, fontSize: '1.15em' }}
          >
            {data.field}
          </strong>
        </p>

        <dl
          style={{
            margin: 0,
            width: '100%',
            display: 'grid',
            gap: s.layout.detailsLayout === 'grid' ? `${gap}px ${gap * 2}px` : gap / 2,
            gridTemplateColumns:
              s.layout.detailsLayout === 'grid'
                ? `repeat(${detailColumns}, minmax(0, 1fr))`
                : '1fr',
          }}
        >
          {details.map((item) => (
            <div
              key={item.key}
              style={
                s.layout.detailsLayout === 'grid'
                  ? {}
                  : { display: 'flex', gap: 8, justifyContent: centered ? 'center' : 'flex-start' }
              }
            >
              <dt style={{ color: s.colors.secondary, fontSize: '0.8em', fontWeight: 600 }}>
                {label(item.key)}
                {s.layout.detailsLayout === 'list' ? ':' : ''}
              </dt>
              <dd
                data-dynamic={item.dynamic ? item.key : undefined}
                style={{
                  ...(item.dynamic ? DYNAMIC : {}),
                  margin: 0,
                  color: s.colors.heading,
                  fontWeight: 600,
                }}
              >
                {item.value}
              </dd>
            </div>
          ))}
        </dl>

        <div style={{ width: '100%' }}>
          <div style={{ color: s.colors.secondary, fontSize: '0.8em', fontWeight: 600 }}>
            {label('comment')}
          </div>
          {/* Shown in full, with its line breaks and paragraphs (C39), never truncated (C26). */}
          <p
            data-dynamic="trainerComment"
            style={{ ...DYNAMIC, margin: 0, fontStyle: 'italic', whiteSpace: 'pre-line' }}
          >
            “{data.trainerComment}”
          </p>
        </div>

        <div style={{ flex: 1 }} />

        <div
          style={{
            width: '100%',
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            alignItems: 'end',
          }}
        >
          {(['start', 'center', 'end'] as const).map((column) => (
            <div key={column} style={{ display: 'flex', justifyContent: 'center' }}>
              {s.signature.position === column && (
                <Signature
                  settings={s}
                  image={images.signature}
                  placeholder={label('signaturePlaceholder')}
                  label={staticText('signatureLabel')}
                />
              )}
              {s.qrCode.position === column &&
                (verification ? (
                  <VerificationQr size={QR_SIZE[s.qrCode.size]} modules={verification.modules} />
                ) : (
                  <QrPlaceholder
                    size={QR_SIZE[s.qrCode.size]}
                    color={s.colors.heading}
                    caption={label('qrPlaceholder')}
                  />
                ))}
            </div>
          ))}
        </div>

        {(footer || editing) && (
          <p style={{ margin: 0, fontSize: '0.75em', width: '100%', textAlign: 'center' }}>
            {staticText('footer')}
          </p>
        )}
      </div>
    </div>
  );
}

/** Line breaks and other control characters are not allowed in static texts (the API refuses them). */
const isControl = (code: number) =>
  code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
const cleanText = (text: string) =>
  Array.from(text, (char) => (isControl(char.codePointAt(0)!) ? ' ' : char)).join('');

/**
 * One static text edited in place on the certificate: plain text only, in the text's own position and style. While it
 * has focus React leaves its content alone (the snapshot taken on focus is rendered), so the caret never jumps; every
 * keystroke is reported at once, so the preview and the fit to the page update immediately. Enter ends the editing,
 * Escape restores the text it had when the editing started.
 */
function InlineText({
  textKey,
  value,
  editing,
}: {
  textKey: CertificateTextKey;
  value: string;
  editing: CertificateEditing;
}) {
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const invalid = editing.invalid(textKey);
  const finish = (element: HTMLElement) => {
    element.textContent = cleanText(element.textContent ?? '');
    setSnapshot(null);
    editing.onActive?.(null);
  };
  const keyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    const element = event.currentTarget;
    if (event.key === 'Enter') {
      event.preventDefault();
      element.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      const original = snapshot ?? value;
      element.textContent = original;
      editing.onChange(textKey, original);
      element.blur();
    } else if ((event.ctrlKey || event.metaKey) && /^[biu]$/i.test(event.key)) {
      event.preventDefault(); // no bold, italic or underline: the style comes from the template
    }
  };
  const paste = (event: ClipboardEvent<HTMLSpanElement>) => {
    event.preventDefault();
    const text = cleanText(event.clipboardData.getData('text/plain'));
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(text));
    range.collapse(false);
    editing.onChange(textKey, cleanText(event.currentTarget.textContent ?? ''));
  };

  return (
    <span
      role="textbox"
      aria-label={editing.label(textKey)}
      aria-invalid={invalid || undefined}
      aria-describedby={snapshot !== null ? editing.describedBy : undefined}
      contentEditable
      suppressContentEditableWarning
      tabIndex={0}
      data-static-text={textKey}
      data-placeholder={editing.placeholder(textKey)}
      className={`inline-block min-w-[2em] max-w-full cursor-text rounded-[2px] outline-1 outline-offset-4 outline-dashed hover:bg-primary-soft/60 focus:bg-white/70 focus:outline-2 focus:outline-solid empty:before:opacity-50 empty:before:content-[attr(data-placeholder)] ${
        invalid ? 'outline-primary' : 'outline-brand/70 focus:outline-brand'
      }`}
      onFocus={() => {
        setSnapshot(value);
        editing.onActive?.(textKey);
      }}
      onBlur={(event) => finish(event.currentTarget)}
      onInput={(event) =>
        editing.onChange(textKey, cleanText(event.currentTarget.textContent ?? ''))
      }
      onKeyDown={keyDown}
      onPaste={paste}
      onDrop={(event) => event.preventDefault()}
    >
      {snapshot ?? value}
    </span>
  );
}

function Frame({ settings: s }: { settings: CertificateSettings }) {
  const width = BORDER[s.border.width];
  const band =
    s.layout.preset === 'modern' ? (
      <div
        aria-hidden="true"
        style={{
          position: 'absolute',
          insetBlock: 0,
          insetInlineStart: 0,
          width: 22,
          background: s.colors.primary,
          borderInlineEnd: `6px solid ${s.colors.secondary}`,
        }}
      />
    ) : null;
  if (s.border.style === 'none') return band;

  const frame: CSSProperties = {
    position: 'absolute',
    inset: 22,
    pointerEvents: 'none',
    border:
      s.border.style === 'line'
        ? `${width}px solid ${s.colors.primary}`
        : `${width + 3}px double ${s.colors.primary}`,
  };
  return (
    <>
      {band}
      <div aria-hidden="true" style={frame} />
      {s.border.style !== 'line' && (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 34 + width,
            border: `1px solid ${s.colors.secondary}`,
            pointerEvents: 'none',
          }}
        />
      )}
      {s.border.style === 'ornate' &&
        (['Start-Start', 'Start-End', 'End-Start', 'End-End'] as const).map((corner) => {
          const [block, inline] = corner.split('-') as ['Start' | 'End', 'Start' | 'End'];
          return (
            <div
              key={corner}
              aria-hidden="true"
              style={{
                position: 'absolute',
                [`insetBlock${block}`]: 14,
                [`insetInline${inline}`]: 14,
                width: 26,
                height: 26,
                transform: 'rotate(45deg)',
                background: s.colors.secondary,
                border: `3px solid ${s.colors.background}`,
              }}
            />
          );
        })}
    </>
  );
}

function Signature({
  settings: s,
  image,
  placeholder,
  label,
}: {
  settings: CertificateSettings;
  image: string | null;
  placeholder: string;
  label: ReactNode;
}) {
  const height = SIGNATURE_HEIGHT[s.signature.size];
  return (
    <div style={{ textAlign: 'center', minWidth: 200 }}>
      <div style={{ height, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
        {image ? (
          // data-certificate-signature: the PDF page waits for this image to render (Phase 5.1.1, M1; ready.ts).
          <img
            src={image}
            alt=""
            style={{ maxHeight: height, maxWidth: 240 }}
            data-certificate-signature=""
          />
        ) : (
          <span
            data-signature-placeholder=""
            style={{
              border: `1px dashed ${s.colors.text}`,
              borderRadius: 4,
              padding: '4px 12px',
              fontSize: '0.8em',
              opacity: 0.7,
            }}
          >
            {placeholder}
          </span>
        )}
      </div>
      <div
        style={{
          borderTop: `1px solid ${s.colors.heading}`,
          marginTop: 6,
          paddingTop: 6,
          fontSize: '0.85em',
          fontWeight: 600,
        }}
      >
        {label}
      </div>
    </div>
  );
}

/**
 * A verification QR code from its module matrix (dark = true), black on white with the standard 4-module quiet zone, at
 * the placeholder's size and place. Drawn from booleans only: no markup from outside is inserted.
 */
function VerificationQr({
  size,
  modules,
}: {
  size: number;
  modules: CertificateVerification['modules'];
}) {
  const total = modules.length + 8;
  // One path for every dark module, a run of adjacent dark modules per row as one rectangle: one element, not hundreds
  // (the PDF is rendered on the server, where each element costs CPU time).
  let path = '';
  modules.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      const start = x;
      while (row[x + 1]) x++;
      path += `M${start + 4} ${y + 4}h${x - start + 1}v1h-${x - start + 1}z`;
    }
  });
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-verification-qr=""
    >
      <rect width={total} height={total} fill="#ffffff" />
      <path d={path} fill="#000000" />
    </svg>
  );
}

/** A visual stand-in for the future verification QR code: deliberately not scannable. */
function QrPlaceholder({
  size,
  color,
  caption,
}: {
  size: number;
  color: string;
  caption: ReactNode;
}) {
  const cells = 9;
  const cell = size / cells;
  const finder = (x: number, y: number) => (
    <g key={`${x}-${y}`}>
      <rect x={x * cell} y={y * cell} width={cell * 3} height={cell * 3} fill={color} />
      <rect
        x={(x + 0.5) * cell}
        y={(y + 0.5) * cell}
        width={cell * 2}
        height={cell * 2}
        fill="#ffffff"
      />
      <rect x={(x + 1) * cell} y={(y + 1) * cell} width={cell} height={cell} fill={color} />
    </g>
  );
  return (
    <div style={{ textAlign: 'center', width: Math.max(size, 150) }}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        aria-hidden="true"
        style={{ opacity: 0.55 }}
      >
        <rect width={size} height={size} fill="#ffffff" stroke={color} strokeDasharray="4 3" />
        {finder(0, 0)}
        {finder(6, 0)}
        {finder(0, 6)}
        <text
          x={size / 2}
          y={size / 2 + 6}
          textAnchor="middle"
          fontSize={size / 6}
          fontWeight={700}
          fill={color}
        >
          QR
        </text>
      </svg>
      <div style={{ fontSize: 11, lineHeight: 1.3, marginTop: 4 }}>{caption}</div>
    </div>
  );
}

function background(s: CertificateSettings): string {
  switch (s.background.style) {
    case 'plain':
      return s.colors.background;
    case 'tinted':
      return `linear-gradient(135deg, color-mix(in srgb, ${s.colors.primary} 9%, ${s.colors.background}) 0%, ${s.colors.background} 55%)`;
    case 'pattern':
      return `radial-gradient(color-mix(in srgb, ${s.colors.secondary} 22%, transparent) 1.2px, transparent 1.4px) 0 0 / 22px 22px, ${s.colors.background}`;
  }
}

function flexPosition(position: Option<'position'>): CSSProperties['justifyContent'] {
  return position === 'start' ? 'flex-start' : position === 'end' ? 'flex-end' : 'center';
}

function formatPeriod(language: 'ar' | 'en', data: CertificateData): string {
  const format = new Intl.DateTimeFormat(language === 'ar' ? 'ar' : 'en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const from = format.format(new Date(data.periodStart));
  const to = format.format(new Date(data.periodEnd));
  return language === 'ar' ? `من ${from} إلى ${to}` : `${from} – ${to}`;
}
