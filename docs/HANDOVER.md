# ProGineer IMS: Handover Guide

A short guide for the developer who takes over IMS. It covers how the system fits together, how to run it, how to
release and roll back safely, and what is still open. Details live in the linked documents; this page stays short.

*State as of 2026-12-20 (commit `ed754fa`). Update the release table (section D) and section I after each release.*

## A. System overview

IMS (Internship / Trainee Management System) tracks each trainee from application to certificate: applications,
mentor requests and assignments, progress notes, final evaluations, reports, and certificates with a public
verification page. The interface is bilingual (Arabic, right-to-left, and English).

| Part | What it is |
|---|---|
| Web app | React + TypeScript + Vite, hosted on **Cloudflare Pages** (project `progineer-ims`). Its Pages Functions forward `/api/*` and `/health` to the API Worker and add the certificate link preview on `/c/:code`. |
| API | **Cloudflare Worker `ims-api`** (TypeScript, Hono). All business rules, sign-in, files and scheduled jobs (Cron). |
| Certificate issuer | **Cloudflare Worker `ims-certificate-issuer`**, scheduled only (no web address). It issues and corrects certificate PDFs and makes their preview images. It alone holds the issuance database credential. |
| Database | **Neon PostgreSQL** (`ims_db`). Every table is audited, and deletes are refused by the database itself. |
| Files | **Cloudflare R2** bucket `ims-files`, private: attachments, certificate PDFs and preview images. |
| Sign-in | **Google OAuth** for staff; e-mailed one-time codes (and Google) for trainees. |
| E-mail | **Gmail SMTP** (Nodemailer, port 465). |
| Rendering | **Cloudflare Browser Run** (issuer only): certificate PDFs and their preview images. |

More: [architecture.md](architecture.md), [authentication.md](authentication.md),
[certificate-lifecycle.md](certificate-lifecycle.md).

## B. Repository map

| Folder | Role | Deployed? |
|---|---|---|
| `frontend/` | The web app and its Pages Functions (`functions/`). | Yes (Pages) |
| `backend-workers/` | **The production API and the issuer** (`wrangler.jsonc` → `ims-api`, `wrangler.issuer.jsonc` → `ims-certificate-issuer`), their tests and the database grant scripts (`scripts/ims-app-grants.sql`, `scripts/ims-issuer-grants.sql`). | Yes (Workers) |
| `backend/` | ASP.NET Core / .NET solution. **Its EF Core migrations own the database schema and are still required.** Its API projects (`Ims.Api`, `Ims.Application`) are an older reference API that is **not deployed**; `Ims.Api` is still the startup project of the `dotnet ef` commands. | No |
| `docs/` | Requirements, decisions, deployment runbook and status. | — |

Schema change flow: EF migration in `backend/` → `npm run schema:generate` in `backend-workers/` (refreshes
`test/schema.sql`) → grants for any new table in `scripts/ims-app-grants.sql`. Repository rules: [CLAUDE.md](../CLAUDE.md).

## C. Development requirements

- **Node.js 22** (`.nvmrc`: 22.23.3; run `nvm use`), **.NET SDK 10** (`global.json`: 10.0.201), **Docker Desktop**
  (local PostgreSQL and the Worker tests). Wrangler is a project dependency (run it with `npx wrangler`).
- Local configuration: copy `.env.example` → `.env` (local PostgreSQL password) and
  `backend-workers/.dev.vars.example` → `backend-workers/.dev.vars`. Both copies are git-ignored; never commit them.

```bash
docker compose up -d                                   # local PostgreSQL (repo root)
cd backend-workers && npm run dev -- --port 5106       # local API
cd frontend && npm start                               # web app on http://localhost:4200
```

Checks before any change is committed (as in [CLAUDE.md](../CLAUDE.md)):

```bash
cd backend && dotnet build && dotnet test
cd backend-workers && npm run typecheck && npm test && npm run build && npm run build:issuer
cd frontend && npm run build && npm test -- --run && npm run lint
```

Docker Desktop must be running for the Worker and .NET integration tests; if it is not, every Worker test fails at
start-up with an unclear error.

## D. Production services

