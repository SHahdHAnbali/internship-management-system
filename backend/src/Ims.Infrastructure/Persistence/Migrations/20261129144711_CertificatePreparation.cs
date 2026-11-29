using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// Certificates Phase 2B (AD-75 C1–C4, C6, C7): the certificate record, created automatically by the Worker in the
    /// <c>Preparing</c> state once a training is eligible, before any PDF exists (issuance is a later phase). Additive: no
    /// existing row changes and nothing is backfilled. It stores no certificate content: only the training, its final
    /// evaluation, the state, the latest eligibility and the identifiers of the mandatory items still missing.
    /// <list type="bullet">
    /// <item>One record per training application and per final evaluation (unique indexes), also under concurrent
    /// preparation.</item>
    /// <item><c>certificates_guard</c>: a record is created only for an eligible training and for that training's own
    /// submitted final evaluation; its training, evaluation and creation time never change.</item>
    /// </list>
    /// Refusals use SQLSTATE 23001 (restrict_violation) with a stable constraint name. Protected (no delete, audited) like
    /// every table. Grants: backend-workers/scripts/ims-app-grants.sql.
    /// </summary>
    public partial class CertificatePreparation : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "certificates",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    application_id = table.Column<Guid>(type: "uuid", nullable: false),
                    evaluation_id = table.Column<Guid>(type: "uuid", nullable: false),
                    status = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    eligible = table.Column<bool>(type: "boolean", nullable: false),
                    missing_items = table.Column<string[]>(type: "text[]", nullable: false),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_certificates", x => x.id);
                    table.CheckConstraint("ck_certificates_missing_items", "missing_items <@ ARRAY['traineeName', 'university', 'field', 'startDate', 'endDate', 'agreedHours', 'finalMentorName', 'grade', 'mentorComment']::text[]");
                    table.CheckConstraint("ck_certificates_status", "status IN ('Preparing')");
                    table.ForeignKey(
                        name: "fk_certificates_evaluations_evaluation_id",
                        column: x => x.evaluation_id,
                        principalTable: "evaluations",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_certificates_training_applications_application_id",
                        column: x => x.application_id,
                        principalTable: "training_applications",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ux_certificates_application_id",
                table: "certificates",
                column: "application_id",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ux_certificates_evaluation_id",
                table: "certificates",
                column: "evaluation_id",
                unique: true);

            migrationBuilder.Sql("""
                CREATE FUNCTION ims_certificates_guard() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    IF TG_OP = 'INSERT' THEN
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
                    ELSIF NEW.id IS DISTINCT FROM OLD.id OR NEW.application_id IS DISTINCT FROM OLD.application_id
                          OR NEW.evaluation_id IS DISTINCT FROM OLD.evaluation_id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                        -- Permanent: the certificate keeps its training, evaluation and creation time (C10: same id).
                        RAISE EXCEPTION 'A certificate''s training, evaluation and creation time cannot be changed.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'certificates_identity_immutable';
                    END IF;
                    RETURN NEW;
                END;
                $$;

                CREATE TRIGGER certificates_guard BEFORE INSERT OR UPDATE ON certificates
                    FOR EACH ROW EXECUTE FUNCTION ims_certificates_guard();
                """);
            migrationBuilder.Sql("SELECT ims_protect_table('certificates');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                DROP TRIGGER certificates_guard ON certificates;
                DROP FUNCTION ims_certificates_guard();
                """);

            migrationBuilder.DropTable(
                name: "certificates");
        }
    }
}
