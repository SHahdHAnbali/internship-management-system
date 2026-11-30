using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// Certificates Phase 2H (AD-75 C16–C19, C23, C24, C32–C36, C41, C55; local only, not applied on Neon): Invalid,
    /// revocation by the current responsible HR with its reason, correction (a new PDF from the authoritative records,
    /// original design and language) and reactivation, each through its own function; the insert-only
    /// <c>certificate_lifecycle_events</c> (the Admin audit viewer describes them by kind only). The guard still freezes
    /// an issued certificate except the columns of the function that runs. Grants: backend-workers/scripts.
    /// </summary>
    public partial class CertificateLifecycle : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates");

            migrationBuilder.CreateTable(
                name: "certificate_lifecycle_events",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    certificate_id = table.Column<Guid>(type: "uuid", nullable: false),
                    kind = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    hr_id = table.Column<Guid>(type: "uuid", nullable: false),
                    reason = table.Column<string>(type: "character varying(2000)", maxLength: 2000, nullable: true),
                    pdf_storage_key = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: true),
                    occurred_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_certificate_lifecycle_events", x => x.id);
                    table.CheckConstraint("ck_certificate_lifecycle_events_kind", "kind IN ('Revoked', 'CorrectionRequested', 'Reactivated')");
                    table.CheckConstraint("ck_certificate_lifecycle_events_pdf", "(kind = 'Reactivated') = (pdf_storage_key IS NOT NULL)");
                    table.CheckConstraint("ck_certificate_lifecycle_events_reason", "(kind = 'Revoked') = (reason IS NOT NULL AND btrim(reason) <> '')");
                    table.ForeignKey(
                        name: "fk_certificate_lifecycle_events_certificates_certificate_id",
                        column: x => x.certificate_id,
                        principalTable: "certificates",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_certificate_lifecycle_events_employees_hr_id",
                        column: x => x.hr_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates",
                sql: "(status = 'Preparing' AND language IS NULL AND visibility IS NULL AND template_settings IS NULL AND template_logo_sha256 IS NULL AND final_assignment_id IS NULL AND pdf_storage_key IS NULL AND pdf_sha256 IS NULL AND pdf_size_bytes IS NULL AND issued_at IS NULL) OR (status IN ('Valid', 'Invalid') AND eligible AND cardinality(missing_items) = 0 AND verification_code IS NOT NULL AND language IS NOT NULL AND visibility IS NOT NULL AND template_settings IS NOT NULL AND final_assignment_id IS NOT NULL AND pdf_storage_key IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL AND issued_at IS NOT NULL)");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates",
                sql: "status IN ('Preparing', 'Valid', 'Invalid')");

            migrationBuilder.CreateIndex(
                name: "ix_certificate_lifecycle_events_certificate_id_occurred_at",
                table: "certificate_lifecycle_events",
                columns: new[] { "certificate_id", "occurred_at" });

            migrationBuilder.CreateIndex(
                name: "ix_certificate_lifecycle_events_hr_id",
                table: "certificate_lifecycle_events",
                column: "hr_id");

            migrationBuilder.Sql(UpSql);
            migrationBuilder.Sql("SELECT ims_protect_table('certificate_lifecycle_events');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);
            migrationBuilder.DropTable(
                name: "certificate_lifecycle_events");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates",
                sql: "(status = 'Preparing' AND language IS NULL AND visibility IS NULL AND template_settings IS NULL AND template_logo_sha256 IS NULL AND final_assignment_id IS NULL AND pdf_storage_key IS NULL AND pdf_sha256 IS NULL AND pdf_size_bytes IS NULL AND issued_at IS NULL) OR (status = 'Valid' AND eligible AND cardinality(missing_items) = 0 AND verification_code IS NOT NULL AND language IS NOT NULL AND visibility IS NOT NULL AND template_settings IS NOT NULL AND final_assignment_id IS NOT NULL AND pdf_storage_key IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL AND issued_at IS NOT NULL)");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates",
                sql: "status IN ('Preparing', 'Valid')");
        }

        private const string UpSql = """
            CREATE OR REPLACE FUNCTION ims_certificates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            DECLARE
                unchanged certificates%ROWTYPE;
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    -- Created Preparing, without a verification code or anything of the issuance (C4: issuance follows).
                    IF NEW.status <> 'Preparing' OR NEW.verification_code IS NOT NULL THEN
                        RAISE EXCEPTION 'A certificate is created Preparing, without a verification code.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_created_preparing';
                    END IF;
                    -- Created only for an eligible training (C1–C3), with that training's own submitted evaluation.
                    IF NOT NEW.eligible THEN
                        RAISE EXCEPTION 'A certificate is created only for an eligible training.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_created_eligible';
                    END IF;
                    IF NOT EXISTS (SELECT 1 FROM evaluations e
                                    WHERE e.id = NEW.evaluation_id AND e.application_id = NEW.application_id
                                      AND e.status = 'Submitted') THEN
                        RAISE EXCEPTION 'A certificate belongs to its training''s submitted final evaluation.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_submitted_evaluation';
                    END IF;
                    RETURN NEW;
                END IF;
                IF NEW.id IS DISTINCT FROM OLD.id OR NEW.application_id IS DISTINCT FROM OLD.application_id
                   OR NEW.evaluation_id IS DISTINCT FROM OLD.evaluation_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                    -- Permanent: the certificate keeps its training, evaluation and creation time (C10: same id).
                    RAISE EXCEPTION 'A certificate''s training, evaluation and creation time cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_identity_immutable';
                END IF;
                IF OLD.status IN ('Valid', 'Invalid') AND NEW IS DISTINCT FROM OLD THEN
                    -- An issued certificate (Valid or Invalid) changes only through its functions, each for its own
                    -- columns (a transaction setting the function sets for this record); everything else, the code,
                    -- design, language and issuance data included, stays exactly as it was (C13, C15, C19, C35).
                    unchanged := NEW;
                    IF current_setting('ims.certificate_visibility', true) IS NOT DISTINCT FROM NEW.id::text THEN
                        -- Phase 2G: the trainee's Private ⇄ Public switch of a Valid certificate.
                        unchanged.visibility := OLD.visibility;
                        unchanged.updated_at := OLD.updated_at;
                        IF OLD.status <> 'Valid' OR unchanged IS DISTINCT FROM OLD THEN
                            RAISE EXCEPTION 'An issued certificate cannot be changed.'
                                USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_valid_immutable';
                        END IF;
                    ELSIF current_setting('ims.certificate_lifecycle', true) IS NOT DISTINCT FROM NEW.id::text THEN
                        -- Phase 2H: revocation (Valid → Invalid) and reactivation (Invalid → Valid); only a reactivation
                        -- may make another stored PDF current (a correction); the earlier one stays stored (C36).
                        unchanged.status := OLD.status;
                        unchanged.updated_at := OLD.updated_at;
                        unchanged.pdf_storage_key := OLD.pdf_storage_key;
                        unchanged.pdf_sha256 := OLD.pdf_sha256;
                        unchanged.pdf_size_bytes := OLD.pdf_size_bytes;
                        IF unchanged IS DISTINCT FROM OLD
                           OR NOT ((OLD.status = 'Valid' AND NEW.status = 'Invalid')
                                   OR (OLD.status = 'Invalid' AND NEW.status = 'Valid'))
                           OR (NEW.status <> 'Valid'
                               AND (NEW.pdf_storage_key, NEW.pdf_sha256, NEW.pdf_size_bytes)
                                   IS DISTINCT FROM (OLD.pdf_storage_key, OLD.pdf_sha256, OLD.pdf_size_bytes)) THEN
                            RAISE EXCEPTION 'An issued certificate cannot be changed.'
                                USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_valid_immutable';
                        END IF;
                    ELSE
                        -- An issued certificate keeps its PDF, design, language and code; no return to Preparing.
                        RAISE EXCEPTION 'An issued certificate cannot be changed.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_valid_immutable';
                    END IF;
                END IF;
                IF OLD.verification_code IS NOT NULL AND NEW.verification_code IS DISTINCT FROM OLD.verification_code THEN
                    -- C13: the code is printed in the PDF's QR code and never changes.
                    RAISE EXCEPTION 'A certificate''s verification code cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_verification_code_immutable';
                END IF;
                IF OLD.status = 'Preparing' AND NEW.status NOT IN ('Preparing', 'Valid') THEN
                    -- A certificate is revoked only once issued.
                    RAISE EXCEPTION 'Only an issued certificate can be revoked.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_lifecycle_transition';
                END IF;
                IF NEW.status = 'Valid' AND OLD.status = 'Preparing'
                   AND current_setting('ims.certificate_issuing', true) IS DISTINCT FROM NEW.id::text THEN
                    -- Only ims_issue_certificate issues (also for the schema owner).
                    RAISE EXCEPTION 'A certificate is issued only by ims_issue_certificate.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_issued_by_function';
                END IF;
                RETURN NEW;
            END;
            $$;

            CREATE OR REPLACE FUNCTION ims_certificate_pdf_attempts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    IF NEW.status <> 'Pending' OR NEW.pdf_sha256 IS NOT NULL OR NEW.pdf_size_bytes IS NOT NULL THEN
                        RAISE EXCEPTION 'A PDF attempt is created Pending.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_created_pending';
                    END IF;
                    -- Phase 2H: also for an Invalid certificate whose current responsible HR requested its correction
                    -- (its latest lifecycle event), never for a Valid one.
                    IF NOT EXISTS (SELECT 1 FROM certificates c WHERE c.id = NEW.certificate_id AND c.status = 'Preparing'
                                      AND c.verification_code IS NOT NULL)
                       AND NOT EXISTS (SELECT 1 FROM certificates c WHERE c.id = NEW.certificate_id AND c.status = 'Invalid'
                                          AND (SELECT e.kind FROM certificate_lifecycle_events e
                                                WHERE e.certificate_id = c.id
                                                ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) = 'CorrectionRequested') THEN
                        RAISE EXCEPTION 'A PDF is rendered only for a Preparing certificate with its code, or an Invalid one to correct.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_certificate_preparing';
                    END IF;
                    RETURN NEW;
                END IF;
                IF NEW.id IS DISTINCT FROM OLD.id OR NEW.certificate_id IS DISTINCT FROM OLD.certificate_id
                   OR NEW.storage_key IS DISTINCT FROM OLD.storage_key OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                    RAISE EXCEPTION 'A PDF attempt''s certificate, key and creation time cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_identity_immutable';
                END IF;
                IF OLD.status <> 'Pending' AND NEW IS DISTINCT FROM OLD THEN
                    RAISE EXCEPTION 'A resolved PDF attempt cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_resolved_immutable';
                END IF;
                IF NEW.status = 'Issued' AND OLD.status = 'Pending' AND NOT EXISTS (
                       SELECT 1 FROM certificates c
                        WHERE c.id = NEW.certificate_id AND c.status = 'Valid' AND c.pdf_storage_key = NEW.storage_key
                          AND c.pdf_sha256 = NEW.pdf_sha256 AND c.pdf_size_bytes = NEW.pdf_size_bytes) THEN
                    RAISE EXCEPTION 'A PDF attempt is Issued only as its certificate''s issued PDF.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_issued_matches';
                END IF;
                RETURN NEW;
            END;
            $$;

            -- The current responsible HR of the certificate's training (AD-64, the one rule of
            -- features/training/responsibleHr.ts), only while that user holds the HR role; NULL otherwise (C55: then
            -- nobody, the Admin included, manages the certificate). Internal: not executable by any application role.
            CREATE FUNCTION ims_certificate_responsible_hr(p_application_id uuid) RETURNS uuid
            LANGUAGE sql STABLE
            SET search_path = pg_catalog, public, pg_temp
            AS $$
                SELECT e.id
                  FROM public.training_applications a
                  JOIN public.employees e ON e.id = coalesce(
                       (SELECT r.hr_id FROM public.responsible_hr_changes r
                         WHERE r.application_id = a.id ORDER BY r.sequence DESC LIMIT 1),
                       a.decided_by_id)
                 WHERE a.id = p_application_id AND a.status = 'Accepted' AND e.role = 'HR'
            $$;
            REVOKE ALL ON FUNCTION ims_certificate_responsible_hr(uuid) FROM PUBLIC;

            -- Locks the certificate, its training (against a concurrent responsible-HR appointment, which takes FOR NO
            -- KEY UPDATE on it) and the acting HR's account (against a concurrent role change), then checks that the
            -- acting HR is the training's current responsible HR. The Worker passes the signed-in HR's id from the
            -- session; the audit actor must be that HR (audit correctness only: the caller sets the actor).
            CREATE FUNCTION ims_certificate_lock_for_hr(p_certificate_id uuid, p_hr_id uuid)
            RETURNS public.certificates
            LANGUAGE plpgsql
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
            BEGIN
                IF coalesce(current_setting('ims.actor_type', true), '') <> 'Staff'
                   OR coalesce(current_setting('ims.actor_id', true), '') <> p_hr_id::text THEN
                    RAISE EXCEPTION 'Only the responsible HR manages a certificate, as themselves.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'certificates_management_actor';
                END IF;
                SELECT * INTO c FROM public.certificates WHERE id = p_certificate_id FOR UPDATE;
                IF NOT FOUND THEN
                    RETURN NULL;
                END IF;
                PERFORM 1 FROM public.training_applications WHERE id = c.application_id FOR SHARE;
                PERFORM 1 FROM public.employees WHERE id = p_hr_id FOR SHARE;
                IF ims_certificate_responsible_hr(c.application_id) IS DISTINCT FROM p_hr_id THEN
                    RETURN NULL;
                END IF;
                RETURN c;
            END;
            $$;
            REVOKE ALL ON FUNCTION ims_certificate_lock_for_hr(uuid, uuid) FROM PUBLIC;

            -- The HR who requested the pending correction (the latest event is a correction request), or NULL. A request
            -- counts only while its HR is the current responsible HR: after a reassignment the new HR decides again.
            CREATE FUNCTION ims_certificate_correction_requester(p_certificate_id uuid) RETURNS uuid
            LANGUAGE sql STABLE
            SET search_path = pg_catalog, public, pg_temp
            AS $$
                SELECT CASE WHEN e.kind = 'CorrectionRequested' THEN e.hr_id END
                  FROM public.certificate_lifecycle_events e
                 WHERE e.certificate_id = p_certificate_id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1
            $$;
            REVOKE ALL ON FUNCTION ims_certificate_correction_requester(uuid) FROM PUBLIC;

            -- C16: revocation by the current responsible HR, with the mandatory reason: Valid → Invalid, atomically with
            -- its event. Nothing else of the certificate changes; its PDFs stay stored; the trainee's visibility is kept.
            -- Outcomes carry no content: 'not_found' covers an unknown certificate and an HR who is not responsible.
            CREATE FUNCTION ims_revoke_certificate(p_certificate_id uuid, p_hr_id uuid, p_reason text, p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
            BEGIN
                IF p_certificate_id IS NULL OR p_hr_id IS NULL OR p_at IS NULL OR p_reason IS NULL
                   OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 2000 THEN
                    RAISE EXCEPTION 'A revocation needs the certificate, the HR, a reason (1–2000 characters) and a time.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_revocation_values';
                END IF;
                c := ims_certificate_lock_for_hr(p_certificate_id, p_hr_id);
                IF c.id IS NULL THEN
                    RETURN 'not_found';
                END IF;
                IF c.status = 'Invalid' THEN
                    RETURN 'already_invalid';
                END IF;
                IF c.status <> 'Valid' THEN
                    RETURN 'not_issued';
                END IF;
                PERFORM pg_catalog.set_config('ims.certificate_lifecycle', c.id::text, true);
                UPDATE public.certificates SET status = 'Invalid', updated_at = p_at WHERE id = c.id;
                PERFORM pg_catalog.set_config('ims.certificate_lifecycle', '', true);
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, reason, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'Revoked', p_hr_id, btrim(p_reason), p_at);
                RETURN 'revoked';
            END;
            $$;

            -- C18, C32–C35: the current responsible HR's request to correct an Invalid certificate. The correction is a
            -- new PDF rendered from the authoritative records as they are (never a value typed in, the R27 grade
            -- included), with the certificate's original design and language, by the issuance (ims_issuer).
            CREATE FUNCTION ims_request_certificate_correction(p_certificate_id uuid, p_hr_id uuid, p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
            BEGIN
                IF p_certificate_id IS NULL OR p_hr_id IS NULL OR p_at IS NULL THEN
                    RAISE EXCEPTION 'A correction request needs the certificate, the HR and a time.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_management_values';
                END IF;
                c := ims_certificate_lock_for_hr(p_certificate_id, p_hr_id);
                IF c.id IS NULL THEN
                    RETURN 'not_found';
                END IF;
                IF c.status <> 'Invalid' THEN
                    RETURN 'not_invalid';
                END IF;
                IF ims_certificate_correction_requester(c.id) = p_hr_id THEN
                    RETURN 'already_requested';
                END IF;
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'CorrectionRequested', p_hr_id, p_at);
                RETURN 'requested';
            END;
            $$;

            -- C19: reactivation without a correction: Invalid → Valid with its current PDF, same id and code. Refused
            -- while a correction is requested (that request is completed by the issuance with a new PDF).
            CREATE FUNCTION ims_reactivate_certificate(p_certificate_id uuid, p_hr_id uuid, p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
            BEGIN
                IF p_certificate_id IS NULL OR p_hr_id IS NULL OR p_at IS NULL THEN
                    RAISE EXCEPTION 'A reactivation needs the certificate, the HR and a time.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_management_values';
                END IF;
                c := ims_certificate_lock_for_hr(p_certificate_id, p_hr_id);
                IF c.id IS NULL THEN
                    RETURN 'not_found';
                END IF;
                IF c.status = 'Valid' THEN
                    RETURN 'already_valid';
                END IF;
                IF c.status <> 'Invalid' THEN
                    RETURN 'not_invalid';
                END IF;
                IF ims_certificate_correction_requester(c.id) = p_hr_id THEN
                    RETURN 'correction_pending';
                END IF;
                PERFORM pg_catalog.set_config('ims.certificate_lifecycle', c.id::text, true);
                UPDATE public.certificates SET status = 'Valid', updated_at = p_at WHERE id = c.id;
                PERFORM pg_catalog.set_config('ims.certificate_lifecycle', '', true);
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, pdf_storage_key, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'Reactivated', p_hr_id, c.pdf_storage_key, p_at);
                RETURN 'reactivated';
            END;
            $$;

            -- C19, C36: completing a correction: Invalid → Valid with the new PDF (rendered, stored and verified by the
            -- issuance), the earlier PDF kept stored. Like ims_issue_certificate: only for a session of ims_issuer, only
            -- with the System audit actor; and the HR who requested it must still be the current responsible HR (C41,
            -- C55); the training and its evaluation and final assignment must still be what was issued.
            CREATE FUNCTION ims_reactivate_certificate_with_pdf(
                p_certificate_id uuid,
                p_attempt_id uuid,
                p_pdf_sha256 text,
                p_pdf_size_bytes integer,
                p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
                a public.certificate_pdf_attempts%ROWTYPE;
                requested public.certificate_lifecycle_events%ROWTYPE;
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'ims_issuer')
                   OR NOT pg_catalog.pg_has_role(session_user, 'ims_issuer', 'MEMBER') THEN
                    RAISE EXCEPTION 'Certificates are corrected only through the issuance role.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'certificates_issuer_role';
                END IF;
                IF coalesce(current_setting('ims.actor_type', true), '') <> 'System' THEN
                    RAISE EXCEPTION 'Corrections are completed by the system only.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'certificates_issued_by_system';
                END IF;
                IF p_certificate_id IS NULL OR p_attempt_id IS NULL OR p_at IS NULL THEN
                    RAISE EXCEPTION 'Every value is required.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_management_values';
                END IF;
                SELECT * INTO c FROM public.certificates WHERE id = p_certificate_id FOR UPDATE;
                IF NOT FOUND THEN
                    RETURN 'not_found';
                END IF;
                SELECT * INTO a FROM public.certificate_pdf_attempts WHERE id = p_attempt_id FOR UPDATE;
                IF NOT FOUND OR a.certificate_id <> c.id THEN
                    RETURN 'attempt_invalid';
                END IF;
                IF c.status = 'Valid' THEN
                    RETURN CASE WHEN c.pdf_storage_key = a.storage_key THEN 'already_reactivated' ELSE 'not_invalid' END;
                END IF;
                IF c.status <> 'Invalid' OR a.status <> 'Pending' THEN
                    RETURN 'attempt_invalid';
                END IF;
                SELECT * INTO requested FROM public.certificate_lifecycle_events e
                 WHERE e.certificate_id = c.id ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1;
                IF requested.kind IS DISTINCT FROM 'CorrectionRequested' THEN
                    RETURN 'no_correction_requested';
                END IF;
                PERFORM 1 FROM public.training_applications WHERE id = c.application_id FOR SHARE;
                PERFORM 1 FROM public.employees WHERE id = requested.hr_id FOR SHARE;
                IF ims_certificate_responsible_hr(c.application_id) IS DISTINCT FROM requested.hr_id THEN
                    RETURN 'not_responsible';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM public.evaluations e
                                WHERE e.id = c.evaluation_id AND e.application_id = c.application_id AND e.status = 'Submitted')
                   OR NOT EXISTS (SELECT 1 FROM public.assignments s
                                   WHERE s.id = c.final_assignment_id AND s.status IN ('Completed', 'EndedEarly')
                                     AND NOT EXISTS (SELECT 1 FROM public.assignment_transfers x WHERE x.from_assignment_id = s.id)) THEN
                    RETURN 'not_ready';
                END IF;
                PERFORM pg_catalog.set_config('ims.certificate_lifecycle', c.id::text, true);
                UPDATE public.certificates
                   SET status = 'Valid', pdf_storage_key = a.storage_key, pdf_sha256 = p_pdf_sha256,
                       pdf_size_bytes = p_pdf_size_bytes, updated_at = p_at
                 WHERE id = c.id;
                PERFORM pg_catalog.set_config('ims.certificate_lifecycle', '', true);
                UPDATE public.certificate_pdf_attempts
                   SET status = 'Issued', pdf_sha256 = p_pdf_sha256, pdf_size_bytes = p_pdf_size_bytes, resolved_at = p_at
                 WHERE id = a.id;
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, pdf_storage_key, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'Reactivated', requested.hr_id, a.storage_key, p_at);
                RETURN 'reactivated';
            END;
            $$;

            CREATE FUNCTION ims_certificate_lifecycle_events_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                -- Insert-only history: an event never changes.
                RAISE EXCEPTION 'A certificate lifecycle event cannot be changed.'
                    USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_lifecycle_events_immutable';
            END;
            $$;
            CREATE TRIGGER certificate_lifecycle_events_guard BEFORE UPDATE ON certificate_lifecycle_events
                FOR EACH ROW EXECUTE FUNCTION ims_certificate_lifecycle_events_guard();

            REVOKE ALL ON FUNCTION ims_revoke_certificate(uuid, uuid, text, timestamptz) FROM PUBLIC;
            REVOKE ALL ON FUNCTION ims_request_certificate_correction(uuid, uuid, timestamptz) FROM PUBLIC;
            REVOKE ALL ON FUNCTION ims_reactivate_certificate(uuid, uuid, timestamptz) FROM PUBLIC;
            REVOKE ALL ON FUNCTION ims_reactivate_certificate_with_pdf(uuid, uuid, text, integer, timestamptz) FROM PUBLIC;
            """;

        private const string DownSql = """
            DROP FUNCTION ims_reactivate_certificate_with_pdf(uuid, uuid, text, integer, timestamptz);
            DROP FUNCTION ims_reactivate_certificate(uuid, uuid, timestamptz);
            DROP FUNCTION ims_request_certificate_correction(uuid, uuid, timestamptz);
            DROP FUNCTION ims_revoke_certificate(uuid, uuid, text, timestamptz);
            DROP FUNCTION ims_certificate_correction_requester(uuid);
            DROP FUNCTION ims_certificate_lock_for_hr(uuid, uuid);
            DROP FUNCTION ims_certificate_responsible_hr(uuid);
            DROP TRIGGER certificate_lifecycle_events_guard ON certificate_lifecycle_events;
            DROP FUNCTION ims_certificate_lifecycle_events_guard();
            CREATE OR REPLACE FUNCTION ims_certificates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            DECLARE
                unchanged certificates%ROWTYPE;
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    -- Created Preparing, without a verification code or anything of the issuance (C4: issuance follows).
                    IF NEW.status <> 'Preparing' OR NEW.verification_code IS NOT NULL THEN
                        RAISE EXCEPTION 'A certificate is created Preparing, without a verification code.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_created_preparing';
                    END IF;
                    -- Created only for an eligible training (C1–C3), with that training's own submitted evaluation.
                    IF NOT NEW.eligible THEN
                        RAISE EXCEPTION 'A certificate is created only for an eligible training.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_created_eligible';
                    END IF;
                    IF NOT EXISTS (SELECT 1 FROM evaluations e
                                    WHERE e.id = NEW.evaluation_id AND e.application_id = NEW.application_id
                                      AND e.status = 'Submitted') THEN
                        RAISE EXCEPTION 'A certificate belongs to its training''s submitted final evaluation.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_submitted_evaluation';
                    END IF;
                    RETURN NEW;
                END IF;
                IF NEW.id IS DISTINCT FROM OLD.id OR NEW.application_id IS DISTINCT FROM OLD.application_id
                   OR NEW.evaluation_id IS DISTINCT FROM OLD.evaluation_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                    -- Permanent: the certificate keeps its training, evaluation and creation time (C10: same id).
                    RAISE EXCEPTION 'A certificate''s training, evaluation and creation time cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_identity_immutable';
                END IF;
                IF OLD.status = 'Valid' AND NEW IS DISTINCT FROM OLD THEN
                    -- Phase 2G: the one change an issued certificate accepts is its visibility (and the update time),
                    -- and only inside ims_set_certificate_visibility (a transaction setting that function sets for this
                    -- record): every other column, the status included, must stay exactly as it was.
                    unchanged := NEW;
                    unchanged.visibility := OLD.visibility;
                    unchanged.updated_at := OLD.updated_at;
                    IF current_setting('ims.certificate_visibility', true) IS DISTINCT FROM NEW.id::text
                       OR unchanged IS DISTINCT FROM OLD THEN
                        -- An issued certificate keeps its PDF, design, language and code; no return to Preparing (C14,
                        -- C15, C27). Revocation, correction and reactivation (C16–C19) are later phases.
                        RAISE EXCEPTION 'An issued certificate cannot be changed.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_valid_immutable';
                    END IF;
                END IF;
                IF OLD.verification_code IS NOT NULL AND NEW.verification_code IS DISTINCT FROM OLD.verification_code THEN
                    -- C13: the code is printed in the PDF's QR code and never changes.
                    RAISE EXCEPTION 'A certificate''s verification code cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_verification_code_immutable';
                END IF;
                IF NEW.status = 'Valid' AND OLD.status <> 'Valid'
                   AND current_setting('ims.certificate_issuing', true) IS DISTINCT FROM NEW.id::text THEN
                    -- Only ims_issue_certificate issues (also for the schema owner).
                    RAISE EXCEPTION 'A certificate is issued only by ims_issue_certificate.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_issued_by_function';
                END IF;
                RETURN NEW;
            END;
            $$;
            CREATE OR REPLACE FUNCTION ims_certificate_pdf_attempts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    IF NEW.status <> 'Pending' OR NEW.pdf_sha256 IS NOT NULL OR NEW.pdf_size_bytes IS NOT NULL THEN
                        RAISE EXCEPTION 'A PDF attempt is created Pending.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_created_pending';
                    END IF;
                    IF NOT EXISTS (SELECT 1 FROM certificates c WHERE c.id = NEW.certificate_id AND c.status = 'Preparing'
                                      AND c.verification_code IS NOT NULL) THEN
                        RAISE EXCEPTION 'A PDF is rendered only for a Preparing certificate with its verification code.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_certificate_preparing';
                    END IF;
                    RETURN NEW;
                END IF;
                IF NEW.id IS DISTINCT FROM OLD.id OR NEW.certificate_id IS DISTINCT FROM OLD.certificate_id
                   OR NEW.storage_key IS DISTINCT FROM OLD.storage_key OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                    RAISE EXCEPTION 'A PDF attempt''s certificate, key and creation time cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_identity_immutable';
                END IF;
                IF OLD.status <> 'Pending' AND NEW IS DISTINCT FROM OLD THEN
                    RAISE EXCEPTION 'A resolved PDF attempt cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_resolved_immutable';
                END IF;
                IF NEW.status = 'Issued' AND OLD.status = 'Pending' AND NOT EXISTS (
                       SELECT 1 FROM certificates c
                        WHERE c.id = NEW.certificate_id AND c.status = 'Valid' AND c.pdf_storage_key = NEW.storage_key
                          AND c.pdf_sha256 = NEW.pdf_sha256 AND c.pdf_size_bytes = NEW.pdf_size_bytes) THEN
                    RAISE EXCEPTION 'A PDF attempt is Issued only as its certificate''s issued PDF.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_pdf_attempts_issued_matches';
                END IF;
                RETURN NEW;
            END;
            $$;
            """;
    }
}
