# Certificate lifecycle (technical design)

**Current production status (2026-12-12; observed read-only, see [deployment.md](deployment.md)):**

- **The issuance is active.**
  - The issuer Worker `ims-certificate-issuer` was uploaded on 2026-12-06 from `ee375cc`, deployed disabled, and made
    active through secret changes up to version `37d57cc4` (2026-12-07; Cloudflare version history). Its secrets
    include `CERTIFICATE_OPERATIONS`, `CERTIFICATE_EMAILS`, `DATABASE_URL` and `ISSUER_DATABASE_URL` (names only).
  - The `ims_issuer` role exists.
  - One HR signature is stored. The first certificate was issued on 2026-12-10 at 22:05 UTC (Valid, with its PDF);
    its CertificateReady notice was sent.
  - The authorization record of this activation is not in these documents; the facts above were read from Cloudflare
    and the database on 2026-12-12.
- **Actual certificate image as the LinkedIn preview (owner decision 2026-12-12): all components deployed;
  positive-path production image and LinkedIn UAT pending.** See *Social previews* below.
  - Migration `CertificatePreviewImages` and its `ims_app` grants applied on Neon (30 migrations).
  - `ims-api` `2235171b`, issuer `4f9a1a8a` (from `68de1b8`) and Pages `225e950f` deployed.
  - No preview image exists yet, so the existing certificate shows the generic image.
- The C8 hardening (Phases 5.1.1 to 5.1.2, below) is part of every deployed version since the issuer upload of
  2026-12-06 and of `ims-api` `2235171b`.

**Production status at release C (2026-12-05), kept as history:**

- **Deployed:** migrations `CertificatePreparation` … `HrSignatures` (22–29) and their `ims_app` grants on Neon; in
  `ims-api` (`f40434fc`) and the site (`af9f5e1a`): `Preparing` records prepared with a final-evaluation submission or
  correction (R27), the notification outbox (records only), public verification and the trainee's certificate list
  and visibility, the HR certificate pages, the HR signature page (C8 upload), trainee profile completion and
  application editing, and the inline template editor.
- **Implemented but NOT activated:** the issuance (Preparing → Valid), Browser Run PDFs and their R2 storage, the
  dedicated issuer Worker (not deployed), the certificate e-mails (A–D; `CERTIFICATE_EMAILS` absent), the C20
  reactivation flows. C8 is recorded as implemented in code (`HR_SIGNATURE_IMPLEMENTED = true`, owner's final C8
  review 2026-12-06; local, not committed or deployed), which activates nothing by itself: `CERTIFICATE_OPERATIONS` and
  `CERTIFICATE_EMAILS` stay absent. No certificate has been issued.
- **Outstanding:** HR signature collection, the `ims_issuer` role and grants and the issuer credentials, the issuer
  deployment, the owner's final C8 authorization, the certificate e-mail authorization, a live CPU measurement of the
  complete issuance in production, the first live issuance, and the open points at the end of this file.
