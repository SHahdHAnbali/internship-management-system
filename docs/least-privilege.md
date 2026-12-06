# Least-privilege database role for the Worker (`ims_app`)

**Status: Option A, rehearsed locally and deployed to production on 2026-11-04 (owner approval).** The production Worker
now connects as `ims_app` (since Worker version `aaa13c87`; kept by the current `6900a9e2`, 2026-11-07). The owner's signed-in smoke test passed on 2026-11-04 (below).
Option B is not done. Basis: the read-only Neon least-privilege assessment of 2026-11-03.

## The role

`ims_app` is the database role the IMS Worker connects as. It is an ordinary login role: no superuser, no CREATEDB, no
CREATEROLE, no BYPASSRLS, no REPLICATION, member of no role, owner of nothing (no table, function, sequence or schema).
The schema owner (locally `ims`, on Neon `neondb_owner`) keeps owning everything and runs the migrations.

Grants, in [`backend-workers/scripts/ims-app-grants.sql`](../backend-workers/scripts/ims-app-grants.sql) (no password
in it; safe to run again):

| Privilege | Tables |
|---|---|
| CONNECT | the database |
| USAGE (not CREATE) | schema `public` |
| SELECT (27) | `application_attachments`, `assignment_extensions`, `assignment_transfers`, `assignments`, `audit_logs`, `certificate_templates`, `certificates` (Certificates Phase 2B: applied on Neon on 2026-12-05, release C), `contact_logs`, `employees`, `evaluation_corrections`, `evaluation_criteria`, `evaluation_reminder_attempts`, `evaluation_reminders`, `evaluation_scores`, `evaluations`, `fields`, `mentor_requests`, `notification_settings`, `notifications`, `pending_reminders`, `progress_notes`, `responsible_hr_changes`, `trainee_sign_in_codes`, `trainees`, `training_applications`, `transfer_decisions`, `user_sessions` |
| INSERT (20) | the same, except `notification_settings` and the five evaluation and reminder tables (`evaluations`, `evaluation_scores`, `evaluation_corrections`, `evaluation_reminders`, `evaluation_reminder_attempts`: column-level INSERT only, below) (`audit_logs` only through the audit trigger, see below). `pending_reminders` (NEW-05) has SELECT and INSERT and only the column-level UPDATE below; applied on Neon on 2026-11-15 with the `PendingReminders` migration. `assignment_extensions` (training extension, NEW-35) is insert-only: SELECT and INSERT, never UPDATE; applied on Neon by the owner's authorization on 2026-11-12 as `neondb_owner`, in one transaction, after the `AssignmentExtensions` migration, verified: SELECT and INSERT only, no UPDATE (table or column), DELETE or TRUNCATE; `ims_app` still owns nothing and holds no elevated attribute; every other grant unchanged. `responsible_hr_changes` (responsible HR, AD-64) is insert-only too: SELECT and INSERT, never UPDATE; applied on Neon by the owner's authorization on 2026-11-13 as `neondb_owner`, in one transaction, after the `ResponsibleHrChanges` migration, verified: SELECT and INSERT only, no UPDATE (table or column), DELETE or TRUNCATE; `ims_app` still owns nothing and holds no elevated attribute; every other grant unchanged. `assignment_transfers` (transfer, AD-65) is insert-only too: SELECT and INSERT, never UPDATE; applied on Neon by the owner's authorization on 2026-11-13 as `neondb_owner`, in one transaction, after the `AssignmentTransfers` and `TransferDecisions` migrations; an executed transfer closes the outgoing assignment through the existing column grant `UPDATE (status, end_date, end_reason) ON assignments`. `transfer_decisions` (transfer decisions, AD-65 revised) has SELECT and INSERT and only the column-level UPDATE below; applied on Neon in the same transaction, verified: SELECT and INSERT on both tables, the five resolution columns of `transfer_decisions` only, no table-wide UPDATE, DELETE, TRUNCATE, TRIGGER or REFERENCES; `ims_app` still owns nothing and holds no elevated attribute; every other grant unchanged |
| UPDATE (11) | `certificate_templates`, `employees`, `evaluation_criteria`, `fields`, `mentor_requests`, `notification_settings`, `notifications`, `trainee_sign_in_codes`, `trainees`, `training_applications`, `user_sessions` |
| UPDATE, column-level | `assignments (status, end_date, end_reason)` only, for the training lifecycle (AD-63 Phase 1). Applied on Neon by the owner's authorization on 2026-11-11 as `neondb_owner`, in one transaction, verified: those three columns only, no table-wide UPDATE, no other column, still no DELETE or TRUNCATE; no row changed. `transfer_decisions (status, resolved_at, resolved_by_id, resolution_code, resolution_reason)` only (AD-65): a decision only ever leaves Pending, what was decided (date, mentor, reason, HR) can never change; applied on Neon on 2026-11-13. `pending_reminders (outcome, accepted_count, failed_count, completed_at)` only (NEW-05, 2026-11-15). R27 (applied 2026-11-24): `evaluations (comment, hiring_recommendation, version, updated_at, status, submitted_by_id, submitted_at)` and `evaluation_scores (score, frozen_name_ar, frozen_name_en, frozen_sort_order)`; `evaluation_corrections` none. R28 (applied 2026-11-28): `evaluation_reminders (interval_days, due_level, next_due_at, current_level_due_at, last_success_at, last_success_level, updated_at)` and `evaluation_reminder_attempts (outcome, hr_copy_outcome, completed_at)`. Certificates Phase 2B (migration `CertificatePreparation`, applied on Neon on 2026-12-05, release C): `certificates (eligible, missing_items, updated_at)` only: never `status`, so the Worker cannot issue a certificate. Certificates Phase 2F (migration `CertificateIssuance`, applied on Neon on 2026-12-05, release C): `certificates (verification_code)` (set once, then immutable by the guard) and `certificate_pdf_attempts (status, reason, pdf_sha256, pdf_size_bytes, resolved_at)`; still never a certificate's `status` or issuance columns: Valid only through `ims_issue_certificate` (EXECUTE below) |
| INSERT, column-level | R27 (applied 2026-11-24): `evaluations (id, application_id, assignment_id, status, created_at, updated_at)`, `evaluation_scores (id, evaluation_id, criterion_id, score)`, `evaluation_corrections (id, evaluation_id, corrected_by_id, corrected_at, reason)`. R28 (applied 2026-11-28): `evaluation_reminders (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at)` and `evaluation_reminder_attempts (id, reminder_id, level, attempted_at, primary_recipient_id, primary_basis, outcome, hr_copy_recipient_id, hr_copy_outcome)`. Certificates Phase 2B (applied on Neon on 2026-12-05, release C): `certificates (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)`. Phase 2F (applied 2026-12-05, release C): `certificate_pdf_attempts (id, certificate_id, storage_key, status, created_at)` (SELECT too) |
| EXECUTE | Not `ims_issue_certificate` (Phase 2F.1; `ims-app-grants.sql` revokes it explicitly). Certificates Phase 2G (applied on Neon on 2026-12-05, release C): `ims_set_certificate_visibility(...)`, the trainee's own Private ⇄ Public switch (SECURITY DEFINER, fixed `search_path`, not PUBLIC, not `ims_issuer`); still no UPDATE on `visibility`. Phase 2H (applied 2026-12-05, release C): `ims_revoke_certificate`, `ims_request_certificate_correction`, `ims_reactivate_certificate` (the current responsible HR's actions; each re-checks the responsible HR in its transaction); SELECT on `certificate_lifecycle_events` (never INSERT or UPDATE); never `ims_reactivate_certificate_with_pdf`. Phase 2H.1 (C80, applied 2026-12-05): `ims_save_certificate_correction` (certificate-only corrections, same checks), `ims_reset_certificate_correction` (removing one value's correction, append-only) and SELECT on `certificate_corrections` (never INSERT, UPDATE or DELETE). Certificates Phase 2I (applied 2026-12-05, release C): SELECT on `certificate_notifications` and UPDATE of its delivery columns only (`status, attempts, next_attempt_at, last_attempt_at, sent_at, recipient_id, reason`); never INSERT (the notices are recorded by SECURITY DEFINER triggers) or DELETE. C8 (applied 2026-12-05, release C): INSERT on `hr_signatures` (the guard accepts only that HR user as actor; never UPDATE or DELETE); SELECT on its metadata columns only (never `image`); EXECUTE on `ims_hr_signature_own_image()` (the session's own HR actor's current image) |
| never | DELETE, TRUNCATE, TRIGGER, REFERENCES on any table; table-wide INSERT or UPDATE on the five evaluation and reminder tables; any grantable privilege; anything on `roles` and `__EFMigrationsHistory` (foreign-key checks run as the table owner) |

This table is the **production state verified on 2026-11-28** (read-only, from the PostgreSQL privilege metadata: 57 table-level grants and every column set identical to `scripts/ims-app-grants.sql` at `e38ca45`). *History:* its previous version (SELECT 20, INSERT 19, the two column-level UPDATE rows) predated `pending_reminders` (2026-11-15) and the R27 and R28 tables.

*Applied on Neon on 2026-11-24 with the R27 release (stages S2.1, AD-69, S2.2, AD-70, S2.3, AD-71, and S2.4, AD-72; written 2026-11-22/23, before that release):* `scripts/ims-app-grants.sql` also grants
SELECT on `evaluations`, `evaluation_scores` and `evaluation_corrections`, and, for the shared draft (S2.2),
**column-level** writes only: INSERT (id, application_id, assignment_id, status, created_at, updated_at) and UPDATE
(comment, hiring_recommendation, version, updated_at) on `evaluations`; INSERT (id, evaluation_id, criterion_id, score)
and UPDATE (score) on `evaluation_scores`; and, for the submission (S2.3), UPDATE (status, submitted_by_id,
submitted_at) on `evaluations` and UPDATE (frozen_name_ar, frozen_name_en, frozen_sort_order) on `evaluation_scores`;
and, for corrections (S2.4, `13e4119`), INSERT (id, evaluation_id, corrected_by_id, corrected_at,
reason) on `evaluation_corrections`, never UPDATE: which records and changes are accepted is decided by the guards of
migration `EvaluationCorrections` (D3+, H1, H2), for every role.
Never the submission or snapshot columns on INSERT, an evaluation's identity, DELETE or TRUNCATE; the
submission's `LOCK TABLE evaluation_criteria IN SHARE MODE` needs no new grant (the table-level UPDATE on
`evaluation_criteria` allows it). The database write guards (migration `EvaluationWriteGuards`) also refuse, for every role, any change to a
submitted evaluation or its scores and the clearing of a saved score; their parent lock (`FOR SHARE`) relies on the
UPDATE grant, so the migration and these grants are applied together. Before the R27 release the table above had
none of these rows. On 2026-11-24 the R27 release applied `scripts/ims-app-grants.sql` (the tagged version, at about
15:52 UTC; see [deployment.md](deployment.md)), so production also has these R27 grants, with the design above
unchanged; the R28 grants below were applied separately on 2026-11-28. This note records history only and performs no
grant operation.

