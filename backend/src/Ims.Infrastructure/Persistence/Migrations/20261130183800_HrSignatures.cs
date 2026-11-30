using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <inheritdoc />
    public partial class HrSignatures : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates");

            migrationBuilder.AddColumn<Guid>(
                name: "signatory_hr_id",
                table: "certificates",
                type: "uuid",
                nullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "signature_id",
                table: "certificates",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateTable(
                name: "hr_signatures",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    employee_id = table.Column<Guid>(type: "uuid", nullable: false),
                    image = table.Column<byte[]>(type: "bytea", nullable: false),
                    content_type = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    sha256 = table.Column<string>(type: "character varying(64)", maxLength: 64, nullable: false),
                    size_bytes = table.Column<int>(type: "integer", nullable: false),
                    width = table.Column<int>(type: "integer", nullable: false),
                    height = table.Column<int>(type: "integer", nullable: false),
                    uploaded_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_hr_signatures", x => x.id);
                    table.UniqueConstraint("AK_hr_signatures_id_employee_id", x => new { x.id, x.employee_id });
                    table.CheckConstraint("ck_hr_signatures_content_type", "content_type IN ('image/png', 'image/jpeg', 'image/webp')");
                    table.CheckConstraint("ck_hr_signatures_dimensions", "width BETWEEN 16 AND 4096 AND height BETWEEN 16 AND 4096");
                    table.CheckConstraint("ck_hr_signatures_sha256", "sha256 ~ '^[0-9a-f]{64}$'");
                    table.CheckConstraint("ck_hr_signatures_size", "size_bytes BETWEEN 1 AND 524288 AND octet_length(image) = size_bytes");
                    table.ForeignKey(
                        name: "fk_hr_signatures_employees_employee_id",
                        column: x => x.employee_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ix_certificates_signatory_hr_id",
                table: "certificates",
                column: "signatory_hr_id");

            migrationBuilder.CreateIndex(
                name: "ix_certificates_signature_id_signatory_hr_id",
                table: "certificates",
                columns: new[] { "signature_id", "signatory_hr_id" });

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates",
                sql: "(status = 'Preparing' AND language IS NULL AND visibility IS NULL AND template_settings IS NULL AND template_logo_sha256 IS NULL AND final_assignment_id IS NULL AND pdf_storage_key IS NULL AND pdf_sha256 IS NULL AND pdf_size_bytes IS NULL AND issued_at IS NULL AND signatory_hr_id IS NULL AND signature_id IS NULL) OR (status IN ('Valid', 'Invalid') AND eligible AND cardinality(missing_items) = 0 AND verification_code IS NOT NULL AND language IS NOT NULL AND visibility IS NOT NULL AND template_settings IS NOT NULL AND final_assignment_id IS NOT NULL AND pdf_storage_key IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL AND issued_at IS NOT NULL AND signatory_hr_id IS NOT NULL AND signature_id IS NOT NULL)");

            migrationBuilder.CreateIndex(
                name: "ix_hr_signatures_employee_id_uploaded_at",
                table: "hr_signatures",
                columns: new[] { "employee_id", "uploaded_at" });

            migrationBuilder.AddForeignKey(
                name: "fk_certificates_employees_signatory_hr_id",
                table: "certificates",
                column: "signatory_hr_id",
                principalTable: "employees",
                principalColumn: "id",
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.AddForeignKey(
                name: "fk_certificates_hr_signatures_signature_id_signatory_hr_id",
                table: "certificates",
                columns: new[] { "signature_id", "signatory_hr_id" },
                principalTable: "hr_signatures",
                principalColumns: new[] { "id", "employee_id" },
                onDelete: ReferentialAction.Restrict);

            migrationBuilder.Sql(UpSql);
            migrationBuilder.Sql("SELECT ims_protect_table('hr_signatures');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);

            migrationBuilder.DropForeignKey(
                name: "fk_certificates_employees_signatory_hr_id",
                table: "certificates");

            migrationBuilder.DropForeignKey(
                name: "fk_certificates_hr_signatures_signature_id_signatory_hr_id",
                table: "certificates");

            migrationBuilder.DropTable(
                name: "hr_signatures");

            migrationBuilder.DropIndex(
                name: "ix_certificates_signatory_hr_id",
                table: "certificates");

            migrationBuilder.DropIndex(
                name: "ix_certificates_signature_id_signatory_hr_id",
                table: "certificates");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "signatory_hr_id",
                table: "certificates");

            migrationBuilder.DropColumn(
                name: "signature_id",
                table: "certificates");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_issuance",
                table: "certificates",
                sql: "(status = 'Preparing' AND language IS NULL AND visibility IS NULL AND template_settings IS NULL AND template_logo_sha256 IS NULL AND final_assignment_id IS NULL AND pdf_storage_key IS NULL AND pdf_sha256 IS NULL AND pdf_size_bytes IS NULL AND issued_at IS NULL) OR (status IN ('Valid', 'Invalid') AND eligible AND cardinality(missing_items) = 0 AND verification_code IS NOT NULL AND language IS NOT NULL AND visibility IS NOT NULL AND template_settings IS NOT NULL AND final_assignment_id IS NOT NULL AND pdf_storage_key IS NOT NULL AND pdf_sha256 IS NOT NULL AND pdf_size_bytes IS NOT NULL AND issued_at IS NOT NULL)");
        }
        private const string UpSql = """

            -- C8: an HR signature version is created by that HR user for themselves (staff actor, HR role now), with the
            -- hash of its own bytes, and never changed afterwards (a replacement is a new version; no-delete triggers
            -- below). The per-HR lock serializes an upload with an issuance checking that HR's latest version.
            CREATE FUNCTION ims_hr_signatures_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                IF TG_OP = 'UPDATE' THEN
                    RAISE EXCEPTION 'A signature version cannot be changed.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'hr_signatures_immutable';
                END IF;
                IF coalesce(current_setting('ims.actor_type', true), '') <> 'Staff'
                   OR coalesce(current_setting('ims.actor_id', true), '') <> NEW.employee_id::text
                   OR NOT EXISTS (SELECT 1 FROM employees e WHERE e.id = NEW.employee_id AND e.role = 'HR') THEN
                    RAISE EXCEPTION 'An HR user uploads only their own signature.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'hr_signatures_own_only';
                END IF;
                -- D2: a new version is a PNG (the existing column check still admits JPEG and WebP for history).
                IF NEW.content_type IS DISTINCT FROM 'image/png' THEN
                    RAISE EXCEPTION 'A new signature version is a PNG image.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'hr_signatures_png_only';
                END IF;
                IF NEW.sha256 IS DISTINCT FROM encode(sha256(NEW.image), 'hex') THEN
                    RAISE EXCEPTION 'The signature hash does not match its image.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'hr_signatures_sha256_matches';
                END IF;
                PERFORM pg_advisory_xact_lock(hashtext('ims.hr_signature'), hashtext(NEW.employee_id::text));
                RETURN NEW;
            END;
            $$;
            CREATE TRIGGER hr_signatures_guard BEFORE INSERT OR UPDATE ON hr_signatures
                FOR EACH ROW EXECUTE FUNCTION ims_hr_signatures_guard();

            -- C8 least privilege (owner decision D1, 2026-11-30): no application role reads signature bytes from the
            -- table (column SELECT on the metadata only, scripts/*-grants.sql). The bytes are read only through these two
            -- functions, which choose the row themselves:
            -- 1. the signed-in HR user's own current image (the Staff actor of the session, holding the HR role now);
            CREATE FUNCTION ims_hr_signature_own_image() RETURNS TABLE (image bytea, content_type text)
            LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
            DECLARE
                actor uuid;
            BEGIN
                IF coalesce(current_setting('ims.actor_type', true), '') <> 'Staff' THEN
                    RAISE EXCEPTION 'Only an HR user reads their own signature.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'hr_signatures_own_only';
                END IF;
                actor := nullif(current_setting('ims.actor_id', true), '')::uuid;
                IF actor IS NULL OR NOT EXISTS (SELECT 1 FROM public.employees e WHERE e.id = actor AND e.role = 'HR') THEN
                    RAISE EXCEPTION 'Only an HR user reads their own signature.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'hr_signatures_own_only';
                END IF;
                RETURN QUERY SELECT s.image, s.content_type::text FROM public.hr_signatures s
                              WHERE s.employee_id = actor ORDER BY s.uploaded_at DESC, s.id DESC LIMIT 1;
            END;
            $$;
            REVOKE ALL ON FUNCTION ims_hr_signature_own_image() FROM PUBLIC;
            -- 2. the issuance role only, for one certificate: while it is Preparing with an active claim, the current
            --    responsible HR's latest version; while it is Invalid with a correction requested and an active claim, its
            --    own historical version. Anything else returns no row.
            CREATE FUNCTION ims_certificate_signature_image(p_certificate_id uuid, p_signature_id uuid)
                RETURNS TABLE (image bytea, content_type text, sha256 text)
            LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
            DECLARE
                c public.certificates%ROWTYPE;
                s public.hr_signatures%ROWTYPE;
            BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = 'ims_issuer')
                   OR NOT pg_catalog.pg_has_role(session_user, 'ims_issuer', 'MEMBER') THEN
                    RAISE EXCEPTION 'Signature images are read only by the issuance role.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'hr_signatures_issuer_only';
                END IF;
                SELECT * INTO c FROM public.certificates WHERE id = p_certificate_id;
                IF NOT FOUND THEN RETURN; END IF;
                SELECT * INTO s FROM public.hr_signatures WHERE id = p_signature_id;
                IF NOT FOUND THEN RETURN; END IF;
                IF NOT EXISTS (SELECT 1 FROM public.certificate_pdf_attempts a
                                WHERE a.certificate_id = c.id AND a.status = 'Pending') THEN
                    RETURN;
                END IF;
                IF c.status = 'Preparing' THEN
                    IF public.ims_certificate_responsible_hr(c.application_id) IS DISTINCT FROM s.employee_id
                       OR EXISTS (SELECT 1 FROM public.hr_signatures n
                                   WHERE n.employee_id = s.employee_id AND (n.uploaded_at, n.id) > (s.uploaded_at, s.id)) THEN
                        RETURN;
                    END IF;
                ELSIF c.status = 'Invalid' THEN
                    IF c.signature_id IS DISTINCT FROM s.id
                       OR (SELECT e.kind FROM public.certificate_lifecycle_events e WHERE e.certificate_id = c.id
                            ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) IS DISTINCT FROM 'CorrectionRequested' THEN
                        RETURN;
                    END IF;
                ELSE
                    RETURN;
                END IF;
                RETURN QUERY SELECT s.image, s.content_type::text, s.sha256::text;
            END;
            $$;
            REVOKE ALL ON FUNCTION ims_certificate_signature_image(uuid, uuid) FROM PUBLIC;

            -- C8: the issuance records the signatory and the exact signature version (see the checks inside).
            DROP FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz);
            CREATE FUNCTION ims_issue_certificate(
                p_certificate_id uuid,
                p_attempt_id uuid,
                p_language text,
                p_template_settings jsonb,
                p_template_logo_sha256 text,
                p_final_assignment_id uuid,
                p_pdf_sha256 text,
                p_pdf_size_bytes integer,
                p_issued_at timestamptz,
                p_signatory_hr_id uuid,
                p_signature_id uuid)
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
                   OR p_signatory_hr_id IS NULL OR p_signature_id IS NULL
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

                -- C8 (owner approval 2026-11-30): the signatory is the training's current responsible HR holding the HR role now
                -- (the one rule, ims_certificate_responsible_hr), and the signature is that HR's latest immutable version. The
                -- per-HR lock serializes this check with a new upload (taken by the hr_signatures guard too): a version uploaded
                -- after the rendering makes this PDF stale (refused, rendered again by the next run).
                PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ims.hr_signature'),
                                                         pg_catalog.hashtext(p_signatory_hr_id::text));
                IF public.ims_certificate_responsible_hr(c.application_id) IS DISTINCT FROM p_signatory_hr_id THEN
                    RETURN 'signatory_invalid';
                END IF;
                IF NOT EXISTS (SELECT 1 FROM public.hr_signatures s
                                WHERE s.id = p_signature_id AND s.employee_id = p_signatory_hr_id)
                   OR EXISTS (SELECT 1 FROM public.hr_signatures n
                               WHERE n.employee_id = p_signatory_hr_id
                                 AND (n.uploaded_at, n.id) > (SELECT s.uploaded_at, s.id FROM public.hr_signatures s
                                                               WHERE s.id = p_signature_id)) THEN
                    RETURN 'signature_invalid';
                END IF;

                PERFORM pg_catalog.set_config('ims.certificate_issuing', c.id::text, true);
                UPDATE public.certificates
                   SET status = 'Valid', language = p_language, visibility = 'Private',
                       template_settings = p_template_settings, template_logo_sha256 = p_template_logo_sha256,
                       final_assignment_id = p_final_assignment_id, pdf_storage_key = a.storage_key,
                       pdf_sha256 = p_pdf_sha256, pdf_size_bytes = p_pdf_size_bytes, issued_at = p_issued_at,
                       signatory_hr_id = p_signatory_hr_id, signature_id = p_signature_id, updated_at = p_issued_at
                 WHERE id = c.id;
                PERFORM pg_catalog.set_config('ims.certificate_issuing', '', true);
                UPDATE public.certificate_pdf_attempts
                   SET status = 'Issued', pdf_sha256 = p_pdf_sha256, pdf_size_bytes = p_pdf_size_bytes,
                       resolved_at = p_issued_at
                 WHERE id = a.id;
                RETURN 'issued';
            END;
            $$;
            REVOKE ALL ON FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid)
                FROM PUBLIC;
            """;

        private const string DownSql = """

            DROP FUNCTION ims_certificate_signature_image(uuid, uuid);
            DROP FUNCTION ims_hr_signature_own_image();
            DROP TRIGGER hr_signatures_guard ON hr_signatures;
            DROP FUNCTION ims_hr_signatures_guard();
            DROP FUNCTION ims_issue_certificate(uuid, uuid, text, jsonb, text, uuid, text, integer, timestamptz, uuid, uuid);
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
    }
}