- **Local only, not deployed (2026-12-06):** the hardening of the HR signature's rendering and of the PDF check
  (Phases 5.1.1 to 5.1.2), see [C8 hardening](#c8-hardening-signature-rendering-and-pdf-identity-phases-511-to-512-local-only-not-deployed).
  Production still runs `ims-api` `f40434fc` without it; it matters only once the issuance is activated.

The phase sections below keep their original status lines as history (written before release C).

Status (2026-11-30, before release C): **Preparing is implemented (Phases 2B–2C, not deployed); PDF generation and
storage are implemented but not activated (Phases 2D–2E); the issuance (Preparing → Valid) is implemented but disabled
(Phase 2F); public verification and the trainee's visibility (Phase 2G) and revocation, correction and reactivation
(Phase 2H, local) are implemented; nothing is deployed and no migration since `CertificatePreparation` is applied on
Neon.**
Business rules: [decisions.md](decisions.md) AD-75. Nothing here adds a business rule; open points are listed at the end.

## What exists now

- `certificates` (migration `CertificatePreparation`): one record per training application and per final evaluation
  (unique indexes), created `Preparing` only for an eligible training with its own submitted evaluation (guard
  `certificates_guard`), with `eligible` and `missing_items` (identifiers only; no names, grade or comment). Protected
  and audited like every table; hidden from the Admin audit viewer (AD-68 G4, C11).
- `ck_certificates_status` allows `Preparing`, (Phase 2F) `Valid` and (Phase 2H) `Invalid`. `ims_app` has no UPDATE on
  `status` or on any issuance column: each transition has its own function (below), even for the schema owner.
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
| Trainee name, university | Not for an accepted training: Q34 lets the trainee edit the profile only while none of their applications is Accepted, and a certificate exists only for an accepted training (the profile is written by the first application; university is required there) | `revalidatePreparing` at handoff (direct fixes, future profile edits) |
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
- `assets.ts`: the catalogue's fonts and the default logo, **bundled with the Worker** (Phase 2E, below): nothing is
  read from R2 or the network for them. A font missing from the bundle fails with `assets.font_unavailable`.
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

## Phase 2E: integration feasibility (2026-11-29; isolated, nothing activated)

- **Binding contract** (the runtime's type definitions from `wrangler types`, compatibility date 2026-10-01, not the web
  pages, which leave it undocumented): `quickAction(action: 'pdf', options: BrowserRunPDFOptions): Promise<Response>`;
  200 `application/pdf`, or `BrowserRunErrorResponse` JSON with 400, 422, 429, 500 or 503; `X-Browser-Ms-Used` below 500.
  The adapter's request type is checked (outside the repository) to be assignable to `BrowserRunPDFOptions`, and the
  `BrowserRun` binding to the adapter's interface, without casts.
- **`cacheTTL: 0`** is sent so Browser Run never caches a private PDF (the default caches 5 s). It is an option of the
  binding's type, but the REST API refuses it in the body (400, code 7001 "Unrecognized key", live, 0 browser-ms): in
  REST it is a query parameter. **First check at activation:** that the binding accepts it.
- **CPU in workerd** (local runtime, synthetic Elegant certificate with 600 KB of fonts, 1 ms timer resolution): first
  render in an isolate 17–18 ms, then 1–2 ms; request body 1 ms; PDF check and SHA-256 under 1 ms; R2 store and verify
  8–10 ms, mostly I/O wait. The cold first render can exceed the Free 10 ms CPU limit. A synchronous warm-up render at
  module load (`warmUpCertificateRenderer`) moves it there (first real render 1–2 ms), but whether global-scope CPU
  counts toward the per-request limit is not documented (startup has its own 1 s limit; "some built-in flexibility" for
  infrequent overruns is documented, error 1102 otherwise): **to be measured on Cloudflare at activation.**
- **R2 conditional write:** the S3 API documents `If-None-Match: *` on PutObject as atomic (412 when the key exists);
  the Workers binding's `onlyIf` with that header is not documented: honoured by the local runtime, **not verified on
  Cloudflare** (it needs an account bucket).

## Phase 2E.2: CPU on Workers Free (2026-11-29; isolated live tests, temporary resources deleted)

Measured with `wrangler tail` (`cpuTime` per invocation) on temporary Workers, synthetic data. Baseline (Phase 2E.1): page
build 15 ms cold, 6–8 ms warm; full pipeline 12–15 ms. Causes: reading every font face from R2 and base64-encoding it
on each request, embedding unused faces (a 620 KB page handed to Browser Run), and compiling the renderer on the first
request.

Implemented in `html.ts` (pixel-identical output: 15 locally rendered cases, 0 differing pixels):

- Only the faces the certificate draws: headings bold only (title and name are weight 700), body text regular and
  bold. Page size: Elegant 637 → 436 KB, Classic 498 → 380 KB.
- A per-isolate cache of the public, immutable static assets: each finished `@font-face` rule, the default logo's data
  URI and the script hash. Never the trainee's data, the uploaded logo or a signature; a missing font is never cached.

Live results: warm isolate, full pipeline **6 ms** (page 1–2 ms); fresh isolate with fonts read from R2, first request
**13 ms** (the font reads); with the font files bundled into the Worker and decoded at module load (startup, which the
live tests show is not charged to the request), first request on a fresh isolate **8 ms** (Classic, English, portrait)
and **7 ms** (Elegant, after a page build). A split into several invocations was therefore not needed. The Browser Run
rate limit (one request per 10 s, counted from the end of the previous one) applies to the binding too: a second request
got 429, mapped to `browser.rate_limited` (retry after 10 s), with nothing stored.

## Phase 2E finalization (2026-11-29; implemented, not activated, nothing deployed)

- **Bundled font catalogue.** `backend-workers/scripts/generate-certificate-fonts.mjs` writes
  `src/features/certificates/pdf/bundled/`: one module per catalogue font (all 18 ids of `ENGLISH_FONTS` and
  `ARABIC_FONTS`, which the script checks), weights 400 and 700, WOFF2 from Google Fonts with each subset's
  `unicode-range` (English fonts `latin` + `latin-ext`, Arabic fonts `arabic`; Latin text in an Arabic certificate is
  drawn by the English font of the pair); `licenses/<id>-OFL.txt`, each family's license from github.com/google/fonts
  (all SIL Open Font License 1.1, which allows embedding and redistribution with the license); and the default logo.
  The script writes nothing unless every file is WOFF2 and every license is the OFL 1.1. Size: 2.08 MiB of base64.
- **Page building** (`html.ts`): one `@font-face` rule per subset file of the faces used, cached per isolate with the
  default logo and the script hash; a warm-up render of the default design at module load. The R2 font reader is gone.
- **Bundle and startup** (`wrangler deploy --dry-run` on an entry with the PDF pipeline, never deployed): 2,894 KiB
  (gzip 1,800 KiB) against the 64 MiB limit (Workers documentation: uncompressed size only, no compressed limit).
  Local startup profile (`wrangler check startup`, warm-up included): 32–82 ms against the 1 s limit. The production
  bundle (`ims-api`) does not include the pipeline yet (nothing imports it): 1,002 KiB, unchanged.
- **CPU:** measured live in Phase 2E.2 with 10 bundled faces (7–8 ms first request, 6 ms warm). With the whole catalogue
  bundled the request work is the same (only the used faces are embedded), but **this build is not measured live**:
  to be confirmed at activation. Risks: the 10 ms margin is about 2 ms; the Browser Run rate limit (one request per
  10 s) means bulk issuance must be spaced; a fresh isolate pays the startup (not the request) for decoding.
- **Long unbroken values:** the six dynamic values (name, university, field, mentor, grade, comment) wrap with
  `overflow-wrap: anywhere` (`pre-line` and `unicode-bidi: plaintext` kept; the 300-character comment is never cut).
- **Local visual matrix** (real Chrome, synthetic data, bundled fonts): 35 cases (3 designs × 2 orientations ×
  2 languages with typical and long values and 300-character comments; no grade; mixed-language values; 80-character
  unbroken words): every case one A4 page, nothing outside the page or clipped, no dynamic value overflowing; the 15
  approved cases pixel-identical to the approved renders. QR at 150 dpi decodes in 34 of 35 full pages; the exception
  (Modern, landscape, English, 80-character words and a URL as the university) is scaled to 0.78 and its QR (13 mm)
  decodes only from a crop of the QR area. This extreme case is a known limitation, not changed by a new design rule.

## Phase 2F: the issuance, Preparing → Valid (implemented and tested locally; disabled)

Goal: no Valid certificate without a successfully generated **and privately stored and verified** PDF; no duplicate
issuance; no direct status writes; a PDF issued only for the records and template it was rendered from; the
certificate keeps its id and verification code (C10, C13–C15, C27). Code: `backend-workers/src/features/certificates/issuance/`;
schema: migration `CertificateIssuance` (applied on Neon on 2026-12-05, release C; the issuance stays disabled); grants: `scripts/ims-app-grants.sql`.

**Schema.** `certificates` gains `verification_code` (C79, Phase 2F.1: 128 bits from the Web Crypto CSPRNG, written as
26 characters of Crockford Base32, the first one 0–7, e.g. `3J8Q0M2XKZ7P4T9C1V6W5R8N0B`; unique; never derived from an
id, a person, a date or a counter; assigned once before the first PDF because its QR code is printed on it, then
immutable, so corrections and reactivation keep it) and the issuance columns, all
NULL while Preparing and all set together at issuance (CHECK `ck_certificates_issuance`): `language` (frozen, C27),
`visibility` (`Private` at issuance: issuance never publishes, C10; Phase 2G adds `Public`, set by the trainee only), `template_settings` (the design the PDF was rendered with,
C15), `template_logo_sha256` (the uploaded logo, by hash), `final_assignment_id` (the final mentor's assignment, AD-65),
`pdf_storage_key` (unique, must be `certificates/<this id>/<uuid>.pdf`), `pdf_sha256`, `pdf_size_bytes` (1 KB–20 MB),
`issued_at`. Still no names, grade or comment: those are only in the PDF. New table `certificate_pdf_attempts`: one row
per rendering (`Pending`, then `Issued`, `Failed` or `Unreferenced` with a technical reason code; key, hash and size
only), protected and audited like every table, hidden from the Admin audit viewer like `certificates`.

**The only way to Valid: `ims_issue_certificate`** (SECURITY DEFINER, owned by the schema owner, `search_path =
pg_catalog, public, pg_temp`, every object schema-qualified, no dynamic SQL, EXECUTE revoked from PUBLIC and granted
**only to the issuance role `ims_issuer`**, Phase 2F.1). It refuses every session whose login role (`session_user`) is
not a member of `ims_issuer` (also after a mistaken grant to another role, and for everyone while the role does not
exist), then requires the System audit actor (audit correctness only: any caller sets its own actor, so this is not an
authorization check), locks the record and the attempt, and issues only if the record is still Preparing, eligible,
complete and has its code, the training is Accepted with its own Submitted evaluation, the given assignment is the
training's current final assignment (the latest one with nothing transferred out of it, AD-65) and ended
Completed/EndedEarly, the language is the template's, and the attempt is that record's own Pending attempt (the key is
the attempt's, never a caller's). A record already Valid returns `already_issued` for the same PDF
(idempotent) and `issued_with_other_pdf` otherwise (never replaced). Guards: a record is created Preparing without a
code; a Valid record never changes (no return to Preparing); `status = 'Valid'` only inside the function (a transaction
setting the function sets), also for the owner; an attempt is created Pending only for a Preparing record with its
code, resolved once, and `Issued` only as its certificate's issued PDF.

**Issuance privilege boundary (Phase 2F.1, security review C79).** In Phase 2F, `ims_app` (the general Worker role,
reachable from every API code path) held EXECUTE on the function, could assign a code and create a Pending attempt, and
could set the System actor itself: a compromised or unrelated code path using `ims_app` could therefore issue an
eligible certificate with a fabricated PDF hash and size. SECURITY DEFINER does not prevent misuse by a caller that holds
EXECUTE, and the actor check proves nothing. Fixed: EXECUTE moved to a separate role `ims_issuer`
(`scripts/ims-issuer-grants.sql`), and the function itself refuses any other session. What each layer guarantees:

| Layer | Guarantees | Does not guarantee |
|---|---|---|
| Database privileges | `ims_app` cannot issue (no EXECUTE; no UPDATE on status or issuance columns); `ims_issuer` cannot create a certificate, an attempt or a code, cannot write a status directly, and only it can call the function; PUBLIC cannot | that the declared PDF exists |
| Function and guards | Preparing → Valid only, once (idempotent), only for an eligible, complete record with its current final assignment and evaluation, only for the record's own Pending attempt and its key; a Valid record never changes; Valid never by a direct UPDATE, also for the owner | the snapshot fingerprint (the database has no renderer) |
| Issuance code (`issue.ts`, running as `ims_issuer`) | re-checks eligibility and readiness, rebuilds the snapshot and compares its fingerprint (stale source or template: not issued), checks the attempt is still its claim for the verified key, verifies the R2 object twice (size, R2's SHA-256 checksum, metadata, content type) | — |
| Audit | every row change recorded with actor System; the function's own writes show the function owner as `database_user` (SECURITY DEFINER); `ims_issuer`'s other writes show `ims_issuer` | that the actor value is not forged by a role that can write (it is metadata, not authorization) |

**What the database cannot know.** PostgreSQL cannot see R2: a key, hash and size given to it prove nothing about
storage. The trust boundary is the issuance code holding the `ims_issuer` credential: it writes the object only under the
reserved key (`If-None-Match: *`), verifies it after the upload and **again just before the issuance transaction**; the
function records what that code verified. A compromised `ims_issuer` credential could still record an unverified hash
for a genuine claim (a test documents this). Isolation in Cloudflare (at activation, not done): the `ims_issuer`
connection string as a secret of the issuance entry point only (a separate Worker, or a separate Hyperdrive/secret binding
used only by the scheduled issuance), never given to the general API Worker, created with a generated password by the
owner (`CREATE ROLE ims_issuer LOGIN …`, see the grants file); neither role is a member of the other.

**The flow (`issueNextCertificate`, one certificate per call, no transaction open across Browser Run or R2):**
1. *Claim* (short transaction, System actor, serialized by an advisory lock): Pending attempts older than the 15-minute
   lease become `Unreferenced` / `lease.expired`; refused (`throttled`) while another rendering is in progress or the
   last attempt ended less than 10 s ago (the Quick Action limit, counted from the end of the previous request);
   a window of 25 Preparing records is re-checked from their sources (row locks, SKIP LOCKED), chosen and ordered as in
   *Issuance candidate selection* below (Phase 5.3-G, WP1/WP2); the first ready one whose snapshot is not blocked gets
   its verification code if it has none and a Pending attempt with its reserved key.
   The Pending attempt is the claim: at most one per certificate (partial unique index).
2. *Generate and store*: the snapshot (below) → the shared renderer with bundled fonts, used weights only and the
   per-isolate asset cache → one Browser Run Quick Action → PDF check → private R2 under the reserved key → verify.
3. *Verify again*, then *issue* (short transaction): lock the record, `refreshCertificate`, rebuild the snapshot and
   compare its fingerprint (SHA-256 over every rendered value, the logo by hash) with the rendered one; then the function.

**Snapshot** (`buildIssuanceSnapshot`, authoritative records only, nothing translated, inferred or filled in): name and
university as stored, the field's name, the actual dates and the application's agreed hours, the final mentor's name,
the verbal grade (none for a comment-only evaluation, C37), the comment exactly as stored (paragraphs kept, never cut),
the current template (the saved one, or the default when none was saved, as the editor shows it) in its one language,
and the real QR code of `https://progineer-ims.pages.dev/c/:code` (60 bytes with the 26-character code: error
correction M, version 4, 33 modules). No signature (C8).
**Blocked** (never issued, counted in the result, no attempt created): `transfer.start_date_undecided` (a training with
a mentor transfer: Deferred 6), `comment.over_limit` (a stored comment over 300 characters: Deferred 11),
`template.logo_missing`, `source.not_ready`.

**Failures** (the record stays Preparing; results carry ids and codes only; nothing is logged; no e-mail):

The retry column is what the code does (owner decision WP4-D1, Phase 5.3-G8: keep the current automatic retries). A
retry is never a separate step: the record is simply chosen again by a later claim (*Issuance candidate selection*
below), then rendered, checked, stored under a new key and verified again in full, like any first attempt.

| Case | Attempt | Object | Retry (current behaviour) |
|---|---|---|---|
| Browser Run: rate limit (`browser.rate_limited`), 5xx or failed call (`browser.unavailable`), daily quota (`browser.quota_exhausted`) | `Failed` (reason = error code) | none written | yes, at a later run. The reported `retryAfterSeconds` (Retry-After, or the next UTC day for the quota) is **not stored or enforced**; only the 10 s rendering spacing applies |
| Render or PDF check failure, invalid snapshot, missing asset (`render.failed`, `pdf.invalid`, `snapshot.invalid`, `assets.*`) | `Failed` | none written | yes, at a later run (a reported `retryable: false` does not exclude) |
| R2 write failure / key occupied (`storage.failed` / `storage.key_exists`) | `Unreferenced` | may exist | yes, under a new key |
| Verification failure, after upload or just before issuing (`storage.integrity_failed` / `storage.missing`) | `Unreferenced` | kept | **yes, automatically (WP4-D1)**; never issued from the failed object |
| Source record or template changed while rendering (`source.stale`) | `Unreferenced` | kept | yes: the next attempt renders the new values |
| Eligibility or data lost, or a snapshot block found while issuing (`source.not_ready` / `source.blocked`) | `Unreferenced` | kept | when ready again: until then the record is not ready, or skipped by its snapshot block (no attempt) |
| Record or claim changed under the run, or a refusal by the function (`issuance.refused`; a correction whose requesting HR is no longer responsible) | `Unreferenced` | kept | yes while still a candidate (a correction: once the current responsible HR requests it) |
| Issuance transaction failed (rolled back) (`issuance.failed`) | `Unreferenced` | kept | yes |
| Run stopped before recording anything | stays `Pending` → `lease.expired` at the next claim after 15 min | may exist | yes |
| Certificate already Valid with another PDF (`certificate.already_issued`) | `Unreferenced` | kept | no: a Valid certificate is never chosen again |

The correction with a new PDF (`correct.ts`, Phase 2H) records its failures the same way and is retried the same way.
There is **no backoff, no retry ceiling and no exclusion** because attempts failed: a failing record keeps being
attempted, behind the others (issuance: WP1, least recently attempted first; correction: WP3, within its current
correction cycle), always under every eligibility, snapshot, PDF, R2 and database check. This is fairness within the
claimed window, not a guarantee for any workload (residual risks R1 and R2 below). Tests: certificate-issuance.test.ts
(*failures leave the certificate Preparing*, including the two WP4-D1 tests) and certificate-issuer-liveness.test.ts.

**Unreferenced objects (accepted by the owner, WP4-D1).** A failed attempt can leave an `Unreferenced` object in R2, and
repeated failures can leave several. They are never deleted, published or served, and no cleanup runs (none is
authorized). Every object the issuance writes is known to the database before it is written (the Pending attempt), so
orphans can always be listed by key without reading their content.

**Disabled in the deployed application.** No route, Cron entry, script or Browser Run binding reaches the issuance
(a test checks that no module outside `issuance/` imports it, and the production build contains no PDF code). It also
refuses to run (`disabled`) unless its future caller passes the owner decisions in `ISSUANCE_OPEN_DECISIONS`:
`hrSignature` (C8, Deferred 1: an empty signature line is never treated as approved) and `certificateReadyEmail` (C9,
Deferred 3: C9 requires the e-mail right after issuance; its texts and its link while Private are not approved).

**Tests** (local, synthetic data, isolated PostgreSQL, the local R2 test bucket, a Browser Run double):
`backend-workers/test/certificate-issuance.test.ts` (3 presets × 2 orientations × 2 languages issued and verified,
the QR code decoded from the page with an independent decoder, the 300-character comment with its paragraphs, mixed
languages, comment-only without a grade, the uploaded logo, idempotency, two concurrent runs, the 10 s spacing,
429/5xx, R2 write and integrity failures, a rolled-back issuance, an abandoned claim, stale name, evaluation and
template, lost eligibility, blocked transfer and long comment, privileges, guards, the function's hardening, audit
privacy, no API, no e-mail; Phase 2F.1: the 128-bit code (CSPRNG call, one-to-one encoding, every bit used), the
function's owner, search path and grantees, `ims_app` refused with a forged System actor and fabricated metadata, a
mistaken EXECUTE grant refused by the role check, `ims_issuer`'s exact privileges, the current-final-assignment and
language checks, the R2 trust boundary, future-lifecycle restrictions); `backend/tests/Ims.IntegrationTests/CertificateIssuanceSchemaTests.cs`.

**Remaining technical risks (from Phase 2E, unchanged):** Workers Free allows 10 ms CPU per request; the optimized
pipeline measured 6–8 ms live with 10 bundled faces, the full bundled catalogue is not measured live, and the issuance
adds to that request the claim's re-validation of up to 25 records and two short database transactions,
whose CPU is not measured; one Quick Action per 10 s; extreme
unbroken long words can shrink the QR code (about 13 mm at 0.78 scale) below reliable decoding at 150 dpi. Free-tier
compatibility of the complete issuance is therefore **not** claimed; it is to be measured at activation.

## Phase 2G: public verification, visibility and PDF access (deployed 2026-12-05, release C; no certificate issued yet)

Code: `backend-workers/src/features/certificates/access.ts` (routes), `src/domain/verificationCode.ts` (code format);
frontend `features/public/CertificateVerificationPage.tsx` (`/c/:code`) and `features/trainee/CertificatePanel.tsx`;
migration `CertificateVisibility` (applied on Neon on 2026-12-05, release C). The issuance stays disabled, so no certificate
is Valid anywhere yet: these routes have nothing to show until it is activated.

**Privacy-response matrix** (`GET /api/public/certificate-verification?code=…` and `…/pdf?code=…[&download=1]`;
anonymous, and exactly the same for a signed-in Admin, HR, mentor or another trainee: nobody overrides the trainee):

| Certificate | Verification | PDF |
|---|---|---|
| Valid + Public | `valid`: code, verification URL, issue date, language | the current PDF only |
| Invalid + Public (*no such state yet*, see below) | `invalid`: code only | 404 |
| Private (any state), Preparing, unknown or malformed code | `{ "state": "unavailable" }`: identical body, status (200) and every header (tested) | 404, identical |

No answer contains the trainee's name, university, training, grade, comment, a storage key, a hash or a record id: the
certificate's content is its PDF, so the electronic page and the PDF can never disagree (nothing is read from source
records that may have changed after issuance). The code is case-insensitive (Crockford Base32) and never expires (C59).

**Trainee visibility (C10–C12, C50, C63).** `GET /api/trainee/certificates` (the signed-in trainee's own Valid
certificates: ids, code, URL, visibility, issue date, language), `PUT /api/trainee/certificates/:id/visibility`
(`Private` or `Public`, reversible; repeating the current value changes nothing), `GET /api/trainee/certificates/:id/pdf`
(the owner's PDF, Private or Public). Trainee role only (staff 403); another trainee's or an unissued certificate gets the
same 404 as an unknown one. In the database the change goes only through `ims_set_certificate_visibility`
(SECURITY DEFINER, fixed search path, EXECUTE for `ims_app` only, not `ims_issuer` or PUBLIC): it changes nothing unless
the given trainee owns the Valid certificate, requires that trainee as the audit actor (audit correctness; the Worker
passes the session's trainee id, so a compromised `ims_app` could still act for any trainee, as it can for every other
trainee action), and writes only `visibility` and `updated_at`. The trainee id it receives comes only from the session (the
route never reads an id, role or owner from the body, query or headers: the body accepts `visibility` alone and any other
property is refused; tested with forged ids in all three, forged/expired/revoked sessions and staff roles). PostgreSQL does
not authenticate that id independently: `ims_app` is the shared application trust boundary. The guard still freezes an issued certificate: inside
that function, every other column (status, code, PDF, design, language, issuance data) must stay identical, even with
the function's transaction setting set by hand (tested). Audit: one row per change, actor the trainee, columns
`visibility` and `updated_at` only; hidden from the Admin viewer like every certificate row.

**PDF access.** Authorization first, then R2: the key always comes from the record (never from the request), so earlier
or unreferenced objects are unreachable; the stored object must still have the recorded size and R2's SHA-256 checksum,
otherwise 503 `certificate.pdf_unavailable` and nothing is sent. Headers: `application/pdf`, `inline` or `attachment` with
the fixed name `certificate-<code>.pdf` (no personal data), a sandboxing CSP, `nosniff`, `no-referrer`, no
`ETag`/`Last-Modified`. No signed URLs: the visibility is checked again on every request, so Public → Private stops the
next view or download at once (C63). IMS cannot recall copies that browsers or third parties already saved.

**Caching (final security review).** Every response under `/api/public/certificate-verification` and
`/api/trainee/certificates`, success or denial (401, 403, 404, 405, 400, 503 and unexpected errors included), carries
`Cache-Control: private, no-store, max-age=0`, `CDN-Cache-Control: no-store`, `Cloudflare-CDN-Cache-Control: no-store`
(RFC 9213), `Pragma: no-cache` and `Expires: 0`, set by the outermost middleware (`certificateNoStore`), so no other layer
can weaken them (tested for every outcome; a test without the middleware fails). Today nothing in front of the Worker
caches it: the Worker has no route or `workers.dev` URL and is reached only through the Pages Function's service binding
(`frontend/functions/api/[[path]].ts`, which returns the response unchanged), Pages Functions responses are not cached by
Cloudflare unless the code uses the Cache API (it does not), and `_headers` applies only to the static site (the `/c/:code`
page itself holds no certificate data). Origin headers do not bind a Cloudflare Cache Rule configured to ignore them:
**at deployment, verify that no Cache Rule or custom-domain caching applies to `/api/*`** (read-only; nothing was
changed or checked live in this phase).

**Invalid (C16–C17, C64–C65): contract only, inactive.** The database has no Invalid state (a later, separately authorized
revocation migration; see *Future revocation…* below). The public contract and page already handle it: a Public,
Invalid certificate answers `invalid` (code only, no PDF, no valid-looking content); a Private one stays `unavailable`
(C16: revocation does not override C11). What an Invalid page may show beyond its status is not decided; it shows the
status and code only.

**Social previews.** *Until 2026-12-12* none was generated (the site had no Open Graph tags). This paragraph then called
a preview of the actual certificate (a Browser Run screenshot) "approved"; **no owner decision recorded that**, and the
owner confirmed it is not a requirement (OG-6, 2026-12-12). *Now (owner decisions OG-1 to OG-6, AD-75 C22; deployed to
Pages 2026-12-12, `887d700`):* the Pages Function `functions/c/[code].ts` adds a **generic** preview
(fixed texts in the certificate's language, the canonical URL, one shared branded image `/brand/certificate-og.png`,
1200 × 627) only when the public verification API answers `valid` for that exact code; every other case (Invalid,
Private, unknown, malformed, any failure or timeout) gets the page's HTML unchanged. The page HTML is `no-store`;
previews already fetched by third parties (e.g. LinkedIn) and published posts are outside IMS's control (OG-5).

**Actual certificate image** (owner decision of 2026-12-12, superseding OG-2 and OG-6 for a Public and Valid
certificate that has an image; details in decisions.md AD-75 C22; **all components deployed on 2026-12-12, positive-path
production image and LinkedIn UAT pending**: see below). After
the issuer stores a newly issued or reactivated PDF, the same scheduled run takes one Browser Run screenshot of the same
HTML (1200 × 627, at least 11 s after the PDF render), stores it privately in R2 and records it in the insert-only
`certificate_preview_images`, bound to the PDF's `pdf_sha256` (a database guard accepts a row only for the current PDF of
a Valid certificate and refuses every change). Any failure is reported in the run result (`previews`) and nothing else:
the PDF stays issued, nothing is retried, no status changes; such a certificate keeps the generic image. The public
`GET /api/public/certificate-verification/image?code=` serves it only for a Public and Valid certificate whose recorded
image matches the current PDF and whose object still has the recorded size and SHA-256; everything else is the same 404
as an unknown code. Certificates issued before this have no image (no backfill) and keep the generic image. An object
stored but not recorded is never served and, like any unreferenced object, never deleted.

*Owner decisions (2026-12-12):*
- **A.** A separate insert-only table bound by `pdf_sha256`, instead of mutable columns on the immutable `certificates`
  (its guard unchanged).
- **B.** The table is left out of the Admin audit viewer like `certificate_pdf_attempts` (C11); its audit rows are still
  recorded.
- **C.** The image is the complete certificate (its details, the HR signature and the QR), served by IMS only for a
  Public and Valid certificate. Copies already fetched by LinkedIn or other crawlers may remain after the certificate
  becomes Private or Invalid (accepted, as OG-5).
- **D.** No backfill of earlier certificates, and no retry or cleanup job: a separate, undecided owner decision.

*Production status (2026-12-12):*
- **Deployed:**
  - migration and grants (2026-12-12 21:35 UTC);
  - `ims-api` `2235171b` (22:20 UTC);
  - issuer `4f9a1a8a` (22:33 UTC);
  - Pages `225e950f` (22:42 UTC).
- **Verified in production:**
  - the schema, triggers and grants;
  - the unchanged certificate rows;
  - the image endpoint's negative paths (the same neutral 404 for missing, malformed, unknown codes and injected
    parameters, `no-store`);
  - the fail-closed `/c/:code` page and the generic image.
- **NOT VERIFIED:**
  - a screenshot through the production `BROWSER` binding (only the REST API was tested, in the proof of concept);
  - a certificate image served in production;
  - LinkedIn's rendering of one;
  - the first scheduled run of issuer `4f9a1a8a`.
- **Open limitations:**
  - The screenshot has no separate JavaScript timeout. The Browser Run and wall-time limits bound it; the PDF is
    already committed.
  - Its CPU and wall time are estimates, not measurements. The real PDF issuance of 2026-12-10 measured 275.8 ms CPU
    and 14.7 s wall on Workers Free.
  - Browser Run's Free limits (1 quick action every 10 s, 10 browser-minutes a day) can make a preview fail. The fixed
    11 s wait reduces this risk, it does not guarantee it.
  - A Worker ended by a resource limit is not caught by the code; any PDF is already issued by then.
  - Workers Logs are not readable with the current token (403); analytics only.
  - `preview: true` comes from the recorded row, not a fresh R2 check: a lost object would give a broken preview image.

**Frontend.** `/c/:code` (public, signed in or not): loading, valid (status, code, date, language, "view PDF" and
"download PDF" links; the PDF is linked, not embedded, because the site CSP allows no frames or objects), invalid,
unavailable (one neutral message), error with retry; Arabic and English, `aria-live` status, the code shown
left-to-right. The trainee's card of an accepted training shows its issued certificate: issue date, Private/Public
badge, the visibility switch (`role="switch"`) with what each choice means, the PDF and the verification page.

**Activation requirements** (none done): apply migrations `CertificateIssuance` and `CertificateVisibility` and the grants
on Neon **before** deploying a Worker with these routes (they read the new columns); everything listed for the issuance
above; the Admin audit entry for publication (C23). (The per-certificate social preview once listed here is not a
requirement: OG-6; the generic preview above replaces it.) For the actual certificate image: migration
`CertificatePreviewImages` and its `ims_app` grants on Neon before the issuer and `ims-api` that use the table (done
2026-12-12, in that order).

## Phase 2H: revocation, correction and reactivation (deployed 2026-12-05, release C; reactivation and corrected PDFs gated)

Migration `CertificateLifecycle` (applied on Neon on 2026-12-05, release C); Worker `features/certificates/management.ts`
(HR routes) and `features/certificates/issuance/correct.ts` (completing a correction; not imported by the deployed
application); frontend `features/hr/CertificatesPage.tsx` (`/hr/certificates`). Replaces the Phase 2F.1 compatibility
review: each "later migration" listed there is this one.

**States and history.** `ck_certificates_status`: Preparing, Valid, Invalid; an Invalid certificate keeps every issuance
column (code, design, language, issuance data, current PDF). `certificate_lifecycle_events` (insert-only, protected,
audited): `Revoked` (the HR and the mandatory reason, 1–2000 characters after trimming), `CorrectionRequested` (the HR),
`Reactivated` (the HR who acted or asked, and the PDF made current). Every PDF ever stored stays in R2 and in
`certificate_pdf_attempts`; a correction never overwrites one (new key, `If-None-Match: *`).

**Who may act (C16, C41, C55, C24).** Only the training's **current responsible HR who holds the HR role now**
(`training_applications.decided_by_id`, replaced by the latest `responsible_hr_changes` row: the AD-64 rule, in SQL as
`ims_certificate_responsible_hr`). The routes take the HR's id from the session only (HR role: the Admin, mentors and
trainees get 403; no id, role or owner is read from the body, query or headers; the action bodies accept no property
but `reason`). Each operation is one SECURITY DEFINER function (fixed search path, EXECUTE for `ims_app` only, not
PUBLIC or `ims_issuer`) that locks the certificate, its training (`FOR SHARE`, against a concurrent appointment, which
takes `FOR NO KEY UPDATE`) and the HR's account (`FOR SHARE`, against a concurrent role change), then checks the
responsible HR inside that transaction. A previous HR after a reassignment, another HR, and an HR who lost the HR role
get the same 404 as an unknown certificate; with no eligible responsible HR, nobody acts. The audit actor must be the
acting HR (audit correctness only: `ims_app` is the shared trust boundary). HR sees the training, the status and the dates,
never the certificate's content: no PDF, preview, grade, comment, design or visibility (C24).