*Applied on Neon on 2026-11-28 (R28, AD-74; release commit `e38ca45`):* `scripts/ims-app-grants.sql` also grants
SELECT on `evaluation_reminders` and `evaluation_reminder_attempts`, and **column-level** writes only: INSERT (id,
application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at) and UPDATE
(interval_days, due_level, next_due_at, current_level_due_at, last_success_at, last_success_level, updated_at) on
`evaluation_reminders`; INSERT (id, reminder_id, level, attempted_at, primary_recipient_id, primary_basis, outcome,
hr_copy_recipient_id, hr_copy_outcome) and UPDATE (outcome, hr_copy_outcome, completed_at) on
`evaluation_reminder_attempts`. Never the anchor, the identity or a successful send on INSERT, never
`current_level_due_at` on INSERT (a record starts at due level 0), never DELETE or TRUNCATE; the guards of migration
`EvaluationReminders` keep the due level, its due moment and the last success monotonic and a completed attempt
unchanged, for every role. **Production (2026-11-28, 17:33 UTC):** exactly these five statements were applied as the
schema owner in one guarded transaction, right after the migration, and verified from the PostgreSQL privilege
metadata: SELECT on both tables; INSERT on exactly 9 columns of each table; UPDATE on exactly 7 columns of
`evaluation_reminders` and exactly 3 of `evaluation_reminder_attempts`; no table-wide INSERT or UPDATE; no DELETE,
TRUNCATE, REFERENCES or TRIGGER; nothing grantable onward; every earlier privilege of `ims_app` unchanged (512
privilege rows identical before and after); `ims_app` still owns nothing, belongs to no other role and has no
elevated attribute.

