using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// R47 database foundation (AD-66; owner decisions of the R47 Phase 2A approval): the "training ending soon" in-app
    /// notices and their <c>TrainingEndingSoon</c> notification type. Additive: no existing row is changed and every other
    /// notification type stays allowed. <c>training_ending_notices</c> holds one row per notified training application,
    /// recipient and planned end date (unique: the database refuses a second notice for the same date, also under
    /// concurrent scheduled runs), with the role it was addressed to (Employee for the mentor, HR for the responsible HR),
    /// so the notification is shown only while the recipient holds that role (C2, AD-50). The Worker writes it with the
    /// notification in one transaction. Insert-only for the Worker and protected (no delete, audited) like every table.
    /// Grants: backend-workers/scripts/ims-app-grants.sql.
    /// </summary>
    public partial class TrainingEndingNotices : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications");

            migrationBuilder.CreateTable(
                name: "training_ending_notices",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    application_id = table.Column<Guid>(type: "uuid", nullable: false),
                    assignment_id = table.Column<Guid>(type: "uuid", nullable: false),
                    recipient_id = table.Column<Guid>(type: "uuid", nullable: false),
                    recipient_role = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    planned_end_date = table.Column<DateOnly>(type: "date", nullable: false),
                    notified_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_training_ending_notices", x => x.id);
                    table.CheckConstraint("ck_training_ending_notices_recipient_role", "recipient_role IN ('Admin', 'HR', 'Trainee', 'Employee')");
                    table.CheckConstraint("ck_training_ending_notices_staff_role", "recipient_role IN ('Employee', 'HR')");
                    table.ForeignKey(
                        name: "fk_training_ending_notices_assignments_assignment_id",
                        column: x => x.assignment_id,
                        principalTable: "assignments",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_training_ending_notices_employees_recipient_id",
                        column: x => x.recipient_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                    table.ForeignKey(
                        name: "fk_training_ending_notices_training_applications_application_id",
                        column: x => x.application_id,
                        principalTable: "training_applications",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.AddCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications",
                sql: "type IN ('ApplicationSubmitted', 'MentorRequestSubmitted', 'MentorRequestApproved', 'MentorRequestRejected', 'TraineeDirectlyAssigned', 'EvaluationRequested', 'TrainingEndingSoon')");

            migrationBuilder.CreateIndex(
                name: "ix_training_ending_notices_assignment_id",
                table: "training_ending_notices",
                column: "assignment_id");

            migrationBuilder.CreateIndex(
                name: "ix_training_ending_notices_recipient_id",
                table: "training_ending_notices",
                column: "recipient_id");

            migrationBuilder.CreateIndex(
                name: "ux_training_ending_notices_application_id_recipient_id_planned_end_date",
                table: "training_ending_notices",
                columns: new[] { "application_id", "recipient_id", "planned_end_date" },
                unique: true);

            migrationBuilder.Sql("SELECT ims_protect_table('training_ending_notices');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "training_ending_notices");

            migrationBuilder.DropCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications");

            migrationBuilder.AddCheckConstraint(
                name: "ck_notifications_type",
                table: "notifications",
                sql: "type IN ('ApplicationSubmitted', 'MentorRequestSubmitted', 'MentorRequestApproved', 'MentorRequestRejected', 'TraineeDirectlyAssigned', 'EvaluationRequested')");
        }
    }
}
