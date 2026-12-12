# Deferred Features: PDF features not yet complete, and why

Project-wide list of requirements-PDF features, the module or decision they wait for, and their status. Each row keeps
its ID as history. Open questions (Q, L, N, B, NEW) are in [decisions.md](decisions.md) §C–D; the full
requirement-by-requirement status is in [requirements-progress.md](requirements-progress.md).

**How to use this file**
- When a module ships or a question is answered, update the rows that list it under *Depends on* or *Why*.
- When a feature is implemented, set it to **Done** (or **Partly done**) with the date, and keep the row as history.

Status values: **Blocked** (a module, an owner decision or an external dependency is missing) · **Ready** (nothing
blocks it, not built) · **Partly done** · **Done**. Production means the Cloudflare Worker `ims-api` and Pages
`progineer-ims` ([deployment.md](deployment.md)).

## Modules (state 2026-11-04; e-mail rows updated 2026-11-10; evaluation and certificate rows updated 2026-12-05)

| Module | PDF reference | State |
|---|---|---|
| Admin | §2, §4 Admin | **Built, in production**: fields, evaluation criteria (AD-66: Arabic and English names, an automatic order that never changes, an active flag, no weights; S1, since 2026-11-18), users and roles, notification intervals, certificate template (AD-43), accepted trainees, reports (monthly, fields), audit log viewer (AD-51) |
| Authentication: staff (Google, staff domains) | §2, §9 | **Built, in production** (AD-42, AD-44, AD-45, AD-46) |
| Authentication: trainee (passwordless e-mail link/code, 15 min) | §2, §4 Trainee, §9 | **Built, in production**: verified by the owner on 2026-11-10 (e-mail through Gmail SMTP, AD-58). Since 2026-11-12 an existing trainee may also sign in with Google using the same verified non-staff e-mail (AD-42 B1); registration stays e-mail only |
| Trainee: applications | §3 steps 1–4, §4 Trainee | **Built, in production** (AD-47, AD-48) |
| HR: applications, contact log, mentor requests | §3 steps 2–6, §4 HR | **Built, in production** (AD-47, AD-49); direct assignment in production since 2026-11-14 (AD-67) |
| Employee: mentoring and progress notes | §3 steps 4–5, §4 Employee | **Built, in production**; the final evaluation is in production since 2026-11-24 (R27) |
| Final evaluation | §3 step 8, §4 Employee, §8 | **Built, in production** since 2026-11-24 (R27, D-33); requests and late-evaluation reminders since 2026-11-28 (R28) |
| Certificates: public page, PDF, QR | §3 step 9, §5 | **Deployed, issuance NOT activated** (release C, 2026-12-05): `Preparing` records, public verification page, trainee visibility, HR management, HR signature upload; the issuance, PDF, QR and certificate e-mails are implemented but off (see [certificate-lifecycle.md](certificate-lifecycle.md)) |
| Reports and export | §6 | **Built, in production**: monthly, fields (with the completed count and the month and mentor filters since 2026-12-07: NEW-39, NEW-12), mentor profile (with the verbal-grade average and the yearly breakdown since 2026-12-08: NEW-03, NEW-13), trainee history (with the employee filter since 2026-12-12: NEW-14) and hiring pipeline (since 2026-12-12: AD-76); filters where defined. Excel/PDF export: see D-45 |
| Notifications (in-app) | §7 | **Partly built, in production** (AD-50): four in-app events |
| E-mail | §7, §9 | **Transport operational, in production**: Gmail SMTP with Nodemailer (AD-58, replaces the planned SendGrid integration of AD-53), verified on 2026-11-10 with the trainee sign-in e-mail. Not built: the event e-mails, bilingual templates and scheduled reminders (D-50 to D-53) |
| File storage (CVs, university letters) | §4 Trainee, §9 | **Built, in production**: private Cloudflare R2, temporary links (AD-48) |
| Scheduled jobs (reminders, weekly summary) | §7, §9 | **Partly built**: two Cron jobs in production: the due transfers (AD-65, since 2026-11-13) and the pending-request reminder (NEW-05, since 2026-11-15, Worker `c007ee03`). The other reminders and the weekly summary are not built (D-51, D-52) |

## Deferred features

### Admin