The list comes from every SQL statement in `backend-workers/src`. No sequence grant is needed: `audit_logs.id` is an
identity column (no privilege check) and every other id is made by the Worker. Trigger functions are not
privilege-checked when they fire.

**Revoked from PUBLIC:**
- `TEMPORARY` on the database. With INSERT on `audit_logs` (needed because `ims_audit_row_change` is SECURITY
  INVOKER), a role able to create a temporary table could put its own trigger on it and insert a forged audit row from
  inside that trigger, which the `append_only` check (`pg_trigger_depth() > 1`) lets through. Proven locally (control
  case in `test/least-privilege.test.ts`); without TEMP, `ims_app` cannot own any table, so it cannot have a trigger.
- `EXECUTE` on `ims_protect_table(regclass)` (only the schema owner sets up audit protection).

Every new table in a later migration needs its grants added to the script; the Worker tests run as `ims_app`, so a
missing grant fails them.


### `ims_issuer`: the certificate issuance role (Certificates Phase 2F.1; local tests only, not created on Neon)

The general Worker role must not be able to issue: it is reachable from every API code path, can assign a verification
code and create a Pending attempt, and sets its own audit actor. The issuance therefore has its own role, created by the
owner at activation (`CREATE ROLE ims_issuer LOGIN PASSWORD '<generated>' NOSUPERUSER NOCREATEDB NOCREATEROLE
NOBYPASSRLS NOREPLICATION`), with `scripts/ims-issuer-grants.sql`; its credential is given only to the issuance entry
point, never to the general API Worker, and neither role is a member of the other. A different name is no protection by
itself: the role's privileges are tested (`backend-workers/test/certificate-issuance.test.ts`).

