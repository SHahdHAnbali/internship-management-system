# Certificate lifecycle (technical design)

Status (2026-11-29): **Preparing is implemented (Phases 2B–2C, not deployed); PDF generation and storage are
implemented but not activated (Phase 2D); issuance is designed here and disabled.**
Business rules: [decisions.md](decisions.md) AD-75. Nothing here adds a business rule; open points are listed at the end.

## What exists now

- `certificates` (migration `CertificatePreparation`): one record per training application and per final evaluation
  (unique indexes), created `Preparing` only for an eligible training with its own submitted evaluation (guard
  `certificates_guard`), with `eligible` and `missing_items` (identifiers only; no names, grade or comment). Protected
  and audited like every table; hidden from the Admin audit viewer (AD-68 G4, C11).
- `ck_certificates_status` allows **only `Preparing`**, for every role, the schema owner included. `ims_app` has no
  UPDATE on `status` at all. So no certificate can become Valid until a future migration changes both, deliberately.
- Worker (`backend-workers/src/features/certificates/`):
  - `prepareCertificate`: in the transaction of a submission or an authorized correction (C42); creates or updates.
  - `refreshCertificate`: re-reads an existing record's eligibility and readiness from the sources; never creates.
  - `revalidatePreparing(tx, now, limit)`: **the handoff for the PDF phase**: locks a batch of `Preparing` records
    (`FOR UPDATE SKIP LOCKED`), refreshes each from the sources and returns only those ready now. Stored metadata is
    never trusted on its own.
  - `backfillCertificates(db, { now, apply })`: historical trainings without a record; dry run by default (a
    `READ ONLY` transaction), counts only; `apply` prepares eligible ones with `prepareCertificate`, one System-audited
    transaction each. **No route, Cron entry or script runs it**: a run on a real database needs a separate owner
    authorization and entry point.
- Writes only ever touch rows still `Preparing`, and only `eligible`, `missing_items`, `updated_at`. A call that
  changes nothing writes nothing (no audit noise).

## Data freshness (what can change while Preparing)

| Source | Can it change today? | Covered by |
|---|---|---|
| Evaluation grade / comment | Yes: authorized correction before issuance | `prepareCertificate` in the correction transaction |
| Trainee name, university | Not through the app (the profile is written once, by the first application; university is required there) | `revalidatePreparing` at handoff (direct fixes, future profile edits) |
| Training status, dates | Not after ending (reopening, AD-63 L9, is not built) | `revalidatePreparing`; a future reopen must call `refreshCertificate` |
| Final mentor | No (transfers end before the training ends) | `revalidatePreparing` |
| Field name | Yes (Admin), never blank | `revalidatePreparing` (readiness only checks presence) |

## PDF generation and private storage (Phase 2D: implemented, not activated)

`backend-workers/src/features/certificates/pdf/` (no route, Cron, binding or database access; nothing calls it yet):

- `snapshot.ts`: the certificate data to render, validated (mandatory values, the mentor's name, a verbal grade or
  none, a comment of 1–300 characters kept whole, images by signature, the QR module matrix). Building it from the
  database is the issuance phase's job (the printed start date after a transfer is still undecided).
- `html.ts`: the self-contained page. The certificate is the template editor's own `CertificateView`, rendered on the
  server through `frontend/src/features/admin/certificate/renderCertificateMarkup.ts` (alias
  `@ims/certificate-renderer`): same component, same styles, same fit-to-page function (serialized from
  `fit.ts`). The page adds only the A4 frame, the fonts as `data:` URIs, a content security policy that allows `data:`
  images and fonts and one script by its hash, and nothing from the network. React escapes every value.
- `assets.ts`: fonts and the default logo from the private bucket under `certificate-assets/` (WOFF2/WOFF/TTF/OTF by
  signature). **Uploading these files is an activation step** (the catalogue's SIL OFL fonts, weights 400 and 700, and
  the ProGineer logo); a missing file fails with `assets.font_unavailable`/`assets.image_unavailable`.
- `browserRun.ts`: the PDF quick action through the Workers `browser` binding (`quickAction('pdf', …)`, no API
  token). The binding is **not configured** yet: its return type and error behaviour are undocumented, so it is added
  and verified live at activation. 429 with "time limit" → `browser.quota_exhausted` (retry after the next UTC day);
  other 429 → `browser.rate_limited` (Retry-After, else 10 s); 5xx or a thrown call → `browser.unavailable`; other
  refusals → `render.failed`.
