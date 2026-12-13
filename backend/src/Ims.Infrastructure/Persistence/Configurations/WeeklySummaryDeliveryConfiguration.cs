using Ims.Domain.Notifications;
using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class WeeklySummaryDeliveryConfiguration : IEntityTypeConfiguration<WeeklySummaryDelivery>
{
    public void Configure(EntityTypeBuilder<WeeklySummaryDelivery> builder)
    {
        builder.ToTable("weekly_summary_deliveries", t =>
        {
            // The report date is the Thursday whose 09:00 Asia/Hebron ends the window (ISO day of week 4).
            t.HasCheckConstraint("ck_weekly_summary_deliveries_thursday", "extract(isodow from report_date) = 4");
            // The outcome is known exactly when the completion time is.
            t.HasCheckConstraint(
                "ck_weekly_summary_deliveries_result",
                "(outcome = 'Attempting') = (completed_at IS NULL) AND (completed_at IS NULL OR completed_at >= attempted_at)");
        });
        builder.HasOne<Employee>().WithMany().HasForeignKey(d => d.RecipientId);
        // R48: at most one summary per reporting week and HR user, enforced by the database (also under concurrent runs).
        builder.HasIndex(d => new { d.ReportDate, d.RecipientId }).IsUnique();
    }
}