| Privilege | `ims_issuer` |
|---|---|
| SELECT | `certificates`, `certificate_pdf_attempts`, `certificate_templates`, `training_applications`, `trainees`, `fields`, `assignments`, `assignment_transfers`, `employees`, `evaluations`, `evaluation_scores` (the record and its eligibility and snapshot sources) |
| UPDATE, column-level | `certificates (eligible, missing_items, updated_at)` (refresh in the issuance transaction); `certificate_pdf_attempts (status, reason, pdf_sha256, pdf_size_bytes, resolved_at)` (resolving its own refused attempt) |
| INSERT | `audit_logs` only (the audit trigger runs as the invoker; the append-only trigger refuses direct inserts) |
| EXECUTE | Phase 2H: also `ims_reactivate_certificate_with_pdf(...)` (completing a correction; the same role check; SELECT on `certificate_lifecycle_events` and, Phase 2H.1, `certificate_corrections`), never the HR functions. `ims_issue_certificate(...)`: SECURITY DEFINER, owned by the schema owner, `search_path = pg_catalog, public, pg_temp`, EXECUTE revoked from PUBLIC; it also refuses any session whose login role is not a member of `ims_issuer`. Its own writes are audited with the owner as `database_user` and the System actor. Credential holder (owner decision, option A, 2026-11-30): only the dedicated Worker `ims-certificate-issuer` (`wrangler.issuer.jsonc`, secret ISSUER_DATABASE_URL), never `ims-api`. C8 (local only): SELECT on `responsible_hr_changes` and on the metadata columns of `hr_signatures` only (never `image`); EXECUTE on `ims_certificate_signature_image(certificate, version)` (the bytes of the one version an active claim or correction needs); `ims_issue_certificate` now also takes the signatory and signature version (11 arguments) |
| Never | DELETE, TRUNCATE, TRIGGER, REFERENCES, CREATE, TEMP; no INSERT into any business table; no UPDATE of a status, a verification code or an issuance column |

## Local rehearsal (done 2026-11-04)

1. Confirmed the target: container `ims-db-1` (`postgres:18.6-alpine`, `127.0.0.1:5434`), database `ims_dev`, role
   `ims`; no Neon host in `.dev.vars` or the .NET user-secrets `ConnectionStrings:Database`.
2. Backed up `ims_dev` (`pg_dump -Fc`), the roles (`pg_dumpall --roles-only`) and `.dev.vars`, outside the repository.
3. Created the role as `ims` with a generated password, then applied the script:
   ```bash
   PW=$(openssl rand -hex 24)
   docker exec -i ims-db-1 psql -U ims -d ims_dev -v ON_ERROR_STOP=1 -v pw="$PW" \
     <<< "CREATE ROLE ims_app LOGIN PASSWORD :'pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;"
   docker exec -i ims-db-1 psql -U ims -d ims_dev -v ON_ERROR_STOP=1 < backend-workers/scripts/ims-app-grants.sql
   ```
4. Pointed the local Worker at it: `DATABASE_URL` in the git-ignored `backend-workers/.dev.vars` uses `ims_app`. The
   .NET user-secrets keep `ims` for `dotnet ef database update`.
5. The Worker test suite runs as `ims_app` (test/global-setup.ts creates it in the disposable test container and applies
   the same script; seeding and assertions use the owner). `TEST_DATABASE_ROLE=owner` runs it as the owner instead.

**Local rollback:** set `DATABASE_URL` in `.dev.vars` back to the `ims` user, then (optional) as `ims`:
`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ims_app; REVOKE ALL ON SCHEMA public FROM ims_app; REVOKE CONNECT ON
DATABASE ims_dev FROM ims_app; DROP ROLE ims_app; GRANT TEMPORARY ON DATABASE ims_dev TO PUBLIC; GRANT EXECUTE ON
FUNCTION ims_protect_table(regclass) TO PUBLIC;` Or restore the backup with `pg_restore`.

