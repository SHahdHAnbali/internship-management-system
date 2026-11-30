# Certificate template (Admin)

The Admin designs the certificate at `/admin/certificate` (AD-43). The template stores **presentation settings only**: preset design, layout, typography, colours, background, border, the logo image, the HR signature's size and place (C8: the signature itself is always the responsible HR's own, always shown; no generic signature image and no switch to hide it), QR-code placeholder placement and the static texts. The certificate data (PDF §5: trainee name, training field, university, training period, total hours, trainer name, overall grade, trainer's comment) are filled from the training record when certificates are issued, which is a later module.

> *Certificates Phase 1 (implemented on 2026-11-29; not deployed: production still runs the settings-based
> editor):* inline editing of the static texts on the certificate (AD-75 C5), the trainer's
> name always shown (C7), and one language per certificate, Arabic or English, with no Bilingual option (C25, C27);
> dynamic values are shown as entered, in their own direction (C28). Still future: the responsible HR's signature
> (C8), issuing certificates, freezing the language on each issued certificate (C27), the PDF, the QR code and the
> public page. The owner's Phase 1 instructions (shared texts across designs, separate texts per language, Save /
> Cancel / Reset, no warning on switching) are carried out as described below; they are not yet recorded in
> decisions.md.

**Phase 1 editor (`CertificateTemplatePage.tsx`).**

- *Inline texts:* the five static texts (title, opening line, completion line, signature caption, footer) are edited
  in place on the preview (`contenteditable`, plain text, one line; Enter ends, Esc restores the text from the start
  of the edit; pasted line breaks become spaces). Each has an accessible name such as "Title (English)", a dashed
  outline, and a status line below the preview with its character count and any error. Positions never change; no
  drag-and-drop. The trainee's data are not editable and are marked `data-dynamic`.
- *Shared texts, separate languages:* the settings keep one `text.<key>.ar` and one `text.<key>.en` for all three
  designs (unchanged schema). The Design (Classic, Modern, Elegant) and *preview language* (Arabic, English) choices
  sit above the preview and switch at once, without a warning and without saving. The preview language only chooses
  which texts are shown and edited and is never saved; the language of issued certificates (`settings.language`, C27)
  is a separate, explicit choice in the *Certificate language* section, shown above the preview as "Certificates are
  issued in: …". The preset still applies its recommended fonts, border and background, as before.
- *Save changes* sends the whole template in one `PUT`: both languages' texts, the certificate language, the preset,
  every setting and the staged logo change (`images: { logo? }`, `{ contentType, data }` in base64
  or `null` to remove; a missing key leaves the image unchanged). The settings and the images are written in **one
  database transaction**: a stale version (409) or an invalid image refuses the whole save and nothing changes. A
  failed save keeps every pending change, images included. *Cancel* (confirmation) restores the last saved template
  and discards staged images. *Reset text to default* (confirmation) restores only the default texts in both
  languages, as a pending change that Cancel undoes; design settings and images are kept.
- *Images* are staged in the page (checked for type and size, previewed from the file) and sent only with Save. They
  are stored in the `certificate_templates` row (`bytea`), not in R2, so there are no temporary files to clean up; a
  removal clears the columns (audited with size and hash) only when the save succeeds. Issued certificates do not exist
  yet, so no image is referenced by one. The separate `PUT`/`DELETE …/logo` endpoints still exist for API compatibility;
  the editor no longer uses them. C8 (2026-11-30): the signature image endpoints and the staged `signature` are removed;
  a legacy generic signature image stays stored, unused.
- *Concurrency (unchanged, C76 still open):* a save carries the version it started from (`xmin`); a save based on an
  older version is refused (409), nothing is written, the pending edits stay, and the message explains that reloading
  shows the latest saved template and discards all unsaved changes (both languages and images). No last-write-wins.
- *Compatibility:* a template saved with `language: "bilingual"` is read and saved as Arabic, and a saved
  `showTrainerName: false` as `true`, keeping every other setting (no migration; the row changes on the next save).
