# Deployment: Cloudflare Pages (frontend)

The React frontend (`frontend/`) is a static site deployed to **Cloudflare Pages** with Cloudflare's official CLI, Wrangler (a dev dependency, pinned).
The API runs as a separate Worker (`backend-workers/`) reached through Pages Functions on the same origin; see *API* below. The ASP.NET Core API is unchanged and not deployed.

## Configuration in the repo
| File | Purpose |
|---|---|
| `frontend/wrangler.toml` | Pages project name (`progineer-ims`) and build output (`./dist`). No Workers code, no secrets |
| `frontend/public/_headers` | Security headers on every response (CSP allowing only self, Google Fonts and Google Identity Services; `X-Frame-Options: DENY`; `nosniff`; HSTS; strict referrer), plus long-term caching of hashed assets |
| SPA routing | No `404.html` is shipped, so Pages serves `index.html` for unknown paths and React Router handles `/sign-in`, `/admin/…` and other deep links |
| `VITE_API_BASE_URL` (build-time, optional) | Absolute API URL when the API lives on another origin. Default `/api` (same origin). If set, also add that origin to `connect-src` in `_headers` and to the API's `Cors:AllowedOrigins` |

## Deploy
```bash
cd frontend
nvm use
npx wrangler login            # once: browser-based OAuth approval of your Cloudflare account
npm run deploy                # type-check + build, then `wrangler pages deploy` (creates the project on first run)
```
Credentials are stored by Wrangler in your user profile, never in the repo. For CI, use a scoped `CLOUDFLARE_API_TOKEN` secret (Pages: Edit) and `CLOUDFLARE_ACCOUNT_ID`, never committed.

## API: the Worker behind the Pages site (same origin)

```
browser ──► https://progineer-ims.pages.dev
              ├─ static React build (dist/)                       all other paths
              └─ Pages Functions (frontend/functions/)            /api/*  and  /health
                    └─ service binding "API" ──► Worker "ims-api" (backend-workers/, no public URL)
                                                    └─ pg over TLS (verify-full) ──► Neon ims_db (pooled host)
```

- The browser only talks to `progineer-ims.pages.dev`, so the `SameSite=Strict`, `Secure`, `HttpOnly` session cookie works and CORS stays off.
- The Worker has no route, no `workers.dev` and no preview URL; only the Pages project can call it.
- `frontend/wrangler.toml` declares the binding (`[[services]] binding = "API", service = "ims-api"`). The two functions forward the request unchanged.
- Free plan: each API call is one Pages Function invocation plus one Worker invocation (100,000 requests per day in total); static files are free and unlimited.

### Deploy (in this order)
```bash
# 1. Worker (backend-workers/): code first, then the secrets
cd backend-workers
npx wrangler deploy
npx wrangler secret put DATABASE_URL      # Neon pooled host, sslmode=verify-full, no channel_binding
npx wrangler secret put SESSION_SECRET    # openssl rand -base64 48
npx wrangler secret put SMTP_USER         # the Gmail address that sends (AD-58)
npx wrangler secret put SMTP_APP_PASSWORD # its Gmail App Password; never in a file, log or chat
# 2. Site (frontend/): the build with the functions and the binding
cd ../frontend && npm run deploy
```
Deploying the site before the Worker exists breaks `/api` (the binding has nothing to call).
With `EMAIL_PROVIDER=smtp` in `wrangler.jsonc`, a missing or invalid `SMTP_USER` / `SMTP_APP_PASSWORD` stops every API
request with a configuration error: put both SMTP secrets **before** deploying a version that has that setting (an older
version ignores them).
`EVENT_EMAILS` (Worker var in `wrangler.jsonc`, **`enabled`** since 2026-11-11, commit `098279f`) controls the event e-mails of PDF §7 (Phase 5: application
received, accepted and rejected with its reason to the trainee; new application and new mentor request to every user whose
current role is HR, one separate e-mail each (NEW-24); mentor request approved or rejected to the employee; the mentor
assignment to the trainee with the field, start date, and the mentor's name and work e-mail (NEW-30)). Only `enabled` turns them on; empty or absent is off; any other
value stops the API with a configuration error. **Enabled in production since 2026-11-11** (owner decision; Worker `55570602`). The
tests keep it off (`vitest.config.ts`). `wrangler dev` reads `wrangler.jsonc` too, so a local run sends real event e-mails
unless `.dev.vars` sets `EVENT_EMAILS=disabled`. Each e-mail is sent once, after the business change has committed, in the background:
best effort, with a log line per outcome (event kind and record id only). There is **no delivery record, no retry and
no failed-e-mail page** (Phase 3, AD-60 items 5–10, deferred), so a failed or interrupted send is lost; the owner
accepted these temporary limits when enabling it. To turn event e-mails off, set `disabled` and deploy (or roll back,
below). Sign-in e-mails do not depend on it.

### Check
- `https://progineer-ims.pages.dev/health` → `Healthy` (Worker → Neon).
- `/api/auth/config` → the client id and the staff domains `["stu.najah.edu", "progineer.net"]` (AD-45).
- `/api/auth/me` → 401 when signed out.
- Every `/api/*` response carries `Cache-Control: no-store` (unless it sets its own) and `X-Content-Type-Options: nosniff`;
  `/health` keeps its own `no-store, no-cache`. Signed out, an unknown `/api/*` path is 401 (sign-in is required first).
  A request from a foreign `Origin` gets no `Access-Control-*` headers (`CORS_ALLOWED_ORIGINS` is empty: same origin).

### Scheduled jobs: Cron Triggers (AD-65, in production since 2026-11-13)
- `wrangler.jsonc` `triggers.crons`: `5 3,21,22 * * *` (UTC) runs the **due transfer decisions** (scheduled trainee
  transfers, AD-65; `src/scheduled.ts`). Since 2026-11-15 a second trigger, `0 6,7 * * *`, runs the pending-request
  reminders (next section). The weekly summary of AD-62 was not built at the time; it runs on the `0 6,7 * * *`
  trigger since 2026-12-17 (R48, closed 2026-12-20).
- **Timing and daylight saving:** Cron Triggers run in UTC; Asia/Hebron is UTC+2 in winter and UTC+3 in summer. 21:05
  UTC is 00:05 Asia/Hebron in summer and 22:05 UTC is 00:05 in winter, so a transfer dated D normally executes about
  five minutes after D starts in Palestine; the other of the two runs finds nothing new or retries. 03:05 UTC (05:05 or
  06:05 Asia/Hebron) is a catch-up run. Which decisions are due never depends on the run time: every Pending decision
  dated today or earlier **in Asia/Hebron** (computed from the clock, daylight saving included) is executed.
- **Between midnight and the run** (normally a few minutes), the outgoing mentor's new notes and HR's extend, complete
  and withdraw on that assignment are refused with 409 `assignment.transfer_due`, so nothing is written to an
  assignment that ends the day before.
- **Failures and outages:** each decision runs in its own transaction as the `System` audit actor; a failure rolls that
  decision back and keeps it Pending for the next run; if runs are missed (the Worker or Neon unavailable), the next
  successful run executes the decision with **its own dates** (outgoing ends D−1, incoming starts D) and records the
  actual time in `assignment_transfers.transferred_at`. Concurrent or repeated runs are harmless (row locks, the
  Pending status check and the unique links). Each run logs one line `Scheduled transfers run` with counts only
  (`due`, `executed`, `voided`, `skipped`, `failed`); a failed decision logs its id and error name, never personal data.
- **Free plan:** five Cron invocations a day since 2026-11-15 (three for transfers, two for the reminder check) (each one short query when nothing is due), far below the limits; each
  run wakes the Neon compute briefly.
- **Production:** deployed with Worker `beaf2d36-e98b-4978-9415-495d3e2d56bb` (2026-11-13); `wrangler deploy` reported
  `schedule: 5 3,21,22 * * *`. The `/__scheduled` test route exists only under `wrangler dev --test-scheduled`: in
  production the Worker has no public URL, and that path on the site is the ordinary SPA page.
- **Local:** `npx wrangler dev --test-scheduled` (from `backend-workers/`), then
  `curl "http://localhost:<port>/__scheduled?cron=5+3,21,22+*+*+*"` runs the job once against the database in
  `.dev.vars`. Since NEW-05 the handler tells the triggers apart by their exact cron expression, so the `cron`
  parameter must be the configured one (`5 3,21,22 * * *` or `0 6,7 * * *`); any other expression runs nothing.
- **Release order (when authorized):** Neon backup → migrations `AssignmentTransfers` and `TransferDecisions` → the
  `ims_app` grants for `assignment_transfers` and `transfer_decisions` (`scripts/ims-app-grants.sql`) → Worker (it
  brings the Cron Trigger) → Pages. A Worker without the tables would fail every transfer request and every cron run.
  Cron Triggers are configured on the Worker, not stored in each version: when rolling back to a version without a
  `scheduled` handler, check in the dashboard whether the trigger must also be removed (`wrangler triggers deploy`
  with a configuration without `crons`).

### Scheduled job: pending-request reminders (NEW-05, AD-61 items 4–18): in production since 2026-11-15
- A second Cron Trigger in `wrangler.jsonc`: `0 6,7 * * *` (UTC), next to the unchanged `5 3,21,22 * * *`. Only the
  run at 09:xx Asia/Hebron acts (07:00 UTC in winter, 06:00 UTC in summer, computed from the clock with daylight
  saving); the other run of the day does nothing. Each check reads `pending_request_alert_days` and reminds each
  request overdue by N × 24 hours and not yet reminded (missed runs included), once
  (`src/features/notifications/pendingRequestReminders.ts`), but **only requests created at or after the launch
  cutoff** (AD-61 item 18): `submitted_at` / the mentor request's own `requested_at` `>=` `PENDING_REMINDERS_ACTIVATED_AT`.
- **Launch cutoff `PENDING_REMINDERS_ACTIVATED_AT`** (`wrangler.jsonc` `vars`, not a secret): the UTC instant of the
  **first** production activation, written `YYYY-MM-DDTHH:MM:SSZ`. It is committed **empty**: a Worker deployed with
  it empty or invalid runs the trigger but does nothing (one error line `PENDING_REMINDERS_ACTIVATED_AT is missing or
  invalid`, no database access, nothing claimed or sent). **Set it once**, in the release commit, to the UTC time at
  which that release is deployed (taken immediately before `wrangler deploy` and recorded in the release notes), and
  **never change or remove it afterwards**: every later `wrangler deploy` re-sends the committed value, so redeploys
  and restarts keep it. Never set it with `--var`, the dashboard or a secret, which the next deploy would not keep.
  Requests created before it are never reminded.
- Needs `EVENT_EMAILS=enabled`; while it is off nothing is attempted or recorded. E-mails go through the existing SMTP
  sender, one attempt each, no retry. Logs: one `Pending-request reminders run` line with counts only, and the usual
  per-e-mail lines (kind and record id only).
- **Release order (followed on 2026-11-15):** Neon backup → migration `PendingReminders` → the `ims_app` grants for
  `pending_reminders` (`scripts/ims-app-grants.sql`) → Worker (it brings the new trigger; check that `wrangler deploy`
  reports both schedules and that the deployed version shows `PENDING_REMINDERS_ACTIVATED_AT` with the committed
  value) → Pages (only the Audit log labels). A Worker without the table fails every reminder claim, which is logged
  and retried by the next daily check. **First run:** because of the launch cutoff, requests created before the
  activation instant are never reminded, so the first runs send **nothing** until a request created after activation
  has been pending for N × 24 hours (5 days by default). The six Submitted applications found overdue in production on
  2026-11-15 (read-only first-run audit) were all created before any activation and are **excluded**: they must not
  be reminded because NEW-05 is deployed. Recalculate the first-run impact at release time with the cutoff applied
  (read-only: `submitted_at` / `requested_at` `>= <cutoff>` and older than N × 24 hours; expected 0 for at least the
  first N days). To confirm in production: the first `Pending-request reminders run` log line shows `activatedAt` equal
  to the committed value and `candidates: 0`, and `pending_reminders` stays empty.
  **Rollback:** a Worker version from before NEW-05 runs the transfers job on every trigger, so with the new trigger
  still configured it would run transfers twice more a day (harmless: idempotent); remove `0 6,7 * * *` with
  `wrangler triggers deploy` if rolling back. The rollback target is the version deployed just before NEW-05 (today
  `950d83d5`); the migration can stay (the old Worker never reads `pending_reminders`) and its `Down` must never be
  run (it would drop the reminder history). Re-deploying NEW-05 later must keep the **original**
  `PENDING_REMINDERS_ACTIVATED_AT`, never a new time.
- **Production release (2026-11-15):** backup `pg_dump` 18:33:02 UTC (`IMS-backups/neon-2026-11-15-new05-release`, outside the
  repository, SHA-256 `0c48c926…`); migration `PendingReminders` 18:33:28 UTC and the `ims_app` grants 18:33:39 UTC on Neon
  `ims_db` (schema `public`; 14 migrations; existing data unchanged); test fix `7196336` and release commit `c583140`
  (`PENDING_REMINDERS_ACTIVATED_AT=2026-11-15T19:10:00Z`, 21:10 Asia/Hebron); Worker `ims-api` version
  `c007ee03-2316-4ae1-83d1-9ccdf69b4ca4` created 18:55:05 UTC, before the cutoff, reporting both schedules; it also
  carries the AD-67 deadlock fix (`a90bad4`). Pages not redeployed (`b516b290`; only the Audit log labels for
  `pending_reminders` are missing there). **First run (2026-11-16, about 09:01 Asia/Hebron):** `Pending-request
  reminders run` with `candidates: 0`, `failed: 0`, `emailsFailed: 0`; no Cloudflare errors; `pending_reminders` empty.
  No eligible request yet: the production e-mail delivery path has not been exercised.

### Scheduled job: late-evaluation reminders (R28, AD-74): in production since 2026-11-28
- **Deployed to production on 2026-11-28** (release record below: commit `e38ca45`, Worker `6946abc2`, Pages
  `74b85625`, migration `EvaluationReminders` and its grants). The first live scheduled run and live e-mail delivery
  are not yet verified.
- Runs on the existing `0 6,7 * * *` trigger, at the same 09:xx Asia/Hebron check as the pending-request reminders, as
  an independent job (a failure of one does not stop the other); the Cron schedules are unchanged. HR's ending
  (Completed or EndedEarly) creates the tracking record in the same transaction (if it fails, the ending is rolled
  back, owner decision) and sends the initial request (in-app, and e-mail after the commit).
- **No activation switch:** a deployed Worker starts the R28 behaviour at once; with `EVENT_EMAILS=enabled` in
  production its e-mails too. Only endings recorded after that are tracked (no backfill).
- **Release order** (followed on 2026-11-28, each step separately authorized): verified backup and approved preflight → migration
  `EvaluationReminders` → the `ims_app` grants (`scripts/ims-app-grants.sql`), verified → Worker → Pages →
  post-deployment checks and monitoring of the scheduled runs. A Worker without the tables would fail HR's training
  endings, so the database steps come first.
- **Workers Free:** the owner keeps the Free plan; the possible CPU/resource-limit risk of the daily run (up to two SMTP
  connections per reminder, shared invocation with the pending-request reminders) is accepted as unproven; monitor the
  first runs after a release (the `Evaluation reminders run` log line carries counts only).

### One-time catch-up: the incoming-mentor e-mail of an already-executed transfer (AD-65; run once on 2026-11-13)
For a transfer executed **before** the incoming-mentor e-mail was deployed, `backend-workers/scripts/transfer-email-catch-up.ts`
sends that one e-mail once, with the Worker's own template and Gmail sender, after the owner's authorization. It reads
production in a READ ONLY transaction (rolled back), never writes to the database and never re-executes anything.
It refuses unless `--transfer` is one exact `assignment_transfers.id` whose decision is Executed and `--expect` equals
the masked address of that transfer's incoming mentor; it is a dry run unless `--send` is given (`--check-smtp` adds an
SMTP login check that sends nothing); with `--send` it first creates the `--record` file exclusively (mode 600, status
`SENDING`) and refuses if it already exists, so it never sends twice, also not after an interrupted run; there is no
automatic retry. The outcome is the SMTP server's answer, never the record's existence: `ACCEPTED` (250 with the
recipient accepted; exit 0), `FAILED` (an explicit refusal or a refused connection: nothing was handed over; exit 1) or
`UNKNOWN` (timeout, dropped connection or an unexpected answer: it may have been accepted; exit 3; never resend without
a manual check). A record left at `SENDING` is also unknown. Acceptance by Gmail is not proof of delivery to the inbox.
Secrets: the database string from the environment (`CATCH_UP_DATABASE`, the read-only `ims_app` string from the
user-secrets), SMTP from `.dev.vars`, normalized like the Worker secrets that were piped from it on 2026-11-10 (quotes
removed, spaces removed from the App Password); its SMTP lines have not changed since, and no Worker secret has changed
since (the last "Secret Change" version is from 2026-11-10), so it is the production sender. Nothing secret is printed or
recorded: the record holds the transfer id, masked recipient, subject, field, dates, masked sender, outcome, SMTP code and
message id.
```bash
cd backend-workers && nvm use
node_modules/.bin/esbuild scripts/transfer-email-catch-up.ts --bundle --platform=node --format=esm \
  --packages=external --outfile=node_modules/.cache/ims-ops/transfer-email-catch-up.mjs
export CATCH_UP_DATABASE="$(cd ../backend && dotnet user-secrets list --project src/Ims.Api | sed -n 's/^ConnectionStrings:NeonApp = //p')"
node node_modules/.cache/ims-ops/transfer-email-catch-up.mjs --transfer <transfer id> --expect <masked address> \
  --site https://progineer-ims.pages.dev --record ~/Desktop/IMS-backups/ops/transfer-email-<transfer id>.json \
  --check-smtp   # dry run: shows the masked recipient and content, checks the SMTP login, sends nothing
# after the owner confirms the dry run: the same command with --send instead of --check-smtp, once
unset CATCH_UP_DATABASE
```