| Component | Configuration | Active release (checked 2026-12-20) | Previous (rollback) |
|---|---|---|---|
| Pages `progineer-ims` | Service binding `API` → `ims-api`; no variables | `1a2ed825` (2026-12-20, source `ed754fa`) | `a35f82e5` |
| Worker `ims-api` | R2 `FILES`, rate limiter `TRAINEE_RATE_LIMITER`, Cron `5 3,21,22 * * *` and `0 6,7 * * *` | `1baa76fe` (2026-12-15) | `c927d760` |
| Worker `ims-certificate-issuer` | R2 `FILES`, Browser Run `BROWSER`, the same two Cron expressions | `db02ba94` (2026-12-17, source `8d3df3f`) | `f19954f4` |
| Neon `ims_db` | Roles: owner `neondb_owner` (migrations), `ims_app` (both Workers), `ims_issuer` (issuer only) | 32 migrations | — |

The version IDs above are a dated snapshot, not permanent values: before any deployment or rollback, confirm the active
and available versions in Cloudflare (`npx wrangler deployments status`, `npx wrangler versions list`, the Pages
Deployments list). Deploy only through the established release process (section E). Workers Free plan; no paid features are used.
Full history and procedures: [deployment.md](deployment.md), [least-privilege.md](least-privilege.md).

## E. Safe deployment and rollback

A release changes only what it needs, in this order:

1. **Database migration** (only if the release has one): reviewed SQL from the EF migration, applied in one guarded
   transaction after a fresh backup and a restore drill (section F).
2. **Grants** (only for new tables or columns).
3. **`ims-api`**: `npx wrangler versions upload`, compare its bindings, secrets and variables with the active version,
   then `npx wrangler versions deploy <id>@100%`. Never deploy code that reads a new table before its migration.
4. **Issuer** (only if changed): the same, with `--config wrangler.issuer.jsonc`, outside ±15 minutes of a Cron run.
5. **Pages** (only if changed): `npm run build`, then
   `npx wrangler pages deploy dist --project-name progineer-ims --branch main --commit-hash <sha>`.
6. **Verify**: `/health`, a signed-out check of the pages and API, analytics; keep the previous versions noted.

Rollback: Workers with `npx wrangler versions deploy <previous id>@100%` (issuer: add `--config
wrangler.issuer.jsonc`); Pages from the Cloudflare dashboard (Deployments → previous → Rollback). Rolling back code never
touches the database: **never run a migration's `Down` in production**, and never delete data. Step-by-step history:
[deployment.md](deployment.md).

## F. Backup and recovery

- **Neon history:** the Neon restore window is **6 hours** (owner decision AD-54); point-in-time restore is done in the
  Neon console.
- **Logical backups:** before every risky change, an encrypted `pg_dump` is taken and restored into a disposable local
  PostgreSQL to prove it works (AD-54). The latest verified backup was taken on 2026-12-12.
- **Automated daily backups** (a requirement of the specification): **still deferred** by the owner. Decide this.
- **Operator tools are not in the repository.** The backup, restore-drill, read-only query and guarded-apply scripts
  (`ims-backup.sh`, `ims-restore-check.sh`, `ims-prod-ro.sh`, `ims-prod-apply.sh`) and past release SQL live only on
  the current operator's machine; they use the macOS Keychain and Docker. **Transfer and document them before the final
  handover**, or the company cannot repeat the backup and migration procedure. Before transfer, review every script and
  release artifact for credentials, sensitive paths or data, and portability, and agree how they are shared safely.

## G. Access and secrets checklist

