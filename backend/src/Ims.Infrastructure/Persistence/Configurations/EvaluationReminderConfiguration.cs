using Ims.Domain.Applications;
using Ims.Domain.Evaluations;
using Ims.Domain.Mentoring;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Ims.Infrastructure.Persistence.Configurations;

internal sealed class EvaluationReminderConfiguration : IEntityTypeConfiguration<EvaluationReminder>
{
    public void Configure(EntityTypeBuilder<EvaluationReminder> builder)
    {
        builder.ToTable("evaluation_reminders", t =>
        {
            t.HasCheckConstraint("ck_evaluation_reminders_interval", "interval_days >= 1");
            t.HasCheckConstraint("ck_evaluation_reminders_due_level", "due_level >= 0");
            // A reminder is due strictly after the moment HR recorded the ending (NEW-37 a).
            t.HasCheckConstraint("ck_evaluation_reminders_next_due", "next_due_at > anchor_at");
            // The due moment of the current level: none at level 0, otherwise after the anchor and before the next one.
            t.HasCheckConstraint(
                "ck_evaluation_reminders_current_level_due",
                "(current_level_due_at IS NULL) = (due_level = 0) AND " +
                "(current_level_due_at IS NULL OR (current_level_due_at > anchor_at AND current_level_due_at < next_due_at))");
            // The successful-send state (Q-D) is kept apart from the due level, and never ahead of it.
            t.HasCheckConstraint(
                "ck_evaluation_reminders_last_success",
                "(last_success_at IS NULL) = (last_success_level IS NULL) AND " +
                "(last_success_level IS NULL OR (last_success_level >= 1 AND last_success_level <= due_level)) AND " +
                "(last_success_at IS NULL OR last_success_at >= anchor_at)");
        });
        builder.HasOne<TrainingApplication>().WithMany().HasForeignKey(r => r.ApplicationId);
        builder.HasOne<Assignment>().WithMany().HasForeignKey(r => r.AssignmentId);
        // One tracking record per training (application), also under concurrent endings.
        builder.HasIndex(r => r.ApplicationId).IsUnique();
    }
}