- *Rendering:* the mentor's comment keeps its line breaks (`white-space: pre-line`) and is never truncated; dynamic
  values use `unicode-bidi: plaintext`; when the evaluation has no grade the grade item is left out entirely, with no
  label or placeholder (owner, C37; `CertificateView`'s `data.grade === null`); the comment is at most 300 characters
  (R27 validation, C26/C29 as superseded by the owner); the QR code is still a placeholder.

- API: `GET`/`PUT /api/admin/certificate-template`, plus `GET`/`PUT`/`DELETE …/logo` (Admin only, Workers API).
- Settings schema: `backend-workers/src/domain/certificateTemplate.ts` (`CERTIFICATE_SCHEMA_VERSION = 2`). Version 1 templates (three combined fonts: `sans`, `serif`, `elegant`) are upgraded on read and on save to the same fonts.
- Renderer used by the preview: `frontend/src/features/admin/certificate/CertificateView.tsx` (A4 at 96 dpi: 1123 × 794 px landscape, 794 × 1123 px portrait; content scaled down to fit the page if needed).

## Fonts

Every text has an **English** and an **Arabic** font, chosen separately for headings (title, trainee name) and body text. The CSS stack lists the English font first and then the Arabic font, so Latin letters and digits come from the English font and Arabic letters from the Arabic font, in Arabic, English and bilingual certificates alike.

| Id | Family | Script | Style | Notes |
|---|---|---|---|---|
| `inter` | Inter | English | sans-serif | also the app font |
| `montserrat` | Montserrat | English | sans-serif | |
| `poppins` | Poppins | English | sans-serif | |
| `noto-serif` | Noto Serif | English | serif | default heading |
| `lora` | Lora | English | serif | |
| `merriweather` | Merriweather | English | serif | |
| `libre-baskerville` | Libre Baskerville | English | serif | |
| `eb-garamond` | EB Garamond | English | serif | |
| `cormorant-garamond` | Cormorant Garamond | English | display serif | |
| `playfair-display` | Playfair Display | English | display serif | |
| `noto-sans-arabic` | Noto Sans Arabic | Arabic | sans-serif | also the app font |
| `ibm-plex-sans-arabic` | IBM Plex Sans Arabic | Arabic | sans-serif | |
| `cairo` | Cairo | Arabic | sans-serif | |
| `tajawal` | Tajawal | Arabic | sans-serif | |
| `almarai` | Almarai | Arabic | sans-serif | |
| `noto-naskh-arabic` | Noto Naskh Arabic | Arabic | Naskh | default heading |
| `amiri` | Amiri | Arabic | Naskh | |
| `reem-kufi` | Reem Kufi | Arabic | Kufi | |

The ids are stored in saved templates: never rename or remove one without a schema upgrade. All families are Google Fonts under the **SIL Open Font License 1.1** (free to embed, including in PDFs), used at weights **400 and 700**. Italic is not loaded; the trainer's comment uses the browser's synthesized italic.

**Loading in the browser:** only the selected families are downloaded, one `fonts.googleapis.com/css2?family=<Family>:wght@400;700&display=swap` stylesheet each, when first selected (`fonts.ts`, `loadFonts`). Inter and Noto Sans Arabic are already loaded by `index.html`. The site's CSP allows `fonts.googleapis.com` styles and `fonts.gstatic.com` font files.

**For future PDF generation (not implemented):**
1. Render with the same `CertificateView` HTML/CSS at A4 size (or reproduce its layout), with the template settings and the issued certificate's data.
2. The renderer must have the fonts before rendering. A server or headless browser should not depend on Google Fonts at render time: bundle the font files (the TTF/WOFF2 files of the families above at weights 400 and 700, from Google Fonts or the `@fontsource` packages) and declare them with `@font-face` under the **same family names**, so the stored ids map to identical glyphs.
3. Keep the English-then-Arabic stack order (`fontStack` in `fonts.ts`) and embed both fonts of each pair. Arabic shaping needs a renderer with full OpenType/HarfBuzz support (Chromium-based renderers do).
4. Wait for fonts to finish loading (`document.fonts.ready`) before printing, so the fit-to-page step measures the final text.
