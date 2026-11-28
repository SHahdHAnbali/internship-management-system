using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// R28 database foundation (AD-66, NEW-37, AD-74): the late-evaluation reminder tracking records and their attempts,
    /// and the <c>EvaluationRequested</c> notification type. Additive: no existing row is changed and no tracking record is
    /// created for any existing training (Q-A, edge 4: no backfill; the Worker creates a record when HR records an ending).
    /// <list type="bullet">
    /// <item><c>evaluation_reminders</c>: one per training application; its anchor (the moment HR recorded the ending) and
    /// identity never change; the due level and the last successful level never decrease (sequence and escalation kept);
    /// the due moment of the current level is stored and moves forward only with a new due level (NEW-37 b).</item>
    /// <item><c>evaluation_reminder_attempts</c>: at most one per due level (unique), whatever its result; it is completed
    /// once (Attempting → Accepted, Failed or Unknown for the primary recipient and the HR copy) and never changes again.</item>
    /// </list>
    /// Refusals use SQLSTATE 23001 (restrict_violation, as the other guards) with a stable constraint name. Both tables are
    /// protected (no delete, audited) like every table. Grants: backend-workers/scripts/ims-app-grants.sql.
    /// </summary>
    public partial class EvaluationReminders : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications");

            migrationBuilder.CreateTable(
                name: "evaluation_reminders",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    application_id = table.Column<Guid>(type: "uuid", nullable: false),
                    assignment_id = table.Column<Guid>(type: "uuid", nullable: false),
                    anchor_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    interval_days = table.Column<int>(type: "integer", nullable: false),
                    due_level = table.Column<int>(type: "integer", nullable: false),
                    next_due_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    current_level_due_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    last_success_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    last_success_level = table.Column<int>(type: "integer", nullable: true),
                    created_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_evaluation_reminders", x => x.id);
                    table.CheckConstraint("ck_evaluation_reminders_current_level_due", "(current_level_due_at IS NULL) = (due_level = 0) AND (current_level_due_at IS NULL OR (current_level_due_at > anchor_at AND current_level_due_at < next_due_at))");
                    table.CheckConstraint("ck_evaluation_reminders_due_level", "due_level >= 0");
                    table.CheckConstraint("ck_evaluation_reminders_interval", "interval_days >= 1");
                    table.CheckConstraint("ck_evaluation_reminders_last_success", "(last_success_at IS NULL) = (last_success_level IS NULL) AND (last_success_level IS NULL OR (last_success_level >= 1 AND last_success_level <= due_level)) AND (last_success_at IS NULL OR last_success_at >= anchor_at)");
                    table.CheckConstraint("ck_evaluation_reminders_next_due", "next_due_at > anchor_at");
                    table.ForeignKey(
                        name: "fk_evaluation_reminders_assignments_assignment_id",
                        column: x => x.assignment_id,
                        principalTable: "assignments",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_evaluation_reminders_training_applications_application_id",
                        column: x => x.application_id,
                        principalTable: "training_applications",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "evaluation_reminder_attempts",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    reminder_id = table.Column<Guid>(type: "uuid", nullable: false),
                    level = table.Column<int>(type: "integer", nullable: false),
                    attempted_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    primary_recipient_id = table.Column<Guid>(type: "uuid", nullable: false),
                    primary_basis = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    outcome = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    hr_copy_recipient_id = table.Column<Guid>(type: "uuid", nullable: true),
                    hr_copy_outcome = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: true),
                    completed_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_evaluation_reminder_attempts", x => x.id);
                    table.CheckConstraint("ck_evaluation_reminder_attempts_hr_copy", "(hr_copy_recipient_id IS NULL) = (hr_copy_outcome IS NULL) AND (hr_copy_recipient_id IS NULL OR (primary_basis = 'FinalMentor' AND level >= 3 AND hr_copy_recipient_id <> primary_recipient_id))");
                    table.CheckConstraint("ck_evaluation_reminder_attempts_hr_copy_outcome", "hr_copy_outcome IN ('Attempting', 'Accepted', 'Failed', 'Unknown')");
                    table.CheckConstraint("ck_evaluation_reminder_attempts_level", "level >= 1");
                    table.CheckConstraint("ck_evaluation_reminder_attempts_outcome", "outcome IN ('Attempting', 'Accepted', 'Failed', 'Unknown')");
                    table.CheckConstraint("ck_evaluation_reminder_attempts_primary_basis", "primary_basis IN ('FinalMentor', 'ResponsibleHr')");
                    table.CheckConstraint("ck_evaluation_reminder_attempts_result", "(completed_at IS NULL) = (outcome = 'Attempting') AND (completed_at IS NULL OR completed_at >= attempted_at) AND (hr_copy_outcome IS NULL OR (hr_copy_outcome = 'Attempting') = (completed_at IS NULL))");
                    table.ForeignKey(
                        name: "fk_evaluation_reminder_attempts_employees_hr_copy_recipient_id",
                        column: x => x.hr_copy_recipient_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_evaluation_reminder_attempts_employees_primary_recipient_id",
                        column: x => x.primary_recipient_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_evaluation_reminder_attempts_evaluation_reminders_reminder_id",
                        column: x => x.reminder_id,
                        principalTable: "evaluation_reminders",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.AddCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications",
                sql: "type IN ('ApplicationSubmitted', 'MentorRequestSubmitted', 'MentorRequestApproved', 'MentorRequestRejected', 'TraineeDirectlyAssigned', 'EvaluationRequested')");

            migrationBuilder.CreateIndex(
                name: "ix_evaluation_reminder_attempts_hr_copy_recipient_id",
                table: "evaluation_reminder_attempts",
                column: "hr_copy_recipient_id");

            migrationBuilder.CreateIndex(
                name: "ix_evaluation_reminder_attempts_primary_recipient_id",
                table: "evaluation_reminder_attempts",
                column: "primary_recipient_id");

            migrationBuilder.CreateIndex(
                name: "ux_evaluation_reminder_attempts_reminder_id_level",
                table: "evaluation_reminder_attempts",
                columns: new[] { "reminder_id", "level" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "ix_evaluation_reminders_assignment_id",
                table: "evaluation_reminders",
                column: "assignment_id");

            migrationBuilder.CreateIndex(
                name: "ux_evaluation_reminders_application_id",
                table: "evaluation_reminders",
                column: "application_id",
                unique: true);

            migrationBuilder.Sql("""
                CREATE FUNCTION ims_evaluation_reminders_guard() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    -- Permanent: the training, its ended assignment and the anchor (NEW-37 a) never change.
                    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.application_id IS DISTINCT FROM OLD.application_id
                       OR NEW.assignment_id IS DISTINCT FROM OLD.assignment_id OR NEW.anchor_at IS DISTINCT FROM OLD.anchor_at
                       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
                        RAISE EXCEPTION 'A reminder''s training, assignment, anchor and creation time cannot be changed.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'evaluation_reminders_identity_immutable';
                    END IF;
                    -- The elapsed due level (and so the escalation) never goes back (AD-74 edge 1, NEW-37 b).
                    IF NEW.due_level < OLD.due_level THEN
                        RAISE EXCEPTION 'A reminder''s due level cannot decrease.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'evaluation_reminders_due_level_monotonic';
                    END IF;
                    -- The due moment of the current level is stored, never estimated: it changes exactly when a new due level is
                    -- accounted, and only forward, so an interval change never counts an elapsed level twice (NEW-37 b).
                    IF (NEW.due_level > OLD.due_level) <> (NEW.current_level_due_at IS DISTINCT FROM OLD.current_level_due_at)
                       OR NEW.current_level_due_at IS NULL AND OLD.current_level_due_at IS NOT NULL
                       OR NEW.current_level_due_at < OLD.current_level_due_at THEN
                        RAISE EXCEPTION 'A reminder''s current level due moment changes only, and only forward, with a new due level.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'evaluation_reminders_level_due_monotonic';
                    END IF;
                    -- A confirmed successful send is never undone or moved back (Q-D).
                    IF OLD.last_success_level IS NOT NULL
                       AND (NEW.last_success_level IS NULL OR NEW.last_success_level < OLD.last_success_level
                            OR NEW.last_success_at < OLD.last_success_at) THEN
                        RAISE EXCEPTION 'A reminder''s last successful send cannot be undone or moved back.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'evaluation_reminders_success_monotonic';
                    END IF;
                    RETURN NEW;
                END;
                $$;

                CREATE TRIGGER evaluation_reminders_guard BEFORE UPDATE ON evaluation_reminders
                    FOR EACH ROW EXECUTE FUNCTION ims_evaluation_reminders_guard();

                CREATE FUNCTION ims_evaluation_reminder_attempts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN
                    -- Permanent: the attempt's reminder, level, time and recipients never change.
                    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.reminder_id IS DISTINCT FROM OLD.reminder_id
                       OR NEW.level IS DISTINCT FROM OLD.level OR NEW.attempted_at IS DISTINCT FROM OLD.attempted_at
                       OR NEW.primary_recipient_id IS DISTINCT FROM OLD.primary_recipient_id
                       OR NEW.primary_basis IS DISTINCT FROM OLD.primary_basis
                       OR NEW.hr_copy_recipient_id IS DISTINCT FROM OLD.hr_copy_recipient_id THEN
                        RAISE EXCEPTION 'An attempt''s reminder, level, time and recipients cannot be changed.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'evaluation_reminder_attempts_identity_immutable';
                    END IF;
                    -- Completed once: its results are history and never change (no replay, no rewrite).
                    IF OLD.completed_at IS NOT NULL THEN
                        RAISE EXCEPTION 'A completed attempt cannot be changed.'
                            USING ERRCODE = 'restrict_violation', CONSTRAINT = 'evaluation_reminder_attempts_completed_immutable';
                    END IF;
                    RETURN NEW;
                END;
                $$;

                CREATE TRIGGER evaluation_reminder_attempts_guard BEFORE UPDATE ON evaluation_reminder_attempts
                    FOR EACH ROW EXECUTE FUNCTION ims_evaluation_reminder_attempts_guard();
                """);
            migrationBuilder.Sql("SELECT ims_protect_table('evaluation_reminders');");
            migrationBuilder.Sql("SELECT ims_protect_table('evaluation_reminder_attempts');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("""
                DROP TRIGGER evaluation_reminder_attempts_guard ON evaluation_reminder_attempts;
                DROP FUNCTION ims_evaluation_reminder_attempts_guard();
                DROP TRIGGER evaluation_reminders_guard ON evaluation_reminders;
                DROP FUNCTION ims_evaluation_reminders_guard();
                """);

            migrationBuilder.DropTable(
                name: "evaluation_reminder_attempts");

            migrationBuilder.DropTable(
                name: "evaluation_reminders");

            migrationBuilder.DropCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications");

            migrationBuilder.AddCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications",
                sql: "type IN ('ApplicationSubmitted', 'MentorRequestSubmitted', 'MentorRequestApproved', 'MentorRequestRejected', 'TraineeDirectlyAssigned')");
        }
    }
}
