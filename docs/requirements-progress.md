# Requirements Progress

Every requirement of the original requirements PDF (*خطة نظام إدارة المتدربين*, 22 Oct 2026, the source of truth) and
the owner-approved decisions, against the **actual code and production**. First verified: **2026-11-04**, `main` @
`72614eb`, Worker `aaa13c87`, Pages `11ae7ac8`, Neon `ims_db` with 8 migrations (read-only checks). Updated for the
report export: `main` @ `6903209`, Pages `c81d55dc` (Worker and database unchanged). Updated for the security release:
`main` @ `8f005fa`, Worker `6c144b0b` (Pages and database unchanged). Updated for RN-1 (HR mentor profile employee
filter): `main` @ `eaf01fe`, Worker `92b6c658`, Pages `528f0cb3` (database unchanged). Updated for Admin role governance
(AD-56): `main` @ `316f6ac`, Worker `6900a9e2`, Pages `0551650d` (database unchanged). Updated for the audit log
descriptions (AD-57): `main` @ `cb2b215`, Worker `61ea9041`, Pages `94081d2f` (database unchanged). Updated for Gmail SMTP (AD-58):
`main` @ `65355e6`, Worker `273dc51a` (Pages and database unchanged); trainee e-mail sign-in verified in production by the
owner on 2026-11-10. Aligned on 2026-11-16 with the approved decisions and production: `main` @ `c583140`, Worker `c007ee03`, Pages `b516b290`, Neon `ims_db` with 14 migrations (read-only checks). Updated for S1 (R07 evaluation criteria, 2026-11-18): `main` @ `09bab76`, Worker `15915bde`, Pages `f572ac59`, Neon `ims_db` with 17 migrations; accepted by the owner in production. **Last verified: 2026-11-28** (documentation check after the R28 release: `main` @ `e38ca45`, Worker `6946abc2`,
Pages `74b85625`, Neon `ims_db` with 21 migrations, read-only checks; the summary counts recounted from the rows;
authenticated production UAT, the first live R28 Cron run and live R28 e-mail delivery are not yet verified). Updated
for release C (certificates infrastructure, 2026-12-05): `main` @ `8c695f0`, Worker `f40434fc`, Pages `af9f5e1a`, Neon
`ims_db` with 29 migrations (read-only checks); the certificate issuance and certificate e-mails are implemented but
not activated; the summary counts recounted from the rows. Updated for the reports module (documentation only,
2026-12-12): `main` @ `e3676ce`, Worker `6d6f10fc`, Pages `1e6dbcb6` (database unchanged); R38–R44 reconciled with the
releases of 2026-12-07 to 2026-12-12 and the summary counts recounted from the rows. The earlier snapshot (2026-10-27) is in Git history.

**Status:** ✅ Complete · 🟡 Partial (part of the required behaviour is missing) · ❌ Not implemented · ⏸ Deferred by
the owner · 🔒 Blocked by an external dependency (built where possible) · ➖ Out of scope (owner decision). "Prod" = in production. Question IDs are in
[decisions.md](decisions.md) §C–D; `D-xx` in [deferred-features.md](deferred-features.md).

## Summary

| Status | Count |
|---|---|
| ✅ Complete | 38 |
| 🟡 Partial | 14 |
| ❌ Not implemented | 5 |
| ⏸ Deferred by the owner | 2 |
| 🔒 Blocked by an external dependency | 1 |
| ➖ Out of scope (owner decision) | 1 |
| **Total** | **61** |

The core of PDF §3 (apply → review and contact → accept/reject → available → mentor request → assignment → progress
notes) is complete and in production. In production as well: the running-training actions except the return to Active (AD-63, AD-65), the event e-mails of the
existing workflows, the pending-request reminder (NEW-05), the final evaluation (R27, deployed 2026-11-24) and its
requests and late-evaluation reminders (R28, deployed 2026-11-28; the approved automated R27/R28 tests passed;
authenticated production UAT, the first live R28 Cron run and live R28 e-mail delivery were not yet verified at the
2026-11-28 audit). Certificates: the infrastructure is deployed (release C, 2026-12-05) and the issuance is active (observed read-only 2026-12-12: the issuer Worker was uploaded 2026-12-06 and is active since 2026-12-07; the first certificate was issued 2026-12-10, with an HR signature and its CertificateReady e-mail sent; production UAT of the issuance is not recorded). All five reports are in production with their defined filters and Excel/PDF export (latest release 2026-12-12; production UAT and verification status in R38–R44). Not built: the other scheduled reminders and the weekly summary. Trainee e-mail
sign-in works in production through Gmail SMTP (AD-58, verified 2026-11-10).

