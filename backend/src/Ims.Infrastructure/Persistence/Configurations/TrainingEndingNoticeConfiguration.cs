using Ims.Domain.Applications;
using Ims.Domain.Mentoring;
using Ims.Domain.Notifications;
using Ims.Domain.Staff;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class TrainingEndingNoticeConfiguration : IEntityTypeConfiguration<TrainingEndingNotice>
{
    public void Configure(EntityTypeBuilder<TrainingEndingNotice> builder)
    {
        // C2 (AD-50): the role the notice was addressed to (the mentor's Employee role or the responsible HR's HR role).
        builder.ToTable(
            "training_ending_notices",
            t => t.HasCheckConstraint("ck_training_ending_notices_staff_role", "recipient_role IN ('Employee', 'HR')"));
        builder.HasOne<TrainingApplication>().WithMany().HasForeignKey(n => n.ApplicationId);
        builder.HasOne<Assignment>().WithMany().HasForeignKey(n => n.AssignmentId);
        builder.HasOne<Employee>().WithMany().HasForeignKey(n => n.RecipientId);
        // R47: at most one notice per training, recipient and planned end date, enforced by the database (also under
        // concurrent scheduled runs); a new planned end date can be notified once more.
        builder.HasIndex(n => new { n.ApplicationId, n.RecipientId, n.PlannedEndDate }).IsUnique();
    }
}