- `pdfCheck.ts`: a PDF, 1 KB–20 MB, exactly one page, A4 in the orientation, fonts embedded.
- `storage.ts`: the existing private bucket (`FILES`), key `certificates/<certificate id>/<uuid v7>.pdf` never reused,
  written only if free (`If-None-Match: *`), SHA-256 checked by R2 and verified again with `head`
  (size, checksum, metadata). No overwrite, delete, public link or route.
- `generate.ts`: snapshot → page → PDF → check → storage; a structured result (`retryable`, `retryAfterSeconds`); one
  attempt per call, nothing logged, no status change, no e-mail.

Evidence (synthetic data): local Chrome, 15 cases (3 designs × 2 orientations × 2 languages, mixed-language values,
no grade), each one A4 page with embedded fonts and a QR code that decodes; Browser Run REST quick action with the same
options, 2 requests, both 200, 555 and 416 browser-ms, checked the same way. Measured CPU (Node, same engine): page
about 2 ms and PDF check + hash about 2 ms when warm, about 20 ms on a cold first run; the Workers Free limit is 10 ms
of CPU per invocation, so a cold invocation may exceed it: **to be measured in the Workers runtime at activation**.

## Designed, not implemented: Preparing → Valid (PDF phase)

Goal: no Valid certificate without a successfully generated **and privately stored** PDF; no duplicate issuance; no
direct status writes; the certificate keeps its id through later corrections and reactivation (C10, C15–C19).

1. **Pick (short DB transaction):** `revalidatePreparing` returns ready ids under row locks. Commit releases nothing
   important: the record stays `Preparing`.
2. **Generate (no transaction open):** read the certificate data from the sources, freeze the language (C27), render
   the template (Browser Run Free, self-contained HTML, embedded fonts), compute SHA-256 of the PDF bytes.
3. **Store:** upload to the private R2 bucket under a key that is never reused, e.g.
   `certificates/<certificate id>/<uuid v7>.pdf`; verify the stored size and hash (HEAD) before continuing.
4. **Issue (short DB transaction):** lock the record (`FOR UPDATE`), call `refreshCertificate` again, then call a new
   database function, e.g. `ims_issue_certificate(id, pdf_key, pdf_sha256, pdf_size, language)`, `SECURITY DEFINER`,
   owned by the schema owner, the **only** way to set `Valid` (`ims_app` gets EXECUTE on it, still no UPDATE on
   `status`). The function refuses unless the record is `Preparing`, `eligible`, `missing_items` is empty and every PDF
   column is given; it sets `status = 'Valid'`, the PDF columns, `issued_at` and the frozen language in one statement.
   A record already `Valid` makes it a no-op (idempotent retry).
5. **After commit only:** the certificate-ready e-mail (C9), outside this design's transaction (a failed send never
   undoes issuance).

Migration needed then (not now): add `Valid` (and the later states) to `ck_certificates_status`; nullable columns
`pdf_storage_key`, `pdf_sha256`, `pdf_size_bytes`, `issued_at`, `language`, `visibility` (`Private` at issuance, C10);
a CHECK that `Valid` implies all of them; the guard extended so that a `Valid` record never returns to `Preparing` and
its PDF columns never change except through the approved correction/reactivation functions; the function above; grants.

Failure handling: a crash between steps 3 and 4 leaves an unreferenced private R2 object and a `Preparing` record; the
next run generates a new object under a new key (never overwritten). Whether unreferenced objects are kept or removed
is an owner decision (no-delete rule). Browser Run Free limits (10 browser-minutes per day, 1 request per 10 s, 429 until
the next UTC day) mean small batches from the daily Cron; a 429 stops the batch and the records stay `Preparing`.

## Open points (owner decisions, not decided here)

- A `Preparing` record whose training becomes ineligible before issuance: kept with `eligible = false`; its final state
  (cancelled? which status?) is not decided.
- Running the historical backfill on Production: needs explicit authorization and an entry point (e.g. a one-off,
  Admin-only maintenance action or a manual script), after the migration is applied.
- Unreferenced R2 objects after a failed issuance: keep or remove.
- Still deferred elsewhere: the printed start date after a transfer (Deferred 6), the HR signature (C8), corrections of
  historical comments over 300 characters.