| ID | Feature (PDF) | Depends on | Why | Status |
|---|---|---|---|---|
| D-01 | Using the Admin pages in the browser (PDF §2: Admin signs in with Google) | Authentication: staff | — | **Done** (in production) |
| D-02 | Staff accounts listed in *Users and roles* (a new account from a staff domain is created automatically as Employee) | Authentication: staff | — | **Done** (2026-10-26) |
| D-03 | View accepted trainees (PDF §2 matrix: Admin ✔) | Trainee and HR applications | — | **Done** (deployed 2026-11-02): read-only; the trainee's basic profile, requested period and recorded assignments; no e-mail, phone or CV (C5) |
| D-04 | Reports for the Admin (PDF §2 matrix: Admin «الكل»; §6 table: monthly and fields reports) | Reports | Which reports the Admin sees beyond the §6 table is open (NEW-02) | **Partly done**: monthly and fields reports (deployed 2026-11-03) |
| D-05 | Audit log viewer (PDF §5 «سجل التغييرات»; access: owner decision AD-51) | Audit log (database triggers) | — | **Done** (deployed 2026-11-03): read-only, safe metadata only, actor names; sign-in writes attributed to the verified user (deployed 2026-11-03) |

### Trainee

| ID | Feature (PDF) | Depends on | Why | Status |
|---|---|---|---|---|
| D-10 | Register and sign in with e-mail only, by link or code | Authentication: trainee; e-mail | — (was blocked by the e-mail provider until 2026-11-10) | **Done** (in production; the sign-in e-mail is sent through Gmail SMTP, AD-58; verified by the owner on 2026-11-10: e-mail received, code accepted, trainee signed in). Registration stays e-mail only; since 2026-11-12 an existing trainee may also sign in with Google (AD-42 B1) |
| D-11 | Application form (name, phone, university, major, study year, field, period, hours, mandatory flag) | — | Form rules are implementation choices pending confirmation (Q35) | **Done** (in production by 2026-10-29) |
| D-12 | Upload CV and university letter | File storage | — | **Done** (in production; private R2, temporary links) |
| D-13 | Status board: where my application is, without seeing other trainees | — | After acceptance the board shows nothing more in production (L10; the final evaluation's grade and submission date are implemented locally, S2.5, AD-73, not deployed); the rejection e-mail is not built (event e-mails, D-50) | **Partly done** (in production): the application status, and for a rejected application the reason HR recorded (AD-61, Q36, NEW-25; deployed 2026-11-10, Worker `3f953830`, Pages `ff7586bf`; production visual verification pending a legitimate rejected application) |
| D-14 | Publish or keep private, print and download my certificate as PDF | Certificates | Visibility and PDF access deployed 2026-12-05 (release C); no certificate is issued until the issuance is activated (C8, certificate e-mails, issuer Worker) | **Blocked** (activation) |
| D-15 | Apply again later; every training stays on record | — | Several open applications at once is open (Q16) | **Done** (in production) |

### HR

| ID | Feature (PDF) | Depends on | Why | Status |
|---|---|---|---|---|
| D-20 | New-applications inbox: review, accept, or reject with a reason | — | — | **Done** (in production) |
| D-21 | Contact log for calls and verbal agreements (date, method, summary) | — | Editing entries is open (Q37) | **Done** (in production) |
| D-22 | Mentor requests: approve after coordination and set start/end dates, or reject | — | Other pending requests for the same trainee (Q38) | **Done** (in production) |
| D-23 | Direct assignment of a trainee to an employee | — | Decided (AD-67, owner 2026-11-14) | **Done** (in production since 2026-11-14, Worker `950d83d5`, Pages `b516b290`; tested by the owner in Production): the current responsible HR only; Accepted, never assigned; an Employee mentor; the period; pending requests rejected with a reason; the chosen mentor e-mail + in-app (never a rejection notice), the other requesters the ordinary rejection notices (none for a current Admin), the trainee e-mail |
| D-24 | Running training: extend, end early, transfer, record withdrawal (with reason) | Assignments (built) | Rules decided 2026-11-11 (AD-63: D1, D2, L3, L4, L8, L2, L9 in part); transfer decided 2026-11-13 (AD-65, L5). Still open: NEW-34, NEW-36, L6 for withdrawal. Ending a training does not wait for the evaluation module: HR ends it, the mentor's final evaluation and then the certificate follow (D1). The read-only HR list of trainings (current and previous) is in production (2026-11-02) | **Partly done** (in production since 2026-11-12, Worker `ca7ec2a0`, Pages `7272d5d9`; manually tested by the owner locally, no real Production action yet): HR ends an Active training as Completed, Ended early or Withdrawn, with the actual end date and reason (AD-63, NEW-32). Extension (NEW-35, answered 2026-11-12) in production since 2026-11-12 (Worker `422b35e8`, Pages `54722aca`; migration `AssignmentExtensions` applied on Neon): HR extends an Active training to a later planned end date with a mandatory reason, any number of times, with every extension kept. Transfer (AD-65, decided and revised 2026-11-13) in production since 2026-11-13 (Worker `beaf2d36`, Pages `0ac20f21`; migrations `AssignmentTransfers` and `TransferDecisions` applied on Neon; manually tested by the owner locally): the responsible HR transfers an Active training to another Employee today (at once) or schedules it for a later date (executed automatically on that date by the Worker's Cron Trigger), with a reason, and may cancel a scheduled transfer with a reason; every decision, both assignments and the link are kept; the latest mentor reads the earlier notes. Not built: return to Active (NEW-34); final evaluation and certificates follow separately (D1) |
| D-25 | Reports and export (all reports) | — | See D-40–D-45 | **Done** (all five reports in production, latest release 2026-12-12) |
| D-26 | Revoke a certificate (page stays and shows invalid) | Certificates | Rules recorded (AD-75 C16–C19, owner, 2026-11-28); HR revocation deployed 2026-12-05 (release C); nothing to revoke until the issuance is activated | **Blocked** (activation) |

