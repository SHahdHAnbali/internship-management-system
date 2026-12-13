using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Ims.Infrastructure.Persistence.Migrations
{
    /// <summary>
    /// R48 database foundation (PDF §7 «ملخص أسبوعي»; AD-62 and the owner decisions of the R48 Phase 2B approval): the HR
    /// weekly summary e-mail deliveries. Additive: no existing table or row is changed. <c>weekly_summary_deliveries</c>
    /// holds one row per reporting week (its Thursday) and HR recipient (unique: the database refuses a second attempt,
    /// also under concurrent scheduled runs), recorded Attempting before the e-mail and completed once with the SMTP
    /// server's answer. No address or content is stored. Protected (no delete, audited) like every table. Grants:
    /// backend-workers/scripts/ims-app-grants.sql.
    /// </summary>
    public partial class WeeklySummaryDeliveries : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "weekly_summary_deliveries",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    report_date = table.Column<DateOnly>(type: "date", nullable: false),
                    recipient_id = table.Column<Guid>(type: "uuid", nullable: false),
                    attempted_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    outcome = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    completed_at = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    xmin = table.Column<uint>(type: "xid", rowVersion: true, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_weekly_summary_deliveries", x => x.id);
                    table.CheckConstraint("ck_weekly_summary_deliveries_outcome", "outcome IN ('Attempting', 'Accepted', 'Failed')");
                    table.CheckConstraint("ck_weekly_summary_deliveries_result", "(outcome = 'Attempting') = (completed_at IS NULL) AND (completed_at IS NULL OR completed_at >= attempted_at)");
                    table.CheckConstraint("ck_weekly_summary_deliveries_thursday", "extract(isodow from report_date) = 4");
                    table.ForeignKey(
                        name: "fk_weekly_summary_deliveries_employees_recipient_id",
                        column: x => x.recipient_id,
                        principalTable: "employees",
                        principalColumn: "id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "ix_weekly_summary_deliveries_recipient_id",
                table: "weekly_summary_deliveries",
                column: "recipient_id");

            migrationBuilder.CreateIndex(
                name: "ux_weekly_summary_deliveries_report_date_recipient_id",
                table: "weekly_summary_deliveries",
                columns: new[] { "report_date", "recipient_id" },
                unique: true);

            migrationBuilder.Sql("SELECT ims_protect_table('weekly_summary_deliveries');");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "weekly_summary_deliveries");
        }
    }
}
