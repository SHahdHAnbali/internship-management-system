<div align="center">

# ProGineer IMS

### Internship Management, Simplified.

A bilingual (Arabic and English) platform that manages internships from the first application to a publicly
verifiable certificate, with a permanent, audited record of every training.

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%C2%B7%20Pages%20%C2%B7%20R2-0f766e?style=flat-square&logo=cloudflare&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Hono-0f766e?style=flat-square&logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-0f766e?style=flat-square&logo=react&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon-334155?style=flat-square&logo=postgresql&logoColor=white)
![.NET](https://img.shields.io/badge/.NET%2010-EF%20Core%20migrations-334155?style=flat-square&logo=dotnet&logoColor=white)
![RTL](https://img.shields.io/badge/UI-Arabic%20RTL%20%C2%B7%20English-334155?style=flat-square)

[Overview](#overview) · [Features](#features) · [Architecture](#architecture) · [Tech stack](#tech-stack) ·
[Getting started](#getting-started) · [Quality](#quality-and-testing) · [Security](#security-and-certificate-integrity) ·
[Documentation](#documentation) · [Status](#project-status)

</div>

---

## Overview

Running an internship program usually means spreadsheets, e-mail threads and certificates made by hand. ProGineer IMS
replaces that with one workflow shared by everyone involved:

| Who | What they do in IMS |
|---|---|
| **Trainees** | Apply with their documents, follow their status, and receive and share their certificate. |
| **HR** | Review applications, assign mentors, manage running trainings, and run the reports. |
| **Employees (mentors)** | Find available trainees, request them, keep progress notes, and submit the final evaluation. |
| **Admins** | Manage users and roles, fields, evaluation criteria, the certificate template, and review the audit log. |

Nothing is ever deleted: rejections, withdrawals and revocations are status changes with a reason, and every change is
recorded with who made it and when.

## Features

<table>
<tr>
<td width="50%" valign="top">

**Applications and onboarding**
- Application form with CV and university letter
- Trainees sign in with a one-time e-mail code (or Google)
- Apply again later; every past training stays on record

**HR and administration**
- Inbox with review, contact log, accept or reject with a reason
- Mentor requests, direct assignment, and the list of current and past trainings
- Users and roles, fields, evaluation criteria and reminder intervals

**Mentoring and evaluation**
- Available trainees filtered by field, university and period
- Final evaluation per criterion with comment, grade and hiring recommendation
- Automatic reminders for late evaluations

</td>
<td width="50%" valign="top">

**Reports**
- Monthly, fields, mentor profile, hiring pipeline and trainee history
- Filters by period, field and employee
- Export to Excel or PDF

**Certificates**
- Issued from a template the Admin edits, with the HR signature and a QR code
- Public verification page at a permanent link, with Private and Public visibility chosen by the trainee
- Revocation and correction, with the page showing the certificate as invalid
- LinkedIn sharing with a link preview

**Platform**
- Full Arabic (right-to-left) and English interface
- Role-based access (Admin, HR, Employee, Trainee); trainees see only their own data
- Audit log viewer for Admins

</td>
</tr>
</table>

> Some features are still being completed or verified in production. See [Project status](#project-status) and
> [requirements progress](docs/requirements-progress.md) for the exact state of each requirement.

## Product preview

Approved screenshots will be added here. They must use synthetic data only: no real trainees, employees,
certificate codes or records.

## Architecture

```mermaid
flowchart LR
  user(["Users and LinkedIn"])

  subgraph cf ["Cloudflare"]
    pages["Pages<br/>React web app<br/>+ Pages Functions"]
    api["Worker ims-api<br/>business rules, sign-in,<br/>files, scheduled jobs"]
    issuer["Worker ims-certificate-issuer<br/>scheduled only:<br/>certificate PDFs and images"]
    r2[("R2 ims-files<br/>private files")]
    browser["Browser Run"]
  end

  db[("Neon PostgreSQL")]
  google["Google OAuth"]
  smtp["Gmail SMTP"]

  subgraph ref ["Not deployed"]
    dotnet["ASP.NET / EF Core<br/>schema migrations"]
  end

  user --> pages
  pages -- "/api, /health,<br/>certificate preview" --> api
  api --> db
  api --> r2
  api --> google
  api --> smtp
  issuer --> db
  issuer --> r2
  issuer --> browser
  dotnet -. "migrations (by the operator)" .-> db
```

- The browser talks only to the Pages site. The site forwards `/api` to `ims-api` through a service binding, so
  sessions stay on one origin.
- The **issuer** runs on a schedule only. It alone holds the database credential that can issue a certificate.
- The **.NET solution** is not deployed. Its EF Core migrations define the database schema, and the TypeScript Workers
  are the production backend.

<details>
<summary><b>Repository layout</b></summary>

| Folder | Contents |
|---|---|
| [`frontend/`](frontend/) | React web app and its Pages Functions (`functions/`) |
| [`backend-workers/`](backend-workers/) | The production API (`wrangler.jsonc`) and certificate issuer (`wrangler.issuer.jsonc`), their tests, and the database grant scripts |
| [`backend/`](backend/) | ASP.NET Core / EF Core solution: schema migrations (required) and an older reference API (not deployed) |
| [`docs/`](docs/) | Requirements, decisions, architecture, deployment and handover |

</details>

## Tech stack

| Layer | Technologies |
|---|---|
| Web | React 19, TypeScript, Vite, Tailwind CSS, React Router; Arabic RTL and English |
| API and issuer | TypeScript on Cloudflare Workers, Hono, `pg` (PostgreSQL), Nodemailer (SMTP), pdf.js (issuer only) |
| Data | Neon PostgreSQL with database-enforced audit and no-delete rules; Cloudflare R2 for private files |
| Certificates | Server-side rendering with Cloudflare Browser Run, QR codes, the HR signature, public verification |
| Schema | .NET 10, EF Core migrations (Npgsql) |
| Hosting | Cloudflare Pages and Workers (Free plan) |

## Getting started

Prerequisites: **Node.js 22** (`nvm use` reads `.nvmrc`), **.NET SDK 10** (pinned in `global.json`) and
**Docker Desktop**.

<details>
<summary><b>1. Local database</b></summary>

```bash
cp .env.example .env            # set POSTGRES_PASSWORD (never commit .env)
docker compose up -d            # PostgreSQL 18.6 on localhost:5434
dotnet tool restore             # installs dotnet-ef from dotnet-tools.json
dotnet user-secrets set "ConnectionStrings:Database" \
  "Host=localhost;Port=5434;Database=ims_dev;Username=ims;Password=<POSTGRES_PASSWORD>" \
  --project backend/src/Ims.Api
```

</details>

<details>
<summary><b>2. API and web app</b></summary>

Run each command from the repository root, the API and the web app each in its own terminal:

```bash
cp backend-workers/.dev.vars.example backend-workers/.dev.vars   # local settings, never committed
cd backend-workers && npm install && npm run dev -- --port 5106  # API on :5106
cd frontend && npm install && npm start                          # web app on http://localhost:4200
```

Admin pages with in-browser mock data and no sign-in (development only): `cd frontend && npm run start:preview`, then
open `http://localhost:4200/admin`. See [admin-preview.md](docs/admin-preview.md).

</details>

For production services, deployment and rollback, start with the [handover guide](docs/HANDOVER.md).

## Quality and testing

| Part | Tools | Command |
|---|---|---|
| Workers | Vitest in the Workers runtime, against a disposable PostgreSQL in Docker, connected as the least-privilege role | `cd backend-workers && npm run typecheck && npm test` |
| Issuer bundle | Dry-run build and a runtime check of the built bundle | `cd backend-workers && npm run build:issuer` |
| Web | Vitest and React Testing Library, oxlint, Prettier | `cd frontend && npm test -- --run && npm run lint` |
| .NET | xUnit v3 and Testcontainers (real PostgreSQL) | `cd backend && dotnet test` |

Docker Desktop must be running for the Workers and .NET tests.

## Security and certificate integrity

- **Role-based access** is enforced by the API. The web app's route guards are only for navigation.
- **Least privilege:** the API uses a restricted database role. Only the issuer holds the separate issuance role.
- **Permanent records:** the database itself refuses deletes and records every change in an audit log.
- **Immutable certificates:** an issued certificate cannot be changed. A correction is a revocation followed by a newly
  issued PDF, and the history is kept.
- **Private storage:** files and certificate PDFs live in a private bucket. Public pages serve a certificate only while
  it is Public and Valid, and check the stored file against its recorded checksum first.

Design details: [least-privilege.md](docs/least-privilege.md) and
[certificate-lifecycle.md](docs/certificate-lifecycle.md).

## Documentation

| Document | Use it for |
|---|---|
| [Handover guide](docs/HANDOVER.md) | Start here: services, setup, release, rollback, backups, access |
| [Architecture](docs/architecture.md) | Layers, dependency rules and folder layout |
| [Deployment](docs/deployment.md) | Release history and detailed procedures |
| [Requirements progress](docs/requirements-progress.md) | The status of every requirement |
| [Certificate lifecycle](docs/certificate-lifecycle.md) | Issuance, verification, revocation and preview images |
| [Decisions](docs/decisions.md) | Approved decisions and open questions |
| [CLAUDE.md](CLAUDE.md) | Coding standards and repository rules |

<details>
<summary><b>More documents</b></summary>

[Requirements analysis](docs/requirements-analysis.md) · [Domain model](docs/domain-model.md) ·
[Roadmap](docs/roadmap.md) · [Deferred features](docs/deferred-features.md) ·
[Authentication](docs/authentication.md) · [Least privilege](docs/least-privilege.md) ·
[Workers migration](docs/workers-migration.md) · [Certificate template](docs/certificate-template.md) ·
[Design system](docs/design-system.md) · [Admin preview](docs/admin-preview.md)

</details>

## Project status

- **In production:** the web app, the API and the certificate issuer on Cloudflare, with Neon PostgreSQL and R2.
- **Partly complete:** some notification, reminder and training-management requirements. Each one is listed in
  [requirements progress](docs/requirements-progress.md).
- **Pending verification:** certificate images as LinkedIn link previews are deployed, but a real certificate image on
  LinkedIn has not been verified yet. Until then, certificates show the generic preview.
- **Not built yet:** for example the weekly HR summary and the import of past trainees. See
  [deferred features](docs/deferred-features.md).

---

<div align="center">
<sub>ProGineer IMS: the internship management system of ProGineer Technologies.<br/>
This repository does not include an open-source license.</sub>
</div>