**Revocation (C16, C17, C64).** `POST /api/hr/certificates/:id/revoke {reason}` → `ims_revoke_certificate`: Valid →
Invalid and the `Revoked` event in one transaction; repeated or concurrent requests give one revocation. From the next
request: no PDF for anyone (the trainee included), the public page shows Invalid (code only) for a Public certificate,
and a Private one stays unavailable (C16). The trainee's visibility is kept and cannot be switched while Invalid; the
trainee's list shows the certificate as Invalid.

**Correction (C18, C32–C35, C80).** Two inputs, one workflow, both only while Invalid and only by the current responsible
HR, both recorded as the Phase 2H correction request (`CorrectionRequested`) that the issuance completes:

- **Certificate-only manual corrections (C80, Phase 2H.1).** `POST /api/hr/certificates/:id/corrections` with any of
  exactly seven printed values: `traineeName` (≤ 200), `university` (≤ 200), `field` (≤ 100), `startDate`, `endDate`
  (real calendar dates), `agreedHours` (whole number > 0), `finalMentorName` (≤ 200) — the same limits as the source
  columns; texts kept exactly as typed (any script, mixed directions), only trimmed; any other property (grade, comment,
  code, language, design, visibility, signatory, an HR id…) is refused with 400. `ims_save_certificate_correction`
  (SECURITY DEFINER, `ims_app` only, the same locks and responsible-HR check as the other HR functions) stores one
  insert-only row of `certificate_corrections` per save, with the values it sets (NULL = unchanged): the latest value of
  each counts. The printed period must stay coherent once merged with the saved and authoritative dates. **No
  authoritative record is ever written** (profile, application, assignments, field, R27). Saving renders nothing and
  leaves the certificate Invalid. **Write-only (C24):** neither the original nor the saved values are ever returned; the
  HR list names the corrected values only (`correctedFields`), and the rows are hidden from the Admin audit viewer, which
  shows the correction request event only.
