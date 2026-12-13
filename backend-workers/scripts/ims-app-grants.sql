-- Least-privilege grants for `ims_app`, the database role the IMS Worker connects as (Option A of the least-privilege
-- assessment of 2026-11-03; see docs/least-privilege.md). Rehearsed locally, applied to production on 2026-11-04 (AD-52).
--
-- Run as the owner of the schema (locally `ims`; on Neon `neondb_owner`) AFTER the role exists, created with:
--   CREATE ROLE ims_app LOGIN PASSWORD '<generated>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
-- On Neon the role must be created with SQL, not in the Neon console (console roles join neon_superuser, which has
-- pg_write_all_data). This file holds no password and is safe to run more than once.
--
-- `ims_app` owns nothing, so it cannot ALTER, DROP or DISABLE TRIGGER on any table, nor replace any function. It gets
-- exactly the rights the Worker's SQL uses, taken from every statement in backend-workers/src:
--   SELECT on the tables the Worker reads (all but `roles`; foreign-key checks run as the table owner),
--   INSERT on the 14 tables it inserts into, UPDATE on the 11 it updates; never DELETE, TRUNCATE, TRIGGER, REFERENCES.
-- `audit_logs`: SELECT for the Admin viewer, and INSERT because the audit trigger (`ims_audit_row_change`) runs as
-- SECURITY INVOKER, so it writes the audit row as `ims_app`. A direct INSERT is still refused by the `append_only`
-- trigger (only inserts from inside a trigger pass); that check holds only while `ims_app` cannot create a trigger of
-- its own, which is why TEMPORARY is revoked from PUBLIC below (a temporary table it owns could carry one).
-- Every new table in a later migration needs its grants added here.

DO $$
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO ims_app', current_database());
    -- No temporary objects for anyone but explicit grantees: closes the temporary-table trigger path to audit_logs.
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM ims_app', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO ims_app;
REVOKE CREATE ON SCHEMA public FROM ims_app;

-- Reads (the Worker never reads `roles` or `__EFMigrationsHistory`).
GRANT SELECT ON
    application_attachments, assignment_extensions, assignment_transfers, assignments, audit_logs, certificate_templates,
    contact_logs, employees, evaluation_criteria, fields, mentor_requests, notification_settings, notifications,
    progress_notes, responsible_hr_changes, trainee_sign_in_codes, trainees, training_applications, transfer_decisions,
    pending_reminders, user_sessions
TO ims_app;

-- Inserts (`audit_logs` only through the audit trigger, see above).
GRANT INSERT ON
    application_attachments, assignment_extensions, assignment_transfers, assignments, audit_logs, certificate_templates,
    contact_logs, employees, evaluation_criteria, fields, mentor_requests, notifications, progress_notes,
    responsible_hr_changes, trainee_sign_in_codes, trainees, training_applications, transfer_decisions, pending_reminders,
    user_sessions
TO ims_app;

-- Updates (no UPDATE on contact logs, progress notes, attachments or audit_logs: the Worker has none).
GRANT UPDATE ON
    certificate_templates, employees, evaluation_criteria, fields, mentor_requests, notification_settings,
    notifications, trainee_sign_in_codes, trainees, training_applications, user_sessions
TO ims_app;

-- Training lifecycle, Phase 1 (AD-63, owner approval 2026-11-11): HR ends a training by setting its status, actual end
-- date and reason. Column-level only: the application, employee, mentor request, start date and creation time of an
-- assignment can never be changed by the Worker.
GRANT UPDATE (status, end_date, end_reason) ON assignments TO ims_app;
-- Training extension (AD-63 L2, NEW-35): `assignment_extensions` is insert-only for the Worker (SELECT and INSERT above,
-- no UPDATE): every extension and its reason stay as recorded; the extension moves `assignments.end_date` (granted above).
-- Responsible HR (AD-64): `responsible_hr_changes` is insert-only for the Worker too (SELECT and INSERT above, no UPDATE):
-- every Admin appointment stays as recorded; the accepting HR stays in `training_applications.decided_by_id`.
-- Transfer (AD-65): `assignment_transfers` is insert-only for the Worker too (SELECT and INSERT above, no UPDATE); an
-- executed transfer closes the outgoing assignment through the column grant above and inserts the incoming one. A
-- transfer decision only ever leaves Pending (executed, cancelled or void), so only its resolution columns are updatable.
GRANT UPDATE (status, resolved_at, resolved_by_id, resolution_code, resolution_reason) ON transfer_decisions TO ims_app;

