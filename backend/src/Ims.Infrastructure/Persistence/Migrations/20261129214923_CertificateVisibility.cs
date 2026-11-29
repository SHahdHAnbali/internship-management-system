using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// Certificates Phase 2G (AD-75 C10–C12, C50, C63): Public visibility, switched by the certificate's trainee only.
    /// Local only: not applied on Neon. Private stays the issuance value (ims_issue_certificate). The certificate guard
    /// still freezes an issued record, except its visibility (and update time) inside <c>ims_set_certificate_visibility</c>,
    /// a SECURITY DEFINER function that checks the trainee owns the Valid certificate. Nothing else of an issued
    /// certificate (status, code, PDF, design, language, issuance data) can change. Grants:
    /// backend-workers/scripts/ims-app-grants.sql.
    /// </summary>
    public partial class CertificateVisibility : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_visibility",
                table: "certificates");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_visibility",
                table: "certificates",
                sql: "visibility IN ('Private', 'Public')");

            migrationBuilder.Sql(UpSql);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificates_visibility",
                table: "certificates");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificates_visibility",
                table: "certificates",
                sql: "visibility IN ('Private')");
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

            -- Phase 2G (AD-75 C10–C12, C50, C63): the trainee's own Private ⇄ Public switch, the only change of an issued
            -- certificate. SECURITY DEFINER like ims_issue_certificate (the Worker has no UPDATE on visibility), fixed
            -- search path, EXECUTE revoked from PUBLIC (granted to ims_app in ims-app-grants.sql; never to ims_issuer).
            -- The Worker passes the signed-in trainee's id from the session; the function changes nothing unless that
            -- trainee owns the certificate (training_applications.trainee_id) and it is Valid. The audit actor must be
            -- that trainee (audit correctness: the actor is set by the caller, so it is not an authorization check).
            -- Outcomes carry no content; an unknown, foreign or unissued certificate gives the same 'not_found'.
            CREATE FUNCTION ims_set_certificate_visibility(
                p_certificate_id uuid,
                p_trainee_id uuid,
                p_visibility text,
                p_changed_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
            BEGIN
                IF p_visibility IS NULL OR p_visibility NOT IN ('Private', 'Public') OR p_certificate_id IS NULL
                   OR p_trainee_id IS NULL OR p_changed_at IS NULL THEN
                    RAISE EXCEPTION 'A visibility change needs the certificate, its trainee, Private or Public and a time.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_visibility_values';
                END IF;
                IF coalesce(current_setting('ims.actor_type', true), '') <> 'Trainee'
                   OR coalesce(current_setting('ims.actor_id', true), '') <> p_trainee_id::text THEN
                    RAISE EXCEPTION 'Only the certificate''s trainee changes its visibility.'
                        USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'certificates_visibility_by_trainee';
                END IF;

                SELECT x.* INTO c FROM public.certificates x
                  JOIN public.training_applications a ON a.id = x.application_id
                 WHERE x.id = p_certificate_id AND a.trainee_id = p_trainee_id AND x.status = 'Valid'
                   FOR UPDATE OF x;
                IF NOT FOUND THEN
                    RETURN 'not_found';
                END IF;
                IF c.visibility = p_visibility THEN
                    RETURN 'unchanged';
                END IF;

                PERFORM pg_catalog.set_config('ims.certificate_visibility', c.id::text, true);
                UPDATE public.certificates SET visibility = p_visibility, updated_at = p_changed_at WHERE id = c.id;
                PERFORM pg_catalog.set_config('ims.certificate_visibility', '', true);
                RETURN 'changed';
            END;
            $$;

            REVOKE ALL ON FUNCTION ims_set_certificate_visibility(uuid, uuid, text, timestamptz) FROM PUBLIC;
            """;

        private const string DownSql = """
            DROP FUNCTION ims_set_certificate_visibility(uuid, uuid, text, timestamptz);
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
            """;
    }
}