- **Removing a correction (owner approval after Phase 2H.1).** For any value with an active correction, the current
  responsible HR may choose «إلغاء التصحيح والرجوع للقيمة الرسمية» / "Remove correction and use official value":
  `POST /api/hr/certificates/:id/corrections/reset {field}` → `ims_reset_certificate_correction` (same function pattern,
  locks and checks; Invalid only). Append-only: a reset row names the value and sets none (`reset_fields`); no row is
  ever deleted. Each value's state is its **latest operation** by the identity column `sequence` (a saved value, or a
  reset meaning the official value), so an older saved value never becomes active again; the other corrections stay.
  Removing nothing changes nothing (`removed: false`, no row). The printed period must stay coherent after the removal
  (otherwise 400). Like a save, it is a correction request; it renders nothing and the certificate stays Invalid. So HR
  either **replaces** an active correction (a new save) or **removes** it (back to the official value).
- **Regeneration from the current records** (no value typed): `POST /api/hr/certificates/:id/correction`.

The corrected PDF (`correctNextCertificate`) is built from the authoritative records with the saved overrides applied;
the R27 verbal grade and the mentor's comment always come from the submitted evaluation; the certificate's **stored**
design and language are used (never the current template; an uploaded logo only if still the same image, else blocked
`template.logo_changed`). The overrides are part of the snapshot and therefore of its fingerprint: a correction saved
while a PDF is rendered makes that PDF stale (not reactivated; the next run uses the latest values). The completion,
`ims_reactivate_certificate_with_pdf` (`ims_issuer` only, System actor), requires the requesting HR to still be the
current responsible HR; otherwise nothing is reactivated and the new HR decides again; the new PDF becomes current, the
earlier one stays stored (C36). *Known limits (not decided here):* readiness and eligibility still come from the
authoritative records only (a certificate whose authoritative value is missing stays `source.not_ready` even if a
correction supplies it, and after a removal the missing official value is not replaced by anything; corrections never
change eligibility); trainings with a mentor transfer stay blocked (Deferred 6).

