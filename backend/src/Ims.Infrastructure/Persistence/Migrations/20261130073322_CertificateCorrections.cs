using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// Certificates Phase 2H.1 (owner decision C80; local only, not applied on Neon): certificate-only manual corrections
    /// of seven printed values, stored apart from every authoritative record, insert-only, written only by
    /// <c>ims_save_certificate_correction</c> (the current responsible HR, Invalid certificates only), which also records
    /// the Phase 2H correction request so the issuance completes it with a new PDF. Grants: backend-workers/scripts.
    /// </summary>
    public partial class CertificateCorrections : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "certificate_corrections",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    certificate_id = table.Column<Guid>(type: "uuid", nullable: false),
                    hr_id = table.Column<Guid>(type: "uuid", nullable: false),
                    trainee_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true),
                    university = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true),
                    field_name = table.Column<string>(type: "character varying(100)", maxLength: 100, nullable: true),
                    start_date = table.Column<DateOnly>(type: "date", nullable: true),
                    end_date = table.Column<DateOnly>(type: "date", nullable: true),
                    agreed_hours = table.Column<int>(type: "integer", nullable: true),
                    final_mentor_name = table.Column<string>(type: "character varying(200)", maxLength: 200, nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_certificate_corrections", x => x.id);
                    table.CheckConstraint("ck_certificate_corrections_any", "num_nonnulls(trainee_name, university, field_name, start_date, end_date, agreed_hours, final_mentor_name) > 0");
                    table.CheckConstraint("ck_certificate_corrections_dates", "start_date IS NULL OR end_date IS NULL OR start_date <= end_date");
                    table.CheckConstraint("ck_certificate_corrections_hours", "agreed_hours IS NULL OR agreed_hours > 0");
                    table.CheckConstraint("ck_certificate_corrections_text", "(trainee_name IS NULL OR (trainee_name = btrim(trainee_name) AND trainee_name <> '')) AND (university IS NULL OR (university = btrim(university) AND university <> '')) AND (field_name IS NULL OR (field_name = btrim(field_name) AND field_name <> '')) AND (final_mentor_name IS NULL OR (final_mentor_name = btrim(final_mentor_name) AND final_mentor_name <> ''))");
                    table.ForeignKey(
                        name: "fk_certificate_corrections_certificates_certificate_id",
                        column: x => x.certificate_id,
                        principalTable: "certificates",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_certificate_corrections_employees_hr_id",
                        column: x => x.hr_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ix_certificate_corrections_certificate_id_created_at",
                table: "certificate_corrections",
                columns: new[] { "certificate_id", "created_at" });

            migrationBuilder.CreateIndex(
                name: "ix_certificate_corrections_hr_id",
                table: "certificate_corrections",
                column: "hr_id");

            migrationBuilder.Sql(UpSql);
            migrationBuilder.Sql("SELECT ims_protect_table('certificate_corrections');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(DownSql);
            migrationBuilder.DropTable(
                name: "certificate_corrections");
        }
        private const string UpSql = """
            CREATE FUNCTION ims_certificate_corrections_guard() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                -- Insert-only history: a saved correction never changes (a later save supersedes a value).
                RAISE EXCEPTION 'A certificate correction cannot be changed.'
                    USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificate_corrections_immutable';
            END;
            $$;
            CREATE TRIGGER certificate_corrections_guard BEFORE UPDATE ON certificate_corrections
                FOR EACH ROW EXECUTE FUNCTION ims_certificate_corrections_guard();

            -- C80: the current responsible HR saves certificate-only replacements of printed values on an Invalid
            -- certificate (NULL = unchanged), and the Phase 2H correction request that has the issuance render the
            -- corrected PDF. Never an authoritative record, never the grade, the comment, the code, the language, the
            -- design, the visibility or the signatory. The same locks and responsibility check as the other HR functions.
            -- The printed period stays coherent: the effective start (this save, else the latest saved value, else the
            -- training's) must not be after the effective end. Outcomes carry no content.
            CREATE FUNCTION ims_save_certificate_correction(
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
            REVOKE ALL ON FUNCTION ims_save_certificate_correction(uuid, uuid, text, text, text, date, date, integer, text, timestamptz)
                FROM PUBLIC;
            """;

        private const string DownSql = """
            DROP FUNCTION ims_save_certificate_correction(uuid, uuid, text, text, text, date, date, integer, text, timestamptz);
            DROP TRIGGER certificate_corrections_guard ON certificate_corrections;
            DROP FUNCTION ims_certificate_corrections_guard();
            """;
    }
}