### Current deployment (2026-12-20, Pages: table text aligned with its column in RTL and LTR)

Owner approval 2026-12-20. **Pages only:** `ims-api`, the certificate issuer, the database, secrets, bindings and
schedules were not changed.

- **Active in production** (checked 2026-12-20):
  - Pages `progineer-ims` `1a2ed825-2c70-49f5-ac55-8695139d8d87` (source `ed754fa`), production since 2026-12-20
    about 11:43 UTC; main bundle `assets/index-DnF1-G9s.js`;
  - Worker `ims-api` `1baa76fe-83fa-4067-881a-78ec338b6a45`, unchanged;
  - Worker `ims-certificate-issuer` `db02ba94-d1a3-4d8e-a882-475b20f52b2a`, unchanged;
  - Neon `ims_db` with 32 migrations, unchanged.
- **What changed** (defect fix, commits `caa59d2` and `ed754fa`): in Arabic, a Latin name, field, reason or note made
  its whole table cell left-to-right, so the text sat at the wrong edge of its column. The text now keeps its own
  direction on an inner element (`dir="auto"`) while the cell keeps the page direction. Pages: HR Certificates (trainee
  name, field), HR Trainings (reason column of earlier trainings), Employee My Trainees (request note and rejection
  reason). Detail dialogs and progress notes are unchanged.
- **Pre-flight:** `main` = `origin/main` = `ed754fa`, clean tree; since the previous Pages source `6c9549d`, the
  `frontend/` diff held only the 3 page files and 4 test files of the fix, and the Pages Functions were unchanged (the
  other commits, `8d3df3f` and `1b27b43`, are the issuer and documentation). Frontend tests 835 of 835, build and
  Prettier passed.
- **Verification (2026-12-20):**
  - `/health` `Healthy`; the live `index.html` serves the new bundle; HSTS and CSP headers present.
  - The three pages on the production site in headless Chrome, API answers replaced by synthetic data (no real account
    or record): Arabic and English, 1280 and 390 px wide. English, Arabic, mixed and empty values all aligned with
    their column header (within 1 px; 17 of 17 per combination), no table cell with its own direction, no sideways
    scroll, no console or page errors.
  - Public pages (home, sign-in, certificate page): 200; their only console entry is the expected 401 of
    `/api/auth/me` when signed out, the same on the previous version `a35f82e5`.
- **Status: deployed and technically verified.** **Manual acceptance check remaining:** a visual check of the three
  pages signed in with real accounts and real data, in Arabic and English.
- **Rollback (Pages only; nothing else to undo):** promote the previous production deployment `a35f82e5` (source
  `6c9549d`) in the Cloudflare dashboard (Pages → `progineer-ims` → Deployments → Rollback). Earlier: `136cd0e2`,
  `7b90d7f8`.
- **Other open items at this release:** R48 is closed (the owner confirmed receipt of the first weekly summary in the HR
  inbox). Still open: R47 (no training notice yet; the only Active training becomes eligible on 2027-01-25) and an
  issuance on issuer `db02ba94` (no certificate has been waiting since its activation).

### Previous deployment (2026-12-17, certificate issuer cleanup)

Owner approval 2026-12-17, after the first weekly HR summary (R48) was verified. **Issuer only:** `ims-api`, Pages, the
database, secrets and schedules were not changed. The releases of 2026-12-13 to 2026-12-15 (issuer `f4b34bfe`, then
secret changes up to `f19954f4`; `ims-api` `1baa76fe`; Pages up to `a35f82e5`) are not recorded in this file yet.

- **Active in production** (read-only check, 2026-12-18):
  - Worker `ims-certificate-issuer` `db02ba94-d1a3-4d8e-a882-475b20f52b2a` (source `8d3df3f`), at 100% since
    2026-12-17 07:58 UTC (09:58 Asia/Hebron);
  - Worker `ims-api` `1baa76fe-83fa-4067-881a-78ec338b6a45`, unchanged;
  - Pages `progineer-ims` `a35f82e5-0c09-4b59-bed5-701716ac067c` (source `6c9549d`), unchanged;
  - Neon `ims_db` with 32 migrations, unchanged.
- **What changed:** commit `8d3df3f` removed the completed one-time historical preview backfill (its code, 8 tests, the
  `pdfjs-dist` dependency and its build rule). Issuer bundle 5,239.10 KiB → 3,218.54 KiB. Normal issuance and preview
  generation are unchanged; the `ims-api` bundle is byte-identical (built from `c432cd3` and from `8d3df3f`).

| Date (UTC) | Step | Evidence |
|---|---|---|
| 2026-12-17 07:57 | Pre-flight | Clean `8d3df3f` = `origin/main`; active versions as expected; outside ±15 minutes of a Cron run; `npm run build:issuer` and its bundle check passed |
| 2026-12-17 07:57:31 | Upload without traffic: `db02ba94` | `wrangler versions upload --config wrangler.issuer.jsonc` |
| 2026-12-17 07:57 | Comparison with `f19954f4` | Bindings (`FILES`, `BROWSER`), the five secret names, handlers, compatibility date and flags: identical |
| 2026-12-17 07:58:04 | Activated `db02ba94` at 100% | `wrangler versions deploy`; afterwards versions, secret names, both schedules, `/health` and the database unchanged |
| 2026-12-17 21:05 to 2026-12-18 07:00 | Scheduled runs on `db02ba94` | **5 of 5 `success`, 0 errors** (21:05, 22:05, 03:05, 06:00, 07:00 UTC; 21.1–24.8 ms CPU). `ims-api`: 5 of 5 `success` |

- **Retrospective verification (read-only, 2026-12-18 about 08:10 UTC):** no audit row since the activation (last id 325)
  and every count unchanged; `PREVIEW_BACKFILL` absent; the existing certificate still Valid and Public; its PDF and
  preview image match the recorded size and SHA-256 (the image is the approved one); the QR code in the image leads to the
  certificate's page; the Open Graph tags are correct (checked with a simulated LinkedIn request); an unknown code gets
  the neutral answer.
- **Status: operationally complete.** **Not verified:** an issuance on `db02ba94`. No certificate was waiting, so every
  run since the activation was idle; the next real certificate (its PDF, preview image and e-mail) confirms it.
- **Evidence limits:** Workers Logs not readable (403), so the run results come from Cloudflare analytics and the
  database. The issuer's slowest idle run took about 6.7 s wall time (about 3.2 s on 2026-12-15), with the same CPU and no
  error; the cause is not known without logs.
- **Still open, separately:** R48 (the first weekly summary, 2026-12-17 07:00 UTC: one delivery, `Accepted` by the SMTP
  server; receipt in the HR inbox not confirmed yet); R47 (no training notice yet: the only Active training becomes
  eligible on 2027-01-25).
- **Rollback (issuer only; nothing in the database to undo):**
  `npx wrangler versions deploy f19954f4-25f0-4270-8d73-9e990d1a65ed@100% --config wrangler.issuer.jsonc`. That version
  still contains the backfill code, disabled (its secret does not exist).

### Earlier deployment (2026-12-12, actual certificate image as the LinkedIn preview)

Owner decision 2026-12-12 (decisions.md AD-75 C22; certificate-lifecycle.md «Social previews»). Commit `68de1b8`
(pushed to `main` 2026-12-12). Each step below was separately authorized; times are from the release logs (kept outside
the repository, `IMS-private-backups/release-PI/prod-logs`).

- **Active in production** (read-only check, 2026-12-12 22:42 UTC):
  - Worker `ims-api` `2235171b-7e13-4973-a328-f5d1d0b0384a`;
  - Worker `ims-certificate-issuer` `4f9a1a8a-045b-478d-bb85-6916dc3dc695`;
  - Pages `progineer-ims` `225e950f-9f6d-4329-8d70-ff89f51f6ba5` (source `68de1b8`);
  - Neon `ims_db` with 30 migrations.

  No binding, variable, secret or Cron change: each new version was compared with the active one before activation,
  and the Pages production configuration still has only `API` → `ims-api` and no variables.

