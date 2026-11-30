-- Least-privilege grants for `ims_issuer`, the database role of the certificate issuance only (Certificates Phase 2F.1,
-- owner authorization C79; see docs/least-privilege.md and docs/certificate-lifecycle.md). NOT applied to production:
-- the issuance is not activated, and the role does not exist there. Local tests create it in a disposable container.
--
-- Run as the owner of the schema AFTER the role exists, created with (activation step, separate owner authorization):
--   CREATE ROLE ims_issuer LOGIN PASSWORD '<generated>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
-- It must never be granted to, or be a member of, `ims_app` (or the other way round), and its credential must only be
-- given to the issuance entry point, never to the general API Worker. This file holds no password and is safe to run
-- more than once.
--
-- Why a separate role: `ims_app` is the general Worker role, reachable from every API code path. With EXECUTE on
-- ims_issue_certificate it could, on its own, assign a verification code, create a Pending attempt and declare any
-- PDF hash and size: issuance would then depend on application code only. `ims_issuer` is the only role that can call
-- the function; it cannot create a certificate, an attempt or a verification code, so issuing still needs a claim made
-- through `ims_app` and the Worker's R2 verification. The database cannot see R2 either way: what the function records
-- is what the issuance verified (see docs/certificate-lifecycle.md).
--
-- Exactly what the issuance transaction uses (features/certificates/issuance/issue.ts, `issue`): reading the record
-- and its sources (eligibility, snapshot, template), refreshing the record's eligibility (refreshCertificate), resolving
-- its own attempt when it refuses, and the function. Never DELETE, TRUNCATE, INSERT into a business table, TRIGGER,
-- REFERENCES, CREATE or TEMP.

DO $$
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO ims_issuer', current_database());
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM ims_issuer', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO ims_issuer;
REVOKE CREATE ON SCHEMA public FROM ims_issuer;

-- The record, its attempts and the sources of eligibility and of the certificate snapshot.
GRANT SELECT ON
    certificates, certificate_pdf_attempts, certificate_templates, training_applications, trainees, fields, assignments,
    assignment_transfers, employees, evaluations, evaluation_scores,
    -- C8: the current responsible HR (AD-64).
    responsible_hr_changes
TO ims_issuer;
-- C8 (D1 least privilege): the signature metadata only; the bytes of the one version a certificate needs only through
-- ims_certificate_signature_image (an active claim of that certificate; never another HR's arbitrary version).
REVOKE SELECT ON hr_signatures FROM ims_issuer;
GRANT SELECT (id, employee_id, content_type, sha256, size_bytes, width, height, uploaded_at) ON hr_signatures TO ims_issuer;
GRANT EXECUTE ON FUNCTION ims_certificate_signature_image(uuid, uuid) TO ims_issuer;
-- refreshCertificate (the same columns as ims_app; also what `SELECT … FOR UPDATE` needs); never the status, the code or
-- an issuance column (only the function writes those).
GRANT UPDATE (eligible, missing_items, updated_at) ON certificates TO ims_issuer;
-- Resolving its own attempt when the issuance refuses (Unreferenced with a reason; Issued only through the function).
GRANT UPDATE (status, reason, pdf_sha256, pdf_size_bytes, resolved_at) ON certificate_pdf_attempts TO ims_issuer;
-- The audit trigger runs as the invoker, so the role writes its own audit rows (append-only trigger as for ims_app).
GRANT INSERT ON audit_logs TO ims_issuer;
-- The only way to Valid.
GRANT EXECUTE ON FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid)
    TO ims_issuer;
-- Certificates Phase 2H: completing a correction (a new PDF for an Invalid certificate whose current responsible HR
-- requested it) through ims_reactivate_certificate_with_pdf only; never revocation or the HR functions.
GRANT SELECT ON certificate_lifecycle_events TO ims_issuer;
GRANT EXECUTE ON FUNCTION ims_reactivate_certificate_with_pdf(uuid, uuid, text, integer, timestamptz) TO ims_issuer;
-- Phase 2H.1 (C80): the saved corrections are read to render and re-check the corrected PDF; never written.
GRANT SELECT ON certificate_corrections TO ims_issuer;