## Results (local)

- **Functional:** the whole Worker suite (every implemented workflow: sign-in and sessions, trainee codes, Admin,
  certificate template, HR, mentor requests and assignments, progress notes, trainee applications and files,
  notifications, the four reports, the audit log viewer) passes with the Worker connected as `ims_app`.
- **Audit:** writes are audited with the right Staff/Trainee actor (sign-in attribution included) and
  `database_user = ims_app`; all triggers stay enabled; earlier audit rows untouched.
- **Refused for `ims_app`** (`test/least-privilege.test.ts`): UPDATE, DELETE, TRUNCATE on `audit_logs`; a direct forged
  INSERT (append-only trigger); disabling or dropping triggers; replacing or dropping audit functions; running
  `ims_protect_table`; CREATE, ALTER or DROP of tables; temporary tables and functions; the temporary-table forgery path;
  `SET session_replication_role`; DELETE or TRUNCATE of business tables; CREATE ROLE; SET ROLE to the owner. A GRANT by
  `ims_app` changes nothing (PostgreSQL only warns).

## What Option A does not cover

- Anyone who can run SQL as `ims_app` (stolen credentials, SQL injection) can set `ims.actor_type` / `ims.actor_id` and
  so record real writes under another user's name; they can read all data and change business data the app can change.
  They cannot delete or alter audit history, disable triggers or change the schema.
- `ims_app` keeps INSERT on `audit_logs`; forged rows are blocked only by the append-only trigger plus the TEMP revoke.
  Option B (a SECURITY DEFINER audit function owned by a dedicated role, `session_user` for `database_user`, and only
  SELECT on `audit_logs` for `ims_app`) would remove that INSERT; it changes the trigger function (separate decision).
- The schema owner, Neon console access and Neon's own administrators can still change anything.

## Production rollout (done 2026-11-04)

Neon project endpoint `ep-flat-block-b4o5p8gt` (us-east-2), database `ims_db`.

1. **Preflight:** repository at `c451cfa` plus this change; Worker `6625ef5c` connected as `neondb_owner` (the newest audit
   rows); 8 migrations; 98 audit rows; 50 triggers enabled; `ims_app` absent. All test suites passed again.
2. **Restore point:** no Neon CLI or API access was available, so a Neon branch could not be made and the point-in-time
   restore window could not be read (to be checked in the Neon console). Instead a full logical backup (`pg_dump -Fc`)
   was taken and **verified by restoring it** into a disposable container: every table's row count matched production,
   all 50 triggers present. Kept outside the repository. The owner's pooled connection string was verified to connect
   (`verify-full`), for rollback.
3. **Role:** a generated password, stored first in the .NET user-secrets (`ConnectionStrings:NeonApp`); then, as
   `neondb_owner` in one transaction, `CREATE ROLE ims_app LOGIN … NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
   NOREPLICATION` and the grants script, unchanged.
4. **Checked before the switch (read-only):** the role matched the local design exactly (SELECT 16, INSERT 15, UPDATE 11
   tables; no DELETE, TRUNCATE, TRIGGER, REFERENCES; no TEMP for `ims_app` or PUBLIC; no schema CREATE; no
   `ims_protect_table`; no `session_replication_role`; member of no role; owns nothing). `neondb_owner` holds ADMIN on
   `ims_app` (PostgreSQL gives the creator that; it gives `ims_app` nothing). Triggers, function bodies and audit rows
   unchanged. `ims_app` connected through the pooler and read every table.
5. **Switch:** `wrangler secret put DATABASE_URL` with the pooled `ims_app` string → Worker version `aaa13c87`; nothing
   else changed; Pages unchanged.
6. **After:** `/health` Healthy (a query as `ims_app`), auth config unchanged, protected endpoints 401, pages 200; an
   `ims_app` connection live on Neon; 50 triggers enabled, functions unchanged, 98 audit rows untouched.

**Owner smoke test (2026-11-04): passed.** The Admin signed in and used the audit log and the reports; the new audit
rows (a sign-out and a new session) were written by `database_user = ims_app` with the Admin as the actor; triggers and
privileges unchanged (read-only check). The Neon restore window is **6 hours** (owner, AD-54); automated daily backups
are deferred until development is complete. Still open (decisions): rotating the `neondb_owner` password (NEW-16),
Option B (NEW-15).

**Rollback:** put the owner's pooled connection string back (`wrangler secret put DATABASE_URL`); the role and grants are
inert and stay; no data is touched.