| Date (UTC) | Step | Evidence |
|---|---|---|
| 2026-12-12 20:57 | Backup (AD-54): `neon-2026-12-12-phase1-20261212T205703Z` | Encrypted; restore drill passed; `pg_amcheck` OK; every row count equal to the source. The migration and grants were rehearsed on the restored copy in a network-less container |
| 2026-12-12 21:35:37–41 | Migration `20261212194138_CertificatePreviewImages` | Guarded single-transaction script `apply-PI.sql` (SHA-256 `999b5f3e…551c`) through `ims-prod-apply.sh`; exit 0. Only additions; every existing row count unchanged |
| 2026-12-12 21:35:57–59 | `ims_app` grants: `SELECT` and column `INSERT` on `certificate_preview_images` | `apply-PI-grants.sql` (SHA-256 `f5a7b889…9000`), exit 0; no UPDATE, DELETE or TRUNCATE; nothing for `ims_issuer` or PUBLIC |
| 2026-12-12 22:20:48 | `ims-api` `2235171b` (previous `6d6f10fc`) | Image endpoint and `preview` flag; negative paths verified (the same neutral 404, `no-store`); 0 errors in analytics |
| 2026-12-12 22:33:12 | Issuer `4f9a1a8a` (previous `37d57cc4`) | Configuration identical to the previous version; its first scheduled run (03:05 UTC) was **pending** at the last check |
| 2026-12-12 22:42 | Pages `225e950f` (previous `d16bc842`) | `/c/:code` fail-closed checks, the generic image (1200 × 627) and SPA routes verified |

- **NOT VERIFIED in production:**
  - a screenshot through the issuer's `BROWSER` binding;
  - a certificate image served by the endpoint;
  - LinkedIn's rendering of it;
  - the existing certificate, directly (its code was not used).

  No preview image exists yet: the one issued certificate keeps the generic image, and no backfill is authorized.
- **Known limits:**
  - no separate timeout on the screenshot;
  - its CPU and wall time not measured;
  - Browser Run Free limits;
  - Workers Logs not readable (403);
  - `preview` taken from the recorded row, not a fresh R2 check.
- **Rollback (Worker and Pages only; never the migration's `Down`, the table and any R2 objects stay):**
  - Pages: dashboard → `progineer-ims` → Deployments → `d16bc842-d8cd-4c89-9e46-55a72f6384a6` → Rollback.
  - Issuer: `npx wrangler versions deploy 37d57cc4-b9b7-4fd8-95c5-dc3d56625a3e@100% --config wrangler.issuer.jsonc`.
  - `ims-api`: `npx wrangler versions deploy 6d6f10fc-a20f-4d48-99c8-9744d76be254@100%`.

  Never deploy an `ims-api` that reads the table against a database without the migration.
- **Issuer Worker before this release** (not recorded at the time; observed read-only on 2026-12-12 from Cloudflare's
  version history and the database):
  - uploaded 2026-12-06 21:57 UTC from `ee375cc` (`2de3104a`, «deployed DISABLED»);
  - made active through secret changes up to `37d57cc4` (2026-12-07 10:47 UTC), with `BROWSER` and `FILES`;
  - 30 scheduled runs to 2026-12-12, all `success`;
  - the first certificate issued 2026-12-10 22:05 UTC (275.8 ms CPU, 14.7 s wall);
  - the `ims_issuer` role exists.

### Earlier deployment (2026-12-12, reports module: fields, mentor profile, hiring pipeline, trainee history)

- **Active in production** (read-only check, 2026-12-12): Worker `ims-api` version
  `6d6f10fc-a20f-4d48-99c8-9744d76be254` at 100%; Pages `progineer-ims` deployment
  `1e6dbcb6-5866-489d-a20a-fd058d4db47f` (source `e3676ce`). No migration, no grant, no binding, variable, secret or
  Cron change in any of the releases below (the 20 Worker bindings compared by name, type and value fingerprint before
  each activation). The procedure was the usual one: `wrangler versions upload`, bindings compared with the active
  version, `wrangler versions deploy <id>@100%`, then `npm run build` and `wrangler pages deploy dist --branch main
  --commit-hash <sha>`.
- **Release history** (oldest first; only the last row is active):

  | Date (UTC) | Release | Commit | Worker version | Pages deployment | Verification |
  |---|---|---|---|---|---|
  | 2026-12-07 21:39 | Fields report: completed count, submission-month and final-mentor filters (NEW-39, NEW-12) | `6b94738` | `b48f113b-bcfe-4d98-af62-102dbc70910a` | `64fc6d69-ca00-412f-96c2-49593f535241` | Local tests passed; production functional UAT not recorded; production role checks not verified |
  | 2026-12-08 09:53 | Mentor profile: verbal-grade average, yearly breakdown, year and field filters (NEW-03, NEW-13) | `ddea269` | `9ed3a6ad-6145-4b51-a684-eb15d79d9ef4` | `cfff51ff-d1dd-405a-853d-38233ac0babd` | Local tests and local UAT passed; signed-out smoke checks passed; production functional UAT passed (owner-reported); the two-HR comparison (AD-68 G4) and the role denials not verified in production |
  | 2026-12-12 16:05 | Hiring pipeline (R41, AD-76) | `5ebbbc0` | `886e6c56-cc7f-4fde-8750-7f513d457a98` | `913b78b3-3c24-4436-87b5-e7800300e241` | Local tests and local UAT passed; signed-out smoke checks and analytics (0 errors) passed; production functional HR UAT passed (owner-reported); the cross-HR exception, AD-68 G4 on the individual evaluation endpoint and the role denials not verified in production |
  | 2026-12-12 17:21 | Trainee history employee filter (NEW-14) | `e3676ce` | `6d6f10fc-a20f-4d48-99c8-9744d76be254` | `1e6dbcb6-5866-489d-a20a-fd058d4db47f` | Local tests (Worker 1,325, frontend 743) and local UAT passed; signed-out smoke checks and analytics (0 errors) passed; production functional HR UAT 8/8 passed (owner-reported); the Admin, Employee and Trainee denials not verified in production as separate tests |

- **Rollback:** each row's predecessor is the previous row (before 2026-12-07: Worker `1903975f`, as recorded in the
  2026-12-07 version message). Worker: `npx wrangler versions deploy <previous version>@100%`; Pages: Cloudflare
  dashboard → `progineer-ims` → Deployments → the previous production deployment → Rollback. From the active release the
  rollback point is Worker `886e6c56-cc7f-4fde-8750-7f513d457a98` and Pages `913b78b3-3c24-4436-87b5-e7800300e241`.
- **Not recorded in this file:** the frontend table and audit-log releases between 2026-12-05 and 2026-12-07 (`2f7f615`,
  `e473fd1`, `8156ce7`).

- **Pages-only releases on 2026-12-12 after the row above** (Worker unchanged at `6d6f10fc`): R33 «Share on LinkedIn»
  (`a945594`, Pages `af442029`) and the generic Open Graph preview of `/c/:code` (`887d700`, Pages `d16bc842`, then
  the active Pages deployment). Production verification of both: partial.

### Earlier deployment (2026-12-05, release C: certificates infrastructure, issuance NOT activated at the time)
- **Status: DEPLOYED TO PRODUCTION — 2026-12-05 (Phase 4B), certificate issuance and certificate e-mails OFF.**
  - **Deployed:** certificate migrations 22–29 and their `ims_app` grants; the certificate code paths of `ims-api`
    and the matching site (the inline certificate template editor, eligibility rules and the evaluation limits; a
    `Preparing` certificate record prepared in the same transaction as a final-evaluation submission or correction
    (R27 integration); the certificate notification outbox, which only records; public verification `/c/:code` and the
    trainee's certificate list and visibility; HR certificate management pages; the HR signature page `/hr/signature`
    (C8 upload, own account only); trainee profile completion and application editing).
  - **Implemented but NOT activated:** actual issuance (Browser Run PDF, R2 storage under `certificates/`,
    `ims_issue_certificate`), the dedicated issuer Worker `ims-certificate-issuer` (not deployed), the certificate-ready
    and reactivation e-mails and every certificate e-mail delivery, the C20 reactivation flows and C8 activation.
    Gates in production: `HR_SIGNATURE_IMPLEMENTED = false` (code), `CERTIFICATE_OPERATIONS` and `CERTIFICATE_EMAILS`
    absent on `ims-api`, no `ims_issuer` role, no issuer secrets, no Browser Run binding on `ims-api`.
    See [certificate-lifecycle.md](certificate-lifecycle.md).
- **Source:** commit `8c695f09bf5688c11359526d760ce4ac8fe4e4da` (`main`, GitHub), the 18 commits after `e38ca45`
  (`aa81f2c` … `8c695f0`). No release tag was created.