Transfer ownership (or add the company's administrators) for each service, then remove personal access:

- **Cloudflare** account: Workers `ims-api` and `ims-certificate-issuer`, Pages `progineer-ims`, R2 `ims-files`,
  Browser Run.
- **Neon** project (`ims_db`).
- **GitHub** repository.
- **Google Cloud** OAuth client (staff sign-in).
- **Gmail** account used for SMTP (App Password).

Secret names (values are never written down; set them with `npx wrangler secret put`):

| Worker | Secrets |
|---|---|
| `ims-api` | `DATABASE_URL`, `SESSION_SECRET`, `SMTP_USER`, `SMTP_APP_PASSWORD`, `CERTIFICATE_EMAILS` |
| `ims-certificate-issuer` | `DATABASE_URL`, `ISSUER_DATABASE_URL`, `CERTIFICATE_OPERATIONS`, `CERTIFICATE_EMAILS`, `EVENT_EMAILS` |

Plain variables are in `backend-workers/wrangler.jsonc` (`vars`). After the transfer, **rotate** the privileged
credentials: the Neon owner password (open item NEW-16), `SESSION_SECRET`, the Gmail App Password and any API tokens.
Rotating `SESSION_SECRET` signs everyone out (active sessions become invalid), so schedule rotations and announce them.
Changing a Worker secret immediately creates and deploys a new Worker version: verify that version afterwards (`/health`,
analytics) and note it as the new rollback point.

## H. Operations and monitoring

- **Scheduled jobs (UTC):**
  - `ims-api` at 21:05, 22:05 and 03:05: due mentor transfers.
  - `ims-api` at 06:00 and 07:00: the daily reminder checks, which act only on the run at 09:00 Asia/Hebron.
  - `ims-api` on every run: pending certificate e-mails.
  - Issuer: the same times. At most one certificate correction and one issuance per run, then preview images.
- **Health:** `https://progineer-ims.pages.dev/health` should answer `Healthy`; it includes the database.
- **Analytics:** Cloudflare dashboard → Workers → each Worker → Metrics (requests, errors, CPU) and Settings →
  Trigger Events (recent Cron runs).
- **Logs:** reading Workers Logs was refused (403) with the token used so far; obtain a token with that permission.
- **Routine checks:**
  - weekly: Cron runs succeeded, the error rate, and `/health`;
  - after each release: verification and rollback IDs;
  - monthly: the Neon storage and Browser Run usage (Free limits).

## I. Known open items

| Item | Status |
|---|---|
| Actual certificate image as the LinkedIn preview | **Verified in production** (2026-12-15): the public, valid certificate serves its own image, and LinkedIn displays it. |
| One-time preview for the certificate issued before images existed | **Completed** (December 2026): the image was prepared, reviewed and recorded, and the temporary secret `PREVIEW_BACKFILL` was removed. New certificates get their image during issuance. |
| LinkedIn positive-path UAT | **Accepted by the owner** (2026-12-15): the LinkedIn Post Inspector shows the correct certificate image without warnings. That the image disappears when a certificate is Private or revoked is covered by automated tests; it was not exercised on the real certificate. |
| Removing the temporary preview code | **Completed and deployed** (2026-12-17): commit `8d3df3f`, issuer `db02ba94`; rollback version `f19954f4`. Operationally complete: 5 of 5 scheduled runs succeeded (2026-12-17 21:05 to 2026-12-18 07:00 UTC). An issuance on the new version is not verified yet: no certificate was waiting. Details: [deployment.md](deployment.md). |
| Scheduled runs of the issuer | Verified on `db02ba94`: 5 of 5 runs `success`, no errors (checked 2026-12-18). **Open:** an issuance on it; the next real certificate (PDF, preview image, e-mail) confirms it. |
| HR weekly summary (R48) | **Closed.** First run 2026-12-17 07:00 UTC: one delivery, accepted by the SMTP server; its figures matched a read-only recount of the database; receipt in the HR inbox confirmed by the owner. Next runs: every Thursday 09:00 Asia/Hebron. |
| Training ending soon (R47) | **Open.** Deployed; no notice yet. The only Active training becomes eligible on 2027-01-25. |
| Table text alignment in Arabic and English (HR Certificates, HR Trainings, Employee My Trainees) | **Deployed and technically verified** (2026-12-20, Pages `1a2ed825`, commits `caa59d2` and `ed754fa`): aligned with the column headers in Arabic and English, desktop and mobile, on the production site with synthetic data. **Manual acceptance check remaining:** a visual check signed in with real accounts and real data. Details: [deployment.md](deployment.md). |
| Daily automated backups | Deferred; owner decision needed (section F). |
| Operator tools outside the repository | Transfer before handover (section F). |
| Workers Logs access | Needs a token with log permission (section H). |
| Documentation | [deployment.md](deployment.md) does not yet record the releases of 2026-12-13 to 2026-12-15 (issuer `f4b34bfe` to `f19954f4`, `ims-api` `1baa76fe`, Pages up to `a35f82e5`). |
| Other requirements | See [requirements-progress.md](requirements-progress.md) and [deferred-features.md](deferred-features.md). |

## J. First-day checklist

1. Get admin access to Cloudflare, Neon, GitHub, Google Cloud and the Gmail account (section G).
2. Install Node 22, .NET 10 and Docker Desktop; clone the repository; create `.env` and `.dev.vars` from the examples.
3. Run the checks in section C and the app locally.
4. Read [CLAUDE.md](../CLAUDE.md), then [architecture.md](architecture.md) and [deployment.md](deployment.md).
5. Without changing anything: confirm the active versions in section D, `/health`, and the last Cron runs.
6. Receive the operator tools and run a backup with its restore drill yourself (section F).
7. Note the rollback IDs (section D) before your first release.
8. Rotate the privileged credentials once access is transferred (section G).