-- Pending-request reminders (NEW-05, AD-61 items 4–17): one row per reminded request (unique); only its outcome, written
-- once after the e-mails were attempted, is updatable; what was reminded and when never changes.
GRANT UPDATE (outcome, accepted_count, failed_count, completed_at) ON pending_reminders TO ims_app;

-- Training ending soon (R47; AD-66, owner decisions of the R47 Phase 2A approval; migration TrainingEndingNotices): the
-- daily check reads and inserts the notices; insert-only for the Worker (no UPDATE, never DELETE or TRUNCATE): what was
-- notified, to whom and for which planned end date never changes.
GRANT SELECT, INSERT ON training_ending_notices TO ims_app;

-- HR weekly summary (R48; AD-62, owner decisions of the R48 Phase 2B approval; migration WeeklySummaryDeliveries): one
-- delivery per reporting week and HR user, created Attempting; only its outcome and completion time are written
-- afterwards, once. What was attempted, for whom and for which week never changes (never DELETE or TRUNCATE).
GRANT SELECT ON weekly_summary_deliveries TO ims_app;
GRANT INSERT (id, report_date, recipient_id, attempted_at, outcome) ON weekly_summary_deliveries TO ims_app;
GRANT UPDATE (outcome, completed_at) ON weekly_summary_deliveries TO ims_app;

-- Final evaluation (R27, stage S2.1; owner decision 2026-11-22): read access. Never DELETE or TRUNCATE.
GRANT SELECT ON evaluations, evaluation_scores, evaluation_corrections TO ims_app;
-- Stage S2.2, the shared draft (owner decisions 2026-11-22, AD-70): column-level only. A draft is created with its
-- identity and times (status 'Draft'; `version` takes its default 0) and then edits its comment, recommendation, change
-- counter and last-saved time, and its scores. Never the submission (status, submitter, time: S2.3), the frozen
-- snapshot (S2.3) or corrections (S2.4). A submitted row cannot be created: `ck_evaluations_submission` needs the
-- submitter and time, which are not granted. The database guards (migration EvaluationWriteGuards) refuse, for every
-- role, any change to a submitted evaluation or its scores and the clearing of a saved score; their parent lock
-- (`FOR SHARE`) relies on this UPDATE grant.
GRANT INSERT (id, application_id, assignment_id, status, created_at, updated_at) ON evaluations TO ims_app;
GRANT UPDATE (comment, hiring_recommendation, version, updated_at) ON evaluations TO ims_app;
GRANT INSERT (id, evaluation_id, criterion_id, score) ON evaluation_scores TO ims_app;
GRANT UPDATE (score) ON evaluation_scores TO ims_app;
-- Stage S2.3, submission (owner decisions 2026-11-23, AD-71): column-level only. The submission freezes the active
-- criteria into the scores while the evaluation is still a Draft (the guards allow the snapshot to be set once), then
-- records the status, the submitter and the time. Never corrections (S2.4), DELETE or TRUNCATE; the database guards keep
-- refusing, for every role, any change to a submitted evaluation, its scores or its frozen snapshot.
GRANT UPDATE (status, submitted_by_id, submitted_at) ON evaluations TO ims_app;
GRANT UPDATE (frozen_name_ar, frozen_name_en, frozen_sort_order) ON evaluation_scores TO ims_app;
-- Stage S2.4, corrections (owner decisions 2026-11-23, AD-72): the correction record, column-level, insert-only (never
-- UPDATE, DELETE or TRUNCATE). The database guards (migration EvaluationCorrections) accept a change to a submitted
-- evaluation or a frozen score only with such a record of the same transaction and actor, one per evaluation and
-- transaction, and refuse at commit a record without a net change of a score, the comment or the recommendation. The
-- column grants above (comment, hiring_recommendation, version, updated_at; score) are the ones a correction writes.
GRANT INSERT (id, evaluation_id, corrected_by_id, corrected_at, reason) ON evaluation_corrections TO ims_app;
-- R28 evaluation reminders (owner decisions AD-74, 2026-11-24; migration EvaluationReminders): read access, and column-level
-- writes only (never DELETE or TRUNCATE). A tracking record is created with its anchor and starting state; afterwards only the
-- interval in force, the elapsed due level, its due moment, the next due time, the last successful send and the update
-- time change (never the training, the assignment or the anchor; the database guard also keeps the due level, its due
-- moment and the last success monotonic).
-- An attempt is created Attempting with its level and recipients, and only its results and completion time are written
-- afterwards, once (the guard refuses any later change). The successful-send columns cannot be set on creation, nor can
-- the current level's due moment (a record starts at due level 0, where it is NULL; it is written with each new level).
GRANT SELECT ON evaluation_reminders, evaluation_reminder_attempts TO ims_app;
GRANT INSERT (id, application_id, assignment_id, anchor_at, interval_days, due_level, next_due_at, created_at, updated_at)
    ON evaluation_reminders TO ims_app;
