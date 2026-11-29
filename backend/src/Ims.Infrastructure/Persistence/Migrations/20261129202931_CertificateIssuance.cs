using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// Certificates Phase 2F (AD-75 C10, C13–C15, C23, C27): the schema of the issuance, Preparing → Valid. Local only:
    /// nothing in the deployed application calls the issuance (see docs/certificate-lifecycle.md).
    /// <list type="bullet">
    /// <item><c>certificates</c>: the verification code (assigned once, before the first PDF, then never changed), and
    /// the issuance columns, all set together at issuance and only then: frozen language, Private visibility, the
    /// template design used, the final assignment, the stored PDF's key, SHA-256 and size, the issuance time.</item>
    /// <item><c>certificate_pdf_attempts</c>: one row per PDF rendering, recorded with its R2 key before the upload, so
    /// every stored object is known to the database (orphans are found, never deleted); at most one Pending per
    /// certificate (the claim that keeps concurrent runs apart).</item>
    /// <item><c>ims_issue_certificate</c>: the only way to Valid. SECURITY DEFINER with a fixed search path; EXECUTE
    /// revoked from PUBLIC and granted only to the issuance role <c>ims_issuer</c> (scripts/ims-issuer-grants.sql; Phase
    /// 2F.1: never to the general Worker role <c>ims_app</c>), and refused unless the session's login role is a member of
    /// <c>ims_issuer</c> (also if EXECUTE is granted to another role by mistake, and while the role does not exist). The
    /// System audit actor is required for audit correctness only (any caller can set it: it is no authorization). It
    /// locks the record, refuses unless it is still Preparing, eligible, complete, with a verification code, the
    /// training's own submitted evaluation and its current final assignment (the latest one, ended, nothing transferred
    /// out of it), and the attempt is the record's own Pending attempt; it never trusts a caller's key (the key is the
    /// attempt's). A record already Valid makes it a no-op.</item>
    /// <item>Guards: a record is created Preparing without a code; a Valid record never changes (no return to Preparing,
    /// no other PDF); status Valid only inside the function; an attempt is created Pending for a Preparing record with a
    /// code, resolved once, and Issued only for its certificate's issued PDF.</item>
    /// </list>
    /// The database cannot see R2: the Worker verifies the stored object (size, SHA-256, metadata) before it calls the
    /// function, and the function records what the Worker verified. Refusals use SQLSTATE 23001 (restrict_violation) or
    /// 42501 (insufficient_privilege) with a stable constraint name. Grants: backend-workers/scripts/ims-app-grants.sql.
    /// </summary>
    public partial class CertificateIssuance : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates");

            migrationBuilder.AddColumn<Guid>(
                name: "final_assignment_id",
                table: "certificates",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "issued_at",
                table: "certificates",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "language",
                table: "certificates",
                type: "character varying(2)",
                maxLength: 2,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "pdf_sha256",
                table: "certificates",
                type: "character varying(64)",
                maxLength: 64,
                nullable: true);

            migrationBuilder.AddColumn<int>(
                name: "pdf_size_bytes",
                table: "certificates",
                type: "integer",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "pdf_storage_key",
                table: "certificates",
                type: "character varying(128)",
                maxLength: 128,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "template_logo_sha256",
                table: "certificates",
                type: "character varying(64)",
                maxLength: 64,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "template_settings",
                table: "certificates",
                type: "jsonb",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "verification_code",
                table: "certificates",
                type: "character varying(26)",
                maxLength: 26,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "visibility",
                table: "certificates",
                type: "character varying(32)",
                maxLength: 32,
                nullable: true);

            migrationBuilder.CreateTable(
                name: "certificate_pdf_attempts",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    certificate_id = table.Column<Guid>(type: "uuid", nullable: false),
                    storage_key = table.Column<string>(type: "character varying(128)", maxLength: 128, nullable: false),
                    status = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    reason = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    pdf_sha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: true),
                    pdf_size_bytes = table.Column<int>(type: "integer", nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    resolved_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_certificate_pdf_attempts", x => x.id);
                    table.CheckConstraint("ck_certificate_pdf_attempts_pdf_sha256", "pdf_sha256 ~ '^[0-9a-f]{64}$'");
                    table.CheckConstraint("ck_certificate_pdf_attempts_pdf_size_bytes", "pdf_size_bytes BETWEEN 1024 AND 20971520");
                    table.CheckConstraint("ck_certificate_pdf_attempts_reason", "reason IN ('snapshot.invalid', 'assets.font_unavailable', 'assets.image_unavailable', 'browser.unavailable', 'browser.rate_limited', 'browser.quota_exhausted', 'render.failed', 'pdf.invalid', 'source.blocked', 'storage.failed', 'storage.key_exists', 'storage.integrity_failed', 'storage.missing', 'source.stale', 'source.not_ready', 'certificate.already_issued', 'issuance.refused', 'issuance.failed', 'lease.expired')");
                    table.CheckConstraint("ck_certificate_pdf_attempts_resolution", "(status = 'Pending' AND reason IS NULL AND resolved_at IS NULL) OR (status = 'Issued' AND reason IS NULL AND resolved_at IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL) OR (status IN ('Failed', 'Unreferenced') AND reason IS NOT NULL AND resolved_at IS NOT NULL)");
                    table.CheckConstraint("ck_certificate_pdf_attempts_status", "status IN ('Pending', 'Issued', 'Failed', 'Unreferenced')");
                    table.CheckConstraint("ck_certificate_pdf_attempts_storage_key", "storage_key ~ ('^certificates/' || certificate_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$')");
                    table.ForeignKey(
                        name: "fk_certificate_pdf_attempts_certificates_certificate_id",
                        column: x => x.certificate_id,
                        principalTable: "certificates",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ix_certificates_final_assignment_id",
                table: "certificates",
                column: "final_assignment_id");

            migrationBuilder.CreateIndex(
                name: "ux_certificates_pdf_storage_key",
                table: "certificates",
                column: "pdf_storage_key",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ux_certificates_verification_code",
                table: "certificates",
                column: "verification_code",
                unique: true);

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates",
                sql: "(status = 'Preparing' AND language IS NULL AND visibility IS NULL AND template_settings IS NULL AND template_logo_sha256 IS NULL AND final_assignment_id IS NULL AND pdf_storage_key IS NULL AND pdf_sha256 IS NULL AND pdf_size_bytes IS NULL AND issued_at IS NULL) OR (status = 'Valid' AND eligible AND cardinality(missing_items) = 0 AND verification_code IS NOT NULL AND language IS NOT NULL AND visibility IS NOT NULL AND template_settings IS NOT NULL AND final_assignment_id IS NOT NULL AND pdf_storage_key IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL AND issued_at IS NOT NULL)");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_language",
                table: "certificates",
                sql: "language IN ('ar', 'en')");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_pdf_sha256",
                table: "certificates",
                sql: "pdf_sha256 ~ '^[0-9a-f]{64}$'");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_pdf_size_bytes",
                table: "certificates",
                sql: "pdf_size_bytes BETWEEN 1024 AND 20971520");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_pdf_storage_key",
                table: "certificates",
                sql: "pdf_storage_key ~ ('^certificates/' || id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$')");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates",
                sql: "status IN ('Preparing', 'Valid')");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_template_logo_sha256",
                table: "certificates",
                sql: "template_logo_sha256 ~ '^[0-9a-f]{64}$'");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_template_settings",
                table: "certificates",
                sql: "jsonb_typeof(template_settings) = 'object'");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_verification_code",
                table: "certificates",
                sql: "verification_code ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_visibility",
                table: "certificates",
                sql: "visibility IN ('Private')");

            migrationBuilder.CreateIndex(
                name: "ix_certificate_pdf_attempts_certificate_id_created_at",
                table: "certificate_pdf_attempts",
                columns: new[] { "certificate_id", "created_at" });

            migrationBuilder.CreateIndex(
                name: "ux_certificate_pdf_attempts_certificate_id",
                table: "certificate_pdf_attempts",
                column: "certificate_id",
                unique: true,
                filter: "status = 'Pending'");

            migrationBuilder.CreateIndex(
                name: "ux_certificate_pdf_attempts_storage_key",
                table: "certificate_pdf_attempts",
                column: "storage_key",
                unique: true);

            migrationBuilder.AddForeignKey(
                name: "fk_certificates_assignments_final_assignment_id",
                table: "certificates",
                column: "final_assignment_id",
                principalTable: "assignments",
                principalColumn: "id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.Sql(UpSql);
            migrationBuilder.Sql("SELECT ims_protect_table('certificate_pdf_attempts');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);
            migrationBuilder.DropForeignKey(
                name: "fk_certificates_assignments_final_assignment_id",
                table: "certificates");

            migrationBuilder.DropTable(
                name: "certificate_pdf_attempts");

            migrationBuilder.DropIndex(
                name: "ix_certificates_final_assignment_id",
                table: "certificates");

            migrationBuilder.DropIndex(
                name: "ux_certificates_pdf_storage_key",
                table: "certificates");

            migrationBuilder.DropIndex(
                name: "ux_certificates_verification_code",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_language",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_pdf_sha256",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_pdf_size_bytes",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_pdf_storage_key",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_template_logo_sha256",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_template_settings",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_verification_code",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_visibility",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "final_assignment_id",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "issued_at",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "language",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "pdf_sha256",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "pdf_size_bytes",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "pdf_storage_key",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "template_logo_sha256",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "template_settings",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "verification_code",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "visibility",
                table: "certificates");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_status",
                table: "certificates",
                sql: "status IN ('Preparing')");
        }
        private const string UpSql = """
            CREATE OR REPLACE FUNCTION ims_certificates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
                    -- An issued certificate keeps its PDF, design, language and code; no return to Preparing (C14, C15,
                    -- C27). Revocation, correction and reactivation (C16–C19) are later phases with their own functions.
                    RAISE EXCEPTION 'An issued certificate cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_valid_immutable';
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

            CREATE FUNCTION ims_certificate_pdf_attempts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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

            CREATE TRIGGER certificate_pdf_attempts_guard BEFORE INSERT OR UPDATE ON certificate_pdf_attempts
                FOR EACH ROW EXECUTE FUNCTION ims_certificate_pdf_attempts_guard();

            -- The only way to Valid. SECURITY DEFINER: it runs as its owner (the schema owner), so the Worker needs only
            -- EXECUTE (no UPDATE on the status or the issuance columns). Hardened: a fixed search path with pg_temp last
            -- and every object schema-qualified; EXECUTE revoked from PUBLIC (granted in ims-app-grants.sql); only for the
            -- System audit actor (C23: the automatic issuance is the system's); no dynamic SQL. Expected refusals are
            -- returned as an outcome code (no certificate content), invariant breaches raise.
            CREATE FUNCTION ims_issue_certificate(
                p_certificate_id uuid,
                p_attempt_id uuid,
                p_language text,
                p_template_settings jsonb,
                p_template_logo_sha256 text,
                p_final_assignment_id uuid,
                p_pdf_sha256 text,
                p_pdf_size_bytes integer,
                p_issued_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
                a public.certificate_pdf_attempts%ROWTYPE;
            BEGIN
                -- Authorization: the login role of this session must be the issuance role (EXECUTE is granted to it
                -- only; this also refuses a mistaken grant to any other role, and everyone while the role is missing).
                -- session_user, not current_user: inside SECURITY DEFINER current_user is the function's owner.
                IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'ims_issuer')
                   OR NOT pg_catalog.pg_has_role(session_user, 'ims_issuer', 'MEMBER') THEN
                    RAISE EXCEPTION 'Certificates are issued only through the issuance role.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'certificates_issuer_role';
                END IF;
                -- Audit correctness only (C23: the automatic issuance is the system's); not an authorization check.
                IF coalesce(current_setting('ims.actor_type', true), '') <> 'System' THEN
                    RAISE EXCEPTION 'Certificates are issued by the system only.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'certificates_issued_by_system';
                END IF;
                IF p_certificate_id IS NULL OR p_attempt_id IS NULL OR p_issued_at IS NULL OR p_final_assignment_id IS NULL
                   OR p_template_settings IS NULL OR p_template_settings ->> 'language' IS DISTINCT FROM p_language THEN
                    RAISE EXCEPTION 'Every issuance value is required.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_issuance_values';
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
                    -- Idempotent: issuing the same PDF again changes nothing; another PDF never replaces it.
                    RETURN CASE WHEN c.pdf_storage_key = a.storage_key THEN 'already_issued' ELSE 'issued_with_other_pdf' END;
                END IF;
                IF a.status <> 'Pending'
                   OR (a.pdf_sha256 IS NOT NULL AND a.pdf_sha256 IS DISTINCT FROM p_pdf_sha256)
                   OR (a.pdf_size_bytes IS NOT NULL AND a.pdf_size_bytes IS DISTINCT FROM p_pdf_size_bytes) THEN
                    RETURN 'attempt_invalid';
                END IF;
                IF NOT c.eligible OR cardinality(c.missing_items) > 0 OR c.verification_code IS NULL THEN
                    RETURN 'not_ready';
                END IF;
                -- The authoritative records, independently of the stored eligibility: an accepted training, its own
                -- submitted evaluation, and the given final assignment ended Completed or EndedEarly with nothing
                -- transferred out of it (C1, C2, AD-65). The full rules (grade, data) are re-checked by the Worker in this
                -- same transaction just before the call.
                IF NOT EXISTS (SELECT 1 FROM public.training_applications t
                                WHERE t.id = c.application_id AND t.status = 'Accepted')
                   OR NOT EXISTS (SELECT 1 FROM public.evaluations e
                                   WHERE e.id = c.evaluation_id AND e.application_id = c.application_id
                                     AND e.status = 'Submitted')
                   OR NOT EXISTS (SELECT 1 FROM public.assignments s
                                   WHERE s.id = p_final_assignment_id AND s.application_id = c.application_id
                                     AND s.status IN ('Completed', 'EndedEarly')
                                     AND NOT EXISTS (SELECT 1 FROM public.assignment_transfers x
                                                      WHERE x.from_assignment_id = s.id)
                                     -- the current final assignment (AD-65): no later one without a transfer out
                                     AND NOT EXISTS (SELECT 1 FROM public.assignments l
                                                      WHERE l.application_id = s.application_id AND l.id <> s.id
                                                        AND (l.created_at, l.id) > (s.created_at, s.id)
                                                        AND NOT EXISTS (SELECT 1 FROM public.assignment_transfers y
                                                                         WHERE y.from_assignment_id = l.id))) THEN
                    RETURN 'not_ready';
                END IF;

                PERFORM pg_catalog.set_config('ims.certificate_issuing', c.id::text, true);
                UPDATE public.certificates
                   SET status = 'Valid', language = p_language, visibility = 'Private',
                       template_settings = p_template_settings, template_logo_sha256 = p_template_logo_sha256,
                       final_assignment_id = p_final_assignment_id, pdf_storage_key = a.storage_key,
                       pdf_sha256 = p_pdf_sha256, pdf_size_bytes = p_pdf_size_bytes, issued_at = p_issued_at,
                       updated_at = p_issued_at
                 WHERE id = c.id;
                PERFORM pg_catalog.set_config('ims.certificate_issuing', '', true);
                UPDATE public.certificate_pdf_attempts
                   SET status = 'Issued', pdf_sha256 = p_pdf_sha256, pdf_size_bytes = p_pdf_size_bytes,
                       resolved_at = p_issued_at
                 WHERE id = a.id;
                RETURN 'issued';
            END;
            $$;

            REVOKE ALL ON FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz)
                FROM PUBLIC;
            """;

        private const string DownSql = """
            DROP FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz);
            DROP TRIGGER certificate_pdf_attempts_guard ON certificate_pdf_attempts;
            DROP FUNCTION ims_certificate_pdf_attempts_guard();
            CREATE OR REPLACE FUNCTION ims_certificates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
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
                ELSIF NEW.id IS DISTINCT FROM OLD.id OR NEW.application_id IS DISTINCT FROM OLD.application_id
                      OR NEW.evaluation_id IS DISTINCT FROM OLD.evaluation_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                    RAISE EXCEPTION 'A certificate''s training, evaluation and creation time cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_identity_immutable';
                END IF;
                RETURN NEW;
            END;
            $$;
            """;
    }
}