## Authentication, roles, isolation

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R01 | Staff sign in with Google, company domains only; new accounts are Employees (p.1) | ✅ | Yes | AD-42, AD-45, AD-46 |
| R02 | Higher roles granted by the Admin only (p.1) | ✅ | Yes | Role changes audited |
| R03 | Trainees sign in by e-mail link or one-time code, 15 minutes (p.1, p.2, p.5) | ✅ | Yes | E-mail through Gmail SMTP (AD-58); **verified in production by the owner on 2026-11-10** (e-mail received, code accepted, trainee signed in; Worker `273dc51a`). The e-mailed link uses the same records and expiry. An existing trainee may also sign in with Google using the same verified non-staff e-mail (AD-42 B1, in production since 2026-11-12; live Google sign-in by a trainee in production pending the owner's verification); registration is still by e-mail |
| R04 | Trainees never see one another (p.1) | ✅ | Yes | Isolation tests |
| R05 | Persistent server-side sessions, revocable (AD-44) | ✅ | Yes | Sign-in writes attributed to the verified user |

## Admin

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R06 | Fields: add, edit, activate/deactivate (p.2, p.4) | ✅ | Yes | |
| R07 | Evaluation criteria and weights (p.2, p.4) | ✅ | Yes | **In production since 2026-11-18 and accepted by the owner** (S1, release `09bab76`): the AD-66 model, with an Arabic and an English name (both required), an order assigned automatically at creation and never changed (AD-68 G7; no manual ordering), an active flag and **no weights** (every active criterion counts equally; AD-66 supersedes the PDF's weights). Neon migrations `EvaluationCriteriaBilingual`, `EvaluationCriteriaSortOrderPositive` and `EvaluationCriteriaAutomaticOrder` (14 → 17): the three production criteria kept their ids and Arabic names, received the owner's English names (AD-68 G1) and the orders Punctuality 1, Timely Task Completion 2, Attendance and Absence 3. Worker `15915bde`, Pages `f572ac59`. The real list stays the Admin's (Q3 answered by AD-66) |
| R08 | Users and roles (p.2) | ✅ | Yes | Admin governance (AD-56): no self-change of role, never zero Admins, safe under simultaneous changes |
| R09 | Certificate template (p.2) | ✅ | Yes | Settings (AD-43). Certificates Phase 1 (2026-11-29; **deployed 2026-12-05 with release C**): inline editing of the static texts (AD-75 C5), one language per certificate with no bilingual option (C25, C27), the mentor's name always shown (C7); see certificate-template.md. The public page is deployed; the issuance (with the language frozen per certificate), the PDF and the QR code are implemented but not activated |
| R10 | Admin-changeable 7/3/5-day intervals (p.4) | ✅ | Yes | Stored and changeable. The 5-day setting is used by the pending-request reminder (NEW-05, in production since 2026-11-15); the 7- and 3-day settings by no job yet (R47) |
| R11 | The Admin sees the accepted trainees (p.1) | ✅ | Yes | No e-mail, phone or CV (C5) |
| R12 | Admin reports «الكل» (p.1) vs the §6 table | ✅ | Yes | NEW-02 answered (owner, 2026-11-16): the Admin sees only the monthly and fields reports; production matches |

## Trainee

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R13 | Application form with CV and university letter (p.2) | ✅ | Yes | Rules pending confirmation (Q35); files in R2 (AD-48) |
| R14 | Status board (p.2) | 🟡 | Yes | Application status, and the rejection reason of a rejected application (AD-61, Q36; deployed 2026-11-10; production visual verification pending a legitimate rejected application). After acceptance: the final evaluation's verbal grade and submission date once submitted (S2.5, AD-73; **in production since 2026-11-24**, authenticated production check pending); the assignment, training and certificate are still not shown (L10) |
| R15 | Apply again later; every training stays on record (p.2) | ✅ | Yes | Concurrent applications (Q16) |
| R16 | Publish or hide, print and download the certificate as PDF (p.2, p.3) | ❌ | — | Needs certificates |

## HR

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R17 | Inbox, review and contact log (date, method, summary) (p.2) | ✅ | Yes | Editing open (Q37) |
| R18 | Accept, or reject with a reason; rejected kept (p.2) | ✅ | Yes | The trainee sees the reason on the status page (AD-61, Q36; deployed 2026-11-10; production visual verification pending a legitimate rejected application); not in an e-mail yet (R46) |
| R19 | Mentor requests: approve with dates, or reject (the trainee returns to the list) (p.2) | ✅ | Yes | Other pending requests (Q38, answered 2026-11-23, AD-49): approving one rejects the others and a second initial assignment is refused (409 `mentor_request.already_assigned`); **COMMITTED & PUSHED — NOT DEPLOYED** (commit `4948a62`) |
| R20 | Direct assignment (p.2) | ✅ | Yes The deadlock between a direct assignment and a racing approval (500) is fixed by one lock order (commit `a90bad4`, in production since 2026-11-15, Worker `c007ee03`; the loser answers 409). | In production since 2026-11-14 and tested by the owner in Production (AD-67; commit `6650090`, Worker `950d83d5`, Pages `b516b290`, migration `DirectAssignment`): the current responsible HR assigns an accepted, never-assigned trainee to an Employee with the start and planned end dates; every pending request for the trainee is rejected with a reason in the same transaction; the chosen mentor e-mail + in-app (never a rejection notice), the other requesters the ordinary rejection notices (none for a current Admin), the trainee e-mail |
| R21 | Running training: extend, end early, transfer, withdraw, with a reason (p.2) | 🟡 | Yes | In production since 2026-11-12 (Worker `ca7ec2a0`, Pages `7272d5d9`; AD-63, NEW-32): HR ends a training as Completed, Ended early (reason) or Withdrawn (reason) with the actual end date; manually tested by the owner locally, no real Production action yet. Extension in production since 2026-11-12 (Worker `422b35e8`, Pages `54722aca`; NEW-35): HR extends an Active training to a later planned end date with a mandatory reason, any number of times, every extension kept and visible to HR. Transfer in production since 2026-11-13 (Worker `beaf2d36`, Pages `0ac20f21`; AD-65, revised 2026-11-13; manually tested by the owner locally, no real Production transfer yet): the trainee's responsible HR transfers an Active training to another Employee today (at once) or schedules it for a later date (executed automatically on that date), never a past date, with a reason, and may cancel a scheduled transfer with a reason; the outgoing assignment ends the day before and stays (Transferred), the incoming one keeps the planned end date as it is on execution; every decision is kept; the latest mentor reads the earlier notes. Missing in production: return to Active (NEW-34). The final evaluation and certificate follow the ending (D1), not built |
| R22 | Trainings list, current and previous (read-only, supports p.2) | ✅ | Yes | |

## Employee

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R24 | Available trainees filtered by field, university and period, with the CV (p.2) | ✅ | Yes | |
| R25 | "I want to train them" request with a note (p.2) | ✅ | Yes | Cap per employee (Q5) |
| R26 | My trainees, current and previous, with periodic notes (p.2) | 🟡 | Yes | B2, B5, B7, B8, Q37, Q40, L5 |
| R27 | Final evaluation: score per criterion, comment, hiring recommendation; total and grade (p.2, p.4) | ✅ | Yes | **DEPLOYED TO PRODUCTION — 2026-11-24** (stages S2.1–S2.5; release tag `ims-r27-final-evaluation-20261124`, commit `58937b3`; Neon migrations `FinalEvaluations`, `EvaluationWriteGuards` and `EvaluationCorrections` applied (17 → 20) with the `ims_app` grants; Worker `27a0b79d`, Pages `cd5daf06`; see [deployment.md](deployment.md); authenticated production UI checks and the first post-release Cron run are still to be verified; the evaluation requests and reminders are R28, deployed to production on 2026-11-28; certificates are separate). History: **Rules decided (AD-66, owner, 2026-11-14)**: one evaluation per application by the final mentor or the current responsible HR, Admin criteria in Arabic and English without weights, scores 1–5, mandatory comment and hiring recommendation, five grades, shared draft, frozen at first submission, audited corrections, trainee sees the grade only; the latest mentor keeps the right for that application whatever their later role (NEW-38), except an Admin-role final mentor, who cannot evaluate (AD-68 G2, owner 2026-11-18, supersedes NEW-38 for that case); follow-up decisions G3–G6 in AD-68. Not in production. **Stage S2.1 committed and on GitHub** (2026-11-22, `e55e63c`, AD-69; not deployed); **stage S2.2, the shared draft, committed and on GitHub** (2026-11-22, `1d53d71`, AD-70; local tests and UAT passed; not deployed): the schema (`evaluations`, `evaluation_scores`, `evaluation_corrections`, no stored mean or grade; the Worker reads them and, since S2.2, writes only the draft's columns), the evaluators' list and detail (`GET /api/evaluations`, `/api/evaluations/:applicationId`) and Evaluations pages in the Employee and HR areas, where the final mentor and the current responsible HR save an incomplete shared draft together (`PUT /api/evaluations/:applicationId/draft`, optimistic concurrency, database write guards), and the evaluation events left out of the Admin audit log (with an opaque Load More cursor). **Stage S2.3, submission and the verbal grade, committed and pushed to GitHub** (2026-11-23, `e910f38`, GitHub `main` at `8e1cab5`, AD-71; 1,303/1,303 automated tests and Local UAT passed; **not deployed** to Production; no production database change): the saved draft is submitted (`POST /api/evaluations/:applicationId/submit`, atomic, the criteria frozen under a table lock, refused when the criteria changed or the draft is incomplete), and its evaluators then see it read-only with the frozen scores, comment, recommendation, submitter's name, time and verbal grade (never a mean). **Stage S2.4, corrections, implemented, tested, UAT passed, committed and pushed to GitHub** (2026-11-23, `13e4119`, AD-72; authorization decided under row locks; Worker 751/751, C# 176/176 and frontend 461/461 in the final runs, UAT 48/48; **NOT deployed** to Production; the `EvaluationCorrections` migration not applied to any persistent database): the current final mentor or responsible HR corrects a submitted evaluation's frozen scores, comment and recommendation on a separate page (`GET /api/evaluations/:applicationId/correction`, `POST /api/evaluations/:applicationId/corrections`, atomic, audited, guarded by the database: a record per correction with a net change), and the evaluators see the latest correction's time, corrector and reason only. **Stage S2.5, the trainee's grade** (AD-73, owner decisions 2026-11-24): implemented and tested locally, committed and pushed (`fc80456`), deployed to production on 2026-11-24: on the status board the trainee sees, only once the evaluation is submitted, its verbal grade (the latest correction) and the original submission date, or the approved no-grade text; nothing before. All five R27 stages were released to production together on 2026-11-24 |
| R28 | Automatic evaluation reminder (p.2 step 8) | ✅ | Yes | **Rules decided (AD-66)**: e-mail + in-app request when HR completes or ends early; e-mail reminders every `late_evaluation_reminder_days` at 09:00 Asia/Hebron, the responsible HR from the third, catch-up limits; measured from the recorded ending, an interval change applies from the last reminder sent (NEW-37). Implemented after R27 (AD-68 G6). **Further owner decisions and the approved e-mail texts: AD-74 (2026-11-24)**: activation without backfill, recipient rules, SMTP outcomes, escalation by elapsed due levels, Admin audit-log privacy; all e-mail wording is approved by the owner and documented in AD-74: the three primary bilingual texts (initial request, reminder, HR escalation) and both recipient-specific bilingual variants (A: initial request to the responsible HR when the final mentor holds the Admin role; B: reminder to the responsible HR when the final mentor is not eligible); no wording approval is pending. **Phase 3 decisions (2026-11-24 to 2026-11-28, AD-74 Phase 3):** N1–N4, the interval-change correction (`current_level_due_at`), the `EvaluationRequested` visibility rule (an R28-specific extension of C2) and the release decisions. **DEPLOYED TO PRODUCTION — 2026-11-28** (commit `e38ca45`; Worker `6946abc2`, Pages `74b85625`; migration `EvaluationReminders` (20 → 21) and the R28 `ims_app` grants applied; backup verified and restored locally; post-deployment smoke checks passed; see [deployment.md](deployment.md)). **Not yet verified live:** authenticated production UAT, the first R28 scheduled run and R28 e-mail delivery (no eligible ended training after the release at the 2026-11-28 audit). *Before the release (2026-11-28):* implemented and locally tested, uncommitted. Implemented: the tracking and attempt tables (migration `EvaluationReminders`), the initial request (e-mail and in-app), the daily reminders with escalation, the SMTP outcomes, the Admin audit-log privacy and both corrections. Latest local results: Worker 868/868 (two consecutive final runs, after one earlier run with 93 failures right after a Docker restart, cause not confirmed), C# 214/214, frontend 466/466 (before the Worker-only visibility fix; not rerun after it); one pre-existing frontend lint warning |

## Certificates (p.3)

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R29 | A certificate per completed training: fixed link, random code, content (p.3, p.4) | 🟡 | Yes (active) | Business decisions recorded (AD-75, owner, 2026-11-28: eligibility, automatic issuance, content, domain); deferred points in AD-75. **Release C, deployed 2026-12-05** (Worker `f40434fc`, Pages `af9f5e1a`, migrations 22–29): a `Preparing` record is prepared with each final evaluation, public verification `/c/:code` and the trainee's visibility exist; **the issuance is implemented but NOT activated** (C8 gate, `CERTIFICATE_OPERATIONS`, certificate e-mails, issuer Worker not deployed): no certificate has been issued. *Current status (observed read-only 2026-12-12: the issuer Worker was uploaded 2026-12-06 and is active since 2026-12-07; the first certificate was issued 2026-12-10, with an HR signature and its CertificateReady e-mail sent; production UAT of the issuance is not recorded).* See certificate-lifecycle.md |
| R31 | QR code on the page and the printout | 🟡 | Yes (active) | With R29: in the PDF renderer of the issuer Worker, active since 2026-12-07; one issued PDF exists (2026-12-10) |
| R32 | Official PDF with the logo and HR signature, rendered on the server (p.3, p.5) | 🟡 | Yes (active) | With R29. Browser Run PDF stored in private R2 at issuance (AD-75 C14), in the issuer Worker. *Then (release C):* the HR signature page deployed 2026-12-05, no signature, `HR_SIGNATURE_IMPLEMENTED = false`. *Now (observed 2026-12-12):* C8 committed (`ee375cc`, `true`), one HR signature stored, one PDF issued (2026-12-10) |
| R33 | Share on LinkedIn | 🟡 | — | AD-75 C22; owner decisions 2026-12-12: (1) a «Share on LinkedIn» link on both the trainee's certificate panel and the public verification page, only for a Public and Valid certificate; (2) a Private certificate shows no link, and the trainee's own panel (only) says to make it public to share it, the visibility never changing by itself; (3) an Invalid (revoked) certificate shows no link; (4) only a user-initiated LinkedIn post of the approved public URL `https://progineer-ims.pages.dev/c/:code` through LinkedIn's share link (`share-offsite?url=`, the URL encoded once): no Add-to-profile certification, LinkedIn OAuth or API, automatic post, Open Graph change, backend or database change. Status: committed `a945594`, deployed to Pages 2026-12-12 (`af442029`). Open Graph preview (OG-1 to OG-6, owner 2026-12-12: generic texts in the certificate's language, one static branded image, only for Public and Valid, fail closed; third-party caches beyond IMS's control): committed `887d700`, deployed to Pages 2026-12-12 (`d16bc842`). Actual certificate image as `og:image` (owner 2026-12-12, supersedes OG-2/OG-6 for Public and Valid certificates with an image; see decisions.md AD-75 C22): all components deployed 2026-12-12 (commit `68de1b8`; migration and grants applied; `ims-api` `2235171b`, issuer `4f9a1a8a`, Pages `225e950f`); negative paths verified in production; a certificate image served in production, LinkedIn's rendering of it and the screenshot through the production Browser Run binding NOT VERIFIED (no image exists yet; the existing certificate shows the generic image); no backfill |
| R34 | Revocation: the page stays and shows "invalid" | 🟡 | Yes (active) | With R29: the HR revocation is deployed (2026-12-05); one certificate is issued (2026-12-10), none has been revoked |

## Records and audit

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R35 | Nothing is deleted; changes are status changes (p.3, p.4) | ✅ | Yes | DELETE/TRUNCATE refused by triggers on every table; a catalog test checks every table |
| R36 | Every action recorded with who and when (p.3, p.5) | ✅ | Yes | Database triggers; actor from the verified session; behaviour tests for the main writes |
| R37 | Audit log viewer (AD-51) | ✅ | Yes | Admin only; metadata only; actor names; a description of every entry in Arabic and English, historical ones included (AD-57) |
| R65 | Least-privilege database role for the Worker (AD-52) | ✅ | Yes | `ims_app`; limits in [least-privilege.md](least-privilege.md) |

## Reports (p.3)

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R38 | Monthly report (HR, Admin) | ✅ | Yes | Month, field, employee filters. The field and employee choices are those that appear in recorded assignments (a field with accepted applications but no assignment yet is not offered), as built since 2026-11-03 (`8416147`); the owner retained this behaviour (confirmed 2026-12-12; no earlier written record of the decision). Excel/PDF export verified in production by the owner (AD-55); other production UAT not recorded |
| R39 | Fields report (HR, Admin) | ✅ | Yes | In production: applications, accepted and completed per field (NEW-39: completed training periods, final assignment `Completed` or `EndedEarly`), with the submission-month (Asia/Hebron), field and final-mentor filters (NEW-12) and Excel/PDF; deployed 2026-12-07 (`6b94738`, Worker `b48f113b`, Pages `64fc6d69`); local tests passed. Production functional UAT: not recorded. Production role checks: not verified |
| R40 | Mentor profile (HR; each employee for themself) | ✅ | Yes | In production: counts and the HR employee filter (RN-1, 2026-11-04); the average as a verbal grade (NEW-03, mentor-profile part) and the yearly breakdown with year and field filters (NEW-13), with Excel/PDF, since 2026-12-08 (`ddea269`, Worker `9ed3a6ad`, Pages `cfff51ff`). Local tests and local UAT passed; production functional UAT passed (owner-reported). Not verified in production: the two-HR comparison (AD-68 G4) and the role denials. No Admin access (NEW-02 answered) |
| R41 | Hiring pipeline (HR) | ✅ | Yes | **In production since 2026-12-12** (`5ebbbc0`, Worker `886e6c56`, Pages `913b78b3`; AD-76; ranking basis NEW-03): HR only; per trainee the latest training period decides (Submitted final evaluation, recommendation Yes; Withdrawn, Active, Draft, Maybe or No excludes, no fall-back); ranked by the exact mean, shown only as the verbal grade; year (original start, current year by default, All years), field and final-mentor filters; Excel and PDF; narrow AD-68 G4 exception for this report only. Local tests and local UAT passed; production functional HR UAT passed (owner-reported). Not verified in production: the cross-HR visibility exception, AD-68 G4 on the individual evaluation endpoint and the role denials |
| R42 | Trainee history (HR) | ✅ | Yes | Period and field filters (in production since 2026-11-03) and the employee filter (NEW-14, owner 2026-12-12: each assignment segment's own mentor; contact notes never filtered; within one trainee's history), with Excel/PDF, in production since 2026-12-12 (`e3676ce`, Worker `6d6f10fc`, Pages `1e6dbcb6`). Local tests and local UAT passed; production functional HR UAT 8/8 passed (owner-reported). Not verified in production as separate tests: the Admin, Employee and Trainee denials |
| R43 | Every report filtered by period, field and employee | ✅ | Yes | Every report has its defined filters in production: monthly (month, field, employee), fields (submission month, field, final mentor; NEW-12, 2026-12-07), mentor profile (employee, HR, 2026-11-04; year and field, NEW-13, 2026-12-08), trainee history (period, field; employee, NEW-14, 2026-12-12), hiring pipeline (year, field, final mentor; AD-76, 2026-12-12) |
| R44 | Export every report to Excel or PDF | ✅ | Yes | Excel and PDF for all five reports (AD-55): the first four deployed 2026-11-04 and verified in production by the owner; the hiring pipeline's since 2026-12-12 (`5ebbbc0`) |

## Notifications and e-mail (p.3–4)

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R45 | In-app notifications | 🟡 | Yes | 4 of the in-app events (AD-50), and a fifth, the direct assignment to the mentor, in production since 2026-11-14 (AD-67); Q14, lifecycle, scheduler |
| R46 | E-mail events and bilingual templates | 🟡 | Yes The two pending-request reminder e-mails (NEW-05) are in production since 2026-11-15 (Worker `c007ee03`); none has been sent yet (no eligible request). | The direct-assignment e-mails to the mentor and the trainee (AD-67) are in production since 2026-11-14 (Worker `950d83d5`). The incoming-mentor e-mail of an executed transfer (AD-65, owner decision 2026-11-13) is in production since 2026-11-13 (Worker `839ed022`); the one earlier transfer got it through an authorized one-time catch-up (accepted by Gmail, SMTP 250). The eight event e-mails of the existing workflows are in production since 2026-11-11 (Worker `55570602`, commit `098279f`; manually tested by the owner locally): new application and mentor request to every HR user (NEW-24; since 2026-11-13 the mentor request only to the application's current responsible HR, AD-64, Worker `e7913829`); received, accepted, rejected with its reason, and the mentor assignment with the mentor's name and work e-mail (NEW-30) to the trainee; mentor request approved or rejected to the employee. Bilingual HTML and plain text, Arabic first, sender ProGineer (AD-60). Missing: the reminders, weekly summary, training-ended and certificate e-mails (their features are not built; the late-evaluation e-mails are R28, deployed 2026-11-28), and delivery tracking, retries and the failed-e-mail page (Phase 3, 4); open NEW-19 to NEW-23, NEW-24 for the pending reminder only, NEW-26 to NEW-29, NEW-31 (NEW-25 and NEW-30 answered) |
| R47 | Timed reminders (7 days, late evaluation every 3 days, pending > 5 days) | 🟡 | Yes | Pending > 5 days **in production since 2026-11-15** (AD-61 items 4–18; Worker `c007ee03`; Cron Trigger `0 6,7 * * *`, 09:00 Asia/Hebron; one e-mail per request and recipient, once, no batching; **launch cutoff** `2026-11-15T19:10:00Z`: requests created before it are never reminded); first production run 2026-11-16 at about 09:01 Asia/Hebron: `candidates: 0`, `failed: 0`, `emailsFailed: 0`, no Cloudflare errors; `pending_reminders` empty; no eligible request yet, so the production e-mail delivery path has not been exercised. Late evaluation and approaching end decided (AD-66, NEW-37, NEW-38); the late-evaluation reminders are R28 (AD-74), **deployed to production on 2026-11-28** (the first live scheduled run and e-mail delivery not yet verified); the approaching-end notice is **not implemented** |
| R48 | Weekly summary to HR | ❌ | — | NEW-04; e-mail |
| R50 | Notification "email status" field (p.4) | ❌ | — | Needs the event e-mails (D-50); Q42 answered 2026-11-10 (AD-59) |

## Data, platform and security

| # | Requirement (PDF) | Status | Prod | Notes |
|---|---|---|---|---|
| R51 | Employee department (p.4) | 🟡 | Yes | Column exists, never set (Q32) |
| R52 | Responsive Arabic (RTL) and English interface (p.5) | ✅ | Yes | React (AD-34) |
| R53 | A trainee reaches only their own data (p.5) | ✅ | Yes | |
| R54 | Private files served through temporary links (p.5) | ✅ | Yes | R2, 5-minute signed links (AD-48) |
| R55 | Rate limiting on the application form (p.5) | ✅ | Yes | Also on trainee sign-in; the 429 says `Retry-After: 60` |
| R56 | CAPTCHA on the application form (p.5) | ➖ | — | **Out of scope** (owner decision 2026-11-16, Q22): CAPTCHA is no longer required; rate limiting stays (R55) |
| R57 | Scheduled jobs (p.5) | 🟡 | Yes | Two jobs in production: the due transfers (AD-65, since 2026-11-13) and the pending-request reminder (NEW-05, since 2026-11-15, Worker `c007ee03`). The late-evaluation reminders (R28, deployed 2026-11-28) run on the existing `0 6,7 * * *` trigger as an independent job (first live run not yet verified). Still needed by the other reminders of R47, and R48 |
| R58 | Daily database backup (p.5) | ⏸ | — | Deferred until development is complete (AD-54); Neon restore window 6 hours |
| R59 | Domain and system name (p.6, Q10) | 🔒 | — | Hosting decided (Cloudflare); domain and DNS open |
| R60 | Attendance or hours tracking (p.6, Q6) | ⏸ | — | Paused |
| R61 | University forms to print (p.6, Q7) | ❌ | — | May not be needed (Q7) |
| R62 | Import of past trainees (p.6, Q9) | ❌ | — | Q9 |
| R64 | HR ownership of individual trainees (owner, 2026-11-02) | 🟡 | Yes | In production since 2026-11-13 (AD-64; Worker `e7913829`, Pages `b8d97853`): each accepted application has a responsible HR (the accepting HR, or an Admin's replacement, history kept), and the mentor-request e-mail and in-app notification go to that HR only. Wider ownership: NEW-10 |

R23, R30, R49 and R63 of the audit were merged into the rows above.