- **Backup (AD-54):** `neon-2026-12-05-phase1-20261205T185017Z` (outside the repository): `pg_dump -Fc` in a READ ONLY
  snapshot, 18:50:22–18:51:27 UTC, 200,076 bytes, plaintext SHA-256
  `53ec95dd9b9f2bf7f78d8351c59f654a0f167be808288112a6db896c8730058c`, kept only encrypted (AES-256-CBC, PBKDF2; the
  encrypted file's SHA-256 `e586194664a0affd4e88b0f0b8accbf613ce8f5d483db74f01a2a6ffdbe11cee`; the passphrase in the
  owner's macOS Keychain). **Restore drill passed** in a disposable container (single transaction, exit 0; 21
  migrations, 28 tables, 87 triggers, every table's row count equal to the source; `pg_amcheck --heapallindexed` OK).
  The release scripts were then rehearsed on that restored copy: both exit 0, the 413 existing rows and every existing
  object and ACL unchanged (only additions), R27 with certificate preparation 8/8, and the previous Worker `e38ca45`
  3/3 against the migrated schema. The disposable container was removed.
- **Neon `ims_db` (PostgreSQL 18.7):**
  - Migrations 21 → **29** (`20261129144711_CertificatePreparation` … `20261130183800_HrSignatures`), applied at
    21:06:08–21:06:33 UTC as the schema owner over the direct endpoint (TLS verify-full) with the guarded
    single-transaction script `apply-C.sql` (SHA-256 `80e0bcc00312d78558f885311c7807f2190480be9f651a780b5165af3b74f2cc`:
    guards on the database, the role, the exact 21-entry history and the absence of certificate objects; `lock_timeout`
    5 s; the EF script for migrations 22–29 unchanged; a post-check before COMMIT). Exit 0, no errors. Its guards were
    tested beforehand on disposable copies (wrong database or role, unexpected history, a stray certificate table,
    a held lock, an injected failure): each refused without changing the copy.
  - The `ims_app` grants (`scripts/ims-app-grants.sql`, byte-identical, inside the guarded script `apply-C-grants.sql`,
    SHA-256 `461110115fc158b4eea2efe33334cae70600c7e7de8dd63c77fdb271bed4192b`) at 21:06:39–21:06:49 UTC, exit 0.
  - Verified read-only afterwards: 29 migrations, 34 tables, 116 triggers, 37 functions, 421 rows (the 413 existing
    rows plus 8 history rows); `ims_app` has no DELETE or TRUNCATE anywhere, no UPDATE of `certificates.status`, no
    SELECT of `hr_signatures.image`, no EXECUTE on `ims_issue_certificate` or `ims_certificate_signature_image`; no
    SECURITY DEFINER function executable by PUBLIC; no disabled trigger; **`ims_issuer` not created**. See
    [least-privilege.md](least-privilege.md).
- **Worker `ims-api`:** version `f40434fc-8ee4-41fb-9c37-4c7d1f726e14` uploaded with `wrangler versions upload`
  (bindings and public vars identical to `6946abc2`: `FILES`, `TRAINEE_RATE_LIMITER` and the same 13 variables; no
  certificate variable, no issuer secret, no Browser Run binding), activated with `wrangler versions deploy …@100%` at
  21:07:25 UTC. The Cron triggers are unchanged (`0 6,7 * * *`, `5 3,21,22 * * *`, same modification dates);
  `workers.dev` stays disabled; `ims-api` is the account's only Worker.
- **Pages `progineer-ims`:** the `8c695f0` build (`npm run build`) deployed with
  `wrangler pages deploy --branch main --commit-hash 8c695f0…`: production deployment
  `af9f5e1a-e074-41b6-b359-fdf7247682b0`; project configuration unchanged.
- **Checks after the release (signed out, read-only):** `/health` 200 (Healthy, includes the database);
  `/api/auth/config` 200; `/api/auth/me` and every role endpoint tried (HR signature, HR and trainee certificates,
  trainee profile, evaluations, Admin template) 401 without a session; the public verification API answers
  `{"state":"unavailable"}` for an unknown code; the served `index.html` equals the `8c695f0` build and its 64 static
  files answer 200; in Google Chrome the role pages redirect to sign-in and `/c/<unknown>` shows "certificate not
  available", with no page error. Database after the release: 0 evaluations, 0 certificates, 0 certificate
  notifications, 0 HR signatures, so no submitted evaluation lacks a certificate record (the deployment gap was 0;
  no backfill was run). Cloudflare analytics from the deployment to 21:09 UTC: 16 requests on `f40434fc`, all
  successful, 0 errors, CPU at most 13.9 ms. R2 `ims-files` unchanged (10 objects).
- **First scheduled runs after the release:** see *Release C: first scheduled runs* below.
- **Not verified:** authenticated production UAT (signing in creates sessions, and a trainee sign-in sends an
  e-mail); a real final-evaluation submission in production (none has occurred); real HR signature upload (none yet).
- **Rollback (not executed; owner authorization needed):** Worker `npx wrangler rollback 6946abc2-7591-4441-961f-c50edda65c0c`
  and Pages `74b85625-79cd-4ef8-94d1-339eee89cdb9`. The previous Worker was tested against the migrated schema, so the
  schema stays; never run the migrations' `Down` (it would also leave grants behind, and the database refuses deletes).

#### Release C: first scheduled runs (2026-12-05 22:05 to 2026-12-06 07:00 UTC, checked read-only)
Evidence: Cloudflare GraphQL analytics (`workersInvocationsScheduled`, `workersInvocationsAdaptive`) and read-only
database checks. **The execution logs were not available:** the Workers Logs query is refused (Forbidden) with the
available token, so no log line of these runs was read.

| Trigger | Run (UTC) | Version | Status | CPU | Subrequests | What the database shows |
|---|---|---|---|---|---|---|
| `5 3,21,22 * * *` | 2026-12-05 22:05:30 | `f40434fc` | `success` | 22.0 ms | 1 | no transfer due; nothing written |
| `5 3,21,22 * * *` | 2026-12-06 03:05:30 | `f40434fc` | `success` | 20.1 ms | 1 | no transfer due; nothing written |
| `0 6,7 * * *` | 2026-12-06 06:00:56 | `f40434fc` | `success` | 1.1 ms | 0 | 08:00 Asia/Hebron (UTC+2): not the daily check, so the reminder jobs return without opening a database connection, as designed |
| `0 6,7 * * *` | 2026-12-06 07:00:56 | `f40434fc` | `success` | 35.2 ms (13.2 s wall) | 2 | 09:00 Asia/Hebron: the daily check of the pending-request reminders (NEW-05) and the late-evaluation reminders (R28); 0 eligible, nothing written |

- **Confirmed from analytics:** every run on the new version succeeded, with 0 errors and no `exceededResources`
  status. For comparison, the 35 scheduled runs of the previous 7 days on `6946abc2` all succeeded (median 14.1 ms,
  maximum 30.7 ms CPU). The 07:00 run's 35.2 ms is above the Workers Free nominal 10 ms, as earlier runs were, and was
  not refused.
- **Confirmed from read-only database checks (2026-12-06 about 07:20 UTC):**
  - Pending-request reminders: at 07:00 no request was eligible. The rule is: waiting more than
    `pending_request_alert_days` = 5 days, submitted at or after the activation cutoff 2026-11-15T19:10Z, and never
    reminded. Of the 7 waiting applications, 6 predate the cutoff and 1 was already reminded once, on 2026-11-24, and
    no mentor request is pending. No `pending_reminders` row has been written since the deployment.
  - Late-evaluation reminders: no ended training exists, so there are no `evaluation_reminders` and no attempts.
  - No notification row and no system audit row since the deployment; the only audit rows are two session rows of
    signed-in users.
  - Certificates: 0 certificates, 0 certificate notifications, 0 HR signatures, 0 evaluations; 29 migrations. R2
    `ims-files` unchanged: 10 objects, none under `certificates/`.
- **Inferred from configuration and code, not from logs:** the certificate e-mail dispatcher skipped on every run
  (`CERTIFICATE_EMAILS` absent: it opens no database connection), and no certificate e-mail was sent.
- **E-mail delivery: not applicable and not verified.** No reminder or transfer e-mail was due, so none was attempted;
  a successful run is not evidence of SMTP delivery. Live reminder e-mail delivery is still unverified in production.

### Earlier deployment (2026-11-28, R28 final evaluation reminders, AD-74)
- **Status: DEPLOYED TO PRODUCTION — 2026-11-28.** R28: the initial final-evaluation request (in-app and e-mail) when
  HR records a Completed or EndedEarly ending, the daily late-evaluation reminders with the responsible HR's escalation,
  the SMTP outcome records, the `EvaluationRequested` notification (visible only while its recipient may evaluate) and
  the Admin audit-log privacy for the R28 records (AD-74, its Phase 3 decisions and corrections). R27 is unchanged.
- **Source:** commit `e38ca45829df0378526cca1ddd6284776d9d7f12` (`main`, GitHub). No release tag was created.
- **Backup (AD-54):** `neon-2026-11-28-r28-predeploy-b1` (`pg_dump -Fc`, read-only, 17:14:56–17:15:18 UTC, 173,960 bytes,
  SHA-256 `a28ba84c515914a82c7520a9353433694faee39dfe26c83d89fe14850ed42c43`, outside the repository). Verified: 20
  migrations, no R28 objects, per-table row counts equal to production (26 tables, 404 rows). **Restore drill
  passed** in a disposable `--network none` PostgreSQL 18.6 container (62 Neon `pg_attver` lines left out as documented;
  single transaction, 0 errors; tables, constraints, indexes, triggers, functions and row counts equal to the archive).
  Privileges and ownership are not part of that drill (`--no-owner --no-privileges`), and a production restore was not
  tested.
- **Neon `ims_db`:**
  - Migration 20 → **21**: `20261124195830_EvaluationReminders`, applied at 17:27:06–17:27:11 UTC as the schema owner
    with the guarded single-transaction script `apply-R28.sql` (SHA-256
    `880e8be53001e2baba68b09126f486a761a3240f2c220824d497f30c938874f5`; the EF script between guards on the database,
    the exact 20-entry history and the absence of R28 objects; `lock_timeout` 5 s, `statement_timeout` 60 s; a
    post-check before COMMIT). Exit 0, no errors; one PostgreSQL notice (a 63-character foreign-key name is truncated,
    as in the generated test schema). Verified: both tables, `current_level_due_at`, the checks, keys, indexes, guard
    and audit/protection triggers, the widened `ck_notifications_type`; both tables empty; every existing table's row
    count and content fingerprint unchanged (only `__EFMigrationsHistory` gained its row).
  - The R28 `ims_app` grants (the five R28 statements of `scripts/ims-app-grants.sql`, nothing else) at
    17:33:14–17:33:17 UTC in one guarded transaction (`grants-R28.sql`, SHA-256
    `da1360ec3d3938f9555c18e356ea12703efbe4861be9a2061afe211a441539f4`); verified, see
    [least-privilege.md](least-privilege.md).
- **Worker `ims-api`:** version `6946abc2-7591-4441-961f-c50edda65c0c` uploaded with `wrangler versions upload` at about
  17:39 UTC (bindings and public vars identical to R27, R28 code present), activated with `wrangler versions deploy
  …@100%`: deployment `1d874a14-9cad-49de-9f08-a544fd823909` (17:40:13 UTC), **100%**. The Cron triggers are unchanged
  (`0 6,7 * * *`, `5 3,21,22 * * *`); `workers.dev` stays disabled.
- **Pages `progineer-ims`:** `npm run deploy` (Direct Upload) at 17:47 UTC: production deployment
  `74b85625-79cd-4ef8-94d1-339eee89cdb9` from `e38ca45` (`main`), served; project configuration unchanged.
- **Checks after the release (signed out, read-only):** `/health` 200 (Healthy, includes the database);
  `/api/auth/config` 200; `/api/auth/me` 401; every role endpoint 401 without a session; the page, its assets and the
  48 lazy chunks 200; both language files with all keys and the approved `EvaluationRequested` text; the database
  unchanged by the release apart from the migration and the grants; Cloudflare analytics: requests on `6946abc2` with
  0 errors. A comprehensive read-only audit and the local suites (Worker 868/868, C# 214/214, frontend 466/466, the
  scheduled-entrypoint harness 12/12 with mock SMTP) found no confirmed blocker.
- **Not yet verified (2026-11-28):**
  - Authenticated production UAT (HR, Employee, Admin, Trainee): not done, because signing in creates sessions (and a
    trainee sign-in sends a code by e-mail) and no browser session was available.
  - The first live R28 scheduled run (first check 2026-11-29 09:00 Asia/Hebron, 07:00 UTC) and live R28 e-mail
    delivery. No ended training existed after the release, so no request or reminder is expected until HR records an
    ending. The Workers Logs query was refused (Forbidden) with the available token; scheduled-run status and CPU time
    are visible through the analytics API.
- **Workers Free:** kept by owner decision; the possible CPU/resource-limit risk of the shared 09:00 run is accepted as
  unproven (before R28 the scheduled runs used 12–26 ms CPU and all succeeded). Monitor the first runs.
- **Rollback (not executed; owner authorization needed):** Worker `npx wrangler rollback 27a0b79d-cd7c-4279-8351-d4dabefc2a3f`
  (the R27 version) and Pages `cd5daf06-c3b7-4690-a71a-0c458afde2ee`. The R28 schema is additive and the R27 Worker
  never reads it, so it can stay; never run the migration's `Down`.

### Earlier deployment (2026-11-24, R27 final evaluation: stages S2.1–S2.5, AD-69 to AD-73)
- **Status: DEPLOYED TO PRODUCTION — 2026-11-24.** Released together: the final evaluation (R27, stages S2.1–S2.5),
  the Admin audit-log cursor (AD-69) and the Arabic header wrap fix (`b5f4446`). The AD-49 mentor request protections
  were already in production and are unchanged (`hrRoutes.ts` and `pendingRequestReminders.ts` are byte-identical to the
  previous release).
- **Source:** annotated tag `ims-r27-final-evaluation-20261124` → commit
  `58937b3f31dc671d52ce2dbe439addabf8d96bae` (`main`). The tag is a release reference, not an authorization.
- **Neon `ims_db`:**
  - Migrations 17 → **20**: `20261122124131_FinalEvaluations`, `20261122164739_EvaluationWriteGuards` and
    `20261123155017_EvaluationCorrections`, applied at about 15:01 UTC as the schema owner.
  - They were applied with the guarded single-transaction script `apply-R27.sql`, SHA-256
    `39db4bb9591eddc3c51a5c533fc291965fd6c81533eaee4b1664237336bac76b`. The script is the EF script between
    `20261118202455_EvaluationCriteriaAutomaticOrder` and `20261123155017_EvaluationCorrections`, without its own
    transaction lines. Its guards check the database name and the exact 17-entry history, and refuse when evaluation
    objects already exist. It runs with `lock_timeout` 5 s and `statement_timeout` 60 s, and a post-check requires 20
    migrations before COMMIT.
  - The script exited 0 with no errors.
  - `evaluations`, `evaluation_scores` and `evaluation_corrections` were created empty, with constraints, indexes,
    triggers and functions identical to the rehearsal.
  - The data of the 23 existing tables was unchanged (per-table content fingerprints). No `Down` was ever run.
  - Then `scripts/ims-app-grants.sql` (the tagged version) was applied at about 15:52 UTC. `ims_app` has exactly the
    approved 32 privilege entries: no DELETE, TRUNCATE, CREATE or TEMP, owns nothing, belongs to no role.
  - The old Worker never reads the new tables, so the gap between the migrations and the grants was safe.
- **Worker** `ims-api` version **`27a0b79d-cd7c-4279-8351-d4dabefc2a3f`** at **100%**. Deployment
  `be7bfe4c-b14e-4897-980e-843521aa25d7`, activated at 15:53:29 UTC.
  - `index.js` is 997,126 bytes, SHA-256 `f674651025207b97dd4ef22434d6ba01964331f905c064f5ce15ee4416519266`: the
    local build, the uploaded version and the active version are byte-identical.
  - The version was uploaded with `wrangler versions upload`, verified through the version API, then activated with
    `wrangler versions deploy …@100%`.
  - Bindings, the four secrets, Cron Triggers (`0 6,7 * * *`, `5 3,21,22 * * *`) and the compatibility settings are
    unchanged.
  - It replaces `40911eaf` (below).
- **Pages** production deployment **`cd5daf06-c3b7-4690-a71a-0c458afde2ee`** from commit `58937b3`, completed at
  15:53:42 UTC. The served `index.html` equals the build.
  - The Admin audit-log window between the Worker and Pages (R6, accepted) lasted about 13 seconds.
  - It replaces `f572ac59`.
- **Evidence:**
  - **B1 PASS:** read-only production preflight and historical mentor-request audit. No duplicate initial assignments,
    unambiguous final mentors.
  - **B2 PASS:** `pg_dump -Fc` `ims_db-before-R27-20261124T133345Z.dump`, SHA-256
    `a4acb9ae393e58b6dc4c6a06f64558d7e7d71971922f22f662ff3d63698ff274`. It is kept privately outside every Git
    repository in `/Users/Shared/IMS-private-backups/neon-2026-11-24-r27-b2/` (mode 0700/0600). It was restored in an
    isolated container, leaving out only the 39 Neon-only `pg_attver` column statements, and compared with production.
  - **B3 PASS:** Worker 802/802, C# 176/176, frontend 464/464 in three runs, typechecks, lint, Prettier and builds.
  - **B4 PASS:** migrations and grants rehearsed on the restored backup, with the `ims_app` operations, the guard
    refusals and atomic rollback.
  - **Final checks just before the migration:** the backup matched production (row counts and content fingerprints of
    all 23 tables), with no long transactions and no waiting locks.
  - **No rollback was performed.**
- **Checks after the release:**
  - **VERIFIED** (signed out):
    - `/health` 200; `/api/auth/config` 200.
    - The protected endpoints return 401: `/api/auth/me`, `/api/trainee/applications`, `/api/evaluations`,
      `/api/admin/audit-logs`, `/api/hr/applications`.
    - `no-store` and `nosniff` are present, with no CORS headers for a foreign origin.
    - `/trainee` and `/hr/evaluations` return 200.
    - A short `wrangler tail` window showed only `ok` outcomes, with no exceptions and no error logs.
  - **BLOCKED:** the authenticated HR, Employee, Trainee and Admin UI checks, including the Admin audit-log cursor and
    Load More. No authorized signed-in session was available.
  - **NOT TESTED:** the first Cron run after the release (21:05 UTC). It had not happened at the time of the report.
- **Rollback:** `npx wrangler rollback 40911eaf-83eb-4f7c-99cc-4a6aebb8d2bd` together with Pages `f572ac59` (both kept
  available).
  - The database is fixed forward: the migrations are additive and the previous Worker works with them. Never run their
    `Down`.
  - For data damage only, use the B2 backup or Neon point-in-time restore (6-hour window), by owner decision.
- **Follow-ups:**
  - The authenticated read-only production checks (HR, Employee, Trainee, Admin, including the audit-log cursor).
  - Monitoring of the first post-release Cron run.
  - The intermittent frontend `EnvironmentTeardownError` (R7, accepted).
  - R28 (evaluation requests and reminders) and certificates remain unimplemented.
  - Separate security follow-up: the revocation status of a GitHub token exposed in an unrelated home-directory
    repository remains **UNVERIFIED** (owner action).

### Earlier deployment (2026-11-24, Worker-only hotfix: mentor request lifecycle fix, AD-49)
- **Status: SUCCESS — DEPLOYED TO PRODUCTION.** Only Cloudflare Worker `ims-api` was deployed. The site, the
  database and the configuration were not changed.
- **Worker** `ims-api` version **`40911eaf-83eb-4f7c-99cc-4a6aebb8d2bd`** at **100%** of traffic. Deployment
  `bcf3267a-db60-443f-bf45-dd9f4516e793`, 2026-11-24 at 11:43:52 UTC. It replaces `15915bde` (2026-11-18, below).
- **Source:** the isolated release built from the production baseline, **not `main`**:
  - Annotated tag `ims-api-mentor-request-fix-20261124` (on GitHub).
  - Release commit `db51a657f4e0f44df676022e47f9a0ab4be3b802`, whose parent is the production baseline
    `09bab7609eee3049083db3f6d272a58ec027ab77`.
  - Its runtime changes are only the two mentor request files of the approved fix
    `4948a62fab62873288ab8e2599ccf20ff5db3997` (already on `main`), byte-identical:
    `backend-workers/src/features/training/hrRoutes.ts` and
    `backend-workers/src/features/notifications/pendingRequestReminders.ts`.
  - The commit also carries the fix's regression tests. One is adapted: it checks the assignment history instead of
    the unreleased `/api/evaluations`.
  - No configuration, dependency, frontend or migration change.
- **Artifact:** the deployed `index.js` has SHA-256
  `e7dea69e66545fc5322c0e4cd8a674e5751c6e47a2ce2ee2b5980df3061ebe46` (959,683 bytes). It is byte-for-byte identical
  to the locally tested release artifact (Node 22.23.3, Wrangler 4.153.0, the baseline `package-lock.json`).
  - Before release, on a disposable PostgreSQL with the 17 production migrations, the full Worker suite passed
    565/565 on its final run. An earlier run had one known intermittent notification-test failure, unrelated to the
    fix.
- **Method:** all steps were run from the release worktree (`backend-workers/`), never from `main`:
  1. `wrangler versions upload` created the new version without routing traffic to it (`preview_urls` and
     `workers_dev` are off).
  2. Its JavaScript was retrieved through the version-specific Cloudflare API and checked against the approved
     SHA-256.
  3. The previous version `15915bde` was confirmed still active at 100%.
  4. `wrangler versions deploy 40911eaf…@100%` activated the new version.
  5. After activation, the active version and its artifact were verified again through the API.
- **Checks after the release** (signed out, read-only):
  - `/health`: 200 `Healthy`.
  - `/api/auth/config`: 200, with both staff domains and the 15-minute code.
  - `/api/auth/me`: 401.
  - `no-store` and `nosniff` are present.
  - A foreign `Origin` gets no `Access-Control-*` headers.
  - The active bundle contains `mentor_request.already_assigned` and no evaluation routes or S2 evaluation
    modules. This is checked from the deployed code itself, not from a 401.
  - **Not performed:** the authenticated HR and Employee page checks. No existing authenticated session was
    available. These checks are still outstanding.
- **Unchanged:**
  - **Pages:** production deployment `f572ac59-cb8e-469e-a86b-fb69d9227c44` (commit `09bab76`), not redeployed.
  - **Neon `ims_db`:** 17 migrations. No migration, no grant change, no direct database access, no data repair.
  - **Worker:** the same four secrets, bindings, compatibility settings and Cron Triggers (`5 3,21,22 * * *`,
    `0 6,7 * * *`), compared through the Cloudflare API before and after.
  - **Evaluations:** features S2.1–S2.4 and their three migrations remain **NOT DEPLOYED**.
- **Effects:**
  - Approving a mentor request now rejects the application's other pending requests. Each gets the bilingual
    reason, an in-app notice and an e-mail (AD-49).
  - Approving any request of an application that has had an assignment answers 409
    `mentor_request.already_assigned`. The unchanged site shows its generic conflict message for it.
  - Historical Pending requests of assigned applications stay Pending. They are no longer approvable or reminded.
- **Rollback (not executed):** `npx wrangler rollback 15915bde-8f89-4748-8b16-ea20468cefbb` (in `backend-workers/`).
  - No site, secret or Cron change is needed.
  - It restores the previous Worker code only.
  - It does **not** reverse requests already rejected automatically, their audit records, in-app notifications or
    e-mails already sent.
  - It **restores the former duplicate-initial-assignment defect**.
- **Outstanding:**
  - The historical production data-integrity audit of mentor requests is deferred and needs separate owner
    authorization.
  - No historical data cleanup was performed.
  - The authenticated UI checks remain outstanding.
  - The next deployment from `main` must account for the still-unreleased evaluation features and their migrations.

### Earlier deployment (2026-11-18, S1: R07 evaluation criteria, AD-66, AD-68 G1 and G7)
- `main` @ `09bab76` (S1 commits `7450c64` and `09bab76`, pushed before the release; no CI and no Pages Git integration,
  so the push deployed nothing). **Order: migration, then Worker, then Pages**, in one window (22:16–22:19 UTC, outside
  the Cron Trigger times), with an operational freeze on criteria writes confirmed by the owner for both Admin accounts;
  the freeze was lifted by the owner after the acceptance checks.
- **Recovery point:** a read-only `pg_dump` of `ims_db` taken immediately before (`ims_db-before-S1-20261118T213548Z.dump`,
  kept outside the repository in the local backups folder `neon-2026-11-18-s1`, SHA-256 recorded there); verified by
  restoring it into a disposable PostgreSQL and comparing it with production (identical: every table's data, the
  migration history, schema, triggers, functions, indexes and the `ims_app` grants). Not used.
- **Neon:** the guarded apply script (`apply-S1.sql` in the same folder, SHA-256 `3ca0ba95…31b6aa92`; rehearsed on
  disposable databases: data preserved, re-runs refused, a failure rolls back all three migrations) applied
  `EvaluationCriteriaBilingual`, `EvaluationCriteriaSortOrderPositive` and `EvaluationCriteriaAutomaticOrder` in one
  transaction as the schema owner: 14 → 17 migrations; the three criteria kept their ids and Arabic names and received
  the G1 English names and the orders Punctuality 1, Timely Task Completion 2, Attendance and Absence 3; exactly five
  audit rows (actor Database: three for the new columns, two for the renumbering); no other table changed; staff, training
  records, reminders and notifications unchanged. No `ims_app` grant change.
- **Worker** `ims-api` version `15915bde-8f89-4748-8b16-ea20468cefbb` (was `c007ee03`); the same four secrets; Cron
  Triggers `5 3,21,22 * * *` and `0 6,7 * * *` re-applied unchanged. `/health` Healthy; signed out, the criteria API is 401.
- **Pages** production deployment `f572ac59-cb8e-469e-a86b-fb69d9227c44` (was `b516b290`), https://progineer-ims.pages.dev;
  the served Criteria bundle is identical to the build (no order field) and the served translations include the NEW-05
  audit labels of `f381fde`.
- **Accepted by the owner in production** (2026-11-18): six checks, all passed; local acceptance before it: eight checks;
  automated tests at release: 1,042 passing (C# 111, Worker 547, frontend 384).
- **Rollback:** fix forward. The previous Worker (`c007ee03`) still reads the criteria after these migrations but cannot
  create one and cannot change an order (the database refuses it); never run the migrations' `Down` in production; the
  recovery point is for data damage only.

### Earlier deployment (2026-11-15, pending-request reminders NEW-05 and the AD-67 deadlock fix)
- Worker `ims-api` version `c007ee03-2316-4ae1-83d1-9ccdf69b4ca4` (`main` @ `c583140`), Cron Triggers `5 3,21,22 * * *` and
  `0 6,7 * * *`; Pages unchanged (`b516b290`, commit `6650090`); Neon `ims_db` with 14 migrations. Details in the NEW-05
  section above. Rollback: see *Rollback* below (Worker `950d83d5`, and remove `0 6,7 * * *`).

### Earlier deployment (2026-11-14, HR direct assignment, AD-67)
- Worker `ims-api` version `950d83d5-c860-4ee9-bf12-f8decd9c3865` and Pages production deployment
  `b516b290-b828-4953-ad3b-817ce57b8aa1` (commit `6650090`, https://progineer-ims.pages.dev). **Order: migration, then
  Worker, then Pages** (the new Worker reads `mentor_requests.rejection_reason` in the existing mentor-request lists).
  The application's current responsible HR assigns an accepted, never-assigned trainee directly to a user who holds the
  Employee role, with the start and planned end dates (`POST /api/hr/applications/:id/direct-assignment`, HR ›
  application detail); every pending mentor request for the trainee is rejected with a stored reason in the same
  audited transaction; the chosen mentor gets the direct-assignment e-mail and in-app notice only, other requesters
  the ordinary rejection notices (none for a current Admin), the trainee an e-mail with the mentor and dates (AD-67).
  **Backup (AD-54):** `pg_dump -Fc`, read-only, before any change:
  `IMS-backups/neon-2026-11-14-ad67/ims_db-before-AD67-20261114T123029Z.dump` (outside the repository, private; SHA-256
  `783482db…c150d7ee`), restored into an isolated disposable PostgreSQL container: all 22 tables with identical row
  counts, the same 12 migrations, 62 triggers enabled, the business checksums and every constraint (215, compared
  after normalising the printed form) equal to production; the container was removed; production was unchanged by the
  backup (read-only snapshots before and after). The plain-PostgreSQL restore leaves out 25 Neon-only
  `SET (pg_attver=…)` column statements (one per column of the tables created on Neon since: `responsible_hr_changes`,
  `assignment_transfers`, `transfer_decisions`), nothing else. **Preflight (read-only):** 12 migrations ending at
  `TransferDecisions`, identical to the repository; the schema (555 catalog entries) identical to the migrated local
  database apart from the AD-67 changes. **Migration** `20261114105015_DirectAssignment`, applied 2026-11-14 12:53 UTC
  as `neondb_owner` in one transaction (5-second lock timeout, a guard re-checking the database and the migration
  history first), the SQL byte-identical to the reviewed script (SHA-256 `98af5a65…4eafb9f6`): the nullable
  `mentor_requests.rejection_reason varchar(2000)`, `ck_mentor_requests_rejection_reason`, and
  `ck_notifications_type` widened with `TraineeDirectlyAssigned`; verified: 13 migrations, every other table, constraint,
  index, trigger, function and grant unchanged, every row count and business checksum unchanged (the mentor requests'
  over their original columns), no audit row written. **No grant needed:** `ims_app`'s table-level UPDATE on
  `mentor_requests` covers the new column. **Never run this migration's `Down`** in production: it drops the column; a
  code rollback does not need it. **Worker** deployed 13:03 UTC (Cron Trigger, bindings, variables and the four
  secrets unchanged); **Pages** deployed 13:18 UTC. Before: 86/86 .NET, 491/491 Worker, 371/371 frontend tests,
  typechecks, dry-run and production builds, lint, Prettier and secret scans passed. After (signed out, read-only):
  `/health` Healthy; `/api/auth/config` 200; the protected APIs and the new endpoint 401; no CORS headers for a
  foreign origin; the site pages and all 50 assets 200; both translation files serve the new labels; the served
  direct-assignment chunk identical to the build; the Worker's live log without exceptions; no record created by the
  checks. **Tested by the owner in Production** on 2026-11-14: one direct assignment (an Active assignment without a
  mentor request; another employee's pending request rejected with the reason and notified; the chosen mentor's
  direct-assignment notice), in one audited transaction. No rollback was needed. Rollback: Worker `839ed022` and Pages
  `0ac20f21` together, the database left as it is (below).
- Previous (incoming-mentor transfer e-mail, AD-65, 2026-11-13): Worker `ims-api` version `839ed022-ca2c-4a3d-9caf-41b1789a63a9` (commit `6404d4b`; Worker only, Pages unchanged at
  `0ac20f21`; no migration, grant, variable, binding or secret change; the Cron Trigger `5 3,21,22 * * *` unchanged). When a
  transfer is executed (at once for today, or by the scheduled job), its incoming mentor gets one bilingual e-mail
  (`TrainingTransferredToYou`), best effort after the commit, sent only by the request or scheduled run that committed it;
  none for Pending, Cancelled or Void decisions; no in-app notification; the eight existing event e-mails unchanged.
  Before: 482/482 Worker tests, typecheck, dry-run build and Prettier passed (frontend and .NET unchanged); the
  catch-up script's record and outcome handling was exercised on a disposable database with a synthetic transfer and an
  unreachable SMTP address (UNKNOWN recorded, second run refused, wrong id or recipient refused, nothing written).
  After (signed out, read-only): `/health` Healthy; `/api/auth/config` 200 with both staff domains; `/api/auth/me`,
  `/api/hr/assignments` and the transfer endpoint 401; site `/`, `/hr/trainings`, `/employee/trainees` 200; Worker
  `839ed022` at 100%. **Catch-up (owner authorization, 2026-11-13):** the only transfer executed before this release
  (`01a1d6f1-86e9-7626-a40a-37cb0d1119e0`, executed by the scheduled job at 22:05 UTC) was rechecked read-only (Executed;
  incoming assignment Active 2026-11-14 to 2027-02-01; its mentor holds the Employee role and is the decision's chosen
  mentor; one employee with that masked address; no earlier record), dry-run with an SMTP login check, then sent **once**
  at 22:22 UTC: Gmail answered 250, one recipient accepted, none rejected (status ACCEPTED; message id kept in the private
  record `IMS-backups/ops/transfer-email-01a1d6f1-….json`, mode 600, outside the repository). Acceptance by Gmail is not
  proof of inbox delivery, which was not independently verified. No business record was written (no audit row on
  business tables since the scheduled run). Rollback: Worker `beaf2d36` (the transfer without the e-mail; site unchanged).
- Previous (scheduled trainee transfer, AD-65, 2026-11-13): Worker `ims-api` version `beaf2d36-e98b-4978-9415-495d3e2d56bb` (with the Cron Trigger `5 3,21,22 * * *`) and Pages
  production deployment `0ac20f21-698f-49d9-8bf8-694924565a35` (commit `bffc706`; database first, then Worker, then
  Pages). The application's current responsible HR (AD-64) transfers an Active training to another user who holds the
  Employee role, with a mandatory reason: today (executed at once) or a later Asia/Hebron date (a Pending decision,
  executed by the scheduled job on that date); past dates refused; one pending transfer per training; the current
  responsible HR cancels a pending one with a reason; every decision kept in `transfer_decisions` and every executed
  transfer in the insert-only `assignment_transfers`; the latest mentor reads the earlier mentors' notes, read-only.
  New endpoints: `POST /api/hr/assignments/:id/transfer`, `POST /api/hr/transfer-decisions/:id/cancel`,
  `GET /api/hr/mentors`, `GET /api/employee/assignments/:id/earlier-notes`. No e-mail or notification, no final
  evaluation. **Database (Neon `ims_db`, as `neondb_owner`):** preflight (read-only): the migration history equal to
  the repository except the two AD-65 migrations (10 recorded, last `ResponsibleHrChanges`); every pre-existing table,
  constraint, index, trigger, function and grant (479 catalog entries) identical to the migrated local database.
  **Backup (AD-54):** `pg_dump -Fc` taken read-only before any change (`IMS-backups/neon-2026-11-13-ad65`, outside the
  repository) and verified by restoring it into a disposable PostgreSQL 18.6 container: schema identical (56 triggers),
  every row count and the assignment, application, employee, note and responsible-HR checksums equal to production.
  Note: a plain PostgreSQL restore of a Neon dump now fails on six Neon-only column options
  (`ALTER TABLE ONLY public.responsible_hr_changes ALTER COLUMN … SET (pg_attver=…)`); the verification restored the
  dump's SQL without exactly those six statements (nothing else filtered; the dump file is unchanged). A restore into
  Neon itself accepts them. **Migrations** `20261113163803_AssignmentTransfers` then
  `20261113194359_TransferDecisions`, each in its own transaction (5-second lock timeout), the SQL identical to the
  reviewed script and purely additive (two new tables, their checks, `RESTRICT` foreign keys, indexes including the
  partial unique index of one pending decision per application, and the audit, no-delete and no-truncate triggers);
  both tables identical to the tested local ones. **Grants:** `SELECT, INSERT` on `assignment_transfers` and
  `transfer_decisions`, and `UPDATE (status, resolved_at, resolved_by_id, resolution_code, resolution_reason)` on
  `transfer_decisions`, in one transaction; verified: no table-wide UPDATE, DELETE, TRUNCATE, TRIGGER or REFERENCES;
  `ims_app` owns nothing and holds no elevated attribute or membership; identical to the local grants (see
  [least-privilege.md](least-privilege.md)). After: every pre-existing table, trigger, function and grant unchanged;
  the only data change was the migration history (10 → 12); both new tables empty. `wrangler.jsonc` adds only the Cron
  Trigger (`EVENT_EMAILS` still `enabled`, staff domains unchanged); bindings and secrets unchanged (the four names
  present, not re-entered). Before: 84/84 .NET tests, 472/472 Worker tests, Worker typecheck and dry-run build,
  362/362 frontend tests, frontend build and lint passed; the owner manually tested the feature in the local frontend
  (local Docker database). After (signed out, read-only): `/health` Healthy; `/api/auth/config` 200 with both staff
  domains; `/api/auth/me`, `/api/hr/mentors`, `/api/hr/assignments`, the transfer, cancel and earlier-notes endpoints
  401; site `/` and `/hr/trainings` 200; both translation files serve the new labels; the served HR Trainings chunk
  contains the scheduled-transfer, cancel and decision-history UI and the HR API chunk the cancel call; Worker
  `beaf2d36` at 100%; the scheduler's due query and the HR list's transfer subqueries run as `ims_app` (read-only):
  nothing due, no transfer data. **Not live-tested:** no transfer was decided, cancelled or executed in production,
  and the first scheduled run had not happened at the time of the release (the logic is covered by the automated
  tests). Rollback: Worker `e7913829` and site `b8d97853` together (below).
- Previous (responsible HR and mentor-request routing, AD-64, 2026-11-13): Worker `ims-api` version `e7913829-8be9-4172-bba3-89f0aa1755de` and Pages production deployment
  `b8d97853-bea0-426a-a0d3-f67ab9ca6a2d` (commit `d0b193d`; database first, then Worker, then Pages). Each accepted
  application has a responsible HR: the HR member who accepted it (`training_applications.decided_by_id`, never
  changed) until an Admin appoints a replacement in Admin › Accepted trainees (`PUT
  /api/admin/accepted-trainees/:id/responsible-hr`, Admin only, a user who holds the HR role now; every appointment
  kept in the insert-only, audited `responsible_hr_changes`). "An employee asked to train a trainee" goes, by e-mail
  and in-app, only to the application's current responsible HR while they hold the HR role; with none eligible, the
  request is kept and nobody is notified. New applications still notify every HR user; who may view and decide
  mentor requests is unchanged. **Database (Neon `ims_db`, as `neondb_owner`):** preflight (read-only): the migration
  history equal to the repository except `ResponsibleHrChanges`; the schema (453 catalog entries) identical to the
  migrated local database. **Backup (AD-54):** `pg_dump -Fc` taken read-only before any change and verified by
  restoring it into a disposable PostgreSQL 18.6 container (no errors; 53 triggers; every business table's checksum
  and every row count equal to production); kept outside the repository. **Migration**
  `20261113100241_ResponsibleHrChanges` applied alone, in one transaction (5-second lock timeout), the SQL identical to
  the reviewed script and with no destructive statement: the table, its sequence check, three foreign keys
  (`RESTRICT`), indexes (unique application and sequence) and the audit, no-delete and no-truncate triggers.
  **Grant:** `SELECT, INSERT ON responsible_hr_changes TO ims_app` only, in one transaction (see
  [least-privilege.md](least-privilege.md)). After: every pre-existing table, trigger, function and grant unchanged;
  the only data change was the migration-history row (9 → 10); the applications, mentor requests, assignments,
  employees and notifications unchanged (checksums); `responsible_hr_changes` empty. Neon now runs PostgreSQL 18.7.
  No change to `wrangler.jsonc` (`EVENT_EMAILS` still `enabled`, staff domains unchanged), bindings or secrets (the
  four names present, not re-entered). Before: 80/80 .NET tests, 448/448 Worker tests, Worker typecheck and dry-run
  build, 339/339 frontend tests, frontend build and lint passed; the owner manually tested the feature in the local
  frontend (local Docker database). After (signed out, read-only): `/health` Healthy; `/api/auth/config` 200 with both
  staff domains; `/api/admin/accepted-trainees`, `/api/hr/mentor-requests`, `/api/notifications`, the new
  replacement endpoint and mentor-request creation 401; site `/`, `/admin`, `/admin/accepted-trainees`, `/hr`,
  `/employee`, `/sign-in` 200 with CSP, X-Frame-Options, nosniff, HSTS, Referrer-Policy and Permissions-Policy; both
  translation files serve the new labels; the served Accepted trainees chunk contains the responsible HR column,
  dialog and replacement call; the deployed version's variables show `EVENT_EMAILS ("enabled")`; the Worker
  connected to Neon as `ims_app`, and the responsible-HR query run as `ims_app` (read-only) resolved both existing
  accepted applications to their original accepting HR, who still holds the HR role (none without an eligible
  responsible HR). No application, mentor request, role change or replacement was made during the verification.
- Previous (training extension, AD-63 L2 / NEW-35, 2026-11-12): Worker `ims-api` version `422b35e8-1406-449c-8fb4-f22886e17f58` and Pages production deployment
  `54722aca-948c-4ec6-9c91-36983dfa0e31` (commit `a0a9977`; database first, then Worker, then Pages). HR extends an
  Active training from HR › Trainings to a planned end date strictly later than the current one (also after it has
  passed), any number of times, each with a mandatory reason (AD-63 L2, NEW-35); HR-only
  `POST /api/hr/assignments/:id/extend`; the history row and the new end date are written in one transaction with a
  version check (409 on a concurrent change); every extension is kept in the insert-only `assignment_extensions` and
  shown to HR only (the extension history in HR › Trainings); no e-mail or notification. **Database (Neon `ims_db`, as
  `neondb_owner`):** preflight (read-only): the migration history equal to the repository except `AssignmentExtensions`,
  and the schema (columns, triggers, constraints, indexes, function definitions, `ims_app` grants; 426 entries)
  identical to the migrated local database. **Backup (AD-54):** `pg_dump -Fc` taken read-only before any change and
  verified by restoring it into a disposable PostgreSQL 18.6 container (no errors; every table's row count, and
  checksums of the assignments and of the 155 audit rows, equal to production); kept outside the repository.
  **Migration** `20261112161441_AssignmentExtensions` applied alone, in one transaction (5-second lock timeout): the
  table, its checks (later date, non-blank reason), foreign keys (`RESTRICT`), indexes and the audit, no-delete and
  no-truncate triggers. **Grant:** `SELECT, INSERT ON assignment_extensions TO ims_app` only, in one transaction (see
  [least-privilege.md](least-privilege.md)). After: every pre-existing table, trigger, function and grant unchanged; the
  only data change was the migration-history row (8 → 9); the one assignment and the audit rows unchanged (checksums);
  `assignment_extensions` empty. No change to `wrangler.jsonc` (`EVENT_EMAILS` still `enabled`, staff domains
  unchanged), bindings or secrets (the four names present, not re-entered). Before: 78/78 .NET tests, 439/439 Worker
  tests, Worker typecheck and dry-run build, 334/334 frontend tests, frontend build and lint (no findings) passed; the
  owner manually tested the extension in the local frontend (local Docker database). After (signed out, read-only):
  `/health` Healthy; `/api/auth/config` 200 with both staff domains and the 15-minute code; `/api/auth/me`,
  `/api/hr/assignments` and the new extend endpoint 401; site `/hr` and `/hr/trainings` 200 with CSP, X-Frame-Options,
  nosniff, HSTS, Referrer-Policy and Permissions-Policy; both translation files serve the new labels; the served
  Trainings page chunk contains the Extend and history controls and the HR API module the extend call; the Worker
  connected to Neon as `ims_app`. No training was created or extended during the verification; no extension has been
  made in production yet.
- Previous (Google sign-in for existing trainees and homepage cleanup, AD-42 amended, 2026-11-12): Worker `ims-api` version `79096a04-2919-45c4-9d25-43f7a10d299b` and Pages production deployment
  `eb43ce16-2927-49be-88c9-ad44bf337454` (commit `74eaf72`; Worker first, then Pages). **Auth (AD-42 amended
  2026-11-12):** B1 a verified Google account whose normalised e-mail is not in a staff domain and exactly matches an
  existing trainee signs in as that same trainee (nothing created, merged or changed; the e-mailed code still works);
  B2 the staff domains `stu.najah.edu` and `progineer.net` (AD-45) keep the staff flow and take precedence; B3 any other
  Google account stays role-less and `/account` explains that a first-time trainee registers with the e-mailed code,
  with a "Sign in with e-mail" button (Arabic and English). **Homepage:** the disabled "Apply" button and the "not
  available" message are removed. No change to the e-mail-code sign-in, the token verifier, `wrangler.jsonc`
  (`EVENT_EMAILS` still `enabled`, staff domains unchanged), bindings, secrets (the four names present, not re-entered),
  schema, grants or data. Before: 432/432 Worker tests (one run first failed only the known intermittent "two HR
  decisions at the same moment" race, 400 instead of 409, unchanged code; the full rerun passed), Worker typecheck and
  dry-run build, 327/327 frontend tests, frontend build and lint (no findings) passed; the owner manually tested all
  five scenarios locally (existing trainee with Google, the same trainee with the e-mailed code, unknown external
  account guidance, staff sign-in, homepage). After (signed out, read-only): `/health` Healthy; `/api/auth/config` 200
  with both staff domains and the Google client; `/api/auth/me`, `/api/trainee/applications`, `/api/hr/assignments`
  and an unknown `/api/*` path 401; an invalid Google token refused (401, nothing created); `no-store` and `nosniff`;
  no CORS headers for a foreign origin; site `/`, `/sign-in`, `/account`, `/trainee`, `/hr`, `/admin` 200 with CSP,
  X-Frame-Options, nosniff and HSTS; the served homepage code and both translation files no longer contain the Apply
  button or the "not available" message; the served `/account` chunk is byte-identical to the local build and both
  languages serve the new guidance; the deployed version's variables show `EVENT_EMAILS ("enabled")` and
  `GOOGLE_HOSTED_DOMAIN ("stu.najah.edu,progineer.net")`. No Production data or schema changed. **Live Google sign-in by
  a trainee in production is pending the owner's verification.**
- Previous (training lifecycle Phase 1, AD-63, 2026-11-12): Worker `ims-api` version `ca7ec2a0-6fd6-4e69-b346-80fdce376e19` and Pages production deployment
  `7272d5d9-3ade-4802-9150-b04f3a9ca230` (commit `958578d`; Worker first, then Pages): HR ends an Active training from HR ›
  Trainings as **Completed** (actual end date on or after the planned end date), **Ended early** (before it, reason
  required) or **Withdrawn** (reason required), on an actual end date chosen by HR between the start date and today's
  Asia/Hebron date, which replaces the planned end date (AD-63, NEW-32); HR-only `POST /api/hr/assignments/:id/complete`
  and `…/withdraw`; reasons visible to HR only; no e-mail. Database: the column-level UPDATE on
  `assignments (status, end_date, end_reason)` for `ims_app` was applied on Neon on 2026-11-11 (see
  [least-privilege.md](least-privilege.md)) and verified present before the release; no migration, no other grant. No
  change to `wrangler.jsonc` (`EVENT_EMAILS` still `enabled`), bindings, variables, secrets (the four names present, not
  re-entered), packages or `frontend/wrangler.toml`. Before: 425/425 Worker tests (Mac sleep prevented; disposable
  PostgreSQL as `ims_app`), Worker typecheck and dry-run build, 324/324 frontend tests, frontend build and lint (no
  findings) passed; the owner manually tested all three actions in the local frontend (local Docker database);
  signed-out baseline taken. After: `/health` Healthy; `/api/auth/config` 200 (same domains, 15-minute code);
  `/api/auth/me`, `/api/hr/assignments`, `/api/trainee/applications`, the two new endpoints and an unknown `/api/*` path
  401 signed out; `no-store` and `nosniff`; no CORS headers for a foreign origin; site `/`, `/hr/trainings`, `/trainee`,
  `/sign-in`, `/admin` 200 with CSP, X-Frame-Options, nosniff and HSTS; both translation files serve the new labels; the
  served Trainings page chunk is byte-identical to the local build; the deployed version's variables show
  `EVENT_EMAILS ("enabled")`. **No Production training data changed** (one Active assignment, no assignment update and
  no new audit row since the pre-release baseline). **A real lifecycle action in Production has not been performed yet.**
- Previous (event e-mails enabled, Phase 5, 2026-11-11): Worker `ims-api` version `55570602-cd8b-4c88-b937-a8d8c99fd7f8` (commit `098279f`, 2026-11-11 13:54 UTC): the eight
  event e-mails of PDF §7 for the existing workflows (AD-59, AD-60 items 1–4, AD-61; NEW-24: new application and new
  mentor request to every current HR user; NEW-30: the trainee's assignment e-mail with the field, start date, and the
  mentor's name and work e-mail), **enabled** by `EVENT_EMAILS=enabled` in `wrangler.jsonc` (commit `098279f`, after the
  Phase 5 code in `05d01bc` and `1f47258`). Best effort after each business commit, no delivery record, retry or
  failed-e-mail page (Phase 3 and 4 deferred). Worker only: no change to secrets (`DATABASE_URL`, `SESSION_SECRET`,
  `SMTP_USER`, `SMTP_APP_PASSWORD` present, not re-entered), bindings, other variables, schema, migrations, grants or
  data; Pages not redeployed (no frontend change; still `ff7586bf`). **The owner manually tested all eight event e-mails
  locally** (local Worker and Docker database, real Gmail delivery to owner-controlled addresses) before the release.
  Before: 408/408 Worker tests (Mac sleep prevented; disposable PostgreSQL as `ims_app`), typecheck and dry-run build
  passed; signed-out baseline taken. After: the deployed version's variables show `EVENT_EMAILS ("enabled")`;
  `/health` Healthy; `/api/auth/config` 200 (same domains, 15-minute code); `/api/auth/me`, `/api/trainee/applications`,
  `/api/hr/applications`, `/api/employee/mentor-requests` and an unknown `/api/*` path 401 signed out; `no-store` and
  `nosniff`; no CORS headers for a foreign origin; site `/`, `/trainee`, `/sign-in`, `/hr` 200 with its CSP. No
  application, request or e-mail was created or sent for testing in production.
- Previous (trainee rejection reason, AD-61 Phase 2): Worker `ims-api` version `3f953830-4316-42bd-990f-61adad908937` and Pages production deployment
  `ff7586bf-1ef5-4b6e-aeb8-e190b485ea72` (commit `a8955c6`, 2026-11-10 21:23 UTC; Worker first, then Pages): the trainee's
  status board shows the reason HR recorded for each of their own rejected applications, including earlier rejections
  (AD-61, Q36, NEW-25), as plain text with `dir="auto"`; other statuses never carry a reason. The existing
  `rejection_reason` column is reused: no migration, no change to tables, triggers, grants, data, `wrangler.jsonc`,
  `frontend/wrangler.toml`, bindings, variables or secrets (the four secret names present, not re-entered). No e-mail is
  sent (the rejection e-mail is a later phase). Before: 388/388 Worker tests (Mac sleep prevented; disposable PostgreSQL
  as `ims_app`), Worker typecheck and dry-run build, 316/316 frontend tests, frontend build and lint (no findings) passed;
  signed-out baseline taken. After the Worker: `/health` Healthy; `/api/auth/config` 200 (same domains, 15-minute code);
  `/api/auth/me`, `/api/trainee/applications` and an unknown `/api/*` path 401 signed out; `no-store` and `nosniff`;
  no CORS headers for a foreign origin. After Pages: `/`, `/trainee`, `/sign-in` 200; the same API checks through the
  site; both translation files serve the new label; the served trainee page chunk is byte-identical to the local build.
  No application was created, changed or read for testing. **Automated tests passed; production visual verification pending a legitimate rejected application.**
- Previous (bilingual HTML sign-in e-mail, AD-60 Phase 1): Worker `ims-api` version `7ae6b96c-eaab-469e-b86c-9a01f92e77ef` (commit `6525ed2`, 2026-11-10 20:52 UTC): the trainee
  sign-in e-mail is sent as `ProGineer <configured address>` with an HTML part and an equivalent plain-text part, Arabic
  first, then English, in both (AD-60 items 1–3). Subject and plain text unchanged; sign-in behaviour unchanged (code
  saved only after Gmail accepts the message, `503 email.send_failed` otherwise). Worker only: no change to
  `wrangler.jsonc`, bindings, variables, secrets (`DATABASE_URL`, `SESSION_SECRET`, `SMTP_USER`, `SMTP_APP_PASSWORD`
  present, not re-entered), packages, schema, migrations, grants or data; Pages not redeployed (still `94081d2f`).
  Before: 385/385 Worker tests (Mac sleep prevented; disposable PostgreSQL as `ims_app`), typecheck and dry-run build
  passed; signed-out baseline taken. After: `/health` Healthy (configuration, SMTP included, validated on every
  request); `/api/auth/config` 200 with the same domains and 15-minute code lifetime; `/api/auth/me` and an unknown
  `/api/*` path 401; `no-store` and `nosniff` headers; no CORS headers for a foreign origin; site 200. No e-mail was sent
  during the release. **Production verification by the owner (2026-11-10):** the bilingual sign-in e-mail was tested
  successfully on the live website on this version (`7ae6b96c-eaab-469e-b86c-9a01f92e77ef`).
- Previous (Gmail SMTP, AD-58): Worker `ims-api` version `273dc51a-a930-4053-a3a0-d3b35296e255` (commit `65355e6`, 2026-11-10 14:33 UTC): e-mail
  through Gmail SMTP with Nodemailer (AD-58), `EMAIL_PROVIDER=smtp`, `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`. Order
  used: the secrets `SMTP_USER` and `SMTP_APP_PASSWORD` were put first, while the previous code was live (it ignores them;
  that created version `b5d7f08d-52f3-45b1-83f1-68d2297943b4`, "Secret Change"), then this version was deployed, so SMTP
  was never active without its credentials. `DATABASE_URL` and `SESSION_SECRET` unchanged; same bindings and other
  variables; Pages not redeployed (no frontend change; still `94081d2f`). Before: 375/375 Worker tests (3 runs with Mac
  sleep prevented; disposable local PostgreSQL as `ims_app`), typecheck, formatting and dry-run build passed; the owner
  verified the full flow locally (e-mail received, code accepted, signed in). After: `/health` Healthy (the configuration,
  SMTP included, is validated on every request); signed-out checks identical to the pre-deployment baseline; read-only
  Neon snapshot unchanged (fingerprint of audit rows 1–110, triggers, audit functions, `ims_app` grants, record counts,
  settings); the Worker connected as `ims_app`. No e-mail was sent during the release itself. **Production e-mail
  delivery verified by the owner on 2026-11-10** on this version (`273dc51a-a930-4053-a3a0-d3b35296e255`): a trainee
  sign-in e-mail sent through Gmail SMTP was received, the code was accepted and the trainee signed in.
- Previous (audit log descriptions, AD-57): Worker `ims-api` version `61ea9041-5fcd-41a9-a6a1-24033784a2a3` and Pages production deployment
  `94081d2f-cf15-41fb-a862-a5a5e7e3a176` (commit `cb2b215`, 2026-11-10 11:41 UTC; Worker first, then Pages): every audit
  log entry, historical and future, described in Arabic and English (ADL-01 to ADL-06), derived when the log is read from
  allowlisted facts; raw stored values still never returned; Admin only. Same bindings, variables, secrets
  (`DATABASE_URL`, `SESSION_SECRET`, not re-entered) and `_headers`. No migration; no change to tables, triggers,
  functions, grants or data. Before: 362/362 Worker tests (3 runs with Mac sleep prevented; as `ims_app`, disposable
  local PostgreSQL) and 313/313 frontend tests, typechecks, lint, formatting and builds passed. After: the signed-out
  checks identical to the pre-deployment baseline (the audit log API 401 signed out); new translations and bundle served;
  read-only Neon snapshot unchanged, including a fingerprint of audit rows 1–110, the audit trigger functions, grants,
  record counts and settings, the Worker connected as `ims_app`; read-only coverage with the deployed code: 110 of 110
  entries described, none needing the universal fallback. The owner verified the feature locally. **Signed-in verification
  in production: not confirmed.**
- Previous (Admin role governance, AD-56): Worker `6900a9e2-178e-4fb7-875a-2e49d75393e6` and Pages
  `0551650d-7780-4a22-a7a4-629efc947e13` (commit `316f6ac`, 2026-11-07 13:36 UTC; Worker first, then Pages): owner decisions
  AUD-01 (never zero Admins), AUD-02 (no self-change of role) and AUD-03 (an Admin may change another Admin while one
  remains), enforced by the API with row locks. Same bindings, variables, secrets (`DATABASE_URL`, `SESSION_SECRET`, not
  re-entered) and `_headers`. No migration; no change to tables, triggers, functions, grants or data. Before: 352/352 Worker
  tests (3 runs with Mac sleep prevented; as `ims_app`, disposable local PostgreSQL), 295/295 frontend and 76/76 .NET tests,
  typechecks, lint and builds passed. After: the signed-out checks identical to the pre-deployment baseline; new
  translations and bundle served; read-only Neon catalog, roles, record counts and audit rows unchanged, the Worker
  connected as `ims_app`. The owner tested the rules locally. **Signed-in verification in production: not confirmed**; no
  production account was promoted or demoted for this release. Stale edits by two Admins remain undecided (not part of it).
- Previous (RN-1, HR mentor profile employee filter): Worker `92b6c658-f4b8-4ce7-840e-af99c0a4ab64` and Pages
  `528f0cb3-a425-4eb4-b3d7-9c4e54d49c8f` (commit `eaf01fe`, 2026-11-04; Worker first, then Pages): the HR mentor profile's
  employee filter (PDF §6; optional `employeeId` on `GET /api/hr/reports/mentor-profile`, an Employee selector, filtered
  Excel/PDF export, empty states "No employees yet." / "No matching employees."). Same bindings, variables, secrets
  (`DATABASE_URL`, `SESSION_SECRET`, not re-entered) and `_headers`. Before: 338/338 Worker tests (as `ims_app`,
  disposable local PostgreSQL) and 288/288 frontend tests, typechecks, lint and builds passed. After: the signed-out
  checks (including the report endpoints, 401) identical to the pre-deployment baseline; new translations served;
  read-only Neon catalog and counts unchanged, the Worker connected as `ims_app`. **Owner's signed-in verification in
  production (2026-11-04): the "No matching employees" empty state verified and working.** The other scenarios (choosing
  an employee, filtered Excel/PDF export, All employees, the Employee's own profile) are not yet confirmed.
- Previous (security release): Worker `6c144b0b-bfb4-4f05-a880-a4b1c5eb491b` (commit `8f005fa`, deployed 2026-11-04
  14:28 UTC): the security improvements A1, A2, B1 and B3 below. Same bindings, variables and compatibility settings as before;
  secrets `DATABASE_URL` and `SESSION_SECRET` carried over unchanged (not re-entered). Before the deploy: 337/337 Worker
  tests passed (as `ims_app`, disposable local PostgreSQL), typecheck and dry-run build passed. After it: the signed-out
  checks above passed (GET/OPTIONS only); the only change from the pre-deployment baseline was the two new headers;
  read-only Neon catalog and counts unchanged.
- Before it: `aaa13c87-f4b6-45d2-b9ce-34dd74a89ba7`, the same code as
  `6625ef5c-781a-49a3-96da-908a80f9cae6` (the sign-in audit attribution release) with only the `DATABASE_URL` secret
  changed to `ims_app`.
- **`DATABASE_URL` now connects as `ims_app`** (least-privilege role, Option A; pooled host, `sslmode=verify-full`), no longer as the owner `neondb_owner`. Role, grants and limits: [least-privilege.md](least-privilege.md). Its credential is kept in the developer machine's .NET user-secrets (`ConnectionStrings:NeonApp`); the owner credential (`ConnectionStrings:Neon`) is used for migrations and administration only.
- Previous Pages production deployment `c81d55dc-0891-4289-9fd3-220335a7a045` (commit `6903209`: Excel and PDF report export, AD-55; verified in production by the owner); before it: `11ae7ac8-4027-41e9-b5e6-339a57870f4f`.
- No migration; no change to tables, triggers, functions or data. Pages, Neon, R2 and the secrets were not changed by
  the security release.

### Security assessment (2026-11-04)
Items of the read-only security assessment of 2026-11-04 (its own labels, not the question IDs of
[decisions.md](decisions.md)):

| Item | What | Status |
|---|---|---|
| A1 | Catalog tests: every business table has enabled audit, no-delete and no-truncate triggers; `audit_logs` is append-only and refuses TRUNCATE; a new unprotected table is detected; no event trigger or row-level security | **Done**: tests, commit `8f005fa` |
| A2 | Audit behaviour tests: criterion update, notification settings change, application rejection, trainee profile, attachment metadata (actor, operation, table, values before and after; no file content) | **Done**: tests, commit `8f005fa` |
| B1 | API headers: `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` by default; explicit headers kept (errors and cookies `no-cache,no-store`; files and images `private, no-store`; `/health`) | **Done**: deployed (Worker `6c144b0b`), verified in production |
| B3 | `Retry-After: 60` on the rate limiter's 429 (body and limits unchanged); a test keeps it equal to `"period"` in `wrangler.jsonc` | **Done**: deployed (Worker `6c144b0b`); verified by the local tests only (not by exhausting the production limit) |
| B2 | Rate limit on staff sign-in | **Open**: owner decision on the limits |
| C1 | What Workers Logs record (tokens or cookies) | **Open**: needs a look in the Cloudflare dashboard |
| C2 | PostgreSQL error messages in the logs | **Open** (optional) |
| C3 | One rate-limit counter shared by trainee sign-in and application submit | **Open**: owner decision (optional) |

### Rollback
- **Site:** Cloudflare dashboard → Pages → progineer-ims → Deployments → the previous deployment (`0ac20f21-698f-49d9-8bf8-694924565a35`, commit `bffc706`, before the direct assignment: no Direct assign action; roll back the Worker to `839ed022` with it; earlier: `b8d97853-bea0-426a-a0d3-f67ab9ca6a2d`, commit `d0b193d`, before the transfer: HR › Trainings has no Transfer action; roll back the Worker to `e7913829` with it; earlier: `54722aca-948c-4ec6-9c91-36983dfa0e31`, commit `a0a9977`, before the responsible HR: the Admin page then has no responsible HR column; roll back the Worker with it, and never leave this site version behind the older Worker; earlier: `eb43ce16-2927-49be-88c9-ad44bf337454`, commit `74eaf72`, before the training extension: no Extend action or extension history; `7272d5d9-3ade-4802-9150-b04f3a9ca230`, commit `958578d`, before the Google trainee sign-in and the homepage cleanup; `ff7586bf-1ef5-4b6e-aeb8-e190b485ea72`, commit `a8955c6`, before the lifecycle actions; `94081d2f-cf15-41fb-a862-a5a5e7e3a176`, commit `cb2b215`, before the rejection reason; `0551650d…`) → *Rollback*, or redeploy that commit.
- **Worker database role:** put the owner's pooled connection string back as the secret (`npx wrangler secret put DATABASE_URL`, in `backend-workers/`; built from `ConnectionStrings:Neon` with the `-pooler` host and `sslmode=verify-full`). This is the verified path; a `wrangler rollback` is not relied on to restore an earlier secret value. The `ims_app` role and its grants are inert and stay.
- **Worker code:** `npx wrangler rollback 950d83d5-c860-4ee9-bf12-f8decd9c3865` (in `backend-workers/`; before NEW-05 and the
  AD-67 deadlock fix: the pending-request reminders stop; then remove `0 6,7 * * *` with `wrangler triggers deploy`, as the
  old version runs the transfers job on every trigger; never run the `PendingReminders` migration's `Down`; a later
  NEW-05 redeploy keeps `PENDING_REMINDERS_ACTIVATED_AT=2026-11-15T19:10:00Z`; the site needs no rollback), or
  `839ed022-ca2c-4a3d-9caf-41b1789a63a9` (before the direct
  assignment: the endpoint is gone and the mentor-request lists no longer return the rejection reason; it works with
  the new schema, which is additive: the `rejection_reason` column and the widened notification check stay, and
  `TraineeDirectlyAssigned` notifications are then simply not listed; **roll back the site to `0ac20f21` with it**;
  never run the `DirectAssignment` migration's `Down`), or
  `beaf2d36-e98b-4978-9415-495d3e2d56bb` (before the
  incoming-mentor transfer e-mail: transfers work, no e-mail is sent; the site needs no rollback), or
  `e7913829-8be9-4172-bba3-89f0aa1755de` (before the
  transfer: the transfer, cancel, mentors and earlier-notes endpoints are gone; **roll back the site to `b8d97853` with
  it**; the `assignment_transfers` and `transfer_decisions` tables, their rows and grants stay, unused; a Pending
  decision is then not executed, and executes on the next run once AD-65 is deployed again, with its own dates). The
  Cron Trigger is configured on the Worker, not stored in its versions: after rolling back to a version without a
  `scheduled` handler, remove it with `npx wrangler triggers deploy` from a configuration without `crons` (or in the
  dashboard), otherwise each run only logs a missing-handler error; or
  `422b35e8-1406-449c-8fb4-f22886e17f58` (before the
  responsible HR: mentor requests notify every HR user again; **roll back the site to `54722aca` with it**, because the
  new Admin › Accepted trainees page needs the responsible HR from the API; the `responsible_hr_changes` table, its
  rows and its grant stay, unused), or
  `79096a04-2919-45c4-9d25-43f7a10d299b` (before the
  training extension: the extend endpoint is gone and HR › Trainings returns no history; roll back the site with it; the
  `assignment_extensions` table, its rows and its grant stay, unused), or
  `ca7ec2a0-6fd6-4e69-b346-80fdce376e19` (before the Google
  trainee sign-in: a trainee's Google account is role-less again), or
  `55570602-cd8b-4c88-b937-a8d8c99fd7f8` (before the lifecycle
  actions: event e-mails on, trainings read-only; the `assignments` column grant stays, unused), or
  `3f953830-4316-42bd-990f-61adad908937` (before the event
  e-mails: no event e-mail is sent, everything else unchanged), or
  `7ae6b96c-eaab-469e-b86c-9a01f92e77ef` (before the
  rejection reason: the trainee board then returns no reason and the new page shows none), or
  `273dc51a-a930-4053-a3a0-d3b35296e255` (before the HTML
  sign-in e-mail: Gmail SMTP with the plain-text e-mail, verified by the owner), or
  `b5d7f08d-52f3-45b1-83f1-68d2297943b4` (the code before
  Gmail SMTP, with the SMTP secrets present but unused: e-mail fails with 503 again, as before), or
  `61ea9041-5fcd-41a9-a6a1-24033784a2a3` (the same code); then `6900a9e2-178e-4fb7-875a-2e49d75393e6` (before the audit
  log descriptions: it still enforces AD-56; the site then describes entries from their table and operation only), then `92b6c658-f4b8-4ce7-840e-af99c0a4ab64` (before the Admin role rules: **it does not enforce
  AD-56**, so the only Admin could lose access again), then
  `6c144b0b-bfb4-4f05-a880-a4b1c5eb491b` (before RN-1) or `aaa13c87-f4b6-45d2-b9ce-34dd74a89ba7` (before the security
  headers). All of them already connect as `ims_app`, and no secret has changed since, so none can bring back the owner
  credential. The site with `6c144b0b` or older would show the full list for any chosen employee (RN-1). **Never roll back to `6625ef5c` or an earlier version**: those were deployed with the owner
  `neondb_owner` credential, and a rollback may bring back the secret values stored with that version. After any rollback,
  check the role (`/health`, and a read-only look at the Neon connections) before anything else.

None of these touches the data.

### Backups and recovery (AD-54)
- **Neon restore history window: 6 hours** (owner, 2026-11-04). Point-in-time restore is done in the Neon console.
- **Automated daily backups (PDF §9): deferred** by the owner until the remaining development is complete.
- Until then, take a manual logical backup (`pg_dump -Fc`, as the owner, read-only) before any risky production change,
  verify it by restoring it into a disposable local PostgreSQL, and keep it outside the repository. One was taken and
  verified on 2026-11-04 before the `ims_app` rollout; another on 2026-11-12 before the `AssignmentExtensions`
  migration (restored into a disposable container: every row count and the assignment and audit checksums equal to
  production); another on 2026-11-13 before the `ResponsibleHrChanges` migration (restored likewise: 53 triggers,
  every business table's checksum and every row count equal to production); another on 2026-11-13 before the AD-65
  migrations (56 triggers, every row count and the business checksums equal to production; restoring a Neon dump into
  plain PostgreSQL needs the Neon-only `SET (pg_attver=…)` column statements left out, see the AD-65 deployment);
  another on 2026-11-14 before the AD-67 migration (22 tables, row counts, checksums and constraints equal to
  production; 25 Neon-only column statements left out of the plain-PostgreSQL restore, see the AD-67 deployment).
- Rolling back the Worker or Pages never touches the database (above).

### Google sign-in
In Google Cloud Console → the OAuth Web client, **Authorized JavaScript origins** must contain `https://progineer-ims.pages.dev` (and `http://localhost:4200` for development). No client secret is used.

## Before the API (history)
Until the Worker was added, the Pages site served only the static app, and `/api/*` answered with the app's HTML (shown as "service not available").