GRANT UPDATE (interval_days, due_level, next_due_at, current_level_due_at, last_success_at, last_success_level, updated_at)
    ON evaluation_reminders TO ims_app;
GRANT INSERT (id, reminder_id, level, attempted_at, primary_recipient_id, primary_basis, outcome, hr_copy_recipient_id, hr_copy_outcome)
    ON evaluation_reminder_attempts TO ims_app;
GRANT UPDATE (outcome, hr_copy_outcome, completed_at) ON evaluation_reminder_attempts TO ims_app;

-- Certificates Phase 2B (AD-75 C1–C4; migration CertificatePreparation): the certificate record, prepared automatically.
-- Read access, and column-level writes only (never DELETE or TRUNCATE). A record is created Preparing for an eligible
-- training with its submitted final evaluation (the database guard checks both); afterwards only the latest eligibility,
-- the missing item identifiers and the update time change. The status is not updatable: the Worker cannot issue (or
-- otherwise change the state of) a certificate until a later phase grants it.
GRANT SELECT ON certificates TO ims_app;
GRANT INSERT (id, application_id, evaluation_id, status, eligible, missing_items, created_at, updated_at)
    ON certificates TO ims_app;
GRANT UPDATE (eligible, missing_items, updated_at) ON certificates TO ims_app;

-- Only the schema owner sets up audit protection on a table.
REVOKE EXECUTE ON FUNCTION ims_protect_table(regclass) FROM PUBLIC;
-- Certificates Phase 2F (AD-75 C10, C13–C15; migration CertificateIssuance; implemented, not activated): the issuance.
-- Column-level only, never DELETE or TRUNCATE, and still no UPDATE on a certificate's status or issuance columns:
--   the verification code, assigned once before the first PDF (the database guard refuses any later change);
--   the PDF attempts: created Pending with their reserved R2 key (the claim), then resolved once as Failed or
--   Unreferenced with a reason (Issued is accepted by the guard only for the certificate's issued PDF, which only the
--   issuance function writes).
-- Phase 2F.1 (security hardening): `ims_app` can NOT issue. EXECUTE on ims_issue_certificate belongs to the separate
-- issuance role `ims_issuer` only (scripts/ims-issuer-grants.sql), and the function also refuses every session whose
-- login role is not a member of `ims_issuer`. The REVOKE below makes that explicit and idempotent.
GRANT UPDATE (verification_code) ON certificates TO ims_app;
GRANT SELECT ON certificate_pdf_attempts TO ims_app;
GRANT INSERT (id, certificate_id, storage_key, status, created_at) ON certificate_pdf_attempts TO ims_app;
GRANT UPDATE (status, reason, pdf_sha256, pdf_size_bytes, resolved_at) ON certificate_pdf_attempts TO ims_app;
REVOKE ALL ON FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid)
    FROM ims_app;