### Employee

| ID | Feature (PDF) | Depends on | Why | Status |
|---|---|---|---|---|
| D-30 | Available trainees list, filterable by field, university and period, with CV view | — | — | **Done** (in production) |
| D-31 | "I want to train them" request with a short note | — | A cap per employee is open (Q5) | **Done** (in production) |
| D-32 | My trainees (current and past), with periodic progress notes | — | Notes of previous trainees not shown (B2); editing and readers (Q37); note date (Q40); notes only while Active (B5); after a transfer (L5); text rules (B7); access after a role change (B8) | **Partly done** (in production since 2026-10-29): the employee's own assignments; notes on their Active ones (author, time of saving, text); never deleted; audited |
| D-33 | Final evaluation: score per criterion, comment, hiring recommendation | — | Rules decided (AD-66, owner, 2026-11-14; answers Q3, Q11, Q12, Q13, Q31, N1–N7, L6 for withdrawals, NEW-37, NEW-38) | **Done** (in production since 2026-11-24, R27; L7 not implemented) |
| D-34 | Own mentor profile report | — | Answered (owner, 2026-12-08): NEW-03 (verbal-grade average) and NEW-13 (by year, year and field filters) | **Done** (deployed 2026-11-03; the grade, the years and the filters since 2026-12-08, `ddea269`): the employee's own trainees and assignments, verbal-grade average and yearly breakdown |

### Certificates

