using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql.EntityFrameworkCore.PostgreSQL.Metadata;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// C80 removal (owner approval after Certificates Phase 2H.1; local only, not applied on Neon): the current responsible
    /// HR removes the active correction of one value, append-only (a reset row; no DELETE), so the official value is
    /// printed again. A value's state is its latest operation by the new identity <c>sequence</c>.
    /// </summary>
    public partial class CertificateCorrectionResets : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_certificate_corrections_any",
                table: "certificate_corrections");

            migrationBuilder.AddColumn<string[]>(
                name: "reset_fields",
                table: "certificate_corrections",
                type: "text[]",
                nullable: true);

            migrationBuilder.AddColumn<long>(
                name: "sequence",
                table: "certificate_corrections",
                type: "bigint",
                nullable: false,
                defaultValue: 0L)
                .Annotation("Npgsql:ValueGenerationStrategy", NpgsqlValueGenerationStrategy.IdentityAlwaysColumn);

            migrationBuilder.CreateIndex(
                name: "ix_certificate_corrections_certificate_id_sequence",
                table: "certificate_corrections",
                columns: new[] { "certificate_id", "sequence" });

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificate_corrections_any",
                table: "certificate_corrections",
                sql: "(reset_fields IS NULL AND num_nonnulls(trainee_name, university, field_name, start_date, end_date, agreed_hours, final_mentor_name) > 0) OR (reset_fields IS NOT NULL AND cardinality(reset_fields) > 0 AND num_nonnulls(trainee_name, university, field_name, start_date, end_date, agreed_hours, final_mentor_name) = 0)");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificate_corrections_reset_fields",
                table: "certificate_corrections",
                sql: "reset_fields <@ ARRAY['traineeName', 'university', 'field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName']::text[]");

            migrationBuilder.Sql(UpSql);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);
            migrationBuilder.DropIndex(
                name: "ix_certificate_corrections_certificate_id_sequence",
                table: "certificate_corrections");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificate_corrections_any",
                table: "certificate_corrections");

            migrationBuilder.DropCheckConstraint(
                name: "ck_certificate_corrections_reset_fields",
                table: "certificate_corrections");

            migrationBuilder.DropColumn(
                name: "reset_fields",
                table: "certificate_corrections");

            migrationBuilder.DropColumn(
                name: "sequence",
                table: "certificate_corrections");

            migrationBuilder.AddCheckConstraint(
                name: "ck_certificate_corrections_any",
                table: "certificate_corrections",
                sql: "num_nonnulls(trainee_name, university, field_name, start_date, end_date, agreed_hours, final_mentor_name) > 0");
        }
        private const string UpSql = """
            -- The effective corrected date of a certificate (C80): its latest operation by sequence, a saved date or a
            -- reset (then NULL: the official value). Internal: not executable by any application role.
            CREATE FUNCTION ims_certificate_corrected_date(p_certificate_id uuid, p_field text) RETURNS date
            LANGUAGE sql STABLE
            SET search_path = pg_catalog, public, pg_temp
            AS $$
                SELECT CASE p_field WHEN 'startDate' THEN x.start_date ELSE x.end_date END
                  FROM public.certificate_corrections x
                 WHERE x.certificate_id = p_certificate_id
                   AND (p_field = ANY (coalesce(x.reset_fields, ARRAY[]::text[]))
                        OR (p_field = 'startDate' AND x.start_date IS NOT NULL)
                        OR (p_field = 'endDate' AND x.end_date IS NOT NULL))
                 ORDER BY x.sequence DESC LIMIT 1
            $$;
            REVOKE ALL ON FUNCTION ims_certificate_corrected_date(uuid, text) FROM PUBLIC;

            CREATE OR REPLACE FUNCTION ims_save_certificate_correction(
                p_certificate_id uuid,
                p_hr_id uuid,
                p_trainee_name text,
                p_university text,
                p_field_name text,
                p_start_date date,
                p_end_date date,
                p_agreed_hours integer,
                p_final_mentor_name text,
                p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
                trainee_name text := nullif(btrim(p_trainee_name), '');
                university text := nullif(btrim(p_university), '');
                field_name text := nullif(btrim(p_field_name), '');
                mentor_name text := nullif(btrim(p_final_mentor_name), '');
                effective_start date;
                effective_end date;
            BEGIN
                IF p_certificate_id IS NULL OR p_hr_id IS NULL OR p_at IS NULL
                   OR num_nonnulls(trainee_name, university, field_name, p_start_date, p_end_date, p_agreed_hours, mentor_name) = 0
                   OR (p_trainee_name IS NOT NULL AND trainee_name IS NULL) OR char_length(trainee_name) > 200
                   OR (p_university IS NOT NULL AND university IS NULL) OR char_length(university) > 200
                   OR (p_field_name IS NOT NULL AND field_name IS NULL) OR char_length(field_name) > 100
                   OR (p_final_mentor_name IS NOT NULL AND mentor_name IS NULL) OR char_length(mentor_name) > 200
                   OR p_agreed_hours <= 0 THEN
                    RAISE EXCEPTION 'A correction needs at least one valid value of the seven printed values.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_correction_values';
                END IF;
                c := ims_certificate_lock_for_hr(p_certificate_id, p_hr_id);
                IF c.id IS NULL THEN
                    RETURN 'not_found';
                END IF;
                IF c.status <> 'Invalid' THEN
                    RETURN 'not_invalid';
                END IF;
                effective_start := coalesce(p_start_date, ims_certificate_corrected_date(c.id, 'startDate'),
                    (SELECT min(s.start_date) FROM public.assignments s WHERE s.application_id = c.application_id));
                effective_end := coalesce(p_end_date, ims_certificate_corrected_date(c.id, 'endDate'),
                    (SELECT s.end_date FROM public.assignments s WHERE s.id = c.final_assignment_id));
                IF effective_start > effective_end THEN
                    RAISE EXCEPTION 'The printed start date cannot be after the printed end date.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_correction_dates';
                END IF;
                INSERT INTO public.certificate_corrections
                    (id, certificate_id, hr_id, trainee_name, university, field_name, start_date, end_date, agreed_hours,
                     final_mentor_name, created_at)
                VALUES (gen_random_uuid(), c.id, p_hr_id, trainee_name, university, field_name, p_start_date, p_end_date,
                        p_agreed_hours, mentor_name, p_at);
                -- The Phase 2H request (each save is one audited request; the latest one is pending).
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'CorrectionRequested', p_hr_id, p_at);
                RETURN 'saved';
            END;
            $$;

            -- C80 removal (owner approval after Phase 2H.1): the current responsible HR removes the active correction of
            -- one value of an Invalid certificate, so the official value is printed again. Append-only: a reset row (no
            -- value, the field named); history is kept and an older value never becomes active again. Nothing is
            -- rendered, the certificate stays Invalid, no authoritative record is written. The printed period must stay
            -- coherent. Like a save, it is the Phase 2H correction request. 'not_corrected' when nothing to remove.
            CREATE FUNCTION ims_reset_certificate_correction(
                p_certificate_id uuid,
                p_hr_id uuid,
                p_field text,
                p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
                column_name text;
                latest public.certificate_corrections%ROWTYPE;
                effective_start date;
                effective_end date;
            BEGIN
                column_name := CASE p_field
                    WHEN 'traineeName' THEN 'trainee_name' WHEN 'university' THEN 'university'
                    WHEN 'field' THEN 'field_name' WHEN 'startDate' THEN 'start_date' WHEN 'endDate' THEN 'end_date'
                    WHEN 'agreedHours' THEN 'agreed_hours' WHEN 'finalMentorName' THEN 'final_mentor_name' END;
                IF p_certificate_id IS NULL OR p_hr_id IS NULL OR p_at IS NULL OR column_name IS NULL THEN
                    RAISE EXCEPTION 'A correction removal needs the certificate, the HR, one of the seven values and a time.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_correction_values';
                END IF;
                c := ims_certificate_lock_for_hr(p_certificate_id, p_hr_id);
                IF c.id IS NULL THEN
                    RETURN 'not_found';
                END IF;
                IF c.status <> 'Invalid' THEN
                    RETURN 'not_invalid';
                END IF;
                -- The value's latest operation: a saved value (active) or a reset (nothing to remove).
                SELECT x.* INTO latest FROM public.certificate_corrections x
                 WHERE x.certificate_id = c.id
                   AND (p_field = ANY (coalesce(x.reset_fields, ARRAY[]::text[])) OR to_jsonb(x) ->> column_name IS NOT NULL)
                 ORDER BY x.sequence DESC LIMIT 1;
                IF NOT FOUND OR p_field = ANY (coalesce(latest.reset_fields, ARRAY[]::text[])) THEN
                    RETURN 'not_corrected';
                END IF;
                effective_start := coalesce(CASE WHEN p_field = 'startDate' THEN NULL ELSE ims_certificate_corrected_date(c.id, 'startDate') END,
                    (SELECT min(s.start_date) FROM public.assignments s WHERE s.application_id = c.application_id));
                effective_end := coalesce(CASE WHEN p_field = 'endDate' THEN NULL ELSE ims_certificate_corrected_date(c.id, 'endDate') END,
                    (SELECT s.end_date FROM public.assignments s WHERE s.id = c.final_assignment_id));
                IF effective_start > effective_end THEN
                    RAISE EXCEPTION 'The printed start date cannot be after the printed end date.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_correction_dates';
                END IF;
                INSERT INTO public.certificate_corrections (id, certificate_id, hr_id, reset_fields, created_at)
                VALUES (gen_random_uuid(), c.id, p_hr_id, ARRAY[p_field], p_at);
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'CorrectionRequested', p_hr_id, p_at);
                RETURN 'reset';
            END;
            $$;
            REVOKE ALL ON FUNCTION ims_reset_certificate_correction(uuid, uuid, text, timestamptz) FROM PUBLIC;
            """;

        private const string DownSql = """
            DROP FUNCTION ims_reset_certificate_correction(uuid, uuid, text, timestamptz);
            CREATE OR REPLACE FUNCTION ims_save_certificate_correction(
                p_certificate_id uuid,
                p_hr_id uuid,
                p_trainee_name text,
                p_university text,
                p_field_name text,
                p_start_date date,
                p_end_date date,
                p_agreed_hours integer,
                p_final_mentor_name text,
                p_at timestamptz)
            RETURNS text
            LANGUAGE plpgsql
            SECURITY DEFINER
            SET search_path = pg_catalog, public, pg_temp
            AS $$
            DECLARE
                c public.certificates%ROWTYPE;
                trainee_name text := nullif(btrim(p_trainee_name), '');
                university text := nullif(btrim(p_university), '');
                field_name text := nullif(btrim(p_field_name), '');
                mentor_name text := nullif(btrim(p_final_mentor_name), '');
                effective_start date;
                effective_end date;
            BEGIN
                IF p_certificate_id IS NULL OR p_hr_id IS NULL OR p_at IS NULL
                   OR num_nonnulls(trainee_name, university, field_name, p_start_date, p_end_date, p_agreed_hours, mentor_name) = 0
                   OR (p_trainee_name IS NOT NULL AND trainee_name IS NULL) OR char_length(trainee_name) > 200
                   OR (p_university IS NOT NULL AND university IS NULL) OR char_length(university) > 200
                   OR (p_field_name IS NOT NULL AND field_name IS NULL) OR char_length(field_name) > 100
                   OR (p_final_mentor_name IS NOT NULL AND mentor_name IS NULL) OR char_length(mentor_name) > 200
                   OR p_agreed_hours <= 0 THEN
                    RAISE EXCEPTION 'A correction needs at least one valid value of the seven printed values.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_correction_values';
                END IF;
                c := ims_certificate_lock_for_hr(p_certificate_id, p_hr_id);
                IF c.id IS NULL THEN
                    RETURN 'not_found';
                END IF;
                IF c.status <> 'Invalid' THEN
                    RETURN 'not_invalid';
                END IF;
                effective_start := coalesce(
                    p_start_date,
                    (SELECT x.start_date FROM public.certificate_corrections x
                      WHERE x.certificate_id = c.id AND x.start_date IS NOT NULL ORDER BY x.created_at DESC, x.id DESC LIMIT 1),
                    (SELECT min(s.start_date) FROM public.assignments s WHERE s.application_id = c.application_id));
                effective_end := coalesce(
                    p_end_date,
                    (SELECT x.end_date FROM public.certificate_corrections x
                      WHERE x.certificate_id = c.id AND x.end_date IS NOT NULL ORDER BY x.created_at DESC, x.id DESC LIMIT 1),
                    (SELECT s.end_date FROM public.assignments s WHERE s.id = c.final_assignment_id));
                IF effective_start > effective_end THEN
                    RAISE EXCEPTION 'The printed start date cannot be after the printed end date.'
                        USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_correction_dates';
                END IF;
                INSERT INTO public.certificate_corrections
                    (id, certificate_id, hr_id, trainee_name, university, field_name, start_date, end_date, agreed_hours,
                     final_mentor_name, created_at)
                VALUES (gen_random_uuid(), c.id, p_hr_id, trainee_name, university, field_name, p_start_date, p_end_date,
                        p_agreed_hours, mentor_name, p_at);
                -- The Phase 2H request (each save is one audited request; the latest one is pending).
                INSERT INTO public.certificate_lifecycle_events (id, certificate_id, kind, hr_id, occurred_at)
                VALUES (gen_random_uuid(), c.id, 'CorrectionRequested', p_hr_id, p_at);
                RETURN 'saved';
            END;
            $$;

            DROP FUNCTION ims_certificate_corrected_date(uuid, text);
            """;
    }
}