-- Certificates Phase 2G (AD-75 C10–C12, C50, C63; migration CertificateVisibility; local only): the trainee's own
-- Private ⇄ Public switch. Still no UPDATE on `visibility` (or any column of an issued certificate): only through
-- ims_set_certificate_visibility (SECURITY DEFINER, EXECUTE revoked from PUBLIC by the migration), which changes nothing
-- unless the given trainee owns the Valid certificate. The Worker passes the signed-in trainee's own id only.
GRANT EXECUTE ON FUNCTION ims_set_certificate_visibility(uuid, uuid, text, timestamptz) TO ims_app;
-- Certificates Phase 2H (AD-75 C16–C19, C23, C24, C55; migration CertificateLifecycle; local only): revocation, the
-- correction request and reactivation without a correction, by the current responsible HR, only through these
-- SECURITY DEFINER functions (each re-checks the responsible HR inside its own transaction and locks against a
-- concurrent appointment or role change). The lifecycle events are readable, never written directly (no INSERT or
-- UPDATE). Completing a correction with a new PDF is ims_issuer's (ims-issuer-grants.sql), never ims_app's.
GRANT SELECT ON certificate_lifecycle_events TO ims_app;
GRANT EXECUTE ON FUNCTION ims_revoke_certificate(uuid, uuid, text, timestamptz) TO ims_app;
GRANT EXECUTE ON FUNCTION ims_request_certificate_correction(uuid, uuid, timestamptz) TO ims_app;
GRANT EXECUTE ON FUNCTION ims_reactivate_certificate(uuid, uuid, timestamptz) TO ims_app;
REVOKE ALL ON FUNCTION ims_reactivate_certificate_with_pdf(uuid, uuid, text, integer, timestamptz) FROM ims_app;
-- Certificates Phase 2H.1 (owner decision C80; migration CertificateCorrections; local only): certificate-only manual
-- corrections, written only through ims_save_certificate_correction (the current responsible HR, Invalid only). SELECT
-- for the correction's rendering (claim); no INSERT or UPDATE; the HR routes never return the saved values (C24).
GRANT SELECT ON certificate_corrections TO ims_app;
GRANT EXECUTE ON FUNCTION ims_save_certificate_correction(uuid, uuid, text, text, text, date, date, integer, text, timestamptz)
    TO ims_app;
-- C80 removal (owner approval after Phase 2H.1; migration CertificateCorrectionResets; local only): the current
-- responsible HR removes one value's active correction through this function only (append-only; never DELETE).
GRANT EXECUTE ON FUNCTION ims_reset_certificate_correction(uuid, uuid, text, timestamptz) TO ims_app;
-- Certificates Phase 2I (AD-75 C9, C20, C44–C49, C60–C62; migration CertificateNotifications; local only): certificate
-- e-mails. Enqueued only by database triggers inside the business transactions (never inserted by the Worker); the
-- dispatcher (disabled: copy approved, sending not authorized) reads them and records the delivery state only.
GRANT SELECT ON certificate_notifications TO ims_app;
GRANT UPDATE (status, attempts, next_attempt_at, last_attempt_at, sent_at, recipient_id, reason) ON certificate_notifications TO ims_app;
-- Certificates C8 (owner approval 2026-11-30; migration HrSignatures; local only): an HR user's own signature versions.
-- INSERT only (a replacement is a new version; the guard refuses any UPDATE, an upload for another user or by a non-HR
-- actor, and a hash that does not match the bytes); never UPDATE or DELETE. D1 least privilege: SELECT on the metadata
-- columns only (the HR user's status, the claim's snapshot), never on `image`; the HR user's own image only through
-- ims_hr_signature_own_image() (the session's Staff actor, HR role now). The REVOKE makes an earlier table-wide SELECT
-- go away on an existing database.
REVOKE SELECT ON hr_signatures FROM ims_app;
GRANT SELECT (id, employee_id, content_type, sha256, size_bytes, width, height, uploaded_at) ON hr_signatures TO ims_app;
GRANT EXECUTE ON FUNCTION ims_hr_signature_own_image() TO ims_app;
GRANT INSERT (id, employee_id, image, content_type, sha256, size_bytes, width, height, uploaded_at) ON hr_signatures TO ims_app;
-- Certificate LinkedIn preview images (owner decision 2026-12-12; migration CertificatePreviewImages; local only, NOT
-- applied to production): the issuer Worker (its `ims_app` connection) records each stored 1200 × 627 PNG once;
-- ims-api reads them for the public image endpoint. INSERT only (the guard accepts a row only for the current PDF of a
-- Valid certificate and refuses any UPDATE; ims_protect_table refuses DELETE and TRUNCATE); no UPDATE grant at all.
GRANT SELECT ON certificate_preview_images TO ims_app;
GRANT INSERT (id, certificate_id, pdf_sha256, storage_key, image_sha256, image_size_bytes, created_at) ON certificate_preview_images TO ims_app;