| ID | Feature (PDF) | Depends on | Why | Status |
|---|---|---|---|---|
| D-35 | Public certificate page with fixed link and verification code (`/c/<code>`) | Final evaluation (D-33) | Business decisions recorded (AD-75, owner, 2026-11-28; the domain answered by C13); deferred points in AD-75. The page is deployed (2026-12-05, release C) and answers "not available" until a certificate is issued; the issuance is not activated | **Blocked** (activation) |
| D-36 | QR code on the page and the printed copy, official PDF | D-35 | C8 decided (owner, 2026-11-30) and its upload page deployed (2026-12-05); the PDF (Browser Run, private R2) and QR are implemented in the issuer Worker, not deployed | **Blocked** (activation) |
| D-37 | Share on LinkedIn button | D-35 | Answered (AD-75 C22; owner decisions 2026-12-12: (1) a «Share on LinkedIn» link on both the trainee's certificate panel and the public verification page, only for a Public and Valid certificate; (2) a Private certificate shows no link, and the trainee's own panel (only) says to make it public to share it, the visibility never changing by itself; (3) an Invalid (revoked) certificate shows no link; (4) only a user-initiated LinkedIn post of the approved public URL `https://progineer-ims.pages.dev/c/:code` through LinkedIn's share link (`share-offsite?url=`, the URL encoded once): no Add-to-profile certification, LinkedIn OAuth or API, automatic post, Open Graph change, backend or database change) | **Deployed to Pages 2026-12-12** (`a945594`, `af442029`). Open Graph preview (OG-1 to OG-6): deployed to Pages 2026-12-12 (`887d700`, `d16bc842`). Actual certificate image (owner 2026-12-12): implemented locally, NOT committed, NOT deployed; needs migration `CertificatePreviewImages` and the activated issuance |

### Reports and export

| ID | Feature (PDF) | Depends on | Why | Status |
|---|---|---|---|---|
| D-40 | Monthly report: who trained during the month, with whom, field, from/to | — | — | **Done** (deployed 2026-11-03): HR and Admin. Every assignment whose recorded dates overlap the month (both days included), whatever its status; a transferred trainee is one row per assignment. Filters: month and year, field, employee. The field and employee choices are those that appear in recorded assignments (a field with accepted applications but no assignment yet is not offered): built so since 2026-11-03 (`8416147`) and retained by the owner (confirmed 2026-12-12; no earlier written record of the decision) |
| D-41 | Fields report: applications, accepted and completed per field | — | Answered (owner, 2026-12-07): NEW-39 (completed = final assignment `Completed` or `EndedEarly`, one per application) and NEW-12 (submission month in Asia/Hebron; the final assignment's mentor) | **Done** (deployed 2026-11-03; the completed count and the month and mentor filters since 2026-12-07, `6b94738`): HR and Admin. Every field, with applications (every status), Accepted applications and completed training periods; month, field and mentor filters. Production functional UAT: not recorded |
| D-42 | Mentor profile: trainees per employee over time and average evaluation | — | Answered (owner, 2026-12-08): the average (NEW-03, mentor-profile part: verbal grade, equal weights, final mentor, AD-68 G4 per viewer) and "over time" (NEW-13: by the year the training began); Admin access: none (NEW-02 answered 2026-11-16) | **Done** (deployed 2026-11-03; completed 2026-12-08): HR (every employee) and each employee (own). Distinct trainees and assignment records over every stored status (owner approval 2026-11-03). HR employee filter (RN-1, deployed 2026-11-04; the owner verified the "No matching employees" empty state in production, the other scenarios not yet confirmed). The verbal-grade average, the yearly breakdown and the year and field filters (NEW-03, NEW-13) deployed 2026-12-08 (`ddea269`): production functional UAT passed (owner-reported); the two-HR comparison (AD-68 G4) not verified in production |
| D-43 | Hiring pipeline: trainees recommended for hiring, ranked by evaluation | — | Answered (NEW-03, owner 2026-11-16; AD-76, owner 2026-12-08: latest training period, Submitted and Yes only, exact-mean ranking shown as the verbal grade, year/field/final-mentor filters, narrow AD-68 G4 exception) | **Done** (deployed 2026-12-12, `5ebbbc0`): production functional HR UAT passed (owner-reported); the cross-HR exception and the role denials not verified in production |
| D-44 | Trainee history: all trainings and contact notes of one trainee | — | Employee filter: NEW-14 answered (owner, 2026-12-12: assignment segment's own mentor; contact notes never filtered; within one trainee's history); deployed 2026-12-12 (`e3676ce`) | **Done** (deployed 2026-11-02; filters 2026-11-03): HR; trainees with at least one Accepted application; period and field filters on the trainings, offered from two trainings on, and the employee filter (NEW-14) since 2026-12-12; contact notes always complete. Production functional HR UAT of the employee filter 8/8 passed (owner-reported) |
| D-45 | Filter by period, field and employee, and export to Excel or PDF | D-40–D-44 | Filters built where their meaning is defined, all in production: monthly (month, field, employee); fields (month, field, mentor: NEW-12, 2026-12-07); trainee history (period, field; employee: NEW-14, 2026-12-12); mentor profile (employee, HR only, 2026-11-04; year and field: NEW-13, 2026-12-08); hiring pipeline (year, field and final mentor: AD-76, 2026-12-12) | **Done**: filters as listed. Excel and PDF export of all five reports (the first four deployed 2026-11-04, Pages `c81d55dc`, verified in production by the owner, AD-55; the hiring pipeline's 2026-12-12) |

### Notifications and e-mail

| ID | Feature (PDF §7) | Depends on | Why | Status |
|---|---|---|---|---|
| D-50 | Event e-mails and in-app notifications | The modules that raise each event; e-mail | Event e-mails of the existing workflows in production since 2026-11-11 (see status); "new trainee in your field" (Q14); 7-day and training-ended (lifecycle, scheduling, NEW-09); channels settled (Q42 answered 2026-11-10, AD-59: the PDF table exactly); delivery, retries and the Admin failed-e-mail page decided (AD-60); open NEW-19 to NEW-23, NEW-29 (answered: NEW-25 on 2026-11-10; NEW-24 for these e-mails and NEW-30 on 2026-11-11); the "email status" field | **Partly done** (deployed 2026-11-02, AD-50): in-app new application → HR, mentor request → HR, assignment approved / rejected → the employee; HR and Employee only; every HR member gets their own copy (owner, 2026-11-02). **E-mails (deployed and enabled 2026-11-11, Worker `55570602`, commit `098279f`; manually tested by the owner locally):** new application and new mentor request → every current HR user (NEW-24); application received, accepted, rejected with its reason → the trainee; mentor request approved or rejected → the employee; mentor assignment with field, start date, mentor's name and work e-mail → the trainee (NEW-30). Best effort only: no delivery record, retry or failed-e-mail page (Phase 3, 4). Not built: "new trainee in your field" (Q14), 7-day and training-ended notifications, the "email status" field |
| D-51 | Timed reminders using the Admin intervals: training ending in 7 days, late evaluation every 3 days, request pending more than 5 days | Scheduled jobs; lifecycle; evaluation | Late evaluation and approaching end decided (AD-66, NEW-37, NEW-38; 2026-11-14); NEW-05 and NEW-09 answered 2026-11-10 (AD-61, AD-62); the Worker's Cron Trigger exists (AD-65); e-mail transport available (AD-58) | **Partly done** (the intervals are stored): the 7-day and late-evaluation reminders are decided (AD-66) but not built. The pending-request reminder is fully decided (AD-61 items 4–17, NEW-24, NEW-26, NEW-31; owner 2026-11-14 and 2026-11-15) and **in production since 2026-11-15** (Worker `c007ee03`; first run 2026-11-16: no candidates, no failures), with a **launch cutoff** (AD-61 item 18, owner 2026-11-15: only requests created at or after the first production activation are reminded). The late-evaluation reminder (R28): further owner decisions and the approved e-mail texts in AD-74 (2026-11-24) and its Phase 3 decisions (2026-11-24 to 2026-11-28); **DEPLOYED TO PRODUCTION — 2026-11-28** (commit `e38ca45`; the first live scheduled run and e-mail delivery not yet verified). The 7-day notice is not built |
| D-52 | Weekly summary to HR | Scheduled jobs; e-mail | NEW-04 partly answered (AD-62: Thursday 09:00 Asia/Hebron, categories, window); NEW-27, NEW-28, NEW-31; L1 answered (AD-63); the scheduler (AD-65, NEW-05) and the e-mail transport (AD-58) exist | **Blocked** (decisions NEW-27, NEW-28, NEW-31) |
| D-53 | Bilingual (Arabic/English) e-mail templates | E-mail | NEW-07 and NEW-01 answered 2026-11-10 (AD-60: HTML with a plain-text alternative, Arabic first then English in one message, sender name ProGineer); templates of the event e-mails come with D-50 | **Partly done**: the bilingual HTML layout (Arabic first, then English, with an equivalent plain text, sender ProGineer) exists and is used by the trainee sign-in e-mail (deployed 2026-11-10, Worker `7ae6b96c`; verified in production by the owner on 2026-11-10) and by the eight event e-mails (deployed and enabled 2026-11-11, Worker `55570602`; manually tested by the owner locally). Not yet: templates for the reminders, weekly summary, training-ended and certificate e-mails (their features are not built); the three R28 evaluation e-mails and variants A and B (AD-74) use this layout and are **deployed to production since 2026-11-28** (live delivery not yet verified) |

## Dependency order

```
Authentication (staff, trainee) ─► Trainee: applications (+ R2 files) ─► HR: applications & contact log
        ─► Employee: mentor requests ─► HR: assignment ─► Employee: progress notes        (built)
        ─► Running training (L-decisions) ─► Final evaluation (N-decisions, Q3) ─► Certificates ─► remaining reports
E-mail transport: Gmail SMTP (AD-58, operational since 2026-11-10). Event e-mails and scheduled jobs follow each module whose events they report.
```