**Reactivation (C19, C65).** Without a correction: `POST /api/hr/certificates/:id/reactivate` →
`ims_reactivate_certificate` (Invalid → Valid with the same PDF, after checking that the stored object still has its
recorded size and R2 checksum; refused while the HR's own correction request is pending). With a correction: as above.
Both keep the id, the code, the QR code, the design, the language and the visibility.

**Disabled until decided.** Reactivation answers 503 `certificate.reactivation_disabled` unless the owner decision on the
reactivation e-mail (C20, texts pending) is passed as a dependency (never in a deployed configuration);
`correctNextCertificate` also needs the HR signature decision (C8). Revocation and the correction request are not
gated (no e-mail or signature is involved), but nothing is deployed and no certificate is Valid anywhere.

**Audit (C23).** The Admin audit viewer lists `certificate_lifecycle_events` by kind only ("A certificate was revoked by
its responsible HR", "…correction requested…", "A certificate was reactivated"), with actor and time; the reason, the
certificate, the trainee and any content are never read for the description. The certificate rows stay hidden.
Issuance and publication events for the viewer are not built.

**Tests:** `backend-workers/test/certificate-management.test.ts` (11: responsible HR only, reassignment and a racing
reassignment, role loss, forged ids/headers, reasons, idempotent and concurrent revocation, unchanged source records,
Invalid verification and downloads, correction requests, disabled and activated reactivation, tampered PDF, direct
writes, function grants and hardening, audit privacy), `test/certificate-issuance.test.ts` (6 for the correction:
disabled, original design/language with a corrected source value and a new PDF, reassignment before and during
rendering, 429 and stale source, no issuance over Invalid), `CertificateLifecycleSchemaTests.cs`, frontend HR page and
trainee panel tests.

## Phase 2I: certificate e-mails (implemented and tested locally; delivery disabled, copy is a draft)

**Status.** The four bilingual templates (A ready, B reactivated, C missing personal information, D missing official
information) are **COPY APPROVED BY OWNER — DELIVERY NOT ACTIVATED** (2026-11-30; `CERTIFICATE_EMAIL_TEXTS_STATUS` in
`backend-workers/src/features/certificates/notifications.ts`). Approving the copy is **not** an authorization to send:
sending needs a separate owner authorization. A and C carry the owner's exact replacement sentences (A no longer
assumes the certificate is Private; C no longer promises issuance); B and D are approved unchanged. C links to the
personal-information completion page (owner decision, see "Certificates operational readiness"); the Q34 application
form is not its destination. The dispatcher `deliverCertificateNotifications` returns `disabled` and sends nothing
unless it receives `{ deliveryAuthorized: true }`. Only the scheduled job passes it, and only when
`CERTIFICATE_EMAILS=enabled`, which no committed configuration sets. No reminder e-mail was changed. Migration
`CertificateNotifications` was applied on Neon on 2026-12-05 (release C); delivery stays off.

**Four notices** (table `certificate_notifications`, one row per notice, append-only, audited):

| Kind | Requirement | Recorded by (database trigger, same transaction) | Recipient | Idempotency key |
|---|---|---|---|---|
| `CertificateReady` | C9 | `certificates` Preparing → Valid (only `ims_issue_certificate` can do it) | the trainee | `ready:<certificate>` |
| `CertificateReactivated` | C20 | insert of a `Reactivated` lifecycle event | the trainee | `reactivated:<event>` |
| `MissingPersonalInformation` | C44–C48, C60–C62 | an eligible Preparing certificate with missing `traineeName` or `university` | the trainee | `missing-personal:<certificate>` |
| `MissingOfficialInformation` | C49, C60–C62 | an eligible Preparing certificate with any other missing item | the **current** responsible HR | `missing-official:<certificate>` |

A rolled-back issuance or reactivation records nothing (same transaction). The missing-information notices are
consolidated (one notice lists every missing item of its kind) and recorded once per certificate (`ON CONFLICT DO
NOTHING` on the unique key, safe under concurrent refreshes). The personal/official split is an implementation
proposal for owner review. Revocation and correction requests record no notice.

**Hardening.** The trigger functions are SECURITY DEFINER with a fixed `search_path`, EXECUTE revoked from PUBLIC.
Nobody can insert a notice directly (`ims_app` and `ims_issuer` have no INSERT; the guard refuses an insert that is not
Pending with 0 attempts). The guard also keeps the identity columns immutable, a resolved notice final and the attempt
count non-decreasing. `ims_app` has SELECT and column-level UPDATE of the delivery columns only.

**Delivery (when activated).** The dispatcher claims due Pending notices with `FOR UPDATE SKIP LOCKED` (concurrent
dispatchers never send the same notice twice), re-checks at send time and resolves without sending (`Unsent` with a
reason) when the certificate is no longer Valid (`certificate_not_valid`), nothing recorded is still missing
(`no_longer_missing`; otherwise only the items still missing are listed), there is no current responsible HR
(superseded by Phase 2I.1: it now waits, see below; never the Admin or a previous HR) or the address is unusable (`no_recipient_address`). A claim
takes a 10-minute lease. The send happens outside any transaction through the existing `EmailSender`. Outcomes:
accepted → `Sent`; refused (`FAILED`) → retried 5 min, 15 min, 1 h, 6 h, 24 h after the attempts (AD-60), then
`Failed`; unknown (`UNKNOWN`) → `Uncertain`, never retried automatically (NEW-19 open). A crash between the send and
recording its outcome may resend after the lease: delivery is at-least-once in that case, never exactly-once.

**Content and privacy.** Bilingual in one message, Arabic first (AD-60; there is no stored per-user language
preference, see the open points). Links only to signed-in pages (`/trainee`, `/hr/applications/:id`); never the
verification code, the public verification link, the certificate content, the grade, a PDF or an attachment. Every
value is HTML-escaped. Logs record only the kind, the notice id and the outcome.

**Activation requires:** owner approval of the copy; a decision on the language rule; a trainee profile-completion
destination (none exists; the link goes to `/trainee`); NEW-19; an entry point (Cron) and its schedule; applying the
migration and grants on Neon; and the issuance activation itself (Phase 2F prerequisites).

### Phase 2I.1: missing-information e-mails C and D (owner authorization 2026-11-30; local, delivery still disabled)

**Language (owner decision).** Certificate e-mails stay bilingual, Arabic and English in one message (AD-60). This
resolves, for certificates, the earlier proposal to use the recipient's interface language: no per-user language is
stored or used.

**Verified field classification** (sources: `features/certificates/eligibility.ts`, `domain/certificateEligibility.ts`).

| Group | Item | Source | Who can change it today |
|---|---|---|---|
| A. Personal | `traineeName`, `university` | `trainees.full_name`, `trainees.university` (nullable columns) | **Nobody in the app**: written once by the first application, where both are required; changing a recorded profile is open (Q34). Missing only in legacy or directly edited data |
| B. Training record | `field` | `fields.name` via `training_applications.field_id` (both NOT NULL) | Admin (field name, never blank) |
| B. Training record | `startDate`, `endDate` | earliest assignment start; final assignment end (NOT NULL) | not after the training ended (reopening, AD-63 L9, is not built) |
| B. Training record | `agreedHours` | `training_applications.hours` (NOT NULL, > 0) | nobody after submission |
| B. Training record | `finalMentorName` | `employees.full_name` of the final assignment's mentor (NOT NULL) | not through the app |
| C. Evaluation | `grade` | verbal grade of the submitted R27 evaluation's frozen scores | the final mentor or the current responsible HR, by an R27 correction of the scores (AD-72) |
| C. Evaluation | `mentorComment` | the submitted evaluation's comment | the same evaluators (AD-72; required at submission, AD-71) |

Consequences, verified in code and tests:

- A comment-only evaluation (no active criterion, C3) is eligible **without** a grade; `grade` is never listed for it.
- A missing or unsubmitted evaluation makes the training **ineligible**: no certificate record, so no notice (that is not
  "missing information"; R28 reminders cover the evaluation).
- For an eligible certificate, the schema and the R27 rules make every B and C item present, so D is defensive; it
  can fire only for data changed outside the application.
- **Blocker:** if any A or B item were missing, no existing authorized workflow lets the trainee (A) or HR (B) supply it
  for a Preparing certificate. Nothing was invented: C80 corrections apply to Invalid certificates only.

**Q34 and email C (2026-11-30).** The answered Q34 lets the trainee edit the shared profile (the certificate's name and
university source) only while **none** of their applications is Accepted. A certificate exists only for an accepted
training, so a trainee whose certificate lacks a name or university still has **no** way to complete it: Q34 gives
email C no destination, and it stays undelivered.

**Email C (trainee).** Not delivered: `TRAINEE_PROFILE_COMPLETION_PATH` is `null` because no signed-in page lets a trainee
complete the profile, and `/trainee` cannot edit it. The dispatcher does not claim these notices, so they stay Pending
and untouched, and the template refuses to render without a real completion page. Activation requires that page, which
in turn needs Q34 decided.

**Email D (current responsible HR).** Lists the training-record items and the evaluation items separately. Each group
gets its own wording and its own authorized destination:

- Training record: `/hr/applications/:id`, the HR application view (HR role).
- Final evaluation: `/hr/evaluations/:applicationId`. The API (`/api/evaluations/:id`) allows only the final mentor and the
  current responsible HR. A former HR gets 404, the trainee and the Admin get 403, and a request without a session gets 401.

The e-mail never promises that one page edits everything and never suggests HR edits a grade or comment directly. No
value, grade or comment is shown, only labels.

**No responsible HR.** The notice is no longer closed as `Unsent`. It waits: Pending, no attempt, reason
`awaiting_responsible_hr`, and the dispatcher no longer claims it. Two SECURITY DEFINER triggers make it due again:

- an Admin appointment (`responsible_hr_changes` insert) wakes that training's waiting notices;
- a user gaining the HR role (`employees` role update) wakes all waiting notices.

The dispatcher then re-resolves the current responsible HR and either sends once or waits again. No lost
wake-up: the triggers lock the concerned pending notices until their transaction commits, and the dispatcher skips
locked notices, so an appointment that commits while a dispatcher decides is never missed (tested). It never sends to the
Admin or a previous HR. Waiting is not a reminder: at most one e-mail per notice. If the information was completed in the
meantime, the notice closes `Unsent` (`no_longer_missing`).

**Unchanged:** the A and B e-mails, the append-only table and its guard, recording inside the business transaction, the
idempotency keys, the AD-60 retry of FAILED, and UNKNOWN as Uncertain (NEW-19). `Sent` means the SMTP server accepted
the message, not that it reached the inbox.

**Tests:** `backend-workers/test/certificate-notifications.test.ts` (20), plus the catalog tests (audit protection,
function lists).

## Certificates operational readiness (2026-11-30; deployed 2026-12-05 with release C, nothing activated)

**A/B/D delivery: deployed 2026-12-05 (release C), off** (`CERTIFICATE_EMAILS` absent). `src/scheduled.ts` runs the dispatcher as an independent job on every run
of the **existing** Cron triggers (`5 3,21,22 * * *` and `0 6,7 * * *`: five runs a day; no new trigger, as Workers Free
allows only a few). It does nothing unless all of these hold, and it then opens no database connection:

- `CERTIFICATE_EMAILS=enabled`, set in no committed configuration. Setting it is the owner's separate delivery
  authorization.
- `EVENT_EMAILS=enabled`.
- A configured e-mail provider.
- `TRAINEE_SIGN_IN_LINK_BASE_URL`.

Free-tier safeguards:

- At most `CERTIFICATE_EMAILS_PER_RUN` = 3 notices per run, each one SMTP connection, awaited inside the run.
- Overlapping runs are safe: claims use `SKIP LOCKED` plus a lease.
- A failure of this job never stops the transfer or reminder jobs on the same trigger (`Promise.allSettled`).

**Dispatcher changes:**

- A claimed notice is marked `delivery.in_flight`. If its lease expires without a recorded outcome (the Worker stopped),
  the next run records it `Uncertain` with reason `lease.expired` and never sends it again. Before this change it was
  resent, which retried an uncertain outcome (NEW-19 stays open).
- A sender that is not configured transmits nothing, so it counts as a definite refusal (`FAILED`, AD-60 retries), never
  `Uncertain`.
- C is claimed only while `TRAINEE_PROFILE_COMPLETION_PATH` is set (now `/trainee/profile/complete`; see below).

Tests: `certificate-notifications.test.ts` covers the in-flight state, lease recovery, the unconfigured sender, the job
off by default (and with EVENT_EMAILS off), the per-run limit, overlapping runs of both triggers, and no C.

**C (missing personal information): deployed 2026-12-05, release C (owner decision, 2026-11-30); the notice is recorded, never sent while certificate e-mails are off.** Approved rules:

1. A trainee may fill a genuinely missing full name and/or university, including after HR acceptance. A recorded,
   non-blank value can never be replaced this way.
2. No HR approval: the submitted values become the authoritative personal data, subject to the existing validation and
   readiness checks.
3. The form is available whenever either field is missing, with or without a Preparing certificate, and is hidden when
   both are recorded.

Implementation:

- `POST /api/trainee/profile/complete`, Trainee role, identity from the session only.
  - JSON with only `fullName` and/or `university`; anything else is refused (400).
  - Same validation as the application form: blank or whitespace refused, at most 200 characters.
  - "Missing" means NULL or only whitespace, the certificate-readiness definition.
- One transaction:
  - lock the trainee row;
  - a supplied field that is already recorded refuses the whole request (409 `profile.field_already_set`), so nothing
    is applied partially;
  - write the field;
  - refresh, with the existing `refreshCertificate`, every Preparing certificate of the trainee. It writes only
    Preparing records and never issues, changes visibility or touches PDFs.
- Concurrent completions: exactly one succeeds, the others get 409. Audited by the existing triggers. No new database
  grant.
- **Owner decision (final):** a trainee who never applied gets 409 `profile.not_recorded`. Only the first application records the
  profile (a later application never does, even with a value missing), decided under the trainee-row lock. Their
  profile is recorded whole by the first application, which records it only while the name is missing, so a
  completion before it would make the first application skip the phone, major and study year.
- Page `/trainee/profile/complete`:
  - shows only the missing fields, empty, so no recorded value is shown or offered for replacement;
  - after saving, shows a completed state with a link back to the board.
- The status board shows a prompt with a link while a field is missing. Applications stay as Q34 says (Submitted and
  UnderReview editable; Accepted and Rejected read-only).
- `TRAINEE_PROFILE_COMPLETION_PATH` = `/trainee/profile/complete`, so C is now deliverable by the dispatcher:
  - it lists only the items still missing at delivery;
  - none left: closed `no_longer_missing`.
- Actual sending still needs CERTIFICATE_EMAILS=enabled, which is off everywhere.

**Issuance and reactivation:** see the open points.

- The pipelines are implemented and tested:
  - claim with an advisory-lock rendering slot and the 10 s Quick Action spacing;
  - Browser Run render;
  - private R2 storage with checksum verification before and at issuance;
  - snapshot fingerprint against stale data;
  - `ims_issue_certificate` / `ims_reactivate_certificate_with_pdf` callable only by `ims_issuer`.
- They stay disabled by their gates:
  - `ISSUANCE_OPEN_DECISIONS`: `hrSignature` (C8, not built) and `certificateReadyEmail` (copy approved, delivery not
    authorized).
  - `CORRECTION_OPEN_DECISIONS` and HR reactivation: `hrSignature` and `reactivationEmail` (C20, the same).
- No entry point is wired: no Cron, no route, no Browser Run binding, no `ims_issuer` credential. It cannot honestly be
  activated before C8.

## Issuance and reactivation: operational integration (2026-11-30; local, nothing activated)

**1. Implemented and tested.**

The pipelines (unchanged; see Phases 2F, 2F.1, 2H and 2H.1 and their tests) cover:

- the claim through an advisory-lock rendering slot, with a 15-minute lease and 10 s Quick Action spacing;
- one Browser Run request per run (30 s render timeout; 429 and 5xx retryable);
- private R2 storage under a reserved key that is never overwritten, verified after upload and again before the
  transition;
- the snapshot fingerprint against stale data;
- `ims_issue_certificate` and `ims_reactivate_certificate_with_pdf`, callable by `ims_issuer` only;
- the Ready and Reactivated notices, recorded by database triggers in the same transaction (never SMTP);
- failures resolved on the attempt; a stopped run resolved as `lease.expired`.

New:

- **`features/certificates/activation.ts`**: the fail-closed gates in one place. **All** must hold:
  - `hrSignature`: C8. A **code constant** (`HR_SIGNATURE_IMPLEMENTED`), not a setting: true since the owner's final
    C8 review (2026-12-06). It opens nothing by itself; the switches below stay off by default.
  - `certificateEmails`: CERTIFICATE_EMAILS and EVENT_EMAILS enabled.
  - `operatorAuthorization`: `CERTIFICATE_OPERATIONS=enabled`.
  - `issuerCredential`: the `ISSUER_DATABASE_URL` secret, distinct from DATABASE_URL.
  - `browserBinding`: `BROWSER`.
  - `certificateBucket`: `FILES`.
- **`issuance/operations.ts` (`runCertificateOperations`)**: the operational entry point.
  - When refused, it returns the missing prerequisite names before any database connection, R2 access or Browser Run
    request.
  - When every gate holds, it runs at most one correction then at most one issuance per run (correction first since
    Phase 5.3-G7 / WP3; see *Issuance candidate selection*), with `ims_app` for the claim and `ims_issuer` for the
    transition.
- **The HR reactivation without a correction** (`POST /api/hr/certificates/:id/reactivate`, in `ims-api`) reads the
  shared gates when no test activation is injected: C8, e-mail delivery (C20) and `CERTIFICATE_OPERATIONS`. It needs
  no issuer credential or Browser Run, because it runs through the `ims_app` lifecycle function. It stays refused (503)
  in every configuration.

**2. Blocked by C8 and C20.**

- Issuance, correction with a new PDF and reactivation are all unreachable: C8 is not built.
- C20 (and C9) also need the e-mail delivery authorization.
- `runCertificateOperations` is called only by the dedicated issuer Worker (below), never by `ims-api`. Its "all gates
  hold" branch is deliberately untested: no bypass of C8 exists, not even for tests. The pipelines themselves are tested
  directly.

**3. Local-only configuration.**

- `ims-api` declares only `CERTIFICATE_OPERATIONS` in its `Bindings` type. `ISSUER_DATABASE_URL` and `BROWSER` belong
  to the dedicated issuer Worker's environment (`IssuerEnv`, `src/issuer.ts`) alone. Neither `wrangler.jsonc` nor
  `wrangler.issuer.jsonc` sets any of them (tested).
- The local tests inject a disposable `ims_issuer` connection.

To verify the issuer locally (disposable database only):

1. Create the role as in `scripts/ims-issuer-grants.sql` (header).
2. Run that file as the schema owner.
3. Confirm with the tests "ims_issuer: exactly the privileges of the issuance transaction" and "function privileges"
   that:
   - `ims_app` cannot execute `ims_issue_certificate` / `ims_reactivate_certificate_with_pdf`;
   - `ims_issuer` cannot run the HR lifecycle functions;
   - neither role is a member of the other.
4. Never put the credential in a tracked file or in the frontend.

**4. Production prerequisites.**

- C8, built and approved.
- E-mail delivery authorization (CERTIFICATE_EMAILS).
- The migrations of Phases 2B–2I and the `ims_app` and `ims_issuer` grants applied on Neon.
- The `ims_issuer` role and its generated credential, set as a Worker secret.
- The Browser Run binding.
- `CERTIFICATE_OPERATIONS=enabled`.
- An entry point decided by the owner (below).
- A live CPU measurement of a complete issuance.

**5. Open decisions.**

- **Scheduling and placement: decided (owner, 2026-11-30, option A); implemented locally, not deployed.** See
  "Dedicated issuer Worker" below.
- Retention of `Unreferenced` objects.
- NEW-19.

**6. Workers Free limits.**

- 10 ms CPU per invocation: the cold render can exceed it (Phase 2E.2), which still needs a live measurement.
- One Browser Run Quick Action per 10 s, and the Browser Run free allowance.
- Each run processes one certificate per pipeline.
- What cannot be validated locally: the real Browser Run (mocked in the tests), real R2 consistency, and CPU in
  production.

## Dedicated issuer Worker `ims-certificate-issuer` (owner decision, option A, 2026-11-30; local, not deployed)

**Architecture.** A separate Cloudflare Worker (Workers Free).

- Entry `backend-workers/src/issuer.ts`, configuration `backend-workers/wrangler.issuer.jsonc`, build output
  `dist-issuer/` (git-ignored).
- **Scheduled only.** No route, workers.dev or preview URL; any request gets an empty 404.
- It reuses the existing modules: `runCertificateOperations` → `issueNextCertificate` / `correctNextCertificate`, the
  snapshot, the shared renderer, Browser Run, private R2 with SHA-256 verification, the advisory-lock slot and lease,
  and the source fingerprint. No business logic is duplicated.
- The HR correction workflow (request, C80 saves and resets) stays in `ims-api`. The issuer only completes a correction
  the responsible HR requested. It never reactivates an Invalid certificate on its own; reactivation without a
  correction is the HR action in `ims-api`.

**Credential isolation (Phase 2F.1, preserved).**

- **`ims-certificate-issuer`** holds two secrets:
  - `DATABASE_URL` (`ims_app`: claims and failure records);
  - `ISSUER_DATABASE_URL` (`ims_issuer`: the final transition only).

  They are separate connections; never an owner or administrator credential.
- **`ims-api`** never has `ISSUER_DATABASE_URL`, a Browser Run binding or the renderer:
  - its `Bindings` type no longer declares them;
  - `wrangler.jsonc` has none (tested);
  - its bundle contains none of the pipeline (`npm run build` checked: no `issueNextCertificate`,
    `renderToStaticMarkup`, `quickAction` or `ISSUER_DATABASE_URL`).
- The HR reactivation gate in `ims-api` needs only C8, e-mail delivery and `CERTIFICATE_OPERATIONS`. It runs through
  the `ims_app` lifecycle function, which needs no issuer credential.

**Schedule and limits.**

- The same five daily invocations as `ims-api`, as two cron expressions **in the issuer's own configuration**:
  - `5 3,21,22 * * *`: 03:05, 21:05 and 22:05 UTC;
  - `0 6,7 * * *`: 06:00 and 07:00 UTC.

  No hourly schedule; `ims-api`'s triggers are unchanged.
- Each invocation: at most one issuance and one pending corrected-PDF completion.
- **Theoretical maximum** of 5 issuances and 5 corrections a day, **not a guarantee**. The 10 s Quick Action spacing
  usually moves the correction to a later invocation; Browser Run 429 or 5xx, a quota limit or a CPU overrun postpone
  work to the next invocation.
- An unknown cron runs nothing. Transfers, reminders and certificate e-mails are unaffected (different Worker).

**Renderer resolution.**

- `wrangler.issuer.jsonc` sets `alias` `@ims/certificate-renderer` → the frontend's `renderCertificateMarkup.ts`.
  React and `react-dom/server` resolve from `frontend/node_modules` (the frontend's `npm ci` is required before the
  build).
- The fonts and the default logo are bundled (`pdf/bundled`).
- **JSX (fixed 2026-12-01).** The renderer's `CertificateView.tsx` is compiled with the automatic JSX runtime through
  `tsconfig.issuer.json` (`wrangler.issuer.jsonc` `tsconfig`; the Worker settings plus `jsx: react-jsx`, and
  `alwaysStrict: false` so CommonJS packages such as `pg` are bundled exactly as before). Without it, esbuild read
  `frontend/tsconfig.json` (no compilerOptions; it does not follow the referenced `tsconfig.app.json`), emitted
  `React.createElement` with no `React` in scope, and the first PDF would have failed with `ReferenceError: React is
  not defined`. The Vitest configuration forces the automatic runtime, so the tests did not show it; it was found by
  running the real renderer with Browser Run.
- `npm run build:issuer` = the dry run, then `scripts/check-issuer-bundle.mjs` on the **built** bundle (offline, about
  2 s): no `React.createElement` without `React`, the automatic runtime present; the bundle run unchanged in workerd
  (Miniflare, the issuer's compatibility date and flags): module initialisation, the empty 404, a scheduled run refused
  for `hrSignature`; and a synthetic certificate rendered to HTML by the bundle's own renderer (a copy with one appended
  test-only `export` line; the emitted code is byte-identical). The build fails if any of it fails.
- Size: 3,185 KiB (gzip 1,860 KiB; Workers limit: 64 MiB uncompressed, no compressed limit). `ims-api` is unchanged
  (1,065 KiB, gzip 238 KiB) and contains no renderer.
- **Verified with the real Browser Run (2026-12-01, local only, nothing deployed):** the built bundle, run without
  rebundling (`wrangler dev`, `no_bundle`, a remote `BROWSER` binding, a test-only harness outside the repository),
  rendered 12 synthetic certificates (Classic, Modern, Elegant × portrait, landscape × Arabic, English) with its own
  renderer and Browser Run adapter: one A4 page each in the right orientation, 93 to 124 KB, the HR signature, the QR
  code apart from it, the logo and the embedded fonts (checked with PDF.js, and visually). No database, R2, issuance
  function or certificate record was used. Production CPU time is still not measured (no Worker was deployed).

**Activation (fail closed, in code).** Refused before any database, R2 or Browser Run access unless all of these hold:

- the HR signature: C8, the code constant `HR_SIGNATURE_IMPLEMENTED` (true since 2026-12-06; not a setting);
- `CERTIFICATE_EMAILS=enabled` and `EVENT_EMAILS=enabled`, as on `ims-api`;
- `CERTIFICATE_OPERATIONS=enabled`;
- `DATABASE_URL`;
- `ISSUER_DATABASE_URL`, distinct from `DATABASE_URL`;
- the `BROWSER` and `FILES` bindings.

None of the three variables is set in the configuration. Logs carry outcome and prerequisite names only. C20 is
preserved.

**Local build and test.**

```bash
cd frontend && npm ci                # React for the shared renderer
cd ../backend-workers
npm run build:issuer                 # dry run of ims-certificate-issuer -> dist-issuer/, then the bundle check
npm run build                        # dry run of ims-api (no pipeline)
npx vitest --run test/certificate-operations.test.ts test/certificate-issuance.test.ts
```

**Future deployment checklist** (each step needs separate owner authorization; only the migrations and `ims_app`
grants of step 3 are done, 2026-12-05, release C):

1. C8 built and approved; `HR_SIGNATURE_IMPLEMENTED` set true in reviewed code (done locally 2026-12-06; commit
   pending).
2. Certificate e-mail delivery authorized (`CERTIFICATE_EMAILS`) on `ims-api`, and the same values on the issuer.
3. The Phase 2B–2I migrations and the `ims_app` grants applied on Neon; the `ims_issuer` role created
   (`scripts/ims-issuer-grants.sql`) with a generated password.
4. Issuer secrets set with `wrangler secret put --config wrangler.issuer.jsonc`: DATABASE_URL (`ims_app`) and
   ISSUER_DATABASE_URL (`ims_issuer`). Never in a file; never on `ims-api`.
5. Deploy `ims-certificate-issuer` (this registers its two cron triggers) and confirm the Browser Run binding on the
   Free plan.
6. Set `CERTIFICATE_OPERATIONS=enabled` on the issuer.
7. Monitor the first runs: `Certificate operations run` logs and CPU time.

*Observed on 2026-12-12 (read-only; the records of these steps are not in these documents):* steps 1 to 6 are done.
- C8: `ee375cc`.
- `CERTIFICATE_EMAILS` set on `ims-api` and on the issuer.
- The `ims_issuer` role exists.
- The issuer secrets are set; `ims-certificate-issuer` was uploaded on 2026-12-06 and made active by 2026-12-07
  (`37d57cc4`).

The runs since: 30 scheduled runs from 2026-12-07 to 2026-12-12, all `success` in analytics. The issuance run of
2026-12-10 22:05 UTC measured 275.8 ms CPU and 14.7 s wall, without `exceededCpu`, above the nominal 10 ms. The logs
were not read (403). Since 2026-12-12 22:33 UTC the issuer runs `4f9a1a8a` (preview images).

**Cloudflare Free limits.** These come from Cloudflare's documentation as known at writing; **not verified on this
account**.

- **Cron Triggers:** a per-account limit (5 on Free). `ims-api` 2 plus the issuer 2 makes 4.
- **Script size:** 64 MiB uncompressed; no compressed limit (Workers documentation, checked 2026-12-01). The issuer is
  about 3.1 MiB (1.86 MB gzip).
- **CPU:** 10 ms per invocation. The renderer's cold start can exceed it (Phase 2E.2); a live measurement is
  required.
- **Browser Run:** the Free allowance, and one Quick Action per 10 s.
- **Not validated locally:** live Browser Run (mocked in the tests), R2 consistency, and CPU and memory in production.

## C8: the responsible HR's signature (owner approval 2026-11-30; upload page deployed 2026-12-05, gate still closed)

**Approved approach.** An HR user uploads an image of their signature from their own IMS account (the HR area,
`/hr/signature`). The issuance prints the signature of the training's responsible HR, and it stays historically fixed at
issuance. There is no external digital-signature service.

**Upload (own account only).**

- Routes (`features/certificates/signatures.ts`, policy `HR`, the id from the session only):
  - `GET /api/hr/signature`: status (type, size, dimensions, time; no id, hash or key);
  - `GET /api/hr/signature/image`: the HR user's own current image (`private, no-store`, `nosniff`, sandbox CSP);
  - `PUT /api/hr/signature`: the raw image.
- Admin, mentors and trainees: 403. Signed out: 401. No route takes another user's id.
- **Validation from the bytes** (`domain/signatureImage.ts`):
  - format: **PNG only** for a new version (D2 final; JPEG and WebP are converted in the browser, see below). No
    SVG, GIF or URL. The renderer still embeds earlier JPEG or WebP versions.
  - size and dimensions: at most 512 KB, 16 to 4096 pixels on each side and at most 2,000,000 pixels, from the header.
  - type: the declared type must be `image/png` and match the file signature.
  - structure, walked end to end, so corrupted, truncated, padded or trailing-data files are refused: every chunk
    CRC, then IHDR, IDAT and IEND; then the complete decoding below.

**Storage: immutable versions in the private database.**

- Table `hr_signatures` (migration `HrSignatures`): one row per upload, with the employee, the image (bytea), type,
  SHA-256, size, dimensions and upload time.
- The current signature is the HR user's latest row. A replacement is a new row: **no version is ever changed or
  deleted**.
  - The guard refuses every UPDATE (owner included). The no-delete triggers refuse DELETE and TRUNCATE.
  - An insert is accepted only from a Staff actor who is that same employee and holds the HR role now, with a SHA-256
    equal to the bytes.
- Like the template images, it is stored in the private database, not R2:
  - no public URL and no object key to guess or overwrite;
  - the existing audit trigger records only the size and hash of a bytea column, never the bytes;
  - foreign keys keep every version a certificate references.
- Grants (D1 least privilege; see "C8 final decisions" for the effective access per actor):
  - `ims_app`: INSERT, and SELECT on the **metadata columns only** (never `image`); EXECUTE on
    `ims_hr_signature_own_image()`. No UPDATE or DELETE.
  - `ims_issuer`: SELECT on the metadata columns only, and on `responsible_hr_changes`; EXECUTE on
    `ims_certificate_signature_image(certificate, version)`.

**Signatory fixed at issuance (C8, C41).**

- `certificates.signatory_hr_id` and `signature_id` are NULL while Preparing and required once issued
  (`ck_certificates_issuance`).
- A composite foreign key `(signature_id, signatory_hr_id)` → `hr_signatures(id, employee_id)` makes the version always
  belong to the signatory.
- Both are written only by `ims_issue_certificate` and are immutable afterwards (the certificates guard compares the
  whole issued row).
- **Issuance:** the snapshot takes the training's current responsible HR (AD-64, HR role now) and their latest version.
  - The signatory, the version and its hash are part of the fingerprint.
  - `ims_issue_certificate(…, p_signatory_hr_id, p_signature_id)` re-checks, under a per-HR advisory lock shared with
    the upload guard, that the signatory is still the current responsible HR and the version is still their latest.
    Otherwise it returns `signatory_invalid` / `signature_invalid`, the PDF is stale and the next run renders it again.
  - Blocked (never issued, never a default or another HR's signature):
    - `signature.no_responsible_hr`: nobody responsible holds the HR role now;
    - `signature.missing`: that HR has not uploaded a signature.
- **After a replacement:** issued certificates keep their version. Only later issuances use the new one.
- **After a reassignment:** the certificate keeps its historical signatory. The new HR manages it (revoke, correction
  request, reactivation; C41 and C55), but their signature never replaces the issued one.
- **Reactivation without a correction:** the same verified PDF, so the same signature.
- **Correction (new PDF):** rendered with the certificate's **historical** signatory and version (`StoredDesign`), never
  the current HR's or the latest upload. An unreadable version blocks it (`signature.unavailable`, fail closed). C80
  corrections, resets, the code and QR, design, language, visibility and the PDF history are unchanged.

**C8 template decisions (owner, 2026-11-30; implemented locally).**

1. The actual HR signature is **mandatory and always visible** on newly issued certificates and regenerated corrected
   PDFs.
2. The Admin can no longer upload, replace, select or configure a generic signature image. The Admin still sets the
   signature's **size and place**.

Implementation:

- **Settings:** `signature` is `{ size, position }`; there is no visibility setting.
  - An Admin request with `signature.visible: false` is refused (400 `certificate.signature_required`); `true` from an
    older client is accepted and not stored.
  - A stored legacy `visible` (template or a certificate's design) is read and ignored, so the signature is always
    drawn; the stored data is not rewritten.
  - The signature and the QR code still need different places. A legacy template whose formerly hidden signature
    shares the QR code's place is returned unchanged and **blocks** issuance and corrections
    (`template.signature_conflict`). Nothing is moved silently; the Admin chooses another place, which the editor
    asks for.
- **API:** the `…/signature` routes (GET, PUT, DELETE) are removed (404). A staged `images.signature` is refused (400).
  The template response no longer reports a signature image. A legacy generic image stays in its columns, unused and
  never deleted.
- **Renderer:**
  - `CertificateView` always draws the signature at its place: the certificate's HR signature image or, in the template
    preview only, a neutral "HR Signature" / «توقيع الموارد البشرية» placeholder.
  - The PDF snapshot requires a signature image (`snapshot.invalid` otherwise), so no PDF is ever rendered unsigned.
  - The issuance and correction pipelines supply only the HR signature version bound to the certificate (never the
    template image).
- **Editor:** the signature section shows a hint and the size and place controls only (no switch, no upload). The Admin
  Preview Mode store follows the same rules.

**C8 final decisions (owner, 2026-11-30; implemented locally).**

- **D1, storage: private Neon PostgreSQL** (`hr_signatures`), subject to a least-privilege review.
  - Finding: `ims_app` and `ims_issuer` had table-wide SELECT, so any query on the general API role (a bug, an
    injection, a future report) could read every HR user's signature bytes. Fixed:
    - both roles keep SELECT on the **metadata columns only** (`id, employee_id, content_type, sha256, size_bytes,
      width, height, uploaded_at`), never `image` (`REVOKE` makes an earlier table-wide grant go away);
    - the bytes are read only through two SECURITY DEFINER functions (fixed `search_path`, EXECUTE revoked from
      PUBLIC) that choose the row themselves:
      - `ims_hr_signature_own_image()` (`ims_app` only): the latest version of the session's Staff actor, who must hold
        the HR role now. There is no parameter, so no other user's id can be asked for.
      - `ims_certificate_signature_image(certificate, version)` (`ims_issuer` only, checked again by role membership):
        the bytes of that version only while the certificate has an active claim (a Pending PDF attempt) and the
        version is the current responsible HR's latest (Preparing), or the certificate's own historical version with a
        correction requested (Invalid). Anything else returns no row.
  - The pipelines build the snapshot from the metadata (the version's hash is in the fingerprint). They read the bytes
    through the issuance role just before rendering (`withSignatureImage`), check them against that hash, and never
    render without them. A failure resolves the claim, and no object is written.
  - RLS is not used: the column privileges and the functions are the boundary.
  - **Limit:** `ims_app` is shared by every request, and the actor setting is written by the application. A fully
    compromised `ims_app` session can still set itself as an HR actor and read that HR's current image. It can no
    longer read the table or a historical version.
  - Effective access:

    | Actor | Own current image | Another HR's image | Metadata |
    |---|---|---|---|
    | HR user (API) | yes (`GET /api/hr/signature/image`) | no | own status only |
    | Admin, mentor, trainee (API) | no: 403 | no: 403 | no |
    | `ims_app` (SQL) | via the function, as the session's HR actor | no | yes |
    | `ims_issuer` (SQL) | no | only the exact version of an active claim or correction | yes |

- **D2, files:** PNG, JPEG or WebP may be picked; the server stores PNG only; at most 512 KB; 16 to 4096 pixels on
  each side; at most 2,000,000 pixels; no SVG, GIF or URL. Plus
  **decoding**, before a version is stored:
  - A PNG is fully decoded:
    - the image data are inflated by the Workers runtime's own `DecompressionStream`, with the zlib checksum verified;
    - the output is bounded by the dimensions and must be exactly the expected scanlines with valid filter bytes;
    - unsupported variants are refused: interlaced, 16-bit, or a palette without PLTE;
    - at most 2,000,000 pixels, refused before inflating (decompression bombs).
  - **PNG only on the server (D2 final, owner 2026-11-30).** `PUT /api/hr/signature` answers 415 for any other
    declared type, and the bytes must be a PNG (a JPEG, WebP, SVG or GIF declared as PNG is refused). The database
    guard refuses a new version that is not `image/png` (`hr_signatures_png_only`), whatever the caller.
  - **Browser conversion** (`frontend/src/features/hr/signatureFile.ts`): the HR user may pick a PNG, JPEG or WebP.
    The format is read from the bytes; the dimensions are read from the header and checked **before** decoding or
    allocating a canvas. A PNG is uploaded unchanged, after the page checks its chunk structure as the server does (IHDR
    first, an IDAT, every chunk CRC, IEND last, nothing after; browsers' decoders differ here, Firefox decodes a truncated
    PNG) and the browser decodes it once to check it (a PNG it cannot decode, or whose decoded size differs from its
    header, is not sent). A JPEG or WebP is decoded by `createImageBitmap` (EXIF
    orientation applied, alpha not premultiplied), drawn 1:1 on a canvas of the decoded size and exported as PNG; the
    decoded size and the PNG produced (type, size ≤ 512 KB, IHDR dimensions) are checked again. The bitmap and canvas
    are released in every case. A failed conversion sends no request and leaves the current signature as it was; the
    button is disabled while preparing and uploading. Nothing is fetched or stored locally. The server never trusts
    this conversion.
  - **Historical versions:** earlier JPEG or WebP versions are neither deleted nor invalidated. The column check still
    allows them, certificates keep their bound version, and the PDF snapshot prints them (tested).
  - Not verified: real browser decoding (the frontend tests mock `createImageBitmap` and the canvas, which jsdom lacks).
  - The bytes are stored **unchanged**, never re-encoded: the signature prints exactly as uploaded, and its hash
    identifies that exact file.
  - The CPU cost of inflating a large PNG in production is not measured (local runtime only).
- **D3, missing signature:** a warning in the HR area only:
  - an accessible banner above the HR pages with a link to `/hr/signature`;
  - read from the HR user's own status on entering the area, on navigation inside it, and after an upload;
  - gone once an upload is confirmed;
  - no e-mail, notification record, reminder or Cron.

  Issuance stays blocked for that HR user's trainings (`signature.missing`), with no fallback signature.

**Gate.** `HR_SIGNATURE_IMPLEMENTED` is **true** since the owner's final C8 review (2026-12-06), and
`ISSUANCE_OPEN_DECISIONS` / `CORRECTION_OPEN_DECISIONS` still list `hrSignature` (the operations entry point passes
it). Nothing is activated by it. Every other activation prerequisite is unchanged (CERTIFICATE_EMAILS, EVENT_EMAILS, CERTIFICATE_OPERATIONS, the issuer credential, Browser Run, R2, the
migrations and grants, and the owner's authorization).

**Tests.**

- `test/signature-image.test.ts`: PNG only (JPEG, WebP, SVG, GIF refused, also declared as PNG), chunk CRC,
  truncation, trailing data, checksum and filter errors, unsupported variants, dimensions, pixels and size, bounded
  decompression.
- `test/hr-signatures.test.ts`: own account only, the role matrix, database enforcement under real roles, immutable
  versions, audit without bytes.
- `test/certificate-issuance.test.ts` (C8):
  - a missing signature blocks issuance; no responsible HR blocks it;
  - the latest version is printed and recorded;
  - a new version or reassignment during rendering makes the PDF stale;
  - the historical signatory and version survive a new version, a reassignment, revocation and a correction, and the
    earlier PDF is kept;
  - the database checks hold.
- `test/certificate-issuance.test.ts` (failure classification): a failed signature read and a version replaced before
  the read are `Failed` (nothing written), and the retry issues once; a historical JPEG version still prints.
- Frontend: `src/features/hr/signature.test.tsx` and `signatureFile.test.tsx` (conversion, limits, failures, one PNG
  request; browser features mocked).

**Failure classification review (2026-11-30).** An attempt is `Failed` when no R2 object was written and
`Unreferenced` when one may exist. A failure to read the bound signature (a read error, or the version no longer
current) happens before the browser renders and before any upload, but was recorded as `Unreferenced`. It is now
`Failed` (`issuance.failed` or `source.stale`), in issuance and in correction, with no new status or reason code and no
schema change. Lease expiry and failures after the upload stay `Unreferenced`; the retry rules and the deferred cleanup
policy for unreferenced objects are unchanged.

**Production rollout prerequisites.**

- Migration `HrSignatures` and the updated `ims_app` grants: **applied on Neon on 2026-12-05 (release C)**. The
  `ims_issuer` grants (the new function signature) still wait for the role, under separate authorization.
- Every responsible HR uploads a signature before their trainings can be issued.
- The owner's review of this implementation, then `HR_SIGNATURE_IMPLEMENTED = true` in reviewed code: done locally
  (2026-12-06), not yet committed or deployed.
- The rest of the activation checklist above.

## C8 hardening: signature rendering and PDF identity (Phases 5.1.1 to 5.1.2; local only, not deployed)

**Status.** Implemented and tested locally (2026-12-05/06), not deployed: production `ims-api` (`f40434fc`) does not
contain it, and nothing here changes a lifecycle rule, a status, a permission, the schema, the grants, eligibility, the
template design or the notifications. `CERTIFICATE_OPERATIONS` and
`CERTIFICATE_EMAILS` absent, the issuer Worker not deployed, `ims_issuer` not created: C8 and the issuance stay
disabled until separately authorized. *(Status as of 2026-12-06. Observed on 2026-12-12: this hardening is in every
deployed version; the issuer is active since 2026-12-07 and the first certificate was issued on 2026-12-10; see the
current status at the top of this file.)*

**Why.** A review (Phase 5.1) found that a PNG with an unknown critical chunk passed the upload check, Chrome could not
decode it, the page was still marked ready, and the PDF (logo only) passed the PDF check: a certificate could have been
issued **without a visible signature** (M1). An animated PNG was also accepted (L1). The first identity check (5.1.1-B)
then accepted an **opaque** signature's same-size substitute, a blank white image included (F1, found in review).

**Protections, in layers.**

1. **The signature's bytes.** The issuance reads the exact version bound to the certificate through
   `ims_certificate_signature_image` and checks it against the version's SHA-256 (`withSignatureImage`, unchanged).
2. **The upload (server-side, authoritative; `domain/signatureImage.ts`).** On top of D2: an unknown critical chunk and
   the APNG chunks (`acTL`, `fcTL`, `fdAT`) are refused (`signature.unsupported_image`); a chunk type must be four letters;
   IHDR once and first; at most one PLTE, never in a grey image (`signature.invalid_image`). A direct `PUT` bypassing the
   HR page is refused the same way. Ordinary ancillary chunks are still accepted. The frontend conversion is unchanged.
3. **The page (`frontend/src/features/admin/certificate/ready.ts`, serialized into the PDF page script).** After the
   fonts, every image must decode (`HTMLImageElement.decode()`, already decoded images included) with a natural size
   above zero, and exactly one HR signature (`img[data-certificate-signature]`) must be laid out visibly inside the
   certificate. Otherwise the page removes the certificate and sets `data-render-failed` (`signature-missing`,
   `image-decode-failed`, `image-timeout` after 20 s, `signature-not-rendered`); Browser Run waits for
   `body[data-ready], body[data-render-failed]`, so a failure is fast and its blank PDF is refused below. The function has
   no named inner function (a bundler's `__name` helper would not exist in the page); `scripts/check-issuer-bundle.mjs`
   checks the built script for bundler helpers.
4. **The PDF (`pdf/pdfCheck.ts`, `pdf/pdfImages.ts`, `pdf/pngPixels.ts`, `pdf/imageSize.ts`).**
   - **Structure (F2):** objects are read only at the offsets of the classic cross-reference table (never by searching
     the text, so bytes inside a stream are never taken for an object); each stream's direct `/Length` must end at an
     end-of-line and `endstream`. Page count, page size and fonts come from the parsed objects. An xref stream, an
     object stream, an incremental update (`/Prev`) or an indirect length is refused as unsupported.
   - **Drawn and visible:** only images actually drawn (`Do`, Form XObjects included) count, placed by their transforms
     (`q`, `Q`, `cm`), inside the page, at least 1 pt wide and high, with a fill opacity above 0.
   - **Identity (F1):** for a PNG, the drawn image's pixels must equal the signature's: the alpha exactly, and each
     visible pixel's colour within `ceil(127.5 / alpha) + 1` (the rounding of premultiplied alpha; an opaque pixel within
     2); no proportion of pixels may differ. Measured with Chrome 158 and on Browser Run's PDFs: Chrome writes a PNG's
     pixels unchanged (no colour management even with gAMA, sRGB or an ICC profile) and its alpha unchanged. A JPEG
     (historical version) must be drawn with its exact bytes (SHA-256). A signature with no visible pixel (alpha 0
     everywhere) is refused. A drawn image whose display cannot be read exactly (a `/Decode` array, or a referenced SMask
     that is missing, not Flate-compressed or unreadable) is not trusted. A historical WebP version (none can exist in
     production) is checked structurally only (drawn, visible, its size).
   - **Bounded decompression (F3):** every inflation stops as soon as its limit would be passed (no larger buffer is
     ever held): a content stream 1 MiB (a real certificate page measured about 20 KB), all of a page's content
     streams 4 MiB together, an image's colour exactly width × height × 3 at most and its SMask exactly width × height,
     an image decoded only within 2,000,000 pixels (checked before inflating), at most 100,000 objects.
5. **The lifecycle.** Any of these failures is `pdf.invalid` (not retryable): the certificate stays Preparing (or
   Invalid for a correction), no PDF is kept as issued, no CertificateReady notice is recorded, the bound signature
   version is unchanged; the next run renders again under the normal claim rules. No new status or rule.

**Evidence.**

- *Local (2026-12-06):* Worker tests (Vitest in the Workers runtime, disposable PostgreSQL, `--maxWorkers=2`), including
  issuance and correction integration tests for an unsigned PDF, a same-size substitute and an opaque signature's
  blank or different substitute; frontend tests (jsdom: the readiness logic with stubbed decoding); the issuer build and
  its bundle check; a local real-Chrome regression through the built issuer bundle (valid opaque, transparent, grey,
  palette, colour-managed, large and historical JPEG signatures accepted; substitutes, missing or broken signatures,
  the M1 payload, a malformed object, a wrong stream length refused; object-like bytes inside a real font stream
  ignored). Controlled mutations confirmed the tests catch the old faulty comparisons.
- *Real Cloudflare Browser Run, REST Quick Action (`/browser-rendering/pdf`), 2026-12-06, six synthetic requests, after
  the F1–F3 fixes:* a valid opaque signature accepted; a valid transparent signature accepted; a different opaque
  signature of the same size refused; an all-white image of the same size refused; the M1 payload refused (blank page);
  a valid 2000 × 600 signature accepted. The returned PDFs had a classic cross-reference table, direct lengths, no object
  or xref streams, content streams of about 20 KB. Re-checked offline with the final code: consistent. These are results
  of that authorized phase, not of a later rerun.

**Limits (not verified, or not guaranteed).**

- The issuer's actual Browser Run **binding** path (`env.BROWSER.quickAction`) has **not** been retested; the REST call
  takes `cacheTTL` as a query parameter, the binding's typed options include it.
- The issuer Worker's real **CPU** on Workers Free has **not** been measured; the local check takes about 10–25 ms (wall,
  workerd) for an ordinary signature and about 90–100 ms for a 2000 × 600 one.
- This is not a visual verification of the whole printed page: an element drawn over the signature, or clipping other
  than the page's edge, is not detected.
- Displayed colour is guaranteed only as Chrome writes it today (no colour management); a browser that started
  converting colours would make the check refuse (fail closed), not accept.
- A visually blank but opaque signature (for example white on white) is not refused: an open policy question.
- A change of browser or PDF output (an xref stream, an object stream) would make the check refuse (fail closed).

## Issuance candidate selection (Phase 5.3-G, WP1 and WP2; local, not deployed)

Owner decisions G4-D1 and G4-D10 (WP1, defect F-01) and G5C option B (WP2, defect F-02), for ProGineer's expected scale
(fewer than 25 certificates waiting at a time). Implemented in `claimWindow` (`issuance/issue.ts`); tests in
`backend-workers/test/certificate-issuer-liveness.test.ts`.

- **The window stays 25** Preparing records per claim (`CANDIDATES`), locked with `FOR UPDATE SKIP LOCKED` and refreshed
  from their sources, as before. It is chosen and ordered by:
  1. **apparently issuable first** (`APPARENTLY_ISSUABLE`): stored readiness (eligible, nothing missing), a current
     responsible HR who still holds the HR role and has a signature, and no recorded mentor transfer;
  2. **then WP1**: a record never attempted before one already attempted, and the least recently attempted first
     (from `certificate_pdf_attempts`; no new state);
  3. then the oldest record, then its id.
- **A hint, never an authorization.** The snapshot and the PDF checks stay mandatory: an apparently issuable record the
  snapshot blocks is skipped as before. Nothing is excluded, marked failed or deleted: the other records fill the rest
  of the window and wait. No retry ceiling, no backoff, no quarantine, no migration.
- **Not a universal guarantee.** The owner accepted two residual risks (G5C), characterized by tests WP2-T9 and WP2-T10:
  - **R1:** 25 or more apparently issuable records that the snapshot blocks for a reason the SQL does not check (a stored
    mentor comment over 300 characters, a template block) fill the window; a later issuable certificate is not reached.
  - **R2:** a record whose stored readiness is stale (a source change that does not refresh the certificate, such as a
    mentor's or a field's name) stays behind 25 apparently issuable records and is not re-checked.
  - The small-scale expectation is not a database guarantee: blocked records can accumulate over time (records kept not
    eligible, Deferred 6 and 11, missing official information, an HR without a signature).

### Corrections: correction first, fair selection (Phase 5.3-G7, WP3; local, not deployed)

Owner decisions WP3-D9 and fair correction selection (defects F-03, F-08). `runCertificateOperations` and
`correctNextCertificate` (`issuance/operations.ts`, `issuance/correct.ts`); tests WP3-T1 to T7, T-C1 and T-C2.

- **Correction first.** One scheduled run tries the correction, then the issuance, on the same rendering slot. A
  correction that is actually ready renders first, and the issuance of that run is then `throttled` by the unchanged
  10 s spacing (it renders at a later run). With no correction ready (none requested, or blocked: the requesting HR is
  no longer the current responsible HR holding the HR role, a snapshot block), the correction is `idle`, renders
  nothing, and the issuance proceeds in the same run. No new Cron, no second rendering slot, no concurrent rendering.
- **Fair correction selection.** Among the pending corrections (the existing window of 25): never attempted in the
  current correction cycle first, then the least recently attempted in it, then the existing order (`updated_at`, id).
  Nothing is excluded: a correction that keeps failing only waits behind the others (no backoff, no ceiling).
- **The correction cycle.** It starts at the certificate's latest `CorrectionRequested` lifecycle event; only the
  attempts created at or after it count. The attempt guard allows a correction attempt only while that event is the
  latest, so the original issuance's attempt and the attempts of an earlier cycle (before its reactivation and the new
  revocation) never count. This relies on the routes and the issuer stamping times from the Workers' clocks
  (`deps.now()`), as they do.
- **Limitation (accepted by design, not decided further):** the priority is strict. An uninterrupted flow of ready
  corrections would delay issuances; an alternating schedule would be a separate owner decision. The issuance's own
  fairness (WP1) and window (WP2, residual risks R1 and R2) are unchanged.

### Weekly Preparing check (operator procedure; manual, read-only)

Once a week while issuance is active, run these SELECT statements read-only against the production database. This
needs the owner's production-read authorization and a read-only session (`BEGIN READ ONLY`, or
`default_transaction_read_only = on`, as the release checks in [deployment.md](deployment.md) were run; the owner's
query tooling stays outside the repository); never as a write, never through the Worker. They return identifiers,
dates and counts only (no names, no comment, no signature data).

```sql
-- 1. The backlog
SELECT count(*) AS preparing,
       min(created_at) AS oldest_created_at,
       date_trunc('hour', now() - min(created_at)) AS oldest_age,
       count(*) FILTER (WHERE eligible AND cardinality(missing_items) = 0) AS stored_ready,
       count(*) FILTER (WHERE eligible AND cardinality(missing_items) > 0) AS missing_information,
       count(*) FILTER (WHERE NOT eligible) AS not_eligible
  FROM certificates WHERE status = 'Preparing';
-- 2. Apparent blockers of the stored-ready records (the comment count is approximate: SQL btrim, not the app's trim)
SELECT count(*) FILTER (WHERE hr.id IS NULL) AS no_responsible_hr,
       count(*) FILTER (WHERE hr.id IS NOT NULL
                          AND NOT EXISTS (SELECT 1 FROM hr_signatures s WHERE s.employee_id = hr.id)) AS signature_missing,
       count(*) FILTER (WHERE EXISTS (SELECT 1 FROM assignment_transfers x JOIN assignments p ON p.id = x.from_assignment_id
                                       WHERE p.application_id = c.application_id)) AS mentor_transfer,
       count(*) FILTER (WHERE char_length(btrim(ev.comment)) > 300) AS comment_over_300_approx
  FROM certificates c
  JOIN training_applications a ON a.id = c.application_id
  LEFT JOIN employees hr
         ON hr.id = coalesce((SELECT r.hr_id FROM responsible_hr_changes r WHERE r.application_id = a.id
                               ORDER BY r.sequence DESC LIMIT 1), a.decided_by_id)
        AND hr.role = 'HR' AND a.status = 'Accepted'
  LEFT JOIN evaluations ev ON ev.id = c.evaluation_id
 WHERE c.status = 'Preparing' AND c.eligible AND cardinality(c.missing_items) = 0;
-- 3. At escalation only: the records, oldest first
SELECT c.id, c.created_at, c.eligible, c.missing_items,
       (SELECT count(*) FROM certificate_pdf_attempts t WHERE t.certificate_id = c.id) AS attempts,
       (SELECT t.reason FROM certificate_pdf_attempts t WHERE t.certificate_id = c.id
         ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS last_attempt_reason
  FROM certificates c WHERE c.status = 'Preparing' ORDER BY c.created_at, c.id;
```

**Escalate when `preparing` reaches 20**, or when an issuable record stays Preparing for days. Then: find the cause
(query 2 and 3); resolve it only through the existing workflows (the HR uploads a signature, the trainee completes
missing personal information, an Admin appoints a responsible HR, the owner decides Deferred 6 or 11); never delete,
force-issue or mark a certificate Valid by hand; report what stays blocked to the project owner. The check finds a
problem, it does not fix one. Ownership: the company's IMS maintainers run this check after handoff; if the backlog
keeps growing, the bounded universal rotation designed in Phase 5.3-G5-B is the next step (a migration, an owner
decision).

## Open points (owner decisions, not decided here)

- C8: every decision is made (storage, formats and limits, warning, template; 2026-11-30), and the owner's final C8
  review is given (2026-12-06; `HR_SIGNATURE_IMPLEMENTED = true`). Open: a visually blank but opaque signature (for
  example white on white) is not refused (see *C8 hardening*, limits).

- Certificate e-mails (Phase 2I/2I.1): copy approved (A to D), sending not authorized (CERTIFICATE_EMAILS); an authorized workflow for a missing training-record item of a Preparing certificate;
  retrying an uncertain send (NEW-19). Language is decided: bilingual (AD-60).

- A `Preparing` record whose training becomes ineligible before issuance: kept with `eligible = false`; its final state
  (cancelled? which status?) is not decided.
- Running the historical backfill on Production: needs explicit authorization and an entry point (e.g. a one-off,
  Admin-only maintenance action or a manual script), after the migration is applied.
- Unreferenced R2 objects after a failed issuance (`certificate_pdf_attempts` with status `Unreferenced`, or `Pending`
  past the lease): keep or remove, and for how long. Automatic cleanup is not implemented.
- Activation of the issuance: the HR signature (C8, Deferred 1), the certificate-ready e-mail (C9, Deferred 3), the
  entry point (Cron schedule within the Browser Run limits), the Browser Run binding (applying the migration and the `ims_app` grants on Neon:
  done 2026-12-05, release C), creating the `ims_issuer` role with its own generated credential and isolating that credential to the
  issuance entry point (Phase 2F.1), and a live CPU measurement of the complete issuance.
- Still deferred elsewhere: the printed start date after a transfer (Deferred 6; such trainings are blocked from
  issuance), corrections of historical comments over 300 characters (blocked from issuance), and how the responsible HR
  is shown on the certificate (C6, Deferred 6).
- The Admin audit log entry for the automatic issuance (C23: operation, time, System actor, no content): the audit
  rows are recorded, but the Admin viewer still hides the certificate tables (Phase 2B); a content-free issuance event
  for the viewer is not built.
